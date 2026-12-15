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

/** 二次ベジェ曲線で一定幅の滑らかなパスを描画する（マーカー・破線用） */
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

interface RenderNode {
  x: number;
  y: number;
  r: number;
}

/**
 * 2円 (x0, y0, r0) と (x1, y1, r1) の厳密な共通外接線カプセル（凸包）を
 * 時計回り（CW）サブパスとして ctx に追加する。
 *
 * 数学的性質:
 * - すべてが凸図形かつ同一ワインディング方向（CW）なので、
 *   急な180°折り返しや細かい漢字の自己交差でも絶対にねじれ・白抜け・節（ソーセージ）が起きない。
 * - 1ストローク分を単一パスにまとめて ctx.fill('nonzero') 1回で描画できるため極めて高速。
 */
function addTangentCapsule(
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  r0: number,
  x1: number,
  y1: number,
  r1: number,
): void {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dist = Math.hypot(dx, dy);

  // 片方の円がもう片方に完全に含まれる場合
  if (dist <= Math.abs(r0 - r1) + 1e-4) {
    const cx = r0 >= r1 ? x0 : x1;
    const cy = r0 >= r1 ? y0 : y1;
    const cr = Math.max(r0, r1);
    ctx.moveTo(cx + cr, cy);
    ctx.arc(cx, cy, cr, 0, Math.PI * 2, false);
    ctx.closePath();
    return;
  }

  const baseAngle = Math.atan2(dy, dx);
  const cosAlpha = Math.max(-0.9999, Math.min(0.9999, (r0 - r1) / dist));
  const alpha = Math.acos(cosAlpha);

  // 時計回り（CW）に 2円の弧と2本の共通外接線を結ぶ
  const a1 = baseAngle + alpha;
  const a2 = baseAngle - alpha;

  ctx.moveTo(x0 + r0 * Math.cos(a1), y0 + r0 * Math.sin(a1));
  ctx.arc(x0, y0, r0, a1, a2, false);
  ctx.arc(x1, y1, r1, a2, a1, false);
  ctx.closePath();
}

/**
 * ストローク点列から各点の目標半径を遅延ゼロで計算する（双方向平滑化）。
 * - Apple Pencil の実用筆圧（0.05〜0.75）に自然に反応するガンマカーブ
 * - 前後対称ガウシアン平滑化により「筆圧変化が遅れて出る」違和感を完全排除
 * - 払いの先端（低筆圧または高速離脱）はシャープに細く、止めは自然に丸く収束
 */
