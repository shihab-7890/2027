import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { BreakoutRetestEngine } from "../src/core/breakout-retest";
import { estimateRoundTripCost } from "../src/core/indicators";
import {
  arbitratePortfolioCandidates,
  buildDailySignalDistribution,
  listUtcDayKeys,
  type ArbitratorTradeCandidate,
  type DailySignalDistribution,
} from "../src/core/portfolio-arbitrator";
import { MtdDrawdownLadder } from "../src/core/portfolio-risk";
import {
  runStationaryBlockBootstrap,
  type BootstrapStats,
} from "../src/core/phase3-stats";
import {
  computeCalibrationMetrics,
  ExpandingProbabilityCalibrator,
  type CalibrationSummaryMetrics,
  type HistoricalOutcomeObservation,
} from "../src/core/probability-calibrator";
import {
  OPT_IN_PHASE3_INTEL_PROFILES,
  OPT_IN_PHASE3_PROFILES,
  OPT_IN_PHASE4_PROFILES,
} from "../src/core/production-profiles";
import { analyzeMergedCandlesStartToEnd } from "../src/core/range-analyzer";
import { isXauMarketClosedUtc } from "../src/core/regime-gate";
import { evaluateDossierSignalQuality } from "../src/core/signal-quality";
import { computeMaxDrawdownR, computeMedian, computeWilson95 } from "../src/core/sim-helpers";
import {
  resolveCostModelForPreset,
  TF_MS,
  type Candle,
  type CostPreset,
  type Instrument,
  type PlaybookId,
  type StrategyExperimentConfig,
} from "../src/core/types";

const DB_PATH = path.join(process.cwd(), "data", "phase02b-candles.sqlite");
const OUT_JSON = path.join(process.cwd(), "data", "audit", "phase5-results.json");
const WARMUP_DAYS = 24;
const RISK_PCT = 0.25;

const XAU_WINDOWS = [
  { id: "2024", year: 2024, startIso: "2024-01-01", endIso: "2024-12-31" },
  { id: "2025_H1", year: 2025, startIso: "2025-01-01", endIso: "2025-06-30" },
  { id: "2026", year: 2026, startIso: "2026-01-01", endIso: "2026-12-29" },
] as const;

function round(n: number, d = 2): number {
  const f = Math.pow(10, d);
  return Math.round(n * f) / f;
}

interface SimTrade {
  id: string;
  source: string;
  windowId: string;
  year: number;
  monthId: string;
  dayId: string;
  direction: "LONG" | "SHORT";
  playbookId: PlaybookId;
  session: string;
  signalTime: number;
  fillTime: number;
  exitTime: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  exitPrice: number;
  costUsd: number;
  plannedRiskUsd: number;
  costR: number;
  grossR: number;
  netR: number;
  rawWeight: number;
  weight: number;
  weightedNetR: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  exitReason: string;
  holdMinutes: number;
  obs?: HistoricalOutcomeObservation;
  qualityComposite?: number;
  directionalTier?: string;
  locationTier?: string;
  liquidityTier?: string;
  wallClearanceTier?: string;
  costToRiskBand?: string;
  convictionBand?: string;
}

interface DirStats {
  n: number;
  wins: number;
  wrPct: number;
  netRWeighted: number;
  pf: number;
}

interface SummaryMetrics {
  n: number;
  wins: number;
  losses: number;
  be: number;
  wrPct: number;
  wilsonLow: number;
  wilsonHigh: number;
  grossRUnwt: number;
  netRUnwt: number;
  netRWeighted: number;
  expectancyR: number;
  netRPerDay: number;
  pf: number;
  maxDdR: number;
  maxEqDdPct: number;
  maxLosingStreak: number;
  avgCostR: number;
  avgWinR: number;
  avgLossR: number;
  medianHoldMin: number;
  greenMonths: number;
  redMonths: number;
  exBestMonthName: string;
  exBestMonthNetR: number;
  exDec2026NetR: number;
  longStats: DirStats;
  shortStats: DirStats;
  eligibleDays: number;
  signalsPerDay: number;
  distribution: DailySignalDistribution;
}

function loadCandles(
  db: Database.Database,
  instrument: Instrument,
  startMs: number,
  endMs: number
): Candle[] {
  const rows = db
    .prepare(
      `SELECT time, open, high, low, close, volume
       FROM candles_cache
       WHERE instrument = ? AND time >= ? AND time <= ?
       ORDER BY time ASC`
    )
    .all(instrument, startMs, endMs) as {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }[];
  return rows.map((r) => ({
    time: r.time,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: r.volume,
    completeness: 1,
  }));
}

