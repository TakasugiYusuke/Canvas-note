import type {
  BackgroundPattern,
  BackgroundTheme,
  CoverPattern,
  Folder,
  Notebook,
  NotebookMode,
  PageOrientation,
  PageSizePreset,
} from '../../types/note';

export type HomeFilterMode = 'all' | 'favorites' | NotebookMode;
export type HomeSortBy = 'updatedAt' | 'createdAt' | 'title';

export interface HomeSyncBadge {
  status: 'disconnected' | 'idle' | 'syncing' | 'synced' | 'offline' | 'error';
  label: string;
}

export const PATTERN_LABELS: Record<BackgroundPattern, string> = {
  blank: '無地',
  grid: '方眼',
  dot: 'ドット',
  ruled: '罫線',
};

export const THEME_LABELS: Record<BackgroundTheme, string> = {
  white: '白',
  cream: 'クリーム',
  dark: 'ダーク',
};

/** dataset 値の型ガード（unsafe cast を避ける） */
export function isHomeFilterMode(value: string | undefined): value is HomeFilterMode {
  return value === 'all' || value === 'favorites' || value === 'paged' || value === 'infinite';
}

export function isHomeSortBy(value: string | undefined): value is HomeSortBy {
  return value === 'updatedAt' || value === 'createdAt' || value === 'title';
}

export function isBackgroundTheme(value: string | undefined): value is BackgroundTheme {
  return value === 'white' || value === 'cream' || value === 'dark';
}

export function isBackgroundPattern(value: string | undefined): value is BackgroundPattern {
  return value === 'blank' || value === 'grid' || value === 'dot' || value === 'ruled';
}

export function isCoverPattern(value: string | undefined): value is CoverPattern {
  return value === 'solid' || value === 'grid' || value === 'band' || value === 'minimal';
}

export function isPageSizePreset(value: string | undefined): value is PageSizePreset {
  return (
    value === 'infinite' || value === 'a4' || value === 'b5' || value === 'letter' || value === 'custom'
  );
}

export function isPageOrientation(value: string | undefined): value is PageOrientation {
  return value === 'portrait' || value === 'landscape';
}

export function isNotebookMode(value: string | undefined): value is NotebookMode {
  return value === 'paged' || value === 'infinite';
}

export function formatRelativeTime(ms: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return 'たった今';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}時間前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay}日前`;
  return new Date(ms).toLocaleDateString('ja-JP', {
    month: 'numeric',
    day: 'numeric',
  });
}

/** ルートから対象フォルダまでのパンくず配列を構築 */
export function getBreadcrumbs(
  folders: Folder[],
  currentFolderId: string | null,
): Folder[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const trail: Folder[] = [];
  const visited = new Set<string>();
  let currId = currentFolderId;
  while (currId && !visited.has(currId)) {
    visited.add(currId);
    const fld = byId.get(currId);
    if (!fld) break;
    trail.unshift(fld);
    currId = fld.parentId;
  }
  return trail;
}

/** 指定フォルダ（および配下サブフォルダ）に属するノート数を再帰集計 */
export function countNotebooksInSubtree(
  notebooks: Notebook[],
  folders: Folder[],
  folderId: string,
): number {
  const descendantIds = new Set<string>([folderId]);
  let added = true;
  while (added) {
    added = false;
    for (const f of folders) {
      if (f.parentId && descendantIds.has(f.parentId) && !descendantIds.has(f.id)) {
        descendantIds.add(f.id);
        added = true;
      }
    }
  }
  return notebooks.filter((nb) => nb.folderId && descendantIds.has(nb.folderId)).length;
}

/**
 * フォルダ一覧を階層インデント付きのフラット配列へ展開（移動モーダル用）。
 * excludeFolderId が指定された場合はそのフォルダと配下を除外する。
 */
export function flattenFolders(
  folders: Folder[],
  excludeFolderId?: string | null,
): Array<{ folder: Folder; depth: number }> {
  const result: Array<{ folder: Folder; depth: number }> = [];
  const exclude = excludeFolderId ?? null;
  const walk = (parentId: string | null, depth: number, visited: Set<string>) => {
    const children = folders
      .filter((f) => (f.parentId ?? null) === parentId)
      .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'ja'));
    for (const child of children) {
      if (visited.has(child.id)) continue;
      if (exclude !== null && child.id === exclude) continue;
      visited.add(child.id);
      result.push({ folder: child, depth });
      walk(child.id, depth + 1, visited);
    }
  };
  walk(null, 0, new Set());
  return result;
}

export function isCrossFolderMode(filterMode: HomeFilterMode, searchQuery: string): boolean {
  return searchQuery.trim().length > 0 || filterMode === 'favorites';
}

export function getVisibleFolders(
  folders: Folder[],
  currentFolderId: string | null,
  filterMode: HomeFilterMode,
  searchQuery: string,
): Folder[] {
  if (isCrossFolderMode(filterMode, searchQuery)) return [];
  const targetParent = currentFolderId;
  return folders
    .filter((f) => (f.parentId ?? null) === targetParent)
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'ja'));
}

/**
 * 絞り込み・検索・並び替えを適用したノート一覧を返す。
 * folders が渡された場合はフォルダ名でも検索する（後方互換のため省略時はタイトルのみ）。
 */
export function getFilteredNotebooks(
  notebooks: Notebook[],
  currentFolderId: string | null,
  filterMode: HomeFilterMode,
  searchQuery: string,
  sortBy: HomeSortBy,
  folders?: Folder[],
): Notebook[] {
  const q = searchQuery.trim().toLowerCase();
  const crossFolder = isCrossFolderMode(filterMode, searchQuery);
  const folderNameById = folders ? new Map(folders.map((f) => [f.id, f.name])) : undefined;

  const filtered = notebooks.filter((nb) => {
    if (!crossFolder) {
      const nbFolder = nb.folderId ?? null;
      if (nbFolder !== currentFolderId) {
        return false;
      }
    }

    if (filterMode === 'favorites' && !nb.isFavorite) {
      return false;
    }
    if ((filterMode === 'paged' || filterMode === 'infinite') && nb.mode !== filterMode) {
      return false;
    }

    if (q) {
      const folderName = nb.folderId ? (folderNameById?.get(nb.folderId) ?? '') : '';
      const matchTitle = nb.title.toLowerCase().includes(q);
      const matchFolder = folderName.toLowerCase().includes(q);
      if (!matchTitle && !matchFolder) return false;
    }
    return true;
  });

  return filtered.sort((a, b) => {
    if (sortBy === 'title') {
      return a.title.localeCompare(b.title, 'ja');
    }
    if (sortBy === 'createdAt') {
      return b.createdAt - a.createdAt;
    }
    return b.updatedAt - a.updatedAt;
  });
}
