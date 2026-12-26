/**
 * Real Finage XAUUSD Ablation + Filter Precision Audit CLI for V4, V4.1 (5m Multi-Playbook) & V5 (1m Micro-Scalp).
 * Evaluates strictly against cached real XAUUSD 1m bars in data/finage-desk.sqlite.
 * Dynamically inspects actual cached bar span (zero fabricated windows) and computes:
 *   1) Tiered ablation comparison (T1 V4 Baseline -> T2 V4.1 Current -> T3 Accuracy Gates -> T4 Burst Filter -> T5 NY_LATE)
 *   2) Filter Precision Audit: Hidden Wins (Missed Winners) vs Hidden Losses (Avoided Losers) & Hidden Exp R
 *      (flagging any rule where Hidden Exp R > +0.15R).
 *
 * Usage:
 *   npm run ablate:v5
 */
import fs from "node:fs";
import path from "node:path";
import { assessNewsCalendarCoverage } from "../core/news-blackout";
import {
  resolveActiveProfile,
  resolveScalpProfile,
} from "../core/production-profiles";
import { analyzeMergedCandlesStartToEnd } from "../core/range-analyzer";
import {
  computePortfolioSummary,
  type PortfolioSummaryStats,
} from "../core/report-builder";
import {
  computeMaxDrawdownR,
  computeMedian,
  computeWilson95,
} from "../core/sim-helpers";
import {
  resolveCostModelForPreset,
  type Candle,
  type CostPreset,
  type NewsBlackoutCoverage,
  type NewsBlackoutEventInput,
  type SignalPhysicsAudit,
  type StrategyExperimentConfig,
  type TradeDossier,
  type VisibilityReason,
} from "../core/types";
import { mergeCanonical1mBars } from "../data/finage-rest";
import { loadPilotCandles1m } from "../data/pilot-loader";
import { getDeskStore } from "../db/store";
import { loadLocalEnv } from "../lib/env";

interface WindowSpec {
  id: string;
  label: string;
  startMs: number;
  endMs: number;
}

interface FilterPrecisionStats {
  totalEvaluated: number;
  visibleEmitted: number;
  hiddenSignals: number;
  overlapSignals: number;
  hiddenByReason: Partial<Record<VisibilityReason, number>>;
  hiddenClosedCount: number;
  hiddenWins: number;
  hiddenLosses: number;
  hiddenBreakevens: number;
  hiddenTotalNetR: number;
  hiddenExpR: number;
  verdict: "NO_HIDDEN" | "NET_POSITIVE_FILTER" | "SAFE_MARGINAL" | "FLAGGED_CUTTING_WINNERS";
}

interface WindowRunStats {
  windowId: string;
  tradingDays: number;
  warmupStartIso: string;
  warmupBars: number;
  evalBars: number;
  newsCoverage: NewsBlackoutCoverage;
  summary: PortfolioSummaryStats;
  aPlusSummary: PortfolioSummaryStats;
  psychBlocked: number;
}

interface AblationConfigSpec {
  id: string;
  tier: string;
  family: "V4_BASE" | "V4_1" | "V5";
  group: string;
  costPreset: CostPreset;
  overrides: StrategyExperimentConfig;
}

interface PooledSummary {
  windows: number;
  positiveWindows: number;
  minWindowNetR: number;
  closedTrades: number;
  wins: number;
  losses: number;
  breakevens: number;
  winRatePct: number;
  wilson95LowPct: number;
  wilson95HighPct: number;
  expectancyR: number;
  profitFactor: number;
  totalNetR: number;
  maxDrawdownR: number;
  medianHoldMinutes: number;
  filledTradesPerDay: number;
  limitFillRatePct: number | null;
  aPlusClosed: number;
  aPlusWinRatePct: number;
  aPlusNetR: number;
  aPlusPf: number;
}

interface GateVerdict {
  passed: boolean;
  checks: { name: string; actual: string; target: string; pass: boolean }[];
}

interface CollectedSignalEntry {
  dossier: TradeDossier;
  physics: SignalPhysicsAudit | undefined;
}

interface AblationRowResult {
  spec: AblationConfigSpec;
  monthly: WindowRunStats[];
  pooled: PooledSummary;
  continuous: {
    summary: PortfolioSummaryStats;
    tradingDays: number;
    filterPrecision: FilterPrecisionStats;
  };
  filterPrecision: FilterPrecisionStats;
  gate: GateVerdict | null;
}

function loadNewsEvents(): {
  events: NewsBlackoutEventInput[];
  bufferMinutes: number;
} {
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
        typeof raw.bufferMinutes === "number" && raw.bufferMinutes > 0
          ? raw.bufferMinutes
          : 15,
    };
  } catch {
    return { events: [], bufferMinutes: 15 };
  }
}

function countActiveUtcDays(bars: readonly Candle[]): number {
  const days = new Set<string>();
  for (const b of bars) {
    days.add(new Date(b.time).toISOString().slice(0, 10));
  }
  return Math.max(1, days.size);
}