function applyMtdLadder(trades: SimTrade[]): SimTrade[] {
  const sorted = [...trades]
    .map((t) => ({ ...t, weight: t.rawWeight, weightedNetR: round(t.netR * t.rawWeight, 4) }))
    .sort((a, b) => a.fillTime - b.fillTime || a.signalTime - b.signalTime);
  const ladder = new MtdDrawdownLadder();
  const pending: { exitTime: number; weightedR: number }[] = [];
  for (const t of sorted) {
    pending.sort((a, b) => a.exitTime - b.exitTime);
    while (pending.length > 0 && pending[0].exitTime <= t.fillTime) {
      const c = pending.shift()!;
      ladder.recordClosedTrade(c.exitTime, c.weightedR);
    }
    const { mult } = ladder.getRiskMultiplier(t.fillTime);
    t.weight = round(t.rawWeight * mult, 4);
    t.weightedNetR = round(t.netR * t.weight, 4);
    pending.push({ exitTime: t.exitTime, weightedR: t.weightedNetR });
  }
  return sorted;
}

function dirBreakdown(trades: readonly SimTrade[], dir: "LONG" | "SHORT"): DirStats {
  const sub = trades.filter((t) => t.direction === dir);
  const w = sub.filter((t) => t.outcome === "WIN").length;
  const gp = sub.filter((t) => t.weightedNetR > 0).reduce((s, t) => s + t.weightedNetR, 0);
  const gl = Math.abs(sub.filter((t) => t.weightedNetR < 0).reduce((s, t) => s + t.weightedNetR, 0));
  return {
    n: sub.length,
    wins: w,
    wrPct: sub.length > 0 ? round((w / sub.length) * 100, 1) : 0,
    netRWeighted: round(sub.reduce((s, t) => s + t.weightedNetR, 0), 2),
    pf: gl > 0 ? round(gp / gl, 2) : gp > 0 ? 99 : 0,
  };
}

function computeSummaryMetrics(
  trades: readonly SimTrade[],
  eligibleDayKeys: readonly string[]
): SummaryMetrics {
  const sorted = [...trades].sort((a, b) => a.fillTime - b.fillTime || a.signalTime - b.signalTime);
  const n = sorted.length;
  const wins = sorted.filter((t) => t.outcome === "WIN");
  const losses = sorted.filter((t) => t.outcome === "LOSS");
  const be = sorted.filter((t) => t.outcome === "BREAKEVEN").length;
  const wilson = computeWilson95(wins.length, n);
  const grossRUnwt = round(sorted.reduce((s, t) => s + t.grossR, 0), 2);
  const netRUnwt = round(sorted.reduce((s, t) => s + t.netR, 0), 2);
  const netRWeighted = round(sorted.reduce((s, t) => s + t.weightedNetR, 0), 2);
  const gp = sorted.filter((t) => t.weightedNetR > 0).reduce((s, t) => s + t.weightedNetR, 0);
  const gl = Math.abs(sorted.filter((t) => t.weightedNetR < 0).reduce((s, t) => s + t.weightedNetR, 0));
  const pf = gl > 0 ? round(gp / gl, 2) : gp > 0 ? 99 : 0;
  const maxDdR = computeMaxDrawdownR(sorted.map((t) => t.weightedNetR));

  let eq = 100;
  let peakEq = 100;
  let maxEqDdPct = 0;
  let streak = 0;
  let maxLosingStreak = 0;
  for (const t of sorted) {
    eq *= 1 + (t.weightedNetR * RISK_PCT) / 100;
    if (eq > peakEq) peakEq = eq;
    const dd = peakEq > 0 ? ((peakEq - eq) / peakEq) * 100 : 0;
    if (dd > maxEqDdPct) maxEqDdPct = dd;
    if (t.outcome === "LOSS") {
      streak += 1;
      if (streak > maxLosingStreak) maxLosingStreak = streak;
    } else if (t.outcome === "WIN") {
      streak = 0;
    }
  }

  const byMonth = new Map<string, number>();
  const dayCounts = new Map<string, number>();
  const dayNetR = new Map<string, number>();
  for (const t of sorted) {
    byMonth.set(t.monthId, (byMonth.get(t.monthId) ?? 0) + t.weightedNetR);
    dayCounts.set(t.dayId, (dayCounts.get(t.dayId) ?? 0) + 1);
    dayNetR.set(t.dayId, (dayNetR.get(t.dayId) ?? 0) + t.weightedNetR);
  }
  let greenMonths = 0;
  let redMonths = 0;
  let bestMonth = "";
  let bestMonthR = -Infinity;
  for (const [m, r] of byMonth.entries()) {
    if (r > 0) greenMonths += 1;
    else if (r < 0) redMonths += 1;
    if (r > bestMonthR) {
      bestMonthR = r;
      bestMonth = m;
    }
  }
  const exBestMonthNetR = bestMonth ? round(netRWeighted - bestMonthR, 2) : netRWeighted;
  const dec2026R = byMonth.get("2026-12") ?? 0;
  const exDec2026NetR = round(netRWeighted - dec2026R, 2);
  const distribution = buildDailySignalDistribution(dayCounts, dayNetR, eligibleDayKeys);

  return {
    n,
    wins: wins.length,
    losses: losses.length,
    be,
    wrPct: n > 0 ? round((wins.length / n) * 100, 1) : 0,
    wilsonLow: wilson.lowPct,
    wilsonHigh: wilson.highPct,
    grossRUnwt,
    netRUnwt,
    netRWeighted,
    expectancyR: n > 0 ? round(netRWeighted / n, 3) : 0,
    netRPerDay: eligibleDayKeys.length > 0 ? round(netRWeighted / eligibleDayKeys.length, 3) : 0,
    pf,
    maxDdR,
    maxEqDdPct: round(maxEqDdPct, 2),
    maxLosingStreak,
    avgCostR: n > 0 ? round(sorted.reduce((s, t) => s + t.costR, 0) / n, 4) : 0,
    avgWinR: wins.length > 0 ? round(wins.reduce((s, t) => s + t.netR, 0) / wins.length, 3) : 0,
    avgLossR: losses.length > 0 ? round(losses.reduce((s, t) => s + t.netR, 0) / losses.length, 3) : 0,
    medianHoldMin: computeMedian(sorted.map((t) => t.holdMinutes)),
    greenMonths,
    redMonths,
    exBestMonthName: bestMonth,
    exBestMonthNetR,
    exDec2026NetR,
    longStats: dirBreakdown(sorted, "LONG"),
    shortStats: dirBreakdown(sorted, "SHORT"),
    eligibleDays: eligibleDayKeys.length,
    signalsPerDay: eligibleDayKeys.length > 0 ? round(n / eligibleDayKeys.length, 3) : 0,
    distribution,
  };
}

