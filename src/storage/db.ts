import Dexie, { type EntityTable } from 'dexie';
import {
  createEmptyFolder,
  createEmptyNotebook,
  DEFAULT_GRID_SIZE,
  LEGACY_DEFAULT_GRID_SIZE,
  toNotebookSummary,
  type BackgroundSettings,
  type DeletedItemRecord,
  type Folder,
  type Notebook,
  type NotebookCover,
  type NotebookMode,
  type NotebookSummary,
  type PageOrientation,
  type PageSizePreset,
  type SyncMetaRecord,
} from '../types/note';

/** 画像・PDFページなどのバイナリ実体レコード */
export interface AssetBlobRecord {
  key: string;
  notebookId: string;
  blob: Blob;
  mimeType: string;
  createdAt: number;
}

class CanvasNoteDatabase extends Dexie {
  notebooks!: EntityTable<Notebook, 'id'>;
  assetBlobs!: EntityTable<AssetBlobRecord, 'key'>;
  folders!: EntityTable<Folder, 'id'>;
  syncMeta!: EntityTable<SyncMetaRecord, 'id'>;
  deletedItems!: EntityTable<DeletedItemRecord, 'id'>;

  constructor() {
    super('CanvasNoteDB');
    this.version(1).stores({
      notebooks: 'id, updatedAt, mode, title',
      assetBlobs: 'key, notebookId, createdAt',
    });
    this.version(2)
      .stores({
        notebooks: 'id, updatedAt, mode, title, folderId, isFavorite',
        assetBlobs: 'key, notebookId, createdAt',
        folders: 'id, parentId, order, updatedAt, name',
      })
      .upgrade(async (tx) => {
        await tx
          .table('notebooks')
          .toCollection()
          .modify((nb: Notebook) => {
            if (nb.folderId === undefined) nb.folderId = null;
            if (nb.isFavorite === undefined) nb.isFavorite = false;
          });
      });
    this.version(3).stores({
      notebooks: 'id, updatedAt, mode, title, folderId, isFavorite',
      assetBlobs: 'key, notebookId, createdAt',
      folders: 'id, parentId, order, updatedAt, name',
      syncMeta: 'id, kind, driveFileId, lastSyncedAt',
      deletedItems: 'id, kind, deletedAt',
    });
  }
}

export const db = new CanvasNoteDatabase();

export interface StoragePersistenceStatus {
  supported: boolean;
  persisted: boolean;
}

/**
 * ブラウザによる IndexedDB の自動削除を防ぐため、永続化ストレージを要求する。
 */
export async function requestPersistentStorage(): Promise<StoragePersistenceStatus> {
  if (typeof navigator === 'undefined' || !navigator.storage) {
    return { supported: false, persisted: false };
  }

  try {
    if (typeof navigator.storage.persisted === 'function') {
      const alreadyPersisted = await navigator.storage.persisted();
      if (alreadyPersisted) {
        return { supported: true, persisted: true };
      }
    }

    if (typeof navigator.storage.persist === 'function') {
      const granted = await navigator.storage.persist();
      return { supported: true, persisted: granted };
    }

    return { supported: false, persisted: false };
  } catch (error) {
    console.warn('[CanvasNote] navigator.storage.persist() failed:', error);
    return { supported: true, persisted: false };
  }
}

/** ノート一覧を更新日時の新しい順で取得する（軽量サマリー） */
export async function listNotebooks(): Promise<NotebookSummary[]> {
  const notebooks = await db.notebooks.orderBy('updatedAt').reverse().toArray();
  return notebooks.map(toNotebookSummary);
}

/** ノート一覧を更新日時の新しい順で取得する（サムネイル描画用フルデータ） */
export async function listAllNotebooks(): Promise<Notebook[]> {
  return db.notebooks.orderBy('updatedAt').reverse().toArray();
}

/** 指定IDのノートを読み込む */
export async function getNotebook(id: string): Promise<Notebook | undefined> {
  const nb = await db.notebooks.get(id);
  if (!nb) return undefined;
  // 旧デフォルト(32px)のままの既存ノートは新しい5mm方眼(19px)へ自動正規化する
  if (!nb.background.gridSize || nb.background.gridSize === LEGACY_DEFAULT_GRID_SIZE) {
    return {
      ...nb,
      background: {
        ...nb.background,
        gridSize: DEFAULT_GRID_SIZE,
      },
    };
  }
  return nb;
}

/** 新規ノートを作成して IndexedDB に保存する */
export async function createNotebook(options?: {
  title?: string;
  mode?: NotebookMode;
  background?: Partial<BackgroundSettings>;
  cover?: NotebookCover;
  folderId?: string | null;
  isFavorite?: boolean;
  pageSizePreset?: PageSizePreset;
  pageOrientation?: PageOrientation;
}): Promise<Notebook> {
  const notebook = createEmptyNotebook(options);
  await db.notebooks.put(notebook);
  return notebook;
}

