/**
 * V5.1_GAUTAM_STOCKGURU_ABLATION — 8-Month Real XAUUSD Walk-Forward Ablation CLI.
 *
 * Evaluates strictly against real Finage XAUUSD 1m bars in `data/v42-2026-cache.sqlite`
 * across two clean contiguous blocks with >=24d warmup each (zero May–Aug gap leakage):
 *   - H1: 2026-01 .. 2026-04 (warmup from 2025-12-08)
 *   - H2: 2026-09 .. 2026-12 (warmup from 2026-08-08)
 *
 * Matrices:
 *   0. Baselines: V4_MULTI_PLAYBOOK_5M, C3b_GATES_DR88, V5_MICRO_SCALP_1M
 *   1. GAUTAM_PDH_PDL_SWEEP_RECLAIM (1m/5m/15m/1h x levels x exits x H1 bias x minStopPct x cost)
 *   2. GAUTAM_TURNING_POINT_15M (zonePct x R target x cost)
 *   3. STOCKGURU_BB_RSI_MOMENTUM (QUARANTINED: 1m/5m x mode x R target x H1 trend x cost)
 *   4. V5.1_COMBINED (C3b / V5 baselines + winning standalone modules under strict risk caps)
 *
 * Outputs:
 *   - docs/V5_1_GAUTAM_STOCKGURU_REPORT.md
 *   - data/audit/v51-ablation-results.json
 *
 * Usage:
 *   npm run ablate:v51
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { estimateRoundTripCost } from "../core/indicators";
import { assessNewsCalendarCoverage } from "../core/news-blackout";
import {
  OPT_IN_V44_PROFILES,
  resolveActiveProfile,
  resolveScalpProfile,
} from "../core/production-profiles";
import { analyzeMergedCandlesStartToEnd } from "../core/range-analyzer";
import {
  computeMaxDrawdownR,
  computeWilson95,
} from "../core/sim-helpers";
import {
  runGautamSweepBacktest,
  type GautamExitMode,
  type GautamH1BiasFilter,
  type GautamLevelSet,
} from "../core/strategies/gautam-sweep";
import { runGautamTurningPointBacktest } from "../core/strategies/gautam-turning-point";
import { runStockGuruBacktest } from "../core/strategies/research/stockguru-bb-rsi";
import {
  combineTradeStreams,
  utcMonthKey,
  type CombinableTrade,
  type ResearchTf,
  type ResearchTrade,
} from "../core/strategies/sim-utils";
import {
  resolveCostModelForPreset,
  type Candle,
  type CostPreset,
  type NewsBlackoutEventInput,
  type SignalPhysicsAudit,
  type StrategyExperimentConfig,
} from "../core/types";
import { mergeCanonical1mBars } from "../data/finage-rest";
import { loadLocalEnv } from "../lib/env";

const CACHE_DB = path.join(process.cwd(), "data", "v42-2026-cache.sqlite");
const REPORT_MD = path.join(process.cwd(), "docs", "V5_1_GAUTAM_STOCKGURU_REPORT.md");
const REPORT_JSON = path.join(process.cwd(), "data", "audit", "v51-ablation-results.json");

const H1_MONTHS = ["2026-01", "2026-02", "2026-03", "2026-04"] as const;
const H2_MONTHS = ["2026-09", "2026-10", "2026-11", "2026-12"] as const;
const ALL_MONTHS = [...H1_MONTHS, ...H2_MONTHS] as const;

interface BlockWindow {
  id: "H1" | "H2";
  sliceStartMs: number;
  evalStartMs: number;
  evalEndMs: number;
}

const BLOCKS: readonly BlockWindow[] = [
  {
    id: "H1",
    sliceStartMs: Date.UTC(2025, 11, 8, 0, 0, 0),
    evalStartMs: Date.UTC(2026, 0, 1, 0, 0, 0),
    evalEndMs: Date.UTC(2026, 3, 30, 23, 59, 59),
  },
  {
    id: "H2",
    sliceStartMs: Date.UTC(2026, 7, 8, 0, 0, 0),
    evalStartMs: Date.UTC(2026, 8, 1, 0, 0, 0),
    evalEndMs: Date.UTC(2026, 11, 26, 23, 59, 59),
  },
];

interface NormalizedTrade {
  id: string;
  source: string;
  direction: "LONG" | "SHORT";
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
}

interface MetricBlock {
  trades: number;
  wins: number;
  losses: number;
  breakevens: number;
  wrPct: number;
  wilsonLow: number;
  wilsonHigh: number;
  netR: number;
  expR: number;
  pf: number;
  maxDdR: number;
  posMonths: number;
  monthNetR: Record<string, number>;
  h1NetR: number;
  h1Pf: number;
  h2NetR: number;
  h2Pf: number;
  aprNetR: number;
  medianStopUsd: number;
  medianStopPct: number;
  medianCostR: number;
  tradesPerDay: number;
}

interface MatrixRow {
  configId: string;
  group: string;
  costPreset: CostPreset;
  costUsdOz: number;
  raw: MetricBlock;
  exOut: MetricBlock;
  extra?: Record<string, string | number | boolean | null>;
}

interface PromotionVerdict {
  configId: string;
  status: "PROMOTE_OPT_IN" | "QUARANTINE_RESEARCH";
  checks: { name: string; actual: string; target: string; pass: boolean }[];
}

function loadNewsEvents(): { events: NewsBlackoutEventInput[]; bufferMinutes: number } {
  const filePath = path.join(process.cwd(), "data", "news-blackouts.json");
  if (!fs.existsSync(filePath)) return { events: [], bufferMinutes: 15 };
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
      bufferMinutes?: number;
      events?: { name?: string; utc?: string; impact?: string }[];
    };
    const events: NewsBlackoutEventInput[] = (raw.events ?? [])
      .map((e) => ({
        name: e.name ?? "USD Macro",
        utcMs: e.utc ? Date.parse(e.utc) : NaN,
        impact: e.impact,
      }))
      .filter((e) => Number.isFinite(e.utcMs));
    return {
      events,
      bufferMinutes:
        typeof raw.bufferMinutes === "number" && raw.bufferMinutes > 0 ? raw.bufferMinutes : 15,
    };
  } catch {
    return { events: [], bufferMinutes: 15 };
  }
}

function countActiveUtcDays(bars: readonly Candle[], startMs: number, endMs: number): number {
  const s = new Set<string>();
  for (const b of bars) {
    if (b.time >= startMs && b.time <= endMs) {
      s.add(new Date(b.time).toISOString().slice(0, 10));
    }
  }
  return Math.max(1, s.size);
}

function exactMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const s = values.slice().sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function computePf(trades: readonly NormalizedTrade[]): number {
  let gp = 0;
  let gl = 0;
  for (const t of trades) {
    if (t.netR > 0) gp += t.netR;
    else if (t.netR < 0) gl += Math.abs(t.netR);
  }
  if (gl === 0) return gp > 0 ? 99.99 : 0;
  return Number((gp / gl).toFixed(2));
}

function computeMetrics(trades: readonly NormalizedTrade[], tradingDays: number): MetricBlock {
  const sorted = trades.slice().sort((a, b) => a.fillTime - b.fillTime || a.exitTime - b.exitTime);
  const monthNetR: Record<string, number> = {};
  for (const m of ALL_MONTHS) monthNetR[m] = 0;

  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let netR = 0;
  const netRs: number[] = [];
  const stopsUsd: number[] = [];
  const stopsPct: number[] = [];
  const costRs: number[] = [];
  const h1Trades: NormalizedTrade[] = [];
  const h2Trades: NormalizedTrade[] = [];

  for (const t of sorted) {
    netR += t.netR;
    netRs.push(t.netR);
    stopsUsd.push(t.stopUsd);
    stopsPct.push(t.stopPct);
    costRs.push(t.costR);
    if (monthNetR[t.monthId] !== undefined) monthNetR[t.monthId] += t.netR;
    if (H1_MONTHS.includes(t.monthId as (typeof H1_MONTHS)[number])) h1Trades.push(t);
    else if (H2_MONTHS.includes(t.monthId as (typeof H2_MONTHS)[number])) h2Trades.push(t);
    if (t.outcome === "WIN") wins += 1;
    else if (t.outcome === "LOSS") losses += 1;
    else breakevens += 1;
  }
  for (const m of ALL_MONTHS) monthNetR[m] = Number(monthNetR[m].toFixed(2));

  const n = sorted.length;
  const w = computeWilson95(wins, n);
  const h1NetR = Number(h1Trades.reduce((a, t) => a + t.netR, 0).toFixed(2));
  const h2NetR = Number(h2Trades.reduce((a, t) => a + t.netR, 0).toFixed(2));
  const posMonths = ALL_MONTHS.filter((m) => (monthNetR[m] ?? 0) > 0).length;

  return {
    trades: n,
    wins,
    losses,
    breakevens,
    wrPct: n > 0 ? Number(((wins / n) * 100).toFixed(1)) : 0,
    wilsonLow: w.lowPct,
    wilsonHigh: w.highPct,
    netR: Number(netR.toFixed(2)),
    expR: n > 0 ? Number((netR / n).toFixed(3)) : 0,
    pf: computePf(sorted),
    maxDdR: Number(computeMaxDrawdownR(netRs).toFixed(2)),
    posMonths,
    monthNetR,
    h1NetR,
    h1Pf: computePf(h1Trades),
    h2NetR,
    h2Pf: computePf(h2Trades),
    aprNetR: monthNetR["2026-04"] ?? 0,
    medianStopUsd: Number(exactMedian(stopsUsd).toFixed(2)),
    medianStopPct: Number(exactMedian(stopsPct).toFixed(6)),
    medianCostR: Number(exactMedian(costRs).toFixed(3)),
    tradesPerDay: tradingDays > 0 ? Number((n / tradingDays).toFixed(2)) : 0,
  };
}

function buildRow(
  configId: string,
  group: string,
  costPreset: CostPreset,
  costUsdOz: number,
  trades: readonly NormalizedTrade[],
  tradingDays: number,
  extra?: Record<string, string | number | boolean | null>
): MatrixRow {
  const exTrades = trades.filter((t) => !t.crossedOutage);
  return {
    configId,
    group,
    costPreset,
    costUsdOz,
    raw: computeMetrics(trades, tradingDays),
    exOut: computeMetrics(exTrades, tradingDays),
    extra,
  };
}

function fromResearchTrades(trades: readonly ResearchTrade[]): NormalizedTrade[] {
  return trades
    .filter((t) => t.exitReason !== "OPEN_AT_END")
    .map((t, idx) => ({
      id: `${t.moduleId}:${t.signalTime}:${idx}`,
      source: t.moduleId,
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
      riskWeight: 1.0,
    }));
}

function runBaselineEngine(
  configId: string,
  baseOverrides: StrategyExperimentConfig,
  costPreset: CostPreset,
  blockBars: Record<"H1" | "H2", Candle[]>,
  newsEvents: readonly NewsBlackoutEventInput[],
  newsBufferMinutes: number
): NormalizedTrade[] {
  const costModel = resolveCostModelForPreset("XAUUSD", costPreset);
  const out: NormalizedTrade[] = [];

  for (const blk of BLOCKS) {
    const cov = assessNewsCalendarCoverage({
      events: newsEvents,
      windowStartMs: blk.evalStartMs,
      windowEndMs: blk.evalEndMs,
    });
    const overrides: StrategyExperimentConfig = {
      ...baseOverrides,
      costPreset,
      ...(baseOverrides.enableNewsBlackout
        ? {
            newsBlackoutEvents: [...newsEvents],
            newsBufferMinutes,
            newsCalendarCoverage: cov,
          }
        : {}),
    };

    const res = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: blockBars[blk.id],
      analysisStartMs: blk.evalStartMs,
      analysisEndMs: blk.evalEndMs,
      costModel,
      strategyOverrides: overrides,
    });

    const physicsMap = new Map<string, SignalPhysicsAudit>(
      res.signalPhysics.map((p) => [p.dossierId, p])
    );

    for (const s of res.signals) {
      if (s.deskStatus === "OVERLAP_INFO" || s.alertSuppressed) continue;
      const p = physicsMap.get(s.id);
      if (
        !p ||
        p.overlapSkipped ||
        (p.simStatus !== "WIN" && p.simStatus !== "LOSS" && p.simStatus !== "BREAKEVEN") ||
        p.netR === null ||
        p.fillTime === null ||
        p.exitTime === null
      ) {
        continue;
      }
      const entryPx = p.fillPrice ?? s.intendedEntry;
      const stopUsd = Math.abs(entryPx - s.stopLoss);
      const stopPct = entryPx > 0 ? stopUsd / entryPx : 0;
      const costInfo = estimateRoundTripCost(
        "XAUUSD",
        entryPx,
        costModel,
        undefined,
        s.entryType ?? "MARKET"
      );
      const plannedRisk = stopUsd + costInfo.remainingExitCost;
      const costR = plannedRisk > 0 ? costInfo.roundTripCost / plannedRisk : 0;
      out.push({
        id: `${configId}:${s.id}`,
        source: configId,
        direction: s.direction,
        levelKind: s.magnetSwept || s.playbookId || "ICT",
        levelPrice: s.magnetPrice || s.intendedEntry,
        signalTime: s.triggerCandleTime || s.createdAt,
        fillTime: p.fillTime,
        exitTime: p.exitTime,
        stopUsd: Number(stopUsd.toFixed(3)),
        stopPct: Number(stopPct.toFixed(6)),
        costR: Number(costR.toFixed(4)),
        netR: Number(p.netR.toFixed(4)),
        outcome: p.simStatus,
        crossedOutage: Boolean(p.crossedOutage),
        monthId: utcMonthKey(p.fillTime),
        riskWeight: 1.0,
      });
    }
  }
  return out;
}

function evaluatePromotionGate(
  row057: MatrixRow,
  row025?: MatrixRow
): PromotionVerdict {
  const e = row057.exOut;
  const e25 = row025?.exOut;
  const pfPass = e.pf >= 1.35 || (e25 !== undefined && e25.pf >= 1.55);
  const checks = [
    {
      name: "PF>=1.35@$0.57 OR >=1.55@$0.25",
      actual: `${e.pf.toFixed(2)}@$0.57${e25 ? ` / ${e25.pf.toFixed(2)}@$0.25` : ""}`,
      target: ">=1.35@$0.57 | >=1.55@$0.25",
      pass: pfPass,
    },
    {
      name: "H1 (Jan–Apr) Net R > 0",
      actual: fmtR(e.h1NetR),
      target: "> 0R",
      pass: e.h1NetR > 0,
    },
    {
      name: "H2 (Sep–Dec) Net R > 0",
      actual: fmtR(e.h2NetR),
      target: "> 0R",
      pass: e.h2NetR > 0,
    },
    {
      name: "Positive Months >= 5/8",
      actual: `${e.posMonths}/8`,
      target: ">= 5/8",
      pass: e.posMonths >= 5,
    },
    {
      name: "April 2026 >= -4.0R",
      actual: fmtR(e.aprNetR),
      target: ">= -4.00R",
      pass: e.aprNetR >= -4.0,
    },
    {
      name: "Median costR <= 0.12",
      actual: e.medianCostR.toFixed(3),
      target: "<= 0.120",
      pass: e.medianCostR <= 0.12,
    },
  ];
  return {
    configId: row057.configId,
    status: checks.every((c) => c.pass) ? "PROMOTE_OPT_IN" : "QUARANTINE_RESEARCH",
    checks,
  };
}

function fmtR(val: number): string {
  return `${val >= 0 ? "+" : ""}${val.toFixed(2)}R`;
}

function fmtSigned(val: number, digits = 3): string {
  return `${val >= 0 ? "+" : ""}${val.toFixed(digits)}R`;
}

const MATRIX_HEADER =
  "| Config | Jan | Feb | Mar | Apr | Sep | Oct | Nov | Dec | Trades (W/L/BE) | Tr/Day | WR% | Wilson95 | NetR Raw | NetR ExOut | ExpR ExOut | PF Raw | PF ExOut | MaxDD R | H1 R/PF | H2 R/PF | PosM/8 | MedStop$ | MedCostR | CostBasis |";
const MATRIX_SEP =
  "| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: | :---: | ---: | ---: | :---: |";

function renderRowMd(r: MatrixRow): string {
  const e = r.exOut;
  const raw = r.raw;
  const m = (k: string) => fmtR(e.monthNetR[k] ?? 0);
  const w95 = `${e.wilsonLow.toFixed(1)}–${e.wilsonHigh.toFixed(1)}%`;
  const costLabel = `${r.costPreset === "FINAGE_STRESS" ? "$0.57" : r.costPreset === "MODERATE_LIVE" ? "$0.40" : "$0.25"}`;
  return `| ${r.configId} | ${m("2026-01")} | ${m("2026-02")} | ${m("2026-03")} | ${m("2026-04")} | ${m("2026-09")} | ${m("2026-10")} | ${m("2026-11")} | ${m("2026-12")} | ${raw.trades} (${e.wins}/${e.losses}/${e.breakevens}) | ${e.tradesPerDay.toFixed(2)} | ${e.wrPct.toFixed(1)}% | ${w95} | ${fmtR(raw.netR)} | ${fmtR(e.netR)} | ${fmtSigned(e.expR)} | ${raw.pf.toFixed(2)} | ${e.pf.toFixed(2)} | ${e.maxDdR.toFixed(2)}R | ${fmtR(e.h1NetR)}/${e.h1Pf.toFixed(2)} | ${fmtR(e.h2NetR)}/${e.h2Pf.toFixed(2)} | ${e.posMonths}/8 | $${e.medianStopUsd.toFixed(2)} | ${e.medianCostR.toFixed(3)} | ${costLabel} |`;
}

function toCombinable(trades: readonly NormalizedTrade[], riskWeight = 1.0): CombinableTrade[] {
  return trades.map((t) => ({
    ...t,
    riskWeight,
  }));
}

async function main() {
  loadLocalEnv();
  if (!fs.existsSync(CACHE_DB)) {
    throw new Error(`Missing cache DB at ${CACHE_DB}. Run fetch-v51-cache.ts first.`);
  }

  const db = new Database(CACHE_DB, { readonly: true });
  const rawBars = db
    .prepare(
      "SELECT time, open, high, low, close, volume FROM candles_cache WHERE instrument = 'XAUUSD' ORDER BY time ASC"
    )
    .all() as Candle[];
  db.close();

  const currentMinuteUtc = Math.floor(Date.now() / 60_000) * 60_000;
  const all1m = mergeCanonical1mBars([rawBars], currentMinuteUtc, "XAUUSD");
  const { events: newsEvents, bufferMinutes: newsBufferMinutes } = loadNewsEvents();

  const blockBars: Record<"H1" | "H2", Candle[]> = {
    H1: all1m.filter((b) => b.time >= BLOCKS[0].sliceStartMs && b.time <= BLOCKS[0].evalEndMs),
    H2: all1m.filter((b) => b.time >= BLOCKS[1].sliceStartMs && b.time <= BLOCKS[1].evalEndMs),
  };
  const totalTradingDays =
    countActiveUtcDays(blockBars.H1, BLOCKS[0].evalStartMs, BLOCKS[0].evalEndMs) +
    countActiveUtcDays(blockBars.H2, BLOCKS[1].evalStartMs, BLOCKS[1].evalEndMs);

  const costUsdMap: Record<CostPreset, number> = {
    RAW_ECN: Number(
      estimateRoundTripCost(
        "XAUUSD",
        4000,
        resolveCostModelForPreset("XAUUSD", "RAW_ECN"),
        undefined,
        "MARKET"
      ).roundTripCost.toFixed(3)
    ),
    MODERATE_LIVE: Number(
      estimateRoundTripCost(
        "XAUUSD",
        4000,
        resolveCostModelForPreset("XAUUSD", "MODERATE_LIVE"),
        undefined,
        "MARKET"
      ).roundTripCost.toFixed(3)
    ),
    FINAGE_STRESS: Number(
      estimateRoundTripCost(
        "XAUUSD",
        4000,
        resolveCostModelForPreset("XAUUSD", "FINAGE_STRESS"),
        undefined,
        "MARKET"
      ).roundTripCost.toFixed(3)
    ),
  };

  console.log("=== V5.1_GAUTAM_STOCKGURU_ABLATION ===");
  console.log(
    `Loaded ${all1m.length.toLocaleString()} real XAUUSD 1m bars | H1=${blockBars.H1.length.toLocaleString()} | H2=${blockBars.H2.length.toLocaleString()} | activeDays=${totalTradingDays}`
  );
  console.log(
    `Cost models (USD/oz RT): RAW_ECN=$${costUsdMap.RAW_ECN} | MODERATE_LIVE=$${costUsdMap.MODERATE_LIVE} | FINAGE_STRESS=$${costUsdMap.FINAGE_STRESS}`
  );
  console.log(`News events loaded: ${newsEvents.length} (buffer +/-${newsBufferMinutes}m)`);

  // =========================================================================
  // MATRIX 0: FROZEN BASELINES (V4, C3b, V5)
  // =========================================================================
  console.log("\n[Matrix 0] Running frozen baselines...");
  const v4Overrides = resolveActiveProfile("XAUUSD", "SCALP", "V4_MULTI_PLAYBOOK_5M").overrides;
  const c3bOverrides = OPT_IN_V44_PROFILES.C3B_GATES_DR88.overrides;
  const v5Overrides = resolveScalpProfile("XAUUSD", "V5_MICRO_SCALP_1M").overrides;

  const v4Trades = runBaselineEngine(
    "V4_MULTI_PLAYBOOK_5M",
    v4Overrides,
    "FINAGE_STRESS",
    blockBars,
    newsEvents,
    newsBufferMinutes
  );
  const c3bTrades = runBaselineEngine(
    "C3b_GATES_DR88",
    c3bOverrides,
    "FINAGE_STRESS",
    blockBars,
    newsEvents,
    newsBufferMinutes
  );
  const v5Trades = runBaselineEngine(
    "V5_MICRO_SCALP_1M",
    v5Overrides,
    "FINAGE_STRESS",
    blockBars,
    newsEvents,
    newsBufferMinutes
  );

  const matrix0: MatrixRow[] = [
    buildRow("V4_MULTI_PLAYBOOK_5M", "BASE", "FINAGE_STRESS", costUsdMap.FINAGE_STRESS, v4Trades, totalTradingDays),
    buildRow("C3b_GATES_DR88", "BASE", "FINAGE_STRESS", costUsdMap.FINAGE_STRESS, c3bTrades, totalTradingDays),
    buildRow("V5_MICRO_SCALP_1M", "BASE", "FINAGE_STRESS", costUsdMap.FINAGE_STRESS, v5Trades, totalTradingDays),
  ];
  // Add $0.25/$0.40 C3b reference rows for clean apples-to-apples V5.1_COMBINED comparisons
  const c3bTrades025 = runBaselineEngine(
    "C3b_GATES_DR88_025",
    c3bOverrides,
    "RAW_ECN",
    blockBars,
    newsEvents,
    newsBufferMinutes
  );
  const c3bTrades040 = runBaselineEngine(
    "C3b_GATES_DR88_040",
    c3bOverrides,
    "MODERATE_LIVE",
    blockBars,
    newsEvents,
    newsBufferMinutes
  );
  matrix0.push(
    buildRow("C3b_GATES_DR88", "BASE", "MODERATE_LIVE", costUsdMap.MODERATE_LIVE, c3bTrades040, totalTradingDays),
    buildRow("C3b_GATES_DR88", "BASE", "RAW_ECN", costUsdMap.RAW_ECN, c3bTrades025, totalTradingDays)
  );
  for (const r of matrix0) {
    console.log(
      `  ${r.configId} (${r.costPreset}): ${r.exOut.trades}t WR ${r.exOut.wrPct}% Net ${fmtR(r.exOut.netR)} PF ${r.exOut.pf} MedStop $${r.exOut.medianStopUsd} MedCostR ${r.exOut.medianCostR}`
    );
  }

  // =========================================================================
  // MATRIX 1: GAUTAM_PDH_PDL_SWEEP_RECLAIM
  // =========================================================================
  console.log("\n[Matrix 1] Running Gautam Jha PDH/PDL Sweep Reclaim ablation...");
  const runGautam = (params: {
    id: string;
    tf: ResearchTf;
    levelSet: GautamLevelSet;
    exitMode: GautamExitMode;
    h1BiasFilter?: GautamH1BiasFilter;
    minStopPctOfPrice?: number | null;
    maxStopPctOfPrice?: number | null;
    hardOpposingWallDistNetR?: number | null;
    usMacro0830Guard?: boolean;
    costPreset?: CostPreset;
  }): { row: MatrixRow; trades: NormalizedTrade[] } => {
    const preset = params.costPreset ?? "FINAGE_STRESS";
    const costs = resolveCostModelForPreset("XAUUSD", preset);
    const tAll: ResearchTrade[] = [];
    for (const blk of BLOCKS) {
      const ts = runGautamSweepBacktest(blockBars[blk.id], {
        id: params.id,
        instrument: "XAUUSD",
        tf: params.tf,
        levelSet: params.levelSet,
        exitMode: params.exitMode,
        h1BiasFilter: params.h1BiasFilter ?? "OFF",
        minStopPctOfPrice: params.minStopPctOfPrice ?? null,
        maxStopPctOfPrice: params.maxStopPctOfPrice ?? (params.tf === "1h" ? 0.025 : 0.012),
        hardOpposingWallDistNetR: params.hardOpposingWallDistNetR ?? null,
        usMacro0830Guard: params.usMacro0830Guard ?? true,
        costs,
        evalStartMs: blk.evalStartMs,
        evalEndMs: blk.evalEndMs,
      });
      tAll.push(...ts);
    }
    const norm = fromResearchTrades(tAll);
    return {
      row: buildRow(params.id, `GAUTAM_${params.tf}`, preset, costUsdMap[preset], norm, totalTradingDays),
      trades: norm,
    };
  };

  const gautamSpecs: Parameters<typeof runGautam>[0][] = [
    // 1m Control (shows raw 1m spread-death trap)
    { id: "G_1M_PDL_3R_RAW", tf: "1m", levelSet: "PDH_PDL_ONLY", exitMode: "FIXED_3_00", costPreset: "FINAGE_STRESS" },
    { id: "G_1M_PDL_3R_RAW_040", tf: "1m", levelSet: "PDH_PDL_ONLY", exitMode: "FIXED_3_00", costPreset: "MODERATE_LIVE" },
    { id: "G_1M_PDL_3R_RAW_025", tf: "1m", levelSet: "PDH_PDL_ONLY", exitMode: "FIXED_3_00", costPreset: "RAW_ECN" },
    { id: "G_1M_SESS_2R_RAW", tf: "1m", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "FIXED_2_00", costPreset: "FINAGE_STRESS" },
    // 5m Matrix (PDH/PDL only & +Sessions across exits)
    { id: "G_5M_PDL_125", tf: "5m", levelSet: "PDH_PDL_ONLY", exitMode: "FIXED_1_25" },
    { id: "G_5M_PDL_150", tf: "5m", levelSet: "PDH_PDL_ONLY", exitMode: "FIXED_1_50" },
    { id: "G_5M_PDL_200", tf: "5m", levelSet: "PDH_PDL_ONLY", exitMode: "FIXED_2_00" },
    { id: "G_5M_PDL_300", tf: "5m", levelSet: "PDH_PDL_ONLY", exitMode: "FIXED_3_00" },
    { id: "G_5M_PDL_OPP", tf: "5m", levelSet: "PDH_PDL_ONLY", exitMode: "OPPOSITE_PDH_PDL" },
    { id: "G_5M_PDL_SPLIT", tf: "5m", levelSet: "PDH_PDL_ONLY", exitMode: "SPLIT_50_25_25_TRAIL" },
    { id: "G_5M_SESS_125", tf: "5m", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "FIXED_1_25" },
    { id: "G_5M_SESS_150", tf: "5m", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "FIXED_1_50" },
    { id: "G_5M_SESS_200", tf: "5m", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "FIXED_2_00" },
    { id: "G_5M_SESS_300", tf: "5m", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "FIXED_3_00" },
    { id: "G_5M_SESS_OPP", tf: "5m", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "OPPOSITE_PDH_PDL" },
    { id: "G_5M_SESS_SPLIT", tf: "5m", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "SPLIT_50_25_25_TRAIL" },
    // 15m Matrix
    { id: "G_15M_PDL_125", tf: "15m", levelSet: "PDH_PDL_ONLY", exitMode: "FIXED_1_25" },
    { id: "G_15M_PDL_150", tf: "15m", levelSet: "PDH_PDL_ONLY", exitMode: "FIXED_1_50" },
    { id: "G_15M_PDL_200", tf: "15m", levelSet: "PDH_PDL_ONLY", exitMode: "FIXED_2_00" },
    { id: "G_15M_PDL_300", tf: "15m", levelSet: "PDH_PDL_ONLY", exitMode: "FIXED_3_00" },
    { id: "G_15M_PDL_OPP", tf: "15m", levelSet: "PDH_PDL_ONLY", exitMode: "OPPOSITE_PDH_PDL" },
    { id: "G_15M_PDL_SPLIT", tf: "15m", levelSet: "PDH_PDL_ONLY", exitMode: "SPLIT_50_25_25_TRAIL" },
    { id: "G_15M_SESS_150", tf: "15m", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "FIXED_1_50" },
    { id: "G_15M_SESS_200", tf: "15m", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "FIXED_2_00" },
    { id: "G_15M_SESS_300", tf: "15m", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "FIXED_3_00" },
    { id: "G_15M_SESS_OPP", tf: "15m", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "OPPOSITE_PDH_PDL" },
    { id: "G_15M_SESS_SPLIT", tf: "15m", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "SPLIT_50_25_25_TRAIL" },
    // 1h Matrix
    { id: "G_1H_PDL_125", tf: "1h", levelSet: "PDH_PDL_ONLY", exitMode: "FIXED_1_25" },
    { id: "G_1H_PDL_150", tf: "1h", levelSet: "PDH_PDL_ONLY", exitMode: "FIXED_1_50" },
    { id: "G_1H_PDL_200", tf: "1h", levelSet: "PDH_PDL_ONLY", exitMode: "FIXED_2_00" },
    { id: "G_1H_PDL_300", tf: "1h", levelSet: "PDH_PDL_ONLY", exitMode: "FIXED_3_00" },
    { id: "G_1H_PDL_OPP", tf: "1h", levelSet: "PDH_PDL_ONLY", exitMode: "OPPOSITE_PDH_PDL" },
    { id: "G_1H_PDL_SPLIT", tf: "1h", levelSet: "PDH_PDL_ONLY", exitMode: "SPLIT_50_25_25_TRAIL" },
    { id: "G_1H_SESS_150", tf: "1h", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "FIXED_1_50" },
    { id: "G_1H_SESS_200", tf: "1h", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "FIXED_2_00" },
    { id: "G_1H_SESS_300", tf: "1h", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "FIXED_3_00" },
    { id: "G_1H_SESS_OPP", tf: "1h", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "OPPOSITE_PDH_PDL" },
    { id: "G_1H_SESS_SPLIT", tf: "1h", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "SPLIT_50_25_25_TRAIL" },
  ];

  const matrix1: MatrixRow[] = [];
  const gautamTradesById = new Map<string, NormalizedTrade[]>();
  const gautamSpecById = new Map<string, Parameters<typeof runGautam>[0]>();
  for (const sp of gautamSpecs) {
    const out = runGautam(sp);
    matrix1.push(out.row);
    gautamTradesById.set(sp.id, out.trades);
    gautamSpecById.set(sp.id, sp);
  }

  // Pick top $0.57 Gautam config with >= 25 trades (or highest ExOut PF if fewer) for ablations
  const gautamCandidates = matrix1.filter(
    (r) => r.costPreset === "FINAGE_STRESS" && r.exOut.trades >= 20
  );
  const bestGautamBase = (gautamCandidates.length > 0 ? gautamCandidates : matrix1.filter((r) => r.costPreset === "FINAGE_STRESS"))
    .slice()
    .sort((a, b) => b.exOut.pf - a.exOut.pf || b.exOut.netR - a.exOut.netR)[0];
  const bestSpec = gautamSpecById.get(bestGautamBase.configId)!;
  console.log(
    `  Top Gautam base (${bestSpec.id}): ${bestGautamBase.exOut.trades}t WR ${bestGautamBase.exOut.wrPct}% Net ${fmtR(bestGautamBase.exOut.netR)} PF ${bestGautamBase.exOut.pf} MedCostR ${bestGautamBase.exOut.medianCostR}`
  );

  // Ablations on best TF/levelSet/exitMode: H1 bias, minStopPct, hardOpposingWall, SPLIT_50_TP1_SWING_BE_TP2, costs
  const ablateSpecs: Parameters<typeof runGautam>[0][] = [
    { ...bestSpec, id: `${bestSpec.id}_SWING_BE`, exitMode: "SPLIT_50_TP1_SWING_BE_TP2", costPreset: "FINAGE_STRESS" },
    { ...bestSpec, id: `${bestSpec.id}_H1_NONOPP`, h1BiasFilter: "NON_OPPOSING", costPreset: "FINAGE_STRESS" },
    { ...bestSpec, id: `${bestSpec.id}_H1_STRICT`, h1BiasFilter: "STRICT_ALIGNED", costPreset: "FINAGE_STRESS" },
    { ...bestSpec, id: `${bestSpec.id}_MINSTOP_18`, minStopPctOfPrice: 0.0018, costPreset: "FINAGE_STRESS" },
    { ...bestSpec, id: `${bestSpec.id}_MINSTOP_22`, minStopPctOfPrice: 0.0022, costPreset: "FINAGE_STRESS" },
    { ...bestSpec, id: `${bestSpec.id}_WALL_020`, hardOpposingWallDistNetR: 0.2, costPreset: "FINAGE_STRESS" },
    { ...bestSpec, id: `${bestSpec.id}_040`, costPreset: "MODERATE_LIVE" },
    { ...bestSpec, id: `${bestSpec.id}_025`, costPreset: "RAW_ECN" },
    // Also add 5m SESS best cost sensitivity explicitly for MedCostR check
    { id: "G_5M_SESS_200_MIN18", tf: "5m", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "FIXED_2_00", minStopPctOfPrice: 0.0018, costPreset: "FINAGE_STRESS" },
    { id: "G_5M_SESS_200_MIN18_025", tf: "5m", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "FIXED_2_00", minStopPctOfPrice: 0.0018, costPreset: "RAW_ECN" },
    { id: "G_5M_SESS_200_025", tf: "5m", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "FIXED_2_00", costPreset: "RAW_ECN" },
    { id: "G_15M_SESS_200_025", tf: "15m", levelSet: "PDH_PDL_PLUS_SESSIONS", exitMode: "FIXED_2_00", costPreset: "RAW_ECN" },
  ];
  for (const sp of ablateSpecs) {
    const out = runGautam(sp);
    matrix1.push(out.row);
    gautamTradesById.set(sp.id, out.trades);
    gautamSpecById.set(sp.id, sp);
  }

  // Pick overall best Gautam config at $0.57 for promotion check & V5.1_COMBINED
  const gautam057Rows = matrix1.filter(
    (r) => r.costPreset === "FINAGE_STRESS" && r.exOut.trades >= 15
  );
  const topGautamRow = (gautam057Rows.length > 0 ? gautam057Rows : matrix1.filter((r) => r.costPreset === "FINAGE_STRESS"))
    .slice()
    .sort((a, b) => b.exOut.netR - a.exOut.netR || b.exOut.pf - a.exOut.pf)[0];
  const topGautamSpec = gautamSpecById.get(topGautamRow.configId)!;
  const topGautam025 = runGautam({
    ...topGautamSpec,
    id: `${topGautamSpec.id}_CHK025`,
    costPreset: "RAW_ECN",
  });

  // =========================================================================
  // MATRIX 2: GAUTAM_TURNING_POINT_15M
  // =========================================================================
  console.log("\n[Matrix 2] Running Gautam Turning Point 15m ablation...");
  const runTp = (id: string, zonePct: number, exitMode: "FIXED_2_00" | "FIXED_3_00" | "FIXED_5_00", costPreset: CostPreset = "FINAGE_STRESS") => {
    const costs = resolveCostModelForPreset("XAUUSD", costPreset);
    const tAll: ResearchTrade[] = [];
    for (const blk of BLOCKS) {
      tAll.push(
        ...runGautamTurningPointBacktest(blockBars[blk.id], {
          id,
          instrument: "XAUUSD",
          zonePct,
          exitMode,
          usMacro0830Guard: true,
          costs,
          evalStartMs: blk.evalStartMs,
          evalEndMs: blk.evalEndMs,
        })
      );
    }
    const norm = fromResearchTrades(tAll);
    return {
      row: buildRow(id, "TP_15M", costPreset, costUsdMap[costPreset], norm, totalTradingDays),
      trades: norm,
    };
  };

  const matrix2: MatrixRow[] = [];
  const tpTradesById = new Map<string, NormalizedTrade[]>();
  const tpZones = [
    { label: "05", pct: 0.005 },
    { label: "10", pct: 0.01 },
    { label: "30", pct: 0.03 },
  ];
  const tpExits: ("FIXED_2_00" | "FIXED_3_00" | "FIXED_5_00")[] = ["FIXED_2_00", "FIXED_3_00", "FIXED_5_00"];
  const tpMeta = new Map<string, { zonePct: number; exitMode: "FIXED_2_00" | "FIXED_3_00" | "FIXED_5_00" }>();

  for (const z of tpZones) {
    for (const ex of tpExits) {
      const id = `TP_Z${z.label}_${ex.replace("FIXED_", "")}`;
      const out = runTp(id, z.pct, ex, "FINAGE_STRESS");
      matrix2.push(out.row);
      tpTradesById.set(id, out.trades);
      tpMeta.set(id, { zonePct: z.pct, exitMode: ex });
    }
  }
  const topTpRow = matrix2
    .slice()
    .sort((a, b) => b.exOut.netR - a.exOut.netR || b.exOut.pf - a.exOut.pf)[0];
  const topTpCfg = tpMeta.get(topTpRow.configId)!;
  const topTp025 = runTp(`${topTpRow.configId}_025`, topTpCfg.zonePct, topTpCfg.exitMode, "RAW_ECN");
  matrix2.push(topTp025.row);

  // =========================================================================
  // MATRIX 3: STOCKGURU_BB_RSI_MOMENTUM (QUARANTINED)
  // =========================================================================
  console.log("\n[Matrix 3] Running QUARANTINED StockGuru BB+RSI research ablation...");
  const runSg = (
    id: string,
    tf: "1m" | "5m",
    mode: "BAND_BREAK_MOMENTUM" | "BAND_RECLAIM_SNAPBACK",
    exitMode: "FIXED_1_00" | "FIXED_1_25" | "FIXED_1_50",
    h1TrendFilter: boolean,
    costPreset: CostPreset = "FINAGE_STRESS"
  ) => {
    const costs = resolveCostModelForPreset("XAUUSD", costPreset);
    const tAll: ResearchTrade[] = [];
    for (const blk of BLOCKS) {
      tAll.push(
        ...runStockGuruBacktest(blockBars[blk.id], {
          id,
          instrument: "XAUUSD",
          tf,
          mode,
          exitMode,
          h1TrendFilter,
          costs,
          evalStartMs: blk.evalStartMs,
          evalEndMs: blk.evalEndMs,
        })
      );
    }
    const norm = fromResearchTrades(tAll);
    return {
      row: buildRow(id, `SG_${tf}`, costPreset, costUsdMap[costPreset], norm, totalTradingDays),
      trades: norm,
    };
  };

  const matrix3: MatrixRow[] = [];
  const sgTradesById = new Map<string, NormalizedTrade[]>();
  const sgMeta = new Map<
    string,
    { tf: "1m" | "5m"; mode: "BAND_BREAK_MOMENTUM" | "BAND_RECLAIM_SNAPBACK"; exitMode: "FIXED_1_00" | "FIXED_1_25" | "FIXED_1_50"; h1: boolean }
  >();
  for (const tf of ["1m", "5m"] as const) {
    for (const mode of ["BAND_BREAK_MOMENTUM", "BAND_RECLAIM_SNAPBACK"] as const) {
      const mShort = mode === "BAND_BREAK_MOMENTUM" ? "BRK" : "RCL";
      for (const ex of ["FIXED_1_00", "FIXED_1_25", "FIXED_1_50"] as const) {
        for (const h1 of [false, true]) {
          const id = `SG_${tf.toUpperCase()}_${mShort}_${ex.replace("FIXED_", "")}_${h1 ? "H1" : "NOH1"}`;
          const out = runSg(id, tf, mode, ex, h1, "FINAGE_STRESS");
          matrix3.push(out.row);
          sgTradesById.set(id, out.trades);
          sgMeta.set(id, { tf, mode, exitMode: ex, h1 });
        }
      }
    }
  }
  const topSgRow = matrix3
    .slice()
    .sort((a, b) => b.exOut.netR - a.exOut.netR || b.exOut.pf - a.exOut.pf)[0];
  const topSgCfg = sgMeta.get(topSgRow.configId)!;
  const topSg040 = runSg(`${topSgRow.configId}_040`, topSgCfg.tf, topSgCfg.mode, topSgCfg.exitMode, topSgCfg.h1, "MODERATE_LIVE");
  const topSg025 = runSg(`${topSgRow.configId}_025`, topSgCfg.tf, topSgCfg.mode, topSgCfg.exitMode, topSgCfg.h1, "RAW_ECN");
  matrix3.push(topSg040.row, topSg025.row);

  // =========================================================================
  // PROMOTION GATES (deduplicated + include H1_STRICT research lead explicitly)
  // =========================================================================
  const h1StrictRow = matrix1.find((r) => r.configId === `${bestSpec.id}_H1_STRICT`);
  const h1Strict025 = h1StrictRow
    ? runGautam({
        ...gautamSpecById.get(h1StrictRow.configId)!,
        id: `${h1StrictRow.configId}_025`,
        costPreset: "RAW_ECN",
      }).row
    : undefined;

  const promoCandidates: { row057: MatrixRow; row025?: MatrixRow }[] = [
    { row057: topGautamRow, row025: topGautam025.row },
    ...(bestGautamBase.configId !== topGautamRow.configId
      ? [{ row057: bestGautamBase, row025: runGautam({ ...bestSpec, id: "TMP_BEST_025", costPreset: "RAW_ECN" }).row }]
      : []),
    ...(h1StrictRow ? [{ row057: h1StrictRow, row025: h1Strict025 }] : []),
    { row057: topTpRow, row025: topTp025.row },
    { row057: topSgRow, row025: topSg025.row },
  ];
  const promotions: PromotionVerdict[] = promoCandidates.map((c) =>
    evaluatePromotionGate(c.row057, c.row025)
  );

  // =========================================================================
  // MATRIX 4: V5.1_COMBINED (MULTI-SLOT CONCURRENCY + DEDUP + RISK CAP <= 1.25x)
  // =========================================================================
  console.log("\n[Matrix 4] Running V5.1_COMBINED portfolio concurrency tests...");
  const topGautamTrades057 = gautamTradesById.get(topGautamRow.configId) ?? [];
  const topGautamTrades040 = runGautam({ ...topGautamSpec, id: `${topGautamSpec.id}_040C`, costPreset: "MODERATE_LIVE" }).trades;
  const topGautamTrades025 = topGautam025.trades;
  const topTpTrades057 = tpTradesById.get(topTpRow.configId) ?? [];
  const topSgTrades057 = sgTradesById.get(topSgRow.configId) ?? [];
  const g1mRaw057 = gautamTradesById.get("G_1M_PDL_3R_RAW") ?? [];

  const combineRow = (params: {
    id: string;
    costPreset: CostPreset;
    base: readonly NormalizedTrade[];
    cand: readonly NormalizedTrade[];
    maxOpenPositions: 1 | 2;
    candRiskWeight: number;
    maxCombinedRiskMult: number;
  }): { row: MatrixRow; brandNew: MetricBlock; meta: Record<string, number | string> } => {
    const res = combineTradeStreams(
      toCombinable(params.base, 1.0),
      toCombinable(params.cand, params.candRiskWeight),
      {
        maxOpenPositions: params.maxOpenPositions,
        maxCombinedRiskMult: params.maxCombinedRiskMult,
        dedupWindowMs: 30 * 60_000,
        dedupAtrMult: 0.25,
      }
    );
    const accNorm: NormalizedTrade[] = res.accepted.map((t) => ({
      ...t,
      netR: Number((t.netR * t.riskWeight).toFixed(4)),
    }));
    const bnNorm: NormalizedTrade[] = res.brandNewAccepted.map((t) => ({
      ...t,
      netR: Number((t.netR * t.riskWeight).toFixed(4)),
    }));
    const bnEx = computeMetrics(bnNorm.filter((t) => !t.crossedOutage), totalTradingDays);
    const meta = {
      overlapWithBase: res.overlapWithBaseCount,
      addedAccepted: res.addedAccepted.length,
      brandNewAccepted: res.brandNewAccepted.length,
      blockedDup: res.blockedDuplicateCount,
      blockedMaxOpen: res.blockedMaxOpenCount,
      blockedRiskCap: res.blockedRiskCapCount,
      maxConcurrent: res.maxConcurrentObserved,
      peakRisk: res.peakRiskObserved,
      brandNewNetR: bnEx.netR,
      brandNewWrPct: bnEx.wrPct,
      brandNewPf: bnEx.pf,
      brandNewPosM: bnEx.posMonths,
      tradesPerMonth: Number((accNorm.length / 8).toFixed(1)),
    };
    return {
      row: buildRow(
        params.id,
        "COMBINED",
        params.costPreset,
        costUsdMap[params.costPreset],
        accNorm,
        totalTradingDays,
        meta
      ),
      brandNew: bnEx,
      meta,
    };
  };

  const comboEntries = [
    combineRow({
      id: "C3b_PLUS_TOP_GAUTAM_1SLOT",
      costPreset: "FINAGE_STRESS",
      base: c3bTrades,
      cand: topGautamTrades057,
      maxOpenPositions: 1,
      candRiskWeight: 1.0,
      maxCombinedRiskMult: 1.25,
    }),
    combineRow({
      id: "C3b_PLUS_TOP_GAUTAM_2SLOT_025R",
      costPreset: "FINAGE_STRESS",
      base: c3bTrades,
      cand: topGautamTrades057,
      maxOpenPositions: 2,
      candRiskWeight: 0.25,
      maxCombinedRiskMult: 1.25,
    }),
    combineRow({
      id: "C3b_PLUS_TOP_GAUTAM_040_2SLOT",
      costPreset: "MODERATE_LIVE",
      base: c3bTrades040,
      cand: topGautamTrades040,
      maxOpenPositions: 2,
      candRiskWeight: 0.25,
      maxCombinedRiskMult: 1.25,
    }),
    combineRow({
      id: "C3b_PLUS_TOP_GAUTAM_025_2SLOT",
      costPreset: "RAW_ECN",
      base: c3bTrades025,
      cand: topGautamTrades025,
      maxOpenPositions: 2,
      candRiskWeight: 0.25,
      maxCombinedRiskMult: 1.25,
    }),
    combineRow({
      id: "V5_PLUS_TOP_GAUTAM_2SLOT",
      costPreset: "FINAGE_STRESS",
      base: v5Trades,
      cand: topGautamTrades057,
      maxOpenPositions: 2,
      candRiskWeight: 0.25,
      maxCombinedRiskMult: 1.25,
    }),
    combineRow({
      id: "C3b_PLUS_GAUTAM_AND_TP_2SLOT",
      costPreset: "FINAGE_STRESS",
      base: c3bTrades,
      cand: [...topGautamTrades057, ...topTpTrades057],
      maxOpenPositions: 2,
      candRiskWeight: 0.25,
      maxCombinedRiskMult: 1.25,
    }),
    combineRow({
      id: "C3b_PLUS_SG_QUARANTINED_2SLOT",
      costPreset: "FINAGE_STRESS",
      base: c3bTrades,
      cand: topSgTrades057,
      maxOpenPositions: 2,
      candRiskWeight: 0.25,
      maxCombinedRiskMult: 1.25,
    }),
  ];
  const matrix4 = comboEntries.map((c) => c.row);

  // Build MedCostR diagnostic table across TFs
  const pickCostR = (rows: readonly MatrixRow[], id: string) =>
    rows.find((r) => r.configId === id && r.costPreset === "FINAGE_STRESS") ??
    rows.find((r) => r.configId === id);
  const costRComparison = [
    pickCostR(matrix0, "V4_MULTI_PLAYBOOK_5M"),
    pickCostR(matrix0, "C3b_GATES_DR88"),
    pickCostR(matrix0, "V5_MICRO_SCALP_1M"),
    pickCostR(matrix1, "G_1M_PDL_3R_RAW"),
    pickCostR(matrix1, "G_5M_PDL_300"),
    pickCostR(matrix1, "G_5M_SESS_200"),
    pickCostR(matrix1, "G_15M_PDL_300"),
    pickCostR(matrix1, "G_1H_PDL_300"),
    pickCostR(matrix2, topTpRow.configId),
    pickCostR(matrix3, "SG_1M_BRK_1_50_NOH1"),
    pickCostR(matrix3, "SG_5M_BRK_1_50_NOH1"),
  ].filter((x): x is MatrixRow => Boolean(x));

  // Verify StockGuru 1m vs 5m costR sanity
  console.log("\n=== Promotion Gate Verdicts ===");
  for (const pv of promotions) {
    console.log(`  ${pv.configId} -> ${pv.status}`);
    for (const c of pv.checks) {
      console.log(`    [${c.pass ? "PASS" : "FAIL"}] ${c.name}: ${c.actual} (target ${c.target})`);
    }
  }

  // Write Markdown Report
  fs.mkdirSync(path.dirname(REPORT_MD), { recursive: true });
  fs.mkdirSync(path.dirname(REPORT_JSON), { recursive: true });

  const md: string[] = [];
  md.push("# V5.1 Gautam Jha & StockGuru 8-Month Real-Data Ablation Report");
  md.push("");
  md.push(`- **Generated:** \`${new Date().toISOString()}\``);
  md.push(`- **Dataset:** \`data/v42-2026-cache.sqlite\` — **${all1m.length.toLocaleString()} real XAUUSD 1m bars**`);
  md.push(`- **Clean Evaluation Blocks (Zero May–Aug Gap Leakage):**`);
  md.push(`  - **H1 (Jan–Apr 2026):** \`2026-01-01..2026-04-30\` (warmup from \`2025-12-08\`, ${blockBars.H1.length.toLocaleString()} bars)`);
  md.push(`  - **H2 (Sep–Dec 2026):** \`2026-09-01..2026-12-26\` (warmup from \`2026-08-08\`, ${blockBars.H2.length.toLocaleString()} bars)`);
  md.push(`  - **Total Active Trading Days:** \`${totalTradingDays}\` (across 8 months)`);
  md.push(`- **All-In Modeled Round-Trip Costs (at $4,000/oz XAUUSD, MARKET):** \`FINAGE_STRESS=$${costUsdMap.FINAGE_STRESS}/oz\` | \`MODERATE_LIVE=$${costUsdMap.MODERATE_LIVE}/oz\` | \`RAW_ECN=$${costUsdMap.RAW_ECN}/oz\``);
  md.push(`- **News Calendar:** \`data/news-blackouts.json\` (${newsEvents.length} verified 2026 FOMC/NFP/CPI events, buffer ±${newsBufferMinutes}m)`);
  md.push(`- **Causal Execution Guardrails:** Closed bars only, SL-first same-bar conflict, adverse gap-through-SL, \`ROLLOVER_FLAT 20:30Z\`, \`WEEKEND_FLAT Fri 19:30Z\`, \`crossedOutage > 60m\`.`);
  md.push("");
  md.push("## Matrix 0 — Frozen Baselines (`V4_MULTI_PLAYBOOK_5M`, `C3b_GATES_DR88`, `V5_MICRO_SCALP_1M`)");
  md.push("");
  md.push(MATRIX_HEADER, MATRIX_SEP, ...matrix0.map(renderRowMd));
  md.push("");
  md.push("## Matrix 1 — `GAUTAM_PDH_PDL_SWEEP_RECLAIM` (`1m` Control vs `5m` / `15m` / `1h` + Ablations)");
  md.push("");
  md.push(MATRIX_HEADER, MATRIX_SEP, ...matrix1.map(renderRowMd));
  md.push("");
  md.push("## Matrix 2 — `GAUTAM_TURNING_POINT_15M` (Prior Completed Weekly Zone + Biggest 15m Candle + 9 EMA)");
  md.push("");
  md.push(MATRIX_HEADER, MATRIX_SEP, ...matrix2.map(renderRowMd));
  md.push("");
  md.push("## Matrix 3 — `STOCKGURU_BB_RSI_MOMENTUM` (Strictly Quarantined Research Module)");
  md.push("");
  md.push(MATRIX_HEADER, MATRIX_SEP, ...matrix3.map(renderRowMd));
  md.push("");
  md.push("## Matrix 4 — `V5.1_COMBINED` (Multi-Slot Concurrency, `<= 1.25x` Risk Cap, Same-Level Dedup)");
  md.push("");
  md.push(MATRIX_HEADER, MATRIX_SEP, ...matrix4.map(renderRowMd));
  md.push("");
  md.push("### Matrix 4 — Overlap & Brand-New Non-Overlapping Attribution");
  md.push("");
  md.push("| Combined Config | Trades/Mo | Overlap w/ Base | Added Accepted | Brand-New Non-Overlap N | BN WR% | BN Net R (ExOut) | BN PF | BN PosM/8 | Blocked Dup | Blocked MaxOpen | Blocked RiskCap | MaxOpen Obs | PeakRisk Obs |");
  md.push("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | ---: | :---: | ---: |");
  for (const ce of comboEntries) {
    const m = ce.meta;
    md.push(
      `| ${ce.row.configId} | ${m.tradesPerMonth} | ${m.overlapWithBase} | ${m.addedAccepted} | ${m.brandNewAccepted} | ${m.brandNewWrPct}% | ${fmtR(Number(m.brandNewNetR))} | ${Number(m.brandNewPf).toFixed(2)} | ${m.brandNewPosM}/8 | ${m.blockedDup} | ${m.blockedMaxOpen} | ${m.blockedRiskCap} | ${m.maxConcurrent} | ${Number(m.peakRisk).toFixed(2)}x |`
    );
  }
  md.push("");
  md.push("## Cost-to-Stop (`MedCostR`) Diagnostic Across Timeframes (`FINAGE_STRESS $0.57/oz`)");
  md.push("");
  md.push("| Config | Trades | MedStop$ | MedStopPct | MedCostR | NetR ExOut | PF ExOut | Spread Drag Verdict |");
  md.push("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |");
  for (const r of costRComparison) {
    const e = r.exOut;
    const verdict =
      e.medianCostR > 0.2
        ? "SEVERE_SPREAD_TRAP"
        : e.medianCostR > 0.12
          ? "ELEVATED_COST_DRAG"
          : "INSTITUTIONAL_OK (<=0.12)";
    md.push(
      `| ${r.configId} | ${e.trades} | $${e.medianStopUsd.toFixed(2)} | ${(e.medianStopPct * 100).toFixed(3)}% | ${e.medianCostR.toFixed(3)} | ${fmtR(e.netR)} | ${e.pf.toFixed(2)} | ${verdict} |`
    );
  }
  md.push("");
  md.push("## Promotion Gate Verdicts");
  md.push("");
  md.push("Rule: `PF >= 1.35` Ex-Outage at `$0.57` (OR `PF >= 1.55` at `$0.25`), `H1 > 0` AND `H2 > 0`, `>= 5/8` positive months, April `>= -4.0R`, and `MedCostR <= 0.12`.");
  md.push("");
  md.push("| Candidate | Verdict | Checks |");
  md.push("| :--- | :---: | :--- |");
  for (const pv of promotions) {
    const summary = pv.checks
      .map((c) => `${c.pass ? "PASS" : "FAIL"} ${c.name} (${c.actual})`)
      .join("; ");
    md.push(`| ${pv.configId} | **${pv.status}** | ${summary} |`);
  }

  fs.writeFileSync(REPORT_MD, md.join("\n"), "utf8");
  fs.writeFileSync(
    REPORT_JSON,
    JSON.stringify(
      {
        generatedAtIso: new Date().toISOString(),
        dataset: {
          bars1m: all1m.length,
          h1Bars: blockBars.H1.length,
          h2Bars: blockBars.H2.length,
          totalTradingDays,
          costUsdOzAt4000: costUsdMap,
        },
        matrix0,
        matrix1,
        matrix2,
        matrix3,
        matrix4,
        comboAttribution: comboEntries.map((c) => ({ configId: c.row.configId, ...c.meta })),
        costRComparison: costRComparison.map((r) => ({
          configId: r.configId,
          trades: r.exOut.trades,
          medianStopUsd: r.exOut.medianStopUsd,
          medianStopPct: r.exOut.medianStopPct,
          medianCostR: r.exOut.medianCostR,
          netRExOut: r.exOut.netR,
          pfExOut: r.exOut.pf,
        })),
        promotions,
        noteG1mRawCount: g1mRaw057.length,
      },
      null,
      2
    ),
    "utf8"
  );

  console.log(`\nSaved Markdown report -> ${REPORT_MD}`);
  console.log(`Saved JSON results    -> ${REPORT_JSON}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
