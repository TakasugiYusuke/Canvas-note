import { bboxIntersects, type Point2D } from '../engine/camera';
import { computeStrokeBBox, generateId, type Asset, type BBox, type Stroke } from '../types/note';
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

/** 点列のBBoxを算出（空配列時は原点の退化BBoxを返す） */
export function computePolygonBBox(points: Point2D[]): BBox {
  if (points.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  }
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

/**
 * 投げ縄ポリゴン内に含まれるアセットID一覧を返す。
 * 画像上の手書き文字だけを小さく囲んだときに背景画像が誤って巻き込まれないよう、
 * アセットの中心点がポリゴン内、または4隅のうち2点以上がポリゴン内の場合に選択する。
 */
export function selectAssetsInLasso(assets: Asset[], polygon: Point2D[]): string[] {
  if (polygon.length < 3 || assets.length === 0) return [];
  const polyBBox = computePolygonBBox(polygon);
  const selectedIds: string[] = [];

  for (const asset of assets) {
    const assetBBox: BBox = {
      minX: asset.x,
      minY: asset.y,
      maxX: asset.x + asset.width,
      maxY: asset.y + asset.height,
    };
    if (!bboxIntersects(assetBBox, polyBBox)) continue;

    const center: Point2D = {
      x: asset.x + asset.width * 0.5,
      y: asset.y + asset.height * 0.5,
    };
    if (isPointInPolygon(center, polygon)) {
      selectedIds.push(asset.id);
      continue;
    }

    const corners: Point2D[] = [
      { x: asset.x, y: asset.y },
      { x: asset.x + asset.width, y: asset.y },
      { x: asset.x + asset.width, y: asset.y + asset.height },
      { x: asset.x, y: asset.y + asset.height },
    ];
    let cornerInsideCount = 0;
    for (const c of corners) {
      if (isPointInPolygon(c, polygon)) cornerInsideCount++;
    }
    if (cornerInsideCount >= 2) {
      selectedIds.push(asset.id);
    }
  }

  return selectedIds;
}

/** 指定座標にある最前面（配列末尾側）のアセットを返す（タップ選択用） */
export function hitTestAssetAtPoint(assets: Asset[], point: Point2D): Asset | null {
  for (let i = assets.length - 1; i >= 0; i--) {
    const a = assets[i];
    if (
      point.x >= a.x &&
      point.x <= a.x + a.width &&
      point.y >= a.y &&
      point.y <= a.y + a.height
    ) {
      return a;
    }
  }
  return null;
}

/** 選択中ストローク群・アセット群の統合BBoxを返す */
export function computeSelectionBounds(
  strokes: Stroke[],
  selectedStrokeIds: Set<string>,
  assets: Asset[] = [],
  selectedAssetIds?: Set<string>,
): BBox | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let found = false;

  if (selectedStrokeIds.size > 0) {
    for (const s of strokes) {
      if (!selectedStrokeIds.has(s.id)) continue;
      found = true;
      if (s.bbox.minX < minX) minX = s.bbox.minX;
      if (s.bbox.minY < minY) minY = s.bbox.minY;
      if (s.bbox.maxX > maxX) maxX = s.bbox.maxX;
      if (s.bbox.maxY > maxY) maxY = s.bbox.maxY;
    }
  }

  if (selectedAssetIds && selectedAssetIds.size > 0) {
    for (const a of assets) {
      if (!selectedAssetIds.has(a.id)) continue;
      found = true;
      if (a.x < minX) minX = a.x;
      if (a.y < minY) minY = a.y;
      if (a.x + a.width > maxX) maxX = a.x + a.width;
      if (a.y + a.height > maxY) maxY = a.y + a.height;
    }
  }

  return found ? { minX, minY, maxX, maxY } : null;
}

/** ストローク点列を平行移動する（移動・複製で共有） */
function offsetStrokePoints(s: Stroke, dx: number, dy: number): Stroke['points'] {
  return s.points.map((p) => ({
    ...p,
    x: p.x + dx,
    y: p.y + dy,
  }));
}

/** removed/added/addedIndices からの replace コマンド生成（各置換操作で共有） */
function makeReplaceCommand(
  removed: { index: number; stroke: Stroke }[],
  added: Stroke[],
  addedIndices: number[],
): HistoryCommand {
  return {
    type: 'replace',
    removed,
    added,
    addedIndices,
  };
}