/** ノートを保存（新規作成・上書き更新）する */
export async function saveNotebook(notebook: Notebook): Promise<Notebook> {
  const updated: Notebook = {
    ...notebook,
    updatedAt: Date.now(),
  };
  await db.notebooks.put(updated);
  return updated;
}

/** ノートと紐づくアセットBlobをまとめて削除する（同期用トゥームストーンも記録） */
export async function deleteNotebook(id: string): Promise<void> {
  const now = Date.now();
  await db.transaction('rw', db.notebooks, db.assetBlobs, db.deletedItems, async () => {
    await db.notebooks.delete(id);
    await db.assetBlobs.where('notebookId').equals(id).delete();
    await db.deletedItems.put({ id, kind: 'notebook', deletedAt: now });
  });
}

/**
 * ノートをアトミックに読み書き更新する。
 * 現在の値をトランザクション内で読み直してから updater を適用するため、
 * 連続した更新でも競合して変更を取りこぼすことがない。
 */
export async function updateNotebook(
  id: string,
  updater: (current: Notebook) => Notebook,
): Promise<Notebook | null> {
  return db.transaction('rw', db.notebooks, async () => {
    const current = await db.notebooks.get(id);
    if (!current) return null;
    const updated: Notebook = {
      ...updater(current),
      id,
      updatedAt: Date.now(),
    };
    await db.notebooks.put(updated);
    return updated;
  });
}

/** ノートのお気に入り状態をトグルする */
export async function toggleNotebookFavorite(id: string): Promise<Notebook | null> {
  return updateNotebook(id, (current) => ({ ...current, isFavorite: !current.isFavorite }));
}

/** ノートの所属フォルダを変更する */
export async function moveNotebookToFolder(
  id: string,
  folderId: string | null,
): Promise<Notebook | null> {
  return updateNotebook(id, (current) => ({ ...current, folderId }));
}

/** ノートの表紙デザインを更新する */
export async function updateNotebookCover(
  id: string,
  cover: NotebookCover,
): Promise<Notebook | null> {
  return updateNotebook(id, (current) => ({ ...current, cover }));
}

// ---- フォルダ管理（Task 8） ----

/** 全フォルダ一覧を order / 名前順で取得する */
export async function listAllFolders(): Promise<Folder[]> {
  const folders = await db.folders.toArray();
  return folders.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'ja'));
}

/** 新規フォルダを作成して保存する */
export async function createFolder(options: {
  name: string;
  parentId?: string | null;
  color?: string;
}): Promise<Folder> {
  const existing = await db.folders.toArray();
  const folder = createEmptyFolder({
    ...options,
    order: existing.length,
  });
  await db.folders.put(folder);
  return folder;
}

/** フォルダを更新保存する */
export async function saveFolder(folder: Folder): Promise<Folder> {
  const updated: Folder = {
    ...folder,
    updatedAt: Date.now(),
  };
  await db.folders.put(updated);
  return updated;
}

/**
 * フォルダを削除する（Task 8 決定 2: A）。
 * 配下のノートおよび直下サブフォルダはルート（未分類: null）へ安全に移動し、ノート自体は削除しない。
 */
export async function deleteFolderMoveChildrenToRoot(folderId: string): Promise<void> {
  const now = Date.now();
  await db.transaction('rw', db.folders, db.notebooks, db.deletedItems, async () => {
    const childFolders = await db.folders.where('parentId').equals(folderId).toArray();
    for (const child of childFolders) {
      await db.folders.put({ ...child, parentId: null, updatedAt: now });
    }

    const childNotebooks = await db.notebooks.where('folderId').equals(folderId).toArray();
    for (const nb of childNotebooks) {
      await db.notebooks.put({ ...nb, folderId: null, updatedAt: now });
    }

    await db.folders.delete(folderId);
    await db.deletedItems.put({ id: folderId, kind: 'folder', deletedAt: now });
  });
}

// ---- Googleドライブ同期用ヘルパー（Task 9） ----

export async function listSyncMeta(): Promise<SyncMetaRecord[]> {
  return db.syncMeta.toArray();
}

export async function putSyncMeta(record: SyncMetaRecord): Promise<void> {
  await db.syncMeta.put(record);
}

export async function deleteSyncMeta(id: string): Promise<void> {
  await db.syncMeta.delete(id);
}

export async function listDeletedItems(): Promise<DeletedItemRecord[]> {
  return db.deletedItems.toArray();
}

export async function clearDeletedItem(id: string): Promise<void> {
  await db.deletedItems.delete(id);
}

/** 同期ダウンロード時に updatedAt を書き換えずにそのまま保存する */
export async function putNotebookRaw(notebook: Notebook): Promise<void> {
  await db.notebooks.put(notebook);
}

