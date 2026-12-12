import { getLatestPredictedPoints } from '../engine/input';
import type { StrokePoint } from '../types/note';

/**
 * 手ブレ補正モード
 * - 'off': 補正なし（完全生入力・遅延ゼロ）
 * - 'realtime': 事前補正（Goodnotes風の文字特化：時間基準 2D 等方性 1€ Filter ＋ 折れ角即追従 ＋ OS予測先端）
 * - 'after': 事後補正（描画中は遅延ゼロ・ペン離し後に角保持分割 ＋ RDP ＋ Centripetal Catmull-Rom で曲線整形）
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

/** 1€ Filter 用ローパス係数 alpha(fc, dt) */
function oneEuroAlpha(cutoffHz: number, dtSec: number): number {
  const tau = 1 / (2 * Math.PI * Math.max(0.05, cutoffHz));
  return 1 / (1 + tau / dtSec);
}

/**
 * 日本語の細かい漢字・速筆向け手ブレ補正エンジン。
 * - 時間基準（dt ベース）の 2D 等方性 1€ Filter により 60Hz/120Hz/240Hz のいずれでも均一な書き味を実現
 * - 漢字の折れ角（> 約42°）を検知して瞬間的に追従度を上げ、角の丸まりと字の潰れを防止
 * - PointerEvent.getPredictedEvents() と接線2次ベジェ接続でライブ描画の体感遅延を極小化（予測点は履歴非保存）
 * - 事後補正は距離リサンプリング → 弦角コーナー分割 → RDP → Centripetal Catmull-Rom (α=0.5) でループ破綻ゼロ
 */
export class StrokeStabilizer {
  private config: StabilizerConfig;

  private zoom = 1;
  private outputPoints: StrokePoint[] = [];
  private latestRawPoint: StrokePoint | null = null;

  // 時間基準 2D 等方性 1€ Filter 状態
  private filtX = 0;
  private filtY = 0;
  private filtP = 0.5;
  private lastTs = 0;
  private velX = 0;
  private velY = 0;

  // 折れ角即追従用の進行方向トラッカー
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
    this.lastTs = firstPoint.timestamp;
    this.velX = 0;
    this.velY = 0;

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
    const minEmitWorld = 0.42 / this.zoom;

