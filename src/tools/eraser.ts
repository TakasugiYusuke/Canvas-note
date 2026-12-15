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

/** 方向（外積）の符号。共線判定用にイプシロン付きで扱う。 */
function segmentOrientation(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): number {
  const cross = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  if (cross > 1e-12) return 1;
  if (cross < -1e-12) return -1;
  return 0;
}

/** 点 P が線分 AB 上（共線かつ範囲内）にあるか */
function pointOnSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): boolean {
  return (
    px >= Math.min(ax, bx) - 1e-9 &&
    px <= Math.max(ax, bx) + 1e-9 &&
    py >= Math.min(ay, by) - 1e-9 &&
    py <= Math.max(ay, by) + 1e-9
  );
}

/** 2線分 AB と CD が交差しているか（共線・端点接触を含む） */
function segmentsIntersect(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const o1 = segmentOrientation(ax, ay, bx, by, cx, cy);
  const o2 = segmentOrientation(ax, ay, bx, by, dx, dy);
  const o3 = segmentOrientation(cx, cy, dx, dy, ax, ay);
  const o4 = segmentOrientation(cx, cy, dx, dy, bx, by);

  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && pointOnSegment(cx, cy, ax, ay, bx, by)) return true;
  if (o2 === 0 && pointOnSegment(dx, dy, ax, ay, bx, by)) return true;
  if (o3 === 0 && pointOnSegment(ax, ay, cx, cy, dx, dy)) return true;
  if (o4 === 0 && pointOnSegment(bx, by, cx, cy, dx, dy)) return true;
  return false;
}

/**
 * 線分 AB と CD の最小距離の二乗。
 * 交差していれば 0、そうでなければ端点から相手線分への距離の最小値。
 * これにより長い直線セグメントの途中を小さな消しゴムが横切るケースを取りこぼさない。
 */
function distSqSegmentToSegment(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): number {
  if (segmentsIntersect(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  return Math.min(
    distSqPointToSegment(ax, ay, cx, cy, dx, dy),
    distSqPointToSegment(bx, by, cx, cy, dx, dy),
    distSqPointToSegment(cx, cy, ax, ay, bx, by),
    distSqPointToSegment(dx, dy, ax, ay, bx, by),
  );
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
      // 上限は残しつつ、長い直線セグメントでも消しゴム半径より粗にならないよう引き上げる
      const subdivisions = Math.min(512, Math.ceil(dist / step));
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
    // セグメント同士の最短距離で判定する。頂点/中点のみのチェックだと、
    // 小さな消しゴムが長い直線セグメントの中央を横切るケースを取りこぼす。
    let mayHit = false;
    for (let i = 1; i < stroke.points.length; i++) {
      const prev = stroke.points[i - 1];
      const p = stroke.points[i];
      if (
        distSqSegmentToSegment(prev.x, prev.y, p.x, p.y, from.x, from.y, to.x, to.y) <=
        effectiveRadiusSq
      ) {
        mayHit = true;
        break;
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

    const added: Stroke[] = [];
    const addedIndices: number[] = [];
    finalStrokes.forEach((s, index) => {
      if (!initialIds.has(s.id)) {
        added.push(s);
        addedIndices.push(index);
      }
    });

    if (removed.length === 0 && added.length === 0) {
      return null;
    }

    return {
      type: 'replace',
      removed,
      added,
      addedIndices,
    };
  }

  public cancel(): void {
    this.initialStrokes = null;
    this.lastPoint = null;
    this.didErase = false;
  }
}
