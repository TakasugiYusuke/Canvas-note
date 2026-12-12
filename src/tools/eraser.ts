import { bboxIntersects, type Point2D } from '../engine/camera';
import {
  computeStrokeBBox,
  generateId,
  type BBox,
  type Stroke,
  type StrokePoint,
} from '../types/note';
import type { HistoryCommand } from './history';

/**
 * 点 P と線分 AB の最短距離の二乗を返す（カプセル当たり判定用）
 */
function distSqPointToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 1e-8) {
    const dx = px - ax;
    const dy = py - ay;
    return dx * dx + dy * dy;
  }
  let t = ((px - ax) * abx + (py - ay) * aby) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const projX = ax + t * abx;
  const projY = ay + t * aby;
  const dx = px - projX;
  const dy = py - projY;
  return dx * dx + dy * dy;
}

/**
 * 長いセグメントを細かく分割して、直線の途中でも綺麗に部分消去できるようにする。
 */
function resampleStrokePoints(points: StrokePoint[], maxStep: number): StrokePoint[] {
  if (points.length <= 1) return points;
  const out: StrokePoint[] = [points[0]];
  const step = Math.max(1.5, maxStep);

  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const dist = Math.hypot(curr.x - prev.x, curr.y - prev.y);
    if (dist > step) {
      const subdivisions = Math.min(64, Math.ceil(dist / step));
      for (let k = 1; k < subdivisions; k++) {
        const t = k / subdivisions;
        out.push({
          x: prev.x + (curr.x - prev.x) * t,
          y: prev.y + (curr.y - prev.y) * t,
          pressure: prev.pressure + (curr.pressure - prev.pressure) * t,
          timestamp: prev.timestamp + (curr.timestamp - prev.timestamp) * t,
        });
      }
    }
    out.push(curr);
  }
  return out;
}

/**
 * ピクセル消しゴム（部分消去）：
 * なぞった線分 (from -> to) と半径 radius のカプセル領域に重なる箇所だけを
 * ストロークから切り抜き、残った区間を独立したベクターストロークに分割する。
 */
export function eraseSegmentFromStrokes(
  strokes: Stroke[],
  from: Point2D,
  to: Point2D,
  radius: number,
): { strokes: Stroke[]; changed: boolean } {
  const eraserBBox: BBox = {
    minX: Math.min(from.x, to.x) - radius,
    minY: Math.min(from.y, to.y) - radius,
    maxX: Math.max(from.x, to.x) + radius,
    maxY: Math.max(from.y, to.y) + radius,
  };

  let changed = false;
  const nextStrokes: Stroke[] = [];

  for (const stroke of strokes) {
    // BBox で高速除外
    if (!bboxIntersects(stroke.bbox, eraserBBox)) {
      nextStrokes.push(stroke);
      continue;
    }

    const effectiveRadius = radius + stroke.width * 0.35;
    const effectiveRadiusSq = effectiveRadius * effectiveRadius;

    // 1点のみのストローク
    if (stroke.points.length === 1) {
      const p = stroke.points[0];
      if (distSqPointToSegment(p.x, p.y, from.x, from.y, to.x, to.y) <= effectiveRadiusSq) {
        changed = true;
      } else {
        nextStrokes.push(stroke);
      }
      continue;
    }

    // まず粗く交差チェック（本当に当たるストロークだけリサンプリング）
    let mayHit = false;
    for (let i = 0; i < stroke.points.length; i++) {
      const p = stroke.points[i];
      if (distSqPointToSegment(p.x, p.y, from.x, from.y, to.x, to.y) <= effectiveRadiusSq * 1.4) {
        mayHit = true;
        break;
      }
      if (i > 0) {
        const prev = stroke.points[i - 1];
        const midX = (prev.x + p.x) * 0.5;
        const midY = (prev.y + p.y) * 0.5;
        if (distSqPointToSegment(midX, midY, from.x, from.y, to.x, to.y) <= effectiveRadiusSq * 4) {
          mayHit = true;
          break;
        }
      }
    }

    if (!mayHit) {
      nextStrokes.push(stroke);
      continue;
    }

    const sampled = resampleStrokePoints(stroke.points, Math.max(2, radius * 0.35));
    const segments: StrokePoint[][] = [];
    let currentSegment: StrokePoint[] = [];
    let erasedAnyPoint = false;

    for (const pt of sampled) {
      const hit =
        distSqPointToSegment(pt.x, pt.y, from.x, from.y, to.x, to.y) <= effectiveRadiusSq;
      if (hit) {
        erasedAnyPoint = true;
        if (currentSegment.length > 0) {
          segments.push(currentSegment);
          currentSegment = [];
        }
      } else {
        currentSegment.push(pt);
      }
    }
    if (currentSegment.length > 0) {
      segments.push(currentSegment);
    }

    if (!erasedAnyPoint) {
      nextStrokes.push(stroke);
      continue;
    }

    changed = true;
    const now = Date.now();
    for (const seg of segments) {
      // 極小のゴミ点（1点だけで元が長かった場合）は省く
      if (seg.length === 1 && sampled.length > 3) continue;
      nextStrokes.push({
        ...stroke,
        id: generateId('stroke'),
        points: seg,
        bbox: computeStrokeBBox(seg, stroke.width),
        updatedAt: now,
      });
    }
  }

  return { strokes: nextStrokes, changed };
}

/**
 * 消しゴムの1ドラッグ操作を1つの Undo コマンドにまとめるセッション管理
 */
export class PixelEraserSession {
  private initialStrokes: Stroke[] | null = null;
  private lastPoint: Point2D | null = null;
  private didErase = false;

  public begin(strokes: Stroke[], startPoint: Point2D): void {
    this.initialStrokes = strokes;
    this.lastPoint = startPoint;
    this.didErase = false;
  }

  public eraseTo(
    currentStrokes: Stroke[],
    nextPoint: Point2D,
    radius: number,
  ): { strokes: Stroke[]; changed: boolean } {
    const from = this.lastPoint ?? nextPoint;
    this.lastPoint = nextPoint;
    const result = eraseSegmentFromStrokes(currentStrokes, from, nextPoint, radius);
    if (result.changed) {
      this.didErase = true;
    }
    return result;
  }

  /** セッション終了時に差分 HistoryCommand を生成する（変化がなければ null） */
  public finish(finalStrokes: Stroke[]): HistoryCommand | null {
    const initial = this.initialStrokes;
    this.initialStrokes = null;
    this.lastPoint = null;

    if (!initial || !this.didErase) {
      return null;
    }

    const finalIds = new Set(finalStrokes.map((s) => s.id));
    const initialIds = new Set(initial.map((s) => s.id));

    const removed: { index: number; stroke: Stroke }[] = [];
    initial.forEach((stroke, index) => {
      if (!finalIds.has(stroke.id)) {
        removed.push({ index, stroke });
      }
    });

    const added = finalStrokes.filter((s) => !initialIds.has(s.id));

    if (removed.length === 0 && added.length === 0) {
      return null;
    }

    return {
      type: 'replace',
      removed,
      added,
    };
  }

  public cancel(): void {
    this.initialStrokes = null;
    this.lastPoint = null;
    this.didErase = false;
  }
}
