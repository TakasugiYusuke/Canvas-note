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
  onStrokeEnd: (finalPoint?: StrokePoint) => void;
  onStrokeCancel: () => void;
  /** ポップオーバー等が開いているとき true を返して閉じ、キャンバス操作を抑止する */
  onBeforeCanvasPointerDown?: () => boolean;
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
  /** パームガード強化（ON時は1本指タッチを完全に無視し、2本指のみでパン・ズーム） */
  strictPalmRejection?: boolean;
}

interface TrackedPointer {
  id: number;
  x: number;
  y: number;
  pointerType: string;
}

export interface RawPointerSampleLike {
  clientX: number;
  clientY: number;
  timeStamp: number;
}

/**
 * iPadOS Safari で明らかに手のひら（Palm）と判定する接触サイズ閾値（px）。
 * 注意: iPadOS Safari の通常指タッチは width/height が 40〜60px になるため、
 * 通常の指パン・ピンチを絶対に弾かないよう 85px 以上のみパーム扱いとする。
 */
const PALM_CONTACT_THRESHOLD_PX = 85;
/** Apple Pencil 接地・ホバー・離脱後にタッチ入力を抑止するクールダウン時間（ms） */
const PEN_PALM_COOLDOWN_MS = 450;
/** 1本指パン開始時の誤接触デッドゾーン（px） */
const PAN_START_DEADZONE_PX = 6;
/** 2本指回転の誤爆防止デッドゾーン（ラジアン: 約10°） */
const ROTATION_UNLOCK_RAD = (10 * Math.PI) / 180;
/** coalesced バッチ内で逆行/スパイクと判定する最小変位（画面 px） */
const COALESCED_SPIKE_MIN_DIST_PX = 4.0;
/** Apple Pencil 240Hz 相当の名目ステップ（ms） */
const NOMINAL_PEN_STEP_MS = 1000 / 240;

/** ライブ描画先端用の最新 OS 予測点列（Safari 18.2+ / HTTPS、履歴には絶対保存しない） */
let latestPredictedPoints: StrokePoint[] = [];

export function getLatestPredictedPoints(): readonly StrokePoint[] {
  return latestPredictedPoints;
}

export function clearLatestPredictedPoints(): void {
  latestPredictedPoints = [];
}

/**
 * iPadOS Safari の `getCoalescedEvents()` で報告されている
 * 1) タイムスタンプ順序逆転
 * 2) 前フレームより古いバッチ混入
 * 3) 1サンプルだけの逆行スワップ / 飛び出しスパイク
 * を除去しつつ、本物の鋭角折り返し（「く」「え」「レ」等）は100%保護する純粋関数。
 */