function groupBreakdown(trades: readonly SimTrade[], keyFn: (t: SimTrade) => string) {
  const map = new Map<string, SimTrade[]>();
  for (const t of trades) {
    const k = keyFn(t);
    const arr = map.get(k) ?? [];
    arr.push(t);
    map.set(k, arr);
  }
  const out: Record<string, { n: number; wins: number; wrPct: number; netRWeighted: number; pf: number }> = {};
  for (const [k, arr] of [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const wins = arr.filter((t) => t.outcome === "WIN").length;
    const gp = arr.filter((t) => t.weightedNetR > 0).reduce((s, t) => s + t.weightedNetR, 0);
    const gl = Math.abs(arr.filter((t) => t.weightedNetR < 0).reduce((s, t) => s + t.weightedNetR, 0));
    out[k] = {
      n: arr.length,
      wins,
      wrPct: arr.length > 0 ? round((wins / arr.length) * 100, 1) : 0,
      netRWeighted: round(arr.reduce((s, t) => s + t.weightedNetR, 0), 2),
      pf: gl > 0 ? round(gp / gl, 2) : gp > 0 ? 99 : 0,
    };
  }
  return out;
}

function runV4FamilyWindow(
  db: Database.Database,
  source: "B0" | "B7" | "C1",
  baseOverrides: StrategyExperimentConfig,
  win: (typeof XAU_WINDOWS)[number],
  costPreset: CostPreset
): SimTrade[] {
  const analysisStartMs = Date.parse(`${win.startIso}T00:00:00Z`);
  const analysisEndMs = Date.parse(`${win.endIso}T23:59:59.999Z`);
  const bars = loadCandles(db, "XAUUSD", analysisStartMs - WARMUP_DAYS * 86_400_000, analysisEndMs);
  const costModel = resolveCostModelForPreset("XAUUSD", costPreset);
  const overrides: StrategyExperimentConfig = {
    ...baseOverrides,
    costPreset,
  };

  const result = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: bars,
    analysisStartMs,
    analysisEndMs,
    costModel,
    autoApprovePolicy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    strategyOverrides: overrides,
  });

  const physicsMap = new Map(result.signalPhysics.map((p) => [p.dossierId, p]));
  const trades: SimTrade[] = [];

  for (const d of result.signals) {
    const ph = physicsMap.get(d.id);
    if (!ph) continue;
    if (ph.simStatus !== "WIN" && ph.simStatus !== "LOSS" && ph.simStatus !== "BREAKEVEN") continue;
    if (ph.fillTime === null || ph.exitTime === null || ph.fillPrice === null || ph.exitPrice === null || ph.netR === null) {
      continue;
    }
    const rawStopDist = Math.abs(d.intendedEntry - d.stopLoss);
    const costUsd = d.estimatedRoundTripCost;
    const plannedRiskUsd = rawStopDist + costUsd;
    const rawWeight = d.riskTier === "HIGH_VOL_A_PLUS" ? 0.75 : 1.0;
    const costR = plannedRiskUsd > 0 ? costUsd / plannedRiskUsd : 0;
    const grossR = ph.netR + costR;
    const q = evaluateDossierSignalQuality(d);

    const obs: HistoricalOutcomeObservation = {
      id: `${source}_${d.id}`,
      signalTimeMs: d.triggerCandleTime,
      exitTimeMs: ph.exitTime,
      playbookId: d.playbookId ?? "TREND_VALUE_PULLBACK",
      direction: d.direction,
      convictionBand: q.convictionBand,
      liquidityTier: q.liquidityTier,
      locationTier: q.locationTier,
      wallClearanceTier: q.wallClearanceTier,
      costToRiskBand: q.costToRiskBand,
      outcome: ph.simStatus,
      netR: ph.netR,
    };

    trades.push({
      id: `${source}_${d.id}`,
      source,
      windowId: win.id,
      year: win.year,
      monthId: new Date(ph.fillTime).toISOString().slice(0, 7),
      dayId: new Date(ph.fillTime).toISOString().slice(0, 10),
      direction: d.direction,
      playbookId: d.playbookId ?? ("UNKNOWN" as PlaybookId),
      session: d.session,
      signalTime: d.triggerCandleTime,
      fillTime: ph.fillTime,
      exitTime: ph.exitTime,
      entryPrice: ph.fillPrice,
      stopLoss: d.stopLoss,
      takeProfit: d.takeProfit,
      exitPrice: ph.exitPrice,
      costUsd: round(costUsd, 4),
      plannedRiskUsd: round(plannedRiskUsd, 4),
      costR: round(costR, 4),
      grossR: round(grossR, 4),
      netR: ph.netR,
      rawWeight,
      weight: rawWeight,
      weightedNetR: round(ph.netR * rawWeight, 4),
      outcome: ph.simStatus,
      exitReason: ph.exitReason ?? ph.simStatus,
      holdMinutes: round((ph.exitTime - ph.fillTime) / 60_000, 1),
      obs,
      qualityComposite: q.compositeIndex,
      directionalTier: q.directionalTier,
      locationTier: q.locationTier,
      liquidityTier: q.liquidityTier,
      wallClearanceTier: q.wallClearanceTier,
      costToRiskBand: q.costToRiskBand,
      convictionBand: q.convictionBand,
    });
  }

  return applyMtdLadder(trades);
}

