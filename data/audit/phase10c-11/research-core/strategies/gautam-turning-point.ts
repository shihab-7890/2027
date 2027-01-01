import { computeWilderAtrSeries, getCandleGeometry, getLatestEma } from "../indicators";
import { isXauMarketClosedUtc } from "../regime-gate";
import type { Candle, CostModel, Direction, Instrument } from "../types";
import {
  DAY_MS,
  FIFTEEN_MIN_MS,
  findFirstBarIdxAtOrAfter,
  getAtrAt,
  isInGautamSessionUtc,
  isUsMacro0830EtWindow,
  resampleClosedBars,
  simulateResearchTrade,
  type ResearchTrade,
} from "./sim-utils";

export interface GautamTurningPointConfig {
  id: string;
  instrument: Instrument;
  zonePct: number; // e.g., 0.005 (0.5%), 0.01 (1.0%), 0.03 (3.0%)
  exitMode: "FIXED_2_00" | "FIXED_3_00" | "FIXED_5_00";
  minStopPctOfPrice?: number;
  maxStopPctOfPrice?: number;
  usMacro0830Guard?: boolean;
  costs: CostModel;
  evalStartMs: number;
  evalEndMs: number;
}

/** ISO-like Monday 00:00 UTC week key for strictly prior completed week lookup */
function utcWeekStartMs(timeMs: number): number {
  const d = new Date(timeMs);
  const day = d.getUTCDay(); // 0=Sun..6=Sat
  const diffToMon = (day + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMon, 0, 0, 0);
}

/**
 * Pure causal Gautam Jha Turning Point (`Prior Completed Weekly High/Low Zone + 15m Biggest Candle + 9 EMA`).
 * Zero lookahead: strictly uses the previous completed week's high/low.
 */
export function runGautamTurningPointBacktest(
  bars1m: readonly Candle[],
  cfg: GautamTurningPointConfig
): ResearchTrade[] {
  const {
    id,
    instrument,
    zonePct,
    exitMode,
    minStopPctOfPrice = 0.0018,
    maxStopPctOfPrice = 0.008,
    usMacro0830Guard = false,
    costs,
    evalStartMs,
    evalEndMs,
  } = cfg;

  const bars15m = resampleClosedBars(bars1m, "15m");
  const atrSeries = computeWilderAtrSeries(bars15m, 14);

  // Build weekly high/low strictly indexed by weekStartMs
  const weekStats = new Map<number, { high: number; low: number }>();
  const orderedWeeks: number[] = [];
  for (let i = 0; i < bars15m.length; i++) {
    const b = bars15m[i];
    if (instrument === "XAUUSD" && isXauMarketClosedUtc(b.time, b)) continue;
    const wk = utcWeekStartMs(b.time);
    const cur = weekStats.get(wk);
    if (!cur) {
      weekStats.set(wk, { high: b.high, low: b.low });
      orderedWeeks.push(wk);
    } else {
      if (b.high > cur.high) cur.high = b.high;
      if (b.low < cur.low) cur.low = b.low;
    }
  }
  const priorWeekMap = new Map<number, { high: number; low: number }>();
  for (let i = 1; i < orderedWeeks.length; i++) {
    const prev = weekStats.get(orderedWeeks[i - 1]);
    if (prev) priorWeekMap.set(orderedWeeks[i], prev);
  }

  const trades: ResearchTrade[] = [];
  const usedDayDir = new Set<string>();
  let busyUntilMs = 0;

  for (let i = 15; i < bars15m.length; i++) {
    const bar = bars15m[i];
    const barCloseMs = bar.time + FIFTEEN_MIN_MS;
    if (barCloseMs > evalEndMs) break;
    if (barCloseMs < evalStartMs) continue;
    if (instrument === "XAUUSD" && isXauMarketClosedUtc(bar.time, bar)) continue;
    if (!isInGautamSessionUtc(bar.time)) continue;
    if (usMacro0830Guard && isUsMacro0830EtWindow(barCloseMs)) continue;
    if (barCloseMs <= busyUntilMs) continue;

    const wk = utcWeekStartMs(bar.time);
    const pw = priorWeekMap.get(wk);
    if (!pw) continue;

    const atr = getAtrAt(atrSeries, i);
    if (!atr) continue;

    const geom = getCandleGeometry(bar);
    if (geom.range < 1.3 * atr || geom.bodyRatio < 0.55) continue;

    // Largest range candle of the last 10 closed 15m bars
    let isLargest = true;
    for (let j = i - 9; j < i; j++) {
      if (bars15m[j].high - bars15m[j].low >= geom.range) {
        isLargest = false;
        break;
      }
    }
    if (!isLargest) continue;

    const ema9 = getLatestEma(bars15m.slice(Math.max(0, i - 40), i + 1), 9);
    if (ema9 === null) continue;

    const inLowZone = Math.abs(bar.low - pw.low) / pw.low <= zonePct || (bar.low <= pw.low && bar.close >= pw.low * (1 - zonePct));
    const inHighZone = Math.abs(bar.high - pw.high) / pw.high <= zonePct || (bar.high >= pw.high && bar.close <= pw.high * (1 + zonePct));

    let dir: Direction | null = null;
    let levelKind = "";
    let levelPrice = 0;

    if (inLowZone && geom.isBullish && bar.close > ema9) {
      dir = "LONG";
      levelKind = "WEEKLY_LOW";
      levelPrice = pw.low;
    } else if (inHighZone && geom.isBearish && bar.close < ema9) {
      dir = "SHORT";
      levelKind = "WEEKLY_HIGH";
      levelPrice = pw.high;
    }
    if (!dir) continue;

    const dayKey = new Date(bar.time).toISOString().slice(0, 10);
    const dedupKey = `${dayKey}:${dir}`;
    if (usedDayDir.has(dedupKey)) continue;

    const triggerPrice = dir === "LONG" ? bar.high : bar.low;
    const stopLoss = dir === "LONG" ? bar.low : bar.high;
    const fillStartIdx = findFirstBarIdxAtOrAfter(bars1m, barCloseMs);

    const trade = simulateResearchTrade({
      moduleId: id,
      instrument,
      bars1m,
      fillStartIdx,
      maxFillTimeMs: barCloseMs + 2 * FIFTEEN_MIN_MS,
      direction: dir,
      levelKind,
      levelPrice,
      signalTime: barCloseMs,
      entryMode: "STOP_BREAK",
      triggerPrice,
      stopLoss,
      costs,
      exitMode,
      minStopPctOfPrice,
      maxStopPctOfPrice,
    });

    if (trade) {
      usedDayDir.add(dedupKey);
      busyUntilMs = trade.exitTime;
      trades.push(trade);
    }
  }

  return trades;
}

export { DAY_MS };
