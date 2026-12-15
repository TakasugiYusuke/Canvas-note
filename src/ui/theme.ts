import type { BackgroundTheme } from '../types/note';

/**
 * テーマ別デザイントークン（白 / クリーム / ダーク）
 * ダークモード時はキャンバス背景・方眼・UI・黒インクのコントラストを最適化する。
 */
export interface ThemeTokens {
  id: BackgroundTheme;
  label: string;
  isDark: boolean;
  /** キャンバス用紙の背景色 */
  canvasBg: string;
  /** ページ型ノート時の用紙外側背景色 */
  outerBg: string;
  /** 通常の方眼・罫線色 */
  patternLine: string;
  /** 5マスごとの強調線色 */
  patternMajorLine: string;
  /** ドット色 */
  patternDot: string;
  /** ページ枠線色 */
  pageBorder: string;
  /** ツールバー等のガラス調サーフェス背景 */
  uiSurface: string;
  /** ポップオーバー・モーダルのソリッド背景 */
  uiSurfaceSolid: string;
  /** UIボーダー色 */
  uiBorder: string;
  /** メインテキスト色 */
  uiText: string;
  /** 補助テキスト色 */
  uiTextMuted: string;
  /** ホバー時背景 */
  uiHover: string;
  /** 選択中ボタン背景 */
  uiActiveBg: string;
  /** 選択中ボタン文字色 */
  uiActiveText: string;
  /** アクセントカラー */
  accent: string;
  /** ダークモード時に黒系インクを自動反転させる表示色 */
  darkInvertedInk: string;
}

export const THEME_TOKENS: Record<BackgroundTheme, ThemeTokens> = {
  white: {
    id: 'white',
    label: '白',
    isDark: false,
    canvasBg: '#ffffff',
    outerBg: '#eef2f6',
    patternLine: '#e8edf3',
    patternMajorLine: '#d4dde8',
    patternDot: '#cbd5e1',
    pageBorder: '#d8e0ea',
    uiSurface: 'rgba(255, 255, 255, 0.9)',
    uiSurfaceSolid: '#ffffff',
    uiBorder: 'rgba(15, 23, 42, 0.1)',
    uiText: '#0f172a',
    uiTextMuted: '#64748b',
    uiHover: 'rgba(15, 23, 42, 0.06)',
    uiActiveBg: '#0f172a',
    uiActiveText: '#ffffff',
    accent: '#2563eb',
    darkInvertedInk: '#f1f5f9',
  },
  cream: {
    id: 'cream',
    label: 'クリーム',
    isDark: false,
    canvasBg: '#fbf7ef',
    outerBg: '#ece5d7',
    patternLine: '#ebe2d0',
    patternMajorLine: '#dcd0b8',
    patternDot: '#cec0a6',
    pageBorder: '#dcd2be',
    uiSurface: 'rgba(251, 247, 239, 0.92)',
    uiSurfaceSolid: '#fcf9f2',
    uiBorder: 'rgba(68, 53, 35, 0.12)',
    uiText: '#2c241b',
    uiTextMuted: '#786a58',
    uiHover: 'rgba(68, 53, 35, 0.06)',
    uiActiveBg: '#2c241b',
    uiActiveText: '#fbf7ef',
    accent: '#2563eb',
    darkInvertedInk: '#f1f5f9',
  },
  dark: {
    id: 'dark',
    label: 'ダーク',
    isDark: true,
    canvasBg: '#121721',
    outerBg: '#0b0e15',
    patternLine: '#1f293b',
    patternMajorLine: '#2c3a52',
    patternDot: '#384863',
    pageBorder: '#2b384f',
    uiSurface: 'rgba(22, 29, 42, 0.9)',
    uiSurfaceSolid: '#192130',
    uiBorder: 'rgba(226, 232, 240, 0.12)',
    uiText: '#f1f5f9',
    uiTextMuted: '#94a3b8',
    uiHover: 'rgba(241, 245, 249, 0.09)',
    uiActiveBg: '#f1f5f9',
    uiActiveText: '#0f172a',
    accent: '#60a5fa',
    darkInvertedInk: '#f1f5f9',
  },
};