class CausalTfAggregator {
  private readonly tfMs: number;
  private readonly maxLen: number;
  private cur: Candle | null = null;
  private curBucket = -1;
  public readonly closed: Candle[] = [];

  constructor(tfMs: number, maxLen: number) {
    this.tfMs = tfMs;
    this.maxLen = maxLen;
  }

  push1m(bar: Candle): boolean {
    const bucket = Math.floor(bar.time / this.tfMs) * this.tfMs;
    if (this.curBucket === -1) {
      this.curBucket = bucket;
      this.cur = { ...bar, time: bucket };
      return false;
    }
    if (bucket !== this.curBucket) {
      if (this.cur) {
        this.closed.push(this.cur);
        if (this.closed.length > this.maxLen) this.closed.shift();
      }
      this.curBucket = bucket;
      this.cur = { ...bar, time: bucket };
      return true;
    }
    if (this.cur) {
      if (bar.high > this.cur.high) this.cur.high = bar.high;
      if (bar.low < this.cur.low) this.cur.low = bar.low;
      this.cur.close = bar.close;
      this.cur.volume += bar.volume;
    }
    return false;
  }
}

function runC2ShortOnlyWindow(
  db: Database.Database,
  win: (typeof XAU_WINDOWS)[number],
  costPreset: CostPreset
): SimTrade[] {
  const analysisStartMs = Date.parse(`${win.startIso}T00:00:00Z`);
  const analysisEndMs = Date.parse(`${win.endIso}T23:59:59.999Z`);
  const bars = loadCandles(db, "XAUUSD", analysisStartMs - WARMUP_DAYS * 86_400_000, analysisEndMs);
  const costModel = resolveCostModelForPreset("XAUUSD", costPreset);
  const engine = new BreakoutRetestEngine({
    instrument: "XAUUSD",
    costModel,
    gateCostPreset: costPreset,
  });

  const agg5 = new CausalTfAggregator(TF_MS["5m"], 80);
  const agg15 = new CausalTfAggregator(TF_MS["15m"], 100);
  const agg1h = new CausalTfAggregator(TF_MS["1h"], 80);

  let pendingSignal: ReturnType<BreakoutRetestEngine["onClosed5m"]> = null;
  let openPos: {
    id: string;
    direction: "LONG" | "SHORT";
    signalTime: number;
    fillTime: number;
    entryPrice: number;
    stopLoss: number;
    takeProfit: number;
    entryCost: number;
    exitCost: number;
    plannedRisk: number;
    session: string;
  } | null = null;
  const trades: SimTrade[] = [];

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (isXauMarketClosedUtc(b.time, b)) continue;

    if (openPos) {
      const isLong = openPos.direction === "LONG";
      const hitSl = isLong ? b.low <= openPos.stopLoss : b.high >= openPos.stopLoss;
      const hitTp = isLong ? b.high >= openPos.takeProfit : b.low <= openPos.takeProfit;
      if (hitSl || hitTp) {
        let exitPrice = openPos.takeProfit;
        let exitReason = "TP";
        if (hitSl) {
          const gapped = isLong ? b.open < openPos.stopLoss : b.open > openPos.stopLoss;
          exitPrice = gapped ? b.open : openPos.stopLoss;
          exitReason = "SL";
        }
        const grossMove = isLong ? exitPrice - openPos.entryPrice : openPos.entryPrice - exitPrice;
        const grossR = grossMove / openPos.plannedRisk;
        const netR = (grossMove - openPos.exitCost) / openPos.plannedRisk;
        const costR = (openPos.entryCost + openPos.exitCost) / openPos.plannedRisk;
        trades.push({
          id: `C2S_${openPos.id}`,
          source: "C2_SHORT_SHADOW",
          windowId: win.id,
          year: win.year,
          monthId: new Date(openPos.fillTime).toISOString().slice(0, 7),
          dayId: new Date(openPos.fillTime).toISOString().slice(0, 10),
          direction: openPos.direction,
          playbookId: "BREAKOUT_RETEST_CONTINUATION",
          session: openPos.session,
          signalTime: openPos.signalTime,
          fillTime: openPos.fillTime,
          exitTime: b.time,
          entryPrice: round(openPos.entryPrice, 2),
          stopLoss: openPos.stopLoss,
          takeProfit: openPos.takeProfit,
          exitPrice: round(exitPrice, 2),
          costUsd: round(openPos.entryCost + openPos.exitCost, 4),
          plannedRiskUsd: round(openPos.plannedRisk, 4),
          costR: round(costR, 4),
          grossR: round(grossR + openPos.entryCost / openPos.plannedRisk, 4),
          netR: round(netR, 4),
          rawWeight: 1.0,
          weight: 1.0,
          weightedNetR: round(netR, 4),
          outcome: netR > 0.03 ? "WIN" : netR < -0.03 ? "LOSS" : "BREAKEVEN",
          exitReason,
          holdMinutes: round((b.time - openPos.fillTime) / 60_000, 1),
        });
        openPos = null;
      }
    }

    if (pendingSignal) {
      if (
        pendingSignal.direction === "SHORT" &&
        !openPos &&
        b.time >= analysisStartMs &&
        b.time <= analysisEndMs
      ) {
        const fc = estimateRoundTripCost("XAUUSD", b.open, costModel, undefined, "MARKET");
        const entryPrice = b.open - fc.entryEmbeddedCost;
        const stopDist = pendingSignal.stopLoss - entryPrice;
        const targetDist = entryPrice - pendingSignal.takeProfit;
        if (stopDist > 0 && targetDist > 0) {
          openPos = {
            id: pendingSignal.id,
            direction: "SHORT",
            signalTime: pendingSignal.signalTimeMs,
            fillTime: b.time,
            entryPrice,
            stopLoss: pendingSignal.stopLoss,
            takeProfit: pendingSignal.takeProfit,
            entryCost: fc.entryEmbeddedCost,
            exitCost: fc.remainingExitCost,
            plannedRisk: stopDist + fc.remainingExitCost,
            session: pendingSignal.session,
          };
        }
      }
      pendingSignal = null;
    }

    agg1h.push1m(b);
    const closed15 = agg15.push1m(b);
    const closed5 = agg5.push1m(b);
    if (closed15) {
      engine.onClosed15m(agg15.closed, agg1h.closed);
    }
    if (closed5 && b.time >= analysisStartMs && b.time <= analysisEndMs) {
      const sig = engine.onClosed5m(agg5.closed, agg15.closed);
      if (sig) pendingSignal = sig;
    }
  }

  return trades;
}

