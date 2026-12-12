import {
  PAGE_SIZE_PRESETS,
  type BackgroundPattern,
  type BackgroundSettings,
  type BackgroundTheme,
  type CoverPattern,
  type Notebook,
  type NotebookCover,
  type NotebookMode,
  type PageOrientation,
  type PageSizePreset,
} from '../types/note';
import { buildPagePreviewSvg } from './pagesModal';
import { getThemeTokens } from './theme';

export interface HomeViewCallbacks {
  onOpenNotebook: (id: string) => void;
  onCreateNotebook: (options: {
    title: string;
    mode: NotebookMode;
    background: BackgroundSettings;
    cover: NotebookCover;
    pageSizePreset?: PageSizePreset;
    pageOrientation?: PageOrientation;
  }) => void;
  onRenameNotebook: (id: string, nextTitle: string) => void;
  onDeleteNotebook: (id: string) => void;
}

export interface HomeViewState {
  notebooks: Notebook[];
  filterMode: 'all' | NotebookMode;
  searchQuery: string;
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

const COVER_COLORS = [
  { label: 'ネイビー', value: '#1e293b' },
  { label: 'ブルー', value: '#1d4ed8' },
  { label: 'ティール', value: '#0f766e' },
  { label: 'アンバー', value: '#b45309' },
  { label: 'ローズ', value: '#9f1239' },
  { label: 'ストーン', value: '#57534e' },
] as const;

const COVER_PATTERNS: { id: CoverPattern; label: string }[] = [
  { id: 'band', label: '帯' },
  { id: 'solid', label: '無地' },
  { id: 'grid', label: '方眼' },
  { id: 'minimal', label: '枠' },
];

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

/** ノート表紙プレビューHTMLを生成（Goodnotes風の背表紙＋表紙デザイン） */
function renderCoverPreviewHtml(cover: NotebookCover, title: string, pageCount: number): string {
  const gridOverlay =
    cover.pattern === 'grid'
      ? 'background-image: linear-gradient(to right, rgba(255,255,255,0.12) 1px, transparent 1px), linear-gradient(to bottom, rgba(255,255,255,0.12) 1px, transparent 1px); background-size: 16px 16px;'
      : '';

  const innerDesign =
    cover.pattern === 'band'
      ? `
        <div class="absolute inset-x-0 top-1/2 -translate-y-1/2 bg-white/95 px-4 py-2.5 shadow-xs">
          <div class="text-sm font-semibold text-slate-900 truncate">${escapeHtml(title)}</div>
          <div class="text-xs text-slate-500 mt-0.5 tabular-nums">${pageCount}ページ</div>
        </div>
      `
      : cover.pattern === 'minimal'
        ? `
          <div class="absolute inset-3.5 left-5 border border-white/40 rounded-md p-3 flex flex-col justify-between">
            <div class="text-sm font-semibold text-white line-clamp-2">${escapeHtml(title)}</div>
            <div class="text-xs text-white/75 tabular-nums">${pageCount}ページ</div>
          </div>
        `
        : `
          <div class="absolute inset-0 pl-6 pr-4 py-4 flex flex-col justify-between">
            <div class="text-sm font-semibold text-white line-clamp-2">${escapeHtml(title)}</div>
            <div class="text-xs text-white/75 tabular-nums">${pageCount}ページ</div>
          </div>
        `;

  return `
    <div class="absolute inset-0" style="background-color: ${cover.color}; ${gridOverlay}">
      <!-- 背表紙ライン -->
      <div class="absolute inset-y-0 left-0 w-3 bg-black/20 border-r border-white/15"></div>
      ${innerDesign}
    </div>
  `;
}

function buildStrokePreviewSvg(notebook: Notebook): string {
  const firstPage = notebook.pages[0];
  if (!firstPage) return '';
  return buildPagePreviewSvg(firstPage, notebook.background);
}

/**
 * ホーム画面（ノートライブラリビュー）
 * 表紙ありノート（表紙デザイン表示）と無限キャンバス（中身サムネイル表示）を統一管理。
 */
export class HomeView {
  private readonly container: HTMLElement;
  private readonly callbacks: HomeViewCallbacks;
  private state: HomeViewState;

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

  private deletingId: string | null = null;
  private renamingId: string | null = null;

