import { getPenDefinition, type StrokeRenderOptions } from '../pens/registry';
import {
  DEFAULT_GRID_SIZE,
  resolvePageBackground,
  type Asset,
  type BBox,
  type BackgroundSettings,
  type BackgroundTheme,
  type CameraState,
  type Page,
  type Stroke,
} from '../types/note';
import { getThemeTokens } from '../ui/theme';
import { bboxIntersects, getViewportWorldBounds, type Point2D } from './camera';

export interface RenderStats {
  totalStrokes: number;
  renderedStrokes: number;
  culledStrokes: number;
}

/** ライブ層に重ねて描く編集用オーバーレイ（消しゴム円・投げ縄パス・選択枠＆拡縮ハンドル） */
export interface LiveOverlay {
  eraserCursor?: { x: number; y: number; radius: number } | null;
  lassoPath?: Point2D[] | null;
  selectionBounds?: BBox | null;
}

/** 1フレーム内に連続確定した画を差分追記で処理する上限本数（大量ペースト時はカリング付き全描画へ委ねる） */
const MAX_INCREMENTAL_APPEND_BATCH = 16;
/** 画像キャッシュの上限（超過時は最古エントリから追い出す） */
const MAX_IMAGE_CACHE_SIZE = 120;
/** 低ズーム時の用紙シャドウぼかし上限（px相当、描画コストの暴走防止） */
const MAX_PAPER_SHADOW_BLUR = 48;

/**
 * 2枚Canvas分離型描画エンジン（回転・パン・ズーム完全対応）
 * - staticCanvas: 背景パターン・配置アセット・確定済みストローク（BBoxカリング付き）
 * - liveCanvas: 現在描画中の1ストロークのみを高頻度更新（desynchronized 低遅延ヒント付き）
 */
export class CanvasRenderer {
  private readonly staticCanvas: HTMLCanvasElement;
  private readonly liveCanvas: HTMLCanvasElement;
  private readonly staticCtx: CanvasRenderingContext2D;
  private readonly liveCtx: CanvasRenderingContext2D;

  private width = 0;
  private height = 0;
  private dpr = 1;

  private staticDirty = false;
  private liveDirty = false;
  private rafId: number | null = null;

  private pendingPage: Page | null = null;
  private pendingBackground: BackgroundSettings | null = null;
  private pendingCamera: CameraState | null = null;
  private lastStaticCamera: CameraState | null = null;
  // 連続画追加時の自動差分追記判定用スナップショット
  private lastStaticPageId: string | null = null;
  private lastStaticBgKey: string | null = null;
  private lastStaticStrokeCount = 0;
  private lastStaticLastStrokeId: string | null = null;
  private lastStaticAssetSignature: string | null = null;
  private pendingLiveStroke: Stroke | null = null;
  private pendingOverlay: LiveOverlay | null = null;

  private destroyed = false;
  private readonly imageCache = new Map<string, { img: HTMLImageElement; src: string }>();
  public lastStats: RenderStats = { totalStrokes: 0, renderedStrokes: 0, culledStrokes: 0 };

  constructor(staticCanvas: HTMLCanvasElement, liveCanvas: HTMLCanvasElement) {
    this.staticCanvas = staticCanvas;
    this.liveCanvas = liveCanvas;

    const sCtx = staticCanvas.getContext('2d', { alpha: false });
    // Android Chromium 系ブラウザでは透過 Canvas（alpha: true）に desynchronized: true を併用すると
    // 前面が不透明な白になり背面の staticCanvas を覆い隠す既知不具合があるため指定しない
    const lCtx = liveCanvas.getContext('2d', { alpha: true });
    if (!sCtx || !lCtx) {
      throw new Error('Failed to initialize 2D canvas contexts');
    }
    this.staticCtx = sCtx;
    this.liveCtx = lCtx;
    this.staticCanvas.style.transformOrigin = '0 0';
  }

