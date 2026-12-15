import {
  DEFAULT_GRID_SIZE,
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
} from '../../types/note';
import { COVER_COLORS, COVER_PATTERNS, FOLDER_COLORS, renderCoverPreviewHtml } from '../coverDesign';
import { buildPaperPreviewCss, escapeHtml, sanitizeCssColor } from '../domUtils';
import { getThemeTokens } from '../theme';
import { flattenFolders, PATTERN_LABELS, THEME_LABELS } from './homeQuery';

export interface RenderCoverPickerOptions {
  color: string;
  pattern: CoverPattern;
  imageDataUrl?: string;
  /** data 属性名（例: 'data-draft-cover-color' / 'data-ec-color'） */
  colorAttr: string;
  patternAttr: string;
  imageAttr: string;
  clearImageAttr: string;
  imageLabel?: string;
}

/**
 * 表紙カラー／柄／カスタム画像の共通ピッカー。
 * 新規ノート作成モーダルと表紙編集モーダルで共用する（data 属性名だけ差し替える）。
 */
export function renderCoverPickerSection(options: RenderCoverPickerOptions): string {
  const imageLabel = options.imageLabel ?? 'カスタム画像を選択';
  return `
                    <div class="flex items-center justify-between gap-1.5 flex-wrap">
                      ${COVER_COLORS.map((c) => {
                        const active = !options.imageDataUrl && options.color === c.value;
                        const safeColor = sanitizeCssColor(c.value);
                        return `
                          <button
                            type="button"
                            ${options.colorAttr}="${escapeHtml(c.value)}"
                            title="${escapeHtml(c.label)}"
                            class="cn-btn w-7 h-7 rounded-full border border-slate-200 ${
                              active ? 'ring-2 ring-offset-1 ring-blue-600 scale-105' : ''
                            }"
                            style="background-color: ${escapeHtml(safeColor)};"
                          ></button>
                        `;
                      }).join('')}
                    </div>
                    <div class="grid grid-cols-4 p-1 rounded-lg bg-slate-100">
                      ${COVER_PATTERNS.map((pt) => {
                        const active = !options.imageDataUrl && options.pattern === pt.id;
                        return `
                          <button
                            type="button"
                            ${options.patternAttr}="${escapeHtml(pt.id)}"
                            class="cn-btn py-1 text-xs font-medium rounded-md ${
                              active ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                            }"
                          >${escapeHtml(pt.label)}</button>
                        `;
                      }).join('')}
                    </div>
                    <div class="flex items-center gap-2 pt-0.5">
                      <label class="cn-btn cursor-pointer px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs font-medium text-slate-700 hover:bg-slate-50">
                        <span>${escapeHtml(imageLabel)}</span>
                        <input type="file" accept="image/*" ${options.imageAttr} class="hidden" />
                      </label>
                      ${
                        options.imageDataUrl
                          ? `<button type="button" ${options.clearImageAttr} class="cn-btn px-2 py-1.5 rounded-lg text-xs text-red-600 hover:bg-red-50">画像を解除</button>`
                          : ''
                      }
                    </div>
                  `;
}

export interface CreateNotebookModalOptions {
  title: string;
  mode: NotebookMode;
  pageSize: Exclude<PageSizePreset, 'infinite' | 'custom'>;
  pageOrientation: PageOrientation;
  theme: BackgroundTheme;
  pattern: BackgroundPattern;
  coverEnabled: boolean;
  coverColor: string;
  coverPattern: CoverPattern;
  coverImageDataUrl?: string;
}

