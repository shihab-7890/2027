import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import {
  estimateRoundTripCost,
  getLatestAtr,
  getLatestEma,
  roundToTick,
} from "../src/core/indicators";
import {
  annotateSignalsWithMarketContextStream,
  findCausalConfirmedPivots,
} from "../src/core/market-context";
import { isDossierAdmittedByPolicy } from "../src/core/portfolio-risk";
import { resolveScalpProfile } from "../src/core/production-profiles";
import { analyzeMergedCandlesStartToEnd } from "../src/core/range-analyzer";
import { isXauMarketClosedUtc } from "../src/core/regime-gate";
import {
  checkForcedFlatExit,
  computeWilson95,
  isUsMacro0830EtWindowIntl,
} from "../src/core/sim-helpers";
import {
  TF_MS,
  type Candle,
  type CostModel,
  type Direction,
  type StrategyExperimentConfig,
  type TradeDossier,
} from "../src/core/types";
import { classifyExecutionRegime } from "../src/core/v4-playbook-engine";

const ARCHIVE_PATH = path.join(process.cwd(), "data", "phase02b-candles.sqlite");
const AUDIT_DIR = path.join(process.cwd(), "data", "audit");
const CHARTS_DIR = path.join(AUDIT_DIR, "charts");
const OUT_JSON = path.join(AUDIT_DIR, "trader-diagnosis-results.json");
const OUT_CSV = path.join(AUDIT_DIR, "trader-diagnosis-trades.csv");

const DAY_MS = 86_400_000;
const M5_MS = 300_000;
const M15_MS = 900_000;
const H1_MS = 3_600_000;
const WARMUP_DAYS = 24;

const WINDOWS = [
  { id: "2024", startIso: "2024-01-01", endIso: "2024-12-31" },
  { id: "2025_H1", startIso: "2025-01-01", endIso: "2025-06-30" },
  { id: "2026", startIso: "2026-01-01", endIso: "2026-12-29" },
] as const;

const ZERO_COST: CostModel = {
  spread: 0,
  commissionPerUnit: 0,
  slippagePerSide: 0,
  feePctPerSide: 0,
  makerFeePctPerSide: 0,
  slippagePctPerSide: 0,
  tickSize: 0.01,
  minStep: 0.01,
};

function assertZeroCostRuntime(label: string, price = 2500): void {
  const est = estimateRoundTripCost("XAUUSD", price, ZERO_COST, 0, "MARKET");
  if (
    est.spread !== 0 ||
    est.roundTripCost !== 0 ||
    est.perSideSlippage !== 0 ||
    est.entryEmbeddedCost !== 0 ||
    est.remainingExitCost !== 0
  ) {
    throw new Error(`ZERO_COST_VIOLATION[${label}]: ${JSON.stringify(est)}`);
  }
}

function makeZeroOverrides(base: StrategyExperimentConfig): StrategyExperimentConfig {
  const copy: StrategyExperimentConfig = { ...base };
  delete copy.costPreset;
  delete copy.signalGateReferenceCostPreset;
  return copy;
}

const round = (v: number, dp = 4) => {
  const f = 10 ** dp;
  return Math.round(v * f) / f;
};
const utcDayKey = (ts: number) => new Date(ts).toISOString().slice(0, 10);
const utcMonthKey = (ts: number) => new Date(ts).toISOString().slice(0, 7);

function seededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x1_000_0000;
  };
}

function loadCandles(db: Database.Database, startMs: number, endMs: number): Candle[] {
  const rows = db
    .prepare(
      `SELECT time, open, high, low, close, volume FROM candles_cache
       WHERE instrument='XAUUSD' AND time >= ? AND time <= ?
       ORDER BY time ASC`
    )
    .all(startMs, endMs) as Candle[];
  return rows.map((r) => ({ ...r, completeness: 1 }));
}

function computeEligibleStats(bars: Candle[], ws: number, we: number) {
  const days = new Set<string>();
  const presentMins = new Set<number>();
  for (const b of bars) {
    if (b.time < ws || b.time > we) continue;
    if (!isXauMarketClosedUtc(b.time)) {
      const d = new Date(b.time);
      const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
      if (mins >= 390 && mins < 1050) {
        days.add(utcDayKey(b.time));
        presentMins.add(Math.floor(b.time / 60_000) * 60_000);
      }
    }
  }
  const expected = days.size * 660;
  const missing = Math.max(0, expected - presentMins.size);
  return { eligibleDays: [...days].sort(), expectedSessionMins: expected, presentSessionMins: presentMins.size, missingSessionMins: missing };
}

function findBarIdxAtOrAfter(bars: readonly Candle[], targetMs: number): number {
  let lo = 0, hi = bars.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].time >= targetMs) { ans = mid; hi = mid - 1; } else { lo = mid + 1; }
  }
  return ans;
}

function findBarIdxBefore(bars: readonly Candle[], targetMs: number): number {
  let lo = 0, hi = bars.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].time < targetMs) { ans = mid; lo = mid + 1; } else { hi = mid - 1; }
  }
  return ans;
}

function aggregateBars(bars1m: readonly Candle[], tfMs: number): Candle[] {
  const out: Candle[] = [];
  let cur: Candle | null = null;
  let curBucket = -1;
  let count = 0;
  const expected = tfMs / 60_000;
  for (const b of bars1m) {
    const bucket = Math.floor(b.time / tfMs) * tfMs;
    if (bucket !== curBucket) {
      if (cur) { cur.completeness = Math.min(1, count / expected); out.push(cur); }
      curBucket = bucket;
      count = 1;
      cur = { time: bucket, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, completeness: 1 };
    } else if (cur) {
      if (b.high > cur.high) cur.high = b.high;
      if (b.low < cur.low) cur.low = b.low;
      cur.close = b.close;
      cur.volume += b.volume;
      count += 1;
    }
  }
  if (cur) { cur.completeness = Math.min(1, count / expected); out.push(cur); }
  return out;
}

function classifySwingStructure(
  candles: readonly Candle[],
  tf: "15m" | "1h"
): "BULL" | "BEAR" | "MIXED" | "RANGE" | "INSUFFICIENT" {
  if (candles.length < 15) return "INSUFFICIENT";
  const slice = candles.length > 120 ? candles.slice(-120) : candles;
  const pivots = findCausalConfirmedPivots(slice, tf, 2, 2);
  const highs = pivots.filter((p) => p.type === "HIGH");
  const lows = pivots.filter((p) => p.type === "LOW");
  if (highs.length < 2 || lows.length < 2) return "INSUFFICIENT";
  const hh = highs[highs.length - 1].price > highs[highs.length - 2].price;
  const hl = lows[lows.length - 1].price > lows[lows.length - 2].price;
  const lh = highs[highs.length - 1].price < highs[highs.length - 2].price;
  const ll = lows[lows.length - 1].price < lows[lows.length - 2].price;
  if (hh && hl) return "BULL";
  if (lh && ll) return "BEAR";
  if (hh && ll) return "MIXED";
  return "RANGE";
}

function inXauActiveSession(ts: number): boolean {
  if (isXauMarketClosedUtc(ts)) return false;
  if (isUsMacro0830EtWindowIntl(ts)) return false;
  const d = new Date(ts);
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  return mins >= 390 && mins < 1050; // 06:30 - 17:30 UTC
}

