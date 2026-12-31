/**
 * PHASE 3: Cost-Decoupling Verification, Frozen Finalist Cliff Check & Blind May–Aug 2026 Holdout.
 *
 * Execution Order (strictly causal — zero tuning on May–Aug):
 *   1. Part 1 (8 Dev Months ONLY): Verify signalGateReferenceCostPreset keeps V4_5_PHASE1_A_PLUS_ONLY
 *      trade list & count (272) IDENTICAL at $0.57 / $0.40 / $0.25 with strictly higher Net R at lower cost.
 *   2. Part 2 (8 Dev Months ONLY): Run frozen V4_5_COMPOUNDER & V4_5_ALL_WEATHER + HIGH_VOL_STOP cliff check
 *      (0.15%, 0.16%, 0.18%, 0.20%) and monthly % of bars where the high-vol trigger fired.
 *   3. Part 3A: Stream-fetch untouched 2026-05-01..2026-08-31 XAUUSD 1m bars into data/v42-2026-cache.sqlite
 *      with SKIPPED_GAPPIER_REFETCH guard + shrink_memory + gc(). Never prints FINAGE_API_KEY.
 *   4. Part 3B (Single-Shot Blind Holdout + Full 12-Month 2026):
 *      V4_MULTI_PLAYBOOK_5M, 1H_DONCHIAN_20, V4_5_COMPOUNDER, V4_5_ALL_WEATHER
 *      at $0.57 (FINAGE_STRESS) and $0.25 (RAW_ECN), Raw & Ex-Outage (>60m),
 *      plus 10,000-run Politis-Romano Stationary Block Bootstrap (b=5) & Deflated Sharpe Ratio (M=1,25,100).
 *
 * Outputs:
 *   - data/audit/phase3-holdout-results.json
 *   - docs/PHASE3_BLIND_HOLDOUT_REPORT.md
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { computeRollingAdr, getLatestAtr } from "../core/indicators";
import {
  runDonchian20Breakout1h,
  runStationaryBlockBootstrap,
  computeDeflatedSharpeRatio,
  type BootstrapStats,
  type DeflatedSharpeResult,
} from "../core/phase3-stats";
import { MtdDrawdownLadder, isDossierAdmittedByPolicy } from "../core/portfolio-risk";
import {
  OPT_IN_PHASE1_PROFILES,
  OPT_IN_PHASE3_PROFILES,
  PRODUCTION_PROFILES,
} from "../core/production-profiles";
import { analyzeMergedCandlesStartToEnd } from "../core/range-analyzer";
import { isXauMarketClosedUtc } from "../core/regime-gate";
import {
  computeMaxDrawdownR,
  computeWilson95,
  countMissingEligibleBetween,
} from "../core/sim-helpers";
import { resampleClosedBars } from "../core/strategies/sim-utils";
import {
  resolveCostModelForPreset,
  type AutoApprovePolicy,
  type Candle,
  type CostPreset,
  type StrategyExperimentConfig,
  type TradeDossier,
} from "../core/types";
import { fetchMergedFinageRange, type FetchReport } from "../data/finage-rest";

const CACHE_DB_PATH = path.join(process.cwd(), "data", "v42-2026-cache.sqlite");
const CKPT_DIR = path.join(process.cwd(), "data", "audit", "phase3-ckpt");
const REPORT_JSON_PATH = path.join(process.cwd(), "data", "audit", "phase3-holdout-results.json");
const REPORT_MD_PATH = path.join(process.cwd(), "docs", "PHASE3_BLIND_HOLDOUT_REPORT.md");

const WARMUP_DAYS = 24;

const ALL_12_MONTHS = [
  { id: "2026-01", short: "Jan", startIso: "2026-01-01", endIso: "2026-01-31", split: "DEV" as const },
  { id: "2026-02", short: "Feb", startIso: "2026-02-01", endIso: "2026-02-28", split: "DEV" as const },
  { id: "2026-03", short: "Mar", startIso: "2026-03-01", endIso: "2026-03-31", split: "DEV" as const },
  { id: "2026-04", short: "Apr", startIso: "2026-04-01", endIso: "2026-04-30", split: "DEV" as const },
  { id: "2026-05", short: "May", startIso: "2026-05-01", endIso: "2026-05-31", split: "HOLDOUT" as const },
  { id: "2026-06", short: "Jun", startIso: "2026-06-01", endIso: "2026-06-30", split: "HOLDOUT" as const },
  { id: "2026-07", short: "Jul", startIso: "2026-07-01", endIso: "2026-07-31", split: "HOLDOUT" as const },
  { id: "2026-08", short: "Aug", startIso: "2026-08-01", endIso: "2026-08-31", split: "HOLDOUT" as const },
  { id: "2026-09", short: "Sep", startIso: "2026-09-01", endIso: "2026-09-30", split: "DEV" as const },
  { id: "2026-10", short: "Oct", startIso: "2026-10-01", endIso: "2026-10-31", split: "DEV" as const },
  { id: "2026-11", short: "Nov", startIso: "2026-11-01", endIso: "2026-11-30", split: "DEV" as const },
  { id: "2026-12", short: "Dec", startIso: "2026-12-01", endIso: "2026-12-26", split: "DEV" as const },
] as const;

const DEV_MONTH_META = ALL_12_MONTHS.filter((m) => m.split === "DEV");
const HOLDOUT_MONTH_META = ALL_12_MONTHS.filter((m) => m.split === "HOLDOUT");
const DEV_MONTH_IDS = DEV_MONTH_META.map((m) => m.id);
const HOLDOUT_MONTH_IDS = HOLDOUT_MONTH_META.map((m) => m.id);
const FULL_MONTH_IDS = ALL_12_MONTHS.map((m) => m.id);

interface MonthSlice {
  id: string;
  short: string;
  split: "DEV" | "HOLDOUT";
  startMs: number;
  endMs: number;
  candles: Candle[];
}

interface Phase3Trade {
  key: string;
  source: string;
  monthId: string;
  direction: "LONG" | "SHORT";
  signalTime: number;
  fillTime: number;
  exitTime: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  stopUsd: number;
  stopPct: number;
  costR: number;
  netR: number;
  riskWeight: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  crossedOutage: boolean;
  atrRatio: number;
  riskTier?: string;
}

interface PerfSummary {
  trades: number;
  tradesPerMonth: number;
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
  calmar: number;
  posMonths: number;
  redMonths: number;
  worstMonthId: string;
  worstMonthR: number;
  medianStopUsd: number;
  medianCostR: number;
  monthNetR: Record<string, number>;
  bootstrap: BootstrapStats;
  dsr: DeflatedSharpeResult;
}

interface EvalRow {
  label: string;
  costPreset: CostPreset;
  raw: PerfSummary;
  exOutage: PerfSummary;
  trades: Phase3Trade[];
}

interface MonthQualityRow {
  id: string;
  split: "DEV" | "HOLDOUT";
  evalBars1m: number;
  gapEvents: number;
  missingMinutes: number;
  largestGapMinutes: number;
}

function rawMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function fmtSigned(n: number): string {
  return `${n >= 0 ? "+" : ""}${n.toFixed(2)}`;
}

function loadFinageApiKeySilently(): string {
  if (process.env.FINAGE_API_KEY && process.env.FINAGE_API_KEY.trim().length > 0) {
    return process.env.FINAGE_API_KEY.trim();
  }
  for (const fname of [".env.local", ".env"]) {
    const fp = path.join(process.cwd(), fname);
    if (!fs.existsSync(fp)) continue;
    const text = fs.readFileSync(fp, "utf8");
    const match = text.match(/^FINAGE_API_KEY=(.+)$/m);
    if (match && match[1]) {
      return match[1].trim().replace(/^["']|["']$/g, "");
    }
  }
  return "";
}

function saveCkpt(name: string, data: unknown): void {
  fs.mkdirSync(CKPT_DIR, { recursive: true });
  fs.writeFileSync(path.join(CKPT_DIR, `${name}.json`), JSON.stringify(data), "utf-8");
}

function loadCkpt<T>(name: string): T | null {
  const fp = path.join(CKPT_DIR, `${name}.json`);
  if (!fs.existsSync(fp)) return null;
  try {
    return JSON.parse(fs.readFileSync(fp, "utf-8")) as T;
  } catch {
    return null;
  }
}

function loadMonthSlices(
  months: readonly (typeof ALL_12_MONTHS)[number][]
): MonthSlice[] {
  if (!fs.existsSync(CACHE_DB_PATH)) {
    throw new Error(`Cache database not found: ${CACHE_DB_PATH}`);
  }
  const db = new Database(CACHE_DB_PATH, { readonly: true });
  try {
    const stmt = db.prepare(
      `SELECT time, open, high, low, close, volume
       FROM candles_cache
       WHERE instrument = ? AND time >= ? AND time <= ?
       ORDER BY time ASC`
    );
    return months.map((m) => {
      const startMs = Date.parse(`${m.startIso}T00:00:00Z`);
      const endMs = Date.parse(`${m.endIso}T23:59:59.999Z`);
      const warmupStartMs = startMs - WARMUP_DAYS * 86_400_000;
      const candles = stmt.all("XAUUSD", warmupStartMs, endMs) as Candle[];
      return { id: m.id, short: m.short, split: m.split, startMs, endMs, candles };
    });
  } finally {
    db.close();
  }
}

function computeMonthQuality(slice: MonthSlice): MonthQualityRow {
  let evalBars1m = 0;
  let gapEvents = 0;
  let missingMinutes = 0;
  let largestGapMinutes = 0;
  let prevTime = -1;
  for (let i = 0; i < slice.candles.length; i++) {
    const b = slice.candles[i];
    if (b.time < slice.startMs || b.time > slice.endMs) continue;
    if (isXauMarketClosedUtc(b.time, b)) continue;
    evalBars1m += 1;
    if (prevTime > 0 && b.time > prevTime) {
      const missing = countMissingEligibleBetween("XAUUSD", prevTime, b.time);
      if (missing > 0) {
        gapEvents += 1;
        missingMinutes += missing;
        if (missing > largestGapMinutes) largestGapMinutes = missing;
      }
    }
    prevTime = b.time;
  }
  return {
    id: slice.id,
    split: slice.split,
    evalBars1m,
    gapEvents,
    missingMinutes,
    largestGapMinutes,
  };
}

function summarize(
  trades: readonly Phase3Trade[],
  monthIds: readonly string[],
  useWeightedR: boolean,
  runBootstrap = true
): PerfSummary {
  const monthNetR: Record<string, number> = {};
  for (const m of monthIds) monthNetR[m] = 0;

  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  const rSeries: number[] = [];
  const stopsUsd: number[] = [];
  const costRs: number[] = [];

  for (const t of trades) {
    const r = useWeightedR ? t.netR * t.riskWeight : t.netR;
    rSeries.push(r);
    stopsUsd.push(t.stopUsd);
    costRs.push(t.costR);
    if (monthNetR[t.monthId] !== undefined) monthNetR[t.monthId] += r;
    if (r >= 0) grossWinR += r;
    else grossLossR += Math.abs(r);
    if (t.outcome === "WIN") wins += 1;
    else if (t.outcome === "LOSS") losses += 1;
    else breakevens += 1;
  }

  for (const m of monthIds) monthNetR[m] = Number(monthNetR[m].toFixed(2));
  const total = trades.length;
  const netR = grossWinR - grossLossR;
  const wilson = computeWilson95(wins, total);
  const pf = grossLossR > 0 ? grossWinR / grossLossR : grossWinR > 0 ? 99.99 : 0;
  const maxDdR = computeMaxDrawdownR(rSeries);
  const calmar = maxDdR > 0 ? netR / maxDdR : netR > 0 ? 99.99 : 0;
  const posMonths = monthIds.filter((m) => (monthNetR[m] ?? 0) > 0).length;
  const redMonths = monthIds.filter((m) => (monthNetR[m] ?? 0) < 0).length;
  let worstMonthId = monthIds[0] ?? "";
  let worstMonthR = monthIds.length > 0 ? (monthNetR[worstMonthId] ?? 0) : 0;
  for (const m of monthIds) {
    const v = monthNetR[m] ?? 0;
    if (v < worstMonthR) {
      worstMonthR = v;
      worstMonthId = m;
    }
  }

  const bootstrap = runBootstrap
    ? runStationaryBlockBootstrap(rSeries, 10_000, 5, 20260508)
    : {
        runs: 0,
        blockLength: 5,
        pExpLeZero: 1,
        expMean: total > 0 ? Number((netR / total).toFixed(4)) : 0,
        expCi95Low: 0,
        expCi95High: 0,
        pfCi95Low: 0,
        pfCi95High: 0,
      };
  const dsr = computeDeflatedSharpeRatio(rSeries, [1, 25, 100]);

  return {
    trades: total,
    tradesPerMonth: monthIds.length > 0 ? Number((total / monthIds.length).toFixed(1)) : 0,
    wins,
    losses,
    breakevens,
    winRatePct: total > 0 ? Number(((wins / total) * 100).toFixed(1)) : 0,
    wilsonLow: wilson.lowPct,
    wilsonHigh: wilson.highPct,
    netR: Number(netR.toFixed(2)),
    expR: total > 0 ? Number((netR / total).toFixed(3)) : 0,
    pf: Number(pf.toFixed(2)),
    maxDdR: Number(maxDdR.toFixed(2)),
    calmar: Number(calmar.toFixed(2)),
    posMonths,
    redMonths,
    worstMonthId,
    worstMonthR: Number(worstMonthR.toFixed(2)),
    medianStopUsd: Number(rawMedian(stopsUsd).toFixed(2)),
    medianCostR: Number(rawMedian(costRs).toFixed(3)),
    monthNetR,
    bootstrap,
    dsr,
  };
}

function applyMtdSoftLadder(trades: readonly Phase3Trade[]): Phase3Trade[] {
  const sorted = trades.slice().sort((a, b) => a.fillTime - b.fillTime || a.signalTime - b.signalTime);
  const ladder = new MtdDrawdownLadder();
  const pendingCloses: { exitTime: number; weightedR: number }[] = [];
  const out: Phase3Trade[] = [];

  for (const t of sorted) {
    pendingCloses.sort((a, b) => a.exitTime - b.exitTime);
    while (pendingCloses.length > 0 && pendingCloses[0].exitTime <= t.fillTime) {
      const c = pendingCloses.shift()!;
      ladder.recordClosedTrade(c.exitTime, c.weightedR);
    }
    const { mult } = ladder.getRiskMultiplier(t.fillTime);
    const effWeight = Number((t.riskWeight * mult).toFixed(4));
    pendingCloses.push({ exitTime: t.exitTime, weightedR: t.netR * effWeight });
    out.push({ ...t, riskWeight: effWeight });
  }
  return out;
}

function runCoreEngineTrades(params: {
  ckptKey: string;
  label: string;
  slices: readonly MonthSlice[];
  overrides: StrategyExperimentConfig;
  costPreset: CostPreset;
  policyFilter?: AutoApprovePolicy;
  highVolAtrWeight?: number;
  applyMtdLadder?: boolean;
  useCache: boolean;
}): Phase3Trade[] {
  if (params.useCache) {
    const cached = loadCkpt<Phase3Trade[]>(params.ckptKey);
    if (cached) return cached;
  }

  const t0 = Date.now();
  const costModel = resolveCostModelForPreset("XAUUSD", params.costPreset);
  const rawTrades: Phase3Trade[] = [];

  for (const slice of params.slices) {
    const res = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: slice.candles,
      analysisStartMs: slice.startMs,
      analysisEndMs: slice.endMs,
      costModel,
      autoApprovePolicy: params.policyFilter,
      strategyOverrides: {
        ...params.overrides,
        costPreset: params.costPreset,
      },
    });
    const physById = new Map(res.signalPhysics.map((p) => [p.dossierId, p]));
    for (const d of res.signals as TradeDossier[]) {
      if (params.policyFilter && !isDossierAdmittedByPolicy(d, params.policyFilter)) continue;
      const p = physById.get(d.id);
      if (!p || p.overlapSkipped) continue;
      if (p.simStatus !== "WIN" && p.simStatus !== "LOSS" && p.simStatus !== "BREAKEVEN") continue;
      if (p.netR === null || p.fillTime === null || p.exitTime === null) continue;

      const fillPx = p.fillPrice ?? d.intendedEntry;
      const stopUsd = Math.abs(fillPx - d.stopLoss);
      const stopPct = fillPx > 0 ? stopUsd / fillPx : 0;
      const plannedRisk = stopUsd + d.estimatedRoundTripCost;
      const costR = plannedRisk > 0 ? d.estimatedRoundTripCost / plannedRisk : 0;
      const outcome: "WIN" | "LOSS" | "BREAKEVEN" =
        p.netR > 0.03 ? "WIN" : p.netR < -0.03 ? "LOSS" : "BREAKEVEN";
      const isHighVol = d.riskTier === "HIGH_VOL_A_PLUS" || (d.atrRatio ?? 1) > 1.65;
      const riskWeight =
        isHighVol && params.highVolAtrWeight !== undefined ? params.highVolAtrWeight : 1.0;

      rawTrades.push({
        key: `${slice.id}|${d.direction}|${d.triggerCandleTime}`,
        source: params.label,
        monthId: slice.id,
        direction: d.direction,
        signalTime: d.triggerCandleTime,
        fillTime: p.fillTime,
        exitTime: p.exitTime,
        entryPrice: Number(fillPx.toFixed(2)),
        stopLoss: d.stopLoss,
        takeProfit: d.takeProfit,
        stopUsd: Number(stopUsd.toFixed(2)),
        stopPct: Number(stopPct.toFixed(6)),
        costR: Number(costR.toFixed(4)),
        netR: p.netR,
        riskWeight,
        outcome,
        crossedOutage: Boolean(p.crossedOutage),
        atrRatio: d.atrRatio ?? 1,
        riskTier: d.riskTier,
      });
    }
  }

  const finalTrades = params.applyMtdLadder ? applyMtdSoftLadder(rawTrades) : rawTrades;
  console.log(
    `  [${params.costPreset}] ${params.label}: ${finalTrades.length}t raw (${finalTrades.filter((t) => !t.crossedOutage).length} ExO) in ${((Date.now() - t0) / 1000).toFixed(1)}s`
  );
  saveCkpt(params.ckptKey, finalTrades);
  return finalTrades;
}

function runDonchianTrades(params: {
  ckptKey: string;
  slices: readonly MonthSlice[];
  costPreset: CostPreset;
  useCache: boolean;
}): Phase3Trade[] {
  if (params.useCache) {
    const cached = loadCkpt<Phase3Trade[]>(params.ckptKey);
    if (cached) return cached;
  }
  const costModel = resolveCostModelForPreset("XAUUSD", params.costPreset);
  const out: Phase3Trade[] = [];
  for (const slice of params.slices) {
    const res = runDonchian20Breakout1h({
      instrument: "XAUUSD",
      bars1m: slice.candles,
      costs: costModel,
      evalStartMs: slice.startMs,
      evalEndMs: slice.endMs,
      lookback: 20,
      atrMult: 1.5,
      targetR: 2.0,
    });
    for (const t of res) {
      out.push({
        key: `${slice.id}|${t.direction}|${t.signalTime}`,
        source: "1H_DONCHIAN_20",
        monthId: slice.id,
        direction: t.direction,
        signalTime: t.signalTime,
        fillTime: t.fillTime,
        exitTime: t.exitTime,
        entryPrice: t.entryPrice,
        stopLoss: t.stopLoss,
        takeProfit: t.takeProfit,
        stopUsd: t.stopUsd,
        stopPct: t.stopPct,
        costR: t.costR,
        netR: t.netR,
        riskWeight: 1.0,
        outcome: t.outcome,
        crossedOutage: t.crossedOutage,
        atrRatio: 1,
      });
    }
  }
  saveCkpt(params.ckptKey, out);
  return out;
}

function buildEvalRow(
  label: string,
  costPreset: CostPreset,
  trades: Phase3Trade[],
  monthIds: readonly string[],
  useWeightedR: boolean,
  runBootstrap = true
): EvalRow {
  const sorted = trades.slice().sort((a, b) => a.fillTime - b.fillTime || a.signalTime - b.signalTime);
  const exO = sorted.filter((t) => !t.crossedOutage);
  return {
    label,
    costPreset,
    raw: summarize(sorted, monthIds, useWeightedR, runBootstrap),
    exOutage: summarize(exO, monthIds, useWeightedR, runBootstrap),
    trades: sorted,
  };
}

function resampleDailyBars(bars1m: readonly Candle[]): Candle[] {
  const out: Candle[] = [];
  let cur: Candle | null = null;
  let curBucket = -1;
  for (let i = 0; i < bars1m.length; i++) {
    const b = bars1m[i];
    if (isXauMarketClosedUtc(b.time, b)) continue;
    const bucket = Math.floor(b.time / 86_400_000) * 86_400_000;
    if (bucket !== curBucket) {
      if (cur) out.push(cur);
      curBucket = bucket;
      cur = { time: bucket, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume };
    } else if (cur) {
      if (b.high > cur.high) cur.high = b.high;
      if (b.low < cur.low) cur.low = b.low;
      cur.close = b.close;
      cur.volume += b.volume;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Computes % of eligible 5m bars per month where high-vol stop floor trigger fires (adr10/px >= 1.4% OR proxy costR > 0.10). */
