import type { BackgroundTheme } from '../types/note';
import {
  isPopoverKind,
  isToolMode,
  PEN_COLORS,
  type DockEdge,
  type PopoverKind,
  type ToolMode,
} from './canvasPrefs';
import { escapeHtml } from './domUtils';
import { resolveInkColor } from './theme';

export interface ToolbarState {
  dockEdge: DockEdge;
  toolMode: ToolMode;
  penColor: string;
  activePenLabel: string;
  activePenIconSvg: string;
  stabilizerLabel: string;
  canUndo: boolean;
  canRedo: boolean;
  activePopover: PopoverKind;
  theme: BackgroundTheme;
}

export interface ToolbarCallbacks {
  onSelectTool: (mode: ToolMode) => void;
  onPenColor: (color: string) => void;
  onUndo: () => void;
  onRedo: () => void;
  onTogglePopover: (kind: PopoverKind) => void;
  onDockChange: (edge: DockEdge) => void;
  onDragStart: () => void;
}

export function isVerticalDock(edge: DockEdge): boolean {
  return edge === 'left' || edge === 'right';
}

/** 画面端までの距離が最も近い辺を返す */
export function computeNearestEdge(clientX: number, clientY: number): DockEdge {
  const w = window.innerWidth || 1;
  const h = window.innerHeight || 1;
  const nx = clientX / w;
  const ny = clientY / h;

  const distances: { edge: DockEdge; d: number }[] = [
    { edge: 'top', d: ny },
    { edge: 'bottom', d: 1 - ny },
    { edge: 'left', d: nx },
    { edge: 'right', d: 1 - nx },
  ];
  distances.sort((a, b) => a.d - b.d);
  return distances[0].edge;
}

export function applyToolbarPosition(el: HTMLElement, dockEdge: DockEdge): void {
  el.style.top = '';
  el.style.bottom = '';
  el.style.left = '';
  el.style.right = '';
  el.style.transform = '';
  el.style.maxWidth = '';
  el.style.maxHeight = '';
  el.style.overflowX = '';
  el.style.overflowY = '';
  el.style.touchAction = '';

  const pad = '12px';
  if (dockEdge === 'top') {
    // 上端固定ヘッダーのすぐ下・中央にスッキリ配置
    el.style.top = `calc(54px + var(--safe-top))`;
    el.style.left = '50%';
    el.style.transform = 'translateX(-50%)';
    el.style.maxWidth = 'calc(100vw - 24px)';
    el.style.overflowX = 'auto';
    el.style.overflowY = 'hidden';
    el.style.touchAction = 'pan-x';
  } else if (dockEdge === 'bottom') {
    el.style.bottom = `calc(${pad} + env(safe-area-inset-bottom, 0px))`;
    el.style.left = '50%';
    el.style.transform = 'translateX(-50%)';
    el.style.maxWidth = 'calc(100vw - 24px)';
    el.style.overflowX = 'auto';
    el.style.overflowY = 'hidden';
    el.style.touchAction = 'pan-x';
  } else if (dockEdge === 'left') {
    el.style.left = `calc(${pad} + env(safe-area-inset-left, 0px))`;
    el.style.top = 'calc(50% + 22px)';
    el.style.transform = 'translateY(-50%)';
    el.style.maxHeight = 'calc(100vh - 96px)';
    el.style.overflowY = 'auto';
    el.style.touchAction = 'pan-y';
  } else {
    el.style.right = `calc(${pad} + env(safe-area-inset-right, 0px))`;
    el.style.top = 'calc(50% + 22px)';
    el.style.transform = 'translateY(-50%)';
    el.style.maxHeight = 'calc(100vh - 96px)';
    el.style.overflowY = 'auto';
    el.style.touchAction = 'pan-y';
  }
}

export function showDockGuide(el: HTMLElement, edge: DockEdge): void {
  el.classList.remove('hidden');
  el.style.top = '';
  el.style.bottom = '';
  el.style.left = '';
  el.style.right = '';
  el.style.width = '';
  el.style.height = '';

  if (edge === 'top') {
    el.style.top = '64px';
    el.style.left = '12%';
    el.style.right = '12%';
    el.style.height = '52px';
  } else if (edge === 'bottom') {
    el.style.bottom = '12px';
    el.style.left = '12%';
    el.style.right = '12%';
    el.style.height = '52px';
  } else if (edge === 'left') {
    el.style.left = '12px';
    el.style.top = '18%';
    el.style.bottom = '14%';
    el.style.width = '58px';
  } else {
    el.style.right = '12px';
    el.style.top = '16%';
    el.style.bottom = '16%';
    el.style.width = '58px';
  }
}

