import type { PopoverKind, SaveStatus } from './canvasPrefs';
import { escapeHtml } from './domUtils';
import { formatRoomCode } from '../realtime/realtimeClient';
import type { RealtimeConnectionStatus, RealtimeRole } from '../types/realtimeSync';

export interface CanvasNavHeaderState {
  title: string;
  pageIdx: number;
  totalPages: number;
  activePopover: PopoverKind;
  stylusOnly: boolean;
  realtime?: {
    status: RealtimeConnectionStatus;
    role: RealtimeRole | null;
    roomCode: string | null;
    peerConnected: boolean;
    followPeerCamera: boolean;
    isEphemeral: boolean;
  };
}

export interface CanvasNavHeaderCallbacks {
  onBackHome: () => void;
  onTitleChange: (title: string) => void;
  onPrevPage: () => void;
  onNextPage: () => void;
  onOpenPages: () => void;
  onAddPage: () => void;
  onImportMedia: () => void;
  onOpenPdfModal: () => void;
  onToggleBgPopover: () => void;
  onToggleStylus: () => void;
  onResetRotation: () => void;
  onResetView: () => void;
  onOpenRealtimeModal?: () => void;
  onToggleFollowCamera?: () => void;
  onSaveEphemeralNotebook?: () => void;
}

function renderRealtimeControls(realtime: CanvasNavHeaderState['realtime']): string {
  if (!realtime) return '';

  const ephemeralHtml = realtime.isEphemeral
    ? `
      <button
        type="button"
        data-save-ephemeral
        title="この端末に保存"
        aria-label="この端末に保存"
        class="cn-btn transition-colors duration-200 h-8 px-1.5 sm:px-2 rounded-lg flex items-center gap-1 text-xs font-medium hover:opacity-80 shrink-0"
        style="color: var(--cn-accent);"
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 3v12"></path>
          <polyline points="7 10 12 15 17 10"></polyline>
          <path d="M4 21h16"></path>
        </svg>
        <span class="hidden sm:inline">保存</span>
      </button>
    `
    : '';

  if (realtime.status === 'idle' || realtime.status === 'disconnected') {
    return `${ephemeralHtml}
        <button
          type="button"
          data-realtime-open
          title="ライブ共有"
          aria-label="ライブ共有"
          class="cn-btn transition-colors duration-200 h-8 px-2 rounded-lg flex items-center gap-1 text-xs font-medium hover:opacity-80 shrink-0"
          style="color: var(--cn-text);"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="18" cy="5" r="3"></circle>
            <circle cx="6" cy="12" r="3"></circle>
            <circle cx="18" cy="19" r="3"></circle>
            <line x1="8.59" y1="13.51" x2="15.42" y2="17.49"></line>
            <line x1="15.41" y1="6.51" x2="8.59" y2="10.49"></line>
          </svg>
          <span class="hidden md:inline">ライブ共有</span>
        </button>`;
  }

  const dotColor = realtime.peerConnected ? '#16a34a' : '#d97706';
  const statusLabel =
    realtime.status === 'reconnecting'
      ? '再接続中'
      : realtime.peerConnected
        ? '接続中'
        : '接続中・相手を待っています';
  const codeText = realtime.roomCode ? formatRoomCode(realtime.roomCode) : '';
  const follow = realtime.followPeerCamera;

  return `${ephemeralHtml}
        <button
          type="button"
          data-realtime-open
          title="${escapeHtml(`リアルタイム共有（${statusLabel}）`)}"
          aria-label="${escapeHtml(`リアルタイム共有（${statusLabel}）`)}"
          class="cn-btn transition-colors duration-200 h-8 px-1.5 sm:px-2 rounded-lg flex items-center gap-1.5 text-xs font-medium hover:opacity-80 shrink-0"
          style="color: var(--cn-text); background-color: var(--cn-hover);"
        >
          <span class="w-2 h-2 rounded-full shrink-0" style="background-color: ${escapeHtml(dotColor)};" aria-hidden="true"></span>
          ${codeText ? `<span class="hidden sm:inline tabular-nums" style="font-variant-numeric: tabular-nums;">${escapeHtml(codeText)}</span>` : ''}
        </button>

        <button
          type="button"
          data-realtime-follow
          role="switch"
          aria-checked="${follow}"
          title="相手の視点に追従"
          aria-label="相手の視点に追従"
          class="cn-btn transition-colors duration-200 h-8 px-1.5 rounded-lg flex items-center gap-1.5 shrink-0"
          style="color: var(--cn-text);"
        >
          <span class="hidden sm:inline text-xs font-medium">追従</span>
          <span class="relative inline-block w-7 h-4 rounded-full shrink-0 transition-colors duration-200" style="background-color: ${follow ? 'var(--cn-accent)' : 'var(--cn-border)'};" aria-hidden="true">
            <span class="absolute top-0.5 w-3 h-3 rounded-full" style="background-color: #ffffff; left: ${follow ? '14px' : '2px'};"></span>
          </span>
        </button>`;
}

