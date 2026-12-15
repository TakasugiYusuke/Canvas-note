import type { StrokePoint } from '../types/note';

/**
 * 手ブレ補正モード
 * - 'off': 補正なし（完全生入力・遅延ゼロ）
 * - 'realtime': リアルタイム（サンプルレート非依存の超低遅延スムージング・漢字の角は保持）
 * - 'after': あとから（描画中は遅延ゼロ・ペン離し後に角を固定して美しく整形）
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
 * 日本語手書き向け・超低遅延＆滑らか曲線＆角保持の手ブレ補正エンジン。
 *
 * 特徴:
 * - 時間定数 τ ベース（α = 1 - exp(-dt/τ)）により Apple Pencil 240Hz / 120Hz / マウス 60Hz で完全同一の書き味
 * - 距離ベースのマイクロノイズ間引きにより、高周波の手の震えだけを綺麗に除去
 * - 折れ角（>35°）検知時は即座にフィルタを解放し、漢字の「折れ・ハネ」が丸まらない
 */
export class StrokeStabilizer {
  private config: StabilizerConfig;

  private zoom = 1;
  private outputPoints: StrokePoint[] = [];
  private latestRawPoint: StrokePoint | null = null;

  // リアルタイム補正用状態（2段カスケードではなく1段+距離間引きで極低遅延）
  private filtX = 0;
  private filtY = 0;
  private filtP = 0.5;
  private lastTs = 0;
  private dirAnchorX = 0;
  private dirAnchorY = 0;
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
    this.dirAnchorX = firstPoint.x;
    this.dirAnchorY = firstPoint.y;
    this.lastDirX = 0;
    this.lastDirY = 0;
    this.hasLastDir = false;

