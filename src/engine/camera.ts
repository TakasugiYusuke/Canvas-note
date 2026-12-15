import type { BBox, CameraState, Page } from '../types/note';

/** ズーム範囲（Task 2 決定 2: B — 10% 〜 500%） */
export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 5.0;

export interface Point2D {
  x: number;
  y: number;
}

/** ズーム倍率を許容範囲（10% 〜 500%）に丸める */
export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

/** 回転角（ラジアン）を -π 〜 +π に正規化する */
export function normalizeRotation(rad: number): number {
  if (!Number.isFinite(rad)) return 0;
  let r = rad % (Math.PI * 2);
  if (r > Math.PI) r -= Math.PI * 2;
  if (r < -Math.PI) r += Math.PI * 2;
  return r;
}

/** 0° / 90° / 180° / -90° 付近で軽くスナップさせる */
export function snapRotation(rad: number, thresholdDeg = 5): number {
  const norm = normalizeRotation(rad);
  const threshold = (thresholdDeg * Math.PI) / 180;
  const targets = [0, Math.PI / 2, -Math.PI / 2, Math.PI, -Math.PI];
  for (const t of targets) {
    if (Math.abs(norm - t) <= threshold) {
      return t === -Math.PI ? Math.PI : t;
    }
  }
  return norm;
}

/**
 * スクリーン座標（CSS px）をワールド座標へ変換する。
 * Canvas 変換順序: translate(camera.x, camera.y) -> rotate(rotation) -> scale(zoom)
 */
export function screenToWorld(camera: CameraState, screenX: number, screenY: number): Point2D {
  const dx = screenX - camera.x;
  const dy = screenY - camera.y;
  const rot = camera.rotation ?? 0;
  // zoom===0 / 非有限値は Infinity・NaN を生むため安全な最小ズームへフォールバックする
  const safeZoom =
    Number.isFinite(camera.zoom) && camera.zoom !== 0 ? camera.zoom : MIN_ZOOM;

  if (rot === 0) {
    return {
      x: dx / safeZoom,
      y: dy / safeZoom,
    };
  }

  const cos = Math.cos(-rot);
  const sin = Math.sin(-rot);
  return {
    x: (dx * cos - dy * sin) / safeZoom,
    y: (dx * sin + dy * cos) / safeZoom,
  };
}

/** ワールド座標をスクリーン座標（CSS px）へ変換する */
export function worldToScreen(camera: CameraState, worldX: number, worldY: number): Point2D {
  const sx = worldX * camera.zoom;
  const sy = worldY * camera.zoom;
  const rot = camera.rotation ?? 0;

  if (rot === 0) {
    return {
      x: sx + camera.x,
      y: sy + camera.y,
    };
  }

  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  return {
    x: sx * cos - sy * sin + camera.x,
    y: sx * sin + sy * cos + camera.y,
  };
}

/** 現在のビューポートが映しているワールド座標上の外接矩形（BBox）を返す（回転対応） */
export function getViewportWorldBounds(
  camera: CameraState,
  viewportWidth: number,
  viewportHeight: number,
  marginScreenPx = 32,
): BBox {
  const c1 = screenToWorld(camera, -marginScreenPx, -marginScreenPx);
  const c2 = screenToWorld(camera, viewportWidth + marginScreenPx, -marginScreenPx);
  const c3 = screenToWorld(camera, viewportWidth + marginScreenPx, viewportHeight + marginScreenPx);
  const c4 = screenToWorld(camera, -marginScreenPx, viewportHeight + marginScreenPx);

  return {
    minX: Math.min(c1.x, c2.x, c3.x, c4.x),
    minY: Math.min(c1.y, c2.y, c3.y, c4.y),
    maxX: Math.max(c1.x, c2.x, c3.x, c4.x),
    maxY: Math.max(c1.y, c2.y, c3.y, c4.y),
  };
}

