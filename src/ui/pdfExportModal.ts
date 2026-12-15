import { buildImageFileName, type ImageExportMode } from '../io/imageExporter';
import { buildPdfFileName, type PdfPageScope } from '../io/pdfExporter';
import {
  isExportFormat,
  isImageExportMode,
  isPdfPageScope,
  type ExportFormat,
} from './canvasPrefs';
import { escapeHtml } from './domUtils';

export interface PdfExportModalCallbacks {
  onClose: () => void;
  onRunExport: (options: {
    format: ExportFormat;
    mode: ImageExportMode;
    scope: PdfPageScope;
    pageIds?: string[];
  }) => void;
}

export interface PdfExportModalOpenParams {
  notebookTitle: string;
  totalPages: number;
  selectedPageIds?: string[];
  scope?: PdfPageScope;
  mode?: ImageExportMode;
  format?: ExportFormat;
}

export interface PdfExportModalState {
  notebookTitle: string;
  totalPages: number;
  format: ExportFormat;
  mode: ImageExportMode;
  scope: PdfPageScope;
  selectedPageIds: readonly string[];
  isExporting: boolean;
}

function resolveTargetPageCount(state: PdfExportModalState): number {
  if (state.scope === 'current') return 1;
  if (state.scope === 'selected') return Math.max(1, state.selectedPageIds.length);
  return Math.max(1, state.totalPages);
}

function buildPreviewFileLabel(state: PdfExportModalState): string {
  if (state.format === 'pdf') {
    return buildPdfFileName(state.notebookTitle);
  }
  const count = resolveTargetPageCount(state);
  if (count <= 1) {
    return buildImageFileName(state.notebookTitle, state.format, 0, 1);
  }
  const first = buildImageFileName(state.notebookTitle, state.format, 0, count);
  const last = buildImageFileName(state.notebookTitle, state.format, count - 1, count);
  return `${first} 〜 ${last}（${count}枚）`;
}

function getFormatDescription(format: ExportFormat): string {
  if (format === 'png') {
    return '画質劣化のない高解像度PNG画像（2倍解像度）で出力します。透過背景も選べます。';
  }
  if (format === 'jpeg') {
    return 'ファイル容量を抑えた高解像度JPG画像（2倍解像度）で出力します。';
  }
  return '手書き線はすべて拡大しても荒れないベクターパスで出力されます。iPadでは共有シートから保存先を選べます。';
}

function getSubmitButtonLabel(format: ExportFormat, isExporting: boolean): string {
  if (isExporting) return '生成中...';
  if (format === 'png') return 'PNGを書き出す';
  if (format === 'jpeg') return 'JPGを書き出す';
  return 'PDFを書き出す';
}

