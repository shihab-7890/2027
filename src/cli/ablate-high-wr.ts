/**
 * High-WR 15m Engine v3 & Human Psychology Guardrails — Real 90-Day Finage Pilot Benchmark.
 * Uses strict chronological DEV (67%) / 48h Embargo / OOS (33%) split on real cached/fetched 1m data.
 * Also benchmarks Psychology ON vs OFF on the top H1-H6 candidate per asset.
 *
 * Usage:
 *   npm run ablate:high-wr -- --days=90
 */
import fs from "node:fs";
import path from "node:path";
import type {
  Candle,
  Instrument,
  PsychologyBlockReason,
  StrategyExperimentConfig,
  TradingMode,
} from "../core/types";
import {
  evaluateSplitPartition,
  type SplitBoundary,
  type SplitEvaluation,
  type SplitTradeRecord,
} from "../core/validation-splits";
import { generateRealisticDemoCandles } from "../data/demo-generator";
import { mergeCanonical1mBars } from "../data/finage-rest";
import { loadPilotCandles1m, MissingFinageKeyError } from "../data/pilot-loader";
import { getRiskEnvConfig, loadLocalEnv } from "../lib/env";

const PILOT_EMBARGO_MS = 48 * 60 * 60 * 1000;

interface VariantSpec {
  id: string;
  mode: TradingMode;
  description: string;
  overridesForInstrument: (inst: Instrument) => StrategyExperimentConfig;
}

interface ApprovedSubsetMetrics {
  trades: number;
  wins: number;
  losses: number;
  breakevens: number;
  winRatePct: number;
  expectancyR: number;
  profitFactor: number;
  totalNetR: number;
  avgHoldMinutes: number;
}

interface VariantRow {
  spec: VariantSpec;
  overrides: StrategyExperimentConfig;
  dev1x: SplitEvaluation;
  dev1_5x: SplitEvaluation;
  oos1x: SplitEvaluation;
  oos1_5x: SplitEvaluation;
  dev1xApproved: ApprovedSubsetMetrics;
  oos1xApproved: ApprovedSubsetMetrics;
  oos1_5xApproved: ApprovedSubsetMetrics;
}

const SWING_BASE_OVERRIDES: Record<Instrument, StrategyExperimentConfig> = {
  XAUUSD: {
    blockNeutralRange: true,
    requireHtfAlignedUtcHours: [13, 14],
    entryModel: "LIMIT_BODY_MIDPOINT",
    limitExpiryTriggerBars: 3,
  },
  BTCUSD: {
    entryModel: "LIMIT_BODY_MIDPOINT",
    limitExpiryTriggerBars: 3,
    tightShiftAnchor: true,
    minBarCompleteness: 0.8,
  },
};

