import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  createDefaultCamera,
  generateId,
  PAGE_SIZE_PRESETS,
  type Asset,
  type Page,
  type PageOrientation,
} from '../types/note';

// 外部CDNを使わずローカルバンドルされた worker を使用（完全オフラインPWA対応）
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

/** 複数ページPDFを縦展開するときのページ間隔（Task 5 決定 1: A — 40px） */
export const PDF_VERTICAL_GAP_PX = 40;

/** 配置時の基準最大幅（ワールド座標 px） */
const DEFAULT_IMPORT_MAX_WIDTH = 760;

export interface ImportOptions {
  /** 配置開始のワールド座標（通常は現在のビューポート中央付近） */
  anchorX: number;
  anchorY: number;
  /** ページ型ノート等で収めたい基準幅 */
  maxWidth?: number;
  /** 複数ページPDF読み込み時の進捗コールバック */
  onProgress?: (current: number, total: number) => void;
}

/** File を DataURL 文字列へ変換する */
function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

/** DataURL から画像の自然サイズを取得し、大きすぎる場合は適度にリサイズする */
function loadAndNormalizeImage(
  dataUrl: string,
  mimeType: string,
  maxPixelSide = 2200,
): Promise<{ dataUrl: string; mimeType: string; width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const natW = img.naturalWidth || 1;
      const natH = img.naturalHeight || 1;
      const needsResize = natW > maxPixelSide || natH > maxPixelSide;
      const isSupportedPdfImage = mimeType === 'image/png' || mimeType === 'image/jpeg';

      if (!needsResize && isSupportedPdfImage) {
        resolve({ dataUrl, mimeType, width: natW, height: natH });
        return;
      }

      const scale = needsResize ? Math.min(maxPixelSide / natW, maxPixelSide / natH) : 1;
      const w = Math.max(1, Math.round(natW * scale));
      const h = Math.max(1, Math.round(natH * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve({ dataUrl, mimeType, width: natW, height: natH });
        return;
      }
      ctx.drawImage(img, 0, 0, w, h);
      const outMime = mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png';
      const outUrl =
        outMime === 'image/jpeg' ? canvas.toDataURL('image/jpeg', 0.92) : canvas.toDataURL('image/png');
      resolve({ dataUrl: outUrl, mimeType: outMime, width: w, height: h });
    };
    img.onerror = () => reject(new Error('Failed to decode image'));
    img.src = dataUrl;
  });
}

/** 画像ファイル（PNG / JPEG / WebP 等）を読み込んで Asset 化する */
export async function importImageFile(file: File, options: ImportOptions): Promise<Asset[]> {
  const rawUrl = await readFileAsDataUrl(file);
  const normalized = await loadAndNormalizeImage(rawUrl, file.type || 'image/png');

  const maxW = options.maxWidth ?? DEFAULT_IMPORT_MAX_WIDTH;
  const displayScale = normalized.width > maxW ? maxW / normalized.width : 1;
  const displayW = Math.round(normalized.width * displayScale);
  const displayH = Math.round(normalized.height * displayScale);

  const asset: Asset = {
    id: generateId('asset'),
    kind: 'image',
    x: Math.round(options.anchorX - displayW * 0.5),
    y: Math.round(options.anchorY - displayH * 0.5),
    width: displayW,
    height: displayH,
    mimeType: normalized.mimeType,
    dataUrl: normalized.dataUrl,
    sourceName: file.name,
    createdAt: Date.now(),
  };

  return [asset];
}

interface RenderedPdfPage {
  pageNumber: number;
  baseWidth: number;
  baseHeight: number;
  orientation: PageOrientation;
  displayWidth: number;
  displayHeight: number;
  dataUrl: string;
}

interface PdfPageDisplaySize {
  displayWidth: number;
  displayHeight: number;
  displayScale: number;
}

/**
 * PDF の全ページを高解像度レンダリングして onPage へ渡す共有ヘルパー。
 * ページごとの cleanup / canvas リセットと、PDF 本体の destroy を
 * 成功・失敗にかかわらず必ず実行する。
 */