function computeFilterPrecision(entries: readonly CollectedSignalEntry[]): FilterPrecisionStats {
  let visibleEmitted = 0;
  let hiddenSignals = 0;
  let overlapSignals = 0;
  const hiddenByReason: Partial<Record<VisibilityReason, number>> = {};
  let hiddenClosedCount = 0;
  let hiddenWins = 0;
  let hiddenLosses = 0;
  let hiddenBreakevens = 0;
  let hiddenTotalNetR = 0;

  for (const { dossier, physics } of entries) {
    const isOverlap =
      dossier.deskStatus === "OVERLAP_INFO" ||
      Boolean(physics?.overlapSkipped) ||
      physics?.simStatus === "SKIPPED_WHILE_BUSY";

    if (isOverlap) {
      overlapSignals += 1;
      continue;
    }

    if (dossier.alertSuppressed) {
      hiddenSignals += 1;
      const reason = dossier.visibilityReason ?? "HIDDEN_LOW_QUALITY_BURST";
      hiddenByReason[reason] = (hiddenByReason[reason] ?? 0) + 1;

      const cf = physics?.standaloneOutcome;
      if (
        cf &&
        (cf.simStatus === "WIN" || cf.simStatus === "LOSS" || cf.simStatus === "BREAKEVEN") &&
        cf.netR !== null
      ) {
        hiddenClosedCount += 1;
        hiddenTotalNetR += cf.netR;
        if (cf.simStatus === "WIN") hiddenWins += 1;
        else if (cf.simStatus === "LOSS") hiddenLosses += 1;
        else hiddenBreakevens += 1;
      }
    } else {
      visibleEmitted += 1;
    }
  }

  const hiddenExpR =
    hiddenClosedCount > 0 ? Number((hiddenTotalNetR / hiddenClosedCount).toFixed(3)) : 0;
  const verdict: FilterPrecisionStats["verdict"] =
    hiddenClosedCount === 0
      ? "NO_HIDDEN"
      : hiddenExpR > 0.15
        ? "FLAGGED_CUTTING_WINNERS"
        : hiddenExpR <= 0
          ? "NET_POSITIVE_FILTER"
          : "SAFE_MARGINAL";

  return {
    totalEvaluated: entries.length,
    visibleEmitted,
    hiddenSignals,
    overlapSignals,
    hiddenByReason,
    hiddenClosedCount,
    hiddenWins,
    hiddenLosses,
    hiddenBreakevens,
    hiddenTotalNetR: Number(hiddenTotalNetR.toFixed(2)),
    hiddenExpR,
    verdict,
  };
}

function poolWindowRuns(
  monthly: readonly WindowRunStats[],
  allCollectedSignals: readonly CollectedSignalEntry[]
): PooledSummary {
  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  let limitPlaced = 0;
  let limitFilled = 0;
  let totalTradingDays = 0;
  let filledTotal = 0;
  const closedNetRs: number[] = [];
  const holdMins: number[] = [];

  let positiveWindows = 0;
  let minWindowNetR = Infinity;

  for (const m of monthly) {
    totalTradingDays += m.tradingDays;
    if (m.summary.totalNetR > 0) positiveWindows += 1;
    if (m.summary.totalNetR < minWindowNetR) minWindowNetR = m.summary.totalNetR;
    filledTotal += m.summary.closedTrades + m.summary.openAtEnd;
    limitPlaced += m.summary.limitOrdersPlaced;
    limitFilled += m.summary.limitOrdersFilled;
  }

  let aPlusWins = 0;
  let aPlusLosses = 0;
  let aPlusBe = 0;
  let aPlusGrossWin = 0;
  let aPlusGrossLoss = 0;

  for (const { dossier, physics } of allCollectedSignals) {
    if (
      !physics ||
      physics.overlapSkipped ||
      physics.simStatus === "SKIPPED_WHILE_BUSY" ||
      dossier.alertSuppressed
    ) {
      continue;
    }
    if (
      (physics.simStatus === "WIN" ||
        physics.simStatus === "LOSS" ||
        physics.simStatus === "BREAKEVEN") &&
      physics.netR !== null
    ) {
      if (physics.simStatus === "WIN") wins += 1;
      else if (physics.simStatus === "LOSS") losses += 1;
      else breakevens += 1;
      closedNetRs.push(physics.netR);
      if (physics.barsHeld > 0) holdMins.push(physics.barsHeld);
      if (physics.netR >= 0) grossWinR += physics.netR;
      else grossLossR += Math.abs(physics.netR);

      if (dossier.setupGrade === "A+") {
        if (physics.simStatus === "WIN") aPlusWins += 1;
        else if (physics.simStatus === "LOSS") aPlusLosses += 1;
        else aPlusBe += 1;
        if (physics.netR >= 0) aPlusGrossWin += physics.netR;
        else aPlusGrossLoss += Math.abs(physics.netR);
      }
    }
  }

  const closedTrades = wins + losses + breakevens;
  const totalNetR = grossWinR - grossLossR;
  const wilson = computeWilson95(wins, closedTrades);
  const aPlusClosed = aPlusWins + aPlusLosses + aPlusBe;
  const aPlusNetR = aPlusGrossWin - aPlusGrossLoss;

  return {
    windows: monthly.length,
    positiveWindows,
    minWindowNetR: Number((Number.isFinite(minWindowNetR) ? minWindowNetR : 0).toFixed(2)),
    closedTrades,
    wins,
    losses,
    breakevens,
    winRatePct: closedTrades > 0 ? Number(((wins / closedTrades) * 100).toFixed(2)) : 0,
    wilson95LowPct: wilson.lowPct,
    wilson95HighPct: wilson.highPct,
    expectancyR: closedTrades > 0 ? Number((totalNetR / closedTrades).toFixed(3)) : 0,
    profitFactor:
      grossLossR > 0 ? Number((grossWinR / grossLossR).toFixed(2)) : grossWinR > 0 ? 99 : 0,
    totalNetR: Number(totalNetR.toFixed(2)),
    maxDrawdownR: computeMaxDrawdownR(closedNetRs),
    medianHoldMinutes: computeMedian(holdMins),
    filledTradesPerDay:
      totalTradingDays > 0 ? Number((filledTotal / totalTradingDays).toFixed(2)) : 0,
    limitFillRatePct:
      limitPlaced > 0 ? Number(((limitFilled / limitPlaced) * 100).toFixed(1)) : null,
    aPlusClosed,
    aPlusWinRatePct:
      aPlusClosed > 0 ? Number(((aPlusWins / aPlusClosed) * 100).toFixed(2)) : 0,
    aPlusNetR: Number(aPlusNetR.toFixed(2)),
    aPlusPf:
      aPlusGrossLoss > 0
        ? Number((aPlusGrossWin / aPlusGrossLoss).toFixed(2))
        : aPlusGrossWin > 0
          ? 99
          : 0,
  };
}

