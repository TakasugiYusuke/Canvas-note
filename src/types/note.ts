/**
 * CanvasNote 共通データモデル（唯一の正 / Single Source of Truth）
 *
 * 保存形式・描画エンジン・編集ツール・PDF出力のすべてがこの型定義を参照する。
 * MVP の無限キャンバス（mode: 'infinite'）と
 * Phase 2 のページ型ノート（mode: 'paged'）の両方を同一スキーマで扱う。
 */

export const NOTE_SCHEMA_VERSION = 1;

/** ノートモード（無限キャンバス / ページ型ノート） */
export type NotebookMode = 'infinite' | 'paged';

/** 背景テーマ */
export type BackgroundTheme = 'white' | 'cream' | 'dark';

/** 背景パターン */
export type BackgroundPattern = 'blank' | 'grid' | 'dot' | 'ruled';

/** ペン種ID（PEN_REGISTRY での拡張を許容しつつ初期4種を補完） */
export type BuiltinPenId = 'fountain' | 'millipen' | 'highlighter' | 'dashed';
export type PenId = BuiltinPenId | (string & {});

/** ユーザーが作成・保存できるカスタムペンプロファイル */
export interface CustomPenProfile {
  id: string;
  label: string;
  baseStyle: BuiltinPenId;
  defaultWidth: number;
  defaultOpacity: number;
  /** 筆圧による強弱 (0.0 〜 1.0) */
  pressureSensitivity: number;
  /** 筆記速度による細り (0.0 〜 1.0) */
  velocitySensitivity: number;
  /** 入り抜きの鋭さ・テーパー (0.0 〜 1.0) */
  tipSharpness: number;
}

/** ノート表紙の柄パターン */
export type CoverPattern = 'solid' | 'grid' | 'band' | 'minimal';

/** ノート表紙設定（A方式: ホームで表紙表示し、開くと即1ページ目から筆記可能） */
export interface NotebookCover {
  enabled: boolean;
  /** 表紙ベースカラー（CSSカラー） */
  color: string;
  pattern: CoverPattern;
  /** カスタム表紙画像（リサイズ圧縮済み Data URL、省略時はカラー×柄） */
  imageDataUrl?: string;
}

/** フォルダ（無制限ネスト階層対応） */
export interface Folder {
  id: string;
  name: string;
  /** 親フォルダID（ルート直下は null） */
  parentId: string | null;
  /** フォルダアクセントカラー */
  color: string;
  order: number;
  createdAt: number;
  updatedAt: number;
}

/** Googleドライブ同期用メタ情報（Dexie syncMeta テーブル） */
export interface SyncMetaRecord {
  id: string;
  kind: 'notebook' | 'folders';
  driveFileId: string;
  lastSyncedUpdatedAt: number;
  lastSyncedAt: number;
}

/** 削除同期用トゥームストーン（Dexie deletedItems テーブル） */
export interface DeletedItemRecord {
  id: string;
  kind: 'notebook' | 'folder';
  deletedAt: number;
}

/** ページサイズプリセット（無限キャンバス時は 'infinite'） */
export type PageSizePreset = 'infinite' | 'a4' | 'b5' | 'letter' | 'custom';

/** 用紙の向き */
export type PageOrientation = 'portrait' | 'landscape';

/** 定型用紙プリセットの基準寸法（96dpi 相当・縦向き基準 px） */
export const PAGE_SIZE_PRESETS: Record<
  Exclude<PageSizePreset, 'infinite' | 'custom'>,
  { label: string; width: number; height: number }
> = {
  a4: { label: 'A4', width: 794, height: 1123 },
  b5: { label: 'B5', width: 688, height: 972 },
  letter: { label: 'Letter', width: 816, height: 1056 },
};

/** プリセットと向きから用紙幅・高さを計算する */
export function getPageDimensions(
  preset: Exclude<PageSizePreset, 'infinite' | 'custom'>,
  orientation: PageOrientation = 'portrait',
): { width: number; height: number } {
  const base = PAGE_SIZE_PRESETS[preset];
  return orientation === 'landscape'
    ? { width: base.height, height: base.width }
    : { width: base.width, height: base.height };
}

/** ビューポートカリング・当たり判定用のバウンディングボックス（ワールド座標） */
export interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** ストロークを構成する1サンプリング点（ワールド座標） */
export interface StrokePoint {
  x: number;
  y: number;
  /** 筆圧（0.0 〜 1.0、非対応デバイス時は 0.5 を既定） */
  pressure: number;
  /** 入力タイムスタンプ（ms） */
  timestamp: number;
}

