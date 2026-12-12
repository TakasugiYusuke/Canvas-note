import { getPenDefinition } from '../pens/registry';
import type {
  Asset,
  BackgroundSettings,
  BackgroundTheme,
  CameraState,
  Page,
  Stroke,
} from '../types/note';
import { getThemeTokens } from '../ui/theme';
import { bboxIntersects, getViewportWorldBounds } from './camera';

export interface RenderStats {
  totalStrokes: number;
  renderedStrokes: number;
  culledStrokes: number;
}

/**
 * 2枚Canvas分離型描画エンジン（回転・パン・ズーム完全対応）
 * - staticCanvas: 背景パターン・配置アセット・確定済みストローク（BBoxカリング付き）
 * - liveCanvas: 現在描画中の1ストロークのみを高頻度更新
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
  private pendingLiveStroke: Stroke | null = null;

  private readonly imageCache = new Map<string, HTMLImageElement>();
  public lastStats: RenderStats = { totalStrokes: 0, renderedStrokes: 0, culledStrokes: 0 };

  constructor(staticCanvas: HTMLCanvasElement, liveCanvas: HTMLCanvasElement) {
    this.staticCanvas = staticCanvas;
    this.liveCanvas = liveCanvas;

    const sCtx = staticCanvas.getContext('2d', { alpha: false });
    const lCtx = liveCanvas.getContext('2d', { alpha: true });
    if (!sCtx || !lCtx) {
      throw new Error('Failed to initialize 2D canvas contexts');
    }
    this.staticCtx = sCtx;
    this.liveCtx = lCtx;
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

    this.staticDirty = true;
    this.liveDirty = true;
    this.ensureFrameScheduled();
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

  /** ライブ層（現在描画中の1ストロークのみ）の再描画を予約する */
  public requestLiveRender(
    activeStroke: Stroke | null,
    background: BackgroundSettings,
    camera: CameraState,
  ): void {
    this.pendingLiveStroke = activeStroke;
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
      this.drawStaticLayer(this.pendingPage, this.pendingBackground, this.pendingCamera);
    }

    if (this.liveDirty && this.pendingBackground && this.pendingCamera) {
      this.liveDirty = false;
      this.drawLiveLayer(
        this.pendingLiveStroke,
        this.pendingBackground.theme,
        this.pendingCamera,
      );
    }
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
    const tokens = getThemeTokens(background.theme);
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
      ctx.shadowBlur = 24 / camera.zoom;
      ctx.shadowOffsetY = 8 / camera.zoom;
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

      this.drawWorldPattern(
        ctx,
        background,
        camera,
        { minX: 0, minY: 0, maxX: page.width, maxY: page.height },
      );
    } else {
      this.drawWorldPattern(ctx, background, camera, viewBounds);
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
      drawStroke(ctx, stroke, background.theme);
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
    theme: BackgroundTheme,
    camera: CameraState,
  ): void {
    const ctx = this.liveCtx;
    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    if (activeStroke && activeStroke.points.length > 0) {
      this.applyCameraTransform(ctx, camera);
      drawStroke(ctx, activeStroke, theme);
    }

    ctx.restore();
  }

  /** ワールド座標空間でパターンを描画（回転・ズーム・パンと完全に連動） */
  private drawWorldPattern(
    ctx: CanvasRenderingContext2D,
    background: BackgroundSettings,
    camera: CameraState,
    bounds: { minX: number; minY: number; maxX: number; maxY: number },
  ): void {
    if (background.pattern === 'blank') return;

    const tokens = getThemeTokens(background.theme);
    const baseGrid = Math.max(8, background.gridSize || 32);

    // ズームアウト時に格子が細かくなりすぎないようステップ倍率を自動調整（LOD）
    let stepMultiplier = 1;
    while (baseGrid * stepMultiplier * camera.zoom < 14) {
      stepMultiplier *= 2;
    }
    const worldStep = baseGrid * stepMultiplier;
    const screenStep = worldStep * camera.zoom;

    const startX = Math.floor(bounds.minX / worldStep) * worldStep;
    const startY = Math.floor(bounds.minY / worldStep) * worldStep;
    const endX = bounds.maxX + worldStep;
    const endY = bounds.maxY + worldStep;

    if (background.pattern === 'dot') {
      const screenRadius = Math.min(2.2, Math.max(0.9, 1.35 * Math.sqrt(camera.zoom)));
      const worldRadius = screenRadius / camera.zoom;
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

    const lineWidth = (screenStep < 20 ? 0.75 : 1) / camera.zoom;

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

  private drawAsset(ctx: CanvasRenderingContext2D, asset: Asset): void {
    if (!asset.dataUrl) return;
    let img = this.imageCache.get(asset.id);
    if (!img) {
      img = new Image();
      img.onload = () => {
        this.staticDirty = true;
        this.ensureFrameScheduled();
      };
      img.src = asset.dataUrl;
      this.imageCache.set(asset.id, img);
    }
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
): void {
  if (stroke.points.length === 0) return;
  const def = getPenDefinition(stroke.penId);
  def.render(ctx, stroke, theme);
}