function simZeroCostTrade(params: {
  direction: Direction;
  fillPrice: number;
  stopLoss: number;
  takeProfit: number;
  fillBarIdx: number;
  bars1m: readonly Candle[];
  overrides: StrategyExperimentConfig;
  opposingPrice: number | null;
  defendedLevel: number | null;
}) {
  const { direction, fillPrice, stopLoss, takeProfit, fillBarIdx, bars1m, overrides, opposingPrice, defendedLevel } = params;
  const isLong = direction === "LONG";
  const risk = Math.max(isLong ? fillPrice - stopLoss : stopLoss - fillPrice, 1e-6);
  let mfeR = 0, maeR = 0;
  let adv05BeforeTp = false;
  let oppHitBeforeTp = false;
  let invalidationPreSl = false;
  let invalidationOnSl = false;
  let invalidationBarOffset: number | null = null;
  let first1R: "HIT_PLUS_1R" | "HIT_MINUS_1R" | "NEITHER" | "SAME_BAR_AMBIGUOUS" | "MISSING_DATA" = "NEITHER";
  let seen60 = 0;
  let expected60Missing = false;
  let exitIdx = bars1m.length - 1;
  let exitPrice = bars1m[exitIdx].close;
  let exitReason: "TP" | "SL" | "ROLLOVER_FLAT" | "WEEKEND_FLAT" | "OPEN_AT_END" = "OPEN_AT_END";
  let gappedStop = false;

  for (let i = fillBarIdx; i < bars1m.length; i++) {
    const b = bars1m[i];
    const barsHeld = i - fillBarIdx + 1;
    if (i > fillBarIdx && b.time - bars1m[i - 1].time > 60_000 && barsHeld <= 60) {
      expected60Missing = true;
    }

    // Track 60 tradable-minute diagnostic: +1R vs -1R first
    if (first1R === "NEITHER" && seen60 < 60) {
      seen60++;
      const hitP1 = isLong ? b.high >= fillPrice + risk : b.low <= fillPrice - risk;
      const hitM1 = isLong ? b.low <= fillPrice - risk : b.high >= fillPrice + risk;
      if (hitP1 && hitM1) first1R = "SAME_BAR_AMBIGUOUS";
      else if (hitP1) first1R = "HIT_PLUS_1R";
      else if (hitM1) first1R = "HIT_MINUS_1R";
    }

    const fav = isLong ? (b.high - fillPrice) / risk : (fillPrice - b.low) / risk;
    const adv = isLong ? (fillPrice - b.low) / risk : (b.high - fillPrice) / risk;
    if (fav > mfeR) mfeR = fav;
    if (adv > maeR) maeR = adv;
    if (adv >= 0.5) adv05BeforeTp = true;

    if (opposingPrice !== null) {
      const hitOpp = isLong ? b.high >= opposingPrice : b.low <= opposingPrice;
      const isBeforeTp = isLong ? opposingPrice < takeProfit : opposingPrice > takeProfit;
      if (hitOpp && isBeforeTp) oppHitBeforeTp = true;
    }

    if (defendedLevel !== null && invalidationBarOffset === null) {
      const closedBeyond = isLong ? b.close < defendedLevel : b.close > defendedLevel;
      if (closedBeyond) invalidationBarOffset = barsHeld;
    }

    // Forced flat at bar OPEN (matches sim-helpers.ts:453)
    const forced = checkForcedFlatExit("XAUUSD", b.time, overrides);
    if (forced) {
      const gapS = isLong ? b.open <= stopLoss : b.open >= stopLoss;
      if (gapS) {
        exitIdx = i; exitPrice = b.open; exitReason = "SL"; gappedStop = true;
        if (invalidationBarOffset !== null) {
          if (invalidationBarOffset < barsHeld) invalidationPreSl = true;
          else if (invalidationBarOffset === barsHeld) invalidationOnSl = true;
        }
      } else {
        exitIdx = i; exitPrice = b.open; exitReason = forced;
      }
      break;
    }

    // Adverse gap through stop
    const gapS = isLong ? b.open <= stopLoss : b.open >= stopLoss;
    if (gapS) {
      exitIdx = i; exitPrice = b.open; exitReason = "SL"; gappedStop = true;
      if (invalidationBarOffset !== null) {
        if (invalidationBarOffset < barsHeld) invalidationPreSl = true;
        else if (invalidationBarOffset === barsHeld) invalidationOnSl = true;
      }
      break;
    }

    // Conservative SL before TP
    const hitS = isLong ? b.low <= stopLoss : b.high >= stopLoss;
    if (hitS) {
      exitIdx = i; exitPrice = stopLoss; exitReason = "SL";
      if (invalidationBarOffset !== null) {
        if (invalidationBarOffset < barsHeld) invalidationPreSl = true;
        else if (invalidationBarOffset === barsHeld) invalidationOnSl = true;
      }
      break;
    }

    const hitT = isLong ? b.high >= takeProfit : b.low <= takeProfit;
    if (hitT) {
      exitIdx = i; exitPrice = takeProfit; exitReason = "TP";
      if (invalidationBarOffset !== null && invalidationBarOffset <= barsHeld) {
        invalidationPreSl = true;
      }
      break;
    }
  }

  if (first1R === "NEITHER" && (seen60 < 60 || expected60Missing)) {
    first1R = "MISSING_DATA";
  }

  const netR = round((isLong ? exitPrice - fillPrice : fillPrice - exitPrice) / risk, 4);
  const outcome: "WIN" | "LOSS" | "FLAT" | "OPEN_AT_END" =
    exitReason === "OPEN_AT_END" ? "OPEN_AT_END" : netR > 1e-6 ? "WIN" : netR < -1e-6 ? "LOSS" : "FLAT";

  // Hindsight 4-hour post-SL check (capped at 17:30 UTC same day)
  let tpWithin4hAfterSl: boolean | null = null;
  let interveningFreshBreak: boolean | null = null;
  let postSlCensored = false;
  if (exitReason === "SL") {
    const slTime = bars1m[exitIdx].time;
    const d = new Date(slTime);
    const sessionEndMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 17, 30, 0);
    const capMs = Math.min(slTime + 4 * H1_MS, sessionEndMs);
    let maxAdvAfterSl = 0;
    let reachedTp = false;
    let sawGap = false;
    for (let k = exitIdx + 1; k < bars1m.length; k++) {
      const bk = bars1m[k];
      if (bk.time > capMs) break;
      if (bk.time - bars1m[k - 1].time > 180_000) sawGap = true;
      const advAfter = isLong ? (stopLoss - bk.low) / risk : (bk.high - stopLoss) / risk;
      if (advAfter > maxAdvAfterSl) maxAdvAfterSl = advAfter;
      const hitTp = isLong ? bk.high >= takeProfit : bk.low <= takeProfit;
      if (hitTp) { reachedTp = true; break; }
    }
    if (capMs <= slTime || exitIdx + 1 >= bars1m.length || sawGap) postSlCensored = true;
    tpWithin4hAfterSl = reachedTp;
    interveningFreshBreak = maxAdvAfterSl >= 0.5;
  }

  return {
    exitTimeMs: bars1m[exitIdx].time + (exitReason === "ROLLOVER_FLAT" || exitReason === "WEEKEND_FLAT" || gappedStop ? 0 : 60_000),
    exitPrice: round(exitPrice, 2),
    exitReason,
    outcome,
    netR,
    barsHeld: exitIdx - fillBarIdx + 1,
    mfeR: round(mfeR, 2),
    maeR: round(maeR, 2),
    adv05BeforeTp,
    oppHitBeforeTp,
    invalidationPreSl,
    invalidationOnSl,
    invalidationBarOffset,
    first1R,
    gappedStop,
    tpWithin4hAfterSl,
    interveningFreshBreak,
    postSlCensored,
  };
}

interface SimTrade {
  id: string;
  windowId: string;
  arm: "A" | "B";
  source: "NORMAL_C1" | "EARLY_P1_1M";
  playbookId: string;
  direction: Direction;
  session: string;
  bucketStartMs: number;
  decisionTimeMs: number;
  fillTimeMs: number;
  exitTimeMs: number;
  fillPrice: number;
  stopLoss: number;
  takeProfit: number;
  exitPrice: number;
  exitReason: string;
  outcome: "WIN" | "LOSS" | "FLAT";
  netR: number;
  barsHeld: number;
  convictionScore: number;
  setupGrade: string;
  dayKey: string;
  monthKey: string;
  mfeR: number;
  maeR: number;
  adv05BeforeTp: boolean;
  oppHitBeforeTp: boolean;
  invalidationPreSl: boolean;
  invalidationOnSl: boolean;
  invalidationBarOffset: number | null;
  first1R: string;
  gappedStop: boolean;
  tpWithin4hAfterSl: boolean | null;
  interveningFreshBreak: boolean | null;
  postSlCensored: boolean;
  // Pre-entry diagnostic fields
  h1Struct: string;
  m15Struct: string;
  emaDistAtrSigned: number;
  emaDistAtrAbs: number;
  chasedDisplacement: boolean;
  minsFromFirstPullback: number | null;
  moveFromFirstPullbackAtr: number | null;
  slBeyondStructuralExtreme: boolean;
  opposingSpaceR: number | null;
  opposingStatus: string;
  defendedLevelKind: string;
  defendedLevelPrice: number;
  triggerBarRangeAtr: number;
  bodyRatio: number;
  rejectionWickRatio: number | null;
  sweepDepthAtr: number | null;
  missing1mLast60m: number;
  adrUsedPct: number;
}

interface ChartSnapshot {
  trade: SimTrade;
  candles: Candle[];
  ema20AtEntry: number | null;
  label: string;
}

function runChronologicalPortfolio(params: {
  arm: "A" | "B";
  windowId: string;
  bars1m: readonly Candle[];
  candidates: Array<{
    id: string;
    source: "NORMAL_C1" | "EARLY_P1_1M";
    playbookId: string;
    direction: Direction;
    session: string;
    bucketStartMs: number;
    decisionTimeMs: number;
    stopLoss: number;
    takeProfit: number;
    convictionScore: number;
    setupGrade: string;
    opposingPrice: number | null;
    opposingSpaceR: number | null;
    opposingStatus: string;
    defendedLevelKind: string;
    defendedLevelPrice: number;
    h1Struct: string;
    m15Struct: string;
    emaDistAtrSigned: number;
    emaDistAtrAbs: number;
    chasedDisplacement: boolean;
    minsFromFirstPullback: number | null;
    moveFromFirstPullbackAtr: number | null;
    slBeyondStructuralExtreme: boolean;
    triggerBarRangeAtr: number;
    bodyRatio: number;
    rejectionWickRatio: number | null;
    sweepDepthAtr: number | null;
    missing1mLast60m: number;
    adrUsedPct: number;
    atrRatio: number;
    ema20AtEntry: number | null;
  }>;
  overrides: StrategyExperimentConfig;
}) {
  const { arm, windowId, bars1m, candidates, overrides } = params;
  // Sort chronologically; on same decisionTimeMs, prefer EARLY_P1_1M before NORMAL_C1
  const sorted = [...candidates].sort((a, b) =>
    a.decisionTimeMs !== b.decisionTimeMs
      ? a.decisionTimeMs - b.decisionTimeMs
      : a.source === b.source ? a.id.localeCompare(b.id) : a.source === "EARLY_P1_1M" ? -1 : 1
  );

  const takenP1Buckets = new Set<number>();
  const trades: SimTrade[] = [];
  let busyUntilMs = -1;
  let curDay = "";
  let tToday = 0;
  let dPnl = 0;
  let consecL = 0;
  let lastExitMs = -1;
  let lastOut: "WIN" | "LOSS" | "FLAT" | null = null;
  let uniqueApprovals = 0;
  const approvedByDay = new Map<string, number>();
  let skippedBusy = 0, skippedRisk = 0, skippedDedup = 0, skippedUnfilled = 0;
  const earlyOnlyIds: string[] = [];
  const normalBucketP1Ids = new Set(candidates.filter((c) => c.source === "NORMAL_C1" && c.playbookId === "TREND_VALUE_PULLBACK").map((c) => c.bucketStartMs));

  for (const c of sorted) {
    // Prevent duplicate P1 on the same 5m bucket
    if (arm === "B" && c.playbookId === "TREND_VALUE_PULLBACK" && takenP1Buckets.has(c.bucketStartMs)) {
      skippedDedup++;
      continue;
    }

    const fillIdx = findBarIdxAtOrAfter(bars1m, c.decisionTimeMs);
    if (fillIdx < 0 || bars1m[fillIdx].time - c.decisionTimeMs > 15 * 60_000) {
      skippedUnfilled++;
      continue;
    }
    const fillBar = bars1m[fillIdx];
    const fillPrice = fillBar.open; // Zero-cost exact raw open!
    const dk = utcDayKey(fillBar.time);
    if (dk !== curDay) { curDay = dk; tToday = 0; dPnl = 0; consecL = 0; }

    // Count unique approvals passing policy
    uniqueApprovals++;
    approvedByDay.set(dk, (approvedByDay.get(dk) ?? 0) + 1);

    if (c.decisionTimeMs < busyUntilMs || fillBar.time < busyUntilMs) {
      skippedBusy++;
      continue;
    }
    let blocked = false;
    if (tToday >= 4) blocked = true;
    else if (dPnl <= -1.5) blocked = true;
    else if (consecL >= 3) blocked = true;
    else if (lastExitMs > 0 && lastOut !== null) {
      const cd = lastOut === "LOSS" ? 20 : 10;
      if (fillBar.time - lastExitMs < cd * 60_000) blocked = true;
    }
    if (blocked) { skippedRisk++; continue; }

    // Validate stop/TP ordering on exact fillPrice
    const risk = c.direction === "LONG" ? fillPrice - c.stopLoss : c.stopLoss - fillPrice;
    const reward = c.direction === "LONG" ? c.takeProfit - fillPrice : fillPrice - c.takeProfit;
    if (!(risk > 0.01) || !(reward > 0)) { skippedUnfilled++; continue; }

    const sim = simZeroCostTrade({
      direction: c.direction,
      fillPrice,
      stopLoss: c.stopLoss,
      takeProfit: c.takeProfit,
      fillBarIdx: fillIdx,
      bars1m,
      overrides,
      opposingPrice: c.opposingPrice,
      defendedLevel: c.defendedLevelPrice,
    });
    if (sim.outcome === "OPEN_AT_END") continue;

    if (arm === "B" && c.source === "EARLY_P1_1M") {
      takenP1Buckets.add(c.bucketStartMs);
      if (!normalBucketP1Ids.has(c.bucketStartMs)) earlyOnlyIds.push(c.id);
    }

    const tr: SimTrade = {
      id: c.id,
      windowId,
      arm,
      source: c.source,
      playbookId: c.playbookId,
      direction: c.direction,
      session: c.session,
      bucketStartMs: c.bucketStartMs,
      decisionTimeMs: c.decisionTimeMs,
      fillTimeMs: fillBar.time,
      exitTimeMs: sim.exitTimeMs,
      fillPrice: round(fillPrice, 2),
      stopLoss: c.stopLoss,
      takeProfit: c.takeProfit,
      exitPrice: sim.exitPrice,
      exitReason: sim.exitReason,
      outcome: sim.outcome,
      netR: sim.netR,
      barsHeld: sim.barsHeld,
      convictionScore: c.convictionScore,
      setupGrade: c.setupGrade,
      dayKey: dk,
      monthKey: utcMonthKey(fillBar.time),
      mfeR: sim.mfeR,
      maeR: sim.maeR,
      adv05BeforeTp: sim.adv05BeforeTp,
      oppHitBeforeTp: sim.oppHitBeforeTp,
      invalidationPreSl: sim.invalidationPreSl,
      invalidationOnSl: sim.invalidationOnSl,
      invalidationBarOffset: sim.invalidationBarOffset,
      first1R: sim.first1R,
      gappedStop: sim.gappedStop,
      tpWithin4hAfterSl: sim.tpWithin4hAfterSl,
      interveningFreshBreak: sim.interveningFreshBreak,
      postSlCensored: sim.postSlCensored,
      h1Struct: c.h1Struct,
      m15Struct: c.m15Struct,
      emaDistAtrSigned: c.emaDistAtrSigned,
      emaDistAtrAbs: c.emaDistAtrAbs,
      chasedDisplacement: c.chasedDisplacement,
      minsFromFirstPullback: c.minsFromFirstPullback,
      moveFromFirstPullbackAtr: c.moveFromFirstPullbackAtr,
      slBeyondStructuralExtreme: c.slBeyondStructuralExtreme,
      opposingSpaceR: c.opposingSpaceR,
      opposingStatus: c.opposingStatus,
      defendedLevelKind: c.defendedLevelKind,
      defendedLevelPrice: c.defendedLevelPrice,
      triggerBarRangeAtr: c.triggerBarRangeAtr,
      bodyRatio: c.bodyRatio,
      rejectionWickRatio: c.rejectionWickRatio,
      sweepDepthAtr: c.sweepDepthAtr,
      missing1mLast60m: c.missing1mLast60m,
      adrUsedPct: c.adrUsedPct,
    };
    trades.push(tr);
    busyUntilMs = sim.exitTimeMs;
    tToday++;
    dPnl += sim.netR;
    lastExitMs = sim.exitTimeMs;
    lastOut = sim.outcome;
    if (sim.outcome === "LOSS") consecL++;
    else if (sim.outcome === "WIN") consecL = 0;
  }

  return {
    trades,
    uniqueApprovals,
    approvedByDay: Object.fromEntries(approvedByDay.entries()),
    skippedBusy,
    skippedRisk,
    skippedDedup,
    skippedUnfilled,
    earlyOnlyCount: earlyOnlyIds.length,
  };
}