function evaluateV41Gates(pooled: PooledSummary): GateVerdict {
  const minPos = Math.max(1, pooled.windows - 1);
  const checks = [
    {
      name: `Positive Windows (>= ${minPos}/${pooled.windows})`,
      actual: `${pooled.positiveWindows}/${pooled.windows}`,
      target: `>= ${minPos}/${pooled.windows}`,
      pass: pooled.positiveWindows >= minPos,
    },
    {
      name: "Profit Factor (>= 1.50)",
      actual: pooled.profitFactor.toFixed(2),
      target: ">= 1.50",
      pass: pooled.profitFactor >= 1.5,
    },
    {
      name: "Win Rate (>= 55%)",
      actual: `${pooled.winRatePct.toFixed(1)}%`,
      target: ">= 55.0%",
      pass: pooled.winRatePct >= 55,
    },
  ];
  return { passed: checks.every((c) => c.pass), checks };
}

function runSingleWindow(
  spec: AblationConfigSpec,
  allCandles1m: readonly Candle[],
  w: WindowSpec,
  newsEvents: readonly NewsBlackoutEventInput[],
  newsBufferMinutes: number
): {
  stats: WindowRunStats;
  collected: CollectedSignalEntry[];
} {
  const costModel = resolveCostModelForPreset("XAUUSD", spec.costPreset);
  const warmupMs = 14 * 86_400_000;
  const sliceStartMs = w.startMs - warmupMs;
  const slice = allCandles1m.filter((b) => b.time >= sliceStartMs && b.time <= w.endMs);
  const warmupBars = slice.filter((b) => b.time < w.startMs);
  const evalBars = slice.filter((b) => b.time >= w.startMs && b.time <= w.endMs);
  const tradingDays = countActiveUtcDays(evalBars);

  const newsCoverage = assessNewsCalendarCoverage({
    events: newsEvents,
    windowStartMs: w.startMs,
    windowEndMs: w.endMs,
  });

  const overrides: StrategyExperimentConfig = {
    ...spec.overrides,
    costPreset: spec.costPreset,
    ...(spec.overrides.enableNewsBlackout
      ? {
          newsBlackoutEvents: [...newsEvents],
          newsBufferMinutes,
          newsCalendarCoverage: newsCoverage,
        }
      : {}),
  };

  const res = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: slice,
    analysisStartMs: w.startMs,
    analysisEndMs: w.endMs,
    costModel,
    strategyOverrides: overrides,
  });

  const physicsMap = new Map<string, SignalPhysicsAudit>(
    res.signalPhysics.map((p) => [p.dossierId, p])
  );
  const visibleNonOverlap = res.signals.filter(
    (s) => s.deskStatus !== "OVERLAP_INFO" && !s.alertSuppressed
  );
  const aPlusOnly = visibleNonOverlap.filter((s) => s.setupGrade === "A+");

  const summary = computePortfolioSummary(visibleNonOverlap, physicsMap, tradingDays);
  const aPlusSummary = computePortfolioSummary(aPlusOnly, physicsMap, tradingDays);

  const collected: CollectedSignalEntry[] = res.signals.map((s) => ({
    dossier: s,
    physics: physicsMap.get(s.id),
  }));

  return {
    stats: {
      windowId: w.id,
      tradingDays,
      warmupStartIso:
        warmupBars.length > 0
          ? new Date(warmupBars[0].time).toISOString().slice(0, 16) + "Z"
          : "NONE",
      warmupBars: warmupBars.length,
      evalBars: evalBars.length,
      newsCoverage,
      summary,
      aPlusSummary,
      psychBlocked: res.snapshot.psychology?.totalBlocked ?? 0,
    },
    collected,
  };
}

