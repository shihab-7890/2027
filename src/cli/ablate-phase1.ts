/**
 * PHASE 1 Ablation & Heap Verification Runner.
 *
 * Evaluates all 8 real months (2026-01, 02, 03, 04, 09, 10, 11, 12) READ-ONLY from
 * `data/v42-2026-cache.sqlite` (285,956 real Finage XAUUSD 1m bars).
 *
 * Uses the exact production `analyzeMergedCandlesStartToEnd()` & `analyzeStreamedCandlesStartToEnd()`
 * so zero simulator divergence exists between CLI ablations and the live desk.
 *
 * Outputs:
 *   - data/audit/phase1-ablation-results.json
 *   - docs/PHASE1_ACCURACY_REPORT.md
 *
 * Usage:
 *   npm run ablate:phase1
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { getProductionProfile } from "../core/production-profiles";
import {
  analyzeMergedCandlesStartToEnd,
  analyzeStreamedCandlesStartToEnd,
} from "../core/range-analyzer";
import {
  computeMaxDrawdownR,
  computeWilson95,
} from "../core/sim-helpers";
import { isDossierAdmittedByPolicy } from "../core/portfolio-risk";
import {
  resolveCostModelForPreset,
  type AutoApprovePolicy,
  type Candle,
  type CostPreset,
  type StrategyExperimentConfig,
  type TradeDossier,
} from "../core/types";
import { ThinDeskStore } from "../db/store";

const CACHE_DB_PATH = path.join(process.cwd(), "data", "v42-2026-cache.sqlite");
const REPORT_JSON_PATH = path.join(process.cwd(), "data", "audit", "phase1-ablation-results.json");
const REPORT_MD_PATH = path.join(process.cwd(), "docs", "PHASE1_ACCURACY_REPORT.md");

const WARMUP_DAYS = 24;
const TARGET_MONTHS = [
  { id: "2026-01", startIso: "2026-01-01", endIso: "2026-01-31" },
  { id: "2026-02", startIso: "2026-02-01", endIso: "2026-02-28" },
  { id: "2026-03", startIso: "2026-03-01", endIso: "2026-03-31" },
  { id: "2026-04", startIso: "2026-04-01", endIso: "2026-04-30" },
  { id: "2026-09", startIso: "2026-09-01", endIso: "2026-09-30" },
  { id: "2026-10", startIso: "2026-10-01", endIso: "2026-10-31" },
  { id: "2026-11", startIso: "2026-11-01", endIso: "2026-11-30" },
  { id: "2026-12", startIso: "2026-12-01", endIso: "2026-12-26" },
] as const;

const H1_MONTHS = new Set(["2026-01", "2026-02", "2026-03", "2026-04"]);
const H2_MONTHS = new Set(["2026-09", "2026-10", "2026-11", "2026-12"]);

const V4_DEFAULT_OVERRIDES: StrategyExperimentConfig = {
  ...getProductionProfile("XAUUSD", "SCALP").overrides,
};

const C3B_OVERRIDES: StrategyExperimentConfig = {
  scalpModel: "V4_MULTI_PLAYBOOK_5M",
  costPreset: "FINAGE_STRESS",
  enablePsychologyGuards: true,
  dailyRolloverFlatUtcHour: 20,
  dailyRolloverFlatUtcMinute: 30,
  fridayWeekendFlatUtcHour: 19,
  fridayWeekendFlatUtcMinute: 30,
  maxMissing1mInLast60m: 15,
  maxStopPctOfPrice: 0.007,
  trendLongMaxDrPos: 0.88,
  trendMinBodyRatio: 0.35,
  blockWrongSideRangeFade: true,
  htfTideMode: "OFF",
  burstFilterEnabled: false,
  autoApprovePolicy: "AUTO_A_PLUS_A",
};

interface EvalTrade {
  key: string; // `${monthId}|${direction}|${triggerCandleTime}`
  monthId: string;
  dossierId: string;
  triggerCandleTime: number;
  fillTime: number;
  exitTime: number;
  direction: "LONG" | "SHORT";
  playbookId: string;
  magnetSwept: string;
  entryType: "MARKET" | "LIMIT";
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  exitReason?: string;
  netR: number;
  crossedOutage: boolean;
  setupGrade?: string;
  convictionScore?: number;
}

interface SummaryMetrics {
  trades: number;
  wins: number;
  losses: number;
  breakevens: number;
  winRatePct: number;
  wilsonLow: number;
  wilsonHigh: number;
  expR: number;
  netR: number;
  pf: number;
  maxDdR: number;
  posMonths: number;
  monthCount: number;
}

interface RunSummary {
  label: string;
  costPreset: CostPreset;
  leverGroup: string;
  overrides: StrategyExperimentConfig;
  raw: SummaryMetrics;
  exOutage: SummaryMetrics;
  h1ExOutage: SummaryMetrics;
  h2ExOutage: SummaryMetrics;
  byMonthExOutage: Record<string, SummaryMetrics>;
  aprilExOutageNetR: number;
  trades: EvalTrade[];
  blockedVsBase?: AttributionDelta;
  addedVsBase?: AttributionDelta;
  promotedCandidate?: boolean;
}

interface AttributionDelta {
  count: number;
  wins: number;
  losses: number;
  breakevens: number;
  winRatePct: number;
  netR: number;
  aprilNetR: number;
}

interface MonthSlice {
  id: string;
  startMs: number;
  endMs: number;
  candles: Candle[];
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

function summarize(trades: readonly EvalTrade[], monthIds: readonly string[]): SummaryMetrics {
  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  const monthR = new Map<string, number>();

  for (const t of trades) {
    if (t.outcome === "WIN") wins += 1;
    else if (t.outcome === "LOSS") losses += 1;
    else breakevens += 1;
    if (t.netR >= 0) grossWinR += t.netR;
    else grossLossR += Math.abs(t.netR);
    monthR.set(t.monthId, (monthR.get(t.monthId) ?? 0) + t.netR);
  }

  const total = trades.length;
  const netR = grossWinR - grossLossR;
  const winRatePct = total > 0 ? Number(((wins / total) * 100).toFixed(2)) : 0;
  const wilson = computeWilson95(wins, total);
  const pf =
    grossLossR > 0 ? Number((grossWinR / grossLossR).toFixed(2)) : grossWinR > 0 ? 99 : 0;
  const maxDdR = computeMaxDrawdownR(trades.map((t) => t.netR));
  let posMonths = 0;
  for (const mId of monthIds) {
    if ((monthR.get(mId) ?? 0) > 0) posMonths += 1;
  }

  return {
    trades: total,
    wins,
    losses,
    breakevens,
    winRatePct,
    wilsonLow: wilson.lowPct,
    wilsonHigh: wilson.highPct,
    expR: total > 0 ? Number((netR / total).toFixed(3)) : 0,
    netR: Number(netR.toFixed(2)),
    pf,
    maxDdR,
    posMonths,
    monthCount: monthIds.length,
  };
}

function computeAttribution(subset: readonly EvalTrade[]): AttributionDelta {
  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let netR = 0;
  let aprilNetR = 0;
  for (const t of subset) {
    if (t.outcome === "WIN") wins += 1;
    else if (t.outcome === "LOSS") losses += 1;
    else breakevens += 1;
    netR += t.netR;
    if (t.monthId === "2026-04") aprilNetR += t.netR;
  }
  return {
    count: subset.length,
    wins,
    losses,
    breakevens,
    winRatePct: subset.length > 0 ? Number(((wins / subset.length) * 100).toFixed(1)) : 0,
    netR: Number(netR.toFixed(2)),
    aprilNetR: Number(aprilNetR.toFixed(2)),
  };
}

function evaluateConfig(params: {
  label: string;
  leverGroup: string;
  slices: readonly MonthSlice[];
  overrides: StrategyExperimentConfig;
  costPreset: CostPreset;
  policyFilter?: AutoApprovePolicy;
  baseTrades?: readonly EvalTrade[];
}): RunSummary {
  const costModel = resolveCostModelForPreset("XAUUSD", params.costPreset);
  const allTrades: EvalTrade[] = [];

  for (const slice of params.slices) {
    const res = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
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
      if (params.policyFilter && !isDossierAdmittedByPolicy(d, params.policyFilter)) {
        continue;
      }
      const p = physById.get(d.id);
      if (!p || p.overlapSkipped) continue;
      if (p.simStatus !== "WIN" && p.simStatus !== "LOSS" && p.simStatus !== "BREAKEVEN") continue;
      if (p.netR === null || p.fillTime === null || p.exitTime === null) continue;
      allTrades.push({
        key: `${slice.id}|${d.direction}|${d.triggerCandleTime}`,
        monthId: slice.id,
        dossierId: d.id,
        triggerCandleTime: d.triggerCandleTime,
        fillTime: p.fillTime,
        exitTime: p.exitTime,
        direction: d.direction,
        playbookId: d.playbookId ?? "UNKNOWN",
        magnetSwept: d.magnetSwept,
        entryType: d.entryType ?? "MARKET",
        outcome: p.simStatus,
        exitReason: p.exitReason,
        netR: p.netR,
        crossedOutage: Boolean(p.crossedOutage),
        setupGrade: d.setupGrade,
        convictionScore: d.convictionScore,
      });
    }
  }

  allTrades.sort((a, b) => a.fillTime - b.fillTime);
  const exOutageTrades = allTrades.filter((t) => !t.crossedOutage);
  const h1Ex = exOutageTrades.filter((t) => H1_MONTHS.has(t.monthId));
  const h2Ex = exOutageTrades.filter((t) => H2_MONTHS.has(t.monthId));
  const monthIds = params.slices.map((s) => s.id);
  const byMonthExOutage: Record<string, SummaryMetrics> = {};
  for (const mId of monthIds) {
    byMonthExOutage[mId] = summarize(
      exOutageTrades.filter((t) => t.monthId === mId),
      [mId]
    );
  }

  let blockedVsBase: AttributionDelta | undefined;
  let addedVsBase: AttributionDelta | undefined;
  if (params.baseTrades) {
    const curKeys = new Set(exOutageTrades.map((t) => t.key));
    const baseEx = params.baseTrades.filter((t) => !t.crossedOutage);
    const baseKeys = new Set(baseEx.map((t) => t.key));
    blockedVsBase = computeAttribution(baseEx.filter((t) => !curKeys.has(t.key)));
    addedVsBase = computeAttribution(exOutageTrades.filter((t) => !baseKeys.has(t.key)));
  }

  return {
    label: params.label,
    costPreset: params.costPreset,
    leverGroup: params.leverGroup,
    overrides: params.overrides,
    raw: summarize(allTrades, monthIds),
    exOutage: summarize(exOutageTrades, monthIds),
    h1ExOutage: summarize(h1Ex, Array.from(H1_MONTHS)),
    h2ExOutage: summarize(h2Ex, Array.from(H2_MONTHS)),
    byMonthExOutage,
    aprilExOutageNetR: byMonthExOutage["2026-04"]?.netR ?? 0,
    trades: allTrades,
    blockedVsBase,
    addedVsBase,
  };
}

function runMemoryBenchmark(slices: readonly MonthSlice[]): {
  cycles: { cycle: number; heapUsedMb: number; rssMb: number; signals: number }[];
  cycle5MinusCycle2Mb: number;
  passedBudget: boolean;
  streamingParityExact: boolean;
} {
  const aprilSlice = slices.find((s) => s.id === "2026-04") ?? slices[0];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "phase1-mem-"));
  const tmpDb = path.join(tmpDir, "mem-bench.sqlite");
  const store = new ThinDeskStore(tmpDb);

  try {
    // Seed real 54-day window (24d warmup + 30d April) using chunked <=5,000 row upserts
    store.upsertCandles("XAUUSD", aprilSlice.candles);
    const costModel = resolveCostModelForPreset("XAUUSD", "FINAGE_STRESS");
    const warmupStartMs = aprilSlice.startMs - WARMUP_DAYS * 86_400_000;

    // Streaming vs array byte-for-byte parity check
    const arrayRes = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: aprilSlice.candles,
      analysisStartMs: aprilSlice.startMs,
      analysisEndMs: aprilSlice.endMs,
      costModel,
      strategyOverrides: V4_DEFAULT_OVERRIDES,
    });
    const streamRes = analyzeStreamedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: store.iterateCandlesInRange("XAUUSD", warmupStartMs, aprilSlice.endMs),
      open1mCursor: (fromMs) => store.iterateCandlesInRange("XAUUSD", fromMs, aprilSlice.endMs),
      analysisStartMs: aprilSlice.startMs,
      analysisEndMs: aprilSlice.endMs,
      costModel,
      strategyOverrides: V4_DEFAULT_OVERRIDES,
    });
    const streamingParityExact =
      JSON.stringify(arrayRes.signals) === JSON.stringify(streamRes.signals) &&
      JSON.stringify(arrayRes.signalPhysics) === JSON.stringify(streamRes.signalPhysics) &&
      arrayRes.analysisStats.evaluationBarsProcessed ===
        streamRes.analysisStats.evaluationBarsProcessed;

    const maybeGc = (globalThis as { gc?: () => void }).gc;
    const cycles: { cycle: number; heapUsedMb: number; rssMb: number; signals: number }[] = [];
    for (let cycle = 1; cycle <= 5; cycle++) {
      store.shrinkMemory();
      const res = analyzeStreamedCandlesStartToEnd({
        instrument: "XAUUSD",
        mode: "SCALP",
        candles1m: store.iterateCandlesInRange("XAUUSD", warmupStartMs, aprilSlice.endMs),
        open1mCursor: (fromMs) => store.iterateCandlesInRange("XAUUSD", fromMs, aprilSlice.endMs),
        analysisStartMs: aprilSlice.startMs,
        analysisEndMs: aprilSlice.endMs,
        costModel,
        strategyOverrides: V4_DEFAULT_OVERRIDES,
      });
      const sigCount = res.signals.length;
      store.shrinkMemory();
      if (typeof maybeGc === "function") maybeGc();
      const mem = process.memoryUsage();
      cycles.push({
        cycle,
        heapUsedMb: Number((mem.heapUsed / 1024 / 1024).toFixed(2)),
        rssMb: Number((mem.rss / 1024 / 1024).toFixed(2)),
        signals: sigCount,
      });
    }

    const cycle2 = cycles[1]?.heapUsedMb ?? 0;
    const cycle5 = cycles[4]?.heapUsedMb ?? 0;
    const cycle5MinusCycle2Mb = Number((cycle5 - cycle2).toFixed(2));
    return {
      cycles,
      cycle5MinusCycle2Mb,
      passedBudget: cycle5MinusCycle2Mb < 15,
      streamingParityExact,
    };
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function fmtSigned(n: number): string {
  return `${n >= 0 ? "+" : ""}${n.toFixed(2)}`;
}

function fmtDelta(a: AttributionDelta | undefined): string {
  if (!a || a.count === 0) return "0 (—)";
  return `${a.count} (${a.wins}W/${a.losses}L/${a.breakevens}BE, ${a.winRatePct.toFixed(1)}%, ${fmtSigned(a.netR)}R, Apr ${fmtSigned(a.aprilNetR)}R)`;
}

const CKPT_DIR = path.join(process.cwd(), "data", "audit", "phase1-ckpt");

function saveCkpt(summary: RunSummary): void {
  fs.mkdirSync(CKPT_DIR, { recursive: true });
  const file = path.join(CKPT_DIR, `${summary.costPreset}__${summary.label}.json`);
  fs.writeFileSync(file, JSON.stringify(summary), "utf-8");
}

function loadCkpt(costPreset: CostPreset, label: string): RunSummary | null {
  const file = path.join(CKPT_DIR, `${costPreset}__${label}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8")) as RunSummary;
  } catch {
    return null;
  }
}

function evaluateOrLoad(params: {
  label: string;
  leverGroup: string;
  slices: readonly MonthSlice[];
  overrides: StrategyExperimentConfig;
  costPreset: CostPreset;
  policyFilter?: AutoApprovePolicy;
  baseTrades?: readonly EvalTrade[];
  useCache: boolean;
}): RunSummary {
  if (params.useCache) {
    const cached = loadCkpt(params.costPreset, params.label);
    if (cached) {
      if (params.baseTrades) {
        const exOutageTrades = cached.trades.filter((t) => !t.crossedOutage);
        const curKeys = new Set(exOutageTrades.map((t) => t.key));
        const baseEx = params.baseTrades.filter((t) => !t.crossedOutage);
        const baseKeys = new Set(baseEx.map((t) => t.key));
        cached.blockedVsBase = computeAttribution(baseEx.filter((t) => !curKeys.has(t.key)));
        cached.addedVsBase = computeAttribution(exOutageTrades.filter((t) => !baseKeys.has(t.key)));
      }
      return cached;
    }
  }
  const tStart = Date.now();
  const res = evaluateConfig(params);
  console.log(
    `  [${params.costPreset}] ${params.label}: ExO ${res.exOutage.trades}t WR=${res.exOutage.winRatePct.toFixed(1)}% NetR=${fmtSigned(res.exOutage.netR)} PF=${res.exOutage.pf.toFixed(2)} (${((Date.now() - tStart) / 1000).toFixed(1)}s)`
  );
  saveCkpt(res);
  return res;
}

function main(): void {
  const args = process.argv.slice(2);
  const onlyArg = args.find((a) => a.startsWith("--only="))?.slice("--only=".length);
  const onlySet = onlyArg ? new Set(onlyArg.split(",").map((s) => s.trim()).filter(Boolean)) : null;
  const finalizeOnly = args.includes("--finalize");
  const noCache = args.includes("--no-cache");
  const useCache = !noCache;

  const t0 = Date.now();
  const slices = loadMonthSlices();
  console.log(`Loaded ${slices.length} real month slices from ${CACHE_DB_PATH}`);

  // 2. Single-variable ablations (strictly 1 lever at a time on top of V4_MULTI_PLAYBOOK_5M)
  const candidates: {
    label: string;
    leverGroup: string;
    patch: Partial<StrategyExperimentConfig>;
    policyFilter?: AutoApprovePolicy;
  }[] = [
    // Physics hygiene levers
    { label: "PHYS_DST_ROLLOVER_ET", leverGroup: "PHYSICS", patch: { dstRolloverFlatEt: true } },
    { label: "PHYS_ENTRY_DAY_RISK", leverGroup: "PHYSICS", patch: { useEntryDayKeyRisk: true } },
    // Lever 1: Hard opposing wall veto
    { label: "L1_WALL_NET_020", leverGroup: "L1_WALL", patch: { hardOpposingWallDistNetR: 0.2 } },
    { label: "L1_WALL_NET_025", leverGroup: "L1_WALL", patch: { hardOpposingWallDistNetR: 0.25 } },
    // Lever 2: Volatility-scaled stop floor
    { label: "L2_MIN_STOP_014", leverGroup: "L2_STOP", patch: { minStopPctOfPrice: 0.0014 } },
    { label: "L2_MIN_STOP_018", leverGroup: "L2_STOP", patch: { minStopPctOfPrice: 0.0018 } },
    // Lever 3: Pullback LIMIT on stretched bars
    { label: "L3_WIDE_LIM_025", leverGroup: "L3_LIMIT", patch: { wideBarLimitRetracePct: 0.25 } },
    { label: "L3_WIDE_LIM_0382", leverGroup: "L3_LIMIT", patch: { wideBarLimitRetracePct: 0.382 } },
    // Lever 4: 1H impulse + mid-range + DR24 low guard
    { label: "L4_P3_NO_H1_IMPULSE", leverGroup: "L4_P3_H1", patch: { p3RequireNoH1ImpulseConflict: true } },
    { label: "L4_DISABLE_DR24_LOW", leverGroup: "L4_DR24", patch: { disableDr24Low: true } },
    { label: "L4_BLOCK_MID_RANGE", leverGroup: "L4_MID", patch: { blockMidRangeReversion: true } },
    // Lever 5: Session & 08:30 ET macro guard
    { label: "L5_DROP_ASIAN_10Z", leverGroup: "L5_SESS", patch: { sessionProfile: "DROP_ASIAN_AND_10Z" } },
    { label: "L5_DROP_DEAD_NYLATE", leverGroup: "L5_SESS", patch: { sessionProfile: "DROP_DEAD_AND_NY_LATE" } },
    { label: "L5_US_MACRO_0830", leverGroup: "L5_0830", patch: { usMacro0830Guard: "SKIP_0825_0845_ET" } },
    // Bonus opt-in: High-ATR A+ expansion
    { label: "OPT_HIGH_ATR_EXP", leverGroup: "HIGH_ATR", patch: { allowHighAtrExpansion: true } },
    // Policy filter check
    { label: "POL_AUTO_A_PLUS_ONLY", leverGroup: "POLICY", patch: {}, policyFilter: "AUTO_A_PLUS_ONLY" },
  ];

  // Shard worker mode: compute only specified labels and exit immediately
  if (onlySet && !finalizeOnly) {
    for (const label of onlySet) {
      if (label === "V4_MULTI_PLAYBOOK_5M") {
        evaluateOrLoad({ label, leverGroup: "BASELINE", slices, overrides: V4_DEFAULT_OVERRIDES, costPreset: "FINAGE_STRESS", useCache });
      } else if (label === "C3b_GATES_DR88") {
        evaluateOrLoad({ label, leverGroup: "BASELINE", slices, overrides: C3B_OVERRIDES, costPreset: "FINAGE_STRESS", useCache });
      } else if (label === "RAW_ECN:V4_MULTI_PLAYBOOK_5M") {
        evaluateOrLoad({ label: "V4_MULTI_PLAYBOOK_5M", leverGroup: "BASELINE", slices, overrides: V4_DEFAULT_OVERRIDES, costPreset: "RAW_ECN", useCache });
      } else if (label === "RAW_ECN:C3b_GATES_DR88") {
        evaluateOrLoad({ label: "C3b_GATES_DR88", leverGroup: "BASELINE", slices, overrides: C3B_OVERRIDES, costPreset: "RAW_ECN", useCache });
      } else {
        const c = candidates.find((x) => x.label === label);
        if (!c) {
          console.error(`Unknown --only label: ${label}`);
          process.exit(1);
        }
        evaluateOrLoad({
          label: c.label,
          leverGroup: c.leverGroup,
          slices,
          overrides: { ...V4_DEFAULT_OVERRIDES, ...c.patch },
          costPreset: "FINAGE_STRESS",
          policyFilter: c.policyFilter,
          useCache,
        });
      }
    }
    return;
  }

  // 1. Frozen baselines at FINAGE_STRESS ($0.57)
  const v4Base = evaluateOrLoad({
    label: "V4_MULTI_PLAYBOOK_5M",
    leverGroup: "BASELINE",
    slices,
    overrides: V4_DEFAULT_OVERRIDES,
    costPreset: "FINAGE_STRESS",
    useCache,
  });
  const c3bBase = evaluateOrLoad({
    label: "C3b_GATES_DR88",
    leverGroup: "BASELINE",
    slices,
    overrides: C3B_OVERRIDES,
    costPreset: "FINAGE_STRESS",
    baseTrades: v4Base.trades,
    useCache,
  });

  const singleRuns: RunSummary[] = candidates.map((c) =>
    evaluateOrLoad({
      label: c.label,
      leverGroup: c.leverGroup,
      slices,
      overrides: { ...V4_DEFAULT_OVERRIDES, ...c.patch },
      costPreset: "FINAGE_STRESS",
      policyFilter: c.policyFilter,
      baseTrades: v4Base.trades,
      useCache,
    })
  );

  // Select winning levers: must improve Ex-Outage WR% OR Ex-Outage PF in BOTH H1 and H2
  const improvesBothHalves = (r: RunSummary): boolean => {
    const h1Better =
      r.h1ExOutage.winRatePct > v4Base.h1ExOutage.winRatePct ||
      r.h1ExOutage.pf > v4Base.h1ExOutage.pf;
    const h2Better =
      r.h2ExOutage.winRatePct > v4Base.h2ExOutage.winRatePct ||
      r.h2ExOutage.pf > v4Base.h2ExOutage.pf;
    // Also reject pathological starvation (<35% of baseline trades) unless it's pure policy
    const enoughTrades =
      r.leverGroup === "POLICY" || r.exOutage.trades >= Math.floor(v4Base.exOutage.trades * 0.35);
    return h1Better && h2Better && enoughTrades;
  };

  // Pick best winning lever per exclusive leverGroup (skip POLICY for base combined engine)
  const winningGroups = new Map<string, RunSummary>();
  for (const r of singleRuns) {
    if (r.leverGroup === "POLICY") continue;
    if (!improvesBothHalves(r)) continue;
    const existing = winningGroups.get(r.leverGroup);
    if (!existing) {
      winningGroups.set(r.leverGroup, r);
    } else {
      // Pick higher Ex-Outage Net R, tie-break by PF
      if (
        r.exOutage.netR > existing.exOutage.netR ||
        (r.exOutage.netR === existing.exOutage.netR && r.exOutage.pf > existing.exOutage.pf)
      ) {
        winningGroups.set(r.leverGroup, r);
      }
    }
  }

  const winningLevers = Array.from(winningGroups.values());
  const combinedOverrides: StrategyExperimentConfig = { ...V4_DEFAULT_OVERRIDES };
  for (const w of winningLevers) {
    for (const [k, v] of Object.entries(w.overrides)) {
      if ((V4_DEFAULT_OVERRIDES as Record<string, unknown>)[k] !== v) {
        (combinedOverrides as Record<string, unknown>)[k] = v;
      }
    }
  }

  const v45Combo = evaluateOrLoad({
    label: "V4_5_PHASE1_ACCURACY",
    leverGroup: "COMBO",
    slices,
    overrides: combinedOverrides,
    costPreset: "FINAGE_STRESS",
    baseTrades: v4Base.trades,
    useCache,
  });

  // Also check V4_5_PHASE1_ACCURACY with AUTO_A_PLUS_ONLY policy
  const v45APlusOnly = evaluateOrLoad({
    label: "V4_5_PHASE1_A_PLUS_ONLY",
    leverGroup: "COMBO_POLICY",
    slices,
    overrides: combinedOverrides,
    costPreset: "FINAGE_STRESS",
    policyFilter: "AUTO_A_PLUS_ONLY",
    baseTrades: v4Base.trades,
    useCache,
  });

  // RAW_ECN ($0.25) comparison for baselines + V4_5_PHASE1_ACCURACY
  const v4RawEcn = evaluateOrLoad({
    label: "V4_MULTI_PLAYBOOK_5M",
    leverGroup: "BASELINE",
    slices,
    overrides: V4_DEFAULT_OVERRIDES,
    costPreset: "RAW_ECN",
    useCache,
  });
  const c3bRawEcn = evaluateOrLoad({
    label: "C3b_GATES_DR88",
    leverGroup: "BASELINE",
    slices,
    overrides: C3B_OVERRIDES,
    costPreset: "RAW_ECN",
    useCache,
  });
  const v45RawEcn = evaluateOrLoad({
    label: "V4_5_PHASE1_ACCURACY",
    leverGroup: "COMBO",
    slices,
    overrides: combinedOverrides,
    costPreset: "RAW_ECN",
    useCache,
  });

  // Conditional Promotion Verdict Check (XAUUSD:SCALP default)
  const promoChecks = {
    beatsWrPct: v45Combo.exOutage.winRatePct > v4Base.exOutage.winRatePct,
    beatsPf: v45Combo.exOutage.pf > v4Base.exOutage.pf,
    beatsMaxDdR: v45Combo.exOutage.maxDdR < v4Base.exOutage.maxDdR,
    positiveH1AndH2: v45Combo.h1ExOutage.netR > 0 && v45Combo.h2ExOutage.netR > 0,
    atLeast6of8Months: v45Combo.exOutage.posMonths >= 6,
  };
  const promoteToDefault =
    winningLevers.length > 0 && Object.values(promoChecks).every(Boolean);

  // 5-Cycle Memory Benchmark & Streaming Parity
  const memBench = runMemoryBenchmark(slices);

  const allStressRows = [v4Base, c3bBase, ...singleRuns, v45Combo, v45APlusOnly];
  const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);

  // Console tables
  console.log(`\n=== PHASE 1 ABLATION (8 MONTHS, FINAGE_STRESS $0.57 RT) [${elapsedSec}s] ===`);
  console.log(
    "Config | Raw T | Raw WR% | Raw NetR | ExO T | ExO WR% (95% CI) | ExO NetR | ExO PF | MaxDD R | H1 NetR (WR/PF) | H2 NetR (WR/PF) | PosMo | Apr R"
  );
  for (const r of allStressRows) {
    console.log(
      `${r.label} | ${r.raw.trades} | ${r.raw.winRatePct.toFixed(1)}% | ${fmtSigned(r.raw.netR)} | ${r.exOutage.trades} | ${r.exOutage.winRatePct.toFixed(1)}% [${r.exOutage.wilsonLow.toFixed(1)}-${r.exOutage.wilsonHigh.toFixed(1)}] | ${fmtSigned(r.exOutage.netR)} | ${r.exOutage.pf.toFixed(2)} | ${r.exOutage.maxDdR.toFixed(2)} | ${fmtSigned(r.h1ExOutage.netR)} (${r.h1ExOutage.winRatePct.toFixed(1)}%/${r.h1ExOutage.pf.toFixed(2)}) | ${fmtSigned(r.h2ExOutage.netR)} (${r.h2ExOutage.winRatePct.toFixed(1)}%/${r.h2ExOutage.pf.toFixed(2)}) | ${r.exOutage.posMonths}/8 | ${fmtSigned(r.aprilExOutageNetR)}`
    );
  }

  console.log("\n=== WINNING LEVERS (H1 & H2 Ex-Outage WR% or PF improved) ===");
  console.log(winningLevers.map((w) => w.label).join(", ") || "NONE");

  console.log("\n=== BLOCKED / ADDED ATTRIBUTION VS V4_MULTI_PLAYBOOK_5M (Ex-Outage) ===");
  for (const r of [...singleRuns, v45Combo, v45APlusOnly]) {
    console.log(
      `${r.label}: BLOCKED ${fmtDelta(r.blockedVsBase)} | ADDED ${fmtDelta(r.addedVsBase)}`
    );
  }

  console.log("\n=== RAW_ECN ($0.25 RT) COMPARISON (Ex-Outage) ===");
  for (const r of [v4RawEcn, c3bRawEcn, v45RawEcn]) {
    console.log(
      `${r.label} | ExO T=${r.exOutage.trades} | WR=${r.exOutage.winRatePct.toFixed(1)}% | NetR=${fmtSigned(r.exOutage.netR)} | PF=${r.exOutage.pf.toFixed(2)} | MaxDD=${r.exOutage.maxDdR.toFixed(2)} | H1=${fmtSigned(r.h1ExOutage.netR)} | H2=${fmtSigned(r.h2ExOutage.netR)} | PosMo=${r.exOutage.posMonths}/8`
    );
  }

  console.log("\n=== 5-CYCLE 30D MEMORY BENCHMARK (STREAMED SQLITE) ===");
  console.log(memBench);

  console.log("\n=== PROMOTION VERDICT (XAUUSD:SCALP DEFAULT) ===");
  console.log({ promoteToDefault, promoChecks });

  // Build Markdown report
  const mdLines: string[] = [
    "# PHASE 1 — In-Place Accuracy Upgrade & Per-Fetch Heap Purge Report",
    "",
    `- **Dataset:** \`data/v42-2026-cache.sqlite\` (8 real Finage XAUUSD months: \`2026-01, 02, 03, 04, 09, 10, 11, 12\`, \`24d\` warmup each, \`285,956\` total cached 1m bars)`,
    `- **Splits:** \`H1 = Jan–Apr 2026\`, \`H2 = Sep–Dec 2026\``,
    `- **Baselines preserved untouched:** \`V4_MULTI_PLAYBOOK_5M\` and \`C3b_GATES_DR88\``,
    `- **Selected \`V4_5_PHASE1_ACCURACY\` levers:** ${winningLevers.length > 0 ? winningLevers.map((w) => `\`${w.label}\``).join(", ") : "None passed both halves simultaneously"}`,
    `- **Runtime:** ${elapsedSec}s`,
    "",
    "## 1. Per-Lever 8-Month Results (`FINAGE_STRESS $0.57 RT`)",
    "",
    "| Config | Raw T | Raw WR% | Raw NetR | ExO T | ExO WR% (95% CI) | ExO NetR | ExO PF | MaxDD R | H1 NetR (WR/PF) | H2 NetR (WR/PF) | Pos Mo | Apr R | Both Halves? |",
    "| :--- | ---: | ---: | ---: | ---: | :--- | ---: | ---: | ---: | :--- | :--- | ---: | ---: | :---: |",
  ];

  for (const r of allStressRows) {
    const passTag =
      r.leverGroup === "BASELINE" || r.leverGroup.startsWith("COMBO")
        ? "—"
        : improvesBothHalves(r)
          ? "PASS"
          : "FAIL";
    mdLines.push(
      `| \`${r.label}\` | ${r.raw.trades} | ${r.raw.winRatePct.toFixed(1)}% | ${fmtSigned(r.raw.netR)} | ${r.exOutage.trades} | ${r.exOutage.winRatePct.toFixed(1)}% [${r.exOutage.wilsonLow.toFixed(1)}–${r.exOutage.wilsonHigh.toFixed(1)}] | ${fmtSigned(r.exOutage.netR)} | ${r.exOutage.pf.toFixed(2)} | ${r.exOutage.maxDdR.toFixed(2)} | ${fmtSigned(r.h1ExOutage.netR)} (${r.h1ExOutage.winRatePct.toFixed(1)}%/${r.h1ExOutage.pf.toFixed(2)}) | ${fmtSigned(r.h2ExOutage.netR)} (${r.h2ExOutage.winRatePct.toFixed(1)}%/${r.h2ExOutage.pf.toFixed(2)}) | ${r.exOutage.posMonths}/8 | ${fmtSigned(r.aprilExOutageNetR)} | ${passTag} |`
    );
  }

  mdLines.push(
    "",
    "## 2. Blocked / Added Trade Attribution vs `V4_MULTI_PLAYBOOK_5M` (Ex-Outage)",
    "",
    "| Config | Blocked Trades (W/L/BE, WR%, Net R, Apr ΔR) | Added/Changed Trades (W/L/BE, WR%, Net R, Apr ΔR) |",
    "| :--- | :--- | :--- |"
  );
  for (const r of [...singleRuns, v45Combo, v45APlusOnly]) {
    mdLines.push(`| \`${r.label}\` | ${fmtDelta(r.blockedVsBase)} | ${fmtDelta(r.addedVsBase)} |`);
  }

  mdLines.push(
    "",
    "## 3. `RAW_ECN ($0.25 RT)` Comparison (Ex-Outage)",
    "",
    "| Config | ExO T | ExO WR% (95% CI) | ExO NetR | ExO PF | MaxDD R | H1 NetR | H2 NetR | Pos Mo | Apr R |",
    "| :--- | ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
  );
  for (const r of [v4RawEcn, c3bRawEcn, v45RawEcn]) {
    mdLines.push(
      `| \`${r.label}\` | ${r.exOutage.trades} | ${r.exOutage.winRatePct.toFixed(1)}% [${r.exOutage.wilsonLow.toFixed(1)}–${r.exOutage.wilsonHigh.toFixed(1)}] | ${fmtSigned(r.exOutage.netR)} | ${r.exOutage.pf.toFixed(2)} | ${r.exOutage.maxDdR.toFixed(2)} | ${fmtSigned(r.h1ExOutage.netR)} | ${fmtSigned(r.h2ExOutage.netR)} | ${r.exOutage.posMonths}/8 | ${fmtSigned(r.aprilExOutageNetR)} |`
    );
  }

  mdLines.push(
    "",
    "## 4. Month-by-Month Ex-Outage Net R (`FINAGE_STRESS $0.57 RT`)",
    "",
    "| Config | 2026-01 | 2026-02 | 2026-03 | 2026-04 | 2026-09 | 2026-10 | 2026-11 | 2026-12 |",
    "| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
  );
  for (const r of [v4Base, c3bBase, v45Combo, v45APlusOnly]) {
    const vals = TARGET_MONTHS.map((m) => fmtSigned(r.byMonthExOutage[m.id]?.netR ?? 0)).join(" | ");
    mdLines.push(`| \`${r.label}\` | ${vals} |`);
  }

  mdLines.push(
    "",
    "## 5. 5-Cycle 30-Day Memory Benchmark & Streaming Parity",
    "",
    `- **Streaming vs Array Byte-for-Byte Parity:** \`${memBench.streamingParityExact ? "PASS" : "FAIL"}\``,
    `- **Cycle 5 - Cycle 2 heap delta:** \`${memBench.cycle5MinusCycle2Mb >= 0 ? "+" : ""}${memBench.cycle5MinusCycle2Mb} MB\` (Budget \`< 15 MB\`: \`${memBench.passedBudget ? "PASS" : "FAIL"}\`)`,
    "",
    "| Cycle | heapUsedMb | rssMb | Signals |",
    "| ---: | ---: | ---: | ---: |"
  );
  for (const c of memBench.cycles) {
    mdLines.push(`| ${c.cycle} | ${c.heapUsedMb.toFixed(2)} | ${c.rssMb.toFixed(2)} | ${c.signals} |`);
  }

  mdLines.push(
    "",
    "## 6. Retaining Heap References Removed (`file:line`)",
    "",
    "- `src/data/finage-rest.ts:497-624`: Eliminated simultaneous retention of `allSources`, `freshlyFetched`, and `merged` via `streamToStoreOnly`, `getCachedDayCounts`, and immediate `onChunkBars` persistence.",
    "- `src/db/store.ts:45-210`: Replaced per-call `this.db.prepare(...)` with cached private prepared statements, chunked `upsertCandles()` into `<= 5,000`-row transactions, added `stmt.iterate()` streaming cursor (`iterateCandlesInRange`), count/day-count SQL queries, and `shrinkMemory()` (`db.pragma(\"shrink_memory\")`). Live 105-day cap untouched.",
    "- `src/core/range-analyzer.ts:617-705`: Added `analyzeStreamedCandlesStartToEnd()` single-pass `Iterable<Candle>` consumer with `finally` iterator close and bounded counterfactual cursor (`open1mCursor`).",
    "- `src/server/runtime.ts:308-560`: Removed bulk `offlineCachedBars` and `mergedBars` RAM loads; added `purgeTransientHeap()` at start and `finally` of `analyze()` and `deskScan()`; dropped active profile cache slot before rebuild; standardized `warmupDays = 24` for SCALP.",
    "- `src/app/api/analyze/route.ts:154-179`: Added `finally { deskRuntime.purgeTransientHeap(); }` so failed requests still release transient heap.",
    "- `src/components/DeskDashboard.tsx:367-570`: Added `analyzeAbortRef` (`AbortController`) to cancel superseded `/api/analyze` requests cleanly and ignore `AbortError`.",
    "",
    "## 7. Conditional Promotion Verdict (`XAUUSD:SCALP` Default)",
    "",
    `- **Promote \`V4_5_PHASE1_ACCURACY\` to default \`XAUUSD:SCALP\`?** **${promoteToDefault ? "YES — ALL 5 CRITERIA PASSED" : "NO — KEPT OPT-IN ONLY"}**`,
    `- Beats \`V4_MULTI_PLAYBOOK_5M\` Ex-Outage WR%: \`${promoChecks.beatsWrPct ? "PASS" : "FAIL"}\` (${v45Combo.exOutage.winRatePct.toFixed(1)}% vs ${v4Base.exOutage.winRatePct.toFixed(1)}%)`,
    `- Beats \`V4_MULTI_PLAYBOOK_5M\` Ex-Outage PF: \`${promoChecks.beatsPf ? "PASS" : "FAIL"}\` (${v45Combo.exOutage.pf.toFixed(2)} vs ${v4Base.exOutage.pf.toFixed(2)})`,
    `- Beats \`V4_MULTI_PLAYBOOK_5M\` Ex-Outage MaxDD R: \`${promoChecks.beatsMaxDdR ? "PASS" : "FAIL"}\` (${v45Combo.exOutage.maxDdR.toFixed(2)} vs ${v4Base.exOutage.maxDdR.toFixed(2)})`,
    `- Positive Ex-Outage Net R in BOTH H1 & H2: \`${promoChecks.positiveH1AndH2 ? "PASS" : "FAIL"}\` (H1 ${fmtSigned(v45Combo.h1ExOutage.netR)}R / H2 ${fmtSigned(v45Combo.h2ExOutage.netR)}R)`,
    `- \`>= 6/8\` positive months: \`${promoChecks.atLeast6of8Months ? "PASS" : "FAIL"}\` (${v45Combo.exOutage.posMonths}/8)`,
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
        winningLevers: winningLevers.map((w) => w.label),
        combinedOverrides,
        promoteToDefault,
        promoChecks,
        memBench,
        stressRuns: allStressRows.map(({ trades: _t, ...rest }) => {
          void _t;
          return rest;
        }),
        rawEcnRuns: [v4RawEcn, c3bRawEcn, v45RawEcn].map(({ trades: _t, ...rest }) => {
          void _t;
          return rest;
        }),
      },
      null,
      2
    ),
    "utf-8"
  );
  fs.writeFileSync(REPORT_MD_PATH, mdLines.join("\n"), "utf-8");
  console.log(`\nSaved JSON -> ${REPORT_JSON_PATH}`);
  console.log(`Saved Report -> ${REPORT_MD_PATH}`);
}

main();