export function sanitizeCoalescedSamples<T extends RawPointerSampleLike>(
  rawSamples: readonly T[],
  fallbackEvent: T,
  lastRawEventTimeStamp: number,
  prevAcceptedScreenPoints: readonly Point2D[],
  enableSpikeFilter: boolean,
): { samples: T[]; maxTimeStamp: number } {
  const candidates = rawSamples.length > 0 ? Array.from(rawSamples) : [fallbackEvent];

  // 1. タイムスタンプが逆転している場合のみ安定ソート
  let needsSort = false;
  for (let i = 1; i < candidates.length; i++) {
    const prevTs = candidates[i - 1].timeStamp;
    const currTs = candidates[i].timeStamp;
    if (prevTs > 0 && currTs > 0 && currTs < prevTs) {
      needsSort = true;
      break;
    }
  }
  if (needsSort) {
    candidates.sort((a, b) => a.timeStamp - b.timeStamp);
  }

  // 2. 前回受理済みの生タイムスタンプより明らかに古いサンプルを棄却
  let filtered: T[] = [];
  if (lastRawEventTimeStamp > 0) {
    for (let i = 0; i < candidates.length; i++) {
      const ev = candidates[i];
      if (ev.timeStamp > 0 && ev.timeStamp < lastRawEventTimeStamp - 0.5) {
        continue;
      }
      filtered.push(ev);
    }
  } else {
    filtered = candidates;
  }

  if (filtered.length === 0) {
    filtered = [fallbackEvent];
  }

  let maxTimeStamp = lastRawEventTimeStamp;
  for (let i = 0; i < filtered.length; i++) {
    const ts = filtered[i].timeStamp;
    if (ts > maxTimeStamp) {
      maxTimeStamp = ts;
    }
  }

  // 3. ペン入力の複数サンプルバッチに対してのみ、4点構造（prevPrev -> prev -> curr -> next）で
  //    「順序入れ替わり（連続2反転）」または「1点飛び出し即復帰スパイク」を除去する。
  //    本物の鋭角折り返し（ヘアピン）は反転が1回のみで prevPrev->prev と prev->next が同方向にならないため安全に通過する。
  if (!enableSpikeFilter || filtered.length < 2) {
    return { samples: filtered, maxTimeStamp };
  }

  const hist: Point2D[] = prevAcceptedScreenPoints.map((p) => ({ x: p.x, y: p.y }));
  const cleaned: T[] = [];

  for (let i = 0; i < filtered.length; i++) {
    const ev = filtered[i];
    const curr: Point2D = { x: ev.clientX, y: ev.clientY };

    if (hist.length >= 2 && i + 1 < filtered.length) {
      const prevPrev = hist[hist.length - 2];
      const prev = hist[hist.length - 1];
      const nextEv = filtered[i + 1];
      const next: Point2D = { x: nextEv.clientX, y: nextEv.clientY };

      const vx0 = prev.x - prevPrev.x;
      const vy0 = prev.y - prevPrev.y;
      const len0 = Math.hypot(vx0, vy0);

      const vx1 = curr.x - prev.x;
      const vy1 = curr.y - prev.y;
      const len1 = Math.hypot(vx1, vy1);

      const vx2 = next.x - curr.x;
      const vy2 = next.y - curr.y;
      const len2 = Math.hypot(vx2, vy2);

      const vxd = next.x - prev.x;
      const vyd = next.y - prev.y;
      const lend = Math.hypot(vxd, vyd);

      if (len0 > 0.5 && len1 > COALESCED_SPIKE_MIN_DIST_PX && len2 > 0.5 && lend > 0.5) {
        const dot01 = (vx0 * vx1 + vy0 * vy1) / (len0 * len1);
        const dot12 = (vx1 * vx2 + vy1 * vy2) / (len1 * len2);
        const dot0d = (vx0 * vxd + vy0 * vyd) / (len0 * lend);

        const isRetrogradeSwap = dot01 < -0.75 && dot12 < -0.75 && dot0d > 0.5;
        const isOutlierSpike = dot12 < -0.75 && lend < len1 * 0.55 && dot0d > 0.5;

        if (isRetrogradeSwap || isOutlierSpike) {
          continue;
        }
      }
    }

    cleaned.push(ev);
    const lastHist = hist[hist.length - 1];
    if (!lastHist || Math.hypot(curr.x - lastHist.x, curr.y - lastHist.y) > 0.01) {
      hist.push(curr);
      if (hist.length > 4) {
        hist.shift();
      }
    }
  }

  return {
    samples: cleaned.length > 0 ? cleaned : [filtered[filtered.length - 1]],
    maxTimeStamp,
  };
}

/**
 * iPad / タッチ / スタイラス / PC すべてで快適に動くキャンバス入力コントローラ。
 * - iPad Safari で指パン・2本指ピンチ＆回転が奪われないよう touchstart/touchmove を保護
 * - 2本指から1本離した際も残りの指でシームレスにパン継続
 * - スタイラス描画中のみタッチを無視する確実なパームリジェクション
 * - iPad Safari 超速連続筆記向けの coalesced ガード＋orphan-pointermove 救済＋重なり画確定
 */
export class CanvasInputController {
  private readonly element: HTMLElement;
  private readonly callbacks: CanvasInputCallbacks;
  private stylusOnly: boolean;
  private panMode: boolean;
  private multiFingerTapUndo: boolean;
  private strictPalmRejection: boolean;

  private drawingPointerId: number | null = null;
  private activePenPointerId: number | null = null;
  /** 直前に終了/キャンセルしたペン pointerId（終了直後の残留 pointermove で誤復活しないため） */
  private lastEndedPenPointerId: number | null = null;
  /** ストローク中の前回サンプル時刻（Safari の同一 coalesced タイムスタンプ補間用） */
  private lastStrokeSampleTime = 0;
  /** 前回受理した生イベントの timeStamp（古い coalesced バッチ棄却用） */
  private lastRawEventTimeStamp = 0;
  /** 直近2点の受理済み画面座標（coalesced 逆行スパイク検知用） */
  private lastAcceptedScreenPoints: Point2D[] = [];
  /** 最後に Apple Pencil の接地・ホバー・離脱を検知した時刻（パームクールダウン用） */
  private lastPenActivityTime = 0;
  /** パーム判定またはメニュー閉じで無視中の pointerId 集合 */
  private readonly ignoredPointerIds = new Set<number>();

