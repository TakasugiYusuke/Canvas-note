import Dexie, { type EntityTable } from 'dexie';
import {
  createEmptyNotebook,
  toNotebookSummary,
  type BackgroundSettings,
  type Notebook,
  type NotebookCover,
  type NotebookMode,
  type NotebookSummary,
  type PageOrientation,
  type PageSizePreset,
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

  constructor() {
    super('CanvasNoteDB');
    this.version(1).stores({
      notebooks: 'id, updatedAt, mode, title',
      assetBlobs: 'key, notebookId, createdAt',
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
  return db.notebooks.get(id);
}

/** 新規ノートを作成して IndexedDB に保存する */
export async function createNotebook(options?: {
  title?: string;
  mode?: NotebookMode;
  background?: Partial<BackgroundSettings>;
  cover?: NotebookCover;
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

/** ノートと紐づくアセットBlobをまとめて削除する */
export async function deleteNotebook(id: string): Promise<void> {
  await db.transaction('rw', db.notebooks, db.assetBlobs, async () => {
    await db.notebooks.delete(id);
    await db.assetBlobs.where('notebookId').equals(id).delete();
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

  return {
    schedule(notebook: Notebook) {
      pendingNotebook = notebook;
      if (timerId !== null) {
        clearTimeout(timerId);
      }
      timerId = setTimeout(() => {
        timerId = null;
        void commit();
      }, delayMs);
    },

    async flush() {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      return commit();
    },

    cancel() {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      pendingNotebook = null;
    },
  };
}
