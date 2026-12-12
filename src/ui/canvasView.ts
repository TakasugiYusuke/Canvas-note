import {
  createCenteredCamera,
  resetRotationAtCenter,
  screenToWorld,
  worldToScreen,
  type Point2D,
} from '../engine/camera';
import { CanvasInputController } from '../engine/input';
import { CanvasRenderer, type LiveOverlay } from '../engine/renderer';
import { importMediaFile, importPdfAsPages } from '../io/importer';
import {
  buildPdfFileName,
  exportAndSaveVectorPdf,
  type PdfExportMode,
  type PdfPageScope,
} from '../io/pdfExporter';
import { addCustomPen, getAllPens, getPenDefinition, removeCustomPen } from '../pens/registry';
import {
  clampStrength,
  DEFAULT_STABILIZER_CONFIG,
  StrokeStabilizer,
  type StabilizerConfig,
  type StabilizerMode,
} from '../pens/stabilizer';
import { PixelEraserSession } from '../tools/eraser';
import { HistoryManager } from '../tools/history';
import {
  buildReplaceCommandForIds,
  computeSelectionBounds,
  deleteSelectedStrokes,
  duplicateSelectedStrokes,
  recolorSelectedStrokes,
  scaleSelectedStrokes,
  selectStrokesInLasso,
  translateSelectedStrokes,
} from '../tools/lasso';
import {
  computeStrokeBBox,
  createDefaultCover,
  createEmptyPage,
  generateId,
  getPageDimensions,
  PAGE_SIZE_PRESETS,
  type BBox,
  type BackgroundPattern,
  type BackgroundTheme,
  type BuiltinPenId,
  type CameraState,
  type CoverPattern,
  type Notebook,
  type Page,
  type PageOrientation,
  type PageSizePreset,
  type PenId,
  type Stroke,
} from '../types/note';
import { COVER_COLORS, COVER_PATTERNS } from './coverDesign';
import { PagesModal } from './pagesModal';
import { applyThemeVars, getThemeTokens, resolveInkColor } from './theme';

export interface CanvasViewCallbacks {
  onBackHome: () => void;
  onNotebookChange: (updated: Notebook) => void;
}

export type DockEdge = 'top' | 'bottom' | 'left' | 'right';
type ToolMode = 'pen' | 'eraser' | 'lasso' | 'hand';
type PopoverKind = 'none' | 'pen' | 'stabilizer' | 'eraser' | 'bg';
type LassoInteraction = 'none' | 'drawing' | 'moving' | 'scaling';

const STORAGE_DOCK_KEY = 'canvasnote:toolbarDock';
const STORAGE_STABILIZER_CONFIG_KEY = 'canvasnote:stabilizerConfig';
const STORAGE_STABILIZER_KEY = 'canvasnote:stabilizerStrength';
const STORAGE_ERASER_RADIUS_KEY = 'canvasnote:eraserRadius';
const STORAGE_MULTITAP_KEY = 'canvasnote:multiFingerTapUndo';
const STORAGE_STRICT_PALM_KEY = 'canvasnote:strictPalmRejection';
const STORAGE_PEN_PREFS_KEY = 'canvasnote:penPrefs';

interface SavedPenPrefs {
  activePenId: PenId;
  penColor: string;
  widthsByPenId: Record<string, number>;
}

const NORMAL_WIDTH_PRESETS = [
  { label: '極細', width: 1.2, dotPx: 3 },
  { label: '細', width: 1.8, dotPx: 5 },
  { label: '中', width: 2.6, dotPx: 7 },
  { label: '太', width: 4.0, dotPx: 10 },
  { label: '極太', width: 6.5, dotPx: 14 },
] as const;

const HIGHLIGHTER_WIDTH_PRESETS = [
  { label: '極細', width: 8, dotPx: 6 },
  { label: '細', width: 12, dotPx: 9 },
  { label: '中', width: 16, dotPx: 12 },
  { label: '太', width: 22, dotPx: 15 },
  { label: '極太', width: 30, dotPx: 18 },
] as const;

const PEN_COLORS = [
  { id: 'black', label: '黒', value: '#111827' },
  { id: 'red', label: '赤', value: '#ef4444' },
  { id: 'blue', label: '青', value: '#2563eb' },
  { id: 'green', label: '緑', value: '#16a34a' },
  { id: 'orange', label: 'オレンジ', value: '#f97316' },
] as const;

/** 手ブレ補正 3モード（ibisPaint / Goodnotes 型のシンプルな選択肢） */
const STABILIZER_MODE_OPTIONS: { id: StabilizerMode; label: string; desc: string }[] = [
  { id: 'off', label: 'オフ', desc: '補正なし・遅延ゼロの生入力' },
  { id: 'realtime', label: 'リアルタイム', desc: '書きながら滑らかに（漢字の折れ角は保持）' },
  { id: 'after', label: 'あとから', desc: '描き中は遅延ゼロ・ペンを離した直後に整形' },
];

const THEME_OPTIONS: { id: BackgroundTheme; label: string }[] = [
  { id: 'white', label: '白' },
  { id: 'cream', label: 'クリーム' },
  { id: 'dark', label: 'ダーク' },
];

const PATTERN_OPTIONS: { id: BackgroundPattern; label: string }[] = [
  { id: 'blank', label: '無地' },
  { id: 'grid', label: '方眼' },
  { id: 'dot', label: 'ドット' },
  { id: 'ruled', label: '罫線' },
];

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getStabilizerBadgeLabel(cfg: StabilizerConfig): string {
  if (cfg.mode === 'off' || cfg.strength <= 0) return 'オフ';
  if (cfg.mode === 'after') return `後${cfg.strength}`;
  return `前${cfg.strength}`;
}

function loadSavedDock(): DockEdge {
  try {
    const raw = localStorage.getItem(STORAGE_DOCK_KEY);
    if (raw === 'top' || raw === 'bottom' || raw === 'left' || raw === 'right') return raw;
  } catch {
    // ignore
  }
  return 'top';
}

function loadSavedStabilizerConfig(): StabilizerConfig {
  try {
    const rawJson = localStorage.getItem(STORAGE_STABILIZER_CONFIG_KEY);
    if (rawJson) {
      const parsed = JSON.parse(rawJson) as Partial<StabilizerConfig> & {
        preStrength?: number;
        postStrength?: number;
      };
      if (parsed.mode === 'off' || parsed.mode === 'realtime' || parsed.mode === 'after') {
        return {
          mode: parsed.mode,
          strength: clampStrength(parsed.strength ?? DEFAULT_STABILIZER_CONFIG.strength),
        };
      }
      // 旧形式からの自動移行
      if (typeof parsed.preStrength === 'number' || typeof parsed.postStrength === 'number') {
        const pre = parsed.preStrength ?? 0;
        const post = parsed.postStrength ?? 0;
        if (pre <= 0 && post <= 0) return { mode: 'off', strength: 0 };
        if (pre <= 0 && post > 0) return { mode: 'after', strength: clampStrength(post) };
        return { mode: 'realtime', strength: clampStrength(pre) };
      }
    }
    const legacy = localStorage.getItem(STORAGE_STABILIZER_KEY);
    if (legacy !== null) {
      const n = clampStrength(Number(legacy));
      return { mode: n <= 0 ? 'off' : 'realtime', strength: n };
    }
  } catch {
    // ignore
  }
  return { ...DEFAULT_STABILIZER_CONFIG };
}

function saveStabilizerConfig(cfg: StabilizerConfig): void {
  try {
    localStorage.setItem(STORAGE_STABILIZER_CONFIG_KEY, JSON.stringify(cfg));
  } catch {
    // ignore
  }
}

function loadSavedEraserRadius(): number {
  try {
    const raw = localStorage.getItem(STORAGE_ERASER_RADIUS_KEY);
    if (raw !== null) {
      const n = Number(raw);
      if (Number.isFinite(n)) return Math.min(50, Math.max(6, Math.round(n)));
    }
  } catch {
    // ignore
  }
  return 16;
}

function loadSavedMultiTap(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_MULTITAP_KEY);
    if (raw === 'false') return false;
  } catch {
    // ignore
  }
  return true;
}

function loadSavedStrictPalm(): boolean {
  try {
    return localStorage.getItem(STORAGE_STRICT_PALM_KEY) === 'true';
  } catch {
    return false;
  }
}

function loadSavedPenPrefs(): SavedPenPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_PEN_PREFS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SavedPenPrefs>;
      const activePenId =
        typeof parsed.activePenId === 'string' ? parsed.activePenId : 'fountain';
      const penColor =
        typeof parsed.penColor === 'string' && parsed.penColor ? parsed.penColor : '#111827';
      const widthsByPenId =
        parsed.widthsByPenId && typeof parsed.widthsByPenId === 'object'
          ? parsed.widthsByPenId
          : {};
      return { activePenId, penColor, widthsByPenId };
    }
  } catch {
    // ignore
  }
  return { activePenId: 'fountain', penColor: '#111827', widthsByPenId: {} };
}