    for (const raw of rawPoints) {
      this.latestRawPoint = { ...raw };

      if (this.outputPoints.length === 0) {
        this.begin(raw, this.zoom);
        continue;
      }

      const prevOut = this.outputPoints[this.outputPoints.length - 1];
      const dtSec = Math.max(0.001, Math.min(0.1, (raw.timestamp - this.lastTs) / 1000));
      this.lastTs = raw.timestamp;

      // 筆圧は時定数 10ms の時間基準 EMA で微細な暴れだけを抑える
      const pAlpha = 1 - Math.exp(-dtSec / 0.01);
      this.filtP += (raw.pressure - this.filtP) * pAlpha;

      // オフ / あとからモード / 強さ0% → 描画中は完全生座標（遅延ゼロ）
      if (mode === 'off' || mode === 'after' || strength <= 0) {
        this.filtX = raw.x;
        this.filtY = raw.y;
        this.prevRawX = raw.x;
        this.prevRawY = raw.y;
        if (Math.hypot(raw.x - prevOut.x, raw.y - prevOut.y) >= minEmitWorld) {
          this.outputPoints.push({
            x: raw.x,
            y: raw.y,
            pressure: this.filtP,
            timestamp: raw.timestamp,
          });
        }
        continue;
      }

      // 折れ角（漢字の「折れ」「跳ね」）の即検知
      const rawDx = raw.x - this.prevRawX;
      const rawDy = raw.y - this.prevRawY;
      const stepWorld = Math.hypot(rawDx, rawDy);
      const stepScreen = stepWorld * this.zoom;

      let cornerBoost = 0;
      if (stepScreen >= 1.1 && stepWorld > 1e-6) {
        const dirX = rawDx / stepWorld;
        const dirY = rawDy / stepWorld;
        if (this.hasLastDir) {
          const cosTheta = this.lastDirX * dirX + this.lastDirY * dirY;
          // 約42°以上（cosTheta < 0.74）の折れで追従ブーストを発動
          if (cosTheta < 0.74) {
            cornerBoost = Math.min(1, (0.74 - cosTheta) / 0.78);
          }
        }
        this.lastDirX = dirX;
        this.lastDirY = dirY;
        this.hasLastDir = true;
      }
      this.prevRawX = raw.x;
      this.prevRawY = raw.y;

      // 2D 等方性 1€ Filter（画面 px/s 基準でズーム非依存）
      const rawVx = ((raw.x - this.filtX) * this.zoom) / dtSec;
      const rawVy = ((raw.y - this.filtY) * this.zoom) / dtSec;

      const dAlpha = oneEuroAlpha(1.0, dtSec);
      this.velX += (rawVx - this.velX) * dAlpha;
      this.velY += (rawVy - this.velY) * dAlpha;
      const speedPxPerSec = Math.hypot(this.velX, this.velY);

      const t = strength / 100;
      // 速筆の細かい漢字が潰れず、かつ微細ジッターを確実に抜くチューニング
      const fMin = 7.0 * Math.pow(0.12, t);
      const beta = 0.035 * Math.pow(0.14, t);
      const fc = fMin + beta * speedPxPerSec;

      const baseAlpha = oneEuroAlpha(fc, dtSec);
      // 折れ角ではフィルタを瞬間的に緩め、角の丸まりを防ぐ
      const alpha = Math.min(0.95, baseAlpha + (1 - baseAlpha) * cornerBoost * 0.8);

      this.filtX += (raw.x - this.filtX) * alpha;
      this.filtY += (raw.y - this.filtY) * alpha;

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

  /**
   * ライブ描画用の暫定プレビュー点列を返す。
   * - 平滑化ヘッドから物理ペン先までを接線2次ベジェで滑らかに接続（直線折れ防止）
   * - Safari 18.2+ 等の getPredictedEvents() 予測点を先端に最大2点だけ暫定追加（履歴非保存）
   */
  public getLivePoints(): StrokePoint[] {
    if (this.outputPoints.length === 0) {
      return this.outputPoints;
    }

    const { mode, strength } = this.config;
    const needsRubberBand = mode === 'realtime' && strength > 0;
    const predicted = mode !== 'off' ? getLatestPredictedPoints() : [];
    const hasPrediction = predicted.length > 0;

    if (!needsRubberBand && !hasPrediction) {
      return this.outputPoints;
    }

    const tailExtras: StrokePoint[] = [];
    const lastOut = this.outputPoints[this.outputPoints.length - 1];

    if (needsRubberBand && this.latestRawPoint) {
      const tip = this.latestRawPoint;
      const gapScreen = Math.hypot(tip.x - lastOut.x, tip.y - lastOut.y) * this.zoom;
      if (gapScreen >= 1.0) {
        if (this.outputPoints.length >= 2 && gapScreen >= 3.5) {
          const prevOut = this.outputPoints[this.outputPoints.length - 2];
          const tx = lastOut.x - prevOut.x;
          const ty = lastOut.y - prevOut.y;
          const tLen = Math.hypot(tx, ty);
          if (tLen > 1e-4) {
            const gapWorld = Math.hypot(tip.x - lastOut.x, tip.y - lastOut.y);
            const ctrlX = lastOut.x + (tx / tLen) * gapWorld * 0.45;
            const ctrlY = lastOut.y + (ty / tLen) * gapWorld * 0.45;
            tailExtras.push({
              x: 0.25 * lastOut.x + 0.5 * ctrlX + 0.25 * tip.x,
              y: 0.25 * lastOut.y + 0.5 * ctrlY + 0.25 * tip.y,
              pressure: (lastOut.pressure + this.filtP) * 0.5,
              timestamp: (lastOut.timestamp + tip.timestamp) * 0.5,
            });
          }
        }
        tailExtras.push({
          x: tip.x,
          y: tip.y,
          pressure: this.filtP,
          timestamp: tip.timestamp,
        });
      }
    }

    if (hasPrediction) {
      let anchor = tailExtras.length > 0 ? tailExtras[tailExtras.length - 1] : lastOut;
      // 予測点は最大2点・画面上28px以内のみ採用（急折れ時のオーバーシュート防止）
      const maxStepWorld = 28 / this.zoom;
      const minStepWorld = 0.8 / this.zoom;
      const maxCount = Math.min(2, predicted.length);
      for (let i = 0; i < maxCount; i++) {
        const pred = predicted[i];
        const d = Math.hypot(pred.x - anchor.x, pred.y - anchor.y);
        if (d < minStepWorld || d > maxStepWorld) continue;
        const pt: StrokePoint = {
          x: pred.x,
          y: pred.y,
          pressure: anchor.pressure,
          timestamp: pred.timestamp,
        };
        tailExtras.push(pt);
        anchor = pt;
      }
    }

    if (tailExtras.length === 0) {
      return this.outputPoints;
    }
    return [...this.outputPoints, ...tailExtras];
  }

  /** ペン離し時の確定処理 */
  public finish(finalPoint?: StrokePoint): StrokePoint[] {
    const tip = finalPoint ?? this.latestRawPoint;
    if (tip && this.outputPoints.length > 0) {
      const last = this.outputPoints[this.outputPoints.length - 1];
      const distScreen = Math.hypot(tip.x - last.x, tip.y - last.y) * this.zoom;
      if (distScreen >= 0.45) {
        if (
          this.config.mode === 'realtime' &&
          this.config.strength > 0 &&
          this.outputPoints.length >= 2 &&
          distScreen >= 3.5
        ) {
          const prev = this.outputPoints[this.outputPoints.length - 2];
          const tx = last.x - prev.x;
          const ty = last.y - prev.y;
          const tLen = Math.hypot(tx, ty);
          const gapWorld = Math.hypot(tip.x - last.x, tip.y - last.y);
          const ctrlX =
            tLen > 1e-4 ? last.x + (tx / tLen) * gapWorld * 0.45 : (last.x + tip.x) * 0.5;
          const ctrlY =
            tLen > 1e-4 ? last.y + (ty / tLen) * gapWorld * 0.45 : (last.y + tip.y) * 0.5;
          this.outputPoints.push({
            x: 0.25 * last.x + 0.5 * ctrlX + 0.25 * tip.x,
            y: 0.25 * last.y + 0.5 * ctrlY + 0.25 * tip.y,
            pressure: (last.pressure + this.filtP) * 0.5,
            timestamp: (last.timestamp + tip.timestamp) * 0.5,
          });
        }
        this.outputPoints.push({
          x: tip.x,
          y: tip.y,
          pressure: this.filtP,
          timestamp: tip.timestamp,
        });
      }
    }

    const points = [...this.outputPoints];
    const currentZoom = this.zoom;
    this.reset();

    if (this.config.mode !== 'after' || this.config.strength <= 0 || points.length <= 3) {
      return points;
    }

    return applyCornerPreservingAfterSmoothing(points, this.config.strength, currentZoom);
  }

  public reset(): void {
    this.outputPoints = [];
    this.latestRawPoint = null;
    this.velX = 0;
    this.velY = 0;
    this.hasLastDir = false;
  }
}

/**
 * 漢字の角保持＋ループ破綻ゼロの「あとから補正」：
 * 1. 距離リサンプリング（120Hz/240Hz の密集ジッター点を整理）
 * 2. 弦角（42°〜54°）による角検出＋サブチェーン分割（漢字の折れ角を完全保護）
 * 3. サブチェーンごとの Ramer-Douglas-Peucker 簡略化
 * 4. Centripetal Catmull-Rom（α=0.5）→ 3次ベジェ評価（不均一間隔でもループ・尖点ゼロ）
 */
function applyCornerPreservingAfterSmoothing(
  points: StrokePoint[],
  strength: number,
  zoom: number,
): StrokePoint[] {
  const safeZoom = Math.max(0.1, zoom);
  const t = Math.min(1, Math.max(0, strength / 100));

  // 全長が非常に短い点・短い画（画面上 8px 未満）は形を崩さないようそのまま返す
  let totalScreenLen = 0;
  for (let i = 1; i < points.length; i++) {
    totalScreenLen +=
      Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y) * safeZoom;
  }
  if (totalScreenLen < 8) {
    return points;
  }

