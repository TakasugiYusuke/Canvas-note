import type { StrokePoint } from '../types/note';

/**
 * 事前補正（描画中リアルタイム補正）のアルゴリズム種別
 * - 'one-euro': 1ユーロフィルタ（速度適応ローパス：遅いときは震えを抑え、速書きは低遅延）
 * - 'weighted': 加重移動平均（Procreate / クリスタ標準に近い滑らかなカーブ補正）
 * - 'rope': 引っ張り糸（Pull-String / SAI・Lazy Nezumi風：仮想の糸で引き、震えゼロ＆角を保持）
 */
export type PreStabilizerMode = 'one-euro' | 'weighted' | 'rope';

export interface StabilizerConfig {
  /** 事前補正アルゴリズム */
  preMode: PreStabilizerMode;
  /** 事前補正の強さ（0 〜 90） */
  preStrength: number;
  /** 事後補正（ペン離し後・角保護スムージング）の強さ（0 〜 90） */
  postStrength: number;
}

export const DEFAULT_STABILIZER_CONFIG: StabilizerConfig = {
  preMode: 'one-euro',
  preStrength: 35,
  postStrength: 25,
};

export function clampStrength(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(90, Math.max(0, Math.round(value)));
}

/**
 * 事前補正（描画中）と事後補正（ペン離し後）を独立制御できる手ブレ補正エンジン。
 */
export class StrokeStabilizer {
  private config: StabilizerConfig;

  private outputPoints: StrokePoint[] = [];
  private rawWindow: StrokePoint[] = [];
  private latestRawPoint: StrokePoint | null = null;

  // One Euro Filter 内部状態
  private prevRawX = 0;
  private prevRawY = 0;
  private prevRawTime = 0;
  private smoothedDx = 0;
  private smoothedDy = 0;

  constructor(initial?: Partial<StabilizerConfig> | number) {
    if (typeof initial === 'number') {
      const s = clampStrength(initial);
      this.config = {
        preMode: 'one-euro',
        preStrength: s,
        postStrength: Math.round(s * 0.5),
      };
    } else {
      this.config = {
        preMode: initial?.preMode ?? DEFAULT_STABILIZER_CONFIG.preMode,
        preStrength: clampStrength(initial?.preStrength ?? DEFAULT_STABILIZER_CONFIG.preStrength),
        postStrength: clampStrength(initial?.postStrength ?? DEFAULT_STABILIZER_CONFIG.postStrength),
      };
    }
  }

  public getConfig(): StabilizerConfig {
    return { ...this.config };
  }

  public setConfig(next: Partial<StabilizerConfig>): void {
    this.config = {
      preMode: next.preMode ?? this.config.preMode,
      preStrength:
        next.preStrength !== undefined ? clampStrength(next.preStrength) : this.config.preStrength,
      postStrength:
        next.postStrength !== undefined
          ? clampStrength(next.postStrength)
          : this.config.postStrength,
    };
  }

  /** ストローク開始 */
  public begin(firstPoint: StrokePoint): StrokePoint[] {
    this.outputPoints = [{ ...firstPoint }];
    this.rawWindow = [{ ...firstPoint }];
    this.latestRawPoint = { ...firstPoint };

    this.prevRawX = firstPoint.x;
    this.prevRawY = firstPoint.y;
    this.prevRawTime = firstPoint.timestamp;
    this.smoothedDx = 0;
    this.smoothedDy = 0;

    return this.getLivePoints();
  }

  /** 新しいサンプリング点列を追加し、リアルタイム描画用点列を返す */
  public push(rawPoints: StrokePoint[]): StrokePoint[] {
    const { preMode, preStrength } = this.config;

    for (const raw of rawPoints) {
      this.latestRawPoint = { ...raw };

      if (this.outputPoints.length === 0) {
        this.outputPoints.push({ ...raw });
        this.rawWindow.push({ ...raw });
        this.prevRawX = raw.x;
        this.prevRawY = raw.y;
        this.prevRawTime = raw.timestamp;
        continue;
      }

      const prevOut = this.outputPoints[this.outputPoints.length - 1];
      const distFromOut = Math.hypot(raw.x - prevOut.x, raw.y - prevOut.y);

      // 事前補正 0% は生座標そのまま（完全ゼロ遅延）
      if (preStrength <= 0) {
        if (distFromOut >= 0.35) {
          this.outputPoints.push({ ...raw });
        }
        continue;
      }

      if (preMode === 'rope') {
        this.pushRope(raw, prevOut, preStrength);
      } else if (preMode === 'weighted') {
        this.pushWeighted(raw, prevOut, preStrength);
      } else {
        this.pushOneEuro(raw, prevOut, preStrength);
      }
    }

    return this.getLivePoints();
  }

