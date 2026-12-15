import { LineCapStyle, PDFDocument, rgb, type PDFImage, type PDFPage } from 'pdf-lib';
import {
  DEFAULT_GRID_SIZE,
  PAGE_SIZE_PRESETS,
  resolvePageBackground,
  type Asset,
  type BBox,
  type BackgroundSettings,
  type BackgroundTheme,
  type Notebook,
  type Page,
  type Stroke,
} from '../types/note';
import { getThemeTokens, resolveInkColor } from '../ui/theme';
import { downloadBlob } from './download';

/**
 * PDF出力モード（Task 5 決定 2: A — デフォルトは白背景・印刷向け出力）
 * - 'print-white': 白背景・印刷向け（ダークで描いた黒インクも本来の黒で色化けゼロ出力）
 * - 'as-is': 見たまま出力（現在の背景テーマ・方眼/ドット/罫線・ダーク時反転インクをそのまま再現）
 */
export type PdfExportMode = 'print-white' | 'as-is';

export type PdfPageScope = 'current' | 'all' | 'selected';

export interface PdfExportOptions {
  mode: PdfExportMode;
  scope: PdfPageScope;
  /** scope === 'selected' 時に出力するページID配列 */
  pageIds?: string[];
  /** 1枚PDFの外周余白（Task 5 決定 3: A — 40px） */
  margin?: number;
}

const DEFAULT_MARGIN_PX = 40;

/** CSSカラー文字列を pdf-lib の rgb(0..1) へ変換する */
function cssColorToPdfRgb(color: string) {
  const trimmed = color.trim().toLowerCase();
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (hex.length === 3) {
      const r = parseInt(hex[0] + hex[0], 16) / 255;
      const g = parseInt(hex[1] + hex[1], 16) / 255;
      const b = parseInt(hex[2] + hex[2], 16) / 255;
      return rgb(r, g, b);
    }
    if (hex.length === 6) {
      const r = parseInt(hex.slice(0, 2), 16) / 255;
      const g = parseInt(hex.slice(2, 4), 16) / 255;
      const b = parseInt(hex.slice(4, 6), 16) / 255;
      return rgb(r, g, b);
    }
  }
  const m = trimmed.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (m) {
    return rgb(Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255);
  }
  return rgb(0.07, 0.09, 0.15);
}

/** ページ内の全ストローク・全アセットを包含する BBox を計算する */
function computePageContentBounds(page: Page): BBox | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let hasContent = false;

  for (const s of page.strokes) {
    if (s.points.length === 0) continue;
    hasContent = true;
    if (s.bbox.minX < minX) minX = s.bbox.minX;
    if (s.bbox.minY < minY) minY = s.bbox.minY;
    if (s.bbox.maxX > maxX) maxX = s.bbox.maxX;
    if (s.bbox.maxY > maxY) maxY = s.bbox.maxY;
  }

  for (const a of page.assets) {
    hasContent = true;
    if (a.x < minX) minX = a.x;
    if (a.y < minY) minY = a.y;
    if (a.x + a.width > maxX) maxX = a.x + a.width;
    if (a.y + a.height > maxY) maxY = a.y + a.height;
  }

  if (!hasContent || !Number.isFinite(minX)) {
    return null;
  }
  return { minX, minY, maxX, maxY };
}

/** DataURL を Uint8Array にデコードする */
function dataUrlToBytes(dataUrl: string): { bytes: Uint8Array; mime: string } {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) {
    throw new Error('Invalid data URL: missing comma separator');
  }
  const header = dataUrl.slice(0, commaIdx);
  const base64 = dataUrl.slice(commaIdx + 1);
  const mimeMatch = header.match(/data:([^;]+)/);
  const mime = mimeMatch ? mimeMatch[1].toLowerCase() : 'image/png';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return { bytes, mime };
}

async function embedAssetImage(pdfDoc: PDFDocument, asset: Asset): Promise<PDFImage | null> {
  if (!asset.dataUrl) return null;
  const { bytes, mime } = dataUrlToBytes(asset.dataUrl);
  if (mime === 'image/jpeg' || mime === 'image/jpg') {
    return pdfDoc.embedJpg(bytes);
  }
  return pdfDoc.embedPng(bytes);
}

