/**
 * PHASE 2 Expansion & Portfolio Ablation Runner.
 *
 * Evaluates all 8 real months (2026-01, 02, 03, 04, 09, 10, 11, 12) READ-ONLY from
 * `data/v42-2026-cache.sqlite` (285,956 real Finage XAUUSD 1m bars, 24d warmup each).
 *
 * Parts:
 *   A. Close 3 gaps on V4_5_PHASE1_A_PLUS_ONLY:
 *      - $0.57 FINAGE_STRESS / $0.40 MODERATE_LIVE / $0.25 RAW_ECN + DST_ROLLOVER_ET ON vs OFF
 *      - OPT_HIGH_ATR_EXP inside A+ only (1.65x–2.20x ATR admitted at 0.75x risk)
 *      - April DD protection: NO_THROTTLE vs MTD_LADDER_SOFT vs HIGH_VOL_STOP_FLOOR
 *   B. Horizontal Expansion #1: SWING_V5_RECOVERED (1H -> 15m) with explicit overnight swap (0.015%/d, 3x Wed 17:00 ET)
 *   C. Horizontal Expansion #2: Patched src/core/strategies/gautam-sweep.ts Multi-TF matrix + MedStop$/MedStop%/MedCostR
 *   D. Combined Portfolio Audit via combineTradeStreams() + Monthly Pearson Correlation + Promotion Bar
 *
 * Outputs:
 *   - data/audit/phase2-expansion-results.json
 *   - docs/PHASE2_EXPANSION_REPORT.md
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { MtdDrawdownLadder, isDossierAdmittedByPolicy } from "../core/portfolio-risk";
import { OPT_IN_PHASE1_PROFILES, OPT_IN_PHASE2_PROFILES } from "../core/production-profiles";
import { analyzeMergedCandlesStartToEnd } from "../core/range-analyzer";
import { isXauMarketClosedUtc } from "../core/regime-gate";
import {
  computeMaxDrawdownR,
  computeOvernightSwapCost,
  computePearsonCorrelation,
  computeWilson95,
} from "../core/sim-helpers";
import {
  runGautamSweepBacktest,
  type GautamExitMode,
  type GautamLevelSet,
} from "../core/strategies/gautam-sweep";
import {
  combineTradeStreams,
  ONE_HOUR_MS,
  type CombinableTrade,
  type ResearchTf,
} from "../core/strategies/sim-utils";
import {
  resolveCostModelForPreset,
  type AutoApprovePolicy,
  type Candle,
  type CostPreset,
  type StrategyExperimentConfig,
  type TradeDossier,
  type TradingMode,
} from "../core/types";

function rawMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

const CACHE_DB_PATH = path.join(process.cwd(), "data", "v42-2026-cache.sqlite");
const CKPT_DIR = path.join(process.cwd(), "data", "audit", "phase2-ckpt");
const REPORT_JSON_PATH = path.join(process.cwd(), "data", "audit", "phase2-expansion-results.json");
const REPORT_MD_PATH = path.join(process.cwd(), "docs", "PHASE2_EXPANSION_REPORT.md");

const WARMUP_DAYS = 24;
const TARGET_MONTHS = [
  { id: "2026-01", short: "Jan", startIso: "2026-01-01", endIso: "2026-01-31" },
  { id: "2026-02", short: "Feb", startIso: "2026-02-01", endIso: "2026-02-28" },
  { id: "2026-03", short: "Mar", startIso: "2026-03-01", endIso: "2026-03-31" },
  { id: "2026-04", short: "Apr", startIso: "2026-04-01", endIso: "2026-04-30" },
  { id: "2026-09", short: "Sep", startIso: "2026-09-01", endIso: "2026-09-30" },
  { id: "2026-10", short: "Oct", startIso: "2026-10-01", endIso: "2026-10-31" },
  { id: "2026-11", short: "Nov", startIso: "2026-11-01", endIso: "2026-11-30" },
  { id: "2026-12", short: "Dec", startIso: "2026-12-01", endIso: "2026-12-26" },
] as const;

const H1_MONTHS = new Set(["2026-01", "2026-02", "2026-03", "2026-04"]);
const H2_MONTHS = new Set(["2026-09", "2026-10", "2026-11", "2026-12"]);
const MONTH_IDS = TARGET_MONTHS.map((m) => m.id);

const V45_A_PLUS_OVERRIDES: StrategyExperimentConfig = {
  ...OPT_IN_PHASE1_PROFILES.V4_5_PHASE1_A_PLUS_ONLY.overrides,
};

const SWING_V5_OVERRIDES: StrategyExperimentConfig = {
  ...OPT_IN_PHASE2_PROFILES.SWING_V5_RECOVERED.overrides,
};

interface MonthSlice {
  id: string;
  startMs: number;
  endMs: number;
  candles: Candle[];
}

interface Phase2Trade {
  key: string;
  source: string;
  monthId: string;
  direction: "LONG" | "SHORT";
  levelKind: string;
  levelPrice: number;
  signalTime: number;
  fillTime: number;
  exitTime: number;
  entryPrice: number;
  stopUsd: number;
  stopPct: number;
  costR: number;
  rawNetR: number;
  swapR: number;
  netR: number; // after swap if applicable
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
  worstMonthR: number;
  medianStopUsd: number;
  medianStopPct: number;
  medianCostR: number;
  totalSwapDragR: number;
  monthNetR: Record<string, number>;
}

interface EvalRow {
  label: string;
  group: string;
  costPreset: CostPreset;
  raw: PerfSummary;
  exOutage: PerfSummary;
  h1ExOutage: PerfSummary;
  h2ExOutage: PerfSummary;
  trades: Phase2Trade[];
}

function loadMonthSlices(): MonthSlice[] {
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
    return TARGET_MONTHS.map((m) => {
      const startMs = Date.parse(`${m.startIso}T00:00:00Z`);
      const endMs = Date.parse(`${m.endIso}T23:59:59.999Z`);
      const warmupStartMs = startMs - WARMUP_DAYS * 86_400_000;
      const candles = stmt.all("XAUUSD", warmupStartMs, endMs) as Candle[];
      return { id: m.id, startMs, endMs, candles };
    });
  } finally {
    db.close();
  }
}

function fmtSigned(n: number): string {
  return `${n >= 0 ? "+" : ""}${n.toFixed(2)}`;
}

function summarize(
  trades: readonly Phase2Trade[],
  monthIds: readonly string[],
  useWeightedR = false
): PerfSummary {
  const monthNetR: Record<string, number> = {};
  for (const m of monthIds) monthNetR[m] = 0;

  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  let totalSwapDragR = 0;
  const rSeries: number[] = [];
  const stopsUsd: number[] = [];
  const stopsPct: number[] = [];
  const costRs: number[] = [];

  for (const t of trades) {
    const r = useWeightedR ? t.netR * t.riskWeight : t.netR;
    rSeries.push(r);
    stopsUsd.push(t.stopUsd);
    stopsPct.push(t.stopPct);
    costRs.push(t.costR);
    totalSwapDragR += useWeightedR ? t.swapR * t.riskWeight : t.swapR;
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
  const worstMonthR =
    monthIds.length > 0 ? Math.min(...monthIds.map((m) => monthNetR[m] ?? 0)) : 0;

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
    worstMonthR: Number(worstMonthR.toFixed(2)),
    medianStopUsd: Number(rawMedian(stopsUsd).toFixed(2)),
    medianStopPct: Number(rawMedian(stopsPct).toFixed(5)),
    medianCostR: Number(rawMedian(costRs).toFixed(3)),
    totalSwapDragR: Number(totalSwapDragR.toFixed(2)),
    monthNetR,
  };
}

function buildRow(params: {
  label: string;
  group: string;
  costPreset: CostPreset;
  trades: Phase2Trade[];
  useWeightedR?: boolean;
}): EvalRow {
  const sorted = params.trades.slice().sort((a, b) => a.fillTime - b.fillTime || a.signalTime - b.signalTime);
  const exO = sorted.filter((t) => !t.crossedOutage);
  const h1Ex = exO.filter((t) => H1_MONTHS.has(t.monthId));
  const h2Ex = exO.filter((t) => H2_MONTHS.has(t.monthId));
  const w = Boolean(params.useWeightedR);
  return {
    label: params.label,
    group: params.group,
    costPreset: params.costPreset,
    raw: summarize(sorted, MONTH_IDS, w),
    exOutage: summarize(exO, MONTH_IDS, w),
    h1ExOutage: summarize(h1Ex, Array.from(H1_MONTHS), w),
    h2ExOutage: summarize(h2Ex, Array.from(H2_MONTHS), w),
    trades: sorted,
  };
}

function applyMtdSoftLadder(trades: readonly Phase2Trade[]): Phase2Trade[] {
  const sorted = trades.slice().sort((a, b) => a.fillTime - b.fillTime || a.signalTime - b.signalTime);
  const ladder = new MtdDrawdownLadder();
  const pendingCloses: { exitTime: number; weightedR: number }[] = [];
  const out: Phase2Trade[] = [];

  for (const t of sorted) {
    // Process strictly causal exits completed at or before this trade's entry time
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

function runCoreEngineConfig(params: {
  ckptKey: string;
  label: string;
  group: string;
  mode: TradingMode;
  slices: readonly MonthSlice[];
  overrides: StrategyExperimentConfig;
  costPreset: CostPreset;
  policyFilter?: AutoApprovePolicy;
  highVolAtrWeight?: number;
  applySwapPctPerDay?: number;
  useCache: boolean;
}): EvalRow {
  if (params.useCache) {
    const cached = loadCkpt<EvalRow>(params.ckptKey);
    if (cached) return cached;
  }

  const t0 = Date.now();
  const costModel = resolveCostModelForPreset("XAUUSD", params.costPreset);
  const trades: Phase2Trade[] = [];

  for (const slice of params.slices) {
    const res = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: params.mode,
      candles1m: slice.candles,
      analysisStartMs: slice.startMs,
      analysisEndMs: slice.endMs,
      costModel,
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
      let swapR = 0;
      if (params.applySwapPctPerDay && params.applySwapPctPerDay > 0) {
        swapR = computeOvernightSwapCost({
          entryPrice: fillPx,
          plannedRiskPerUnit: plannedRisk,
          fillTimeMs: p.fillTime,
          exitTimeMs: p.exitTime,
          swapPctPerDay: params.applySwapPctPerDay,
        }).swapR;
      }
      const netAfterSwap = Number((p.netR - swapR).toFixed(4));
      const outcome: "WIN" | "LOSS" | "BREAKEVEN" =
        netAfterSwap > 0.03 ? "WIN" : netAfterSwap < -0.03 ? "LOSS" : "BREAKEVEN";
      const isHighVol = d.riskTier === "HIGH_VOL_A_PLUS" || (d.atrRatio ?? 1) > 1.65;
      const riskWeight = isHighVol && params.highVolAtrWeight !== undefined ? params.highVolAtrWeight : 1.0;

      trades.push({
        key: `${slice.id}|${d.direction}|${d.triggerCandleTime}`,
        source: params.label,
        monthId: slice.id,
        direction: d.direction,
        levelKind: d.magnetSwept.split(" ")[0] || "MAGNET",
        levelPrice: d.magnetPrice,
        signalTime: d.triggerCandleTime,
        fillTime: p.fillTime,
        exitTime: p.exitTime,
        entryPrice: fillPx,
        stopUsd: Number(stopUsd.toFixed(2)),
        stopPct: Number(stopPct.toFixed(6)),
        costR: Number(costR.toFixed(4)),
        rawNetR: p.netR,
        swapR: Number(swapR.toFixed(4)),
        netR: netAfterSwap,
        riskWeight,
        outcome,
        crossedOutage: Boolean(p.crossedOutage),
        atrRatio: d.atrRatio ?? 1,
        riskTier: d.riskTier,
      });
    }
  }

  const row = buildRow({
    label: params.label,
    group: params.group,
    costPreset: params.costPreset,
    trades,
    useWeightedR: params.highVolAtrWeight !== undefined,
  });
  console.log(
    `  [${params.costPreset}] ${params.label}: ExO ${row.exOutage.trades}t WR=${row.exOutage.winRatePct.toFixed(1)}% NetR=${fmtSigned(row.exOutage.netR)} PF=${row.exOutage.pf.toFixed(2)} DD=${row.exOutage.maxDdR.toFixed(2)} (${((Date.now() - t0) / 1000).toFixed(1)}s)`
  );
  saveCkpt(params.ckptKey, row);
  return row;
}

function countSundayStubsSkipped(slices: readonly MonthSlice[]): {
  totalSundaysObserved: number;
  sundayStubsSkipped: number;
} {
  const seenDays = new Map<string, { firstMs: number; lastMs: number; count: number }>();
  for (const s of slices) {
    for (const b of s.candles) {
      if (isXauMarketClosedUtc(b.time, b)) continue;
      const dk = new Date(b.time).toISOString().slice(0, 10);
      const cur = seenDays.get(dk);
      if (!cur) seenDays.set(dk, { firstMs: b.time, lastMs: b.time, count: 1 });
      else {
        if (b.time < cur.firstMs) cur.firstMs = b.time;
        if (b.time > cur.lastMs) cur.lastMs = b.time;
        cur.count += 1;
      }
    }
  }
  let totalSundaysObserved = 0;
  let sundayStubsSkipped = 0;
  for (const [, info] of seenDays) {
    if (new Date(info.firstMs).getUTCDay() !== 0) continue;
    totalSundaysObserved += 1;
    const spanMs = info.lastMs - info.firstMs + 60_000;
    if (spanMs < 6 * ONE_HOUR_MS || info.count < 360) sundayStubsSkipped += 1;
  }
  return { totalSundaysObserved, sundayStubsSkipped };
}

function runGautamConfig(params: {
  label: string;
  slices: readonly MonthSlice[];
  tf: ResearchTf;
  levelSet: GautamLevelSet;
  exitMode: GautamExitMode;
  minStopPctOfPrice: number | null;
  costPreset: CostPreset;
}): EvalRow {
  const costModel = resolveCostModelForPreset("XAUUSD", params.costPreset);
  const trades: Phase2Trade[] = [];

  for (const slice of params.slices) {
    const res = runGautamSweepBacktest(slice.candles, {
      id: params.label,
      instrument: "XAUUSD",
      tf: params.tf,
      levelSet: params.levelSet,
      exitMode: params.exitMode,
      minStopPctOfPrice: params.minStopPctOfPrice,
      maxStopPctOfPrice: 0.007,
      hardOpposingWallDistNetR: 0.25,
      maxBarsToTriggerCandle: 8,
      fixSundayStubPdhPdl: true,
      costs: costModel,
      evalStartMs: slice.startMs,
      evalEndMs: slice.endMs,
    });
    for (const t of res) {
      trades.push({
        key: `${slice.id}|${t.direction}|${t.signalTime}`,
        source: params.label,
        monthId: t.monthId,
        direction: t.direction,
        levelKind: t.levelKind,
        levelPrice: t.levelPrice,
        signalTime: t.signalTime,
        fillTime: t.fillTime,
        exitTime: t.exitTime,
        entryPrice: t.entryPrice,
        stopUsd: t.stopUsd,
        stopPct: t.stopPct,
        costR: t.costR,
        rawNetR: t.netR,
        swapR: 0,
        netR: t.netR,
        riskWeight: 1.0,
        outcome: t.outcome,
        crossedOutage: t.crossedOutage,
        atrRatio: 1,
      });
    }
  }

  return buildRow({
    label: params.label,
    group: "GAUTAM",
    costPreset: params.costPreset,
    trades,
  });
}

function toCombinable(trades: readonly Phase2Trade[], sourceLabel: string): CombinableTrade[] {
  return trades
    .filter((t) => !t.crossedOutage)
    .map((t, idx) => ({
      id: `${sourceLabel}_${idx}_${t.fillTime}`,
      source: sourceLabel,
      direction: t.direction,
      levelKind: t.levelKind,
      levelPrice: t.levelPrice,
      signalTime: t.signalTime,
      fillTime: t.fillTime,
      exitTime: t.exitTime,
      stopUsd: t.stopUsd,
      stopPct: t.stopPct,
      costR: t.costR,
      netR: t.netR,
      outcome: t.outcome,
      crossedOutage: t.crossedOutage,
      monthId: t.monthId,
      riskWeight: t.riskWeight,
    }));
}

function monthVector(summary: PerfSummary): number[] {
  return MONTH_IDS.map((m) => summary.monthNetR[m] ?? 0);
}

function meetsPromotionBar(stressRow: EvalRow, rawEcnRow: EvalRow): {
  passed: boolean;
  pfBar: boolean;
  bothHalves: boolean;
  monthsBar: boolean;
  costBar: boolean;
} {
  const pfBar = stressRow.exOutage.pf >= 1.35 || rawEcnRow.exOutage.pf >= 1.55;
  const bothHalves = stressRow.h1ExOutage.netR > 0 && stressRow.h2ExOutage.netR > 0;
  const monthsBar = stressRow.exOutage.posMonths >= 5;
  const costBar = stressRow.exOutage.medianCostR <= 0.12;
  return {
    passed: pfBar && bothHalves && monthsBar && costBar,
    pfBar,
    bothHalves,
    monthsBar,
    costBar,
  };
}

function main(): void {
  const args = process.argv.slice(2);
  const onlyArg = args.find((a) => a.startsWith("--only="))?.slice("--only=".length);
  const onlySet = onlyArg ? new Set(onlyArg.split(",").map((s) => s.trim()).filter(Boolean)) : null;
  const noCache = args.includes("--no-cache");
  const useCache = !noCache;

  const t0 = Date.now();
  const slices = loadMonthSlices();
  console.log(`Loaded ${slices.length} real month slices from ${CACHE_DB_PATH}`);

  // Task specs for Part A & Part B (core StrategyEngine runs)
  const coreTasks: Record<
    string,
    () => EvalRow
  > = {
    A_STRESS: () =>
      runCoreEngineConfig({
        ckptKey: "A_STRESS",
        label: "V4_5_A_PLUS ($0.57)",
        group: "PART_A_COST",
        mode: "SCALP",
        slices,
        overrides: V45_A_PLUS_OVERRIDES,
        costPreset: "FINAGE_STRESS",
        policyFilter: "AUTO_A_PLUS_ONLY",
        useCache,
      }),
    A_MOD: () =>
      runCoreEngineConfig({
        ckptKey: "A_MOD",
        label: "V4_5_A_PLUS ($0.40)",
        group: "PART_A_COST",
        mode: "SCALP",
        slices,
        overrides: V45_A_PLUS_OVERRIDES,
        costPreset: "MODERATE_LIVE",
        policyFilter: "AUTO_A_PLUS_ONLY",
        useCache,
      }),
    A_RAW: () =>
      runCoreEngineConfig({
        ckptKey: "A_RAW",
        label: "V4_5_A_PLUS ($0.25)",
        group: "PART_A_COST",
        mode: "SCALP",
        slices,
        overrides: V45_A_PLUS_OVERRIDES,
        costPreset: "RAW_ECN",
        policyFilter: "AUTO_A_PLUS_ONLY",
        useCache,
      }),
    A_DST_STRESS: () =>
      runCoreEngineConfig({
        ckptKey: "A_DST_STRESS",
        label: "V4_5_A_PLUS + DST_ET ($0.57)",
        group: "PART_A_DST",
        mode: "SCALP",
        slices,
        overrides: { ...V45_A_PLUS_OVERRIDES, dstRolloverFlatEt: true },
        costPreset: "FINAGE_STRESS",
        policyFilter: "AUTO_A_PLUS_ONLY",
        useCache,
      }),
    A_DST_RAW: () =>
      runCoreEngineConfig({
        ckptKey: "A_DST_RAW",
        label: "V4_5_A_PLUS + DST_ET ($0.25)",
        group: "PART_A_DST",
        mode: "SCALP",
        slices,
        overrides: { ...V45_A_PLUS_OVERRIDES, dstRolloverFlatEt: true },
        costPreset: "RAW_ECN",
        policyFilter: "AUTO_A_PLUS_ONLY",
        useCache,
      }),
    A_HIGH_ATR_EXP: () =>
      runCoreEngineConfig({
        ckptKey: "A_HIGH_ATR_EXP",
        label: "V4_5_A_PLUS + HIGH_ATR_EXP (0.75x)",
        group: "PART_A_ATR",
        mode: "SCALP",
        slices,
        overrides: { ...V45_A_PLUS_OVERRIDES, allowHighAtrExpansion: true },
        costPreset: "FINAGE_STRESS",
        policyFilter: "AUTO_A_PLUS_PLUS_HIGH_ATR",
        highVolAtrWeight: 0.75,
        useCache,
      }),
    A_HIGH_VOL_STOP: () =>
      runCoreEngineConfig({
        ckptKey: "A_HIGH_VOL_STOP",
        label: "V4_5_A_PLUS + HIGH_VOL_STOP_018",
        group: "PART_A_DD",
        mode: "SCALP",
        slices,
        overrides: {
          ...V45_A_PLUS_OVERRIDES,
          highVolMinStopPctOfPrice: 0.0018,
          highVolMinStopCostRThreshold: 0.1,
          highVolMinStopAtrPctThreshold: 0.014,
        },
        costPreset: "FINAGE_STRESS",
        policyFilter: "AUTO_A_PLUS_ONLY",
        useCache,
      }),
    A_HIGH_VOL_STOP_COSTR: () =>
      runCoreEngineConfig({
        ckptKey: "A_HIGH_VOL_STOP_COSTR",
        label: "V4_5_A_PLUS + STOP_018_COSTR10",
        group: "PART_A_DD",
        mode: "SCALP",
        slices,
        overrides: {
          ...V45_A_PLUS_OVERRIDES,
          highVolMinStopPctOfPrice: 0.0018,
          highVolMinStopCostRThreshold: 0.1,
          highVolMinStopAtrPctThreshold: 99,
        },
        costPreset: "FINAGE_STRESS",
        policyFilter: "AUTO_A_PLUS_ONLY",
        useCache,
      }),
    B_SWING_STRESS: () =>
      runCoreEngineConfig({
        ckptKey: "B_SWING_STRESS",
        label: "SWING_V5_RECOVERED ($0.57+Swap)",
        group: "PART_B_SWING",
        mode: "SWING",
        slices,
        overrides: SWING_V5_OVERRIDES,
        costPreset: "FINAGE_STRESS",
        applySwapPctPerDay: 0.00015,
        useCache,
      }),
    B_SWING_RAW: () =>
      runCoreEngineConfig({
        ckptKey: "B_SWING_RAW",
        label: "SWING_V5_RECOVERED ($0.25+Swap)",
        group: "PART_B_SWING",
        mode: "SWING",
        slices,
        overrides: SWING_V5_OVERRIDES,
        costPreset: "RAW_ECN",
        applySwapPctPerDay: 0.00015,
        useCache,
      }),
    B_SWING_STRESS_NOSWAP: () =>
      runCoreEngineConfig({
        ckptKey: "B_SWING_STRESS_NOSWAP",
        label: "SWING_V5_RECOVERED ($0.57 NoSwap)",
        group: "PART_B_SWING",
        mode: "SWING",
        slices,
        overrides: SWING_V5_OVERRIDES,
        costPreset: "FINAGE_STRESS",
        useCache,
      }),
  };

  if (onlySet) {
    for (const k of onlySet) {
      const fn = coreTasks[k];
      if (!fn) {
        console.error(`Unknown --only key: ${k}`);
        process.exit(1);
      }
      fn();
    }
    return;
  }

  // ===== PART A =====
  const aStress = coreTasks.A_STRESS();
  const aMod = coreTasks.A_MOD();
  const aRaw = coreTasks.A_RAW();
  const aDstStress = coreTasks.A_DST_STRESS();
  const aDstRaw = coreTasks.A_DST_RAW();
  const aHighAtrExp = coreTasks.A_HIGH_ATR_EXP();
  // Unweighted 1.0x view of HIGH_ATR_EXP for exact added-trade attribution
  const aHighAtrExpUnweighted = buildRow({
    label: "V4_5_A_PLUS + HIGH_ATR_EXP (1.0x)",
    group: "PART_A_ATR",
    costPreset: "FINAGE_STRESS",
    trades: aHighAtrExp.trades.map((t) => ({ ...t, riskWeight: 1 })),
    useWeightedR: false,
  });
  const baseKeys = new Set(aStress.trades.filter((t) => !t.crossedOutage).map((t) => t.key));
  const highAtrAdded = aHighAtrExp.trades.filter((t) => !t.crossedOutage && !baseKeys.has(t.key));
  const highAtrAddedH1 = summarize(highAtrAdded.filter((t) => H1_MONTHS.has(t.monthId)), Array.from(H1_MONTHS), false);
  const highAtrAddedH2 = summarize(highAtrAdded.filter((t) => H2_MONTHS.has(t.monthId)), Array.from(H2_MONTHS), false);
  const highAtrAddedW = summarize(highAtrAdded, MONTH_IDS, true);

  // MTD_LADDER_SOFT on top of V4_5_A_PLUS ($0.57)
  const aMtdLadder = buildRow({
    label: "V4_5_A_PLUS + MTD_LADDER_SOFT",
    group: "PART_A_DD",
    costPreset: "FINAGE_STRESS",
    trades: applyMtdSoftLadder(aStress.trades),
    useWeightedR: true,
  });
  const aMtdLadderRaw = buildRow({
    label: "V4_5_A_PLUS + MTD_LADDER_SOFT ($0.25)",
    group: "PART_A_DD",
    costPreset: "RAW_ECN",
    trades: applyMtdSoftLadder(aRaw.trades),
    useWeightedR: true,
  });
  const aHighVolStop = coreTasks.A_HIGH_VOL_STOP();
  const aHighVolStopCostR = coreTasks.A_HIGH_VOL_STOP_COSTR();

  const partARows = [
    aStress,
    aMod,
    aRaw,
    aDstStress,
    aDstRaw,
    aHighAtrExp,
    aHighAtrExpUnweighted,
    aMtdLadder,
    aMtdLadderRaw,
    aHighVolStop,
    aHighVolStopCostR,
  ];

  // ===== PART B =====
  const bSwingStressRaw = coreTasks.B_SWING_STRESS();
  const bSwingStress = buildRow({ label: bSwingStressRaw.label, group: bSwingStressRaw.group, costPreset: bSwingStressRaw.costPreset, trades: bSwingStressRaw.trades });
  const bSwingRawRaw = coreTasks.B_SWING_RAW();
  const bSwingRaw = buildRow({ label: bSwingRawRaw.label, group: bSwingRawRaw.group, costPreset: bSwingRawRaw.costPreset, trades: bSwingRawRaw.trades });
  const bSwingNoSwapRaw = coreTasks.B_SWING_STRESS_NOSWAP();
  const bSwingNoSwap = buildRow({ label: bSwingNoSwapRaw.label, group: bSwingNoSwapRaw.group, costPreset: bSwingNoSwapRaw.costPreset, trades: bSwingNoSwapRaw.trades });
  const swingPromo = meetsPromotionBar(bSwingStress, bSwingRaw);
  const corrScalpSwing = computePearsonCorrelation(
    monthVector(aStress.exOutage),
    monthVector(bSwingStress.exOutage)
  );

  // ===== PART C: Patched gautam-sweep.ts Multi-TF Matrix =====
  const stubStats = countSundayStubsSkipped(slices);
  const tfs: ResearchTf[] = ["1m", "5m", "15m", "1h"];
  const levelSets: GautamLevelSet[] = ["PDH_PDL_ONLY", "PDH_PDL_PLUS_SESSIONS"];
  const exitModes: GautamExitMode[] = ["FIXED_1_25", "FIXED_2_00", "FIXED_3_00", "SCALED_50_25_25"];
  const minStops: (number | null)[] = [null, 0.0014, 0.0018];

  console.log(`\nRunning Gautam Multi-TF matrix (Sundays=${stubStats.totalSundaysObserved}, <6h stubs skipped=${stubStats.sundayStubsSkipped})...`);
  const gautamRows: {
    label: string;
    tf: ResearchTf;
    levelSet: GautamLevelSet;
    exitMode: GautamExitMode;
    minStopPctOfPrice: number | null;
    stress: EvalRow;
    rawEcn: EvalRow;
    promo: ReturnType<typeof meetsPromotionBar>;
    corrWithScalp: number | null;
  }[] = [];

  for (const tf of tfs) {
    for (const levelSet of levelSets) {
      for (const exitMode of exitModes) {
        for (const minStop of minStops) {
          // Keep 1m with null stop only + 0.0014 + 0.0018 to show exact cost cliff
          const stopTag = minStop === null ? "NOFLR" : `FLR${(minStop * 10000).toFixed(0)}bp`;
          const lvTag = levelSet === "PDH_PDL_ONLY" ? "PD" : "PD+S";
          const label = `G_${tf}_${lvTag}_${exitMode}_${stopTag}`;
          const stress = runGautamConfig({
            label,
            slices,
            tf,
            levelSet,
            exitMode,
            minStopPctOfPrice: minStop,
            costPreset: "FINAGE_STRESS",
          });
          const rawEcn = runGautamConfig({
            label,
            slices,
            tf,
            levelSet,
            exitMode,
            minStopPctOfPrice: minStop,
            costPreset: "RAW_ECN",
          });
          const promo = meetsPromotionBar(stress, rawEcn);
          const corrWithScalp = computePearsonCorrelation(
            monthVector(aStress.exOutage),
            monthVector(stress.exOutage)
          );
          gautamRows.push({
            label,
            tf,
            levelSet,
            exitMode,
            minStopPctOfPrice: minStop,
            stress,
            rawEcn,
            promo,
            corrWithScalp,
          });
        }
      }
    }
  }

  // Rank Gautam rows by Ex-Outage Net R (filtering min 8 trades for meaningful PF)
  const gautamPassing = gautamRows
    .filter((r) => r.promo.passed && r.stress.exOutage.trades >= 8)
    .sort((a, b) => b.stress.exOutage.pf - a.stress.exOutage.pf || b.stress.exOutage.netR - a.stress.exOutage.netR);
  const gautamTopDisplay = gautamRows
    .slice()
    .sort((a, b) => b.stress.exOutage.netR - a.stress.exOutage.netR)
    .slice(0, 16);
  const gautamTfLeaders = tfs.flatMap((tf) =>
    gautamRows
      .filter((r) => r.tf === tf)
      .sort((a, b) => b.stress.exOutage.netR - a.stress.exOutage.netR)
      .slice(0, 2)
  );
  const bestGautam = gautamPassing[0] ?? gautamRows.slice().sort((a, b) => b.stress.exOutage.netR - a.stress.exOutage.netR)[0];

  // ===== PART D: Combined Portfolio Audit =====
  const passingModules: { name: string; stress: EvalRow; rawEcn: EvalRow }[] = [];
  if (swingPromo.passed) {
    passingModules.push({ name: "SWING_V5_RECOVERED", stress: bSwingStress, rawEcn: bSwingRaw });
  }
  // Add top passing non-1m Gautam module (avoid stacking duplicate Gautam variants on same levels)
  if (gautamPassing.length > 0) {
    passingModules.push({
      name: gautamPassing[0].label,
      stress: gautamPassing[0].stress,
      rawEcn: gautamPassing[0].rawEcn,
    });
  }

  const baseComb = toCombinable(aStress.trades, "V4_5_A_PLUS");
  const candComb = passingModules.flatMap((m) => toCombinable(m.stress.trades, m.name));
  const combinedStressRes = combineTradeStreams(baseComb, candComb, {
    maxOpenPositions: 2,
    maxCombinedRiskMult: 1.5,
    dedupWindowMs: 30 * 60_000,
    dedupAtrMult: 0.25,
  });

  const combinedStressTrades: Phase2Trade[] = combinedStressRes.accepted.map((c) => ({
    key: c.id,
    source: c.source,
    monthId: c.monthId,
    direction: c.direction,
    levelKind: c.levelKind,
    levelPrice: c.levelPrice,
    signalTime: c.signalTime,
    fillTime: c.fillTime,
    exitTime: c.exitTime,
    entryPrice: c.levelPrice,
    stopUsd: c.stopUsd,
    stopPct: c.stopPct,
    costR: c.costR,
    rawNetR: c.netR,
    swapR: 0,
    netR: c.netR,
    riskWeight: c.riskWeight,
    outcome: c.outcome,
    crossedOutage: c.crossedOutage,
    atrRatio: 1,
  }));
  const combinedStressSummary = summarize(combinedStressTrades, MONTH_IDS, true);

  // Also test Combined Portfolio with MTD_LADDER_SOFT applied on the SCALP A+ leg
  const baseCombMtd = toCombinable(applyMtdSoftLadder(aStress.trades), "V4_5_A_PLUS_MTD");
  const combinedMtdRes = combineTradeStreams(baseCombMtd, candComb, {
    maxOpenPositions: 2,
    maxCombinedRiskMult: 1.5,
    dedupWindowMs: 30 * 60_000,
    dedupAtrMult: 0.25,
  });
  const combinedMtdTrades: Phase2Trade[] = combinedMtdRes.accepted.map((c) => ({
    key: c.id,
    source: c.source,
    monthId: c.monthId,
    direction: c.direction,
    levelKind: c.levelKind,
    levelPrice: c.levelPrice,
    signalTime: c.signalTime,
    fillTime: c.fillTime,
    exitTime: c.exitTime,
    entryPrice: c.levelPrice,
    stopUsd: c.stopUsd,
    stopPct: c.stopPct,
    costR: c.costR,
    rawNetR: c.netR,
    swapR: 0,
    netR: c.netR,
    riskWeight: c.riskWeight,
    outcome: c.outcome,
    crossedOutage: c.crossedOutage,
    atrRatio: 1,
  }));
  const combinedMtdSummary = summarize(combinedMtdTrades, MONTH_IDS, true);

  // Also compute RAW_ECN combined
  const baseCombRaw = toCombinable(aRaw.trades, "V4_5_A_PLUS");
  const candCombRaw = passingModules.flatMap((m) => toCombinable(m.rawEcn.trades, m.name));
  const combinedRawRes = combineTradeStreams(baseCombRaw, candCombRaw, {
    maxOpenPositions: 2,
    maxCombinedRiskMult: 1.5,
    dedupWindowMs: 30 * 60_000,
    dedupAtrMult: 0.25,
  });
  const combinedRawTrades: Phase2Trade[] = combinedRawRes.accepted.map((c) => ({
    key: c.id,
    source: c.source,
    monthId: c.monthId,
    direction: c.direction,
    levelKind: c.levelKind,
    levelPrice: c.levelPrice,
    signalTime: c.signalTime,
    fillTime: c.fillTime,
    exitTime: c.exitTime,
    entryPrice: c.levelPrice,
    stopUsd: c.stopUsd,
    stopPct: c.stopPct,
    costR: c.costR,
    rawNetR: c.netR,
    swapR: 0,
    netR: c.netR,
    riskWeight: c.riskWeight,
    outcome: c.outcome,
    crossedOutage: c.crossedOutage,
    atrRatio: 1,
  }));
  const combinedRawSummary = summarize(combinedRawTrades, MONTH_IDS, true);

  const monthHeader = TARGET_MONTHS.map((m) => m.short).join(" | ");
  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);

  // ===== CONSOLE OUTPUT =====
  console.log(`\n=== PART A: V4_5_PHASE1_A_PLUS_ONLY REFINEMENTS [${elapsedSec}s] ===`);
  console.log(`Config | ExO T | WR% [95%CI] | NetR | PF | MaxDD | H1 R | H2 R | Pos/Red | WorstMo | ${monthHeader}`);
  for (const r of partARows) {
    const ms = MONTH_IDS.map((m) => fmtSigned(r.exOutage.monthNetR[m] ?? 0)).join(" | ");
    console.log(
      `${r.label} | ${r.exOutage.trades} | ${r.exOutage.winRatePct.toFixed(1)}% [${r.exOutage.wilsonLow.toFixed(1)}-${r.exOutage.wilsonHigh.toFixed(1)}] | ${fmtSigned(r.exOutage.netR)} | ${r.exOutage.pf.toFixed(2)} | ${r.exOutage.maxDdR.toFixed(2)} | ${fmtSigned(r.h1ExOutage.netR)} | ${fmtSigned(r.h2ExOutage.netR)} | ${r.exOutage.posMonths}/${r.exOutage.redMonths} | ${fmtSigned(r.exOutage.worstMonthR)} | ${ms}`
    );
  }
  console.log(
    `OPT_HIGH_ATR_EXP added trades inside A+: N=${highAtrAdded.length} (${highAtrAddedW.wins}W/${highAtrAddedW.losses}L, ${highAtrAddedW.winRatePct.toFixed(1)}%, weighted ${fmtSigned(highAtrAddedW.netR)}R) | H1: ${highAtrAddedH1.trades}t ${highAtrAddedH1.wins}W/${highAtrAddedH1.losses}L (${highAtrAddedH1.winRatePct.toFixed(1)}%, 1x ${fmtSigned(highAtrAddedH1.netR)}R) | H2: ${highAtrAddedH2.trades}t ${highAtrAddedH2.wins}W/${highAtrAddedH2.losses}L (${highAtrAddedH2.winRatePct.toFixed(1)}%, 1x ${fmtSigned(highAtrAddedH2.netR)}R)`
  );

  console.log("\n=== PART B: SWING_V5_RECOVERED (1H -> 15m) ===");
  for (const r of [bSwingNoSwap, bSwingStress, bSwingRaw]) {
    console.log(
      `${r.label} | ${r.exOutage.trades}t (${r.exOutage.tradesPerMonth}/mo) | WR=${r.exOutage.winRatePct.toFixed(1)}% [${r.exOutage.wilsonLow.toFixed(1)}-${r.exOutage.wilsonHigh.toFixed(1)}] | NetR=${fmtSigned(r.exOutage.netR)} | PF=${r.exOutage.pf.toFixed(2)} | DD=${r.exOutage.maxDdR.toFixed(2)} | H1=${fmtSigned(r.h1ExOutage.netR)} | H2=${fmtSigned(r.h2ExOutage.netR)} | Pos=${r.exOutage.posMonths}/8 | SwapDrag=${fmtSigned(r.exOutage.totalSwapDragR)}R | MedStop=$${r.exOutage.medianStopUsd} (${(r.exOutage.medianStopPct * 100).toFixed(3)}%) MedCostR=${r.exOutage.medianCostR.toFixed(3)}`
    );
  }
  console.log(`SWING promo bar: ${JSON.stringify(swingPromo)} | Corr w/ A+: ${corrScalpSwing ?? "n/a"}`);

  console.log("\n=== PART C: GAUTAM SWEEP TF LEADERS (Ex-Outage @ $0.57 & $0.25) ===");
  for (const g of gautamTfLeaders) {
    console.log(
      `${g.label} | $0.57: ${g.stress.exOutage.trades}t (${g.stress.exOutage.tradesPerMonth}/mo) WR=${g.stress.exOutage.winRatePct.toFixed(1)}% NetR=${fmtSigned(g.stress.exOutage.netR)} PF=${g.stress.exOutage.pf.toFixed(2)} H1=${fmtSigned(g.stress.h1ExOutage.netR)} H2=${fmtSigned(g.stress.h2ExOutage.netR)} Pos=${g.stress.exOutage.posMonths}/8 | $0.25: NetR=${fmtSigned(g.rawEcn.exOutage.netR)} PF=${g.rawEcn.exOutage.pf.toFixed(2)} | MedStop=$${g.stress.exOutage.medianStopUsd} (${(g.stress.exOutage.medianStopPct * 100).toFixed(3)}%) MedCostR=${g.stress.exOutage.medianCostR.toFixed(3)} | Pass=${g.promo.passed}`
    );
  }
  console.log(`Passing Gautam modules (N>=8): ${gautamPassing.length} (best=${bestGautam?.label ?? "none"})`);

  console.log("\n=== PART D: COMBINED PORTFOLIO ===");
  console.log(`Passing Horizontal Modules: ${passingModules.map((m) => m.name).join(", ") || "NONE"}`);
  console.log(
    `Combined ($0.57): ${combinedStressSummary.trades}t (${combinedStressSummary.tradesPerMonth}/mo, +${combinedStressRes.addedAccepted.length} added / ${combinedStressRes.brandNewAccepted.length} brand-new non-overlap) | WR=${combinedStressSummary.winRatePct.toFixed(1)}% | NetR=${fmtSigned(combinedStressSummary.netR)} | PF=${combinedStressSummary.pf.toFixed(2)} | DD=${combinedStressSummary.maxDdR.toFixed(2)} | Calmar=${combinedStressSummary.calmar.toFixed(2)} | Pos=${combinedStressSummary.posMonths}/8 Red=${combinedStressSummary.redMonths}/8 WorstMo=${fmtSigned(combinedStressSummary.worstMonthR)}`
  );
  console.log(
    `Combined+MTD ($0.57): ${combinedMtdSummary.trades}t | NetR=${fmtSigned(combinedMtdSummary.netR)} | PF=${combinedMtdSummary.pf.toFixed(2)} | DD=${combinedMtdSummary.maxDdR.toFixed(2)} | Calmar=${combinedMtdSummary.calmar.toFixed(2)} | Pos=${combinedMtdSummary.posMonths}/8 Red=${combinedMtdSummary.redMonths}/8 WorstMo=${fmtSigned(combinedMtdSummary.worstMonthR)}`
  );
  console.log(
    `Combined ($0.25): ${combinedRawSummary.trades}t | NetR=${fmtSigned(combinedRawSummary.netR)} | PF=${combinedRawSummary.pf.toFixed(2)} | DD=${combinedRawSummary.maxDdR.toFixed(2)} | Calmar=${combinedRawSummary.calmar.toFixed(2)} | Pos=${combinedRawSummary.posMonths}/8 WorstMo=${fmtSigned(combinedRawSummary.worstMonthR)}`
  );

  // ===== MARKDOWN REPORT =====
  const md: string[] = [
    "# PHASE 2 — `V4_5_PHASE1_A_PLUS_ONLY` Finalization & Horizontal Signal Expansion Report",
    "",
    `- **Dataset:** \`data/v42-2026-cache.sqlite\` (8 real Finage XAUUSD months: \`2026-01, 02, 03, 04, 09, 10, 11, 12\`, \`24d\` warmup each, \`285,956\` cached 1m bars)`,
    `- **Splits:** \`H1 = Jan–Apr 2026\`, \`H2 = Sep–Dec 2026\``,
    `- **Sunday-stub PDH/PDL audit (\`gautam-sweep.ts\`):** \`${stubStats.sundayStubsSkipped} / ${stubStats.totalSundaysObserved}\` short (\`< 6h\`) Sunday reopen sessions skipped so Monday keeps Friday's full-day \`PDH/PDL\`.`,
    `- **Runtime:** ${elapsedSec}s`,
    "",
    "## Part A — `V4_5_PHASE1_A_PLUS_ONLY` Refinements (`$0.57 / $0.40 / $0.25`, `DST_ET`, `OPT_HIGH_ATR_EXP`, DD Protection)",
    "",
    `| Config | ExO T | WR% [95% CI] | NetR | PF | MaxDD | H1 R | H2 R | Pos/Red | WorstMo | ${monthHeader} |`,
    `| :--- | ---: | :--- | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ${TARGET_MONTHS.map(() => "---:").join(" | ")} |`,
  ];

  for (const r of partARows) {
    const ms = MONTH_IDS.map((m) => fmtSigned(r.exOutage.monthNetR[m] ?? 0)).join(" | ");
    md.push(
      `| \`${r.label}\` | ${r.exOutage.trades} | ${r.exOutage.winRatePct.toFixed(1)}% [${r.exOutage.wilsonLow.toFixed(1)}–${r.exOutage.wilsonHigh.toFixed(1)}] | ${fmtSigned(r.exOutage.netR)} | ${r.exOutage.pf.toFixed(2)} | ${r.exOutage.maxDdR.toFixed(2)} | ${fmtSigned(r.h1ExOutage.netR)} | ${fmtSigned(r.h2ExOutage.netR)} | ${r.exOutage.posMonths}/${r.exOutage.redMonths} | ${fmtSigned(r.exOutage.worstMonthR)} | ${ms} |`
    );
  }

  md.push(
    "",
    `### \`OPT_HIGH_ATR_EXP\` Added Trades Inside \`AUTO_A_PLUS_ONLY\` (\`1.65x–2.20x\` ATR, \`0.75x\` Risk)`,
    `- **Total added:** \`${highAtrAdded.length}\` trades (\`${highAtrAddedW.wins}W / ${highAtrAddedW.losses}L\`, \`${highAtrAddedW.winRatePct.toFixed(1)}%\` WR, weighted \`${fmtSigned(highAtrAddedW.netR)}R\`)`,
    `- **H1 added:** \`${highAtrAddedH1.trades}t\` (\`${highAtrAddedH1.wins}W / ${highAtrAddedH1.losses}L\`, \`${highAtrAddedH1.winRatePct.toFixed(1)}%\` WR, 1x \`${fmtSigned(highAtrAddedH1.netR)}R\`)`,
    `- **H2 added:** \`${highAtrAddedH2.trades}t\` (\`${highAtrAddedH2.wins}W / ${highAtrAddedH2.losses}L\`, \`${highAtrAddedH2.winRatePct.toFixed(1)}%\` WR, 1x \`${fmtSigned(highAtrAddedH2.netR)}R\`)`,
    "",
    "## Part B — `SWING_V5_RECOVERED` (`1H -> 15m`, 8 Months)",
    "",
    "| Config | ExO T (Tr/Mo) | WR% [95% CI] | NetR | PF | MaxDD | H1 R | H2 R | Pos Mo | Swap Drag | MedStop$ | MedStop% | MedCostR | Promo? |",
    "| :--- | ---: | :--- | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | ---: | ---: | :---: |"
  );

  for (const r of [bSwingNoSwap, bSwingStress, bSwingRaw]) {
    const pTag = r.label.includes("NoSwap") ? "—" : swingPromo.passed ? "PASS" : "FAIL";
    md.push(
      `| \`${r.label}\` | ${r.exOutage.trades} (${r.exOutage.tradesPerMonth}/mo) | ${r.exOutage.winRatePct.toFixed(1)}% [${r.exOutage.wilsonLow.toFixed(1)}–${r.exOutage.wilsonHigh.toFixed(1)}] | ${fmtSigned(r.exOutage.netR)} | ${r.exOutage.pf.toFixed(2)} | ${r.exOutage.maxDdR.toFixed(2)} | ${fmtSigned(r.h1ExOutage.netR)} | ${fmtSigned(r.h2ExOutage.netR)} | ${r.exOutage.posMonths}/8 | ${fmtSigned(r.exOutage.totalSwapDragR)}R | $${r.exOutage.medianStopUsd.toFixed(2)} | ${(r.exOutage.medianStopPct * 100).toFixed(3)}% | ${r.exOutage.medianCostR.toFixed(3)} | ${pTag} |`
    );
  }
  md.push(
    "",
    `- **Monthly Pearson correlation with \`V4_5_PHASE1_A_PLUS_ONLY\`:** \`${corrScalpSwing ?? "n/a"}\``,
    `- **Promotion gate check (\`SWING_V5_RECOVERED\`):** \`${JSON.stringify(swingPromo)}\``,
    "",
    "## Part C — Patched `src/core/strategies/gautam-sweep.ts` Multi-TF & `MedCostR` Matrix",
    "",
    `Evaluated \`${gautamRows.length}\` configurations across \`1m / 5m / 15m / 1h\`, \`PDH_PDL_ONLY / PDH_PDL_PLUS_SESSIONS\`, \`FIXED_1_25 / FIXED_2_00 / FIXED_3_00 / SCALED_50_25_25\`, and \`minStopPctOfPrice: null | 0.0014 | 0.0018\` (\`maxStopPctOfPrice: 0.0070\`, \`hardOpposingWallDistNetR: 0.25\`, \`maxBarsToTriggerCandle: 8\`, Sunday-stub fix ON).`,
    "",
    "### Top 2 Configs Per Timeframe (`FINAGE_STRESS $0.57` vs `RAW_ECN $0.25`)",
    "",
    "| Config | TF | ExO T (Tr/Mo) | WR% | $0.57 NetR | $0.57 PF | H1 R | H2 R | Pos Mo | $0.25 NetR | $0.25 PF | MedStop$ | MedStop% | MedCostR | Corr | Pass? |",
    "| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |"
  );

  for (const g of gautamTfLeaders) {
    md.push(
      `| \`${g.label}\` | ${g.tf} | ${g.stress.exOutage.trades} (${g.stress.exOutage.tradesPerMonth}/mo) | ${g.stress.exOutage.winRatePct.toFixed(1)}% | ${fmtSigned(g.stress.exOutage.netR)} | ${g.stress.exOutage.pf.toFixed(2)} | ${fmtSigned(g.stress.h1ExOutage.netR)} | ${fmtSigned(g.stress.h2ExOutage.netR)} | ${g.stress.exOutage.posMonths}/8 | ${fmtSigned(g.rawEcn.exOutage.netR)} | ${g.rawEcn.exOutage.pf.toFixed(2)} | $${g.stress.exOutage.medianStopUsd.toFixed(2)} | ${(g.stress.exOutage.medianStopPct * 100).toFixed(3)}% | ${g.stress.exOutage.medianCostR.toFixed(3)} | ${g.corrWithScalp ?? "n/a"} | ${g.promo.passed ? "PASS" : "FAIL"} |`
    );
  }

  md.push(
    "",
    `### Passing Gautam Modules (\`N >= 8\`, All 4 Promotion Gates Met): \`${gautamPassing.length}\``,
    ""
  );
  if (gautamPassing.length > 0) {
    md.push(
      "| Config | ExO T | WR% | $0.57 NetR | $0.57 PF | H1 R | H2 R | Pos Mo | $0.25 PF | MedStop$ | MedCostR | Corr |",
      "| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | ---: | ---: |"
    );
    for (const g of gautamPassing.slice(0, 10)) {
      md.push(
        `| \`${g.label}\` | ${g.stress.exOutage.trades} | ${g.stress.exOutage.winRatePct.toFixed(1)}% | ${fmtSigned(g.stress.exOutage.netR)} | ${g.stress.exOutage.pf.toFixed(2)} | ${fmtSigned(g.stress.h1ExOutage.netR)} | ${fmtSigned(g.stress.h2ExOutage.netR)} | ${g.stress.exOutage.posMonths}/8 | ${g.rawEcn.exOutage.pf.toFixed(2)} | $${g.stress.exOutage.medianStopUsd.toFixed(2)} | ${g.stress.exOutage.medianCostR.toFixed(3)} | ${g.corrWithScalp ?? "n/a"} |`
      );
    }
  } else {
    md.push("No Gautam configuration cleared all 4 gates simultaneously with `N >= 8`. Showing top 10 overall by `$0.57` Ex-Outage Net R:");
    md.push(
      "",
      "| Config | ExO T | WR% | $0.57 NetR | $0.57 PF | H1 R | H2 R | Pos Mo | $0.25 PF | MedStop$ | MedCostR |",
      "| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | ---: |"
    );
    for (const g of gautamTopDisplay.slice(0, 10)) {
      md.push(
        `| \`${g.label}\` | ${g.stress.exOutage.trades} | ${g.stress.exOutage.winRatePct.toFixed(1)}% | ${fmtSigned(g.stress.exOutage.netR)} | ${g.stress.exOutage.pf.toFixed(2)} | ${fmtSigned(g.stress.h1ExOutage.netR)} | ${fmtSigned(g.stress.h2ExOutage.netR)} | ${g.stress.exOutage.posMonths}/8 | ${g.rawEcn.exOutage.pf.toFixed(2)} | $${g.stress.exOutage.medianStopUsd.toFixed(2)} | ${g.stress.exOutage.medianCostR.toFixed(3)} |`
      );
    }
  }

  md.push(
    "",
    "## Part D — Combined Portfolio Audit & UI Preset Status",
    "",
    `- **Passing horizontal modules combined with \`V4_5_PHASE1_A_PLUS_ONLY\`:** ${passingModules.length > 0 ? passingModules.map((m) => `\`${m.name}\``).join(", ") : "**None** (portfolio remains pure \`V4_5_PHASE1_A_PLUS_ONLY\`)"}`,
    `- **Concurrency rules:** \`maxOpenPositions = 2\`, \`maxCombinedRiskMult = 1.5\`, dedup \`30m / 0.25 ATR\`.`,
    `- **Brand-new non-overlapping signals added (\`$0.57\`):** \`${combinedStressRes.brandNewAccepted.length}\` (total accepted added: \`${combinedStressRes.addedAccepted.length}\`, dup blocked: \`${combinedStressRes.blockedDuplicateCount}\`, max-open blocked: \`${combinedStressRes.blockedMaxOpenCount}\`)`,
    `- **UI Preset Selector:** Exposed \`V4_5_PHASE1_A_PLUS_ONLY\` (\`V4.5 A+ Wall 0.25 (7/8 Mo)\`) and \`V4_5_PHASE1_ACCURACY\` (\`V4.5 Wall 0.25 (All)\`) in \`DeskDashboard.tsx\`, \`/api/analyze\`, \`runtime.ts\`, and \`resolveScalpProfile()\` while keeping default \`PRODUCTION_PROFILES["XAUUSD:SCALP"]\` frozen on \`V4_MULTI_PLAYBOOK_5M\`.`,
    "",
    `| Portfolio | ExO T (Tr/Mo) | WR% | NetR | PF | MaxDD | Calmar | Pos/Red | WorstMo | ${monthHeader} |`,
    `| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ${TARGET_MONTHS.map(() => "---:").join(" | ")} |`
  );

  for (const [name, s] of [
    ["V4_5_A_PLUS ($0.57)", aStress.exOutage],
    ["V4_5_A_PLUS + MTD_LADDER ($0.57)", aMtdLadder.exOutage],
    ["COMBINED ($0.57)", combinedStressSummary],
    ["COMBINED + MTD_LADDER ($0.57)", combinedMtdSummary],
    ["COMBINED ($0.25)", combinedRawSummary],
  ] as const) {
    const ms = MONTH_IDS.map((m) => fmtSigned(s.monthNetR[m] ?? 0)).join(" | ");
    md.push(
      `| \`${name}\` | ${s.trades} (${s.tradesPerMonth}/mo) | ${s.winRatePct.toFixed(1)}% | ${fmtSigned(s.netR)} | ${s.pf.toFixed(2)} | ${s.maxDdR.toFixed(2)} | ${s.calmar.toFixed(2)} | ${s.posMonths}/${s.redMonths} | ${fmtSigned(s.worstMonthR)} | ${ms} |`
    );
  }

  md.push(
    "",
    "### Monthly Pearson Correlation Matrix (`$0.57` Ex-Outage)",
    "",
    `- \`V4_5_A_PLUS\` vs \`SWING_V5_RECOVERED\`: \`${corrScalpSwing ?? "n/a"}\``,
    `- \`V4_5_A_PLUS\` vs \`${bestGautam?.label ?? "GAUTAM_BEST"}\`: \`${bestGautam?.corrWithScalp ?? "n/a"}\``,
    `- \`SWING_V5_RECOVERED\` vs \`${bestGautam?.label ?? "GAUTAM_BEST"}\`: \`${bestGautam ? (computePearsonCorrelation(monthVector(bSwingStress.exOutage), monthVector(bestGautam.stress.exOutage)) ?? "n/a") : "n/a"}\``,
    ""
  );

  fs.mkdirSync(path.dirname(REPORT_JSON_PATH), { recursive: true });
  fs.mkdirSync(path.dirname(REPORT_MD_PATH), { recursive: true });
  fs.writeFileSync(
    REPORT_JSON_PATH,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        cacheDbPath: CACHE_DB_PATH,
        sundayStubAudit: stubStats,
        partA: partARows.map(({ trades: _t, ...rest }) => {
          void _t;
          return rest;
        }),
        highAtrExpAdded: {
          count: highAtrAdded.length,
          weighted: highAtrAddedW,
          h1: highAtrAddedH1,
          h2: highAtrAddedH2,
        },
        partB: {
          stress: { ...bSwingStress, trades: undefined },
          stressNoSwap: { ...bSwingNoSwap, trades: undefined },
          rawEcn: { ...bSwingRaw, trades: undefined },
          promo: swingPromo,
          corrWithScalp: corrScalpSwing,
        },
        partC: {
          totalConfigs: gautamRows.length,
          passingCount: gautamPassing.length,
          tfLeaders: gautamTfLeaders.map((g) => ({
            label: g.label,
            tf: g.tf,
            levelSet: g.levelSet,
            exitMode: g.exitMode,
            minStopPctOfPrice: g.minStopPctOfPrice,
            stress: g.stress.exOutage,
            stressH1: g.stress.h1ExOutage,
            stressH2: g.stress.h2ExOutage,
            rawEcn: g.rawEcn.exOutage,
            promo: g.promo,
            corrWithScalp: g.corrWithScalp,
          })),
          passing: gautamPassing.map((g) => ({
            label: g.label,
            tf: g.tf,
            levelSet: g.levelSet,
            exitMode: g.exitMode,
            minStopPctOfPrice: g.minStopPctOfPrice,
            stress: g.stress.exOutage,
            stressH1: g.stress.h1ExOutage,
            stressH2: g.stress.h2ExOutage,
            rawEcn: g.rawEcn.exOutage,
            promo: g.promo,
            corrWithScalp: g.corrWithScalp,
          })),
          top16: gautamTopDisplay.map((g) => ({
            label: g.label,
            tf: g.tf,
            stress: g.stress.exOutage,
            rawEcn: g.rawEcn.exOutage,
            promo: g.promo,
          })),
        },
        partD: {
          passingModules: passingModules.map((m) => m.name),
          combinedStress: {
            summary: combinedStressSummary,
            addedCount: combinedStressRes.addedAccepted.length,
            brandNewCount: combinedStressRes.brandNewAccepted.length,
            blockedDuplicateCount: combinedStressRes.blockedDuplicateCount,
            blockedMaxOpenCount: combinedStressRes.blockedMaxOpenCount,
          },
          combinedMtdStress: { summary: combinedMtdSummary },
          combinedRawEcn: { summary: combinedRawSummary },
          correlations: {
            scalpVsSwing: corrScalpSwing,
            scalpVsBestGautam: bestGautam?.corrWithScalp ?? null,
          },
        },
      },
      null,
      2
    ),
    "utf-8"
  );
  fs.writeFileSync(REPORT_MD_PATH, md.join("\n"), "utf-8");
  console.log(`\nSaved JSON -> ${REPORT_JSON_PATH}`);
  console.log(`Saved Report -> ${REPORT_MD_PATH}`);
}

main();
