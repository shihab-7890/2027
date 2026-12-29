import { computeWilderAtrSeries, estimateRoundTripCost, getLatestEma, roundToTick } from "../indicators";
import { isXauMarketClosedUtc } from "../regime-gate";
import {
  checkForcedFlatExit,
  computeMaxDrawdownR,
  computeMedian,
  computeWilson95,
  countMissingEligibleBetween,
} from "../sim-helpers";
import type { Candle, CostModel, Direction, Instrument } from "../types";

export const ONE_MIN_MS = 60_000;
export const FIVE_MIN_MS = 300_000;
export const FIFTEEN_MIN_MS = 900_000;
export const ONE_HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export type ResearchTf = "1m" | "5m" | "15m" | "1h";

export function tfToMs(tf: ResearchTf): number {
  switch (tf) {
    case "1m":
      return ONE_MIN_MS;
    case "5m":
      return FIVE_MIN_MS;
    case "15m":
      return FIFTEEN_MIN_MS;
    case "1h":
      return ONE_HOUR_MS;
  }
}

/** Exact UTC bucket key YYYY-MM-DD */
export function utcDayKey(timeMs: number): string {
  return new Date(timeMs).toISOString().slice(0, 10);
}

/** Month bucket key YYYY-MM */
export function utcMonthKey(timeMs: number): string {
  return new Date(timeMs).toISOString().slice(0, 7);
}

/**
 * Checks whether a UTC timestamp falls inside the US Eastern 08:25–08:45 ET
 * macro-release window (handles US DST: 2nd Sunday of March to 1st Sunday of November).
 */
export function isUsMacro0830EtWindow(timeMs: number): boolean {
  const d = new Date(timeMs);
  const year = d.getUTCFullYear();
  const dstStart = nthWeekdayOfMonthUtc(year, 2, 0, 2, 7); // 2nd Sunday Mar, 07:00 UTC (02:00 EST)
  const dstEnd = nthWeekdayOfMonthUtc(year, 10, 0, 1, 6); // 1st Sunday Nov, 06:00 UTC (02:00 EDT)
  const isEdt = timeMs >= dstStart && timeMs < dstEnd;
  const offsetHours = isEdt ? -4 : -5;
  const etMs = timeMs + offsetHours * ONE_HOUR_MS;
  const et = new Date(etMs);
  const mins = et.getUTCHours() * 60 + et.getUTCMinutes();
  return mins >= 8 * 60 + 25 && mins <= 8 * 60 + 45;
}

function nthWeekdayOfMonthUtc(
  year: number,
  monthZeroBased: number,
  weekday: number,
  n: number,
  hourUtc: number
): number {
  const first = new Date(Date.UTC(year, monthZeroBased, 1, hourUtc, 0, 0));
  const diff = (weekday - first.getUTCDay() + 7) % 7;
  return first.getTime() + (diff + (n - 1) * 7) * DAY_MS;
}

/**
 * Gautam Jha session window: 12:30–21:30 IST === 07:00–16:00 UTC.
 */
export function isInGautamSessionUtc(timeMs: number): boolean {
  const d = new Date(timeMs);
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  return mins >= 7 * 60 && mins < 16 * 60;
}

/**
 * Strictly causal resampler from sorted closed 1m candles into `tf` candles.
 * Each output bar's `time` is the bucket open time; `closeTime` is `bucketStart + tfMs`.
 */