/** 背景パターン（方眼・ドット・罫線）をベクター描画する（見たまま出力時） */
function drawVectorPattern(
  pdfPage: PDFPage,
  background: BackgroundSettings,
  offsetX: number,
  offsetY: number,
  pdfW: number,
  pdfH: number,
): void {
  if (background.pattern === 'blank') return;

  const tokens = getThemeTokens(background.theme);
  const grid = Math.max(12, background.gridSize || DEFAULT_GRID_SIZE);
  const minorColor = cssColorToPdfRgb(tokens.patternLine);
  const majorColor = cssColorToPdfRgb(tokens.patternMajorLine);
  const dotColor = cssColorToPdfRgb(tokens.patternDot);

  const startX = Math.floor(offsetX / grid) * grid;
  const startY = Math.floor(offsetY / grid) * grid;
  const endX = offsetX + pdfW;
  const endY = offsetY + pdfH;

  if (background.pattern === 'dot') {
    for (let wx = startX; wx <= endX; wx += grid) {
      const px = wx - offsetX;
      if (px < 0 || px > pdfW) continue;
      for (let wy = startY; wy <= endY; wy += grid) {
        const py = pdfH - (wy - offsetY);
        if (py < 0 || py > pdfH) continue;
        pdfPage.drawCircle({ x: px, y: py, size: 1.1, color: dotColor });
      }
    }
    return;
  }

  if (background.pattern === 'ruled') {
    for (let wy = startY; wy <= endY; wy += grid) {
      const py = pdfH - (wy - offsetY);
      if (py < 0 || py > pdfH) continue;
      pdfPage.drawLine({
        start: { x: 0, y: py },
        end: { x: pdfW, y: py },
        thickness: 0.75,
        color: minorColor,
      });
    }
    return;
  }

  // grid（方眼）
  for (let wx = startX; wx <= endX; wx += grid) {
    const px = wx - offsetX;
    if (px < 0 || px > pdfW) continue;
    const isMajor = Math.round(wx / grid) % 5 === 0;
    pdfPage.drawLine({
      start: { x: px, y: 0 },
      end: { x: px, y: pdfH },
      thickness: isMajor ? 0.9 : 0.65,
      color: isMajor ? majorColor : minorColor,
    });
  }

  for (let wy = startY; wy <= endY; wy += grid) {
    const py = pdfH - (wy - offsetY);
    if (py < 0 || py > pdfH) continue;
    const isMajor = Math.round(wy / grid) % 5 === 0;
    pdfPage.drawLine({
      start: { x: 0, y: py },
      end: { x: pdfW, y: py },
      thickness: isMajor ? 0.9 : 0.65,
      color: isMajor ? majorColor : minorColor,
    });
  }
}

/**
 * ストロークを滑らかな二次ベジェ曲線の SVG パス文字列（左上原点・Y下向き）へ変換する。
 * pdf-lib の drawSvgPath により 100% 真のPDFベクターパスとして書き出される。
 */
function buildStrokeSvgPath(stroke: Stroke, offsetX: number, offsetY: number): string {
  const { points } = stroke;
  if (points.length < 2) return '';

  const fmt = (n: number) => n.toFixed(2);
  const p0x = points[0].x - offsetX;
  const p0y = points[0].y - offsetY;
  const parts: string[] = [`M ${fmt(p0x)} ${fmt(p0y)}`];

  for (let i = 1; i < points.length - 1; i++) {
    const cx = points[i].x - offsetX;
    const cy = points[i].y - offsetY;
    const nx = points[i + 1].x - offsetX;
    const ny = points[i + 1].y - offsetY;
    const mx = (cx + nx) * 0.5;
    const my = (cy + ny) * 0.5;
    parts.push(`Q ${fmt(cx)} ${fmt(cy)} ${fmt(mx)} ${fmt(my)}`);
  }

  const last = points[points.length - 1];
  parts.push(`L ${fmt(last.x - offsetX)} ${fmt(last.y - offsetY)}`);
  return parts.join(' ');
}

