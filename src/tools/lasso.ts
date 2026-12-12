import { bboxIntersects, type Point2D } from '../engine/camera';
import { computeStrokeBBox, generateId, type BBox, type Stroke } from '../types/note';
import type { HistoryCommand } from './history';

/** 点が閉ポリゴン内部にあるか判定する（Ray-casting法） */
export function isPointInPolygon(point: Point2D, polygon: Point2D[]): boolean {
  if (polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].x;
    const yi = polygon[i].y;
    const xj = polygon[j].x;
    const yj = polygon[j].y;

    const intersect =
      yi > point.y !== yj > point.y &&
      point.x < ((xj - xi) * (point.y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** 点列のBBoxを算出 */
export function computePolygonBBox(points: Point2D[]): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}

/** 投げ縄ポリゴン内に含まれるストロークID一覧を返す */
export function selectStrokesInLasso(strokes: Stroke[], polygon: Point2D[]): string[] {
  if (polygon.length < 3) return [];
  const polyBBox = computePolygonBBox(polygon);
  const selectedIds: string[] = [];

  for (const stroke of strokes) {
    if (!bboxIntersects(stroke.bbox, polyBBox)) continue;
    if (stroke.points.length === 0) continue;

    // ストロークの点のうち 40% 以上（または1点だけのときはその点）が投げ縄内なら選択
    let insideCount = 0;
    const step = stroke.points.length > 40 ? Math.ceil(stroke.points.length / 40) : 1;
    let tested = 0;
    for (let i = 0; i < stroke.points.length; i += step) {
      tested++;
      if (isPointInPolygon(stroke.points[i], polygon)) {
        insideCount++;
      }
    }
    if (tested > 0 && insideCount / tested >= 0.4) {
      selectedIds.push(stroke.id);
    }
  }

  return selectedIds;
}

/** 選択中ストローク群の統合BBoxを返す */
export function computeSelectionBounds(strokes: Stroke[], selectedIds: Set<string>): BBox | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let found = false;

  for (const s of strokes) {
    if (!selectedIds.has(s.id)) continue;
    found = true;
    if (s.bbox.minX < minX) minX = s.bbox.minX;
    if (s.bbox.minY < minY) minY = s.bbox.minY;
    if (s.bbox.maxX > maxX) maxX = s.bbox.maxX;
    if (s.bbox.maxY > maxY) maxY = s.bbox.maxY;
  }

  return found ? { minX, minY, maxX, maxY } : null;
}

/** 選択中ストロークを平行移動した新配列を生成 */
export function translateSelectedStrokes(
  strokes: Stroke[],
  selectedIds: Set<string>,
  dx: number,
  dy: number,
): Stroke[] {
  const now = Date.now();
  return strokes.map((s) => {
    if (!selectedIds.has(s.id)) return s;
    const nextPoints = s.points.map((p) => ({
      ...p,
      x: p.x + dx,
      y: p.y + dy,
    }));
    return {
      ...s,
      points: nextPoints,
      bbox: computeStrokeBBox(nextPoints, s.width),
      updatedAt: now,
    };
  });
}

/** 選択中ストロークを左上原点基準で拡縮した新配列を生成 */
export function scaleSelectedStrokes(
  strokes: Stroke[],
  selectedIds: Set<string>,
  origin: Point2D,
  scaleX: number,
  scaleY: number,
): Stroke[] {
  const now = Date.now();
  const avgScale = (Math.abs(scaleX) + Math.abs(scaleY)) * 0.5;
  return strokes.map((s) => {
    if (!selectedIds.has(s.id)) return s;
    const nextWidth = Math.max(0.8, Math.min(48, s.width * avgScale));
    const nextPoints = s.points.map((p) => ({
      ...p,
      x: origin.x + (p.x - origin.x) * scaleX,
      y: origin.y + (p.y - origin.y) * scaleY,
    }));
    return {
      ...s,
      width: nextWidth,
      points: nextPoints,
      bbox: computeStrokeBBox(nextPoints, nextWidth),
      updatedAt: now,
    };
  });
}

/** 選択中ストロークを複製する（少し右下にずらして配置） */
export function duplicateSelectedStrokes(
  strokes: Stroke[],
  selectedIds: Set<string>,
  offset = 24,
): { strokes: Stroke[]; duplicatedIds: string[]; command: HistoryCommand | null } {
  const now = Date.now();
  const added: Stroke[] = [];

  for (const s of strokes) {
    if (!selectedIds.has(s.id)) continue;
    const nextPoints = s.points.map((p) => ({
      ...p,
      x: p.x + offset,
      y: p.y + offset,
    }));
    added.push({
      ...s,
      id: generateId('stroke'),
      points: nextPoints,
      bbox: computeStrokeBBox(nextPoints, s.width),
      createdAt: now,
      updatedAt: now,
    });
  }

  if (added.length === 0) {
    return { strokes, duplicatedIds: [], command: null };
  }

  return {
    strokes: [...strokes, ...added],
    duplicatedIds: added.map((s) => s.id),
    command: {
      type: 'replace',
      removed: [],
      added,
    },
  };
}

/** 選択中ストロークの色を一括変更する */
export function recolorSelectedStrokes(
  strokes: Stroke[],
  selectedIds: Set<string>,
  nextColor: string,
): { strokes: Stroke[]; command: HistoryCommand | null } {
  const now = Date.now();
  const removed: { index: number; stroke: Stroke }[] = [];
  const added: Stroke[] = [];

  const nextStrokes = strokes.map((s, index) => {
    if (!selectedIds.has(s.id)) return s;
    removed.push({ index, stroke: s });
    const updated: Stroke = {
      ...s,
      id: generateId('stroke'),
      color: nextColor,
      updatedAt: now,
    };
    added.push(updated);
    return updated;
  });

  if (added.length === 0) {
    return { strokes, command: null };
  }

  return {
    strokes: nextStrokes,
    command: {
      type: 'replace',
      removed,
      added,
    },
  };
}

/** 選択中ストロークを一括削除する */
export function deleteSelectedStrokes(
  strokes: Stroke[],
  selectedIds: Set<string>,
): { strokes: Stroke[]; command: HistoryCommand | null } {
  const removed: { index: number; stroke: Stroke }[] = [];
  const remaining: Stroke[] = [];

  strokes.forEach((s, index) => {
    if (selectedIds.has(s.id)) {
      removed.push({ index, stroke: s });
    } else {
      remaining.push(s);
    }
  });

  if (removed.length === 0) {
    return { strokes, command: null };
  }

  return {
    strokes: remaining,
    command: {
      type: 'replace',
      removed,
      added: [],
    },
  };
}

/** 変更前後のストローク配列から replace コマンドを生成（投げ縄移動・拡縮確定用） */
export function buildReplaceCommandForIds(
  beforeStrokes: Stroke[],
  afterStrokes: Stroke[],
  targetIds: Set<string>,
): { strokes: Stroke[]; nextSelectedIds: string[]; command: HistoryCommand | null } {
  const removed: { index: number; stroke: Stroke }[] = [];
  const added: Stroke[] = [];
  const afterMap = new Map(afterStrokes.map((s) => [s.id, s]));

  const finalStrokes = beforeStrokes.map((oldStroke, index) => {
    if (!targetIds.has(oldStroke.id)) return oldStroke;
    const updated = afterMap.get(oldStroke.id);
    if (!updated) return oldStroke;
    removed.push({ index, stroke: oldStroke });
    const replaced: Stroke = {
      ...updated,
      id: generateId('stroke'),
    };
    added.push(replaced);
    return replaced;
  });

  if (added.length === 0) {
    return { strokes: beforeStrokes, nextSelectedIds: Array.from(targetIds), command: null };
  }

  return {
    strokes: finalStrokes,
    nextSelectedIds: added.map((s) => s.id),
    command: {
      type: 'replace',
      removed,
      added,
    },
  };
}
