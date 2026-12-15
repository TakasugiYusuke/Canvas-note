import { db, listAllFolders, listAllNotebooks } from '../storage/db';
import {
  createDefaultBackground,
  createDefaultCamera,
  NOTE_SCHEMA_VERSION,
  type Folder,
  type Notebook,
  type Page,
} from '../types/note';
import { downloadBlob } from './download';

export interface LocalBackupPayload {
  app: 'CanvasNote';
  schemaVersion: number;
  exportedAt: number;
  folders: Folder[];
  notebooks: Notebook[];
}

/** フォルダレコードの軽量ランタイム検証（破損レコードを描画前に弾く） */
export function isValidFolder(value: unknown): value is Folder {
  if (!value || typeof value !== 'object') return false;
  const f = value as Record<string, unknown>;
  if (typeof f.id !== 'string' || f.id.trim().length === 0) return false;
  if (typeof f.name !== 'string') return false;
  if (f.parentId !== undefined && f.parentId !== null && typeof f.parentId !== 'string') {
    return false;
  }
  if (f.color !== undefined && typeof f.color !== 'string') return false;
  if (f.order !== undefined && (typeof f.order !== 'number' || !Number.isFinite(f.order))) {
    return false;
  }
  if (
    f.createdAt !== undefined &&
    (typeof f.createdAt !== 'number' || !Number.isFinite(f.createdAt))
  ) {
    return false;
  }
  if (
    f.updatedAt !== undefined &&
    (typeof f.updatedAt !== 'number' || !Number.isFinite(f.updatedAt))
  ) {
    return false;
  }
  return true;
}

/** ノートレコードの軽量ランタイム検証（ページ構造まで最低限確認する） */
export function isValidNotebook(value: unknown): value is Notebook {
  if (!value || typeof value !== 'object') return false;
  const nb = value as Record<string, unknown>;
  if (typeof nb.id !== 'string' || nb.id.trim().length === 0) return false;
  if (nb.title !== undefined && typeof nb.title !== 'string') return false;
  if (nb.mode !== undefined && nb.mode !== 'infinite' && nb.mode !== 'paged') return false;
  if (!Array.isArray(nb.pages)) return false;
  if (nb.activePageId !== undefined && typeof nb.activePageId !== 'string') return false;
  if (
    nb.createdAt !== undefined &&
    (typeof nb.createdAt !== 'number' || !Number.isFinite(nb.createdAt))
  ) {
    return false;
  }
  if (
    nb.updatedAt !== undefined &&
    (typeof nb.updatedAt !== 'number' || !Number.isFinite(nb.updatedAt))
  ) {
    return false;
  }
  if (
    nb.schemaVersion !== undefined &&
    (typeof nb.schemaVersion !== 'number' || !Number.isFinite(nb.schemaVersion))
  ) {
    return false;
  }
  if (
    nb.background !== undefined &&
    (typeof nb.background !== 'object' || nb.background === null || Array.isArray(nb.background))
  ) {
    return false;
  }
  if (
    nb.folderId !== undefined &&
    nb.folderId !== null &&
    typeof nb.folderId !== 'string'
  ) {
    return false;
  }
  for (const page of nb.pages) {
    if (!page || typeof page !== 'object') return false;
    const p = page as Record<string, unknown>;
    if (typeof p.id !== 'string' || p.id.length === 0) return false;
    if (p.strokes !== undefined && !Array.isArray(p.strokes)) return false;
    if (p.assets !== undefined && !Array.isArray(p.assets)) return false;
  }
  return true;
}

function normalizeFolder(folder: Folder): Folder {
  const now = Date.now();
  return {
    ...folder,
    parentId: folder.parentId ?? null,
    color: typeof folder.color === 'string' ? folder.color : '#2563eb',
    order: typeof folder.order === 'number' && Number.isFinite(folder.order) ? folder.order : 0,
    createdAt: Number.isFinite(folder.createdAt) ? folder.createdAt : now,
    updatedAt: Number.isFinite(folder.updatedAt) ? folder.updatedAt : now,
  };
}

