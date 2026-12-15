import {
  clearDeletedItem,
  deleteNotebookRaw,
  deleteSyncMeta,
  listAllNotebooks,
  listDeletedItems,
  listSyncMeta,
  putNotebookRaw,
  putSyncMeta,
} from '../storage/db';
import { safeStorageGet, safeStorageSet } from '../storage/localPrefs';
import {
  generateId,
  type Notebook,
  type SyncMetaRecord,
} from '../types/note';
import {
  deleteDriveFile,
  downloadJsonFile,
  ensureCanvasNoteFolder,
  listDriveFilesInFolder,
  upsertJsonFile,
  type DriveFileMeta,
} from './driveApi';
import { FOLDERS_FILE_NAME, syncFolders } from './folderSync';
import {
  acquireAccessToken,
  hasValidAccessToken,
  isDriveLinkedFlag,
  signOutGoogleDrive,
} from './googleAuth';

export { exportLocalBackupJson, importLocalBackupJson, type LocalBackupPayload } from '../io/backup';

const NOTEBOOK_FILE_SUFFIX = '.canvasnote.json';
const STORAGE_AUTO_SYNC_KEY = 'canvasnote:autoSyncEnabled';
const STORAGE_LAST_SYNC_KEY = 'canvasnote:lastSyncAt';

/** バッテリー消費を抑えるためのアイドルデバウンス間隔（30秒） */
const AUTO_SYNC_DEBOUNCE_MS = 30_000;

export type SyncStatusKind =
  | 'disconnected'
  | 'idle'
  | 'syncing'
  | 'synced'
  | 'offline'
  | 'error';

export interface SyncSummary {
  uploaded: number;
  downloaded: number;
  deletedRemote: number;
  deletedLocal: number;
  conflictsCreated: number;
  syncedAt: number;
}

export interface SyncStateSnapshot {
  status: SyncStatusKind;
  linked: boolean;
  autoSyncEnabled: boolean;
  lastSyncAt: number | null;
  lastSummary: SyncSummary | null;
  lastError: string | null;
}

function loadAutoSyncEnabled(): boolean {
  if (safeStorageGet(STORAGE_AUTO_SYNC_KEY) === 'false') return false;
  return true;
}

