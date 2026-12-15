/**
 * iPadOS Safari で明らかに手のひら（Palm）と判定する接触サイズ閾値（px）。
 * 注意: iPadOS Safari の通常指タッチは width/height が 40〜60px になるため、
 * 通常の指パン・ピンチを絶対に弾かないよう 85px 以上のみパーム扱いとする。
 */
export const PALM_CONTACT_THRESHOLD_PX = 85;
/** Apple Pencil 接地・ホバー・離脱後にタッチ入力を抑止するクールダウン時間（ms） */
export const PEN_PALM_COOLDOWN_MS = 450;

/** `isPalmTouch` が必要とするポインターイベントの最小形状 */
export interface PalmTouchLike {
  pointerType: string;
  width: number;
  height: number;
}

/** 接触サイズが手のひらサイズ（>85px）のタッチかどうか */
export function isPalmTouch(e: PalmTouchLike): boolean {
  if (e.pointerType !== 'touch') return false;
  if (e.width > PALM_CONTACT_THRESHOLD_PX || e.height > PALM_CONTACT_THRESHOLD_PX) {
    return true;
  }
  return false;
}

/**
 * パームリジェクション状態（ペンクールダウン・アクティブペン・無視中ポインタ）を集約する。
 * `CanvasInputController` から切り出したが、判定ポリシーは従来と同一。
 */
export class PalmRejectionTracker {
  /** パーム判定またはメニュー閉じで無視中の pointerId 集合 */
  private readonly ignoredPointerIds = new Set<number>();
  /** 最後に Apple Pencil の接地・ホバー・離脱を検知した時刻（パームクールダウン用） */
  private lastPenActivityTime = 0;
  private activePenPointerId: number | null = null;

  public getActivePenPointerId(): number | null {
    return this.activePenPointerId;
  }

  public setActivePenPointerId(pointerId: number | null): void {
    this.activePenPointerId = pointerId;
  }

  /** 指定IDがアクティブペンなら解除する。解除したら true。 */
  public clearActivePenPointerId(pointerId?: number): boolean {
    if (pointerId === undefined) {
      const had = this.activePenPointerId !== null;
      this.activePenPointerId = null;
      return had;
    }
    if (this.activePenPointerId === pointerId) {
      this.activePenPointerId = null;
      return true;
    }
    return false;
  }

  public notePenActivity(time = Date.now()): void {
    this.lastPenActivityTime = time;
  }

  public getLastPenActivityTime(): number {
    return this.lastPenActivityTime;
  }

  /** ペン接地中またはペン離脱後クールダウン（450ms）以内のタッチは無視する */
  public isInPenPalmCooldown(now = Date.now()): boolean {
    if (this.activePenPointerId !== null) return true;
    return now - this.lastPenActivityTime < PEN_PALM_COOLDOWN_MS;
  }

  public isPalmTouch(e: PalmTouchLike): boolean {
    return isPalmTouch(e);
  }

  /** ペンクールダウン中または手のひらサイズのタッチかどうか */
  public shouldIgnoreTouch(e: PalmTouchLike): boolean {
    if (e.pointerType !== 'touch') return false;
    return this.isInPenPalmCooldown() || isPalmTouch(e);
  }

  public ignorePointer(pointerId: number): void {
    this.ignoredPointerIds.add(pointerId);
  }

  public isIgnored(pointerId: number): boolean {
    return this.ignoredPointerIds.has(pointerId);
  }

  /** 無視中集合から外す。元々入っていたら true。 */
  public releasePointer(pointerId: number): boolean {
    return this.ignoredPointerIds.delete(pointerId);
  }

  public clearIgnoredPointers(): void {
    this.ignoredPointerIds.clear();
  }
}