function runCalibratedExperiment(
  c1Trades: readonly SimTrade[],
  opts: {
    id: "D1" | "D2" | "D3";
    enforceAdmission: boolean;
    useDirectionalCalibration: boolean;
  }
): {
  trades: SimTrade[];
  calibration: CalibrationSummaryMetrics;
  rejectedCount: number;
  missedWinners: number;
  avoidedLosses: number;
  avoidedBe: number;
  admittedReliableCount: number;
  admittedColdStartCount: number;
  digest: string;
} {
  const sorted = [...c1Trades].sort((a, b) => a.signalTime - b.signalTime || a.fillTime - b.fillTime);
  const cal = new ExpandingProbabilityCalibrator({
    minGlobalHistory: 30,
    minBucketHistory: 15,
    shrinkagePseudocount: 20,
    dampingWeight: 0.5,
    probClampMin: 0.15,
    probClampMax: 0.85,
    useDirectionalCalibration: opts.useDirectionalCalibration,
  });

  const calRecords: {
    calibratedProbability: number | null;
    baseRate: number | null;
    reliability: "RELIABLE" | "INSUFFICIENT_HISTORY";
    outcome: "WIN" | "LOSS" | "BREAKEVEN";
    netR: number;
  }[] = [];

  const kept: SimTrade[] = [];
  let rejectedCount = 0;
  let missedWinners = 0;
  let avoidedLosses = 0;
  let avoidedBe = 0;
  let admittedReliableCount = 0;
  let admittedColdStartCount = 0;

  for (const t of sorted) {
    const obs = t.obs!;
    const est = cal.evaluate(
      {
        signalTimeMs: obs.signalTimeMs,
        playbookId: obs.playbookId,
        direction: obs.direction,
        convictionBand: obs.convictionBand,
        liquidityTier: obs.liquidityTier,
        locationTier: obs.locationTier,
        wallClearanceTier: obs.wallClearanceTier,
        costToRiskBand: obs.costToRiskBand,
      },
      opts.enforceAdmission
    );

    calRecords.push({
      calibratedProbability: est.calibratedProbability,
      baseRate: est.baseRate,
      reliability: est.reliability,
      outcome: obs.outcome,
      netR: obs.netR,
    });

    // Strict chronological outcome queuing: trade only enters calibration AFTER its exitTimeMs
    cal.enqueueOutcome(obs);

    if (est.admitDecision) {
      kept.push({ ...t, source: opts.id });
      if (est.reliability === "RELIABLE") admittedReliableCount += 1;
      else admittedColdStartCount += 1;
    } else {
      rejectedCount += 1;
      if (t.outcome === "WIN") missedWinners += 1;
      else if (t.outcome === "LOSS") avoidedLosses += 1;
      else avoidedBe += 1;
    }
  }

  const reweighted = opts.enforceAdmission ? applyMtdLadder(kept) : kept.map((t) => ({ ...t }));
  const digest = crypto
    .createHash("sha256")
    .update(reweighted.map((t) => `${t.fillTime}|${t.exitTime}|${t.netR}|${t.weight}`).join("\n"))
    .digest("hex")
    .slice(0, 16);

  return {
    trades: reweighted,
    calibration: computeCalibrationMetrics(calRecords),
    rejectedCount,
    missedWinners,
    avoidedLosses,
    avoidedBe,
    admittedReliableCount,
    admittedColdStartCount,
    digest,
  };
}