const VARIANTS: VariantSpec[] = [
  {
    id: "H0_PREV_SCALP_V2",
    mode: "SCALP",
    description: "Prior Scalp v2 (HYBRID_DUAL_SCALP + LIMIT 1.8R)",
    overridesForInstrument: () => ({
      scalpModel: "HYBRID_DUAL_SCALP",
      scalpTargetR: 1.8,
      entryModel: "LIMIT_BODY_MIDPOINT",
      limitExpiryTriggerBars: 2,
      minBarCompleteness: 0.8,
    }),
  },
  {
    id: "H1_15M_PULLBACK_15R",
    mode: "SCALP",
    description: "HIGH_WR_15M_PULLBACK + MARKET + 1.50R + Psych ON",
    overridesForInstrument: () => ({
      scalpModel: "HIGH_WR_15M_PULLBACK",
      targetNetRR: 1.5,
      entryModel: "MARKET_NEXT_OPEN",
      enablePsychologyGuards: true,
      allowMagnetFrontRun: true,
      fridayCutoffUtcHour: 17,
    }),
  },
  {
    id: "H2_15M_PULLBACK_13R",
    mode: "SCALP",
    description: "HIGH_WR_15M_PULLBACK + MARKET + 1.30R + Psych ON",
    overridesForInstrument: () => ({
      scalpModel: "HIGH_WR_15M_PULLBACK",
      targetNetRR: 1.3,
      entryModel: "MARKET_NEXT_OPEN",
      enablePsychologyGuards: true,
      allowMagnetFrontRun: true,
      fridayCutoffUtcHour: 17,
    }),
  },
  {
    id: "H3_15M_PULLBACK_BE08",
    mode: "SCALP",
    description: "HIGH_WR_15M_PULLBACK + 1.50R + breakevenAtR=0.80 + Psych ON",
    overridesForInstrument: () => ({
      scalpModel: "HIGH_WR_15M_PULLBACK",
      targetNetRR: 1.5,
      breakevenAtR: 0.8,
      entryModel: "MARKET_NEXT_OPEN",
      enablePsychologyGuards: true,
      allowMagnetFrontRun: true,
      fridayCutoffUtcHour: 17,
    }),
  },
  {
    id: "H4_15M_PULLBACK_TIME8H",
    mode: "SCALP",
    description: "HIGH_WR_15M_PULLBACK + 1.50R + BE@0.8 + maxHold 480m + Psych ON",
    overridesForInstrument: () => ({
      scalpModel: "HIGH_WR_15M_PULLBACK",
      targetNetRR: 1.5,
      breakevenAtR: 0.8,
      maxHoldMinutes: 480,
      entryModel: "MARKET_NEXT_OPEN",
      enablePsychologyGuards: true,
      allowMagnetFrontRun: true,
      fridayCutoffUtcHour: 17,
    }),
  },
  {
    id: "H5_15M_PULLBACK_LIM",
    mode: "SCALP",
    description: "HIGH_WR_15M_PULLBACK + 1.50R + LIMIT midpoint + Psych ON",
    overridesForInstrument: () => ({
      scalpModel: "HIGH_WR_15M_PULLBACK",
      targetNetRR: 1.5,
      entryModel: "LIMIT_BODY_MIDPOINT",
      limitExpiryTriggerBars: 2,
      enablePsychologyGuards: true,
      allowMagnetFrontRun: true,
      fridayCutoffUtcHour: 17,
    }),
  },
  {
    id: "H6_15M_DUAL_HIGH_WR",
    mode: "SCALP",
    description: "HIGH_WR_15M_DUAL + 1.50R + BE@0.8 + 480m + Psych ON",
    overridesForInstrument: () => ({
      scalpModel: "HIGH_WR_15M_DUAL",
      targetNetRR: 1.5,
      breakevenAtR: 0.8,
      maxHoldMinutes: 480,
      entryModel: "MARKET_NEXT_OPEN",
      enablePsychologyGuards: true,
      allowMagnetFrontRun: true,
      fridayCutoffUtcHour: 17,
    }),
  },
  {
    id: "H7_SWING_RECOVERED",
    mode: "SWING",
    description: "Locked Phase 4 SWING + Friday 17h UTC cutoff + BE@1.0 + Psych ON",
    overridesForInstrument: (inst) => ({
      ...SWING_BASE_OVERRIDES[inst],
      enablePsychologyGuards: true,
      fridayCutoffUtcHour: 17,
      breakevenAtR: 1.0,
    }),
  },
];

