import type { Candle, CostModel, Instrument } from "./types";

/**
 * Compute dynamic round-trip trading cost in price units per 1 unit of asset.
 * Supports both fixed-unit costs (XAUUSD) and percentage fees/slippage (BTCUSD) so
 * backtest stress multipliers scale every cost component accurately.
 */
export function estimateRoundTripCost(
  instrument: Instrument,
  entryPrice: number,
  costs: CostModel,
  liveSpread?: number,
  entryType: "MARKET" | "LIMIT" = "MARKET"
): {
  spread: number;
  roundTripCost: number;
  perSideSlippage: number;
  entryEmbeddedCost: number;
  remainingExitCost: number;
} {
  const spread = liveSpread !== undefined && liveSpread > 0 ? liveSpread : costs.spread;
  const halfSpread = spread / 2;

  if (
    instrument === "BTCUSD" ||
    costs.feePctPerSide !== undefined ||
    costs.makerFeePctPerSide !== undefined ||
    costs.slippagePctPerSide !== undefined
  ) {
    const takerFeePct = costs.feePctPerSide ?? 0.0006;
    const makerFeePct = costs.makerFeePctPerSide ?? Math.min(takerFeePct, 0.0002);
    const slipPct = costs.slippagePctPerSide ?? 0.0003;
    const perSideSlippage = entryPrice * slipPct;

    if (entryType === "LIMIT") {
      // Passive resting LIMIT entry: maker fee on entry (0 entry slip), taker fee + exit slip on exit
      const variableRoundTrip = entryPrice * (makerFeePct + takerFeePct + slipPct);
      const roundTripCost = spread + variableRoundTrip;
      const entryEmbeddedCost = halfSpread;
      const remainingExitCost = Math.max(0, roundTripCost - entryEmbeddedCost);
      return {
        spread,
        roundTripCost,
        perSideSlippage,
        entryEmbeddedCost,
        remainingExitCost,
      };
    }

    const variableRoundTrip = entryPrice * 2 * (takerFeePct + slipPct);
    const roundTripCost = spread + variableRoundTrip;
    const entryEmbeddedCost = halfSpread + perSideSlippage;
    const remainingExitCost = Math.max(0, roundTripCost - entryEmbeddedCost);
    return {
      spread,
      roundTripCost,
      perSideSlippage,
      entryEmbeddedCost,
      remainingExitCost,
    };
  }

  if (entryType === "LIMIT") {
    // FX/Metals passive LIMIT: half-spread on entry (0 entry slip), half-spread + round-trip comm + exit slip on exit
    const roundTripCost = spread + costs.commissionPerUnit + costs.slippagePerSide;
    const entryEmbeddedCost = halfSpread;
    const remainingExitCost = Math.max(0, roundTripCost - entryEmbeddedCost);
    return {
      spread,
      roundTripCost,
      perSideSlippage: costs.slippagePerSide,
      entryEmbeddedCost,
      remainingExitCost,
    };
  }

  const roundTripCost = spread + costs.commissionPerUnit + 2 * costs.slippagePerSide;
  const entryEmbeddedCost = halfSpread + costs.slippagePerSide;
  const remainingExitCost = Math.max(0, roundTripCost - entryEmbeddedCost);
  return {
    spread,
    roundTripCost,
    perSideSlippage: costs.slippagePerSide,
    entryEmbeddedCost,
    remainingExitCost,
  };
}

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

/**
 * Causal SMA-seeded Exponential Moving Average series over candle closes.
 * Returns null prior to index (period - 1).
 */
export function computeEmaSeries(candles: readonly Candle[], period = 20): (number | null)[] {
  const n = candles.length;
  const out: (number | null)[] = new Array(n).fill(null);
  if (period <= 0 || n < period) return out;

  let sum = 0;
  for (let i = 0; i < period; i++) sum += candles[i].close;
  let ema = sum / period;
  out[period - 1] = ema;

  const k = 2 / (period + 1);
  for (let i = period; i < n; i++) {
    ema = candles[i].close * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

export function getLatestEma(candles: readonly Candle[], period = 20): number | null {
  if (period <= 0 || candles.length < period) return null;
  const series = computeEmaSeries(candles, period);
  return series[series.length - 1] ?? null;
}

/**
 * Causal rolling Average Daily Range (ADR) across prior completed 1d candles only.
 * Never includes the unfinished live day. Requires >= 2 completed daily bars.
 */
export function computeRollingAdr(dailyCandles: readonly Candle[], period = 10): number | null {
  if (period <= 0 || dailyCandles.length < 2) return null;
  const start = Math.max(0, dailyCandles.length - period);
  let sum = 0;
  let count = 0;
  for (let i = start; i < dailyCandles.length; i++) {
    const r = dailyCandles[i].high - dailyCandles[i].low;
    if (Number.isFinite(r) && r > 0) {
      sum += r;
      count += 1;
    }
  }
  return count >= 2 ? sum / count : null;
}

export function roundToTick(price: number, tickSize: number): number {
  const decimals = Math.max(0, Math.min(8, Math.ceil(-Math.log10(tickSize))));
  return Number((Math.round(price / tickSize) * tickSize).toFixed(decimals));
}