export function renderPdfModalHtml(state: PdfExportModalState): string {
  const totalPages = state.totalPages;
  const fileLabel = buildPreviewFileLabel(state);
  const supportsTransparent = state.format === 'png';
  const formatOptions: { id: ExportFormat; label: string; sub: string }[] = [
    { id: 'pdf', label: 'PDF', sub: 'ベクター' },
    { id: 'png', label: 'PNG', sub: '高画質・透過可' },
    { id: 'jpeg', label: 'JPG', sub: '軽量画像' },
  ];

  return `
      <div class="w-full h-full bg-slate-950/50 flex items-center justify-center p-4" data-pdf-backdrop>
        <div
          class="cn-popover w-full max-w-md rounded-2xl border shadow-2xl overflow-hidden"
          style="background-color: var(--cn-surface-solid); border-color: var(--cn-border); color: var(--cn-text);"
          role="dialog"
          aria-modal="true"
          aria-label="ノートを書き出し"
        >
          <div class="px-5 py-4 border-b flex items-center justify-between" style="border-color: var(--cn-border);">
            <h2 class="text-base font-semibold">書き出し</h2>
            <button type="button" data-close-pdf aria-label="閉じる" class="cn-btn w-8 h-8 rounded-lg flex items-center justify-center" style="color: var(--cn-text-muted);">✕</button>
          </div>

          <div class="p-5 space-y-4">
            <div class="space-y-1.5">
              <div class="text-xs font-medium" style="color: var(--cn-text-muted);">出力形式</div>
              <div class="grid grid-cols-3 gap-2">
                ${formatOptions
                  .map(
                    (opt) => `
                  <button
                    type="button"
                    data-export-format="${opt.id}"
                    class="cn-btn py-2 px-2.5 rounded-xl border text-center"
                    style="border-color: ${state.format === opt.id ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                      state.format === opt.id ? 'var(--cn-active-bg)' : 'transparent'
                    }; color: ${state.format === opt.id ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                  >
                    <div class="text-sm font-semibold">${opt.label}</div>
                    <div class="text-[11px] opacity-80">${opt.sub}</div>
                  </button>
                `,
                  )
                  .join('')}
              </div>
            </div>

            <div class="space-y-1.5">
              <div class="text-xs font-medium" style="color: var(--cn-text-muted);">背景モード</div>
              <div class="grid ${supportsTransparent ? 'grid-cols-3' : 'grid-cols-2'} gap-2">
                <button
                  type="button"
                  data-pdf-mode="print-white"
                  class="cn-btn p-2.5 rounded-xl border text-left"
                  style="border-color: ${state.mode === 'print-white' ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                    state.mode === 'print-white' ? 'var(--cn-hover)' : 'transparent'
                  };"
                >
                  <div class="text-sm font-semibold">${supportsTransparent ? '白背景' : '白背景・印刷向け'}</div>
                  <div class="text-xs mt-0.5" style="color: var(--cn-text-muted);">${supportsTransparent ? '色化けなし' : '色化けゼロで印刷最適'}</div>
                </button>
                <button
                  type="button"
                  data-pdf-mode="as-is"
                  class="cn-btn p-2.5 rounded-xl border text-left"
                  style="border-color: ${state.mode === 'as-is' ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                    state.mode === 'as-is' ? 'var(--cn-hover)' : 'transparent'
                  };"
                >
                  <div class="text-sm font-semibold">${supportsTransparent ? '見たまま' : '見たまま出力'}</div>
                  <div class="text-xs mt-0.5" style="color: var(--cn-text-muted);">テーマ・方眼を再現</div>
                </button>
                ${
                  supportsTransparent
                    ? `
                      <button
                        type="button"
                        data-pdf-mode="transparent"
                        class="cn-btn p-2.5 rounded-xl border text-left"
                        style="border-color: ${state.mode === 'transparent' ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                          state.mode === 'transparent' ? 'var(--cn-hover)' : 'transparent'
                        };"
                      >
                        <div class="text-sm font-semibold">透過背景</div>
                        <div class="text-xs mt-0.5" style="color: var(--cn-text-muted);">線・画像のみ</div>
                      </button>
                    `
                    : ''
                }
              </div>
            </div>

            ${
              totalPages > 1
                ? `
                  <div class="space-y-1.5">
                    <div class="text-xs font-medium" style="color: var(--cn-text-muted);">出力範囲</div>
                    <div class="grid ${state.selectedPageIds.length > 0 ? 'grid-cols-3' : 'grid-cols-2'} gap-2">
                      <button
                        type="button"
                        data-pdf-scope="all"
                        class="cn-btn py-2 px-2.5 rounded-xl border text-xs sm:text-sm font-medium"
                        style="border-color: ${state.scope === 'all' ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                          state.scope === 'all' ? 'var(--cn-active-bg)' : 'transparent'
                        }; color: ${state.scope === 'all' ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                      >全ページ (${totalPages}P)</button>
                      <button
                        type="button"
                        data-pdf-scope="current"
                        class="cn-btn py-2 px-2.5 rounded-xl border text-xs sm:text-sm font-medium"
                        style="border-color: ${state.scope === 'current' ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                          state.scope === 'current' ? 'var(--cn-active-bg)' : 'transparent'
                        }; color: ${state.scope === 'current' ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                      >現在ページ</button>
                      ${
                        state.selectedPageIds.length > 0
                          ? `
                            <button
                              type="button"
                              data-pdf-scope="selected"
                              class="cn-btn py-2 px-2.5 rounded-xl border text-xs sm:text-sm font-medium"
                              style="border-color: ${state.scope === 'selected' ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                                state.scope === 'selected' ? 'var(--cn-active-bg)' : 'transparent'
                              }; color: ${state.scope === 'selected' ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                            >選択 (${state.selectedPageIds.length}P)</button>
                          `
                          : ''
                      }
                    </div>
                  </div>
                `
                : ''
            }

            <div class="rounded-xl p-3 text-xs space-y-1" style="background-color: var(--cn-hover); color: var(--cn-text-muted);">
              <div>ファイル名: <strong style="color: var(--cn-text);">${escapeHtml(fileLabel)}</strong></div>
              <div>${getFormatDescription(state.format)}</div>
            </div>

            <div class="flex justify-end gap-2 pt-1">
              <button
                type="button"
                data-close-pdf
                class="cn-btn h-10 px-4 rounded-xl text-sm font-medium"
                style="color: var(--cn-text-muted);"
              >キャンセル</button>
              <button
                type="button"
                data-run-pdf-export
                ${state.isExporting ? 'disabled' : ''}
                class="cn-btn h-10 px-5 rounded-xl text-sm font-medium"
                style="background-color: var(--cn-active-bg); color: var(--cn-active-text);"
              >${getSubmitButtonLabel(state.format, state.isExporting)}</button>
            </div>
          </div>
        </div>
      </div>
    `;
}

