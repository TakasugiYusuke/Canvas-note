import {
  PAGE_SIZE_PRESETS,
  resolvePageBackground,
  type BackgroundSettings,
  type Notebook,
  type Page,
  type PageOrientation,
  type PageSizePreset,
} from '../types/note';
import {
  buildPaperPreviewCss,
  escapeHtml,
  resolvePageOrientation,
  sanitizeCssColor,
  sanitizeImageDataUrl,
} from './domUtils';
import { resolveInkColor } from './theme';

export interface PagesModalCallbacks {
  onClose: () => void;
  onJumpPage: (pageId: string) => void;
  onAddPage: (options?: {
    sizePreset?: Exclude<PageSizePreset, 'infinite' | 'custom'>;
    orientation?: PageOrientation;
  }) => void;
  onDuplicatePage: (pageId: string) => void;
  onDeletePages: (pageIds: string[]) => void;
  onReorderPage: (sourcePageId: string, targetPageId: string) => void;
  onMovePageOrder: (pageId: string, delta: -1 | 1) => void;
  onExportSelectedPdf: (pageIds: string[]) => void;
}

type AddPagePreset = Exclude<PageSizePreset, 'infinite' | 'custom'>;

/** dataset.addPreset の型ガード（unsafe cast を避ける） */
function isAddPagePreset(value: string | undefined): value is AddPagePreset {
  return value === 'a4' || value === 'b5' || value === 'letter';
}

/** dataset.addOrientation の型ガード（unsafe cast を避ける） */
function isPageOrientation(value: string | undefined): value is PageOrientation {
  return value === 'portrait' || value === 'landscape';
}

/** dataset から空でない文字列IDを安全に取り出す */
function getDatasetId(value: string | undefined): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * ページ内の配置アセット（画像・PDF展開ページ）＋ストロークを合成した軽量サムネイルSVGを生成する。
 * Home画面やページ一覧モーダルで共用できる。
 */
export function buildPagePreviewSvg(page: Page, background: BackgroundSettings): string {
  const hasStrokes = page.strokes.length > 0;
  const hasAssets = page.assets.some((a) => sanitizeImageDataUrl(a.dataUrl) !== null);
  if (!hasStrokes && !hasAssets) return '';

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const strokes = page.strokes.slice(0, 80);
  for (const s of strokes) {
    if (s.bbox.minX < minX) minX = s.bbox.minX;
    if (s.bbox.minY < minY) minY = s.bbox.minY;
    if (s.bbox.maxX > maxX) maxX = s.bbox.maxX;
    if (s.bbox.maxY > maxY) maxY = s.bbox.maxY;
  }

  for (const a of page.assets) {
    if (!sanitizeImageDataUrl(a.dataUrl)) continue;
    if (a.x < minX) minX = a.x;
    if (a.y < minY) minY = a.y;
    if (a.x + a.width > maxX) maxX = a.x + a.width;
    if (a.y + a.height > maxY) maxY = a.y + a.height;
  }

  const isPaged = page.sizePreset !== 'infinite' && Boolean(page.width && page.height);
  if (!isPaged && !Number.isFinite(minX)) return '';

  const vbX = isPaged ? 0 : minX - 24;
  const vbY = isPaged ? 0 : minY - 24;
  const vbW = isPaged && page.width ? page.width : Math.max(160, maxX - minX + 48);
  const vbH = isPaged && page.height ? page.height : Math.max(120, maxY - minY + 48);

  const assetTags = page.assets
    .filter((a) => sanitizeImageDataUrl(a.dataUrl) !== null)
    .slice(0, 8)
    .map((a) => {
      const safeDataUrl = sanitizeImageDataUrl(a.dataUrl);
      if (!safeDataUrl) return '';
      return `<image href="${escapeHtml(safeDataUrl)}" x="${a.x.toFixed(1)}" y="${a.y.toFixed(1)}" width="${a.width.toFixed(1)}" height="${a.height.toFixed(1)}" preserveAspectRatio="none" />`;
    })
    .join('');

  const paths = strokes
    .map((s) => {
      if (s.points.length === 0) return '';
      const color = sanitizeCssColor(resolveInkColor(s.color, background.theme));
      const opacity = Number.isFinite(s.opacity) ? Math.min(1, Math.max(0, s.opacity)) : 1;
      const step = s.points.length > 50 ? Math.ceil(s.points.length / 35) : 1;
      const d: string[] = [];
      for (let i = 0; i < s.points.length; i += step) {
        d.push(`${i === 0 ? 'M' : 'L'}${s.points[i].x.toFixed(1)},${s.points[i].y.toFixed(1)}`);
      }
      const last = s.points[s.points.length - 1];
      d.push(`L${last.x.toFixed(1)},${last.y.toFixed(1)}`);
      return `<path d="${d.join(' ')}" fill="none" stroke="${escapeHtml(color)}" stroke-width="${Math.max(2, s.width * 1.2).toFixed(1)}" stroke-linecap="round" stroke-linejoin="round" stroke-opacity="${opacity}" />`;
    })
    .join('');

  return `<svg viewBox="${vbX.toFixed(1)} ${vbY.toFixed(1)} ${vbW.toFixed(1)} ${vbH.toFixed(1)}" class="w-full h-full" preserveAspectRatio="xMidYMid meet" aria-hidden="true">${assetTags}${paths}</svg>`;
}

