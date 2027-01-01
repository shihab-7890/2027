import { roundToTick } from "./indicators";
import { isXauMarketClosedUtc } from "./regime-gate";
import { estimateRoundTripCost } from "./sweep-trigger";
import {
  MODE_PROFILES,
  TF_MS,
  type Candle,
  type CostModel,
  type Direction,
  type ExitReason,
  type Instrument,
  type StrategyExperimentConfig,
  type TradeDossier,
} from "./types";

/**
 * Pure 95% Wilson score confidence interval for a binomial win-rate proportion.
 */
export function computeWilson95(
  wins: number,
  total: number
): { lowPct: number; highPct: number } {
  if (total <= 0) return { lowPct: 0, highPct: 0 };
  const clampedWins = Math.max(0, Math.min(total, wins));
  const z = 1.959963984540054;
  const z2 = z * z;
  const p = Math.max(0, Math.min(1, clampedWins / total));
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const halfWidth =
    (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return {
    lowPct: Number((Math.max(0, center - halfWidth) * 100).toFixed(2)),
    highPct: Number((Math.min(1, center + halfWidth) * 100).toFixed(2)),
  };
}

export function computeMaxDrawdownR(netRs: readonly number[]): number {
  let cumR = 0;
  let peakR = 0;
  let maxDdR = 0;
  for (const r of netRs) {
    cumR += r;
    if (cumR > peakR) peakR = cumR;
    const dd = peakR - cumR;
    if (dd > maxDdR) maxDdR = dd;
  }
  return Number(maxDdR.toFixed(2));
}

export function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return Number(sorted[mid].toFixed(2));
  return Number(((sorted[mid - 1] + sorted[mid]) / 2).toFixed(2));
}

const NEW_YORK_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export interface NewYorkLocalTime {
  dateIso: string;
  weekday: string; // Mon..Sun
  hour: number;
  minute: number;
  minutesSinceMidnight: number;
}

/**
 * Pure DST-exact America/New_York local time conversion via Intl.DateTimeFormat.
 */
export function getNewYorkLocalTime(timestampMs: number): NewYorkLocalTime {
  const parts = NEW_YORK_FORMATTER.formatToParts(new Date(timestampMs));
  let year = "";
  let month = "";
  let day = "";
  let weekday = "";
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === "year") year = p.value;
    else if (p.type === "month") month = p.value;
    else if (p.type === "day") day = p.value;
    else if (p.type === "weekday") weekday = p.value;
    else if (p.type === "hour") hour = Number(p.value) % 24;
    else if (p.type === "minute") minute = Number(p.value);
  }
  return {
    dateIso: `${year}-${month}-${day}`,
    weekday,
    hour,
    minute,
    minutesSinceMidnight: hour * 60 + minute,
  };
}

/**
 * Pure DST-exact US Eastern 08:25–08:45 ET macro release window check via Intl.DateTimeFormat.
 */
export function isUsMacro0830EtWindowIntl(timestampMs: number): boolean {
  const ny = getNewYorkLocalTime(timestampMs);
  if (ny.weekday === "Sat" || ny.weekday === "Sun") return false;
  return ny.minutesSinceMidnight >= 8 * 60 + 25 && ny.minutesSinceMidnight <= 8 * 60 + 45;
}

export interface OvernightSwapResult {
  swapUsd: number;
  swapR: number;
  rollovers: number;
  wedRollovers: number;
  totalDayUnits: number;
}

/**
 * Pure DST-exact XAUUSD overnight swap accrual across weekday 17:00 ET rollovers.
 * Charges `swapPctPerDay * entryPrice` per rollover crossed between `fillTimeMs` and `exitTimeMs`,
 * with 3x triple-swap on Wednesday 17:00 ET. Skips Saturday/Sunday rollovers.
 */
