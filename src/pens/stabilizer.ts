import type { StrokePoint } from '../types/note';

/**
 * 手ブレ補正モード
 * - 'off': 補正なし（完全生入力・遅延ゼロ）
 * - 'realtime': リアルタイム（超低遅延で微細ブレのみ軽減・漢字の角は保持）
 * - 'after': あとから（描画中は遅延ゼロ・ペン離し後に角を固定したまま安全に微整形）
 */
export type StabilizerMode = 'off' | 'realtime' | 'after';

export interface StabilizerConfig {
  mode: StabilizerMode;
  /** 補正の強さ（0 〜 100） */
  strength: number;
}

export const DEFAULT_STABILIZER_CONFIG: StabilizerConfig = {
  mode: 'realtime',
  strength: 25,
};

export function clampStrength(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/**
 * 日本語手書き向け・超低遅延＆破綻ゼロの手ブレ補正エンジン。
 */
export class StrokeStabilizer {
  private config: StabilizerConfig;

  private zoom = 1;
  private outputPoints: StrokePoint[] = [];
  private latestRawPoint: StrokePoint | null = null;

  // リアルタイム補正用の軽量状態
  private filtX = 0;
  private filtY = 0;
  private filtP = 0.5;
  private prevRawX = 0;
  private prevRawY = 0;
  private lastDirX = 0;
  private lastDirY = 0;
  private hasLastDir = false;

  constructor(initial?: Partial<StabilizerConfig>) {
    this.config = {
      mode: initial?.mode ?? DEFAULT_STABILIZER_CONFIG.mode,
      strength: clampStrength(initial?.strength ?? DEFAULT_STABILIZER_CONFIG.strength),
    };
  }

  public getConfig(): StabilizerConfig {
    return { ...this.config };
  }

  public setConfig(next: Partial<StabilizerConfig>): void {
    this.config = {
      mode: next.mode ?? this.config.mode,
      strength: next.strength !== undefined ? clampStrength(next.strength) : this.config.strength,
    };
  }

  /** ストローク開始 */
  public begin(firstPoint: StrokePoint, zoom = 1): StrokePoint[] {
    this.zoom = Math.max(0.1, zoom);
    this.outputPoints = [{ ...firstPoint }];
    this.latestRawPoint = { ...firstPoint };

    this.filtX = firstPoint.x;
    this.filtY = firstPoint.y;
    this.filtP = firstPoint.pressure;
    this.prevRawX = firstPoint.x;
    this.prevRawY = firstPoint.y;
    this.lastDirX = 0;
    this.lastDirY = 0;
    this.hasLastDir = false;

    return this.outputPoints;
  }

  /** 新しいサンプリング点列を追加し、リアルタイム描画用点列を返す */
  public push(rawPoints: StrokePoint[]): StrokePoint[] {
    const { mode, strength } = this.config;
    const minEmitWorld = 0.4 / this.zoom;

    for (const raw of rawPoints) {
      this.latestRawPoint = { ...raw };

      if (this.outputPoints.length === 0) {
        this.begin(raw, this.zoom);
        continue;
      }

      const prevOut = this.outputPoints[this.outputPoints.length - 1];

      // オフ / あとからモード / 強さ0% → 描画中は完全生座標（遅延ゼロ）
      if (mode === 'off' || mode === 'after' || strength <= 0) {
        if (Math.hypot(raw.x - prevOut.x, raw.y - prevOut.y) >= minEmitWorld) {
          this.outputPoints.push({ ...raw });
        }
        continue;
      }

      // リアルタイムモード：超低遅延（alpha 0.45〜0.94）＋折れ角即追従
      const rawDx = raw.x - this.prevRawX;
      const rawDy = raw.y - this.prevRawY;
      const stepScreen = Math.hypot(rawDx, rawDy) * this.zoom;

      let cornerBoost = 0;
      if (stepScreen >= 1.2) {
        const inv = 1 / Math.hypot(rawDx, rawDy);
        const dirX = rawDx * inv;
        const dirY = rawDy * inv;
        if (this.hasLastDir) {
          const cosTheta = this.lastDirX * dirX + this.lastDirY * dirY;
          if (cosTheta < 0.75) {
            cornerBoost = Math.min(1, (0.75 - cosTheta) / 0.8);
          }
        }
        this.lastDirX = dirX;
        this.lastDirY = dirY;
        this.hasLastDir = true;
      }
      this.prevRawX = raw.x;
      this.prevRawY = raw.y;

      // strength=25 -> alpha≈0.82（遅延ほぼゼロ）, strength=50 -> 0.68, strength=100 -> 0.42
      const t = strength / 100;
      const baseAlpha = 0.94 - t * 0.52;
      // 速く大きく動いているほど追従をさらに上げて遅延を感じさせない
      const speedBoost = Math.min(0.28, stepScreen * 0.035);
      const alpha = Math.min(
        0.96,
        baseAlpha + speedBoost + (1 - baseAlpha) * cornerBoost * 0.75,
      );

      this.filtX += (raw.x - this.filtX) * alpha;
      this.filtY += (raw.y - this.filtY) * alpha;
      this.filtP += (raw.pressure - this.filtP) * 0.7;

      if (Math.hypot(this.filtX - prevOut.x, this.filtY - prevOut.y) >= minEmitWorld) {
        this.outputPoints.push({
          x: this.filtX,
          y: this.filtY,
          pressure: this.filtP,
          timestamp: raw.timestamp,
        });
      }
    }

    return this.getLivePoints();
  }

  /** 描画中のプレビュー点列（遅延を感じさせないようペン先まで滑らかに接続） */
  public getLivePoints(): StrokePoint[] {
    if (
      this.config.mode !== 'realtime' ||
      this.config.strength <= 0 ||
      !this.latestRawPoint ||
      this.outputPoints.length === 0
    ) {
      return this.outputPoints;
    }

    const last = this.outputPoints[this.outputPoints.length - 1];
    const distScreen =
      Math.hypot(this.latestRawPoint.x - last.x, this.latestRawPoint.y - last.y) * this.zoom;
    if (distScreen < 0.8) {
      return this.outputPoints;
    }
    return [...this.outputPoints, this.latestRawPoint];
  }

  /** ペン離し時の確定処理 */
  public finish(finalPoint?: StrokePoint): StrokePoint[] {
    const tip = finalPoint ?? this.latestRawPoint;
    if (tip && this.outputPoints.length > 0) {
      const last = this.outputPoints[this.outputPoints.length - 1];
      const distScreen = Math.hypot(tip.x - last.x, tip.y - last.y) * this.zoom;
      if (distScreen >= 0.4) {
        this.outputPoints.push({ ...tip });
      }
    }

    const points = [...this.outputPoints];
    const currentZoom = this.zoom;
    this.reset();

    if (this.config.mode !== 'after' || this.config.strength <= 0 || points.length <= 3) {
      return points;
    }

    return applySafeAfterSmoothing(points, this.config.strength, currentZoom);
  }

  public reset(): void {
    this.outputPoints = [];
    this.latestRawPoint = null;
    this.hasLastDir = false;
  }
}

/**
 * 破綻ゼロの「あとから補正」：
 * - 正の重みのみ（ガウシアン [0.25, 0.5, 0.25]）を使うため、オーバーシュートや変なループが数学的に絶対起きない
 * - 漢字の折れ角（> 40°）は完全固定して丸まりを防止
 * - 1点あたりの最大移動量を画面上で 1.4px 以内にクランプし、「離した瞬間に別の字に化ける」のを防ぐ
 */
function applySafeAfterSmoothing(
  points: StrokePoint[],
  strength: number,
  zoom: number,
): StrokePoint[] {
  const n = points.length;
  const t = strength / 100; // 0..1
  const passes = Math.max(1, Math.round(1 + t * 2)); // 1 〜 3 パス
  const maxShiftWorld = (0.4 + t * 1.1) / Math.max(0.1, zoom); // 最大 1.5px（画面基準）
  const weight = 0.25 + t * 0.45; // 0.25 〜 0.70

  // 元の点列からコーナー頂点を事前マーク（40°以上折れ曲がる点は絶対動かさない）
  const pinned = new Uint8Array(n);
  pinned[0] = 1;
  pinned[n - 1] = 1;
  const lookWorld = 3.5 / Math.max(0.1, zoom);

  for (let i = 1; i < n - 1; i++) {
    let b = i - 1;
    let bd = 0;
    while (b > 0 && bd < lookWorld) {
      bd += Math.hypot(points[b + 1].x - points[b].x, points[b + 1].y - points[b].y);
      b--;
    }
    let f = i + 1;
    let fd = 0;
    while (f < n - 1 && fd < lookWorld) {
      fd += Math.hypot(points[f].x - points[f - 1].x, points[f].y - points[f - 1].y);
      f++;
    }
    const v1x = points[i].x - points[b].x;
    const v1y = points[i].y - points[b].y;
    const v2x = points[f].x - points[i].x;
    const v2y = points[f].y - points[i].y;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 > 0.001 && l2 > 0.001) {
      const cosTheta = (v1x * v2x + v1y * v2y) / (l1 * l2);
      if (cosTheta < 0.76) {
        pinned[i] = 1;
      }
    }
  }

  let current = points;
  for (let pass = 0; pass < passes; pass++) {
    const next: StrokePoint[] = new Array(n);
    next[0] = current[0];
    next[n - 1] = current[n - 1];

    for (let i = 1; i < n - 1; i++) {
      if (pinned[i]) {
        next[i] = current[i];
        continue;
      }
      const prev = current[i - 1];
      const curr = current[i];
      const after = current[i + 1];

      // 正の重みのガウシアン平均（凸包内に必ず収まるためループ・飛び出しゼロ）
      const targetX = prev.x * 0.25 + curr.x * 0.5 + after.x * 0.25;
      const targetY = prev.y * 0.25 + curr.y * 0.5 + after.y * 0.25;

      let nx = curr.x + (targetX - curr.x) * weight;
      let ny = curr.y + (targetY - curr.y) * weight;

      // 元座標からの最大移動量をクランプ（ガクッとズレる現象を防止）
      const orig = points[i];
      const dOrig = Math.hypot(nx - orig.x, ny - orig.y);
      if (dOrig > maxShiftWorld) {
        const s = maxShiftWorld / dOrig;
        nx = orig.x + (nx - orig.x) * s;
        ny = orig.y + (ny - orig.y) * s;
      }

      next[i] = {
        x: nx,
        y: ny,
        pressure: curr.pressure,
        timestamp: curr.timestamp,
      };
    }
    current = next;
  }

  return current;
}
