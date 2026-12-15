import type { ImageExportMode } from '../io/imageExporter';
import type { PdfPageScope } from '../io/pdfExporter';
import {
  clampStrength,
  DEFAULT_STABILIZER_CONFIG,
  type StabilizerConfig,
  type StabilizerMode,
} from '../pens/stabilizer';
import {
  safeStorageGet,
  safeStorageGetJson,
  safeStorageSet,
  safeStorageSetJson,
} from '../storage/localPrefs';
import type {
  BackgroundPattern,
  BackgroundTheme,
  BuiltinPenId,
  CoverPattern,
  PageOrientation,
  PageSizePreset,
  PenId,
} from '../types/note';

/** ツールバーのドック辺 */
export type DockEdge = 'top' | 'bottom' | 'left' | 'right';

/** ツールモード */
export type ToolMode = 'pen' | 'eraser' | 'lasso' | 'image' | 'hand';

/** ポップオーバーの種類 */
export type PopoverKind = 'none' | 'pen' | 'stabilizer' | 'eraser' | 'bg';

/** 自動保存ステータス（CanvasView.setSaveStatus の引数） */
export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error';

/** localStorage に保存するペン設定 */
export interface SavedPenPref {
  activePenId: PenId;
  penColor: string;
  widthsByPenId: Record<string, number>;
}

/** 旧名のエイリアス（移行互換） */
export type SavedPenPrefs = SavedPenPref;

const STORAGE_DOCK_KEY = 'canvasnote:toolbarDock';
const STORAGE_STABILIZER_CONFIG_KEY = 'canvasnote:stabilizerConfig';
const STORAGE_STABILIZER_KEY = 'canvasnote:stabilizerStrength';
const STORAGE_ERASER_RADIUS_KEY = 'canvasnote:eraserRadius';
const STORAGE_MULTITAP_KEY = 'canvasnote:multiFingerTapUndo';
const STORAGE_STRICT_PALM_KEY = 'canvasnote:strictPalmRejection';
const STORAGE_STYLUS_ONLY_KEY = 'canvasnote:stylusOnly';
const STORAGE_PEN_PREFS_KEY = 'canvasnote:penPrefs';

// ---- プリセット / 選択肢 ----

export const NORMAL_WIDTH_PRESETS = [
  { label: '極細', width: 1.2, dotPx: 3 },
  { label: '細', width: 1.8, dotPx: 5 },
  { label: '中', width: 2.6, dotPx: 7 },
  { label: '太', width: 4.0, dotPx: 10 },
  { label: '極太', width: 6.5, dotPx: 14 },
] as const;

export const HIGHLIGHTER_WIDTH_PRESETS = [
  { label: '極細', width: 8, dotPx: 6 },
  { label: '細', width: 12, dotPx: 9 },
  { label: '中', width: 16, dotPx: 12 },
  { label: '太', width: 22, dotPx: 15 },
  { label: '極太', width: 30, dotPx: 18 },
] as const;

export const PEN_COLORS = [
  { id: 'black', label: '黒', value: '#111827' },
  { id: 'red', label: '赤', value: '#ef4444' },
  { id: 'blue', label: '青', value: '#2563eb' },
  { id: 'green', label: '緑', value: '#16a34a' },
  { id: 'orange', label: 'オレンジ', value: '#f97316' },
] as const;

/** 手ブレ補正 3モード（ibisPaint / Goodnotes 型のシンプルな選択肢） */
export const STABILIZER_MODE_OPTIONS: { id: StabilizerMode; label: string; desc: string }[] = [
  { id: 'off', label: 'オフ', desc: '補正なし・遅延ゼロの生入力' },
  { id: 'realtime', label: 'リアルタイム', desc: '書きながら滑らかに（漢字の折れ角は保持）' },
  { id: 'after', label: 'あとから', desc: '描き中は遅延ゼロ・ペンを離した直後に整形' },
];

export const THEME_OPTIONS: { id: BackgroundTheme; label: string }[] = [
  { id: 'white', label: '白' },
  { id: 'cream', label: 'クリーム' },
  { id: 'dark', label: 'ダーク' },
];

export const PATTERN_OPTIONS: { id: BackgroundPattern; label: string }[] = [
  { id: 'blank', label: '無地' },
  { id: 'grid', label: '方眼' },
  { id: 'dot', label: 'ドット' },
  { id: 'ruled', label: '罫線' },
];

/** ツールバーの手ブレ補正バッジ表示ラベル */
export function getStabilizerBadgeLabel(cfg: StabilizerConfig): string {
  if (cfg.mode === 'off' || cfg.strength <= 0) return 'オフ';
  if (cfg.mode === 'after') return `後${cfg.strength}`;
  return `前${cfg.strength}`;
}

// ---- dataset 値用の型ガード（unsafe cast を避ける） ----

export function isDockEdge(value: string | undefined): value is DockEdge {
  return value === 'top' || value === 'bottom' || value === 'left' || value === 'right';
}

export function isToolMode(value: string | undefined): value is ToolMode {
  return (
    value === 'pen' ||
    value === 'eraser' ||
    value === 'lasso' ||
    value === 'image' ||
    value === 'hand'
  );
}

export function isPopoverKind(value: string | undefined): value is PopoverKind {
  return (
    value === 'none' ||
    value === 'pen' ||
    value === 'stabilizer' ||
    value === 'eraser' ||
    value === 'bg'
  );
}

export function isBackgroundTheme(value: string | undefined): value is BackgroundTheme {
  return value === 'white' || value === 'cream' || value === 'dark';
}