function runSingleWindow(windowId: string): void {
  assertZeroCostRuntime(`init_${windowId}`);
  const win = WINDOWS.find((w) => w.id === windowId);
  if (!win) throw new Error(`Unknown window ${windowId}`);
  const ws = Date.parse(`${win.startIso}T00:00:00.000Z`);
  const we = Date.parse(`${win.endIso}T23:59:59.999Z`);
  const db = new Database(ARCHIVE_PATH, { readonly: true });
  const postReserve = db
    .prepare("SELECT COUNT(*) as n FROM candles_cache WHERE instrument='XAUUSD' AND time > ?")
    .get(Date.parse("2026-12-30T23:59:59.999Z")) as { n: number };
  if (postReserve.n !== 0) {
    throw new Error(`FORWARD_RESERVE_GUARD: found ${postReserve.n} rows after 2026-12-30!`);
  }
  const bars = loadCandles(db, ws - WARMUP_DAYS * DAY_MS, we);
  db.close();

  const eligStats = computeEligibleStats(bars, ws, we);
  const b0Prof = resolveScalpProfile("XAUUSD", "V4_5_COMPOUNDER");
  const c1Prof = resolveScalpProfile("XAUUSD", "C1_SELECTIVE_LIQUIDITY");
  const b0Overrides = makeZeroOverrides(b0Prof.overrides);
  const c1Overrides = makeZeroOverrides(c1Prof.overrides);
  const policy = c1Overrides.autoApprovePolicy ?? "AUTO_A_PLUS_PLUS_HIGH_ATR";

  // 1. Run zero-cost B0 (diagnostic control)
  const b0Res = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD", mode: "SCALP", candles1m: bars, analysisStartMs: ws, analysisEndMs: we,
    riskPctOverride: 0.25, costModel: ZERO_COST, strategyOverrides: b0Overrides,
    autoApprovePolicy: b0Overrides.autoApprovePolicy ?? "AUTO_A_PLUS_PLUS_HIGH_ATR",
  });
  // Verify zero cost survived all B0 defaults
  for (const s of b0Res.signals) {
    if (s.liveSpread !== 0 || s.estimatedRoundTripCost !== 0) {
      throw new Error(`B0_ZERO_COST_LEAK: ${s.id} spread=${s.liveSpread} cost=${s.estimatedRoundTripCost}`);
    }
  }
  const b0Phys = new Map(b0Res.signalPhysics.map((p) => [p.dossierId, p]));
  const b0Trades = b0Res.signals
    .map((d) => ({ d, p: b0Phys.get(d.id) }))
    .filter(({ p }) => p && p.fillTime !== null && p.exitTime !== null && p.netR !== null && (p.simStatus === "WIN" || p.simStatus === "LOSS" || p.simStatus === "BREAKEVEN"))
    .map(({ d, p }) => ({
      id: d.id, windowId, playbookId: d.playbookId ?? "B0", direction: d.direction,
      outcome: p!.netR! > 1e-6 ? "WIN" : p!.netR! < -1e-6 ? "LOSS" : "FLAT",
      exitReason: p!.exitReason ?? p!.simStatus,
      netR: round(p!.netR!, 4),
      dayKey: utcDayKey(p!.fillTime!),
      exitTimeMs: p!.exitTime!,
    }));

  // 2. Run zero-cost C1 (Arm A primary reference)
  const c1Res = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD", mode: "SCALP", candles1m: bars, analysisStartMs: ws, analysisEndMs: we,
    riskPctOverride: 0.25, costModel: ZERO_COST, strategyOverrides: c1Overrides, autoApprovePolicy: policy,
  });
  for (const s of c1Res.signals) {
    if (s.liveSpread !== 0 || s.estimatedRoundTripCost !== 0) {
      throw new Error(`C1_ZERO_COST_LEAK: ${s.id} spread=${s.liveSpread} cost=${s.estimatedRoundTripCost}`);
    }
    if (Math.abs(s.grossRR - s.netRR) > 0.02) {
      throw new Error(`C1_GROSS_NET_MISMATCH: ${s.id} grossRR=${s.grossRR} netRR=${s.netRR}`);
    }
  }
  // Confirm zero warmup leakage
  const warmupC1 = c1Res.signals.filter((s) => s.triggerCandleTime < ws).length;
  if (warmupC1 !== 0) throw new Error(`WARMUP_LEAK: ${warmupC1} signals before ws`);

  const ctxRun = annotateSignalsWithMarketContextStream({ instrument: "XAUUSD", candles1m: bars, dossiers: c1Res.signals });
  const c1Phys = new Map(c1Res.signalPhysics.map((p) => [p.dossierId, p]));

  // Aggregate 5m, 15m, 1h bars strictly causally
  const bars5m = aggregateBars(bars, M5_MS);
  const bars15m = aggregateBars(bars, M15_MS);
  const bars1h = aggregateBars(bars, H1_MS);

  // 3. Causal prefix-truncation test on 4 real C1 opportunities per window
  const prefixChecks: Array<{ id: string; match: boolean; note: string }> = [];
  const sampleTargets = c1Res.signals.filter((d) => isDossierAdmittedByPolicy(d, policy) && d.deskStatus !== "OVERLAP_INFO");
  const picks = [
    sampleTargets.find((d) => d.playbookId === "TREND_VALUE_PULLBACK" && d.direction === "LONG"),
    sampleTargets.find((d) => d.playbookId === "TREND_VALUE_PULLBACK" && d.direction === "SHORT"),
    sampleTargets.find((d) => d.playbookId === "RANGE_SWEEP_REVERSION" && d.direction === "LONG"),
    sampleTargets.find((d) => d.playbookId === "RANGE_SWEEP_REVERSION" && d.direction === "SHORT"),
  ].filter((x): x is TradeDossier => Boolean(x));

  for (const tgt of picks) {
    const confirmClose = tgt.triggerCandleTime + TF_MS[tgt.triggerTimeframe];
    const cutBars = bars.filter((b) => b.time < confirmClose);
    const truncRes = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD", mode: "SCALP", candles1m: cutBars,
      analysisStartMs: Math.max(ws, confirmClose - 2 * DAY_MS), analysisEndMs: confirmClose - 1,
      riskPctOverride: 0.25, costModel: ZERO_COST, strategyOverrides: c1Overrides, autoApprovePolicy: policy,
    });
    const found = truncRes.signals.find((s) => s.id === tgt.id);
    const match = Boolean(
      found &&
      found.direction === tgt.direction &&
      found.playbookId === tgt.playbookId &&
      found.stopLoss === tgt.stopLoss &&
      found.takeProfit === tgt.takeProfit &&
      found.convictionScore === tgt.convictionScore &&
      found.setupGrade === tgt.setupGrade
    );
    prefixChecks.push({ id: tgt.id, match, note: found ? "EXACT_MATCH" : "MISSING_IN_TRUNCATED" });
  }

  // 4. Build Arm A approved candidates with rich pre-entry diagnostics
  const approvedA = c1Res.signals
    .filter((d) => isDossierAdmittedByPolicy(d, policy) && d.deskStatus !== "OVERLAP_INFO")
    .sort((a, b) => a.triggerCandleTime - b.triggerCandleTime);

  const armACandidates = approvedA.map((d) => {
    const confirmCloseMs = d.triggerCandleTime + M5_MS;
    const m5IdxEnd = findBarIdxBefore(bars5m, confirmCloseMs);
    const m15IdxEnd = findBarIdxBefore(bars15m, confirmCloseMs);
    const h1IdxEnd = findBarIdxBefore(bars1h, confirmCloseMs);
    const m5Slice = m5IdxEnd >= 0 ? bars5m.slice(Math.max(0, m5IdxEnd - 80), m5IdxEnd + 1) : [];
    const m15Slice = m15IdxEnd >= 0 ? bars15m.slice(Math.max(0, m15IdxEnd - 80), m15IdxEnd + 1) : [];
    const h1Slice = h1IdxEnd >= 0 ? bars1h.slice(Math.max(0, h1IdxEnd - 80), h1IdxEnd + 1) : [];

    const trigAtr = getLatestAtr(m5Slice, 14) ?? 1;
    const trigEma20 = getLatestEma(m5Slice, 20) ?? d.intendedEntry;
    const isLong = d.direction === "LONG";
    const emaDistAtrSigned = round((isLong ? d.intendedEntry - trigEma20 : trigEma20 - d.intendedEntry) / trigAtr, 3);
    const emaDistAtrAbs = round(Math.abs(emaDistAtrSigned), 3);

    // Distance/time from first pullback/sweep bar in prior 6 5m bars
    let firstPbIdx = -1;
    const startPb = Math.max(0, m5Slice.length - 6);
    for (let i = startPb; i < m5Slice.length; i++) {
      const bm = m5Slice[i];
      if (d.playbookId === "TREND_VALUE_PULLBACK") {
        if (isLong ? bm.low <= trigEma20 + 0.3 * trigAtr : bm.high >= trigEma20 - 0.3 * trigAtr) {
          firstPbIdx = i; break;
        }
      } else {
        if (isLong ? bm.low <= d.magnetPrice : bm.high >= d.magnetPrice) {
          firstPbIdx = i; break;
        }
      }
    }
    const minsFromFirstPullback = firstPbIdx >= 0 ? (m5Slice.length - 1 - firstPbIdx) * 5 : null;
    const moveFromFirstPullbackAtr =
      firstPbIdx >= 0
        ? round((isLong ? d.intendedEntry - m5Slice[firstPbIdx].low : m5Slice[firstPbIdx].high - d.intendedEntry) / trigAtr, 3)
        : null;

    // Structural extreme known at entry (last 3 closed 5m bars)
    const last3 = m5Slice.slice(-3);
    const knownExtreme =
      last3.length > 0
        ? isLong ? Math.min(...last3.map((b) => b.low)) : Math.max(...last3.map((b) => b.high))
        : d.stopLoss;
    const slBeyondStructuralExtreme = isLong ? d.stopLoss < knownExtreme : d.stopLoss > knownExtreme;

    const mc = ctxRun.assessmentsById.get(d.id);
    const oppStatus = mc?.correctedSpaceStatus ?? "UNMAPPED";
    const oppPrice = oppStatus === "MAPPED" ? mc?.correctedNearestTarget?.price ?? null : null;
    const oppSpaceR = mc?.correctedAvailableSpaceR ?? null;

    return {
      id: d.id,
      source: "NORMAL_C1" as "NORMAL_C1" | "EARLY_P1_1M",
      playbookId: d.playbookId ?? "UNKNOWN",
      direction: d.direction,
      session: d.session,
      bucketStartMs: d.triggerCandleTime,
      decisionTimeMs: confirmCloseMs,
      stopLoss: d.stopLoss,
      takeProfit: d.takeProfit,
      convictionScore: d.convictionScore ?? 0,
      setupGrade: d.setupGrade ?? "A",
      opposingPrice: oppPrice,
      opposingSpaceR: oppSpaceR !== null ? round(oppSpaceR, 2) : null,
      opposingStatus: oppStatus,
      defendedLevelKind: d.magnetSwept,
      defendedLevelPrice: d.magnetPrice,
      h1Struct: classifySwingStructure(h1Slice, "1h"),
      m15Struct: classifySwingStructure(m15Slice, "15m"),
      emaDistAtrSigned,
      emaDistAtrAbs,
      chasedDisplacement: (d.triggerBarRangeAtr ?? 0) >= 1.5 || emaDistAtrSigned >= 1.0,
      minsFromFirstPullback,
      moveFromFirstPullbackAtr,
      slBeyondStructuralExtreme,
      triggerBarRangeAtr: d.triggerBarRangeAtr ?? 0,
      bodyRatio: d.bodyRatio ?? 0,
      rejectionWickRatio: d.rejectionWickRatio ?? null,
      sweepDepthAtr: d.sweepDepthAtr ?? null,
      missing1mLast60m: d.missing1mLast60m ?? 0,
      adrUsedPct: round((d.psychologyContext?.adrUsedPct ?? 0) * 100, 1),
      atrRatio: d.atrRatio,
      ema20AtEntry: round(trigEma20, 2),
    };
  });

  // 5. Missed-trades shadow simulation (pendingReview + overlapSkipped + rejected candidates w/ complete causal entry/SL/TP)
  const missedFunnel = {
    detectedCandidates: c1Res.analysisStats.pipelineCounts?.detectedCandidates ?? c1Res.candidates.length,
    emittedSignals: c1Res.signals.length,
    approvedTotalInclOverlap: c1Res.analysisStats.pipelineCounts?.approvedSignals ?? approvedA.length,
    approvedUniqueNonOverlap: approvedA.length,
    overlapInfo: c1Res.signals.filter((d) => d.deskStatus === "OVERLAP_INFO").length,
    pendingReview: c1Res.signals.filter((d) => !isDossierAdmittedByPolicy(d, policy)).length,
    rejectedCandidates: c1Res.candidates.filter((c) => c.status !== "CONFIRMED_SIGNAL").length,
  };
  const shadowResults: Array<{ group: string; outcome: string; netR: number }> = [];
  for (const d of c1Res.signals) {
    const isApp = isDossierAdmittedByPolicy(d, policy) && d.deskStatus !== "OVERLAP_INFO";
    if (isApp) continue;
    const grp = d.deskStatus === "OVERLAP_INFO" ? "OVERLAP_INFO" : "PENDING_REVIEW";
    if (!(d.intendedEntry > 0 && d.stopLoss > 0 && d.takeProfit > 0)) {
      shadowResults.push({ group: grp, outcome: "UNKNOWN", netR: 0 });
      continue;
    }
    const fi = findBarIdxAtOrAfter(bars, d.triggerCandleTime + M5_MS);
    if (fi < 0) { shadowResults.push({ group: grp, outcome: "UNKNOWN", netR: 0 }); continue; }
    const sim = simZeroCostTrade({
      direction: d.direction, fillPrice: bars[fi].open, stopLoss: d.stopLoss, takeProfit: d.takeProfit,
      fillBarIdx: fi, bars1m: bars, overrides: c1Overrides, opposingPrice: null, defendedLevel: d.magnetPrice,
    });
    shadowResults.push({ group: grp, outcome: sim.outcome, netR: sim.netR });
  }
  const rejectedIncompleteCount = c1Res.candidates.filter((c) => c.status !== "CONFIRMED_SIGNAL").length;

  // 6. Generate Arm B Early-1m-P1 Candidates (STRICTLY causal from completed pre-bucket 5m/15m/1h bars!)
  const earlyP1Candidates: typeof armACandidates = [];
  // Index 1m bars by 5m bucket
  const buckets = new Map<number, Candle[]>();
  for (const b of bars) {
    if (b.time < ws || b.time > we) continue;
    const bs = Math.floor(b.time / M5_MS) * M5_MS;
    const arr = buckets.get(bs);
    if (arr) arr.push(b); else buckets.set(bs, [b]);
  }
  let earlyScannedBuckets = 0, earlyTriggeredRaw = 0, earlyRejectedStopBounds = 0, earlyRejectedSession = 0, earlyRejectedMissing = 0;

  for (const [bucketStartMs, m1s] of [...buckets.entries()].sort((a, b) => a[0] - b[0])) {
    if (m1s.length < 2) continue;
    // Freeze state strictly BEFORE bucketStartMs!
    const m5End = findBarIdxBefore(bars5m, bucketStartMs);
    const m15End = findBarIdxBefore(bars15m, bucketStartMs);
    const h1End = findBarIdxBefore(bars1h, bucketStartMs);
    if (m5End < 50 || m15End < 50 || h1End < 50) continue;

    const m5Pre = bars5m.slice(Math.max(0, m5End - 80), m5End + 1);
    const m15Pre = bars15m.slice(Math.max(0, m15End - 80), m15End + 1);
    const h1Pre = bars1h.slice(Math.max(0, h1End - 80), h1End + 1);
    const lastM5 = m5Pre[m5Pre.length - 1];

    const cls = classifyExecutionRegime({
      instrument: "XAUUSD", mode: "SCALP", barTimeMs: lastM5.time,
      contextCandles: m15Pre, macroCandles: h1Pre, lastTriggerBar: lastM5, strategyOverrides: c1Overrides,
    });
    if (cls.executionRegime !== "TREND_BULL" && cls.executionRegime !== "TREND_BEAR") continue;

    const trigAtr = getLatestAtr(m5Pre, 14);
    const trigEma20 = getLatestEma(m5Pre, 20);
    const trigEma50 = getLatestEma(m5Pre, 50);
    if (!trigAtr || trigAtr <= 0 || trigEma20 === null || trigEma50 === null) continue;
    earlyScannedBuckets++;

    const dir: Direction = cls.executionRegime === "TREND_BULL" ? "LONG" : "SHORT";
    const isLong = dir === "LONG";

    // Frozen rule: first closed 1m rejection bar i, then later closed 1m confirm bar j > i in SAME 5m bucket
    let rejIdx = -1, confIdx = -1;
    for (let i = 0; i < m1s.length - 1; i++) {
      const bi = m1s[i];
      const isRej = isLong
        ? bi.low <= trigEma20 && bi.close > trigEma20
        : bi.high >= trigEma20 && bi.close < trigEma20;
      if (!isRej) continue;
      for (let j = i + 1; j < m1s.length; j++) {
        const bj = m1s[j];
        const isConf = isLong ? bj.close > bi.high : bj.close < bi.low;
        if (isConf) { rejIdx = i; confIdx = j; break; }
      }
      if (confIdx >= 0) break;
    }
    if (confIdx < 0) continue;
    earlyTriggeredRaw++;

    const confBar = m1s[confIdx];
    const confCloseMs = confBar.time + 60_000;
    if (!inXauActiveSession(confCloseMs)) { earlyRejectedSession++; continue; }

    // Known extremes from last 2 completed pre-bucket 5m bars + closed 1m bars [0..confIdx]
    const prev2 = m5Pre.slice(-2);
    const closedM1UpToJ = m1s.slice(0, confIdx + 1);
    const swingExt = isLong
      ? Math.min(...prev2.map((b) => b.low), ...closedM1UpToJ.map((b) => b.low))
      : Math.max(...prev2.map((b) => b.high), ...closedM1UpToJ.map((b) => b.high));
    const entryEst = confBar.close;
    const rawSL = roundToTick(isLong ? swingExt - 0.4 * trigAtr : swingExt + 0.4 * trigAtr, 0.01);
    const minStop = 0.75 * trigAtr;
    const maxStop = 2.4 * trigAtr;
    let grossRisk = isLong ? entryEst - rawSL : rawSL - entryEst;
    if (grossRisk <= 0) { earlyRejectedStopBounds++; continue; }
    let sl = rawSL;
    if (grossRisk < minStop) {
      sl = roundToTick(isLong ? entryEst - minStop : entryEst + minStop, 0.01);
      grossRisk = isLong ? entryEst - sl : sl - entryEst;
    }
    if (grossRisk > maxStop) { earlyRejectedStopBounds++; continue; }
    const tp = roundToTick(isLong ? entryEst + 1.25 * grossRisk : entryEst - 1.25 * grossRisk, 0.01);

    // Next eligible 1m open must exist
    const nextIdx = findBarIdxAtOrAfter(bars, confCloseMs);
    if (nextIdx < 0 || bars[nextIdx].time - confCloseMs > 15 * 60_000) { earlyRejectedMissing++; continue; }

    const emaDistSigned = round((isLong ? entryEst - trigEma20 : trigEma20 - entryEst) / trigAtr, 3);
    earlyP1Candidates.push({
      id: `EARLY_P1_${dir}_${bucketStartMs}`,
      source: "EARLY_P1_1M",
      playbookId: "TREND_VALUE_PULLBACK",
      direction: dir,
      session: cls.regime.session,
      bucketStartMs,
      decisionTimeMs: confCloseMs,
      stopLoss: sl,
      takeProfit: tp,
      convictionScore: 85,
      setupGrade: "A+",
      opposingPrice: null,
      opposingSpaceR: null,
      opposingStatus: "UNMAPPED",
      defendedLevelKind: "P1_EARLY_1M_EMA20",
      defendedLevelPrice: roundToTick(trigEma20, 0.01),
      h1Struct: classifySwingStructure(h1Pre, "1h"),
      m15Struct: classifySwingStructure(m15Pre, "15m"),
      emaDistAtrSigned: emaDistSigned,
      emaDistAtrAbs: round(Math.abs(emaDistSigned), 3),
      chasedDisplacement: emaDistSigned >= 1.0,
      minsFromFirstPullback: confIdx - rejIdx,
      moveFromFirstPullbackAtr: round((isLong ? entryEst - m1s[rejIdx].low : m1s[rejIdx].high - entryEst) / trigAtr, 3),
      slBeyondStructuralExtreme: isLong ? sl < swingExt : sl > swingExt,
      triggerBarRangeAtr: round((confBar.high - confBar.low) / trigAtr, 3),
      bodyRatio: confBar.high > confBar.low ? round(Math.abs(confBar.close - confBar.open) / (confBar.high - confBar.low), 3) : 0,
      rejectionWickRatio: null,
      sweepDepthAtr: null,
      missing1mLast60m: 0,
      adrUsedPct: 0,
      atrRatio: round(cls.regime.atrRatio ?? 1, 2),
      ema20AtEntry: round(trigEma20, 2),
    });
  }

  // 7. Chronological Portfolio Replay for Arm A and Arm B
  const portA = runChronologicalPortfolio({ arm: "A", windowId, bars1m: bars, candidates: armACandidates, overrides: c1Overrides });
  const portB = runChronologicalPortfolio({ arm: "B", windowId, bars1m: bars, candidates: [...armACandidates, ...earlyP1Candidates], overrides: c1Overrides });

  // Capture candle snippets around 10 candidate trades per window for charts & trace
  const chartSnippets: Record<string, { candles: Candle[]; ema20AtEntry: number | null }> = {};
  const saveSnip = (tr: SimTrade) => {
    const startMs = tr.fillTimeMs - 45 * 60_000;
    const endMs = Math.min(tr.exitTimeMs + 15 * 60_000, we);
    const sIdx = findBarIdxAtOrAfter(bars, startMs);
    const eIdx = findBarIdxBefore(bars, endMs + 1);
    if (sIdx >= 0 && eIdx >= sIdx) {
      chartSnippets[tr.id] = {
        candles: bars.slice(sIdx, Math.min(eIdx + 1, sIdx + 160)),
        ema20AtEntry: armACandidates.find((c) => c.id === tr.id)?.ema20AtEntry ?? null,
      };
    }
  };
  // Keep representative winners/losers across playbooks/directions/sessions
  const usedKeys = new Set<string>();
  for (const tr of portA.trades) {
    const k = `${tr.playbookId}_${tr.direction}_${tr.session}_${tr.outcome}`;
    if (!usedKeys.has(k) && Object.keys(chartSnippets).length < 40) {
      usedKeys.add(k);
      saveSnip(tr);
    }
  }
  // Also keep first BUY & first SELL for trace + any P1 >= 1 ATR winner for counterexample
  const firstBuy = portA.trades.find((t) => t.direction === "LONG");
  const firstSell = portA.trades.find((t) => t.direction === "SHORT");
  const counterWin = portA.trades.find((t) => t.playbookId === "TREND_VALUE_PULLBACK" && t.emaDistAtrAbs >= 1.0 && t.outcome === "WIN");
  if (firstBuy) saveSnip(firstBuy);
  if (firstSell) saveSnip(firstSell);
  if (counterWin) saveSnip(counterWin);

  fs.mkdirSync(AUDIT_DIR, { recursive: true });
  const cachePath = path.join(AUDIT_DIR, `td-win-${windowId}.json`);
  fs.writeFileSync(cachePath, JSON.stringify({
    windowId,
    eligStats,
    b0Trades,
    c1RefExecutedCount: [...c1Phys.values()].filter((p) => p.simStatus === "WIN" || p.simStatus === "LOSS" || p.simStatus === "BREAKEVEN").length,
    c1RefNetR: round([...c1Phys.values()].filter((p) => p.netR !== null).reduce((s, p) => s + (p.netR ?? 0), 0), 4),
    prefixChecks,
    missedFunnel,
    shadowResults,
    rejectedIncompleteCount,
    earlyStats: { earlyScannedBuckets, earlyTriggeredRaw, earlyRejectedSession, earlyRejectedStopBounds, earlyRejectedMissing, earlyCandidatesCount: earlyP1Candidates.length },
    portA,
    portB,
    chartSnippets,
  }));
  console.log(`[td][${windowId}] B0=${b0Trades.length} C1ref=${[...c1Phys.values()].filter((p)=>p.simStatus==='WIN'||p.simStatus==='LOSS'||p.simStatus==='BREAKEVEN').length} ArmA=${portA.trades.length} ArmB=${portB.trades.length} earlyCands=${earlyP1Candidates.length} missBars=${eligStats.missingSessionMins}`);
}