  /** Canvas の物理解像度を画面サイズ・DPR に合わせて更新する */
  public resize(width: number, height: number, dpr = window.devicePixelRatio || 1): void {
    const safeWidth = Math.max(1, Math.floor(width));
    const safeHeight = Math.max(1, Math.floor(height));
    const safeDpr = Math.min(3, Math.max(1, dpr));

    if (this.width === safeWidth && this.height === safeHeight && this.dpr === safeDpr) {
      return;
    }

    this.width = safeWidth;
    this.height = safeHeight;
    this.dpr = safeDpr;

    for (const canvas of [this.staticCanvas, this.liveCanvas]) {
      canvas.width = Math.round(safeWidth * safeDpr);
      canvas.height = Math.round(safeHeight * safeDpr);
      canvas.style.width = `${safeWidth}px`;
      canvas.style.height = `${safeHeight}px`;
    }

    this.invalidateStaticSnapshot();
    this.staticDirty = true;
    this.liveDirty = true;
    this.ensureFrameScheduled();
  }

  /**
   * パン・ピンチズーム・回転中の 120fps GPU プレビュー変換。
   * 最後の確定描画カメラ（lastStaticCamera）からの相対アフィン行列を staticCanvas の CSS transform に適用し、
   * 毎フレームの全ストローク再描画をスキップする。
   * 画面端が大きく露出するかズーム比が2倍超になった場合は false を返し、高精細再描画を促す。
   */
  public applyInteractiveCamera(nextCamera: CameraState): boolean {
    const base = this.lastStaticCamera;
    if (!base || this.width <= 0 || this.height <= 0) {
      return false;
    }

    const scale = nextCamera.zoom / Math.max(0.001, base.zoom);
    if (scale < 0.55 || scale > 1.85) {
      return false;
    }

    const dTheta = (nextCamera.rotation ?? 0) - (base.rotation ?? 0);
    const cos = Math.cos(dTheta);
    const sin = Math.sin(dTheta);

    const a = scale * cos;
    const b = scale * sin;
    const c = -scale * sin;
    const d = scale * cos;
    const e = nextCamera.x - (a * base.x + c * base.y);
    const f = nextCamera.y - (b * base.x + d * base.y);

    // 大きくパンしてキャンバス外が露出しすぎる前に再描画へ切り替える
    const maxShift = Math.min(this.width, this.height) * 0.35;
    const centerX = this.width * 0.5;
    const centerY = this.height * 0.5;
    const movedCenterX = a * centerX + c * centerY + e;
    const movedCenterY = b * centerX + d * centerY + f;
    if (Math.hypot(movedCenterX - centerX, movedCenterY - centerY) > maxShift) {
      return false;
    }

    this.staticCanvas.style.willChange = 'transform';
    this.staticCanvas.style.transform = `matrix(${a.toFixed(5)}, ${b.toFixed(5)}, ${c.toFixed(5)}, ${d.toFixed(5)}, ${e.toFixed(2)}, ${f.toFixed(2)})`;
    return true;
  }

  /** インタラクティブ変換を解除して通常のベクター表示へ戻す */
  public clearInteractiveTransform(): void {
    if (this.staticCanvas.style.transform) {
      this.staticCanvas.style.transform = '';
      this.staticCanvas.style.willChange = '';
    }
  }

  /** 確定層（背景・アセット・確定済みストローク）の再描画を予約する */
  public requestStaticRender(
    page: Page,
    background: BackgroundSettings,
    camera: CameraState,
  ): void {
    this.pendingPage = page;
    this.pendingBackground = background;
    this.pendingCamera = camera;
    this.staticDirty = true;
    this.ensureFrameScheduled();
  }

  /** ライブ層（現在描画中の1ストローク＋編集オーバーレイ）の再描画を予約する */
  public requestLiveRender(
    activeStroke: Stroke | null,
    background: BackgroundSettings,
    camera: CameraState,
    overlay: LiveOverlay | null = null,
  ): void {
    this.pendingLiveStroke = activeStroke;
    this.pendingOverlay = overlay;
    this.pendingBackground = background;
    this.pendingCamera = camera;
    this.liveDirty = true;
    this.ensureFrameScheduled();
  }

  /** 即時フラッシュ（初期化直後やサイズ変更時向け） */
  public flush(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.renderFrame();
  }

  public destroy(): void {
    this.destroyed = true;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.imageCache.clear();
  }