export function hideDockGuide(el: HTMLElement): void {
  el.classList.add('hidden');
}

/** 4辺ドック型ツールバーのHTMLを生成する（XSSエスケープ済み） */
export function renderToolbarHtml(state: ToolbarState): string {
  const vertical = isVerticalDock(state.dockEdge);
  const divider = vertical
    ? '<div class="w-6 h-px shrink-0" style="background-color: var(--cn-border);"></div>'
    : '<div class="w-px h-5 shrink-0" style="background-color: var(--cn-border);"></div>';

  const toolBtnStyle = (active: boolean) =>
    active
      ? 'background-color: var(--cn-active-bg); color: var(--cn-active-text);'
      : 'color: var(--cn-text-muted);';

  const swatches = PEN_COLORS.map((c) => {
    const selected = state.toolMode === 'pen' && state.penColor === c.value;
    const displayColor = resolveInkColor(c.value, state.theme);
    return `
        <button
          type="button"
          data-pen-color="${escapeHtml(c.value)}"
          title="${escapeHtml(c.label)}"
          aria-label="インク色: ${escapeHtml(c.label)}"
          class="cn-btn w-6 h-6 rounded-full shrink-0 ${
            selected ? 'ring-2 ring-offset-1 ring-blue-500 scale-105' : 'hover:scale-105'
          }"
          style="background-color: ${escapeHtml(displayColor)}; border: 1.5px solid var(--cn-border);"
        ></button>
      `;
  }).join('');

  return `
      <div class="flex ${
        vertical
          ? 'flex-col items-center py-2.5 px-1.5 gap-2'
          : 'flex-row items-center gap-1.5 sm:gap-2 px-3 min-h-[50px] whitespace-nowrap'
      }">
        <!-- 4辺移動ドラッグハンドル -->
        <button
          type="button"
          data-toolbar-drag
          title="ドラッグして上・下・左・右へ移動"
          aria-label="ツールバーをドラッグして移動"
          style="color: var(--cn-text-muted); touch-action: none;"
          class="cn-btn shrink-0 w-8 h-8 rounded-lg flex items-center justify-center cursor-grab active:cursor-grabbing"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <circle cx="9" cy="6" r="1.7"></circle>
            <circle cx="15" cy="6" r="1.7"></circle>
            <circle cx="9" cy="12" r="1.7"></circle>
            <circle cx="15" cy="12" r="1.7"></circle>
            <circle cx="9" cy="18" r="1.7"></circle>
            <circle cx="15" cy="18" r="1.7"></circle>
          </svg>
        </button>

        ${divider}

        <!-- 4ツール（ペン再タップでペン種変更 / ピクセル消しゴム / 投げ縄 / 手のひら） -->
        <div class="flex ${vertical ? 'flex-col' : 'flex-row'} items-center gap-1 shrink-0">
          <button
            type="button"
            data-tool-mode="pen"
            title="ペン（再タップでペン種・太さを変更 / P）"
            aria-label="ペン（${escapeHtml(state.activePenLabel)}）"
            class="cn-btn ${vertical ? 'w-9 h-9 justify-center' : 'h-9 px-2 sm:w-[92px] justify-center gap-1'} rounded-xl flex items-center text-xs font-medium"
            style="${toolBtnStyle(state.toolMode === 'pen')}"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="shrink-0">
              ${state.activePenIconSvg}
            </svg>
            ${vertical ? '' : `<span class="hidden sm:inline truncate">${escapeHtml(state.activePenLabel)}</span>`}
          </button>

          <button
            type="button"
            data-tool-mode="eraser"
            title="ピクセル消しゴム（再タップでサイズ変更 / E）"
            aria-label="ピクセル消しゴム"
            class="cn-btn w-9 h-9 rounded-xl flex items-center justify-center"
            style="${toolBtnStyle(state.toolMode === 'eraser')}"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M20 20H7L3 16c-.6-.6-.6-1.5 0-2.1l10-10c.6-.6 1.5-.6 2.1 0l6 6c.6.6.6 1.5 0 2.1L13 20"></path>
              <path d="M6 11l7 7"></path>
            </svg>
          </button>

          <button
            type="button"
            data-tool-mode="lasso"
            title="投げ縄選択（囲んで移動・拡縮・複製・色変更・削除 / L）"
            aria-label="投げ縄選択"
            class="cn-btn w-9 h-9 rounded-xl flex items-center justify-center"
            style="${toolBtnStyle(state.toolMode === 'lasso')}"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="3 2.5" aria-hidden="true">
              <ellipse cx="12" cy="11" rx="8" ry="6"></ellipse>
              <path d="M9 17c-1 2.5 1 4 3 4" stroke-dasharray="none"></path>
            </svg>
          </button>

          <button
            type="button"
            data-tool-mode="image"
            title="画像編集（タップで選択・ドラッグで移動・拡縮 / I）"
            aria-label="画像編集"
            class="cn-btn w-9 h-9 rounded-xl flex items-center justify-center"
            style="${toolBtnStyle(state.toolMode === 'image')}"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="3" y="4" width="18" height="16" rx="2"></rect>
              <circle cx="8.5" cy="9.5" r="1.5"></circle>
              <path d="M21 15l-5-5L5 20"></path>
            </svg>
          </button>

          <button
            type="button"
            data-tool-mode="hand"
            title="手のひら移動 (H / Space)"
            aria-label="手のひら移動"
            class="cn-btn w-9 h-9 rounded-xl flex items-center justify-center"
            style="${toolBtnStyle(state.toolMode === 'hand')}"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M18 11V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2"></path>
              <path d="M14 10V4a2 2 0 0 0-2-2 2 2 0 0 0-2 2v2"></path>
              <path d="M10 10.5V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2v8"></path>
              <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"></path>
            </svg>
          </button>
        </div>

        <!-- 手ブレ補正（5段階プリセット専用ボタン・固定幅で文字数変化によるツールバー伸縮を防止） -->
        <button
          type="button"
          data-toggle-popover="stabilizer"
          title="手ブレ補正（5段階から選択）"
          aria-label="手ブレ補正: ${escapeHtml(state.stabilizerLabel)}"
          class="cn-btn ${
            vertical ? 'w-11 py-1 flex-col gap-0.5' : 'h-9 w-[92px] flex-row gap-1'
          } rounded-xl border flex items-center justify-center text-xs font-medium shrink-0"
          style="${
            state.activePopover === 'stabilizer'
              ? 'border-color: var(--cn-accent); background-color: var(--cn-hover); color: var(--cn-text);'
              : 'border-color: var(--cn-border); color: var(--cn-text);'
          }"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="shrink-0">
            <path d="M3 17c3.5-6 6.5-6 9 0s5.5 6 9-10"></path>
          </svg>
          <span class="tabular-nums">${vertical ? escapeHtml(state.stabilizerLabel) : `補正:${escapeHtml(state.stabilizerLabel)}`}</span>
        </button>

        ${divider}

        <!-- インク色 -->
        <div class="flex ${vertical ? 'flex-col' : 'flex-row'} items-center gap-1.5 shrink-0">${swatches}</div>

        ${divider}

        <!-- Undo / Redo（戻るボタンと完全に分離） -->
        <div class="flex ${vertical ? 'flex-col' : 'flex-row'} items-center gap-0.5 shrink-0">
          <button
            type="button"
            data-undo
            ${state.canUndo ? '' : 'disabled'}
            title="元に戻す (Ctrl+Z)"
            aria-label="元に戻す"
            class="cn-btn ${vertical ? 'w-9 h-8' : 'h-8 px-2 gap-1'} rounded-lg flex items-center justify-center text-xs font-medium ${state.canUndo ? 'hover:opacity-80' : 'opacity-30 cursor-not-allowed'}"
            style="color: var(--cn-text);"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M3 7v6h6"></path>
              <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"></path>
            </svg>
            ${vertical ? '' : '<span class="hidden lg:inline">戻す</span>'}
          </button>
          <button
            type="button"
            data-redo
            ${state.canRedo ? '' : 'disabled'}
            title="やり直す (Ctrl+Shift+Z)"
            aria-label="やり直す"
            class="cn-btn ${vertical ? 'w-9 h-8' : 'h-8 px-2 gap-1'} rounded-lg flex items-center justify-center text-xs font-medium ${state.canRedo ? 'hover:opacity-80' : 'opacity-30 cursor-not-allowed'}"
            style="color: var(--cn-text);"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M21 7v6h-6"></path>
              <path d="M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3l3 2.7"></path>
            </svg>
            ${vertical ? '' : '<span class="hidden lg:inline">進む</span>'}
          </button>
        </div>
      </div>
    `;
}

