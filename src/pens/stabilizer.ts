import { getLatestPredictedPoints } from '../engine/input';
import type { StrokePoint } from '../types/note';

/**
 * 手ブレ補正モード
 * - 'off': 補正なし（完全生入力・遅延ゼロ）
 * - 'realtime': 事前補正（Goodnotes風の文字特化：低遅延 2D 等方性 1€ Filter ＋ 折れ頂点追従コーナー保護 ＋ 方向整合OS予測先端）
 * - 'after': 事後補正（描画中は遅延ゼロ・ペン離し後に等弧長リサンプリング ＋ 局所曲率ピーク角保護 ＋ 無収縮 Taubin 平滑化）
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
 * 日本語の細かい漢字・ひらがな速筆向け手ブレ補正エンジン。
 * - 事前補正（realtime）:
 *   - 生入力変位ベースの正しい時間基準 2D 等方性 1€ Filter（60Hz/120Hz/240Hz 共通）
 *   - ひらがなの丸いループ（「あ」「お」等）が縮まず、「え」「口」の折れ角を切り落とさない低遅延チューニング
 *   - 2.8px 以上の弦で真の折れ角（>約56°）を検知した際、直近生点列から真の折れ頂点を見つけて追従することで角潰れを防止
 *   - PointerEvent.getPredictedEvents() を進行方向整合チェック付きで最大2点だけ先端表示（履歴非保存）
 * - 事後補正（after）:
 *   - 等弧長リサンプリング ＋ 周辺曲率比による真の角ピン留め（「あ」の丸いカーブを絶対に角誤検出しない）
 *   - 無収縮 Taubin 平滑化（λ=0.55, μ=-0.568）により、ループ収縮・多角形化・直線潰れゼロで手ブレだけを除去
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

  // 速度計算用の直前生座標
  private prevRawX = 0;
  private prevRawY = 0;

  // 折れ角検知用の弦アンカーと直近生点バッファ（真の折れ頂点検出用）
  private dirAnchorX = 0;
  private dirAnchorY = 0;
  private lastDirX = 0;
  private lastDirY = 0;
  private hasLastDir = false;
  private recentRaw: StrokePoint[] = [];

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
    this.dirAnchorX = firstPoint.x;
    this.dirAnchorY = firstPoint.y;
    this.lastDirX = 0;
    this.lastDirY = 0;
    this.hasLastDir = false;
    this.recentRaw = [{ ...firstPoint }];

    return this.outputPoints;
  }

  /** 新しいサンプリング点列を追加し、リアルタイム描画用点列を返す */
  public push(rawPoints: StrokePoint[]): StrokePoint[] {
    const { mode, strength } = this.config;
    const minEmitWorld = 0.45 / this.zoom;
    const dirChordWorld = 2.8 / this.zoom;

    for (const raw of rawPoints) {
      const prevRawSnapX = this.prevRawX;
      const prevRawSnapY = this.prevRawY;
      this.latestRawPoint = { ...raw };

      if (this.outputPoints.length === 0) {
        this.begin(raw, this.zoom);
        continue;
      }

      const prevOut = this.outputPoints[this.outputPoints.length - 1];
      const dtSec = Math.max(0.002, Math.min(0.1, (raw.timestamp - this.lastTs) / 1000));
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
        this.dirAnchorX = raw.x;
        this.dirAnchorY = raw.y;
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

      this.recentRaw.push(raw);
      if (this.recentRaw.length > 12) {
        this.recentRaw.shift();
      }

      // 1. 正しい 1€ Filter の生入力速度（raw - prevRaw を dt で割る）
      const rawStepX = raw.x - prevRawSnapX;
      const rawStepY = raw.y - prevRawSnapY;
      this.prevRawX = raw.x;
      this.prevRawY = raw.y;

      let rawVx = (rawStepX * this.zoom) / dtSec;
      let rawVy = (rawStepY * this.zoom) / dtSec;
      const rawSpeedMag = Math.hypot(rawVx, rawVy);
      if (rawSpeedMag > 4000) {
        const scale = 4000 / rawSpeedMag;
        rawVx *= scale;
        rawVy *= scale;
      }

      const dAlpha = oneEuroAlpha(1.5, dtSec);
      this.velX += (rawVx - this.velX) * dAlpha;
      this.velY += (rawVy - this.velY) * dAlpha;
      const speedPxPerSec = Math.hypot(this.velX, this.velY);

      // 2. 2.8px 以上の弦で真の折れ角（> 約56°）を検知（1px ジッターや「あ」の丸ループでは誤爆しない）
      const chordDx = raw.x - this.dirAnchorX;
      const chordDy = raw.y - this.dirAnchorY;
      const chordLen = Math.hypot(chordDx, chordDy);

      let cornerBoost = 0;
      if (chordLen >= dirChordWorld) {
        const dirX = chordDx / chordLen;
        const dirY = chordDy / chordLen;
        if (this.hasLastDir) {
          const cosTheta = this.lastDirX * dirX + this.lastDirY * dirY;
          // 約65°以上（cosTheta < 0.42）の鋭い折り返しで真の折れ頂点へ追従（高速60Hzの丸ループでの誤爆を防止）
          if (cosTheta < 0.42) {
            cornerBoost = Math.min(1, (0.42 - cosTheta) / 0.9);
            // 直近生点列から「元の進行方向（lastDir）に最も突き出た点＝真の折れ頂点」を探す
            let apexX = this.dirAnchorX;
            let apexY = this.dirAnchorY;
            let maxProj = -Infinity;
            for (let k = 0; k < this.recentRaw.length; k++) {
              const rp = this.recentRaw[k];
              const proj =
                (rp.x - this.dirAnchorX) * this.lastDirX +
                (rp.y - this.dirAnchorY) * this.lastDirY;
              if (proj > maxProj) {
                maxProj = proj;
                apexX = rp.x;
                apexY = rp.y;
              }
            }

            const apexLagScreen = Math.hypot(apexX - this.filtX, apexY - this.filtY) * this.zoom;
            if (apexLagScreen >= 0.7 && apexLagScreen <= 18) {
              const catchup = 0.65 + 0.3 * cornerBoost;
              this.filtX += (apexX - this.filtX) * catchup;
              this.filtY += (apexY - this.filtY) * catchup;
              const lastOutNow = this.outputPoints[this.outputPoints.length - 1];
              if (Math.hypot(this.filtX - lastOutNow.x, this.filtY - lastOutNow.y) >= minEmitWorld) {
                this.outputPoints.push({
                  x: this.filtX,
                  y: this.filtY,
                  pressure: this.filtP,
                  timestamp: raw.timestamp,
                });
              }
            }
          }
        }
        this.lastDirX = dirX;
        this.lastDirY = dirY;
        this.hasLastDir = true;
        this.dirAnchorX = raw.x;
        this.dirAnchorY = raw.y;
      }

      // 3. Goodnotes 風の低遅延 2D 等方性 1€ Filter
      //    t=0.25〜0.30 で「あ」のループ収縮 <1% かつ「え」「口」の角を保持しつつ微細ブレだけ除去
      const t = strength / 100;
      const fMin = 20.0 * Math.pow(0.09, t);
      const beta = 0.12 * Math.pow(0.1, t);
      const fc = fMin + beta * speedPxPerSec;

      const baseAlpha = oneEuroAlpha(fc, dtSec);
      const alpha = Math.min(0.95, baseAlpha + (1 - baseAlpha) * cornerBoost * 0.75);

      this.filtX += (raw.x - this.filtX) * alpha;
      this.filtY += (raw.y - this.filtY) * alpha;

      const currentLastOut = this.outputPoints[this.outputPoints.length - 1];
      if (Math.hypot(this.filtX - currentLastOut.x, this.filtY - currentLastOut.y) >= minEmitWorld) {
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
   * - Safari 18.2+ 等の getPredictedEvents() 予測点を進行方向整合チェック付きで最大2点だけ暫定追加（履歴非保存）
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
        if (this.outputPoints.length >= 2 && gapScreen >= 3.0) {
          const prevOut = this.outputPoints[this.outputPoints.length - 2];
          const tx = lastOut.x - prevOut.x;
          const ty = lastOut.y - prevOut.y;
          const tLen = Math.hypot(tx, ty);
          if (tLen > 1e-4) {
            const gapWorld = Math.hypot(tip.x - lastOut.x, tip.y - lastOut.y);
            const ctrlX = lastOut.x + (tx / tLen) * gapWorld * 0.42;
            const ctrlY = lastOut.y + (ty / tLen) * gapWorld * 0.42;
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
      const prevForDir =
        tailExtras.length >= 2
          ? tailExtras[tailExtras.length - 2]
          : tailExtras.length === 1
            ? lastOut
            : this.outputPoints.length >= 2
              ? this.outputPoints[this.outputPoints.length - 2]
              : null;
      let refDirX = 0;
      let refDirY = 0;
      let hasRefDir = false;
      if (prevForDir) {
        const dx = anchor.x - prevForDir.x;
        const dy = anchor.y - prevForDir.y;
        const dl = Math.hypot(dx, dy);
        if (dl > 1e-4) {
          refDirX = dx / dl;
          refDirY = dy / dl;
          hasRefDir = true;
        }
      }

      const maxStepWorld = 18 / this.zoom;
      const minStepWorld = 0.8 / this.zoom;
      const maxCount = Math.min(2, predicted.length);
      for (let i = 0; i < maxCount; i++) {
        const pred = predicted[i];
        const dx = pred.x - anchor.x;
        const dy = pred.y - anchor.y;
        const d = Math.hypot(dx, dy);
        if (d < minStepWorld || d > maxStepWorld) break;
        if (hasRefDir) {
          const dot = (dx / d) * refDirX + (dy / d) * refDirY;
          if (dot < 0.35) break;
        }
        const pt: StrokePoint = {
          x: pred.x,
          y: pred.y,
          pressure: anchor.pressure,
          timestamp: pred.timestamp,
        };
        tailExtras.push(pt);
        refDirX = dx / d;
        refDirY = dy / d;
        hasRefDir = true;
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
          distScreen >= 2.8
        ) {
          const prev = this.outputPoints[this.outputPoints.length - 2];
          const tx = last.x - prev.x;
          const ty = last.y - prev.y;
          const tLen = Math.hypot(tx, ty);
          const gapWorld = Math.hypot(tip.x - last.x, tip.y - last.y);
          const ctrlX =
            tLen > 1e-4 ? last.x + (tx / tLen) * gapWorld * 0.42 : (last.x + tip.x) * 0.5;
          const ctrlY =
            tLen > 1e-4 ? last.y + (ty / tLen) * gapWorld * 0.42 : (last.y + tip.y) * 0.5;
          const subSteps = Math.min(6, Math.max(2, Math.ceil(distScreen / 2.2)));
          for (let s = 1; s <= subSteps; s++) {
            const u = s / subSteps;
            const omt = 1 - u;
            this.outputPoints.push({
              x: omt * omt * last.x + 2 * omt * u * ctrlX + u * u * tip.x,
              y: omt * omt * last.y + 2 * omt * u * ctrlY + u * u * tip.y,
              pressure: last.pressure + (this.filtP - last.pressure) * u,
              timestamp: last.timestamp + (tip.timestamp - last.timestamp) * u,
            });
          }
        } else {
          this.outputPoints.push({
            x: tip.x,
            y: tip.y,
            pressure: this.filtP,
            timestamp: tip.timestamp,
          });
        }
      }
    }

    const points = [...this.outputPoints];
    const currentZoom = this.zoom;
    this.reset();

    if (this.config.mode !== 'after' || this.config.strength <= 0 || points.length <= 3) {
      return points;
    }

    return applyTaubinCornerPreservingAfterSmoothing(points, this.config.strength, currentZoom);
  }

  public reset(): void {
    this.outputPoints = [];
    this.latestRawPoint = null;
    this.velX = 0;
    this.velY = 0;
    this.hasLastDir = false;
    this.recentRaw = [];
  }
}

/**
 * ひらがなの丸いループ（「あ」「お」）を絶対に角張らせず、
 * かつ「え」「く」「口」の鋭い折れ角を保つ無収縮「あとから補正」：
 * 1. 等弧長リサンプリング（画面上 1.8px 間隔：速度・サンプルレート非依存）
 * 2. 周辺曲率コントラストによる真の角ピン留め（丸いループの曲線では発動しない）
 * 3. 無収縮 Taubin 平滑化（λ=0.55, μ=-0.568）＋最大変位クランプでループ収縮・直線潰れゼロ
 */
function applyTaubinCornerPreservingAfterSmoothing(
  points: StrokePoint[],
  strength: number,
  zoom: number,
): StrokePoint[] {
  const safeZoom = Math.max(0.1, zoom);
  const t = Math.min(1, Math.max(0, strength / 100));

  let totalScreenLen = 0;
  for (let i = 1; i < points.length; i++) {
    totalScreenLen +=
      Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y) * safeZoom;
  }
  if (totalScreenLen < 6) {
    return points;
  }

  // 1. 等弧長リサンプリング（1.8px 間隔：手ブレ帯域を的確に落としつつ曲線解像度を維持）
  const sampleStepWorld = 1.8 / safeZoom;
  const resampled = resampleUniformArcLength(points, sampleStepWorld);
  const n = resampled.length;
  if (n <= 4) {
    return resampled;
  }

  // 2. 真の鋭角コーナーだけをピン留め（「あ」等の滑らかな小ループは pinWeight = 0）
  const pinWeights = computeTrueCornerPinWeights(resampled);

  // 3. 無収縮 Taubin 平滑化（λ=0.55 で手ブレを落とし、μ=-0.568 でループ収縮を相殺）
  const iterations = Math.max(2, Math.round(2 + t * 24 + t * t * 24));
  const lambda = 0.55;
  const mu = -0.568;
  const maxDispWorld = (1.1 + t * 4.2) / safeZoom;

  const origX = new Float64Array(n);
  const origY = new Float64Array(n);
  let curX = new Float64Array(n);
  let curY = new Float64Array(n);
  let tmpX = new Float64Array(n);
  let tmpY = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    origX[i] = resampled[i].x;
    origY[i] = resampled[i].y;
    curX[i] = resampled[i].x;
    curY[i] = resampled[i].y;
  }

  for (let iter = 0; iter < iterations; iter++) {
    // Pass A: Shrink step (λ > 0)
    tmpX[0] = curX[0];
    tmpY[0] = curY[0];
    tmpX[n - 1] = curX[n - 1];
    tmpY[n - 1] = curY[n - 1];
    for (let i = 1; i < n - 1; i++) {
      const mobility = 1 - pinWeights[i];
      if (mobility <= 1e-4) {
        tmpX[i] = curX[i];
        tmpY[i] = curY[i];
        continue;
      }
      const lapX = 0.5 * (curX[i - 1] + curX[i + 1]) - curX[i];
      const lapY = 0.5 * (curY[i - 1] + curY[i + 1]) - curY[i];
      tmpX[i] = curX[i] + lambda * mobility * lapX;
      tmpY[i] = curY[i] + lambda * mobility * lapY;
    }

    // Pass B: Inflate step (μ < 0)
    curX[0] = tmpX[0];
    curY[0] = tmpY[0];
    curX[n - 1] = tmpX[n - 1];
    curY[n - 1] = tmpY[n - 1];
    for (let i = 1; i < n - 1; i++) {
      const mobility = 1 - pinWeights[i];
      if (mobility <= 1e-4) {
        curX[i] = tmpX[i];
        curY[i] = tmpY[i];
        continue;
      }
      const lapX = 0.5 * (tmpX[i - 1] + tmpX[i + 1]) - tmpX[i];
      const lapY = 0.5 * (tmpY[i - 1] + tmpY[i + 1]) - tmpY[i];
      let nx = tmpX[i] + mu * mobility * lapX;
      let ny = tmpY[i] + mu * mobility * lapY;

      const dx = nx - origX[i];
      const dy = ny - origY[i];
      const disp = Math.hypot(dx, dy);
      if (disp > maxDispWorld) {
        const scale = maxDispWorld / disp;
        nx = origX[i] + dx * scale;
        ny = origY[i] + dy * scale;
      }
      curX[i] = nx;
      curY[i] = ny;
    }
  }

  // 等間隔 1.8px のまま返す（registry.ts の二次ベジェ中点補間で滑らかな曲線と鋭い角を両立）
  const out: StrokePoint[] = new Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = {
      x: curX[i],
      y: curY[i],
      pressure: resampled[i].pressure,
      timestamp: resampled[i].timestamp,
    };
  }
  return out;
}

