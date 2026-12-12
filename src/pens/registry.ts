import {
  generateId,
  type BackgroundTheme,
  type BuiltinPenId,
  type CustomPenProfile,
  type PenId,
  type Stroke,
  type StrokePoint,
} from '../types/note';
import { resolveInkColor } from '../ui/theme';

const STORAGE_CUSTOM_PENS_KEY = 'canvasnote:customPens';

export interface PenDefinition {
  id: PenId;
  label: string;
  baseStyle: BuiltinPenId;
  defaultWidth: number;
  defaultOpacity: number;
  pressureSensitive: boolean;
  isCustom?: boolean;
  profile?: CustomPenProfile;
  /** ツールバー表示用SVGパス */
  iconSvg: string;
  render: (ctx: CanvasRenderingContext2D, stroke: Stroke, theme: BackgroundTheme) => void;
}

const PEN_ICONS: Record<BuiltinPenId, string> = {
  fountain:
    '<path d="M12 19l7-7 3 3-7 7-3-3z"></path><path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"></path><path d="M2 2l7.586 7.586"></path><circle cx="11" cy="11" r="1.5"></circle>',
  millipen:
    '<path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path>',
  highlighter:
    '<path d="M9 11l-6 6v3h9l3-3"></path><path d="M22 12l-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"></path>',
  dashed:
    '<line x1="3" y1="12" x2="7" y2="12"></line><line x1="10" y1="12" x2="14" y2="12"></line><line x1="17" y1="12" x2="21" y2="12"></line>',
};

/** 確定済みストロークのアウトライン Path2D キャッシュ（再描画を1回の ctx.fill() に高速化） */
const outlinePathCache = new WeakMap<
  Stroke,
  { pointCount: number; width: number; key: string; path: Path2D }
>();

