import type { StrokePoint } from '../types/note';

/**
 * 手ブレ補正モード（ibisPaint / Goodnotes 型の直感的な3択）
 * - 'off': 補正なし（完全生入力・遅延ゼロ）
 * - 'realtime': リアルタイム（書きながら補正・漢字の折れ角リセット付き）
 * - 'after': あとから（描画中は遅延ゼロ・ペン離し後に角を保ったまま Savitzky-Golay 整形）
 */
export type StabilizerMode = 'off' | 'realtime' | 'after';

export interface StabilizerConfig {
  mode: StabilizerMode;
  /** 補正の強さ（0 〜 100） */
  strength: number;
}

export const DEFAULT_STABILIZER_CONFIG: StabilizerConfig = {
  mode: 'realtime',
  strength: 30,
};

export function clampStrength(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/**
 * 日本語手書き（漢字の折れ・跳ね・止め）に最適化したズーム非依存手ブレ補正エンジン。
 */
export class StrokeStabilizer {
  private config: StabilizerConfig;

  private zoom = 1;
  private outputPoints: StrokePoint[] = [];

  // リアルタイム補正用の独立した連続フィルタ状態（間引き処理と分離）
  private filtX = 0;
  private filtY = 0;
  private filtP = 0.5;
  private prevRawX = 0;
  private prevRawY = 0;
  private prevRawTime = 0;
  private smoothedVx = 0;
  private smoothedVy = 0;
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

  /** ストローク開始（zoom を渡すことで全計算を画面px基準に正規化） */
  public begin(firstPoint: StrokePoint, zoom = 1): StrokePoint[] {
    this.zoom = Math.max(0.1, zoom);
    this.outputPoints = [{ ...firstPoint }];

    this.filtX = firstPoint.x;
    this.filtY = firstPoint.y;
    this.filtP = firstPoint.pressure;
    this.prevRawX = firstPoint.x;
    this.prevRawY = firstPoint.y;
    this.prevRawTime = firstPoint.timestamp;
    this.smoothedVx = 0;
    this.smoothedVy = 0;
    this.lastDirX = 0;
    this.lastDirY = 0;
    this.hasLastDir = false;

    return this.outputPoints;
  }

  /** 新しいサンプリング点列を追加し、リアルタイム描画用点列を返す */
  public push(rawPoints: StrokePoint[]): StrokePoint[] {
    const { mode, strength } = this.config;
    const minEmitWorld = 0.45 / this.zoom;

    for (const raw of rawPoints) {
      if (this.outputPoints.length === 0) {
        this.begin(raw, this.zoom);
        continue;
      }

      const prevOut = this.outputPoints[this.outputPoints.length - 1];

      // オフ / あとからモード / 強さ0% → 描画中は遅延ゼロの生座標
      if (mode === 'off' || mode === 'after' || strength <= 0) {
        if (Math.hypot(raw.x - prevOut.x, raw.y - prevOut.y) >= minEmitWorld) {
          this.outputPoints.push({ ...raw });
        }
        continue;
      }

      // リアルタイムモード：画面px基準の速度適応フィルタ＋漢字の折れ角リセット
      this.pushRealtimeCornerAware(raw, prevOut, strength, minEmitWorld);
    }

    return this.outputPoints;
  }

  private pushRealtimeCornerAware(
    raw: StrokePoint,
    prevOut: StrokePoint,
    strength: number,
    minEmitWorld: number,
  ): void {
    const dtSec = Math.max(0.002, (raw.timestamp - this.prevRawTime) / 1000);
    const rawDxWorld = raw.x - this.prevRawX;
    const rawDyWorld = raw.y - this.prevRawY;
    const rawStepScreen = Math.hypot(rawDxWorld, rawDyWorld) * this.zoom;

    // 画面px基準の速度（px/sec）を計算
    const vx = (rawDxWorld * this.zoom) / dtSec;
    const vy = (rawDyWorld * this.zoom) / dtSec;
    const dAlpha = smoothingFactor(dtSec, 2.0);
    this.smoothedVx += (vx - this.smoothedVx) * dAlpha;
    this.smoothedVy += (vy - this.smoothedVy) * dAlpha;
    const speedScreen = Math.hypot(this.smoothedVx, this.smoothedVy);

    // 折れ角検出（画面上で1.5px以上動いたときの方向転換角）
    let cornerBoost = 0;
    if (rawStepScreen >= 1.5) {
      const dirX = rawDxWorld / (rawStepScreen / this.zoom);
      const dirY = rawDyWorld / (rawStepScreen / this.zoom);
      if (this.hasLastDir) {
        const cosTheta = this.lastDirX * dirX + this.lastDirY * dirY;
        // 45°以上急に曲がった（漢字の「折れ」や「跳ね」）→ 追従を一気に強めて角を潰さない
        if (cosTheta < 0.7) {
          cornerBoost = Math.min(1, (0.7 - cosTheta) / 1.0);
        }
      }
      this.lastDirX = dirX;
      this.lastDirY = dirY;
      this.hasLastDir = true;
    }

    this.prevRawX = raw.x;
    this.prevRawY = raw.y;
    this.prevRawTime = raw.timestamp;

    // 手書き向けにチューニングした One Euro 係数（画面px基準）
    const t = strength / 100; // 0..1
    const minCutoff = 7.5 - t * 5.8; // 7.5Hz -> 1.7Hz（高めで文字のキレを保つ）
    const beta = 0.018 * (1 - t * 0.45);
    const cutoff = minCutoff + beta * speedScreen;
    let alpha = smoothingFactor(dtSec, cutoff);

    // 折れ角では alpha を大きく引き上げて角をシャープに残す
    if (cornerBoost > 0) {
      alpha = Math.min(0.95, alpha + (1 - alpha) * cornerBoost * 0.72);
    }

    this.filtX += (raw.x - this.filtX) * alpha;
    this.filtY += (raw.y - this.filtY) * alpha;
    this.filtP += (raw.pressure - this.filtP) * Math.min(0.85, alpha + 0.25);

    if (Math.hypot(this.filtX - prevOut.x, this.filtY - prevOut.y) >= minEmitWorld) {
      this.outputPoints.push({
        x: this.filtX,
        y: this.filtY,
        pressure: this.filtP,
        timestamp: raw.timestamp,
      });
    }
  }

  /** ペン離し時の確定処理 */
  public finish(finalPoint?: StrokePoint): StrokePoint[] {
    if (finalPoint && this.outputPoints.length > 0) {
      const last = this.outputPoints[this.outputPoints.length - 1];
      const distScreen = Math.hypot(finalPoint.x - last.x, finalPoint.y - last.y) * this.zoom;
      if (distScreen >= 0.4) {
        if (this.config.mode === 'realtime' && this.config.strength > 0) {
          // リアルタイム補正時は終点へ滑らかに接続（払い先端の途切れ防止）
          this.outputPoints.push({
            x: last.x + (finalPoint.x - last.x) * 0.85,
            y: last.y + (finalPoint.y - last.y) * 0.85,
            pressure: finalPoint.pressure,
            timestamp: finalPoint.timestamp,
          });
        } else {
          this.outputPoints.push({ ...finalPoint });
        }
      }
    }

    const points = [...this.outputPoints];
    const currentZoom = this.zoom;
    this.reset();

    if (this.config.mode !== 'after' || this.config.strength <= 0 || points.length <= 3) {
      return points;
    }

    return applyAfterCorrection(points, this.config.strength, currentZoom);
  }

  public reset(): void {
    this.outputPoints = [];
    this.hasLastDir = false;
  }
}

function smoothingFactor(dtSec: number, cutoffHz: number): number {
  const r = 2 * Math.PI * cutoffHz * dtSec;
  return r / (r + 1);
}

/**
 * あとから補正（事後補正）：
 * 1. 漢字の折れ角（> 42°）を検出してサブチェーンに分割（角を100%ピン留め）
 * 2. 各サブチェーンを画面px基準で等間隔リサンプリング（Arc-Length Resampling）
 * 3. ゼロ位相 2次 Savitzky-Golay フィルタで曲率・輪郭を縮めずにガタつきだけ除去
 */
function applyAfterCorrection(
  points: StrokePoint[],
  strength: number,
  zoom: number,
): StrokePoint[] {
  const t = strength / 100; // 0..1
  const cornerIndices = detectCorners(points, zoom);

  const result: StrokePoint[] = [];
  for (let s = 0; s < cornerIndices.length - 1; s++) {
    const startIdx = cornerIndices[s];
    const endIdx = cornerIndices[s + 1];
    const segment = points.slice(startIdx, endIdx + 1);

    let processed: StrokePoint[];
    if (segment.length <= 3) {
      processed = segment;
    } else {
      // 画面上で約 1.6px 間隔に等間隔リサンプリング
      const spacingWorld = 1.6 / Math.max(0.1, zoom);
      const resampled = resampleByArcLength(segment, spacingWorld);
      const passes = t >= 0.7 ? 3 : t >= 0.35 ? 2 : 1;
      const blend = 0.35 + t * 0.65;
      processed = applySavitzkyGolay(resampled, passes, blend);
    }

    if (result.length > 0 && processed.length > 0) {
      // 結合点の重複を避ける
      result.push(...processed.slice(1));
    } else {
      result.push(...processed);
    }
  }

  return result.length > 0 ? result : points;
}

/** 画面px基準で前後ウィンドウの方向角を比較し、鋭角コーナー（漢字の折れ角）のインデックスを返す */
function detectCorners(points: StrokePoint[], zoom: number): number[] {
  const n = points.length;
  const corners: number[] = [0];
  const lookWorld = 4.5 / Math.max(0.1, zoom); // 画面上で約 4.5px 前後の方向を比較

  for (let i = 1; i < n - 1; i++) {
    // 後ろ方向へ lookWorld 以上離れた点を探す
    let backIdx = i - 1;
    let backDist = 0;
    while (backIdx > 0) {
      backDist += Math.hypot(
        points[backIdx + 1].x - points[backIdx].x,
        points[backIdx + 1].y - points[backIdx].y,
      );
      if (backDist >= lookWorld) break;
      backIdx--;
    }

    // 前方向へ lookWorld 以上離れた点を探す
    let fwdIdx = i + 1;
    let fwdDist = 0;
    while (fwdIdx < n - 1) {
      fwdDist += Math.hypot(
        points[fwdIdx].x - points[fwdIdx - 1].x,
        points[fwdIdx].y - points[fwdIdx - 1].y,
      );
      if (fwdDist >= lookWorld) break;
      fwdIdx++;
    }

    const v1x = points[i].x - points[backIdx].x;
    const v1y = points[i].y - points[backIdx].y;
    const v2x = points[fwdIdx].x - points[i].x;
    const v2y = points[fwdIdx].y - points[i].y;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 < 0.001 || l2 < 0.001) continue;

    const cosTheta = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
    // 42°以上曲がる点をコーナー候補とする（cos(42°) ≈ 0.74）
    if (cosTheta < 0.74) {
      // 近接した連続コーナーは最も鋭い1点に集約
      const prevCorner = corners[corners.length - 1];
      const distFromPrev =
        Math.hypot(points[i].x - points[prevCorner].x, points[i].y - points[prevCorner].y) * zoom;
      if (distFromPrev >= 4) {
        corners.push(i);
      }
    }
  }

  if (corners[corners.length - 1] !== n - 1) {
    corners.push(n - 1);
  }
  return corners;
}