  private panningPointerId: number | null = null;
  private panStartX = 0;
  private panStartY = 0;
  private panLastX = 0;
  private panLastY = 0;
  private panMovedBeyondDeadzone = false;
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
    this.strictPalmRejection = options.strictPalmRejection ?? false;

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

  public setStrictPalmRejection(enabled: boolean): void {
    this.strictPalmRejection = enabled;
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

  private resetStrokeTracking(): void {
    this.lastStrokeSampleTime = 0;
    this.lastRawEventTimeStamp = 0;
    this.lastAcceptedScreenPoints = [];
  }

  private recordAcceptedScreenPoint(clientX: number, clientY: number): void {
    const last = this.lastAcceptedScreenPoints[this.lastAcceptedScreenPoints.length - 1];
    if (last && Math.hypot(clientX - last.x, clientY - last.y) <= 0.01) {
      return;
    }
    this.lastAcceptedScreenPoints.push({ x: clientX, y: clientY });
    if (this.lastAcceptedScreenPoints.length > 2) {
      this.lastAcceptedScreenPoints.shift();
    }
  }

  private toStrokePointWithContext(
    e: PointerEvent,
    rect: DOMRect,
    camera: CameraState,
    timestampOverride?: number,
  ): StrokePoint {
    const localX = e.clientX - rect.left;
    const localY = e.clientY - rect.top;
    const world = screenToWorld(camera, localX, localY);

    let pressure = 0.5;
    if (e.pointerType === 'pen') {
      // Apple Pencil は接地直前・離脱直前に 0 を返すことがあるため、0.5 へ強制ジャンプさせず自然な最小圧に留める
      pressure = Number.isFinite(e.pressure) ? Math.min(1, Math.max(0.02, e.pressure)) : 0.5;
    }

    const rawTs = timestampOverride ?? (e.timeStamp > 0 ? e.timeStamp : performance.now());
    return {
      x: world.x,
      y: world.y,
      pressure,
      timestamp: rawTs,
    };
  }

  private toStrokePoint(e: PointerEvent): StrokePoint {
    const rect = this.element.getBoundingClientRect();
    const camera = this.callbacks.getCamera();
    return this.toStrokePointWithContext(e, rect, camera);
  }

  private buildMonotonicStrokePoints(
    mainEvent: PointerEvent,
    events: readonly PointerEvent[],
    rect: DOMRect,
    camera: CameraState,
  ): StrokePoint[] {
    const count = events.length;
    const frameEndTs = mainEvent.timeStamp > 0 ? mainEvent.timeStamp : performance.now();
    const prevTs =
      this.lastStrokeSampleTime > 0 ? this.lastStrokeSampleTime : frameEndTs - NOMINAL_PEN_STEP_MS;

    const points: StrokePoint[] = new Array(count);
    let runningTs = prevTs;

    for (let i = 0; i < count; i++) {
      const ev = events[i];
      const evTs = ev.timeStamp > 0 ? ev.timeStamp : 0;
      let ts: number;
      if (evTs > runningTs + 0.25) {
        ts = evTs;
      } else if (frameEndTs > prevTs + 0.5) {
        // 同一タイムスタンプの coalesced バッチを前フレーム〜現フレーム間で均等配分
        ts = prevTs + ((frameEndTs - prevTs) * (i + 1)) / count;
      } else {
        ts = runningTs + NOMINAL_PEN_STEP_MS;
      }
      runningTs = ts;
      this.recordAcceptedScreenPoint(ev.clientX, ev.clientY);
      points[i] = this.toStrokePointWithContext(ev, rect, camera, ts);
    }

    this.lastStrokeSampleTime = runningTs;
    return points;
  }

  private updatePredictedPoints(
    e: PointerEvent,
    realPoints: readonly StrokePoint[],
    rect: DOMRect,
    camera: CameraState,
  ): void {
    if (typeof e.getPredictedEvents !== 'function') {
      latestPredictedPoints = [];
      return;
    }
    const predictedRaw = e.getPredictedEvents();
    if (predictedRaw.length === 0) {
      latestPredictedPoints = [];
      return;
    }
    const lastReal = realPoints[realPoints.length - 1];
    const baseTs = this.lastStrokeSampleTime;
    const nextPred: StrokePoint[] = new Array(predictedRaw.length);
    for (let j = 0; j < predictedRaw.length; j++) {
      const pev = predictedRaw[j];
      const predPt = this.toStrokePointWithContext(
        pev,
        rect,
        camera,
        baseTs + NOMINAL_PEN_STEP_MS * (j + 1),
      );
      predPt.pressure = lastReal ? lastReal.pressure : predPt.pressure;
      nextPred[j] = predPt;
    }
    latestPredictedPoints = nextPred;
  }

  private isPalmTouch(e: PointerEvent): boolean {
    if (e.pointerType !== 'touch') return false;
    if (e.width > PALM_CONTACT_THRESHOLD_PX || e.height > PALM_CONTACT_THRESHOLD_PX) {
      return true;
    }
    return false;
  }

  private isInPenPalmCooldown(): boolean {
    if (this.activePenPointerId !== null) return true;
    return Date.now() - this.lastPenActivityTime < PEN_PALM_COOLDOWN_MS;
  }

  private readonly handlePointerDown = (e: PointerEvent): void => {
    // 0. メニュー（ポップオーバー）表示中のキャンバス外タッチ → 閉じるだけ（書かない・動かさない）
    if (this.callbacks.onBeforeCanvasPointerDown?.()) {
      this.ignoredPointerIds.add(e.pointerId);
      return;
    }

    // 1. パームリジェクション:
    //    - Apple Pencil 接地中 / 近接ホバー直後 / ペン離脱後 450ms 以内のタッチを無視
    //    - 接触面積が手のひらサイズ（>85px）のタッチを無視
    if (e.pointerType === 'touch') {
      if (this.isInPenPalmCooldown() || this.isPalmTouch(e)) {
        this.ignoredPointerIds.add(e.pointerId);
        return;
      }
    }

    // 2. スタイラス入力（Apple Pencil等）
    if (e.pointerType === 'pen') {
      this.activePenPointerId = e.pointerId;
      this.lastEndedPenPointerId = null;
      this.lastPenActivityTime = Date.now();
      // 進行中のタッチ操作（手のひらの誤パン等）を即座にキャンセルしてペンを最優先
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
        // 高速連打で前画の pointerup が遅延・欠落しても、書いたばかりの画を破棄せず確定させる
        latestPredictedPoints = [];
        this.drawingPointerId = null;
        this.resetStrokeTracking();
        this.callbacks.onStrokeEnd();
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
          this.resetStrokeTracking();
        }
        this.panningPointerId = null;
        this.beginPinch();
        return;
      }

      // 1本指タッチ
      if (this.touchPointers.size === 1) {
        // パームガード強化モード: 1本指タッチは一切パンせず、2本指操作のみ許可（手のひらモード時は除く）
        if (this.strictPalmRejection && !this.panMode) {
          return;
        }
        if (this.stylusOnly || this.panMode) {
          this.startPanning(e);
        } else {
          this.startDrawing(e);
        }
      }
    }
  };

  private readonly handlePointerMove = (e: PointerEvent): void => {
    // Apple Pencil ホバー（近接）検知: ペンが画面上にある間は常にクールダウンを更新しパームを抑止
    if (e.pointerType === 'pen') {
      this.lastPenActivityTime = Date.now();
    }

    if (this.ignoredPointerIds.has(e.pointerId)) {
      return;
    }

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

    // 1本指 / マウス パン中（タッチ時はマイクロデッドゾーンで手のひら誤接触による画面揺れを防止）
    if (this.panningPointerId === e.pointerId) {
      const local = this.getLocalPoint(e.clientX, e.clientY);
      if (!this.panMovedBeyondDeadzone) {
        if (
          e.pointerType === 'mouse' ||
          Math.hypot(local.x - this.panStartX, local.y - this.panStartY) >= PAN_START_DEADZONE_PX
        ) {
          this.panMovedBeyondDeadzone = true;
          this.panLastX = local.x;
          this.panLastY = local.y;
        }
        return;
      }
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

    // 孤立ペン移動救済（orphan-pointermove）:
    // iPadOS Safari で高速連続筆記すると、次画の pointerdown が欠落して
    // 接地状態の pointermove（buttons & 1 または pressure > 0.01）だけ届くケースがある。
    // ホバー（buttons === 0 かつ pressure === 0）や直前に終了した同一 pointerId は除外する。
    if (
      this.drawingPointerId === null &&
      e.pointerType === 'pen' &&
      !this.panMode &&
      this.panningPointerId === null &&
      !this.isPinching &&
      e.pointerId !== this.lastEndedPenPointerId &&
      ((e.buttons & 1) !== 0 || e.pressure > 0.01)
    ) {
      if (this.callbacks.onBeforeCanvasPointerDown?.()) {
        this.ignoredPointerIds.add(e.pointerId);
        return;
      }

      this.activePenPointerId = e.pointerId;
      this.lastEndedPenPointerId = null;
      this.touchPointers.clear();
      this.isPinching = false;

      const rawCoalesced =
        typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
      const sanitized = sanitizeCoalescedSamples(rawCoalesced, e, 0, [], true);
      const rescuedEvents = sanitized.samples;

      const rect = this.element.getBoundingClientRect();
      const camera = this.callbacks.getCamera();
      const firstEv = rescuedEvents[0];

      this.drawingPointerId = e.pointerId;
      latestPredictedPoints = [];
      this.resetStrokeTracking();
      try {
        this.element.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }

      const firstPt = this.toStrokePointWithContext(firstEv, rect, camera);
      this.lastStrokeSampleTime = firstPt.timestamp;
      this.lastRawEventTimeStamp = sanitized.maxTimeStamp;
      this.recordAcceptedScreenPoint(firstEv.clientX, firstEv.clientY);
      this.callbacks.onStrokeStart(firstPt, e.pointerType);

      if (rescuedEvents.length > 1) {
        const restEvents = rescuedEvents.slice(1);
        const restPoints = this.buildMonotonicStrokePoints(e, restEvents, rect, camera);
        this.updatePredictedPoints(e, restPoints, rect, camera);
        this.callbacks.onStrokeMove(restPoints);
      }
      return;
    }

    // 描画中（getCoalescedEvents の順序逆転・古いバッチ・逆行スパイクを除去し、単調タイムスタンプで送出）
    if (this.drawingPointerId === e.pointerId) {
      const rawCoalesced =
        typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
      const sanitized = sanitizeCoalescedSamples(
        rawCoalesced,
        e,
        this.lastRawEventTimeStamp,
        this.lastAcceptedScreenPoints,
        e.pointerType === 'pen',
      );
      this.lastRawEventTimeStamp = sanitized.maxTimeStamp;

      const rect = this.element.getBoundingClientRect();
      const camera = this.callbacks.getCamera();
      const points = this.buildMonotonicStrokePoints(e, sanitized.samples, rect, camera);
      this.updatePredictedPoints(e, points, rect, camera);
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
    if (this.ignoredPointerIds.has(e.pointerId)) {
      this.ignoredPointerIds.delete(e.pointerId);
      return;
    }

    if (e.pointerId === this.activePenPointerId) {
      this.activePenPointerId = null;
      this.lastPenActivityTime = Date.now();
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

        // 2本指から1本離したとき、残った1本でそのまま滑らかにパン継続（パームガード強化時は除く）
        if (
          !cancelled &&
          this.touchPointers.size === 1 &&
          !this.strictPalmRejection &&
          (this.stylusOnly || this.panMode)
        ) {
          const remaining = Array.from(this.touchPointers.values())[0];
          if (remaining) {
            this.panningPointerId = remaining.id;
            this.panStartX = remaining.x;
            this.panStartY = remaining.y;
            this.panLastX = remaining.x;
            this.panLastY = remaining.y;
            this.panMovedBeyondDeadzone = true;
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
      if (e.pointerType === 'pen') {
        this.lastEndedPenPointerId = e.pointerId;
      }
      latestPredictedPoints = [];
      if (cancelled) {
        this.callbacks.onStrokeCancel();
      } else {
        // pointerup 時の最終座標・筆圧を取りこぼさない（速い「払い」の先端切れ防止）
        const finalTs = Math.max(
          this.lastStrokeSampleTime + 1,
          e.timeStamp > 0 ? e.timeStamp : performance.now(),
        );
        const rect = this.element.getBoundingClientRect();
        const finalPt = this.toStrokePointWithContext(
          e,
          rect,
          this.callbacks.getCamera(),
          finalTs,
        );
        this.callbacks.onStrokeEnd(finalPt);
      }
      this.resetStrokeTracking();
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
    latestPredictedPoints = [];
    this.resetStrokeTracking();
    try {
      this.element.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    const firstPt = this.toStrokePoint(e);
    this.lastStrokeSampleTime = firstPt.timestamp;
    this.lastRawEventTimeStamp = e.timeStamp > 0 ? e.timeStamp : 0;
    this.recordAcceptedScreenPoint(e.clientX, e.clientY);
    this.callbacks.onStrokeStart(firstPt, e.pointerType);
  }

  private startPanning(e: PointerEvent): void {
    this.panningPointerId = e.pointerId;
    const local = this.getLocalPoint(e.clientX, e.clientY);
    this.panStartX = local.x;
    this.panStartY = local.y;
    this.panLastX = local.x;
    this.panLastY = local.y;
    this.panMovedBeyondDeadzone = e.pointerType === 'mouse';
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