/**
 * 4辺ドック型ツールバー（描画・配置・ドラッグ移動・イベントバインド）。
 * 状態は CanvasView が保持し、ここでは表示とユーザー操作の通知のみを行う。
 */
export class CanvasToolbar {
  private readonly toolbarEl: HTMLElement;
  private readonly dockGuideEl: HTMLElement;
  private readonly callbacks: ToolbarCallbacks;

  private lastDockEdge: DockEdge = 'top';
  private draggingPointerId: number | null = null;
  private previewDockEdge: DockEdge | null = null;

  constructor(toolbarEl: HTMLElement, dockGuideEl: HTMLElement, callbacks: ToolbarCallbacks) {
    this.toolbarEl = toolbarEl;
    this.dockGuideEl = dockGuideEl;
    this.callbacks = callbacks;
  }

  public render(state: ToolbarState): void {
    this.lastDockEdge = state.dockEdge;
    applyToolbarPosition(this.toolbarEl, state.dockEdge);
    this.toolbarEl.innerHTML = renderToolbarHtml(state);
    this.bindEvents();
  }

  public destroy(): void {
    this.draggingPointerId = null;
    this.previewDockEdge = null;
    window.removeEventListener('pointermove', this.handleDragMove);
    window.removeEventListener('pointerup', this.handleDragEnd);
    window.removeEventListener('pointercancel', this.handleDragEnd);
  }

