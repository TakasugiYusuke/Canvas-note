import {
  createDefaultCover,
  DEFAULT_GRID_SIZE,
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
import { compressCoverImageFile, COVER_COLORS, FOLDER_COLORS } from './coverDesign';
import { escapeHtml } from './domUtils';
import { renderEmptyState, renderFolderCard, renderNotebookCard } from './home/homeCards';
import {
  renderCoverEditModal,
  renderCreateNotebookModal,
  renderFolderModal,
  renderMoveNotebookModal,
} from './home/homeModals';
import {
  countNotebooksInSubtree,
  getBreadcrumbs,
  getFilteredNotebooks,
  getVisibleFolders,
  isBackgroundPattern,
  isBackgroundTheme,
  isCoverPattern,
  isCrossFolderMode,
  isHomeFilterMode,
  isHomeSortBy,
  isNotebookMode,
  isPageOrientation,
  isPageSizePreset,
  type HomeFilterMode,
  type HomeSortBy,
  type HomeSyncBadge,
} from './home/homeQuery';

export type { HomeFilterMode, HomeSortBy, HomeSyncBadge };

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
  onJoinRealtimeSession?: () => void;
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

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    if (this.closeOpenModal()) {
      event.preventDefault();
    }
  };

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
    document.addEventListener('keydown', this.handleKeyDown);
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

  public updateSyncBadge(badge: HomeSyncBadge): void {
    this.state.syncBadge = badge;
    const slot = this.container.querySelector<HTMLElement>('[data-sync-badge-slot]');
    if (!slot) {
      this.render();
      return;
    }
    // バッジだけを差し替える（編集中のリネーム入力・フォーカス・IMEを壊さない）
    slot.innerHTML = this.renderSyncButton();
    slot.querySelector('[data-open-sync]')?.addEventListener('click', () => {
      this.callbacks.onOpenSyncModal?.();
    });
  }

  public destroy(): void {
    document.removeEventListener('keydown', this.handleKeyDown);
    this.container.innerHTML = '';
  }

  private getFolderById(id: string | null): Folder | undefined {
    if (!id) return undefined;
    return this.state.folders.find((f) => f.id === id);
  }

  private closeOpenModal(): boolean {
    if (this.isCreateModalOpen) {
      this.isCreateModalOpen = false;
      this.render();
      return true;
    }
    if (this.folderModalMode !== 'none') {
      this.folderModalMode = 'none';
      this.editingFolder = null;
      this.render();
      return true;
    }
    if (this.movingNotebookId) {
      this.movingNotebookId = null;
      this.render();
      return true;
    }
    if (this.editingCoverNotebookId) {
      this.editingCoverNotebookId = null;
      this.editCoverDraft = null;
      this.render();
      return true;
    }
    return false;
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

  private queryRenameInput(): HTMLInputElement | null {
    if (!this.renamingId) return null;
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(this.renamingId)
        : this.renamingId.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return this.container.querySelector<HTMLInputElement>(
      `[data-rename-input="${escaped}"]`,
    );
  }

  private renderContentHtml(): string {
    const visibleFolders = getVisibleFolders(
      this.state.folders,
      this.state.currentFolderId,
      this.state.filterMode,
      this.state.searchQuery,
    );
    const filteredNotebooks = getFilteredNotebooks(
      this.state.notebooks,
      this.state.currentFolderId,
      this.state.filterMode,
      this.state.searchQuery,
      this.state.sortBy,
      this.state.folders,
    );
    const breadcrumbs = getBreadcrumbs(this.state.folders, this.state.currentFolderId);
    const currentFolder = this.getFolderById(this.state.currentFolderId);
    const crossFolder = isCrossFolderMode(this.state.filterMode, this.state.searchQuery);

    const headingText = this.state.searchQuery.trim()
      ? `「${this.state.searchQuery.trim()}」の検索結果`
      : this.state.filterMode === 'favorites'
        ? 'お気に入りのノート'
        : currentFolder
          ? currentFolder.name
          : 'すべてのノート';

    return `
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
                          data-nav-folder="${escapeHtml(fld.id)}"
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
                    ${visibleFolders
                      .map((fld) =>
                        renderFolderCard(
                          fld,
                          countNotebooksInSubtree(
                            this.state.notebooks,
                            this.state.folders,
                            fld.id,
                          ),
                          { isDeleting: this.deletingFolderId === fld.id },
                        ),
                      )
                      .join('')}
                  </div>
                </section>
              `
              : ''
          }

          <!-- ノートグリッド -->
          <section aria-label="ノート一覧">
            ${
              filteredNotebooks.length === 0
                ? renderEmptyState({
                    isCrossFolder: crossFolder,
                    searchQuery: this.state.searchQuery,
                    filterMode: this.state.filterMode,
                    hasFolders: visibleFolders.length > 0,
                  })
                : `<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-5">
                    ${filteredNotebooks
                      .map((nb) => {
                        const folder = nb.folderId ? this.getFolderById(nb.folderId) : undefined;
                        return renderNotebookCard(nb, {
                          folderLabel: folder?.name,
                          folderColor: folder?.color,
                          isRenaming: this.renamingId === nb.id,
                          isDeleting: this.deletingId === nb.id,
                          showFolderBadge: crossFolder,
                        });
                      })
                      .join('')}
                  </div>`
            }
          </section>
        `;
  }

  /** 検索IME等を壊さないよう、コンテンツ領域だけを再描画する */
  private renderContentOnly(): void {
    const host = this.container.querySelector<HTMLElement>('[data-home-content]');
    if (!host) {
      this.render();
      return;
    }
    host.innerHTML = this.renderContentHtml();
    this.bindContentEvents();
  }

  private render(): void {
    const movingNotebook = this.movingNotebookId
      ? this.state.notebooks.find((n) => n.id === this.movingNotebookId)
      : undefined;
    const coverEditNotebook =
      this.editingCoverNotebookId && this.editCoverDraft
        ? this.state.notebooks.find((n) => n.id === this.editingCoverNotebookId)
        : undefined;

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
              <div class="relative flex-1 min-w-0 max-w-xs">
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

              <span data-sync-badge-slot class="contents">${this.renderSyncButton()}</span>

              ${
                this.callbacks.onJoinRealtimeSession
                  ? `
              <button
                type="button"
                data-join-realtime
                title="コードで参加"
                aria-label="コードで参加"
                class="cn-btn transition-colors duration-200 shrink-0 h-9 px-2.5 sm:px-3 rounded-lg bg-white border border-slate-200/90 hover:bg-slate-50 text-slate-700 text-sm font-medium inline-flex items-center gap-1.5"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"></path>
                  <circle cx="9" cy="7" r="4"></circle>
                  <path d="M22 21v-2a4 4 0 0 0-3-3.87"></path>
                  <path d="M16 3.13a4 4 0 0 1 0 7.75"></path>
                </svg>
                <span class="hidden md:inline">コードで参加</span>
              </button>`
                  : ''
              }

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

        <main data-home-content class="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-5 sm:py-7 space-y-6">
          ${this.renderContentHtml()}
        </main>

        ${
          this.isCreateModalOpen
            ? renderCreateNotebookModal({
                title: this.draftTitle,
                mode: this.draftMode,
                pageSize: this.draftPageSize,
                pageOrientation: this.draftPageOrientation,
                theme: this.draftTheme,
                pattern: this.draftPattern,
                coverEnabled: this.draftCoverEnabled,
                coverColor: this.draftCoverColor,
                coverPattern: this.draftCoverPattern,
                coverImageDataUrl: this.draftCoverImageDataUrl,
              })
            : ''
        }
        ${
          this.folderModalMode !== 'none'
            ? renderFolderModal({
                isEdit: this.folderModalMode === 'edit',
                name: this.draftFolderName,
                color: this.draftFolderColor,
              })
            : ''
        }
        ${movingNotebook ? renderMoveNotebookModal(movingNotebook, this.state.folders) : ''}
        ${
          coverEditNotebook && this.editCoverDraft
            ? renderCoverEditModal(coverEditNotebook, this.editCoverDraft)
            : ''
        }
      </div>
    `;

    this.bindEvents();
  }

  private navigateToFolder(target: string | null): void {
    this.state.currentFolderId = target;
    if (this.state.filterMode === 'favorites') {
      this.state.filterMode = 'all';
    }
    this.state.searchQuery = '';
    this.deletingFolderId = null;
    this.render();
  }

  private bindEvents(): void {
    this.bindHeaderEvents();
    this.bindContentEvents();
    this.bindModalEvents();
  }

  private bindHeaderEvents(): void {
    const header = this.container.querySelector<HTMLElement>('header');
    if (!header) return;

    const searchInput = header.querySelector<HTMLInputElement>('[data-search-input]');
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        // 検索入力要素自体はDOMに残したままコンテンツだけ更新し、IME変換を壊さない
        this.state.searchQuery = searchInput.value;
        this.renderContentOnly();
      });
    }

    header.querySelector('[data-open-sync]')?.addEventListener('click', () => {
      this.callbacks.onOpenSyncModal?.();
    });

    header.querySelector('[data-join-realtime]')?.addEventListener('click', () => {
      this.callbacks.onJoinRealtimeSession?.();
    });

    header.querySelectorAll<HTMLButtonElement>('[data-nav-folder]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.navigateToFolder(btn.dataset.navFolder || null);
      });
    });

    header
      .querySelector('[data-open-create-folder]')
      ?.addEventListener('click', () => this.openCreateFolderModal());

    header
      .querySelector<HTMLButtonElement>('[data-open-create]')
      ?.addEventListener('click', () => this.openCreateModal());
  }

  private bindContentEvents(): void {
    const content = this.container.querySelector<HTMLElement>('[data-home-content]');
    if (!content) return;

    content.querySelectorAll<HTMLButtonElement>('[data-nav-folder]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.navigateToFolder(btn.dataset.navFolder || null);
      });
    });

    content.querySelectorAll<HTMLButtonElement>('[data-filter-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (isHomeFilterMode(btn.dataset.filterMode)) {
          this.state.filterMode = btn.dataset.filterMode;
          this.renderContentOnly();
        }
      });
    });

    const sortSelect = content.querySelector<HTMLSelectElement>('[data-sort-select]');
    sortSelect?.addEventListener('change', () => {
      if (isHomeSortBy(sortSelect.value)) {
        this.state.sortBy = sortSelect.value;
        this.renderContentOnly();
      }
    });

    // フォルダ操作
    content.querySelectorAll<HTMLButtonElement>('[data-edit-folder]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const fld = this.getFolderById(btn.dataset.editFolder ?? null);
        if (fld) this.openEditFolderModal(fld);
      });
    });

    content.querySelectorAll<HTMLButtonElement>('[data-ask-del-folder]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.deletingFolderId = btn.dataset.askDelFolder ?? null;
        this.renderContentOnly();
      });
    });

    content.querySelectorAll<HTMLButtonElement>('[data-cancel-del-folder]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.deletingFolderId = null;
        this.renderContentOnly();
      });
    });

    content
      .querySelectorAll<HTMLButtonElement>('[data-confirm-del-folder]')
      .forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.dataset.confirmDelFolder;
          this.deletingFolderId = null;
          if (id) this.callbacks.onDeleteFolder(id);
        });
      });

    // ノートカード操作
    content.querySelectorAll<HTMLButtonElement>('[data-open-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.openId;
        if (id) this.callbacks.onOpenNotebook(id);
      });
    });

    content.querySelectorAll<HTMLButtonElement>('[data-toggle-fav]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.toggleFav;
        if (id) this.callbacks.onToggleFavorite(id);
      });
    });

    content.querySelectorAll<HTMLButtonElement>('[data-open-move]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.movingNotebookId = btn.dataset.openMove ?? null;
        this.render();
      });
    });

    content.querySelectorAll<HTMLButtonElement>('[data-edit-cover]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const nb = this.state.notebooks.find((n) => n.id === btn.dataset.editCover);
        if (nb) this.openCoverEditModal(nb);
      });
    });

    content.querySelectorAll<HTMLButtonElement>('[data-start-rename]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.deletingId = null;
        this.renamingId = btn.dataset.startRename ?? null;
        this.renderContentOnly();
        const input = this.queryRenameInput();
        input?.focus();
        input?.select();
      });
    });

    content.querySelectorAll<HTMLFormElement>('[data-rename-form]').forEach((form) => {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const id = form.dataset.renameForm;
        const input = form.querySelector<HTMLInputElement>('input');
        const nextTitle = input?.value.trim();
        this.renamingId = null;
        if (id && nextTitle) {
          this.callbacks.onRenameNotebook(id, nextTitle);
        } else {
          this.renderContentOnly();
        }
      });
    });

    content.querySelectorAll<HTMLButtonElement>('[data-ask-delete]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.renamingId = null;
        this.deletingId = btn.dataset.askDelete ?? null;
        this.renderContentOnly();
      });
    });

    content.querySelectorAll<HTMLButtonElement>('[data-cancel-delete]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.deletingId = null;
        this.renderContentOnly();
      });
    });

    content.querySelectorAll<HTMLButtonElement>('[data-confirm-delete]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.confirmDelete;
        this.deletingId = null;
        if (id) this.callbacks.onDeleteNotebook(id);
      });
    });
  }

  private bindModalEvents(): void {
    // 新規ノートモーダル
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
        if (isNotebookMode(btn.dataset.draftMode)) {
          this.draftMode = btn.dataset.draftMode;
          this.draftCoverEnabled = this.draftMode === 'paged';
          this.render();
        }
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-draft-page-size]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const value = btn.dataset.draftPageSize;
        if (isPageSizePreset(value) && value !== 'infinite' && value !== 'custom') {
          this.draftPageSize = value;
          this.render();
        }
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-draft-page-ori]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (isPageOrientation(btn.dataset.draftPageOri)) {
          this.draftPageOrientation = btn.dataset.draftPageOri;
          this.render();
        }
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
          if (isCoverPattern(btn.dataset.draftCoverPattern)) {
            this.draftCoverPattern = btn.dataset.draftCoverPattern;
            this.draftCoverImageDataUrl = undefined;
            this.render();
          }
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
        if (isBackgroundTheme(btn.dataset.draftTheme)) {
          this.draftTheme = btn.dataset.draftTheme;
          this.render();
        }
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-draft-pattern]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (isBackgroundPattern(btn.dataset.draftPattern)) {
          this.draftPattern = btn.dataset.draftPattern;
          this.render();
        }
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
          gridSize: DEFAULT_GRID_SIZE,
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
        if (isCoverPattern(btn.dataset.ecPattern)) {
          this.editCoverDraft = {
            ...this.editCoverDraft,
            enabled: true,
            pattern: btn.dataset.ecPattern,
            imageDataUrl: undefined,
          };
          this.render();
        }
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