function computeHighVolTriggerRateByMonth(
  slices: readonly MonthSlice[]
): Record<string, { total5mBars: number; triggeredBars: number; triggeredPct: number; adrPctTriggeredPct: number; costRTriggeredPct: number }> {
  const refCost = resolveCostModelForPreset("XAUUSD", "FINAGE_STRESS");
  const rtCost = refCost.spread + refCost.commissionPerUnit + 2 * refCost.slippagePerSide;
  const out: Record<string, { total5mBars: number; triggeredBars: number; triggeredPct: number; adrPctTriggeredPct: number; costRTriggeredPct: number }> = {};

  for (const slice of slices) {
    const bars5m = resampleClosedBars(slice.candles, "5m");
    const bars1d = resampleDailyBars(slice.candles);
    let dIdx = 0;
    let total = 0;
    let trigBoth = 0;
    let trigAdr = 0;
    let trigCostR = 0;

    for (let i = 20; i < bars5m.length; i++) {
      const b = bars5m[i];
      if (b.time < slice.startMs || b.time > slice.endMs) continue;
      if (isXauMarketClosedUtc(b.time, b)) continue;
      while (dIdx < bars1d.length && bars1d[dIdx].time + 86_400_000 <= b.time) {
        dIdx += 1;
      }
      const closedD1 = dIdx > 0 ? bars1d.slice(0, dIdx) : [];
      const adr10 = closedD1.length >= 10 ? computeRollingAdr(closedD1, 10) : null;
      const atr5m = getLatestAtr(bars5m.slice(Math.max(0, i - 30), i + 1), 14);
      const adrPct = adr10 !== null && b.close > 0 ? adr10 / b.close : 0;
      const proxyStop = atr5m !== null && atr5m > 0 ? Math.max(atr5m, 0.001) : 5;
      const estCostR = rtCost / (proxyStop + rtCost);

      total += 1;
      const hitAdr = adrPct >= 0.014;
      const hitCost = estCostR > 0.1;
      if (hitAdr) trigAdr += 1;
      if (hitCost) trigCostR += 1;
      if (hitAdr || hitCost) trigBoth += 1;
    }

    out[slice.id] = {
      total5mBars: total,
      triggeredBars: trigBoth,
      triggeredPct: total > 0 ? Number(((trigBoth / total) * 100).toFixed(1)) : 0,
      adrPctTriggeredPct: total > 0 ? Number(((trigAdr / total) * 100).toFixed(1)) : 0,
      costRTriggeredPct: total > 0 ? Number(((trigCostR / total) * 100).toFixed(1)) : 0,
    };
  }
  return out;
}