async function forEachRenderedPdfPage(
  file: File,
  computeDisplaySize: (info: {
    pageNumber: number;
    baseWidth: number;
    baseHeight: number;
    orientation: PageOrientation;
  }) => PdfPageDisplaySize,
  onPage: (rendered: RenderedPdfPage) => void,
  onProgress?: (current: number, total: number) => void,
): Promise<void> {
  const arrayBuffer = await file.arrayBuffer();
  const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
  try {
    const pdf = await loadingTask.promise;
    const totalPages = pdf.numPages;

    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      onProgress?.(pageNum, totalPages);

      const page = await pdf.getPage(pageNum);
      let canvas: HTMLCanvasElement | null = null;
      try {
        const baseViewport = page.getViewport({ scale: 1 });
        const baseWidth = baseViewport.width;
        const baseHeight = baseViewport.height;
        const aspect = baseWidth / Math.max(1, baseHeight);
        const orientation: PageOrientation = aspect >= 1 ? 'landscape' : 'portrait';
        const { displayWidth, displayHeight, displayScale } = computeDisplaySize({
          pageNumber: pageNum,
          baseWidth,
          baseHeight,
          orientation,
        });

        // 表示幅に合わせつつ、描画解像度は Retina 相当（2x）で鮮明にレンダリング
        const renderScale = Math.min(2.5, Math.max(1.5, displayScale * 2));
        const renderViewport = page.getViewport({ scale: renderScale });

        canvas = document.createElement('canvas');
        canvas.width = Math.round(renderViewport.width);
        canvas.height = Math.round(renderViewport.height);
        const ctx = canvas.getContext('2d', { alpha: false });
        if (!ctx) {
          throw new Error('Failed to create 2D context for PDF rendering');
        }

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        await page.render({
          canvasContext: ctx,
          viewport: renderViewport,
          canvas,
        }).promise;

        const dataUrl = canvas.toDataURL('image/jpeg', 0.9);

        onPage({
          pageNumber: pageNum,
          baseWidth,
          baseHeight,
          orientation,
          displayWidth,
          displayHeight,
          dataUrl,
        });
      } finally {
        try {
          page.cleanup();
        } catch {
          // cleanup 失敗で本来のエラーや結果を覆わない
        }
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
      }
    }
  } finally {
    try {
      await loadingTask.destroy();
    } catch {
      // already destroyed / worker terminated などは無視する
    }
  }
}

/**
 * 複数ページPDFを pdfjs-dist で高解像度レンダリングし、
 * 縦方向に PDF_VERTICAL_GAP_PX (40px) 間隔で連続展開配置する Asset 配列を返す。
 */
export async function importPdfFile(file: File, options: ImportOptions): Promise<Asset[]> {
  const maxW = options.maxWidth ?? DEFAULT_IMPORT_MAX_WIDTH;
  const assets: Asset[] = [];

  let currentY = Math.round(options.anchorY);
  const now = Date.now();

  await forEachRenderedPdfPage(
    file,
    ({ baseWidth, baseHeight }) => {
      const displayScale = maxW / Math.max(1, baseWidth);
      return {
        displayScale,
        displayWidth: Math.round(baseWidth * displayScale),
        displayHeight: Math.round(baseHeight * displayScale),
      };
    },
    ({ pageNumber, displayWidth, displayHeight, dataUrl }) => {
      assets.push({
        id: generateId('asset'),
        kind: 'pdf-page',
        x: Math.round(options.anchorX - displayWidth * 0.5),
        y: currentY,
        width: displayWidth,
        height: displayHeight,
        mimeType: 'image/jpeg',
        dataUrl,
        sourceName: file.name,
        pageNumber,
        createdAt: now,
      });
      currentY += displayHeight + PDF_VERTICAL_GAP_PX;
    },
    options.onProgress,
  );

  return assets;
}

/** ファイル種別を自動判定して画像または複数ページPDFをインポートする */
export async function importMediaFile(file: File, options: ImportOptions): Promise<Asset[]> {
  const isPdf =
    file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
  if (isPdf) {
    return importPdfFile(file, options);
  }
  if (file.type.startsWith('image/')) {
    return importImageFile(file, options);
  }
  throw new Error(`未対応のファイル形式です: ${file.name}`);
}

/**
 * ページ型ノート向け：複数ページPDFの各ページを「1 PDFページ ＝ 1 ノートページ」として展開する。
 * Task 7 決定 1: A — 各PDFページの縦横比に合わせて新規ページの用紙サイズを自動設定する。
 */
export async function importPdfAsPages(
  file: File,
  options?: {
    onProgress?: (current: number, total: number) => void;
  },
): Promise<Page[]> {
  const pages: Page[] = [];
  const now = Date.now();

  await forEachRenderedPdfPage(
    file,
    ({ baseWidth, baseHeight, orientation }) => {
      // 縦長はA4幅基準、横長（スライド等）はA4横幅基準で縦横比を厳密維持
      const targetWidth =
        orientation === 'landscape' ? PAGE_SIZE_PRESETS.a4.height : PAGE_SIZE_PRESETS.a4.width;
      const displayScale = targetWidth / Math.max(1, baseWidth);
      return {
        displayScale,
        displayWidth: Math.round(baseWidth * displayScale),
        displayHeight: Math.round(baseHeight * displayScale),
      };
    },
    ({ pageNumber, orientation, displayWidth, displayHeight, dataUrl }) => {
      const asset: Asset = {
        id: generateId('asset'),
        kind: 'pdf-page',
        x: 0,
        y: 0,
        width: displayWidth,
        height: displayHeight,
        mimeType: 'image/jpeg',
        dataUrl,
        sourceName: file.name,
        pageNumber,
        createdAt: now,
      };

      pages.push({
        id: generateId('page'),
        order: pageNumber - 1,
        sizePreset: 'custom',
        orientation,
        width: displayWidth,
        height: displayHeight,
        backgroundPatternOverride: 'blank',
        strokes: [],
        assets: [asset],
        camera: createDefaultCamera(),
        createdAt: now,
        updatedAt: now,
      });
    },
    options?.onProgress,
  );

  return pages;
}