/** 旧来の renderPdfModal 相当の別名エクスポート */
export const renderPdfModal = renderPdfModalHtml;

/**
 * ベクターPDF書き出しモーダル（PagesModal / SyncModal と同型の独立モジュール）。
 * Escape キーで閉じる。書き出し処理自体は callbacks.onRunExport に委譲する。
 */
export class PdfExportModal {
  private readonly hostEl: HTMLElement;
  private readonly callbacks: PdfExportModalCallbacks;

  private isOpen = false;
  private notebookTitle = '';
  private totalPages = 0;
  private format: ExportFormat = 'pdf';
  private mode: ImageExportMode = 'print-white';
  private scope: PdfPageScope = 'all';
  private selectedPageIds: string[] = [];
  private isExporting = false;

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (!this.isOpen || event.key !== 'Escape') return;
    event.stopPropagation();
    this.callbacks.onClose();
    if (this.isOpen) this.close();
  };

  constructor(hostEl: HTMLElement, callbacks: PdfExportModalCallbacks) {
    this.hostEl = hostEl;
    this.callbacks = callbacks;
  }

  public open(params: PdfExportModalOpenParams): void {
    this.isOpen = true;
    document.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keydown', this.handleKeyDown);
    this.notebookTitle = params.notebookTitle;
    this.totalPages = params.totalPages;
    if (params.selectedPageIds !== undefined) {
      this.selectedPageIds = [...params.selectedPageIds];
    }
    if (params.scope !== undefined) {
      this.scope = params.scope;
    }
    if (params.format !== undefined) {
      this.format = params.format;
    }
    if (params.mode !== undefined) {
      this.mode = params.mode;
    }
    if (this.format !== 'png' && this.mode === 'transparent') {
      this.mode = 'print-white';
    }
    this.render();
  }

  public close(): void {
    this.isOpen = false;
    document.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keydown', this.handleKeyDown);
    this.hostEl.classList.add('hidden');
    this.hostEl.innerHTML = '';
  }

  public destroy(): void {
    this.isOpen = false;
    document.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keydown', this.handleKeyDown);
    this.hostEl.classList.add('hidden');
    this.hostEl.innerHTML = '';
  }

  public get openState(): boolean {
    return this.isOpen;
  }

  public get exportingState(): boolean {
    return this.isExporting;
  }

  public setExporting(isExporting: boolean): void {
    this.isExporting = isExporting;
    if (this.isOpen) this.render();
  }

  public setSelectedPageIds(pageIds: string[]): void {
    this.selectedPageIds = [...pageIds];
    if (this.isOpen) this.render();
  }

  private render(): void {
    if (!this.isOpen) {
      this.hostEl.classList.add('hidden');
      this.hostEl.innerHTML = '';
      return;
    }

    this.hostEl.classList.remove('hidden');
    this.hostEl.innerHTML = renderPdfModalHtml({
      notebookTitle: this.notebookTitle,
      totalPages: this.totalPages,
      format: this.format,
      mode: this.mode,
      scope: this.scope,
      selectedPageIds: this.selectedPageIds,
      isExporting: this.isExporting,
    });
    this.bindEvents();
  }

  private bindEvents(): void {
    const el = this.hostEl;

    el.querySelector('[data-pdf-backdrop]')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget && !this.isExporting) {
        this.callbacks.onClose();
        if (this.isOpen) this.close();
      }
    });
    el.querySelectorAll('[data-close-pdf]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (this.isExporting) return;
        this.callbacks.onClose();
        if (this.isOpen) this.close();
      });
    });
    el.querySelectorAll<HTMLButtonElement>('[data-export-format]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const format = btn.dataset.exportFormat;
        if (!isExportFormat(format)) return;
        this.format = format;
        if (this.format !== 'png' && this.mode === 'transparent') {
          this.mode = 'print-white';
        }
        this.render();
      });
    });
    el.querySelectorAll<HTMLButtonElement>('[data-pdf-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.pdfMode;
        if (!isImageExportMode(mode)) return;
        if (mode === 'transparent' && this.format !== 'png') return;
        this.mode = mode;
        this.render();
      });
    });
    el.querySelectorAll<HTMLButtonElement>('[data-pdf-scope]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const scope = btn.dataset.pdfScope;
        if (!isPdfPageScope(scope)) return;
        this.scope = scope;
        this.render();
      });
    });
    el.querySelector('[data-run-pdf-export]')?.addEventListener('click', () => {
      this.callbacks.onRunExport({
        format: this.format,
        mode: this.mode,
        scope: this.scope,
        pageIds: this.scope === 'selected' ? [...this.selectedPageIds] : undefined,
      });
    });
  }
}