function parseArg(prefix: string, fallback: string): string {
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

function computePilotBoundaries(
  firstMs: number,
  lastMs: number
): { DEV: SplitBoundary; OOS: SplitBoundary } {
  const span = Math.max(0, lastMs - firstMs);
  const devEndMs = firstMs + Math.floor(span * 0.67);
  const oosStartMs = Math.min(lastMs, devEndMs + PILOT_EMBARGO_MS);
  return {
    DEV: {
      name: "DEV",
      startMs: firstMs,
      endMs: devEndMs,
      startIso: new Date(firstMs).toISOString(),
      endIso: new Date(devEndMs).toISOString(),
    },
    OOS: {
      name: "VAL",
      startMs: oosStartMs,
      endMs: lastMs,
      startIso: new Date(oosStartMs).toISOString(),
      endIso: new Date(lastMs).toISOString(),
    },
  };
}

function computeApprovedSubset(trades: readonly SplitTradeRecord[]): ApprovedSubsetMetrics {
  const subset = trades.filter((t) => t.setupGrade === "A+" || t.setupGrade === "A");
  if (subset.length === 0) {
    return {
      trades: 0,
      wins: 0,
      losses: 0,
      breakevens: 0,
      winRatePct: 0,
      expectancyR: 0,
      profitFactor: 0,
      totalNetR: 0,
      avgHoldMinutes: 0,
    };
  }
  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  let totalHold = 0;
  for (const t of subset) {
    totalHold += t.holdMinutes;
    if (t.outcome === "WIN") {
      wins += 1;
      grossWinR += t.netR;
    } else if (t.outcome === "LOSS") {
      losses += 1;
      grossLossR += Math.abs(t.netR);
    } else {
      breakevens += 1;
      if (t.netR >= 0) grossWinR += t.netR;
      else grossLossR += Math.abs(t.netR);
    }
  }
  const totalNetR = grossWinR - grossLossR;
  return {
    trades: subset.length,
    wins,
    losses,
    breakevens,
    winRatePct: Number(((wins / subset.length) * 100).toFixed(1)),
    expectancyR: Number((totalNetR / subset.length).toFixed(3)),
    profitFactor:
      grossLossR > 0 ? Number((grossWinR / grossLossR).toFixed(2)) : grossWinR > 0 ? 99 : 0,
    totalNetR: Number(totalNetR.toFixed(2)),
    avgHoldMinutes: Number((totalHold / subset.length).toFixed(1)),
  };
}

function fmtSigned(n: number, digits = 3, suffix = "R"): string {
  return `${n >= 0 ? "+" : ""}${n.toFixed(digits)}${suffix}`;
}

function fmtAp(m: ApprovedSubsetMetrics): string {
  if (m.trades === 0) return "0t";
  return `${m.trades}t ${m.winRatePct.toFixed(1)}% ${fmtSigned(m.expectancyR)} PF ${m.profitFactor.toFixed(2)}`;
}

function selectBestScalpCandidate(rows: readonly VariantRow[]): VariantRow {
  const candidates = rows.filter((r) => r.spec.id.startsWith("H") && r.spec.mode === "SCALP" && r.spec.id !== "H0_PREV_SCALP_V2");
  const sorted = [...candidates].sort((a, b) => {
    const aHasSample = a.oos1x.trades >= 8 ? 1 : 0;
    const bHasSample = b.oos1x.trades >= 8 ? 1 : 0;
    if (aHasSample !== bHasSample) return bHasSample - aHasSample;
    if (Math.abs(b.oos1x.expectancyR - a.oos1x.expectancyR) > 0.02) {
      return b.oos1x.expectancyR - a.oos1x.expectancyR;
    }
    return b.oos1x.winRatePct - a.oos1x.winRatePct;
  });
  return sorted[0]!;
}

async function main() {
  const startedAt = Date.now();
  loadLocalEnv();
  const riskEnv = getRiskEnvConfig();
  const isDemo = process.argv.includes("--demo");
  const rawDays = Number(parseArg("--days=", "90"));
  const days = Number.isFinite(rawDays) ? Math.max(30, Math.min(730, Math.floor(rawDays))) : 90;
  const rawInst = parseArg("--instrument=", "ALL").toUpperCase();
  const instruments: Instrument[] =
    rawInst === "XAUUSD" || rawInst === "BTCUSD" ? [rawInst] : ["XAUUSD", "BTCUSD"];

  const datasets = new Map<
    Instrument,
    { candles: Candle[]; source: string; shaShort: string }
  >();

  for (const inst of instruments) {
    if (isDemo) {
      const currentMinuteUtc = Math.floor(Date.now() / 60_000) * 60_000;
      const raw = generateRealisticDemoCandles(inst, days + 10, currentMinuteUtc);
      const candles = mergeCanonical1mBars([raw], currentMinuteUtc, inst);
      datasets.set(inst, {
        candles,
        source: `DEMO_SYNTHETIC (${days}d dry-run)`,
        shaShort: "synthetic",
      });
    } else {
      try {
        const loaded = await loadPilotCandles1m(inst, days);
        datasets.set(inst, {
          candles: loaded.candles,
          source: loaded.source,
          shaShort: loaded.shaShort,
        });
        console.log(
          `[ablate-high-wr] Loaded ${inst} (${loaded.source}): ${loaded.candles.length.toLocaleString()} bars`
        );
      } catch (err) {
        if (err instanceof MissingFinageKeyError) {
          console.error(err.message);
          process.exit(1);
        }
        throw err;
      }
    }
  }

  const allInstrumentResults: {
    instrument: Instrument;
    boundaries: { DEV: SplitBoundary; OOS: SplitBoundary };
    rows: VariantRow[];
    bestWinner: VariantRow;
    psychOffOos: SplitEvaluation;
    psychOffDev: SplitEvaluation;
  }[] = [];

  for (const instrument of instruments) {
    const { candles } = datasets.get(instrument)!;
    const boundaries = computePilotBoundaries(
      candles[0].time,
      candles[candles.length - 1].time
    );

    console.log(
      `\n=== High-WR v3 ${days}d Real Benchmark: ${instrument} (DEV ${boundaries.DEV.startIso.slice(0, 10)}..${boundaries.DEV.endIso.slice(0, 10)} | OOS ${boundaries.OOS.startIso.slice(0, 10)}..${boundaries.OOS.endIso.slice(0, 10)}) ===`
    );

    const rows: VariantRow[] = [];
    for (const spec of VARIANTS) {
      const overrides = spec.overridesForInstrument(instrument);
      const riskPct = spec.mode === "SWING" ? riskEnv.swingRiskPct : riskEnv.scalpRiskPct;
      const dev1x = evaluateSplitPartition({
        instrument,
        mode: spec.mode,
        allCandles1m: candles,
        boundary: boundaries.DEV,
        costMultiplier: 1.0,
        initialEquityUsd: riskEnv.accountEquityUsd,
        riskPctOverride: riskPct,
        strategyOverrides: overrides,
      });
      const dev1_5x = evaluateSplitPartition({
        instrument,
        mode: spec.mode,
        allCandles1m: candles,
        boundary: boundaries.DEV,
        costMultiplier: 1.5,
        initialEquityUsd: riskEnv.accountEquityUsd,
        riskPctOverride: riskPct,
        strategyOverrides: overrides,
      });
      const oos1x = evaluateSplitPartition({
        instrument,
        mode: spec.mode,
        allCandles1m: candles,
        boundary: boundaries.OOS,
        costMultiplier: 1.0,
        initialEquityUsd: riskEnv.accountEquityUsd,
        riskPctOverride: riskPct,
        strategyOverrides: overrides,
      });
      const oos1_5x = evaluateSplitPartition({
        instrument,
        mode: spec.mode,
        allCandles1m: candles,
        boundary: boundaries.OOS,
        costMultiplier: 1.5,
        initialEquityUsd: riskEnv.accountEquityUsd,
        riskPctOverride: riskPct,
        strategyOverrides: overrides,
      });

      const row: VariantRow = {
        spec,
        overrides,
        dev1x,
        dev1_5x,
        oos1x,
        oos1_5x,
        dev1xApproved: computeApprovedSubset(dev1x.tradesList),
        oos1xApproved: computeApprovedSubset(oos1x.tradesList),
        oos1_5xApproved: computeApprovedSubset(oos1_5x.tradesList),
      };
      rows.push(row);

      console.log(
        `  ${spec.id.padEnd(23)} | DEV1x: ${String(dev1x.trades).padStart(3)}t ${dev1x.winRatePct.toFixed(1)}% ${fmtSigned(dev1x.expectancyR)} PF=${dev1x.profitFactor.toFixed(2)} | OOS1x: ${String(oos1x.trades).padStart(3)}t ${oos1x.winRatePct.toFixed(1)}% ${fmtSigned(oos1x.expectancyR)} PF=${oos1x.profitFactor.toFixed(2)} DD=${oos1x.maxDrawdownPct.toFixed(1)}% | OOS1.5x: ${String(oos1_5x.trades).padStart(3)}t ${oos1_5x.winRatePct.toFixed(1)}% ${fmtSigned(oos1_5x.expectancyR)} | A+/A: ${fmtAp(row.oos1xApproved)}`
      );
    }

    const bestWinner = selectBestScalpCandidate(rows);
    const psychOffOverrides: StrategyExperimentConfig = {
      ...bestWinner.overrides,
      enablePsychologyGuards: false,
    };
    const psychOffDev = evaluateSplitPartition({
      instrument,
      mode: bestWinner.spec.mode,
      allCandles1m: candles,
      boundary: boundaries.DEV,
      costMultiplier: 1.0,
      initialEquityUsd: riskEnv.accountEquityUsd,
      riskPctOverride: riskEnv.scalpRiskPct,
      strategyOverrides: psychOffOverrides,
    });
    const psychOffOos = evaluateSplitPartition({
      instrument,
      mode: bestWinner.spec.mode,
      allCandles1m: candles,
      boundary: boundaries.OOS,
      costMultiplier: 1.0,
      initialEquityUsd: riskEnv.accountEquityUsd,
      riskPctOverride: riskEnv.scalpRiskPct,
      strategyOverrides: psychOffOverrides,
    });

    console.log(
      `\n  [Psychology Impact on ${bestWinner.spec.id} (${instrument}) OOS 1.0x]`
    );
    console.log(
      `    Psych OFF: ${psychOffOos.trades}t WR=${psychOffOos.winRatePct.toFixed(1)}% Exp=${fmtSigned(psychOffOos.expectancyR)} PF=${psychOffOos.profitFactor.toFixed(2)} DD=${psychOffOos.maxDrawdownPct.toFixed(2)}%`
    );
    console.log(
      `    Psych ON : ${bestWinner.oos1x.trades}t WR=${bestWinner.oos1x.winRatePct.toFixed(1)}% Exp=${fmtSigned(bestWinner.oos1x.expectancyR)} PF=${bestWinner.oos1x.profitFactor.toFixed(2)} DD=${bestWinner.oos1x.maxDrawdownPct.toFixed(2)}% | Blocked=${bestWinner.oos1x.totalPsychBlocked} (${JSON.stringify(bestWinner.oos1x.psychBlocksByReason)})`
    );

    allInstrumentResults.push({
      instrument,
      boundaries,
      rows,
      bestWinner,
      psychOffOos,
      psychOffDev,
    });
  }

  const reportsDir = path.join(process.cwd(), "reports");
  fs.mkdirSync(reportsDir, { recursive: true });
  const now = new Date();
  const dateStamp = now.toISOString().slice(0, 10);
  const outName = isDemo
    ? `high-wr-pilot-${days}d-demo-${dateStamp}.md`
    : `high-wr-pilot-${days}d-${dateStamp}.md`;
  const outPath = path.join(reportsDir, outName);

  const md: string[] = [];
  md.push(`# High-WR 15m Engine v3 & Psychology Guardrails — ${days}-Day Pilot Benchmark`);
  md.push("");
  md.push(`- **Generated At:** ${now.toISOString()}`);
  md.push(`- **Split:** DEV 67% / 48h Embargo / OOS 33%`);
  md.push(`- **Runtime:** ${Date.now() - startedAt} ms`);
  md.push("");

  for (const ar of allInstrumentResults) {
    md.push(`## ${ar.instrument} — H0..H7 Ablation Matrix`);
    md.push("");
    md.push(
      "| Variant | Split | Cost | Trades | Wins | BE | Losses | WR% | Exp R | PF | Total R | Max DD% | A+/A Subset |"
    );
    md.push(
      "| :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |"
    );
    for (const r of ar.rows) {
      const pairs: [string, string, SplitEvaluation, ApprovedSubsetMetrics][] = [
        ["DEV", "1.0x", r.dev1x, r.dev1xApproved],
        ["DEV", "1.5x", r.dev1_5x, computeApprovedSubset(r.dev1_5x.tradesList)],
        ["OOS", "1.0x", r.oos1x, r.oos1xApproved],
        ["OOS", "1.5x", r.oos1_5x, r.oos1_5xApproved],
      ];
      for (const [sp, ct, ev, ap] of pairs) {
        md.push(
          `| \`${r.spec.id}\` | ${sp} | ${ct} | ${ev.trades} | ${ev.wins} | ${ev.breakevens} | ${ev.losses} | ${ev.winRatePct.toFixed(1)}% | ${fmtSigned(ev.expectancyR)} | ${ev.profitFactor.toFixed(2)} | ${fmtSigned(ev.totalNetR, 2)} | ${ev.maxDrawdownPct.toFixed(2)}% | ${fmtAp(ap)} |`
        );
      }
    }
    md.push("");
    md.push(`### Psychology Guardrails ON vs OFF (${ar.instrument} — \`${ar.bestWinner.spec.id}\` OOS 1.0x)`);
    md.push("");
    md.push("| Setting | Trades | WR% | Exp R | PF | Max DD% | Total R | Psych Blocked |");
    md.push("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |");
    md.push(
      `| OFF | ${ar.psychOffOos.trades} | ${ar.psychOffOos.winRatePct.toFixed(1)}% | ${fmtSigned(ar.psychOffOos.expectancyR)} | ${ar.psychOffOos.profitFactor.toFixed(2)} | ${ar.psychOffOos.maxDrawdownPct.toFixed(2)}% | ${fmtSigned(ar.psychOffOos.totalNetR, 2)} | 0 |`
    );
    const onOos = ar.bestWinner.oos1x;
    const blockStr = Object.entries(onOos.psychBlocksByReason)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    md.push(
      `| ON | ${onOos.trades} | ${onOos.winRatePct.toFixed(1)}% | ${fmtSigned(onOos.expectancyR)} | ${onOos.profitFactor.toFixed(2)} | ${onOos.maxDrawdownPct.toFixed(2)}% | ${fmtSigned(onOos.totalNetR, 2)} | ${onOos.totalPsychBlocked} (${blockStr || "none"}) |`
    );
    md.push("");
  }

  const jsonPayload = {
    schemaVersion: "3.0.0",
    generatedAtIso: now.toISOString(),
    days,
    isDemo,
    results: allInstrumentResults.map((ar) => ({
      instrument: ar.instrument,
      bestWinnerId: ar.bestWinner.spec.id,
      bestWinnerOverrides: ar.bestWinner.overrides,
      variants: ar.rows.map((r) => ({
        id: r.spec.id,
        mode: r.spec.mode,
        dev1x: {
          trades: r.dev1x.trades,
          wins: r.dev1x.wins,
          breakevens: r.dev1x.breakevens,
          winRatePct: r.dev1x.winRatePct,
          expectancyR: r.dev1x.expectancyR,
          profitFactor: r.dev1x.profitFactor,
          totalNetR: r.dev1x.totalNetR,
          maxDrawdownPct: r.dev1x.maxDrawdownPct,
        },
        dev1_5x: {
          trades: r.dev1_5x.trades,
          winRatePct: r.dev1_5x.winRatePct,
          expectancyR: r.dev1_5x.expectancyR,
          profitFactor: r.dev1_5x.profitFactor,
        },
        oos1x: {
          trades: r.oos1x.trades,
          wins: r.oos1x.wins,
          breakevens: r.oos1x.breakevens,
          winRatePct: r.oos1x.winRatePct,
          expectancyR: r.oos1x.expectancyR,
          profitFactor: r.oos1x.profitFactor,
          totalNetR: r.oos1x.totalNetR,
          maxDrawdownPct: r.oos1x.maxDrawdownPct,
          approved: r.oos1xApproved,
        },
        oos1_5x: {
          trades: r.oos1_5x.trades,
          winRatePct: r.oos1_5x.winRatePct,
          expectancyR: r.oos1_5x.expectancyR,
          profitFactor: r.oos1_5x.profitFactor,
          approved: r.oos1_5xApproved,
        },
      })),
      psychologyImpactOos: {
        off: {
          trades: ar.psychOffOos.trades,
          winRatePct: ar.psychOffOos.winRatePct,
          expectancyR: ar.psychOffOos.expectancyR,
          profitFactor: ar.psychOffOos.profitFactor,
          maxDrawdownPct: ar.psychOffOos.maxDrawdownPct,
        },
        on: {
          trades: ar.bestWinner.oos1x.trades,
          winRatePct: ar.bestWinner.oos1x.winRatePct,
          expectancyR: ar.bestWinner.oos1x.expectancyR,
          profitFactor: ar.bestWinner.oos1x.profitFactor,
          maxDrawdownPct: ar.bestWinner.oos1x.maxDrawdownPct,
          totalPsychBlocked: ar.bestWinner.oos1x.totalPsychBlocked,
          psychBlocksByReason: ar.bestWinner.oos1x.psychBlocksByReason,
        },
      },
      psychologyImpactDev: {
        off: {
          trades: ar.psychOffDev.trades,
          winRatePct: ar.psychOffDev.winRatePct,
          expectancyR: ar.psychOffDev.expectancyR,
          profitFactor: ar.psychOffDev.profitFactor,
          maxDrawdownPct: ar.psychOffDev.maxDrawdownPct,
        },
        on: {
          trades: ar.bestWinner.dev1x.trades,
          winRatePct: ar.bestWinner.dev1x.winRatePct,
          expectancyR: ar.bestWinner.dev1x.expectancyR,
          profitFactor: ar.bestWinner.dev1x.profitFactor,
          maxDrawdownPct: ar.bestWinner.dev1x.maxDrawdownPct,
          totalPsychBlocked: ar.bestWinner.dev1x.totalPsychBlocked,
          psychBlocksByReason: ar.bestWinner.dev1x.psychBlocksByReason,
        },
      },
    })),
  };

  md.push("## Structured JSON Appendix");
  md.push("");
  md.push("```json");
  md.push(JSON.stringify(jsonPayload, null, 2));
  md.push("```");
  md.push("");

  fs.writeFileSync(outPath, md.join("\n"), "utf-8");
  console.log(`\n[ablate-high-wr] Saved benchmark report -> ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
