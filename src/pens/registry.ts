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

export interface StrokeRenderOptions {
  /** ライブ描画中か（true 時は終端の抜きテーパーを抑止して先端の伸縮を防ぐ） */
  isLive?: boolean;
}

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
  render: (
    ctx: CanvasRenderingContext2D,
    stroke: Stroke,
    theme: BackgroundTheme,
    options?: StrokeRenderOptions,
  ) => void;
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

/** 二次ベジェ曲線で一定幅の滑らかなパスを描画する */
function drawSmoothConstantWidth(ctx: CanvasRenderingContext2D, stroke: Stroke): void {
  const { points } = stroke;
  if (points.length === 1) {
    const p = points[0];
    ctx.beginPath();
    ctx.arc(p.x, p.y, Math.max(0.4, stroke.width * 0.5), 0, Math.PI * 2);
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
 * ねじれ・ループ破綻が100%起きない Goodnotes 風の可変幅ベジェ描画。
 * - 急な折り返しや細かい漢字のループでも絶対に輪郭が裏返らず、軽量で高速
 * - 距離（Arc-Length）ベースの自然な入り抜きテーパー＋上品な筆圧/速度強弱（0.62〜1.22倍）
 * - 幅差が小さい連続区間を1つの quadraticCurveTo パスへバッチ結合して高速描画
 */
function drawSmoothVariableWidth(
  ctx: CanvasRenderingContext2D,
  stroke: Stroke,
  params: {
    pressureSensitivity: number;
    velocitySensitivity: number;
    tipSharpness: number;
  },
  options?: StrokeRenderOptions,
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
    const w = Math.max(0.45, stroke.width * (0.85 + pNorm * 0.25 * pSens));
    ctx.beginPath();
    ctx.arc(p.x, p.y, w * 0.5, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  // 1. 累積弧長（Arc-Length）を計算
  const cumLen = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    cumLen[i] =
      cumLen[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  const totalLen = cumLen[n - 1];
  if (totalLen < 0.2) {
    ctx.beginPath();
    ctx.arc(points[0].x, points[0].y, Math.max(0.45, stroke.width * 0.48), 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  // 2. 各点の幅を計算（Goodnotes風の細かい漢字が潰れない均一感＋控えめな抜き）
  const isLive = Boolean(options?.isLive);
  const widths = new Float32Array(n);
  const safeBaseW = Math.max(0.6, stroke.width);
  const startTaperLen = Math.min(totalLen * 0.12, safeBaseW * (0.9 + taper * 0.8));
  const endTaperLen = Math.min(totalLen * 0.24, safeBaseW * (1.8 + taper * 2.4));

  let smoothedSpeed = 0.2;
  let smoothedPressure = points[0].pressure;
  let prevW = stroke.width * 0.94;

  for (let i = 0; i < n; i++) {
    const curr = points[i];
    if (i > 0) {
      const segDist = cumLen[i] - cumLen[i - 1];
      const dt = Math.max(2, curr.timestamp - points[i - 1].timestamp);
      // ペン基準幅に対する相対速度（ズーム変更しても線の強弱が一切変化しない）
      const rawSpeed = Math.min(1.5, segDist / (safeBaseW * dt));
      smoothedSpeed = smoothedSpeed * 0.85 + rawSpeed * 0.15;
    }
    smoothedPressure = smoothedPressure * 0.74 + curr.pressure * 0.26;

    const pClamped = Math.min(1, Math.max(0.1, smoothedPressure));
    // 細かい漢字で線がボテッと潰れない上品な筆圧レンジ
    const pFactor = 1 + (pClamped - 0.45) * (0.44 * pSens);

    const speedNorm = Math.min(1, smoothedSpeed / 0.8);
    const vFactor = 1 + (0.04 - speedNorm * 0.2) * vSens;

    let taperFactor = 1;
    // 短い点・画でのカスレを防ぐため十分な長さの画のみテーパー適用
    if (taper > 0.01 && totalLen > safeBaseW * 3.5) {
      const distStart = cumLen[i];
      if (startTaperLen > 0.1 && distStart < startTaperLen) {
        const u = distStart / startTaperLen;
        taperFactor = Math.min(taperFactor, 1 - 0.14 * taper * (1 - u * (2 - u)));
      }
      // ライブ描画中は終端テーパーを抑止し、確定時のみ自然な「払い・抜き」を付ける
      if (!isLive && endTaperLen > 0.1) {
        const distEnd = totalLen - cumLen[i];
        if (distEnd < endTaperLen) {
          const u = distEnd / endTaperLen;
          taperFactor = Math.min(taperFactor, 1 - 0.48 * taper * (1 - u * (2 - u)));
        }
      }
    }

    const combined = Math.max(0.68, Math.min(1.16, pFactor * vFactor)) * taperFactor;
    const targetW = Math.max(0.45, stroke.width * combined);
    const smoothW = i === 0 ? targetW : prevW * 0.66 + targetW * 0.34;
    widths[i] = smoothW;
    prevW = smoothW;
  }

  // 3. 二次ベジェ中点補間＋幅バッチング（継ぎ目段差を低減）
  let prevMidX = points[0].x;
  let prevMidY = points[0].y;
  let batchW = (widths[0] + widths[1]) * 0.5;
  const batchThreshold = Math.max(0.14, safeBaseW * 0.075);

  ctx.lineWidth = batchW;
  ctx.beginPath();
  ctx.moveTo(prevMidX, prevMidY);

  for (let i = 1; i < n; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const midX = i === n - 1 ? curr.x : (prev.x + curr.x) * 0.5;
    const midY = i === n - 1 ? curr.y : (prev.y + curr.y) * 0.5;
    const segW = (widths[i - 1] + widths[i]) * 0.5;

    if (Math.abs(segW - batchW) > batchThreshold) {
      ctx.stroke();
      batchW = segW;
      ctx.lineWidth = batchW;
      ctx.beginPath();
      ctx.moveTo(prevMidX, prevMidY);
    }
    ctx.quadraticCurveTo(prev.x, prev.y, midX, midY);

    prevMidX = midX;
    prevMidY = midY;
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
  options?: StrokeRenderOptions,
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
    drawSmoothVariableWidth(
      ctx,
      stroke,
      {
        pressureSensitivity: profile.pressureSensitivity,
        velocitySensitivity: profile.velocitySensitivity,
        tipSharpness: profile.tipSharpness,
      },
      options,
    );
  } else if (profile.pressureSensitivity > 0.05) {
    drawSmoothVariableWidth(
      ctx,
      stroke,
      {
        pressureSensitivity: profile.pressureSensitivity * 0.45,
        velocitySensitivity: 0,
        tipSharpness: 0.1,
      },
      options,
    );
  } else {
    drawSmoothConstantWidth(ctx, stroke);
  }
  ctx.restore();
}

export const PEN_REGISTRY: Record<BuiltinPenId, PenDefinition> = {
  fountain: {
    id: 'fountain',
    label: '万年筆',
    baseStyle: 'fountain',
    // Goodnotes の 0.5mm 相当の細くてキレのある基準幅（細かい漢字が潰れない）
    defaultWidth: 1.8,
    defaultOpacity: 1,
    pressureSensitive: true,
    iconSvg: PEN_ICONS.fountain,
    render(ctx, stroke, theme, options) {
      renderWithProfile(ctx, stroke, theme, {
        baseStyle: 'fountain',
        pressureSensitivity: 0.72,
        velocitySensitivity: 0.35,
        tipSharpness: 0.55,
      }, options);
    },
  },

  millipen: {
    id: 'millipen',
    label: 'ミリペン',
    baseStyle: 'millipen',
    defaultWidth: 2.0,
    defaultOpacity: 1,
    pressureSensitive: true,
    iconSvg: PEN_ICONS.millipen,
    render(ctx, stroke, theme, options) {
      renderWithProfile(ctx, stroke, theme, {
        baseStyle: 'millipen',
        pressureSensitivity: 0.5,
        velocitySensitivity: 0,
        tipSharpness: 0.08,
      }, options);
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
    render(ctx, stroke, theme, options) {
      renderWithProfile(ctx, stroke, theme, {
        baseStyle: 'highlighter',
        pressureSensitivity: 0,
        velocitySensitivity: 0,
        tipSharpness: 0,
      }, options);
    },
  },

  dashed: {
    id: 'dashed',
    label: '破線',
    baseStyle: 'dashed',
    defaultWidth: 2.5,
    defaultOpacity: 1,
    pressureSensitive: false,
    iconSvg: PEN_ICONS.dashed,
    render(ctx, stroke, theme, options) {
      renderWithProfile(ctx, stroke, theme, {
        baseStyle: 'dashed',
        pressureSensitivity: 0,
        velocitySensitivity: 0,
        tipSharpness: 0,
      }, options);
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
    render(ctx, stroke, theme, options) {
      const effective = stroke.penProfile ?? profile;
      renderWithProfile(ctx, stroke, theme, effective, options);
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

export function getAllPens(): PenDefinition[] {
  return [...PEN_LIST, ...customPenMap.values()];
}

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