/** 二次ベジェ曲線で一定幅の滑らかなパスを描画する（マーカー・破線・筆圧OFF向け） */
function drawSmoothConstantWidth(ctx: CanvasRenderingContext2D, stroke: Stroke): void {
  const { points } = stroke;
  if (points.length === 1) {
    const p = points[0];
    ctx.beginPath();
    ctx.arc(p.x, p.y, Math.max(0.5, stroke.width * 0.5), 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  ctx.lineWidth = stroke.width;
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let i = 1; i < points.length - 1; i++) {
    const curr = points[i];
    const next = points[i + 1];
    ctx.quadraticCurveTo(curr.x, curr.y, (curr.x + next.x) * 0.5, (curr.y + next.y) * 0.5);
  }
  const last = points[points.length - 1];
  ctx.lineTo(last.x, last.y);
  ctx.stroke();
}

/**
 * perfect-freehand 方式の可変幅アウトラインポリゴン（Path2D）を生成する。
 * - 距離（Arc-Length）ベースの滑らかな入り抜きテーパー（240Hz/60Hz で同一の見た目）
 * - 筆圧＋速度を距離・時間で安定平滑化し、漢字が潰れない上品な強弱（0.58〜1.18倍）
 * - 左右法線オフセット＋半円キャップ＋二次ベジェ中点接続で段差ゼロの1ポリゴンを構築
 */
function buildVariableWidthOutlinePath(
  points: StrokePoint[],
  baseWidth: number,
  params: {
    pressureSensitivity: number;
    velocitySensitivity: number;
    tipSharpness: number;
  },
): Path2D {
  const path = new Path2D();
  const n = points.length;
  if (n === 0) return path;

  const pSens = Math.min(1, Math.max(0, params.pressureSensitivity));
  const vSens = Math.min(1, Math.max(0, params.velocitySensitivity));
  const taper = Math.min(1, Math.max(0, params.tipSharpness));

  // 1点のみのストローク（点・句読点）
  if (n === 1) {
    const p = points[0];
    const pNorm = Math.min(1, Math.max(0.08, p.pressure));
    const r = Math.max(0.4, baseWidth * (0.8 + pNorm * 0.3 * pSens) * 0.5);
    path.arc(p.x, p.y, r, 0, Math.PI * 2);
    return path;
  }

  // 近接しすぎる重複点を間引いて法線計算を安定させる
  const clean: StrokePoint[] = [points[0]];
  const minDist = Math.max(0.25, baseWidth * 0.08);
  for (let i = 1; i < n; i++) {
    const prev = clean[clean.length - 1];
    const curr = points[i];
    if (Math.hypot(curr.x - prev.x, curr.y - prev.y) >= minDist || i === n - 1) {
      clean.push(curr);
    }
  }
  const m = clean.length;
  if (m === 1) {
    const p = clean[0];
    const r = Math.max(0.4, baseWidth * 0.45);
    path.arc(p.x, p.y, r, 0, Math.PI * 2);
    return path;
  }

  // 1. 累積弧長（Arc-Length）を計算
  const cumLen = new Float64Array(m);
  for (let i = 1; i < m; i++) {
    cumLen[i] =
      cumLen[i - 1] + Math.hypot(clean[i].x - clean[i - 1].x, clean[i].y - clean[i - 1].y);
  }
  const totalLen = cumLen[m - 1];
  if (totalLen < 0.2) {
    const r = Math.max(0.4, baseWidth * 0.45);
    path.arc(clean[0].x, clean[0].y, r, 0, Math.PI * 2);
    return path;
  }

  // 2. 各点の半径を算出（距離ベーステーパー＋平滑化筆圧・速度）
  const radii = new Float64Array(m);
  const startTaperLen = Math.min(totalLen * 0.22, baseWidth * (1.8 + taper * 1.4));
  const endTaperLen = Math.min(totalLen * 0.38, baseWidth * (2.5 + taper * 3.8));

  let smoothedSpeed = 0.35;
  let smoothedPressure = clean[0].pressure;
  let prevRadius = baseWidth * 0.46;

  for (let i = 0; i < m; i++) {
    const curr = clean[i];
    if (i > 0) {
      const segDist = cumLen[i] - cumLen[i - 1];
      const dt = Math.max(2, curr.timestamp - clean[i - 1].timestamp);
      const rawSpeed = Math.min(2.4, segDist / dt);
      smoothedSpeed = smoothedSpeed * 0.8 + rawSpeed * 0.2;
    }
    smoothedPressure = smoothedPressure * 0.68 + curr.pressure * 0.32;

    const pClamped = Math.min(1, Math.max(0.05, smoothedPressure));
    const pFactor = 1 + (pClamped - 0.45) * (0.5 * pSens);

    const speedNorm = Math.min(1, smoothedSpeed / 1.45);
    const vFactor = 1 + (0.08 - speedNorm * 0.34) * vSens;

    // 距離（Arc-Length）ベースの自然な入り抜きテーパー
    let taperFactor = 1;
    if (taper > 0.01 && totalLen > baseWidth * 1.2) {
      const distFromStart = cumLen[i];
      const distFromEnd = totalLen - cumLen[i];
      if (startTaperLen > 0.1 && distFromStart < startTaperLen) {
        const u = distFromStart / startTaperLen;
        const ease = u * (2 - u); // easeOutQuad
        taperFactor = Math.min(taperFactor, 1 - 0.28 * taper * (1 - ease));
      }
      if (endTaperLen > 0.1 && distFromEnd < endTaperLen) {
        const u = distFromEnd / endTaperLen;
        const ease = u * (2 - u);
        taperFactor = Math.min(taperFactor, 1 - 0.68 * taper * (1 - ease));
      }
    }

    const combined = Math.max(0.55, Math.min(1.18, pFactor * vFactor)) * taperFactor;
    const rawR = Math.max(0.28, baseWidth * combined * 0.5);
    const smoothR = i === 0 ? rawR : prevRadius * 0.55 + rawR * 0.45;
    radii[i] = smoothR;
    prevRadius = smoothR;
  }

  // 3. 各点の接線・法線から左右オフセット輪郭点を生成
  const leftPts: { x: number; y: number }[] = new Array(m);
  const rightPts: { x: number; y: number }[] = new Array(m);

  let lastTx = 1;
  let lastTy = 0;

  for (let i = 0; i < m; i++) {
    let tx: number;
    let ty: number;
    if (i === 0) {
      tx = clean[1].x - clean[0].x;
      ty = clean[1].y - clean[0].y;
    } else if (i === m - 1) {
      tx = clean[m - 1].x - clean[m - 2].x;
      ty = clean[m - 1].y - clean[m - 2].y;
    } else {
      tx = clean[i + 1].x - clean[i - 1].x;
      ty = clean[i + 1].y - clean[i - 1].y;
    }
    const len = Math.hypot(tx, ty);
    if (len > 0.0001) {
      tx /= len;
      ty /= len;
      lastTx = tx;
      lastTy = ty;
    } else {
      tx = lastTx;
      ty = lastTy;
    }

    // 法線ベクトル (-ty, tx)
    const nx = -ty;
    const ny = tx;
    const r = radii[i];
    leftPts[i] = { x: clean[i].x + nx * r, y: clean[i].y + ny * r };
    rightPts[i] = { x: clean[i].x - nx * r, y: clean[i].y - ny * r };
  }

  // 4. 始点キャップ・終点キャップを含む閉じた輪郭点列を組み立てる
  const outline: { x: number; y: number }[] = [];

  // 始点半円キャップ（rightPts[0] -> leftPts[0]）
  const startCenter = clean[0];
  const startR = radii[0];
  const startAngle = Math.atan2(rightPts[0].y - startCenter.y, rightPts[0].x - startCenter.x);
  const capSteps = 4;
  for (let k = 0; k <= capSteps; k++) {
    const a = startAngle + (Math.PI * k) / capSteps;
    outline.push({
      x: startCenter.x + Math.cos(a) * startR,
      y: startCenter.y + Math.sin(a) * startR,
    });
  }

  // 左輪郭（始点 -> 終点）
  for (let i = 1; i < m - 1; i++) {
    outline.push(leftPts[i]);
  }

  // 終点半円キャップ（leftPts[m-1] -> rightPts[m-1]）
  const endCenter = clean[m - 1];
  const endR = radii[m - 1];
  const endAngle = Math.atan2(leftPts[m - 1].y - endCenter.y, leftPts[m - 1].x - endCenter.x);
  for (let k = 0; k <= capSteps; k++) {
    const a = endAngle + (Math.PI * k) / capSteps;
    outline.push({
      x: endCenter.x + Math.cos(a) * endR,
      y: endCenter.y + Math.sin(a) * endR,
    });
  }

  // 右輪郭（終点 -> 始点）
  for (let i = m - 2; i >= 1; i--) {
    outline.push(rightPts[i]);
  }

  // 5. 二次ベジェ中点接続で滑らかな閉曲線 Path2D を生成
  const len = outline.length;
  if (len < 3) return path;

  const firstMidX = (outline[len - 1].x + outline[0].x) * 0.5;
  const firstMidY = (outline[len - 1].y + outline[0].y) * 0.5;
  path.moveTo(firstMidX, firstMidY);

  for (let i = 0; i < len; i++) {
    const curr = outline[i];
    const next = outline[(i + 1) % len];
    const midX = (curr.x + next.x) * 0.5;
    const midY = (curr.y + next.y) * 0.5;
    path.quadraticCurveTo(curr.x, curr.y, midX, midY);
  }
  path.closePath();
  return path;
}

function drawOutlineFilledStroke(
  ctx: CanvasRenderingContext2D,
  stroke: Stroke,
  params: {
    pressureSensitivity: number;
    velocitySensitivity: number;
    tipSharpness: number;
  },
): void {
  const cacheKey = `${params.pressureSensitivity.toFixed(2)}:${params.velocitySensitivity.toFixed(2)}:${params.tipSharpness.toFixed(2)}`;
  const cached = outlinePathCache.get(stroke);
  let path: Path2D;
  if (
    cached &&
    cached.pointCount === stroke.points.length &&
    cached.width === stroke.width &&
    cached.key === cacheKey
  ) {
    path = cached.path;
  } else {
    path = buildVariableWidthOutlinePath(stroke.points, stroke.width, params);
    outlinePathCache.set(stroke, {
      pointCount: stroke.points.length,
      width: stroke.width,
      key: cacheKey,
      path,
    });
  }
  ctx.fill(path);
}

function renderWithProfile(
  ctx: CanvasRenderingContext2D,
  stroke: Stroke,
  theme: BackgroundTheme,
  profile: {
    baseStyle: BuiltinPenId;
    pressureSensitivity: number;
    velocitySensitivity: number;
    tipSharpness: number;
  },
): void {
  const color = resolveInkColor(stroke.color, theme);
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;

  if (profile.baseStyle === 'highlighter') {
    ctx.globalAlpha = Math.min(0.45, stroke.opacity);
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';
    drawSmoothConstantWidth(ctx, stroke);
    ctx.restore();
    return;
  }

  if (profile.baseStyle === 'dashed') {
    ctx.globalAlpha = stroke.opacity;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.setLineDash([Math.max(6, stroke.width * 2.6), Math.max(5, stroke.width * 2.2)]);
    drawSmoothConstantWidth(ctx, stroke);
    ctx.restore();
    return;
  }

  ctx.globalAlpha = stroke.opacity;

  if (profile.baseStyle === 'fountain') {
    drawOutlineFilledStroke(ctx, stroke, {
      pressureSensitivity: profile.pressureSensitivity,
      velocitySensitivity: profile.velocitySensitivity,
      tipSharpness: profile.tipSharpness,
    });
  } else {
    // ミリペンも筆圧ON時は滑らかなアウトライン塗りつぶし（カクつきゼロ）
    if (profile.pressureSensitivity > 0.05) {
      drawOutlineFilledStroke(ctx, stroke, {
        pressureSensitivity: profile.pressureSensitivity * 0.45,
        velocitySensitivity: 0,
        tipSharpness: 0.12,
      });
    } else {
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      drawSmoothConstantWidth(ctx, stroke);
    }
  }
  ctx.restore();
}

export const PEN_REGISTRY: Record<BuiltinPenId, PenDefinition> = {
  fountain: {
    id: 'fountain',
    label: '万年筆',
    baseStyle: 'fountain',
    defaultWidth: 2.6,
    defaultOpacity: 1,
    pressureSensitive: true,
    iconSvg: PEN_ICONS.fountain,
    render(ctx, stroke, theme) {
      renderWithProfile(ctx, stroke, theme, {
        baseStyle: 'fountain',
        pressureSensitivity: 0.65,
        velocitySensitivity: 0.45,
        tipSharpness: 0.55,
      });
    },
  },

  millipen: {
    id: 'millipen',
    label: 'ミリペン',
    baseStyle: 'millipen',
    defaultWidth: 2.8,
    defaultOpacity: 1,
    pressureSensitive: true,
    iconSvg: PEN_ICONS.millipen,
    render(ctx, stroke, theme) {
      renderWithProfile(ctx, stroke, theme, {
        baseStyle: 'millipen',
        pressureSensitivity: 0.6,
        velocitySensitivity: 0,
        tipSharpness: 0.1,
      });
    },
  },

  highlighter: {
    id: 'highlighter',
    label: 'マーカー',
    baseStyle: 'highlighter',
    defaultWidth: 16,
    defaultOpacity: 0.34,
    pressureSensitive: false,
    iconSvg: PEN_ICONS.highlighter,
    render(ctx, stroke, theme) {
      renderWithProfile(ctx, stroke, theme, {
        baseStyle: 'highlighter',
        pressureSensitivity: 0,
        velocitySensitivity: 0,
        tipSharpness: 0,
      });
    },
  },

  dashed: {
    id: 'dashed',
    label: '破線',
    baseStyle: 'dashed',
    defaultWidth: 3,
    defaultOpacity: 1,
    pressureSensitive: false,
    iconSvg: PEN_ICONS.dashed,
    render(ctx, stroke, theme) {
      renderWithProfile(ctx, stroke, theme, {
        baseStyle: 'dashed',
        pressureSensitivity: 0,
        velocitySensitivity: 0,
        tipSharpness: 0,
      });
    },
  },
};

const customPenMap = new Map<string, PenDefinition>();

function toCustomPenDefinition(profile: CustomPenProfile): PenDefinition {
  return {
    id: profile.id,
    label: profile.label,
    baseStyle: profile.baseStyle,
    defaultWidth: profile.defaultWidth,
    defaultOpacity: profile.defaultOpacity,
    pressureSensitive: profile.pressureSensitivity > 0.05,
    isCustom: true,
    profile,
    iconSvg: PEN_ICONS[profile.baseStyle] ?? PEN_ICONS.fountain,
    render(ctx, stroke, theme) {
      const effective = stroke.penProfile ?? profile;
      renderWithProfile(ctx, stroke, theme, effective);
    },
  };
}

function loadCustomPensFromStorage(): void {
  customPenMap.clear();
  try {
    const raw = localStorage.getItem(STORAGE_CUSTOM_PENS_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as CustomPenProfile[];
    if (!Array.isArray(parsed)) return;
    for (const p of parsed) {
      if (p && typeof p.id === 'string' && typeof p.label === 'string') {
        customPenMap.set(p.id, toCustomPenDefinition(p));
      }
    }
  } catch {
    // ignore
  }
}

function persistCustomPens(): void {
  try {
    const list: CustomPenProfile[] = [];
    for (const def of customPenMap.values()) {
      if (def.profile) list.push(def.profile);
    }
    localStorage.setItem(STORAGE_CUSTOM_PENS_KEY, JSON.stringify(list));
  } catch {
    // ignore
  }
}

loadCustomPensFromStorage();

export const PEN_LIST: PenDefinition[] = Object.values(PEN_REGISTRY);

/** ビルトインペン＋ユーザー追加カスタムペンの全一覧を返す */
export function getAllPens(): PenDefinition[] {
  return [...PEN_LIST, ...customPenMap.values()];
}

/** 新しいカスタムペンを作成・永続化して返す */
export function addCustomPen(input: Omit<CustomPenProfile, 'id'>): PenDefinition {
  const profile: CustomPenProfile = {
    ...input,
    id: generateId('cpen'),
    label: input.label.trim() || 'マイペン',
  };
  const def = toCustomPenDefinition(profile);
  customPenMap.set(profile.id, def);
  persistCustomPens();
  return def;
}

/** カスタムペンを削除する */
export function removeCustomPen(penId: string): void {
  if (customPenMap.delete(penId)) {
    persistCustomPens();
  }
}

export function getPenDefinition(penId: PenId, fallbackProfile?: CustomPenProfile): PenDefinition {
  if (penId in PEN_REGISTRY) {
    return PEN_REGISTRY[penId as BuiltinPenId];
  }
  const custom = customPenMap.get(penId);
  if (custom) return custom;
  if (fallbackProfile) {
    return toCustomPenDefinition(fallbackProfile);
  }
  return PEN_REGISTRY.fountain;
}
