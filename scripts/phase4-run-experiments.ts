import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { BreakoutRetestEngine, type BreakoutFunnelStats } from "../src/core/breakout-retest";
import {
  BtcStructureMomentumEngine,
  computeModeledBtcFundingUsdPerBtc,
  diagnoseBtcStopFeasibility,
  type BtcExecutionVenue,
  type BtcFunnelStats,
} from "../src/core/btc-structure-momentum";
import { computeWilderAtrSeries, estimateRoundTripCost } from "../src/core/indicators";
import {
  arbitratePortfolioCandidates,
  buildDailySignalDistribution,
  computeDailyReturnCorrelation,
  listUtcDayKeys,
  type ArbitrationCounts,
  type ArbitratorTradeCandidate,
  type DailySignalDistribution,
} from "../src/core/portfolio-arbitrator";
import { MtdDrawdownLadder } from "../src/core/portfolio-risk";
import {
  OPT_IN_PHASE3_INTEL_PROFILES,
  OPT_IN_PHASE3_PROFILES,
  OPT_IN_PHASE4_PROFILES,
} from "../src/core/production-profiles";
import {
  computeDeflatedSharpeRatio,
  runStationaryBlockBootstrap,
  type BootstrapStats,
  type DeflatedSharpeResult,
} from "../src/core/phase3-stats";
import { analyzeMergedCandlesStartToEnd } from "../src/core/range-analyzer";
import { isXauMarketClosedUtc } from "../src/core/regime-gate";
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
const OUT_JSON = path.join(process.cwd(), "data", "audit", "phase4-results.json");
const WARMUP_DAYS = 24;
const RISK_PCT = 0.25;
const COST_PRESETS: readonly CostPreset[] = ["RAW_ECN", "MODERATE_LIVE", "FINAGE_STRESS"];

const XAU_WINDOWS = [
  { id: "2024", year: 2024, startIso: "2024-01-01", endIso: "2024-12-31" },
  { id: "2025_H1", year: 2025, startIso: "2025-01-01", endIso: "2025-06-30" },
  { id: "2026", year: 2026, startIso: "2026-01-01", endIso: "2026-12-29" },
] as const;

const BTC_WINDOW = { id: "2026", year: 2026, startIso: "2026-01-01", endIso: "2026-12-29" } as const;

function round(n: number, d = 2): number {
  const f = Math.pow(10, d);
  return Math.round(n * f) / f;
}

