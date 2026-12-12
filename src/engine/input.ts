import type { CameraState, StrokePoint } from '../types/note';
import {
  panBy,
  screenToWorld,
  snapRotation,
  transformCameraAtAnchor,
  zoomAtPoint,
  type Point2D,
} from './camera';

export interface CanvasInputCallbacks {
  getCamera: () => CameraState;
  onCameraChange: (nextCamera: CameraState) => void;
  onCameraCommit?: (nextCamera: CameraState) => void;
  onStrokeStart: (point: StrokePoint, pointerType: string) => void;
  onStrokeMove: (points: StrokePoint[]) => void;
  onStrokeEnd: () => void;
  onStrokeCancel: () => void;
  /** 2本指タップUndo（設定ON時のみ発火） */
  onTwoFingerTap?: () => void;
  /** 3本指タップRedo（設定ON時のみ発火） */
  onThreeFingerTap?: () => void;
}

export interface CanvasInputOptions {
  /** スタイラス専用モード（初期ON：ペンで描画、指でパン＆ピンチ） */
  stylusOnly?: boolean;
  /** 手のひら（移動）モード */
  panMode?: boolean;
  /** 2本指/3本指タップのUndo/Redo（初期ON・設定からOFF切替可） */
  multiFingerTapUndo?: boolean;
}

interface TrackedPointer {
  id: number;
  x: number;
  y: number;
  pointerType: string;
}

/**
 * 描画誤爆を防ぐための極端に大きな手のひら接触サイズ閾値（px）。
 * iPad の通常指タッチ（40〜60px程度になり得る）を誤って弾かないよう大きめに設定し、
 * かつ「描画開始時のみ」判定する（パン・ピンチは絶対に弾かない）。
 */
const PALM_DRAW_THRESHOLD_PX = 90;
/** 2本指回転の誤爆防止デッドゾーン（ラジアン: 約10°） */
const ROTATION_UNLOCK_RAD = (10 * Math.PI) / 180;

/**
 * iPad / タッチ / スタイラス / PC すべてで快適に動くキャンバス入力コントローラ。
 * - iPad Safari で指パン・2本指ピンチ＆回転が奪われないよう touchstart/touchmove を保護
 * - 2本指から1本離した際も残りの指でシームレスにパン継続
 * - スタイラス描画中のみタッチを無視する確実なパームリジェクション
 */
export class CanvasInputController {
  private readonly element: HTMLElement;
  private readonly callbacks: CanvasInputCallbacks;
  private stylusOnly: boolean;
  private panMode: boolean;
  private multiFingerTapUndo: boolean;

  private drawingPointerId: number | null = null;
  private activePenPointerId: number | null = null;

  private panningPointerId: number | null = null;
  private panLastX = 0;
  private panLastY = 0;
  private spacePressed = false;

  // 2本指ピンチ＆回転アンカー状態
  private readonly touchPointers = new Map<number, TrackedPointer>();
  private isPinching = false;
  private pinchWorldAnchor: Point2D = { x: 0, y: 0 };
  private pinchStartDistance = 1;
  private pinchStartAngle = 0;
  private pinchStartZoom = 1;
  private pinchStartRotation = 0;
  private pinchRotationUnlocked = false;

  // 2本指/3本指タップ判定用（設定ON時のみ）
  private tapGestureStartTime = 0;
  private tapGestureMaxFingers = 0;
  private tapGestureMoved = false;
  private readonly tapStartPositions = new Map<number, Point2D>();