function normalizePage(page: Page, index: number, fallbackTimestamp: number): Page {
  const fallback = createDefaultCamera();
  const camera =
    page.camera && typeof page.camera === 'object'
      ? {
          x: typeof page.camera.x === 'number' && Number.isFinite(page.camera.x) ? page.camera.x : fallback.x,
          y: typeof page.camera.y === 'number' && Number.isFinite(page.camera.y) ? page.camera.y : fallback.y,
          zoom:
            typeof page.camera.zoom === 'number' && Number.isFinite(page.camera.zoom)
              ? page.camera.zoom
              : fallback.zoom,
        }
      : fallback;
  return {
    ...page,
    order: typeof page.order === 'number' && Number.isFinite(page.order) ? page.order : index,
    sizePreset: page.sizePreset ?? 'infinite',
    strokes: Array.isArray(page.strokes) ? page.strokes : [],
    assets: Array.isArray(page.assets) ? page.assets : [],
    camera,
    createdAt: typeof page.createdAt === 'number' && Number.isFinite(page.createdAt) ? page.createdAt : fallbackTimestamp,
    updatedAt: typeof page.updatedAt === 'number' && Number.isFinite(page.updatedAt) ? page.updatedAt : fallbackTimestamp,
  };
}

function normalizeNotebook(notebook: Notebook): Notebook {
  const defaults = createDefaultBackground();
  const background =
    notebook.background && typeof notebook.background === 'object'
      ? {
          theme: notebook.background.theme ?? defaults.theme,
          pattern: notebook.background.pattern ?? defaults.pattern,
          gridSize:
            typeof notebook.background.gridSize === 'number' &&
            Number.isFinite(notebook.background.gridSize)
              ? notebook.background.gridSize
              : defaults.gridSize,
        }
      : defaults;
  const fallbackTimestamp = Number.isFinite(notebook.createdAt)
    ? notebook.createdAt
    : Date.now();
  const pages = notebook.pages.map((page, index) =>
    normalizePage(page, index, fallbackTimestamp),
  );
  const activePageId =
    pages.some((p) => p.id === notebook.activePageId)
      ? notebook.activePageId
      : (pages[0]?.id ?? notebook.activePageId);
  return {
    ...notebook,
    title: typeof notebook.title === 'string' && notebook.title ? notebook.title : '無題のノート',
    mode: notebook.mode === 'paged' ? 'paged' : 'infinite',
    background,
    folderId: notebook.folderId ?? null,
    isFavorite: Boolean(notebook.isFavorite),
    pages,
    activePageId,
    createdAt: Number.isFinite(notebook.createdAt) ? notebook.createdAt : Date.now(),
    updatedAt: Number.isFinite(notebook.updatedAt) ? notebook.updatedAt : Date.now(),
    schemaVersion:
      typeof notebook.schemaVersion === 'number' && Number.isFinite(notebook.schemaVersion)
        ? notebook.schemaVersion
        : NOTE_SCHEMA_VERSION,
  };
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
  downloadBlob(blob, fileName);
}

/** バックアップJSONファイルからノート・フォルダを復元（マージ）する */
export async function importLocalBackupJson(
  file: File,
): Promise<{ notebooksRestored: number; foldersRestored: number }> {
  const text = await file.text();
  let parsed: Partial<LocalBackupPayload>;
  try {
    parsed = JSON.parse(text) as Partial<LocalBackupPayload>;
  } catch {
    throw new Error('CanvasNote のバックアップファイルではありません');
  }
  if (!parsed || parsed.app !== 'CanvasNote' || !Array.isArray(parsed.notebooks)) {
    throw new Error('CanvasNote のバックアップファイルではありません');
  }

  const folders = (Array.isArray(parsed.folders) ? parsed.folders : [])
    .filter(isValidFolder)
    .map(normalizeFolder);
  const notebooks = parsed.notebooks.filter(isValidNotebook).map(normalizeNotebook);

  // アトミックに復元し、復元対象のトゥームストーン（削除記録）を解除する。
  await db.transaction('rw', db.notebooks, db.folders, db.deletedItems, async () => {
    if (folders.length > 0) {
      await db.folders.bulkPut(folders);
    }
    if (notebooks.length > 0) {
      await db.notebooks.bulkPut(notebooks);
    }
    const restoredIds = [
      ...folders.map((f) => f.id),
      ...notebooks.map((n) => n.id),
    ];
    if (restoredIds.length > 0) {
      await db.deletedItems.bulkDelete(restoredIds);
    }
  });

  return { notebooksRestored: notebooks.length, foldersRestored: folders.length };
}
