import { getLatestPredictedPoints } from '../engine/input';
import type { StrokePoint } from '../types/note';

/**
 * 手ブレ補正モード
 * - 'off': 補正なし（完全生入力・遅延ゼロ）
 * - 'realtime': 事前補正（低速時は 1€ Filter で手ブレ除去、超速筆域はゼロ遅延へ解放し Catmull-Rom 描画へ委ねる）
 * - 'after': 事後補正（描画中は遅延ゼロ・確定時に疎区間を Centripetal Catmull-Rom 曲線復元 → 角ピン留め無収縮 Taubin 平滑化）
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

const SHARP_CORNER_DOT_THRESHOLD = 0.25;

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
 * 超速筆・細かい日本語文字向け手ブレ補正エンジン。
 * - 事前補正（realtime）:
 *   - 生入力変位ベースの 2D 等方性 1€ Filter に加え、220〜620px/s の高速域で位置遅れを滑らかにゼロへ抜く速度バイパスを搭載
 *   - 疎な高速ステップ（>=5px）でも即追従し、丸ループの縮みと急折り返しの角削れを防止
 *   - 2.8px 以上の弦で鋭い折れ角（>約65°）を検知した際は真の折れ頂点へ追従
 * - 事後補正（after）:
 *   - 疎な高速区間（>3.2px）を直線ではなく角保護つき Centripetal Catmull-Rom 曲線上で先に細分化
 *   - 等弧長リサンプリング → 局所曲率比の角ピン留め → 無収縮 Taubin 平滑化（λ=0.55, μ=-0.568）で多角形化ゼロ
 */
export class StrokeStabilizer {
  private config: StabilizerConfig;

  private zoom = 1;
  private outputPoints: StrokePoint[] = [];
  private latestRawPoint: StrokePoint | null = null;

  private filtX = 0;
  private filtY = 0;
  private filtP = 0.5;
  private lastTs = 0;
  private velX = 0;
  private velY = 0;

  private prevRawX = 0;
  private prevRawY = 0;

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

      // 1. 生入力変位ベースの速度推定（2D 等方性 1€ Filter）
      const rawStepX = raw.x - prevRawSnapX;
      const rawStepY = raw.y - prevRawSnapY;
      const stepScreen = Math.hypot(rawStepX, rawStepY) * this.zoom;
      this.prevRawX = raw.x;
      this.prevRawY = raw.y;

      let rawVx = (rawStepX * this.zoom) / dtSec;
      let rawVy = (rawStepY * this.zoom) / dtSec;
      const rawSpeedMag = Math.hypot(rawVx, rawVy);
      if (rawSpeedMag > 4500) {
        const scale = 4500 / rawSpeedMag;
        rawVx *= scale;
        rawVy *= scale;
      }

      const dAlpha = oneEuroAlpha(1.8, dtSec);
      this.velX += (rawVx - this.velX) * dAlpha;
      this.velY += (rawVy - this.velY) * dAlpha;
      const speedPxPerSec = Math.max(Math.hypot(this.velX, this.velY), rawSpeedMag * 0.65);

      // 2. 2.8px 以上の弦で真の折れ角（> 約65°）を検知し、折れ頂点へ追従
      const chordDx = raw.x - this.dirAnchorX;
      const chordDy = raw.y - this.dirAnchorY;
      const chordLen = Math.hypot(chordDx, chordDy);