function computePointRadii(
  points: StrokePoint[],
  baseWidth: number,
  params: {
    pressureSensitivity: number;
    velocitySensitivity: number;
    tipSharpness: number;
  },
  isLive = false,
  drawZoom = 1,
): Float32Array {
  const n = points.length;
  const radii = new Float32Array(n);
  const halfW = baseWidth * 0.5;

  const pSens = Math.min(1, Math.max(0, params.pressureSensitivity));
  const vSens = Math.min(1, Math.max(0, params.velocitySensitivity));
  const taper = Math.min(1, Math.max(0, params.tipSharpness));

  // 1. 累積弧長と局所速度を計算（速度は描画時ズームで画面空間に換算）
  const zoomScale = Math.max(0.1, drawZoom);
  const cumLen = new Float64Array(n);
  const speeds = new Float32Array(n);
  for (let i = 1; i < n; i++) {
    const seg = Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    cumLen[i] = cumLen[i - 1] + seg;
    const dt = Math.max(2, points[i].timestamp - points[i - 1].timestamp);
    speeds[i] = Math.min(3.0, (seg * zoomScale) / dt);
  }
  if (n > 1) speeds[0] = speeds[1];
  const totalLen = cumLen[n - 1];

  // 2. 前後対称（ゼロ位相）スムージングで Safari Pointer Events の
  //    筆圧スパイク／突発的な欠落を吸収する（位相ズレが出ない双方向カーネル）
  const smoothP = new Float32Array(n);
  const smoothV = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    smoothP[i] = Math.min(1, Math.max(0.02, points[i].pressure));
    smoothV[i] = speeds[i];
  }
  if (n >= 3) {
    const tmpP = new Float32Array(n);
    const tmpV = new Float32Array(n);
    for (let pass = 0; pass < 6; pass++) {
      tmpP[0] = smoothP[0] * 0.6 + smoothP[1] * 0.4;
      tmpP[n - 1] = smoothP[n - 1] * 0.6 + smoothP[n - 2] * 0.4;
      for (let i = 1; i < n - 1; i++) {
        tmpP[i] = smoothP[i - 1] * 0.25 + smoothP[i] * 0.5 + smoothP[i + 1] * 0.25;
      }
      smoothP.set(tmpP);
    }
    for (let pass = 0; pass < 3; pass++) {
      tmpV[0] = smoothV[0];
      tmpV[n - 1] = smoothV[n - 1];
      for (let i = 1; i < n - 1; i++) {
        tmpV[i] = smoothV[i - 1] * 0.25 + smoothV[i] * 0.5 + smoothV[i + 1] * 0.25;
      }
      smoothV.set(tmpV);
    }
  }

  // 3. 入り・抜きのテーパー距離（終端筆圧が低い「払い」ほどスッと美しく絞る）
  const endP = smoothP[n - 1];
  const endSpeed = smoothV[n - 1];
  const isFlick = (pSens > 0.05 && endP < 0.22) || endSpeed > 1.1;
  const startTaperLen = Math.min(totalLen * 0.12, Math.max(1.8, baseWidth * (0.9 + taper * 1.0)));
  const endTaperLen = Math.min(
    totalLen * (isFlick ? 0.24 : 0.14),
    Math.max(2.2, baseWidth * (isFlick ? 1.8 + taper * 2.4 : 1.0 + taper * 1.2)),
  );

  for (let i = 0; i < n; i++) {
    // 実用筆圧 0.05〜0.75 に心地よく反応するカーブ（p=0.42 でほぼ 1.0x）
    const pCurve = Math.pow(smoothP[i], 0.85);
    const pFactor = 1 + (pCurve - 0.55) * (0.65 * pSens);

    // 速い運筆ほどわずかにシャープに細く、遅い止めほどしっかり濃く
    const vNorm = Math.min(1, smoothV[i] / 1.8);
    const vFactor = 1 + (0.06 - vNorm * 0.24) * vSens;

    let mul = Math.max(0.68, Math.min(1.22, pFactor * vFactor));

    // 距離ベースの滑らかな入り・抜きテーパー
    if (taper > 0.01 && totalLen > baseWidth * 0.8) {
      const distStart = cumLen[i];
      const distEnd = totalLen - cumLen[i];

      if (startTaperLen > 0.2 && distStart < startTaperLen) {
        const u = distStart / startTaperLen;
        const ease = u * (2 - u);
        const minStart = 1 - 0.28 * taper;
        mul *= minStart + (1 - minStart) * ease;
      }

      if (!isLive && endTaperLen > 0.2 && distEnd < endTaperLen) {
        const u = distEnd / endTaperLen;
        const ease = Math.sqrt(u); // 払いの先端に向かって綺麗に先細る
        const minEnd = isFlick ? Math.max(0.32, 0.55 - taper * 0.28) : 1 - 0.22 * taper;
        mul *= minEnd + (1 - minEnd) * ease;
      }
    }

    radii[i] = Math.max(0.18, halfW * mul);
  }

  return radii;
}

/**
 * 中点二次ベジェ曲線に沿って超滑らかな可変幅ノード列 (x, y, r) を生成し、
 * 共通外接線カプセルの単一パスで描画する。
 * - 3.5倍に拡大してもカーブが絶対にカクカク多角形にならない
 * - 急な折れ角は頂点を維持してキリッと尖らせる
 * - 1ストロークあたり ctx.fill('nonzero') 1回で超高速描画
 */
