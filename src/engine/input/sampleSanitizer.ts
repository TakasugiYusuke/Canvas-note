import type { StrokePoint } from '../../types/note';
import type { Point2D } from '../camera';

/** coalesced バッチ内で逆行/スパイクと判定する最小変位（画面 px） */
export const COALESCED_SPIKE_MIN_DIST_PX = 4.0;
/** Apple Pencil 240Hz 相当の名目ステップ（ms） */
export const NOMINAL_PEN_STEP_MS = 1000 / 240;

export interface RawPointerSampleLike {
  clientX: number;
  clientY: number;
  timeStamp: number;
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

export interface BuildMonotonicStrokePointsResult {
  points: StrokePoint[];
  lastSampleTime: number;
}

/**
 * coalescedサンプル群を単調増加タイムスタンプの StrokePoint 列へ変換する。
 * 同一タイムスタンプのバッチは前フレーム〜現フレーム間で均等配分し、
 * それでも進まない場合は名目ステップで刻む。
 */
export function buildMonotonicStrokePoints(
  mainEvent: RawPointerSampleLike,
  events: readonly PointerEvent[],
  prevSampleTime: number,
  toStrokePoint: (ev: PointerEvent, timestamp: number) => StrokePoint,
  onAccepted?: (ev: PointerEvent) => void,
): BuildMonotonicStrokePointsResult {
  const count = events.length;
  const frameEndTs = mainEvent.timeStamp > 0 ? mainEvent.timeStamp : performance.now();
  const prevTs = prevSampleTime > 0 ? prevSampleTime : frameEndTs - NOMINAL_PEN_STEP_MS;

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
      // ただし配分結果が前サンプル以下になる場合は単調性を優先して名目ステップで刻む
      const distributed = prevTs + ((frameEndTs - prevTs) * (i + 1)) / count;
      ts = distributed > runningTs ? distributed : runningTs + NOMINAL_PEN_STEP_MS;
    } else {
      ts = runningTs + NOMINAL_PEN_STEP_MS;
    }
    runningTs = ts;
    onAccepted?.(ev);
    points[i] = toStrokePoint(ev, ts);
  }

  return { points, lastSampleTime: runningTs };
}
