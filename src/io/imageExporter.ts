import { drawStroke, drawWorldPattern } from '../engine/renderer';
import {
  resolvePageBackground,
  type Asset,
  type BackgroundTheme,
  type Notebook,
  type Page,
  type Stroke,
} from '../types/note';
import { getThemeTokens } from '../ui/theme';
import { downloadBlob } from './download';
import {
  computeExportPageLayout,
  resolveExportTargetPages,
  sanitizeExportTitle,
  type PdfExportMode,
  type PdfPageScope,
} from './pdfExporter';

export type ImageExportFormat = 'png' | 'jpeg';
export type ImageExportMode = PdfExportMode | 'transparent';

export interface ImageExportOptions {
  format: ImageExportFormat;
  mode: ImageExportMode;
  scope: PdfPageScope;
  pageIds?: string[];
  margin?: number;
  /** 出力解像度倍率（既定 2x）。iPadOS Safari の Canvas 上限に合わせて自動調整される */
  scale?: number;
  /** JPEG 品質（0..1、既定 0.92） */
  jpegQuality?: number;
}

export interface RenderedPageImage {
  blob: Blob;
  fileName: string;
}

const DEFAULT_MARGIN_PX = 40;
const DEFAULT_EXPORT_SCALE = 2;
const DEFAULT_JPEG_QUALITY = 0.92;
/** iPadOS Safari で安全に確保できる Canvas 上限（1辺 4096px / 総画素 16.7MP） */
const MAX_CANVAS_EDGE_PX = 4096;
const MAX_CANVAS_AREA_PX = 16_777_216;
const MULTI_DOWNLOAD_DELAY_MS = 180;

function getFormatMeta(format: ImageExportFormat): { mime: string; ext: 'png' | 'jpg' } {
  return format === 'jpeg'
    ? { mime: 'image/jpeg', ext: 'jpg' }
    : { mime: 'image/png', ext: 'png' };
}

/** 画像出力ファイル名を生成する（複数枚出力時は連番を付与） */
export function buildImageFileName(
  title: string,
  format: ImageExportFormat,
  pageIndex = 0,
  totalCount = 1,
): string {
  const base = sanitizeExportTitle(title);
  const { ext } = getFormatMeta(format);
  if (totalCount <= 1) {
    return `${base}.${ext}`;
  }
  const digits = Math.max(2, String(totalCount).length);
  const seq = String(pageIndex + 1).padStart(digits, '0');
  return `${base}_p${seq}.${ext}`;
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load asset image'));
    img.src = src;
  });
}

async function drawPageAssets(ctx: CanvasRenderingContext2D, assets: readonly Asset[]): Promise<void> {
  for (const asset of assets) {
    if (!asset.dataUrl) continue;
    try {
      const img = await loadImageElement(asset.dataUrl);
      if (img.naturalWidth > 0) {
        ctx.drawImage(img, asset.x, asset.y, asset.width, asset.height);
      }
    } catch (err) {
      console.warn('[CanvasNote] Failed to draw asset into image export:', asset.id, err);
    }
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error('画像のエンコードに失敗しました'));
        }
      },
      mime,
      quality,
    );
  });
}

function clampExportScale(width: number, height: number, requestedScale: number): number {
  const safeRequested = Math.max(0.5, requestedScale);
  const byEdge = Math.min(MAX_CANVAS_EDGE_PX / width, MAX_CANVAS_EDGE_PX / height);
  const byArea = Math.sqrt(MAX_CANVAS_AREA_PX / (width * height));
  return Math.max(0.25, Math.min(safeRequested, byEdge, byArea));
}

