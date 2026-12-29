import { computeEmaSeries, computeWilderAtrSeries, getCandleGeometry } from "./indicators";
import { computeAdxSeries } from "./regime";
import {
  TF_MS,
  type Candle,
  type Direction,
  type HtfTideDirection,
  type HtfTideMode,
  type HtfTideSource,
  type PlaybookId,
  type SetupGrade,
} from "./types";

export const H4_MIN_COMPLETENESS = 0.8;
export const H4_PRIMARY_MIN_BARS = 55;
export const H4_FALLBACK_MIN_BARS = 23;

export interface HtfTideState {
  direction: HtfTideDirection;
  source: HtfTideSource;
  closedBarsUsed: number;
  close: number | null;
  ema20: number | null;
  ema50: number | null;
  atr14: number | null;
  adx14: number | null;
  plusDi: number | null;
  minusDi: number | null;
  ema20SlopeNorm: number | null;
  reason: string;
}

export interface HtfTideFilterResult {
  allowed: boolean;
  reason: string;
  reclaimExceptionUsed: boolean;
}

/**
 * Strictly causal 4H UTC bar aggregation from raw closed 1m candles.
 * - Includes only buckets where `bucketStart + 4h <= endCloseMs` (strictly closed).
 * - Preserves `completeness = count / 240` and excludes buckets with `completeness < minCompleteness`
 *   so gapped rollover/holiday bars never distort 4H EMA/ATR/ADX (zero price fabrication).
 */
export function buildClosedH4BarsFrom1m(
  candles1m: readonly Candle[],
  endCloseMs: number,
  minCompleteness = H4_MIN_COMPLETENESS
): Candle[] {
  const span = TF_MS["4h"];
  const expected = span / TF_MS["1m"]; // 240
  const buckets = new Map<
    number,
    {
      time: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
      count: number;
    }
  >();

  for (let i = 0; i < candles1m.length; i++) {
    const bar = candles1m[i];
    if (!bar || !Number.isFinite(bar.time)) continue;
    const barCloseMs = bar.time + TF_MS["1m"];
    if (barCloseMs > endCloseMs) break;
    const bucketStart = Math.floor(bar.time / span) * span;
    if (bucketStart + span > endCloseMs) continue;

    const existing = buckets.get(bucketStart);
    if (!existing) {
      buckets.set(bucketStart, {
        time: bucketStart,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: Number.isFinite(bar.volume) ? bar.volume : 0,
        count: 1,
      });
    } else {
      if (bar.high > existing.high) existing.high = bar.high;
      if (bar.low < existing.low) existing.low = bar.low;
      existing.close = bar.close;
      existing.volume += Number.isFinite(bar.volume) ? bar.volume : 0;
      existing.count += 1;
    }
  }

  const out: Candle[] = [];
  const sortedStarts = Array.from(buckets.keys()).sort((a, b) => a - b);
  for (const start of sortedStarts) {
    const b = buckets.get(start)!;
    const completeness = b.count / expected;
    if (completeness < minCompleteness) continue;
    out.push({
      time: b.time,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      volume: b.volume,
      hasGap: b.count < expected,
      completeness: Number(completeness.toFixed(4)),
    });
  }
  return out;
}

/**
 * Filters an existing array of closed 4H candles to those meeting `completeness >= minCompleteness`.
 * For bars produced by `MtfRingAggregator`, uses `bar.completeness` directly (never rejects valid
 * 239/240 weekday bars solely due to `missingFinalMinute`).
 */
export function filterCompleteH4Bars(
  h4Candles: readonly Candle[],
  minCompleteness = H4_MIN_COMPLETENESS,
  endCloseMs?: number
): Candle[] {
  const span = TF_MS["4h"];
  const out: Candle[] = [];
  for (let i = 0; i < h4Candles.length; i++) {
    const bar = h4Candles[i];
    if (!bar) continue;
    if (endCloseMs !== undefined && bar.time + span > endCloseMs) continue;
    const comp = bar.completeness ?? (bar.hasGap ? 0 : 1);
    if (comp < minCompleteness) continue;
    out.push(bar);
  }
  return out;
}

/**
 * Pure Wilder-smoothed 4H Macro Tide classifier.
 * Primary (>= 55 complete closed 4H bars): EMA(20), EMA(50), ATR(14), ADX(14) (+DI/-DI), normalized slope.
 * Fallback (< 55 complete closed 4H bars): deterministic FALLBACK_EMA20_24H using EMA(20) & 3-bar slope.
 */