export function resampleClosedBars(bars1m: readonly Candle[], tf: ResearchTf): Candle[] {
  if (tf === "1m") return bars1m.slice();
  const span = tfToMs(tf);
  const out: Candle[] = [];
  let cur: Candle | null = null;
  let curBucket = -1;

  for (let i = 0; i < bars1m.length; i++) {
    const b = bars1m[i];
    const bucket = Math.floor(b.time / span) * span;
    if (bucket !== curBucket) {
      if (cur) out.push(cur);
      curBucket = bucket;
      cur = {
        time: bucket,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: Number.isFinite(b.volume) ? b.volume : 0,
      };
    } else if (cur) {
      if (b.high > cur.high) cur.high = b.high;
      if (b.low < cur.low) cur.low = b.low;
      cur.close = b.close;
      cur.volume += Number.isFinite(b.volume) ? b.volume : 0;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Returns causal closed-bar 1H EMA20 vs EMA50 bias at `asOfMs` (strictly bars with
 * `bar.time + 1h <= asOfMs`).
 */
export function getCausalH1Bias(
  bars1h: readonly Candle[],
  asOfMs: number
): "BULL" | "BEAR" | "NEUTRAL" {
  // Binary search last closed 1h bar
  let lo = 0;
  let hi = bars1h.length - 1;
  let lastIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars1h[mid].time + ONE_HOUR_MS <= asOfMs) {
      lastIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (lastIdx < 50) return "NEUTRAL";
  const slice = bars1h.slice(Math.max(0, lastIdx - 120), lastIdx + 1);
  const ema20 = getLatestEma(slice, 20);
  const ema50 = getLatestEma(slice, 50);
  if (ema20 === null || ema50 === null) return "NEUTRAL";
  if (ema20 > ema50) return "BULL";
  if (ema20 < ema50) return "BEAR";
  return "NEUTRAL";
}

/**
 * Precomputed confirmed swing pivots (strictly causal: pivot at index `p` with `left=2, right=2`
 * is confirmed only when bar `p + 2` has closed, i.e., `confirmedAt = bars[p + 2].time + tfMs`).
 */
export interface ConfirmedPivot {
  price: number;
  side: "HIGH" | "LOW";
  pivotTime: number;
  confirmedAtMs: number;
}

export function buildConfirmedPivots(
  bars: readonly Candle[],
  tfMs: number,
  left = 2,
  right = 2
): ConfirmedPivot[] {
  const out: ConfirmedPivot[] = [];
  for (let i = left; i < bars.length - right; i++) {
    const c = bars[i];
    let isHigh = true;
    let isLow = true;
    for (let j = i - left; j <= i + right; j++) {
      if (j === i) continue;
      if (bars[j].high >= c.high) isHigh = false;
      if (bars[j].low <= c.low) isLow = false;
    }
    const confirmedAtMs = bars[i + right].time + tfMs;
    if (isHigh) out.push({ price: c.high, side: "HIGH", pivotTime: c.time, confirmedAtMs });
    if (isLow) out.push({ price: c.low, side: "LOW", pivotTime: c.time, confirmedAtMs });
  }
  return out;
}

/** Binary-search first index in sorted 1m bars with `bar.time >= targetMs`. */
export function findFirstBarIdxAtOrAfter(bars1m: readonly Candle[], targetMs: number): number {
  let lo = 0;
  let hi = bars1m.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars1m[mid].time < targetMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export interface ResearchTrade {
  moduleId: string;
  direction: Direction;
  levelKind: string;
  levelPrice: number;
  signalTime: number;
  fillTime: number;
  exitTime: number;
  entryPrice: number;
  initialStop: number;
  targetPrice: number | null;
  exitPrice: number;
  stopUsd: number;
  stopPct: number;
  roundTripCostUsd: number;
  costR: number;
  plannedRiskPerUnit: number;
  netR: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  exitReason: string;
  mfeR: number;
  maeR: number;
  holdMinutes: number;
  crossedOutage: boolean;
  monthId: string;
}

export interface ResearchTradeSummary {
  trades: number;
  wins: number;
  losses: number;
  breakevens: number;
  winRatePct: number;
  wilsonLow: number;
  wilsonHigh: number;
  netR: number;
  expR: number;
  pf: number;
  maxDdR: number;
  posMonths: number;
  monthCount: number;
  medianStopUsd: number;
  medianStopPct: number;
  medianCostR: number;
  tradesPerDay: number;
  monthNetR: Record<string, number>;
}

export function summarizeResearchTrades(
  trades: readonly ResearchTrade[],
  monthIds: readonly string[],
  tradingDaysCount: number
): ResearchTradeSummary {
  const monthNetR: Record<string, number> = {};
  for (const m of monthIds) monthNetR[m] = 0;
  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let netR = 0;
  const netRs: number[] = [];
  const stopsUsd: number[] = [];
  const stopsPct: number[] = [];
  const costRs: number[] = [];

  for (const t of trades) {
    netR += t.netR;
    netRs.push(t.netR);
    stopsUsd.push(t.stopUsd);
    stopsPct.push(t.stopPct);
    costRs.push(t.costR);
    if (monthNetR[t.monthId] !== undefined) monthNetR[t.monthId] += t.netR;
    if (t.outcome === "WIN") {
      wins += 1;
      grossProfit += t.netR;
    } else if (t.outcome === "LOSS") {
      losses += 1;
      grossLoss += Math.abs(t.netR);
    } else {
      breakevens += 1;
    }
  }

  for (const m of monthIds) monthNetR[m] = Number(monthNetR[m].toFixed(2));
  const n = trades.length;
  const { lowPct, highPct } = computeWilson95(wins, n);
  const pf = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 99.99 : 0;
  const posMonths = monthIds.filter((m) => (monthNetR[m] ?? 0) > 0).length;

  return {
    trades: n,
    wins,
    losses,
    breakevens,
    winRatePct: n > 0 ? Number(((wins / n) * 100).toFixed(1)) : 0,
    wilsonLow: lowPct,
    wilsonHigh: highPct,
    netR: Number(netR.toFixed(2)),
    expR: n > 0 ? Number((netR / n).toFixed(3)) : 0,
    pf: Number(pf.toFixed(2)),
    maxDdR: Number(computeMaxDrawdownR(netRs).toFixed(2)),
    posMonths,
    monthCount: monthIds.length,
    medianStopUsd: Number(computeMedian(stopsUsd).toFixed(2)),
    medianStopPct: Number(computeMedian(stopsPct).toFixed(5)),
    medianCostR: Number(computeMedian(costRs).toFixed(3)),
    tradesPerDay: tradingDaysCount > 0 ? Number((n / tradingDaysCount).toFixed(2)) : 0,
    monthNetR,
  };
}

export interface SimulateResearchTradeParams {
  moduleId: string;
  instrument: Instrument;
  bars1m: readonly Candle[];
  fillStartIdx: number;
  maxFillTimeMs: number;
  direction: Direction;
  levelKind: string;
  levelPrice: number;
  signalTime: number;
  entryMode: "STOP_BREAK" | "MARKET_NEXT_OPEN";
  triggerPrice: number;
  stopLoss: number;
  costs: CostModel;
  exitMode:
    | "FIXED_1_00"
    | "FIXED_1_25"
    | "FIXED_1_50"
    | "FIXED_2_00"
    | "FIXED_3_00"
    | "FIXED_5_00"
    | "OPPOSITE_LEVEL"
    | "SPLIT_50_25_25_TRAIL"
    | "SPLIT_50_TP1_SWING_BE_TP2";
  oppositeTargetPrice?: number | null;
  swingTp1Price?: number | null;
  swingTp2Price?: number | null;
  confirmedPivots?: readonly ConfirmedPivot[];
  trailBuffer?: number;
  minStopPctOfPrice?: number | null;
  maxStopPctOfPrice?: number | null;
  rolloverFlatHourUtc?: number;
  rolloverFlatMinUtc?: number;
  weekendFlatHourUtc?: number;
  weekendFlatMinUtc?: number;
}

/**
 * Strict causal 1m trade executor:
 * - Zero same-bar fill + TP fantasy (fill happens at open/stop-break, SL checked on fill bar, TP starts next bar)
 * - Adverse open gap-through-SL always fills at bar.open
 * - Same-bar SL+TP always resolves SL FIRST
 * - SPLIT_50_25_25_TRAIL moves SL to BE+0.05R STRICTLY on next bar after TP1, then trails confirmed pivots after TP2
 * - Hard ROLLOVER_FLAT (20:30Z) and WEEKEND_FLAT (Fri 19:30Z)
 */
export function simulateResearchTrade(params: SimulateResearchTradeParams): ResearchTrade | null {
  const {
    moduleId,
    instrument,
    bars1m,
    fillStartIdx,
    maxFillTimeMs,
    direction,
    levelKind,
    levelPrice,
    signalTime,
    entryMode,
    triggerPrice,
    stopLoss: rawStop,
    costs,
    exitMode,
    oppositeTargetPrice,
    swingTp1Price,
    swingTp2Price,
    confirmedPivots,
    trailBuffer = 0,
    minStopPctOfPrice = null,
    maxStopPctOfPrice = null,
    rolloverFlatHourUtc = 20,
    rolloverFlatMinUtc = 30,
    weekendFlatHourUtc = 19,
    weekendFlatMinUtc = 30,
  } = params;

  const isLong = direction === "LONG";
  const tick = costs.tickSize;
  const stopLoss = roundToTick(rawStop, tick);

  // 1. Causal fill detection on 1m bars
  let fillIdx = -1;
  let rawFillPx = 0;
  for (let i = fillStartIdx; i < bars1m.length; i++) {
    const b = bars1m[i];
    if (b.time > maxFillTimeMs) return null;
    if (instrument === "XAUUSD" && isXauMarketClosedUtc(b.time, b)) continue;
    // Never fill during forced-flat window
    if (
      checkForcedFlatExit(instrument, b.time, {
        dailyRolloverFlatUtcHour: rolloverFlatHourUtc,
        dailyRolloverFlatUtcMinute: rolloverFlatMinUtc,
        fridayWeekendFlatUtcHour: weekendFlatHourUtc,
        fridayWeekendFlatUtcMinute: weekendFlatMinUtc,
      })
    ) {
      return null;
    }

    if (entryMode === "MARKET_NEXT_OPEN") {
      fillIdx = i;
      rawFillPx = b.open;
      break;
    }
    // STOP_BREAK: LONG fills at max(bar.open, triggerPrice) if bar.high >= triggerPrice
    if (isLong) {
      if (b.high >= triggerPrice) {
        fillIdx = i;
        rawFillPx = Math.max(b.open, triggerPrice);
        break;
      }
    } else {
      if (b.low <= triggerPrice) {
        fillIdx = i;
        rawFillPx = Math.min(b.open, triggerPrice);
        break;
      }
    }
  }
  if (fillIdx < 0) return null;

  const costInfo = estimateRoundTripCost(instrument, rawFillPx, costs, undefined, "MARKET");
  const entryPrice = isLong
    ? rawFillPx + costInfo.entryEmbeddedCost
    : rawFillPx - costInfo.entryEmbeddedCost;
  const rawRisk = isLong ? entryPrice - stopLoss : stopLoss - entryPrice;
  if (!(rawRisk > 0)) return null;

  const stopPct = rawRisk / entryPrice;
  if (minStopPctOfPrice !== null && stopPct < minStopPctOfPrice) return null;
  if (maxStopPctOfPrice !== null && stopPct > maxStopPctOfPrice) return null;

  const plannedRiskPerUnit = rawRisk + costInfo.remainingExitCost;
  const costR = costInfo.roundTripCost / plannedRiskPerUnit;

  // Target helper: net R anchored to fill price so TP reflects true net payoff after remaining exit cost
  const pxForNetR = (r: number): number => {
    const dist = r * plannedRiskPerUnit + costInfo.remainingExitCost;
    return roundToTick(isLong ? entryPrice + dist : entryPrice - dist, tick);
  };

  let fixedTp: number | null = null;
  let tp1Px: number | null = null;
  let tp2Px: number | null = null;
  let tp1Frac = 0;
  let tp2Frac = 0;
  let runnerFrac = 1;
  let isTrailingRunner = false;
  let beOffsetR = 0.05;

  if (exitMode === "FIXED_1_00") fixedTp = pxForNetR(1.0);
  else if (exitMode === "FIXED_1_25") fixedTp = pxForNetR(1.25);
  else if (exitMode === "FIXED_1_50") fixedTp = pxForNetR(1.5);
  else if (exitMode === "FIXED_2_00") fixedTp = pxForNetR(2.0);
  else if (exitMode === "FIXED_3_00") fixedTp = pxForNetR(3.0);
  else if (exitMode === "FIXED_5_00") fixedTp = pxForNetR(5.0);
  else if (exitMode === "OPPOSITE_LEVEL") {
    if (
      oppositeTargetPrice === null ||
      oppositeTargetPrice === undefined ||
      !Number.isFinite(oppositeTargetPrice)
    ) {
      return null;
    }
    const rew = isLong ? oppositeTargetPrice - entryPrice : entryPrice - oppositeTargetPrice;
    const netRr = (rew - costInfo.remainingExitCost) / plannedRiskPerUnit;
    if (netRr < 1.25) return null;
    fixedTp = roundToTick(oppositeTargetPrice, tick);
  } else if (exitMode === "SPLIT_50_25_25_TRAIL") {
    tp1Px = pxForNetR(1.25);
    tp2Px = pxForNetR(2.0);
    tp1Frac = 0.5;
    tp2Frac = 0.25;
    runnerFrac = 0.25;
    isTrailingRunner = true;
    beOffsetR = 0.05;
  } else if (exitMode === "SPLIT_50_TP1_SWING_BE_TP2") {
    const defaultTp1 = pxForNetR(0.95);
    const defaultTp2 = pxForNetR(2.0);
    if (swingTp1Price !== null && swingTp1Price !== undefined) {
      const rew1 = isLong ? swingTp1Price - entryPrice : entryPrice - swingTp1Price;
      const r1 = (rew1 - costInfo.remainingExitCost) / plannedRiskPerUnit;
      tp1Px = r1 >= 0.9 ? roundToTick(swingTp1Price, tick) : defaultTp1;
    } else {
      tp1Px = defaultTp1;
    }
    if (swingTp2Price !== null && swingTp2Price !== undefined) {
      const rew2 = isLong ? swingTp2Price - entryPrice : entryPrice - swingTp2Price;
      const r2 = (rew2 - costInfo.remainingExitCost) / plannedRiskPerUnit;
      tp2Px = r2 >= 1.5 ? roundToTick(swingTp2Price, tick) : defaultTp2;
    } else {
      tp2Px = defaultTp2;
    }
    tp1Frac = 0.5;
    tp2Frac = 0.5;
    runnerFrac = 0;
    beOffsetR = 0.0;
  }

  let curStop = stopLoss;
  let remainingFrac = 1.0;
  let realizedR = 0;
  let tp1Hit = false;
  let tp2Hit = false;
  let pendingBeMove = false;
  let mfeR = 0;
  let maeR = 0;
  let crossedOutage = false;
  let lastSeenTime = bars1m[fillIdx].time;
  const fillTime = bars1m[fillIdx].time;

  const legNetR = (exitPx: number): number => {
    const move = isLong ? exitPx - entryPrice : entryPrice - exitPx;
    return (move - costInfo.remainingExitCost) / plannedRiskPerUnit;
  };

  let pivotCursor = 0;
  if (confirmedPivots && confirmedPivots.length > 0) {
    while (
      pivotCursor < confirmedPivots.length &&
      confirmedPivots[pivotCursor].confirmedAtMs < fillTime
    ) {
      pivotCursor += 1;
    }
  }

  const finalize = (
    exitTime: number,
    exitPrice: number,
    exitReason: string,
    finalNetR: number
  ): ResearchTrade => {
    const outcome: "WIN" | "LOSS" | "BREAKEVEN" =
      finalNetR > 0.03 ? "WIN" : finalNetR < -0.03 ? "LOSS" : "BREAKEVEN";
    return {
      moduleId,
      direction,
      levelKind,
      levelPrice,
      signalTime,
      fillTime,
      exitTime,
      entryPrice: Number(entryPrice.toFixed(3)),
      initialStop: stopLoss,
      targetPrice: fixedTp ?? tp2Px ?? tp1Px,
      exitPrice: Number(exitPrice.toFixed(3)),
      stopUsd: Number(rawRisk.toFixed(3)),
      stopPct: Number(stopPct.toFixed(6)),
      roundTripCostUsd: Number(costInfo.roundTripCost.toFixed(3)),
      costR: Number(costR.toFixed(4)),
      plannedRiskPerUnit: Number(plannedRiskPerUnit.toFixed(3)),
      netR: Number(finalNetR.toFixed(4)),
      outcome,
      exitReason,
      mfeR: Number(mfeR.toFixed(3)),
      maeR: Number(maeR.toFixed(3)),
      holdMinutes: Math.max(0, Math.round((exitTime - fillTime) / ONE_MIN_MS)),
      crossedOutage,
      monthId: utcMonthKey(signalTime),
    };
  };

  // 2. Forward 1m bar simulation
  for (let i = fillIdx; i < bars1m.length; i++) {
    const bar = bars1m[i];
    if (instrument === "XAUUSD" && isXauMarketClosedUtc(bar.time, bar)) continue;

    if (i > fillIdx) {
      const gap = countMissingEligibleBetween(instrument, lastSeenTime, bar.time);
      if (gap > 60) crossedOutage = true;
    }
    lastSeenTime = bar.time;

    // Activate pending BE move strictly at START of next bar after TP1
    if (pendingBeMove) {
      const beDist = beOffsetR * plannedRiskPerUnit + costInfo.remainingExitCost;
      const bePx = roundToTick(isLong ? entryPrice + beDist : entryPrice - beDist, tick);
      if (isLong ? bePx > curStop : bePx < curStop) {
        curStop = bePx;
      }
      pendingBeMove = false;
    }

    // Update trailing stop strictly from confirmed pivots whose confirmation <= bar.time (once TP2 hit)
    if (isTrailingRunner && tp2Hit && confirmedPivots) {
      while (
        pivotCursor < confirmedPivots.length &&
        confirmedPivots[pivotCursor].confirmedAtMs <= bar.time
      ) {
        const pv = confirmedPivots[pivotCursor];
        if (isLong && pv.side === "LOW") {
          const cand = roundToTick(pv.price - trailBuffer, tick);
          if (cand > curStop && cand < bar.open) curStop = cand;
        } else if (!isLong && pv.side === "HIGH") {
          const cand = roundToTick(pv.price + trailBuffer, tick);
          if (cand < curStop && cand > bar.open) curStop = cand;
        }
        pivotCursor += 1;
      }
    }

    // MFE/MAE tracking
    const favMove = isLong ? bar.high - entryPrice : entryPrice - bar.low;
    const advMove = isLong ? entryPrice - bar.low : bar.high - entryPrice;
    if (favMove / plannedRiskPerUnit > mfeR) mfeR = favMove / plannedRiskPerUnit;
    if (advMove / plannedRiskPerUnit > maeR) maeR = advMove / plannedRiskPerUnit;

    // (a) Forced flat exit (check adverse open gap-through-SL FIRST)
    const forced = checkForcedFlatExit(instrument, bar.time, {
      dailyRolloverFlatUtcHour: rolloverFlatHourUtc,
      dailyRolloverFlatUtcMinute: rolloverFlatMinUtc,
      fridayWeekendFlatUtcHour: weekendFlatHourUtc,
      fridayWeekendFlatUtcMinute: weekendFlatMinUtc,
    });
    if (forced && i > fillIdx) {
      const gapStop = isLong ? bar.open <= curStop : bar.open >= curStop;
      if (gapStop) {
        realizedR += remainingFrac * legNetR(bar.open);
        return finalize(bar.time, bar.open, tp1Hit ? "TP1_BE_GAP" : "SL_GAP", realizedR);
      }
      realizedR += remainingFrac * legNetR(bar.open);
      return finalize(bar.time, bar.open, forced, realizedR);
    }

    // (b) Conservative SL-FIRST check (adverse open gap fills at bar.open)
    const stopHit = isLong ? bar.low <= curStop : bar.high >= curStop;
    if (stopHit) {
      const fillStopPx = isLong ? Math.min(bar.open, curStop) : Math.max(bar.open, curStop);
      realizedR += remainingFrac * legNetR(fillStopPx);
      const reason = tp2Hit ? "TP1_TP2_TRAIL" : tp1Hit ? "TP1_BE" : "SL";
      return finalize(bar.time, fillStopPx, reason, realizedR);
    }

    // Never evaluate TP on the exact fill bar (conservative: avoid intrabar fill->TP fantasy)
    if (i === fillIdx) continue;

    // (c) Fixed / Opposite target check
    if (fixedTp !== null) {
      const tpHit = isLong ? bar.high >= fixedTp : bar.low <= fixedTp;
      if (tpHit) {
        const fillTpPx = fixedTp;
        realizedR += remainingFrac * legNetR(fillTpPx);
        return finalize(bar.time, fillTpPx, "TP", realizedR);
      }
      continue;
    }

    // (d) Split targets (TP1 -> schedule next-bar BE -> TP2 -> optional pivot trail)
    if (!tp1Hit && tp1Px !== null) {
      const hit1 = isLong ? bar.high >= tp1Px : bar.low <= tp1Px;
      if (hit1) {
        tp1Hit = true;
        realizedR += tp1Frac * legNetR(tp1Px);
        remainingFrac = Math.max(0, remainingFrac - tp1Frac);
        pendingBeMove = true;
        // Same bar cannot also claim TP2 under conservative fills — wait for next bar
        continue;
      }
    }
    if (tp1Hit && !tp2Hit && tp2Px !== null) {
      const hit2 = isLong ? bar.high >= tp2Px : bar.low <= tp2Px;
      if (hit2) {
        tp2Hit = true;
        realizedR += tp2Frac * legNetR(tp2Px);
        remainingFrac = Math.max(0, remainingFrac - tp2Frac);
        if (runnerFrac <= 0 || remainingFrac <= 1e-6) {
          return finalize(bar.time, tp2Px, "TP1_TP2", realizedR);
        }
      }
    }
  }

  // Open at end of dataset — mark to last bar close
  const lastBar = bars1m[bars1m.length - 1];
  realizedR += remainingFrac * legNetR(lastBar.close);
  return finalize(lastBar.time, lastBar.close, "OPEN_AT_END", realizedR);
}

/** Shared helper for computing Wilder ATR array on resampled bars safely */
export function getAtrAt(atrSeries: readonly (number | null)[], idx: number): number | null {
  const v = atrSeries[idx];
  return v !== null && v !== undefined && Number.isFinite(v) && v > 0 ? v : null;
}

export { computeWilderAtrSeries };

export interface CombinableTrade {
  id: string;
  source: string;
  direction: Direction;
  levelKind: string;
  levelPrice: number;
  signalTime: number;
  fillTime: number;
  exitTime: number;
  stopUsd: number;
  stopPct: number;
  costR: number;
  netR: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  crossedOutage: boolean;
  monthId: string;
  riskWeight: number;
  atrRef?: number;
}

export interface CombineTradeStreamsOptions {
  maxOpenPositions: 1 | 2;
  maxCombinedRiskMult: number;
  dedupWindowMs?: number;
  dedupAtrMult?: number;
}

export interface CombineTradeStreamsResult {
  accepted: CombinableTrade[];
  addedAccepted: CombinableTrade[];
  brandNewAccepted: CombinableTrade[];
  overlapWithBaseCount: number;
  blockedDuplicateCount: number;
  blockedMaxOpenCount: number;
  blockedRiskCapCount: number;
  maxConcurrentObserved: number;
  peakRiskObserved: number;
}

function computeIntervalPeak(
  trades: readonly CombinableTrade[]
): { maxConcurrent: number; peakRisk: number } {
  if (trades.length === 0) return { maxConcurrent: 0, peakRisk: 0 };
  // At equal timestamp, process exits (-1) before entries (+1) so back-to-back trades never double-count.
  const events: { t: number; deltaCount: number; deltaRisk: number }[] = [];
  for (const tr of trades) {
    if (tr.exitTime <= tr.fillTime) continue;
    events.push({ t: tr.fillTime, deltaCount: 1, deltaRisk: tr.riskWeight });
    events.push({ t: tr.exitTime, deltaCount: -1, deltaRisk: -tr.riskWeight });
  }
  events.sort((a, b) => a.t - b.t || a.deltaCount - b.deltaCount);
  let curCount = 0;
  let curRisk = 0;
  let maxConcurrent = 0;
  let peakRisk = 0;
  for (const ev of events) {
    curCount += ev.deltaCount;
    curRisk += ev.deltaRisk;
    if (curCount > maxConcurrent) maxConcurrent = curCount;
    if (curRisk > peakRisk) peakRisk = curRisk;
  }
  return { maxConcurrent, peakRisk: Number(peakRisk.toFixed(6)) };
}

/**
 * Pure deterministic multi-slot combiner for `V5.1_COMBINED`:
 * - Reserves all base trades unconditionally first (preserving baseline parity).
 * - Accepts candidate trades only if they do NOT duplicate an accepted same-direction
 *   same-level trade within `dedupWindowMs` (30m) and `dedupAtrMult * atrRef` (0.25 ATR),
 *   AND peak concurrent open count <= `maxOpenPositions` and peak combined risk <=
 *   `maxCombinedRiskMult` across the entire candidate `[fillTime, exitTime)` interval
 *   (including base trades that open *while* the candidate would still be open).
 */
export function combineTradeStreams(
  baseTrades: readonly CombinableTrade[],
  candidateTrades: readonly CombinableTrade[],
  options: CombineTradeStreamsOptions
): CombineTradeStreamsResult {
  const {
    maxOpenPositions,
    maxCombinedRiskMult,
    dedupWindowMs = 30 * ONE_MIN_MS,
    dedupAtrMult = 0.25,
  } = options;

  const baseSorted = baseTrades
    .slice()
    .sort((a, b) => a.fillTime - b.fillTime || a.signalTime - b.signalTime);
  const candSorted = candidateTrades
    .slice()
    .sort((a, b) => a.fillTime - b.fillTime || a.signalTime - b.signalTime);

  const accepted: CombinableTrade[] = baseSorted.slice();
  const addedAccepted: CombinableTrade[] = [];
  const brandNewAccepted: CombinableTrade[] = [];

  let overlapWithBaseCount = 0;
  let blockedDuplicateCount = 0;
  let blockedMaxOpenCount = 0;
  let blockedRiskCapCount = 0;

  for (const t of candSorted) {
    const overlapsBase = baseSorted.some((b) => b.fillTime < t.exitTime && b.exitTime > t.fillTime);
    if (overlapsBase) overlapWithBaseCount += 1;

    // Same-direction same-level dedup check against any accepted trade (base or prior candidate)
    const isDup = accepted.some((x) => {
      if (x.direction !== t.direction) return false;
      const dt = Math.abs(x.signalTime - t.signalTime);
      const dtFill = Math.abs(x.fillTime - t.fillTime);
      if (Math.min(dt, dtFill) > dedupWindowMs) return false;
      const atrRef = Math.max(t.atrRef ?? 0, x.atrRef ?? 0, t.stopUsd, x.stopUsd, 2.0);
      return Math.abs(x.levelPrice - t.levelPrice) <= dedupAtrMult * atrRef;
    });
    if (isDup) {
      blockedDuplicateCount += 1;
      continue;
    }

    // Check peak concurrency & peak combined risk across candidate's FULL interval [t.fillTime, t.exitTime)
    const overlapping = accepted.filter((x) => x.fillTime < t.exitTime && x.exitTime > t.fillTime);
    const peak = computeIntervalPeak([...overlapping, t]);

    if (peak.maxConcurrent > maxOpenPositions) {
      blockedMaxOpenCount += 1;
      continue;
    }

    if (peak.peakRisk > maxCombinedRiskMult + 1e-9) {
      blockedRiskCapCount += 1;
      continue;
    }

    accepted.push(t);
    addedAccepted.push(t);
    if (!overlapsBase) brandNewAccepted.push(t);
  }

  accepted.sort((a, b) => a.fillTime - b.fillTime || a.signalTime - b.signalTime);
  const finalPeak = computeIntervalPeak(accepted);

  return {
    accepted,
    addedAccepted,
    brandNewAccepted,
    overlapWithBaseCount,
    blockedDuplicateCount,
    blockedMaxOpenCount,
    blockedRiskCapCount,
    maxConcurrentObserved: finalPeak.maxConcurrent,
    peakRiskObserved: finalPeak.peakRisk,
  };
}