/** 1ページをオフスクリーン Canvas へ描画して PNG / JPG の Blob を生成する */
async function renderPageToImageBlob(
  notebook: Notebook,
  page: Page,
  options: ImageExportOptions,
): Promise<Blob> {
  const margin = options.margin ?? DEFAULT_MARGIN_PX;
  const { offsetX, offsetY, width, height } = computeExportPageLayout(page, margin);
  const scale = clampExportScale(width, height, options.scale ?? DEFAULT_EXPORT_SCALE);
  const pixelW = Math.max(1, Math.round(width * scale));
  const pixelH = Math.max(1, Math.round(height * scale));

  // JPEG は透過非対応のため transparent 指定時は白背景へフォールバックする
  const effectiveMode: ImageExportMode =
    options.format === 'jpeg' && options.mode === 'transparent' ? 'print-white' : options.mode;
  const pageBg = resolvePageBackground(notebook.background, page);
  const effectiveTheme: BackgroundTheme =
    effectiveMode === 'as-is' ? pageBg.theme : 'white';
  const tokens = getThemeTokens(effectiveTheme);

  const canvas = document.createElement('canvas');
  canvas.width = pixelW;
  canvas.height = pixelH;

  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('画像書き出し用の 2D コンテキストを作成できませんでした');
    }

    ctx.save();
    ctx.scale(pixelW / width, pixelH / height);
    ctx.translate(-offsetX, -offsetY);

    // 1. 背景色塗りつぶし（PNG 透過モード時はスキップ）
    if (effectiveMode !== 'transparent') {
      ctx.fillStyle = tokens.canvasBg;
      ctx.fillRect(offsetX, offsetY, width, height);
    }

    // 2. 見たまま出力時は背景パターン（方眼・ドット・罫線）を描画
    if (effectiveMode === 'as-is') {
      drawWorldPattern(ctx, pageBg, 1, {
        minX: offsetX,
        minY: offsetY,
        maxX: offsetX + width,
        maxY: offsetY + height,
      });
    }

    // 3. 配置済みアセットを描画
    await drawPageAssets(ctx, page.assets);

    // 4. 全ストロークを既存レンダラー経由で描画（マーカーを背面、通常ペンを前面）
    const isHl = (s: Stroke) => (s.penProfile?.baseStyle ?? s.penId) === 'highlighter';
    const highlighters = page.strokes.filter(isHl);
    const others = page.strokes.filter((s) => !isHl(s));
    for (const stroke of [...highlighters, ...others]) {
      drawStroke(ctx, stroke, effectiveTheme, { isLive: false });
    }

    ctx.restore();

    const { mime } = getFormatMeta(options.format);
    const quality = options.format === 'jpeg' ? (options.jpegQuality ?? DEFAULT_JPEG_QUALITY) : undefined;
    return await canvasToBlob(canvas, mime, quality);
  } finally {
    // iPadOS Safari で複数ページ書き出し時に Canvas バッファが残らないよう解放する
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * ノートの対象ページを PNG / JPG 画像として生成・保存する。
 * - iPadOS / iOS 等で Web Share API（navigator.share({ files })）が使える場合は共有シートでまとめて保存
 * - 非対応環境では通常ダウンロード（複数ページ時は連番ファイルで順に保存）
 */
export async function exportAndSaveImages(
  notebook: Notebook,
  options: ImageExportOptions,
): Promise<'shared' | 'downloaded' | 'cancelled'> {
  const targetPages = resolveExportTargetPages(notebook, options.scope, options.pageIds);
  const { mime } = getFormatMeta(options.format);
  const rendered: RenderedPageImage[] = [];

  for (let i = 0; i < targetPages.length; i++) {
    const blob = await renderPageToImageBlob(notebook, targetPages[i], options);
    const fileName = buildImageFileName(notebook.title, options.format, i, targetPages.length);
    rendered.push({ blob, fileName });
  }

  const files = rendered.map(({ blob, fileName }) => new File([blob], fileName, { type: mime }));

  if (
    files.length > 0 &&
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function' &&
    navigator.canShare({ files })
  ) {
    try {
      await navigator.share({ files });
      return 'shared';
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return 'cancelled';
      }
      // 共有シート非対応・失敗時は通常ダウンロードへフォールバック
    }
  }

  for (let i = 0; i < rendered.length; i++) {
    downloadBlob(rendered[i].blob, rendered[i].fileName);
    if (i < rendered.length - 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, MULTI_DOWNLOAD_DELAY_MS));
    }
  }
  return 'downloaded';
}