    return this.outputPoints;
  }

  /** 新しいサンプリング点列を追加し、リアルタイム描画用点列を返す */
  public push(rawPoints: StrokePoint[]): StrokePoint[] {
    const { mode, strength } = this.config;
    const invZoom = 1 / this.zoom;

    for (const raw of rawPoints) {
      this.latestRawPoint = { ...raw };

      if (this.outputPoints.length === 0) {
        this.begin(raw, this.zoom);
        continue;
      }

      const prevOut = this.outputPoints[this.outputPoints.length - 1];

      // オフ / あとからモード / 強さ0% → 描画中は完全生座標（遅延ゼロ）
      if (mode === 'off' || mode === 'after' || strength <= 0) {
        const minRawWorld = 0.5 * invZoom;
        if (Math.hypot(raw.x - prevOut.x, raw.y - prevOut.y) >= minRawWorld) {
          this.outputPoints.push({ ...raw });
        }
        this.lastTs = raw.timestamp;
        continue;
      }

      // リアルタイムモード：サンプルレート非依存（dtベース）適応ローパス＋距離ベースノイズ間引き
      const dtMs = Math.max(1, Math.min(40, raw.timestamp - this.lastTs));
      this.lastTs = raw.timestamp;

      const t = strength / 100; // 0..1

      // コーナー（折れ角）検知：画面上 2.4px 以上動いた方向ベクトルで角度変化を判定
      const anchorDx = raw.x - this.dirAnchorX;
      const anchorDy = raw.y - this.dirAnchorY;
      const anchorDistScreen = Math.hypot(anchorDx, anchorDy) * this.zoom;
      let isCorner = false;
      let cornerBoost = 0;

      if (anchorDistScreen >= 2.4) {
        const inv = 1 / Math.hypot(anchorDx, anchorDy);
        const dirX = anchorDx * inv;
        const dirY = anchorDy * inv;
        if (this.hasLastDir) {
          const cosTheta = this.lastDirX * dirX + this.lastDirY * dirY;
          if (cosTheta < 0.78) {
            // 約 38°以上の折れ曲がり → 角を丸めず即追従
            cornerBoost = Math.min(1, (0.78 - cosTheta) / 0.7);
            isCorner = cosTheta < 0.55;
          }
        }
        this.lastDirX = dirX;
        this.lastDirY = dirY;
        this.hasLastDir = true;
        this.dirAnchorX = raw.x;
        this.dirAnchorY = raw.y;
      }

      // 画面上の移動速度（px / ms）
      const distFromFiltScreen = Math.hypot(raw.x - this.filtX, raw.y - this.filtY) * this.zoom;
      const speedPxPerMs = distFromFiltScreen / dtMs;

      // 時定数 τ（ms）：strength=30 で約 9ms（超低遅延で震えのみ除去）、strength=100 で約 24ms
      // 速く動かすほど・角を曲がるほど τ を縮めてラグを体感ゼロに保つ
      const baseTauMs = 3 + t * 21;
      const speedFactor = 1 / (1 + speedPxPerMs * 1.35);
      const cornerFactor = 1 - cornerBoost * 0.85;
      const tauMs = Math.max(1.2, baseTauMs * speedFactor * cornerFactor);

      // サンプルレート非依存の厳密な指数移動平均係数
      const alpha = 1 - Math.exp(-dtMs / tauMs);

      this.filtX += (raw.x - this.filtX) * alpha;
      this.filtY += (raw.y - this.filtY) * alpha;
      // 筆圧は遅延させずに高追従（払いの細まりが即座に出る）
      this.filtP += (raw.pressure - this.filtP) * Math.min(1, 1 - Math.exp(-dtMs / 4.5));

      // 距離ベースのノイズ間引き：微細ジッターを出力点列に混ぜない（角では即出力して頂点を保持）
      const minEmitScreen = isCorner ? 0.8 : 1.35 + t * 2.15;
      const outDistScreen = Math.hypot(this.filtX - prevOut.x, this.filtY - prevOut.y) * this.zoom;
      if (outDistScreen >= minEmitScreen) {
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
   * 描画中のプレビュー点列。
   * 生座標をそのまま折れ線接続すると先端がピクピク震えるため、
   * フィルタ済み現在位置（filtX, filtY）までを滑らかに接続して表示する。
   */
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
    const distFiltScreen = Math.hypot(this.filtX - last.x, this.filtY - last.y) * this.zoom;
    if (distFiltScreen < 0.6) {
      return this.outputPoints;
    }
    return [
      ...this.outputPoints,
      {
        x: this.filtX,
        y: this.filtY,
        pressure: this.filtP,
        timestamp: this.latestRawPoint.timestamp,
      },
    ];
  }

  /** ペン離し時の確定処理 */
  public finish(finalPoint?: StrokePoint): StrokePoint[] {
    const tip = finalPoint ?? this.latestRawPoint;
    if (tip && this.outputPoints.length > 0) {
      const last = this.outputPoints[this.outputPoints.length - 1];
      if (this.config.mode === 'realtime' && this.config.strength > 0) {
        // リアルタイムモードでは生座標へ急に飛ばさず、フィルタ位置と終端の滑らかな着地点を使う
        const endX = this.filtX * 0.45 + tip.x * 0.55;
        const endY = this.filtY * 0.45 + tip.y * 0.55;
        const distScreen = Math.hypot(endX - last.x, endY - last.y) * this.zoom;
        if (distScreen >= 0.4) {
          this.outputPoints.push({
            x: endX,
            y: endY,
            pressure: tip.pressure,
            timestamp: tip.timestamp,
          });
        }
      } else {
        const distScreen = Math.hypot(tip.x - last.x, tip.y - last.y) * this.zoom;
        if (distScreen >= 0.4) {
          this.outputPoints.push({ ...tip });
        }
      }
    }

    const points = [...this.outputPoints];
    const currentZoom = this.zoom;
    this.reset();

    if (this.config.mode !== 'after' || this.config.strength <= 0 || points.length <= 3) {
      return points;
    }

    return applyCleanAfterSmoothing(points, this.config.strength, currentZoom);
  }

  public reset(): void {
    this.outputPoints = [];
    this.latestRawPoint = null;
    this.hasLastDir = false;
  }
}

/**
 * 破綻ゼロ＆高品質の「あとから補正」：
 * 1. 弧長 10px の先読みで本物の折れ角（>= 54°）のみを NMS 付きで固定（pinned）
 * 2. 固定頂点間を等間隔リサンプリングして点密度の偏りを除去
 * 3. 正の重みのみのガウシアン平滑化 [0.25, 0.5, 0.25] を複数回適用（クランプ付き）
 */
function applyCleanAfterSmoothing(
  points: StrokePoint[],
  strength: number,
  zoom: number,
): StrokePoint[] {
  const n = points.length;
  const t = strength / 100; // 0..1
  const invZoom = 1 / Math.max(0.1, zoom);

  // 1. コーナー頂点を事前マーク（狭い窓の手ブレを角と誤認しない）
  const cumDist = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    cumDist[i] =
      cumDist[i - 1] +
      Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  const lookWorld = 10.0 * invZoom;
  const candidates: Array<{ index: number; cos: number }> = [];

  for (let i = 1; i < n - 1; i++) {
    let b = i - 1;
    while (b > 0 && cumDist[i] - cumDist[b] < lookWorld) b--;
    let f = i + 1;
    while (f < n - 1 && cumDist[f] - cumDist[i] < lookWorld) f++;
    const v1x = points[i].x - points[b].x;
    const v1y = points[i].y - points[b].y;
    const v2x = points[f].x - points[i].x;
    const v2y = points[f].y - points[i].y;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 > 0.001 && l2 > 0.001) {
      const cosTheta = (v1x * v2x + v1y * v2y) / (l1 * l2);
      if (cosTheta < 0.58) {
        candidates.push({ index: i, cos: cosTheta });
      }
    }
  }

  candidates.sort((a, b) => a.cos - b.cos);
  const pinnedRaw = new Uint8Array(n);
  pinnedRaw[0] = 1;
  pinnedRaw[n - 1] = 1;
  const nmsWorld = 8.0 * invZoom;
  const accepted: number[] = [];
  for (const cand of candidates) {
    let isolated = true;
    for (const idx of accepted) {
      if (Math.abs(cumDist[cand.index] - cumDist[idx]) < nmsWorld) {
        isolated = false;
        break;
      }
    }
    if (isolated) {
      accepted.push(cand.index);
      pinnedRaw[cand.index] = 1;
    }
  }

  // 2. 固定頂点間を等間隔にリサンプリング（短区間は内挿で潰さず保持）
  const spacingWorld = (2.0 + t * 2.4) * invZoom;
  const resampled: StrokePoint[] = [points[0]];
  const pinnedList: number[] = [1];
  const pinnedIdx: number[] = [];
  for (let i = 0; i < n; i++) {
    if (pinnedRaw[i]) pinnedIdx.push(i);
  }

  for (let p = 0; p < pinnedIdx.length - 1; p++) {
    const a = pinnedIdx[p];
    const b = pinnedIdx[p + 1];
    const segLen = cumDist[b] - cumDist[a];

    if (b > a + 1 && segLen >= spacingWorld) {
      const count = Math.max(2, Math.round(segLen / spacingWorld));
      const step = segLen / count;
      let cursor = a;
      for (let k = 1; k < count; k++) {
        const target = cumDist[a] + step * k;
        while (cursor < b - 1 && cumDist[cursor + 1] < target) cursor++;
        const p0 = points[cursor];
        const p1 = points[cursor + 1];
        const d0 = cumDist[cursor];
        const d1 = cumDist[cursor + 1];
        const frac = d1 > d0 ? (target - d0) / (d1 - d0) : 0;
        resampled.push({
          x: p0.x + (p1.x - p0.x) * frac,
          y: p0.y + (p1.y - p0.y) * frac,
          pressure: p0.pressure + (p1.pressure - p0.pressure) * frac,
          timestamp: p0.timestamp + (p1.timestamp - p0.timestamp) * frac,
        });
        pinnedList.push(0);
      }
    } else if (b > a + 1) {
      for (let i = a + 1; i < b; i++) {
        resampled.push(points[i]);
        pinnedList.push(0);
      }
    }
    resampled.push(points[b]);
    pinnedList.push(1);
  }

  const m = resampled.length;
  if (m <= 3) return resampled;

  // 3. 正の重みのガウシアン平滑化（最大移動量クランプ付き）
  const passes = Math.max(2, Math.round(3 + t * 9));
  const weight = 0.5 + t * 0.35;
  const maxShiftWorld = (1.5 + t * 4.5) * invZoom;

  let current = resampled;
  for (let pass = 0; pass < passes; pass++) {
    const next: StrokePoint[] = new Array(m);
    next[0] = current[0];
    next[m - 1] = current[m - 1];

    for (let i = 1; i < m - 1; i++) {
      if (pinnedList[i]) {
        next[i] = current[i];
        continue;
      }
      const prev = current[i - 1];
      const curr = current[i];
      const after = current[i + 1];

      const targetX = prev.x * 0.25 + curr.x * 0.5 + after.x * 0.25;
      const targetY = prev.y * 0.25 + curr.y * 0.5 + after.y * 0.25;

      let nx = curr.x + (targetX - curr.x) * weight;
      let ny = curr.y + (targetY - curr.y) * weight;

      const orig = resampled[i];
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