  /** 1. One Euro Filter（速度適応ローパスフィルタ） */
  private pushOneEuro(raw: StrokePoint, prevOut: StrokePoint, strength: number): void {
    const dtMs = Math.max(1, raw.timestamp - this.prevRawTime);
    const dt = dtMs / 1000; // 秒
    const dxRaw = (raw.x - this.prevRawX) / dt;
    const dyRaw = (raw.y - this.prevRawY) / dt;
    this.prevRawX = raw.x;
    this.prevRawY = raw.y;
    this.prevRawTime = raw.timestamp;

    // 速度のローパス平滑化（dCutoff = 1.0Hz）
    const dAlpha = smoothingFactor(dt, 1.0);
    this.smoothedDx = this.smoothedDx + (dxRaw - this.smoothedDx) * dAlpha;
    this.smoothedDy = this.smoothedDy + (dyRaw - this.smoothedDy) * dAlpha;
    const speed = Math.hypot(this.smoothedDx, this.smoothedDy); // px/sec

    // strength が高いほど minCutoff を下げて低速時のブレを強く抑え、beta で高速時の遅延を抑える
    const t = strength / 90; // 0..1
    const minCutoff = 6.0 * (1 - t * 0.85); // 6.0Hz -> 0.9Hz
    const beta = 0.008 * (1 - t * 0.55); // 高速時の追従ゲイン
    const cutoff = minCutoff + beta * speed;
    const alpha = smoothingFactor(dt, cutoff);

    const nextX = prevOut.x + (raw.x - prevOut.x) * alpha;
    const nextY = prevOut.y + (raw.y - prevOut.y) * alpha;
    if (Math.hypot(nextX - prevOut.x, nextY - prevOut.y) < 0.3) return;

    this.outputPoints.push({
      x: nextX,
      y: nextY,
      pressure: prevOut.pressure + (raw.pressure - prevOut.pressure) * 0.6,
      timestamp: raw.timestamp,
    });
  }

  /** 2. 加重移動平均（Procreate / クリスタ標準に近い滑らかなカーブ補正） */
  private pushWeighted(raw: StrokePoint, prevOut: StrokePoint, strength: number): void {
    const windowSize = Math.max(2, Math.round(2 + (strength / 90) * 10)); // 2 〜 12 点
    this.rawWindow.push({ ...raw });
    if (this.rawWindow.length > windowSize) {
      this.rawWindow.shift();
    }

    let sumW = 0;
    let wx = 0;
    let wy = 0;
    let wp = 0;
    const len = this.rawWindow.length;
    for (let i = 0; i < len; i++) {
      // 新しい点ほど重い線形重み（追従性と滑らかさのバランス）
      const w = i + 1;
      const pt = this.rawWindow[i];
      wx += pt.x * w;
      wy += pt.y * w;
      wp += pt.pressure * w;
      sumW += w;
    }

    const nextX = wx / sumW;
    const nextY = wy / sumW;
    if (Math.hypot(nextX - prevOut.x, nextY - prevOut.y) < 0.35) return;

    this.outputPoints.push({
      x: nextX,
      y: nextY,
      pressure: wp / sumW,
      timestamp: raw.timestamp,
    });
  }

  /** 3. 引っ張り糸（Pull-String / Rope：仮想の糸がピンと張ったときだけ描画点を引っ張る） */
  private pushRope(raw: StrokePoint, prevOut: StrokePoint, strength: number): void {
    // 糸の長さ（ワールド px）: strength 10 -> ~2.5px, 50 -> ~10px, 90 -> ~22px
    const ropeLength = 1.5 + Math.pow(strength / 90, 1.35) * 21;
    const dx = raw.x - prevOut.x;
    const dy = raw.y - prevOut.y;
    const dist = Math.hypot(dx, dy);

    if (dist <= ropeLength) {
      return;
    }

    const moveDist = dist - ropeLength;
    const ratio = moveDist / dist;
    const nextX = prevOut.x + dx * ratio;
    const nextY = prevOut.y + dy * ratio;

    if (Math.hypot(nextX - prevOut.x, nextY - prevOut.y) < 0.35) return;

    this.outputPoints.push({
      x: nextX,
      y: nextY,
      pressure: prevOut.pressure + (raw.pressure - prevOut.pressure) * 0.65,
      timestamp: raw.timestamp,
    });
  }