/** 1本の手書きストローク */
export interface Stroke {
  id: string;
  penId: PenId;
  /** カスタムペン描画時のプロファイルスナップショット（他端末同期時の再現用） */
  penProfile?: CustomPenProfile;
  /** CSSカラー文字列（例: '#111827'） */
  color: string;
  /** 基準線幅（ワールド座標 px） */
  width: number;
  /** 描画時のカメラズーム（省略時は 1 = 旧ストローク） */
  drawZoom?: number;
  /** 不透明度（0.0 〜 1.0） */
  opacity: number;
  /** 座標点列 */
  points: StrokePoint[];
  /** カリング・選択判定用のキャッシュ済みBBox */
  bbox: BBox;
  createdAt: number;
  updatedAt: number;
}

/** 配置アセットの種類 */
export type AssetKind = 'image' | 'pdf-page';

/** キャンバス上に配置された画像またはPDF展開ページ */
export interface Asset {
  id: string;
  kind: AssetKind;
  /** ワールド座標上の配置位置とサイズ */
  x: number;
  y: number;
  width: number;
  height: number;
  mimeType: string;
  /** IndexedDB の assetBlobs テーブル参照キー */
  blobKey?: string;
  /** 軽量データやフォールバック用の Data URL */
  dataUrl?: string;
  /** 読み込み元ファイル名 */
  sourceName?: string;
  /** PDF読み込み時の元ページ番号（1始まり） */
  pageNumber?: number;
  createdAt: number;
}

/** 背景テーマ・パターン設定 */
export interface BackgroundSettings {
  theme: BackgroundTheme;
  pattern: BackgroundPattern;
  /** 方眼・ドット・罫線の間隔（ワールド座標 px） */
  gridSize: number;
}

/** カメラ位置・ズーム・回転状態 */
export interface CameraState {
  x: number;
  y: number;
  zoom: number;
  /** キャンバス回転角（ラジアン、省略時は 0） */
  rotation?: number;
}

/** ページ（無限キャンバス時は1ページ、ページ型ノート時は複数ページ） */
export interface Page {
  id: string;
  order: number;
  sizePreset: PageSizePreset;
  /** 用紙の向き（ページ型ノート時） */
  orientation?: PageOrientation;
  /** ページ型ノート時の用紙幅（無限キャンバス時は未指定） */
  width?: number;
  /** ページ型ノート時の用紙高さ（無限キャンバス時は未指定） */
  height?: number;
  /** ページ単位の罫線パターン上書き（省略時はノート共通設定を継承） */
  backgroundPatternOverride?: BackgroundPattern;
  strokes: Stroke[];
  assets: Asset[];
  camera: CameraState;
  createdAt: number;
  updatedAt: number;
}

/** ノート本体 */
export interface Notebook {
  id: string;
  title: string;
  mode: NotebookMode;
  background: BackgroundSettings;
  /** 表紙デザイン設定（省略時は表紙なし扱い） */
  cover?: NotebookCover;
  /** 所属フォルダID（未分類・ルート直下は null / undefined） */
  folderId?: string | null;
  /** お気に入りフラグ */
  isFavorite?: boolean;
  pages: Page[];
  activePageId: string;
  createdAt: number;
  updatedAt: number;
  schemaVersion: number;
}

/** ノート一覧表示用の軽量サマリー */
export interface NotebookSummary {
  id: string;
  title: string;
  mode: NotebookMode;
  background: BackgroundSettings;
  folderId?: string | null;
  isFavorite?: boolean;
  pageCount: number;
  strokeCount: number;
  assetCount: number;
  createdAt: number;
  updatedAt: number;
}