export function computeHtfTideState(params: {
  h4Candles: readonly Candle[];
  minCompleteness?: number;
  endCloseMs?: number;
  adxMin?: number;
  slopeMin?: number;
  fallbackSlopeMin?: number;
}): HtfTideState {
  const minCompleteness = params.minCompleteness ?? H4_MIN_COMPLETENESS;
  const adxMin = params.adxMin ?? 18;
  const slopeMin = params.slopeMin ?? 0.05;
  const fallbackSlopeMin = params.fallbackSlopeMin ?? 0.08;

  const clean = filterCompleteH4Bars(params.h4Candles, minCompleteness, params.endCloseMs);
  const n = clean.length;

  if (n < H4_FALLBACK_MIN_BARS) {
    return {
      direction: "NEUTRAL_TIDE",
      source: "FALLBACK_EMA20_24H",
      closedBarsUsed: n,
      close: n > 0 ? clean[n - 1].close : null,
      ema20: null,
      ema50: null,
      atr14: null,
      adx14: null,
      plusDi: null,
      minusDi: null,
      ema20SlopeNorm: null,
      reason: `H4_FALLBACK_WARMUP (${n}/${H4_PRIMARY_MIN_BARS} complete 4H bars)`,
    };
  }

  const lastIdx = n - 1;
  const close = clean[lastIdx].close;
  const ema20Series = computeEmaSeries(clean, 20);
  const atr14Series = computeWilderAtrSeries(clean, 14);
  const ema20 = ema20Series[lastIdx];
  const ema20Prev3 = ema20Series[lastIdx - 3];
  const atr14 = atr14Series[lastIdx];
  const ema20SlopeNorm =
    ema20 !== null && ema20Prev3 !== null && atr14 !== null && atr14 > 0
      ? (ema20 - ema20Prev3) / atr14
      : null;

  if (n < H4_PRIMARY_MIN_BARS) {
    let direction: HtfTideDirection = "NEUTRAL_TIDE";
    let reason = `FALLBACK_EMA20_24H NEUTRAL (${n} bars, slope ${ema20SlopeNorm?.toFixed(3) ?? "n/a"})`;
    if (ema20 !== null && ema20SlopeNorm !== null) {
      if (close > ema20 && ema20SlopeNorm > fallbackSlopeMin) {
        direction = "BULL_TIDE";
        reason = `FALLBACK_EMA20_24H BULL (${n} bars, slope +${ema20SlopeNorm.toFixed(3)})`;
      } else if (close < ema20 && ema20SlopeNorm < -fallbackSlopeMin) {
        direction = "BEAR_TIDE";
        reason = `FALLBACK_EMA20_24H BEAR (${n} bars, slope ${ema20SlopeNorm.toFixed(3)})`;
      }
    }
    return {
      direction,
      source: "FALLBACK_EMA20_24H",
      closedBarsUsed: n,
      close,
      ema20: ema20 !== null ? Number(ema20.toFixed(4)) : null,
      ema50: null,
      atr14: atr14 !== null ? Number(atr14.toFixed(4)) : null,
      adx14: null,
      plusDi: null,
      minusDi: null,
      ema20SlopeNorm: ema20SlopeNorm !== null ? Number(ema20SlopeNorm.toFixed(4)) : null,
      reason,
    };
  }

  const ema50Series = computeEmaSeries(clean, 50);
  const adxSeries = computeAdxSeries(clean, 14);
  const ema50 = ema50Series[lastIdx];
  const adxPt = adxSeries[lastIdx];

  if (ema20 === null || ema50 === null || atr14 === null || atr14 <= 0 || adxPt === null || ema20SlopeNorm === null) {
    return {
      direction: "NEUTRAL_TIDE",
      source: "PRIMARY_4H_EMA50_ADX",
      closedBarsUsed: n,
      close,
      ema20: ema20 !== null ? Number(ema20.toFixed(4)) : null,
      ema50: ema50 !== null ? Number(ema50.toFixed(4)) : null,
      atr14: atr14 !== null ? Number(atr14.toFixed(4)) : null,
      adx14: adxPt?.adx ?? null,
      plusDi: adxPt?.plusDi ?? null,
      minusDi: adxPt?.minusDi ?? null,
      ema20SlopeNorm: ema20SlopeNorm !== null ? Number(ema20SlopeNorm.toFixed(4)) : null,
      reason: `PRIMARY_4H_WARMUP (${n} bars)`,
    };
  }

  const isBear =
    close < ema50 &&
    ema20 < ema50 &&
    ema20SlopeNorm < -slopeMin &&
    adxPt.minusDi > adxPt.plusDi &&
    adxPt.adx >= adxMin;

  const isBull =
    close > ema50 &&
    ema20 > ema50 &&
    ema20SlopeNorm > slopeMin &&
    adxPt.plusDi > adxPt.minusDi &&
    adxPt.adx >= adxMin;

  const direction: HtfTideDirection = isBear
    ? "BEAR_TIDE"
    : isBull
      ? "BULL_TIDE"
      : "NEUTRAL_TIDE";

  return {
    direction,
    source: "PRIMARY_4H_EMA50_ADX",
    closedBarsUsed: n,
    close,
    ema20: Number(ema20.toFixed(4)),
    ema50: Number(ema50.toFixed(4)),
    atr14: Number(atr14.toFixed(4)),
    adx14: adxPt.adx,
    plusDi: adxPt.plusDi,
    minusDi: adxPt.minusDi,
    ema20SlopeNorm: Number(ema20SlopeNorm.toFixed(4)),
    reason: `4H_${direction} (ADX ${adxPt.adx.toFixed(1)}, +DI ${adxPt.plusDi.toFixed(1)}/-DI ${adxPt.minusDi.toFixed(1)}, slope ${ema20SlopeNorm >= 0 ? "+" : ""}${ema20SlopeNorm.toFixed(3)})`,
  };
}