function dailyNetRSeries(trades: readonly SimTrade[], eligibleDayKeys: readonly string[]): number[] {
  const byDay = new Map<string, number>();
  for (const t of trades) {
    byDay.set(t.dayId, (byDay.get(t.dayId) ?? 0) + t.weightedNetR);
  }
  return eligibleDayKeys.map((d) => byDay.get(d) ?? 0);
}

function pairedBootstrap(
  cand: readonly SimTrade[],
  ref: readonly SimTrade[],
  eligibleDayKeys: readonly string[],
  seed: number
): BootstrapStats {
  const cSeries = dailyNetRSeries(cand, eligibleDayKeys);
  const rSeries = dailyNetRSeries(ref, eligibleDayKeys);
  const diff = cSeries.map((v, i) => v - rSeries[i]);
  return runStationaryBlockBootstrap(diff, 2000, 10, seed);
}

function runForPreset(db: Database.Database, preset: CostPreset) {
  const eligibleDayKeys = XAU_WINDOWS.flatMap((w) =>
    listUtcDayKeys(w.startIso, w.endIso, true)
  );

  console.log(`\n=== Phase 05 Running Preset: ${preset} (${eligibleDayKeys.length} eligible weekdays) ===`);

  const b0Trades = XAU_WINDOWS.flatMap((w) =>
    runV4FamilyWindow(db, "B0", OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.overrides, w, preset)
  );
  const b7Trades = XAU_WINDOWS.flatMap((w) =>
    runV4FamilyWindow(db, "B7", OPT_IN_PHASE3_INTEL_PROFILES.V5_MARKET_INTELLIGENCE.overrides, w, preset)
  );
  const c1Trades = XAU_WINDOWS.flatMap((w) =>
    runV4FamilyWindow(db, "C1", OPT_IN_PHASE4_PROFILES.C1_SELECTIVE_LIQUIDITY.overrides, w, preset)
  );

  const c1Digest = crypto
    .createHash("sha256")
    .update(c1Trades.map((t) => `${t.fillTime}|${t.exitTime}|${t.netR}|${t.weight}`).join("\n"))
    .digest("hex")
    .slice(0, 16);

  // D1: exact C1 parity + probability annotation
  const d1 = runCalibratedExperiment(c1Trades, {
    id: "D1",
    enforceAdmission: false,
    useDirectionalCalibration: false,
  });
  const d1ExactParity =
    d1.trades.length === c1Trades.length &&
    Math.abs(
      d1.trades.reduce((s, t) => s + t.weightedNetR, 0) -
        c1Trades.reduce((s, t) => s + t.weightedNetR, 0)
    ) < 0.01;
  if (!d1ExactParity) {
    throw new Error(`D1 parity check failed on ${preset}: D1=${d1.trades.length}, C1=${c1Trades.length}`);
  }

  // D2: probability & EV admission (no directional split)
  const d2 = runCalibratedExperiment(c1Trades, {
    id: "D2",
    enforceAdmission: true,
    useDirectionalCalibration: false,
  });

  // D3: D2 + playbook x direction shrinkage
  const d3 = runCalibratedExperiment(c1Trades, {
    id: "D3",
    enforceAdmission: true,
    useDirectionalCalibration: true,
  });

  // Select best eligible among D1/D2/D3 strictly for D4 research-only shadow combination
  const devCandidates = [
    { id: "D1", trades: d1.trades, sum: computeSummaryMetrics(d1.trades, eligibleDayKeys) },
    { id: "D2", trades: d2.trades, sum: computeSummaryMetrics(d2.trades, eligibleDayKeys) },
    { id: "D3", trades: d3.trades, sum: computeSummaryMetrics(d3.trades, eligibleDayKeys) },
  ];
  const bestDev = [...devCandidates].sort((a, b) => {
    // Priority: win rate first when positive expectancy, else highest net R
    if (a.sum.netRWeighted > 0 && b.sum.netRWeighted > 0) {
      return b.sum.wrPct - a.sum.wrPct || b.sum.netRWeighted - a.sum.netRWeighted;
    }
    return b.sum.netRWeighted - a.sum.netRWeighted;
  })[0];

  // C2 SHORT-only shadow (research-only, NEVER promoted on previously examined data)
  const c2ShortTrades = XAU_WINDOWS.flatMap((w) => runC2ShortOnlyWindow(db, w, preset));
  const byId = new Map<string, SimTrade>();
  const arbCandidates: ArbitratorTradeCandidate[] = [];
  for (const t of bestDev.trades) {
    byId.set(t.id, t);
    arbCandidates.push({
      id: t.id,
      instrument: "XAUUSD",
      direction: t.direction,
      playbookId: t.playbookId,
      signalTimeMs: t.signalTime,
      fillTimeMs: t.fillTime,
      exitTimeMs: t.exitTime,
      netR: t.netR,
      weightedNetR: t.weightedNetR,
      grossR: t.grossR,
      costR: t.costR,
      outcome: t.outcome,
      sourcePriority: 1,
    });
  }
  for (const t of c2ShortTrades) {
    byId.set(t.id, t);
    arbCandidates.push({
      id: t.id,
      instrument: "XAUUSD",
      direction: t.direction,
      playbookId: t.playbookId,
      signalTimeMs: t.signalTime,
      fillTimeMs: t.fillTime,
      exitTimeMs: t.exitTime,
      netR: t.netR,
      weightedNetR: t.weightedNetR,
      grossR: t.grossR,
      costR: t.costR,
      outcome: t.outcome,
      sourcePriority: 2,
    });
  }
  const d4Arb = arbitratePortfolioCandidates(
    arbCandidates,
    {
      maxDailyTradesTotal: 4,
      maxOpenPositionsPerInstrument: 1,
      maxTotalOpenPositions: 1,
    },
    eligibleDayKeys
  );
  const d4Trades = applyMtdLadder(
    d4Arb.executed.map((c) => ({ ...byId.get(c.id)!, source: "D4" }))
  );

  // Signal Quality Dimension Diagnostics on C1
  const qualityDiagnostics = {
    directionalTier: groupBreakdown(c1Trades, (t) => t.directionalTier ?? "UNKNOWN"),
    locationTier: groupBreakdown(c1Trades, (t) => t.locationTier ?? "UNKNOWN"),
    liquidityTier: groupBreakdown(c1Trades, (t) => t.liquidityTier ?? "UNKNOWN"),
    wallClearanceTier: groupBreakdown(c1Trades, (t) => t.wallClearanceTier ?? "UNKNOWN"),
    costToRiskBand: groupBreakdown(c1Trades, (t) => t.costToRiskBand ?? "UNKNOWN"),
    convictionBand: groupBreakdown(c1Trades, (t) => t.convictionBand ?? "UNKNOWN"),
  };

  const makeEntry = (
    id: string,
    trades: SimTrade[],
    extra: Record<string, unknown> = {}
  ) => ({
    id,
    summary: computeSummaryMetrics(trades, eligibleDayKeys),
    byWindow: groupBreakdown(trades, (t) => t.windowId),
    byMonth: groupBreakdown(trades, (t) => t.monthId),
    byPlaybook: groupBreakdown(trades, (t) => t.playbookId),
    byPlaybookDirection: groupBreakdown(trades, (t) => `${t.playbookId}:${t.direction}`),
    vsB0Bootstrap: pairedBootstrap(trades, b0Trades, eligibleDayKeys, 42),
    vsC1Bootstrap: pairedBootstrap(trades, c1Trades, eligibleDayKeys, 99),
    ...extra,
  });

  const out = {
    preset,
    eligibleDays: eligibleDayKeys.length,
    c1Digest,
    d1ExactParityWithC1: d1ExactParity,
    selectedBestDevForD4: bestDev.id,
    models: {
      B0: makeEntry("B0", b0Trades),
      B7: makeEntry("B7", b7Trades),
      C1: makeEntry("C1", c1Trades),
      D1: makeEntry("D1", d1.trades, {
        calibration: d1.calibration,
        digest: d1.digest,
      }),
      D2: makeEntry("D2", d2.trades, {
        calibration: d2.calibration,
        rejectedCount: d2.rejectedCount,
        missedWinners: d2.missedWinners,
        avoidedLosses: d2.avoidedLosses,
        avoidedBe: d2.avoidedBe,
        admittedReliableCount: d2.admittedReliableCount,
        admittedColdStartCount: d2.admittedColdStartCount,
      }),
      D3: makeEntry("D3", d3.trades, {
        calibration: d3.calibration,
        rejectedCount: d3.rejectedCount,
        missedWinners: d3.missedWinners,
        avoidedLosses: d3.avoidedLosses,
        avoidedBe: d3.avoidedBe,
        admittedReliableCount: d3.admittedReliableCount,
        admittedColdStartCount: d3.admittedColdStartCount,
      }),
      C2_SHORT_SHADOW: makeEntry("C2_SHORT_SHADOW", c2ShortTrades, {
        researchOnlyShadow: true,
      }),
      D4: makeEntry("D4", d4Trades, {
        researchOnlyShadow: true,
        foundation: `${bestDev.id} + C2_SHORT_SHADOW`,
        arbitration: d4Arb.counts,
      }),
    },
    qualityDiagnostics,
  };

  for (const [k, v] of Object.entries(out.models)) {
    const s = v.summary;
    console.log(
      `  ${k.padEnd(16)} n=${String(s.n).padStart(4)} WR=${s.wrPct.toFixed(1)}% [${s.wilsonLow}-${s.wilsonHigh}] ` +
        `netR=${s.netRWeighted >= 0 ? "+" : ""}${s.netRWeighted.toFixed(2)}R PF=${s.pf.toFixed(2)} ` +
        `DD=${s.maxDdR.toFixed(2)}R (${s.maxEqDdPct.toFixed(2)}%) ${s.signalsPerDay.toFixed(2)}/d ` +
        `BUY=${s.longStats.wrPct}% SELL=${s.shortStats.wrPct}%`
    );
  }
  console.log(
    `  D1 Brier=${d1.calibration.brierScore} vs Base=${d1.calibration.baseRateBrierScore} ` +
      `ECE=${d1.calibration.ece} Cov=${d1.calibration.coveragePct}%`
  );
  console.log(
    `  D2 rejected=${d2.rejectedCount} (missedW=${d2.missedWinners}, avoidedL=${d2.avoidedLosses}) | ` +
      `D3 rejected=${d3.rejectedCount} (missedW=${d3.missedWinners}, avoidedL=${d3.avoidedLosses})`
  );

  return out;
}