  private wheelCommitTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    element: HTMLElement,
    callbacks: CanvasInputCallbacks,
    options: CanvasInputOptions = {},
  ) {
    this.element = element;
    this.callbacks = callbacks;
    this.stylusOnly = options.stylusOnly ?? true;
    this.panMode = options.panMode ?? false;
    this.multiFingerTapUndo = options.multiFingerTapUndo ?? true;

    this.updateCursor();
    this.bindEvents();
  }

  public setStylusOnly(enabled: boolean): void {
    this.stylusOnly = enabled;
  }

  public isStylusOnly(): boolean {
    return this.stylusOnly;
  }

  public setPanMode(enabled: boolean): void {
    this.panMode = enabled;
    this.updateCursor();
  }

  public isPanMode(): boolean {
    return this.panMode;
  }

  public setMultiFingerTapUndo(enabled: boolean): void {
    this.multiFingerTapUndo = enabled;
  }

  public destroy(): void {
    this.element.removeEventListener('pointerdown', this.handlePointerDown);
    this.element.removeEventListener('pointermove', this.handlePointerMove);
    this.element.removeEventListener('pointerup', this.handlePointerUp);
    this.element.removeEventListener('pointercancel', this.handlePointerCancel);
    this.element.removeEventListener('lostpointercapture', this.handleLostPointerCapture);
    this.element.removeEventListener('touchstart', this.preventTouchDefault);
    this.element.removeEventListener('touchmove', this.preventTouchDefault);
    this.element.removeEventListener('wheel', this.handleWheel);
    this.element.removeEventListener('contextmenu', this.handleContextMenu);
    this.element.removeEventListener('gesturestart', this.preventGesture as EventListener);
    this.element.removeEventListener('gesturechange', this.preventGesture as EventListener);
    this.element.removeEventListener('gestureend', this.preventGesture as EventListener);
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);

    if (this.wheelCommitTimer !== null) {
      clearTimeout(this.wheelCommitTimer);
      this.wheelCommitTimer = null;
    }
  }

  private bindEvents(): void {
    this.element.addEventListener('pointerdown', this.handlePointerDown);
    this.element.addEventListener('pointermove', this.handlePointerMove);
    this.element.addEventListener('pointerup', this.handlePointerUp);
    this.element.addEventListener('pointercancel', this.handlePointerCancel);
    this.element.addEventListener('lostpointercapture', this.handleLostPointerCapture);
    // iPadOS Safari で指のパン・2本指ピンチがブラウザのスクロール/ズームに奪われるのを防ぐ
    this.element.addEventListener('touchstart', this.preventTouchDefault, { passive: false });
    this.element.addEventListener('touchmove', this.preventTouchDefault, { passive: false });
    this.element.addEventListener('wheel', this.handleWheel, { passive: false });
    this.element.addEventListener('contextmenu', this.handleContextMenu);
    this.element.addEventListener('gesturestart', this.preventGesture as EventListener, {
      passive: false,
    });
    this.element.addEventListener('gesturechange', this.preventGesture as EventListener, {
      passive: false,
    });
    this.element.addEventListener('gestureend', this.preventGesture as EventListener, {
      passive: false,
    });
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
  }

  private updateCursor(grabbing = false): void {
    if (grabbing) {
      this.element.style.cursor = 'grabbing';
    } else if (this.panMode || this.spacePressed) {
      this.element.style.cursor = 'grab';
    } else {
      this.element.style.cursor = 'crosshair';
    }
  }

  private readonly preventTouchDefault = (e: TouchEvent): void => {
    e.preventDefault();
  };

  private readonly preventGesture = (e: Event): void => {
    e.preventDefault();
  };

  private readonly handleContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
  };

  private readonly handleKeyDown = (e: KeyboardEvent): void => {
    if (e.code === 'Space' && !this.isTextInputFocused()) {
      e.preventDefault();
      if (!this.spacePressed) {
        this.spacePressed = true;
        this.updateCursor(this.panningPointerId !== null);
      }
    }
  };

  private readonly handleKeyUp = (e: KeyboardEvent): void => {
    if (e.code === 'Space') {
      this.spacePressed = false;
      this.updateCursor(this.panningPointerId !== null);
    }
  };

  private isTextInputFocused(): boolean {
    const active = document.activeElement;
    if (!active) return false;
    const tag = active.tagName.toLowerCase();
    return tag === 'input' || tag === 'textarea' || (active as HTMLElement).isContentEditable;
  }

  private getLocalPoint(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.element.getBoundingClientRect();
    return {
      x: clientX - rect.left,
      y: clientY - rect.top,
    };
  }

  private toStrokePoint(e: PointerEvent): StrokePoint {
    const local = this.getLocalPoint(e.clientX, e.clientY);
    const world = screenToWorld(this.callbacks.getCamera(), local.x, local.y);
    const rawPressure = e.pointerType === 'pen' ? e.pressure : 0.5;
    const pressure = rawPressure > 0 ? Math.min(1, Math.max(0.05, rawPressure)) : 0.5;
    return {
      x: world.x,
      y: world.y,
      pressure,
      timestamp: e.timeStamp || Date.now(),
    };
  }

  private isLargePalmForDrawing(e: PointerEvent): boolean {
    if (e.pointerType !== 'touch') return false;
    return e.width > PALM_DRAW_THRESHOLD_PX || e.height > PALM_DRAW_THRESHOLD_PX;
  }

  private readonly handlePointerDown = (e: PointerEvent): void => {
    // 1. パームリジェクション: スタイラスが実際に接地している間だけタッチを無視
    if (e.pointerType === 'touch' && this.activePenPointerId !== null) {
      return;
    }

    // 2. スタイラス入力（Apple Pencil等）
    if (e.pointerType === 'pen') {
      this.activePenPointerId = e.pointerId;
      // 進行中のタッチ操作をクリアしてペンを最優先
      this.touchPointers.clear();
      this.isPinching = false;

      if (this.panMode) {
        this.startPanning(e);
        return;
      }
      if (this.panningPointerId !== null) {
        this.panningPointerId = null;
      }
      if (this.drawingPointerId !== null && this.drawingPointerId !== e.pointerId) {
        this.callbacks.onStrokeCancel();
        this.drawingPointerId = null;
      }
      this.startDrawing(e);
      return;
    }

    // 3. マウス入力
    if (e.pointerType === 'mouse') {
      const wantsPan =
        e.button === 1 || e.button === 2 || (e.button === 0 && (this.spacePressed || this.panMode));
      if (wantsPan) {
        this.startPanning(e);
        return;
      }
      if (e.button === 0) {
        this.startDrawing(e);
      }
      return;
    }

    // 4. タッチ入力（iPad / スマホ）
    if (e.pointerType === 'touch') {
      const local = this.getLocalPoint(e.clientX, e.clientY);
      this.touchPointers.set(e.pointerId, {
        id: e.pointerId,
        x: local.x,
        y: local.y,
        pointerType: e.pointerType,
      });

      if (this.touchPointers.size === 1) {
        this.tapGestureStartTime = Date.now();
        this.tapGestureMaxFingers = 1;
        this.tapGestureMoved = false;
        this.tapStartPositions.clear();
      }
      this.tapStartPositions.set(e.pointerId, { x: local.x, y: local.y });
      if (this.touchPointers.size > this.tapGestureMaxFingers) {
        this.tapGestureMaxFingers = this.touchPointers.size;
      }

      // 2本指タッチ → 吸い付くパン＆ズーム＆自由回転へ即座に移行
      if (this.touchPointers.size >= 2) {
        if (this.drawingPointerId !== null) {
          this.callbacks.onStrokeCancel();
          this.drawingPointerId = null;
        }
        this.panningPointerId = null;
        this.beginPinch();
        return;
      }

      // 1本指タッチ
      if (this.touchPointers.size === 1) {
        if (this.stylusOnly || this.panMode) {
          // スタイラス専用ON または 手のひらモード: 指は常に自由パン（パーム判定で弾かない！）
          this.startPanning(e);
        } else {
          // 指描画モード: 極端に大きい手のひら接触だけ除外して描画
          if (this.isLargePalmForDrawing(e)) {
            this.touchPointers.delete(e.pointerId);
            return;
          }
          this.startDrawing(e);
        }
      }
    }
  };

  private readonly handlePointerMove = (e: PointerEvent): void => {
    // 2本指ピンチズーム＆パン＆回転
    if (e.pointerType === 'touch' && this.touchPointers.has(e.pointerId)) {
      const local = this.getLocalPoint(e.clientX, e.clientY);
      const startPos = this.tapStartPositions.get(e.pointerId);
      if (startPos && Math.hypot(local.x - startPos.x, local.y - startPos.y) > 24) {
        this.tapGestureMoved = true;
      }
      const tracked = this.touchPointers.get(e.pointerId);
      if (tracked) {
        tracked.x = local.x;
        tracked.y = local.y;
      }
      if (this.isPinching && this.touchPointers.size >= 2) {
        this.updatePinch();
        return;
      }
    }

    // 1本指 / マウス パン中
    if (this.panningPointerId === e.pointerId) {
      const local = this.getLocalPoint(e.clientX, e.clientY);
      const dx = local.x - this.panLastX;
      const dy = local.y - this.panLastY;
      this.panLastX = local.x;
      this.panLastY = local.y;
      if (dx !== 0 || dy !== 0) {
        const next = panBy(this.callbacks.getCamera(), dx, dy);
        this.callbacks.onCameraChange(next);
      }
      return;
    }

    // 描画中（getCoalescedEvents で120Hz以上のサンプリングを取りこぼさない）
    if (this.drawingPointerId === e.pointerId) {
      const coalesced =
        typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
      const events = coalesced.length > 0 ? coalesced : [e];
      const points = events.map((ev) => this.toStrokePoint(ev));
      this.callbacks.onStrokeMove(points);
    }
  };

  private readonly handlePointerUp = (e: PointerEvent): void => {
    this.releasePointer(e, false);
  };

  private readonly handlePointerCancel = (e: PointerEvent): void => {
    this.releasePointer(e, true);
  };

  private readonly handleLostPointerCapture = (e: PointerEvent): void => {
    if (e.pointerId === this.activePenPointerId) {
      this.activePenPointerId = null;
    }
  };

  private releasePointer(e: PointerEvent, cancelled: boolean): void {
    if (e.pointerId === this.activePenPointerId) {
      this.activePenPointerId = null;
    }

    if (e.pointerType === 'touch') {
      this.touchPointers.delete(e.pointerId);

      // 全指が離れたタイミングで 2本指/3本指シングルタップ判定（Procreate風の軽快な反応）
      if (
        !cancelled &&
        this.multiFingerTapUndo &&
        this.touchPointers.size === 0 &&
        !this.tapGestureMoved &&
        Date.now() - this.tapGestureStartTime <= 350
      ) {
        if (this.tapGestureMaxFingers === 2) {
          this.callbacks.onTwoFingerTap?.();
        } else if (this.tapGestureMaxFingers >= 3) {
          this.callbacks.onThreeFingerTap?.();
        }
      }

      if (this.isPinching && this.touchPointers.size < 2) {
        this.isPinching = false;
        this.callbacks.onCameraCommit?.(this.callbacks.getCamera());

        // 2本指から1本離したとき、残った1本でそのまま滑らかにパン継続（スタイラス専用/手のひら時）
        if (!cancelled && this.touchPointers.size === 1 && (this.stylusOnly || this.panMode)) {
          const remaining = Array.from(this.touchPointers.values())[0];
          if (remaining) {
            this.panningPointerId = remaining.id;
            this.panLastX = remaining.x;
            this.panLastY = remaining.y;
          }
        }
      }
    }

    if (this.panningPointerId === e.pointerId) {
      this.panningPointerId = null;
      this.updateCursor(false);
      if (!cancelled) {
        this.callbacks.onCameraCommit?.(this.callbacks.getCamera());
      }
    }

    if (this.drawingPointerId === e.pointerId) {
      this.drawingPointerId = null;
      if (cancelled) {
        this.callbacks.onStrokeCancel();
      } else {
        this.callbacks.onStrokeEnd();
      }
    }
  }

  private readonly handleWheel = (e: WheelEvent): void => {
    e.preventDefault();
    const local = this.getLocalPoint(e.clientX, e.clientY);
    const camera = this.callbacks.getCamera();

    // Alt + ホイール: カーソル中心にキャンバス回転
    if (e.altKey) {
      const worldAnchor = screenToWorld(camera, local.x, local.y);
      const deltaRad = (e.deltaY * 0.08 * Math.PI) / 180;
      const nextRot = snapRotation((camera.rotation ?? 0) + deltaRad, 3);
      const next = transformCameraAtAnchor(worldAnchor, local.x, local.y, camera.zoom, nextRot);
      this.callbacks.onCameraChange(next);
    } else if (
      e.ctrlKey ||
      (!e.shiftKey && e.deltaX === 0 && (e.deltaMode !== 0 || Math.abs(e.deltaY) >= 48))
    ) {
      // ピンチジェスチャー（ctrlKey）またはマウスホイール → カーソル中心ズーム
      const sensitivity = e.ctrlKey ? 0.008 : 0.0014;
      const factor = Math.exp(-e.deltaY * sensitivity);
      const next = zoomAtPoint(camera, camera.zoom * factor, local.x, local.y);
      this.callbacks.onCameraChange(next);
    } else {
      // トラックパッド2本指スクロールまたは Shift+ホイール → 上下左右へ自由パン
      const dx = e.shiftKey && e.deltaX === 0 ? -e.deltaY : -e.deltaX;
      const dy = e.shiftKey && e.deltaX === 0 ? 0 : -e.deltaY;
      const next = panBy(camera, dx, dy);
      this.callbacks.onCameraChange(next);
    }

    if (this.wheelCommitTimer !== null) {
      clearTimeout(this.wheelCommitTimer);
    }
    this.wheelCommitTimer = setTimeout(() => {
      this.wheelCommitTimer = null;
      this.callbacks.onCameraCommit?.(this.callbacks.getCamera());
    }, 220);
  };

  private startDrawing(e: PointerEvent): void {
    this.drawingPointerId = e.pointerId;
    try {
      this.element.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    this.callbacks.onStrokeStart(this.toStrokePoint(e), e.pointerType);
  }

  private startPanning(e: PointerEvent): void {
    this.panningPointerId = e.pointerId;
    const local = this.getLocalPoint(e.clientX, e.clientY);
    this.panLastX = local.x;
    this.panLastY = local.y;
    if (e.pointerType === 'mouse') {
      this.updateCursor(true);
    }
    try {
      this.element.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  }

  private beginPinch(): void {
    const pointers = Array.from(this.touchPointers.values());
    if (pointers.length < 2) return;
    const [p1, p2] = pointers;

    const centerX = (p1.x + p2.x) * 0.5;
    const centerY = (p1.y + p2.y) * 0.5;
    const camera = this.callbacks.getCamera();

    this.pinchWorldAnchor = screenToWorld(camera, centerX, centerY);
    this.pinchStartDistance = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1;
    this.pinchStartAngle = Math.atan2(p2.y - p1.y, p2.x - p1.x);
    this.pinchStartZoom = camera.zoom;
    this.pinchStartRotation = camera.rotation ?? 0;
    this.pinchRotationUnlocked = Math.abs(this.pinchStartRotation) > 0.001;
    this.isPinching = true;
  }

  private updatePinch(): void {
    const pointers = Array.from(this.touchPointers.values());
    if (pointers.length < 2) return;
    const [p1, p2] = pointers;

    const centerX = (p1.x + p2.x) * 0.5;
    const centerY = (p1.y + p2.y) * 0.5;
    const distance = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1;
    const angle = Math.atan2(p2.y - p1.y, p2.x - p1.x);

    const nextZoom = this.pinchStartZoom * (distance / this.pinchStartDistance);

    let angleDelta = angle - this.pinchStartAngle;
    while (angleDelta > Math.PI) angleDelta -= Math.PI * 2;
    while (angleDelta < -Math.PI) angleDelta += Math.PI * 2;

    if (!this.pinchRotationUnlocked && Math.abs(angleDelta) >= ROTATION_UNLOCK_RAD) {
      this.pinchRotationUnlocked = true;
    }

    const nextRotation = this.pinchRotationUnlocked
      ? snapRotation(this.pinchStartRotation + angleDelta, 5)
      : this.pinchStartRotation;

    const next = transformCameraAtAnchor(
      this.pinchWorldAnchor,
      centerX,
      centerY,
      nextZoom,
      nextRotation,
    );
    this.callbacks.onCameraChange(next);
  }
}