function drawSmoothVariableWidth(
  ctx: CanvasRenderingContext2D,
  stroke: Stroke,
  params: {
    pressureSensitivity: number;
    velocitySensitivity: number;
    tipSharpness: number;
  },
  isLive = false,
): void {
  const { points } = stroke;
  const n = points.length;
  if (n === 0) return;

  if (n === 1) {
    const p = points[0];
    const pNorm = Math.min(1, Math.max(0.05, p.pressure));
    const r = Math.max(0.25, stroke.width * 0.5 * (0.7 + pNorm * 0.45 * params.pressureSensitivity));
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  const radii = computePointRadii(points, stroke.width, params, isLive, stroke.drawZoom ?? 1);

  // 二次ベジェ曲線（中点補間）を適応細分化して滑らかなノード列を構築
  const nodes: RenderNode[] = [{ x: points[0].x, y: points[0].y, r: radii[0] }];
  let prevMx = points[0].x;
  let prevMy = points[0].y;
  let prevMr = radii[0];

  for (let i = 1; i < n; i++) {
    const ctrl = points[i - 1];
    const ctrlR = radii[i - 1];
    const curr = points[i];
    const currR = radii[i];

    const isLast = i === n - 1;
    const nextMx = isLast ? curr.x : (ctrl.x + curr.x) * 0.5;
    const nextMy = isLast ? curr.y : (ctrl.y + curr.y) * 0.5;
    const nextMr = isLast ? currR : (ctrlR + currR) * 0.5;

    // 弦長と曲がり具合（制御点から弦への距離）に応じて分割数を決定
    const chordLen = Math.hypot(nextMx - prevMx, nextMy - prevMy);
    const midChordX = (prevMx + nextMx) * 0.5;
    const midChordY = (prevMy + nextMy) * 0.5;
    const bend = Math.hypot(ctrl.x - midChordX, ctrl.y - midChordY);

    let steps = 1;
    if (bend > 0.15 || chordLen > 3.5) {
      steps = Math.min(8, Math.max(2, Math.ceil(Math.max(chordLen / 2.2, bend * 2.5))));
    }

    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const omt = 1 - t;
      const x = omt * omt * prevMx + 2 * omt * t * ctrl.x + t * t * nextMx;
      const y = omt * omt * prevMy + 2 * omt * t * ctrl.y + t * t * nextMy;
      const r = omt * omt * prevMr + 2 * omt * t * ctrlR + t * t * nextMr;

      const lastNode = nodes[nodes.length - 1];
      if (Math.hypot(x - lastNode.x, y - lastNode.y) >= 0.15 || Math.abs(r - lastNode.r) >= 0.08) {
        nodes.push({ x, y, r });
      }
    }

    prevMx = nextMx;
    prevMy = nextMy;
    prevMr = nextMr;
  }

  // 端点が落ちていれば確実に追加
  const finalPt = points[n - 1];
  const finalR = radii[n - 1];
  const tail = nodes[nodes.length - 1];
  if (Math.hypot(finalPt.x - tail.x, finalPt.y - tail.y) > 0.05) {
    nodes.push({ x: finalPt.x, y: finalPt.y, r: finalR });
  }

  if (nodes.length === 1) {
    ctx.beginPath();
    ctx.arc(nodes[0].x, nodes[0].y, nodes[0].r, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  // 単一パスに全共通外接線カプセルを追加して 1回だけ fill('nonzero')
  ctx.beginPath();
  for (let i = 0; i < nodes.length - 1; i++) {
    const a = nodes[i];
    const b = nodes[i + 1];
    addTangentCapsule(ctx, a.x, a.y, a.r, b.x, b.y, b.r);
  }
  ctx.fill('nonzero');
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
  const isLive = Boolean(options?.isLive);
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
      isLive,
    );
  } else if (profile.pressureSensitivity > 0.05) {
    drawSmoothVariableWidth(
      ctx,
      stroke,
      {
        pressureSensitivity: profile.pressureSensitivity * 0.35,
        velocitySensitivity: 0,
        tipSharpness: 0.06,
      },
      isLive,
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
    // Goodnotes の万年筆相当: 筆圧・速度に緩く反応する制御された線
    defaultWidth: 1.6,
    defaultOpacity: 1,
    pressureSensitive: true,
    iconSvg: PEN_ICONS.fountain,
    render(ctx, stroke, theme, options) {
      renderWithProfile(
        ctx,
        stroke,
        theme,
        {
          baseStyle: 'fountain',
          pressureSensitivity: 0.28,
          velocitySensitivity: 0.35,
          tipSharpness: 0.42,
        },
        options,
      );
    },
  },

  millipen: {
    id: 'millipen',
    label: 'ミリペン',
    baseStyle: 'millipen',
    // Goodnotes のボールペン相当: 筆圧非依存の一定幅でキレのある線
    defaultWidth: 1.5,
    defaultOpacity: 1,
    pressureSensitive: false,
    iconSvg: PEN_ICONS.millipen,
    render(ctx, stroke, theme, options) {
      renderWithProfile(
        ctx,
        stroke,
        theme,
        {
          baseStyle: 'millipen',
          pressureSensitivity: 0,
          velocitySensitivity: 0,
          tipSharpness: 0,
        },
        options,
      );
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
      renderWithProfile(
        ctx,
        stroke,
        theme,
        {
          baseStyle: 'highlighter',
          pressureSensitivity: 0,
          velocitySensitivity: 0,
          tipSharpness: 0,
        },
        options,
      );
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
      renderWithProfile(
        ctx,
        stroke,
        theme,
        {
          baseStyle: 'dashed',
          pressureSensitivity: 0,
          velocitySensitivity: 0,
          tipSharpness: 0,
        },
        options,
      );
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
