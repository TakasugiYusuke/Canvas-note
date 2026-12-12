import type { StrokePoint } from '../types/note';

/**
 * 低遅延手ブレ補正（Task 3 前倒し実装）
 * 1. 描画中: 速度適応 EMA フィルタ（ゆっくり描くときは強く補正し、速く描くときは遅延を抑えて追従）
 * 2. ペン先リアルタイム追従: 末尾に生のペン先座標を接続した描画用配列を返し、補正強度を上げても遅延感を防ぐ
 * 3. ペン離し後: 補正強度に応じた軽量後処理スムージングで滑らかな曲線へ整形
 */
export class StrokeStabilizer {
  /** 補正強度（0 〜 90） */
  private strength: number;
  private filteredPoints: StrokePoint[] = [];
  private latestRawPoint: StrokePoint | null = null;

  constructor(strength = 50) {
    this.strength = clampStrength(strength);
  }

  public setStrength(strength: number): void {
    this.strength = clampStrength(strength);
  }

  public getStrength(): number {
    return this.strength;
  }

  /** ストローク開始 */
  public begin(firstPoint: StrokePoint): StrokePoint[] {
    this.filteredPoints = [{ ...firstPoint }];
    this.latestRawPoint = { ...firstPoint };
    return this.getLivePoints();
  }

  /** 新しいサンプリング点列を追加し、リアルタイム描画用点列を返す */
  public push(rawPoints: StrokePoint[]): StrokePoint[] {
    for (const raw of rawPoints) {
      this.latestRawPoint = { ...raw };

      if (this.filteredPoints.length === 0) {
        this.filteredPoints.push({ ...raw });
        continue;
      }

      const prev = this.filteredPoints[this.filteredPoints.length - 1];
      const dx = raw.x - prev.x;
      const dy = raw.y - prev.y;
      const dist = Math.hypot(dx, dy);

      // 補正0%は生座標そのまま
      if (this.strength <= 0) {
        if (dist >= 0.4) {
          this.filteredPoints.push({ ...raw });
        }
        continue;
      }

      // 極小ノイズのみ間引き（「う」の点など短い画を潰さない繊細な閾値）
      const minStep = 0.25 + (this.strength / 90) * 0.45;
      if (dist < minStep) {
        continue;
      }

      // 速度適応フィルタ係数（速いストロークほど alpha を上げて追従遅れを抑える）
      const dt = Math.max(1, raw.timestamp - prev.timestamp);
      const speed = dist / dt; // world px / ms
      const baseAlpha = 1 - (this.strength / 100) * 0.82; // strength=50 -> 0.59, 90 -> 0.26
      const speedBoost = Math.min(0.45, speed * 0.22);
      const alpha = Math.min(0.95, Math.max(0.18, baseAlpha + speedBoost));

      const nextPoint: StrokePoint = {
        x: prev.x + dx * alpha,
        y: prev.y + dy * alpha,
        pressure: prev.pressure + (raw.pressure - prev.pressure) * 0.55,
        timestamp: raw.timestamp,
      };
      this.filteredPoints.push(nextPoint);
    }

    return this.getLivePoints();
  }

  /** 描画中のプレビュー点列（フィルタ済み軌跡＋ペン先リアルタイム追従点） */
  public getLivePoints(): StrokePoint[] {
    if (!this.latestRawPoint || this.filteredPoints.length === 0) {
      return this.filteredPoints;
    }
    if (this.strength <= 0) {
      return this.filteredPoints;
    }

    const lastFiltered = this.filteredPoints[this.filteredPoints.length - 1];
    const dist = Math.hypot(
      this.latestRawPoint.x - lastFiltered.x,
      this.latestRawPoint.y - lastFiltered.y,
    );
    if (dist < 0.8) {
      return this.filteredPoints;
    }

    // ペン先への追従点（補正が強くてもペン先との隙間が不自然にならないように接続）
    return [...this.filteredPoints, this.latestRawPoint];
  }

  /** ペン離し時の確定処理：後処理スムージングを適用した最終点列を返す */
  public finish(): StrokePoint[] {
    if (this.filteredPoints.length === 0) {
      return [];
    }

    const points = [...this.filteredPoints];
    if (this.latestRawPoint) {
      const last = points[points.length - 1];
      if (Math.hypot(this.latestRawPoint.x - last.x, this.latestRawPoint.y - last.y) >= 0.8) {
        points.push(this.latestRawPoint);
      }
    }

    this.filteredPoints = [];
    this.latestRawPoint = null;

    if (this.strength <= 0 || points.length <= 2) {
      return points;
    }

    // 補正強度に応じて 1〜3 パスの軽量加重平均スムージング（始点・終点は固定）
    const passes = this.strength >= 70 ? 3 : this.strength >= 35 ? 2 : 1;
    const weight = 0.25 + (this.strength / 90) * 0.25;
    return smoothPoints(points, passes, weight);
  }

  public reset(): void {
    this.filteredPoints = [];
    this.latestRawPoint = null;
  }
}

export function clampStrength(value: number): number {
  if (!Number.isFinite(value)) return 50;
  return Math.min(90, Math.max(0, Math.round(value)));
}

function smoothPoints(points: StrokePoint[], passes: number, weight: number): StrokePoint[] {
  let current = points;
  for (let pass = 0; pass < passes; pass++) {
    const next: StrokePoint[] = [current[0]];
    for (let i = 1; i < current.length - 1; i++) {
      const prev = current[i - 1];
      const curr = current[i];
      const after = current[i + 1];
      const avgX = (prev.x + after.x) * 0.5;
      const avgY = (prev.y + after.y) * 0.5;
      const avgP = (prev.pressure + after.pressure) * 0.5;
      next.push({
        x: curr.x * (1 - weight) + avgX * weight,
        y: curr.y * (1 - weight) + avgY * weight,
        pressure: curr.pressure * (1 - weight) + avgP * weight,
        timestamp: curr.timestamp,
      });
    }
    next.push(current[current.length - 1]);
    current = next;
  }
  return current;
}