function has15mReclaimException(params: {
  direction: Direction;
  magnetKind: string;
  magnetPrice: number;
  setupGrade?: SetupGrade;
  m15Candles?: readonly Candle[];
}): boolean {
  if (params.setupGrade !== "A+") return false;
  const isMajorBoundary =
    params.direction === "LONG"
      ? params.magnetKind.includes("PDL") || params.magnetKind.includes("LONDON_LOW")
      : params.magnetKind.includes("PDH") || params.magnetKind.includes("LONDON_HIGH");
  if (!isMajorBoundary) return false;

  const m15 = params.m15Candles;
  if (!m15 || m15.length < 2) return false;
  const last = m15[m15.length - 1];
  const prev = m15[m15.length - 2];
  const geom = getCandleGeometry(last);
  if (geom.bodyRatio < 0.45) return false;

  if (params.direction === "LONG") {
    return geom.isBullish && (last.close > prev.high || last.close > params.magnetPrice);
  }
  return geom.isBearish && (last.close < prev.low || last.close < params.magnetPrice);
}

/**
 * Evaluates whether a candidate setup is permitted by the 4H Macro Tide filter.
 */
export function evaluateHtfTideFilter(params: {
  tide: HtfTideState;
  direction: Direction;
  playbookId: PlaybookId;
  magnetKind: string;
  magnetPrice: number;
  setupGrade?: SetupGrade;
  m15Candles?: readonly Candle[];
  htfTideMode?: HtfTideMode;
  blockTrendAgainst4HTide?: boolean;
}): HtfTideFilterResult {
  const mode: HtfTideMode = params.htfTideMode ?? "OFF";
  if (mode === "OFF" || params.tide.direction === "NEUTRAL_TIDE") {
    return { allowed: true, reason: "HTF_TIDE_ALLOW", reclaimExceptionUsed: false };
  }

  const isRange = params.playbookId === "RANGE_SWEEP_REVERSION";
  const isTrend =
    params.playbookId === "TREND_VALUE_PULLBACK" ||
    params.playbookId === "SESSION_BOS_CONTINUATION";

  const longAgainstBear = params.tide.direction === "BEAR_TIDE" && params.direction === "LONG";
  const shortAgainstBull =
    mode === "SYMMETRIC" && params.tide.direction === "BULL_TIDE" && params.direction === "SHORT";

  if (!longAgainstBear && !shortAgainstBull) {
    return { allowed: true, reason: "HTF_TIDE_ALIGNED", reclaimExceptionUsed: false };
  }

  if (isRange) {
    const canReclaim = has15mReclaimException({
      direction: params.direction,
      magnetKind: params.magnetKind,
      magnetPrice: params.magnetPrice,
      setupGrade: params.setupGrade,
      m15Candles: params.m15Candles,
    });
    if (canReclaim) {
      return {
        allowed: true,
        reason: `HTF_TIDE_RECLAIM_EXCEPTION (${params.magnetKind} A+ 15m reclaim)`,
        reclaimExceptionUsed: true,
      };
    }
    return {
      allowed: false,
      reason: `BLOCKED_BY_HTF_TIDE: ${params.direction} ${params.playbookId} (${params.magnetKind}) against ${params.tide.direction} [${params.tide.reason}]`,
      reclaimExceptionUsed: false,
    };
  }

  if (isTrend && params.blockTrendAgainst4HTide) {
    return {
      allowed: false,
      reason: `BLOCKED_BY_HTF_TIDE: ${params.direction} ${params.playbookId} against ${params.tide.direction} [${params.tide.reason}]`,
      reclaimExceptionUsed: false,
    };
  }

  return { allowed: true, reason: "HTF_TIDE_TREND_EXEMPT", reclaimExceptionUsed: false };
}
