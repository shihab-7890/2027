import type { Candle } from "./types";

/**
 * Pure Causal Wilder RSI(period) series.
 * Returns null prior to index `period`.
 */
export function computeRsiSeries(
  candles: readonly Candle[],
  period = 14
): (number | null)[] {
  const n = candles.length;
  const out: (number | null)[] = new Array(n).fill(null);
  if (period < 2 || n <= period) return out;

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = candles[i].close - candles[i - 1].close;
    if (diff >= 0) gainSum += diff;
    else lossSum += -diff;
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;

  const calcRsi = (g: number, l: number): number => {
    if (l === 0 && g === 0) return 50;
    if (l === 0) return 100;
    const rs = g / l;
    return Number((100 - 100 / (1 + rs)).toFixed(2));
  };

  out[period] = calcRsi(avgGain, avgLoss);

  for (let i = period + 1; i < n; i++) {
    const diff = candles[i].close - candles[i - 1].close;
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = calcRsi(avgGain, avgLoss);
  }

  return out;
}

export interface RsiDivergenceResult {
  rsi14: number | null;
  bullishDiv: boolean;
  bearishDiv: boolean;
  signal: "BULLISH" | "BEARISH" | null;
  detail: string;
}

/**
 * Pure Strictly-Causal RSI(14) Regular Divergence Detector.
 * Uses rightBars = 2 closed bars after each pivot, so pivot at index `p`
 * is ONLY observable once `p + rightBars <= candles.length - 1` (zero lookahead).
 * Intended strictly as a conviction bonus (+6 pts) on sweep/reversion setups.
 */
export function detectCausalRsiDivergence(
  candles: readonly Candle[],
  lookbackBars = 40,
  rightBars = 2,
  leftBars = 2
): RsiDivergenceResult {
  const n = candles.length;
  if (n < 20 + rightBars + leftBars) {
    return {
      rsi14: null,
      bullishDiv: false,
      bearishDiv: false,
      signal: null,
      detail: "Warming up RSI",
    };
  }

  const rsiSeries = computeRsiSeries(candles, 14);
  const currentRsi = rsiSeries[n - 1] ?? null;
  if (currentRsi === null) {
    return {
      rsi14: null,
      bullishDiv: false,
      bearishDiv: false,
      signal: null,
      detail: "Warming up RSI",
    };
  }

  const maxPivotIdx = n - 1 - rightBars;
  const minPivotIdx = Math.max(leftBars + 14, n - lookbackBars);

  const lowPivots: { idx: number; price: number; rsi: number }[] = [];
  const highPivots: { idx: number; price: number; rsi: number }[] = [];

  for (let p = minPivotIdx; p <= maxPivotIdx; p++) {
    const pRsi = rsiSeries[p];
    if (pRsi === null) continue;
    const c = candles[p];

    let isLow = true;
    let isHigh = true;
    for (let k = p - leftBars; k <= p + rightBars; k++) {
      if (k === p) continue;
      if (candles[k].low < c.low) isLow = false;
      if (candles[k].high > c.high) isHigh = false;
    }

    if (isLow) lowPivots.push({ idx: p, price: c.low, rsi: pRsi });
    if (isHigh) highPivots.push({ idx: p, price: c.high, rsi: pRsi });
  }

  let bullishDiv = false;
  if (lowPivots.length >= 2) {
    const prevLow = lowPivots[lowPivots.length - 2];
    const recentLow = lowPivots[lowPivots.length - 1];
    const curLowBar = candles[n - 1];
    // Regular bullish divergence: lower price low (or fresh sweep) with higher RSI low
    if (
      recentLow.price < prevLow.price &&
      recentLow.rsi > prevLow.rsi + 2.0 &&
      recentLow.rsi <= 45 &&
      curLowBar.close >= recentLow.price
    ) {
      bullishDiv = true;
    }
  } else if (lowPivots.length === 1) {
    const priorLow = lowPivots[0];
    const c = candles[n - 1];
    const prev = candles[n - 2];
    const sweptLow = Math.min(c.low, prev.low);
    if (
      sweptLow < priorLow.price &&
      currentRsi > priorLow.rsi + 2.0 &&
      priorLow.rsi <= 40 &&
      c.close > priorLow.price
    ) {
      bullishDiv = true;
    }
  }

  let bearishDiv = false;
  if (highPivots.length >= 2) {
    const prevHigh = highPivots[highPivots.length - 2];
    const recentHigh = highPivots[highPivots.length - 1];
    const curHighBar = candles[n - 1];
    if (
      recentHigh.price > prevHigh.price &&
      recentHigh.rsi < prevHigh.rsi - 2.0 &&
      recentHigh.rsi >= 55 &&
      curHighBar.close <= recentHigh.price
    ) {
      bearishDiv = true;
    }
  } else if (highPivots.length === 1) {
    const priorHigh = highPivots[0];
    const c = candles[n - 1];
    const prev = candles[n - 2];
    const sweptHigh = Math.max(c.high, prev.high);
    if (
      sweptHigh > priorHigh.price &&
      currentRsi < priorHigh.rsi - 2.0 &&
      priorHigh.rsi >= 60 &&
      c.close < priorHigh.price
    ) {
      bearishDiv = true;
    }
  }

  const signal: "BULLISH" | "BEARISH" | null = bullishDiv
    ? "BULLISH"
    : bearishDiv
      ? "BEARISH"
      : null;

  return {
    rsi14: currentRsi,
    bullishDiv,
    bearishDiv,
    signal,
    detail: signal
      ? `Causal RSI(14) ${signal} divergence (RSI ${currentRsi.toFixed(1)})`
      : `RSI(14) ${currentRsi.toFixed(1)} (no divergence)`,
  };
}
