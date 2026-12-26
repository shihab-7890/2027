/**
 * Scalp Engine v2 — Fast 90-Day Pilot Benchmark (DEV 67% / OOS 33%, 48h Embargo).
 * Automatically uses existing local archive if present, otherwise fast Finage REST + SQLite cache.
 *
 * Usage:
 *   npm run ablate:scalp-v2 -- --days=90
 *   npm run ablate:scalp-v2:demo -- --days=90
 */
import fs from "node:fs";
import path from "node:path";
import type { Candle, Instrument, StrategyExperimentConfig } from "../core/types";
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

interface ScalpVariantSpec {
  id: string;
  description: string;
  usesLimit: boolean;
  overrides: StrategyExperimentConfig;
}

interface ApprovedSubsetMetrics {
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  expectancyR: number;
  profitFactor: number;
  totalNetR: number;
  avgHoldMinutes: number;
}

interface VariantPilotRow {
  spec: ScalpVariantSpec;
  dev1x: SplitEvaluation;
  dev1_5x: SplitEvaluation;
  oos1x: SplitEvaluation;
  oos1_5x: SplitEvaluation;
  dev1xApproved: ApprovedSubsetMetrics;
  dev1_5xApproved: ApprovedSubsetMetrics;
  oos1xApproved: ApprovedSubsetMetrics;
  oos1_5xApproved: ApprovedSubsetMetrics;
}

const SCALP_VARIANTS: ScalpVariantSpec[] = [
  {
    id: "S0_V1_BASELINE",
    description: "EXTERNAL_SWEEP_V1 (Phase 2 baseline)",
    usesLimit: false,
    overrides: {},
  },
  {
    id: "S1_REV_TIGHT_15R_MKT",
    description: "REVERSAL_TIGHT_15R + MARKET_NEXT_OPEN",
    usesLimit: false,
    overrides: {
      scalpModel: "REVERSAL_TIGHT_15R",
      entryModel: "MARKET_NEXT_OPEN",
    },
  },
  {
    id: "S2_REV_TIGHT_15R_LIM",
    description: "REVERSAL_TIGHT_15R + LIMIT_BODY_MIDPOINT (10m expiry)",
    usesLimit: true,
    overrides: {
      scalpModel: "REVERSAL_TIGHT_15R",
      entryModel: "LIMIT_BODY_MIDPOINT",
      limitExpiryTriggerBars: 2,
    },
  },
  {
    id: "S3_TREND_PB_16R_MKT",
    description: "TREND_PULLBACK_FVG + 1.6R target + MARKET_NEXT_OPEN",
    usesLimit: false,
    overrides: {
      scalpModel: "TREND_PULLBACK_FVG",
      scalpTargetR: 1.6,
      entryModel: "MARKET_NEXT_OPEN",
    },
  },
  {
    id: "S4_TREND_PB_16R_LIM",
    description: "TREND_PULLBACK_FVG + 1.6R target + LIMIT_BODY_MIDPOINT (10m expiry)",
    usesLimit: true,
    overrides: {
      scalpModel: "TREND_PULLBACK_FVG",
      scalpTargetR: 1.6,
      entryModel: "LIMIT_BODY_MIDPOINT",
      limitExpiryTriggerBars: 2,
    },
  },
  {
    id: "S5_TREND_PB_20R_MKT",
    description: "TREND_PULLBACK_FVG + 2.0R target + MARKET_NEXT_OPEN",
    usesLimit: false,
    overrides: {
      scalpModel: "TREND_PULLBACK_FVG",
      scalpTargetR: 2.0,
      entryModel: "MARKET_NEXT_OPEN",
    },
  },
  {
    id: "S6_TREND_PB_20R_LIM",
    description: "TREND_PULLBACK_FVG + 2.0R target + LIMIT_BODY_MIDPOINT (10m expiry)",
    usesLimit: true,
    overrides: {
      scalpModel: "TREND_PULLBACK_FVG",
      scalpTargetR: 2.0,
      entryModel: "LIMIT_BODY_MIDPOINT",
      limitExpiryTriggerBars: 2,
    },
  },
  {
    id: "S7_HYBRID_DUAL_LIM",
    description: "HYBRID_DUAL_SCALP + 1.8R target + LIMIT_BODY_MIDPOINT (10m expiry)",
    usesLimit: true,
    overrides: {
      scalpModel: "HYBRID_DUAL_SCALP",
      scalpTargetR: 1.8,
      entryModel: "LIMIT_BODY_MIDPOINT",
      limitExpiryTriggerBars: 2,
    },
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
      winRatePct: 0,
      expectancyR: 0,
      profitFactor: 0,
      totalNetR: 0,
      avgHoldMinutes: 0,
    };
  }
  let wins = 0;
  let losses = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  let totalHold = 0;
  for (const t of subset) {
    totalHold += t.holdMinutes;
    if (t.outcome === "WIN") {
      wins += 1;
      grossWinR += t.netR;
    } else {
      losses += 1;
      grossLossR += Math.abs(t.netR);
    }
  }
  const totalNetR = grossWinR - grossLossR;
  return {
    trades: subset.length,
    wins,
    losses,
    winRatePct: Number(((wins / subset.length) * 100).toFixed(1)),
    expectancyR: Number((totalNetR / subset.length).toFixed(3)),
    profitFactor:
      grossLossR > 0 ? Number((grossWinR / grossLossR).toFixed(2)) : grossWinR > 0 ? 99 : 0,
    totalNetR: Number(totalNetR.toFixed(2)),
    avgHoldMinutes: Number((totalHold / subset.length).toFixed(1)),
  };
}