/** 上端固定ナビヘッダーのHTMLを生成する（タイトルはエスケープ済み） */
export function renderNavHeaderHtml(state: CanvasNavHeaderState): string {
  const { pageIdx, totalPages } = state;
  const hasPrev = pageIdx > 0;
  const hasNext = pageIdx < totalPages - 1;

  return `
      <div class="flex items-center gap-1.5 min-w-0">
        <button
          type="button"
          data-back-home
          title="ノート一覧へ戻る"
          aria-label="ノート一覧へ戻る"
          class="cn-btn h-8 px-2 rounded-lg flex items-center gap-1.5 text-sm font-medium hover:opacity-80 shrink-0"
          style="color: var(--cn-text);"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path>
            <polyline points="9 22 9 12 15 12 15 22"></polyline>
          </svg>
          <span class="hidden sm:inline">一覧</span>
        </button>

        <div class="w-px h-4 shrink-0" style="background-color: var(--cn-border);"></div>

        <input
          type="text"
          data-title-input
          value="${escapeHtml(state.title)}"
          aria-label="ノートタイトル"
          class="min-w-0 w-28 sm:w-44 bg-transparent text-sm font-medium px-1.5 py-1 rounded-lg focus:outline-none truncate"
          style="color: var(--cn-text);"
        />

        <div class="w-px h-4 shrink-0" style="background-color: var(--cn-border);"></div>

        <!-- ページ切替・一覧・追加 -->
        <div class="flex items-center gap-0.5 shrink-0">
          ${
            totalPages > 1
              ? `
                <button
                  type="button"
                  data-prev-page
                  ${hasPrev ? '' : 'disabled'}
                  title="前のページ"
                  aria-label="前のページ"
                  class="cn-btn w-7 h-7 rounded-lg flex items-center justify-center ${hasPrev ? 'hover:opacity-80' : 'opacity-30 cursor-not-allowed'}"
                  style="color: var(--cn-text);"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"></polyline></svg>
                </button>
              `
              : ''
          }

          <button
            type="button"
            data-open-pages
            title="ページ一覧を開く"
            aria-label="ページ一覧"
            class="cn-btn h-7 px-2 rounded-lg flex items-center gap-1 text-xs font-medium tabular-nums"
            style="color: var(--cn-text); background-color: var(--cn-hover);"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="3" y="3" width="7" height="7" rx="1"></rect>
              <rect x="14" y="3" width="7" height="7" rx="1"></rect>
              <rect x="3" y="14" width="7" height="7" rx="1"></rect>
              <rect x="14" y="14" width="7" height="7" rx="1"></rect>
            </svg>
            <span>${pageIdx + 1}/${totalPages}</span>
          </button>

          ${
            totalPages > 1
              ? `
                <button
                  type="button"
                  data-next-page
                  ${hasNext ? '' : 'disabled'}
                  title="次のページ"
                  aria-label="次のページ"
                  class="cn-btn w-7 h-7 rounded-lg flex items-center justify-center ${hasNext ? 'hover:opacity-80' : 'opacity-30 cursor-not-allowed'}"
                  style="color: var(--cn-text);"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>
                </button>
              `
              : ''
          }

          <button
            type="button"
            data-add-page
            title="新しいページを追加"
            aria-label="新しいページを追加"
            class="cn-btn w-7 h-7 rounded-lg flex items-center justify-center hover:opacity-80"
            style="color: var(--cn-accent);"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true">
              <line x1="12" y1="5" x2="12" y2="19"></line>
              <line x1="5" y1="12" x2="19" y2="12"></line>
            </svg>
          </button>
        </div>
      </div>

      <!-- 右側: 保存状態・読込・PDF出力・用紙設定・スタイラス専用・回転/ズーム -->
      <div class="flex items-center gap-1 sm:gap-1.5 shrink-0">
        ${renderRealtimeControls(state.realtime)}

        <span
          data-save-label
          class="hidden xl:inline-block shrink-0 text-xs tabular-nums pr-1"
          style="color: var(--cn-text-muted);"
        ></span>

        <button
          type="button"
          data-import-media
          title="画像または複数ページPDFを読み込む"
          aria-label="画像・PDFを読み込む"
          class="cn-btn h-8 px-2 rounded-lg flex items-center gap-1 text-xs font-medium hover:opacity-80"
          style="color: var(--cn-text);"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="3" y="3" width="18" height="18" rx="2"></rect>
            <circle cx="8.5" cy="8.5" r="1.5"></circle>
            <polyline points="21 15 16 10 5 21"></polyline>
          </svg>
          <span class="hidden md:inline">読込</span>
        </button>

        <button
          type="button"
          data-open-pdf-modal
          title="PDF・PNG・JPGで書き出す"
          aria-label="書き出し"
          class="cn-btn h-8 px-2 rounded-lg flex items-center gap-1 text-xs font-medium hover:opacity-80"
          style="color: var(--cn-text);"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"></path>
            <polyline points="16 6 12 2 8 6"></polyline>
            <line x1="12" y1="2" x2="12" y2="15"></line>
          </svg>
          <span class="hidden md:inline">書き出し</span>
        </button>

        <button
          type="button"
          data-toggle-popover="bg"
          title="用紙・表紙・ジェスチャー設定"
          aria-label="用紙・表紙・設定"
          class="cn-btn h-8 px-2 rounded-lg flex items-center gap-1 text-xs font-medium"
          style="${
            state.activePopover === 'bg'
              ? 'background-color: var(--cn-hover); color: var(--cn-text);'
              : 'color: var(--cn-text);'
          }"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="3" y="3" width="18" height="18" rx="2"></rect>
            <line x1="3" y1="9" x2="21" y2="9"></line>
            <line x1="3" y1="15" x2="21" y2="15"></line>
            <line x1="9" y1="3" x2="9" y2="21"></line>
            <line x1="15" y1="3" x2="15" y2="21"></line>
          </svg>
          <span class="hidden md:inline">用紙</span>
        </button>

        <button
          type="button"
          data-toggle-stylus
          aria-pressed="${state.stylusOnly}"
          title="スタイラス専用モード切替（ON: 指はパン＆ピンチ、Apple Pencilで描画）"
          class="cn-btn h-8 px-2 rounded-lg flex items-center gap-1 text-xs font-medium border"
          style="${
            state.stylusOnly
              ? 'background-color: var(--cn-active-bg); color: var(--cn-active-text); border-color: transparent;'
              : 'background-color: transparent; color: var(--cn-text-muted); border-color: var(--cn-border);'
          }"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path>
          </svg>
          <span class="hidden sm:inline">${state.stylusOnly ? 'ペン専用' : '指も描画'}</span>
        </button>

        <button
          type="button"
          data-reset-rotation
          title="クリックで回転を0°へリセット (R)"
          class="hidden cn-btn h-8 px-2 text-xs rounded-lg font-medium tabular-nums border flex items-center justify-center"
          style="color: var(--cn-accent); border-color: var(--cn-border);"
        >0°</button>

        <button
          type="button"
          data-reset-zoom
          title="クリックで100%・0°へリセット (0)"
          class="cn-btn h-8 px-2 text-xs rounded-lg font-medium tabular-nums flex items-center justify-center"
          style="color: var(--cn-text-muted);"
          data-zoom-label
        >100%</button>
      </div>
    `;
}

