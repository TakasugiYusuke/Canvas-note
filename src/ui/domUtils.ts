import type { BackgroundSettings, Page, PageOrientation } from '../types/note';
import { getThemeTokens } from './theme';

/** HTML 文字列へ埋め込む前にエスケープする */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const RGB_COLOR_RE =
  /^rgba?\(\s*(?:\d{1,3}%?|\d+(?:\.\d+)?)\s*,\s*(?:\d{1,3}%?|\d+(?:\.\d+)?)\s*,\s*(?:\d{1,3}%?|\d+(?:\.\d+)?)\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\)$/i;
const HSL_COLOR_RE =
  /^hsla?\(\s*\d{1,3}(?:\.\d+)?(?:deg|rad|grad|turn)?\s*,\s*\d{1,3}(?:\.\d+)?%\s*,\s*\d{1,3}(?:\.\d+)?%\s*(?:,\s*(?:0|1|0?\.\d+|\d{1,3}(?:\.\d+)?%)\s*)?\)$/i;
const COLOR_NAME_RE = /^[a-zA-Z]+$/;

/**
 * CSS カラーとして安全な値だけを許可し、それ以外はフォールバックを返す。
 * 16進カラー / rgb() / rgba() / hsl() / hsla() / 英字のみの色名に対応する。
 */
export function sanitizeCssColor(color: string | undefined, fallback = '#1e293b'): string {
  if (!color) {
    return fallback;
  }
  const trimmed = color.trim();
  if (
    HEX_COLOR_RE.test(trimmed) ||
    RGB_COLOR_RE.test(trimmed) ||
    HSL_COLOR_RE.test(trimmed) ||
    COLOR_NAME_RE.test(trimmed)
  ) {
    return trimmed;
  }
  return fallback;
}

/** 画像 Data URL のうち、埋め込みを許可する MIME 種類だけを許可する */
export function sanitizeImageDataUrl(url: string | undefined): string | null {
  if (!url) {
    return null;
  }
  return /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(url) ? url : null;
}

/** 用紙プレビュー用のインライン CSS 背景スタイルを生成する */
export function buildPaperPreviewCss(bg: BackgroundSettings, size?: number): string {
  const tokens = getThemeTokens(bg.theme);
  const spacing = size !== undefined && Number.isFinite(size) && size > 0 ? size : 16;

  if (bg.pattern === 'grid') {
    return `background-color: ${tokens.canvasBg}; background-image: linear-gradient(to right, ${tokens.patternLine} 1px, transparent 1px), linear-gradient(to bottom, ${tokens.patternLine} 1px, transparent 1px); background-size: ${spacing}px ${spacing}px;`;
  }
  if (bg.pattern === 'dot') {
    return `background-color: ${tokens.canvasBg}; background-image: radial-gradient(${tokens.patternDot} 1.1px, transparent 1.1px); background-size: ${spacing}px ${spacing}px;`;
  }
  if (bg.pattern === 'ruled') {
    return `background-color: ${tokens.canvasBg}; background-image: linear-gradient(to bottom, transparent ${spacing - 1}px, ${tokens.patternLine} ${spacing - 1}px); background-size: 100% ${spacing}px;`;
  }
  return `background-color: ${tokens.canvasBg};`;
}

/** ページの向きを解決する（明示設定があればそれを、なければ縦横寸法から推定） */
export function resolvePageOrientation(
  page: Pick<Page, 'orientation' | 'width' | 'height'>,
): PageOrientation {
  if (page.orientation) {
    return page.orientation;
  }
  return typeof page.width === 'number' &&
    typeof page.height === 'number' &&
    page.width > page.height
    ? 'landscape'
    : 'portrait';
}