function tradesPerWeek(ev: SplitEvaluation): number {
  if (ev.tradingDays <= 0) return 0;
  return Number(((ev.trades / ev.tradingDays) * 5).toFixed(2));
}

function fmtSigned(n: number, digits = 3, suffix = "R"): string {
  return `${n >= 0 ? "+" : ""}${n.toFixed(digits)}${suffix}`;
}

function fmtFillRate(ev: SplitEvaluation, usesLimit: boolean): string {
  if (!usesLimit && ev.limitOrdersPlaced === 0) return "-";
  if (ev.limitOrdersPlaced === 0) return "0/0 (0%)";
  return `${ev.limitFillRatePct.toFixed(0)}%`;
}

function fmtApproved(m: ApprovedSubsetMetrics): string {
  if (m.trades === 0) return "0t";
  return `${m.trades}t ${m.winRatePct.toFixed(1)}% / ${fmtSigned(m.expectancyR)} PF ${m.profitFactor.toFixed(2)} (${fmtSigned(m.totalNetR, 2)})`;
}

function compactEval(ev: SplitEvaluation, approved: ApprovedSubsetMetrics) {
  return {
    trades: ev.trades,
    tradesPerWeek: tradesPerWeek(ev),
    fillRatePct: ev.limitOrdersPlaced > 0 ? ev.limitFillRatePct : null,
    winRatePct: ev.winRatePct,
    expectancyR: ev.expectancyR,
    profitFactor: ev.profitFactor,
    totalNetR: ev.totalNetR,
    avgHoldMinutes: ev.avgHoldMinutes,
    approvedOnly: approved,
  };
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
      const raw = generateRealisticDemoCandles(inst, days + 6, currentMinuteUtc);
      const candles = mergeCanonical1mBars([raw], currentMinuteUtc, inst);
      datasets.set(inst, {
        candles,
        source: `DEMO_SYNTHETIC (${days}d dry-run — non-canonical)`,
        shaShort: "synthetic",
      });
      console.log(
        `[scalp-v2] Loaded ${inst} (DEMO_SYNTHETIC ${days}d): ${candles.length.toLocaleString()} bars`
      );
    } else {
      try {
        const loaded = await loadPilotCandles1m(inst, days);
        datasets.set(inst, {
          candles: loaded.candles,
          source: loaded.source,
          shaShort: loaded.shaShort,
        });
        console.log(
          `[scalp-v2] Loaded ${inst} (${loaded.source}): ${loaded.candles.length.toLocaleString()} bars (API chunks=${loaded.chunksFetchedFromApi}, Cache=${loaded.chunksReusedFromCache})`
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

  // Zero Default Drift Check on DEV: undefined vs explicit EXTERNAL_SWEEP_V1
  const driftInst = instruments[0];
  const driftCandles = datasets.get(driftInst)!.candles;
  const driftBounds = computePilotBoundaries(
    driftCandles[0].time,
    driftCandles[driftCandles.length - 1].time
  );
  const driftBase = evaluateSplitPartition({
    instrument: driftInst,
    mode: "SCALP",
    allCandles1m: driftCandles,
    boundary: driftBounds.DEV,
    costMultiplier: 1.0,
    initialEquityUsd: riskEnv.accountEquityUsd,
    riskPctOverride: riskEnv.scalpRiskPct,
  });
  const driftV1 = evaluateSplitPartition({
    instrument: driftInst,
    mode: "SCALP",
    allCandles1m: driftCandles,
    boundary: driftBounds.DEV,
    costMultiplier: 1.0,
    initialEquityUsd: riskEnv.accountEquityUsd,
    riskPctOverride: riskEnv.scalpRiskPct,
    strategyOverrides: { scalpModel: "EXTERNAL_SWEEP_V1" },
  });
  if (driftBase.trades !== driftV1.trades || driftBase.totalNetR !== driftV1.totalNetR) {
    throw new Error("CRITICAL: scalpModel=EXTERNAL_SWEEP_V1 drifted from V1 baseline!");
  }
  console.log(`[scalp-v2] Zero Default Drift assertion PASSED on ${driftInst}:SCALP DEV.`);

  const allResults: {
    instrument: Instrument;
    boundaries: { DEV: SplitBoundary; OOS: SplitBoundary };
    rows: VariantPilotRow[];
  }[] = [];

  for (const instrument of instruments) {
    const { candles } = datasets.get(instrument)!;
    const boundaries = computePilotBoundaries(
      candles[0].time,
      candles[candles.length - 1].time
    );

    console.log(
      `\n=== Scalp v2 ${days}d Pilot: ${instrument}:SCALP (DEV 67% / 48h Embargo / OOS 33%) ===`
    );

    const rows: VariantPilotRow[] = [];
    for (const spec of SCALP_VARIANTS) {
      const dev1x = evaluateSplitPartition({
        instrument,
        mode: "SCALP",
        allCandles1m: candles,
        boundary: boundaries.DEV,
        costMultiplier: 1.0,
        initialEquityUsd: riskEnv.accountEquityUsd,
        riskPctOverride: riskEnv.scalpRiskPct,
        strategyOverrides: spec.overrides,
      });
      const dev1_5x = evaluateSplitPartition({
        instrument,
        mode: "SCALP",
        allCandles1m: candles,
        boundary: boundaries.DEV,
        costMultiplier: 1.5,
        initialEquityUsd: riskEnv.accountEquityUsd,
        riskPctOverride: riskEnv.scalpRiskPct,
        strategyOverrides: spec.overrides,
      });
      const oos1x = evaluateSplitPartition({
        instrument,
        mode: "SCALP",
        allCandles1m: candles,
        boundary: boundaries.OOS,
        costMultiplier: 1.0,
        initialEquityUsd: riskEnv.accountEquityUsd,
        riskPctOverride: riskEnv.scalpRiskPct,
        strategyOverrides: spec.overrides,
      });
      const oos1_5x = evaluateSplitPartition({
        instrument,
        mode: "SCALP",
        allCandles1m: candles,
        boundary: boundaries.OOS,
        costMultiplier: 1.5,
        initialEquityUsd: riskEnv.accountEquityUsd,
        riskPctOverride: riskEnv.scalpRiskPct,
        strategyOverrides: spec.overrides,
      });

      const row: VariantPilotRow = {
        spec,
        dev1x,
        dev1_5x,
        oos1x,
        oos1_5x,
        dev1xApproved: computeApprovedSubset(dev1x.tradesList),
        dev1_5xApproved: computeApprovedSubset(dev1_5x.tradesList),
        oos1xApproved: computeApprovedSubset(oos1x.tradesList),
        oos1_5xApproved: computeApprovedSubset(oos1_5x.tradesList),
      };
      rows.push(row);

      console.log(
        `  ${spec.id.padEnd(20)} | DEV 1x: ${String(dev1x.trades).padStart(3)}t WR=${dev1x.winRatePct.toFixed(1)}% Exp=${fmtSigned(dev1x.expectancyR)} PF=${dev1x.profitFactor.toFixed(2)} | OOS 1x: ${String(oos1x.trades).padStart(3)}t WR=${oos1x.winRatePct.toFixed(1)}% Exp=${fmtSigned(oos1x.expectancyR)} PF=${oos1x.profitFactor.toFixed(2)} | OOS A+/A: ${fmtApproved(row.oos1xApproved)}`
      );
      console.log(
        `  ${"".padEnd(20)} | DEV1.5: ${String(dev1_5x.trades).padStart(3)}t WR=${dev1_5x.winRatePct.toFixed(1)}% Exp=${fmtSigned(dev1_5x.expectancyR)} PF=${dev1_5x.profitFactor.toFixed(2)} | OOS1.5: ${String(oos1_5x.trades).padStart(3)}t WR=${oos1_5x.winRatePct.toFixed(1)}% Exp=${fmtSigned(oos1_5x.expectancyR)} PF=${oos1_5x.profitFactor.toFixed(2)} | OOS1.5 A+/A: ${fmtApproved(row.oos1_5xApproved)}`
      );
    }

    allResults.push({ instrument, boundaries, rows });
  }

  const reportsDir = path.join(process.cwd(), "reports");
  fs.mkdirSync(reportsDir, { recursive: true });
  const now = new Date();
  const dateStamp = now.toISOString().slice(0, 10);
  const outName = isDemo
    ? `scalp-v2-pilot-${days}d-demo-dryrun-${dateStamp}.md`
    : `scalp-v2-pilot-${days}d-${dateStamp}.md`;
  const outPath = path.join(reportsDir, outName);

  const lines: string[] = [];
  lines.push(
    isDemo
      ? `# Scalp Engine v2 — ${days}-Day Pilot Benchmark (SYNTHETIC DEMO DRY-RUN)`
      : `# Scalp Engine v2 — ${days}-Day Real Finage Pilot Benchmark`
  );
  lines.push("");
  lines.push(`- **Generated At:** ${now.toISOString()}`);
  lines.push(`- **Split:** DEV 67% (~${Math.round(days * 0.67)}d) / 48h Embargo / OOS 33% (~${Math.round(days * 0.33)}d)`);
  lines.push(`- **Cost Model:** Passive LIMIT uses maker entry (0 entry slip + 0.02% maker on BTCUSD; 0 entry slip on XAUUSD) + conservative market exit.`);
  lines.push(`- **News Calendar Gating:** Disabled (\`newsEvents: []\`)`);
  lines.push(`- **Runtime:** ${Date.now() - startedAt} ms`);
  lines.push("");

  for (const ar of allResults) {
    lines.push(`## ${ar.instrument}:SCALP`);
    lines.push("");
    lines.push(
      `DEV: \`${ar.boundaries.DEV.startIso.slice(0, 10)}\` → \`${ar.boundaries.DEV.endIso.slice(0, 10)}\` | OOS: \`${ar.boundaries.OOS.startIso.slice(0, 10)}\` → \`${ar.boundaries.OOS.endIso.slice(0, 10)}\``
    );
    lines.push("");
    lines.push(
      "| Variant | Split | Cost | Trades | /Wk | Fill% | WR% | Exp R | PF | Total R | Avg Hold | A+/A Trades | A+/A WR% | A+/A Exp R | A+/A PF | A+/A Total R |"
    );
    lines.push(
      "| :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
    );
    for (const r of ar.rows) {
      const entries: [string, string, SplitEvaluation, ApprovedSubsetMetrics][] = [
        ["DEV", "1.0x", r.dev1x, r.dev1xApproved],
        ["DEV", "1.5x", r.dev1_5x, r.dev1_5xApproved],
        ["OOS", "1.0x", r.oos1x, r.oos1xApproved],
        ["OOS", "1.5x", r.oos1_5x, r.oos1_5xApproved],
      ];
      for (const [split, cost, ev, ap] of entries) {
        lines.push(
          `| \`${r.spec.id}\` | ${split} | ${cost} | ${ev.trades} | ${tradesPerWeek(ev).toFixed(2)} | ${fmtFillRate(ev, r.spec.usesLimit)} | ${ev.winRatePct.toFixed(1)}% | ${fmtSigned(ev.expectancyR)} | ${ev.profitFactor.toFixed(2)} | ${fmtSigned(ev.totalNetR, 2)} | ${ev.avgHoldMinutes.toFixed(0)}m | ${ap.trades} | ${ap.winRatePct.toFixed(1)}% | ${fmtSigned(ap.expectancyR)} | ${ap.profitFactor.toFixed(2)} | ${fmtSigned(ap.totalNetR, 2)} |`
        );
      }
    }
    lines.push("");
  }

  const jsonAppendix = {
    schemaVersion: "2.0.0",
    generatedAtIso: now.toISOString(),
    isDemo,
    days,
    embargoHours: 48,
    datasets: Array.from(datasets.entries()).map(([inst, d]) => ({
      instrument: inst,
      source: d.source,
      sha256Short: d.shaShort,
      bars: d.candles.length,
    })),
    results: allResults.map((ar) => ({
      instrument: ar.instrument,
      variants: ar.rows.map((r) => ({
        id: r.spec.id,
        overrides: r.spec.overrides,
        dev1x: compactEval(r.dev1x, r.dev1xApproved),
        dev1_5x: compactEval(r.dev1_5x, r.dev1_5xApproved),
        oos1x: compactEval(r.oos1x, r.oos1xApproved),
        oos1_5x: compactEval(r.oos1_5x, r.oos1_5xApproved),
      })),
    })),
  };

  lines.push("## Structured JSON Appendix");
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify(jsonAppendix, null, 2));
  lines.push("```");
  lines.push("");

  fs.writeFileSync(outPath, lines.join("\n"), "utf-8");
  console.log(`\n[scalp-v2] Saved report -> ${outPath} (${Date.now() - startedAt} ms)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