/**
 * 上端固定ナビヘッダー（ホームへ戻る・タイトル・ページ切替・保存状態・ズーム/回転ラベル）。
 * 保存/ズーム/回転ラベルの最新値を保持し、再描画後も復元する。
 */
export class CanvasNavHeader {
  private readonly el: HTMLElement;
  private readonly callbacks: CanvasNavHeaderCallbacks;

  private zoomLabelEl: HTMLElement | null = null;
  private rotationBtnEl: HTMLButtonElement | null = null;
  private saveLabelEl: HTMLElement | null = null;

  private saveStatus: SaveStatus = 'saved';
  private importStatusText = '';
  private zoom = 1;
  private rotation = 0;

  constructor(el: HTMLElement, callbacks: CanvasNavHeaderCallbacks) {
    this.el = el;
    this.callbacks = callbacks;
  }

  public render(state: CanvasNavHeaderState): void {
    this.el.innerHTML = renderNavHeaderHtml(state);
    this.saveLabelEl = this.el.querySelector<HTMLElement>('[data-save-label]');
    this.zoomLabelEl = this.el.querySelector<HTMLElement>('[data-zoom-label]');
    this.rotationBtnEl = this.el.querySelector<HTMLButtonElement>('[data-reset-rotation]');
    this.updateSaveLabel(this.saveStatus, this.importStatusText);
    this.updateZoomLabel({ zoom: this.zoom, rotation: this.rotation });
    this.bindEvents();
  }