export function isBackgroundPattern(value: string | undefined): value is BackgroundPattern {
  return value === 'blank' || value === 'grid' || value === 'dot' || value === 'ruled';
}

export function isCoverPattern(value: string | undefined): value is CoverPattern {
  return value === 'solid' || value === 'grid' || value === 'band' || value === 'minimal';
}

export function isPageSizePreset(value: string | undefined): value is PageSizePreset {
  return (
    value === 'infinite' ||
    value === 'a4' ||
    value === 'b5' ||
    value === 'letter' ||
    value === 'custom'
  );
}

export function isPageOrientation(value: string | undefined): value is PageOrientation {
  return value === 'portrait' || value === 'landscape';
}

export function isStabilizerMode(value: string | undefined): value is StabilizerMode {
  return value === 'off' || value === 'realtime' || value === 'after';
}

export function isBuiltinPenId(value: string | undefined): value is BuiltinPenId {
  return (
    value === 'fountain' || value === 'millipen' || value === 'highlighter' || value === 'dashed'
  );
}

export type ExportFormat = 'pdf' | 'png' | 'jpeg';

export function isExportFormat(value: string | undefined): value is ExportFormat {
  return value === 'pdf' || value === 'png' || value === 'jpeg';
}

export function isImageExportMode(value: string | undefined): value is ImageExportMode {
  return value === 'print-white' || value === 'as-is' || value === 'transparent';
}

export function isPdfPageScope(value: string | undefined): value is PdfPageScope {
  return value === 'current' || value === 'all' || value === 'selected';
}

// ---- localStorage 永続化ヘルパー（safeStorage* 経由） ----

export function loadSavedDock(): DockEdge {
  const raw = safeStorageGet(STORAGE_DOCK_KEY);
  return raw !== null && isDockEdge(raw) ? raw : 'top';
}

export function saveDock(edge: DockEdge): void {
  safeStorageSet(STORAGE_DOCK_KEY, edge);
}

export function loadSavedStabilizerConfig(): StabilizerConfig {
  const parsed = safeStorageGetJson<
    (Partial<StabilizerConfig> & { preStrength?: number; postStrength?: number }) | null
  >(STORAGE_STABILIZER_CONFIG_KEY, null);
  if (parsed) {
    if (isStabilizerMode(parsed.mode)) {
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
  const legacy = safeStorageGet(STORAGE_STABILIZER_KEY);
  if (legacy !== null) {
    const n = clampStrength(Number(legacy));
    return { mode: n <= 0 ? 'off' : 'realtime', strength: n };
  }
  return { ...DEFAULT_STABILIZER_CONFIG };
}

export function saveStabilizerConfig(cfg: StabilizerConfig): void {
  safeStorageSetJson(STORAGE_STABILIZER_CONFIG_KEY, cfg);
}

export function loadSavedEraserRadius(): number {
  const raw = safeStorageGet(STORAGE_ERASER_RADIUS_KEY);
  if (raw !== null) {
    const n = Number(raw);
    if (Number.isFinite(n)) return Math.min(50, Math.max(6, Math.round(n)));
  }
  return 16;
}

export function saveEraserRadius(radius: number): void {
  safeStorageSet(STORAGE_ERASER_RADIUS_KEY, String(radius));
}

export function loadSavedMultiTap(): boolean {
  return safeStorageGet(STORAGE_MULTITAP_KEY) !== 'false';
}

export function saveMultiTap(enabled: boolean): void {
  safeStorageSet(STORAGE_MULTITAP_KEY, String(enabled));
}

export function loadSavedStrictPalm(): boolean {
  return safeStorageGet(STORAGE_STRICT_PALM_KEY) === 'true';
}

export function saveStrictPalm(enabled: boolean): void {
  safeStorageSet(STORAGE_STRICT_PALM_KEY, String(enabled));
}

/**
 * ペン専用モードの初期値・保存値を読み込む。
 * 未保存時は、スマートフォン相当（短辺 600px 未満かつ粗いポインタ）のみ指描画を既定にし、
 * iPad（短辺 744px 以上）や PC は従来通りペン専用（true）を維持する。
 */
export function loadSavedStylusOnly(): boolean {
  const raw = safeStorageGet(STORAGE_STYLUS_ONLY_KEY);
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (typeof window !== 'undefined') {
    const shortSide = Math.min(window.innerWidth, window.innerHeight);
    const isCoarsePointer =
      typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    if (shortSide > 0 && shortSide < 600 && isCoarsePointer) {
      return false;
    }
  }
  return true;
}

export function saveStylusOnly(enabled: boolean): void {
  safeStorageSet(STORAGE_STYLUS_ONLY_KEY, String(enabled));
}

export function loadSavedPenPrefs(): SavedPenPref {
  const fallback: SavedPenPref = { activePenId: 'fountain', penColor: '#111827', widthsByPenId: {} };
  const parsed = safeStorageGetJson<Partial<SavedPenPref> | null>(STORAGE_PEN_PREFS_KEY, null);
  if (!parsed) return fallback;
  return {
    activePenId: typeof parsed.activePenId === 'string' ? parsed.activePenId : 'fountain',
    penColor:
      typeof parsed.penColor === 'string' && parsed.penColor ? parsed.penColor : '#111827',
    widthsByPenId:
      parsed.widthsByPenId && typeof parsed.widthsByPenId === 'object'
        ? parsed.widthsByPenId
        : {},
  };
}

export function savePenPrefs(prefs: SavedPenPref): void {
  safeStorageSetJson(STORAGE_PEN_PREFS_KEY, prefs);
}