export function renderCreateNotebookModal(options: CreateNotebookModalOptions): string {
  const previewBg: BackgroundSettings = {
    theme: options.theme,
    pattern: options.pattern,
    gridSize: DEFAULT_GRID_SIZE,
  };
  const previewCover: NotebookCover = {
    enabled: options.coverEnabled,
    color: options.coverColor,
    pattern: options.coverPattern,
    imageDataUrl: options.coverImageDataUrl,
  };
  const previewTitle = options.title.trim() || '無題のノート';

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
              options.coverEnabled ? '' : buildPaperPreviewCss(previewBg)
            }">
              ${
                options.coverEnabled
                  ? renderCoverPreviewHtml(previewCover, previewTitle, 1)
                  : `<div class="absolute bottom-2.5 right-3 text-sm font-medium ${
                      options.theme === 'dark' ? 'text-slate-300' : 'text-slate-600'
                    }">
                      ${THEME_LABELS[options.theme]} · ${PATTERN_LABELS[options.pattern]}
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
                value="${escapeHtml(options.title)}"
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
                    const active = options.mode === mode;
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
              options.mode === 'paged'
                ? `
                  <!-- 用紙サイズ・向き -->
                  <div class="space-y-1.5">
                    <span class="block text-sm font-medium text-slate-700">用紙サイズ・向き</span>
                    <div class="flex items-center gap-2">
                      <div class="grid grid-cols-3 p-1 rounded-lg bg-slate-100 flex-1">
                        ${(['a4', 'b5', 'letter'] as const)
                          .map((preset) => {
                            const active = options.pageSize === preset;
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
                            const active = options.pageOrientation === ori;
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
                    options.coverEnabled
                      ? 'bg-slate-900 text-white border-transparent'
                      : 'bg-white text-slate-600 border-slate-300'
                  }"
                >${options.coverEnabled ? '表紙あり' : '表紙なし'}</button>
              </div>
              ${
                options.coverEnabled
                  ? renderCoverPickerSection({
                      color: options.coverColor,
                      pattern: options.coverPattern,
                      imageDataUrl: options.coverImageDataUrl,
                      colorAttr: 'data-draft-cover-color',
                      patternAttr: 'data-draft-cover-pattern',
                      imageAttr: 'data-draft-cover-image',
                      clearImageAttr: 'data-draft-clear-cover-image',
                      imageLabel: 'カスタム画像を選択',
                    })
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
                    const active = options.theme === theme;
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
                        <span class="w-4 h-4 rounded-full border border-slate-300 shrink-0" style="background-color: ${escapeHtml(tokens.canvasBg)};"></span>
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
                    const active = options.pattern === pattern;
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

export interface FolderModalOptions {
  isEdit: boolean;
  name: string;
  color: string;
}

export function renderFolderModal(options: FolderModalOptions): string {
  const isEdit = options.isEdit;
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
                value="${escapeHtml(options.name)}"
                placeholder="例: 大学講義、数学、プロジェクト"
                required
                class="w-full h-10 px-3 text-sm rounded-lg border border-slate-300 text-slate-900 focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
              />
            </div>
            <div class="space-y-1.5">
              <span class="block text-sm font-medium text-slate-700">カラー</span>
              <div class="flex items-center justify-between gap-2">
                ${FOLDER_COLORS.map((c) => {
                  const active = options.color === c.value;
                  const safeColor = sanitizeCssColor(c.value, '#2563eb');
                  return `
                    <button
                      type="button"
                      data-folder-color="${escapeHtml(c.value)}"
                      title="${escapeHtml(c.label)}"
                      class="cn-btn w-8 h-8 rounded-full border border-slate-200 ${active ? 'ring-2 ring-offset-1 ring-blue-600 scale-105' : ''}"
                      style="background-color: ${escapeHtml(safeColor)};"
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

export function renderMoveNotebookModal(notebook: Notebook, folders: Folder[]): string {
  const flatFolders = flattenFolders(folders);
  const currentFldId = notebook.folderId ?? null;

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
                const safeColor = sanitizeCssColor(folder.color || undefined, '#2563eb');
                return `
                  <button
                    type="button"
                    data-move-target="${escapeHtml(folder.id)}"
                    class="cn-btn w-full py-2.5 pr-3 rounded-xl text-left text-sm flex items-center justify-between ${
                      isCurrent ? 'bg-blue-50 text-blue-700 font-semibold' : 'hover:bg-slate-100 text-slate-700'
                    }"
                    style="padding-left: ${12 + depth * 18}px;"
                  >
                    <span class="flex items-center gap-2 min-w-0">
                      <span class="w-3 h-3 rounded-sm shrink-0" style="background-color: ${escapeHtml(safeColor)};"></span>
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

export function renderCoverEditModal(notebook: Notebook, draft: NotebookCover): string {
  return `
      <div class="fixed inset-0 z-40 flex items-center justify-center p-4 bg-slate-950/45" data-cover-backdrop>
        <div class="cn-popover w-full max-w-md rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden" role="dialog" aria-modal="true">
          <div class="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between">
            <h2 class="text-base font-semibold text-slate-900 truncate">表紙デザインを編集</h2>
            <button type="button" data-close-cover-modal class="cn-btn w-8 h-8 rounded-lg flex items-center justify-center text-slate-500 hover:bg-slate-100">✕</button>
          </div>
          <div class="p-5 space-y-4">
            <div class="h-32 rounded-xl border border-slate-200 overflow-hidden relative" style="${
              draft.enabled ? '' : buildPaperPreviewCss(notebook.background)
            }">
              ${
                draft.enabled
                  ? renderCoverPreviewHtml(draft, notebook.title, notebook.pages.length)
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
                    ${renderCoverPickerSection({
                      color: draft.color,
                      pattern: draft.pattern,
                      imageDataUrl: draft.imageDataUrl,
                      colorAttr: 'data-ec-color',
                      patternAttr: 'data-ec-pattern',
                      imageAttr: 'data-ec-image',
                      clearImageAttr: 'data-ec-clear-image',
                      imageLabel: 'カスタム画像を設定',
                    })}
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