  public updateSaveLabel(saveStatus: SaveStatus, importStatusText: string): void {
    this.saveStatus = saveStatus;
    this.importStatusText = importStatusText;
    if (!this.saveLabelEl) return;
    if (importStatusText) {
      this.saveLabelEl.textContent = importStatusText;
      return;
    }
    const map: Record<SaveStatus, string> = {
      idle: '',
      saving: '保存中...',
      saved: '保存済み',
      error: '保存エラー',
    };
    this.saveLabelEl.textContent = map[saveStatus];
  }

  public updateZoomLabel(camera: { zoom: number; rotation?: number }): void {
    this.zoom = camera.zoom;
    this.rotation = camera.rotation ?? 0;
    if (this.zoomLabelEl) {
      this.zoomLabelEl.textContent = `${Math.round(this.zoom * 100)}%`;
    }
    if (this.rotationBtnEl) {
      const deg = Math.round((this.rotation * 180) / Math.PI);
      if (deg === 0) {
        this.rotationBtnEl.classList.add('hidden');
      } else {
        this.rotationBtnEl.classList.remove('hidden');
        this.rotationBtnEl.textContent = `${deg > 0 ? `+${deg}` : deg}°`;
      }
    }
  }

  public destroy(): void {
    this.zoomLabelEl = null;
    this.rotationBtnEl = null;
    this.saveLabelEl = null;
    this.el.innerHTML = '';
  }

  private bindEvents(): void {
    const el = this.el;

    el.querySelector('[data-back-home]')?.addEventListener('click', () => {
      this.callbacks.onBackHome();
    });

    const titleInput = el.querySelector<HTMLInputElement>('[data-title-input]');
    titleInput?.addEventListener('input', () => {
      this.callbacks.onTitleChange(titleInput.value);
    });

    el.querySelector('[data-prev-page]')?.addEventListener('click', () => {
      this.callbacks.onPrevPage();
    });
    el.querySelector('[data-next-page]')?.addEventListener('click', () => {
      this.callbacks.onNextPage();
    });
    el.querySelector('[data-open-pages]')?.addEventListener('click', () => {
      this.callbacks.onOpenPages();
    });
    el.querySelector('[data-add-page]')?.addEventListener('click', () => {
      this.callbacks.onAddPage();
    });
    el.querySelector('[data-import-media]')?.addEventListener('click', () => {
      this.callbacks.onImportMedia();
    });
    el.querySelector('[data-open-pdf-modal]')?.addEventListener('click', () => {
      this.callbacks.onOpenPdfModal();
    });
    el.querySelector('[data-toggle-popover="bg"]')?.addEventListener('click', () => {
      this.callbacks.onToggleBgPopover();
    });
    el.querySelector('[data-toggle-stylus]')?.addEventListener('click', () => {
      this.callbacks.onToggleStylus();
    });
    el.querySelector('[data-reset-rotation]')?.addEventListener('click', () => {
      this.callbacks.onResetRotation();
    });
    el.querySelector('[data-reset-zoom]')?.addEventListener('click', () => {
      this.callbacks.onResetView();
    });
    el.querySelector('[data-realtime-open]')?.addEventListener('click', () => {
      this.callbacks.onOpenRealtimeModal?.();
    });
    el.querySelector('[data-realtime-follow]')?.addEventListener('click', () => {
      this.callbacks.onToggleFollowCamera?.();
    });
    el.querySelector('[data-save-ephemeral]')?.addEventListener('click', () => {
      this.callbacks.onSaveEphemeralNotebook?.();
    });
  }
}