export function computeOvernightSwapCost(params: {
  entryPrice: number;
  plannedRiskPerUnit: number;
  fillTimeMs: number;
  exitTimeMs: number;
  swapPctPerDay?: number;
}): OvernightSwapResult {
  const { entryPrice, plannedRiskPerUnit, fillTimeMs, exitTimeMs } = params;
  const rate = params.swapPctPerDay ?? 0.00015;
  if (!(rate > 0) || !(entryPrice > 0) || exitTimeMs <= fillTimeMs) {
    return { swapUsd: 0, swapR: 0, rollovers: 0, wedRollovers: 0, totalDayUnits: 0 };
  }

  let rollovers = 0;
  let wedRollovers = 0;
  let totalDayUnits = 0;
  const seenEtDates = new Set<string>();

  // Step hourly from just after fill to exit (exact 17:00 ET boundary detection handles DST switches cleanly)
  const ONE_HOUR_MS = 3_600_000;
  const startHour = Math.floor(fillTimeMs / ONE_HOUR_MS) * ONE_HOUR_MS + ONE_HOUR_MS;
  for (let t = startHour; t <= exitTimeMs; t += ONE_HOUR_MS) {
    const ny = getNewYorkLocalTime(t);
    if (ny.hour !== 17) continue;
    if (ny.weekday === "Sat" || ny.weekday === "Sun") continue;
    if (seenEtDates.has(ny.dateIso)) continue;
    seenEtDates.add(ny.dateIso);
    const mult = ny.weekday === "Wed" ? 3 : 1;
    rollovers += 1;
    if (ny.weekday === "Wed") wedRollovers += 1;
    totalDayUnits += mult;
  }

  const swapUsd = entryPrice * rate * totalDayUnits;
  const swapR = plannedRiskPerUnit > 0 ? swapUsd / plannedRiskPerUnit : 0;
  return {
    swapUsd: Number(swapUsd.toFixed(4)),
    swapR: Number(swapR.toFixed(4)),
    rollovers,
    wedRollovers,
    totalDayUnits,
  };
}

/**
 * Pure Pearson correlation between two equal-length numeric series.
 * Returns null if length < 2 or either series has zero variance.
 */
export function computePearsonCorrelation(
  a: readonly number[],
  b: readonly number[]
): number | null {
  if (a.length !== b.length || a.length < 2) return null;
  const n = a.length;
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i++) {
    sumA += a[i];
    sumB += b[i];
  }
  const meanA = sumA / n;
  const meanB = sumB / n;
  let cov = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    cov += da * db;
    varA += da * da;
    varB += db * db;
  }
  const denom = Math.sqrt(varA * varB);
  if (!(denom > 1e-12)) return null;
  return Number((cov / denom).toFixed(3));
}

/**
 * Checks whether a bar triggers daily rollover flat-out (UTC hour/min or DST-exact 16:30 ET)
 * or Friday weekend flat-out (UTC hour/min or DST-exact Friday 15:30 ET).
 * Only fires when explicitly configured in strategyOverrides (preserves legacy behavior).
 */
export function checkForcedFlatExit(
  instrument: Instrument,
  barTimeMs: number,
  overrides?: StrategyExperimentConfig
): "ROLLOVER_FLAT" | "WEEKEND_FLAT" | null {
  if (!overrides || instrument !== "XAUUSD") return null;

  // Phase 1 DST-exact CME Globex gold rollover protection (17:00–18:00 ET daily break)
  if (overrides.dstRolloverFlatEt) {
    const ny = getNewYorkLocalTime(barTimeMs);
    if (ny.weekday === "Fri" && ny.minutesSinceMidnight >= 15 * 60 + 30) {
      return "WEEKEND_FLAT";
    }
    if (
      ny.weekday !== "Sat" &&
      ny.minutesSinceMidnight >= 16 * 60 + 30 &&
      ny.minutesSinceMidnight < 18 * 60
    ) {
      return "ROLLOVER_FLAT";
    }
    return null;
  }

  const d = new Date(barTimeMs);
  const day = d.getUTCDay();
  const utcMin = d.getUTCHours() * 60 + d.getUTCMinutes();

  if (day === 5 && overrides.fridayWeekendFlatUtcHour !== undefined) {
    const cutMin =
      overrides.fridayWeekendFlatUtcHour * 60 + (overrides.fridayWeekendFlatUtcMinute ?? 0);
    if (utcMin >= cutMin) return "WEEKEND_FLAT";
  }

  if (overrides.dailyRolloverFlatUtcHour !== undefined) {
    const rollMin =
      overrides.dailyRolloverFlatUtcHour * 60 + (overrides.dailyRolloverFlatUtcMinute ?? 0);
    if (utcMin >= rollMin) return "ROLLOVER_FLAT";
  }

  return null;
}