async function fetchUntouchedMayAugHoldout(): Promise<FetchReport> {
  const apiKey = loadFinageApiKeySilently();
  if (!apiKey) {
    throw new Error("FINAGE_API_KEY not found in env or .env.local — cannot fetch May–Aug 2026.");
  }

  const db = new Database(CACHE_DB_PATH);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  const selectDayCounts = db.prepare(
    `SELECT substr(datetime(time / 1000, 'unixepoch'), 1, 10) AS day, COUNT(*) AS cnt
     FROM candles_cache
     WHERE instrument = ? AND time >= ? AND time <= ?
     GROUP BY day`
  );
  const insertStmt = db.prepare(
    `INSERT OR REPLACE INTO candles_cache (instrument, time, open, high, low, close, volume)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  const insertBatch = db.transaction((bars: readonly Candle[]) => {
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      insertStmt.run("XAUUSD", b.time, b.open, b.high, b.low, b.close, b.volume);
    }
  });

  try {
    console.log("\n=== PART 3A: STREAM-FETCHING UNTOUCHED MAY–AUG 2026 (XAUUSD 1m) ===");
    const res = await fetchMergedFinageRange({
      instrument: "XAUUSD",
      warmupStartIso: "2026-05-01",
      analysisStartIso: "2026-05-01",
      endIso: "2026-08-31",
      apiKey,
      maxDaysPerChunk: 5,
      streamToStoreOnly: true,
      getCachedDayCounts: (fromMs, toMsInclusive) => {
        const rows = selectDayCounts.all("XAUUSD", fromMs, toMsInclusive) as {
          day: string;
          cnt: number;
        }[];
        const map = new Map<string, number>();
        for (const r of rows) map.set(r.day, r.cnt);
        return map;
      },
      onChunkBars: (bars) => {
        insertBatch(bars);
        try {
          db.pragma("shrink_memory");
        } catch {
          // ignore
        }
        const g = (globalThis as { gc?: () => void }).gc;
        if (typeof g === "function") g();
      },
    });
    console.log(
      `  Fetch complete: ${res.fetchReport.chunksFetchedFromApi} fetched, ${res.fetchReport.chunksReusedFromCache} reused, ${res.fetchReport.failedChunks.length} failed, ${res.fetchReport.totalMerged1mBars} total bars, ${(res.fetchReport.fetchDurationMs / 1000).toFixed(1)}s`
    );
    if (res.fetchReport.warnings && res.fetchReport.warnings.length > 0) {
      console.log(`  Warnings: ${res.fetchReport.warnings.join(" | ")}`);
    }
    return res.fetchReport;
  } finally {
    db.close();
  }
}

function fmtRowMd(row: EvalRow, useExOutage = true): string {
  const s = useExOutage ? row.exOutage : row.raw;
  return `| \`${row.label}\` | \`$${row.costPreset === "RAW_ECN" ? "0.25" : row.costPreset === "MODERATE_LIVE" ? "0.40" : "0.57"}\` | \`${s.trades}\` (\`${s.tradesPerMonth}\`) | \`${s.winRatePct.toFixed(1)}%\` \`[${s.wilsonLow.toFixed(1)}–${s.wilsonHigh.toFixed(1)}]\` | **\`${fmtSigned(s.netR)}R\`** | \`${s.pf.toFixed(2)}\` | \`${s.maxDdR.toFixed(2)}R\` | \`${s.calmar.toFixed(2)}\` | \`${s.posMonths}/${s.redMonths}\` | \`${fmtSigned(s.worstMonthR)}R\` (${s.worstMonthId.slice(5)}) |`;
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const useCache = !args.has("--fresh");
  const skipFetch = args.has("--skip-fetch");

  const tStart = Date.now();
  const devSlices = loadMonthSlices(DEV_MONTH_META);

  // =========================================================================
  // PART 1: Cost-Decoupling Verification (8 DEV months ONLY)
  // =========================================================================
  console.log("\n=== PART 1: COST-DECOUPLING VERIFICATION (8 DEV MONTHS) ===");
  const baseAPlusOverrides: StrategyExperimentConfig = {
    ...OPT_IN_PHASE1_PROFILES.V4_5_PHASE1_A_PLUS_ONLY.overrides,
  };
  const decouple057 = runCoreEngineTrades({
    ckptKey: "p1_aplus_057",
    label: "V4_5_A_PLUS_DECOUPLED",
    slices: devSlices,
    overrides: baseAPlusOverrides,
    costPreset: "FINAGE_STRESS",
    policyFilter: "AUTO_A_PLUS_ONLY",
    useCache,
  });
  const decouple040 = runCoreEngineTrades({
    ckptKey: "p1_aplus_040",
    label: "V4_5_A_PLUS_DECOUPLED",
    slices: devSlices,
    overrides: baseAPlusOverrides,
    costPreset: "MODERATE_LIVE",
    policyFilter: "AUTO_A_PLUS_ONLY",
    useCache,
  });
  const decouple025 = runCoreEngineTrades({
    ckptKey: "p1_aplus_025",
    label: "V4_5_A_PLUS_DECOUPLED",
    slices: devSlices,
    overrides: baseAPlusOverrides,
    costPreset: "RAW_ECN",
    policyFilter: "AUTO_A_PLUS_ONLY",
    useCache,
  });

  const decRow057 = buildEvalRow("V4_5_A_PLUS_DECOUPLED", "FINAGE_STRESS", decouple057, DEV_MONTH_IDS, false, false);
  const decRow040 = buildEvalRow("V4_5_A_PLUS_DECOUPLED", "MODERATE_LIVE", decouple040, DEV_MONTH_IDS, false, false);
  const decRow025 = buildEvalRow("V4_5_A_PLUS_DECOUPLED", "RAW_ECN", decouple025, DEV_MONTH_IDS, false, false);

  const keys057 = new Set(decouple057.map((t) => t.key));
  const keys040 = new Set(decouple040.map((t) => t.key));
  const keys025 = new Set(decouple025.map((t) => t.key));
  const identical057vs025 =
    keys057.size === keys025.size && Array.from(keys057).every((k) => keys025.has(k));
  const identical057vs040 =
    keys057.size === keys040.size && Array.from(keys057).every((k) => keys040.has(k));
  console.log(
    `  Parity check: $0.57=${decRow057.exOutage.trades}t (${fmtSigned(decRow057.exOutage.netR)}R) | $0.40=${decRow040.exOutage.trades}t (${fmtSigned(decRow040.exOutage.netR)}R) | $0.25=${decRow025.exOutage.trades}t (${fmtSigned(decRow025.exOutage.netR)}R) | IDs identical 0.57==0.40: ${identical057vs040}, 0.57==0.25: ${identical057vs025}`
  );

  // =========================================================================
  // PART 2: HIGH_VOL_STOP Cliff Sensitivity Check (8 DEV months ONLY)
  // =========================================================================
  console.log("\n=== PART 2: FROZEN FINALISTS & HIGH_VOL_STOP CLIFF CHECK (8 DEV MONTHS) ===");
  const compounderOverrides: StrategyExperimentConfig = {
    ...OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.overrides,
  };
  const allWeatherOverrides: StrategyExperimentConfig = {
    ...OPT_IN_PHASE3_PROFILES.V4_5_ALL_WEATHER.overrides,
  };

  const devCompTrades = runCoreEngineTrades({
    ckptKey: "p2_dev_comp_057",
    label: "V4_5_COMPOUNDER",
    slices: devSlices,
    overrides: compounderOverrides,
    costPreset: "FINAGE_STRESS",
    policyFilter: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    highVolAtrWeight: 0.75,
    applyMtdLadder: true,
    useCache,
  });
  const devCompRow = buildEvalRow("V4_5_COMPOUNDER", "FINAGE_STRESS", devCompTrades, DEV_MONTH_IDS, true, false);

  const cliffFloors = [0.0015, 0.0016, 0.0018, 0.002];
  const cliffRows: { floorPct: number; label: string; row: EvalRow }[] = [];
  for (const floor of cliffFloors) {
    const tag = `HIGH_VOL_STOP_0${Math.round(floor * 10000)}`;
    const t = runCoreEngineTrades({
      ckptKey: `p2_dev_cliff_${Math.round(floor * 10000)}_057`,
      label: tag,
      slices: devSlices,
      overrides: {
        ...allWeatherOverrides,
        highVolMinStopPctOfPrice: floor,
      },
      costPreset: "FINAGE_STRESS",
      policyFilter: "AUTO_A_PLUS_PLUS_HIGH_ATR",
      highVolAtrWeight: 0.75,
      applyMtdLadder: true,
      useCache,
    });
    const r = buildEvalRow(tag, "FINAGE_STRESS", t, DEV_MONTH_IDS, true, false);
    cliffRows.push({ floorPct: floor, label: tag, row: r });
    console.log(
      `  Cliff ${tag}: ${r.exOutage.trades}t | WR ${r.exOutage.winRatePct}% | ${fmtSigned(r.exOutage.netR)}R | PF ${r.exOutage.pf} | DD ${r.exOutage.maxDdR}R | ${r.exOutage.posMonths}/${r.exOutage.redMonths} | Worst ${fmtSigned(r.exOutage.worstMonthR)} (${r.exOutage.worstMonthId})`
    );
  }
  const triggerRatesDev = computeHighVolTriggerRateByMonth(devSlices);

  // Free devSlices reference before fetching May-Aug
  devSlices.length = 0;

  // =========================================================================
  // PART 3A: Fetch Untouched May–Aug 2026 Holdout Bars
  // =========================================================================
  let fetchReport: FetchReport | null = null;
  if (!skipFetch) {
    fetchReport = await fetchUntouchedMayAugHoldout();
  }

  // Load all 12 months (24d warmup each) once May-Aug are in cache
  const all12Slices = loadMonthSlices(ALL_12_MONTHS);
  const qualityRows = all12Slices.map(computeMonthQuality);
  console.log("\n=== DATASET QUALITY (HOLDOUT MAY–AUG 2026) ===");
  for (const q of qualityRows.filter((r) => r.split === "HOLDOUT")) {
    console.log(
      `  ${q.id}: evalBars1m=${q.evalBars1m} | gapEvents=${q.gapEvents} | missingMin=${q.missingMinutes} | maxGapMin=${q.largestGapMinutes}`
    );
  }

  // =========================================================================
  // PART 3B: Single-Shot Blind Holdout (May–Aug) & Full 12-Month 2026
  // =========================================================================
  console.log("\n=== PART 3B: BLIND MAY–AUG 2026 & FULL 12-MONTH RUN (ZERO TUNING) ===");
  const v4LegacyOverrides: StrategyExperimentConfig = {
    ...PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides,
  };

  interface StrategySpec {
    id: string;
    label: string;
    weighted: boolean;
    run: (costPreset: CostPreset) => Phase3Trade[];
  }
  const specs: StrategySpec[] = [
    {
      id: "v4_legacy",
      label: "V4_MULTI_PLAYBOOK_5M",
      weighted: false,
      run: (cp) =>
        runCoreEngineTrades({
          ckptKey: `p3_12m_v4_legacy_${cp}`,
          label: "V4_MULTI_PLAYBOOK_5M",
          slices: all12Slices,
          overrides: v4LegacyOverrides,
          costPreset: cp,
          useCache,
        }),
    },
    {
      id: "donchian20",
      label: "1H_DONCHIAN_20",
      weighted: false,
      run: (cp) =>
        runDonchianTrades({
          ckptKey: `p3_12m_donchian20_${cp}`,
          slices: all12Slices,
          costPreset: cp,
          useCache,
        }),
    },
    {
      id: "v45_compounder",
      label: "V4_5_COMPOUNDER",
      weighted: true,
      run: (cp) =>
        runCoreEngineTrades({
          ckptKey: `p3_12m_compounder_${cp}`,
          label: "V4_5_COMPOUNDER",
          slices: all12Slices,
          overrides: compounderOverrides,
          costPreset: cp,
          policyFilter: "AUTO_A_PLUS_PLUS_HIGH_ATR",
          highVolAtrWeight: 0.75,
          applyMtdLadder: true,
          useCache,
        }),
    },
    {
      id: "v45_all_weather",
      label: "V4_5_ALL_WEATHER",
      weighted: true,
      run: (cp) =>
        runCoreEngineTrades({
          ckptKey: `p3_12m_all_weather_${cp}`,
          label: "V4_5_ALL_WEATHER",
          slices: all12Slices,
          overrides: allWeatherOverrides,
          costPreset: cp,
          policyFilter: "AUTO_A_PLUS_PLUS_HIGH_ATR",
          highVolAtrWeight: 0.75,
          applyMtdLadder: true,
          useCache,
        }),
    },
  ];

  const holdoutRows: EvalRow[] = [];
  const full12Rows: EvalRow[] = [];
  const holdoutSet = new Set<string>(HOLDOUT_MONTH_IDS);

  for (const cp of ["FINAGE_STRESS", "RAW_ECN"] as CostPreset[]) {
    for (const sp of specs) {
      const allTrades = sp.run(cp);
      const holdTrades = allTrades.filter((t) => holdoutSet.has(t.monthId));
      const hRow = buildEvalRow(sp.label, cp, holdTrades, HOLDOUT_MONTH_IDS, sp.weighted, true);
      const fRow = buildEvalRow(sp.label, cp, allTrades, FULL_MONTH_IDS, sp.weighted, true);
      holdoutRows.push(hRow);
      full12Rows.push(fRow);
    }
  }

  // Build Markdown report
  const md: string[] = [
    "# PHASE 3 — Cost-Decoupling Fix, Finalist Stability & Blind `May–Aug 2026` Holdout Report",
    "",
    `- **Generated:** \`${new Date().toISOString()}\``,
    `- **Cache:** \`data/v42-2026-cache.sqlite\` (XAUUSD \`1m\`, \`${WARMUP_DAYS}d\` warmup per month, streaming ingestion)`,
    `- **Preservation Guarantee:** \`V4_MULTI_PLAYBOOK_5M\`, \`C3b_GATES_DR88\`, \`PRODUCTION_PROFILES["XAUUSD:SCALP"]\`, and \`PRODUCTION_PROFILES["XAUUSD:SWING"]\` untouched. \`SWING_V5_RECOVERED\` tagged \`RETIRED_RESEARCH_ONLY\`. \`src/core/strategies/gautam-sweep.ts\` tagged \`RESEARCH_EXPERIMENTAL\`.`,
    `- **Blind Holdout Integrity:** \`V4_5_COMPOUNDER\` and \`V4_5_ALL_WEATHER\` were **frozen BEFORE fetching \`May–Aug 2026\`** — zero tuning on holdout months.`,
    "",
    "## 1. Cost-Decoupling Verification (`V4_5_PHASE1_A_PLUS_ONLY`, 8 Dev Months)",
    "",
    `- **Reference Gate Cost:** \`signalGateReferenceCostPreset: "FINAGE_STRESS"\` (\`$0.57/oz\`)`,
    `- **Trade ID Parity (\`$0.57\` vs \`$0.40\`):** \`${identical057vs040}\` | **(\`$0.57\` vs \`$0.25\`):** \`${identical057vs025}\``,
    "",
    "| Profile | Active Cost | Trades (Tr/Mo) | WR% [95% Wilson] | NetR ExOut | PF | MaxDD R | Calmar | Pos/Red | Worst Mo |",
    "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
    fmtRowMd(decRow057),
    fmtRowMd(decRow040),
    fmtRowMd(decRow025),
    "",
    `- **Raw (incl. outage):** \`$0.57\`: \`${decRow057.raw.trades}t ${fmtSigned(decRow057.raw.netR)}R\` | \`$0.40\`: \`${decRow040.raw.trades}t ${fmtSigned(decRow040.raw.netR)}R\` | \`$0.25\`: \`${decRow025.raw.trades}t ${fmtSigned(decRow025.raw.netR)}R\``,
    "",
    "## 2. `HIGH_VOL_STOP` Cliff Sensitivity Check (8 Dev Months ONLY, `$0.57` Stress)",
    "",
    "| Threshold | Active Cost | Trades (Tr/Mo) | WR% [95% Wilson] | NetR ExOut | PF | MaxDD R | Calmar | Pos/Red | Worst Mo |",
    "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
    fmtRowMd(devCompRow),
    ...cliffRows.map((c) => fmtRowMd(c.row)),
    "",
    "### Monthly High-Vol Trigger Firing Rate (% of Eligible `5m` Bars, 8 Dev Months)",
    "",
    "| Month | Total `5m` Bars | Triggered (`adr10/px >= 1.4%` OR `costR > 0.10`) | `adr10/px >= 1.4%` | `costR > 0.10` |",
    "| :--- | :---: | :---: | :---: | :---: |",
    ...DEV_MONTH_IDS.map((mid) => {
      const r = triggerRatesDev[mid];
      return `| \`${mid}\` | \`${r.total5mBars}\` | **\`${r.triggeredPct.toFixed(1)}%\`** | \`${r.adrPctTriggeredPct.toFixed(1)}%\` | \`${r.costRTriggeredPct.toFixed(1)}%\` |`;
    }),
    "",
    "## 3. Dataset Quality Table (`May–Aug 2026` Blind Holdout + Full 12 Months)",
    "",
    "| Month | Split | `evalBars1m` | `gapEvents` | `missingMinutes` | `largestGapMinutes` |",
    "| :--- | :---: | :---: | :---: | :---: | :---: |",
    ...qualityRows.map(
      (q) =>
        `| \`${q.id}\` | \`${q.split}\` | \`${q.evalBars1m}\` | \`${q.gapEvents}\` | \`${q.missingMinutes}\` | \`${q.largestGapMinutes}\` |`
    ),
    "",
    "## 4. Blind `May–Aug 2026` HOLDOUT Results (Ex-Outage `>60m` & Raw)",
    "",
    "| Profile | Cost | Trades (Tr/Mo) | WR% [95% Wilson] | NetR ExOut | PF | MaxDD R | Calmar | Pos/Red | Worst Mo |",
    "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
    ...holdoutRows.map((r) => fmtRowMd(r, true)),
    "",
    "### Blind `May–Aug` Raw (Incl. Outage) & Monthly Breakdown",
    "",
    "| Profile | Cost | Raw NetR | May | Jun | Jul | Aug |",
    "| :--- | :---: | :---: | :---: | :---: | :---: | :---: |",
    ...holdoutRows.map((r) => {
      const m = r.exOutage.monthNetR;
      return `| \`${r.label}\` | \`$${r.costPreset === "RAW_ECN" ? "0.25" : "0.57"}\` | \`${fmtSigned(r.raw.netR)}R\` | \`${fmtSigned(m["2026-05"] ?? 0)}\` | \`${fmtSigned(m["2026-06"] ?? 0)}\` | \`${fmtSigned(m["2026-07"] ?? 0)}\` | \`${fmtSigned(m["2026-08"] ?? 0)}\` |`;
    }),
    "",
    "## 5. Full 12-Month 2026 Results (`Jan–Dec 2026`, Ex-Outage `>60m`)",
    "",
    "| Profile | Cost | Trades (Tr/Mo) | WR% [95% Wilson] | NetR ExOut | PF | MaxDD R | Calmar | Pos/Red | Worst Mo |",
    "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
    ...full12Rows.map((r) => fmtRowMd(r, true)),
    "",
    "### Full 12-Month Monthly Net R (Ex-Outage)",
    "",
    "| Profile | Cost | Raw NetR | Jan | Feb | Mar | Apr | May* | Jun* | Jul* | Aug* | Sep | Oct | Nov | Dec |",
    "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
    ...full12Rows.map((r) => {
      const m = r.exOutage.monthNetR;
      const cells = FULL_MONTH_IDS.map((id) => `\`${fmtSigned(m[id] ?? 0)}\``).join(" | ");
      return `| \`${r.label}\` | \`$${r.costPreset === "RAW_ECN" ? "0.25" : "0.57"}\` | \`${fmtSigned(r.raw.netR)}R\` | ${cells} |`;
    }),
    "",
    "*(`*` = Blind Holdout months never seen prior to Phase 3)*",
    "",
    "## 6. Statistical Significance: Stationary Block Bootstrap (`10,000` runs, `b = 5`) & Deflated Sharpe Ratio (`DSR`)",
    "",
    "| Window | Profile | Cost | `P(Exp <= 0)` | `Exp 95% CI` | `PF 95% CI` | `SR/trade` | `DSR (M=1)` | `DSR (M=25)` | `DSR (M=100)` |",
    "| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
    ...holdoutRows.map((r) => {
      const b = r.exOutage.bootstrap;
      const d = r.exOutage.dsr;
      return `| \`HOLDOUT\` | \`${r.label}\` | \`$${r.costPreset === "RAW_ECN" ? "0.25" : "0.57"}\` | \`${(b.pExpLeZero * 100).toFixed(2)}%\` | \`[${fmtSigned(b.expCi95Low)}, ${fmtSigned(b.expCi95High)}]\` | \`[${b.pfCi95Low.toFixed(2)}, ${b.pfCi95High.toFixed(2)}]\` | \`${d.observedSrPerTrade.toFixed(3)}\` | \`${d.dsrByM[1].toFixed(3)}\` | \`${d.dsrByM[25].toFixed(3)}\` | \`${d.dsrByM[100].toFixed(3)}\` |`;
    }),
    ...full12Rows.map((r) => {
      const b = r.exOutage.bootstrap;
      const d = r.exOutage.dsr;
      return `| \`FULL_12M\` | \`${r.label}\` | \`$${r.costPreset === "RAW_ECN" ? "0.25" : "0.57"}\` | \`${(b.pExpLeZero * 100).toFixed(2)}%\` | \`[${fmtSigned(b.expCi95Low)}, ${fmtSigned(b.expCi95High)}]\` | \`[${b.pfCi95Low.toFixed(2)}, ${b.pfCi95High.toFixed(2)}]\` | \`${d.observedSrPerTrade.toFixed(3)}\` | \`${d.dsrByM[1].toFixed(3)}\` | \`${d.dsrByM[25].toFixed(3)}\` | \`${d.dsrByM[100].toFixed(3)}\` |`;
    }),
    "",
    "## 7. Honest Retirement & UI Status",
    "",
    "- **`SWING_V5_RECOVERED`:** Tagged `RETIRED_RESEARCH_ONLY` in `OPT_IN_PHASE2_PROFILES` (`src/core/production-profiles.ts`). Code retained for audit parity.",
    "- **`src/core/strategies/gautam-sweep.ts`:** Tagged `GAUTAM_SWEEP_STATUS = \"RESEARCH_EXPERIMENTAL\"`. Code retained for research only.",
    "- **UI Preset Selector:** Exposed `V4_5_COMPOUNDER` and `V4_5_ALL_WEATHER` in `DeskDashboard.tsx`, `/api/analyze`, and `resolveScalpProfile()` with `Ex-Outage (>60m)` and `DST Rollover 16:30 ET` badges. Default `XAUUSD:SCALP` remains frozen on `V4_MULTI_PLAYBOOK_5M`.",
    "",
    `- **Total Runtime:** \`${((Date.now() - tStart) / 1000).toFixed(1)}s\``,
    "",
  ];

  fs.mkdirSync(path.dirname(REPORT_MD_PATH), { recursive: true });
  fs.mkdirSync(path.dirname(REPORT_JSON_PATH), { recursive: true });
  fs.writeFileSync(REPORT_MD_PATH, md.join("\n"), "utf-8");
  fs.writeFileSync(
    REPORT_JSON_PATH,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        costDecouplingCheck: {
          identical057vs040,
          identical057vs025,
          row057: { raw: decRow057.raw, exOutage: decRow057.exOutage },
          row040: { raw: decRow040.raw, exOutage: decRow040.exOutage },
          row025: { raw: decRow025.raw, exOutage: decRow025.exOutage },
        },
        cliffCheckDev8m: {
          compounder: { raw: devCompRow.raw, exOutage: devCompRow.exOutage },
          floors: cliffRows.map((c) => ({
            floorPct: c.floorPct,
            label: c.label,
            raw: c.row.raw,
            exOutage: c.row.exOutage,
          })),
          triggerRatesDev,
        },
        fetchReport,
        datasetQuality: qualityRows,
        holdoutMayAug: holdoutRows.map((r) => ({
          label: r.label,
          costPreset: r.costPreset,
          raw: r.raw,
          exOutage: r.exOutage,
        })),
        full12Months: full12Rows.map((r) => ({
          label: r.label,
          costPreset: r.costPreset,
          raw: r.raw,
          exOutage: r.exOutage,
        })),
      },
      null,
      2
    ),
    "utf-8"
  );

  console.log(`\nSaved:\n  - ${REPORT_MD_PATH}\n  - ${REPORT_JSON_PATH}`);
  console.log(`Total runtime: ${((Date.now() - tStart) / 1000).toFixed(1)}s`);
}

main().catch((err) => {
  console.error("PHASE 3 ERROR:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