interface StrokeReplacementResult {
  strokes: Stroke[];
  removed: { index: number; stroke: Stroke }[];
  added: Stroke[];
  addedIndices: number[];
}

/**
 * 選択中ストロークを `replacementFor` の戻り値で置換し、
 * removed/added/addedIndices を同時に構築する共有ヘルパー。
 * `null` を返したストロークは元のまま保持する。
 */
function replaceSelectedStrokes(
  strokes: Stroke[],
  replacementFor: (s: Stroke, index: number) => Stroke | null,
): StrokeReplacementResult {
  const removed: { index: number; stroke: Stroke }[] = [];
  const added: Stroke[] = [];
  const addedIndices: number[] = [];

  const nextStrokes = strokes.map((s, index) => {
    const replacement = replacementFor(s, index);
    if (!replacement) return s;
    removed.push({ index, stroke: s });
    added.push(replacement);
    addedIndices.push(index);
    return replacement;
  });

  return { strokes: nextStrokes, removed, added, addedIndices };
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
    const nextPoints = offsetStrokePoints(s, dx, dy);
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
  // 0 / NaN / Infinity の拡縮は座標を破壊するため、元の配列をそのまま返す
  if (
    !Number.isFinite(scaleX) ||
    !Number.isFinite(scaleY) ||
    scaleX === 0 ||
    scaleY === 0 ||
    !Number.isFinite(origin.x) ||
    !Number.isFinite(origin.y)
  ) {
    return strokes;
  }
  const now = Date.now();
  const avgScale = (Math.abs(scaleX) + Math.abs(scaleY)) * 0.5;
  if (!Number.isFinite(avgScale) || avgScale === 0) {
    return strokes;
  }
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
  const addedIndices: number[] = [];

  for (const s of strokes) {
    if (!selectedIds.has(s.id)) continue;
    const nextPoints = offsetStrokePoints(s, offset, offset);
    addedIndices.push(strokes.length + added.length);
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
    command: makeReplaceCommand([], added, addedIndices),
  };
}

/** 選択中ストロークの色を一括変更する */
export function recolorSelectedStrokes(
  strokes: Stroke[],
  selectedIds: Set<string>,
  nextColor: string,
): { strokes: Stroke[]; command: HistoryCommand | null } {
  const now = Date.now();
  const { strokes: nextStrokes, removed, added, addedIndices } = replaceSelectedStrokes(
    strokes,
    (s) => {
      if (!selectedIds.has(s.id)) return null;
      return {
        ...s,
        id: generateId('stroke'),
        color: nextColor,
        updatedAt: now,
      };
    },
  );

  if (added.length === 0) {
    return { strokes, command: null };
  }

  return {
    strokes: nextStrokes,
    command: makeReplaceCommand(removed, added, addedIndices),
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
    command: makeReplaceCommand(removed, [], []),
  };
}

/** 選択中アセットを平行移動した新配列を生成 */
export function translateSelectedAssets(
  assets: Asset[],
  selectedAssetIds: Set<string>,
  dx: number,
  dy: number,
): Asset[] {
  if (selectedAssetIds.size === 0) return assets;
  return assets.map((a) => {
    if (!selectedAssetIds.has(a.id)) return a;
    return {
      ...a,
      x: a.x + dx,
      y: a.y + dy,
    };
  });
}

/** 選択中アセットを左上原点基準で拡縮した新配列を生成 */
export function scaleSelectedAssets(
  assets: Asset[],
  selectedAssetIds: Set<string>,
  origin: Point2D,
  scaleX: number,
  scaleY: number,
): Asset[] {
  if (selectedAssetIds.size === 0) return assets;
  if (
    !Number.isFinite(scaleX) ||
    !Number.isFinite(scaleY) ||
    scaleX <= 0 ||
    scaleY <= 0 ||
    !Number.isFinite(origin.x) ||
    !Number.isFinite(origin.y)
  ) {
    return assets;
  }

  return assets.map((a) => {
    if (!selectedAssetIds.has(a.id)) return a;
    const minSide = Math.min(24, a.width, a.height);
    const rawW = a.width * scaleX;
    const rawH = a.height * scaleY;
    // 最小サイズを下回らないように比率を保って補正する
    const clampRatio = Math.max(
      1,
      minSide / Math.max(1e-6, rawW),
      minSide / Math.max(1e-6, rawH),
    );
    return {
      ...a,
      x: origin.x + (a.x - origin.x) * scaleX,
      y: origin.y + (a.y - origin.y) * scaleY,
      width: rawW * clampRatio,
      height: rawH * clampRatio,
    };
  });
}