export function getThemeTokens(theme: BackgroundTheme): ThemeTokens {
  return THEME_TOKENS[theme] ?? THEME_TOKENS.white;
}

/** 16進カラーまたは rgb() 文字列を RGB 値 (0-255) へ変換する */
function parseCssColorToRgb(color: string): { r: number; g: number; b: number } | null {
  const trimmed = color.trim().toLowerCase();

  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (hex.length === 3) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : { r, g, b };
    }
    if (hex.length === 6) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : { r, g, b };
    }
  }

  const rgbMatch = trimmed.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (rgbMatch) {
    return {
      r: Number(rgbMatch[1]),
      g: Number(rgbMatch[2]),
      b: Number(rgbMatch[3]),
    };
  }

  return null;
}

/**
 * ダークモード時の黒系インク自動反転（Task 2 決定 1: A）。
 * データ上の色は変更せず、ダーク表示時のみ黒〜濃グレーを白系へ変換して視認性を確保する。
 */
export function resolveInkColor(color: string, theme: BackgroundTheme): string {
  if (theme !== 'dark') {
    return color;
  }

  const rgb = parseCssColorToRgb(color);
  if (!rgb) {
    return color;
  }

  const max = Math.max(rgb.r, rgb.g, rgb.b);
  const min = Math.min(rgb.r, rgb.g, rgb.b);
  const chroma = max - min;
  const luminance = (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;

  // 低彩度かつ暗いインク（黒・チャコール・ダークスレート）を白系へ反転
  if (chroma <= 42 && luminance < 0.28) {
    return THEME_TOKENS.dark.darkInvertedInk;
  }

  return color;
}

/** 要素にテーマ用 CSS カスタムプロパティを適用する */
export function applyThemeVars(target: HTMLElement, theme: BackgroundTheme): void {
  const tokens = getThemeTokens(theme);
  target.dataset.theme = theme;
  target.style.setProperty('--cn-canvas-bg', tokens.canvasBg);
  target.style.setProperty('--cn-outer-bg', tokens.outerBg);
  target.style.setProperty('--cn-surface', tokens.uiSurface);
  target.style.setProperty('--cn-surface-solid', tokens.uiSurfaceSolid);
  target.style.setProperty('--cn-border', tokens.uiBorder);
  target.style.setProperty('--cn-text', tokens.uiText);
  target.style.setProperty('--cn-text-muted', tokens.uiTextMuted);
  target.style.setProperty('--cn-hover', tokens.uiHover);
  target.style.setProperty('--cn-active-bg', tokens.uiActiveBg);
  target.style.setProperty('--cn-active-text', tokens.uiActiveText);
  target.style.setProperty('--cn-accent', tokens.accent);

  // iPadOS Safari のステータスバー背景色・ルート背景色をテーマと同期
  document.documentElement.style.backgroundColor = tokens.uiSurfaceSolid;
  document.body.style.backgroundColor = tokens.uiSurfaceSolid;
  const themeMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (themeMeta) {
    themeMeta.content = tokens.uiSurfaceSolid;
  }
}

/** index.html のデフォルト theme-color（白テーマの uiSurfaceSolid と一致） */
export const DEFAULT_THEME_COLOR = '#ffffff';

/**
 * applyThemeVars() が適用したルート背景色・theme-color メタデータを
 * デフォルトのライト／ホーム表示へリセットする。
 */
export function resetThemeVars(): void {
  document.documentElement.style.backgroundColor = '';
  document.body.style.backgroundColor = '';
  const themeMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (themeMeta) {
    themeMeta.content = DEFAULT_THEME_COLOR;
  }
}
