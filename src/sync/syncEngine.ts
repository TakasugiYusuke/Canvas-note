import {
  clearDeletedItem,
  deleteFolderRaw,
  deleteNotebookRaw,
  deleteSyncMeta,
  listAllFolders,
  listAllNotebooks,
  listDeletedItems,
  listSyncMeta,
  putFolderRaw,
  putNotebookRaw,
  putSyncMeta,
} from '../storage/db';
import {
  generateId,
  NOTE_SCHEMA_VERSION,
  type Folder,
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
import {
  acquireAccessToken,
  hasValidAccessToken,
  isDriveLinkedFlag,
  signOutGoogleDrive,
} from './googleAuth';

const NOTEBOOK_FILE_SUFFIX = '.canvasnote.json';
const FOLDERS_FILE_NAME = 'folders.json';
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

interface RemoteFoldersPayload {
  schemaVersion: number;
  updatedAt: number;
  folders: Folder[];
  deletedFolders: { id: string; deletedAt: number }[];
}

export interface LocalBackupPayload {
  app: 'CanvasNote';
  schemaVersion: number;
  exportedAt: number;
  folders: Folder[];
  notebooks: Notebook[];
}

function loadAutoSyncEnabled(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_AUTO_SYNC_KEY);
    if (raw === 'false') return false;
  } catch {
    // ignore
  }
  return true;
}