/** 2つの BBox が交差しているか判定する（ビューポートカリング用） */
export function bboxIntersects(a: BBox, b: BBox): boolean {
  return a.maxX >= b.minX && a.minX <= b.maxX && a.maxY >= b.minY && a.minY <= b.maxY;
}

/** 指定スクリーン座標を固定点としてズームする（回転角を維持） */
export function zoomAtPoint(
  camera: CameraState,
  nextZoom: number,
  screenX: number,
  screenY: number,
): CameraState {
  const worldAnchor = screenToWorld(camera, screenX, screenY);
  return transformCameraAtAnchor(worldAnchor, screenX, screenY, nextZoom, camera.rotation ?? 0);
}

/** 指定スクリーン座標を固定点としてズーム＆回転を同時に適用する（イラストアプリ風2本指操作用） */
export function transformCameraAtAnchor(
  worldAnchor: Point2D,
  screenAnchorX: number,
  screenAnchorY: number,
  nextZoom: number,
  nextRotation: number,
): CameraState {
  const clamped = clampZoom(nextZoom);
  const rot = normalizeRotation(nextRotation);
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  const rx = (worldAnchor.x * cos - worldAnchor.y * sin) * clamped;
  const ry = (worldAnchor.x * sin + worldAnchor.y * cos) * clamped;

  return {
    x: screenAnchorX - rx,
    y: screenAnchorY - ry,
    zoom: clamped,
    rotation: rot,
  };
}

/** 指定スクリーン座標を中心に回転角だけをリセット（0°）する */
export function resetRotationAtCenter(
  camera: CameraState,
  viewportWidth: number,
  viewportHeight: number,
): CameraState {
  const cx = viewportWidth * 0.5;
  const cy = viewportHeight * 0.5;
  const worldCenter = screenToWorld(camera, cx, cy);
  return transformCameraAtAnchor(worldCenter, cx, cy, camera.zoom, 0);
}

/** スクリーン座標の移動量だけカメラをパンする */
export function panBy(camera: CameraState, deltaX: number, deltaY: number): CameraState {
  return {
    x: camera.x + deltaX,
    y: camera.y + deltaY,
    zoom: camera.zoom,
    rotation: camera.rotation ?? 0,
  };
}

/** ページ中央揃え時の画面端パディング（CSS px） */
const CENTERED_CAMERA_PADDING_PX = 48;
/** ページ中央揃え時に用紙上端が寄る最小オフセット（CSS px、ツールバー等の回避用） */
const CENTERED_CAMERA_MIN_TOP_PX = 76;
/** 極小ビューポートでも割算が破綻しないための最小ビューポート/余白（px） */
const MIN_VIEWPORT_PX = 1;

/** ページ種別に応じた初期カメラ（100%表示またはページ中央揃え、回転0°）を算出する */
export function createCenteredCamera(
  page: Page,
  viewportWidth: number,
  viewportHeight: number,
): CameraState {
  const safeWidth = Math.max(MIN_VIEWPORT_PX, Number.isFinite(viewportWidth) ? viewportWidth : MIN_VIEWPORT_PX);
  const safeHeight = Math.max(
    MIN_VIEWPORT_PX,
    Number.isFinite(viewportHeight) ? viewportHeight : MIN_VIEWPORT_PX,
  );
  if (page.sizePreset !== 'infinite' && page.width && page.height) {
    const padding = CENTERED_CAMERA_PADDING_PX;
    const availableWidth = Math.max(MIN_VIEWPORT_PX, safeWidth - padding * 2);
    const availableHeight = Math.max(MIN_VIEWPORT_PX, safeHeight - padding * 2);
    const fitZoom = Math.min(1, availableWidth / page.width, availableHeight / page.height);
    const zoom = clampZoom(fitZoom);
    return {
      x: (safeWidth - page.width * zoom) / 2,
      y: Math.max(CENTERED_CAMERA_MIN_TOP_PX, (safeHeight - page.height * zoom) / 2),
      zoom,
      rotation: 0,
    };
  }
  return {
    x: 0,
    y: 0,
    zoom: 1,
    rotation: 0,
  };
}
