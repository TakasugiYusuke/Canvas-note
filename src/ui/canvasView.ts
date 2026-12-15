import {
  createCenteredCamera,
  resetRotationAtCenter,
  screenToWorld,
  worldToScreen,
  type Point2D,
} from '../engine/camera';
import { CanvasInputController } from '../engine/input';
import { CanvasRenderer, type LiveOverlay } from '../engine/renderer';
import { exportAndSaveImages, type ImageExportMode } from '../io/imageExporter';
import { importMediaFile, importPdfAsPages } from '../io/importer';
import {
  exportAndSaveVectorPdf,
  type PdfPageScope,
} from '../io/pdfExporter';
import { addCustomPen, getPenDefinition, removeCustomPen } from '../pens/registry';
import { StrokeStabilizer } from '../pens/stabilizer';
import { PixelEraserSession } from '../tools/eraser';
import { HistoryManager, type HistoryCommand } from '../tools/history';
import { CanvasRealtimeBridge } from '../realtime/canvasRealtimeBridge';
import { RealtimeClient } from '../realtime/realtimeClient';
import {
  buildReplaceCommandForSelection,
  computeSelectionBounds,
  deleteSelection,
  duplicateSelection,
  hitTestAssetAtPoint,
  recolorSelectedStrokes,
  scaleSelectedAssets,
  scaleSelectedStrokes,
  selectAssetsInLasso,
  selectStrokesInLasso,
  translateSelectedAssets,
  translateSelectedStrokes,
} from '../tools/lasso';
import {
  computeStrokeBBox,
  createDefaultCover,
  createEmptyPage,
  generateId,
  getPageDimensions,
  type Asset,
  type BBox,
  type BuiltinPenId,
  type CameraState,
  type Notebook,
  type Page,
  type PageOrientation,
  type PageSizePreset,
  type PenId,
  type Stroke,
} from '../types/note';
import {
  PEN_COLORS,
  getStabilizerBadgeLabel,
  loadSavedDock,
  loadSavedEraserRadius,
  loadSavedMultiTap,
  loadSavedPenPrefs,
  loadSavedStabilizerConfig,
  loadSavedStrictPalm,
  loadSavedStylusOnly,
  saveDock,
  saveEraserRadius,
  saveMultiTap,
  savePenPrefs,
  saveStabilizerConfig,
  saveStrictPalm,
  saveStylusOnly,
  type DockEdge,
  type ExportFormat,
  type PopoverKind,
  type SavedPenPref,
  type SaveStatus,
  type ToolMode,
} from './canvasPrefs';
import { CanvasNavHeader } from './canvasNavHeader';
import { escapeHtml, resolvePageOrientation, sanitizeCssColor } from './domUtils';
import { PagesModal } from './pagesModal';
import { PdfExportModal } from './pdfExportModal';
import { RealtimeModal } from './realtimeModal';
import {
  applyPopoverPosition,
  bindBgPopoverEvents,
  bindEraserPopoverEvents,
  bindPenPopoverEvents,
  bindStabilizerPopoverEvents,
  renderBgPopover,
  renderEraserPopover,
  renderPenPopover,
  renderStabilizerPopover,
  type BgPopoverCallbacks,
  type EraserPopoverCallbacks,
  type PenPopoverCallbacks,
  type StabilizerPopoverCallbacks,
} from './popovers';
import { applyThemeVars, resetThemeVars, resolveInkColor } from './theme';
import { CanvasToolbar } from './toolbar';

export interface CanvasViewCallbacks {
  onBackHome: () => void;
  onNotebookChange: (updated: Notebook) => void;
}

export interface CanvasViewOptions {
  isEphemeral?: boolean;
  realtimeClient?: RealtimeClient;
  onSaveEphemeral?: (notebook: Notebook) => Promise<void>;
}

export type { DockEdge, SaveStatus };

type LassoInteraction = 'none' | 'drawing' | 'moving' | 'scaling';

/**
 * キャンバス画面UIシェル（オーケストレーター）
 * - 左上固定ナビピル（canvasNavHeader）
 * - 4辺可動ツールバー（toolbar）
 * - ポップオーバー群（popovers）・ページ一覧モーダル（PagesModal）・PDFモーダル（PdfExportModal）
 * - CanvasRenderer / CanvasInputController / 投げ縄操作を配線する
 */
export class CanvasView {
  private readonly container: HTMLElement;
  private readonly callbacks: CanvasViewCallbacks;

  private notebook: Notebook;
  private camera: CameraState;
  private activeStroke: Stroke | null = null;

  private toolMode: ToolMode = 'pen';
  private penPrefs: SavedPenPref = loadSavedPenPrefs();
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
  private selectedAssetIds = new Set<string>();
  private lassoDragStart: Point2D | null = null;
  private lassoBeforeStrokes: Stroke[] | null = null;
  private lassoBeforeAssets: Asset[] | null = null;
  private lassoInitialBounds: BBox | null = null;

  private stylusOnly = loadSavedStylusOnly();
  private multiFingerTapUndo = loadSavedMultiTap();
  private strictPalmRejection = loadSavedStrictPalm();
  private dockEdge: DockEdge = loadSavedDock();
  private activePopover: PopoverKind = 'none';
  private pagesModal!: PagesModal;
  private pdfModal!: PdfExportModal;
  private realtimeModal!: RealtimeModal;
  private readonly realtimeBridge: CanvasRealtimeBridge;
  private readonly onSaveEphemeral?: (notebook: Notebook) => Promise<void>;
  private isEphemeral: boolean;
  private isApplyingRemote = false;
  private realtimeToastTimer: ReturnType<typeof setTimeout> | null = null;
  private navHeader!: CanvasNavHeader;
  private toolbar!: CanvasToolbar;
  private importStatusText = '';
  private saveStatus: SaveStatus = 'saved';
  private isDestroyed = false;

  private rootEl!: HTMLElement;
  private stageEl!: HTMLElement;
  private staticCanvas!: HTMLCanvasElement;
  private liveCanvas!: HTMLCanvasElement;
  private toolbarEl!: HTMLElement;
  private popoverEl!: HTMLElement;
  private selectionBarEl!: HTMLElement;
  private pageEdgesEl!: HTMLElement;
  private pagesModalEl!: HTMLElement;
  private pdfModalEl!: HTMLElement;
  private realtimeModalEl!: HTMLElement;
  private realtimeToastEl: HTMLElement | null = null;
  private fileInputEl!: HTMLInputElement;
  private dockGuideEl!: HTMLElement;

  private renderer!: CanvasRenderer;
  private input!: CanvasInputController;
  private resizeObserver: ResizeObserver | null = null;