function summarizeTrades(trades: SimTrade[], eligDays: string[], approvedByDay: Record<string, number>, uniqueApprovals: number) {
  const n = trades.length;
  const W = trades.filter((t) => t.netR > 0).length;
  const L = trades.filter((t) => t.netR < 0).length;
  const F = trades.filter((t) => t.netR === 0).length;
  const fullTp = trades.filter((t) => t.exitReason === "TP").length;
  const netR = round(trades.reduce((s, t) => s + t.netR, 0), 2);
  const gp = trades.filter((t) => t.netR > 0).reduce((s, t) => s + t.netR, 0);
  const gl = Math.abs(trades.filter((t) => t.netR < 0).reduce((s, t) => s + t.netR, 0));
  const ci = computeWilson95(W, n);
  const tpCi = computeWilson95(fullTp, n);
  let eq = 1, peakEq = 1, maxDdEq = 0, cumR = 0, peakR = 0, maxDdR = 0;
  for (const t of [...trades].sort((a, b) => a.exitTimeMs - b.exitTimeMs)) {
    cumR += t.netR; if (cumR > peakR) peakR = cumR; if (peakR - cumR > maxDdR) maxDdR = peakR - cumR;
    eq *= 1 + (t.netR * 0.25) / 100; if (eq > peakEq) peakEq = eq;
    const dd = peakEq > 0 ? ((peakEq - eq) / peakEq) * 100 : 0; if (dd > maxDdEq) maxDdEq = dd;
  }
  let zeroDays = 0, app3to5 = 0, exec3to4 = 0, over4 = 0;
  const execByDay = new Map<string, number>();
  for (const t of trades) execByDay.set(t.dayKey, (execByDay.get(t.dayKey) ?? 0) + 1);
  for (const d of eligDays) {
    const ac = approvedByDay[d] ?? 0;
    const ec = execByDay.get(d) ?? 0;
    if (ec === 0) zeroDays++;
    if (ac >= 3 && ac <= 5) app3to5++;
    if (ec >= 3 && ec <= 4) exec3to4++;
    if (ec > 4) over4++;
  }
  return {
    n, wins: W, losses: L, flats: F,
    wrPct: n > 0 ? round((W / n) * 100, 2) : 0,
    wrCi95: [round(ci.lowPct, 2), round(ci.highPct, 2)],
    fullTpCount: fullTp,
    fullTpPct: n > 0 ? round((fullTp / n) * 100, 2) : 0,
    fullTpCi95: [round(tpCi.lowPct, 2), round(tpCi.highPct, 2)],
    netR,
    expR: n > 0 ? round(netR / n, 4) : 0,
    pf: gl > 0 ? round(gp / gl, 2) : gp > 0 ? 99 : 0,
    maxDdR: round(maxDdR, 2),
    maxDdEquityPct: round(maxDdEq, 2),
    uniqueApprovals,
    approvalsPerDay: round(uniqueApprovals / eligDays.length, 2),
    fillsPerDay: round(n / eligDays.length, 2),
    zeroDays,
    daysWith3to5Approvals: app3to5,
    daysWith3to4Executions: exec3to4,
    daysOver4Executions: over4,
  };
}

