import type { BackgroundTheme, BuiltinPenId, PenId, Stroke } from '../types/note';
import { resolveInkColor } from '../ui/theme';

export interface PenDefinition {
  id: BuiltinPenId;
  label: string;
  defaultWidth: number;
  defaultOpacity: number;
  pressureSensitive: boolean;
  /** ツールバー表示用SVGパス */
  iconSvg: string;
  render: (ctx: CanvasRenderingContext2D, stroke: Stroke, theme: BackgroundTheme) => void;
}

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

/** 筆圧を線幅へ自然に反映するセグメント描画（ミリペン・えんぴつ向け） */
function drawPressureSensitive(ctx: CanvasRenderingContext2D, stroke: Stroke): void {
  const { points } = stroke;
  if (points.length === 1) {
    const p = points[0];
    const r = Math.max(0.5, (stroke.width * (0.6 + p.pressure * 0.8)) * 0.5);
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  // 筆圧差がほとんどない場合（マウス・一定筆圧）は高速パス
  let minP = 1;
  let maxP = 0;
  for (let i = 0; i < points.length; i++) {
    const pr = points[i].pressure;
    if (pr < minP) minP = pr;
    if (pr > maxP) maxP = pr;
  }
  if (maxP - minP < 0.04) {
    drawSmoothConstantWidth(ctx, stroke);
    return;
  }

  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const avgP = (prev.pressure + curr.pressure) * 0.5;
    ctx.lineWidth = Math.max(0.5, stroke.width * (0.55 + avgP * 0.9));
    ctx.beginPath();
    ctx.moveTo(prev.x, prev.y);
    ctx.lineTo(curr.x, curr.y);
    ctx.stroke();
  }
}

export const PEN_REGISTRY: Record<BuiltinPenId, PenDefinition> = {
  millipen: {
    id: 'millipen',
    label: 'ミリペン',
    defaultWidth: 3,
    defaultOpacity: 1,
    pressureSensitive: true,
    iconSvg:
      '<path d="M12 19l7-7 3 3-7 7-3-3z"></path><path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"></path>',
    render(ctx, stroke, theme) {
      const color = resolveInkColor(stroke.color, theme);
      ctx.save();
      ctx.globalAlpha = stroke.opacity;
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      drawPressureSensitive(ctx, stroke);
      ctx.restore();
    },
  },

  highlighter: {
    id: 'highlighter',
    label: 'マーカー',
    defaultWidth: 16,
    defaultOpacity: 0.34,
    pressureSensitive: false,
    iconSvg:
      '<path d="M9 11l-6 6v3h9l3-3"></path><path d="M22 12l-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"></path>',
    render(ctx, stroke, theme) {
      const color = resolveInkColor(stroke.color, theme);
      ctx.save();
      ctx.globalAlpha = Math.min(0.45, stroke.opacity);
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineCap = 'butt';
      ctx.lineJoin = 'round';
      drawSmoothConstantWidth(ctx, stroke);
      ctx.restore();
    },
  },

  dashed: {
    id: 'dashed',
    label: '破線',
    defaultWidth: 3,
    defaultOpacity: 1,
    pressureSensitive: false,
    iconSvg:
      '<line x1="3" y1="12" x2="7" y2="12"></line><line x1="10" y1="12" x2="14" y2="12"></line><line x1="17" y1="12" x2="21" y2="12"></line>',
    render(ctx, stroke, theme) {
      const color = resolveInkColor(stroke.color, theme);
      ctx.save();
      ctx.globalAlpha = stroke.opacity;
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.setLineDash([Math.max(6, stroke.width * 2.6), Math.max(5, stroke.width * 2.2)]);
      drawSmoothConstantWidth(ctx, stroke);
      ctx.restore();
    },
  },

  pencil: {
    id: 'pencil',
    label: 'えんぴつ',
    defaultWidth: 3.5,
    defaultOpacity: 0.78,
    pressureSensitive: true,
    iconSvg:
      '<path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path>',
    render(ctx, stroke, theme) {
      const color = resolveInkColor(stroke.color, theme);
      ctx.save();
      ctx.globalAlpha = stroke.opacity * 0.82;
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      drawPressureSensitive(ctx, stroke);
      ctx.restore();
    },
  },
};

export const PEN_LIST: PenDefinition[] = Object.values(PEN_REGISTRY);

export function getPenDefinition(penId: PenId): PenDefinition {
  return PEN_REGISTRY[penId as BuiltinPenId] ?? PEN_REGISTRY.millipen;
}
