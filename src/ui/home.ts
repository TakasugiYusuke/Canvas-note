import {
  createDefaultCover,
  PAGE_SIZE_PRESETS,
  type BackgroundPattern,
  type BackgroundSettings,
  type BackgroundTheme,
  type CoverPattern,
  type Folder,
  type Notebook,
  type NotebookCover,
  type NotebookMode,
  type PageOrientation,
  type PageSizePreset,
} from '../types/note';
import {
  compressCoverImageFile,
  COVER_COLORS,
  COVER_PATTERNS,
  FOLDER_COLORS,
  renderCoverPreviewHtml,
} from './coverDesign';
import { buildPagePreviewSvg } from './pagesModal';
import { getThemeTokens } from './theme';

export type HomeFilterMode = 'all' | 'favorites' | NotebookMode;
export type HomeSortBy = 'updatedAt' | 'createdAt' | 'title';

export interface HomeSyncBadge {
  status: 'disconnected' | 'idle' | 'syncing' | 'synced' | 'offline' | 'error';
  label: string;
}

export interface HomeViewCallbacks {
  onOpenNotebook: (id: string) => void;
  onCreateNotebook: (options: {
    title: string;
    mode: NotebookMode;
    background: BackgroundSettings;
    cover: NotebookCover;
    folderId: string | null;
    pageSizePreset?: PageSizePreset;
    pageOrientation?: PageOrientation;
  }) => void;
  onRenameNotebook: (id: string, nextTitle: string) => void;
  onDeleteNotebook: (id: string) => void;
  onToggleFavorite: (id: string) => void;
  onMoveNotebook: (id: string, folderId: string | null) => void;
  onUpdateCover: (id: string, cover: NotebookCover) => void;
  onCreateFolder: (options: { name: string; parentId: string | null; color: string }) => void;
  onUpdateFolder: (folder: Folder) => void;
  onDeleteFolder: (folderId: string) => void;
  onOpenSyncModal?: () => void;
}

export interface HomeViewState {
  notebooks: Notebook[];
  folders: Folder[];
  currentFolderId: string | null;
  filterMode: HomeFilterMode;
  sortBy: HomeSortBy;
  searchQuery: string;
  syncBadge?: HomeSyncBadge;
}

const PATTERN_LABELS: Record<BackgroundPattern, string> = {
  blank: '無地',
  grid: '方眼',
  dot: 'ドット',
  ruled: '罫線',
};