function pairedRateBootstrap(armB: SimTrade[], armA: SimTrade[], eligDays: string[], isFullTp: boolean, seed = 4211, iters = 2000) {
  const bW = new Map<string, number>(), bN = new Map<string, number>();
  const aW = new Map<string, number>(), aN = new Map<string, number>();
  for (const t of armB) {
    bN.set(t.dayKey, (bN.get(t.dayKey) ?? 0) + 1);
    if (isFullTp ? t.exitReason === "TP" : t.netR > 0) bW.set(t.dayKey, (bW.get(t.dayKey) ?? 0) + 1);
  }
  for (const t of armA) {
    aN.set(t.dayKey, (aN.get(t.dayKey) ?? 0) + 1);
    if (isFullTp ? t.exitReason === "TP" : t.netR > 0) aW.set(t.dayKey, (aW.get(t.dayKey) ?? 0) + 1);
  }
  const rng = seededRng(seed);
  const diffs: number[] = [];
  for (let i = 0; i < iters; i++) {
    let bw = 0, bn = 0, aw = 0, an = 0;
    for (let j = 0; j < eligDays.length; j++) {
      const d = eligDays[Math.floor(rng() * eligDays.length)];
      bw += bW.get(d) ?? 0; bn += bN.get(d) ?? 0;
      aw += aW.get(d) ?? 0; an += aN.get(d) ?? 0;
    }
    const rB = bn > 0 ? (bw / bn) * 100 : 0;
    const rA = an > 0 ? (aw / an) * 100 : 0;
    diffs.push(rB - rA);
  }
  diffs.sort((x, y) => x - y);
  const obsB = armB.length > 0 ? (armB.filter((t) => (isFullTp ? t.exitReason === "TP" : t.netR > 0)).length / armB.length) * 100 : 0;
  const obsA = armA.length > 0 ? (armA.filter((t) => (isFullTp ? t.exitReason === "TP" : t.netR > 0)).length / armA.length) * 100 : 0;
  return {
    armAPct: round(obsA, 2),
    armBPct: round(obsB, 2),
    diffPp: round(obsB - obsA, 2),
    ci95LowPp: round(diffs[Math.floor(iters * 0.025)] ?? 0, 2),
    ci95HighPp: round(diffs[Math.floor(iters * 0.975)] ?? 0, 2),
  };
}