  const minSpacingWorld = (1.0 + t * 1.8) / safeZoom;
  const resampled = resampleByMinDistance(points, minSpacingWorld);
  if (resampled.length <= 3) {
    return resampled;
  }

  const cornerIndices = detectSharpCorners(resampled, t, safeZoom);
  const rdpEpsilonWorld = (0.3 + t * 1.55) / safeZoom;
  const outputStepWorld = 3.0 / safeZoom;
  const result: StrokePoint[] = [];

  for (let segIdx = 0; segIdx < cornerIndices.length - 1; segIdx++) {
    const startIdx = cornerIndices[segIdx];
    const endIdx = cornerIndices[segIdx + 1];
    const subChain = resampled.slice(startIdx, endIdx + 1);

    let smoothedSub: StrokePoint[];
    if (subChain.length <= 2) {
      smoothedSub = subChain;
    } else {
      const simplified = simplifyRDP(subChain, rdpEpsilonWorld);
      smoothedSub =
        simplified.length >= 3
          ? evaluateCentripetalCatmullRom(simplified, outputStepWorld)
          : simplified;
    }

    for (let i = 0; i < smoothedSub.length; i++) {
      if (segIdx > 0 && i === 0) continue;
      result.push(smoothedSub[i]);
    }
  }

  return result.length >= 2 ? result : points;
}