interface SimTrade {
  id: string;
  source: "B0" | "B7" | "C1" | "C2" | "C3_PERP" | "C3_SPOT";
  instrument: Instrument;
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
  fundingUsdPerUnit: number;
  fundingIntervals: number;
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
  isWeekendUtc: boolean;
  metaTag?: string; // boundaryKind for C2, m15Setup for C3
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
  longStats: { n: number; wins: number; wrPct: number; netRWeighted: number; pf: number };
  shortStats: { n: number; wins: number; wrPct: number; netRWeighted: number; pf: number };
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

function dirBreakdown(trades: readonly SimTrade[], dir: "LONG" | "SHORT") {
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

function monthlyBreakdown(trades: readonly SimTrade[]) {
  const map = new Map<string, SimTrade[]>();
  for (const t of trades) {
    const arr = map.get(t.monthId) ?? [];
    arr.push(t);
    map.set(t.monthId, arr);
  }
  const out: Record<
    string,
    { n: number; wins: number; wrPct: number; netRWeighted: number; netRUnwt: number; pf: number }
  > = {};
  for (const [m, arr] of [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const wins = arr.filter((t) => t.outcome === "WIN").length;
    const gp = arr.filter((t) => t.weightedNetR > 0).reduce((s, t) => s + t.weightedNetR, 0);
    const gl = Math.abs(arr.filter((t) => t.weightedNetR < 0).reduce((s, t) => s + t.weightedNetR, 0));
    out[m] = {
      n: arr.length,
      wins,
      wrPct: arr.length > 0 ? round((wins / arr.length) * 100, 1) : 0,
      netRWeighted: round(arr.reduce((s, t) => s + t.weightedNetR, 0), 2),
      netRUnwt: round(arr.reduce((s, t) => s + t.netR, 0), 2),
      pf: gl > 0 ? round(gp / gl, 2) : gp > 0 ? 99 : 0,
    };
  }
  return out;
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
): { trades: SimTrade[]; digest: string; dossiers: number; rejected: number } {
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
    const dow = new Date(ph.fillTime).getUTCDay();

    trades.push({
      id: `${source}_${d.id}`,
      source,
      instrument: "XAUUSD",
      windowId: win.id,
      year: win.year,
      monthId: new Date(ph.fillTime).toISOString().slice(0, 7),
      dayId: new Date(ph.fillTime).toISOString().slice(0, 10),
      direction: d.direction,
      playbookId: d.playbookId ?? "UNKNOWN" as PlaybookId,
      session: d.session,
      signalTime: d.triggerCandleTime,
      fillTime: ph.fillTime,
      exitTime: ph.exitTime,
      entryPrice: ph.fillPrice,
      stopLoss: d.stopLoss,
      takeProfit: d.takeProfit,
      exitPrice: ph.exitPrice,
      costUsd: round(costUsd, 4),
      fundingUsdPerUnit: 0,
      fundingIntervals: 0,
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
      isWeekendUtc: dow === 0 || dow === 6,
    });
  }

  trades.sort((a, b) => a.fillTime - b.fillTime || a.signalTime - b.signalTime);
  const ladder = new MtdDrawdownLadder();
  const pending: { exitTime: number; weightedR: number }[] = [];
  for (const t of trades) {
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

  const digest = crypto
    .createHash("sha256")
    .update(trades.map((t) => `${t.id}|${t.fillTime}|${t.exitTime}|${t.netR}|${t.weight}`).join("\n"))
    .digest("hex")
    .slice(0, 16);
  const rejected = result.candidates.filter((c) => c.status !== "CONFIRMED_SIGNAL").length;

  return { trades, digest, dossiers: result.signals.length, rejected };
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

function runC2Window(
  db: Database.Database,
  win: (typeof XAU_WINDOWS)[number],
  costPreset: CostPreset
): { trades: SimTrade[]; funnel: BreakoutFunnelStats; skippedBusy: number } {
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
    boundaryKind: string;
  } | null = null;
  const trades: SimTrade[] = [];
  let skippedBusy = 0;

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (isXauMarketClosedUtc(b.time, b)) continue;

    // 1. Check active open position conservatively SL-first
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
        const dow = new Date(openPos.fillTime).getUTCDay();
        trades.push({
          id: openPos.id,
          source: "C2",
          instrument: "XAUUSD",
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
          fundingUsdPerUnit: 0,
          fundingIntervals: 0,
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
          isWeekendUtc: dow === 0 || dow === 6,
          metaTag: openPos.boundaryKind,
        });
        openPos = null;
      }
    }

    // 2. Fill pending signal at NEXT eligible 1m bar open
    if (pendingSignal) {
      if (!openPos && b.time >= analysisStartMs && b.time <= analysisEndMs) {
        const fc = estimateRoundTripCost("XAUUSD", b.open, costModel, undefined, "MARKET");
        const isLong = pendingSignal.direction === "LONG";
        const entryPrice = isLong ? b.open + fc.entryEmbeddedCost : b.open - fc.entryEmbeddedCost;
        const stopDist = isLong
          ? entryPrice - pendingSignal.stopLoss
          : pendingSignal.stopLoss - entryPrice;
        const targetDist = isLong
          ? pendingSignal.takeProfit - entryPrice
          : entryPrice - pendingSignal.takeProfit;
        if (stopDist > 0 && targetDist > 0) {
          openPos = {
            id: pendingSignal.id,
            direction: pendingSignal.direction,
            signalTime: pendingSignal.signalTimeMs,
            fillTime: b.time,
            entryPrice,
            stopLoss: pendingSignal.stopLoss,
            takeProfit: pendingSignal.takeProfit,
            entryCost: fc.entryEmbeddedCost,
            exitCost: fc.remainingExitCost,
            plannedRisk: stopDist + fc.remainingExitCost,
            session: pendingSignal.session,
            boundaryKind: pendingSignal.boundaryKind,
          };
        }
      } else if (openPos) {
        skippedBusy += 1;
      }
      pendingSignal = null;
    }

    // 3. Push closed 1m bar into HTF aggregators (strictly causal)
    const closed1h = agg1h.push1m(b);
    const closed15 = agg15.push1m(b);
    const closed5 = agg5.push1m(b);

    void closed1h;
    if (closed15) {
      engine.onClosed15m(agg15.closed, agg1h.closed);
    }
    if (closed5 && b.time >= analysisStartMs && b.time <= analysisEndMs) {
      const sig = engine.onClosed5m(agg5.closed, agg15.closed);
      if (sig) {
        pendingSignal = sig;
      }
    }
  }