  /** 描画中のプレビュー点列（事前補正がそのまま見えるように余計な直線接続を行わない） */
  public getLivePoints(): StrokePoint[] {
    return this.outputPoints;
  }

  /** ペン離し時の確定処理：事後補正（コーナー保護付きスムージング）を適用して返す */
  public finish(): StrokePoint[] {
    if (this.outputPoints.length === 0) {
      return [];
    }

    const points = [...this.outputPoints];

    // 引っ張り糸以外のモードでは終点のわずかな取りこぼしを自然に閉じる
    if (
      this.config.preMode !== 'rope' &&
      this.config.preStrength > 0 &&
      this.latestRawPoint &&
      points.length >= 2
    ) {
      const last = points[points.length - 1];
      const d = Math.hypot(this.latestRawPoint.x - last.x, this.latestRawPoint.y - last.y);
      if (d >= 0.8 && d <= 18) {
        points.push({
          x: last.x + (this.latestRawPoint.x - last.x) * 0.65,
          y: last.y + (this.latestRawPoint.y - last.y) * 0.65,
          pressure: this.latestRawPoint.pressure,
          timestamp: this.latestRawPoint.timestamp,
        });
      }
    }

    this.reset();

    if (this.config.postStrength <= 0 || points.length <= 2) {
      return points;
    }

    // 事後補正：漢字の折れ角（コーナー）を保護しつつ曲線のガタつきだけを滑らかに整える
    const t = this.config.postStrength / 90; // 0..1
    const passes = Math.max(1, Math.round(1 + t * 4)); // 1 〜 5 パス
    const weight = 0.22 + t * 0.32;
    return smoothPointsCornerPreserving(points, passes, weight);
  }

  public reset(): void {
    this.outputPoints = [];
    this.rawWindow = [];
    this.latestRawPoint = null;
  }
}

function smoothingFactor(dtSec: number, cutoffHz: number): number {
  const r = 2 * Math.PI * cutoffHz * dtSec;
  return r / (r + 1);
}

/**
 * コーナー保護付き加重スムージング。
 * 前後セグメントの角度が大きく折れ曲がる点（漢字の折れ・角など）は
 * スムージング重みを自動減衰させ、角を丸めずに直線・曲線のブレだけを整える。
 */
function smoothPointsCornerPreserving(
  points: StrokePoint[],
  passes: number,
  maxWeight: number,
): StrokePoint[] {
  let current = points;

  for (let pass = 0; pass < passes; pass++) {
    const next: StrokePoint[] = [current[0]];

    for (let i = 1; i < current.length - 1; i++) {
      const prev = current[i - 1];
      const curr = current[i];
      const after = current[i + 1];

      const v1x = curr.x - prev.x;
      const v1y = curr.y - prev.y;
      const v2x = after.x - curr.x;
      const v2y = after.y - curr.y;
      const len1 = Math.hypot(v1x, v1y);
      const len2 = Math.hypot(v2x, v2y);

      let cornerFactor = 1;
      if (len1 > 0.001 && len2 > 0.001) {
        // cosTheta: 1.0 = まっすぐ、0.0 = 90°折れ、-1.0 = 180°折り返し
        const cosTheta = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (len1 * len2)));
        // 55°以上急激に曲がる角は保護して丸まらないようにする
        if (cosTheta < 0.55) {
          cornerFactor = Math.max(0.05, (cosTheta + 1) / 1.55) * 0.35;
        }
      }

      const w = maxWeight * cornerFactor;
      const avgX = (prev.x + after.x) * 0.5;
      const avgY = (prev.y + after.y) * 0.5;
      const avgP = (prev.pressure + after.pressure) * 0.5;

      next.push({
        x: curr.x * (1 - w) + avgX * w,
        y: curr.y * (1 - w) + avgY * w,
        pressure: curr.pressure * (1 - w * 0.5) + avgP * (w * 0.5),
        timestamp: curr.timestamp,
      });
    }

    next.push(current[current.length - 1]);
    current = next;
  }

  return current;
}