function loadLastSyncAt(): number | null {
  try {
    const raw = localStorage.getItem(STORAGE_LAST_SYNC_KEY);
    if (raw) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return n;
    }
  } catch {
    // ignore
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
  private hasDirtyChanges = false;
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
    try {
      localStorage.setItem(STORAGE_AUTO_SYNC_KEY, String(enabled));
    } catch {
      // ignore
    }
    if (!enabled && this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.emitState();
  }

  /** ローカル編集が発生したことを通知し、省電力デバウンス自動同期を予約する */
  public notifyLocalChange(): void {
    this.hasDirtyChanges = true;
    if (!this.autoSyncEnabled || !isDriveLinkedFlag() || !navigator.onLine) {
      return;
    }
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (this.hasDirtyChanges && this.autoSyncEnabled && isDriveLinkedFlag()) {
        void this.syncNow({ interactive: false });
      }
    }, AUTO_SYNC_DEBOUNCE_MS);
  }

  /** ホーム画面へ戻ったタイミングなど、区切りの良い時点で未同期変更があれば即座に同期 */
  public flushIfDirty(): void {
    if (!this.hasDirtyChanges || !this.autoSyncEnabled || !isDriveLinkedFlag() || !navigator.onLine) {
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
    if (this.isSyncing) return null;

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
      const folderResult = await this.syncFolders(token, folderId, foldersFile);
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
            const uploaded = await upsertJsonFile(token, {
              folderId,
              fileName: `${localNb.id}${NOTEBOOK_FILE_SUFFIX}`,
              content: localNb,
              appProperties: {
                notebookId: localNb.id,
                localUpdatedAt: String(localNb.updatedAt),
              },
            });
            await putSyncMeta({
              id: localNb.id,
              kind: 'notebook',
              driveFileId: uploaded.id,
              lastSyncedUpdatedAt: localNb.updatedAt,
              lastSyncedAt: Date.now(),
            });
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
            const downloaded = await downloadJsonFile<Notebook>(token, remoteMeta.id);
            await putNotebookRaw(downloaded);
            await clearDeletedItem(nbId);
            await putSyncMeta({
              id: downloaded.id,
              kind: 'notebook',
              driveFileId: remoteMeta.id,
              lastSyncedUpdatedAt: downloaded.updatedAt,
              lastSyncedAt: Date.now(),
            });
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
            const uploaded = await upsertJsonFile(token, {
              folderId,
              existingFileId: remoteMeta.id,
              fileName: `${localNb.id}${NOTEBOOK_FILE_SUFFIX}`,
              content: localNb,
              appProperties: {
                notebookId: localNb.id,
                localUpdatedAt: String(localNb.updatedAt),
              },
            });
            await putSyncMeta({
              id: localNb.id,
              kind: 'notebook',
              driveFileId: uploaded.id,
              lastSyncedUpdatedAt: localNb.updatedAt,
              lastSyncedAt: Date.now(),
            });
            summary.uploaded++;
            continue;
          }

          if (!localChanged && remoteChanged) {
            // リモートのみ更新 → ダウンロード
            const downloaded = await downloadJsonFile<Notebook>(token, remoteMeta.id);
            await putNotebookRaw(downloaded);
            await putSyncMeta({
              id: downloaded.id,
              kind: 'notebook',
              driveFileId: remoteMeta.id,
              lastSyncedUpdatedAt: downloaded.updatedAt,
              lastSyncedAt: Date.now(),
            });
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
          await putNotebookRaw(winner);
          const winnerUploaded = await upsertJsonFile(token, {
            folderId,
            existingFileId: remoteMeta.id,
            fileName: `${winner.id}${NOTEBOOK_FILE_SUFFIX}`,
            content: winner,
            appProperties: {
              notebookId: winner.id,
              localUpdatedAt: String(winner.updatedAt),
            },
          });
          await putSyncMeta({
            id: winner.id,
            kind: 'notebook',
            driveFileId: winnerUploaded.id,
            lastSyncedUpdatedAt: winner.updatedAt,
            lastSyncedAt: Date.now(),
          });

          // 2. 競合コピーをローカル＆Driveに保存
          await putNotebookRaw(conflictCopy);
          const copyUploaded = await upsertJsonFile(token, {
            folderId,
            fileName: `${conflictCopy.id}${NOTEBOOK_FILE_SUFFIX}`,
            content: conflictCopy,
            appProperties: {
              notebookId: conflictCopy.id,
              localUpdatedAt: String(conflictCopy.updatedAt),
            },
          });
          await putSyncMeta({
            id: conflictCopy.id,
            kind: 'notebook',
            driveFileId: copyUploaded.id,
            lastSyncedUpdatedAt: conflictCopy.updatedAt,
            lastSyncedAt: Date.now(),
          });

          summary.conflictsCreated++;
          summary.uploaded++;
          localDataMutated = true;
        }
      }

      this.hasDirtyChanges = false;
      this.lastSyncAt = summary.syncedAt;
      this.lastSummary = summary;
      this.status = 'synced';
      try {
        localStorage.setItem(STORAGE_LAST_SYNC_KEY, String(summary.syncedAt));
      } catch {
        // ignore
      }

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
    }
  }

  private async syncFolders(
    token: string,
    driveFolderId: string,
    remoteFile?: DriveFileMeta,
  ): Promise<{ mutatedLocal: boolean; uploaded: boolean }> {
    const [localFolders, deletedList] = await Promise.all([
      listAllFolders(),
      listDeletedItems(),
    ]);
    const localDeletedFolders = new Map<string, number>(
      deletedList.filter((d) => d.kind === 'folder').map((d) => [d.id, d.deletedAt]),
    );

    const remotePayload: RemoteFoldersPayload = remoteFile
      ? await downloadJsonFile<RemoteFoldersPayload>(token, remoteFile.id).catch(() => ({
          schemaVersion: NOTE_SCHEMA_VERSION,
          updatedAt: 0,
          folders: [],
          deletedFolders: [],
        }))
      : {
          schemaVersion: NOTE_SCHEMA_VERSION,
          updatedAt: 0,
          folders: [],
          deletedFolders: [],
        };

    const remoteDeletedMap = new Map<string, number>(
      (remotePayload.deletedFolders ?? []).map((d) => [d.id, d.deletedAt]),
    );
    const mergedDeleted = new Map<string, number>(localDeletedFolders);
    for (const [id, ts] of remoteDeletedMap) {
      const existing = mergedDeleted.get(id) ?? 0;
      if (ts > existing) mergedDeleted.set(id, ts);
    }

    const localMap = new Map<string, Folder>(localFolders.map((f) => [f.id, f]));
    const remoteMap = new Map<string, Folder>(
      (remotePayload.folders ?? []).map((f) => [f.id, f]),
    );

    const mergedFolders: Folder[] = [];
    const allIds = new Set<string>([...localMap.keys(), ...remoteMap.keys()]);
    let mutatedLocal = false;

    for (const id of allIds) {
      const l = localMap.get(id);
      const r = remoteMap.get(id);
      const delAt = mergedDeleted.get(id) ?? 0;

      const latest =
        l && r ? (l.updatedAt >= r.updatedAt ? l : r) : (l ?? r)!;

      if (delAt >= latest.updatedAt) {
        if (l) {
          await deleteFolderRaw(id);
          mutatedLocal = true;
        }
        continue;
      }

      mergedFolders.push(latest);
      if (!l || latest.updatedAt > l.updatedAt) {
        await putFolderRaw(latest);
        mutatedLocal = true;
      }
    }

    const nextPayload: RemoteFoldersPayload = {
      schemaVersion: NOTE_SCHEMA_VERSION,
      updatedAt: Date.now(),
      folders: mergedFolders,
      deletedFolders: [...mergedDeleted.entries()].map(([id, deletedAt]) => ({
        id,
        deletedAt,
      })),
    };

    const needsUpload =
      !remoteFile ||
      JSON.stringify(remotePayload.folders) !== JSON.stringify(nextPayload.folders) ||
      JSON.stringify(remotePayload.deletedFolders ?? []) !==
        JSON.stringify(nextPayload.deletedFolders);

    if (needsUpload) {
      await upsertJsonFile(token, {
        folderId: driveFolderId,
        existingFileId: remoteFile?.id,
        fileName: FOLDERS_FILE_NAME,
        content: nextPayload,
        appProperties: {
          localUpdatedAt: String(nextPayload.updatedAt),
        },
      });
    }

    return { mutatedLocal, uploaded: needsUpload };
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

/** ローカル全データを1つのバックアップJSONファイルとしてダウンロードする（オフライン保険機能） */
export async function exportLocalBackupJson(): Promise<void> {
  const [notebooks, folders] = await Promise.all([listAllNotebooks(), listAllFolders()]);
  const payload: LocalBackupPayload = {
    app: 'CanvasNote',
    schemaVersion: NOTE_SCHEMA_VERSION,
    exportedAt: Date.now(),
    folders,
    notebooks,
  };
  const json = JSON.stringify(payload);
  const blob = new Blob([json], { type: 'application/json' });
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const fileName = `CanvasNote-backup-${y}${m}${d}.json`;

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** バックアップJSONファイルからノート・フォルダを復元（マージ）する */
export async function importLocalBackupJson(
  file: File,
): Promise<{ notebooksRestored: number; foldersRestored: number }> {
  const text = await file.text();
  const parsed = JSON.parse(text) as Partial<LocalBackupPayload>;
  if (parsed.app !== 'CanvasNote' || !Array.isArray(parsed.notebooks)) {
    throw new Error('CanvasNote のバックアップファイルではありません');
  }

  let foldersRestored = 0;
  if (Array.isArray(parsed.folders)) {
    for (const f of parsed.folders) {
      if (f && typeof f.id === 'string' && typeof f.name === 'string') {
        await putFolderRaw(f);
        foldersRestored++;
      }
    }
  }

  let notebooksRestored = 0;
  for (const nb of parsed.notebooks) {
    if (nb && typeof nb.id === 'string' && Array.isArray(nb.pages)) {
      await putNotebookRaw(nb);
      notebooksRestored++;
    }
  }

  return { notebooksRestored, foldersRestored };
}