function main() {
  const presetArg = process.argv.find((a) => a.startsWith("--preset="))?.split("=")[1] as
    | CostPreset
    | undefined;
  const presets: CostPreset[] = presetArg
    ? [presetArg]
    : ["RAW_ECN", "MODERATE_LIVE", "FINAGE_STRESS"];

  const db = new Database(DB_PATH, { readonly: true });
  let existing: Record<string, unknown> = {};
  if (fs.existsSync(OUT_JSON)) {
    existing = JSON.parse(fs.readFileSync(OUT_JSON, "utf8")) as Record<string, unknown>;
  }
  const byPreset: Record<string, unknown> = {
    ...((existing.byPreset as Record<string, unknown> | undefined) ?? {}),
  };

  for (const p of presets) {
    byPreset[p] = runForPreset(db, p);
  }
  db.close();

  const payload = {
    phase: "PHASE_05_ACCURACY_FIRST_FINAL_VALIDATION",
    generatedAt: new Date().toISOString(),
    dbPath: "data/phase02b-candles.sqlite",
    holdoutDisclosure:
      "2024, 2025_H1, and 2026 were previously examined in Phases 01-04 (NOT untouched blind holdouts). Genuine unseen validation after 2026-12-30 is PENDING_UNSEEN_VALIDATION.",
    byPreset,
  };
  fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify(payload, null, 2));
  console.log(`\nSaved ${OUT_JSON}`);
}

main();
