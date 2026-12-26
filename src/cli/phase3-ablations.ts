/**
 * Phase 3 — Regime & Target Geometry Single-Variable Ablations on DEV Split Only.
 *
 * Strict Research Guardrails:
 * 1. Verifies zero default behavior drift (undefined vs {} matches Phase 2 DEV baseline identically).
 * 2. Runs single-variable ablations strictly on DEV (first 50%) at 1.0x & 1.5x costs.
 * 3. Evaluates VAL (next 25%) ONLY ONCE for a final combined candidate if any single lever
 *    passes pre-registered DEV promotion criteria.
 * 4. Keeps HOLDOUT strictly sealed (never evaluated).
 * 5. Keeps manual news-calendar gating disabled (newsEvents: []).
 *
 * Usage:
 *   npm run phase3:ablate
 *   npm run phase3:ablate:demo
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  computeSplitBoundaries,
  EMBARGO_MS,
  evaluateSplitPartition,
  type SplitEvaluation,
} from "../core/validation-splits";
import type { Candle, Instrument, StrategyExperimentConfig, TradingMode } from "../core/types";
import { generateRealisticDemoCandles } from "../data/demo-generator";
import { mergeCanonical1mBars } from "../data/finage-rest";
import { getRiskEnvConfig, loadLocalEnv } from "../lib/env";

type LeverFamily =
  | "BASELINE"
  | "TARGET_GEOMETRY"
  | "HTF_BIAS"
  | "UTC_HOURS"
  | "COMPLETENESS"
  | "DISPLACEMENT";

interface AblationSpec {
  id: string;
  family: LeverFamily;
  description: string;
  appliesTo?: Instrument[];
  overrides: StrategyExperimentConfig;
}

interface AblationDevRow {
  spec: AblationSpec;
  dev1x: SplitEvaluation;
  dev1_5x: SplitEvaluation;
  deltaExp1x: number;
  deltaExp1_5x: number;
  retentionPct: number;
  passedDev: boolean;
  failReason: string;
}

interface CombinedCandidateSummary {
  appliedLevers: string[];
  overrides: StrategyExperimentConfig;
  dev1x: SplitEvaluation;
  dev1_5x: SplitEvaluation;
  deltaDevExp1x: number;
  deltaDevExp1_5x: number;
  valEvaluated: boolean;
  baselineVal1x: SplitEvaluation | null;
  baselineVal1_5x: SplitEvaluation | null;
  candidateVal1x: SplitEvaluation | null;
  candidateVal1_5x: SplitEvaluation | null;
}

const ABLATION_SPECS: AblationSpec[] = [
  {
    id: "baseline",
    family: "BASELINE",
    description: "Exact Phase 2 default (zero overrides)",
    overrides: {},
  },
  // Target geometry levers
  {
    id: "cap_2_0r",
    family: "TARGET_GEOMETRY",
    description: "farTargetCapR = 2.0 (tighter cap for >4R magnets)",
    overrides: { farTargetCapR: 2.0 },
  },
  {
    id: "max_rr_3_0_cap_2_0",
    family: "TARGET_GEOMETRY",
    description: "maxTargetRROverride = 3.0, farTargetCapR = 2.0",
    overrides: { maxTargetRROverride: 3.0, farTargetCapR: 2.0 },
  },
  {
    id: "max_rr_3_5_cap_2_2",
    family: "TARGET_GEOMETRY",
    description: "maxTargetRROverride = 3.5, farTargetCapR = 2.2",
    overrides: { maxTargetRROverride: 3.5, farTargetCapR: 2.2 },
  },
  {
    id: "min_rr_1_5",
    family: "TARGET_GEOMETRY",
    description: "minNetRROverride = 1.5 (lower floor for higher sample power)",
    overrides: { minNetRROverride: 1.5 },
  },
  {
    id: "min_rr_2_2",
    family: "TARGET_GEOMETRY",
    description: "minNetRROverride = 2.2 (stricter cost-buffer floor)",
    overrides: { minNetRROverride: 2.2 },
  },
  // HTF bias filters
  {
    id: "block_neutral_range",
    family: "HTF_BIAS",
    description: "blockNeutralRange = true (skip NEUTRAL_RANGE chop)",
    overrides: { blockNeutralRange: true },
  },
  {
    id: "require_htf_aligned",
    family: "HTF_BIAS",
    description: "requireHtfAligned = true (only trade with HTF bias)",
    overrides: { requireHtfAligned: true },
  },
  // UTC hour whipsaw filters
  {
    id: "exclude_13_14_utc",
    family: "UTC_HOURS",
    description: "excludeUtcHours = [13, 14] (skip XAU NY Open whipsaw)",
    appliesTo: ["XAUUSD"],
    overrides: { excludeUtcHours: [13, 14] },
  },
  {
    id: "align_13_14_utc",
    family: "UTC_HOURS",
    description: "requireHtfAlignedUtcHours = [13, 14] (require HTF alignment during NY Open)",
    overrides: { requireHtfAlignedUtcHours: [13, 14] },
  },
  // Bar completeness tolerance
  {
    id: "completeness_0_80",
    family: "COMPLETENESS",
    description: "minBarCompleteness = 0.80 (<=1 missing non-final min on 5m, <=3 on 15m)",
    overrides: { minBarCompleteness: 0.8 },
  },
  {
    id: "completeness_0_85",
    family: "COMPLETENESS",
    description: "minBarCompleteness = 0.85",
    overrides: { minBarCompleteness: 0.85 },
  },
  // Displacement threshold levers
  {
    id: "body_ratio_0_65",
    family: "DISPLACEMENT",
    description: "minBodyRatio = 0.65 (cleaner directional displacement candles)",
    overrides: { minBodyRatio: 0.65 },
  },
  {
    id: "body_atr_0_55",
    family: "DISPLACEMENT",
    description: "minBodyAtrMult = 0.55 (looser ATR body floor to test sample lift)",
    overrides: { minBodyAtrMult: 0.55 },
  },
  {
    id: "body_atr_0_85",
    family: "DISPLACEMENT",
    description: "minBodyAtrMult = 0.85 (stronger impulse required)",
    overrides: { minBodyAtrMult: 0.85 },
  },
];

function parseArg(prefix: string, fallback: string): string {
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

function loadDataset(instrument: Instrument, isDemo: boolean, demoDays: number): {
  candles: Candle[];
  source: string;
  shaShort: string;
} {
  const currentMinuteUtc = Math.floor(Date.now() / 60_000) * 60_000;
  const filePath = path.join(process.cwd(), "data", `${instrument.toLowerCase()}_1m.jsonl.gz`);
  if (!isDemo && fs.existsSync(filePath)) {
    const gz = fs.readFileSync(filePath);
    const shaShort = crypto.createHash("sha256").update(gz).digest("hex").slice(0, 16);
    const text = zlib.gunzipSync(gz).toString("utf-8");
    const raw: Candle[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as Candle;
        if (Number.isFinite(parsed.time) && Number.isFinite(parsed.close)) {
          raw.push(parsed);
        }
      } catch {
        // Ignore malformed line
      }
    }
    return {
      candles: mergeCanonical1mBars([raw], currentMinuteUtc, instrument),
      source: `LOCAL_FINAGE_FILE (${path.basename(filePath)})`,
      shaShort,
    };
  }
  const raw = generateRealisticDemoCandles(instrument, demoDays, currentMinuteUtc);
  return {
    candles: mergeCanonical1mBars([raw], currentMinuteUtc, instrument),
    source: `DEMO_SYNTHETIC (${demoDays}d)`,
    shaShort: "synthetic",
  };
}

function compactSplit(ev: SplitEvaluation | null) {
  if (!ev) return null;
  return {
    split: ev.split,
    trades: ev.trades,
    wins: ev.wins,
    losses: ev.losses,
    winRatePct: ev.winRatePct,
    wilson95LowPct: ev.wilson95LowPct,
    wilson95HighPct: ev.wilson95HighPct,
    expectancyR: ev.expectancyR,
    totalNetR: ev.totalNetR,
    profitFactor: ev.profitFactor,
    maxDrawdownPct: ev.maxDrawdownPct,
    avgHoldMinutes: ev.avgHoldMinutes,
  };
}

function fmtSigned(n: number, digits = 3, suffix = "R"): string {
  return `${n >= 0 ? "+" : ""}${n.toFixed(digits)}${suffix}`;
}

function main() {
  const startedAt = Date.now();
  loadLocalEnv();
  const riskEnv = getRiskEnvConfig();
  const isDemo = process.argv.includes("--demo");
  const rawDays = Number(parseArg("--days=", "180"));
  const demoDays = Number.isFinite(rawDays) ? Math.max(30, Math.min(730, Math.floor(rawDays))) : 180;

  const rawInst = parseArg("--instrument=", "ALL").toUpperCase();
  const instruments: Instrument[] =
    rawInst === "XAUUSD" || rawInst === "BTCUSD" ? [rawInst] : ["XAUUSD", "BTCUSD"];
  const rawMode = parseArg("--mode=", "ALL").toUpperCase();
  const modes: TradingMode[] =
    rawMode === "SCALP" || rawMode === "SWING" ? [rawMode] : ["SCALP", "SWING"];
  const mergeCache = process.argv.includes("--merge-cache");

  const reportsDir = path.join(process.cwd(), "reports");
  fs.mkdirSync(reportsDir, { recursive: true });
  const cachePath = path.join(reportsDir, ".phase3-cache.json");

  const datasets = new Map<Instrument, { candles: Candle[]; source: string; shaShort: string }>();
  for (const inst of instruments) {
    const loaded = loadDataset(inst, isDemo, demoDays);
    datasets.set(inst, loaded);
    console.log(
      `[phase3] Loaded ${inst} (${loaded.source}): ${loaded.candles.length.toLocaleString()} bars`
    );
  }

  // Zero Default Behavior Drift Check (DEV split with undefined vs {} overrides)
  const driftInst = instruments[0];
  const driftCandles = datasets.get(driftInst)!.candles;
  const driftBounds = computeSplitBoundaries(
    driftCandles[0].time,
    driftCandles[driftCandles.length - 1].time,
    EMBARGO_MS
  );
  const baseCheck = evaluateSplitPartition({
    instrument: driftInst,
    mode: modes[0],
    allCandles1m: driftCandles,
    boundary: driftBounds.DEV,
    costMultiplier: 1.0,
    initialEquityUsd: riskEnv.accountEquityUsd,
    riskPctOverride: modes[0] === "SCALP" ? riskEnv.scalpRiskPct : riskEnv.swingRiskPct,
  });
  const emptyCheck = evaluateSplitPartition({
    instrument: driftInst,
    mode: modes[0],
    allCandles1m: driftCandles,
    boundary: driftBounds.DEV,
    costMultiplier: 1.0,
    initialEquityUsd: riskEnv.accountEquityUsd,
    riskPctOverride: modes[0] === "SCALP" ? riskEnv.scalpRiskPct : riskEnv.swingRiskPct,
    strategyOverrides: {},
  });
  if (JSON.stringify(compactSplit(baseCheck)) !== JSON.stringify(compactSplit(emptyCheck))) {
    throw new Error("CRITICAL: Default strategyOverrides={} drifted from Phase 2 DEV baseline!");
  }
  console.log(`[phase3] Zero Default Drift assertion PASSED on ${driftInst}:${modes[0]} DEV.`);

  const profileReports: {
    instrument: Instrument;
    mode: TradingMode;
    rows: AblationDevRow[];
    combined: CombinedCandidateSummary | null;
  }[] = [];

  for (const instrument of instruments) {
    const { candles } = datasets.get(instrument)!;
    const boundaries = computeSplitBoundaries(
      candles[0].time,
      candles[candles.length - 1].time,
      EMBARGO_MS
    );

    for (const mode of modes) {
      const riskPct = mode === "SCALP" ? riskEnv.scalpRiskPct : riskEnv.swingRiskPct;
      console.log(`\n=== Phase 3 DEV Ablations: ${instrument} / ${mode} (HOLDOUT SEALED) ===`);

      const applicable = ABLATION_SPECS.filter(
        (s) => !s.appliesTo || s.appliesTo.includes(instrument)
      );

      let baselineDev1x: SplitEvaluation | null = null;
      let baselineDev1_5x: SplitEvaluation | null = null;
      const rows: AblationDevRow[] = [];

      for (const spec of applicable) {
        const dev1x = evaluateSplitPartition({
          instrument,
          mode,
          allCandles1m: candles,
          boundary: boundaries.DEV,
          costMultiplier: 1.0,
          initialEquityUsd: riskEnv.accountEquityUsd,
          riskPctOverride: riskPct,
          strategyOverrides: spec.overrides,
        });
        const dev1_5x = evaluateSplitPartition({
          instrument,
          mode,
          allCandles1m: candles,
          boundary: boundaries.DEV,
          costMultiplier: 1.5,
          initialEquityUsd: riskEnv.accountEquityUsd,
          riskPctOverride: riskPct,
          strategyOverrides: spec.overrides,
        });

        if (spec.id === "baseline") {
          baselineDev1x = dev1x;
          baselineDev1_5x = dev1_5x;
        }

        const base1x = baselineDev1x!;
        const base1_5x = baselineDev1_5x!;
        const deltaExp1x = Number((dev1x.expectancyR - base1x.expectancyR).toFixed(3));
        const deltaExp1_5x = Number((dev1_5x.expectancyR - base1_5x.expectancyR).toFixed(3));
        const retentionPct =
          base1x.trades > 0 ? Number(((dev1x.trades / base1x.trades) * 100).toFixed(1)) : 100;

        // Pre-registered DEV promotion criteria
        const minTradesRequired = Math.max(8, Math.floor(base1x.trades * 0.5));
        let passedDev = false;
        let failReason = "-";
        if (spec.id === "baseline") {
          failReason = "Reference baseline";
        } else if (dev1x.trades < minTradesRequired) {
          failReason = `Too few DEV trades (${dev1x.trades} < ${minTradesRequired})`;
        } else if (deltaExp1x < 0.03) {
          failReason = `DEV 1.0x dExp ${fmtSigned(deltaExp1x)} < +0.030R`;
        } else if (deltaExp1_5x < 0.03) {
          failReason = `DEV 1.5x dExp ${fmtSigned(deltaExp1_5x)} < +0.030R`;
        } else {
          passedDev = true;
          failReason = "PASSED DEV (>=+0.03R at 1.0x & 1.5x)";
        }

        rows.push({
          spec,
          dev1x,
          dev1_5x,
          deltaExp1x,
          deltaExp1_5x,
          retentionPct,
          passedDev,
          failReason,
        });

        console.log(
          `  [${passedDev ? "PASS" : "SKIP"}] ${spec.id.padEnd(20)} | 1.0x: ${String(dev1x.trades).padStart(3)}t WR=${dev1x.winRatePct.toFixed(1).padStart(5)}% Exp=${fmtSigned(dev1x.expectancyR)} (d=${fmtSigned(deltaExp1x)}) PF=${dev1x.profitFactor.toFixed(2)} | 1.5x: Exp=${fmtSigned(dev1_5x.expectancyR)} (d=${fmtSigned(deltaExp1_5x)})`
        );
      }

      // Build single combined candidate from at most top passing lever per non-overlapping family
      const winnersByFamily = new Map<LeverFamily, AblationDevRow>();
      for (const r of rows) {
        if (!r.passedDev) continue;
        const prev = winnersByFamily.get(r.spec.family);
        if (!prev || r.deltaExp1_5x > prev.deltaExp1_5x) {
          winnersByFamily.set(r.spec.family, r);
        }
      }

      let combined: CombinedCandidateSummary | null = null;
      if (winnersByFamily.size > 0 && baselineDev1x && baselineDev1_5x) {
        const appliedLevers: string[] = [];
        const mergedOverrides: StrategyExperimentConfig = {};
        for (const r of winnersByFamily.values()) {
          appliedLevers.push(r.spec.id);
          Object.assign(mergedOverrides, r.spec.overrides);
        }

        const combDev1x = evaluateSplitPartition({
          instrument,
          mode,
          allCandles1m: candles,
          boundary: boundaries.DEV,
          costMultiplier: 1.0,
          initialEquityUsd: riskEnv.accountEquityUsd,
          riskPctOverride: riskPct,
          strategyOverrides: mergedOverrides,
        });
        const combDev1_5x = evaluateSplitPartition({
          instrument,
          mode,
          allCandles1m: candles,
          boundary: boundaries.DEV,
          costMultiplier: 1.5,
          initialEquityUsd: riskEnv.accountEquityUsd,
          riskPctOverride: riskPct,
          strategyOverrides: mergedOverrides,
        });

        const deltaDevExp1x = Number((combDev1x.expectancyR - baselineDev1x.expectancyR).toFixed(3));
        const deltaDevExp1_5x = Number(
          (combDev1_5x.expectancyR - baselineDev1_5x.expectancyR).toFixed(3)
        );
        const minCombTrades = Math.max(8, Math.floor(baselineDev1x.trades * 0.45));
        const combOkOnDev =
          deltaDevExp1x > 0 && deltaDevExp1_5x > 0 && combDev1x.trades >= minCombTrades;

        let baselineVal1x: SplitEvaluation | null = null;
        let baselineVal1_5x: SplitEvaluation | null = null;
        let candidateVal1x: SplitEvaluation | null = null;
        let candidateVal1_5x: SplitEvaluation | null = null;

        if (combOkOnDev) {
          baselineVal1x = evaluateSplitPartition({
            instrument,
            mode,
            allCandles1m: candles,
            boundary: boundaries.VAL,
            costMultiplier: 1.0,
            initialEquityUsd: riskEnv.accountEquityUsd,
            riskPctOverride: riskPct,
          });
          baselineVal1_5x = evaluateSplitPartition({
            instrument,
            mode,
            allCandles1m: candles,
            boundary: boundaries.VAL,
            costMultiplier: 1.5,
            initialEquityUsd: riskEnv.accountEquityUsd,
            riskPctOverride: riskPct,
          });
          candidateVal1x = evaluateSplitPartition({
            instrument,
            mode,
            allCandles1m: candles,
            boundary: boundaries.VAL,
            costMultiplier: 1.0,
            initialEquityUsd: riskEnv.accountEquityUsd,
            riskPctOverride: riskPct,
            strategyOverrides: mergedOverrides,
          });
          candidateVal1_5x = evaluateSplitPartition({
            instrument,
            mode,
            allCandles1m: candles,
            boundary: boundaries.VAL,
            costMultiplier: 1.5,
            initialEquityUsd: riskEnv.accountEquityUsd,
            riskPctOverride: riskPct,
            strategyOverrides: mergedOverrides,
          });
          console.log(
            `  => COMBINED [${appliedLevers.join(" + ")}] | DEV 1.0x: ${combDev1x.trades}t ${fmtSigned(combDev1x.expectancyR)} (PF ${combDev1x.profitFactor}) | VAL 1.0x: ${candidateVal1x.trades}t ${fmtSigned(candidateVal1x.expectancyR)} vs Base ${fmtSigned(baselineVal1x.expectancyR)} | VAL 1.5x: ${candidateVal1_5x.trades}t ${fmtSigned(candidateVal1_5x.expectancyR)} vs Base ${fmtSigned(baselineVal1_5x.expectancyR)}`
          );
        } else {
          console.log(
            `  => COMBINED [${appliedLevers.join(" + ")}] did not pass DEV gate (${combDev1x.trades}t, 1.0x d=${fmtSigned(deltaDevExp1x)}, 1.5x d=${fmtSigned(deltaDevExp1_5x)}) — VAL NOT RUN.`
          );
        }

        combined = {
          appliedLevers,
          overrides: mergedOverrides,
          dev1x: combDev1x,
          dev1_5x: combDev1_5x,
          deltaDevExp1x,
          deltaDevExp1_5x,
          valEvaluated: combOkOnDev,
          baselineVal1x,
          baselineVal1_5x,
          candidateVal1x,
          candidateVal1_5x,
        };
      } else {
        console.log(`  => NO SINGLE LEVER PASSED DEV CRITERIA — VAL UNTOUCHED, HOLDOUT SEALED.`);
      }

      profileReports.push({ instrument, mode, rows, combined });
    }
  }

  // Load cached results from earlier instrument run when --merge-cache is active
  type SerializedProfileReport = {
    instrument: Instrument;
    mode: TradingMode;
    rows: AblationDevRow[];
    combined: CombinedCandidateSummary | null;
  };
  type CachedBundle = {
    datasets: Record<string, { instrument: Instrument; source: string; sha256Short: string; barCount: number }>;
    profiles: Record<string, SerializedProfileReport>;
  };

  let bundle: CachedBundle = { datasets: {}, profiles: {} };
  if (mergeCache && fs.existsSync(cachePath)) {
    try {
      bundle = JSON.parse(fs.readFileSync(cachePath, "utf-8")) as CachedBundle;
    } catch {
      bundle = { datasets: {}, profiles: {} };
    }
  }
  for (const [inst, d] of datasets.entries()) {
    bundle.datasets[inst] = {
      instrument: inst,
      source: d.source,
      sha256Short: d.shaShort,
      barCount: d.candles.length,
    };
  }
  for (const pr of profileReports) {
    bundle.profiles[`${pr.instrument}:${pr.mode}`] = pr;
  }
  if (mergeCache) {
    fs.writeFileSync(cachePath, JSON.stringify(bundle), "utf-8");
  }

  const orderedProfileKeys = [
    "XAUUSD:SCALP",
    "XAUUSD:SWING",
    "BTCUSD:SCALP",
    "BTCUSD:SWING",
  ];
  const mergedReports: SerializedProfileReport[] = mergeCache
    ? orderedProfileKeys
        .map((k) => bundle.profiles[k])
        .filter((x): x is SerializedProfileReport => Boolean(x))
    : profileReports;
  const mergedDatasets = mergeCache
    ? Object.values(bundle.datasets)
    : Array.from(datasets.entries()).map(([inst, d]) => ({
        instrument: inst,
        source: d.source,
        sha256Short: d.shaShort,
        barCount: d.candles.length,
      }));

  // Export Phase 3 Markdown Report
  const now = new Date();
  const dateStamp = now.toISOString().slice(0, 10);
  const outPath = path.join(reportsDir, `phase3-ablations-${dateStamp}.md`);

  const lines: string[] = [];
  lines.push("# Finage Desk Phase 3 — Regime & Target Geometry Ablation Report (DEV-Only)");
  lines.push("");
  lines.push(`- **Generated At:** ${now.toISOString()}`);
  lines.push(`- **Source Mode:** ${isDemo ? "DEMO_SYNTHETIC" : "LOCAL_FINAGE_ARCHIVE"} (News Gating: **DISABLED**, zero default drift verified)`);
  lines.push(`- **Holdout Policy:** **SEALED (never evaluated in Phase 3)**`);
  lines.push(`- **Promotion Gate:** Single levers must improve DEV Expectancy by \`>= +0.030R\` at BOTH \`1.0x\` & \`1.5x\` costs while retaining \`>= max(8, 50% baseline)\` DEV trades. \`VAL\` runs strictly once per combined winner (if any).`);
  lines.push(`- **Total Runtime:** ${Date.now() - startedAt} ms`);
  lines.push("");

  for (const pr of mergedReports) {
    lines.push(`## ${pr.instrument} — ${pr.mode}`);
    lines.push("");
    lines.push("| Lever ID | Family | 1.0x Tr | Ret% | 1.0x WR | 1.0x Exp R | dExp 1.0x | 1.0x PF | 1.5x Exp R | dExp 1.5x | 1.5x PF | Verdict |");
    lines.push("| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |");
    for (const r of pr.rows) {
      lines.push(
        `| \`${r.spec.id}\` | ${r.spec.family} | ${r.dev1x.trades} | ${r.retentionPct.toFixed(0)}% | ${r.dev1x.winRatePct.toFixed(1)}% | ${fmtSigned(r.dev1x.expectancyR)} | ${fmtSigned(r.deltaExp1x)} | ${r.dev1x.profitFactor.toFixed(2)} | ${fmtSigned(r.dev1_5x.expectancyR)} | ${fmtSigned(r.deltaExp1_5x)} | ${r.dev1_5x.profitFactor.toFixed(2)} | ${r.passedDev ? "**PASS**" : r.failReason} |`
      );
    }
    lines.push("");

    if (pr.combined) {
      lines.push(`### Final Combined Candidate (${pr.combined.appliedLevers.join(" + ")})`);
      lines.push("");
      lines.push(`- Overrides JSON: \`${JSON.stringify(pr.combined.overrides)}\``);
      lines.push(`- **DEV 1.0x:** ${pr.combined.dev1x.trades}t, WR ${pr.combined.dev1x.winRatePct.toFixed(1)}%, Exp ${fmtSigned(pr.combined.dev1x.expectancyR)} (d ${fmtSigned(pr.combined.deltaDevExp1x)}), PF ${pr.combined.dev1x.profitFactor.toFixed(2)}`);
      lines.push(`- **DEV 1.5x:** ${pr.combined.dev1_5x.trades}t, WR ${pr.combined.dev1_5x.winRatePct.toFixed(1)}%, Exp ${fmtSigned(pr.combined.dev1_5x.expectancyR)} (d ${fmtSigned(pr.combined.deltaDevExp1_5x)}), PF ${pr.combined.dev1_5x.profitFactor.toFixed(2)}`);
      if (pr.combined.valEvaluated && pr.combined.baselineVal1x && pr.combined.candidateVal1x && pr.combined.baselineVal1_5x && pr.combined.candidateVal1_5x) {
        const bv1 = pr.combined.baselineVal1x;
        const cv1 = pr.combined.candidateVal1x;
        const bv15 = pr.combined.baselineVal1_5x;
        const cv15 = pr.combined.candidateVal1_5x;
        lines.push("");
        lines.push("| Split & Cost | Variant | Trades | W/L | Win Rate (Wilson 95% CI) | Exp R | Total R | PF | Max DD |");
        lines.push("| :--- | :--- | ---: | ---: | :--- | ---: | ---: | ---: | ---: |");
        lines.push(`| VAL 1.0x | Baseline | ${bv1.trades} | ${bv1.wins}/${bv1.losses} | ${bv1.winRatePct.toFixed(1)}% [${bv1.wilson95LowPct.toFixed(1)}–${bv1.wilson95HighPct.toFixed(1)}%] | ${fmtSigned(bv1.expectancyR)} | ${fmtSigned(bv1.totalNetR, 2)} | ${bv1.profitFactor.toFixed(2)} | ${bv1.maxDrawdownPct.toFixed(2)}% |`);
        lines.push(`| VAL 1.0x | Combined Candidate | ${cv1.trades} | ${cv1.wins}/${cv1.losses} | ${cv1.winRatePct.toFixed(1)}% [${cv1.wilson95LowPct.toFixed(1)}–${cv1.wilson95HighPct.toFixed(1)}%] | ${fmtSigned(cv1.expectancyR)} | ${fmtSigned(cv1.totalNetR, 2)} | ${cv1.profitFactor.toFixed(2)} | ${cv1.maxDrawdownPct.toFixed(2)}% |`);
        lines.push(`| VAL 1.5x | Baseline | ${bv15.trades} | ${bv15.wins}/${bv15.losses} | ${bv15.winRatePct.toFixed(1)}% [${bv15.wilson95LowPct.toFixed(1)}–${bv15.wilson95HighPct.toFixed(1)}%] | ${fmtSigned(bv15.expectancyR)} | ${fmtSigned(bv15.totalNetR, 2)} | ${bv15.profitFactor.toFixed(2)} | ${bv15.maxDrawdownPct.toFixed(2)}% |`);
        lines.push(`| VAL 1.5x | Combined Candidate | ${cv15.trades} | ${cv15.wins}/${cv15.losses} | ${cv15.winRatePct.toFixed(1)}% [${cv15.wilson95LowPct.toFixed(1)}–${cv15.wilson95HighPct.toFixed(1)}%] | ${fmtSigned(cv15.expectancyR)} | ${fmtSigned(cv15.totalNetR, 2)} | ${cv15.profitFactor.toFixed(2)} | ${cv15.maxDrawdownPct.toFixed(2)}% |`);
      } else {
        lines.push(`- **VAL:** Not evaluated (combined candidate did not improve DEV gate).`);
      }
      lines.push("");
    } else {
      lines.push(`_No single-variable lever passed the DEV promotion gate for ${pr.instrument} ${pr.mode}; VAL untouched and HOLDOUT sealed._`);
      lines.push("");
    }
  }

  const jsonPayload = {
    schemaVersion: "1.0.0",
    generatedAtIso: now.toISOString(),
    isDemo,
    holdoutSealed: true,
    datasets: mergedDatasets,
    profiles: mergedReports.map((pr) => ({
      instrument: pr.instrument,
      mode: pr.mode,
      ablations: pr.rows.map((r) => ({
        id: r.spec.id,
        family: r.spec.family,
        overrides: r.spec.overrides,
        dev1x: compactSplit(r.dev1x),
        dev1_5x: compactSplit(r.dev1_5x),
        deltaExp1x: r.deltaExp1x,
        deltaExp1_5x: r.deltaExp1_5x,
        retentionPct: r.retentionPct,
        passedDev: r.passedDev,
        failReason: r.failReason,
      })),
      combined: pr.combined
        ? {
            appliedLevers: pr.combined.appliedLevers,
            overrides: pr.combined.overrides,
            dev1x: compactSplit(pr.combined.dev1x),
            dev1_5x: compactSplit(pr.combined.dev1_5x),
            deltaDevExp1x: pr.combined.deltaDevExp1x,
            deltaDevExp1_5x: pr.combined.deltaDevExp1_5x,
            valEvaluated: pr.combined.valEvaluated,
            baselineVal1x: compactSplit(pr.combined.baselineVal1x),
            candidateVal1x: compactSplit(pr.combined.candidateVal1x),
            baselineVal1_5x: compactSplit(pr.combined.baselineVal1_5x),
            candidateVal1_5x: compactSplit(pr.combined.candidateVal1_5x),
          }
        : null,
    })),
  };

  lines.push("## Structured JSON Appendix");
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify(jsonPayload, null, 2));
  lines.push("```");
  lines.push("");

  const md = lines.join("\n");
  fs.writeFileSync(outPath, md, "utf-8");
  console.log(`\n[phase3] Saved report -> ${outPath} (${(Buffer.byteLength(md, "utf-8") / 1024).toFixed(1)} KB, ${Date.now() - startedAt} ms)`);
}

main();