const THEME_LABELS: Record<BackgroundTheme, string> = {
  white: '白',
  cream: 'クリーム',
  dark: 'ダーク',
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatRelativeTime(ms: number): string {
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

function buildPaperPreviewStyle(bg: BackgroundSettings): string {
  const tokens = getThemeTokens(bg.theme);
  const size = 16;

  if (bg.pattern === 'grid') {
    return `background-color: ${tokens.canvasBg}; background-image: linear-gradient(to right, ${tokens.patternLine} 1px, transparent 1px), linear-gradient(to bottom, ${tokens.patternLine} 1px, transparent 1px); background-size: ${size}px ${size}px;`;
  }
  if (bg.pattern === 'dot') {
    return `background-color: ${tokens.canvasBg}; background-image: radial-gradient(${tokens.patternDot} 1.1px, transparent 1.1px); background-size: ${size}px ${size}px;`;
  }
  if (bg.pattern === 'ruled') {
    return `background-color: ${tokens.canvasBg}; background-image: linear-gradient(to bottom, transparent ${size - 1}px, ${tokens.patternLine} ${size - 1}px); background-size: 100% ${size}px;`;
  }
  return `background-color: ${tokens.canvasBg};`;
}

function buildStrokePreviewSvg(notebook: Notebook): string {
  const firstPage = notebook.pages[0];
  if (!firstPage) return '';
  return buildPagePreviewSvg(firstPage, notebook.background);
}

/**
 * ホーム画面（ノートライブラリ・フォルダ階層・お気に入り・表紙管理ビュー）
 */
export class HomeView {
  private readonly container: HTMLElement;
  private readonly callbacks: HomeViewCallbacks;
  private state: HomeViewState;

  // 新規ノート作成モーダル状態
  private isCreateModalOpen = false;
  private draftTitle = '';
  private draftMode: NotebookMode = 'paged';
  private draftPageSize: Exclude<PageSizePreset, 'infinite' | 'custom'> = 'a4';
  private draftPageOrientation: PageOrientation = 'portrait';
  private draftTheme: BackgroundTheme = 'white';
  private draftPattern: BackgroundPattern = 'grid';
  private draftCoverEnabled = true;
  private draftCoverColor: string = COVER_COLORS[0].value;
  private draftCoverPattern: CoverPattern = 'band';
  private draftCoverImageDataUrl: string | undefined = undefined;

  // フォルダ作成・編集モーダル状態
  private folderModalMode: 'none' | 'create' | 'edit' = 'none';
  private editingFolder: Folder | null = null;
  private draftFolderName = '';
  private draftFolderColor: string = FOLDER_COLORS[0].value;
  private deletingFolderId: string | null = null;

  // ノートのフォルダ移動モーダル状態
  private movingNotebookId: string | null = null;

  // 既存ノートの表紙編集モーダル状態
  private editingCoverNotebookId: string | null = null;
  private editCoverDraft: NotebookCover | null = null;

  private deletingId: string | null = null;
  private renamingId: string | null = null;

  constructor(
    container: HTMLElement,
    callbacks: HomeViewCallbacks,
    initialNotebooks: Notebook[],
    initialFolders: Folder[] = [],
    initialSyncBadge?: HomeSyncBadge,
  ) {
    this.container = container;
    this.callbacks = callbacks;
    this.state = {
      notebooks: initialNotebooks,
      folders: initialFolders,
      currentFolderId: null,
      filterMode: 'all',
      sortBy: 'updatedAt',
      searchQuery: '',
      syncBadge: initialSyncBadge,
    };
    this.render();
  }

  public updateData(notebooks: Notebook[], folders: Folder[]): void {
    this.state.notebooks = notebooks;
    this.state.folders = folders;
    if (
      this.state.currentFolderId &&
      !folders.some((f) => f.id === this.state.currentFolderId)
    ) {
      this.state.currentFolderId = null;
    }
    this.render();
  }

  public updateNotebooks(notebooks: Notebook[]): void {
    this.state.notebooks = notebooks;
    this.render();
  }

  public updateSyncBadge(badge: HomeSyncBadge): void {
    this.state.syncBadge = badge;
    this.render();
  }

  public destroy(): void {
    this.container.innerHTML = '';
  }

  private getFolderById(id: string | null): Folder | undefined {
    if (!id) return undefined;
    return this.state.folders.find((f) => f.id === id);
  }

  /** ルートから現在フォルダまでのパンくず配列を構築 */
  private getBreadcrumbs(): Folder[] {
    const trail: Folder[] = [];
    const visited = new Set<string>();
    let currId = this.state.currentFolderId;
    while (currId && !visited.has(currId)) {
      visited.add(currId);
      const fld = this.getFolderById(currId);
      if (!fld) break;
      trail.unshift(fld);
      currId = fld.parentId;
    }
    return trail;
  }

  /** 指定フォルダ（および配下サブフォルダ）に属するノート数を再帰集計 */
  private countNotebooksInSubtree(folderId: string): number {
    const descendantIds = new Set<string>([folderId]);
    let added = true;
    while (added) {
      added = false;
      for (const f of this.state.folders) {
        if (f.parentId && descendantIds.has(f.parentId) && !descendantIds.has(f.id)) {
          descendantIds.add(f.id);
          added = true;
        }
      }
    }
    return this.state.notebooks.filter((nb) => nb.folderId && descendantIds.has(nb.folderId))
      .length;
  }

  /** フォルダ一覧を階層インデント付きのフラット配列へ展開（移動モーダル用） */
  private getFlattenedFolders(): { folder: Folder; depth: number }[] {
    const result: { folder: Folder; depth: number }[] = [];
    const walk = (parentId: string | null, depth: number, visited: Set<string>) => {
      const children = this.state.folders
        .filter((f) => (f.parentId ?? null) === parentId)
        .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'ja'));
      for (const child of children) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        result.push({ folder: child, depth });
        walk(child.id, depth + 1, visited);
      }
    };
    walk(null, 0, new Set());
    return result;
  }

  private isCrossFolderMode(): boolean {
    return this.state.searchQuery.trim().length > 0 || this.state.filterMode === 'favorites';
  }

  private getVisibleFolders(): Folder[] {
    if (this.isCrossFolderMode()) return [];
    const targetParent = this.state.currentFolderId;
    return this.state.folders
      .filter((f) => (f.parentId ?? null) === targetParent)
      .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'ja'));
  }

  private getFilteredNotebooks(): Notebook[] {
    const q = this.state.searchQuery.trim().toLowerCase();
    const crossFolder = this.isCrossFolderMode();

    const filtered = this.state.notebooks.filter((nb) => {
      if (!crossFolder) {
        const nbFolder = nb.folderId ?? null;
        if (nbFolder !== this.state.currentFolderId) {
          return false;
        }
      }

      if (this.state.filterMode === 'favorites' && !nb.isFavorite) {
        return false;
      }
      if (
        (this.state.filterMode === 'paged' || this.state.filterMode === 'infinite') &&
        nb.mode !== this.state.filterMode
      ) {
        return false;
      }

      if (q) {
        const folderName = nb.folderId ? (this.getFolderById(nb.folderId)?.name ?? '') : '';
        const matchTitle = nb.title.toLowerCase().includes(q);
        const matchFolder = folderName.toLowerCase().includes(q);
        if (!matchTitle && !matchFolder) return false;
      }
      return true;
    });

    return filtered.sort((a, b) => {
      if (this.state.sortBy === 'title') {
        return a.title.localeCompare(b.title, 'ja');
      }
      if (this.state.sortBy === 'createdAt') {
        return b.createdAt - a.createdAt;
      }
      return b.updatedAt - a.updatedAt;
    });
  }

  private buildDefaultNotebookTitle(): string {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}/${m}/${d} ノート`;
  }

  private openCreateModal(): void {
    this.isCreateModalOpen = true;
    this.draftTitle = this.buildDefaultNotebookTitle();
    this.draftMode = 'paged';
    this.draftPageSize = 'a4';
    this.draftPageOrientation = 'portrait';
    this.draftTheme = 'white';
    this.draftPattern = 'grid';
    this.draftCoverEnabled = true;
    this.draftCoverColor = COVER_COLORS[0].value;
    this.draftCoverPattern = 'band';
    this.draftCoverImageDataUrl = undefined;
    this.render();
  }

  private closeCreateModal(): void {
    this.isCreateModalOpen = false;
    this.render();
  }

  private openCreateFolderModal(): void {
    this.folderModalMode = 'create';
    this.editingFolder = null;
    this.draftFolderName = '';
    this.draftFolderColor = FOLDER_COLORS[0].value;
    this.render();
  }

  private openEditFolderModal(folder: Folder): void {
    this.folderModalMode = 'edit';
    this.editingFolder = folder;
    this.draftFolderName = folder.name;
    this.draftFolderColor = folder.color || FOLDER_COLORS[0].value;
    this.render();
  }

  private openCoverEditModal(notebook: Notebook): void {
    this.editingCoverNotebookId = notebook.id;
    const base = notebook.cover ?? createDefaultCover(notebook.mode);
    this.editCoverDraft = { ...base };
    this.render();
  }

  private renderSyncButton(): string {
    if (!this.callbacks.onOpenSyncModal) return '';
    const badge = this.state.syncBadge ?? { status: 'disconnected', label: 'Drive同期' };
    const dotColor =
      badge.status === 'synced'
        ? 'bg-emerald-500'
        : badge.status === 'syncing'
          ? 'bg-blue-500 animate-pulse'
          : badge.status === 'error'
            ? 'bg-red-500'
            : badge.status === 'offline'
              ? 'bg-amber-500'
              : 'bg-slate-400';

    return `
      <button
        type="button"
        data-open-sync
        title="Googleドライブ同期設定"
        class="cn-btn shrink-0 h-9 px-2.5 sm:px-3 rounded-lg bg-white border border-slate-200/90 hover:bg-slate-50 text-slate-700 text-xs sm:text-sm font-medium inline-flex items-center gap-1.5"
      >
        <span class="w-2 h-2 rounded-full ${dotColor}"></span>
        <span class="hidden sm:inline">${escapeHtml(badge.label)}</span>
      </button>
    `;
  }

  private render(): void {
    const visibleFolders = this.getVisibleFolders();
    const filteredNotebooks = this.getFilteredNotebooks();
    const breadcrumbs = this.getBreadcrumbs();
    const currentFolder = this.getFolderById(this.state.currentFolderId);
    const crossFolder = this.isCrossFolderMode();

    const headingText = this.state.searchQuery.trim()
      ? `「${this.state.searchQuery.trim()}」の検索結果`
      : this.state.filterMode === 'favorites'
        ? 'お気に入りのノート'
        : currentFolder
          ? currentFolder.name
          : 'すべてのノート';

    this.container.innerHTML = `
      <div class="min-h-full flex flex-col" style="background-color: var(--home-bg); color: var(--home-text);">
        <header class="sticky top-0 z-20 border-b backdrop-blur-md" style="background-color: rgba(246, 247, 249, 0.92); border-color: var(--home-border);">
          <div class="max-w-6xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-2.5">
            <button
              type="button"
              data-nav-folder=""
              class="flex items-center gap-2.5 shrink-0 text-left focus:outline-none"
            >
              <div class="w-8 h-8 rounded-lg flex items-center justify-center bg-slate-900 text-white" aria-hidden="true">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 19l7-7 3 3-7 7-3-3z"></path>
                  <path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"></path>
                  <path d="M2 2l7.586 7.586"></path>
                </svg>
              </div>
              <span class="text-lg font-bold tracking-tight text-slate-900 hidden sm:inline">CanvasNote</span>
            </button>

            <div class="flex items-center gap-2 flex-1 justify-end">
              <div class="relative flex-1 max-w-xs">
                <svg class="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <circle cx="11" cy="11" r="8"></circle>
                  <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
                </svg>
                <input
                  type="search"
                  data-search-input
                  value="${escapeHtml(this.state.searchQuery)}"
                  placeholder="ノート・フォルダを検索"
                  aria-label="ノート・フォルダを検索"
                  class="w-full h-9 pl-9 pr-3 text-sm rounded-lg bg-white border border-slate-200/90 text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
                />
              </div>

              ${this.renderSyncButton()}

              <button
                type="button"
                data-open-create-folder
                title="新しいフォルダ"
                class="cn-btn shrink-0 h-9 px-2.5 sm:px-3 rounded-lg bg-white border border-slate-200/90 hover:bg-slate-50 text-slate-700 text-sm font-medium inline-flex items-center gap-1.5"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                  <line x1="12" y1="11" x2="12" y2="17"></line>
                  <line x1="9" y1="14" x2="15" y2="14"></line>
                </svg>
                <span class="hidden md:inline">フォルダ</span>
              </button>

              <button
                type="button"
                data-open-create
                class="cn-btn shrink-0 h-9 px-3 sm:px-3.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium inline-flex items-center gap-1.5"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
                  <line x1="12" y1="5" x2="12" y2="19"></line>
                  <line x1="5" y1="12" x2="19" y2="12"></line>
                </svg>
                <span>新しいノート</span>
              </button>
            </div>
          </div>
        </header>

        <main class="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-5 sm:py-7 space-y-6">
          <!-- パンくずリスト -->
          ${
            breadcrumbs.length > 0 && !crossFolder
              ? `
                <nav aria-label="フォルダ階層" class="flex items-center flex-wrap gap-1.5 text-sm text-slate-500">
                  <button
                    type="button"
                    data-nav-folder=""
                    class="cn-btn px-2 py-0.5 rounded-md hover:bg-slate-200/70 hover:text-slate-900 font-medium"
                  >すべてのノート</button>
                  ${breadcrumbs
                    .map((fld, idx) => {
                      const isLast = idx === breadcrumbs.length - 1;
                      return `
                        <span class="text-slate-400">›</span>
                        <button
                          type="button"
                          data-nav-folder="${fld.id}"
                          class="cn-btn px-2 py-0.5 rounded-md ${
                            isLast
                              ? 'text-slate-900 font-semibold bg-white border border-slate-200/80'
                              : 'hover:bg-slate-200/70 hover:text-slate-900 font-medium'
                          }"
                        >${escapeHtml(fld.name)}</button>
                      `;
                    })
                    .join('')}
                </nav>
              `
              : ''
          }

          <!-- 見出し・フィルタ・並び替え -->
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-2.5 min-w-0">
              <h1 class="text-xl font-semibold tracking-tight text-slate-900 truncate">${escapeHtml(headingText)}</h1>
              <span class="text-sm text-slate-500 tabular-nums shrink-0">${filteredNotebooks.length}冊</span>
            </div>

            <div class="flex flex-wrap items-center gap-2.5">
              <div class="inline-flex p-0.5 rounded-lg bg-slate-200/70" role="tablist" aria-label="ノート種別で絞り込み">
                ${(['all', 'favorites', 'paged', 'infinite'] as const)
                  .map((mode) => {
                    const label =
                      mode === 'all'
                        ? 'すべて'
                        : mode === 'favorites'
                          ? '★ お気に入り'
                          : mode === 'paged'
                            ? 'ノート'
                            : '無限';
                    const active = this.state.filterMode === mode;
                    return `
                      <button
                        type="button"
                        role="tab"
                        aria-selected="${active}"
                        data-filter-mode="${mode}"
                        class="cn-btn px-2.5 sm:px-3 py-1.5 text-xs sm:text-sm font-medium rounded-md ${
                          active
                            ? 'bg-white text-slate-900 shadow-sm'
                            : 'text-slate-600 hover:text-slate-900'
                        }"
                      >${label}</button>
                    `;
                  })
                  .join('')}
              </div>

              <select
                data-sort-select
                aria-label="並び替え"
                class="h-8 sm:h-9 px-2.5 text-xs sm:text-sm rounded-lg bg-white border border-slate-200/90 text-slate-700 focus:outline-none focus:border-blue-500"
              >
                <option value="updatedAt" ${this.state.sortBy === 'updatedAt' ? 'selected' : ''}>更新日順</option>
                <option value="createdAt" ${this.state.sortBy === 'createdAt' ? 'selected' : ''}>作成日順</option>
                <option value="title" ${this.state.sortBy === 'title' ? 'selected' : ''}>タイトル順</option>
              </select>
            </div>
          </div>

          <!-- フォルダグリッド -->
          ${
            visibleFolders.length > 0
              ? `
                <section aria-label="フォルダ一覧" class="space-y-2.5">
                  <div class="text-xs font-semibold uppercase tracking-wider text-slate-500">フォルダ (${visibleFolders.length})</div>
                  <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3.5">
                    ${visibleFolders.map((fld) => this.renderFolderCard(fld)).join('')}
                  </div>
                </section>
              `
              : ''
          }

          <!-- ノートグリッド -->
          <section aria-label="ノート一覧">
            ${
              filteredNotebooks.length === 0
                ? this.renderEmptyState(visibleFolders.length > 0)
                : `<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-5">
                    ${filteredNotebooks.map((nb) => this.renderNotebookCard(nb, crossFolder)).join('')}
                  </div>`
            }
          </section>
        </main>

        ${this.isCreateModalOpen ? this.renderCreateModal() : ''}
        ${this.folderModalMode !== 'none' ? this.renderFolderModal() : ''}
        ${this.movingNotebookId ? this.renderMoveModal() : ''}
        ${this.editingCoverNotebookId && this.editCoverDraft ? this.renderCoverEditModal() : ''}
      </div>
    `;

    this.bindEvents();
  }

  private renderFolderCard(folder: Folder): string {
    const count = this.countNotebooksInSubtree(folder.id);
    const isDeleting = this.deletingFolderId === folder.id;

    return `
      <div class="cn-card group relative rounded-xl bg-white border border-slate-200/80 p-3.5 flex flex-col gap-2">
        <div class="flex items-center justify-between gap-2">
          <button
            type="button"
            data-nav-folder="${folder.id}"
            class="flex items-center gap-3 min-w-0 flex-1 text-left focus:outline-none"
          >
            <div
              class="w-10 h-10 rounded-lg flex items-center justify-center shrink-0 text-white shadow-xs"
              style="background-color: ${folder.color || '#2563eb'};"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"></path>
              </svg>
            </div>
            <div class="min-w-0">
              <div class="text-sm font-semibold text-slate-900 truncate">${escapeHtml(folder.name)}</div>
              <div class="text-xs text-slate-500 tabular-nums">${count}冊</div>
            </div>
          </button>

          <div class="flex items-center gap-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity shrink-0">
            <button
              type="button"
              data-edit-folder="${folder.id}"
              title="フォルダを編集"
              class="cn-btn w-7 h-7 rounded-md flex items-center justify-center text-slate-500 hover:bg-slate-100 hover:text-slate-900"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>
            </button>
            <button
              type="button"
              data-ask-del-folder="${folder.id}"
              title="フォルダを削除"
              class="cn-btn w-7 h-7 rounded-md flex items-center justify-center text-slate-500 hover:bg-red-50 hover:text-red-600"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path></svg>
            </button>
          </div>
        </div>

        ${
          isDeleting
            ? `
              <div class="pt-2 border-t border-slate-100 flex items-center justify-between gap-2 text-xs">
                <span class="text-slate-600">中のノートはルートへ移動されます</span>
                <div class="flex items-center gap-1 shrink-0">
                  <button type="button" data-cancel-del-folder class="cn-btn px-2 py-1 rounded text-slate-600 hover:bg-slate-100">戻る</button>
                  <button type="button" data-confirm-del-folder="${folder.id}" class="cn-btn px-2 py-1 rounded bg-red-600 text-white font-medium hover:bg-red-700">削除</button>
                </div>
              </div>
            `
            : ''
        }
      </div>
    `;
  }

  private renderEmptyState(hasFolders: boolean): string {
    const isSearching = this.state.searchQuery.trim().length > 0 || this.state.filterMode !== 'all';
    if (hasFolders && !isSearching) {
      return `
        <div class="py-10 text-center rounded-xl border border-dashed border-slate-300/80 bg-white/50">
          <p class="text-sm font-medium text-slate-600">この階層にはまだノートがありません</p>
          <p class="text-xs text-slate-500 mt-1">右上の「新しいノート」から作成するか、フォルダを開いてください。</p>
        </div>
      `;
    }
    return `
      <div class="py-16 text-center">
        <p class="text-base font-medium text-slate-700">
          ${
            this.state.filterMode === 'favorites'
              ? 'お気に入りのノートがまだありません'
              : isSearching
                ? '条件に一致するノートがありません'
                : 'まだノートがありません'
          }
        </p>
        <p class="text-sm text-slate-500 mt-1.5">
          ${
            this.state.filterMode === 'favorites'
              ? 'ノートカードの ★ ボタンからお気に入りに追加できます。'
              : isSearching
                ? '検索条件やフィルタを変更して確認してください。'
                : '右上の「新しいノート」から最初のノートを作成しましょう。'
          }
        </p>
      </div>
    `;
  }

  private renderNotebookCard(notebook: Notebook, showFolderBadge: boolean): string {
    const strokeCount = notebook.pages.reduce((sum, p) => sum + p.strokes.length, 0);
    const hasCover = Boolean(notebook.cover?.enabled);
    const previewStyle = hasCover ? '' : buildPaperPreviewStyle(notebook.background);
    const previewSvg = hasCover ? '' : buildStrokePreviewSvg(notebook);
    const isDarkHeader = hasCover || notebook.background.theme === 'dark';
    const isDeleting = this.deletingId === notebook.id;
    const isRenaming = this.renamingId === notebook.id;
    const isFav = Boolean(notebook.isFavorite);
    const folder = notebook.folderId ? this.getFolderById(notebook.folderId) : undefined;

    const actionBtnClass = isDarkHeader
      ? 'bg-slate-900/75 text-slate-100 hover:bg-slate-900'
      : 'bg-white/90 text-slate-600 hover:text-slate-900 hover:bg-white shadow-sm';

    return `
      <article class="cn-card group relative rounded-xl bg-white border border-slate-200/80 overflow-hidden flex flex-col">
        <button
          type="button"
          data-open-id="${notebook.id}"
          class="relative aspect-[16/10] w-full text-left overflow-hidden border-b border-slate-200/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
          style="${previewStyle}"
          aria-label="${escapeHtml(notebook.title)} を開く"
        >
          ${
            hasCover && notebook.cover
              ? renderCoverPreviewHtml(notebook.cover, notebook.title, notebook.pages.length)
              : previewSvg
                ? `<div class="absolute inset-2 pointer-events-none">${previewSvg}</div>`
                : `<div class="absolute inset-0 flex items-center justify-center pointer-events-none">
                    <span class="text-sm ${notebook.background.theme === 'dark' ? 'text-slate-500' : 'text-slate-400/80'}">白紙</span>
                  </div>`
          }
        </button>

        <!-- 左上: お気に入りスター（お気に入り時は常時表示） -->
        <button
          type="button"
          data-toggle-fav="${notebook.id}"
          title="${isFav ? 'お気に入り解除' : 'お気に入りに追加'}"
          aria-label="${isFav ? 'お気に入り解除' : 'お気に入りに追加'}"
          class="cn-btn absolute top-2 left-2 w-7 h-7 rounded-md flex items-center justify-center transition-opacity ${
            isFav
              ? 'opacity-100 bg-amber-400/95 text-white shadow-sm'
              : `opacity-100 sm:opacity-0 sm:group-hover:opacity-100 ${actionBtnClass}`
          }"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="${isFav ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon>
          </svg>
        </button>

        <!-- 右上: 表紙編集・フォルダ移動・リネーム・削除 -->
        <div class="absolute top-2 right-2 flex items-center gap-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100 transition-opacity duration-150">
          <button
            type="button"
            data-edit-cover="${notebook.id}"
            title="表紙を変更"
            aria-label="表紙を変更"
            class="cn-btn w-7 h-7 rounded-md flex items-center justify-center ${actionBtnClass}"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path></svg>
          </button>
          <button
            type="button"
            data-open-move="${notebook.id}"
            title="フォルダへ移動"
            aria-label="フォルダへ移動"
            class="cn-btn w-7 h-7 rounded-md flex items-center justify-center ${actionBtnClass}"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
          </button>
          <button
            type="button"
            data-start-rename="${notebook.id}"
            title="タイトルを変更"
            aria-label="タイトルを変更"
            class="cn-btn w-7 h-7 rounded-md flex items-center justify-center ${actionBtnClass}"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 20h9"></path>
              <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
            </svg>
          </button>
          <button
            type="button"
            data-ask-delete="${notebook.id}"
            title="ノートを削除"
            aria-label="ノートを削除"
            class="cn-btn w-7 h-7 rounded-md flex items-center justify-center ${
              isDarkHeader
                ? 'bg-slate-900/75 text-slate-100 hover:text-red-400 hover:bg-slate-900'
                : 'bg-white/90 text-slate-600 hover:text-red-600 hover:bg-white shadow-sm'
            }"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="3 6 5 6 21 6"></polyline>
              <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path>
              <path d="M10 11v6"></path>
              <path d="M14 11v6"></path>
            </svg>
          </button>
        </div>

        <div class="p-3.5 flex-1 flex flex-col justify-between gap-1.5">
          ${
            isRenaming
              ? `
                <form data-rename-form="${notebook.id}" class="flex items-center gap-1.5">
                  <input
                    type="text"
                    data-rename-input="${notebook.id}"
                    value="${escapeHtml(notebook.title)}"
                    class="flex-1 min-w-0 h-8 px-2 text-sm rounded-md border border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                  />
                  <button
                    type="submit"
                    class="cn-btn h-8 px-2.5 text-sm font-medium rounded-md bg-slate-900 text-white hover:bg-slate-800"
                  >保存</button>
                </form>
              `
              : `
                <div class="flex items-center justify-between gap-1.5 min-w-0">
                  <button
                    type="button"
                    data-open-id="${notebook.id}"
                    class="text-left text-[15px] font-medium text-slate-900 truncate hover:text-blue-600 focus:outline-none"
                  >
                    ${escapeHtml(notebook.title)}
                  </button>
                  ${
                    showFolderBadge && folder
                      ? `<span class="shrink-0 px-1.5 py-0.5 rounded text-[10px] font-medium text-white truncate max-w-[90px]" style="background-color: ${folder.color};">${escapeHtml(folder.name)}</span>`
                      : ''
                  }
                </div>
              `
          }

          ${
            isDeleting
              ? `
                <div class="flex items-center justify-between gap-2 pt-1">
                  <span class="text-sm text-red-600 font-medium">削除しますか？</span>
                  <div class="flex items-center gap-1.5">
                    <button
                      type="button"
                      data-cancel-delete
                      class="cn-btn px-2 py-1 text-sm rounded-md text-slate-600 hover:bg-slate-100"
                    >戻る</button>
                    <button
                      type="button"
                      data-confirm-delete="${notebook.id}"
                      class="cn-btn px-2.5 py-1 text-sm font-medium rounded-md bg-red-600 text-white hover:bg-red-700"
                    >削除</button>
                  </div>
                </div>
              `
              : `
                <div class="text-xs sm:text-sm text-slate-500 flex items-center justify-between gap-2 tabular-nums">
                  <span class="truncate">${notebook.mode === 'paged' ? `ノート · ${notebook.pages.length}P` : '無限'} · ${PATTERN_LABELS[notebook.background.pattern]}</span>
                  <span class="shrink-0">${strokeCount > 0 ? `${strokeCount}画 · ` : ''}${formatRelativeTime(notebook.updatedAt)}</span>
                </div>
              `
          }
        </div>
      </article>
    `;
  }

  private renderCreateModal(): string {
    const previewBg: BackgroundSettings = {
      theme: this.draftTheme,
      pattern: this.draftPattern,
      gridSize: 32,
    };
    const previewCover: NotebookCover = {
      enabled: this.draftCoverEnabled,
      color: this.draftCoverColor,
      pattern: this.draftCoverPattern,
      imageDataUrl: this.draftCoverImageDataUrl,
    };
    const previewTitle = this.draftTitle.trim() || '無題のノート';

    return `
      <div class="fixed inset-0 z-40 flex items-center justify-center p-4 bg-slate-950/45 backdrop-blur-xs" data-modal-backdrop>
        <div
          class="cn-popover w-full max-w-md max-h-[90dvh] rounded-2xl bg-white border border-slate-200 shadow-2xl flex flex-col overflow-hidden"
          role="dialog"
          aria-modal="true"
          aria-labelledby="create-modal-title"
        >
          <div class="px-5 pt-4 pb-3.5 flex items-center justify-between border-b border-slate-100 shrink-0">
            <h2 id="create-modal-title" class="text-base font-semibold text-slate-900">新しいノートを作成</h2>
            <button
              type="button"
              data-close-create
              aria-label="閉じる"
              class="cn-btn w-8 h-8 rounded-lg flex items-center justify-center text-slate-500 hover:bg-slate-100 hover:text-slate-900"
            >✕</button>
          </div>

          <form data-create-form class="p-5 space-y-4 overflow-y-auto">
            <!-- ライブプレビュー -->
            <div class="h-28 rounded-xl border border-slate-200 overflow-hidden relative" style="${
              this.draftCoverEnabled ? '' : buildPaperPreviewStyle(previewBg)
            }">
              ${
                this.draftCoverEnabled
                  ? renderCoverPreviewHtml(previewCover, previewTitle, 1)
                  : `<div class="absolute bottom-2.5 right-3 text-sm font-medium ${
                      this.draftTheme === 'dark' ? 'text-slate-300' : 'text-slate-600'
                    }">
                      ${THEME_LABELS[this.draftTheme]} · ${PATTERN_LABELS[this.draftPattern]}
                    </div>`
              }
            </div>

            <!-- タイトル -->
            <div class="space-y-1.5">
              <label for="draft-nb-title" class="block text-sm font-medium text-slate-700">タイトル</label>
              <input
                id="draft-nb-title"
                type="text"
                data-draft-title
                value="${escapeHtml(this.draftTitle)}"
                placeholder="例: 講義メモ、アイデア帳"
                class="w-full h-10 px-3 text-sm rounded-lg border border-slate-300 text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
              />
            </div>

            <!-- 形式 -->
            <div class="space-y-1.5">
              <span class="block text-sm font-medium text-slate-700">形式</span>
              <div class="grid grid-cols-2 p-1 rounded-lg bg-slate-100">
                ${(['paged', 'infinite'] as const)
                  .map((mode) => {
                    const active = this.draftMode === mode;
                    return `
                      <button
                        type="button"
                        data-draft-mode="${mode}"
                        class="cn-btn py-1.5 text-sm font-medium rounded-md ${
                          active ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                        }"
                      >
                        ${mode === 'paged' ? 'ノート（複数ページ）' : '無限キャンバス'}
                      </button>
                    `;
                  })
                  .join('')}
              </div>
            </div>

            ${
              this.draftMode === 'paged'
                ? `
                  <!-- 用紙サイズ・向き -->
                  <div class="space-y-1.5">
                    <span class="block text-sm font-medium text-slate-700">用紙サイズ・向き</span>
                    <div class="flex items-center gap-2">
                      <div class="grid grid-cols-3 p-1 rounded-lg bg-slate-100 flex-1">
                        ${(['a4', 'b5', 'letter'] as const)
                          .map((preset) => {
                            const active = this.draftPageSize === preset;
                            return `
                              <button
                                type="button"
                                data-draft-page-size="${preset}"
                                class="cn-btn py-1 text-xs font-medium rounded-md ${
                                  active ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                                }"
                              >${PAGE_SIZE_PRESETS[preset].label}</button>
                            `;
                          })
                          .join('')}
                      </div>
                      <div class="grid grid-cols-2 p-1 rounded-lg bg-slate-100 shrink-0">
                        ${(['portrait', 'landscape'] as const)
                          .map((ori) => {
                            const active = this.draftPageOrientation === ori;
                            return `
                              <button
                                type="button"
                                data-draft-page-ori="${ori}"
                                class="cn-btn px-2.5 py-1 text-xs font-medium rounded-md ${
                                  active ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                                }"
                              >${ori === 'portrait' ? '縦' : '横'}</button>
                            `;
                          })
                          .join('')}
                      </div>
                    </div>
                  </div>
                `
                : ''
            }

            <!-- 表紙デザイン -->
            <div class="space-y-2">
              <div class="flex items-center justify-between">
                <span class="text-sm font-medium text-slate-700">表紙</span>
                <button
                  type="button"
                  data-draft-toggle-cover
                  class="cn-btn px-2.5 py-1 rounded-lg text-xs font-medium border ${
                    this.draftCoverEnabled
                      ? 'bg-slate-900 text-white border-transparent'
                      : 'bg-white text-slate-600 border-slate-300'
                  }"
                >${this.draftCoverEnabled ? '表紙あり' : '表紙なし'}</button>
              </div>
              ${
                this.draftCoverEnabled
                  ? `
                    <div class="flex items-center justify-between gap-1.5 flex-wrap">
                      ${COVER_COLORS.map((c) => {
                        const active = !this.draftCoverImageDataUrl && this.draftCoverColor === c.value;
                        return `
                          <button
                            type="button"
                            data-draft-cover-color="${c.value}"
                            title="${c.label}"
                            class="cn-btn w-7 h-7 rounded-full border border-slate-200 ${
                              active ? 'ring-2 ring-offset-1 ring-blue-600 scale-105' : ''
                            }"
                            style="background-color: ${c.value};"
                          ></button>
                        `;
                      }).join('')}
                    </div>
                    <div class="grid grid-cols-4 p-1 rounded-lg bg-slate-100">
                      ${COVER_PATTERNS.map((pt) => {
                        const active = !this.draftCoverImageDataUrl && this.draftCoverPattern === pt.id;
                        return `
                          <button
                            type="button"
                            data-draft-cover-pattern="${pt.id}"
                            class="cn-btn py-1 text-xs font-medium rounded-md ${
                              active ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                            }"
                          >${pt.label}</button>
                        `;
                      }).join('')}
                    </div>
                    <div class="flex items-center gap-2 pt-0.5">
                      <label class="cn-btn cursor-pointer px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs font-medium text-slate-700 hover:bg-slate-50">
                        <span>カスタム画像を選択</span>
                        <input type="file" accept="image/*" data-draft-cover-image class="hidden" />
                      </label>
                      ${
                        this.draftCoverImageDataUrl
                          ? `<button type="button" data-draft-clear-cover-image class="cn-btn px-2 py-1.5 rounded-lg text-xs text-red-600 hover:bg-red-50">画像を解除</button>`
                          : ''
                      }
                    </div>
                  `
                  : ''
              }
            </div>

            <!-- 用紙テーマ -->
            <div class="space-y-1.5">
              <span class="block text-sm font-medium text-slate-700">用紙テーマ</span>
              <div class="grid grid-cols-3 gap-2">
                ${(['white', 'cream', 'dark'] as const)
                  .map((theme) => {
                    const tokens = getThemeTokens(theme);
                    const active = this.draftTheme === theme;
                    return `
                      <button
                        type="button"
                        data-draft-theme="${theme}"
                        class="cn-btn flex items-center gap-2 px-3 py-2 rounded-lg border text-sm font-medium ${
                          active
                            ? 'border-blue-600 ring-2 ring-blue-600/20 text-slate-900'
                            : 'border-slate-200 text-slate-700 hover:border-slate-300'
                        }"
                      >
                        <span class="w-4 h-4 rounded-full border border-slate-300 shrink-0" style="background-color: ${tokens.canvasBg};"></span>
                        <span>${THEME_LABELS[theme]}</span>
                      </button>
                    `;
                  })
                  .join('')}
              </div>
            </div>

            <!-- 用紙パターン -->
            <div class="space-y-1.5">
              <span class="block text-sm font-medium text-slate-700">罫線パターン</span>
              <div class="grid grid-cols-4 p-1 rounded-lg bg-slate-100">
                ${(['blank', 'grid', 'dot', 'ruled'] as const)
                  .map((pattern) => {
                    const active = this.draftPattern === pattern;
                    return `
                      <button
                        type="button"
                        data-draft-pattern="${pattern}"
                        class="cn-btn py-1.5 text-sm font-medium rounded-md ${
                          active ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                        }"
                      >
                        ${PATTERN_LABELS[pattern]}
                      </button>
                    `;
                  })
                  .join('')}
              </div>
            </div>

            <div class="pt-1 flex justify-end gap-2">
              <button
                type="button"
                data-close-create
                class="cn-btn h-10 px-4 rounded-lg text-sm font-medium text-slate-600 hover:bg-slate-100"
              >キャンセル</button>
              <button
                type="submit"
                class="cn-btn h-10 px-5 rounded-lg text-sm font-medium bg-slate-900 text-white hover:bg-slate-800"
              >作成して開く</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  private renderFolderModal(): string {
    const isEdit = this.folderModalMode === 'edit';
    return `
      <div class="fixed inset-0 z-40 flex items-center justify-center p-4 bg-slate-950/45" data-folder-backdrop>
        <div class="cn-popover w-full max-w-sm rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden" role="dialog" aria-modal="true">
          <div class="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between">
            <h2 class="text-base font-semibold text-slate-900">${isEdit ? 'フォルダを編集' : '新しいフォルダ'}</h2>
            <button type="button" data-close-folder-modal class="cn-btn w-8 h-8 rounded-lg flex items-center justify-center text-slate-500 hover:bg-slate-100">✕</button>
          </div>
          <form data-folder-form class="p-5 space-y-4">
            <div class="space-y-1.5">
              <label for="folder-name-input" class="block text-sm font-medium text-slate-700">フォルダ名</label>
              <input
                id="folder-name-input"
                type="text"
                data-folder-name
                value="${escapeHtml(this.draftFolderName)}"
                placeholder="例: 大学講義、数学、プロジェクト"
                required
                class="w-full h-10 px-3 text-sm rounded-lg border border-slate-300 text-slate-900 focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
              />
            </div>
            <div class="space-y-1.5">
              <span class="block text-sm font-medium text-slate-700">カラー</span>
              <div class="flex items-center justify-between gap-2">
                ${FOLDER_COLORS.map((c) => {
                  const active = this.draftFolderColor === c.value;
                  return `
                    <button
                      type="button"
                      data-folder-color="${c.value}"
                      title="${c.label}"
                      class="cn-btn w-8 h-8 rounded-full border border-slate-200 ${active ? 'ring-2 ring-offset-1 ring-blue-600 scale-105' : ''}"
                      style="background-color: ${c.value};"
                    ></button>
                  `;
                }).join('')}
              </div>
            </div>
            <div class="pt-1 flex justify-end gap-2">
              <button type="button" data-close-folder-modal class="cn-btn h-9 px-3.5 rounded-lg text-sm text-slate-600 hover:bg-slate-100">キャンセル</button>
              <button type="submit" class="cn-btn h-9 px-4 rounded-lg text-sm font-medium bg-slate-900 text-white hover:bg-slate-800">${isEdit ? '保存' : '作成'}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  private renderMoveModal(): string {
    const nb = this.state.notebooks.find((n) => n.id === this.movingNotebookId);
    if (!nb) return '';
    const flatFolders = this.getFlattenedFolders();
    const currentFldId = nb.folderId ?? null;

    return `
      <div class="fixed inset-0 z-40 flex items-center justify-center p-4 bg-slate-950/45" data-move-backdrop>
        <div class="cn-popover w-full max-w-sm max-h-[80dvh] rounded-2xl bg-white border border-slate-200 shadow-2xl flex flex-col overflow-hidden" role="dialog" aria-modal="true">
          <div class="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between shrink-0">
            <h2 class="text-base font-semibold text-slate-900 truncate">移動先フォルダを選択</h2>
            <button type="button" data-close-move-modal class="cn-btn w-8 h-8 rounded-lg flex items-center justify-center text-slate-500 hover:bg-slate-100">✕</button>
          </div>
          <div class="p-3 overflow-y-auto space-y-1">
            <button
              type="button"
              data-move-target=""
              class="cn-btn w-full px-3 py-2.5 rounded-xl text-left text-sm flex items-center justify-between ${
                currentFldId === null ? 'bg-blue-50 text-blue-700 font-semibold' : 'hover:bg-slate-100 text-slate-700'
              }"
            >
              <span>すべてのノート（ルート）</span>
              ${currentFldId === null ? '<span class="text-xs">現在</span>' : ''}
            </button>
            ${flatFolders
              .map(({ folder, depth }) => {
                const isCurrent = currentFldId === folder.id;
                return `
                  <button
                    type="button"
                    data-move-target="${folder.id}"
                    class="cn-btn w-full py-2.5 pr-3 rounded-xl text-left text-sm flex items-center justify-between ${
                      isCurrent ? 'bg-blue-50 text-blue-700 font-semibold' : 'hover:bg-slate-100 text-slate-700'
                    }"
                    style="padding-left: ${12 + depth * 18}px;"
                  >
                    <span class="flex items-center gap-2 min-w-0">
                      <span class="w-3 h-3 rounded-sm shrink-0" style="background-color: ${folder.color};"></span>
                      <span class="truncate">${escapeHtml(folder.name)}</span>
                    </span>
                    ${isCurrent ? '<span class="text-xs shrink-0">現在</span>' : ''}
                  </button>
                `;
              })
              .join('')}
          </div>
        </div>
      </div>
    `;
  }

  private renderCoverEditModal(): string {
    const nb = this.state.notebooks.find((n) => n.id === this.editingCoverNotebookId);
    const draft = this.editCoverDraft;
    if (!nb || !draft) return '';

    return `
      <div class="fixed inset-0 z-40 flex items-center justify-center p-4 bg-slate-950/45" data-cover-backdrop>
        <div class="cn-popover w-full max-w-md rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden" role="dialog" aria-modal="true">
          <div class="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between">
            <h2 class="text-base font-semibold text-slate-900 truncate">表紙デザインを編集</h2>
            <button type="button" data-close-cover-modal class="cn-btn w-8 h-8 rounded-lg flex items-center justify-center text-slate-500 hover:bg-slate-100">✕</button>
          </div>
          <div class="p-5 space-y-4">
            <div class="h-32 rounded-xl border border-slate-200 overflow-hidden relative" style="${
              draft.enabled ? '' : buildPaperPreviewStyle(nb.background)
            }">
              ${
                draft.enabled
                  ? renderCoverPreviewHtml(draft, nb.title, nb.pages.length)
                  : `<div class="absolute inset-0 flex items-center justify-center text-sm text-slate-500">表紙なし（中身プレビュー）</div>`
              }
            </div>

            <div class="flex items-center justify-between">
              <span class="text-sm font-medium text-slate-700">表紙表示</span>
              <button
                type="button"
                data-ec-toggle
                class="cn-btn px-3 py-1 rounded-lg text-xs font-medium border ${
                  draft.enabled ? 'bg-slate-900 text-white border-transparent' : 'bg-white text-slate-600 border-slate-300'
                }"
              >${draft.enabled ? '表紙あり' : '表紙なし'}</button>
            </div>

            ${
              draft.enabled
                ? `
                  <div class="space-y-3">
                    <div class="flex items-center justify-between gap-1.5 flex-wrap">
                      ${COVER_COLORS.map((c) => {
                        const active = !draft.imageDataUrl && draft.color === c.value;
                        return `
                          <button
                            type="button"
                            data-ec-color="${c.value}"
                            title="${c.label}"
                            class="cn-btn w-7 h-7 rounded-full border border-slate-200 ${active ? 'ring-2 ring-offset-1 ring-blue-600 scale-105' : ''}"
                            style="background-color: ${c.value};"
                          ></button>
                        `;
                      }).join('')}
                    </div>

                    <div class="grid grid-cols-4 p-1 rounded-lg bg-slate-100">
                      ${COVER_PATTERNS.map((pt) => {
                        const active = !draft.imageDataUrl && draft.pattern === pt.id;
                        return `
                          <button
                            type="button"
                            data-ec-pattern="${pt.id}"
                            class="cn-btn py-1.5 text-xs font-medium rounded-md ${
                              active ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                            }"
                          >${pt.label}</button>
                        `;
                      }).join('')}
                    </div>

                    <div class="flex items-center gap-2">
                      <label class="cn-btn cursor-pointer px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-medium text-slate-700 hover:bg-slate-50">
                        <span>カスタム画像を設定</span>
                        <input type="file" accept="image/*" data-ec-image class="hidden" />
                      </label>
                      ${
                        draft.imageDataUrl
                          ? `<button type="button" data-ec-clear-image class="cn-btn px-2.5 py-1.5 rounded-lg text-xs text-red-600 hover:bg-red-50">画像を解除</button>`
                          : ''
                      }
                    </div>
                  </div>
                `
                : ''
            }

            <div class="pt-1 flex justify-end gap-2">
              <button type="button" data-close-cover-modal class="cn-btn h-9 px-3.5 rounded-lg text-sm text-slate-600 hover:bg-slate-100">キャンセル</button>
              <button type="button" data-save-cover-modal class="cn-btn h-9 px-4 rounded-lg text-sm font-medium bg-slate-900 text-white hover:bg-slate-800">保存</button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  private bindEvents(): void {
    const searchInput = this.container.querySelector<HTMLInputElement>('[data-search-input]');
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        const pos = searchInput.selectionStart ?? searchInput.value.length;
        this.state.searchQuery = searchInput.value;
        this.render();
        const nextInput = this.container.querySelector<HTMLInputElement>('[data-search-input]');
        if (nextInput) {
          nextInput.focus();
          nextInput.setSelectionRange(pos, pos);
        }
      });
    }

    this.container.querySelector('[data-open-sync]')?.addEventListener('click', () => {
      this.callbacks.onOpenSyncModal?.();
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-nav-folder]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.navFolder || null;
        this.state.currentFolderId = target;
        if (this.state.filterMode === 'favorites') {
          this.state.filterMode = 'all';
        }
        this.state.searchQuery = '';
        this.deletingFolderId = null;
        this.render();
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-filter-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.state.filterMode = btn.dataset.filterMode as HomeFilterMode;
        this.render();
      });
    });

    const sortSelect = this.container.querySelector<HTMLSelectElement>('[data-sort-select]');
    sortSelect?.addEventListener('change', () => {
      this.state.sortBy = sortSelect.value as HomeSortBy;
      this.render();
    });

    // フォルダ操作
    this.container
      .querySelector('[data-open-create-folder]')
      ?.addEventListener('click', () => this.openCreateFolderModal());

    this.container.querySelectorAll<HTMLButtonElement>('[data-edit-folder]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const fld = this.getFolderById(btn.dataset.editFolder ?? null);
        if (fld) this.openEditFolderModal(fld);
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-ask-del-folder]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.deletingFolderId = btn.dataset.askDelFolder ?? null;
        this.render();
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-cancel-del-folder]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.deletingFolderId = null;
        this.render();
      });
    });

    this.container
      .querySelectorAll<HTMLButtonElement>('[data-confirm-del-folder]')
      .forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.dataset.confirmDelFolder;
          this.deletingFolderId = null;
          if (id) this.callbacks.onDeleteFolder(id);
        });
      });

    // ノートカード操作
    this.container.querySelectorAll<HTMLButtonElement>('[data-open-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.openId;
        if (id) this.callbacks.onOpenNotebook(id);
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-toggle-fav]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.toggleFav;
        if (id) this.callbacks.onToggleFavorite(id);
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-open-move]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.movingNotebookId = btn.dataset.openMove ?? null;
        this.render();
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-edit-cover]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const nb = this.state.notebooks.find((n) => n.id === btn.dataset.editCover);
        if (nb) this.openCoverEditModal(nb);
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-start-rename]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.deletingId = null;
        this.renamingId = btn.dataset.startRename ?? null;
        this.render();
        const input = this.container.querySelector<HTMLInputElement>(
          `[data-rename-input="${this.renamingId}"]`,
        );
        input?.focus();
        input?.select();
      });
    });

    this.container.querySelectorAll<HTMLFormElement>('[data-rename-form]').forEach((form) => {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const id = form.dataset.renameForm;
        const input = form.querySelector<HTMLInputElement>('input');
        const nextTitle = input?.value.trim();
        this.renamingId = null;
        if (id && nextTitle) {
          this.callbacks.onRenameNotebook(id, nextTitle);
        } else {
          this.render();
        }
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-ask-delete]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.renamingId = null;
        this.deletingId = btn.dataset.askDelete ?? null;
        this.render();
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-cancel-delete]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.deletingId = null;
        this.render();
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-confirm-delete]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.confirmDelete;
        this.deletingId = null;
        if (id) this.callbacks.onDeleteNotebook(id);
      });
    });

    // 新規ノートモーダル
    this.container
      .querySelector<HTMLButtonElement>('[data-open-create]')
      ?.addEventListener('click', () => this.openCreateModal());

    this.container.querySelectorAll<HTMLButtonElement>('[data-close-create]').forEach((btn) => {
      btn.addEventListener('click', () => this.closeCreateModal());
    });

    const backdrop = this.container.querySelector<HTMLElement>('[data-modal-backdrop]');
    backdrop?.addEventListener('click', (e) => {
      if (e.target === backdrop) this.closeCreateModal();
    });

    const draftTitleInput = this.container.querySelector<HTMLInputElement>('[data-draft-title]');
    draftTitleInput?.addEventListener('input', () => {
      this.draftTitle = draftTitleInput.value;
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-draft-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.draftMode = btn.dataset.draftMode as NotebookMode;
        this.draftCoverEnabled = this.draftMode === 'paged';
        this.render();
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-draft-page-size]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.draftPageSize = btn.dataset.draftPageSize as Exclude<
          PageSizePreset,
          'infinite' | 'custom'
        >;
        this.render();
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-draft-page-ori]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.draftPageOrientation = btn.dataset.draftPageOri as PageOrientation;
        this.render();
      });
    });

    this.container
      .querySelector<HTMLButtonElement>('[data-draft-toggle-cover]')
      ?.addEventListener('click', () => {
        this.draftCoverEnabled = !this.draftCoverEnabled;
        this.render();
      });

    this.container.querySelectorAll<HTMLButtonElement>('[data-draft-cover-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.draftCoverColor = btn.dataset.draftCoverColor || COVER_COLORS[0].value;
        this.draftCoverImageDataUrl = undefined;
        this.render();
      });
    });

    this.container
      .querySelectorAll<HTMLButtonElement>('[data-draft-cover-pattern]')
      .forEach((btn) => {
        btn.addEventListener('click', () => {
          this.draftCoverPattern = btn.dataset.draftCoverPattern as CoverPattern;
          this.draftCoverImageDataUrl = undefined;
          this.render();
        });
      });

    const draftCoverImgInput =
      this.container.querySelector<HTMLInputElement>('[data-draft-cover-image]');
    draftCoverImgInput?.addEventListener('change', () => {
      const file = draftCoverImgInput.files?.[0];
      if (!file) return;
      void compressCoverImageFile(file)
        .then((url) => {
          this.draftCoverImageDataUrl = url;
          this.draftCoverEnabled = true;
          this.render();
        })
        .catch(() => alert('画像の読み込みに失敗しました'));
    });

    this.container
      .querySelector('[data-draft-clear-cover-image]')
      ?.addEventListener('click', () => {
        this.draftCoverImageDataUrl = undefined;
        this.render();
      });

    this.container.querySelectorAll<HTMLButtonElement>('[data-draft-theme]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.draftTheme = btn.dataset.draftTheme as BackgroundTheme;
        this.render();
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-draft-pattern]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.draftPattern = btn.dataset.draftPattern as BackgroundPattern;
        this.render();
      });
    });

    const createForm = this.container.querySelector<HTMLFormElement>('[data-create-form]');
    createForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      const title = this.draftTitle.trim() || `無題のノート ${this.state.notebooks.length + 1}`;
      const options = {
        title,
        mode: this.draftMode,
        background: {
          theme: this.draftTheme,
          pattern: this.draftPattern,
          gridSize: 32,
        },
        cover: {
          enabled: this.draftCoverEnabled,
          color: this.draftCoverColor,
          pattern: this.draftCoverPattern,
          imageDataUrl: this.draftCoverImageDataUrl,
        },
        folderId: this.state.currentFolderId,
        pageSizePreset: this.draftMode === 'paged' ? this.draftPageSize : ('infinite' as const),
        pageOrientation: this.draftMode === 'paged' ? this.draftPageOrientation : undefined,
      };
      this.isCreateModalOpen = false;
      this.callbacks.onCreateNotebook(options);
    });

    // フォルダ作成・編集モーダルイベント
    const folderBackdrop = this.container.querySelector<HTMLElement>('[data-folder-backdrop]');
    folderBackdrop?.addEventListener('click', (e) => {
      if (e.target === folderBackdrop) {
        this.folderModalMode = 'none';
        this.render();
      }
    });
    this.container.querySelectorAll('[data-close-folder-modal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.folderModalMode = 'none';
        this.render();
      });
    });
    const folderNameInput = this.container.querySelector<HTMLInputElement>('[data-folder-name]');
    folderNameInput?.addEventListener('input', () => {
      this.draftFolderName = folderNameInput.value;
    });
    this.container.querySelectorAll<HTMLButtonElement>('[data-folder-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.draftFolderColor = btn.dataset.folderColor || FOLDER_COLORS[0].value;
        this.render();
      });
    });
    const folderForm = this.container.querySelector<HTMLFormElement>('[data-folder-form]');
    folderForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = this.draftFolderName.trim();
      if (!name) return;
      if (this.folderModalMode === 'edit' && this.editingFolder) {
        const updated: Folder = {
          ...this.editingFolder,
          name,
          color: this.draftFolderColor,
        };
        this.folderModalMode = 'none';
        this.editingFolder = null;
        this.callbacks.onUpdateFolder(updated);
      } else {
        this.folderModalMode = 'none';
        this.callbacks.onCreateFolder({
          name,
          parentId: this.state.currentFolderId,
          color: this.draftFolderColor,
        });
      }
    });

    // フォルダ移動モーダルイベント
    const moveBackdrop = this.container.querySelector<HTMLElement>('[data-move-backdrop]');
    moveBackdrop?.addEventListener('click', (e) => {
      if (e.target === moveBackdrop) {
        this.movingNotebookId = null;
        this.render();
      }
    });
    this.container.querySelector('[data-close-move-modal]')?.addEventListener('click', () => {
      this.movingNotebookId = null;
      this.render();
    });
    this.container.querySelectorAll<HTMLButtonElement>('[data-move-target]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nbId = this.movingNotebookId;
        const targetFolderId = btn.dataset.moveTarget || null;
        this.movingNotebookId = null;
        if (nbId) this.callbacks.onMoveNotebook(nbId, targetFolderId);
      });
    });

    // 表紙編集モーダルイベント
    const coverBackdrop = this.container.querySelector<HTMLElement>('[data-cover-backdrop]');
    coverBackdrop?.addEventListener('click', (e) => {
      if (e.target === coverBackdrop) {
        this.editingCoverNotebookId = null;
        this.editCoverDraft = null;
        this.render();
      }
    });
    this.container.querySelectorAll('[data-close-cover-modal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.editingCoverNotebookId = null;
        this.editCoverDraft = null;
        this.render();
      });
    });
    this.container.querySelector('[data-ec-toggle]')?.addEventListener('click', () => {
      if (!this.editCoverDraft) return;
      this.editCoverDraft = { ...this.editCoverDraft, enabled: !this.editCoverDraft.enabled };
      this.render();
    });
    this.container.querySelectorAll<HTMLButtonElement>('[data-ec-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!this.editCoverDraft) return;
        this.editCoverDraft = {
          ...this.editCoverDraft,
          enabled: true,
          color: btn.dataset.ecColor || this.editCoverDraft.color,
          imageDataUrl: undefined,
        };
        this.render();
      });
    });
    this.container.querySelectorAll<HTMLButtonElement>('[data-ec-pattern]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!this.editCoverDraft) return;
        this.editCoverDraft = {
          ...this.editCoverDraft,
          enabled: true,
          pattern: (btn.dataset.ecPattern as CoverPattern) || this.editCoverDraft.pattern,
          imageDataUrl: undefined,
        };
        this.render();
      });
    });
    const ecImgInput = this.container.querySelector<HTMLInputElement>('[data-ec-image]');
    ecImgInput?.addEventListener('change', () => {
      const file = ecImgInput.files?.[0];
      if (!file || !this.editCoverDraft) return;
      void compressCoverImageFile(file)
        .then((url) => {
          if (!this.editCoverDraft) return;
          this.editCoverDraft = { ...this.editCoverDraft, enabled: true, imageDataUrl: url };
          this.render();
        })
        .catch(() => alert('画像の読み込みに失敗しました'));
    });
    this.container.querySelector('[data-ec-clear-image]')?.addEventListener('click', () => {
      if (!this.editCoverDraft) return;
      this.editCoverDraft = { ...this.editCoverDraft, imageDataUrl: undefined };
      this.render();
    });
    this.container.querySelector('[data-save-cover-modal]')?.addEventListener('click', () => {
      const id = this.editingCoverNotebookId;
      const draft = this.editCoverDraft;
      this.editingCoverNotebookId = null;
      this.editCoverDraft = null;
      if (id && draft) {
        this.callbacks.onUpdateCover(id, draft);
      }
    });
  }
}