  return { trades, funnel: { ...engine.funnel }, skippedBusy };
}

function runC3BtcWindow(
  db: Database.Database,
  venue: BtcExecutionVenue,
  fundingMultiplier: number,
  costPreset: CostPreset
): {
  trades: SimTrade[];
  funnel: BtcFunnelStats;
  skippedBusy: number;
  fundingTotalR: number;
  feasibilityAudit: {
    m5BarsEvaluated: number;
    m5ContradictoryPct: number;
    m15ContradictoryPct: number;
  };
} {
  const analysisStartMs = Date.parse(`${BTC_WINDOW.startIso}T00:00:00Z`);
  const analysisEndMs = Date.parse(`${BTC_WINDOW.endIso}T23:59:59.999Z`);
  const bars = loadCandles(db, "BTCUSD", analysisStartMs - WARMUP_DAYS * 86_400_000, analysisEndMs);
  const costModel = resolveCostModelForPreset("BTCUSD", costPreset);
  const engine = new BtcStructureMomentumEngine({
    costModel,
    gateCostPreset: costPreset,
    venue,
    specs: { fundingMultiplier },
  });

  const agg5 = new CausalTfAggregator(TF_MS["5m"], 60);
  const agg15 = new CausalTfAggregator(TF_MS["15m"], 60);
  const agg1h = new CausalTfAggregator(TF_MS["1h"], 80);
  const agg4h = new CausalTfAggregator(TF_MS["4h"], 80);

  let pendingSignal: ReturnType<BtcStructureMomentumEngine["evaluateOnClosed5m"]> = null;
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
    m15Setup: string;
    isWeekendUtc: boolean;
  } | null = null;
  const trades: SimTrade[] = [];
  let skippedBusy = 0;
  let fundingTotalR = 0;

  // Track global BTC stop-feasibility across 5m vs 15m ATR during 2026
  const m5All: Candle[] = [];
  const m15All: Candle[] = [];
  let m5BarsEvaluated = 0;
  let m5Contradictory = 0;
  let m15Contradictory = 0;

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];

    // 1. Check active open position conservatively SL-first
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
        const fund = computeModeledBtcFundingUsdPerBtc({
          entryPrice: openPos.entryPrice,
          direction: openPos.direction,
          fillTimeMs: openPos.fillTime,
          exitTimeMs: b.time,
          fundingRatePer8h: 0.0001,
          fundingMultiplier,
          venue,
          conservativeAlwaysCost: true,
        });
        const grossMove = isLong ? exitPrice - openPos.entryPrice : openPos.entryPrice - exitPrice;
        const grossR = (grossMove + openPos.entryCost) / openPos.plannedRisk;
        const netR = (grossMove - openPos.exitCost - fund.fundingCostUsdPerBtc) / openPos.plannedRisk;
        const costR = (openPos.entryCost + openPos.exitCost + fund.fundingCostUsdPerBtc) / openPos.plannedRisk;
        fundingTotalR += fund.fundingCostUsdPerBtc / openPos.plannedRisk;

        trades.push({
          id: openPos.id,
          source: venue === "PERP" ? "C3_PERP" : "C3_SPOT",
          instrument: "BTCUSD",
          windowId: BTC_WINDOW.id,
          year: BTC_WINDOW.year,
          monthId: new Date(openPos.fillTime).toISOString().slice(0, 7),
          dayId: new Date(openPos.fillTime).toISOString().slice(0, 10),
          direction: openPos.direction,
          playbookId: "BTC_STRUCTURE_MOMENTUM",
          session: openPos.isWeekendUtc ? "WEEKEND_24_7" : "WEEKDAY_24_7",
          signalTime: openPos.signalTime,
          fillTime: openPos.fillTime,
          exitTime: b.time,
          entryPrice: round(openPos.entryPrice, 2),
          stopLoss: openPos.stopLoss,
          takeProfit: openPos.takeProfit,
          exitPrice: round(exitPrice, 2),
          costUsd: round(openPos.entryCost + openPos.exitCost + fund.fundingCostUsdPerBtc, 2),
          fundingUsdPerUnit: round(fund.fundingCostUsdPerBtc, 2),
          fundingIntervals: fund.fundingIntervals,
          plannedRiskUsd: round(openPos.plannedRisk, 2),
          costR: round(costR, 4),
          grossR: round(grossR, 4),
          netR: round(netR, 4),
          rawWeight: 1.0,
          weight: 1.0,
          weightedNetR: round(netR, 4),
          outcome: netR > 0.03 ? "WIN" : netR < -0.03 ? "LOSS" : "BREAKEVEN",
          exitReason,
          holdMinutes: round((b.time - openPos.fillTime) / 60_000, 1),
          isWeekendUtc: openPos.isWeekendUtc,
          metaTag: openPos.m15Setup,
        });
        openPos = null;
      }
    }

    // 2. Fill pending signal at NEXT eligible 1m bar open
    if (pendingSignal) {
      if (!openPos && b.time >= analysisStartMs && b.time <= analysisEndMs) {
        const fc = estimateRoundTripCost("BTCUSD", b.open, costModel, undefined, "MARKET");
        const isLong = pendingSignal.direction === "LONG";
        const entryPrice = isLong ? b.open + fc.entryEmbeddedCost : b.open - fc.entryEmbeddedCost;
        const stopDist = isLong
          ? entryPrice - pendingSignal.stopLoss
          : pendingSignal.stopLoss - entryPrice;
        const targetDist = isLong
          ? pendingSignal.takeProfit - entryPrice
          : entryPrice - pendingSignal.takeProfit;
        if (stopDist > 0 && targetDist > 0) {
          openPos = {
            id: pendingSignal.id,
            direction: pendingSignal.direction,
            signalTime: pendingSignal.signalTimeMs,
            fillTime: b.time,
            entryPrice,
            stopLoss: pendingSignal.stopLoss,
            takeProfit: pendingSignal.takeProfit,
            entryCost: fc.entryEmbeddedCost,
            exitCost: fc.remainingExitCost,
            plannedRisk: stopDist + fc.remainingExitCost,
            m15Setup: pendingSignal.m15Setup,
            isWeekendUtc: pendingSignal.isWeekendUtc,
          };
        }
      } else if (openPos) {
        skippedBusy += 1;
      }
      pendingSignal = null;
    }

    agg4h.push1m(b);
    const closed1h = agg1h.push1m(b);
    const closed15 = agg15.push1m(b);
    const closed5 = agg5.push1m(b);
    void closed1h;

    if (closed15 && agg15.closed.length > 0) {
      m15All.push(agg15.closed[agg15.closed.length - 1]);
    }
    if (closed5 && agg5.closed.length > 0) {
      m5All.push(agg5.closed[agg5.closed.length - 1]);
      if (b.time >= analysisStartMs && b.time <= analysisEndMs) {
        const sig = engine.evaluateOnClosed5m({
          h4Candles: agg4h.closed,
          h1Candles: agg1h.closed,
          m15Candles: agg15.closed,
          m5Candles: agg5.closed,
        });
        if (sig) pendingSignal = sig;
      }
    }
  }

  // Sample feasibility across 2026 bars once after loop
  const atr5 = computeWilderAtrSeries(m5All, 14);
  const atr15 = computeWilderAtrSeries(m15All, 14);
  const m15Times = m15All.map((c) => c.time);
  let p15 = 0;
  for (let i = 14; i < m5All.length; i++) {
    const t = m5All[i].time;
    if (t < analysisStartMs || t > analysisEndMs) continue;
    const a5 = atr5[i];
    if (!a5 || a5 <= 0) continue;
    while (p15 + 1 < m15Times.length && m15Times[p15 + 1] <= t) p15 += 1;
    const a15 = atr15[p15];
    const rtCost = estimateRoundTripCost("BTCUSD", m5All[i].close, costModel, undefined, "MARKET").roundTripCost;
    m5BarsEvaluated += 1;
    if (diagnoseBtcStopFeasibility({ entryPrice: m5All[i].close, trigAtr: a5, roundTripCostUsd: rtCost }).contradictory) {
      m5Contradictory += 1;
    }
    if (a15 && a15 > 0 && diagnoseBtcStopFeasibility({ entryPrice: m5All[i].close, trigAtr: a15, roundTripCostUsd: rtCost }).contradictory) {
      m15Contradictory += 1;
    }
  }

  return {
    trades,
    funnel: { ...engine.funnel },
    skippedBusy,
    fundingTotalR: round(fundingTotalR, 2),
    feasibilityAudit: {
      m5BarsEvaluated,
      m5ContradictoryPct: m5BarsEvaluated > 0 ? round((m5Contradictory / m5BarsEvaluated) * 100, 1) : 0,
      m15ContradictoryPct: m5BarsEvaluated > 0 ? round((m15Contradictory / m5BarsEvaluated) * 100, 1) : 0,
    },
  };
}