/** ID生成ヘルパー（オフライン環境・HTTPローカル開発でも安全に動作） */
export function generateId(prefix = 'id'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

/** 標準の方眼・罫線間隔（96dpi で 5mm 相当: 18.9px → 19px、一般的なB5方眼ノート準拠） */
export const DEFAULT_GRID_SIZE = 19;

/** 旧デフォルトの方眼間隔（既存ノートの自動移行判定用） */
export const LEGACY_DEFAULT_GRID_SIZE = 32;

export function createDefaultBackground(): BackgroundSettings {
  return {
    theme: 'white',
    pattern: 'grid',
    gridSize: DEFAULT_GRID_SIZE,
  };
}

export function createDefaultCamera(): CameraState {
  return {
    x: 0,
    y: 0,
    zoom: 1,
  };
}

/** 点列と線幅余白から BBox を計算する */
export function computeStrokeBBox(points: StrokePoint[], padding = 0): BBox {
  if (points.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const pt of points) {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }

  return {
    minX: minX - padding,
    minY: minY - padding,
    maxX: maxX + padding,
    maxY: maxY + padding,
  };
}

/** ページに適用される最終的な背景設定を解決する（ページ別パターン上書き対応） */
export function resolvePageBackground(
  notebookBg: BackgroundSettings,
  page: Pick<Page, 'backgroundPatternOverride'>,
): BackgroundSettings {
  if (!page.backgroundPatternOverride) {
    return notebookBg;
  }
  return {
    ...notebookBg,
    pattern: page.backgroundPatternOverride,
  };
}

export interface CreatePageOptions {
  sizePreset?: PageSizePreset;
  orientation?: PageOrientation;
  width?: number;
  height?: number;
  backgroundPatternOverride?: BackgroundPattern;
}

/** 空のページを生成する */
export function createEmptyPage(
  order = 0,
  mode: NotebookMode = 'infinite',
  options?: CreatePageOptions,
): Page {
  const now = Date.now();
  const isPaged = mode === 'paged';
  const orientation: PageOrientation = options?.orientation ?? 'portrait';

  let sizePreset: PageSizePreset = options?.sizePreset ?? (isPaged ? 'a4' : 'infinite');
  let width: number | undefined = options?.width;
  let height: number | undefined = options?.height;

  if (isPaged && sizePreset === 'infinite') {
    sizePreset = 'a4';
  }
  if (isPaged) {
    if (sizePreset === 'a4' || sizePreset === 'b5' || sizePreset === 'letter') {
      const dims = getPageDimensions(sizePreset, orientation);
      width = width ?? dims.width;
      height = height ?? dims.height;
    } else {
      width = width ?? 794;
      height = height ?? 1123;
    }
  } else {
    sizePreset = 'infinite';
    width = undefined;
    height = undefined;
  }

  return {
    id: generateId('page'),
    order,
    sizePreset,
    orientation: isPaged ? orientation : undefined,
    width,
    height,
    backgroundPatternOverride: options?.backgroundPatternOverride,
    strokes: [],
    assets: [],
    camera: createDefaultCamera(),
    createdAt: now,
    updatedAt: now,
  };
}

export function createDefaultCover(mode: NotebookMode): NotebookCover {
  return {
    enabled: mode === 'paged',
    color: '#1e293b',
    pattern: 'band',
  };
}

/** 新規フォルダを生成する */
export function createEmptyFolder(options: {
  name: string;
  parentId?: string | null;
  color?: string;
  order?: number;
}): Folder {
  const now = Date.now();
  return {
    id: generateId('fld'),
    name: options.name.trim() || '新しいフォルダ',
    parentId: options.parentId ?? null,
    color: options.color ?? '#2563eb',
    order: options.order ?? 0,
    createdAt: now,
    updatedAt: now,
  };
}

/** 新規ノートを生成する */
export function createEmptyNotebook(options?: {
  title?: string;
  mode?: NotebookMode;
  background?: Partial<BackgroundSettings>;
  cover?: NotebookCover;
  folderId?: string | null;
  isFavorite?: boolean;
  pageSizePreset?: PageSizePreset;
  pageOrientation?: PageOrientation;
}): Notebook {
  const now = Date.now();
  const mode: NotebookMode = options?.mode ?? 'infinite';
  const firstPage = createEmptyPage(0, mode, {
    sizePreset: options?.pageSizePreset,
    orientation: options?.pageOrientation,
  });
  const defaultBg = createDefaultBackground();

  return {
    id: generateId('nb'),
    title: options?.title?.trim() || '無題のノート',
    mode,
    background: {
      theme: options?.background?.theme ?? defaultBg.theme,
      pattern: options?.background?.pattern ?? defaultBg.pattern,
      gridSize: options?.background?.gridSize ?? defaultBg.gridSize,
    },
    cover: options?.cover ?? createDefaultCover(mode),
    folderId: options?.folderId ?? null,
    isFavorite: options?.isFavorite ?? false,
    pages: [firstPage],
    activePageId: firstPage.id,
    createdAt: now,
    updatedAt: now,
    schemaVersion: NOTE_SCHEMA_VERSION,
  };
}

/** Notebook から一覧用サマリーを生成する */
export function toNotebookSummary(notebook: Notebook): NotebookSummary {
  let strokeCount = 0;
  let assetCount = 0;
  for (const page of notebook.pages) {
    strokeCount += page.strokes.length;
    assetCount += page.assets.length;
  }
  return {
    id: notebook.id,
    title: notebook.title,
    mode: notebook.mode,
    background: notebook.background,
    folderId: notebook.folderId ?? null,
    isFavorite: Boolean(notebook.isFavorite),
    pageCount: notebook.pages.length,
    strokeCount,
    assetCount,
    createdAt: notebook.createdAt,
    updatedAt: notebook.updatedAt,
  };
}
