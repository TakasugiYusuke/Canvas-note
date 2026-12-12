import {
  generateId,
  type BackgroundTheme,
  type BuiltinPenId,
  type CustomPenProfile,
  type PenId,
  type Stroke,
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
  // 万年筆ニブ（ペン先）モチーフ
  fountain:
    '<path d="M12 19l7-7 3 3-7 7-3-3z"></path><path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"></path><path d="M2 2l7.586 7.586"></path><circle cx="11" cy="11" r="1.5"></circle>',
  millipen:
    '<path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path>',
  highlighter:
    '<path d="M9 11l-6 6v3h9l3-3"></path><path d="M22 12l-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"></path>',
  dashed:
    '<line x1="3" y1="12" x2="7" y2="12"></line><line x1="10" y1="12" x2="14" y2="12"></line><line x1="17" y1="12" x2="21" y2="12"></line>',
};

/** 二次ベジェ曲線で一定幅の滑らかなパスを描画する */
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
 * GoodNotes 風の万年筆（筆圧 × 速度 × 繊細な入り抜き）描画。
 * - 速度・筆圧を強くローパス平滑化し、日本語の細かい漢字でも太さが暴れず潰れない上品な強弱（0.65〜1.18倍）にする
 * - 隣接セグメントの線幅差が小さい箇所を1パスへ結合し、描画コストを大幅に削減する
 */