/** 1ストロークをPDFページ上にベクター描画する */
function drawVectorStroke(
  pdfPage: PDFPage,
  stroke: Stroke,
  offsetX: number,
  offsetY: number,
  pdfH: number,
  renderTheme: BackgroundTheme,
): void {
  if (stroke.points.length === 0) return;

  const resolvedCssColor = resolveInkColor(stroke.color, renderTheme);
  const pdfColor = cssColorToPdfRgb(resolvedCssColor);
  const baseStyle = stroke.penProfile?.baseStyle ?? stroke.penId;
  const isHighlighter = baseStyle === 'highlighter';
  const isDashed = baseStyle === 'dashed';
  const opacity = isHighlighter ? Math.min(0.42, stroke.opacity) : stroke.opacity;

  // 1点のみのストロークはベクター円として描画
  if (stroke.points.length === 1) {
    const p = stroke.points[0];
    pdfPage.drawCircle({
      x: p.x - offsetX,
      y: pdfH - (p.y - offsetY),
      size: Math.max(0.5, stroke.width * 0.5),
      color: pdfColor,
      opacity,
    });
    return;
  }

  const svgPath = buildStrokeSvgPath(stroke, offsetX, offsetY);
  if (!svgPath) return;

  pdfPage.drawSvgPath(svgPath, {
    x: 0,
    y: pdfH,
    borderColor: pdfColor,
    borderWidth: stroke.width,
    borderOpacity: opacity,
    borderLineCap: isHighlighter ? LineCapStyle.Butt : LineCapStyle.Round,
    borderDashArray: isDashed
      ? [Math.max(6, stroke.width * 2.6), Math.max(5, stroke.width * 2.2)]
      : undefined,
  });
}

export interface ExportPageLayout {
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
}

/** 書き出し対象のページ配列を解決する（PDF・画像書き出し共通） */
export function resolveExportTargetPages(
  notebook: Notebook,
  scope: PdfPageScope,
  pageIds?: string[],
): Page[] {
  if (scope === 'selected' && pageIds && pageIds.length > 0) {
    const idSet = new Set(pageIds);
    const matched = notebook.pages.filter((p) => idSet.has(p.id));
    if (matched.length > 0) return matched;
    return [notebook.pages[0]];
  }
  if (scope === 'all') {
    return notebook.pages;
  }
  return [notebook.pages.find((p) => p.id === notebook.activePageId) ?? notebook.pages[0]];
}

/** ページの書き出し領域（オフセットと幅・高さ）を計算する（PDF・画像書き出し共通） */
export function computeExportPageLayout(page: Page, margin = DEFAULT_MARGIN_PX): ExportPageLayout {
  const isPaged = page.sizePreset !== 'infinite' && Boolean(page.width && page.height);
  if (isPaged && page.width && page.height) {
    return { offsetX: 0, offsetY: 0, width: page.width, height: page.height };
  }

  const contentBounds = computePageContentBounds(page);
  if (contentBounds) {
    return {
      offsetX: contentBounds.minX - margin,
      offsetY: contentBounds.minY - margin,
      width: Math.max(200, contentBounds.maxX - contentBounds.minX + margin * 2),
      height: Math.max(200, contentBounds.maxY - contentBounds.minY + margin * 2),
    };
  }

  // 白紙の無限キャンバス時は A4 相当で出力
  return {
    offsetX: 0,
    offsetY: 0,
    width: PAGE_SIZE_PRESETS.a4.width,
    height: PAGE_SIZE_PRESETS.a4.height,
  };
}

/**
 * ノートから完全ベクターPDF（Uint8Array）を生成する。
 * - 無限キャンバス: 全ストローク・アセットを包含する BBox + 余白(40px) の1枚まるごとベクターPDF
 * - ページ型ノート: 用紙サイズ基準（はみ出しがあれば包含）でページごとにベクターPDF化
 */