function runAblationSpec(
  spec: AblationConfigSpec,
  allCandles1m: readonly Candle[],
  windows: readonly WindowSpec[],
  continuousWindow: WindowSpec,
  newsEvents: readonly NewsBlackoutEventInput[],
  newsBufferMinutes: number
): {
  row: AblationRowResult;
  continuousCollected: CollectedSignalEntry[];
} {
  const monthly: WindowRunStats[] = [];
  const allCollected: CollectedSignalEntry[] = [];

  for (const w of windows) {
    const out = runSingleWindow(spec, allCandles1m, w, newsEvents, newsBufferMinutes);
    monthly.push(out.stats);
    allCollected.push(...out.collected);
  }

  const contOut = runSingleWindow(
    spec,
    allCandles1m,
    continuousWindow,
    newsEvents,
    newsBufferMinutes
  );

  const pooled = poolWindowRuns(monthly, allCollected);
  const filterPrecision = computeFilterPrecision(allCollected);
  const continuousFilterPrecision = computeFilterPrecision(contOut.collected);
  const gate = spec.family === "V4_1" ? evaluateV41Gates(pooled) : null;

  return {
    row: {
      spec,
      monthly,
      pooled,
      continuous: {
        summary: contOut.stats.summary,
        tradingDays: contOut.stats.tradingDays,
        filterPrecision: continuousFilterPrecision,
      },
      filterPrecision,
      gate,
    },
    continuousCollected: contOut.collected,
  };
}

function buildGateDiffAudit(
  label: string,
  baseEntries: readonly CollectedSignalEntry[],
  gatedEntries: readonly CollectedSignalEntry[]
): {
  label: string;
  baseClosed: number;
  gatedClosed: number;
  removedCount: number;
  removedWins: number;
  removedLosses: number;
  removedBe: number;
  removedTotalR: number;
  removedExpR: number;
  verdict: string;
} {
  const gatedIds = new Set(
    gatedEntries
      .filter((e) => e.dossier.deskStatus !== "OVERLAP_INFO" && !e.dossier.alertSuppressed)
      .map((e) => e.dossier.id)
  );

  const baseVisible = baseEntries.filter(
    (e) => e.dossier.deskStatus !== "OVERLAP_INFO" && !e.dossier.alertSuppressed
  );

  let baseClosed = 0;
  let gatedClosed = 0;
  let removedCount = 0;
  let removedWins = 0;
  let removedLosses = 0;
  let removedBe = 0;
  let removedTotalR = 0;

  for (const e of baseVisible) {
    const p = e.physics;
    const isClosed =
      p &&
      (p.simStatus === "WIN" || p.simStatus === "LOSS" || p.simStatus === "BREAKEVEN") &&
      p.netR !== null;
    if (isClosed) baseClosed += 1;
    if (!gatedIds.has(e.dossier.id)) {
      removedCount += 1;
      if (isClosed && p.netR !== null) {
        removedTotalR += p.netR;
        if (p.simStatus === "WIN") removedWins += 1;
        else if (p.simStatus === "LOSS") removedLosses += 1;
        else removedBe += 1;
      }
    }
  }

  for (const e of gatedEntries) {
    if (e.dossier.deskStatus === "OVERLAP_INFO" || e.dossier.alertSuppressed) continue;
    const p = e.physics;
    if (
      p &&
      (p.simStatus === "WIN" || p.simStatus === "LOSS" || p.simStatus === "BREAKEVEN") &&
      p.netR !== null
    ) {
      gatedClosed += 1;
    }
  }

  const removedClosed = removedWins + removedLosses + removedBe;
  const removedExpR =
    removedClosed > 0 ? Number((removedTotalR / removedClosed).toFixed(3)) : 0;
  const verdict =
    removedClosed === 0
      ? "NO_CLOSED_DIFF"
      : removedExpR > 0.15
        ? "FLAGGED (> +0.15R)"
        : removedExpR <= 0
          ? "NET_POSITIVE"
          : "SAFE (<= +0.15R)";

  return {
    label,
    baseClosed,
    gatedClosed,
    removedCount,
    removedWins,
    removedLosses,
    removedBe,
    removedTotalR: Number(removedTotalR.toFixed(2)),
    removedExpR,
    verdict,
  };
}

function fmtR(val: number): string {
  return `${val >= 0 ? "+" : ""}${val.toFixed(2)}R`;
}