export function countMissingEligibleBetween(
  instrument: Instrument,
  prevMs: number,
  curMs: number
): number {
  if (curMs <= prevMs + 60_000) return 0;
  if (instrument !== "XAUUSD") {
    return Math.round((curMs - prevMs) / 60_000) - 1;
  }
  let missing = 0;
  for (let t = prevMs + 60_000; t < curMs; t += 60_000) {
    if (!isXauMarketClosedUtc(t)) missing += 1;
  }
  return missing;
}

/**
 * Resolves effective breakevenAtR and beProtectStopOffsetR from explicit overrides or exitModel.
 * Leaves legacy undefined behavior completely unchanged when neither is set.
 */
export function resolveV4ExitConfig(overrides?: StrategyExperimentConfig): {
  breakevenAtR?: number;
  beProtectStopOffsetR?: number;
  swingTrailMinMfeR?: number;
} {
  const exitModel = overrides?.exitModel;
  if (exitModel === "BE_PROTECT_1_10R") {
    return {
      breakevenAtR: overrides?.breakevenAtR ?? 1.1,
      beProtectStopOffsetR: overrides?.beProtectStopOffsetR ?? 0.05,
    };
  }
  if (exitModel === "BE_PROTECT_0_95R") {
    return {
      breakevenAtR: overrides?.breakevenAtR ?? 0.95,
      beProtectStopOffsetR: overrides?.beProtectStopOffsetR ?? 0.05,
    };
  }
  if (exitModel === "BE_PROTECT_0_90R") {
    return {
      breakevenAtR: overrides?.breakevenAtR ?? 0.9,
      beProtectStopOffsetR: overrides?.beProtectStopOffsetR ?? 0.05,
    };
  }
  if (exitModel === "SWING_HL_LH_TRAIL") {
    return {
      breakevenAtR: overrides?.breakevenAtR,
      beProtectStopOffsetR: overrides?.beProtectStopOffsetR,
      swingTrailMinMfeR: 0.85,
    };
  }
  return {
    breakevenAtR: overrides?.breakevenAtR,
    beProtectStopOffsetR: overrides?.beProtectStopOffsetR,
  };
}

/**
 * Pure causal confirmed swing pivot level finder (leftBars=2, rightBars=2).
 * Only considers pivots where `i + rightBars <= candles.length - 1` (strictly closed).
 */
export function getLatestConfirmedSwingStop(params: {
  candles: readonly Candle[];
  direction: Direction;
  atr: number;
  leftBars?: number;
  rightBars?: number;
  bufferAtrMult?: number;
  tickSize: number;
}): number | null {
  const left = params.leftBars ?? 2;
  const right = params.rightBars ?? 2;
  const buf = (params.bufferAtrMult ?? 0.1) * Math.max(0, params.atr);
  const cs = params.candles;
  if (cs.length < left + right + 1) return null;

  for (let i = cs.length - 1 - right; i >= left; i--) {
    const p = cs[i];
    if (params.direction === "LONG") {
      let isPivotLow = true;
      for (let k = i - left; k <= i + right; k++) {
        if (k === i) continue;
        if (cs[k].low <= p.low) {
          isPivotLow = false;
          break;
        }
      }
      if (isPivotLow) return roundToTick(p.low - buf, params.tickSize);
    } else {
      let isPivotHigh = true;
      for (let k = i - left; k <= i + right; k++) {
        if (k === i) continue;
        if (cs[k].high >= p.high) {
          isPivotHigh = false;
          break;
        }
      }
      if (isPivotHigh) return roundToTick(p.high + buf, params.tickSize);
    }
  }
  return null;
}

export interface MutableActivePosState {
  dossier: TradeDossier;
  fillTime: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  remainingCostPerUnit: number;
  plannedRiskPerUnit: number;
  mfeR: number;
  maeR: number;
  barsHeld: number;
  lastSeenBarTime: number;
  crossedDataGap?: boolean;
  crossedOutage?: boolean;
  breakevenMoved?: boolean;
  tp1Price?: number;
  tp1Fraction?: number;
  tp1Hit?: boolean;
  tp1HitTime?: number | null;
  tp1NetR?: number;
  runnerBeOffsetR?: number;
  beProtectStopOffsetR?: number;
}