function resampleByMinDistance(points: StrokePoint[], minDist: number): StrokePoint[] {
  if (points.length <= 2) return points;
  const out: StrokePoint[] = [points[0]];
  let last = points[0];
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i];
    if (Math.hypot(p.x - last.x, p.y - last.y) >= minDist) {
      out.push(p);
      last = p;
    }
  }
  const end = points[points.length - 1];
  if (Math.hypot(end.x - last.x, end.y - last.y) > 1e-4) {
    out.push(end);
  } else {
    out[out.length - 1] = end;
  }
  return out;
}

function detectSharpCorners(points: StrokePoint[], t: number, zoom: number): number[] {
  const n = points.length;
  const chordWorld = (4.2 + t * 2.6) / zoom;
  const angleThresholdRad = ((42 + t * 12) * Math.PI) / 180;
  const angles = new Float32Array(n);

  for (let i = 1; i < n - 1; i++) {
    let b = i;
    let bd = 0;
    while (b > 0 && bd < chordWorld) {
      bd += Math.hypot(points[b].x - points[b - 1].x, points[b].y - points[b - 1].y);
      b--;
    }
    let f = i;
    let fd = 0;
    while (f < n - 1 && fd < chordWorld) {
      fd += Math.hypot(points[f + 1].x - points[f].x, points[f + 1].y - points[f].y);
      f++;
    }

    const ux = points[i].x - points[b].x;
    const uy = points[i].y - points[b].y;
    const vx = points[f].x - points[i].x;
    const vy = points[f].y - points[i].y;
    const lu = Math.hypot(ux, uy);
    const lv = Math.hypot(vx, vy);

    if (lu > 1e-4 && lv > 1e-4) {
      const cosTheta = Math.min(1, Math.max(-1, (ux * vx + uy * vy) / (lu * lv)));
      angles[i] = Math.acos(cosTheta);
    }
  }

  const corners: number[] = [0];
  const minCornerGap = 2;
  for (let i = 1; i < n - 1; i++) {
    const a = angles[i];
    if (a < angleThresholdRad) continue;
    if (a >= angles[i - 1] && a >= angles[i + 1]) {
      const lastCorner = corners[corners.length - 1];
      if (i - lastCorner >= minCornerGap) {
        corners.push(i);
      } else if (a > angles[lastCorner]) {
        corners[corners.length - 1] = i;
      }
    }
  }

  if (corners[corners.length - 1] !== n - 1) {
    corners.push(n - 1);
  }
  return corners;
}