/** 累積弧長（Arc-Length）に基づく等間隔リサンプリング（始点・終点は厳密保持） */
function resampleByArcLength(points: StrokePoint[], spacing: number): StrokePoint[] {
  const n = points.length;
  if (n <= 2 || spacing <= 0) return points;

  const cumLen = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    cumLen[i] =
      cumLen[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  const totalLen = cumLen[n - 1];
  if (totalLen < spacing * 2) return points;

  const steps = Math.max(2, Math.round(totalLen / spacing));
  const actualStep = totalLen / steps;
  const out: StrokePoint[] = [{ ...points[0] }];

  let segIdx = 0;
  for (let k = 1; k < steps; k++) {
    const targetS = k * actualStep;
    while (segIdx < n - 2 && cumLen[segIdx + 1] < targetS) {
      segIdx++;
    }
    const segStart = cumLen[segIdx];
    const segEnd = cumLen[segIdx + 1];
    const ratio = segEnd > segStart ? (targetS - segStart) / (segEnd - segStart) : 0;
    const a = points[segIdx];
    const b = points[segIdx + 1];
    out.push({
      x: a.x + (b.x - a.x) * ratio,
      y: a.y + (b.y - a.y) * ratio,
      pressure: a.pressure + (b.pressure - a.pressure) * ratio,
      timestamp: a.timestamp + (b.timestamp - a.timestamp) * ratio,
    });
  }

  out.push({ ...points[n - 1] });
  return out;
}

/**
 * ゼロ位相 2次多項式 Savitzky-Golay フィルタ（5点窓: [-3, 12, 17, 12, -3] / 35）。
 * 単純移動平均と異なり、カーブの膨らみを縮めず曲率を保持したまま微細な震えだけを除去する。
 */
function applySavitzkyGolay(
  points: StrokePoint[],
  passes: number,
  blend: number,
): StrokePoint[] {
  if (points.length < 5) return points;
  let current = points;

  for (let pass = 0; pass < passes; pass++) {
    const n = current.length;
    const next: StrokePoint[] = new Array(n);
    next[0] = current[0];
    next[n - 1] = current[n - 1];

    // 端から1つ内側（i=1, n-2）は軽い3点ブレンド
    next[1] = blendPoint(
      current[1],
      (current[0].x + current[1].x * 2 + current[2].x) * 0.25,
      (current[0].y + current[1].y * 2 + current[2].y) * 0.25,
      blend * 0.5,
    );
    next[n - 2] = blendPoint(
      current[n - 2],
      (current[n - 3].x + current[n - 2].x * 2 + current[n - 1].x) * 0.25,
      (current[n - 3].y + current[n - 2].y * 2 + current[n - 1].y) * 0.25,
      blend * 0.5,
    );

    for (let i = 2; i < n - 2; i++) {
      const p0 = current[i - 2];
      const p1 = current[i - 1];
      const p2 = current[i];
      const p3 = current[i + 1];
      const p4 = current[i + 2];

      const sgX = (-3 * p0.x + 12 * p1.x + 17 * p2.x + 12 * p3.x - 3 * p4.x) / 35;
      const sgY = (-3 * p0.y + 12 * p1.y + 17 * p2.y + 12 * p3.y - 3 * p4.y) / 35;
      next[i] = blendPoint(p2, sgX, sgY, blend);
    }
    current = next;
  }

  return current;
}

function blendPoint(orig: StrokePoint, targetX: number, targetY: number, blend: number): StrokePoint {
  return {
    x: orig.x + (targetX - orig.x) * blend,
    y: orig.y + (targetY - orig.y) * blend,
    pressure: orig.pressure,
    timestamp: orig.timestamp,
  };
}