/** 同期ダウンロード時に updatedAt を書き換えずにフォルダを保存する */
export async function putFolderRaw(folder: Folder): Promise<void> {
  await db.folders.put(folder);
}

/** 同期反映による削除（トゥームストーンを増やさない） */
export async function deleteNotebookRaw(id: string): Promise<void> {
  await db.transaction('rw', db.notebooks, db.assetBlobs, db.syncMeta, async () => {
    await db.notebooks.delete(id);
    await db.assetBlobs.where('notebookId').equals(id).delete();
    await db.syncMeta.delete(id);
  });
}

/** 同期反映によるフォルダ削除（トゥームストーンを増やさない。配下はルートへ移動して孤児参照を残さない） */
export async function deleteFolderRaw(id: string): Promise<void> {
  await db.transaction('rw', db.folders, db.notebooks, async () => {
    const childFolders = await db.folders.where('parentId').equals(id).toArray();
    for (const child of childFolders) {
      await db.folders.put({ ...child, parentId: null });
    }

    const childNotebooks = await db.notebooks.where('folderId').equals(id).toArray();
    for (const nb of childNotebooks) {
      await db.notebooks.put({ ...nb, folderId: null });
    }

    await db.folders.delete(id);
  });
}

/** アセットのバイナリ実体を保存する */
export async function saveAssetBlob(record: AssetBlobRecord): Promise<void> {
  await db.assetBlobs.put(record);
}

/** アセットのバイナリ実体を取得する */
export async function getAssetBlob(key: string): Promise<AssetBlobRecord | undefined> {
  return db.assetBlobs.get(key);
}

export interface AutoSaver {
  /** デバウンス付きで自動保存を予約する */
  schedule: (notebook: Notebook) => void;
  /** 予約中の保存を即時実行する */
  flush: () => Promise<Notebook | null>;
  /** 予約中のタイマーを取り消す */
  cancel: () => void;
}

/**
 * 描画中や入力中の頻繁な変更をまとめて保存するための自動保存コントローラ。
 */
export function createAutoSaver(
  delayMs = 400,
  callbacks?: {
    onSaving?: () => void;
    onSaved?: (notebook: Notebook) => void;
    onError?: (error: unknown) => void;
  },
): AutoSaver {
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let pendingNotebook: Notebook | null = null;
  // 直列化された保存チェーン。常に成功/失敗を吸収した Promise を保持し、
  // 次の commit は必ず前の保存の完了後に実行される。
  let chainTail: Promise<void> = Promise.resolve();
  let inFlight: Promise<Notebook | null> | null = null;

  const commit = async (): Promise<Notebook | null> => {
    if (!pendingNotebook) return null;
    const target = pendingNotebook;
    pendingNotebook = null;
    callbacks?.onSaving?.();
    try {
      const saved = await saveNotebook(target);
      callbacks?.onSaved?.(saved);
      return saved;
    } catch (error) {
      callbacks?.onError?.(error);
      throw error;
    }
  };

  // commit を単一チェーンへ積む。実行時点で最新の pendingNotebook を保存するため、
  // 連続 schedule や schedule と flush の競合でも書き順が逆転することはない。
  const enqueueCommit = (): Promise<Notebook | null> => {
    const task: Promise<Notebook | null> = chainTail.then(() => commit());
    chainTail = task.then(
      () => undefined,
      () => undefined,
    );
    inFlight = task;
    task.then(
      () => {
        if (inFlight === task) inFlight = null;
      },
      () => {
        if (inFlight === task) inFlight = null;
      },
    );
    return task;
  };

  const clearTimer = (): void => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  return {
    schedule(notebook: Notebook) {
      pendingNotebook = notebook;
      clearTimer();
      timerId = setTimeout(() => {
        timerId = null;
        // タイマー経由の失敗は onError で通知済みのため、ここで握り潰して
        // unhandled rejection にならないようにする。
        enqueueCommit().catch(() => undefined);
      }, delayMs);
    },

    async flush() {
      clearTimer();
      let lastSaved: Notebook | null = null;
      let hasError = false;
      let firstError: unknown = undefined;

      // 実行中の保存を待ち、保存中に新たに予約された pending も漏れなく保存する。
      while (inFlight || pendingNotebook) {
        if (!inFlight && pendingNotebook) {
          clearTimer();
          enqueueCommit();
        }
        const current = inFlight;
        if (!current) break;
        try {
          const saved = await current;
          if (saved) lastSaved = saved;
        } catch (error) {
          if (!hasError) {
            hasError = true;
            firstError = error;
          }
        }
        if (inFlight === current) {
          inFlight = null;
        }
      }

      if (hasError) {
        throw firstError;
      }
      return lastSaved;
    },

    cancel() {
      clearTimer();
      pendingNotebook = null;
    },
  };
}