  constructor(
    container: HTMLElement,
    notebook: Notebook,
    callbacks: CanvasViewCallbacks,
    options?: CanvasViewOptions,
  ) {
    this.container = container;
    this.notebook = notebook;
    this.callbacks = callbacks;
    this.isEphemeral = options?.isEphemeral ?? false;
    this.onSaveEphemeral = options?.onSaveEphemeral;
    this.realtimeBridge = new CanvasRealtimeBridge(
      {
        getNotebook: () => this.notebook,
        getCamera: () => this.camera,
        isApplyingRemote: () => this.isApplyingRemote,
        withRemoteApply: (fn) => this.runWithRemoteApply(fn),
        applySnapshot: (remoteNotebook) => this.applyRemoteSnapshot(remoteNotebook),
        applyRemoteResult: (result) => this.applyRemoteResult(result),
        applyPeerCamera: (pageId, camera) => this.applyPeerCamera(pageId, camera),
        showToast: (message) => this.showRealtimeToast(message),
        onStateChange: () => this.handleRealtimeStateChange(),
        openHostModal: (params) => this.realtimeModal.openHostModal(params),
      },
      options?.realtimeClient,
    );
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

  public setSaveStatus(status: SaveStatus): void {
    this.saveStatus = status;
    this.updateSaveLabel();
  }

  public destroy(): void {
    this.isDestroyed = true;
    if (this.realtimeToastTimer !== null) {
      clearTimeout(this.realtimeToastTimer);
      this.realtimeToastTimer = null;
    }
    this.realtimeModal?.destroy();
    this.realtimeBridge?.destroy();
    window.removeEventListener('keydown', this.handleGlobalKeyDown);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.toolbar?.destroy();
    this.pdfModal?.destroy();
    this.pagesModal?.destroy();
    this.input?.destroy();
    this.renderer?.destroy();
    resetThemeVars();
    this.container.innerHTML = '';
  }

  private getActivePageIndex(): number {
    const idx = this.notebook.pages.findIndex((p) => p.id === this.notebook.activePageId);
    return idx >= 0 ? idx : 0;
  }

  private getActivePage(): Page {
    return this.notebook.pages[this.getActivePageIndex()] ?? this.notebook.pages[0];
  }

  private hasSelection(): boolean {
    return this.selectedStrokeIds.size > 0 || this.selectedAssetIds.size > 0;
  }

  private getCurrentSelectionBounds(): BBox | null {
    if (!this.hasSelection()) return null;
    const page = this.getActivePage();
    return computeSelectionBounds(
      page.strokes,
      this.selectedStrokeIds,
      page.assets,
      this.selectedAssetIds,
    );
  }

  private buildCurrentOverlay(): LiveOverlay | null {
    const selectionBounds = this.getCurrentSelectionBounds();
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

        <div data-realtime-modal class="hidden fixed inset-0 z-40"></div>

        <div
          data-realtime-toast
          role="status"
          aria-live="polite"
          class="hidden cn-popover transition-opacity duration-200 pointer-events-none fixed left-1/2 -translate-x-1/2 bottom-20 z-40 max-w-[calc(100vw-2rem)] rounded-full border px-3 py-2 text-xs shadow-lg"
          style="background-color: var(--cn-surface-solid); border-color: var(--cn-border); color: var(--cn-text);"
        ></div>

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
    const navPillEl = this.container.querySelector<HTMLElement>('[data-nav-pill]')!;
    this.toolbarEl = this.container.querySelector<HTMLElement>('[data-toolbar]')!;
    this.popoverEl = this.container.querySelector<HTMLElement>('[data-popover]')!;
    this.selectionBarEl = this.container.querySelector<HTMLElement>('[data-selection-bar]')!;
    this.pageEdgesEl = this.container.querySelector<HTMLElement>('[data-page-edges]')!;
    this.pagesModalEl = this.container.querySelector<HTMLElement>('[data-pages-modal]')!;
    this.pdfModalEl = this.container.querySelector<HTMLElement>('[data-pdf-modal]')!;
    this.realtimeModalEl = this.container.querySelector<HTMLElement>('[data-realtime-modal]')!;
    this.realtimeToastEl = this.container.querySelector<HTMLElement>('[data-realtime-toast]');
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
        this.openPdfExportModal({ selectedPageIds: pageIds, scope: 'selected' });
      },
    });

    this.pdfModal = new PdfExportModal(this.pdfModalEl, {
      onClose: () => this.pdfModal.close(),
      onRunExport: ({ format, mode, scope, pageIds }) => {
        void this.handleRunExport(format, mode, scope, pageIds);
      },
    });

    this.realtimeModal = new RealtimeModal(this.realtimeModalEl, {
      onEndShare: () => this.realtimeBridge.endRoom(),
    });

    this.navHeader = new CanvasNavHeader(navPillEl, {
      onBackHome: () => this.callbacks.onBackHome(),
      onTitleChange: (title) => {
        this.notebook = { ...this.notebook, title, updatedAt: Date.now() };
        this.callbacks.onNotebookChange(this.notebook);
        this.realtimeBridge.sendMetaOp({ title });
      },
      onPrevPage: () => this.goToPrevPage(),
      onNextPage: () => this.goToNextPage(),
      onOpenPages: () => {
        this.closePopover();
        this.pagesModal.open(this.notebook);
      },
      onAddPage: () => this.addPageAfterCurrent(),
      onImportMedia: () => {
        this.closePopover();
        this.fileInputEl.click();
      },
      onOpenPdfModal: () => {
        this.setActivePopover('none');
        this.renderPopover();
        this.openPdfExportModal();
      },
      onToggleBgPopover: () => {
        this.setActivePopover(this.activePopover === 'bg' ? 'none' : 'bg');
        this.renderNavPill();
        this.renderToolbar();
        this.renderPopover();
      },
      onToggleStylus: () => {
        this.stylusOnly = !this.stylusOnly;
        saveStylusOnly(this.stylusOnly);
        this.input?.setStylusOnly(this.stylusOnly);
        this.renderNavPill();
      },
      onResetRotation: () => this.handleResetRotation(),
      onResetView: () => this.handleResetView(),
      onOpenRealtimeModal: () => {
        void this.realtimeBridge.openRealtimeModal();
      },
      onToggleFollowCamera: () => this.realtimeBridge.toggleFollowCamera(),
      onSaveEphemeralNotebook: () => {
        void this.handleSaveEphemeral();
      },
    });

    this.toolbar = new CanvasToolbar(this.toolbarEl, this.dockGuideEl, {
      onSelectTool: (mode) => {
        // ペン再タップでペン種・太さポップオーバー、消しゴム再タップでサイズポップオーバー
        if (mode === 'pen' && this.toolMode === 'pen') {
          this.setActivePopover(this.activePopover === 'pen' ? 'none' : 'pen');
          this.renderToolbar();
          this.renderPopover();
          return;
        }
        if (mode === 'eraser' && this.toolMode === 'eraser') {
          this.setActivePopover(this.activePopover === 'eraser' ? 'none' : 'eraser');
          this.renderToolbar();
          this.renderPopover();
          return;
        }
        this.setActivePopover('none');
        this.renderPopover();
        this.setToolMode(mode);
      },
      onPenColor: (color) => {
        this.penColor = color;
        this.persistCurrentPenPrefs();
        this.setToolMode('pen');
      },
      onUndo: () => this.handleUndo(),
      onRedo: () => this.handleRedo(),
      onTogglePopover: (kind) => {
        this.setActivePopover(this.activePopover === kind ? 'none' : kind);
        this.renderToolbar();
        this.renderPopover();
      },
      onDockChange: (edge) => {
        this.dockEdge = edge;
        saveDock(edge);
        this.renderToolbar();
        this.renderPageEdges();
      },
      onDragStart: () => {
        this.setActivePopover('none');
        this.renderPopover();
      },
    });

    this.fileInputEl.addEventListener('change', () => {
      const file = this.fileInputEl.files?.[0];
      this.fileInputEl.value = '';
      if (file) void this.handleImportFile(file);
    });

    const prevent = (e: Event) => e.preventDefault();
    for (const el of [navPillEl, this.toolbarEl, this.popoverEl, this.selectionBarEl]) {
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
          this.realtimeBridge.sendCameraThrottled(this.getActivePage().id, this.camera);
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
          if (this.activeStroke || this.hasSelection() || this.eraserCursor) {
            this.renderLiveNow();
          }
          if (this.hasSelection()) {
            this.renderSelectionBar();
          }
        },
        onCameraCommit: (nextCamera) => {
          this.camera = nextCamera;
          this.realtimeBridge.sendCameraThrottled(this.getActivePage().id, this.camera);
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
            this.closePopover();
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
        allowTouchTool: this.toolMode === 'image',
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

  /**
   * アクティブページ変更後の共通処理。
   * 選択解除・履歴クリア・カメラ同期・静止画再描画・ズーム/ナビ/エッジ/ツールバー/モーダル更新を一箇所に集約し、
   * duplicate/delete でも選択ボックスやUndo/Redo状態が残らないようにする。
   */
  private afterActivePageChanged(options?: {
    clearSelection?: boolean;
    resetCamera?: boolean;
    renderToolbar?: boolean;
    updateModal?: boolean;
  }): void {
    const clearSelection = options?.clearSelection ?? true;
    const resetCamera = options?.resetCamera ?? true;
    const renderToolbar = options?.renderToolbar ?? true;
    const updateModal = options?.updateModal ?? true;

    if (clearSelection) this.clearSelection();
    this.history.clear();
    if (resetCamera) this.syncCameraForActivePage();
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderer.flush();
    this.updateZoomLabel();
    this.renderNavPill();
    this.renderPageEdges();
    if (renderToolbar) this.renderToolbar();
    if (updateModal && this.pagesModal.openState) this.pagesModal.render(this.notebook);
    this.realtimeBridge.sendCameraThrottled(this.getActivePage().id, this.camera);
  }

  private goToPrevPage(): void {
    const idx = this.getActivePageIndex();
    if (idx > 0) this.switchToPage(this.notebook.pages[idx - 1].id);
  }

  private goToNextPage(): void {
    const idx = this.getActivePageIndex();
    if (idx < this.notebook.pages.length - 1) {
      this.switchToPage(this.notebook.pages[idx + 1].id);
    }
  }

  private switchToPage(pageId: string): void {
    if (pageId === this.notebook.activePageId) return;
    if (!this.notebook.pages.some((p) => p.id === pageId)) return;

    this.notebook = {
      ...this.notebook,
      activePageId: pageId,
      updatedAt: Date.now(),
    };
    this.afterActivePageChanged();
    this.callbacks.onNotebookChange(this.notebook);
    this.realtimeBridge.sendPageOp({ kind: 'select', activePageId: pageId });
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
      options?.orientation ?? resolvePageOrientation(currentPage);

    const newPage = createEmptyPage(currentIdx + 1, this.notebook.mode, {
      sizePreset: inheritedPreset,
      orientation: inheritedOrientation,
    });
    const nextPages = [...this.notebook.pages];
    nextPages.splice(currentIdx + 1, 0, newPage);
    const normalized = nextPages.map((p, idx) => ({ ...p, order: idx }));

    this.notebook = {
      ...this.notebook,
      pages: normalized,
      activePageId: newPage.id,
      updatedAt: Date.now(),
    };
    this.afterActivePageChanged();
    this.callbacks.onNotebookChange(this.notebook);
    this.realtimeBridge.sendPageOp({
      kind: 'add',
      page: { ...newPage, assets: [] },
      insertIndex: currentIdx + 1,
      activePageId: newPage.id,
    });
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
    this.afterActivePageChanged();
    this.callbacks.onNotebookChange(this.notebook);
    this.realtimeBridge.sendPageOp({
      kind: 'add',
      page: { ...copy, assets: [], order: idx + 1 },
      insertIndex: idx + 1,
      activePageId: copy.id,
    });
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
    this.afterActivePageChanged();
    this.callbacks.onNotebookChange(this.notebook);
    this.realtimeBridge.sendPageOp({
      kind: 'delete',
      pageIds: [...pageIds],
      nextActivePageId: nextActiveId,
    });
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
    this.realtimeBridge.sendPageOp({
      kind: 'reorder',
      pageOrder: this.notebook.pages.map((p) => p.id),
    });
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
    this.realtimeBridge.sendPageOp({
      kind: 'reorder',
      pageOrder: this.notebook.pages.map((p) => p.id),
    });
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

    el.querySelector('[data-edge-prev]')?.addEventListener('click', () => this.goToPrevPage());
    el.querySelector('[data-edge-next]')?.addEventListener('click', () => this.goToNextPage());
    el.querySelector('[data-edge-add]')?.addEventListener('click', () => {
      this.addPageAfterCurrent();
    });
  }

  // ---- ツール別のポインタ処理ディスパッチ ----
  // ポップオーバー表示中のキャンバス外タッチは CanvasInputController の
  // onBeforeCanvasPointerDown が先に処理して閉じ、stroke を開始しないため、
  // ここで二重に閉じる分岐は不要で到達不能（旧フラグは削除済み）。

  private handleToolPointerStart(point: { x: number; y: number; pressure: number; timestamp: number }): void {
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
        drawZoom: this.camera.zoom,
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
      return;
    }

    if (this.toolMode === 'image') {
      this.handleImageToolStart(point);
    }
  }

  private handleToolPointerMove(points: { x: number; y: number; pressure: number; timestamp: number }[]): void {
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

    if (this.toolMode === 'lasso' || this.toolMode === 'image') {
      this.handleLassoMove(points);
    }
  }

  private handleToolPointerEnd(finalPoint?: {
    x: number;
    y: number;
    pressure: number;
    timestamp: number;
  }): void {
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

      const strokeCommand: HistoryCommand = { type: 'add', stroke: completed };
      this.history.push(strokeCommand);
      this.sendHistoryOp(strokeCommand);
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
        this.sendHistoryOp(cmd);
        this.callbacks.onNotebookChange(this.notebook);
        this.renderToolbar();
      }
      return;
    }

    if (this.toolMode === 'lasso' || this.toolMode === 'image') {
      this.handleLassoEnd();
    }
  }

  private handleToolPointerCancel(): void {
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
    if (this.toolMode === 'lasso' || this.toolMode === 'image') {
      if (this.lassoBeforeStrokes || this.lassoBeforeAssets) {
        const page = this.getActivePage();
        this.updatePageContentSilent(
          this.lassoBeforeStrokes ?? page.strokes,
          this.lassoBeforeAssets ?? page.assets,
        );
        this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
      }
      this.lassoBeforeStrokes = null;
      this.lassoBeforeAssets = null;
      this.lassoInteraction = 'none';
      this.lassoPath = [];
      this.renderLiveNow();
      this.renderSelectionBar();
    }
  }

  /** 画像編集モードの開始処理（未選択の画像を押しても1動作で選択＋ドラッグ移動できる） */
  private handleImageToolStart(point: Point2D): void {
    const page = this.getActivePage();
    if (this.selectedAssetIds.size > 0) {
      const bounds = this.getCurrentSelectionBounds();
      if (bounds) {
        const invZoom = 1 / Math.max(0.1, this.camera.zoom);
        const pad = 8 * invZoom;
        const hx = bounds.maxX + pad;
        const hy = bounds.maxY + pad;
        const handleHitR = 24 * invZoom;

        if (Math.hypot(point.x - hx, point.y - hy) <= handleHitR) {
          this.lassoInteraction = 'scaling';
          this.lassoDragStart = point;
          this.lassoBeforeStrokes = page.strokes;
          this.lassoBeforeAssets = page.assets;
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
          this.lassoBeforeAssets = page.assets;
          this.lassoInitialBounds = bounds;
          this.selectionBarEl.classList.add('hidden');
          return;
        }
      }
    }

    const hitAsset = hitTestAssetAtPoint(page.assets, point);
    if (hitAsset) {
      this.selectedStrokeIds.clear();
      this.selectedAssetIds = new Set([hitAsset.id]);
      const bounds = this.getCurrentSelectionBounds();
      this.lassoInteraction = 'moving';
      this.lassoDragStart = point;
      this.lassoBeforeStrokes = page.strokes;
      this.lassoBeforeAssets = page.assets;
      this.lassoInitialBounds = bounds;
      this.selectionBarEl.classList.add('hidden');
      this.renderLiveNow();
      return;
    }

    this.clearSelection();
  }

  // ---- 投げ縄選択ロジック ----

  private handleLassoStart(point: Point2D): void {
    const page = this.getActivePage();
    if (this.hasSelection()) {
      const bounds = this.getCurrentSelectionBounds();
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
          this.lassoBeforeAssets = page.assets;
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
          this.lassoBeforeAssets = page.assets;
          this.lassoInitialBounds = bounds;
          this.selectionBarEl.classList.add('hidden');
          return;
        }
      }
    }

    this.selectedStrokeIds.clear();
    this.selectedAssetIds.clear();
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

    if (
      this.lassoInteraction === 'moving' &&
      this.lassoDragStart &&
      this.lassoBeforeStrokes &&
      this.lassoBeforeAssets
    ) {
      const dx = last.x - this.lassoDragStart.x;
      const dy = last.y - this.lassoDragStart.y;
      const previewStrokes =
        this.selectedStrokeIds.size > 0
          ? translateSelectedStrokes(this.lassoBeforeStrokes, this.selectedStrokeIds, dx, dy)
          : this.lassoBeforeStrokes;
      const previewAssets =
        this.selectedAssetIds.size > 0
          ? translateSelectedAssets(this.lassoBeforeAssets, this.selectedAssetIds, dx, dy)
          : this.lassoBeforeAssets;
      this.updatePageContentSilent(previewStrokes, previewAssets);
      this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
      this.renderLiveNow();
      return;
    }

    if (
      this.lassoInteraction === 'scaling' &&
      this.lassoDragStart &&
      this.lassoBeforeStrokes &&
      this.lassoBeforeAssets &&
      this.lassoInitialBounds
    ) {
      const b = this.lassoInitialBounds;
      const origin = { x: b.minX, y: b.minY };
      const origW = Math.max(12, b.maxX - b.minX);
      const origH = Math.max(12, b.maxY - b.minY);
      const newW = Math.max(12, last.x - origin.x);
      const newH = Math.max(12, last.y - origin.y);
      const scale = Math.min(8, Math.max(0.15, Math.max(newW / origW, newH / origH)));

      const previewStrokes =
        this.selectedStrokeIds.size > 0
          ? scaleSelectedStrokes(
              this.lassoBeforeStrokes,
              this.selectedStrokeIds,
              origin,
              scale,
              scale,
            )
          : this.lassoBeforeStrokes;
      const previewAssets =
        this.selectedAssetIds.size > 0
          ? scaleSelectedAssets(
              this.lassoBeforeAssets,
              this.selectedAssetIds,
              origin,
              scale,
              scale,
            )
          : this.lassoBeforeAssets;
      this.updatePageContentSilent(previewStrokes, previewAssets);
      this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
      this.renderLiveNow();
    }
  }

  private handleLassoEnd(): void {
    if (this.lassoInteraction === 'drawing') {
      const page = this.getActivePage();
      const startPt = this.lassoPath[0];
      let maxScreenDist = 0;
      if (startPt) {
        for (const pt of this.lassoPath) {
          const d = Math.hypot(pt.x - startPt.x, pt.y - startPt.y) * this.camera.zoom;
          if (d > maxScreenDist) maxScreenDist = d;
        }
      }

      // 移動量が小さいタップ操作は、その位置にある最前面のアセットを直接選択する
      if (startPt && maxScreenDist < 8) {
        const hitAsset = hitTestAssetAtPoint(page.assets, startPt);
        this.selectedStrokeIds = new Set();
        this.selectedAssetIds = hitAsset ? new Set([hitAsset.id]) : new Set();
      } else {
        const strokeIds = selectStrokesInLasso(page.strokes, this.lassoPath);
        const assetIds = selectAssetsInLasso(page.assets, this.lassoPath);
        this.selectedStrokeIds = new Set(strokeIds);
        this.selectedAssetIds = new Set(assetIds);
      }

      this.lassoPath = [];
      this.lassoInteraction = 'none';
      this.renderLiveNow();
      this.renderSelectionBar();
      return;
    }

    if (
      (this.lassoInteraction === 'moving' || this.lassoInteraction === 'scaling') &&
      this.lassoBeforeStrokes &&
      this.lassoBeforeAssets
    ) {
      const page = this.getActivePage();
      const { strokes, assets, nextSelectedStrokeIds, nextSelectedAssetIds, command } =
        buildReplaceCommandForSelection(
          this.lassoBeforeStrokes,
          page.strokes,
          this.selectedStrokeIds,
          this.lassoBeforeAssets,
          page.assets,
          this.selectedAssetIds,
        );
      this.lassoBeforeStrokes = null;
      this.lassoBeforeAssets = null;
      this.lassoDragStart = null;
      this.lassoInitialBounds = null;
      this.lassoInteraction = 'none';

      if (command) {
        this.selectedStrokeIds = new Set(nextSelectedStrokeIds);
        this.selectedAssetIds = new Set(nextSelectedAssetIds);
        this.history.push(command);
        this.sendHistoryOp(command);
        this.commitPageUpdate((p) => ({
          ...p,
          strokes,
          assets,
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
    if (!this.hasSelection() && this.lassoPath.length === 0) return;
    this.selectedStrokeIds.clear();
    this.selectedAssetIds.clear();
    this.lassoPath = [];
    this.lassoInteraction = 'none';
    this.renderSelectionBar();
    this.renderLiveNow();
  }

  private handleDuplicateSelection(): void {
    const page = this.getActivePage();
    const res = duplicateSelection(
      page.strokes,
      this.selectedStrokeIds,
      page.assets,
      this.selectedAssetIds,
    );
    if (!res.command) return;
    this.history.push(res.command);
    this.sendHistoryOp(res.command);
    this.selectedStrokeIds = new Set(res.duplicatedStrokeIds);
    this.selectedAssetIds = new Set(res.duplicatedAssetIds);
    this.commitPageUpdate((p) => ({
      ...p,
      strokes: res.strokes,
      assets: res.assets,
      updatedAt: Date.now(),
    }));
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderLiveNow();
    this.renderSelectionBar();
    this.renderToolbar();
  }

  private handleRecolorSelection(color: string): void {
    const res = recolorSelectedStrokes(this.getActivePage().strokes, this.selectedStrokeIds, color);
    if (!res.command) return;
    this.history.push(res.command);
    this.sendHistoryOp(res.command);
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
    const page = this.getActivePage();
    const res = deleteSelection(
      page.strokes,
      this.selectedStrokeIds,
      page.assets,
      this.selectedAssetIds,
    );
    if (!res.command) return;
    this.history.push(res.command);
    this.sendHistoryOp(res.command);
    this.selectedStrokeIds.clear();
    this.selectedAssetIds.clear();
    this.commitPageUpdate((p) => ({
      ...p,
      strokes: res.strokes,
      assets: res.assets,
      updatedAt: Date.now(),
    }));
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderLiveNow();
    this.renderSelectionBar();
    this.renderToolbar();
  }

  // ---- Undo / Redo ----

  private handleUndo(): void {
    const page = this.getActivePage();
    const next = this.history.undo(page.strokes, page.assets);
    if (!next) return;
    this.clearSelection();
    this.commitPageUpdate((p) => ({
      ...p,
      strokes: next.strokes,
      assets: next.assets,
      updatedAt: Date.now(),
    }));
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderer.flush();
    this.renderToolbar();
    if (next.command) this.sendHistoryOp(next.command, 'undo');
  }

  private handleRedo(): void {
    const page = this.getActivePage();
    const next = this.history.redo(page.strokes, page.assets);
    if (!next) return;
    this.clearSelection();
    this.commitPageUpdate((p) => ({
      ...p,
      strokes: next.strokes,
      assets: next.assets,
      updatedAt: Date.now(),
    }));
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderer.flush();
    this.renderToolbar();
    if (next.command) this.sendHistoryOp(next.command, 'redo');
  }

  private updatePageStrokesSilent(strokes: Stroke[]): void {
    const activeId = this.getActivePage().id;
    this.notebook = {
      ...this.notebook,
      pages: this.notebook.pages.map((p) => (p.id === activeId ? { ...p, strokes } : p)),
    };
  }

  private updatePageContentSilent(strokes: Stroke[], assets: Asset[]): void {
    const activeId = this.getActivePage().id;
    this.notebook = {
      ...this.notebook,
      pages: this.notebook.pages.map((p) => (p.id === activeId ? { ...p, strokes, assets } : p)),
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

  private sendHistoryOp(
    command: HistoryCommand,
    direction: 'apply' | 'undo' | 'redo' = 'apply',
  ): void {
    this.realtimeBridge.sendHistoryOp(this.getActivePage().id, command, direction);
  }

  private runWithRemoteApply<T>(fn: () => T): T {
    const previous = this.isApplyingRemote;
    this.isApplyingRemote = true;
    try {
      return fn();
    } finally {
      this.isApplyingRemote = previous;
    }
  }

  private applyRemoteSnapshot(remoteNotebook: Notebook): void {
    this.notebook = remoteNotebook;
    this.clearSelection();
    this.history.clear();
    applyThemeVars(this.rootEl, this.notebook.background.theme);
    this.syncCameraForActivePage();
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderer.flush();
    this.renderLiveNow();
    this.renderNavPill();
    this.renderPageEdges();
    this.renderToolbar();
    this.updateZoomLabel();
    if (this.pagesModal.openState) this.pagesModal.render(this.notebook);
    this.callbacks.onNotebookChange(this.notebook);
  }

  private applyRemoteResult(result: {
    notebook: Notebook;
    activePageChanged: boolean;
    backgroundChanged: boolean;
  }): void {
    this.notebook = result.notebook;
    if (result.backgroundChanged) {
      applyThemeVars(this.rootEl, this.notebook.background.theme);
    }
    if (result.activePageChanged) {
      this.clearSelection();
      this.history.clear();
      this.syncCameraForActivePage();
      this.updateZoomLabel();
    }
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderer.flush();
    this.renderLiveNow();
    this.renderNavPill();
    this.renderPageEdges();
    this.renderToolbar();
    if (this.pagesModal.openState) this.pagesModal.render(this.notebook);
    this.callbacks.onNotebookChange(this.notebook);
  }

  private applyPeerCamera(pageId: string, camera: CameraState): void {
    if (!this.notebook.pages.some((p) => p.id === pageId)) return;
    if (pageId !== this.notebook.activePageId) {
      this.notebook = { ...this.notebook, activePageId: pageId };
      this.clearSelection();
      this.history.clear();
    }
    this.camera = { ...camera };
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderer.flush();
    this.renderLiveNow();
    this.updateZoomLabel();
    this.renderNavPill();
    this.renderPageEdges();
  }

  private handleRealtimeStateChange(): void {
    if (this.isDestroyed) return;
    const state = this.realtimeBridge.getConnectionState();
    this.realtimeModal?.updateHostState({
      status: state.status,
      peerConnected: state.peerConnected,
    });
    this.renderNavPill();
  }

  private showRealtimeToast(message: string): void {
    const el = this.realtimeToastEl;
    if (!el || this.isDestroyed) return;
    el.textContent = message;
    el.classList.remove('hidden');
    if (this.realtimeToastTimer !== null) clearTimeout(this.realtimeToastTimer);
    this.realtimeToastTimer = setTimeout(() => {
      this.realtimeToastTimer = null;
      el.classList.add('hidden');
    }, 3500);
  }

  private async handleSaveEphemeral(): Promise<void> {
    if (!this.isEphemeral || !this.onSaveEphemeral) return;
    try {
      await this.onSaveEphemeral(this.notebook);
      this.isEphemeral = false;
      this.renderNavPill();
    } catch (error) {
      this.showRealtimeToast(
        error instanceof Error ? error.message : '保存できませんでした。',
      );
    }
  }

  private setToolMode(mode: ToolMode): void {
    if (this.toolMode !== mode) {
      if (mode !== 'lasso' && mode !== 'image') {
        this.clearSelection();
      } else if (mode === 'image' && this.selectedStrokeIds.size > 0) {
        this.selectedStrokeIds.clear();
        this.renderLiveNow();
        this.renderSelectionBar();
      }
      this.toolMode = mode;
      this.input?.setPanMode(mode === 'hand');
      this.input?.setAllowTouchTool(mode === 'image');
    }
    this.renderToolbar();
  }

  private readonly handleGlobalKeyDown = (e: KeyboardEvent): void => {
    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLElement) {
      const tag = activeEl.tagName.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || activeEl.isContentEditable) {
        return;
      }
    }

    if (e.key === 'Escape') {
      if (this.realtimeModal?.openState) return;
      if (this.pdfModal?.openState) {
        this.pdfModal.close();
        return;
      }
      if (this.pagesModal.openState) {
        this.pagesModal.close();
        return;
      }
      this.clearSelection();
      if (this.activePopover !== 'none') {
        this.closePopover();
      }
      return;
    }

    // モーダル表示中はツール/ページ等のショートカットを無視する（Escape のみ許可）
    if (this.pagesModal.openState || this.pdfModal?.openState || this.realtimeModal?.openState) return;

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

    if ((e.key === 'Delete' || e.key === 'Backspace') && this.hasSelection()) {
      e.preventDefault();
      this.handleDeleteSelection();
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
      else if (key === 'i') this.setToolMode('image');
      else if (key === 'h') this.setToolMode(this.toolMode === 'hand' ? 'pen' : 'hand');
      else if (key === 'r') this.handleResetRotation();
      else if (key === '0') this.handleResetView();
    }
  };

  // ---- ナビヘッダー / ツールバー / ポップオーバーへの委譲 ----

  private renderNavPill(): void {
    this.navHeader.render({
      title: this.notebook.title,
      pageIdx: this.getActivePageIndex(),
      totalPages: this.notebook.pages.length,
      activePopover: this.activePopover,
      stylusOnly: this.stylusOnly,
      realtime: this.realtimeBridge.getHeaderRealtimeState(this.isEphemeral),
    });
  }

  private renderToolbar(): void {
    const activePen = getPenDefinition(this.penId);
    this.toolbar.render({
      dockEdge: this.dockEdge,
      toolMode: this.toolMode,
      penColor: this.penColor,
      activePenLabel: activePen.label,
      activePenIconSvg: activePen.iconSvg,
      stabilizerLabel: getStabilizerBadgeLabel(this.stabilizer.getConfig()),
      canUndo: this.history.canUndo(),
      canRedo: this.history.canRedo(),
      activePopover: this.activePopover,
      theme: this.notebook.background.theme,
    });
  }

  /**
   * ポップオーバー種別を設定する。bg から他へ移る場合はナビヘッダーの
   * 「用紙」ボタン-highlight が残らないよう renderNavPill() を行う。
   */
  private setActivePopover(next: PopoverKind): void {
    const prev = this.activePopover;
    this.activePopover = next;
    if (prev === 'bg' && next !== 'bg') {
      this.renderNavPill();
    }
  }

  private closePopover(): void {
    this.setActivePopover('none');
    this.isAddingCustomPen = false;
    this.renderToolbar();
    this.renderPopover();
  }

  private renderPopover(): void {
    const el = this.popoverEl;
    if (this.activePopover === 'none') {
      el.classList.add('hidden');
      return;
    }

    applyPopoverPosition(el, this.activePopover, this.dockEdge);
    el.classList.remove('hidden');

    if (this.activePopover === 'pen') {
      el.innerHTML = renderPenPopover({
        penId: this.penId,
        penWidth: this.penWidth,
        penColor: this.penColor,
        isAddingCustomPen: this.isAddingCustomPen,
        customPenDraftName: this.customPenDraftName,
        customPenDraftStyle: this.customPenDraftStyle,
        customPenDraftWidth: this.customPenDraftWidth,
        customPenDraftPressure: this.customPenDraftPressure,
        customPenDraftVelocity: this.customPenDraftVelocity,
        customPenDraftSharpness: this.customPenDraftSharpness,
      });
      bindPenPopoverEvents(el, this.getPenPopoverCallbacks());
      return;
    }

    if (this.activePopover === 'stabilizer') {
      el.innerHTML = renderStabilizerPopover({ config: this.stabilizer.getConfig() });
      bindStabilizerPopoverEvents(el, this.getStabilizerPopoverCallbacks());
      return;
    }

    if (this.activePopover === 'eraser') {
      el.innerHTML = renderEraserPopover({ eraserRadius: this.eraserRadius });
      bindEraserPopoverEvents(el, this.getEraserPopoverCallbacks());
      return;
    }

    const activePage = this.getActivePage();
    el.innerHTML = renderBgPopover({
      currentTheme: this.notebook.background.theme,
      currentPattern: this.notebook.background.pattern,
      pagePatternOverride: activePage.backgroundPatternOverride,
      isPaged: this.notebook.mode === 'paged',
      currentSizePreset: activePage.sizePreset,
      activePage,
      cover: this.notebook.cover ?? createDefaultCover(this.notebook.mode),
      strictPalmRejection: this.strictPalmRejection,
      multiFingerTapUndo: this.multiFingerTapUndo,
    });
    bindBgPopoverEvents(el, this.getBgPopoverCallbacks());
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

  private getPenPopoverCallbacks(): PenPopoverCallbacks {
    return {
      onClose: () => this.closePopover(),
      onSelectPen: (penId) => {
        const def = getPenDefinition(penId);
        this.penId = def.id;
        // ペン種ごとに最後に使った太さを復元（勝手に初期値へ戻さない）
        this.penWidth = this.penPrefs.widthsByPenId[def.id] ?? def.defaultWidth;
        this.penOpacity = def.defaultOpacity;
        this.persistCurrentPenPrefs();
        this.setToolMode('pen');
        this.renderPopover();
      },
      onDeleteCustomPen: (penId) => {
        removeCustomPen(penId);
        delete this.penPrefs.widthsByPenId[penId];
        if (this.penId === penId) {
          const fallback = getPenDefinition('fountain');
          this.penId = fallback.id;
          this.penWidth = this.penPrefs.widthsByPenId[fallback.id] ?? fallback.defaultWidth;
          this.penOpacity = fallback.defaultOpacity;
        }
        this.persistCurrentPenPrefs();
        this.renderToolbar();
        this.renderPopover();
      },
      onSelectWidth: (width) => {
        this.penWidth = width;
        this.persistCurrentPenPrefs();
        this.renderPopover();
      },
      onCustomColorChange: (color) => {
        this.penColor = color;
        this.persistCurrentPenPrefs();
        this.setToolMode('pen');
      },
      onToggleAddPen: () => {
        this.isAddingCustomPen = !this.isAddingCustomPen;
        this.renderPopover();
      },
      onCustomPenNameChange: (name) => {
        this.customPenDraftName = name;
      },
      onCustomPenStyleChange: (style) => {
        this.customPenDraftStyle = style;
        this.renderPopover();
      },
      onCustomPenWidthChange: (value) => {
        this.customPenDraftWidth = value;
      },
      onCustomPenPressureChange: (value) => {
        this.customPenDraftPressure = value;
      },
      onCustomPenVelocityChange: (value) => {
        this.customPenDraftVelocity = value;
      },
      onCustomPenSharpnessChange: (value) => {
        this.customPenDraftSharpness = value;
      },
      onSubmitCustomPen: () => {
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
      },
    };
  }

  private getStabilizerPopoverCallbacks(): StabilizerPopoverCallbacks {
    return {
      onClose: () => this.closePopover(),
      onModeChange: (mode) => {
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
      },
      onStrengthChange: (strength) => {
        this.stabilizer.setConfig({ strength });
        saveStabilizerConfig(this.stabilizer.getConfig());
        this.renderToolbar();
      },
    };
  }

  private getEraserPopoverCallbacks(): EraserPopoverCallbacks {
    return {
      onClose: () => this.closePopover(),
      onRadiusChange: (radius) => {
        this.eraserRadius = radius;
        saveEraserRadius(radius);
      },
    };
  }

  private getBgPopoverCallbacks(): BgPopoverCallbacks {
    return {
      onClose: () => this.closePopover(),
      onSetTheme: (theme) => {
        this.notebook = {
          ...this.notebook,
          background: { ...this.notebook.background, theme },
          updatedAt: Date.now(),
        };
        applyThemeVars(this.rootEl, theme);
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
        this.realtimeBridge.sendMetaOp({ background: { ...this.notebook.background } });
      },
      onSetPattern: (pattern) => {
        this.notebook = {
          ...this.notebook,
          background: { ...this.notebook.background, pattern },
          updatedAt: Date.now(),
        };
        this.renderPopover();
        this.renderer.requestStaticRender(
          this.getActivePage(),
          this.notebook.background,
          this.camera,
        );
        this.callbacks.onNotebookChange(this.notebook);
        this.realtimeBridge.sendMetaOp({ background: { ...this.notebook.background } });
      },
      onSetPageSize: (preset) => {
        const active = this.getActivePage();
        const ori = resolvePageOrientation(active);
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
      },
      onSetPageOrientation: (nextOri) => {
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
      },
      onSetPagePatternOverride: (override) => {
        const pageId = this.getActivePage().id;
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
        this.realtimeBridge.sendMetaOp({
          pagePatternOverride: { pageId, pattern: override ?? null },
        });
      },
      onToggleCover: () => {
        const current = this.notebook.cover ?? createDefaultCover(this.notebook.mode);
        this.notebook = {
          ...this.notebook,
          cover: { ...current, enabled: !current.enabled },
          updatedAt: Date.now(),
        };
        this.renderPopover();
        this.callbacks.onNotebookChange(this.notebook);
      },
      onCoverColorChange: (color) => {
        const current = this.notebook.cover ?? createDefaultCover(this.notebook.mode);
        this.notebook = {
          ...this.notebook,
          // カスタム表紙画像がある場合はクリアして新カラーを反映する（home.ts と同挙動）
          cover: { ...current, enabled: true, color, imageDataUrl: undefined },
          updatedAt: Date.now(),
        };
        this.renderPopover();
        this.callbacks.onNotebookChange(this.notebook);
      },
      onCoverPatternChange: (pattern) => {
        const current = this.notebook.cover ?? createDefaultCover(this.notebook.mode);
        this.notebook = {
          ...this.notebook,
          // カスタム表紙画像がある場合はクリアして新柄を反映する（home.ts と同挙動）
          cover: { ...current, enabled: true, pattern, imageDataUrl: undefined },
          updatedAt: Date.now(),
        };
        this.renderPopover();
        this.callbacks.onNotebookChange(this.notebook);
      },
      onToggleStrictPalm: () => {
        this.strictPalmRejection = !this.strictPalmRejection;
        this.input?.setStrictPalmRejection(this.strictPalmRejection);
        saveStrictPalm(this.strictPalmRejection);
        this.renderPopover();
      },
      onToggleMultiTap: () => {
        this.multiFingerTapUndo = !this.multiFingerTapUndo;
        this.input?.setMultiFingerTapUndo(this.multiFingerTapUndo);
        saveMultiTap(this.multiFingerTapUndo);
        this.renderPopover();
      },
    };
  }

  private renderSelectionBar(): void {
    const el = this.selectionBarEl;
    if (!this.hasSelection() || this.lassoInteraction === 'moving' || this.lassoInteraction === 'scaling') {
      el.classList.add('hidden');
      return;
    }

    const bounds = this.getCurrentSelectionBounds();
    if (!bounds) {
      el.classList.add('hidden');
      return;
    }

    const topCenter = worldToScreen(this.camera, (bounds.minX + bounds.maxX) * 0.5, bounds.minY);
    const bottomCenter = worldToScreen(this.camera, (bounds.minX + bounds.maxX) * 0.5, bounds.maxY);
    const rect = this.stageEl.getBoundingClientRect();
    const clampedX = Math.min(Math.max(120, topCenter.x), Math.max(120, rect.width - 120));
    // 上側に余裕があれば選択枠の上、画面上端に近ければ選択枠の下に表示して対象に被らないようにする
    const aboveY = topCenter.y - 52;
    const preferredY = aboveY >= 72 ? aboveY : bottomCenter.y + 18;
    const clampedY = Math.min(Math.max(72, preferredY), Math.max(72, rect.height - 64));

    el.style.left = `${clampedX}px`;
    el.style.top = `${clampedY}px`;
    el.style.transform = 'translateX(-50%)';
    el.classList.remove('hidden');

    const hasStrokes = this.selectedStrokeIds.size > 0;
    const theme = this.notebook.background.theme;
    const colorSection = hasStrokes
      ? `
        <div class="w-px h-4" style="background-color: var(--cn-border);"></div>
        <div class="flex items-center gap-1 px-0.5">
          ${PEN_COLORS.map((c) => {
            const displayColor = sanitizeCssColor(resolveInkColor(c.value, theme));
            return `
              <button
                type="button"
                data-sel-color="${escapeHtml(c.value)}"
                title="選択を${escapeHtml(c.label)}に変更"
                aria-label="選択を${escapeHtml(c.label)}に変更"
                class="cn-btn w-5 h-5 rounded-full hover:scale-110"
                style="background-color: ${escapeHtml(displayColor)}; border: 1.5px solid var(--cn-border);"
              ></button>
            `;
          }).join('')}
        </div>
      `
      : '';

    el.innerHTML = `
      <button
        type="button"
        data-sel-duplicate
        class="cn-btn px-2.5 py-1 rounded-lg text-xs font-medium hover:opacity-80"
        style="color: var(--cn-text);"
      >複製</button>
      ${colorSection}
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

  private updateZoomLabel(): void {
    this.navHeader?.updateZoomLabel(this.camera);
  }

  private updateSaveLabel(): void {
    this.navHeader?.updateSaveLabel(this.saveStatus, this.importStatusText);
  }

  // ---- 画像・複数ページPDF読み込み＆ベクターPDF書き出し ----

  private async handleImportFile(file: File): Promise<void> {
    if (this.isDestroyed) return;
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
            if (this.isDestroyed) return;
            this.importStatusText = `PDFページ展開中 (${curr}/${total})`;
            this.updateSaveLabel();
          },
        });
        if (this.isDestroyed) return;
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
          this.notebook = {
            ...this.notebook,
            pages: normalized,
            activePageId: importedPages[0].id,
            updatedAt: Date.now(),
          };
          this.afterActivePageChanged();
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
        anchorY = (page.height ?? 1000) * 0.35;
        maxWidth = page.width - 48;
      } else {
        const center = screenToWorld(this.camera, rect.width * 0.5, rect.height * 0.35);
        anchorX = center.x;
        anchorY = center.y;
      }

      const rawAssets = await importMediaFile(file, {
        anchorX,
        anchorY,
        maxWidth,
        onProgress: (curr, total) => {
          if (this.isDestroyed) return;
          this.importStatusText = `PDF展開中 (${curr}/${total})`;
          this.updateSaveLabel();
        },
      });
      if (this.isDestroyed) return;

      // ページ型ノートで読み込んだ画像は用紙の内側（余白24px）に収まるよう位置を補正する
      const assets =
        isPaged && page.width && page.height
          ? rawAssets.map((a) => {
              if (a.kind !== 'image') return a;
              const pad = 24;
              const maxX = Math.max(pad, page.width! - a.width - pad);
              const maxY = Math.max(pad, page.height! - a.height - pad);
              return {
                ...a,
                x: Math.round(Math.max(pad, Math.min(a.x, maxX))),
                y: Math.round(Math.max(pad, Math.min(a.y, maxY))),
              };
            })
          : rawAssets;

      const prevAssetCount = this.getActivePage().assets.length;
      if (assets.length > 0) {
        this.history.push({
          type: 'replace',
          removed: [],
          added: [],
          addedIndices: [],
          removedAssets: [],
          addedAssets: assets,
          addedAssetIndices: assets.map((_, idx) => prevAssetCount + idx),
        });
      }
      this.commitPageUpdate((p) => ({
        ...p,
        assets: [...p.assets, ...assets],
        updatedAt: Date.now(),
      }));
      this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
      this.renderer.flush();

      // 画像読み込み直後は画像編集モードへ切り替えて選択状態にし、指・ペン・マウスですぐ移動・拡縮できるようにする
      const importedImages = assets.filter((a) => a.kind === 'image');
      if (importedImages.length > 0) {
        this.setToolMode('image');
        this.selectedStrokeIds.clear();
        this.selectedAssetIds = new Set(importedImages.map((a) => a.id));
        this.renderLiveNow();
        this.renderSelectionBar();
      } else {
        this.renderToolbar();
      }
    } catch (err) {
      if (this.isDestroyed) return;
      console.error('[CanvasNote] Import failed:', err);
      alert(err instanceof Error ? err.message : 'ファイルの読み込みに失敗しました');
    } finally {
      if (!this.isDestroyed) {
        this.importStatusText = '';
        this.updateSaveLabel();
      }
    }
  }

  private openPdfExportModal(options?: {
    selectedPageIds?: string[];
    scope?: PdfPageScope;
    mode?: ImageExportMode;
    format?: ExportFormat;
  }): void {
    this.pdfModal.open({
      notebookTitle: this.notebook.title,
      totalPages: this.notebook.pages.length,
      selectedPageIds: options?.selectedPageIds,
      scope: options?.scope ?? (this.notebook.pages.length > 1 ? 'all' : 'current'),
      mode: options?.mode,
      format: options?.format,
    });
  }

  private async handleRunExport(
    format: ExportFormat,
    mode: ImageExportMode,
    scope: PdfPageScope,
    pageIds?: string[],
  ): Promise<void> {
    if (this.pdfModal.exportingState) return;
    this.pdfModal.setExporting(true);
    try {
      const scopedPageIds = scope === 'selected' ? pageIds : undefined;
      if (format === 'pdf') {
        await exportAndSaveVectorPdf(this.notebook, {
          mode: mode === 'as-is' ? 'as-is' : 'print-white',
          scope,
          pageIds: scopedPageIds,
          margin: 40,
        });
      } else {
        await exportAndSaveImages(this.notebook, {
          format,
          mode,
          scope,
          pageIds: scopedPageIds,
          margin: 40,
        });
      }
      if (this.isDestroyed) return;
      this.pdfModal.setSelectedPageIds([]);
      this.pdfModal.close();
    } catch (err) {
      if (this.isDestroyed) return;
      console.error('[CanvasNote] Export failed:', err);
      alert(format === 'pdf' ? 'PDF書き出しに失敗しました' : '画像書き出しに失敗しました');
    } finally {
      if (!this.isDestroyed) {
        this.pdfModal.setExporting(false);
      }
    }
  }

  private handleResetRotation(): void {
    if ((this.camera.rotation ?? 0) === 0) return;
    const rect = this.stageEl.getBoundingClientRect();
    this.camera = resetRotationAtCenter(this.camera, rect.width, rect.height);
    this.updateZoomLabel();
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderSelectionBar();
    this.commitPageUpdate((p) => ({ ...p, camera: { ...this.camera } }));
    this.realtimeBridge.sendCameraThrottled(this.getActivePage().id, this.camera);
  }

  private handleResetView(): void {
    const rect = this.stageEl.getBoundingClientRect();
    this.camera = createCenteredCamera(this.getActivePage(), rect.width, rect.height);
    this.updateZoomLabel();
    this.renderer.requestStaticRender(this.getActivePage(), this.notebook.background, this.camera);
    this.renderSelectionBar();
    this.commitPageUpdate((p) => ({ ...p, camera: { ...this.camera } }));
    this.realtimeBridge.sendCameraThrottled(this.getActivePage().id, this.camera);
  }
}