      let cornerBoost = 0;
      if (chordLen >= dirChordWorld) {
        const dirX = chordDx / chordLen;
        const dirY = chordDy / chordLen;
        if (this.hasLastDir) {
          const cosTheta = this.lastDirX * dirX + this.lastDirY * dirY;
          if (cosTheta < 0.42) {
            cornerBoost = Math.min(1, (0.42 - cosTheta) / 0.9);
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
            if (apexLagScreen >= 0.7 && apexLagScreen <= 22) {
              const catchup = 0.7 + 0.28 * cornerBoost;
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

      // 3. 速度適応 1€ Filter ＋ 超速筆ゼロ遅延バイパス
      //    低速時（手ブレが目立つ領域）は滑らかに抑え、220〜620px/s の高速域では遅れをほぼゼロへ解放し
      //    描画側の Centripetal Catmull-Rom 3次ベジェに曲線復元を任せる
      const t = strength / 100;
      const fMin = 20.0 * Math.pow(0.09, t);
      const beta = 0.14 * Math.pow(0.11, t);
      const fc = fMin + beta * speedPxPerSec;

      const baseAlpha = oneEuroAlpha(fc, dtSec);
      const speedU = Math.min(1, Math.max(0, (speedPxPerSec - 220) / 400));
      const fastRelease = speedU * speedU * (3 - 2 * speedU);
      const maxFastAlpha = Math.max(0.86, 1.0 - 0.14 * t);
      let alpha = baseAlpha + (maxFastAlpha - baseAlpha) * fastRelease;

      // 1ステップ自体が疎（>= 5px）な高速入力では位置遅れを残さない
      if (stepScreen >= 5.0) {
        const sparseBoost = Math.min(1, (stepScreen - 5.0) / 7.0);
        alpha = Math.max(alpha, 0.88 + 0.1 * sparseBoost);
      }
      alpha = Math.min(0.98, alpha + (1 - alpha) * cornerBoost * 0.85);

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
   * - 平滑化ヘッドから物理ペン先までを接線2次ベジェで滑らかに接続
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

    return applyCurveFirstTaubinAfterSmoothing(points, this.config.strength, currentZoom);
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
 * 超速筆の疎サンプルでも多角形化しない「曲線復元ファースト＋無収縮 Taubin」事後補正：
 * 1. 疎区間（画面上 >3.2px）を直線ではなく角保護つき Centripetal Catmull-Rom 曲線上で先に細分化
 * 2. 曲線復元後の点列を画面上 1.8px 等弧長リサンプリング
 * 3. 周辺曲率コントラストによる真の角ピン留め（「あ」等の丸ループは pin=0）
 * 4. 無収縮 Taubin 平滑化（λ=0.55, μ=-0.568）＋最大変位クランプで微細ブレだけを除去
 */
function applyCurveFirstTaubinAfterSmoothing(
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

  // 1. 疎な高速区間を先に角保護つき Centripetal Catmull-Rom 曲線で細分化（直線多角形化を根絶）
  const densified = densifySparseWithCatmullRom(points, 3.2 / safeZoom, 2.0 / safeZoom);

  // 2. 等弧長リサンプリング（1.8px 間隔）
  const sampleStepWorld = 1.8 / safeZoom;
  const resampled = resampleUniformArcLength(densified, sampleStepWorld);
  const n = resampled.length;
  if (n <= 4) {
    return resampled;
  }

  // 3. 真の鋭角コーナーだけをピン留め
  const pinWeights = computeTrueCornerPinWeights(resampled);

  // 4. 無収縮 Taubin 平滑化（λ=0.55 で手ブレを落とし、μ=-0.568 でループ収縮を相殺）
  const iterations = Math.max(2, Math.round(2 + t * 22 + t * t * 22));
  const lambda = 0.55;
  const mu = -0.568;
  const maxDispWorld = (1.1 + t * 4.0) / safeZoom;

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

/**
 * 疎な区間（> sparseThresholdWorld）だけを角保護つき Centripetal Catmull-Rom 3次ベジェ曲線上で細分化する。
 * 高速筆記で 6〜20px 間隔になった丸ループ（「あ」等）を多角形化せずに滑らかな曲線へ復元する。
 */
function densifySparseWithCatmullRom(
  points: StrokePoint[],
  sparseThresholdWorld: number,
  targetStepWorld: number,
): StrokePoint[] {
  const n = points.length;
  if (n <= 2) return points;

  const out: StrokePoint[] = [points[0]];
  const eps = 1e-4;

  for (let i = 0; i < n - 1; i++) {
    const p1 = points[i];
    const p2 = points[i + 1];
    const dx12 = p2.x - p1.x;
    const dy12 = p2.y - p1.y;
    const d12 = Math.hypot(dx12, dy12);
    if (d12 < 1e-5) continue;

    if (d12 <= sparseThresholdWorld) {
      out.push(p2);
      continue;
    }

    const u12x = dx12 / d12;
    const u12y = dy12 / d12;

    let p0x = 2 * p1.x - p2.x;
    let p0y = 2 * p1.y - p2.y;
    if (i > 0) {
      const prev = points[i - 1];
      const dx01 = p1.x - prev.x;
      const dy01 = p1.y - prev.y;
      const d01 = Math.hypot(dx01, dy01);
      if (d01 > 1e-5 && (dx01 / d01) * u12x + (dy01 / d01) * u12y >= SHARP_CORNER_DOT_THRESHOLD) {
        p0x = prev.x;
        p0y = prev.y;
      }
    }

    let p3x = 2 * p2.x - p1.x;
    let p3y = 2 * p2.y - p1.y;
    if (i + 2 < n) {
      const next = points[i + 2];
      const dx23 = next.x - p2.x;
      const dy23 = next.y - p2.y;
      const d23 = Math.hypot(dx23, dy23);
      if (d23 > 1e-5 && u12x * (dx23 / d23) + u12y * (dy23 / d23) >= SHARP_CORNER_DOT_THRESHOLD) {
        p3x = next.x;
        p3y = next.y;
      }
    }

    const d01 = Math.hypot(p1.x - p0x, p1.y - p0y);
    const d23 = Math.hypot(p3x - p2.x, p3y - p2.y);
    const dt01 = Math.max(eps, Math.sqrt(d01));
    const dt12 = Math.max(eps, Math.sqrt(d12));
    const dt23 = Math.max(eps, Math.sqrt(d23));
    const dt02 = dt01 + dt12;
    const dt13 = dt12 + dt23;

    let h1x = (dt12 * ((p1.x - p0x) / dt01 - (p2.x - p0x) / dt02 + (p2.x - p1.x) / dt12)) / 3;
    let h1y = (dt12 * ((p1.y - p0y) / dt01 - (p2.y - p0y) / dt02 + (p2.y - p1.y) / dt12)) / 3;
    let h2x = (dt12 * ((p2.x - p1.x) / dt12 - (p3x - p1.x) / dt13 + (p3x - p2.x) / dt23)) / 3;
    let h2y = (dt12 * ((p2.y - p1.y) / dt12 - (p3y - p1.y) / dt13 + (p3y - p2.y) / dt23)) / 3;

    const maxHandle = d12 * 0.55;
    const h1Len = Math.hypot(h1x, h1y);
    if (h1Len > maxHandle) {
      const s = maxHandle / h1Len;
      h1x *= s;
      h1y *= s;
    }
    const h2Len = Math.hypot(h2x, h2y);
    if (h2Len > maxHandle) {
      const s = maxHandle / h2Len;
      h2x *= s;
      h2y *= s;
    }

    const b1x = p1.x + h1x;
    const b1y = p1.y + h1y;
    const b2x = p2.x - h2x;
    const b2y = p2.y - h2y;

    const steps = Math.min(16, Math.max(2, Math.ceil(d12 / Math.max(0.5, targetStepWorld))));
    for (let s = 1; s <= steps; s++) {
      const u = s / steps;
      const omt = 1 - u;
      const omt2 = omt * omt;
      const u2 = u * u;
      out.push({
        x: omt2 * omt * p1.x + 3 * omt2 * u * b1x + 3 * omt * u2 * b2x + u2 * u * p2.x,
        y: omt2 * omt * p1.y + 3 * omt2 * u * b1y + 3 * omt * u2 * b2y + u2 * u * p2.y,
        pressure: p1.pressure + (p2.pressure - p1.pressure) * u,
        timestamp: p1.timestamp + (p2.timestamp - p1.timestamp) * u,
      });
    }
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

  const minLocalizedCornerRad = (66 * Math.PI) / 180;
  const hairpinCornerRad = (102 * Math.PI) / 180;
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
