import type { Folder, Notebook } from '../../types/note';
import { renderCoverPreviewHtml } from '../coverDesign';
import { buildPaperPreviewCss, escapeHtml, sanitizeCssColor } from '../domUtils';
import { buildPagePreviewSvg } from '../pagesModal';
import { resolveInkColor } from '../theme';
import { formatRelativeTime, PATTERN_LABELS, type HomeFilterMode } from './homeQuery';

/**
 * ノート1ページ目のストロークプレビューSVGを生成する。
 * ストローク色は sanitizeCssColor で検証し、不透明度は 0..1 へクランプする
 * （pagesModal の buildPagePreviewSvg でも再検証される）。
 */
export function buildStrokePreviewSvg(notebook: Notebook): string {
  const firstPage = notebook.pages[0];
  if (!firstPage) return '';
  const sanitizedPage = {
    ...firstPage,
    strokes: firstPage.strokes.map((s) => ({
      ...s,
      color: sanitizeCssColor(resolveInkColor(s.color, notebook.background.theme)),
      opacity: Number.isFinite(s.opacity) ? Math.min(1, Math.max(0, s.opacity)) : 1,
    })),
  };
  return buildPagePreviewSvg(sanitizedPage, notebook.background);
}

export interface RenderFolderCardOptions {
  isDeleting?: boolean;
}

export function renderFolderCard(
  folder: Folder,
  count: number,
  options?: RenderFolderCardOptions,
): string {
  const isDeleting = options?.isDeleting ?? false;
  const safeColor = sanitizeCssColor(folder.color || undefined, '#2563eb');
  const folderId = escapeHtml(folder.id);

  return `
      <div class="cn-card group relative rounded-xl bg-white border border-slate-200/80 p-3.5 flex flex-col gap-2">
        <div class="flex items-center justify-between gap-2">
          <button
            type="button"
            data-nav-folder="${folderId}"
            class="flex items-center gap-3 min-w-0 flex-1 text-left focus:outline-none"
          >
            <div
              class="w-10 h-10 rounded-lg flex items-center justify-center shrink-0 text-white shadow-xs"
              style="background-color: ${escapeHtml(safeColor)};"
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
              data-edit-folder="${folderId}"
              title="フォルダを編集"
              class="cn-btn w-7 h-7 rounded-md flex items-center justify-center text-slate-500 hover:bg-slate-100 hover:text-slate-900"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>
            </button>
            <button
              type="button"
              data-ask-del-folder="${folderId}"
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
                  <button type="button" data-confirm-del-folder="${folderId}" class="cn-btn px-2 py-1 rounded bg-red-600 text-white font-medium hover:bg-red-700">削除</button>
                </div>
              </div>
            `
            : ''
        }
      </div>
    `;
}

export interface RenderEmptyStateOptions {
  isCrossFolder: boolean;
  searchQuery: string;
  filterMode: HomeFilterMode;
  hasFolders?: boolean;
}

export function renderEmptyState(options: RenderEmptyStateOptions): string {
  const isSearching =
    options.searchQuery.trim().length > 0 || options.filterMode !== 'all';
  if (options.hasFolders && !isSearching && !options.isCrossFolder) {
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
            options.filterMode === 'favorites'
              ? 'お気に入りのノートがまだありません'
              : isSearching
                ? '条件に一致するノートがありません'
                : 'まだノートがありません'
          }
        </p>
        <p class="text-sm text-slate-500 mt-1.5">
          ${
            options.filterMode === 'favorites'
              ? 'ノートカードの ★ ボタンからお気に入りに追加できます。'
              : isSearching
                ? '検索条件やフィルタを変更して確認してください。'
                : '右上の「新しいノート」から最初のノートを作成しましょう。'
          }
        </p>
      </div>
    `;
}

export interface RenderNotebookCardOptions {
  folderLabel?: string;
  folderColor?: string;
  isRenaming: boolean;
  isDeleting?: boolean;
  showFolderBadge?: boolean;
}

export function renderNotebookCard(
  notebook: Notebook,
  options: RenderNotebookCardOptions,
): string {
  const strokeCount = notebook.pages.reduce((sum, p) => sum + p.strokes.length, 0);
  const hasCover = Boolean(notebook.cover?.enabled);
  const previewStyle = hasCover ? '' : buildPaperPreviewCss(notebook.background);
  const previewSvg = hasCover ? '' : buildStrokePreviewSvg(notebook);
  const isDarkHeader = hasCover || notebook.background.theme === 'dark';
  const isDeleting = options.isDeleting ?? false;
  const isRenaming = options.isRenaming;
  const isFav = Boolean(notebook.isFavorite);
  const notebookId = escapeHtml(notebook.id);
  const showFolderBadge = Boolean(
    (options.showFolderBadge ?? Boolean(options.folderLabel)) && options.folderLabel,
  );
  const safeFolderColor = sanitizeCssColor(options.folderColor || undefined, '#2563eb');

  const actionBtnClass = isDarkHeader
    ? 'bg-slate-900/75 text-slate-100 hover:bg-slate-900'
    : 'bg-white/90 text-slate-600 hover:text-slate-900 hover:bg-white shadow-sm';

  return `
      <article class="cn-card group relative rounded-xl bg-white border border-slate-200/80 overflow-hidden flex flex-col">
        <button
          type="button"
          data-open-id="${notebookId}"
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
          data-toggle-fav="${notebookId}"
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
            data-edit-cover="${notebookId}"
            title="表紙を変更"
            aria-label="表紙を変更"
            class="cn-btn w-7 h-7 rounded-md flex items-center justify-center ${actionBtnClass}"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path></svg>
          </button>
          <button
            type="button"
            data-open-move="${notebookId}"
            title="フォルダへ移動"
            aria-label="フォルダへ移動"
            class="cn-btn w-7 h-7 rounded-md flex items-center justify-center ${actionBtnClass}"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
          </button>
          <button
            type="button"
            data-start-rename="${notebookId}"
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
            data-ask-delete="${notebookId}"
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
                <form data-rename-form="${notebookId}" class="flex items-center gap-1.5">
                  <input
                    type="text"
                    data-rename-input="${notebookId}"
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
                    data-open-id="${notebookId}"
                    class="text-left text-[15px] font-medium text-slate-900 truncate hover:text-blue-600 focus:outline-none"
                  >
                    ${escapeHtml(notebook.title)}
                  </button>
                  ${
                    showFolderBadge
                      ? `<span class="shrink-0 px-1.5 py-0.5 rounded text-[10px] font-medium text-white truncate max-w-[90px]" style="background-color: ${escapeHtml(safeFolderColor)};">${escapeHtml(options.folderLabel ?? '')}</span>`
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
                      data-confirm-delete="${notebookId}"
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