export interface ActiveBarEvaluationResult {
  closed: boolean;
  exitPrice?: number;
  netR?: number;
  outcome?: "WIN" | "LOSS" | "BREAKEVEN";
  exitReason?: ExitReason;
  gappedThroughStop?: boolean;
  note?: string;
}

/**
 * Shared Pure Conservative Bar-by-Bar Position Evaluator.
 * Used identically across range-analyzer, backtest-runner, and validation-splits:
 * - SL always evaluated before TP / TP1 on every bar
 * - Limit fill bar cannot claim same-bar TP or TP1
 * - Split-TP partial realization at TP1 moves SL to cost-covered BE (+runnerBeOffsetR)
 *   strictly at END of TP1 bar so it applies on subsequent 1m bars (never same-bar TP2)
 * - Supports maxHoldMinutes time-stop and daily/Friday forced flat-outs
 * - Tracks MFE/MAE & >3m eligible market data gaps
 */
export function evaluateActiveBarPhysics(params: {
  instrument: Instrument;
  pos: MutableActivePosState;
  bar: Candle;
  justFilledLimitOnThisBar: boolean;
  tickSize: number;
  breakevenAtR?: number;
  maxHoldMinutes?: number;
  strategyOverrides?: StrategyExperimentConfig;
  confirmedSwingStop?: number | null;
}): ActiveBarEvaluationResult {
  const {
    instrument,
    pos,
    bar,
    justFilledLimitOnThisBar,
    tickSize,
    breakevenAtR,
    maxHoldMinutes,
    strategyOverrides,
  } = params;
  const { dossier, entryPrice, stopLoss, takeProfit, remainingCostPerUnit, plannedRiskPerUnit } =
    pos;
  const dir: Direction = dossier.direction;

  if (pos.lastSeenBarTime > 0 && bar.time > pos.lastSeenBarTime) {
    const gap = countMissingEligibleBetween(instrument, pos.lastSeenBarTime, bar.time);
    if (gap > 3) pos.crossedDataGap = true;
    if (gap > 60) pos.crossedOutage = true;
  }
  pos.lastSeenBarTime = bar.time;
  pos.barsHeld += 1;

  const favMove = dir === "LONG" ? bar.high - entryPrice : entryPrice - bar.low;
  const advMove = dir === "LONG" ? entryPrice - bar.low : bar.high - entryPrice;
  const curMfe =
    !justFilledLimitOnThisBar && plannedRiskPerUnit > 0
      ? Math.max(0, favMove / plannedRiskPerUnit)
      : 0;
  const curMae = plannedRiskPerUnit > 0 ? Math.max(0, advMove / plannedRiskPerUnit) : 0;
  if (curMfe > pos.mfeR) pos.mfeR = curMfe;
  if (curMae > pos.maeR) pos.maeR = curMae;

  const calcNetR = (px: number) => {
    const grossMove = dir === "LONG" ? px - entryPrice : entryPrice - px;
    return plannedRiskPerUnit > 0 ? (grossMove - remainingCostPerUnit) / plannedRiskPerUnit : -1;
  };
  const combineNetR = (exitPxNetR: number) => {
    if (!pos.tp1Hit || pos.tp1NetR === undefined) return exitPxNetR;
    const f = pos.tp1Fraction ?? 0.5;
    return f * pos.tp1NetR + (1 - f) * exitPxNetR;
  };

  // 0. Daily Rollover / Weekend Hard Flat-Out evaluated at bar OPEN (after adverse gap-through-stop check)
  const forcedFlat = checkForcedFlatExit(instrument, bar.time, strategyOverrides);
  if (forcedFlat) {
    const gappedStopAtOpen =
      dir === "LONG" ? bar.open <= stopLoss : bar.open >= stopLoss;
    if (gappedStopAtOpen) {
      const legNetR = calcNetR(bar.open);
      const netR = combineNetR(legNetR);
      const exitReason: ExitReason = pos.tp1Hit
        ? "TP1_BE"
        : pos.breakevenMoved
          ? "BREAKEVEN_STOP"
          : "SL";
      const outcome: "WIN" | "LOSS" | "BREAKEVEN" = pos.tp1Hit
        ? netR >= 0.05
          ? "WIN"
          : netR <= -0.05
            ? "LOSS"
            : "BREAKEVEN"
        : pos.breakevenMoved
          ? netR >= -0.05 && netR <= 0.15
            ? "BREAKEVEN"
            : netR > 0.15
              ? "WIN"
              : "LOSS"
          : "LOSS";
      return {
        closed: true,
        exitPrice: bar.open,
        netR,
        outcome,
        exitReason,
        gappedThroughStop: true,
        note: "Gapped through stop at forced-flat open — filled at adverse open",
      };
    }
    const exitPrice = bar.open;
    const netR = combineNetR(calcNetR(exitPrice));
    const outcome: "WIN" | "LOSS" | "BREAKEVEN" =
      netR >= 0.05 ? "WIN" : netR <= -0.05 ? "LOSS" : "BREAKEVEN";
    return {
      closed: true,
      exitPrice,
      netR,
      outcome,
      exitReason: forcedFlat,
      gappedThroughStop: false,
      note:
        forcedFlat === "WEEKEND_FLAT"
          ? `Friday weekend flat-out @ open ${exitPrice.toFixed(2)}`
          : `Daily rollover flat-out @ open ${exitPrice.toFixed(2)}`,
    };
  }

  // 0b. Max-Hold Time Stop evaluated strictly at bar OPEN (after adverse gap-through-stop check)
  if (maxHoldMinutes !== undefined && bar.time - pos.fillTime >= maxHoldMinutes * 60_000) {
    const gappedStopAtOpen =
      dir === "LONG" ? bar.open <= stopLoss : bar.open >= stopLoss;
    if (gappedStopAtOpen) {
      const legNetR = calcNetR(bar.open);
      const netR = combineNetR(legNetR);
      const exitReason: ExitReason = pos.tp1Hit
        ? "TP1_BE"
        : pos.breakevenMoved
          ? "BREAKEVEN_STOP"
          : "SL";
      const outcome: "WIN" | "LOSS" | "BREAKEVEN" = pos.tp1Hit
        ? netR >= 0.05
          ? "WIN"
          : netR <= -0.05
            ? "LOSS"
            : "BREAKEVEN"
        : pos.breakevenMoved
          ? netR >= -0.05 && netR <= 0.15
            ? "BREAKEVEN"
            : netR > 0.15
              ? "WIN"
              : "LOSS"
          : "LOSS";
      return {
        closed: true,
        exitPrice: bar.open,
        netR,
        outcome,
        exitReason,
        gappedThroughStop: true,
        note: "Gapped through stop at time-stop open — filled at adverse open",
      };
    }
    const exitPrice = bar.open;
    const netR = combineNetR(calcNetR(exitPrice));
    const outcome: "WIN" | "LOSS" | "BREAKEVEN" =
      netR >= 0.05 ? "WIN" : netR <= -0.05 ? "LOSS" : "BREAKEVEN";
    const exitReason: ExitReason =
      outcome === "WIN"
        ? "TIME_STOP_WIN"
        : outcome === "LOSS"
          ? "TIME_STOP_LOSS"
          : "TIME_STOP_BE";
    return {
      closed: true,
      exitPrice,
      netR,
      outcome,
      exitReason,
      gappedThroughStop: false,
      note: `Max-hold time stop (${maxHoldMinutes}m) closed @ open ${exitPrice.toFixed(2)}`,
    };
  }

  // 1. Stop Loss evaluated FIRST (strict worst-case)
  const hitSl = dir === "LONG" ? bar.low <= stopLoss : bar.high >= stopLoss;
  if (hitSl) {
    let exitPrice = stopLoss;
    let gapped = false;
    if (dir === "LONG" && bar.open < stopLoss) {
      exitPrice = bar.open;
      gapped = true;
    } else if (dir === "SHORT" && bar.open > stopLoss) {
      exitPrice = bar.open;
      gapped = true;
    }
    const legNetR = calcNetR(exitPrice);
    const netR = combineNetR(legNetR);
    let outcome: "WIN" | "LOSS" | "BREAKEVEN";
    let exitReason: ExitReason;
    if (pos.tp1Hit) {
      exitReason = "TP1_BE";
      outcome = netR >= 0.05 ? "WIN" : netR <= -0.05 ? "LOSS" : "BREAKEVEN";
    } else if (pos.breakevenMoved) {
      exitReason = "BREAKEVEN_STOP";
      outcome = netR >= -0.05 && netR <= 0.15 ? "BREAKEVEN" : netR > 0.15 ? "WIN" : "LOSS";
    } else {
      exitReason = "SL";
      outcome = "LOSS";
    }
    return {
      closed: true,
      exitPrice,
      netR,
      outcome,
      exitReason,
      gappedThroughStop: gapped,
      note: gapped
        ? "Gapped through stop — filled at adverse open"
        : exitReason === "TP1_BE"
          ? "TP1 banked + runner stopped at BE"
          : exitReason === "BREAKEVEN_STOP"
            ? "Protected breakeven stop triggered"
            : "Stop hit before target",
    };
  }

  // 2. TP1 partial close check (never on limit fill bar; SL already cleared above)
  let justHitTp1OnThisBar = false;
  if (
    !justFilledLimitOnThisBar &&
    pos.tp1Price !== undefined &&
    !pos.tp1Hit
  ) {
    const hitTp1 = dir === "LONG" ? bar.high >= pos.tp1Price : bar.low <= pos.tp1Price;
    if (hitTp1) {
      pos.tp1Hit = true;
      pos.tp1HitTime = bar.time;
      pos.tp1NetR = calcNetR(pos.tp1Price);
      justHitTp1OnThisBar = true;

      // Move SL to BE (+runnerBeOffsetR) strictly at END of bar -> active next 1m bar
      const offsetR = pos.runnerBeOffsetR ?? 0.05;
      const beOffsetPrice = remainingCostPerUnit + offsetR * plannedRiskPerUnit;
      const beStop = roundToTick(
        dir === "LONG" ? entryPrice + beOffsetPrice : entryPrice - beOffsetPrice,
        tickSize
      );
      if ((dir === "LONG" && beStop > pos.stopLoss) || (dir === "SHORT" && beStop < pos.stopLoss)) {
        pos.stopLoss = beStop;
        pos.breakevenMoved = true;
      }
    }
  }

  // 3. Full TP / TP2 Runner check (never on limit fill bar or same bar as TP1)
  if (!justFilledLimitOnThisBar && !justHitTp1OnThisBar) {
    const hitTp = dir === "LONG" ? bar.high >= takeProfit : bar.low <= takeProfit;
    if (hitTp) {
      const exitPrice = takeProfit;
      const legNetR = calcNetR(exitPrice);
      const netR = combineNetR(legNetR);
      const exitReason: ExitReason = pos.tp1Hit ? "TP1_TP2" : "TP";
      return {
        closed: true,
        exitPrice,
        netR,
        outcome: "WIN",
        exitReason,
        gappedThroughStop: false,
        note: pos.tp1Hit ? "TP1 partial + TP2 runner hit" : "Target hit",
      };
    }
  }

  // 5. (TIME_STOP handled strictly at bar OPEN in step 0b above)

  // 6. End-of-bar breakevenAtR ratchet (applies strictly on next 1m bar; supports optional +offsetR)
  const effectiveBe = resolveV4ExitConfig(strategyOverrides);
  const activeBeAtR = breakevenAtR ?? effectiveBe.breakevenAtR;
  const activeBeOffsetR =
    pos.beProtectStopOffsetR ?? effectiveBe.beProtectStopOffsetR ?? 0;
  if (
    activeBeAtR !== undefined &&
    !pos.breakevenMoved &&
    !justFilledLimitOnThisBar &&
    plannedRiskPerUnit > 0
  ) {
    if (favMove / plannedRiskPerUnit >= activeBeAtR) {
      const beOffsetPrice =
        remainingCostPerUnit + activeBeOffsetR * plannedRiskPerUnit;
      const beStop = roundToTick(
        dir === "LONG" ? entryPrice + beOffsetPrice : entryPrice - beOffsetPrice,
        tickSize
      );
      if ((dir === "LONG" && beStop > pos.stopLoss) || (dir === "SHORT" && beStop < pos.stopLoss)) {
        pos.stopLoss = beStop;
        pos.breakevenMoved = true;
      }
    }
  }

  // 6b. V4.3 causal SWING_HL_LH_TRAIL ratchet (applies strictly on next 1m bar; never widens SL)
  if (
    effectiveBe.swingTrailMinMfeR !== undefined &&
    pos.mfeR >= effectiveBe.swingTrailMinMfeR &&
    !justFilledLimitOnThisBar &&
    params.confirmedSwingStop !== undefined &&
    params.confirmedSwingStop !== null
  ) {
    const candidateStop = roundToTick(params.confirmedSwingStop, tickSize);
    const improves =
      dir === "LONG"
        ? candidateStop > pos.stopLoss && candidateStop < bar.close
        : candidateStop < pos.stopLoss && candidateStop > bar.close;
    if (improves) {
      pos.stopLoss = candidateStop;
    }
  }

  return { closed: false };
}