  constructor(container: HTMLElement, callbacks: HomeViewCallbacks, initialNotebooks: Notebook[]) {
    this.container = container;
    this.callbacks = callbacks;
    this.state = {
      notebooks: initialNotebooks,
      filterMode: 'all',
      searchQuery: '',
    };
    this.render();
  }

  public updateNotebooks(notebooks: Notebook[]): void {
    this.state.notebooks = notebooks;
    this.render();
  }

  public destroy(): void {
    this.container.innerHTML = '';
  }

  private getFilteredNotebooks(): Notebook[] {
    const q = this.state.searchQuery.trim().toLowerCase();
    return this.state.notebooks.filter((nb) => {
      if (this.state.filterMode !== 'all' && nb.mode !== this.state.filterMode) {
        return false;
      }
      if (q && !nb.title.toLowerCase().includes(q)) {
        return false;
      }
      return true;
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
    this.render();
  }

  private closeCreateModal(): void {
    this.isCreateModalOpen = false;
    this.render();
  }

  private render(): void {
    const filtered = this.getFilteredNotebooks();

    this.container.innerHTML = `
      <div class="min-h-full flex flex-col" style="background-color: var(--home-bg); color: var(--home-text);">
        <header class="sticky top-0 z-20 border-b backdrop-blur-md" style="background-color: rgba(246, 247, 249, 0.88); border-color: var(--home-border);">
          <div class="max-w-6xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
            <div class="flex items-center gap-2.5 shrink-0">
              <div class="w-8 h-8 rounded-lg flex items-center justify-center bg-slate-900 text-white" aria-hidden="true">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 19l7-7 3 3-7 7-3-3z"></path>
                  <path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"></path>
                  <path d="M2 2l7.586 7.586"></path>
                </svg>
              </div>
              <span class="text-lg font-bold tracking-tight text-slate-900">CanvasNote</span>
            </div>

            <div class="flex items-center gap-3 flex-1 justify-end max-w-md">
              <div class="relative flex-1 max-w-xs">
                <svg class="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <circle cx="11" cy="11" r="8"></circle>
                  <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
                </svg>
                <input
                  type="search"
                  data-search-input
                  value="${escapeHtml(this.state.searchQuery)}"
                  placeholder="ノートを検索"
                  aria-label="ノートを検索"
                  class="w-full h-9 pl-9 pr-3 text-sm rounded-lg bg-white border border-slate-200/90 text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
                />
              </div>

              <button
                type="button"
                data-open-create
                class="cn-btn shrink-0 h-9 px-3.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium inline-flex items-center gap-1.5"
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

        <main class="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-6 sm:py-8">
          <div class="flex flex-wrap items-center justify-between gap-4 mb-6">
            <h1 class="text-xl font-semibold tracking-tight text-slate-900">すべてのノート</h1>

            <div class="flex items-center gap-4">
              <div class="inline-flex p-0.5 rounded-lg bg-slate-200/70" role="tablist" aria-label="ノート種別で絞り込み">
                ${(['all', 'paged', 'infinite'] as const)
                  .map((mode) => {
                    const label =
                      mode === 'all' ? 'すべて' : mode === 'paged' ? 'ノート' : '無限キャンバス';
                    const active = this.state.filterMode === mode;
                    return `
                      <button
                        type="button"
                        role="tab"
                        aria-selected="${active}"
                        data-filter-mode="${mode}"
                        class="cn-btn px-3 py-1.5 text-sm font-medium rounded-md ${
                          active
                            ? 'bg-white text-slate-900 shadow-sm'
                            : 'text-slate-600 hover:text-slate-900'
                        }"
                      >
                        ${label}
                      </button>
                    `;
                  })
                  .join('')}
              </div>

              <span class="text-sm text-slate-500 tabular-nums">${filtered.length}冊</span>
            </div>
          </div>

          ${
            filtered.length === 0
              ? this.renderEmptyState()
              : `<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-5">
                  ${filtered.map((nb) => this.renderNotebookCard(nb)).join('')}
                </div>`
          }
        </main>

        ${this.isCreateModalOpen ? this.renderCreateModal() : ''}
      </div>
    `;

    this.bindEvents();
  }

  private renderEmptyState(): string {
    const isSearching = this.state.searchQuery.trim().length > 0 || this.state.filterMode !== 'all';
    return `
      <div class="py-20 text-center">
        <p class="text-base font-medium text-slate-700">
          ${isSearching ? '条件に一致するノートがありません' : 'まだノートがありません'}
        </p>
        <p class="text-sm text-slate-500 mt-1.5">
          ${
            isSearching
              ? '検索条件やフィルタを変更して確認してください。'
              : '右上の「新しいノート」から最初のノートを作成しましょう。'
          }
        </p>
      </div>
    `;
  }

  private renderNotebookCard(notebook: Notebook): string {
    const strokeCount = notebook.pages.reduce((sum, p) => sum + p.strokes.length, 0);
    const hasCover = Boolean(notebook.cover?.enabled);
    const previewStyle = hasCover ? '' : buildPaperPreviewStyle(notebook.background);
    const previewSvg = hasCover ? '' : buildStrokePreviewSvg(notebook);
    const isDarkHeader = hasCover || notebook.background.theme === 'dark';
    const isDeleting = this.deletingId === notebook.id;
    const isRenaming = this.renamingId === notebook.id;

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

        <div class="absolute top-2 right-2 flex items-center gap-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100 transition-opacity duration-150">
          <button
            type="button"
            data-start-rename="${notebook.id}"
            title="タイトルを変更"
            aria-label="タイトルを変更"
            class="cn-btn w-7 h-7 rounded-md flex items-center justify-center ${
              isDarkHeader
                ? 'bg-slate-900/75 text-slate-100 hover:bg-slate-900'
                : 'bg-white/90 text-slate-600 hover:text-slate-900 hover:bg-white shadow-sm'
            }"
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
                <button
                  type="button"
                  data-open-id="${notebook.id}"
                  class="text-left text-[15px] font-medium text-slate-900 truncate hover:text-blue-600 focus:outline-none"
                >
                  ${escapeHtml(notebook.title)}
                </button>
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
                <div class="text-sm text-slate-500 flex items-center justify-between gap-2 tabular-nums">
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
            <!-- ライブプレビュー（表紙ありなら表紙、なしなら用紙） -->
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
                  <!-- 用紙サイズ・向き（ページ型ノート時） -->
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
                    <div class="flex items-center justify-between gap-2">
                      ${COVER_COLORS.map((c) => {
                        const active = this.draftCoverColor === c.value;
                        return `
                          <button
                            type="button"
                            data-draft-cover-color="${c.value}"
                            title="${c.label}"
                            class="cn-btn w-8 h-8 rounded-full border border-slate-200 ${
                              active ? 'ring-2 ring-offset-1 ring-blue-600 scale-105' : ''
                            }"
                            style="background-color: ${c.value};"
                          ></button>
                        `;
                      }).join('')}
                    </div>
                    <div class="grid grid-cols-4 p-1 rounded-lg bg-slate-100">
                      ${COVER_PATTERNS.map((pt) => {
                        const active = this.draftCoverPattern === pt.id;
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

    this.container.querySelectorAll<HTMLButtonElement>('[data-filter-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.state.filterMode = btn.dataset.filterMode as 'all' | NotebookMode;
        this.render();
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-open-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.openId;
        if (id) this.callbacks.onOpenNotebook(id);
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

    this.container.querySelector<HTMLButtonElement>('[data-open-create]')?.addEventListener('click', () =>
      this.openCreateModal(),
    );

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

    this.container.querySelector<HTMLButtonElement>('[data-draft-toggle-cover]')?.addEventListener('click', () => {
      this.draftCoverEnabled = !this.draftCoverEnabled;
      this.render();
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-draft-cover-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.draftCoverColor = btn.dataset.draftCoverColor || COVER_COLORS[0].value;
        this.render();
      });
    });

    this.container.querySelectorAll<HTMLButtonElement>('[data-draft-cover-pattern]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.draftCoverPattern = btn.dataset.draftCoverPattern as CoverPattern;
        this.render();
      });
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
        },
        pageSizePreset: this.draftMode === 'paged' ? this.draftPageSize : ('infinite' as const),
        pageOrientation: this.draftMode === 'paged' ? this.draftPageOrientation : undefined,
      };
      this.isCreateModalOpen = false;
      this.callbacks.onCreateNotebook(options);
    });
  }
}