function toArbCand(t: SimTrade, priority: number): ArbitratorTradeCandidate {
  return {
    id: t.id,
    instrument: t.instrument,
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
    sourcePriority: priority,
  };
}

function statsPack(trades: readonly SimTrade[]): {
  bootstrap: BootstrapStats;
  dsr: DeflatedSharpeResult;
} {
  const rets = [...trades]
    .sort((a, b) => a.fillTime - b.fillTime)
    .map((t) => t.weightedNetR);
  return {
    bootstrap: runStationaryBlockBootstrap(rets, 2000, 10, 42),
    dsr: computeDeflatedSharpeRatio(rets, [1, 25, 100]),
  };
}

function dailyRetMap(trades: readonly SimTrade[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const t of trades) {
    m.set(t.dayId, (m.get(t.dayId) ?? 0) + t.weightedNetR);
  }
  return m;
}

async function main() {
  if (!fs.existsSync(DB_PATH)) {
    throw new Error(`Missing SQLite archive: ${DB_PATH}`);
  }
  const db = new Database(DB_PATH, { readonly: true });

  // 1. Verify dataset coverage
  const covRows = db
    .prepare(
      `SELECT instrument, COUNT(*) as cnt, MIN(time) as minT, MAX(time) as maxT
       FROM candles_cache GROUP BY instrument`
    )
    .all() as { instrument: string; cnt: number; minT: number; maxT: number }[];
  const coverage = covRows.map((r) => ({
    instrument: r.instrument,
    count: r.cnt,
    firstIso: new Date(r.minT).toISOString(),
    lastIso: new Date(r.maxT).toISOString(),
  }));
  console.log("[P4] DB Coverage:", JSON.stringify(coverage));

  const xauWeekdaysAll = [
    ...listUtcDayKeys("2024-01-01", "2024-12-31", true),
    ...listUtcDayKeys("2025-01-01", "2025-06-30", true),
    ...listUtcDayKeys("2026-01-01", "2026-12-29", true),
  ];
  const btcDays2026 = listUtcDayKeys("2026-01-01", "2026-12-29", false);
  const xauWeekdays2026 = listUtcDayKeys("2026-01-01", "2026-12-29", true);

  const presetArg = process.argv.find((a) => a.startsWith("--preset="))?.split("=")[1]?.toUpperCase() as
    | CostPreset
    | undefined;
  const presetsToRun: readonly CostPreset[] =
    presetArg && COST_PRESETS.includes(presetArg) ? [presetArg] : COST_PRESETS;

  let output: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    coverage,
    xauWeekdaysAll: xauWeekdaysAll.length,
    xauWeekdays2026: xauWeekdays2026.length,
    btcDays2026: btcDays2026.length,
    byPreset: {} as Record<string, unknown>,
  };
  if (fs.existsSync(OUT_JSON) && presetArg) {
    try {
      const existing = JSON.parse(fs.readFileSync(OUT_JSON, "utf8")) as Record<string, unknown>;
      if (existing && typeof existing.byPreset === "object" && existing.byPreset) {
        output = { ...existing, generatedAt: new Date().toISOString(), coverage };
      }
    } catch {
      // start fresh
    }
  }

  const byPreset = output.byPreset as Record<string, unknown>;

  for (const preset of presetsToRun) {
    console.log(`\n[P4] === Running Cost Preset: ${preset} ===`);

    // B0, B7, C1 across all 3 XAUUSD windows
    const runFamily = (source: "B0" | "B7" | "C1", ov: StrategyExperimentConfig) => {
      const allTrades: SimTrade[] = [];
      const windows: Record<string, unknown> = {};
      const digests: Record<string, string> = {};
      let dossiers = 0;
      let rejected = 0;
      for (const w of XAU_WINDOWS) {
        const res = runV4FamilyWindow(db, source, ov, w, preset);
        const wDays = listUtcDayKeys(w.startIso, w.endIso, true);
        windows[w.id] = computeSummaryMetrics(res.trades, wDays);
        digests[w.id] = res.digest;
        dossiers += res.dossiers;
        rejected += res.rejected;
        allTrades.push(...res.trades);
      }
      return {
        allTrades,
        summary: {
          combined: computeSummaryMetrics(allTrades, xauWeekdaysAll),
          windows,
          digests,
          dossiers,
          rejected,
          monthly: monthlyBreakdown(allTrades),
          playbooks: groupBreakdown(allTrades, (t) => t.playbookId),
          stats: statsPack(allTrades),
        },
      };
    };

    const b0 = runFamily("B0", OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.overrides);
    console.log(`  B0: ${b0.summary.combined.n}t ${b0.summary.combined.wrPct}% WR ${b0.summary.combined.netRWeighted}R PF=${b0.summary.combined.pf}`);

    const b7 = runFamily("B7", OPT_IN_PHASE3_INTEL_PROFILES.V5_MARKET_INTELLIGENCE.overrides);
    console.log(`  B7: ${b7.summary.combined.n}t ${b7.summary.combined.wrPct}% WR ${b7.summary.combined.netRWeighted}R PF=${b7.summary.combined.pf}`);

    const c1 = runFamily("C1", OPT_IN_PHASE4_PROFILES.C1_SELECTIVE_LIQUIDITY.overrides);
    console.log(`  C1: ${c1.summary.combined.n}t ${c1.summary.combined.wrPct}% WR ${c1.summary.combined.netRWeighted}R PF=${c1.summary.combined.pf}`);

    // C2: Standalone XAUUSD Breakout-Retest Continuation
    const c2All: SimTrade[] = [];
    const c2Windows: Record<string, unknown> = {};
    const c2FunnelTotal: BreakoutFunnelStats = {
      breakoutsDetected: 0,
      validRetests: 0,
      confirmedOpportunities: 0,
      invalidatedBreakouts: 0,
      runawayMovements: 0,
      expiredSetups: 0,
      rejectedInsufficientRR: 0,
      rejectedStopBounds: 0,
      rejectedH1Context: 0,
      duplicatesSkipped: 0,
    };
    let c2SkippedBusy = 0;
    for (const w of XAU_WINDOWS) {
      const res = runC2Window(db, w, preset);
      const wDays = listUtcDayKeys(w.startIso, w.endIso, true);
      c2Windows[w.id] = {
        metrics: computeSummaryMetrics(res.trades, wDays),
        funnel: res.funnel,
        skippedBusy: res.skippedBusy,
      };
      c2All.push(...res.trades);
      c2SkippedBusy += res.skippedBusy;
      for (const k of Object.keys(c2FunnelTotal) as (keyof BreakoutFunnelStats)[]) {
        c2FunnelTotal[k] += res.funnel[k];
      }
    }
    const c2Combined = computeSummaryMetrics(c2All, xauWeekdaysAll);
    console.log(`  C2: ${c2Combined.n}t ${c2Combined.wrPct}% WR ${c2Combined.netRWeighted}R PF=${c2Combined.pf} (brks=${c2FunnelTotal.breakoutsDetected}, retests=${c2FunnelTotal.validRetests})`);

    // C3: Standalone BTCUSD Structure Momentum (PERP 0x/1x/2x + SPOT)
    const c3Perp0 = runC3BtcWindow(db, "PERP", 0, preset);
    const c3Perp1 = runC3BtcWindow(db, "PERP", 1, preset);
    const c3Perp2 = runC3BtcWindow(db, "PERP", 2, preset);
    const c3Spot = runC3BtcWindow(db, "SPOT", 0, preset);
    const c3p1m = computeSummaryMetrics(c3Perp1.trades, btcDays2026);
    const c3sm = computeSummaryMetrics(c3Spot.trades, btcDays2026);
    console.log(`  C3 PERP 1x: ${c3p1m.n}t ${c3p1m.wrPct}% WR ${c3p1m.netRWeighted}R PF=${c3p1m.pf} fund=${c3Perp1.fundingTotalR}R (5mContra=${c3Perp1.feasibilityAudit.m5ContradictoryPct}% 15mContra=${c3Perp1.feasibilityAudit.m15ContradictoryPct}%)`);
    console.log(`  C3 SPOT:    ${c3sm.n}t ${c3sm.wrPct}% WR ${c3sm.netRWeighted}R PF=${c3sm.pf}`);

    // Portfolio helper converting arbitrated IDs back to SimTrades
    const runPortfolio = (
      trades: readonly SimTrade[],
      priorityMap: Record<string, number>,
      dayKeys: readonly string[],
      maxTotalOpen: number
    ): {
      executed: SimTrade[];
      metrics: SummaryMetrics;
      counts: ArbitrationCounts;
      uniqueSignalDistribution: DailySignalDistribution;
      maxSimultaneousOpen: number;
      monthly: ReturnType<typeof monthlyBreakdown>;
      playbooks: ReturnType<typeof groupBreakdown>;
      instruments: ReturnType<typeof groupBreakdown>;
      stats: ReturnType<typeof statsPack>;
    } => {
      const lookup = new Map(trades.map((t) => [t.id, t]));
      const arb = arbitratePortfolioCandidates(
        trades.map((t) => toArbCand(t, priorityMap[t.source] ?? 9)),
        {
          maxDailyTradesTotal: 4,
          maxOpenPositionsPerInstrument: 1,
          maxTotalOpenPositions: maxTotalOpen,
          dailyLossLimitR: 2.0,
          dailyProfitLimitR: 3.5,
        },
        dayKeys
      );
      const execTrades = arb.executed.map((c) => lookup.get(c.id)!).filter(Boolean);
      return {
        executed: execTrades,
        metrics: computeSummaryMetrics(execTrades, dayKeys),
        counts: arb.counts,
        uniqueSignalDistribution: arb.dailyUniqueSignalDistribution,
        maxSimultaneousOpen: arb.maxSimultaneousOpen,
        monthly: monthlyBreakdown(execTrades),
        playbooks: groupBreakdown(execTrades, (t) => t.playbookId),
        instruments: groupBreakdown(execTrades, (t) => t.instrument),
        stats: statsPack(execTrades),
      };
    };

    // C4: B0 + C2 (XAUUSD 2024/2025H1/2026)
    const c4 = runPortfolio([...b0.allTrades, ...c2All], { B0: 1, C2: 2 }, xauWeekdaysAll, 1);
    const c4Windows: Record<string, unknown> = {};
    for (const w of XAU_WINDOWS) {
      const wDays = listUtcDayKeys(w.startIso, w.endIso, true);
      c4Windows[w.id] = computeSummaryMetrics(
        c4.executed.filter((t) => t.windowId === w.id),
        wDays
      );
    }
    console.log(`  C4 (B0+C2): ${c4.metrics.n}t ${c4.metrics.wrPct}% WR ${c4.metrics.netRWeighted}R PF=${c4.metrics.pf} dd=${c4.metrics.maxDdR}R`);

    // C5: C1 + C2 (XAUUSD 2024/2025H1/2026)
    const c5 = runPortfolio([...c1.allTrades, ...c2All], { C1: 1, C2: 2 }, xauWeekdaysAll, 1);
    const c5Windows: Record<string, unknown> = {};
    for (const w of XAU_WINDOWS) {
      const wDays = listUtcDayKeys(w.startIso, w.endIso, true);
      c5Windows[w.id] = computeSummaryMetrics(
        c5.executed.filter((t) => t.windowId === w.id),
        wDays
      );
    }
    console.log(`  C5 (C1+C2): ${c5.metrics.n}t ${c5.metrics.wrPct}% WR ${c5.metrics.netRWeighted}R PF=${c5.metrics.pf} dd=${c5.metrics.maxDdR}R`);

    // C6: C5 (XAUUSD 2026) + C3 PERP 1x (BTCUSD 2026) — OVERLAPPING 2026 ONLY
    const c5_2026 = c5.executed.filter((t) => t.windowId === "2026");
    const c6 = runPortfolio(
      [...c5_2026, ...c3Perp1.trades],
      { C1: 1, C2: 2, C3_PERP: 3 },
      btcDays2026,
      2
    );
    const corrCalendar = computeDailyReturnCorrelation(
      dailyRetMap(c5_2026),
      dailyRetMap(c3Perp1.trades),
      btcDays2026
    );
    const corrWeekdays = computeDailyReturnCorrelation(
      dailyRetMap(c5_2026),
      dailyRetMap(c3Perp1.trades),
      xauWeekdays2026
    );
    console.log(`  C6 (C5+C3 2026 only): ${c6.metrics.n}t ${c6.metrics.wrPct}% WR ${c6.metrics.netRWeighted}R PF=${c6.metrics.pf} simCross=${c6.counts.simultaneousCrossInstrumentTrades} corrWd=${corrWeekdays.correlation}`);

    byPreset[preset] = {
      B0: b0.summary,
      B7: b7.summary,
      C1: c1.summary,
      C2: {
        combined: c2Combined,
        windows: c2Windows,
        funnel: c2FunnelTotal,
        skippedBusy: c2SkippedBusy,
        boundaryKinds: groupBreakdown(c2All, (t) => t.metaTag ?? "UNKNOWN"),
        sessions: groupBreakdown(c2All, (t) => t.session),
        monthly: monthlyBreakdown(c2All),
        stats: statsPack(c2All),
      },
      C3: {
        PERP_0X: {
          metrics: computeSummaryMetrics(c3Perp0.trades, btcDays2026),
          fundingTotalR: c3Perp0.fundingTotalR,
          funnel: c3Perp0.funnel,
          skippedBusy: c3Perp0.skippedBusy,
        },
        PERP_1X: {
          metrics: c3p1m,
          fundingTotalR: c3Perp1.fundingTotalR,
          funnel: c3Perp1.funnel,
          skippedBusy: c3Perp1.skippedBusy,
          setups: groupBreakdown(c3Perp1.trades, (t) => t.metaTag ?? "UNKNOWN"),
          weekendVsWeekday: groupBreakdown(c3Perp1.trades, (t) =>
            t.isWeekendUtc ? "WEEKEND_UTC" : "WEEKDAY_UTC"
          ),
          monthly: monthlyBreakdown(c3Perp1.trades),
          stats: statsPack(c3Perp1.trades),
        },
        PERP_2X: {
          metrics: computeSummaryMetrics(c3Perp2.trades, btcDays2026),
          fundingTotalR: c3Perp2.fundingTotalR,
          funnel: c3Perp2.funnel,
          skippedBusy: c3Perp2.skippedBusy,
        },
        SPOT: {
          metrics: c3sm,
          funnel: c3Spot.funnel,
          skippedBusy: c3Spot.skippedBusy,
          setups: groupBreakdown(c3Spot.trades, (t) => t.metaTag ?? "UNKNOWN"),
          weekendVsWeekday: groupBreakdown(c3Spot.trades, (t) =>
            t.isWeekendUtc ? "WEEKEND_UTC" : "WEEKDAY_UTC"
          ),
          monthly: monthlyBreakdown(c3Spot.trades),
          stats: statsPack(c3Spot.trades),
        },
        feasibilityAudit: c3Perp1.feasibilityAudit,
      },
      C4: {
        combined: c4.metrics,
        windows: c4Windows,
        counts: c4.counts,
        uniqueSignalDistribution: c4.uniqueSignalDistribution,
        maxSimultaneousOpen: c4.maxSimultaneousOpen,
        monthly: c4.monthly,
        playbooks: c4.playbooks,
        stats: c4.stats,
        incrementalVsB0NetR: round(c4.metrics.netRWeighted - b0.summary.combined.netRWeighted, 2),
        incrementalVsB0DdR: round(c4.metrics.maxDdR - b0.summary.combined.maxDdR, 2),
      },
      C5: {
        combined: c5.metrics,
        windows: c5Windows,
        counts: c5.counts,
        uniqueSignalDistribution: c5.uniqueSignalDistribution,
        maxSimultaneousOpen: c5.maxSimultaneousOpen,
        monthly: c5.monthly,
        playbooks: c5.playbooks,
        stats: c5.stats,
        incrementalVsB0NetR: round(c5.metrics.netRWeighted - b0.summary.combined.netRWeighted, 2),
        incrementalVsB0DdR: round(c5.metrics.maxDdR - b0.summary.combined.maxDdR, 2),
      },
      C6_2026_ONLY: {
        combinedCalendar: c6.metrics,
        weekdaySubset: computeSummaryMetrics(
          c6.executed.filter((t) => !t.isWeekendUtc),
          xauWeekdays2026
        ),
        counts: c6.counts,
        uniqueSignalDistribution: c6.uniqueSignalDistribution,
        maxSimultaneousOpen: c6.maxSimultaneousOpen,
        monthly: c6.monthly,
        playbooks: c6.playbooks,
        instruments: c6.instruments,
        stats: c6.stats,
        corrCalendar,
        corrWeekdays,
        b0_2026: b0.summary.windows["2026"],
        c5_2026: c5Windows["2026"],
      },
    };
  }

  fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify(output, null, 2));
  console.log(`\n[P4] Saved complete results to ${OUT_JSON}`);
  db.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
