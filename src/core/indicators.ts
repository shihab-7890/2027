import type { Candle } from "./types";

export interface CandleGeometry {
  range: number;
  body: number;
  upperWick: number;
  lowerWick: number;
  bodyRatio: number;
  isBullish: boolean;
  isBearish: boolean;
}

export function getCandleGeometry(c: Candle): CandleGeometry {
  const range = Math.max(0, c.high - c.low);
  const body = Math.abs(c.close - c.open);
  const upperWick = Math.max(0, c.high - Math.max(c.open, c.close));
  const lowerWick = Math.max(0, Math.min(c.open, c.close) - c.low);
  const bodyRatio = range > 0 ? body / range : 0;
  return {
    range,
    body,
    upperWick,
    lowerWick,
    bodyRatio,
    isBullish: c.close > c.open,
    isBearish: c.close < c.open,
  };
}

/**
 * Deterministic Wilder ATR(period) series.
 * Ready only after (period + 1) closed candles (TR1..TR14 seeded; TR0 excluded).
 */
export function computeWilderAtrSeries(candles: readonly Candle[], period = 14): (number | null)[] {
  const n = candles.length;
  const out: (number | null)[] = new Array(n).fill(null);
  if (n <= period) return out;

  const trs: number[] = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const cur = candles[i];
    const prev = candles[i - 1];
    trs[i] = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
  }

  let sum = 0;
  for (let i = 1; i <= period; i++) sum += trs[i];
  let atr = sum / period;
  out[period] = atr;

  for (let i = period + 1; i < n; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
    out[i] = atr;
  }
  return out;
}

export function getLatestAtr(candles: readonly Candle[], period = 14): number | null {
  if (candles.length <= period) return null;
  const series = computeWilderAtrSeries(candles, period);
  return series[series.length - 1] ?? null;
}

/**
 * Computes current ATR(14) divided by its rolling SMA(baselinePeriod).
 * Values < 0.72 indicate dead chop; values > 2.85 indicate news panic.
 */
export function getAtrRatio(
  candles: readonly Candle[],
  atrPeriod = 14,
  baselinePeriod = 50
): { atr: number | null; ratio: number | null } {
  if (candles.length <= atrPeriod) return { atr: null, ratio: null };
  const series = computeWilderAtrSeries(candles, atrPeriod);
  const current = series[series.length - 1];
  if (current === null || current <= 0) return { atr: current, ratio: null };

  const validValues: number[] = [];
  for (let i = Math.max(0, series.length - baselinePeriod); i < series.length; i++) {
    const v = series[i];
    if (v !== null && v > 0) validValues.push(v);
  }
  if (validValues.length < 10) return { atr: current, ratio: 1.0 };

  const avg = validValues.reduce((acc, v) => acc + v, 0) / validValues.length;
  return { atr: current, ratio: avg > 0 ? current / avg : 1.0 };
}

export interface ConfirmedPivot {
  type: "HIGH" | "LOW";
  price: number;
  time: number;
  index: number;
}

/**
 * Causal 2-left / 2-right pivot detection.
 * A pivot at index `p` is only observable once candle `p + 2` has closed (zero lookahead).
 */
export function findConfirmedPivots(candles: readonly Candle[]): ConfirmedPivot[] {
  const pivots: ConfirmedPivot[] = [];
  if (candles.length < 5) return pivots;

  for (let p = 2; p <= candles.length - 3; p++) {
    const c = candles[p];
    const l2 = candles[p - 2];
    const l1 = candles[p - 1];
    const r1 = candles[p + 1];
    const r2 = candles[p + 2];

    const isPivotHigh =
      c.high >= l2.high &&
      c.high >= l1.high &&
      c.high > r1.high &&
      c.high > r2.high &&
      (c.high > l1.high || c.high > l2.high);

    const isPivotLow =
      c.low <= l2.low &&
      c.low <= l1.low &&
      c.low < r1.low &&
      c.low < r2.low &&
      (c.low < l1.low || c.low < l2.low);

    if (isPivotHigh) {
      pivots.push({ type: "HIGH", price: c.high, time: c.time, index: p });
    }
    if (isPivotLow) {
      pivots.push({ type: "LOW", price: c.low, time: c.time, index: p });
    }
  }
  return pivots;
}

/**
 * Collapses consecutive same-type raw pivots into strict alternating structural swings.
 * Same-type duplicates keep the more extreme price (ties keep the later pivot).
 */
export function extractAlternatingSwings(pivots: readonly ConfirmedPivot[]): ConfirmedPivot[] {
  const swings: ConfirmedPivot[] = [];
  for (const p of pivots) {
    const prev = swings[swings.length - 1];
    if (!prev || prev.type !== p.type) {
      swings.push(p);
    } else if (p.type === "HIGH" && p.price >= prev.price) {
      swings[swings.length - 1] = p;
    } else if (p.type === "LOW" && p.price <= prev.price) {
      swings[swings.length - 1] = p;
    }
  }
  return swings;
}

export function roundToTick(price: number, tickSize: number): number {
  const decimals = Math.max(0, Math.min(8, Math.ceil(-Math.log10(tickSize))));
  return Number((Math.round(price / tickSize) * tickSize).toFixed(decimals));
}