function formatPageBadge(page: Page): string {
  if (page.sizePreset === 'infinite') return '無限';
  const orientLabel = resolvePageOrientation(page) === 'landscape' ? '横' : '縦';
  if (page.sizePreset === 'a4') return `A4 ${orientLabel}`;
  if (page.sizePreset === 'b5') return `B5 ${orientLabel}`;
  if (page.sizePreset === 'letter') return `Letter ${orientLabel}`;
  return `PDF ${orientLabel}`;
}

/**
 * 複数ページサムネイル一覧・並び替え・一括操作モーダル（canvasView.ts から分離）
 */
export class PagesModal {
  private readonly hostEl: HTMLElement;
  private readonly callbacks: PagesModalCallbacks;

  private isOpen = false;
  private selectionMode = false;
  private selectedIds = new Set<string>();
  private draftAddPreset: Exclude<PageSizePreset, 'infinite' | 'custom'> = 'a4';
  private draftAddOrientation: PageOrientation = 'portrait';
  private draggingPageId: string | null = null;
  private lastNotebook: Notebook | null = null;

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (!this.isOpen || event.key !== 'Escape') return;
    event.stopPropagation();
    this.callbacks.onClose();
    if (this.isOpen) this.close();
  };

  constructor(hostEl: HTMLElement, callbacks: PagesModalCallbacks) {
    this.hostEl = hostEl;
    this.callbacks = callbacks;
  }

  public open(notebook: Notebook): void {
    this.isOpen = true;
    document.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keydown', this.handleKeyDown);
    this.selectionMode = false;
    this.selectedIds.clear();
    const active =
      notebook.pages.find((p) => p.id === notebook.activePageId) ?? notebook.pages[0];
    if (
      active &&
      (active.sizePreset === 'a4' || active.sizePreset === 'b5' || active.sizePreset === 'letter')
    ) {
      this.draftAddPreset = active.sizePreset;
      this.draftAddOrientation = active.orientation ?? 'portrait';
    }
    this.render(notebook);
  }

  public close(): void {
    this.isOpen = false;
    document.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keydown', this.handleKeyDown);
    this.selectionMode = false;
    this.selectedIds.clear();
    this.draggingPageId = null;
    this.hostEl.classList.add('hidden');
    this.hostEl.innerHTML = '';
  }

  public destroy(): void {
    this.close();
  }

  public get openState(): boolean {
    return this.isOpen;
  }

  public render(notebook: Notebook): void {
    this.lastNotebook = notebook;
    if (!this.isOpen) {
      this.hostEl.classList.add('hidden');
      this.hostEl.innerHTML = '';
      return;
    }

    // 削除されたページIDを選択集合から掃除
    const validIds = new Set(notebook.pages.map((p) => p.id));
    for (const id of [...this.selectedIds]) {
      if (!validIds.has(id)) this.selectedIds.delete(id);
    }

    this.hostEl.classList.remove('hidden');
    const activeId = notebook.activePageId;
    const total = notebook.pages.length;
    const isPagedNotebook = notebook.mode === 'paged';
    const selectedCount = this.selectedIds.size;
    const canDeleteSelected = selectedCount > 0 && selectedCount < total;

    this.hostEl.innerHTML = `
      <div class="w-full h-full bg-slate-950/50 flex items-center justify-center p-3 sm:p-4" data-pages-backdrop>
        <div
          class="cn-popover w-full max-w-4xl max-h-[86dvh] rounded-2xl border shadow-2xl flex flex-col overflow-hidden"
          style="background-color: var(--cn-surface-solid); border-color: var(--cn-border); color: var(--cn-text);"
          role="dialog"
          aria-modal="true"
          aria-label="ページ一覧"
        >
          <!-- ヘッダー -->
          <div class="px-4 sm:px-5 py-3.5 border-b flex flex-wrap items-center justify-between gap-2" style="border-color: var(--cn-border);">
            <div class="min-w-0">
              <h2 class="text-base font-semibold truncate">${escapeHtml(notebook.title)} — ページ一覧</h2>
              <p class="text-xs mt-0.5 tabular-nums" style="color: var(--cn-text-muted);">
                全 ${total} ページ · ドラッグまたは ← → で並び替え
              </p>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <button
                type="button"
                data-toggle-select-mode
                class="cn-btn h-8 px-3 rounded-lg text-xs font-medium border"
                style="border-color: ${this.selectionMode ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                  this.selectionMode ? 'var(--cn-hover)' : 'transparent'
                }; color: var(--cn-text);"
              >${this.selectionMode ? '選択を終了' : '複数選択'}</button>
              <button
                type="button"
                data-close-pages
                aria-label="閉じる"
                class="cn-btn w-8 h-8 rounded-lg flex items-center justify-center"
                style="color: var(--cn-text-muted);"
              >✕</button>
            </div>
          </div>

          <!-- サブバー（新規ページ追加オプション または 複数選択アクション） -->
          <div class="px-4 sm:px-5 py-2.5 border-b flex flex-wrap items-center justify-between gap-2" style="border-color: var(--cn-border); background-color: var(--cn-hover);">
            ${
              this.selectionMode
                ? `
                  <div class="flex items-center gap-2 text-xs">
                    <span class="font-medium tabular-nums">${selectedCount} ページ選択中</span>
                    <button type="button" data-select-all class="cn-btn px-2 py-1 rounded border" style="border-color: var(--cn-border);">すべて選択</button>
                    <button type="button" data-clear-select class="cn-btn px-2 py-1 rounded border" style="border-color: var(--cn-border);">解除</button>
                  </div>
                  <div class="flex items-center gap-2">
                    <button
                      type="button"
                      data-export-selected
                      ${selectedCount === 0 ? 'disabled' : ''}
                      class="cn-btn h-8 px-3 rounded-lg text-xs font-medium ${selectedCount === 0 ? 'opacity-40 cursor-not-allowed' : ''}"
                      style="background-color: var(--cn-active-bg); color: var(--cn-active-text);"
                    >選択ページを書き出し</button>
                    <button
                      type="button"
                      data-delete-selected
                      ${canDeleteSelected ? '' : 'disabled'}
                      title="${selectedCount >= total ? '最低1ページ残す必要があります' : '選択ページを削除'}"
                      class="cn-btn h-8 px-3 rounded-lg text-xs font-medium bg-red-600 text-white ${canDeleteSelected ? 'hover:bg-red-700' : 'opacity-40 cursor-not-allowed'}"
                    >一括削除</button>
                  </div>
                `
                : `
                  <div class="flex flex-wrap items-center gap-2">
                    ${
                      isPagedNotebook
                        ? `
                          <span class="text-xs font-medium" style="color: var(--cn-text-muted);">追加用紙:</span>
                          <div class="inline-flex rounded-lg border overflow-hidden" style="border-color: var(--cn-border);">
                            ${(['a4', 'b5', 'letter'] as const)
                              .map((preset) => {
                                const active = this.draftAddPreset === preset;
                                return `
                                  <button
                                    type="button"
                                    data-add-preset="${preset}"
                                    class="cn-btn px-2.5 py-1 text-xs font-medium"
                                    style="background-color: ${active ? 'var(--cn-active-bg)' : 'transparent'}; color: ${
                                      active ? 'var(--cn-active-text)' : 'var(--cn-text)'
                                    };"
                                  >${PAGE_SIZE_PRESETS[preset].label}</button>
                                `;
                              })
                              .join('')}
                          </div>
                          <div class="inline-flex rounded-lg border overflow-hidden" style="border-color: var(--cn-border);">
                            ${(['portrait', 'landscape'] as const)
                              .map((ori) => {
                                const active = this.draftAddOrientation === ori;
                                return `
                                  <button
                                    type="button"
                                    data-add-orientation="${ori}"
                                    class="cn-btn px-2.5 py-1 text-xs font-medium"
                                    style="background-color: ${active ? 'var(--cn-active-bg)' : 'transparent'}; color: ${
                                      active ? 'var(--cn-active-text)' : 'var(--cn-text)'
                                    };"
                                  >${ori === 'portrait' ? '縦' : '横'}</button>
                                `;
                              })
                              .join('')}
                          </div>
                        `
                        : `<span class="text-xs" style="color: var(--cn-text-muted);">無限キャンバスページ</span>`
                    }
                  </div>
                  <button
                    type="button"
                    data-modal-add-page
                    class="cn-btn h-8 px-3.5 rounded-lg text-xs font-medium"
                    style="background-color: var(--cn-active-bg); color: var(--cn-active-text);"
                  >+ ページを追加</button>
                `
            }
          </div>

          <!-- ページサムネイルグリッド -->
          <div class="p-4 sm:p-5 overflow-y-auto grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
            ${notebook.pages
              .map((page, idx) => {
                const isCurrent = page.id === activeId;
                const isSelected = this.selectedIds.has(page.id);
                const pageBg = resolvePageBackground(notebook.background, page);
                const paperCss = buildPaperPreviewCss(pageBg, 12);
                const previewSvg = buildPagePreviewSvg(page, pageBg);
                const isLandscape = resolvePageOrientation(page) === 'landscape';
                const escapedPageId = escapeHtml(page.id);
                const borderStyle = isSelected
                  ? 'var(--cn-accent)'
                  : isCurrent
                    ? 'var(--cn-accent)'
                    : 'var(--cn-border)';

                return `
                  <div
                    draggable="${!this.selectionMode}"
                    data-page-card="${escapedPageId}"
                    class="rounded-xl border overflow-hidden flex flex-col transition-transform"
                    style="border-color: ${borderStyle}; box-shadow: ${
                      isSelected || isCurrent ? '0 0 0 2px rgba(37,99,235,0.24)' : 'none'
                    };"
                  >
                    <button
                      type="button"
                      data-card-action="${escapedPageId}"
                      class="relative ${isLandscape ? 'aspect-[4/3]' : 'aspect-[3/4]'} w-full overflow-hidden border-b"
                      style="${paperCss} border-color: var(--cn-border);"
                    >
                      ${
                        previewSvg
                          ? `<div class="absolute inset-1.5 pointer-events-none">${previewSvg}</div>`
                          : `<div class="absolute inset-0 flex items-center justify-center text-xs pointer-events-none" style="color: var(--cn-text-muted);">白紙</div>`
                      }
                      <span
                        class="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded text-[11px] font-semibold tabular-nums"
                        style="background-color: var(--cn-surface); color: var(--cn-text);"
                      >${idx + 1}</span>
                      <span
                        class="absolute bottom-1.5 right-1.5 px-1.5 py-0.5 rounded text-[10px] font-medium"
                        style="background-color: var(--cn-surface); color: var(--cn-text-muted);"
                      >${formatPageBadge(page)}</span>
                      ${
                        this.selectionMode
                          ? `
                            <span
                              class="absolute top-1.5 right-1.5 w-5 h-5 rounded-md border flex items-center justify-center text-xs font-bold"
                              style="border-color: ${isSelected ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                                isSelected ? 'var(--cn-accent)' : 'var(--cn-surface-solid)'
                              }; color: #ffffff;"
                            >${isSelected ? '✓' : ''}</span>
                          `
                          : ''
                      }
                    </button>

                    <div class="p-1.5 flex items-center justify-between gap-1 text-xs">
                      <div class="flex items-center gap-0.5">
                        <button
                          type="button"
                          data-move-page-left="${escapedPageId}"
                          ${idx === 0 ? 'disabled' : ''}
                          title="前へ移動"
                          class="cn-btn w-6 h-6 rounded flex items-center justify-center ${idx === 0 ? 'opacity-25' : ''}"
                        >←</button>
                        <button
                          type="button"
                          data-move-page-right="${escapedPageId}"
                          ${idx === total - 1 ? 'disabled' : ''}
                          title="後ろへ移動"
                          class="cn-btn w-6 h-6 rounded flex items-center justify-center ${idx === total - 1 ? 'opacity-25' : ''}"
                        >→</button>
                      </div>
                      <div class="flex items-center gap-1">
                        <button type="button" data-dup-page="${escapedPageId}" title="複製" class="cn-btn px-1.5 py-0.5 rounded hover:opacity-75">複製</button>
                        ${
                          total > 1
                            ? `<button type="button" data-del-page="${escapedPageId}" title="削除" class="cn-btn px-1.5 py-0.5 rounded text-red-500 hover:bg-red-500/10">削除</button>`
                            : ''
                        }
                      </div>
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>
      </div>
    `;

    this.bindEvents(notebook);
  }

  private bindEvents(notebook: Notebook): void {
    const el = this.hostEl;

    el.querySelector('[data-pages-backdrop]')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) {
        this.callbacks.onClose();
      }
    });
    el.querySelector('[data-close-pages]')?.addEventListener('click', () => {
      this.callbacks.onClose();
    });

    el.querySelector('[data-toggle-select-mode]')?.addEventListener('click', () => {
      this.selectionMode = !this.selectionMode;
      if (!this.selectionMode) this.selectedIds.clear();
      if (this.lastNotebook) this.render(this.lastNotebook);
    });

    el.querySelector('[data-select-all]')?.addEventListener('click', () => {
      this.selectedIds = new Set(notebook.pages.map((p) => p.id));
      if (this.lastNotebook) this.render(this.lastNotebook);
    });
    el.querySelector('[data-clear-select]')?.addEventListener('click', () => {
      this.selectedIds.clear();
      if (this.lastNotebook) this.render(this.lastNotebook);
    });
    el.querySelector('[data-export-selected]')?.addEventListener('click', () => {
      const ids = notebook.pages.filter((p) => this.selectedIds.has(p.id)).map((p) => p.id);
      if (ids.length > 0) this.callbacks.onExportSelectedPdf(ids);
    });
    el.querySelector('[data-delete-selected]')?.addEventListener('click', () => {
      const ids = notebook.pages.filter((p) => this.selectedIds.has(p.id)).map((p) => p.id);
      if (ids.length > 0 && ids.length < notebook.pages.length) {
        this.selectedIds.clear();
        this.callbacks.onDeletePages(ids);
      }
    });

    el.querySelectorAll<HTMLButtonElement>('[data-add-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.addPreset;
        if (!isAddPagePreset(preset)) return;
        this.draftAddPreset = preset;
        if (this.lastNotebook) this.render(this.lastNotebook);
      });
    });

    el.querySelectorAll<HTMLButtonElement>('[data-add-orientation]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const orientation = btn.dataset.addOrientation;
        if (!isPageOrientation(orientation)) return;
        this.draftAddOrientation = orientation;
        if (this.lastNotebook) this.render(this.lastNotebook);
      });
    });

    el.querySelector('[data-modal-add-page]')?.addEventListener('click', () => {
      this.callbacks.onAddPage(
        notebook.mode === 'paged'
          ? { sizePreset: this.draftAddPreset, orientation: this.draftAddOrientation }
          : undefined,
      );
    });

    el.querySelectorAll<HTMLButtonElement>('[data-card-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = getDatasetId(btn.dataset.cardAction);
        if (!id) return;
        if (this.selectionMode) {
          if (this.selectedIds.has(id)) {
            this.selectedIds.delete(id);
          } else {
            this.selectedIds.add(id);
          }
          if (this.lastNotebook) this.render(this.lastNotebook);
        } else {
          this.callbacks.onClose();
          this.callbacks.onJumpPage(id);
        }
      });
    });

    el.querySelectorAll<HTMLButtonElement>('[data-move-page-left]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = getDatasetId(btn.dataset.movePageLeft);
        if (id) this.callbacks.onMovePageOrder(id, -1);
      });
    });
    el.querySelectorAll<HTMLButtonElement>('[data-move-page-right]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = getDatasetId(btn.dataset.movePageRight);
        if (id) this.callbacks.onMovePageOrder(id, 1);
      });
    });
    el.querySelectorAll<HTMLButtonElement>('[data-dup-page]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = getDatasetId(btn.dataset.dupPage);
        if (id) this.callbacks.onDuplicatePage(id);
      });
    });
    el.querySelectorAll<HTMLButtonElement>('[data-del-page]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = getDatasetId(btn.dataset.delPage);
        if (id) this.callbacks.onDeletePages([id]);
      });
    });

    // ドラッグ＆ドロップによるページ並び替え
    el.querySelectorAll<HTMLElement>('[data-page-card]').forEach((card) => {
      const pageId = getDatasetId(card.dataset.pageCard);
      if (!pageId) return;

      card.addEventListener('dragstart', (e) => {
        if (this.selectionMode) {
          e.preventDefault();
          return;
        }
        this.draggingPageId = pageId;
        card.style.opacity = '0.5';
        e.dataTransfer?.setData('text/plain', pageId);
      });

      card.addEventListener('dragend', () => {
        this.draggingPageId = null;
        card.style.opacity = '1';
      });

      card.addEventListener('dragover', (e) => {
        if (!this.draggingPageId || this.draggingPageId === pageId) return;
        e.preventDefault();
        card.style.transform = 'scale(1.02)';
      });

      card.addEventListener('dragleave', () => {
        card.style.transform = '';
      });

      card.addEventListener('drop', (e) => {
        e.preventDefault();
        card.style.transform = '';
        const sourceId = this.draggingPageId || e.dataTransfer?.getData('text/plain');
        if (sourceId && sourceId !== pageId) {
          this.callbacks.onReorderPage(sourceId, pageId);
        }
        this.draggingPageId = null;
      });
    });
  }
}