function savePenPrefs(prefs: SavedPenPrefs): void {
  try {
    localStorage.setItem(STORAGE_PEN_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore
  }
}

/**
 * キャンバス画面UIシェル
 * - 左上固定ナビピル（ホームへ戻る・タイトル・ページ切替/追加・ページ一覧）
 * - 4辺可動ツールバー（ペン再タップで3種切替、手ブレ補正は5段階プリセット、ピクセル消しゴム、投げ縄、Undo/Redo）
 * - Goodnotes 風 複数ページサムネイル管理モーダル
 */
export class CanvasView {
  private readonly container: HTMLElement;
  private readonly callbacks: CanvasViewCallbacks;

  private notebook: Notebook;
  private camera: CameraState;
  private activeStroke: Stroke | null = null;

  private toolMode: ToolMode = 'pen';
  private penPrefs: SavedPenPrefs = loadSavedPenPrefs();
  private penId: PenId;
  private penColor: string;
  private penWidth: number;
  private penOpacity: number;
  private eraserRadius: number = loadSavedEraserRadius();
  private isAddingCustomPen = false;
  private customPenDraftName = '';
  private customPenDraftStyle: BuiltinPenId = 'fountain';
  private customPenDraftWidth = 3.0;
  private customPenDraftPressure = 70;
  private customPenDraftVelocity = 60;
  private customPenDraftSharpness = 65;

  private readonly stabilizer: StrokeStabilizer;
  private readonly history = new HistoryManager();
  private readonly eraserSession = new PixelEraserSession();

  private eraserCursor: { x: number; y: number; radius: number } | null = null;

  private lassoInteraction: LassoInteraction = 'none';
  private lassoPath: Point2D[] = [];
  private selectedStrokeIds = new Set<string>();
  private lassoDragStart: Point2D | null = null;
  private lassoBeforeStrokes: Stroke[] | null = null;
  private lassoInitialBounds: BBox | null = null;

  private stylusOnly = true;
  private multiFingerTapUndo = loadSavedMultiTap();
  private strictPalmRejection = loadSavedStrictPalm();
  private dockEdge: DockEdge = loadSavedDock();
  private activePopover: PopoverKind = 'none';
  private dismissedPopoverOnPointerDown = false;
  private pagesModal!: PagesModal;
  private pdfModalOpen = false;
  private pdfExportMode: PdfExportMode = 'print-white';
  private pdfPageScope: PdfPageScope = 'all';
  private pdfSelectedPageIds: string[] = [];
  private isExportingPdf = false;
  private importStatusText = '';
  private saveStatus: 'idle' | 'saving' | 'saved' | 'error' = 'saved';

  private draggingToolbarPointerId: number | null = null;
  private previewDockEdge: DockEdge | null = null;

  private rootEl!: HTMLElement;
  private stageEl!: HTMLElement;
  private staticCanvas!: HTMLCanvasElement;
  private liveCanvas!: HTMLCanvasElement;
  private navPillEl!: HTMLElement;
  private toolbarEl!: HTMLElement;
  private popoverEl!: HTMLElement;
  private selectionBarEl!: HTMLElement;
  private pageEdgesEl!: HTMLElement;
  private pagesModalEl!: HTMLElement;
  private pdfModalEl!: HTMLElement;
  private fileInputEl!: HTMLInputElement;
  private dockGuideEl!: HTMLElement;
  private zoomLabelEl: HTMLElement | null = null;
  private rotationBtnEl: HTMLButtonElement | null = null;
  private saveLabelEl: HTMLElement | null = null;

  private renderer!: CanvasRenderer;
  private input!: CanvasInputController;
  private resizeObserver: ResizeObserver | null = null;

  constructor(container: HTMLElement, notebook: Notebook, callbacks: CanvasViewCallbacks) {
    this.container = container;
    this.notebook = notebook;
    this.callbacks = callbacks;
    const restoredDef = getPenDefinition(this.penPrefs.activePenId);
    this.penId = restoredDef.id;
    this.penColor = this.penPrefs.penColor;
    this.penWidth = this.penPrefs.widthsByPenId[restoredDef.id] ?? restoredDef.defaultWidth;
    this.penOpacity = restoredDef.defaultOpacity;
    this.camera = { ...this.getActivePage().camera };
    this.stabilizer = new StrokeStabilizer(loadSavedStabilizerConfig());

    this.mountDom();
    this.initEngine();
    window.addEventListener('keydown', this.handleGlobalKeyDown);
  }

  public setSaveStatus(status: 'idle' | 'saving' | 'saved' | 'error'): void {
    this.saveStatus = status;
    this.updateSaveLabel();
  }

  public destroy(): void {
    window.removeEventListener('keydown', this.handleGlobalKeyDown);
    window.removeEventListener('pointermove', this.handleToolbarDragMove);
    window.removeEventListener('pointerup', this.handleToolbarDragEnd);
    window.removeEventListener('pointercancel', this.handleToolbarDragEnd);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.input?.destroy();
    this.renderer?.destroy();
    this.container.innerHTML = '';
  }

  private getActivePageIndex(): number {
    const idx = this.notebook.pages.findIndex((p) => p.id === this.notebook.activePageId);
    return idx >= 0 ? idx : 0;
  }

  private getActivePage(): Page {
    return this.notebook.pages[this.getActivePageIndex()] ?? this.notebook.pages[0];
  }

  private isVerticalDock(): boolean {
    return this.dockEdge === 'left' || this.dockEdge === 'right';
  }

  private buildCurrentOverlay(): LiveOverlay | null {
    const selectionBounds =
      this.selectedStrokeIds.size > 0
        ? computeSelectionBounds(this.getActivePage().strokes, this.selectedStrokeIds)
        : null;
    const hasLasso = this.lassoPath.length > 1;
    const hasEraser = this.eraserCursor !== null;

    if (!selectionBounds && !hasLasso && !hasEraser) return null;
    return {
      eraserCursor: this.eraserCursor,
      lassoPath: hasLasso ? this.lassoPath : null,
      selectionBounds,
    };
  }

  private renderLiveNow(): void {
    this.renderer.requestLiveRender(
      this.activeStroke,
      this.notebook.background,
      this.camera,
      this.buildCurrentOverlay(),
    );
  }

  private mountDom(): void {
    this.container.innerHTML = `
      <div class="relative w-full h-full overflow-hidden no-touch-zoom" data-canvas-root style="background-color: var(--cn-canvas-bg); color: var(--cn-text);">
        <!-- 2枚重ね Canvas ステージ -->
        <div class="absolute inset-0" data-canvas-stage>
          <canvas data-static-canvas class="absolute inset-0 block pointer-events-none"></canvas>
          <canvas data-live-canvas class="absolute inset-0 block touch-none"></canvas>
        </div>

        <!-- 4辺ドック移動時のドロップ先ガイド -->
        <div
          data-dock-guide
          class="hidden pointer-events-none absolute z-30 rounded-2xl border-2 border-dashed border-blue-500 bg-blue-500/15"
        ></div>

        <!-- 常に上端固定：standalone時はステータスバー帯の下へ安全オフセット -->
        <nav
          data-nav-pill
          aria-label="ノートナビゲーション"
          class="no-touch-zoom fixed top-0 left-0 right-0 z-20 border-b flex items-center justify-between gap-2 px-3"
          style="padding-top: var(--safe-top); min-height: calc(44px + var(--safe-top)); background-color: var(--cn-surface-solid); border-color: var(--cn-border);"
        ></nav>

        <!-- 4辺可動フローティング描画ツールバー（ソリッド背景・内容幅ぴったり） -->
        <header
          data-toolbar
          class="no-touch-zoom absolute z-20 w-max rounded-2xl border shadow-md"
          style="background-color: var(--cn-surface-solid); border-color: var(--cn-border);"
        ></header>

        <!-- ポップオーバー（ペン設定 / 5段階手ブレ補正 / 消しゴムサイズ / 用紙・表紙・設定） -->
        <div
          data-popover
          class="hidden cn-popover no-touch-zoom absolute z-30 w-72 rounded-2xl border p-4 shadow-xl space-y-4"
          style="background-color: var(--cn-surface-solid); border-color: var(--cn-border); color: var(--cn-text);"
        ></div>

        <!-- 投げ縄選択フローティングアクションバー -->
        <div
          data-selection-bar
          class="hidden cn-popover no-touch-zoom absolute z-30 rounded-xl border px-2 py-1.5 shadow-lg flex items-center gap-1.5"
          style="background-color: var(--cn-surface-solid); border-color: var(--cn-border); color: var(--cn-text);"
        ></div>

        <!-- 画面端の控えめなページ送りボタン（ページ型ノート／複数ページ時） -->
        <div data-page-edges class="pointer-events-none fixed inset-y-0 inset-x-0 z-10"></div>

        <!-- 複数ページサムネイル一覧モーダル -->
        <div data-pages-modal class="hidden fixed inset-0 z-40"></div>

        <!-- ベクターPDF書き出しモーダル -->
        <div data-pdf-modal class="hidden fixed inset-0 z-40"></div>

        <!-- 画像・PDF読み込み用ファイル入力 -->
        <input
          type="file"
          data-media-file-input
          accept="image/*,application/pdf"
          class="hidden"
        />
      </div>
    `;

    this.rootEl = this.container.querySelector<HTMLElement>('[data-canvas-root]')!;
    this.stageEl = this.container.querySelector<HTMLElement>('[data-canvas-stage]')!;
    this.staticCanvas = this.container.querySelector<HTMLCanvasElement>('[data-static-canvas]')!;
    this.liveCanvas = this.container.querySelector<HTMLCanvasElement>('[data-live-canvas]')!;
    this.navPillEl = this.container.querySelector<HTMLElement>('[data-nav-pill]')!;
    this.toolbarEl = this.container.querySelector<HTMLElement>('[data-toolbar]')!;
    this.popoverEl = this.container.querySelector<HTMLElement>('[data-popover]')!;
    this.selectionBarEl = this.container.querySelector<HTMLElement>('[data-selection-bar]')!;
    this.pageEdgesEl = this.container.querySelector<HTMLElement>('[data-page-edges]')!;
    this.pagesModalEl = this.container.querySelector<HTMLElement>('[data-pages-modal]')!;
    this.pdfModalEl = this.container.querySelector<HTMLElement>('[data-pdf-modal]')!;
    this.fileInputEl = this.container.querySelector<HTMLInputElement>('[data-media-file-input]')!;
    this.dockGuideEl = this.container.querySelector<HTMLElement>('[data-dock-guide]')!;

    this.pagesModal = new PagesModal(this.pagesModalEl, {
      onClose: () => this.pagesModal.close(),
      onJumpPage: (pageId) => this.switchToPage(pageId),
      onAddPage: (opts) => this.addPageAfterCurrent(opts),
      onDuplicatePage: (pageId) => this.duplicatePageById(pageId),
      onDeletePages: (pageIds) => this.deletePagesByIds(pageIds),
      onReorderPage: (srcId, tgtId) => this.reorderPageByDrag(srcId, tgtId),
      onMovePageOrder: (pageId, delta) => this.movePageOrder(pageId, delta),
      onExportSelectedPdf: (pageIds) => {
        this.pagesModal.close();
        this.pdfSelectedPageIds = pageIds;
        this.pdfPageScope = 'selected';
        this.pdfModalOpen = true;
        this.renderPdfModal();
      },
    });

    this.fileInputEl.addEventListener('change', () => {
      const file = this.fileInputEl.files?.[0];
      this.fileInputEl.value = '';
      if (file) void this.handleImportFile(file);
    });

    const prevent = (e: Event) => e.preventDefault();
    for (const el of [this.navPillEl, this.toolbarEl, this.popoverEl, this.selectionBarEl]) {
      el.addEventListener('gesturestart', prevent, { passive: false });
      el.addEventListener('gesturechange', prevent, { passive: false });
    }

    applyThemeVars(this.rootEl, this.notebook.background.theme);
    this.renderNavPill();
    this.renderPageEdges();
    this.renderToolbar();
    this.renderPopover();
    this.renderSelectionBar();
  }

  private initEngine(): void {
    this.renderer = new CanvasRenderer(this.staticCanvas, this.liveCanvas);
    this.syncCameraForActivePage();

    const rect = this.stageEl.getBoundingClientRect();
    this.renderer.resize(rect.width || window.innerWidth, rect.height || window.innerHeight);
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderer.flush();
    this.updateZoomLabel();

    this.resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          this.renderer.resize(width, height);
          this.renderer.requestStaticRender(
            this.getActivePage(),
            this.notebook.background,
            this.camera,
          );
          this.renderLiveNow();
          this.renderSelectionBar();
        }
      }
    });
    this.resizeObserver.observe(this.stageEl);

    this.input = new CanvasInputController(
      this.liveCanvas,
      {
        getCamera: () => this.camera,
        onCameraChange: (nextCamera) => {
          this.camera = nextCamera;
          this.updateZoomLabel();
          // ピンチ・パン・回転中は GPU CSS transform で 120fps を維持し、閾値超過時のみベクター再描画
          const appliedGpuPreview = this.renderer.applyInteractiveCamera(this.camera);
          if (!appliedGpuPreview) {
            this.renderer.requestStaticRender(
              this.getActivePage(),
              this.notebook.background,
              this.camera,
            );
          }
          if (this.activeStroke || this.selectedStrokeIds.size > 0 || this.eraserCursor) {
            this.renderLiveNow();
          }
          if (this.selectedStrokeIds.size > 0) {
            this.renderSelectionBar();
          }
        },
        onCameraCommit: (nextCamera) => {
          this.camera = nextCamera;
          // 操作終了時に即座に高精細ベクター再描画してクッキリ戻す
          this.renderer.requestStaticRender(
            this.getActivePage(),
            this.notebook.background,
            this.camera,
          );
          this.commitPageUpdate((p) => ({
            ...p,
            camera: { ...nextCamera },
          }));
        },
        onStrokeStart: (point) => this.handleToolPointerStart(point),
        onStrokeMove: (points) => this.handleToolPointerMove(points),
        onStrokeEnd: (finalPoint) => this.handleToolPointerEnd(finalPoint),
        onStrokeCancel: () => this.handleToolPointerCancel(),
        onBeforeCanvasPointerDown: () => {
          if (this.activePopover !== 'none') {
            this.activePopover = 'none';
            this.isAddingCustomPen = false;
            this.renderToolbar();
            this.renderPopover();
            return true;
          }
          return false;
        },
        onTwoFingerTap: () => this.handleUndo(),
        onThreeFingerTap: () => this.handleRedo(),
      },
      {
        stylusOnly: this.stylusOnly,
        panMode: this.toolMode === 'hand',
        multiFingerTapUndo: this.multiFingerTapUndo,
        strictPalmRejection: this.strictPalmRejection,
      },
    );
  }

  private syncCameraForActivePage(): void {
    const page = this.getActivePage();
    const rect = this.stageEl.getBoundingClientRect();
    if (
      page.sizePreset !== 'infinite' &&
      page.camera.x === 0 &&
      page.camera.y === 0 &&
      page.camera.zoom === 1 &&
      (page.camera.rotation ?? 0) === 0
    ) {
      this.camera = createCenteredCamera(
        page,
        rect.width || window.innerWidth,
        rect.height || window.innerHeight,
      );
    } else {
      this.camera = { ...page.camera };
    }
  }

  // ---- 複数ページ管理（切替・追加・複製・削除・並び替え） ----

  private switchToPage(pageId: string): void {
    if (pageId === this.notebook.activePageId) return;
    if (!this.notebook.pages.some((p) => p.id === pageId)) return;

    this.clearSelection();
    this.history.clear();
    this.notebook = {
      ...this.notebook,
      activePageId: pageId,
      updatedAt: Date.now(),
    };
    this.syncCameraForActivePage();
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderer.flush();
    this.updateZoomLabel();
    this.renderNavPill();
    this.renderPageEdges();
    this.renderToolbar();
    this.callbacks.onNotebookChange(this.notebook);
  }

  private addPageAfterCurrent(options?: {
    sizePreset?: Exclude<PageSizePreset, 'infinite' | 'custom'>;
    orientation?: PageOrientation;
  }): void {
    const currentIdx = this.getActivePageIndex();
    const currentPage = this.getActivePage();
    const inheritedPreset: PageSizePreset =
      options?.sizePreset ??
      (currentPage.sizePreset === 'a4' ||
      currentPage.sizePreset === 'b5' ||
      currentPage.sizePreset === 'letter'
        ? currentPage.sizePreset
        : this.notebook.mode === 'paged'
          ? 'a4'
          : 'infinite');
    const inheritedOrientation: PageOrientation =
      options?.orientation ??
      currentPage.orientation ??
      (currentPage.width && currentPage.height && currentPage.width > currentPage.height
        ? 'landscape'
        : 'portrait');

    const newPage = createEmptyPage(currentIdx + 1, this.notebook.mode, {
      sizePreset: inheritedPreset,
      orientation: inheritedOrientation,
    });
    const nextPages = [...this.notebook.pages];
    nextPages.splice(currentIdx + 1, 0, newPage);
    const normalized = nextPages.map((p, idx) => ({ ...p, order: idx }));

    this.clearSelection();
    this.history.clear();
    this.notebook = {
      ...this.notebook,
      pages: normalized,
      activePageId: newPage.id,
      updatedAt: Date.now(),
    };
    this.syncCameraForActivePage();
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderer.flush();
    this.updateZoomLabel();
    this.renderNavPill();
    this.renderPageEdges();
    this.renderToolbar();
    if (this.pagesModal.openState) this.pagesModal.render(this.notebook);
    this.callbacks.onNotebookChange(this.notebook);
  }

  private duplicatePageById(pageId: string): void {
    const idx = this.notebook.pages.findIndex((p) => p.id === pageId);
    if (idx < 0) return;
    const src = this.notebook.pages[idx];
    const now = Date.now();
    const copy: Page = {
      ...src,
      id: generateId('page'),
      strokes: src.strokes.map((s) => ({ ...s, id: generateId('stroke') })),
      assets: src.assets.map((a) => ({ ...a, id: generateId('asset') })),
      camera: { ...src.camera },
      createdAt: now,
      updatedAt: now,
    };
    const nextPages = [...this.notebook.pages];
    nextPages.splice(idx + 1, 0, copy);
    this.notebook = {
      ...this.notebook,
      pages: nextPages.map((p, i) => ({ ...p, order: i })),
      activePageId: copy.id,
      updatedAt: now,
    };
    this.history.clear();
    this.syncCameraForActivePage();
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderer.flush();
    this.renderNavPill();
    this.renderPageEdges();
    if (this.pagesModal.openState) this.pagesModal.render(this.notebook);
    this.callbacks.onNotebookChange(this.notebook);
  }

  private deletePagesByIds(pageIds: string[]): void {
    if (pageIds.length === 0) return;
    const removeSet = new Set(pageIds);
    const remaining = this.notebook.pages
      .filter((p) => !removeSet.has(p.id))
      .map((p, i) => ({ ...p, order: i }));
    if (remaining.length === 0) return;

    const prevIdx = this.getActivePageIndex();
    const nextActiveId = removeSet.has(this.notebook.activePageId)
      ? remaining[Math.min(prevIdx, remaining.length - 1)].id
      : this.notebook.activePageId;

    this.notebook = {
      ...this.notebook,
      pages: remaining,
      activePageId: nextActiveId,
      updatedAt: Date.now(),
    };
    this.history.clear();
    this.syncCameraForActivePage();
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderer.flush();
    this.renderNavPill();
    this.renderPageEdges();
    if (this.pagesModal.openState) this.pagesModal.render(this.notebook);
    this.callbacks.onNotebookChange(this.notebook);
  }

  private movePageOrder(pageId: string, delta: -1 | 1): void {
    const idx = this.notebook.pages.findIndex((p) => p.id === pageId);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= this.notebook.pages.length) return;
    const nextPages = [...this.notebook.pages];
    const [moved] = nextPages.splice(idx, 1);
    nextPages.splice(targetIdx, 0, moved);
    this.notebook = {
      ...this.notebook,
      pages: nextPages.map((p, i) => ({ ...p, order: i })),
      updatedAt: Date.now(),
    };
    this.renderNavPill();
    this.renderPageEdges();
    if (this.pagesModal.openState) this.pagesModal.render(this.notebook);
    this.callbacks.onNotebookChange(this.notebook);
  }

  private reorderPageByDrag(sourcePageId: string, targetPageId: string): void {
    const srcIdx = this.notebook.pages.findIndex((p) => p.id === sourcePageId);
    const tgtIdx = this.notebook.pages.findIndex((p) => p.id === targetPageId);
    if (srcIdx < 0 || tgtIdx < 0 || srcIdx === tgtIdx) return;
    const nextPages = [...this.notebook.pages];
    const [moved] = nextPages.splice(srcIdx, 1);
    nextPages.splice(tgtIdx, 0, moved);
    this.notebook = {
      ...this.notebook,
      pages: nextPages.map((p, i) => ({ ...p, order: i })),
      updatedAt: Date.now(),
    };
    this.renderNavPill();
    this.renderPageEdges();
    if (this.pagesModal.openState) this.pagesModal.render(this.notebook);
    this.callbacks.onNotebookChange(this.notebook);
  }

  private renderPageEdges(): void {
    const el = this.pageEdgesEl;
    if (!el) return;
    const total = this.notebook.pages.length;
    const isPaged = this.notebook.mode === 'paged';
    if (!isPaged && total <= 1) {
      el.innerHTML = '';
      return;
    }

    const idx = this.getActivePageIndex();
    const hasPrev = idx > 0;
    const hasNext = idx < total - 1;
    // ドックが左・右にある場合は干渉しないよう反対側またはオフセットを調整
    const leftOffset = this.dockEdge === 'left' ? 'left-[72px]' : 'left-2';
    const rightOffset = this.dockEdge === 'right' ? 'right-[72px]' : 'right-2';

    el.innerHTML = `
      ${
        hasPrev
          ? `
            <button
              type="button"
              data-edge-prev
              title="前のページ (PageUp)"
              aria-label="前のページ"
              class="cn-btn pointer-events-auto no-touch-zoom fixed ${leftOffset} top-1/2 -translate-y-1/2 w-8 h-14 rounded-full border shadow-sm flex items-center justify-center opacity-55 hover:opacity-100 transition-opacity"
              style="background-color: var(--cn-surface); border-color: var(--cn-border); color: var(--cn-text);"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"></polyline></svg>
            </button>
          `
          : ''
      }
      ${
        hasNext
          ? `
            <button
              type="button"
              data-edge-next
              title="次のページ (PageDown)"
              aria-label="次のページ"
              class="cn-btn pointer-events-auto no-touch-zoom fixed ${rightOffset} top-1/2 -translate-y-1/2 w-8 h-14 rounded-full border shadow-sm flex items-center justify-center opacity-55 hover:opacity-100 transition-opacity"
              style="background-color: var(--cn-surface); border-color: var(--cn-border); color: var(--cn-text);"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>
            </button>
          `
          : isPaged
            ? `
              <button
                type="button"
                data-edge-add
                title="末尾に新しいページを追加"
                aria-label="末尾に新しいページを追加"
                class="cn-btn pointer-events-auto no-touch-zoom fixed ${rightOffset} top-1/2 -translate-y-1/2 w-8 h-14 rounded-full border shadow-sm flex items-center justify-center opacity-55 hover:opacity-100 transition-opacity"
                style="background-color: var(--cn-surface); border-color: var(--cn-border); color: var(--cn-accent);"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
              </button>
            `
            : ''
      }
    `;

    el.querySelector('[data-edge-prev]')?.addEventListener('click', () => {
      const i = this.getActivePageIndex();
      if (i > 0) this.switchToPage(this.notebook.pages[i - 1].id);
    });
    el.querySelector('[data-edge-next]')?.addEventListener('click', () => {
      const i = this.getActivePageIndex();
      if (i < this.notebook.pages.length - 1) this.switchToPage(this.notebook.pages[i + 1].id);
    });
    el.querySelector('[data-edge-add]')?.addEventListener('click', () => {
      this.addPageAfterCurrent();
    });
  }

  // ---- ツール別のポインタ処理ディスパッチ ----

  private handleToolPointerStart(point: { x: number; y: number; pressure: number; timestamp: number }): void {
    // メニュー（ポップオーバー）表示中にキャンバスをタップ/ペンタッチした場合は、書かずにメニューを閉じるだけ
    if (this.activePopover !== 'none') {
      this.activePopover = 'none';
      this.dismissedPopoverOnPointerDown = true;
      this.renderToolbar();
      this.renderPopover();
      return;
    }
    this.dismissedPopoverOnPointerDown = false;

    if (this.toolMode === 'pen') {
      this.clearSelection();
      const now = Date.now();
      const initialPoints = this.stabilizer.begin(point, this.camera.zoom);
      const penDef = getPenDefinition(this.penId);
      this.activeStroke = {
        id: generateId('stroke'),
        penId: this.penId,
        penProfile: penDef.profile ? { ...penDef.profile } : undefined,
        color: this.penColor,
        width: this.penWidth,
        opacity: this.penOpacity,
        points: initialPoints,
        bbox: computeStrokeBBox(initialPoints, this.penWidth),
        createdAt: now,
        updatedAt: now,
      };
      this.renderLiveNow();
      return;
    }

    if (this.toolMode === 'eraser') {
      this.clearSelection();
      const worldRadius = this.eraserRadius / Math.max(0.2, this.camera.zoom);
      this.eraserCursor = { x: point.x, y: point.y, radius: worldRadius };
      const page = this.getActivePage();
      this.eraserSession.begin(page.strokes, point);
      const res = this.eraserSession.eraseTo(page.strokes, point, worldRadius);
      if (res.changed) {
        this.updatePageStrokesSilent(res.strokes);
        this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
      }
      this.renderLiveNow();
      return;
    }

    if (this.toolMode === 'lasso') {
      this.handleLassoStart(point);
    }
  }

  private handleToolPointerMove(points: { x: number; y: number; pressure: number; timestamp: number }[]): void {
    if (this.dismissedPopoverOnPointerDown) return;
    if (points.length === 0) return;

    if (this.toolMode === 'pen') {
      if (!this.activeStroke) return;
      this.activeStroke.points = this.stabilizer.push(points);
      this.renderLiveNow();
      return;
    }

    if (this.toolMode === 'eraser') {
      const worldRadius = this.eraserRadius / Math.max(0.2, this.camera.zoom);
      let currentStrokes = this.getActivePage().strokes;
      let anyChanged = false;
      for (const pt of points) {
        const res = this.eraserSession.eraseTo(currentStrokes, pt, worldRadius);
        if (res.changed) {
          currentStrokes = res.strokes;
          anyChanged = true;
        }
      }
      const last = points[points.length - 1];
      this.eraserCursor = { x: last.x, y: last.y, radius: worldRadius };
      if (anyChanged) {
        this.updatePageStrokesSilent(currentStrokes);
        this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
      }
      this.renderLiveNow();
      return;
    }

    if (this.toolMode === 'lasso') {
      this.handleLassoMove(points);
    }
  }

  private handleToolPointerEnd(finalPoint?: {
    x: number;
    y: number;
    pressure: number;
    timestamp: number;
  }): void {
    if (this.dismissedPopoverOnPointerDown) {
      this.dismissedPopoverOnPointerDown = false;
      return;
    }
    if (this.toolMode === 'pen') {
      if (!this.activeStroke) return;
      const finalPoints = this.stabilizer.finish(finalPoint);
      const pts = finalPoints.length > 0 ? finalPoints : this.activeStroke.points;
      const completed: Stroke = {
        ...this.activeStroke,
        points: pts,
        bbox: computeStrokeBBox(pts, this.activeStroke.width),
        updatedAt: Date.now(),
      };
      this.activeStroke = null;
      this.renderLiveNow();

      this.history.push({ type: 'add', stroke: completed });
      this.commitPageUpdate((p) => ({
        ...p,
        strokes: [...p.strokes, completed],
        updatedAt: Date.now(),
      }));
      this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
      this.renderToolbar();
      return;
    }

    if (this.toolMode === 'eraser') {
      this.eraserCursor = null;
      this.renderLiveNow();
      const cmd = this.eraserSession.finish(this.getActivePage().strokes);
      if (cmd) {
        this.history.push(cmd);
        this.callbacks.onNotebookChange(this.notebook);
        this.renderToolbar();
      }
      return;
    }

    if (this.toolMode === 'lasso') {
      this.handleLassoEnd();
    }
  }

  private handleToolPointerCancel(): void {
    if (this.dismissedPopoverOnPointerDown) {
      this.dismissedPopoverOnPointerDown = false;
      return;
    }
    if (this.toolMode === 'pen') {
      this.stabilizer.reset();
      this.activeStroke = null;
      this.renderLiveNow();
      return;
    }
    if (this.toolMode === 'eraser') {
      this.eraserCursor = null;
      this.eraserSession.cancel();
      this.renderLiveNow();
      return;
    }
    if (this.toolMode === 'lasso') {
      if (this.lassoBeforeStrokes) {
        this.updatePageStrokesSilent(this.lassoBeforeStrokes);
        this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
      }
      this.lassoBeforeStrokes = null;
      this.lassoInteraction = 'none';
      this.lassoPath = [];
      this.renderLiveNow();
      this.renderSelectionBar();
    }
  }

  // ---- 投げ縄選択ロジック ----

  private handleLassoStart(point: Point2D): void {
    const page = this.getActivePage();
    if (this.selectedStrokeIds.size > 0) {
      const bounds = computeSelectionBounds(page.strokes, this.selectedStrokeIds);
      if (bounds) {
        const invZoom = 1 / Math.max(0.1, this.camera.zoom);
        const pad = 8 * invZoom;
        const hx = bounds.maxX + pad;
        const hy = bounds.maxY + pad;
        const handleHitR = 20 * invZoom;

        if (Math.hypot(point.x - hx, point.y - hy) <= handleHitR) {
          this.lassoInteraction = 'scaling';
          this.lassoDragStart = point;
          this.lassoBeforeStrokes = page.strokes;
          this.lassoInitialBounds = bounds;
          this.selectionBarEl.classList.add('hidden');
          return;
        }

        if (
          point.x >= bounds.minX - pad &&
          point.x <= bounds.maxX + pad &&
          point.y >= bounds.minY - pad &&
          point.y <= bounds.maxY + pad
        ) {
          this.lassoInteraction = 'moving';
          this.lassoDragStart = point;
          this.lassoBeforeStrokes = page.strokes;
          this.lassoInitialBounds = bounds;
          this.selectionBarEl.classList.add('hidden');
          return;
        }
      }
    }

    this.selectedStrokeIds.clear();
    this.lassoInteraction = 'drawing';
    this.lassoPath = [{ x: point.x, y: point.y }];
    this.renderSelectionBar();
    this.renderLiveNow();
  }

  private handleLassoMove(points: Point2D[]): void {
    const last = points[points.length - 1];

    if (this.lassoInteraction === 'drawing') {
      for (const pt of points) {
        const prev = this.lassoPath[this.lassoPath.length - 1];
        if (!prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) >= 3 / Math.max(0.2, this.camera.zoom)) {
          this.lassoPath.push({ x: pt.x, y: pt.y });
        }
      }
      this.renderLiveNow();
      return;
    }

    if (this.lassoInteraction === 'moving' && this.lassoDragStart && this.lassoBeforeStrokes) {
      const dx = last.x - this.lassoDragStart.x;
      const dy = last.y - this.lassoDragStart.y;
      const preview = translateSelectedStrokes(
        this.lassoBeforeStrokes,
        this.selectedStrokeIds,
        dx,
        dy,
      );
      this.updatePageStrokesSilent(preview);
      this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
      this.renderLiveNow();
      return;
    }

    if (
      this.lassoInteraction === 'scaling' &&
      this.lassoDragStart &&
      this.lassoBeforeStrokes &&
      this.lassoInitialBounds
    ) {
      const b = this.lassoInitialBounds;
      const origin = { x: b.minX, y: b.minY };
      const origW = Math.max(12, b.maxX - b.minX);
      const origH = Math.max(12, b.maxY - b.minY);
      const newW = Math.max(12, last.x - origin.x);
      const newH = Math.max(12, last.y - origin.y);
      const scale = Math.min(8, Math.max(0.15, Math.max(newW / origW, newH / origH)));

      const preview = scaleSelectedStrokes(
        this.lassoBeforeStrokes,
        this.selectedStrokeIds,
        origin,
        scale,
        scale,
      );
      this.updatePageStrokesSilent(preview);
      this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
      this.renderLiveNow();
    }
  }

  private handleLassoEnd(): void {
    if (this.lassoInteraction === 'drawing') {
      const ids = selectStrokesInLasso(this.getActivePage().strokes, this.lassoPath);
      this.lassoPath = [];
      this.lassoInteraction = 'none';
      this.selectedStrokeIds = new Set(ids);
      this.renderLiveNow();
      this.renderSelectionBar();
      return;
    }

    if (
      (this.lassoInteraction === 'moving' || this.lassoInteraction === 'scaling') &&
      this.lassoBeforeStrokes
    ) {
      const { strokes, nextSelectedIds, command } = buildReplaceCommandForIds(
        this.lassoBeforeStrokes,
        this.getActivePage().strokes,
        this.selectedStrokeIds,
      );
      this.lassoBeforeStrokes = null;
      this.lassoDragStart = null;
      this.lassoInitialBounds = null;
      this.lassoInteraction = 'none';

      if (command) {
        this.selectedStrokeIds = new Set(nextSelectedIds);
        this.history.push(command);
        this.commitPageUpdate((p) => ({
          ...p,
          strokes,
          updatedAt: Date.now(),
        }));
        this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
        this.renderToolbar();
      }
      this.renderLiveNow();
      this.renderSelectionBar();
    }
  }

  private clearSelection(): void {
    if (this.selectedStrokeIds.size === 0 && this.lassoPath.length === 0) return;
    this.selectedStrokeIds.clear();
    this.lassoPath = [];
    this.lassoInteraction = 'none';
    this.renderSelectionBar();
    this.renderLiveNow();
  }

  private handleDuplicateSelection(): void {
    const res = duplicateSelectedStrokes(this.getActivePage().strokes, this.selectedStrokeIds);
    if (!res.command) return;
    this.history.push(res.command);
    this.selectedStrokeIds = new Set(res.duplicatedIds);
    this.commitPageUpdate((p) => ({ ...p, strokes: res.strokes, updatedAt: Date.now() }));
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderLiveNow();
    this.renderSelectionBar();
    this.renderToolbar();
  }

  private handleRecolorSelection(color: string): void {
    const res = recolorSelectedStrokes(this.getActivePage().strokes, this.selectedStrokeIds, color);
    if (!res.command) return;
    this.history.push(res.command);
    if (res.command.type === 'replace') {
      this.selectedStrokeIds = new Set(res.command.added.map((s) => s.id));
    }
    this.commitPageUpdate((p) => ({ ...p, strokes: res.strokes, updatedAt: Date.now() }));
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderLiveNow();
    this.renderSelectionBar();
    this.renderToolbar();
  }

  private handleDeleteSelection(): void {
    const res = deleteSelectedStrokes(this.getActivePage().strokes, this.selectedStrokeIds);
    if (!res.command) return;
    this.history.push(res.command);
    this.selectedStrokeIds.clear();
    this.commitPageUpdate((p) => ({ ...p, strokes: res.strokes, updatedAt: Date.now() }));
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderLiveNow();
    this.renderSelectionBar();
    this.renderToolbar();
  }

  // ---- Undo / Redo ----

  private handleUndo(): void {
    const next = this.history.undo(this.getActivePage().strokes);
    if (!next) return;
    this.clearSelection();
    this.commitPageUpdate((p) => ({ ...p, strokes: next, updatedAt: Date.now() }));
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderer.flush();
    this.renderToolbar();
  }

  private handleRedo(): void {
    const next = this.history.redo(this.getActivePage().strokes);
    if (!next) return;
    this.clearSelection();
    this.commitPageUpdate((p) => ({ ...p, strokes: next, updatedAt: Date.now() }));
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderer.flush();
    this.renderToolbar();
  }

  private updatePageStrokesSilent(strokes: Stroke[]): void {
    const activeId = this.getActivePage().id;
    this.notebook = {
      ...this.notebook,
      pages: this.notebook.pages.map((p) => (p.id === activeId ? { ...p, strokes } : p)),
    };
  }

  private commitPageUpdate(updater: (page: Page) => Page): void {
    const activeId = this.getActivePage().id;
    this.notebook = {
      ...this.notebook,
      pages: this.notebook.pages.map((p) => (p.id === activeId ? updater(p) : p)),
      updatedAt: Date.now(),
    };
    this.callbacks.onNotebookChange(this.notebook);
  }

  private setToolMode(mode: ToolMode): void {
    if (this.toolMode !== mode) {
      if (mode !== 'lasso') this.clearSelection();
      this.toolMode = mode;
      this.input?.setPanMode(mode === 'hand');
    }
    this.renderToolbar();
  }

  private readonly handleGlobalKeyDown = (e: KeyboardEvent): void => {
    const activeEl = document.activeElement;
    if (activeEl && activeEl.tagName.toLowerCase() === 'input') return;

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) this.handleRedo();
      else this.handleUndo();
      return;
    }

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      this.handleRedo();
      return;
    }

    if ((e.key === 'Delete' || e.key === 'Backspace') && this.selectedStrokeIds.size > 0) {
      e.preventDefault();
      this.handleDeleteSelection();
      return;
    }

    if (e.key === 'Escape') {
      if (this.pdfModalOpen) {
        this.pdfModalOpen = false;
        this.renderPdfModal();
        return;
      }
      if (this.pagesModal.openState) {
        this.pagesModal.close();
        return;
      }
      this.clearSelection();
      if (this.activePopover !== 'none') {
        this.activePopover = 'none';
        this.renderToolbar();
        this.renderPopover();
      }
      return;
    }

    // ページ送りショートカット（PageUp / PageDown / Alt+左右矢印）
    if (e.key === 'PageUp' || (e.altKey && e.key === 'ArrowLeft')) {
      const idx = this.getActivePageIndex();
      if (idx > 0) {
        e.preventDefault();
        this.switchToPage(this.notebook.pages[idx - 1].id);
      }
      return;
    }
    if (e.key === 'PageDown' || (e.altKey && e.key === 'ArrowRight')) {
      const idx = this.getActivePageIndex();
      if (idx < this.notebook.pages.length - 1) {
        e.preventDefault();
        this.switchToPage(this.notebook.pages[idx + 1].id);
      }
      return;
    }

    if (!e.metaKey && !e.ctrlKey && !e.altKey) {
      const key = e.key.toLowerCase();
      if (key === 'p') this.setToolMode('pen');
      else if (key === 'e') this.setToolMode('eraser');
      else if (key === 'l') this.setToolMode('lasso');
      else if (key === 'h') this.setToolMode(this.toolMode === 'hand' ? 'pen' : 'hand');
      else if (key === 'r') this.handleResetRotation();
      else if (key === '0') this.handleResetView();
    }
  };

  // ---- 上端固定スリムヘッダー（左: 一覧・タイトル・ページ / 右: 保存・用紙・ペン専用・ズーム） ----

  private renderNavPill(): void {
    const pageIdx = this.getActivePageIndex();
    const totalPages = this.notebook.pages.length;
    const hasPrev = pageIdx > 0;
    const hasNext = pageIdx < totalPages - 1;

    this.navPillEl.innerHTML = `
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
          value="${escapeHtml(this.notebook.title)}"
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
          title="ベクターPDFとして書き出す"
          aria-label="ベクターPDF書き出し"
          class="cn-btn h-8 px-2 rounded-lg flex items-center gap-1 text-xs font-medium hover:opacity-80"
          style="color: var(--cn-text);"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"></path>
            <polyline points="16 6 12 2 8 6"></polyline>
            <line x1="12" y1="2" x2="12" y2="15"></line>
          </svg>
          <span class="hidden md:inline">PDF</span>
        </button>

        <button
          type="button"
          data-toggle-popover="bg"
          title="用紙・表紙・ジェスチャー設定"
          aria-label="用紙・表紙・設定"
          class="cn-btn h-8 px-2 rounded-lg flex items-center gap-1 text-xs font-medium"
          style="${
            this.activePopover === 'bg'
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
          aria-pressed="${this.stylusOnly}"
          title="スタイラス専用モード切替（ON: 指はパン＆ピンチ、Apple Pencilで描画）"
          class="cn-btn h-8 px-2 rounded-lg flex items-center gap-1 text-xs font-medium border"
          style="${
            this.stylusOnly
              ? 'background-color: var(--cn-active-bg); color: var(--cn-active-text); border-color: transparent;'
              : 'background-color: transparent; color: var(--cn-text-muted); border-color: var(--cn-border);'
          }"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path>
          </svg>
          <span class="hidden sm:inline">${this.stylusOnly ? 'ペン専用' : '指も描画'}</span>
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

    this.saveLabelEl = this.navPillEl.querySelector<HTMLElement>('[data-save-label]');
    this.zoomLabelEl = this.navPillEl.querySelector<HTMLElement>('[data-zoom-label]');
    this.rotationBtnEl = this.navPillEl.querySelector<HTMLButtonElement>('[data-reset-rotation]');
    this.updateSaveLabel();
    this.updateZoomLabel();

    this.navPillEl.querySelector('[data-back-home]')?.addEventListener('click', () =>
      this.callbacks.onBackHome(),
    );

    const titleInput = this.navPillEl.querySelector<HTMLInputElement>('[data-title-input]');
    titleInput?.addEventListener('input', () => {
      this.notebook = {
        ...this.notebook,
        title: titleInput.value,
        updatedAt: Date.now(),
      };
      this.callbacks.onNotebookChange(this.notebook);
    });

    this.navPillEl.querySelector('[data-prev-page]')?.addEventListener('click', () => {
      const idx = this.getActivePageIndex();
      if (idx > 0) this.switchToPage(this.notebook.pages[idx - 1].id);
    });

    this.navPillEl.querySelector('[data-next-page]')?.addEventListener('click', () => {
      const idx = this.getActivePageIndex();
      if (idx < this.notebook.pages.length - 1) {
        this.switchToPage(this.notebook.pages[idx + 1].id);
      }
    });

    this.navPillEl.querySelector('[data-open-pages]')?.addEventListener('click', () => {
      this.activePopover = 'none';
      this.renderPopover();
      this.pagesModal.open(this.notebook);
    });

    this.navPillEl.querySelector('[data-add-page]')?.addEventListener('click', () =>
      this.addPageAfterCurrent(),
    );

    this.navPillEl.querySelector('[data-import-media]')?.addEventListener('click', () => {
      this.activePopover = 'none';
      this.renderPopover();
      this.fileInputEl.click();
    });

    this.navPillEl.querySelector('[data-open-pdf-modal]')?.addEventListener('click', () => {
      this.activePopover = 'none';
      this.renderPopover();
      this.pdfModalOpen = true;
      this.pdfPageScope = this.notebook.pages.length > 1 ? 'all' : 'current';
      this.renderPdfModal();
    });

    this.navPillEl.querySelector('[data-toggle-popover="bg"]')?.addEventListener('click', () => {
      this.activePopover = this.activePopover === 'bg' ? 'none' : 'bg';
      this.renderNavPill();
      this.renderToolbar();
      this.renderPopover();
    });

    this.navPillEl.querySelector('[data-toggle-stylus]')?.addEventListener('click', () => {
      this.stylusOnly = !this.stylusOnly;
      this.input?.setStylusOnly(this.stylusOnly);
      this.renderNavPill();
    });

    this.navPillEl.querySelector('[data-reset-rotation]')?.addEventListener('click', () =>
      this.handleResetRotation(),
    );
    this.navPillEl.querySelector('[data-reset-zoom]')?.addEventListener('click', () =>
      this.handleResetView(),
    );
  }

  // ---- 4辺可動描画ツールバー ----

  private applyToolbarPosition(): void {
    const el = this.toolbarEl;
    el.style.top = '';
    el.style.bottom = '';
    el.style.left = '';
    el.style.right = '';
    el.style.transform = '';
    el.style.maxWidth = '';

    const pad = '12px';
    if (this.dockEdge === 'top') {
      // 上端固定ヘッダーのすぐ下・中央にスッキリ配置
      el.style.top = `calc(54px + var(--safe-top))`;
      el.style.left = '50%';
      el.style.transform = 'translateX(-50%)';
      el.style.maxWidth = 'calc(100vw - 24px)';
    } else if (this.dockEdge === 'bottom') {
      el.style.bottom = `calc(${pad} + env(safe-area-inset-bottom, 0px))`;
      el.style.left = '50%';
      el.style.transform = 'translateX(-50%)';
      el.style.maxWidth = 'calc(100vw - 24px)';
    } else if (this.dockEdge === 'left') {
      el.style.left = `calc(${pad} + env(safe-area-inset-left, 0px))`;
      el.style.top = 'calc(50% + 22px)';
      el.style.transform = 'translateY(-50%)';
    } else {
      el.style.right = `calc(${pad} + env(safe-area-inset-right, 0px))`;
      el.style.top = 'calc(50% + 22px)';
      el.style.transform = 'translateY(-50%)';
    }
  }

  private applyPopoverPosition(): void {
    const el = this.popoverEl;
    el.style.top = '';
    el.style.bottom = '';
    el.style.left = '';
    el.style.right = '';
    el.style.transform = '';

    // 用紙・表紙設定は常に右上ヘッダー直下に出す
    if (this.activePopover === 'bg') {
      el.style.top = 'calc(54px + var(--safe-top))';
      el.style.right = '12px';
      return;
    }

    if (this.dockEdge === 'top') {
      el.style.top = 'calc(112px + var(--safe-top))';
      el.style.left = '50%';
      el.style.transform = 'translateX(-50%)';
    } else if (this.dockEdge === 'bottom') {
      el.style.bottom = 'calc(72px + env(safe-area-inset-bottom, 0px))';
      el.style.left = '50%';
      el.style.transform = 'translateX(-50%)';
    } else if (this.dockEdge === 'left') {
      el.style.left = 'calc(74px + env(safe-area-inset-left, 0px))';
      el.style.top = 'calc(50% + 22px)';
      el.style.transform = 'translateY(-50%)';
    } else {
      el.style.right = 'calc(74px + env(safe-area-inset-right, 0px))';
      el.style.top = 'calc(50% + 22px)';
      el.style.transform = 'translateY(-50%)';
    }
  }

  private renderToolbar(): void {
    this.applyToolbarPosition();
    const vertical = this.isVerticalDock();
    const theme = this.notebook.background.theme;
    const activePen = getPenDefinition(this.penId);
    const stabCfg = this.stabilizer.getConfig();
    const stabLabel = getStabilizerBadgeLabel(stabCfg);
    const canUndo = this.history.canUndo();
    const canRedo = this.history.canRedo();

    const divider = vertical
      ? '<div class="w-6 h-px shrink-0" style="background-color: var(--cn-border);"></div>'
      : '<div class="w-px h-5 shrink-0" style="background-color: var(--cn-border);"></div>';

    const toolBtnStyle = (active: boolean) =>
      active
        ? 'background-color: var(--cn-active-bg); color: var(--cn-active-text);'
        : 'color: var(--cn-text-muted);';

    const swatches = PEN_COLORS.map((c) => {
      const selected = this.toolMode === 'pen' && this.penColor === c.value;
      const displayColor = resolveInkColor(c.value, theme);
      return `
        <button
          type="button"
          data-pen-color="${c.value}"
          title="${c.label}"
          aria-label="インク色: ${c.label}"
          class="cn-btn w-6 h-6 rounded-full shrink-0 ${
            selected ? 'ring-2 ring-offset-1 ring-blue-500 scale-105' : 'hover:scale-105'
          }"
          style="background-color: ${displayColor}; border: 1.5px solid var(--cn-border);"
        ></button>
      `;
    }).join('');

    this.toolbarEl.innerHTML = `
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
            aria-label="ペン（${activePen.label}）"
            class="cn-btn ${vertical ? 'w-9 h-9 justify-center' : 'h-9 px-2 sm:w-[92px] justify-center gap-1'} rounded-xl flex items-center text-xs font-medium"
            style="${toolBtnStyle(this.toolMode === 'pen')}"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="shrink-0">
              ${activePen.iconSvg}
            </svg>
            ${vertical ? '' : `<span class="hidden sm:inline truncate">${escapeHtml(activePen.label)}</span>`}
          </button>

          <button
            type="button"
            data-tool-mode="eraser"
            title="ピクセル消しゴム（再タップでサイズ変更 / E）"
            aria-label="ピクセル消しゴム"
            class="cn-btn w-9 h-9 rounded-xl flex items-center justify-center"
            style="${toolBtnStyle(this.toolMode === 'eraser')}"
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
            style="${toolBtnStyle(this.toolMode === 'lasso')}"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="3 2.5" aria-hidden="true">
              <ellipse cx="12" cy="11" rx="8" ry="6"></ellipse>
              <path d="M9 17c-1 2.5 1 4 3 4" stroke-dasharray="none"></path>
            </svg>
          </button>

          <button
            type="button"
            data-tool-mode="hand"
            title="手のひら移動 (H / Space)"
            aria-label="手のひら移動"
            class="cn-btn w-9 h-9 rounded-xl flex items-center justify-center"
            style="${toolBtnStyle(this.toolMode === 'hand')}"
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
          aria-label="手ブレ補正: ${stabLabel}"
          class="cn-btn ${
            vertical ? 'w-11 py-1 flex-col gap-0.5' : 'h-9 w-[92px] flex-row gap-1'
          } rounded-xl border flex items-center justify-center text-xs font-medium shrink-0"
          style="${
            this.activePopover === 'stabilizer'
              ? 'border-color: var(--cn-accent); background-color: var(--cn-hover); color: var(--cn-text);'
              : 'border-color: var(--cn-border); color: var(--cn-text);'
          }"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" class="shrink-0">
            <path d="M3 17c3.5-6 6.5-6 9 0s5.5 6 9-10"></path>
          </svg>
          <span class="tabular-nums">${vertical ? stabLabel : `補正:${stabLabel}`}</span>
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
            ${canUndo ? '' : 'disabled'}
            title="元に戻す (Ctrl+Z)"
            aria-label="元に戻す"
            class="cn-btn ${vertical ? 'w-9 h-8' : 'h-8 px-2 gap-1'} rounded-lg flex items-center justify-center text-xs font-medium ${canUndo ? 'hover:opacity-80' : 'opacity-30 cursor-not-allowed'}"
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
            ${canRedo ? '' : 'disabled'}
            title="やり直す (Ctrl+Shift+Z)"
            aria-label="やり直す"
            class="cn-btn ${vertical ? 'w-9 h-8' : 'h-8 px-2 gap-1'} rounded-lg flex items-center justify-center text-xs font-medium ${canRedo ? 'hover:opacity-80' : 'opacity-30 cursor-not-allowed'}"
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

    this.bindToolbarEvents();
  }

  private renderSelectionBar(): void {
    const el = this.selectionBarEl;
    if (this.selectedStrokeIds.size === 0 || this.lassoInteraction === 'moving' || this.lassoInteraction === 'scaling') {
      el.classList.add('hidden');
      return;
    }

    const bounds = computeSelectionBounds(this.getActivePage().strokes, this.selectedStrokeIds);
    if (!bounds) {
      el.classList.add('hidden');
      return;
    }

    const topCenter = worldToScreen(this.camera, (bounds.minX + bounds.maxX) * 0.5, bounds.minY);
    const rect = this.stageEl.getBoundingClientRect();
    const clampedX = Math.min(Math.max(150, topCenter.x), Math.max(150, rect.width - 150));
    const clampedY = Math.min(Math.max(120, topCenter.y - 52), Math.max(120, rect.height - 72));

    el.style.left = `${clampedX}px`;
    el.style.top = `${clampedY}px`;
    el.style.transform = 'translateX(-50%)';
    el.classList.remove('hidden');

    const theme = this.notebook.background.theme;
    const colorDots = PEN_COLORS.map((c) => {
      const displayColor = resolveInkColor(c.value, theme);
      return `
        <button
          type="button"
          data-sel-color="${c.value}"
          title="選択を${c.label}に変更"
          aria-label="選択を${c.label}に変更"
          class="cn-btn w-5 h-5 rounded-full hover:scale-110"
          style="background-color: ${displayColor}; border: 1.5px solid var(--cn-border);"
        ></button>
      `;
    }).join('');

    el.innerHTML = `
      <button
        type="button"
        data-sel-duplicate
        class="cn-btn px-2.5 py-1 rounded-lg text-xs font-medium hover:opacity-80"
        style="color: var(--cn-text);"
      >複製</button>
      <div class="w-px h-4" style="background-color: var(--cn-border);"></div>
      <div class="flex items-center gap-1 px-0.5">${colorDots}</div>
      <div class="w-px h-4" style="background-color: var(--cn-border);"></div>
      <button
        type="button"
        data-sel-delete
        class="cn-btn px-2.5 py-1 rounded-lg text-xs font-medium text-red-500 hover:bg-red-500/10"
      >削除</button>
    `;

    el.querySelector('[data-sel-duplicate]')?.addEventListener('click', () =>
      this.handleDuplicateSelection(),
    );
    el.querySelector('[data-sel-delete]')?.addEventListener('click', () =>
      this.handleDeleteSelection(),
    );
    el.querySelectorAll<HTMLButtonElement>('[data-sel-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const color = btn.dataset.selColor;
        if (color) this.handleRecolorSelection(color);
      });
    });
  }

  private renderPopover(): void {
    const el = this.popoverEl;
    if (this.activePopover === 'none') {
      el.classList.add('hidden');
      return;
    }

    this.applyPopoverPosition();
    el.classList.remove('hidden');

    // 1. ペン設定ポップオーバー（ビルトイン4種＋ユーザー追加マイペン＋カスタムペン作成）
    if (this.activePopover === 'pen') {
      const allPens = getAllPens();
      const builtinPens = allPens.filter((p) => !p.isCustom);
      const customPens = allPens.filter((p) => p.isCustom);

      el.innerHTML = `
        <div class="flex items-center justify-between">
          <span class="text-sm font-semibold">ペンの種類・太さ</span>
          <button type="button" data-close-popover aria-label="閉じる" class="cn-btn w-7 h-7 rounded-lg flex items-center justify-center" style="color: var(--cn-text-muted);">✕</button>
        </div>

        <div class="grid grid-cols-4 gap-1.5">
          ${builtinPens
            .map((p) => {
              const active = this.penId === p.id;
              return `
                <button
                  type="button"
                  data-select-pen="${p.id}"
                  class="cn-btn flex flex-col items-center gap-1 py-2 px-1 rounded-xl border text-[11px] font-medium"
                  style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                    active ? 'var(--cn-active-bg)' : 'transparent'
                  }; color: ${active ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    ${p.iconSvg}
                  </svg>
                  <span class="truncate max-w-full">${escapeHtml(p.label)}</span>
                </button>
              `;
            })
            .join('')}
        </div>

        ${
          customPens.length > 0
            ? `
              <div class="space-y-1.5">
                <div class="text-[11px] font-medium" style="color: var(--cn-text-muted);">マイペン</div>
                <div class="space-y-1 max-h-28 overflow-y-auto">
                  ${customPens
                    .map((p) => {
                      const active = this.penId === p.id;
                      return `
                        <div class="flex items-center gap-1">
                          <button
                            type="button"
                            data-select-pen="${p.id}"
                            class="cn-btn flex-1 flex items-center gap-2 py-1.5 px-2.5 rounded-lg border text-xs font-medium text-left min-w-0"
                            style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                              active ? 'var(--cn-active-bg)' : 'transparent'
                            }; color: ${active ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="shrink-0">${p.iconSvg}</svg>
                            <span class="truncate">${escapeHtml(p.label)}</span>
                          </button>
                          <button
                            type="button"
                            data-delete-custom-pen="${p.id}"
                            title="このマイペンを削除"
                            class="cn-btn w-7 h-7 rounded-lg flex items-center justify-center text-xs text-red-500 hover:bg-red-500/10 shrink-0"
                          >✕</button>
                        </div>
                      `;
                    })
                    .join('')}
                </div>
              </div>
            `
            : ''
        }

        <div class="space-y-2">
          <div class="flex items-center justify-between text-xs">
            <span class="font-medium" style="color: var(--cn-text-muted);">太さ</span>
            <span class="font-semibold tabular-nums" style="color: var(--cn-text);">${this.penWidth.toFixed(1)}px</span>
          </div>
          <div class="grid grid-cols-5 gap-1.5">
            ${(getPenDefinition(this.penId).baseStyle === 'highlighter'
              ? HIGHLIGHTER_WIDTH_PRESETS
              : NORMAL_WIDTH_PRESETS
            )
              .map((preset) => {
                const active = Math.abs(this.penWidth - preset.width) < 0.25;
                return `
                  <button
                    type="button"
                    data-select-width="${preset.width}"
                    class="cn-btn flex flex-col items-center justify-center gap-1 py-2 px-1 rounded-xl border text-[11px] font-medium"
                    style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                      active ? 'var(--cn-active-bg)' : 'transparent'
                    }; color: ${active ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                  >
                    <span class="h-5 flex items-center justify-center">
                      <span
                        class="rounded-full"
                        style="width: ${preset.dotPx}px; height: ${preset.dotPx}px; background-color: currentColor;"
                      ></span>
                    </span>
                    <span>${preset.label}</span>
                  </button>
                `;
              })
              .join('')}
          </div>
        </div>

        <div class="flex items-center justify-between pt-1">
          <span class="text-sm font-medium">自由カラー</span>
          <input
            type="color"
            value="${this.penColor}"
            data-custom-color
            aria-label="インク色を自由に選択"
            class="w-9 h-7 rounded-md cursor-pointer border-0 bg-transparent"
          />
        </div>

        <!-- 自分のペンを追加（カスタムペン作成ビルダー） -->
        <div class="pt-2 border-t space-y-2.5" style="border-color: var(--cn-border);">
          <button
            type="button"
            data-toggle-add-pen
            class="cn-btn w-full py-1.5 px-2.5 rounded-lg border text-xs font-medium flex items-center justify-between"
            style="border-color: var(--cn-border); color: var(--cn-accent);"
          >
            <span>+ 自分のペンを追加</span>
            <span>${this.isAddingCustomPen ? '▲' : '▼'}</span>
          </button>

          ${
            this.isAddingCustomPen
              ? `
                <form data-add-custom-pen-form class="space-y-2.5 text-xs">
                  <input
                    type="text"
                    data-cp-name
                    value="${escapeHtml(this.customPenDraftName)}"
                    placeholder="ペン名（例: 漢字くっきり万年筆）"
                    class="w-full h-8 px-2.5 rounded-lg border bg-transparent text-xs focus:outline-none"
                    style="border-color: var(--cn-border); color: var(--cn-text);"
                  />

                  <div class="grid grid-cols-4 gap-1">
                    ${(
                      [
                        ['fountain', '万年筆'],
                        ['millipen', 'ミリ'],
                        ['highlighter', '蛍光'],
                        ['dashed', '破線'],
                      ] as const
                    )
                      .map(([styleId, label]) => {
                        const active = this.customPenDraftStyle === styleId;
                        return `
                          <button
                            type="button"
                            data-cp-style="${styleId}"
                            class="cn-btn py-1 rounded-md border text-[11px] font-medium"
                            style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                              active ? 'var(--cn-active-bg)' : 'transparent'
                            }; color: ${active ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                          >${label}</button>
                        `;
                      })
                      .join('')}
                  </div>

                  <div class="space-y-1">
                    <div class="flex justify-between"><span>基準の太さ</span><span data-cp-width-val class="tabular-nums">${this.customPenDraftWidth.toFixed(1)}px</span></div>
                    <input type="range" min="1" max="16" step="0.5" value="${this.customPenDraftWidth}" data-cp-width class="w-full h-1.5" style="touch-action: pan-x; accent-color: var(--cn-accent);" />
                  </div>

                  ${
                    this.customPenDraftStyle === 'fountain' || this.customPenDraftStyle === 'millipen'
                      ? `
                        <div class="space-y-1">
                          <div class="flex justify-between"><span>筆圧の強弱</span><span data-cp-pressure-val class="tabular-nums">${this.customPenDraftPressure}%</span></div>
                          <input type="range" min="0" max="100" step="5" value="${this.customPenDraftPressure}" data-cp-pressure class="w-full h-1.5" style="touch-action: pan-x; accent-color: var(--cn-accent);" />
                        </div>
                      `
                      : ''
                  }

                  ${
                    this.customPenDraftStyle === 'fountain'
                      ? `
                        <div class="space-y-1">
                          <div class="flex justify-between"><span>速書きの細り（漢字向け）</span><span data-cp-velocity-val class="tabular-nums">${this.customPenDraftVelocity}%</span></div>
                          <input type="range" min="0" max="100" step="5" value="${this.customPenDraftVelocity}" data-cp-velocity class="w-full h-1.5" style="touch-action: pan-x; accent-color: var(--cn-accent);" />
                        </div>
                        <div class="space-y-1">
                          <div class="flex justify-between"><span>入り抜きの鋭さ</span><span data-cp-sharpness-val class="tabular-nums">${this.customPenDraftSharpness}%</span></div>
                          <input type="range" min="0" max="100" step="5" value="${this.customPenDraftSharpness}" data-cp-sharpness class="w-full h-1.5" style="touch-action: pan-x; accent-color: var(--cn-accent);" />
                        </div>
                      `
                      : ''
                  }

                  <button
                    type="submit"
                    class="cn-btn w-full h-8 rounded-lg text-xs font-medium"
                    style="background-color: var(--cn-active-bg); color: var(--cn-active-text);"
                  >マイペンを作成して使う</button>
                </form>
              `
              : ''
          }
        </div>
      `;
      this.bindPenPopoverEvents();
      return;
    }

    // 2. 手ブレ補正ポップオーバー（オフ / リアルタイム / あとから ＋ 強さ1本スライダー）
    if (this.activePopover === 'stabilizer') {
      const cfg = this.stabilizer.getConfig();
      const activeMode =
        STABILIZER_MODE_OPTIONS.find((m) => m.id === cfg.mode) ?? STABILIZER_MODE_OPTIONS[1];

      el.innerHTML = `
        <div class="flex items-center justify-between">
          <span class="text-sm font-semibold">手ブレ補正</span>
          <button type="button" data-close-popover aria-label="閉じる" class="cn-btn w-7 h-7 rounded-lg flex items-center justify-center" style="color: var(--cn-text-muted);">✕</button>
        </div>

        <div class="grid grid-cols-3 gap-1.5">
          ${STABILIZER_MODE_OPTIONS.map((m) => {
            const active = cfg.mode === m.id;
            return `
              <button
                type="button"
                data-stab-mode="${m.id}"
                class="cn-btn py-2 px-1.5 rounded-xl border text-xs font-semibold"
                style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                  active ? 'var(--cn-active-bg)' : 'transparent'
                }; color: ${active ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
              >${m.label}</button>
            `;
          }).join('')}
        </div>

        <div class="text-xs leading-relaxed" style="color: var(--cn-text-muted);">${activeMode.desc}</div>

        ${
          cfg.mode !== 'off'
            ? `
              <div class="space-y-2 pt-1">
                <div class="flex items-center justify-between text-sm">
                  <label for="stab-strength-slider" class="font-medium">補正の強さ</label>
                  <span data-stab-strength-val class="font-semibold tabular-nums" style="color: var(--cn-accent);">${cfg.strength}%</span>
                </div>
                <input
                  id="stab-strength-slider"
                  type="range"
                  min="5"
                  max="100"
                  step="5"
                  value="${Math.max(5, cfg.strength)}"
                  data-stab-strength-slider
                  style="touch-action: pan-x; accent-color: var(--cn-accent);"
                  class="w-full h-2 rounded-lg cursor-pointer"
                />
                <div class="flex justify-between text-[11px]" style="color: var(--cn-text-muted);">
                  <span>弱め（自然な字）</span>
                  <span>強め（なめらか）</span>
                </div>
              </div>
            `
            : ''
        }
      `;
      this.bindStabilizerPopoverEvents();
      return;
    }

    // 3. ピクセル消しゴムサイズポップオーバー
    if (this.activePopover === 'eraser') {
      el.innerHTML = `
        <div class="flex items-center justify-between">
          <span class="text-sm font-semibold">ピクセル消しゴム</span>
          <button type="button" data-close-popover aria-label="閉じる" class="cn-btn w-7 h-7 rounded-lg flex items-center justify-center" style="color: var(--cn-text-muted);">✕</button>
        </div>

        <div class="space-y-2">
          <div class="flex items-center justify-between text-sm">
            <label for="eraser-size-slider" class="font-medium">消しゴムサイズ</label>
            <span data-eraser-size-value class="font-semibold tabular-nums" style="color: var(--cn-accent);">${this.eraserRadius * 2}px</span>
          </div>
          <input
            id="eraser-size-slider"
            type="range"
            min="6"
            max="50"
            step="2"
            value="${this.eraserRadius}"
            data-eraser-size-slider
            style="touch-action: pan-x; accent-color: var(--cn-accent);"
            class="w-full h-2 rounded-lg cursor-pointer"
          />
          <div class="flex items-center justify-center py-2">
            <span
              data-eraser-preview
              class="rounded-full border-2 inline-block"
              style="width: ${Math.min(56, this.eraserRadius * 2)}px; height: ${Math.min(56, this.eraserRadius * 2)}px; border-color: var(--cn-text-muted);"
            ></span>
          </div>
        </div>
      `;
      this.bindEraserPopoverEvents();
      return;
    }

    // 4. 用紙・表紙・設定ポップオーバー
    const currentTheme = this.notebook.background.theme;
    const currentPattern = this.notebook.background.pattern;
    const activePage = this.getActivePage();
    const pagePatternOverride = activePage.backgroundPatternOverride;
    const isPaged = this.notebook.mode === 'paged';
    const currentSizePreset = activePage.sizePreset;
    const currentOrientation: PageOrientation =
      activePage.orientation ??
      (activePage.width && activePage.height && activePage.width > activePage.height
        ? 'landscape'
        : 'portrait');
    const cover = this.notebook.cover ?? createDefaultCover(this.notebook.mode);

    el.innerHTML = `
      <div class="flex items-center justify-between">
        <span class="text-sm font-semibold">用紙・表紙・設定</span>
        <button type="button" data-close-popover aria-label="閉じる" class="cn-btn w-7 h-7 rounded-lg flex items-center justify-center" style="color: var(--cn-text-muted);">✕</button>
      </div>

      <div class="space-y-2">
        <div class="text-xs font-medium" style="color: var(--cn-text-muted);">用紙テーマ</div>
        <div class="grid grid-cols-3 gap-2">
          ${THEME_OPTIONS.map((t) => {
            const tokens = getThemeTokens(t.id);
            const active = currentTheme === t.id;
            return `
              <button
                type="button"
                data-set-theme="${t.id}"
                class="cn-btn flex flex-col items-center gap-1 py-2 px-2 rounded-xl border text-xs font-medium"
                style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                  active ? 'var(--cn-hover)' : 'transparent'
                }; color: var(--cn-text);"
              >
                <span class="w-5 h-5 rounded-full border" style="background-color: ${tokens.canvasBg}; border-color: var(--cn-border);"></span>
                <span>${t.label}</span>
              </button>
            `;
          }).join('')}
        </div>
      </div>

      <div class="space-y-2">
        <div class="text-xs font-medium" style="color: var(--cn-text-muted);">ノート共通の罫線パターン</div>
        <div class="grid grid-cols-4 gap-1.5">
          ${PATTERN_OPTIONS.map((p) => {
            const active = currentPattern === p.id;
            return `
              <button
                type="button"
                data-set-pattern="${p.id}"
                class="cn-btn py-1.5 px-2 rounded-xl border text-xs font-medium"
                style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                  active ? 'var(--cn-active-bg)' : 'transparent'
                }; color: ${active ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
              >
                ${p.label}
              </button>
            `;
          }).join('')}
        </div>
      </div>

      ${
        isPaged
          ? `
            <!-- このページの用紙サイズ・向き・罫線上書き（Task 7） -->
            <div class="pt-2 border-t space-y-2.5" style="border-color: var(--cn-border);">
              <div class="text-xs font-medium" style="color: var(--cn-text-muted);">このページの用紙サイズ・向き</div>
              <div class="flex items-center gap-1.5">
                <div class="grid grid-cols-3 gap-1 flex-1">
                  ${(['a4', 'b5', 'letter'] as const)
                    .map((preset) => {
                      const active = currentSizePreset === preset;
                      return `
                        <button
                          type="button"
                          data-set-page-size="${preset}"
                          class="cn-btn py-1.5 rounded-lg border text-xs font-medium"
                          style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                            active ? 'var(--cn-active-bg)' : 'transparent'
                          }; color: ${active ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                        >${PAGE_SIZE_PRESETS[preset].label}</button>
                      `;
                    })
                    .join('')}
                </div>
                <div class="grid grid-cols-2 gap-1 shrink-0">
                  ${(['portrait', 'landscape'] as const)
                    .map((ori) => {
                      const active = currentOrientation === ori;
                      return `
                        <button
                          type="button"
                          data-set-page-orientation="${ori}"
                          class="cn-btn py-1.5 px-2 rounded-lg border text-xs font-medium"
                          style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                            active ? 'var(--cn-hover)' : 'transparent'
                          }; color: var(--cn-text);"
                        >${ori === 'portrait' ? '縦' : '横'}</button>
                      `;
                    })
                    .join('')}
                </div>
              </div>

              <div class="text-xs font-medium" style="color: var(--cn-text-muted);">このページの罫線（上書き）</div>
              <div class="grid grid-cols-5 gap-1">
                <button
                  type="button"
                  data-set-page-pattern="inherit"
                  class="cn-btn py-1 rounded-lg border text-[11px] font-medium"
                  style="border-color: ${!pagePatternOverride ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                    !pagePatternOverride ? 'var(--cn-active-bg)' : 'transparent'
                  }; color: ${!pagePatternOverride ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                >共通</button>
                ${PATTERN_OPTIONS.map((p) => {
                  const active = pagePatternOverride === p.id;
                  return `
                    <button
                      type="button"
                      data-set-page-pattern="${p.id}"
                      class="cn-btn py-1 rounded-lg border text-[11px] font-medium"
                      style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                        active ? 'var(--cn-active-bg)' : 'transparent'
                      }; color: ${active ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                    >${p.label}</button>
                  `;
                }).join('')}
              </div>
            </div>
          `
          : ''
      }

      <!-- 表紙デザイン（ホーム画面表示用） -->
      <div class="pt-2 border-t space-y-2.5" style="border-color: var(--cn-border);">
        <div class="flex items-center justify-between">
          <span class="text-xs font-medium" style="color: var(--cn-text-muted);">ホームの表紙デザイン</span>
          <button
            type="button"
            role="switch"
            aria-checked="${cover.enabled}"
            data-toggle-cover
            class="cn-btn px-2.5 py-1 rounded-lg text-xs font-medium border"
            style="${
              cover.enabled
                ? 'background-color: var(--cn-active-bg); color: var(--cn-active-text); border-color: transparent;'
                : 'background-color: transparent; color: var(--cn-text-muted); border-color: var(--cn-border);'
            }"
          >${cover.enabled ? '表紙あり' : '表紙なし'}</button>
        </div>

        ${
          cover.enabled
            ? `
              <div class="flex items-center justify-between gap-1.5">
                ${COVER_COLORS.map((c) => {
                  const active = cover.color === c.value;
                  return `
                    <button
                      type="button"
                      data-cover-color="${c.value}"
                      title="${c.label}"
                      class="cn-btn w-7 h-7 rounded-full ${active ? 'ring-2 ring-offset-1 ring-blue-500 scale-105' : ''}"
                      style="background-color: ${c.value}; border: 1.5px solid var(--cn-border);"
                    ></button>
                  `;
                }).join('')}
              </div>
              <div class="grid grid-cols-4 gap-1.5">
                ${COVER_PATTERNS.map((pt) => {
                  const active = cover.pattern === pt.id;
                  return `
                    <button
                      type="button"
                      data-cover-pattern="${pt.id}"
                      class="cn-btn py-1 rounded-lg border text-xs font-medium"
                      style="border-color: ${active ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                        active ? 'var(--cn-hover)' : 'transparent'
                      }; color: var(--cn-text);"
                    >${pt.label}</button>
                  `;
                }).join('')}
              </div>
            `
            : ''
        }
      </div>

      <div class="pt-2 border-t flex items-center justify-between gap-2" style="border-color: var(--cn-border);">
        <div class="text-xs">
          <div class="font-medium">パームガード強化</div>
          <div style="color: var(--cn-text-muted);">1本指パンを無効化（2本指で移動・ズーム）</div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked="${this.strictPalmRejection}"
          data-toggle-strict-palm
          class="cn-btn px-2.5 py-1 rounded-lg text-xs font-medium border shrink-0"
          style="${
            this.strictPalmRejection
              ? 'background-color: var(--cn-active-bg); color: var(--cn-active-text); border-color: transparent;'
              : 'background-color: transparent; color: var(--cn-text-muted); border-color: var(--cn-border);'
          }"
        >${this.strictPalmRejection ? 'ON' : 'OFF'}</button>
      </div>

      <div class="pt-2 border-t flex items-center justify-between gap-2" style="border-color: var(--cn-border);">
        <div class="text-xs">
          <div class="font-medium">2本指/3本指タップで戻す・進む</div>
          <div style="color: var(--cn-text-muted);">2本指＝戻す / 3本指＝進む</div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked="${this.multiFingerTapUndo}"
          data-toggle-multitap
          class="cn-btn px-2.5 py-1 rounded-lg text-xs font-medium border shrink-0"
          style="${
            this.multiFingerTapUndo
              ? 'background-color: var(--cn-active-bg); color: var(--cn-active-text); border-color: transparent;'
              : 'background-color: transparent; color: var(--cn-text-muted); border-color: var(--cn-border);'
          }"
        >${this.multiFingerTapUndo ? 'ON' : 'OFF'}</button>
      </div>
    `;

    this.bindBgPopoverEvents();
  }

  // ---- イベントバインド ----

  private bindToolbarEvents(): void {
    const dragHandle = this.toolbarEl.querySelector<HTMLButtonElement>('[data-toolbar-drag]');
    if (dragHandle) {
      dragHandle.addEventListener('pointerdown', this.handleToolbarDragStart);
      const blockScroll = (e: TouchEvent) => e.preventDefault();
      dragHandle.addEventListener('touchstart', blockScroll, { passive: false });
      dragHandle.addEventListener('touchmove', blockScroll, { passive: false });
    }

    this.toolbarEl.querySelectorAll<HTMLButtonElement>('[data-tool-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextMode = btn.dataset.toolMode as ToolMode;
        // ペン再タップでペン種・太さポップオーバー、消しゴム再タップでサイズポップオーバー
        if (nextMode === 'pen' && this.toolMode === 'pen') {
          this.activePopover = this.activePopover === 'pen' ? 'none' : 'pen';
          this.renderToolbar();
          this.renderPopover();
          return;
        }
        if (nextMode === 'eraser' && this.toolMode === 'eraser') {
          this.activePopover = this.activePopover === 'eraser' ? 'none' : 'eraser';
          this.renderToolbar();
          this.renderPopover();
          return;
        }
        this.activePopover = 'none';
        this.renderPopover();
        this.setToolMode(nextMode);
      });
    });

    this.toolbarEl.querySelectorAll<HTMLButtonElement>('[data-pen-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.penColor = btn.dataset.penColor || PEN_COLORS[0].value;
        this.persistCurrentPenPrefs();
        this.setToolMode('pen');
      });
    });

    this.toolbarEl.querySelector<HTMLButtonElement>('[data-undo]')?.addEventListener('click', () =>
      this.handleUndo(),
    );
    this.toolbarEl.querySelector<HTMLButtonElement>('[data-redo]')?.addEventListener('click', () =>
      this.handleRedo(),
    );

    this.toolbarEl.querySelectorAll<HTMLButtonElement>('[data-toggle-popover]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.togglePopover as PopoverKind;
        this.activePopover = this.activePopover === target ? 'none' : target;
        this.renderToolbar();
        this.renderPopover();
      });
    });

    this.toolbarEl.querySelector<HTMLButtonElement>('[data-toggle-stylus]')?.addEventListener('click', () => {
      this.stylusOnly = !this.stylusOnly;
      this.input?.setStylusOnly(this.stylusOnly);
      this.renderToolbar();
    });

    this.toolbarEl.querySelector<HTMLButtonElement>('[data-reset-rotation]')?.addEventListener('click', () =>
      this.handleResetRotation(),
    );
    this.toolbarEl.querySelector<HTMLButtonElement>('[data-reset-zoom]')?.addEventListener('click', () =>
      this.handleResetView(),
    );
  }

  private persistCurrentPenPrefs(): void {
    this.penPrefs = {
      activePenId: this.penId,
      penColor: this.penColor,
      widthsByPenId: {
        ...this.penPrefs.widthsByPenId,
        [this.penId]: this.penWidth,
      },
    };
    savePenPrefs(this.penPrefs);
  }

  private bindPenPopoverEvents(): void {
    this.popoverEl.querySelector<HTMLButtonElement>('[data-close-popover]')?.addEventListener('click', () => {
      this.activePopover = 'none';
      this.isAddingCustomPen = false;
      this.renderToolbar();
      this.renderPopover();
    });

    this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-select-pen]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextId = btn.dataset.selectPen;
        if (!nextId) return;
        const def = getPenDefinition(nextId);
        this.penId = def.id;
        // ペン種ごとに最後に使った太さを復元（勝手に初期値へ戻さない）
        this.penWidth = this.penPrefs.widthsByPenId[def.id] ?? def.defaultWidth;
        this.penOpacity = def.defaultOpacity;
        this.persistCurrentPenPrefs();
        this.setToolMode('pen');
        this.renderPopover();
      });
    });

    this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-delete-custom-pen]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.deleteCustomPen;
        if (!id) return;
        removeCustomPen(id);
        delete this.penPrefs.widthsByPenId[id];
        if (this.penId === id) {
          const fallback = getPenDefinition('fountain');
          this.penId = fallback.id;
          this.penWidth = this.penPrefs.widthsByPenId[fallback.id] ?? fallback.defaultWidth;
          this.penOpacity = fallback.defaultOpacity;
        }
        this.persistCurrentPenPrefs();
        this.renderToolbar();
        this.renderPopover();
      });
    });

    this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-select-width]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextW = Number(btn.dataset.selectWidth);
        if (!Number.isFinite(nextW)) return;
        this.penWidth = nextW;
        this.persistCurrentPenPrefs();
        this.renderPopover();
      });
    });

    const colorInput = this.popoverEl.querySelector<HTMLInputElement>('[data-custom-color]');
    colorInput?.addEventListener('input', () => {
      this.penColor = colorInput.value;
      this.persistCurrentPenPrefs();
      this.setToolMode('pen');
    });

    this.popoverEl.querySelector('[data-toggle-add-pen]')?.addEventListener('click', () => {
      this.isAddingCustomPen = !this.isAddingCustomPen;
      this.renderPopover();
    });

    const cpName = this.popoverEl.querySelector<HTMLInputElement>('[data-cp-name]');
    cpName?.addEventListener('input', () => {
      this.customPenDraftName = cpName.value;
    });

    this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-cp-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.customPenDraftStyle = btn.dataset.cpStyle as BuiltinPenId;
        this.renderPopover();
      });
    });

    const cpWidth = this.popoverEl.querySelector<HTMLInputElement>('[data-cp-width]');
    const cpWidthVal = this.popoverEl.querySelector<HTMLElement>('[data-cp-width-val]');
    cpWidth?.addEventListener('input', () => {
      this.customPenDraftWidth = Number(cpWidth.value);
      if (cpWidthVal) cpWidthVal.textContent = `${this.customPenDraftWidth.toFixed(1)}px`;
    });

    const cpPressure = this.popoverEl.querySelector<HTMLInputElement>('[data-cp-pressure]');
    const cpPressureVal = this.popoverEl.querySelector<HTMLElement>('[data-cp-pressure-val]');
    cpPressure?.addEventListener('input', () => {
      this.customPenDraftPressure = Number(cpPressure.value);
      if (cpPressureVal) cpPressureVal.textContent = `${this.customPenDraftPressure}%`;
    });

    const cpVelocity = this.popoverEl.querySelector<HTMLInputElement>('[data-cp-velocity]');
    const cpVelocityVal = this.popoverEl.querySelector<HTMLElement>('[data-cp-velocity-val]');
    cpVelocity?.addEventListener('input', () => {
      this.customPenDraftVelocity = Number(cpVelocity.value);
      if (cpVelocityVal) cpVelocityVal.textContent = `${this.customPenDraftVelocity}%`;
    });

    const cpSharp = this.popoverEl.querySelector<HTMLInputElement>('[data-cp-sharpness]');
    const cpSharpVal = this.popoverEl.querySelector<HTMLElement>('[data-cp-sharpness-val]');
    cpSharp?.addEventListener('input', () => {
      this.customPenDraftSharpness = Number(cpSharp.value);
      if (cpSharpVal) cpSharpVal.textContent = `${this.customPenDraftSharpness}%`;
    });

    const cpForm = this.popoverEl.querySelector<HTMLFormElement>('[data-add-custom-pen-form]');
    cpForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      const created = addCustomPen({
        label: this.customPenDraftName.trim() || 'マイ万年筆',
        baseStyle: this.customPenDraftStyle,
        defaultWidth: this.customPenDraftWidth,
        defaultOpacity: this.customPenDraftStyle === 'highlighter' ? 0.34 : 1,
        pressureSensitivity: this.customPenDraftPressure / 100,
        velocitySensitivity: this.customPenDraftVelocity / 100,
        tipSharpness: this.customPenDraftSharpness / 100,
      });
      this.penId = created.id;
      this.penWidth = created.defaultWidth;
      this.penOpacity = created.defaultOpacity;
      this.persistCurrentPenPrefs();
      this.isAddingCustomPen = false;
      this.customPenDraftName = '';
      this.setToolMode('pen');
      this.renderPopover();
    });
  }

  private bindStabilizerPopoverEvents(): void {
    this.popoverEl.querySelector<HTMLButtonElement>('[data-close-popover]')?.addEventListener('click', () => {
      this.activePopover = 'none';
      this.renderToolbar();
      this.renderPopover();
    });

    this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-stab-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.stabMode as StabilizerMode;
        const curr = this.stabilizer.getConfig();
        const nextStrength =
          mode === 'off'
            ? curr.strength
            : curr.strength <= 0
              ? mode === 'after'
                ? 40
                : 30
              : curr.strength;
        this.stabilizer.setConfig({ mode, strength: nextStrength });
        saveStabilizerConfig(this.stabilizer.getConfig());
        this.renderToolbar();
        this.renderPopover();
      });
    });

    const slider = this.popoverEl.querySelector<HTMLInputElement>('[data-stab-strength-slider]');
    const valEl = this.popoverEl.querySelector<HTMLElement>('[data-stab-strength-val]');
    slider?.addEventListener('input', () => {
      const v = clampStrength(Number(slider.value));
      this.stabilizer.setConfig({ strength: v });
      saveStabilizerConfig(this.stabilizer.getConfig());
      if (valEl) valEl.textContent = `${v}%`;
      this.renderToolbar();
    });
  }

  private bindEraserPopoverEvents(): void {
    this.popoverEl.querySelector<HTMLButtonElement>('[data-close-popover]')?.addEventListener('click', () => {
      this.activePopover = 'none';
      this.renderToolbar();
      this.renderPopover();
    });

    const slider = this.popoverEl.querySelector<HTMLInputElement>('[data-eraser-size-slider]');
    const label = this.popoverEl.querySelector<HTMLElement>('[data-eraser-size-value]');
    const preview = this.popoverEl.querySelector<HTMLElement>('[data-eraser-preview]');
    slider?.addEventListener('input', () => {
      this.eraserRadius = Number(slider.value);
      if (label) label.textContent = `${this.eraserRadius * 2}px`;
      if (preview) {
        const d = Math.min(56, this.eraserRadius * 2);
        preview.style.width = `${d}px`;
        preview.style.height = `${d}px`;
      }
      try {
        localStorage.setItem(STORAGE_ERASER_RADIUS_KEY, String(this.eraserRadius));
      } catch {
        // ignore
      }
    });
  }

  private bindBgPopoverEvents(): void {
    this.popoverEl.querySelector<HTMLButtonElement>('[data-close-popover]')?.addEventListener('click', () => {
      this.activePopover = 'none';
      this.renderToolbar();
      this.renderPopover();
    });

    this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-set-theme]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextTheme = btn.dataset.setTheme as BackgroundTheme;
        this.notebook = {
          ...this.notebook,
          background: { ...this.notebook.background, theme: nextTheme },
          updatedAt: Date.now(),
        };
        applyThemeVars(this.rootEl, nextTheme);
        this.renderNavPill();
        this.renderToolbar();
        this.renderPopover();
        this.renderSelectionBar();
        this.renderer.requestStaticRender(
          this.getActivePage(),
          this.notebook.background,
          this.camera,
        );
        this.callbacks.onNotebookChange(this.notebook);
      });
    });

    this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-set-pattern]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextPattern = btn.dataset.setPattern as BackgroundPattern;
        this.notebook = {
          ...this.notebook,
          background: { ...this.notebook.background, pattern: nextPattern },
          updatedAt: Date.now(),
        };
        this.renderPopover();
        this.renderer.requestStaticRender(
          this.getActivePage(),
          this.notebook.background,
          this.camera,
        );
        this.callbacks.onNotebookChange(this.notebook);
      });
    });

    this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-set-page-size]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.setPageSize as Exclude<PageSizePreset, 'infinite' | 'custom'>;
        const active = this.getActivePage();
        const ori: PageOrientation =
          active.orientation ??
          (active.width && active.height && active.width > active.height ? 'landscape' : 'portrait');
        const dims = getPageDimensions(preset, ori);
        this.commitPageUpdate((p) => ({
          ...p,
          sizePreset: preset,
          orientation: ori,
          width: dims.width,
          height: dims.height,
          camera: { x: 0, y: 0, zoom: 1, rotation: 0 },
        }));
        this.syncCameraForActivePage();
        this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
        this.renderer.flush();
        this.updateZoomLabel();
        this.renderPopover();
      });
    });

    this.popoverEl
      .querySelectorAll<HTMLButtonElement>('[data-set-page-orientation]')
      .forEach((btn) => {
        btn.addEventListener('click', () => {
          const nextOri = btn.dataset.setPageOrientation as PageOrientation;
          const active = this.getActivePage();
          let nextW = active.width ?? 794;
          let nextH = active.height ?? 1123;
          if (
            active.sizePreset === 'a4' ||
            active.sizePreset === 'b5' ||
            active.sizePreset === 'letter'
          ) {
            const dims = getPageDimensions(active.sizePreset, nextOri);
            nextW = dims.width;
            nextH = dims.height;
          } else {
            const currentlyLandscape = nextW > nextH;
            if ((nextOri === 'landscape') !== currentlyLandscape) {
              [nextW, nextH] = [nextH, nextW];
            }
          }
          this.commitPageUpdate((p) => ({
            ...p,
            orientation: nextOri,
            width: nextW,
            height: nextH,
            camera: { x: 0, y: 0, zoom: 1, rotation: 0 },
          }));
          this.syncCameraForActivePage();
          this.renderer.requestStaticRender(
            this.getActivePage(),
            this.notebook.background,
            this.camera,
          );
          this.renderer.flush();
          this.updateZoomLabel();
          this.renderPopover();
        });
      });

    this.popoverEl
      .querySelectorAll<HTMLButtonElement>('[data-set-page-pattern]')
      .forEach((btn) => {
        btn.addEventListener('click', () => {
          const val = btn.dataset.setPagePattern;
          const override = val === 'inherit' ? undefined : (val as BackgroundPattern);
          this.commitPageUpdate((p) => ({
            ...p,
            backgroundPatternOverride: override,
          }));
          this.renderer.requestStaticRender(
            this.getActivePage(),
            this.notebook.background,
            this.camera,
          );
          this.renderPopover();
        });
      });

    this.popoverEl.querySelector<HTMLButtonElement>('[data-toggle-cover]')?.addEventListener('click', () => {
      const current = this.notebook.cover ?? createDefaultCover(this.notebook.mode);
      this.notebook = {
        ...this.notebook,
        cover: { ...current, enabled: !current.enabled },
        updatedAt: Date.now(),
      };
      this.renderPopover();
      this.callbacks.onNotebookChange(this.notebook);
    });

    this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-cover-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const current = this.notebook.cover ?? createDefaultCover(this.notebook.mode);
        this.notebook = {
          ...this.notebook,
          cover: { ...current, enabled: true, color: btn.dataset.coverColor || current.color },
          updatedAt: Date.now(),
        };
        this.renderPopover();
        this.callbacks.onNotebookChange(this.notebook);
      });
    });

    this.popoverEl.querySelectorAll<HTMLButtonElement>('[data-cover-pattern]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const current = this.notebook.cover ?? createDefaultCover(this.notebook.mode);
        this.notebook = {
          ...this.notebook,
          cover: {
            ...current,
            enabled: true,
            pattern: (btn.dataset.coverPattern as CoverPattern) || current.pattern,
          },
          updatedAt: Date.now(),
        };
        this.renderPopover();
        this.callbacks.onNotebookChange(this.notebook);
      });
    });

    this.popoverEl.querySelector<HTMLButtonElement>('[data-toggle-strict-palm]')?.addEventListener('click', () => {
      this.strictPalmRejection = !this.strictPalmRejection;
      this.input?.setStrictPalmRejection(this.strictPalmRejection);
      try {
        localStorage.setItem(STORAGE_STRICT_PALM_KEY, String(this.strictPalmRejection));
      } catch {
        // ignore
      }
      this.renderPopover();
    });

    this.popoverEl.querySelector<HTMLButtonElement>('[data-toggle-multitap]')?.addEventListener('click', () => {
      this.multiFingerTapUndo = !this.multiFingerTapUndo;
      this.input?.setMultiFingerTapUndo(this.multiFingerTapUndo);
      try {
        localStorage.setItem(STORAGE_MULTITAP_KEY, String(this.multiFingerTapUndo));
      } catch {
        // ignore
      }
      this.renderPopover();
    });
  }

  // ---- 4辺可動ツールバーのドラッグ移動 ----

  private readonly handleToolbarDragStart = (e: PointerEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    this.draggingToolbarPointerId = e.pointerId;
    const target = e.currentTarget as HTMLElement | null;
    try {
      target?.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    this.activePopover = 'none';
    this.renderPopover();

    this.previewDockEdge = this.computeNearestEdge(e.clientX, e.clientY);
    this.showDockGuide(this.previewDockEdge);

    window.addEventListener('pointermove', this.handleToolbarDragMove);
    window.addEventListener('pointerup', this.handleToolbarDragEnd);
    window.addEventListener('pointercancel', this.handleToolbarDragEnd);
  };

  private readonly handleToolbarDragMove = (e: PointerEvent): void => {
    if (e.pointerId !== this.draggingToolbarPointerId) return;
    const edge = this.computeNearestEdge(e.clientX, e.clientY);
    if (edge !== this.previewDockEdge) {
      this.previewDockEdge = edge;
      this.showDockGuide(edge);
    }
  };

  private readonly handleToolbarDragEnd = (e: PointerEvent): void => {
    if (e.pointerId !== this.draggingToolbarPointerId) return;
    this.draggingToolbarPointerId = null;
    window.removeEventListener('pointermove', this.handleToolbarDragMove);
    window.removeEventListener('pointerup', this.handleToolbarDragEnd);
    window.removeEventListener('pointercancel', this.handleToolbarDragEnd);

    this.dockGuideEl.classList.add('hidden');

    if (this.previewDockEdge && this.previewDockEdge !== this.dockEdge) {
      this.dockEdge = this.previewDockEdge;
      try {
        localStorage.setItem(STORAGE_DOCK_KEY, this.dockEdge);
      } catch {
        // ignore
      }
      this.renderToolbar();
      this.renderPageEdges();
    }
    this.previewDockEdge = null;
  };

  private computeNearestEdge(clientX: number, clientY: number): DockEdge {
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

  private showDockGuide(edge: DockEdge): void {
    const el = this.dockGuideEl;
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

  private updateZoomLabel(): void {
    if (this.zoomLabelEl) {
      this.zoomLabelEl.textContent = `${Math.round(this.camera.zoom * 100)}%`;
    }
    if (this.rotationBtnEl) {
      const deg = Math.round(((this.camera.rotation ?? 0) * 180) / Math.PI);
      if (deg === 0) {
        this.rotationBtnEl.classList.add('hidden');
      } else {
        this.rotationBtnEl.classList.remove('hidden');
        this.rotationBtnEl.textContent = `${deg > 0 ? `+${deg}` : deg}°`;
      }
    }
  }

  // ---- 画像・複数ページPDF読み込み＆ベクターPDF書き出し ----

  private async handleImportFile(file: File): Promise<void> {
    const page = this.getActivePage();
    const rect = this.stageEl.getBoundingClientRect();
    const isPagedNotebook = this.notebook.mode === 'paged';
    const isPdf =
      file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');

    this.importStatusText = '読み込み中...';
    this.updateSaveLabel();

    try {
      // ページ型ノート＋PDF のときは各PDFページを 1ノートページ として展開（Task 7 決定 1: A）
      if (isPagedNotebook && isPdf) {
        const importedPages = await importPdfAsPages(file, {
          onProgress: (curr, total) => {
            this.importStatusText = `PDFページ展開中 (${curr}/${total})`;
            this.updateSaveLabel();
          },
        });
        if (importedPages.length > 0) {
          const currentIdx = this.getActivePageIndex();
          const currentIsEmpty =
            page.strokes.length === 0 && page.assets.length === 0;
          const nextPages = [...this.notebook.pages];
          if (currentIsEmpty) {
            nextPages.splice(currentIdx, 1, ...importedPages);
          } else {
            nextPages.splice(currentIdx + 1, 0, ...importedPages);
          }
          const normalized = nextPages.map((p, idx) => ({ ...p, order: idx }));
          this.clearSelection();
          this.history.clear();
          this.notebook = {
            ...this.notebook,
            pages: normalized,
            activePageId: importedPages[0].id,
            updatedAt: Date.now(),
          };
          this.syncCameraForActivePage();
          this.renderer.requestStaticRender(
            this.getActivePage(),
            this.notebook.background,
            this.camera,
          );
          this.renderer.flush();
          this.updateZoomLabel();
          this.renderNavPill();
          this.renderPageEdges();
          if (this.pagesModal.openState) this.pagesModal.render(this.notebook);
          this.callbacks.onNotebookChange(this.notebook);
        }
        return;
      }

      const isPaged = page.sizePreset !== 'infinite' && Boolean(page.width && page.height);
      let anchorX: number;
      let anchorY: number;
      let maxWidth: number | undefined;

      if (isPaged && page.width) {
        anchorX = page.width * 0.5;
        anchorY = 40;
        maxWidth = page.width - 48;
      } else {
        const center = screenToWorld(this.camera, rect.width * 0.5, rect.height * 0.35);
        anchorX = center.x;
        anchorY = center.y;
      }

      const assets = await importMediaFile(file, {
        anchorX,
        anchorY,
        maxWidth,
        onProgress: (curr, total) => {
          this.importStatusText = `PDF展開中 (${curr}/${total})`;
          this.updateSaveLabel();
        },
      });

      this.commitPageUpdate((p) => ({
        ...p,
        assets: [...p.assets, ...assets],
        updatedAt: Date.now(),
      }));
      this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
      this.renderer.flush();
    } catch (err) {
      console.error('[CanvasNote] Import failed:', err);
      alert(err instanceof Error ? err.message : 'ファイルの読み込みに失敗しました');
    } finally {
      this.importStatusText = '';
      this.updateSaveLabel();
    }
  }

  private renderPdfModal(): void {
    const el = this.pdfModalEl;
    if (!this.pdfModalOpen) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }

    el.classList.remove('hidden');
    const totalPages = this.notebook.pages.length;
    const fileName = buildPdfFileName(this.notebook.title);

    el.innerHTML = `
      <div class="w-full h-full bg-slate-950/50 flex items-center justify-center p-4" data-pdf-backdrop>
        <div
          class="cn-popover w-full max-w-md rounded-2xl border shadow-2xl overflow-hidden"
          style="background-color: var(--cn-surface-solid); border-color: var(--cn-border); color: var(--cn-text);"
          role="dialog"
          aria-modal="true"
          aria-label="ベクターPDF書き出し"
        >
          <div class="px-5 py-4 border-b flex items-center justify-between" style="border-color: var(--cn-border);">
            <h2 class="text-base font-semibold">ベクターPDF書き出し</h2>
            <button type="button" data-close-pdf aria-label="閉じる" class="cn-btn w-8 h-8 rounded-lg flex items-center justify-center" style="color: var(--cn-text-muted);">✕</button>
          </div>

          <div class="p-5 space-y-4">
            <div class="space-y-1.5">
              <div class="text-xs font-medium" style="color: var(--cn-text-muted);">出力モード</div>
              <div class="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  data-pdf-mode="print-white"
                  class="cn-btn p-3 rounded-xl border text-left"
                  style="border-color: ${this.pdfExportMode === 'print-white' ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                    this.pdfExportMode === 'print-white' ? 'var(--cn-hover)' : 'transparent'
                  };"
                >
                  <div class="text-sm font-semibold">白背景・印刷向け</div>
                  <div class="text-xs mt-0.5" style="color: var(--cn-text-muted);">色化けゼロで印刷最適</div>
                </button>
                <button
                  type="button"
                  data-pdf-mode="as-is"
                  class="cn-btn p-3 rounded-xl border text-left"
                  style="border-color: ${this.pdfExportMode === 'as-is' ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                    this.pdfExportMode === 'as-is' ? 'var(--cn-hover)' : 'transparent'
                  };"
                >
                  <div class="text-sm font-semibold">見たまま出力</div>
                  <div class="text-xs mt-0.5" style="color: var(--cn-text-muted);">テーマ・方眼を再現</div>
                </button>
              </div>
            </div>

            ${
              totalPages > 1
                ? `
                  <div class="space-y-1.5">
                    <div class="text-xs font-medium" style="color: var(--cn-text-muted);">出力範囲</div>
                    <div class="grid ${this.pdfSelectedPageIds.length > 0 ? 'grid-cols-3' : 'grid-cols-2'} gap-2">
                      <button
                        type="button"
                        data-pdf-scope="all"
                        class="cn-btn py-2 px-2.5 rounded-xl border text-xs sm:text-sm font-medium"
                        style="border-color: ${this.pdfPageScope === 'all' ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                          this.pdfPageScope === 'all' ? 'var(--cn-active-bg)' : 'transparent'
                        }; color: ${this.pdfPageScope === 'all' ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                      >全ページ (${totalPages}P)</button>
                      <button
                        type="button"
                        data-pdf-scope="current"
                        class="cn-btn py-2 px-2.5 rounded-xl border text-xs sm:text-sm font-medium"
                        style="border-color: ${this.pdfPageScope === 'current' ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                          this.pdfPageScope === 'current' ? 'var(--cn-active-bg)' : 'transparent'
                        }; color: ${this.pdfPageScope === 'current' ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                      >現在ページ</button>
                      ${
                        this.pdfSelectedPageIds.length > 0
                          ? `
                            <button
                              type="button"
                              data-pdf-scope="selected"
                              class="cn-btn py-2 px-2.5 rounded-xl border text-xs sm:text-sm font-medium"
                              style="border-color: ${this.pdfPageScope === 'selected' ? 'var(--cn-accent)' : 'var(--cn-border)'}; background-color: ${
                                this.pdfPageScope === 'selected' ? 'var(--cn-active-bg)' : 'transparent'
                              }; color: ${this.pdfPageScope === 'selected' ? 'var(--cn-active-text)' : 'var(--cn-text)'};"
                            >選択 (${this.pdfSelectedPageIds.length}P)</button>
                          `
                          : ''
                      }
                    </div>
                  </div>
                `
                : ''
            }

            <div class="rounded-xl p-3 text-xs space-y-1" style="background-color: var(--cn-hover); color: var(--cn-text-muted);">
              <div>ファイル名: <strong style="color: var(--cn-text);">${escapeHtml(fileName)}</strong></div>
              <div>手書き線はすべて拡大しても荒れないベクターパスで出力されます。iPadでは共有シートから保存先を選べます。</div>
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
                ${this.isExportingPdf ? 'disabled' : ''}
                class="cn-btn h-10 px-5 rounded-xl text-sm font-medium"
                style="background-color: var(--cn-active-bg); color: var(--cn-active-text);"
              >${this.isExportingPdf ? '生成中...' : 'PDFを書き出す'}</button>
            </div>
          </div>
        </div>
      </div>
    `;

    el.querySelector('[data-pdf-backdrop]')?.addEventListener('click', (e) => {
      if (e.target === e.currentTarget && !this.isExportingPdf) {
        this.pdfModalOpen = false;
        this.renderPdfModal();
      }
    });
    el.querySelectorAll('[data-close-pdf]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (this.isExportingPdf) return;
        this.pdfModalOpen = false;
        this.renderPdfModal();
      });
    });
    el.querySelectorAll<HTMLButtonElement>('[data-pdf-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.pdfExportMode = btn.dataset.pdfMode as PdfExportMode;
        this.renderPdfModal();
      });
    });
    el.querySelectorAll<HTMLButtonElement>('[data-pdf-scope]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.pdfPageScope = btn.dataset.pdfScope as PdfPageScope;
        this.renderPdfModal();
      });
    });
    el.querySelector('[data-run-pdf-export]')?.addEventListener('click', () => {
      void this.handleRunPdfExport();
    });
  }

  private async handleRunPdfExport(): Promise<void> {
    if (this.isExportingPdf) return;
    this.isExportingPdf = true;
    this.renderPdfModal();
    try {
      await exportAndSaveVectorPdf(this.notebook, {
        mode: this.pdfExportMode,
        scope: this.pdfPageScope,
        pageIds: this.pdfPageScope === 'selected' ? this.pdfSelectedPageIds : undefined,
        margin: 40,
      });
      this.pdfModalOpen = false;
      this.pdfSelectedPageIds = [];
    } catch (err) {
      console.error('[CanvasNote] PDF export failed:', err);
      alert('PDF書き出しに失敗しました');
    } finally {
      this.isExportingPdf = false;
      this.renderPdfModal();
    }
  }

  private updateSaveLabel(): void {
    if (!this.saveLabelEl) return;
    if (this.importStatusText) {
      this.saveLabelEl.textContent = this.importStatusText;
      return;
    }
    const map: Record<typeof this.saveStatus, string> = {
      idle: '',
      saving: '保存中...',
      saved: '保存済み',
      error: '保存エラー',
    };
    this.saveLabelEl.textContent = map[this.saveStatus];
  }

  private handleResetRotation(): void {
    if ((this.camera.rotation ?? 0) === 0) return;
    const rect = this.stageEl.getBoundingClientRect();
    this.camera = resetRotationAtCenter(this.camera, rect.width, rect.height);
    this.updateZoomLabel();
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderSelectionBar();
    this.commitPageUpdate((p) => ({ ...p, camera: { ...this.camera } }));
  }

  private handleResetView(): void {
    const rect = this.stageEl.getBoundingClientRect();
    this.camera = createCenteredCamera(this.getActivePage(), rect.width, rect.height);
    this.updateZoomLabel();
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderSelectionBar();
    this.commitPageUpdate((p) => ({ ...p, camera: { ...this.camera } }));
  }
}