  private ensureFrameScheduled(): void {
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.renderFrame();
    });
  }

  private renderFrame(): void {
    if (this.width <= 0 || this.height <= 0) return;

    if (this.staticDirty && this.pendingPage && this.pendingBackground && this.pendingCamera) {
      this.staticDirty = false;
      const hadInteractiveTransform = Boolean(this.staticCanvas.style.transform);
      this.clearInteractiveTransform();
      const appended =
        !hadInteractiveTransform &&
        this.tryIncrementalStrokeAppend(
          this.pendingPage,
          this.pendingBackground,
          this.pendingCamera,
        );
      if (!appended) {
        this.drawStaticLayer(this.pendingPage, this.pendingBackground, this.pendingCamera);
      }
      this.recordStaticSnapshot(this.pendingPage, this.pendingBackground, this.pendingCamera);
    }

    if (this.liveDirty && this.pendingBackground && this.pendingCamera) {
      this.liveDirty = false;
      this.drawLiveLayer(
        this.pendingLiveStroke,
        this.pendingOverlay,
        this.pendingBackground.theme,
        this.pendingCamera,
      );
    }
  }

  private invalidateStaticSnapshot(): void {
    this.lastStaticPageId = null;
    this.lastStaticBgKey = null;
    this.lastStaticStrokeCount = 0;
    this.lastStaticLastStrokeId = null;
    this.lastStaticAssetSignature = null;
  }

  /** 配置アセットの軽量署名（移動・リサイズ・入替で変化する） */
  private makeAssetSignature(page: Page): string {
    return page.assets
      .map((a) => `${a.id}:${a.x}:${a.y}:${a.width}:${a.height}:${a.blobKey ?? ''}:${a.dataUrl?.length ?? 0}`)
      .join('|');
  }

  private makeBackgroundKey(page: Page, background: BackgroundSettings): string {
    const eff = resolvePageBackground(background, page);
    return `${eff.theme}|${eff.pattern}|${eff.gridSize}|${page.sizePreset}|${page.width ?? 0}x${page.height ?? 0}`;
  }

  private recordStaticSnapshot(
    page: Page,
    background: BackgroundSettings,
    camera: CameraState,
  ): void {
    this.lastStaticCamera = { ...camera };
    this.lastStaticPageId = page.id;
    this.lastStaticBgKey = this.makeBackgroundKey(page, background);
    this.lastStaticStrokeCount = page.strokes.length;
    this.lastStaticLastStrokeId =
      page.strokes.length > 0 ? page.strokes[page.strokes.length - 1].id : null;
    this.lastStaticAssetSignature = this.makeAssetSignature(page);
  }

  /**
   * 前回描画状態から末尾に1〜複数ストロークが追加された場合は、
   * 背景・過去ストロークの全再描画をスキップして新規追加分のみ staticCanvas へ直接追記する。
   * 超速で点画や短い画を1フレーム内に2画以上連続確定しても全画面再描画に落ちない。
   */
  private tryIncrementalStrokeAppend(
    page: Page,
    background: BackgroundSettings,
    camera: CameraState,
  ): boolean {
    if (!this.lastStaticCamera || this.lastStaticPageId !== page.id) return false;
    // 件数だけでなく位置・サイズ・内容が変わったアセットも差分追記を無効化する
    if (this.lastStaticAssetSignature !== this.makeAssetSignature(page)) return false;

    const addedCount = page.strokes.length - this.lastStaticStrokeCount;
    if (addedCount <= 0 || addedCount > MAX_INCREMENTAL_APPEND_BATCH) return false;

    if (this.lastStaticStrokeCount > 0) {
      const prevTail = page.strokes[this.lastStaticStrokeCount - 1];
      if (!prevTail || prevTail.id !== this.lastStaticLastStrokeId) return false;
    }

    const bgKey = this.makeBackgroundKey(page, background);
    if (bgKey !== this.lastStaticBgKey) return false;

    const base = this.lastStaticCamera;
    const sameCamera =
      Math.abs(base.x - camera.x) < 1e-3 &&
      Math.abs(base.y - camera.y) < 1e-3 &&
      Math.abs(base.zoom - camera.zoom) < 1e-4 &&
      Math.abs((base.rotation ?? 0) - (camera.rotation ?? 0)) < 1e-4;
    if (!sameCamera) return false;

    const effectiveBackground = resolvePageBackground(background, page);
    const isPaged = page.sizePreset !== 'infinite' && Boolean(page.width && page.height);
    const ctx = this.staticCtx;

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.applyCameraTransform(ctx, camera);
    if (isPaged && page.width && page.height) {
      ctx.beginPath();
      ctx.rect(0, 0, page.width, page.height);
      ctx.clip();
    }
    for (let i = this.lastStaticStrokeCount; i < page.strokes.length; i++) {
      const newStroke = page.strokes[i];
      if (newStroke) {
        drawStroke(ctx, newStroke, effectiveBackground.theme, { isLive: false });
      }
    }
    ctx.restore();

    this.lastStats = {
      totalStrokes: page.strokes.length,
      renderedStrokes: this.lastStats.renderedStrokes + addedCount,
      culledStrokes: this.lastStats.culledStrokes,
    };
    return true;
  }

  private applyCameraTransform(ctx: CanvasRenderingContext2D, camera: CameraState): void {
    ctx.translate(camera.x, camera.y);
    const rot = camera.rotation ?? 0;
    if (rot !== 0) {
      ctx.rotate(rot);
    }
    ctx.scale(camera.zoom, camera.zoom);
  }

  private drawStaticLayer(
    page: Page,
    background: BackgroundSettings,
    camera: CameraState,
  ): void {
    const ctx = this.staticCtx;
    const effectiveBackground = resolvePageBackground(background, page);
    const tokens = getThemeTokens(effectiveBackground.theme);
    const isPaged = page.sizePreset !== 'infinite' && Boolean(page.width && page.height);

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    // 1. ベース背景塗りつぶし
    ctx.fillStyle = isPaged ? tokens.outerBg : tokens.canvasBg;
    ctx.fillRect(0, 0, this.width, this.height);

    // 2. ワールド座標空間へ変換して背景パターン・用紙・アセット・ストロークを一体描画
    const viewBounds = getViewportWorldBounds(camera, this.width, this.height, 48);

    ctx.save();
    this.applyCameraTransform(ctx, camera);

    if (isPaged && page.width && page.height) {
      // ページ型用紙のシャドウと背景
      ctx.save();
      ctx.shadowColor = tokens.isDark ? 'rgba(0, 0, 0, 0.55)' : 'rgba(15, 23, 42, 0.14)';
      // 低ズームで 24/zoom が暴走して描画コストが爆発しないよう上限でクランプする
      const safeZoom = Number.isFinite(camera.zoom) && camera.zoom > 0 ? camera.zoom : 1e-4;
      ctx.shadowBlur = Math.min(24 / safeZoom, MAX_PAPER_SHADOW_BLUR);
      ctx.shadowOffsetY = Math.min(8 / safeZoom, MAX_PAPER_SHADOW_BLUR);
      ctx.fillStyle = tokens.canvasBg;
      ctx.fillRect(0, 0, page.width, page.height);
      ctx.restore();

      ctx.strokeStyle = tokens.pageBorder;
      ctx.lineWidth = 1 / camera.zoom;
      ctx.strokeRect(0, 0, page.width, page.height);

      // 用紙内にクリップ
      ctx.beginPath();
      ctx.rect(0, 0, page.width, page.height);
      ctx.clip();

      drawWorldPattern(
        ctx,
        effectiveBackground,
        camera.zoom,
        { minX: 0, minY: 0, maxX: page.width, maxY: page.height },
      );
    } else {
      drawWorldPattern(ctx, effectiveBackground, camera.zoom, viewBounds);
    }

    // 配置アセット描画
    for (const asset of page.assets) {
      const assetBBox = {
        minX: asset.x,
        minY: asset.y,
        maxX: asset.x + asset.width,
        maxY: asset.y + asset.height,
      };
      if (bboxIntersects(assetBBox, viewBounds)) {
        this.drawAsset(ctx, asset);
      }
    }

    // 確定済みストローク（BBoxカリング）
    let rendered = 0;
    const total = page.strokes.length;
    for (let i = 0; i < total; i++) {
      const stroke = page.strokes[i];
      if (!bboxIntersects(stroke.bbox, viewBounds)) {
        continue;
      }
      drawStroke(ctx, stroke, effectiveBackground.theme, { isLive: false });
      rendered++;
    }

    this.lastStats = {
      totalStrokes: total,
      renderedStrokes: rendered,
      culledStrokes: total - rendered,
    };

    ctx.restore();
    ctx.restore();
  }

  private drawLiveLayer(
    activeStroke: Stroke | null,
    overlay: LiveOverlay | null,
    theme: BackgroundTheme,
    camera: CameraState,
  ): void {
    const ctx = this.liveCtx;
    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    const hasStroke = Boolean(activeStroke && activeStroke.points.length > 0);
    const hasOverlay = Boolean(
      overlay && (overlay.eraserCursor || (overlay.lassoPath && overlay.lassoPath.length > 1) || overlay.selectionBounds),
    );

    if (hasStroke || hasOverlay) {
      this.applyCameraTransform(ctx, camera);

      if (activeStroke && activeStroke.points.length > 0) {
        drawStroke(ctx, activeStroke, theme, { isLive: true });
      }

      if (overlay) {
        this.drawOverlay(ctx, overlay, theme, camera.zoom);
      }
    }

    ctx.restore();
  }

  private drawOverlay(
    ctx: CanvasRenderingContext2D,
    overlay: LiveOverlay,
    theme: BackgroundTheme,
    zoom: number,
  ): void {
    const tokens = getThemeTokens(theme);
    const invZoom = 1 / Math.max(0.05, zoom);

    // 1. 投げ縄パス描画
    if (overlay.lassoPath && overlay.lassoPath.length > 1) {
      ctx.save();
      ctx.strokeStyle = tokens.accent;
      ctx.fillStyle = tokens.isDark ? 'rgba(96, 165, 250, 0.12)' : 'rgba(37, 99, 235, 0.08)';
      ctx.lineWidth = 1.6 * invZoom;
      ctx.setLineDash([6 * invZoom, 5 * invZoom]);
      ctx.beginPath();
      ctx.moveTo(overlay.lassoPath[0].x, overlay.lassoPath[0].y);
      for (let i = 1; i < overlay.lassoPath.length; i++) {
        ctx.lineTo(overlay.lassoPath[i].x, overlay.lassoPath[i].y);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // 2. 選択枠＆右下拡縮ハンドル描画
    if (overlay.selectionBounds) {
      const b = overlay.selectionBounds;
      const pad = 8 * invZoom;
      const x = b.minX - pad;
      const y = b.minY - pad;
      const w = b.maxX - b.minX + pad * 2;
      const h = b.maxY - b.minY + pad * 2;

      ctx.save();
      ctx.strokeStyle = tokens.accent;
      ctx.fillStyle = tokens.isDark ? 'rgba(96, 165, 250, 0.08)' : 'rgba(37, 99, 235, 0.05)';
      ctx.lineWidth = 1.5 * invZoom;
      ctx.setLineDash([6 * invZoom, 4 * invZoom]);
      ctx.fillRect(x, y, w, h);
      ctx.strokeRect(x, y, w, h);

      // 右下の拡縮ハンドル（丸いノブ）
      ctx.setLineDash([]);
      const handleR = 7 * invZoom;
      const hx = x + w;
      const hy = y + h;
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = tokens.accent;
      ctx.lineWidth = 2.2 * invZoom;
      ctx.beginPath();
      ctx.arc(hx, hy, handleR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // 3. ピクセル消しゴムカーソル円
    if (overlay.eraserCursor) {
      const c = overlay.eraserCursor;
      ctx.save();
      ctx.strokeStyle = tokens.isDark ? 'rgba(241, 245, 249, 0.85)' : 'rgba(15, 23, 42, 0.7)';
      ctx.fillStyle = tokens.isDark ? 'rgba(241, 245, 249, 0.12)' : 'rgba(15, 23, 42, 0.08)';
      ctx.lineWidth = 1.5 * invZoom;
      ctx.beginPath();
      ctx.arc(c.x, c.y, c.radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }

  private drawAsset(ctx: CanvasRenderingContext2D, asset: Asset): void {
    if (!asset.dataUrl) return;
    let entry = this.imageCache.get(asset.id);
    // 同一IDでも dataUrl が変わったらキャッシュを張り替える
    if (entry && entry.src !== asset.dataUrl) {
      this.imageCache.delete(asset.id);
      entry = undefined;
    }
    if (!entry) {
      const img = new Image();
      const src = asset.dataUrl;
      img.onload = () => {
        if (this.destroyed) return;
        this.invalidateStaticSnapshot();
        this.staticDirty = true;
        this.ensureFrameScheduled();
      };
      img.onerror = () => {
        if (this.destroyed) return;
        // 失敗エントリが残り続けると二度と読み直されないため取り除く
        const current = this.imageCache.get(asset.id);
        if (current && current.img === img) {
          this.imageCache.delete(asset.id);
        }
      };
      img.src = src;
      // 上限超過時は最古エントリを追い出す（Mapは挿入順を保持する）
      if (this.imageCache.size >= MAX_IMAGE_CACHE_SIZE) {
        const oldest = this.imageCache.keys().next().value;
        if (oldest !== undefined) this.imageCache.delete(oldest);
      }
      entry = { img, src };
      this.imageCache.set(asset.id, entry);
    }
    const img = entry.img;
    if (img.complete && img.naturalWidth > 0) {
      ctx.drawImage(img, asset.x, asset.y, asset.width, asset.height);
    }
  }
}

/**
 * 1本のストロークを PEN_REGISTRY 経由で描画する。
 * ダークモード時は黒系インクを自動で白系に反転して描画する。
 */
export function drawStroke(
  ctx: CanvasRenderingContext2D,
  stroke: Stroke,
  theme: BackgroundTheme,
  options?: StrokeRenderOptions,
): void {
  if (stroke.points.length === 0) return;
  const def = getPenDefinition(stroke.penId, stroke.penProfile);
  def.render(ctx, stroke, theme, options);
}

/** ワールド座標空間で背景パターン（方眼・ドット・罫線）を描画する（画面描画・画像書き出し共通） */
export function drawWorldPattern(
  ctx: CanvasRenderingContext2D,
  background: BackgroundSettings,
  zoom: number,
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
): void {
  if (background.pattern === 'blank') return;

  const tokens = getThemeTokens(background.theme);
  const baseGrid = Math.max(8, background.gridSize || DEFAULT_GRID_SIZE);

  // ズームアウト時に格子が細かくなりすぎないようステップ倍率を自動調整（LOD）
  let stepMultiplier = 1;
  while (baseGrid * stepMultiplier * zoom < 10) {
    stepMultiplier *= 2;
  }
  const worldStep = baseGrid * stepMultiplier;
  const screenStep = worldStep * zoom;

  const startX = Math.floor(bounds.minX / worldStep) * worldStep;
  const startY = Math.floor(bounds.minY / worldStep) * worldStep;
  const endX = bounds.maxX + worldStep;
  const endY = bounds.maxY + worldStep;

  if (background.pattern === 'dot') {
    const screenRadius = Math.min(2.2, Math.max(0.9, 1.35 * Math.sqrt(zoom)));
    const worldRadius = screenRadius / zoom;
    ctx.fillStyle = tokens.patternDot;
    ctx.beginPath();
    for (let wx = startX; wx <= endX; wx += worldStep) {
      for (let wy = startY; wy <= endY; wy += worldStep) {
        ctx.moveTo(wx + worldRadius, wy);
        ctx.arc(wx, wy, worldRadius, 0, Math.PI * 2);
      }
    }
    ctx.fill();
    return;
  }

  const lineWidth = (screenStep < 20 ? 0.75 : 1) / zoom;

  if (background.pattern === 'ruled') {
    ctx.strokeStyle = tokens.patternLine;
    ctx.lineWidth = lineWidth;
    ctx.beginPath();
    for (let wy = startY; wy <= endY; wy += worldStep) {
      ctx.moveTo(bounds.minX, wy);
      ctx.lineTo(bounds.maxX, wy);
    }
    ctx.stroke();
    return;
  }

  // grid（方眼：通常線と5マス強調線を分けて描く）
  const majorEvery = 5;
  const minorPath = new Path2D();
  const majorPath = new Path2D();

  for (let wx = startX; wx <= endX; wx += worldStep) {
    const idx = Math.round(wx / worldStep);
    const target = idx % majorEvery === 0 ? majorPath : minorPath;
    target.moveTo(wx, bounds.minY);
    target.lineTo(wx, bounds.maxY);
  }

  for (let wy = startY; wy <= endY; wy += worldStep) {
    const idx = Math.round(wy / worldStep);
    const target = idx % majorEvery === 0 ? majorPath : minorPath;
    target.moveTo(bounds.minX, wy);
    target.lineTo(bounds.maxX, wy);
  }

  ctx.lineWidth = lineWidth;
  ctx.strokeStyle = tokens.patternLine;
  ctx.stroke(minorPath);

  ctx.strokeStyle = tokens.patternMajorLine;
  ctx.stroke(majorPath);
}