function splitStats(trades: SimTrade[], label: string) {
  const n = trades.length;
  const W = trades.filter((t) => t.netR > 0).length;
  const L = trades.filter((t) => t.netR < 0).length;
  const F = trades.filter((t) => t.netR === 0).length;
  const tp = trades.filter((t) => t.exitReason === "TP").length;
  const ci = computeWilson95(W, n);
  const byWin: Record<string, { n: number; wrPct: number; netR: number }> = {};
  for (const w of WINDOWS) {
    const sub = trades.filter((t) => t.windowId === w.id);
    const sw = sub.filter((t) => t.netR > 0).length;
    byWin[w.id] = {
      n: sub.length,
      wrPct: sub.length > 0 ? round((sw / sub.length) * 100, 1) : 0,
      netR: round(sub.reduce((s, t) => s + t.netR, 0), 2),
    };
  }
  return {
    label, n, wins: W, losses: L, flats: F,
    wrPct: n > 0 ? round((W / n) * 100, 1) : 0,
    ci95: [round(ci.lowPct, 1), round(ci.highPct, 1)],
    fullTpPct: n > 0 ? round((tp / n) * 100, 1) : 0,
    netR: round(trades.reduce((s, t) => s + t.netR, 0), 2),
    byWin,
  };
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function renderTradeSvg(snap: ChartSnapshot, title: string): string {
  const { trade: tr, candles, ema20AtEntry } = snap;
  const W = 920, H = 420, padL = 62, padR = 24, padT = 48, padB = 40;
  const pw = W - padL - padR, ph = H - padT - padB;
  const prices = candles.flatMap((c) => [c.high, c.low]);
  prices.push(tr.stopLoss, tr.takeProfit, tr.fillPrice);
  if (ema20AtEntry !== null) prices.push(ema20AtEntry);
  const pMin = Math.min(...prices), pMax = Math.max(...prices);
  const pPad = Math.max(0.5, (pMax - pMin) * 0.08);
  const yMin = pMin - pPad, yMax = pMax + pPad;
  const yOf = (p: number) => padT + ph - ((p - yMin) / (yMax - yMin)) * ph;
  const xOf = (idx: number) => padL + (idx + 0.5) * (pw / Math.max(1, candles.length));
  const bw = Math.max(1.8, Math.min(8, (pw / Math.max(1, candles.length)) * 0.65));

  const entryIdx = Math.max(0, candles.findIndex((c) => c.time >= tr.fillTimeMs));
  const exitIdx = Math.max(entryIdx, candles.findIndex((c) => c.time >= tr.exitTimeMs));
  const lines: string[] = [];
  lines.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`);
  lines.push(`<rect width="${W}" height="${H}" fill="#0f172a"/>`);
  lines.push(`<text x="${padL}" y="22" fill="#f8fafc" font-family="monospace" font-size="13" font-weight="bold">${esc(title)}</text>`);
  const sub = `${tr.id} | ${tr.playbookId} ${tr.direction} ${tr.session} | ${new Date(tr.fillTimeMs).toISOString().slice(0,16)}Z | ${tr.outcome} (${tr.exitReason}) ${tr.netR >= 0 ? "+" : ""}${tr.netR.toFixed(2)}R | EMA=${tr.emaDistAtrSigned.toFixed(2)}ATR Score=${tr.convictionScore}`;
  lines.push(`<text x="${padL}" y="38" fill="#94a3b8" font-family="monospace" font-size="10">${esc(sub)}</text>`);
  // Price grid
  for (let g = 0; g <= 4; g++) {
    const pv = yMin + ((yMax - yMin) * g) / 4;
    const yy = yOf(pv);
    lines.push(`<line x1="${padL}" y1="${yy.toFixed(1)}" x2="${W - padR}" y2="${yy.toFixed(1)}" stroke="#1e293b" stroke-width="1"/>`);
    lines.push(`<text x="6" y="${(yy + 3).toFixed(1)}" fill="#64748b" font-family="monospace" font-size="9">${pv.toFixed(2)}</text>`);
  }
  // Shaded pre-entry vs outcome reveal
  const ex = xOf(entryIdx);
  lines.push(`<rect x="${ex.toFixed(1)}" y="${padT}" width="${(W - padR - ex).toFixed(1)}" height="${ph}" fill="#1e293b" fill-opacity="0.35"/>`);
  lines.push(`<line x1="${ex.toFixed(1)}" y1="${padT}" x2="${ex.toFixed(1)}" y2="${padT + ph}" stroke="#38bdf8" stroke-dasharray="4 3" stroke-width="1.2"/>`);
  lines.push(`<text x="${(ex + 4).toFixed(1)}" y="${padT + 12}" fill="#38bdf8" font-family="monospace" font-size="9">OUTCOME REVEAL (Entry)</text>`);
  // Horizontal levels
  const hLine = (p: number, color: string, lbl: string) => {
    const yy = yOf(p);
    lines.push(`<line x1="${padL}" y1="${yy.toFixed(1)}" x2="${W - padR}" y2="${yy.toFixed(1)}" stroke="${color}" stroke-dasharray="5 3" stroke-width="1.2"/>`);
    lines.push(`<text x="${W - padR - 4}" y="${(yy - 3).toFixed(1)}" text-anchor="end" fill="${color}" font-family="monospace" font-size="9">${esc(lbl)} ${p.toFixed(2)}</text>`);
  };
  hLine(tr.takeProfit, "#22c55e", "TP");
  hLine(tr.stopLoss, "#ef4444", "SL");
  hLine(tr.fillPrice, "#e2e8f0", "ENTRY");
  if (ema20AtEntry !== null) hLine(ema20AtEntry, "#f59e0b", "EMA20");
  // Candlesticks
  candles.forEach((c, i) => {
    const cx = xOf(i);
    const bull = c.close >= c.open;
    const col = bull ? "#10b981" : "#f43f5e";
    const yH = yOf(c.high), yL = yOf(c.low), yO = yOf(c.open), yC = yOf(c.close);
    lines.push(`<line x1="${cx.toFixed(1)}" y1="${yH.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yL.toFixed(1)}" stroke="${col}" stroke-width="1"/>`);
    const top = Math.min(yO, yC), ht = Math.max(1, Math.abs(yC - yO));
    lines.push(`<rect x="${(cx - bw / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${bw.toFixed(1)}" height="${ht.toFixed(1)}" fill="${col}"/>`);
  });
  // Exit marker
  const eix = xOf(Math.min(candles.length - 1, exitIdx));
  const eiy = yOf(tr.exitPrice);
  lines.push(`<circle cx="${eix.toFixed(1)}" cy="${eiy.toFixed(1)}" r="5" fill="${tr.outcome === "WIN" ? "#22c55e" : "#ef4444"}" stroke="#f8fafc" stroke-width="1.5"/>`);
  lines.push(`<text x="${padL}" y="${H - 12}" fill="#64748b" font-family="monospace" font-size="9">Pre-entry: ${entryIdx} closed 1m bars | Exit @ ${new Date(tr.exitTimeMs).toISOString().slice(11,16)}Z | MFE=${tr.mfeR.toFixed(2)}R MAE=${tr.maeR.toFixed(2)}R | Defended=${tr.defendedLevelKind} ${tr.defendedLevelPrice.toFixed(2)}</text>`);
  lines.push(`</svg>`);
  return lines.join("\n");
}

function mergeAll(): void {
  const eligDays: string[] = [];
  const missingByWin: Record<string, unknown> = {};
  const b0All: any[] = [];
  const armATrades: SimTrade[] = [];
  const armBTrades: SimTrade[] = [];
  const appByDayA: Record<string, number> = {};
  const appByDayB: Record<string, number> = {};
  let uniqAppA = 0, uniqAppB = 0;
  let bSkipBusy = 0, bSkipRisk = 0, bSkipDedup = 0, bSkipUnfill = 0, earlyOnlyTotal = 0;
  let aSkipBusy = 0, aSkipRisk = 0, aSkipUnfill = 0;
  const earlyStatsTotal = { earlyScannedBuckets: 0, earlyTriggeredRaw: 0, earlyRejectedSession: 0, earlyRejectedStopBounds: 0, earlyRejectedMissing: 0, earlyCandidatesCount: 0 };
  const funnelTotal = { detectedCandidates: 0, emittedSignals: 0, approvedTotalInclOverlap: 0, approvedUniqueNonOverlap: 0, overlapInfo: 0, pendingReview: 0, rejectedCandidates: 0 };
  const shadowAll: Array<{ group: string; outcome: string; netR: number }> = [];
  const prefixAll: Array<{ id: string; match: boolean; note: string }> = [];
  const snippets: Record<string, { candles: Candle[]; ema20AtEntry: number | null }> = {};
  let c1RefExecTotal = 0, c1RefNetRTotal = 0;

  for (const w of WINDOWS) {
    const raw = JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, `td-win-${w.id}.json`), "utf8"));
    eligDays.push(...raw.eligStats.eligibleDays);
    missingByWin[w.id] = { eligibleDays: raw.eligStats.eligibleDays.length, expectedMins: raw.eligStats.expectedSessionMins, presentMins: raw.eligStats.presentSessionMins, missingMins: raw.eligStats.missingSessionMins };
    b0All.push(...raw.b0Trades);
    c1RefExecTotal += raw.c1RefExecutedCount;
    c1RefNetRTotal += raw.c1RefNetR;
    prefixAll.push(...raw.prefixChecks);
    for (const k of Object.keys(funnelTotal) as Array<keyof typeof funnelTotal>) funnelTotal[k] += raw.missedFunnel[k];
    shadowAll.push(...raw.shadowResults);
    for (const k of Object.keys(earlyStatsTotal) as Array<keyof typeof earlyStatsTotal>) earlyStatsTotal[k] += raw.earlyStats[k];

    armATrades.push(...raw.portA.trades);
    uniqAppA += raw.portA.uniqueApprovals;
    Object.assign(appByDayA, raw.portA.approvedByDay);
    aSkipBusy += raw.portA.skippedBusy; aSkipRisk += raw.portA.skippedRisk; aSkipUnfill += raw.portA.skippedUnfilled;

    armBTrades.push(...raw.portB.trades);
    uniqAppB += raw.portB.uniqueApprovals;
    Object.assign(appByDayB, raw.portB.approvedByDay);
    bSkipBusy += raw.portB.skippedBusy; bSkipRisk += raw.portB.skippedRisk; bSkipDedup += raw.portB.skippedDedup; bSkipUnfill += raw.portB.skippedUnfilled;
    earlyOnlyTotal += raw.portB.earlyOnlyCount;

    Object.assign(snippets, raw.chartSnippets);
  }
  eligDays.sort();

  const b0Summary = (() => {
    const n = b0All.length;
    const W = b0All.filter((t) => t.netR > 0).length;
    const L = b0All.filter((t) => t.netR < 0).length;
    const F = b0All.filter((t) => t.netR === 0).length;
    const tp = b0All.filter((t) => t.exitReason === "TP").length;
    return { n, wins: W, losses: L, flats: F, wrPct: round((W / n) * 100, 2), fullTpPct: round((tp / n) * 100, 2), netR: round(b0All.reduce((s, t) => s + t.netR, 0), 2) };
  })();

  const sumA = summarizeTrades(armATrades, eligDays, appByDayA, uniqAppA);
  const sumB = summarizeTrades(armBTrades, eligDays, appByDayB, uniqAppB);
  const bootWr = pairedRateBootstrap(armBTrades, armATrades, eligDays, false, 4211, 2000);
  const bootTp = pairedRateBootstrap(armBTrades, armATrades, eligDays, true, 4212, 2000);

  // Per-window A vs B
  const byWin: Record<string, { A: any; B: any }> = {};
  for (const w of WINDOWS) {
    const wDays = eligDays.filter((d) => d.startsWith(w.id === "2025_H1" ? "2025" : w.id));
    const wAppA = wDays.reduce((s, d) => s + (appByDayA[d] ?? 0), 0);
    const wAppB = wDays.reduce((s, d) => s + (appByDayB[d] ?? 0), 0);
    byWin[w.id] = {
      A: summarizeTrades(armATrades.filter((t) => t.windowId === w.id), wDays, appByDayA, wAppA),
      B: summarizeTrades(armBTrades.filter((t) => t.windowId === w.id), wDays, appByDayB, wAppB),
    };
  }

  // Diagnostic splits on Arm A
  const p1A = armATrades.filter((t) => t.playbookId === "TREND_VALUE_PULLBACK");
  const p3A = armATrades.filter((t) => t.playbookId === "RANGE_SWEEP_REVERSION");
  const winnersA = armATrades.filter((t) => t.netR > 0);
  const losersA = armATrades.filter((t) => t.netR < 0);
  const slTradesA = armATrades.filter((t) => t.exitReason === "SL");

  const diag = {
    direction60m: {
      HIT_PLUS_1R: armATrades.filter((t) => t.first1R === "HIT_PLUS_1R").length,
      HIT_MINUS_1R: armATrades.filter((t) => t.first1R === "HIT_MINUS_1R").length,
      NEITHER: armATrades.filter((t) => t.first1R === "NEITHER").length,
      SAME_BAR_AMBIGUOUS: armATrades.filter((t) => t.first1R === "SAME_BAR_AMBIGUOUS").length,
      MISSING_DATA: armATrades.filter((t) => t.first1R === "MISSING_DATA").length,
    },
    h1Alignment: {
      aligned: splitStats(armATrades.filter((t) => (t.direction === "LONG" && t.h1Struct === "BULL") || (t.direction === "SHORT" && t.h1Struct === "BEAR")), "1H_ALIGNED"),
      opposing: splitStats(armATrades.filter((t) => (t.direction === "LONG" && t.h1Struct === "BEAR") || (t.direction === "SHORT" && t.h1Struct === "BULL")), "1H_OPPOSING"),
      other: splitStats(armATrades.filter((t) => t.h1Struct !== "BULL" && t.h1Struct !== "BEAR"), "1H_MIXED_RANGE_INSUFF"),
    },
    m15Alignment: {
      aligned: splitStats(armATrades.filter((t) => (t.direction === "LONG" && t.m15Struct === "BULL") || (t.direction === "SHORT" && t.m15Struct === "BEAR")), "15M_ALIGNED"),
      opposing: splitStats(armATrades.filter((t) => (t.direction === "LONG" && t.m15Struct === "BEAR") || (t.direction === "SHORT" && t.m15Struct === "BULL")), "15M_OPPOSING"),
    },
    playbooks: {
      P1_ALL: splitStats(p1A, "P1_ALL"),
      P1_BUY: splitStats(p1A.filter((t) => t.direction === "LONG"), "P1_BUY"),
      P1_SELL: splitStats(p1A.filter((t) => t.direction === "SHORT"), "P1_SELL"),
      P3_ALL: splitStats(p3A, "P3_ALL"),
      P3_BUY: splitStats(p3A.filter((t) => t.direction === "LONG"), "P3_BUY"),
      P3_SELL: splitStats(p3A.filter((t) => t.direction === "SHORT"), "P3_SELL"),
    },
    p1EmaDistSplit: {
      P1_BUY_LT_1ATR: splitStats(p1A.filter((t) => t.direction === "LONG" && t.emaDistAtrSigned < 1.0), "P1_BUY_<1ATR"),
      P1_BUY_GTE_1ATR: splitStats(p1A.filter((t) => t.direction === "LONG" && t.emaDistAtrSigned >= 1.0), "P1_BUY_>=1ATR"),
      P1_SELL_LT_1ATR: splitStats(p1A.filter((t) => t.direction === "SHORT" && t.emaDistAtrSigned < 1.0), "P1_SELL_<1ATR"),
      P1_SELL_GTE_1ATR: splitStats(p1A.filter((t) => t.direction === "SHORT" && t.emaDistAtrSigned >= 1.0), "P1_SELL_>=1ATR"),
    },
    scoreSplit: {
      P1_LT_90: splitStats(p1A.filter((t) => t.convictionScore < 90), "P1_<90"),
      P1_90_PLUS: splitStats(p1A.filter((t) => t.convictionScore >= 90), "P1_90+"),
      P3_LT_90: splitStats(p3A.filter((t) => t.convictionScore < 90), "P3_<90"),
      P3_90_PLUS: splitStats(p3A.filter((t) => t.convictionScore >= 90), "P3_90+"),
    },
    chasedDisplacement: {
      chased: splitStats(armATrades.filter((t) => t.chasedDisplacement), "CHASED"),
      notChased: splitStats(armATrades.filter((t) => !t.chasedDisplacement), "NOT_CHASED"),
    },
    stopForensics: {
      slBeyondExtremeWinners: winnersA.filter((t) => t.slBeyondStructuralExtreme).length,
      slBeyondExtremeLosers: losersA.filter((t) => t.slBeyondStructuralExtreme).length,
      slInsideExtremeTotal: armATrades.filter((t) => !t.slBeyondStructuralExtreme).length,
      winnersMoved05RAgainst: winnersA.filter((t) => t.adv05BeforeTp).length,
      winnersTotal: winnersA.length,
      slCount: slTradesA.length,
      tpWithin4hAfterSl: slTradesA.filter((t) => t.tpWithin4hAfterSl === true).length,
      interveningBreakAfterSl: slTradesA.filter((t) => t.interveningFreshBreak === true).length,
      postSlCensored: slTradesA.filter((t) => t.postSlCensored).length,
      gappedStopCount: slTradesA.filter((t) => t.gappedStop).length,
    },
    targetForensics: {
      oppHitBeforeTpWinners: winnersA.filter((t) => t.oppHitBeforeTp).length,
      oppHitBeforeTpLosers: losersA.filter((t) => t.oppHitBeforeTp).length,
      lossMfe_lt_05: losersA.filter((t) => t.mfeR < 0.5).length,
      lossMfe_05_to_10: losersA.filter((t) => t.mfeR >= 0.5 && t.mfeR < 1.0).length,
      lossMfe_gte_10: losersA.filter((t) => t.mfeR >= 1.0).length,
      invalidationPreSlWinners: winnersA.filter((t) => t.invalidationPreSl).length,
      invalidationPreSlLosers: losersA.filter((t) => t.invalidationPreSl).length,
      invalidationOnSlLosers: losersA.filter((t) => t.invalidationOnSl).length,
    },
    shadowMissed: {
      overlapInfo: {
        n: shadowAll.filter((s) => s.group === "OVERLAP_INFO").length,
        wins: shadowAll.filter((s) => s.group === "OVERLAP_INFO" && s.outcome === "WIN").length,
        losses: shadowAll.filter((s) => s.group === "OVERLAP_INFO" && s.outcome === "LOSS").length,
        unknown: shadowAll.filter((s) => s.group === "OVERLAP_INFO" && s.outcome === "UNKNOWN").length,
        netR: round(shadowAll.filter((s) => s.group === "OVERLAP_INFO").reduce((a, b) => a + b.netR, 0), 2),
      },
      pendingReview: {
        n: shadowAll.filter((s) => s.group === "PENDING_REVIEW").length,
        wins: shadowAll.filter((s) => s.group === "PENDING_REVIEW" && s.outcome === "WIN").length,
        losses: shadowAll.filter((s) => s.group === "PENDING_REVIEW" && s.outcome === "LOSS").length,
        unknown: shadowAll.filter((s) => s.group === "PENDING_REVIEW" && s.outcome === "UNKNOWN").length,
        netR: round(shadowAll.filter((s) => s.group === "PENDING_REVIEW").reduce((a, b) => a + b.netR, 0), 2),
      },
    },
  };

  // Arm A vs Arm B diff decomposition
  const aById = new Map(armATrades.map((t) => [t.id, t]));
  const bById = new Map(armBTrades.map((t) => [t.id, t]));
  const aByBucket = new Map<string, SimTrade>();
  for (const t of armATrades) aByBucket.set(`${t.playbookId}_${t.bucketStartMs}`, t);
  const earlyExecutedB = armBTrades.filter((t) => t.source === "EARLY_P1_1M");
  const lostA = armATrades.filter((t) => !bById.has(t.id));
  const displacedP3 = lostA.filter((t) => t.playbookId === "RANGE_SWEEP_REVERSION");
  let changedWins = 0, damagedWinners = 0;
  for (const eb of earlyExecutedB) {
    const matchA = aByBucket.get(`TREND_VALUE_PULLBACK_${eb.bucketStartMs}`);
    if (matchA) {
      if (matchA.outcome !== "WIN" && eb.outcome === "WIN") changedWins++;
      if (matchA.outcome === "WIN" && eb.outcome !== "WIN") damagedWinners++;
    }
  }

  // Generate 6 paired winner/loser SVG charts + 1 counterexample
  fs.mkdirSync(CHARTS_DIR, { recursive: true });
  const chartTargets = armATrades.filter((t) => snippets[t.id]);
  const pairs: Array<{ pairIdx: number; playbook: string; dir: string; session: string; winId: string; lossId: string; file: string }> = [];
  const usedIds = new Set<string>();
  const desiredSlots = [
    ["TREND_VALUE_PULLBACK", "LONG"],
    ["TREND_VALUE_PULLBACK", "SHORT"],
    ["TREND_VALUE_PULLBACK", "LONG"],
    ["RANGE_SWEEP_REVERSION", "LONG"],
    ["RANGE_SWEEP_REVERSION", "SHORT"],
    ["RANGE_SWEEP_REVERSION", "SHORT"],
  ] as const;
  for (const [pb, dir] of desiredSlots) {
    const wsCand = chartTargets.filter((t) => t.playbookId === pb && t.direction === dir && t.outcome === "WIN" && !usedIds.has(t.id));
    let bestW: SimTrade | null = null, bestL: SimTrade | null = null, bestGap = Infinity;
    for (const w of wsCand) {
      const lsCand = chartTargets.filter((t) => t.playbookId === pb && t.direction === dir && t.session === w.session && t.outcome === "LOSS" && !usedIds.has(t.id));
      for (const l of lsCand) {
        const gap = Math.abs(w.fillTimeMs - l.fillTimeMs);
        if (gap < bestGap) { bestGap = gap; bestW = w; bestL = l; }
      }
    }
    if (bestW && bestL) {
      usedIds.add(bestW.id); usedIds.add(bestL.id);
      const idx = pairs.length + 1;
      const fnW = `pair-${idx}-win.svg`, fnL = `pair-${idx}-loss.svg`;
      fs.writeFileSync(path.join(CHARTS_DIR, fnW), renderTradeSvg({ trade: bestW, ...snippets[bestW.id], label: `PAIR_${idx}_WIN` }, `PAIR ${idx} WINNER (${pb} ${dir} ${bestW.session})`));
      fs.writeFileSync(path.join(CHARTS_DIR, fnL), renderTradeSvg({ trade: bestL, ...snippets[bestL.id], label: `PAIR_${idx}_LOSS` }, `PAIR ${idx} LOSER (${pb} ${dir} ${bestL.session})`));
      pairs.push({ pairIdx: idx, playbook: pb, dir, session: bestW.session, winId: bestW.id, lossId: bestL.id, file: `${fnW} / ${fnL}` });
    }
  }
  const counterTrade = chartTargets.find((t) => t.playbookId === "TREND_VALUE_PULLBACK" && t.emaDistAtrAbs >= 1.0 && t.outcome === "WIN") ?? null;
  if (counterTrade) {
    fs.writeFileSync(path.join(CHARTS_DIR, "counterexample.svg"), renderTradeSvg({ trade: counterTrade, ...snippets[counterTrade.id], label: "COUNTEREXAMPLE" }, `COUNTEREXAMPLE: P1 >= 1 ATR YET CLEAN WIN (${counterTrade.direction} ${counterTrade.session})`));
  }

  // Trace 1 real BUY and 1 real SELL from Arm A
  const traceBuy = armATrades.find((t) => t.direction === "LONG") ?? null;
  const traceSell = armATrades.find((t) => t.direction === "SHORT") ?? null;

  // Write CSV of ALL Arm A + Arm B trades
  const cols = [
    "arm","source","id","windowId","playbookId","direction","session","dayKey","fillPrice","stopLoss","takeProfit",
    "exitPrice","exitReason","outcome","netR","barsHeld","convictionScore","setupGrade","h1Struct","m15Struct",
    "emaDistAtrSigned","emaDistAtrAbs","chasedDisplacement","minsFromFirstPullback","moveFromFirstPullbackAtr",
    "slBeyondStructuralExtreme","mfeR","maeR","adv05BeforeTp","oppHitBeforeTp","invalidationPreSl","invalidationOnSl",
    "first1R","gappedStop","tpWithin4hAfterSl","interveningFreshBreak","postSlCensored","opposingStatus","opposingSpaceR",
  ];
  const csvRows = [cols.join(",")];
  for (const t of [...armATrades, ...armBTrades]) {
    csvRows.push(cols.map((k) => JSON.stringify((t as unknown as Record<string, unknown>)[k] ?? "")).join(","));
  }
  fs.writeFileSync(OUT_CSV, csvRows.join("\n"));

  const out = {
    generatedAtIso: new Date().toISOString(),
    eligibleDaysTotal: eligDays.length,
    missingByWin,
    prefixTruncationChecks: prefixAll,
    b0ControlZeroCost: b0Summary,
    c1DirectRefZeroCost: { executed: c1RefExecTotal, netR: round(c1RefNetRTotal, 2) },
    armA_C1ZeroCost: sumA,
    armB_EarlyP1ZeroCost: sumB,
    byWindow: byWin,
    pairedBootstrap: { winRate: bootWr, fullTpRate: bootTp },
    armComparison: {
      earlyStats: earlyStatsTotal,
      earlyExecutedB: earlyExecutedB.length,
      earlyExecutedB_WR: earlyExecutedB.length > 0 ? round((earlyExecutedB.filter((t) => t.netR > 0).length / earlyExecutedB.length) * 100, 1) : 0,
      earlyExecutedB_NetR: round(earlyExecutedB.reduce((s, t) => s + t.netR, 0), 2),
      earlyOnlyCount: earlyOnlyTotal,
      changedWinsFromMatchedBucket: changedWins,
      damagedWinnersFromMatchedBucket: damagedWinners,
      lostArmATrades: lostA.length,
      displacedP3Trades: displacedP3.length,
      displacedP3NetR: round(displacedP3.reduce((s, t) => s + t.netR, 0), 2),
      portA_skips: { busy: aSkipBusy, risk: aSkipRisk, unfilled: aSkipUnfill },
      portB_skips: { busy: bSkipBusy, risk: bSkipRisk, dedup: bSkipDedup, unfilled: bSkipUnfill },
    },
    funnelAndMissed: funnelTotal,
    diagnostics: diag,
    traceBuy,
    traceSell,
    charts: { pairs, counterexampleId: counterTrade?.id ?? null },
  };
  fs.writeFileSync(OUT_JSON, JSON.stringify(out, null, 2));

  // Cleanup temp window cache files
  for (const w of WINDOWS) {
    const cp = path.join(AUDIT_DIR, `td-win-${w.id}.json`);
    if (fs.existsSync(cp)) fs.unlinkSync(cp);
  }
  console.log("=== TRADER DIAGNOSIS MERGE COMPLETE ===");
  console.log("B0 zero-cost:", JSON.stringify(b0Summary));
  console.log("C1 direct ref:", JSON.stringify(out.c1DirectRefZeroCost));
  console.log("Arm A:", JSON.stringify(sumA));
  console.log("Arm B:", JSON.stringify(sumB));
  console.log("Bootstrap WR:", JSON.stringify(bootWr));
  console.log("Bootstrap TP:", JSON.stringify(bootTp));
  console.log("Arm diff:", JSON.stringify(out.armComparison));
  console.log("Prefix checks:", prefixAll.filter((p) => p.match).length + "/" + prefixAll.length + " EXACT_MATCH");
  console.log("Charts pairs:", pairs.length, "counter:", counterTrade?.id ?? "NONE");
}

const args = process.argv.slice(2);
const wa = args.find((a) => a.startsWith("--window="));
if (wa) runSingleWindow(wa.replace("--window=", ""));
else if (args.includes("--merge")) mergeAll();
else {
  for (const w of WINDOWS) runSingleWindow(w.id);
  mergeAll();
}