  private bindEvents(): void {
    const el = this.toolbarEl;

    const dragHandle = el.querySelector<HTMLButtonElement>('[data-toolbar-drag]');
    if (dragHandle) {
      dragHandle.addEventListener('pointerdown', this.handleDragStart);
      const blockScroll = (e: TouchEvent) => e.preventDefault();
      dragHandle.addEventListener('touchstart', blockScroll, { passive: false });
      dragHandle.addEventListener('touchmove', blockScroll, { passive: false });
    }

    el.querySelectorAll<HTMLButtonElement>('[data-tool-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextMode = btn.dataset.toolMode;
        if (!isToolMode(nextMode)) return;
        this.callbacks.onSelectTool(nextMode);
      });
    });

    el.querySelectorAll<HTMLButtonElement>('[data-pen-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.callbacks.onPenColor(btn.dataset.penColor || PEN_COLORS[0].value);
      });
    });

    el.querySelector<HTMLButtonElement>('[data-undo]')?.addEventListener('click', () => {
      this.callbacks.onUndo();
    });
    el.querySelector<HTMLButtonElement>('[data-redo]')?.addEventListener('click', () => {
      this.callbacks.onRedo();
    });

    el.querySelectorAll<HTMLButtonElement>('[data-toggle-popover]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.togglePopover;
        if (!isPopoverKind(target)) return;
        this.callbacks.onTogglePopover(target);
      });
    });

    // 注: スタイラス専用切替・回転リセット・ズームリセットのボタンは
    // トップナビヘッダー側にあるため、ここ（toolbarEl内）には存在しない。
    // 死コードのバインドは持たないこと。
  }

  private readonly handleDragStart = (e: PointerEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    this.draggingPointerId = e.pointerId;
    const target = e.currentTarget as HTMLElement | null;
    try {
      target?.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    this.callbacks.onDragStart();

    this.previewDockEdge = computeNearestEdge(e.clientX, e.clientY);
    showDockGuide(this.dockGuideEl, this.previewDockEdge);

    window.addEventListener('pointermove', this.handleDragMove);
    window.addEventListener('pointerup', this.handleDragEnd);
    window.addEventListener('pointercancel', this.handleDragEnd);
  };

  private readonly handleDragMove = (e: PointerEvent): void => {
    if (e.pointerId !== this.draggingPointerId) return;
    const edge = computeNearestEdge(e.clientX, e.clientY);
    if (edge !== this.previewDockEdge) {
      this.previewDockEdge = edge;
      showDockGuide(this.dockGuideEl, edge);
    }
  };

  private readonly handleDragEnd = (e: PointerEvent): void => {
    if (e.pointerId !== this.draggingPointerId) return;
    this.draggingPointerId = null;
    window.removeEventListener('pointermove', this.handleDragMove);
    window.removeEventListener('pointerup', this.handleDragEnd);
    window.removeEventListener('pointercancel', this.handleDragEnd);

    hideDockGuide(this.dockGuideEl);

    if (this.previewDockEdge && this.previewDockEdge !== this.lastDockEdge) {
      this.callbacks.onDockChange(this.previewDockEdge);
    }
    this.previewDockEdge = null;
  };
}