/** 点列を等弧長間隔 stepWorld でリサンプリングする（始点・終点は厳密に保持） */
function resampleUniformArcLength(points: StrokePoint[], stepWorld: number): StrokePoint[] {
  const n = points.length;
  if (n <= 2 || stepWorld <= 1e-6) return points;

  const cumLen = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    cumLen[i] =
      cumLen[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  const totalLen = cumLen[n - 1];
  if (totalLen <= stepWorld * 1.5) return points;

  const segments = Math.max(2, Math.round(totalLen / stepWorld));
  const actualStep = totalLen / segments;
  const out: StrokePoint[] = [{ ...points[0] }];

  let srcIdx = 0;
  for (let k = 1; k < segments; k++) {
    const targetDist = k * actualStep;
    while (srcIdx < n - 2 && cumLen[srcIdx + 1] < targetDist) {
      srcIdx++;
    }
    const segStart = cumLen[srcIdx];
    const segLen = Math.max(1e-6, cumLen[srcIdx + 1] - segStart);
    const u = Math.min(1, Math.max(0, (targetDist - segStart) / segLen));
    const a = points[srcIdx];
    const b = points[srcIdx + 1];
    out.push({
      x: a.x + (b.x - a.x) * u,
      y: a.y + (b.y - a.y) * u,
      pressure: a.pressure + (b.pressure - a.pressure) * u,
      timestamp: a.timestamp + (b.timestamp - a.timestamp) * u,
    });
  }

  out.push({ ...points[n - 1] });
  return out;
}

/**
 * 等間隔点列から「真の折れ角」だけを抽出してピン留め重み（0〜1）を返す。
 * - 「あ」「お」のような丸いループは周辺点も同じ方向へ同じ程度に曲がるためコントラストが低く pin=0 になる
 * - 「え」「く」「口」「レ」のような折れ角は局所的に鋭い曲率ピークを持つため pin=1.0 で正確に保護される
 */
function computeTrueCornerPinWeights(points: StrokePoint[]): Float32Array {
  const n = points.length;
  const pin = new Float32Array(n);
  pin[0] = 1;
  pin[n - 1] = 1;

  const w = 2; // 等間隔 1.8px × 2 ≈ 3.6px 弦
  if (n <= w * 2 + 2) {
    return pin;
  }

  const absAngle = new Float32Array(n);
  const signedAngle = new Float32Array(n);

  for (let i = 1; i < n - 1; i++) {
    const b = Math.max(0, i - w);
    const f = Math.min(n - 1, i + w);
    const ux = points[i].x - points[b].x;
    const uy = points[i].y - points[b].y;
    const vx = points[f].x - points[i].x;
    const vy = points[f].y - points[i].y;
    const lu = Math.hypot(ux, uy);
    const lv = Math.hypot(vx, vy);
    if (lu > 1e-5 && lv > 1e-5) {
      const cross = ux * vy - uy * vx;
      const dot = ux * vx + uy * vy;
      const ang = Math.atan2(cross, dot);
      signedAngle[i] = ang;
      absAngle[i] = Math.abs(ang);
    }
  }

  const minLocalizedCornerRad = (66 * Math.PI) / 180; // 約66°以上＋周辺より明確に鋭い角（60Hz高速ループの誤検出を防止）
  const hairpinCornerRad = (102 * Math.PI) / 180; // 約102°以上の急折り返しは無条件で角保護
  const flankOffset = w + 1;

  for (let i = 2; i < n - 2; i++) {
    const a = absAngle[i];
    if (a < minLocalizedCornerRad) continue;

    if (
      a < absAngle[i - 1] ||
      a < absAngle[i + 1] ||
      a < absAngle[i - 2] ||
      a < absAngle[i + 2]
    ) {
      continue;
    }

    const leftIdx = Math.max(0, i - flankOffset);
    const rightIdx = Math.min(n - 1, i + flankOffset);
    const sameSignLeft =
      signedAngle[leftIdx] * signedAngle[i] > 0 ? absAngle[leftIdx] : absAngle[leftIdx] * 0.35;
    const sameSignRight =
      signedAngle[rightIdx] * signedAngle[i] > 0 ? absAngle[rightIdx] : absAngle[rightIdx] * 0.35;
    const flankAvg = 0.5 * (sameSignLeft + sameSignRight);

    const isHairpin = a >= hairpinCornerRad;
    const isLocalizedCorner = a >= flankAvg * 1.65 + 0.28;

    if (isHairpin || isLocalizedCorner) {
      pin[i] = 1.0;
      if (i - 1 > 0) pin[i - 1] = Math.max(pin[i - 1], 0.45);
      if (i + 1 < n - 1) pin[i + 1] = Math.max(pin[i + 1], 0.45);
    }
  }

  return pin;
}