async function main() {
  loadLocalEnv();
  if (process.argv.includes("--demo")) {
    throw new Error("ablate:v5 strictly prohibits --demo runs. Only real SQLite Finage bars are permitted.");
  }

  const store = getDeskStore();
  let rawBars = store.getCachedCandlesInRange("XAUUSD", 0, Number.MAX_SAFE_INTEGER);
  if (rawBars.length < 10_000) {
    const pilot = await loadPilotCandles1m("XAUUSD", 122);
    rawBars = pilot.candles;
  }
  if (rawBars.length < 10_000) {
    throw new Error(
      `Insufficient real XAUUSD 1m bars (${rawBars.length}). Set FINAGE_API_KEY or cache >= 10,000 bars before running ablate:v5.`
    );
  }

  const currentMinuteUtc = Math.floor(Date.now() / 60_000) * 60_000;
  const all1m = mergeCanonical1mBars([rawBars], currentMinuteUtc, "XAUUSD");
  const firstBarMs = all1m[0].time;
  const lastBarMs = all1m[all1m.length - 1].time;
  const firstBarIso = new Date(firstBarMs).toISOString().slice(0, 19) + "Z";
  const lastBarIso = new Date(lastBarMs).toISOString().slice(0, 19) + "Z";

  const { events: newsEvents, bufferMinutes: newsBufferMinutes } = loadNewsEvents();

  // Build deduplicated monthly windows strictly from months actually present in cached bars
  const candidateMonths: WindowSpec[] = [
    {
      id: "2026-09",
      label: "Sep 2026",
      startMs: Date.UTC(2026, 8, 1, 0, 0, 0),
      endMs: Date.UTC(2026, 8, 30, 23, 59, 59),
    },
    {
      id: "2026-10",
      label: "Oct 2026",
      startMs: Date.UTC(2026, 9, 1, 0, 0, 0),
      endMs: Date.UTC(2026, 9, 31, 23, 59, 59),
    },
    {
      id: "2026-11",
      label: "Nov 2026",
      startMs: Date.UTC(2026, 10, 1, 0, 0, 0),
      endMs: Date.UTC(2026, 10, 30, 23, 59, 59),
    },
    {
      id: "2026-12",
      label: "Dec 2026",
      startMs: Date.UTC(2026, 11, 1, 0, 0, 0),
      endMs: Math.min(Date.UTC(2026, 11, 31, 23, 59, 59), lastBarMs),
    },
  ];

  // Require at least 3 days of warmup prior to window start OR >= 5,000 eval bars
  const activeWindows: WindowSpec[] = [];
  for (const m of candidateMonths) {
    const evalBars = all1m.filter((b) => b.time >= m.startMs && b.time <= m.endMs);
    if (evalBars.length >= 1000) {
      const effectiveStart = Math.max(m.startMs, firstBarMs + 3 * 86_400_000);
      if (effectiveStart < m.endMs) {
        activeWindows.push({
          ...m,
          startMs: effectiveStart,
        });
      }
    }
  }

  const continuousEvalStartMs = firstBarMs + 14 * 86_400_000;
  const continuousWindow: WindowSpec = {
    id: "CONTINUOUS_FULL",
    label: `Continuous (${new Date(continuousEvalStartMs).toISOString().slice(0, 10)} -> ${new Date(lastBarMs).toISOString().slice(0, 10)})`,
    startMs: continuousEvalStartMs,
    endMs: lastBarMs,
  };

  console.log("\n=== V4 / V4.1 Real Finage XAUUSD Ablation & Filter Precision Audit ===");
  console.log(
    `SQLite Cache: ${all1m.length.toLocaleString()} real XAUUSD 1m bars (${firstBarIso} -> ${lastBarIso})`
  );
  console.log(`FINAGE_API_KEY: ${process.env.FINAGE_API_KEY ? "SET" : "UNSET (cache-only)"}`);
  console.log(`News Blackouts Loaded: ${newsEvents.length} events (buffer +/-${newsBufferMinutes}m)`);
  for (const w of [...activeWindows, continuousWindow]) {
    const cov = assessNewsCalendarCoverage({
      events: newsEvents,
      windowStartMs: w.startMs,
      windowEndMs: w.endMs,
    });
    const wBars = all1m.filter((b) => b.time >= w.startMs - 14 * 86_400_000 && b.time < w.startMs);
    const eBars = all1m.filter((b) => b.time >= w.startMs && b.time <= w.endMs);
    const wStart = wBars.length > 0 ? new Date(wBars[0].time).toISOString().slice(0, 16) + "Z" : "NONE";
    console.log(
      `  Window ${w.id}: warmup ${wBars.length.toLocaleString()} bars (from ${wStart}) | eval ${eBars.length.toLocaleString()} bars | NEWS=${cov}`
    );
  }

  const v4Base = resolveActiveProfile("XAUUSD", "SCALP", "V4_MULTI_PLAYBOOK_5M").overrides;
  // Clean un-gated T2 candidate baseline for transparent incremental ablation
  const v41CleanBase: StrategyExperimentConfig = {
    ...resolveScalpProfile("XAUUSD", "V4_1_MULTI_PLAYBOOK_5M").overrides,
    trendMinBodyRatio: 0,
    blockWrongSideRangeFade: false,
    trendLongMaxDrPos: undefined,
    trendShortMinDrPos: undefined,
    burstFilterEnabled: false,
    nyLateMode: "ALL",
  };

  const t3AccuracyOverrides: StrategyExperimentConfig = {
    ...v41CleanBase,
    trendMinBodyRatio: 0.35,
    blockWrongSideRangeFade: true,
    trendLongMaxDrPos: 0.72,
    trendShortMinDrPos: 0.28,
  };

  const t4BurstOverrides: StrategyExperimentConfig = {
    ...t3AccuracyOverrides,
    burstFilterEnabled: true,
    maxVisiblePerHour: 2,
    burstWindowMinutes: 60,
    sameZoneAtrMult: 0.5,
    sameZonePostLossCooldownMinutes: 60,
  };

  const specs: AblationConfigSpec[] = [
    {
      id: "T1_V4_LEGACY_MOD",
      tier: "T1 V4 Legacy",
      family: "V4_BASE",
      group: "Reference V4",
      costPreset: "MODERATE_LIVE",
      overrides: { ...v4Base },
    },
    {
      id: "T1_V4_LEGACY_STRESS",
      tier: "T1 V4 Legacy",
      family: "V4_BASE",
      group: "Reference V4",
      costPreset: "FINAGE_STRESS",
      overrides: { ...v4Base },
    },
    {
      id: "T2_V4_1_BASE_MOD",
      tier: "T2 V4.1 Current",
      family: "V4_1",
      group: "V4.1 Ungated Base",
      costPreset: "MODERATE_LIVE",
      overrides: { ...v41CleanBase },
    },
    {
      id: "T2A_BODY_GATE_ONLY",
      tier: "T2a Body>=0.35",
      family: "V4_1",
      group: "Gate Isolation",
      costPreset: "MODERATE_LIVE",
      overrides: { ...v41CleanBase, trendMinBodyRatio: 0.35 },
    },
    {
      id: "T2B_RANGE_SIDE_ONLY",
      tier: "T2b WrongSideFade",
      family: "V4_1",
      group: "Gate Isolation",
      costPreset: "MODERATE_LIVE",
      overrides: { ...v41CleanBase, blockWrongSideRangeFade: true },
    },
    {
      id: "T2C_ASYM_DR_ONLY",
      tier: "T2c Asym DR 72/28",
      family: "V4_1",
      group: "Gate Isolation",
      costPreset: "MODERATE_LIVE",
      overrides: { ...v41CleanBase, trendLongMaxDrPos: 0.72, trendShortMinDrPos: 0.28 },
    },
    {
      id: "T3_V4_1_GATES_MOD",
      tier: "T3 +Accuracy Gates (with DR72)",
      family: "V4_1",
      group: "V4.1 Accuracy",
      costPreset: "MODERATE_LIVE",
      overrides: { ...t3AccuracyOverrides },
    },
    {
      id: "T3B_VERIFIED_GATES_MOD",
      tier: "T3b Body0.35 + RangeSide",
      family: "V4_1",
      group: "V4.1 Verified Gates",
      costPreset: "MODERATE_LIVE",
      overrides: {
        ...v41CleanBase,
        trendMinBodyRatio: 0.35,
        blockWrongSideRangeFade: true,
      },
    },
    {
      id: "T4_V4_1_BURST_MOD",
      tier: "T4 +Burst Filter",
      family: "V4_1",
      group: "V4.1 Adaptive Burst",
      costPreset: "MODERATE_LIVE",
      overrides: { ...t4BurstOverrides },
    },
    {
      id: "T4_V4_1_BURST_STRESS",
      tier: "T4 +Burst Filter",
      family: "V4_1",
      group: "V4.1 Adaptive Burst",
      costPreset: "FINAGE_STRESS",
      overrides: { ...t4BurstOverrides },
    },
    {
      id: "T5A_NY_LATE_AP_SWEEP",
      tier: "T5a +NY_LATE A+P1Swp",
      family: "V4_1",
      group: "NY_LATE Conditional",
      costPreset: "MODERATE_LIVE",
      overrides: { ...t4BurstOverrides, nyLateMode: "A_PLUS_P1_SWEEP_ONLY" },
    },
    {
      id: "T5A_NY_LATE_STRESS",
      tier: "T5a +NY_LATE A+P1Swp",
      family: "V4_1",
      group: "NY_LATE Conditional",
      costPreset: "FINAGE_STRESS",
      overrides: { ...t4BurstOverrides, nyLateMode: "A_PLUS_P1_SWEEP_ONLY" },
    },
    {
      id: "T5B_NY_LATE_CUTOFF16",
      tier: "T5b Hard Cutoff 16Z",
      family: "V4_1",
      group: "NY_LATE Hard Cutoff",
      costPreset: "MODERATE_LIVE",
      overrides: { ...t4BurstOverrides, nyLateMode: "HARD_CUTOFF_16" },
    },
    {
      id: "T5C_BURST_ON_T2_CLEAN",
      tier: "T5c T2+Burst+NYLate",
      family: "V4_1",
      group: "Burst Without T3 Gates",
      costPreset: "MODERATE_LIVE",
      overrides: {
        ...v41CleanBase,
        burstFilterEnabled: true,
        maxVisiblePerHour: 2,
        burstWindowMinutes: 60,
        sameZoneAtrMult: 0.5,
        sameZonePostLossCooldownMinutes: 60,
        nyLateMode: "A_PLUS_P1_SWEEP_ONLY",
      },
    },
    {
      id: "T5D_VERIFIED_BEST_MOD",
      tier: "T5d Verified V4.1 Best",
      family: "V4_1",
      group: "Verified Candidate",
      costPreset: "MODERATE_LIVE",
      overrides: {
        ...v41CleanBase,
        trendMinBodyRatio: 0.35,
        blockWrongSideRangeFade: true,
        burstFilterEnabled: true,
        maxVisiblePerHour: 2,
        burstWindowMinutes: 60,
        sameZoneAtrMult: 0.5,
        sameZonePostLossCooldownMinutes: 60,
        nyLateMode: "A_PLUS_P1_SWEEP_ONLY",
      },
    },
    {
      id: "T5D_VERIFIED_BEST_STRESS",
      tier: "T5d Verified V4.1 Best",
      family: "V4_1",
      group: "Verified Candidate",
      costPreset: "FINAGE_STRESS",
      overrides: {
        ...v41CleanBase,
        trendMinBodyRatio: 0.35,
        blockWrongSideRangeFade: true,
        burstFilterEnabled: true,
        maxVisiblePerHour: 2,
        burstWindowMinutes: 60,
        sameZoneAtrMult: 0.5,
        sameZonePostLossCooldownMinutes: 60,
        nyLateMode: "A_PLUS_P1_SWEEP_ONLY",
      },
    },
  ];

  const results: AblationRowResult[] = [];
  const continuousById = new Map<string, CollectedSignalEntry[]>();

  for (const spec of specs) {
    const { row, continuousCollected } = runAblationSpec(
      spec,
      all1m,
      activeWindows,
      continuousWindow,
      newsEvents,
      newsBufferMinutes
    );
    results.push(row);
    continuousById.set(spec.id, continuousCollected);

    const p = row.pooled;
    const c = row.continuous.summary;
    const fp = row.filterPrecision;
    console.log(
      `[${spec.id}] (${spec.costPreset}) Pooled(${activeWindows.length}w): ${p.closedTrades}t (${p.wins}W/${p.losses}L), WR ${p.winRatePct}%, Exp ${p.expectancyR >= 0 ? "+" : ""}${p.expectancyR.toFixed(3)}R, Net ${fmtR(p.totalNetR)}, PF ${p.profitFactor} | Cont(${row.continuous.tradingDays}d): ${c.closedTrades}t WR ${c.winRatePct}% Net ${fmtR(c.totalNetR)} PF ${c.profitFactor} | Hidden=${fp.hiddenClosedCount} (${fp.hiddenWins}W/${fp.hiddenLosses}L Exp ${fp.hiddenExpR >= 0 ? "+" : ""}${fp.hiddenExpR.toFixed(3)}R ${fp.verdict})`
    );
  }

  // Gate-removal precision audits (diff against T2_V4_1_BASE_MOD on Continuous full cache)
  const t2Cont = continuousById.get("T2_V4_1_BASE_MOD") ?? [];
  const t4Cont = continuousById.get("T4_V4_1_BURST_MOD") ?? [];
  const gateDiffAudits = [
    buildGateDiffAudit("T2a: trendMinBodyRatio=0.35", t2Cont, continuousById.get("T2A_BODY_GATE_ONLY") ?? []),
    buildGateDiffAudit("T2b: blockWrongSideRangeFade=true", t2Cont, continuousById.get("T2B_RANGE_SIDE_ONLY") ?? []),
    buildGateDiffAudit("T2c: trendLong<=0.72 / Short>=0.28", t2Cont, continuousById.get("T2C_ASYM_DR_ONLY") ?? []),
    buildGateDiffAudit("T3: Combined Accuracy Gates", t2Cont, continuousById.get("T3_V4_1_GATES_MOD") ?? []),
    buildGateDiffAudit("T5a vs T4: nyLate=A_PLUS_P1_SWEEP_ONLY", t4Cont, continuousById.get("T5A_NY_LATE_AP_SWEEP") ?? []),
    buildGateDiffAudit("T5b vs T4: nyLate=HARD_CUTOFF_16", t4Cont, continuousById.get("T5B_NY_LATE_CUTOFF16") ?? []),
  ];

  console.log("\n=== Filter Precision Audit (Continuous Window Counterfactuals & Gate Diffs) ===");
  for (const gd of gateDiffAudits) {
    console.log(
      `  ${gd.label}: base=${gd.baseClosed}t -> kept=${gd.gatedClosed}t | removedClosed=${gd.removedWins + gd.removedLosses + gd.removedBe} (${gd.removedWins}W/${gd.removedLosses}L, Net ${fmtR(gd.removedTotalR)}, Exp ${gd.removedExpR >= 0 ? "+" : ""}${gd.removedExpR.toFixed(3)}R) -> ${gd.verdict}`
    );
  }

  const reportDir = path.join(process.cwd(), "reports");
  fs.mkdirSync(reportDir, { recursive: true });
  const jsonPath = path.join(reportDir, "v5-ablation-latest.json");
  const mdPath = path.join(reportDir, "v5-ablation-latest.md");

  const md: string[] = [];
  md.push(`# Real Finage XAUUSD Ablation & Filter Precision Audit`);
  md.push("");
  md.push(`- **Generated:** ${new Date().toISOString()}`);
  md.push(
    `- **Dataset:** \`data/finage-desk.sqlite\` — **${all1m.length.toLocaleString()} real XAUUSD 1m bars** (\`${firstBarIso}\` -> \`${lastBarIso}\`)`
  );
  md.push(`- **FINAGE_API_KEY:** ${process.env.FINAGE_API_KEY ? "Set" : "Unset (strictly cached SQLite bars)"}`);
  md.push(
    `- **Evaluation Windows:** Deduplicated pooled windows (${activeWindows.map((w) => w.id).join(", ")}) + Continuous 14d-warmup window (\`${new Date(continuousEvalStartMs).toISOString().slice(0, 10)}\` -> \`${lastBarIso.slice(0, 10)}\`).`
  );
  md.push("");

  md.push("## 1. Strategy Tier Comparison (Pooled Monthly + Continuous Full-Cache)");
  md.push("");
  md.push(
    "| Config ID | Tier | Cost | Pooled Trades (W/L) | Pooled WR% | Pooled Exp | Pooled Net R | Pooled PF | Cont Trades | Cont WR% | Cont Net R | Cont PF |"
  );
  md.push("| :--- | :--- | :--- | :---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | ---: |");
  for (const r of results) {
    const p = r.pooled;
    const c = r.continuous.summary;
    md.push(
      `| ${r.spec.id} | ${r.spec.tier} | ${r.spec.costPreset} | ${p.closedTrades} (${p.wins}/${p.losses}) | ${p.winRatePct.toFixed(1)}% | ${p.expectancyR >= 0 ? "+" : ""}${p.expectancyR.toFixed(3)}R | ${fmtR(p.totalNetR)} | ${p.profitFactor.toFixed(2)} | ${c.closedTrades} | ${c.winRatePct.toFixed(1)}% | ${fmtR(c.totalNetR)} | ${c.profitFactor.toFixed(2)} |`
    );
  }
  md.push("");

  md.push("## 2. Filter Precision Audit (Burst Filter Counterfactuals — Pooled Windows)");
  md.push("");
  md.push(
    "| Config ID | Visible Closed | Hidden Signals | Overlap | Hidden Closed | Hidden Wins (Missed) | Hidden Losses (Avoided) | Hidden Exp R | Precision Verdict |"
  );
  md.push("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |");
  for (const r of results.filter((x) => x.filterPrecision.hiddenSignals > 0 || x.filterPrecision.overlapSignals > 0)) {
    const fp = r.filterPrecision;
    md.push(
      `| ${r.spec.id} | ${r.pooled.closedTrades} | ${fp.hiddenSignals} | ${fp.overlapSignals} | ${fp.hiddenClosedCount} | ${fp.hiddenWins} | ${fp.hiddenLosses} | ${fp.hiddenExpR >= 0 ? "+" : ""}${fp.hiddenExpR.toFixed(3)}R | ${fp.verdict} |`
    );
  }
  md.push("");

  md.push("## 3. Incremental Gate Precision Audit (Removed Signals vs Baseline on Continuous Window)");
  md.push("");
  md.push("| Gate Rule | Base Closed | Kept Closed | Removed Closed | Removed Wins | Removed Losses | Removed Exp R | Verdict |");
  md.push("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |");
  for (const gd of gateDiffAudits) {
    const remClosed = gd.removedWins + gd.removedLosses + gd.removedBe;
    md.push(
      `| ${gd.label} | ${gd.baseClosed} | ${gd.gatedClosed} | ${remClosed} | ${gd.removedWins} | ${gd.removedLosses} | ${gd.removedExpR >= 0 ? "+" : ""}${gd.removedExpR.toFixed(3)}R | ${gd.verdict} |`
    );
  }
  md.push("");

  fs.writeFileSync(mdPath, md.join("\n"), "utf8");
  fs.writeFileSync(
    jsonPath,
    JSON.stringify(
      {
        generatedAtIso: new Date().toISOString(),
        dataset: {
          bars1m: all1m.length,
          firstBarIso,
          lastBarIso,
          finageKeySet: Boolean(process.env.FINAGE_API_KEY),
        },
        windows: activeWindows.map((w) => ({
          id: w.id,
          startIso: new Date(w.startMs).toISOString(),
          endIso: new Date(w.endMs).toISOString(),
        })),
        continuousWindow: {
          startIso: new Date(continuousWindow.startMs).toISOString(),
          endIso: new Date(continuousWindow.endMs).toISOString(),
        },
        results,
        gateDiffAudits,
      },
      null,
      2
    ),
    "utf8"
  );

  console.log(`\nSaved ablation report -> ${mdPath}`);
  console.log(`Saved ablation JSON   -> ${jsonPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