export async function generateVectorPdf(
  notebook: Notebook,
  options: PdfExportOptions,
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(notebook.title || 'CanvasNote');
  pdfDoc.setCreator('CanvasNote');
  pdfDoc.setProducer('CanvasNote Vector PDF Exporter');

  const margin = options.margin ?? DEFAULT_MARGIN_PX;
  const targetPages = resolveExportTargetPages(notebook, options.scope, options.pageIds);

  // print-white 時は白テーマ扱いで黒インクをそのまま黒出力
  const effectiveTheme: BackgroundTheme =
    options.mode === 'print-white' ? 'white' : notebook.background.theme;
  const tokens = getThemeTokens(effectiveTheme);

  for (const page of targetPages) {
    const { offsetX, offsetY, width: pdfW, height: pdfH } = computeExportPageLayout(page, margin);

    const pdfPage = pdfDoc.addPage([pdfW, pdfH]);

    // 1. 背景色塗りつぶし
    pdfPage.drawRectangle({
      x: 0,
      y: 0,
      width: pdfW,
      height: pdfH,
      color: cssColorToPdfRgb(tokens.canvasBg),
    });

    // 2. 見たまま出力時は背景パターン（方眼/ドット/罫線・ページ別上書き含む）もベクター描画
    if (options.mode === 'as-is') {
      const pageBg = resolvePageBackground(notebook.background, page);
      drawVectorPattern(pdfPage, pageBg, offsetX, offsetY, pdfW, pdfH);
    }

    // 3. 配置済みアセット（画像・PDF展開ページ）を高画質埋め込み
    for (const asset of page.assets) {
      try {
        const embedded = await embedAssetImage(pdfDoc, asset);
        if (!embedded) continue;
        pdfPage.drawImage(embedded, {
          x: asset.x - offsetX,
          y: pdfH - (asset.y - offsetY) - asset.height,
          width: asset.width,
          height: asset.height,
        });
      } catch (err) {
        console.warn('[CanvasNote] Failed to embed asset into PDF:', asset.id, err);
      }
    }

    // 4. 全ストロークを真のベクターパスとして描画（マーカーを背面寄り、通常ペンを前面に）
    const isHl = (s: Stroke) => (s.penProfile?.baseStyle ?? s.penId) === 'highlighter';
    const highlighters = page.strokes.filter(isHl);
    const others = page.strokes.filter((s) => !isHl(s));
    for (const stroke of [...highlighters, ...others]) {
      drawVectorStroke(pdfPage, stroke, offsetX, offsetY, pdfH, effectiveTheme);
    }
  }

  return pdfDoc.save();
}

/** ファイル名として安全なベースタイトルへサニタイズ */
export function sanitizeExportTitle(title: string): string {
  const safe = (title || 'CanvasNote')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim();
  return safe || 'CanvasNote';
}

/** PDF 出力ファイル名を生成する */
export function buildPdfFileName(title: string): string {
  return `${sanitizeExportTitle(title)}.pdf`;
}

/**
 * 生成した PDF を保存する。
 * iPad / iOS 等で Web Share API（navigator.share({ files })）が使える場合は
 * OS標準の共有シートを優先起動（「"ファイル"に保存」等で保存先フォルダを指定可能）。
 * 非対応ブラウザでは通常ダウンロードへ自動フォールバック。
 */
export async function exportAndSaveVectorPdf(
  notebook: Notebook,
  options: PdfExportOptions,
): Promise<'shared' | 'downloaded' | 'cancelled'> {
  const bytes = await generateVectorPdf(notebook, options);
  const fileName = buildPdfFileName(notebook.title);
  const blob = new Blob([bytes.slice()], { type: 'application/pdf' });
  const file = new File([blob], fileName, { type: 'application/pdf' });

  // 1. OS標準共有シート優先（iPad Safari / PWA 等）
  // 注意: iPadOS では title / text を同時に渡すと「"ファイル"に保存」時に余計な .txt ファイルが生成されるため files のみ渡す
  if (
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    typeof navigator.canShare === 'function' &&
    navigator.canShare({ files: [file] })
  ) {
    try {
      await navigator.share({
        files: [file],
      });
      return 'shared';
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return 'cancelled';
      }
      // 共有シート非対応・失敗時は通常ダウンロードへフォールバック
    }
  }

  // 2. 通常ダウンロード（PCブラウザ等）
  downloadBlob(blob, fileName);
  return 'downloaded';
}