/** 選択中ストローク・アセットをまとめて複製する（少し右下にずらして配置） */
export function duplicateSelection(
  strokes: Stroke[],
  selectedStrokeIds: Set<string>,
  assets: Asset[],
  selectedAssetIds: Set<string>,
  offset = 24,
): {
  strokes: Stroke[];
  assets: Asset[];
  duplicatedStrokeIds: string[];
  duplicatedAssetIds: string[];
  command: HistoryCommand | null;
} {
  const now = Date.now();
  const addedStrokes: Stroke[] = [];
  const addedStrokeIndices: number[] = [];

  for (const s of strokes) {
    if (!selectedStrokeIds.has(s.id)) continue;
    const nextPoints = offsetStrokePoints(s, offset, offset);
    addedStrokeIndices.push(strokes.length + addedStrokes.length);
    addedStrokes.push({
      ...s,
      id: generateId('stroke'),
      points: nextPoints,
      bbox: computeStrokeBBox(nextPoints, s.width),
      createdAt: now,
      updatedAt: now,
    });
  }

  const addedAssets: Asset[] = [];
  const addedAssetIndices: number[] = [];
  for (const a of assets) {
    if (!selectedAssetIds.has(a.id)) continue;
    addedAssetIndices.push(assets.length + addedAssets.length);
    addedAssets.push({
      ...a,
      id: generateId('asset'),
      x: a.x + offset,
      y: a.y + offset,
      createdAt: now,
    });
  }

  if (addedStrokes.length === 0 && addedAssets.length === 0) {
    return {
      strokes,
      assets,
      duplicatedStrokeIds: [],
      duplicatedAssetIds: [],
      command: null,
    };
  }

  return {
    strokes: addedStrokes.length > 0 ? [...strokes, ...addedStrokes] : strokes,
    assets: addedAssets.length > 0 ? [...assets, ...addedAssets] : assets,
    duplicatedStrokeIds: addedStrokes.map((s) => s.id),
    duplicatedAssetIds: addedAssets.map((a) => a.id),
    command: {
      type: 'replace',
      removed: [],
      added: addedStrokes,
      addedIndices: addedStrokeIndices,
      removedAssets: [],
      addedAssets,
      addedAssetIndices,
    },
  };
}

/** 選択中ストローク・アセットを一括削除する */
export function deleteSelection(
  strokes: Stroke[],
  selectedStrokeIds: Set<string>,
  assets: Asset[],
  selectedAssetIds: Set<string>,
): { strokes: Stroke[]; assets: Asset[]; command: HistoryCommand | null } {
  const removedStrokes: { index: number; stroke: Stroke }[] = [];
  const remainingStrokes: Stroke[] = [];
  strokes.forEach((s, index) => {
    if (selectedStrokeIds.has(s.id)) {
      removedStrokes.push({ index, stroke: s });
    } else {
      remainingStrokes.push(s);
    }
  });

  const removedAssets: { index: number; asset: Asset }[] = [];
  const remainingAssets: Asset[] = [];
  assets.forEach((a, index) => {
    if (selectedAssetIds.has(a.id)) {
      removedAssets.push({ index, asset: a });
    } else {
      remainingAssets.push(a);
    }
  });

  if (removedStrokes.length === 0 && removedAssets.length === 0) {
    return { strokes, assets, command: null };
  }

  return {
    strokes: remainingStrokes,
    assets: remainingAssets,
    command: {
      type: 'replace',
      removed: removedStrokes,
      added: [],
      addedIndices: [],
      removedAssets,
      addedAssets: [],
      addedAssetIndices: [],
    },
  };
}