function loadLastSyncAt(): number | null {
  const raw = safeStorageGet(STORAGE_LAST_SYNC_KEY);
  if (raw) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function parseRemoteUpdatedAt(meta: DriveFileMeta): number {
  const fromProp = Number(meta.appProperties?.localUpdatedAt);
  if (Number.isFinite(fromProp) && fromProp > 0) return fromProp;
  if (meta.modifiedTime) {
    const t = Date.parse(meta.modifiedTime);
    if (Number.isFinite(t)) return t;
  }
  return 0;
}

/**
 * Googleドライブ差分同期エンジン（Task 9）
 * - マイドライブ直下 `CanvasNote/` に 1ノート＝1JSONファイル＋`folders.json` で保存
 * - 複数端末同時編集時の競合は「新しい方を採用＋古い方を (競合コピー) として別ノート保存」でデータ消失ゼロ
 * - バッテリー消費を抑える省電力自動同期（起動時・ホーム戻り時・30秒アイドル後・オンライン復帰時のみ）
 */
export class SyncEngine {
  private readonly onStateChange: (snapshot: SyncStateSnapshot) => void;
  private readonly onDataChanged: () => void;

  private status: SyncStatusKind;
  private autoSyncEnabled: boolean = loadAutoSyncEnabled();
  private lastSyncAt: number | null = loadLastSyncAt();
  private lastSummary: SyncSummary | null = null;
  private lastError: string | null = null;

  private isSyncing = false;
  private dirtyGeneration = 0;
  private syncedGeneration = 0;
  private pendingSyncInteractive: boolean | null = null;
  private pendingSyncForceConsent = false;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(callbacks: {
    onStateChange: (snapshot: SyncStateSnapshot) => void;
    onDataChanged: () => void;
  }) {
    this.onStateChange = callbacks.onStateChange;
    this.onDataChanged = callbacks.onDataChanged;
    this.status = !navigator.onLine
      ? 'offline'
      : isDriveLinkedFlag()
        ? 'idle'
        : 'disconnected';

    window.addEventListener('online', this.handleOnline);
    window.addEventListener('offline', this.handleOffline);
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
  }

  public destroy(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.pendingSyncInteractive = null;
    this.pendingSyncForceConsent = false;
    window.removeEventListener('online', this.handleOnline);
    window.removeEventListener('offline', this.handleOffline);
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
  }

  public getSnapshot(): SyncStateSnapshot {
    return {
      status: this.status,
      linked: isDriveLinkedFlag(),
      autoSyncEnabled: this.autoSyncEnabled,
      lastSyncAt: this.lastSyncAt,
      lastSummary: this.lastSummary,
      lastError: this.lastError,
    };
  }

  public setAutoSyncEnabled(enabled: boolean): void {
    this.autoSyncEnabled = enabled;
    safeStorageSet(STORAGE_AUTO_SYNC_KEY, String(enabled));
    if (!enabled && this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.emitState();
  }

  /** ローカル編集が発生したことを通知し、省電力デバウンス自動同期を予約する */
  public notifyLocalChange(): void {
    this.dirtyGeneration++;
    if (!this.autoSyncEnabled || !isDriveLinkedFlag() || !navigator.onLine) {
      return;
    }
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (
        this.dirtyGeneration > this.syncedGeneration &&
        this.autoSyncEnabled &&
        isDriveLinkedFlag()
      ) {
        void this.syncNow({ interactive: false });
      }
    }, AUTO_SYNC_DEBOUNCE_MS);
  }

  /** ホーム画面へ戻ったタイミングなど、区切りの良い時点で未同期変更があれば即座に同期 */
  public flushIfDirty(): void {
    if (
      this.dirtyGeneration <= this.syncedGeneration ||
      !this.autoSyncEnabled ||
      !isDriveLinkedFlag() ||
      !navigator.onLine
    ) {
      return;
    }
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    void this.syncNow({ interactive: false });
  }

  /** Googleアカウント連携を開始し、初回同期を実行する */
  public async connectAndSync(): Promise<SyncSummary | null> {
    return this.syncNow({ interactive: true, forceConsent: false });
  }

  /** 連携解除 */
  public disconnect(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.pendingSyncInteractive = null;
    this.pendingSyncForceConsent = false;
    signOutGoogleDrive();
    this.status = navigator.onLine ? 'disconnected' : 'offline';
    this.lastError = null;
    this.emitState();
  }

  /** 差分同期を実行する */
  public async syncNow(options?: {
    interactive?: boolean;
    forceConsent?: boolean;
  }): Promise<SyncSummary | null> {
    if (this.isSyncing) {
      // 同期中の要求は捨てず、完了後の追従同期として記録する
      this.pendingSyncInteractive =
        Boolean(options?.interactive) || Boolean(this.pendingSyncInteractive);
      this.pendingSyncForceConsent =
        Boolean(options?.forceConsent) || this.pendingSyncForceConsent;
      return null;
    }

    if (!navigator.onLine) {
      this.status = 'offline';
      this.emitState();
      return null;
    }

    // 非対話モード（自動同期）で未連携・トークン未取得なら静かにスキップ
    if (!options?.interactive && !isDriveLinkedFlag()) {
      return null;
    }

    this.isSyncing = true;
    this.status = 'syncing';
    this.lastError = null;
    this.emitState();

    const startDirtyGeneration = this.dirtyGeneration;

    try {
      const token = await acquireAccessToken({
        interactive: Boolean(options?.interactive),
        forceConsent: Boolean(options?.forceConsent),
      });

      const folderId = await ensureCanvasNoteFolder(token);
      const remoteFiles = await listDriveFilesInFolder(token, folderId);

      const summary: SyncSummary = {
        uploaded: 0,
        downloaded: 0,
        deletedRemote: 0,
        deletedLocal: 0,
        conflictsCreated: 0,
        syncedAt: Date.now(),
      };

      let localDataMutated = false;

      // 1. フォルダ一覧の双方向マージ同期
      const foldersFile = remoteFiles.find((f) => f.name === FOLDERS_FILE_NAME);
      const folderResult = await syncFolders(token, folderId, foldersFile);
      if (folderResult.mutatedLocal) localDataMutated = true;
      if (folderResult.uploaded) summary.uploaded++;

      // 2. ノートの 1ファイル単位 差分同期
      const [localNotebooks, syncMetaList, deletedList] = await Promise.all([
        listAllNotebooks(),
        listSyncMeta(),
        listDeletedItems(),
      ]);

      const localMap = new Map<string, Notebook>(localNotebooks.map((n) => [n.id, n]));
      const metaMap = new Map<string, SyncMetaRecord>(
        syncMetaList.filter((m) => m.kind === 'notebook').map((m) => [m.id, m]),
      );
      const deletedNbMap = new Map<string, number>(
        deletedList.filter((d) => d.kind === 'notebook').map((d) => [d.id, d.deletedAt]),
      );

      const remoteNbMap = new Map<string, DriveFileMeta>();
      for (const f of remoteFiles) {
        if (!f.name.endsWith(NOTEBOOK_FILE_SUFFIX)) continue;
        const nbId = f.appProperties?.notebookId || f.name.slice(0, -NOTEBOOK_FILE_SUFFIX.length);
        remoteNbMap.set(nbId, f);
      }

      const allIds = new Set<string>([...localMap.keys(), ...remoteNbMap.keys()]);

      for (const nbId of allIds) {
        const localNb = localMap.get(nbId);
        const remoteMeta = remoteNbMap.get(nbId);
        const syncMeta = metaMap.get(nbId);
        const localDeletedAt = deletedNbMap.get(nbId);

        // ケースA: ローカルのみに存在
        if (localNb && !remoteMeta) {
          if (syncMeta && localNb.updatedAt <= syncMeta.lastSyncedUpdatedAt) {
            // 過去に同期済みで、かつローカル未編集のまま Drive から消えている → 他端末で削除された
            await deleteNotebookRaw(nbId);
            summary.deletedLocal++;
            localDataMutated = true;
          } else {
            // 新規作成または未同期編集あり → Drive へアップロード
            await this.uploadNotebook(token, folderId, localNb);
            summary.uploaded++;
          }
          continue;
        }

        // ケースB: Drive のみに存在
        if (!localNb && remoteMeta) {
          const remoteUpdatedAt = parseRemoteUpdatedAt(remoteMeta);
          if (localDeletedAt && localDeletedAt >= remoteUpdatedAt) {
            // ローカルで削除済み → Drive 側も削除
            await deleteDriveFile(token, remoteMeta.id);
            await clearDeletedItem(nbId);
            await deleteSyncMeta(nbId);
            summary.deletedRemote++;
          } else {
            // 他端末で新規作成されたノート → ダウンロード
            await this.downloadNotebook(token, remoteMeta);
            await clearDeletedItem(nbId);
            summary.downloaded++;
            localDataMutated = true;
          }
          continue;
        }

        // ケースC: ローカル・Drive 両方に存在
        if (localNb && remoteMeta) {
          const remoteUpdatedAt = parseRemoteUpdatedAt(remoteMeta);
          const lastSynced = syncMeta?.lastSyncedUpdatedAt ?? 0;

          const localChanged = localNb.updatedAt > lastSynced;
          const remoteChanged = remoteUpdatedAt > lastSynced;

          if (!localChanged && !remoteChanged) {
            // 変更なし（メタの driveFileId だけ最新化）
            if (!syncMeta || syncMeta.driveFileId !== remoteMeta.id) {
              await putSyncMeta({
                id: localNb.id,
                kind: 'notebook',
                driveFileId: remoteMeta.id,
                lastSyncedUpdatedAt: localNb.updatedAt,
                lastSyncedAt: Date.now(),
              });
            }
            continue;
          }

          if (localChanged && !remoteChanged) {
            // ローカルのみ更新 → アップロード
            await this.uploadNotebook(token, folderId, localNb, remoteMeta.id);
            summary.uploaded++;
            continue;
          }

          if (!localChanged && remoteChanged) {
            // リモートのみ更新 → ダウンロード
            await this.downloadNotebook(token, remoteMeta);
            summary.downloaded++;
            localDataMutated = true;
            continue;
          }

          // 両方が更新されている → 競合解決（Task 9 決定 2: A）
          // 新しい方を正とし、古い方を「(競合コピー)」として別ノート保存してデータ消失をゼロにする
          const remoteNb = await downloadJsonFile<Notebook>(token, remoteMeta.id);
          if (localNb.updatedAt === remoteNb.updatedAt) {
            // 同一タイムスタンプなら競合なし扱い
            await putSyncMeta({
              id: localNb.id,
              kind: 'notebook',
              driveFileId: remoteMeta.id,
              lastSyncedUpdatedAt: localNb.updatedAt,
              lastSyncedAt: Date.now(),
            });
            continue;
          }

          const localWins = localNb.updatedAt >= remoteNb.updatedAt;
          const winner = localWins ? localNb : remoteNb;
          const loser = localWins ? remoteNb : localNb;

          const conflictCopy: Notebook = {
            ...loser,
            id: generateId('nb'),
            title: `${loser.title} (競合コピー)`,
            updatedAt: Date.now(),
          };

          // 1. 勝者を保存＆同期
          if (localWins) {
            await putNotebookRaw(winner);
            await this.uploadNotebook(token, folderId, winner, remoteMeta.id);
          } else {
            // リモートが勝者の場合は既に Drive 上にあるため再アップロードせず、
            // ローカル保存と同期メタ更新のみ行う
            await putNotebookRaw(winner);
            await putSyncMeta({
              id: winner.id,
              kind: 'notebook',
              driveFileId: remoteMeta.id,
              lastSyncedUpdatedAt: winner.updatedAt,
              lastSyncedAt: Date.now(),
            });
          }

          // 2. 競合コピーをローカル＆Driveに保存
          await putNotebookRaw(conflictCopy);
          await this.uploadNotebook(token, folderId, conflictCopy);

          summary.conflictsCreated++;
          summary.uploaded++;
          localDataMutated = true;
        }
      }

      // 同期開始後に行われた編集は dirty のまま残し、次回同期で取りこぼさない
      this.syncedGeneration = startDirtyGeneration;
      this.lastSyncAt = summary.syncedAt;
      this.lastSummary = summary;
      this.status = 'synced';
      safeStorageSet(STORAGE_LAST_SYNC_KEY, String(summary.syncedAt));

      if (localDataMutated) {
        this.onDataChanged();
      }
      this.emitState();
      return summary;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '同期に失敗しました';
      // サイレント自動同期でトークン期限切れだった場合はエラー表示を控えめにし、次回手動同期を促す
      if (!options?.interactive && !hasValidAccessToken()) {
        this.status = 'idle';
        this.lastError = 'Googleの再認証が必要です（「今すぐ同期」を押してください）';
      } else {
        this.status = 'error';
        this.lastError = msg;
      }
      this.emitState();
      return null;
    } finally {
      this.isSyncing = false;
      if (this.pendingSyncInteractive !== null) {
        const interactive = this.pendingSyncInteractive;
        const forceConsent = this.pendingSyncForceConsent;
        this.pendingSyncInteractive = null;
        this.pendingSyncForceConsent = false;
        void this.syncNow({ interactive, forceConsent });
      }
    }
  }

  /** ノートを Drive へアップロードし、同期メタを更新する */
  private async uploadNotebook(
    token: string,
    folderId: string,
    notebook: Notebook,
    existingFileId?: string,
  ): Promise<DriveFileMeta> {
    const uploaded = await upsertJsonFile(token, {
      folderId,
      existingFileId,
      fileName: `${notebook.id}${NOTEBOOK_FILE_SUFFIX}`,
      content: notebook,
      appProperties: {
        notebookId: notebook.id,
        localUpdatedAt: String(notebook.updatedAt),
      },
    });
    await putSyncMeta({
      id: notebook.id,
      kind: 'notebook',
      driveFileId: uploaded.id,
      lastSyncedUpdatedAt: notebook.updatedAt,
      lastSyncedAt: Date.now(),
    });
    return uploaded;
  }

  /** ノートを Drive からダウンロードし、ローカル保存と同期メタ更新を行う */
  private async downloadNotebook(
    token: string,
    remoteMeta: DriveFileMeta,
  ): Promise<Notebook> {
    const downloaded = await downloadJsonFile<Notebook>(token, remoteMeta.id);
    await putNotebookRaw(downloaded);
    await putSyncMeta({
      id: downloaded.id,
      kind: 'notebook',
      driveFileId: remoteMeta.id,
      lastSyncedUpdatedAt: downloaded.updatedAt,
      lastSyncedAt: Date.now(),
    });
    return downloaded;
  }

  private readonly handleOnline = (): void => {
    if (this.status === 'offline') {
      this.status = isDriveLinkedFlag() ? 'idle' : 'disconnected';
      this.emitState();
    }
    if (this.autoSyncEnabled && isDriveLinkedFlag()) {
      void this.syncNow({ interactive: false });
    }
  };

  private readonly handleOffline = (): void => {
    this.status = 'offline';
    this.emitState();
  };

  private readonly handleVisibilityChange = (): void => {
    if (document.visibilityState === 'hidden') {
      this.flushIfDirty();
    }
  };

  private emitState(): void {
    this.onStateChange(this.getSnapshot());
  }
}
