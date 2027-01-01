/**
 * QUARANTINED RESEARCH-ONLY MODULE: StockGuru BB(20, 2.0) + RSI(14) Momentum Scalp.
 * Strictly isolated — ZERO imports from V4, C3b, or V5 ICT core playbooks.
 */
import { isXauMarketClosedUtc } from "../../regime-gate";
import type { Candle, CostModel, Direction, Instrument } from "../../types";
import {
  findFirstBarIdxAtOrAfter,
  getCausalH1Bias,
  isInGautamSessionUtc,
  resampleClosedBars,
  simulateResearchTrade,
  tfToMs,
  type ResearchTrade,
} from "../sim-utils";

export type StockGuruMode = "BAND_BREAK_MOMENTUM" | "BAND_RECLAIM_SNAPBACK";

export interface StockGuruConfig {
  id: string;
  instrument: Instrument;
  tf: "1m" | "5m";
  mode: StockGuruMode;
  exitMode: "FIXED_1_00" | "FIXED_1_25" | "FIXED_1_50";
  h1TrendFilter: boolean;
  minStopPctOfPrice?: number | null;
  costs: CostModel;
  evalStartMs: number;
  evalEndMs: number;
}

interface BbPoint {
  mid: number;
  upper: number;
  lower: number;
  width: number;
}

/** Local closed-bar Bollinger Bands(20, 2.0) — zero leakage to ICT core */
function computeBollingerSeries(
  bars: readonly Candle[],
  period = 20,
  stdMult = 2.0
): (BbPoint | null)[] {
  const out: (BbPoint | null)[] = new Array(bars.length).fill(null);
  if (bars.length < period) return out;
  for (let i = period - 1; i < bars.length; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += bars[j].close;
    const mid = sum / period;
    let sq = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const d = bars[j].close - mid;
      sq += d * d;
    }
    const std = Math.sqrt(sq / period);
    const upper = mid + stdMult * std;
    const lower = mid - stdMult * std;
    out[i] = { mid, upper, lower, width: upper - lower };
  }
  return out;
}

/** Local closed-bar Wilder RSI(14) — zero leakage to ICT core */
function computeWilderRsiSeries(bars: readonly Candle[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(bars.length).fill(null);
  if (bars.length <= period) return out;
  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const delta = bars[i].close - bars[i - 1].close;
    if (delta > 0) gainSum += delta;
    else lossSum += -delta;
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < bars.length; i++) {
    const delta = bars[i].close - bars[i - 1].close;
    const gain = delta > 0 ? delta : 0;
    const loss = delta < 0 ? -delta : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function runStockGuruBacktest(
  bars1m: readonly Candle[],
  cfg: StockGuruConfig
): ResearchTrade[] {
  const {
    id,
    instrument,
    tf,
    mode,
    exitMode,
    h1TrendFilter,
    minStopPctOfPrice = null,
    costs,
    evalStartMs,
    evalEndMs,
  } = cfg;

  const tfMs = tfToMs(tf);
  const barsTf = resampleClosedBars(bars1m, tf);
  const bars1h = resampleClosedBars(bars1m, "1h");
  const bb = computeBollingerSeries(barsTf, 20, 2.0);
  const rsi = computeWilderRsiSeries(barsTf, 14);

  const trades: ResearchTrade[] = [];
  let busyUntilMs = 0;

  for (let i = 22; i < barsTf.length; i++) {
    const bar = barsTf[i];
    const prev = barsTf[i - 1];
    const barCloseMs = bar.time + tfMs;
    if (barCloseMs > evalEndMs) break;
    if (barCloseMs < evalStartMs) continue;
    if (instrument === "XAUUSD" && isXauMarketClosedUtc(bar.time, bar)) continue;
    if (!isInGautamSessionUtc(bar.time)) continue;
    if (barCloseMs <= busyUntilMs) continue;

    const bbNow = bb[i];
    const bbPrev = bb[i - 1];
    const rsiNow = rsi[i];
    const rsiPrev = rsi[i - 1];
    if (!bbNow || !bbPrev || rsiNow === null || rsiPrev === null) continue;

    let dir: Direction | null = null;
    if (mode === "BAND_BREAK_MOMENTUM") {
      const expanding = bbNow.width > bbPrev.width;
      if (
        expanding &&
        bar.close > bbNow.upper &&
        prev.close <= bbPrev.upper &&
        rsiNow >= 55 &&
        rsiNow <= 75
      ) {
        dir = "LONG";
      } else if (
        expanding &&
        bar.close < bbNow.lower &&
        prev.close >= bbPrev.lower &&
        rsiNow >= 25 &&
        rsiNow <= 45
      ) {
        dir = "SHORT";
      }
    } else {
      // BAND_RECLAIM_SNAPBACK
      if (
        prev.low < bbPrev.lower &&
        rsiPrev < 30 &&
        bar.close > bbNow.lower &&
        bar.close > bar.open
      ) {
        dir = "LONG";
      } else if (
        prev.high > bbPrev.upper &&
        rsiPrev > 70 &&
        bar.close < bbNow.upper &&
        bar.close < bar.open
      ) {
        dir = "SHORT";
      }
    }
    if (!dir) continue;

    if (h1TrendFilter) {
      const bias = getCausalH1Bias(bars1h, barCloseMs);
      if ((dir === "LONG" && bias !== "BULL") || (dir === "SHORT" && bias !== "BEAR")) {
        continue;
      }
    }

    const recentLow = Math.min(barsTf[i].low, barsTf[i - 1].low, barsTf[i - 2].low);
    const recentHigh = Math.max(barsTf[i].high, barsTf[i - 1].high, barsTf[i - 2].high);
    const stopLoss = dir === "LONG" ? recentLow : recentHigh;
    const fillStartIdx = findFirstBarIdxAtOrAfter(bars1m, barCloseMs);

    const trade = simulateResearchTrade({
      moduleId: id,
      instrument,
      bars1m,
      fillStartIdx,
      maxFillTimeMs: barCloseMs + tfMs,
      direction: dir,
      levelKind: mode === "BAND_BREAK_MOMENTUM" ? "BB_BREAK" : "BB_RECLAIM",
      levelPrice: dir === "LONG" ? bbNow.upper : bbNow.lower,
      signalTime: barCloseMs,
      entryMode: "MARKET_NEXT_OPEN",
      triggerPrice: bar.close,
      stopLoss,
      costs,
      exitMode,
      minStopPctOfPrice,
      maxStopPctOfPrice: 0.012,
    });

    if (trade) {
      busyUntilMs = trade.exitTime;
      trades.push(trade);
    }
  }

  return trades;
}