function drawFountainStroke(
  ctx: CanvasRenderingContext2D,
  stroke: Stroke,
  params: {
    pressureSensitivity: number;
    velocitySensitivity: number;
    tipSharpness: number;
  },
): void {
  const { points } = stroke;
  const n = points.length;
  if (n === 0) return;

  const pSens = Math.min(1, Math.max(0, params.pressureSensitivity));
  const vSens = Math.min(1, Math.max(0, params.velocitySensitivity));
  const taper = Math.min(1, Math.max(0, params.tipSharpness));

  if (n === 1) {
    const p = points[0];
    const pNorm = Math.min(1, Math.max(0.1, p.pressure));
    const w = Math.max(0.5, stroke.width * (0.85 + pNorm * 0.25 * pSens));
    ctx.beginPath();
    ctx.arc(p.x, p.y, w * 0.5, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  // 1. 各点のターゲット幅を算出（強いローパス平滑化でボコボコ感を完全に排除）
  const widths = new Float32Array(n);
  let smoothedSpeed = 0.35;
  let smoothedPressure = points[0].pressure;
  let prevWidth = stroke.width * 0.92;

  for (let i = 0; i < n; i++) {
    const curr = points[i];
    if (i > 0) {
      const prev = points[i - 1];
      const dist = Math.hypot(curr.x - prev.x, curr.y - prev.y);
      const dt = Math.max(4, curr.timestamp - prev.timestamp); // 120Hz/240Hz の微小 dt スパイクを抑止
      const rawSpeed = Math.min(2.2, dist / dt);
      smoothedSpeed = smoothedSpeed * 0.82 + rawSpeed * 0.18;
    }
    smoothedPressure = smoothedPressure * 0.72 + curr.pressure * 0.28;

    // 筆圧係数（落ち着いた上品な強弱）
    const pClamped = Math.min(1, Math.max(0.08, smoothedPressure));
    const pFactor = 1 + (pClamped - 0.45) * (0.48 * pSens);

    // 速度係数（速く払う画だけスッと細くなり、漢字が潰れにくい）
    const speedNorm = Math.min(1, smoothedSpeed / 1.5);
    const vFactor = 1 + (0.1 - speedNorm * 0.36) * vSens;

    // 入り抜きテーパー（書き始めはしっかり芯を出し、書き終わりの払いを綺麗に抜く）
    let taperFactor = 1;
    if (taper > 0.01 && n >= 5) {
      const startProgress = Math.min(1, (i + 0.8) / 2.2);
      const endProgress = Math.min(1, (n - 1 - i) / 3.2);
      const startFactor = 1 - 0.22 * taper * (1 - startProgress);
      const endFactor = 1 - 0.48 * taper * (1 - endProgress);
      taperFactor = Math.min(startFactor, endFactor);
    }

    const combined = Math.max(0.58, Math.min(1.18, pFactor * vFactor)) * taperFactor;
    const targetW = Math.max(0.5, stroke.width * combined);
    const smoothW = i === 0 ? targetW : prevWidth * 0.65 + targetW * 0.35;
    widths[i] = smoothW;
    prevWidth = smoothW;
  }

  // 2. 幅差が小さい連続セグメントを1つのパスにまとめて高速描画
  let prevMidX = points[0].x;
  let prevMidY = points[0].y;
  let batchWidth = (widths[0] + widths[1]) * 0.5;
  ctx.lineWidth = batchWidth;
  ctx.beginPath();
  ctx.moveTo(prevMidX, prevMidY);

  for (let i = 1; i < n; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const midX = i === n - 1 ? curr.x : (prev.x + curr.x) * 0.5;
    const midY = i === n - 1 ? curr.y : (prev.y + curr.y) * 0.5;
    const segW = (widths[i - 1] + widths[i]) * 0.5;

    if (Math.abs(segW - batchWidth) > 0.14) {
      ctx.stroke();
      batchWidth = segW;
      ctx.lineWidth = batchWidth;
      ctx.beginPath();
      ctx.moveTo(prevMidX, prevMidY);
    }
    ctx.quadraticCurveTo(prev.x, prev.y, midX, midY);

    prevMidX = midX;
    prevMidY = midY;
  }
  ctx.stroke();
}

/** Apple Pencil の通常筆記筆圧（0.2〜0.6）に合わせて自然な線幅を算出する（ミリペン向け） */
function widthFromPressure(baseWidth: number, pressure: number, sensitivity = 1): number {
  const clamped = Math.min(1, Math.max(0.05, pressure));
  const range = 0.38 * sensitivity;
  return Math.max(0.5, baseWidth * (1 - range * 0.55 + clamped * range));
}

/** 筆圧を線幅へ自然に反映するセグメント描画（ミリペン向け） */
function drawPressureSensitive(
  ctx: CanvasRenderingContext2D,
  stroke: Stroke,
  sensitivity = 1,
): void {
  const { points } = stroke;
  if (points.length === 1) {
    const p = points[0];
    const r = widthFromPressure(stroke.width, p.pressure, sensitivity) * 0.5;
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  let minP = 1;
  let maxP = 0;
  let sumP = 0;
  for (let i = 0; i < points.length; i++) {
    const pr = points[i].pressure;
    if (pr < minP) minP = pr;
    if (pr > maxP) maxP = pr;
    sumP += pr;
  }

  if (maxP - minP < 0.04 || sensitivity <= 0.02) {
    const avgWidth = widthFromPressure(stroke.width, sumP / points.length, sensitivity);
    drawSmoothConstantWidth(ctx, { ...stroke, width: avgWidth });
    return;
  }

  let batchWidth = widthFromPressure(
    stroke.width,
    (points[0].pressure + points[1].pressure) * 0.5,
    sensitivity,
  );
  ctx.lineWidth = batchWidth;
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);

  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const avgP = (prev.pressure + curr.pressure) * 0.5;
    const segW = widthFromPressure(stroke.width, avgP, sensitivity);
    if (Math.abs(segW - batchWidth) > 0.14) {
      ctx.stroke();
      batchWidth = segW;
      ctx.lineWidth = batchWidth;
      ctx.beginPath();
      ctx.moveTo(prev.x, prev.y);
    }
    ctx.lineTo(curr.x, curr.y);
  }
  ctx.stroke();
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
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (profile.baseStyle === 'fountain') {
    drawFountainStroke(ctx, stroke, {
      pressureSensitivity: profile.pressureSensitivity,
      velocitySensitivity: profile.velocitySensitivity,
      tipSharpness: profile.tipSharpness,
    });
  } else {
    drawPressureSensitive(ctx, stroke, profile.pressureSensitivity);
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
        velocitySensitivity: 0.5,
        tipSharpness: 0.55,
      });
    },
  },

  millipen: {
    id: 'millipen',
    label: 'ミリペン',
    baseStyle: 'millipen',
    defaultWidth: 3,
    defaultOpacity: 1,
    pressureSensitive: true,
    iconSvg: PEN_ICONS.millipen,
    render(ctx, stroke, theme) {
      renderWithProfile(ctx, stroke, theme, {
        baseStyle: 'millipen',
        pressureSensitivity: 0.8,
        velocitySensitivity: 0,
        tipSharpness: 0,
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