/**
 * Pure causal standalone counterfactual simulator for a single suppressed or overlap-skipped signal.
 * Used exclusively by Filter Precision Audits (Missed Winners vs Avoided Losers) — never mutates
 * portfolio equity or concurrent position tracking.
 */
export function simulateSingleSignalOutcome(params: {
  dossier: TradeDossier;
  candles1m: readonly Candle[];
  analysisEndMs: number;
  costs: CostModel;
  triggerAtr: number;
  minNetRR: number;
  breakevenAtR?: number;
  maxHoldMinutes?: number;
  strategyOverrides?: StrategyExperimentConfig;
}): {
  simStatus: "WIN" | "LOSS" | "BREAKEVEN" | "OPEN_AT_END" | "UNFILLED";
  netR: number | null;
  exitReason?: ExitReason;
} {
  const {
    dossier: d,
    candles1m,
    analysisEndMs,
    costs,
    triggerAtr,
    minNetRR,
    breakevenAtR,
    maxHoldMinutes,
    strategyOverrides,
  } = params;
  const profile = MODE_PROFILES[d.mode];
  const confirmCloseTime = d.triggerCandleTime + TF_MS[d.triggerTimeframe];
  const signalCloseBarTime = confirmCloseTime - 60_000;
  const isLimit = (d.entryType ?? "MARKET") === "LIMIT";
  const expiryMinutes = isLimit
    ? d.limitExpiryMinutes ?? profile.entryExpiryMinutes
    : profile.entryExpiryMinutes;
  const expiresAt = signalCloseBarTime + expiryMinutes * 60_000;
  const maxAdverseGap = 0.35 * Math.max(triggerAtr, 0.01);

  let lo = 0;
  let hi = candles1m.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (candles1m[mid].time < confirmCloseTime) lo = mid + 1;
    else hi = mid;
  }

  let fillIdx = -1;
  let fillBar: Candle | undefined;
  let fillPrice = 0;
  let remainingCost = 0;
  let plannedRisk = 0;

  if (isLimit) {
    for (let k = lo; k < candles1m.length; k++) {
      const b = candles1m[k];
      if (b.time > analysisEndMs || b.time > expiresAt) break;
      if (d.instrument === "XAUUSD" && isXauMarketClosedUtc(b.time, b)) continue;
      if (checkForcedFlatExit(d.instrument, b.time, strategyOverrides) !== null) break;
      const touchedLimit =
        d.direction === "LONG" ? b.low <= d.intendedEntry : b.high >= d.intendedEntry;
      const gappedPastStopOnOpen =
        d.direction === "LONG" ? b.open <= d.stopLoss : b.open >= d.stopLoss;
      const missedRunaway =
        d.direction === "LONG"
          ? b.open >= d.takeProfit || (!touchedLimit && b.high >= d.takeProfit)
          : b.open <= d.takeProfit || (!touchedLimit && b.low <= d.takeProfit);
      if (gappedPastStopOnOpen || missedRunaway) break;
      if (touchedLimit) {
        const fillCosts = estimateRoundTripCost(
          d.instrument,
          d.intendedEntry,
          costs,
          undefined,
          "LIMIT"
        );
        remainingCost = fillCosts.remainingExitCost;
        fillPrice =
          d.direction === "LONG"
            ? d.intendedEntry + fillCosts.entryEmbeddedCost
            : d.intendedEntry - fillCosts.entryEmbeddedCost;
        const rawRisk =
          d.direction === "LONG" ? fillPrice - d.stopLoss : d.stopLoss - fillPrice;
        const rawReward =
          d.direction === "LONG" ? d.takeProfit - fillPrice : fillPrice - d.takeProfit;
        plannedRisk = rawRisk + remainingCost;
        const actualNetRR =
          plannedRisk > 0 ? (rawReward - remainingCost) / plannedRisk : 0;
        if (plannedRisk <= 0 || actualNetRR < minNetRR) break;
        fillIdx = k;
        fillBar = b;
        break;
      }
    }
  } else {
    let candidateBar: Candle | undefined;
    for (let k = lo; k < candles1m.length; k++) {
      const b = candles1m[k];
      if (b.time > analysisEndMs || b.time > expiresAt) break;
      if (d.instrument === "XAUUSD" && isXauMarketClosedUtc(b.time, b)) continue;
      if (checkForcedFlatExit(d.instrument, b.time, strategyOverrides) !== null) break;
      candidateBar = b;
      fillIdx = k;
      break;
    }
    if (candidateBar) {
      const fillCosts = estimateRoundTripCost(
        d.instrument,
        candidateBar.open,
        costs,
        undefined,
        "MARKET"
      );
      remainingCost = fillCosts.remainingExitCost;
      fillPrice =
        d.direction === "LONG"
          ? candidateBar.open + fillCosts.entryEmbeddedCost
          : candidateBar.open - fillCosts.entryEmbeddedCost;
      const adverseGap =
        d.direction === "LONG"
          ? candidateBar.open - d.intendedEntry
          : d.intendedEntry - candidateBar.open;
      const gappedPastStop =
        d.direction === "LONG" ? fillPrice <= d.stopLoss : fillPrice >= d.stopLoss;
      const gappedPastTarget =
        d.direction === "LONG" ? fillPrice >= d.takeProfit : fillPrice <= d.takeProfit;
      const rawRisk =
        d.direction === "LONG" ? fillPrice - d.stopLoss : d.stopLoss - fillPrice;
      const rawReward =
        d.direction === "LONG" ? d.takeProfit - fillPrice : fillPrice - d.takeProfit;
      plannedRisk = rawRisk + remainingCost;
      const actualNetRR =
        plannedRisk > 0 ? (rawReward - remainingCost) / plannedRisk : 0;

      if (
        gappedPastStop ||
        gappedPastTarget ||
        adverseGap > maxAdverseGap ||
        plannedRisk <= 0 ||
        actualNetRR < minNetRR
      ) {
        fillIdx = -1;
      } else {
        fillBar = candidateBar;
      }
    }
  }

  if (fillIdx < 0 || !fillBar) {
    return { simStatus: "UNFILLED", netR: null };
  }

  const resolvedExit = resolveV4ExitConfig(strategyOverrides);
  const pos: MutableActivePosState = {
    dossier: d,
    fillTime: fillBar.time,
    entryPrice: fillPrice,
    stopLoss: d.stopLoss,
    takeProfit: d.takeProfit,
    remainingCostPerUnit: remainingCost,
    plannedRiskPerUnit: plannedRisk,
    mfeR: 0,
    maeR: 0,
    barsHeld: 0,
    lastSeenBarTime: fillBar.time,
    tp1Price: d.tp1Price,
    tp1Fraction: d.tp1Fraction,
    runnerBeOffsetR: d.runnerBeOffsetR,
    beProtectStopOffsetR:
      resolvedExit.beProtectStopOffsetR ??
      (d.exitModel === "BE_PROTECT_0_95R" || d.exitModel === "BE_PROTECT_0_90R"
        ? 0.05
        : undefined),
  };

  for (let i = fillIdx; i < candles1m.length; i++) {
    const bar = candles1m[i];
    if (bar.time > analysisEndMs) break;
    if (d.instrument === "XAUUSD" && isXauMarketClosedUtc(bar.time, bar)) continue;
    const step = evaluateActiveBarPhysics({
      instrument: d.instrument,
      pos,
      bar,
      justFilledLimitOnThisBar: isLimit && i === fillIdx,
      tickSize: costs.tickSize,
      breakevenAtR,
      maxHoldMinutes,
      strategyOverrides,
    });
    if (step.closed && step.netR !== undefined) {
      return {
        simStatus:
          step.outcome === "WIN"
            ? "WIN"
            : step.outcome === "BREAKEVEN"
              ? "BREAKEVEN"
              : "LOSS",
        netR: Number(step.netR.toFixed(3)),
        exitReason: step.exitReason,
      };
    }
  }

  return { simStatus: "OPEN_AT_END", netR: null };
}