/**
 * 変更前後のストローク・アセット配列から単一の replace コマンドを生成（投げ縄移動・拡縮確定用）。
 * アセットは描画キャッシュ（imageCache）を活かすため ID を維持し、座標・サイズが変わったものだけ記録する。
 */
export function buildReplaceCommandForSelection(
  beforeStrokes: Stroke[],
  afterStrokes: Stroke[],
  targetStrokeIds: Set<string>,
  beforeAssets: Asset[],
  afterAssets: Asset[],
  targetAssetIds: Set<string>,
): {
  strokes: Stroke[];
  assets: Asset[];
  nextSelectedStrokeIds: string[];
  nextSelectedAssetIds: string[];
  command: HistoryCommand | null;
} {
  const afterStrokeMap = new Map(afterStrokes.map((s) => [s.id, s]));
  const strokeReplaced =
    targetStrokeIds.size > 0
      ? replaceSelectedStrokes(beforeStrokes, (oldStroke) => {
          if (!targetStrokeIds.has(oldStroke.id)) return null;
          const updated = afterStrokeMap.get(oldStroke.id);
          if (!updated) return null;
          return {
            ...updated,
            id: generateId('stroke'),
          };
        })
      : { strokes: beforeStrokes, removed: [], added: [], addedIndices: [] };

  const afterAssetMap = new Map(afterAssets.map((a) => [a.id, a]));
  const removedAssets: { index: number; asset: Asset }[] = [];
  const addedAssets: Asset[] = [];
  const addedAssetIndices: number[] = [];
  const finalAssets = beforeAssets.map((oldAsset, index) => {
    if (!targetAssetIds.has(oldAsset.id)) return oldAsset;
    const updated = afterAssetMap.get(oldAsset.id);
    if (!updated) return oldAsset;
    const changed =
      Math.abs(updated.x - oldAsset.x) > 1e-4 ||
      Math.abs(updated.y - oldAsset.y) > 1e-4 ||
      Math.abs(updated.width - oldAsset.width) > 1e-4 ||
      Math.abs(updated.height - oldAsset.height) > 1e-4;
    if (!changed) return oldAsset;
    removedAssets.push({ index, asset: oldAsset });
    addedAssets.push(updated);
    addedAssetIndices.push(index);
    return updated;
  });

  if (strokeReplaced.added.length === 0 && addedAssets.length === 0) {
    return {
      strokes: beforeStrokes,
      assets: beforeAssets,
      nextSelectedStrokeIds: Array.from(targetStrokeIds),
      nextSelectedAssetIds: Array.from(targetAssetIds),
      command: null,
    };
  }

  return {
    strokes: strokeReplaced.strokes,
    assets: finalAssets,
    nextSelectedStrokeIds:
      strokeReplaced.added.length > 0
        ? strokeReplaced.added.map((s) => s.id)
        : Array.from(targetStrokeIds),
    nextSelectedAssetIds: Array.from(targetAssetIds),
    command: {
      type: 'replace',
      removed: strokeReplaced.removed,
      added: strokeReplaced.added,
      addedIndices: strokeReplaced.addedIndices,
      removedAssets,
      addedAssets,
      addedAssetIndices,
    },
  };
}

/** 変更前後のストローク配列から replace コマンドを生成（投げ縄移動・拡縮確定用） */
export function buildReplaceCommandForIds(
  beforeStrokes: Stroke[],
  afterStrokes: Stroke[],
  targetIds: Set<string>,
): { strokes: Stroke[]; nextSelectedIds: string[]; command: HistoryCommand | null } {
  const afterMap = new Map(afterStrokes.map((s) => [s.id, s]));

  const {
    strokes: finalStrokes,
    removed,
    added,
    addedIndices,
  } = replaceSelectedStrokes(beforeStrokes, (oldStroke) => {
    if (!targetIds.has(oldStroke.id)) return null;
    const updated = afterMap.get(oldStroke.id);
    if (!updated) return null;
    return {
      ...updated,
      id: generateId('stroke'),
    };
  });

  if (added.length === 0) {
    return { strokes: beforeStrokes, nextSelectedIds: Array.from(targetIds), command: null };
  }

  return {
    strokes: finalStrokes,
    nextSelectedIds: added.map((s) => s.id),
    command: makeReplaceCommand(removed, added, addedIndices),
  };
}