function simplifyRDP(points: StrokePoint[], epsilon: number): StrokePoint[] {
  const n = points.length;
  if (n <= 2 || epsilon <= 0) return points;

  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;

  const stack: [number, number][] = [[0, n - 1]];
  while (stack.length > 0) {
    const pair = stack.pop();
    if (!pair) break;
    const [start, end] = pair;
    if (end - start <= 1) continue;

    const a = points[start];
    const b = points[end];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);

    let maxDist = -1;
    let maxIdx = -1;

    for (let i = start + 1; i < end; i++) {
      const p = points[i];
      const dist =
        len > 1e-6
          ? Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / len
          : Math.hypot(p.x - a.x, p.y - a.y);
      if (dist > maxDist) {
        maxDist = dist;
        maxIdx = i;
      }
    }

    if (maxDist > epsilon && maxIdx !== -1) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }

  const out: StrokePoint[] = [];
  for (let i = 0; i < n; i++) {
    if (keep[i]) out.push(points[i]);
  }
  return out;
}

function evaluateCentripetalCatmullRom(
  pts: StrokePoint[],
  stepWorld: number,
): StrokePoint[] {
  const n = pts.length;
  if (n <= 2) return pts;

  const out: StrokePoint[] = [pts[0]];
  const eps = 1e-4;

  const phantomStart: StrokePoint = {
    x: 2 * pts[0].x - pts[1].x,
    y: 2 * pts[0].y - pts[1].y,
    pressure: pts[0].pressure,
    timestamp: pts[0].timestamp,
  };
  const phantomEnd: StrokePoint = {
    x: 2 * pts[n - 1].x - pts[n - 2].x,
    y: 2 * pts[n - 1].y - pts[n - 2].y,
    pressure: pts[n - 1].pressure,
    timestamp: pts[n - 1].timestamp,
  };

  for (let i = 0; i < n - 1; i++) {
    const p0 = i === 0 ? phantomStart : pts[i - 1];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = i + 2 >= n ? phantomEnd : pts[i + 2];

    const d01 = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    const d12 = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const d23 = Math.hypot(p3.x - p2.x, p3.y - p2.y);

    if (d12 < eps) continue;

    const dt01 = Math.max(eps, Math.sqrt(d01));
    const dt12 = Math.max(eps, Math.sqrt(d12));
    const dt23 = Math.max(eps, Math.sqrt(d23));
    const dt02 = dt01 + dt12;
    const dt13 = dt12 + dt23;

    const m1x =
      dt12 * ((p1.x - p0.x) / dt01 - (p2.x - p0.x) / dt02 + (p2.x - p1.x) / dt12);
    const m1y =
      dt12 * ((p1.y - p0.y) / dt01 - (p2.y - p0.y) / dt02 + (p2.y - p1.y) / dt12);
    const m2x =
      dt12 * ((p2.x - p1.x) / dt12 - (p3.x - p1.x) / dt13 + (p3.x - p2.x) / dt23);
    const m2y =
      dt12 * ((p2.y - p1.y) / dt12 - (p3.y - p1.y) / dt13 + (p3.y - p2.y) / dt23);

    const b1x = p1.x + m1x / 3;
    const b1y = p1.y + m1y / 3;
    const b2x = p2.x - m2x / 3;
    const b2y = p2.y - m2y / 3;

    const steps = Math.min(12, Math.max(1, Math.ceil(d12 / Math.max(0.8, stepWorld))));
    for (let s = 1; s <= steps; s++) {
      const u = s / steps;
      const omt = 1 - u;
      const omt2 = omt * omt;
      const u2 = u * u;

      out.push({
        x:
          omt2 * omt * p1.x +
          3 * omt2 * u * b1x +
          3 * omt * u2 * b2x +
          u2 * u * p2.x,
        y:
          omt2 * omt * p1.y +
          3 * omt2 * u * b1y +
          3 * omt * u2 * b2y +
          u2 * u * p2.y,
        pressure: p1.pressure + (p2.pressure - p1.pressure) * u,
        timestamp: p1.timestamp + (p2.timestamp - p1.timestamp) * u,
      });
    }
  }

  return out;
}
