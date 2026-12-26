/**
 * Phase 2 Clean Embargoed Baseline Benchmark CLI & Report Exporter.
 *
 * Usage:
 *   npm run baseline
 *   npm run baseline:demo
 *   npx tsx src/cli/baseline-report.ts --instrument=XAUUSD --mode=SCALP --reveal-holdout
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { isXauMarketClosedUtc } from "../core/regime-gate";
import type { Candle, Instrument, TradingMode } from "../core/types";
import {
  runEmbargoedValidationSuite,
  type AttributionBucket,
  type SplitEvaluation,
  type ValidationSuiteResult,
} from "../core/validation-splits";
import { generateRealisticDemoCandles } from "../data/demo-generator";
import { mergeCanonical1mBars } from "../data/finage-rest";
import { getRiskEnvConfig, loadLocalEnv } from "../lib/env";

interface DatasetSummary {
  instrument: Instrument;
  source: string;
  barCount: number;
  firstUtc: string;
  lastUtc: string;
  sizeMb: number;
  sha256Short: string;
  coveragePct: number;
  gapEvents: number;
  missingMinutes: number;
  largestGapMinutes: number;
}

function parseArg(prefix: string, fallback: string): string {
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

function loadDataset(
  instrument: Instrument,
  isDemo: boolean,
  demoDays: number
): { candles: Candle[]; summary: DatasetSummary } {
  const currentMinuteUtc = Math.floor(Date.now() / 60_000) * 60_000;
  const filePath = path.join(process.cwd(), "data", `${instrument.toLowerCase()}_1m.jsonl.gz`);

  let candles: Candle[] = [];
  let source = `DEMO_SYNTHETIC (${demoDays}d)`;
  let sizeMb = 0;
  let sha256Short = "synthetic";

  if (!isDemo && fs.existsSync(filePath)) {
    const gz = fs.readFileSync(filePath);
    sizeMb = Number((gz.byteLength / 1024 / 1024).toFixed(2));
    sha256Short = crypto.createHash("sha256").update(gz).digest("hex").slice(0, 16);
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
        // Skip corrupt line safely
      }
    }
    candles = mergeCanonical1mBars([raw], currentMinuteUtc, instrument);
    source = `LOCAL_FINAGE_FILE (${path.basename(filePath)})`;
  } else {
    const raw = generateRealisticDemoCandles(instrument, demoDays, currentMinuteUtc);
    candles = mergeCanonical1mBars([raw], currentMinuteUtc, instrument);
    source = `DEMO_SYNTHETIC (${demoDays}d)`;
  }

  const firstMs = candles[0]?.time ?? 0;
  const lastMs = candles[candles.length - 1]?.time ?? 0;
  let eligibleMinutes = 0;
  if (candles.length > 0) {
    if (instrument === "XAUUSD") {
      for (let t = firstMs; t <= lastMs; t += 60_000) {
        if (!isXauMarketClosedUtc(t)) eligibleMinutes += 1;
      }
    } else {
      eligibleMinutes = Math.floor((lastMs - firstMs) / 60_000) + 1;
    }
  }

  let gapEvents = 0;
  let missingMinutes = 0;
  let largestGapMinutes = 0;
  for (let i = 1; i < candles.length; i++) {
    const prev = candles[i - 1].time;
    const cur = candles[i].time;
    if (cur <= prev + 60_000) continue;
    let missing = 0;
    if (instrument === "XAUUSD") {
      for (let t = prev + 60_000; t < cur; t += 60_000) {
        if (!isXauMarketClosedUtc(t)) missing += 1;
      }
    } else {
      missing = Math.round((cur - prev) / 60_000) - 1;
    }
    if (missing > 0) {
      gapEvents += 1;
      missingMinutes += missing;
      if (missing > largestGapMinutes) largestGapMinutes = missing;
    }
  }

  const coveragePct =
    eligibleMinutes > 0 ? Number(((candles.length / eligibleMinutes) * 100).toFixed(2)) : 0;

  return {
    candles,
    summary: {
      instrument,
      source,
      barCount: candles.length,
      firstUtc: candles.length > 0 ? new Date(firstMs).toISOString() : "-",
      lastUtc: candles.length > 0 ? new Date(lastMs).toISOString() : "-",
      sizeMb,
      sha256Short,
      coveragePct,
      gapEvents,
      missingMinutes,
      largestGapMinutes,
    },
  };
}

function stripTrades(ev: SplitEvaluation | null) {
  if (!ev) return null;
  const { tradesList: _trades, ...rest } = ev;
  void _trades;
  return rest;
}

function fmtAttrTable(title: string, rows: readonly AttributionBucket[]): string[] {
  const out: string[] = [`#### ${title}`, ""];
  if (rows.length === 0) {
    out.push("_No closed trades in this split._", "");
    return out;
  }
  out.push("| Bucket | Trades | W / L | Win Rate | Expectancy | Total Net R |");
  out.push("| :--- | ---: | ---: | ---: | ---: | ---: |");
  for (const r of rows) {
    out.push(
      `| ${r.label} | ${r.trades} | ${r.wins}/${r.losses} | ${r.winRatePct.toFixed(1)}% | ${r.expectancyR >= 0 ? "+" : ""}${r.expectancyR.toFixed(3)}R | ${r.totalNetR >= 0 ? "+" : ""}${r.totalNetR.toFixed(2)}R |`
    );
  }
  out.push("");
  return out;
}

function buildMarkdownReport(params: {
  generatedAtIso: string;
  holdoutRevealed: boolean;
  isDemo: boolean;
  datasets: DatasetSummary[];
  results: ValidationSuiteResult[];
  durationMs: number;
}): string {
  const { generatedAtIso, holdoutRevealed, isDemo, datasets, results, durationMs } = params;
  const lines: string[] = [];

  lines.push("# Finage Desk Phase 2 — Clean Embargoed Baseline Report");
  lines.push("");
  lines.push(`- **Generated At:** ${generatedAtIso}`);
  lines.push(`- **Mode:** ${isDemo ? "DEMO_SYNTHETIC" : "LOCAL_ARCHIVE / AUTO"} (News Gating: **DISABLED**, pure ATR shock guard only)`);
  lines.push(`- **Holdout Status:** ${holdoutRevealed ? "**REVEALED (WARNING: unsealed for inspection)**" : "**SEALED (untouched until Phase 5)**"}`);
  lines.push(`- **Total Runtime:** ${durationMs} ms`);
  lines.push("");

  if (holdoutRevealed) {
    lines.push(
      "> **WARNING:** `--reveal-holdout` was passed. Treat HOLDOUT numbers strictly as final lock evaluation — do NOT tune parameters against HOLDOUT."
    );
    lines.push("");
  }

  lines.push("## 1. Dataset Health & Coverage Summary");
  lines.push("");
  lines.push("| Instrument | Source | 1m Bars | First UTC | Last UTC | Size (MB) | SHA-256 | Coverage | Gaps | Missing Min | Largest Gap |");
  lines.push("| :--- | :--- | ---: | :--- | :--- | ---: | :--- | ---: | ---: | ---: | ---: |");
  for (const d of datasets) {
    lines.push(
      `| ${d.instrument} | ${d.source} | ${d.barCount.toLocaleString()} | ${d.firstUtc.slice(0, 19)}Z | ${d.lastUtc.slice(0, 19)}Z | ${d.sizeMb.toFixed(2)} | \`${d.sha256Short}\` | ${d.coveragePct.toFixed(2)}% | ${d.gapEvents} | ${d.missingMinutes.toLocaleString()} | ${d.largestGapMinutes.toLocaleString()}m |`
    );
  }
  lines.push("");

  lines.push("## 2. Chronological Split Boundaries & 72h Embargo");
  lines.push("");
  const seenInst = new Set<Instrument>();
  lines.push("| Instrument | Embargo | DEV (50%) | VAL (25%) | HOLDOUT (25%) |");
  lines.push("| :--- | ---: | :--- | :--- | :--- |");
  for (const r of results) {
    if (seenInst.has(r.instrument)) continue;
    seenInst.add(r.instrument);
    const b = r.boundaries;
    lines.push(
      `| ${r.instrument} | ${b.embargoHours}h | ${b.DEV.startIso.slice(0, 10)} → ${b.DEV.endIso.slice(0, 10)} | ${b.VAL.startIso.slice(0, 10)} → ${b.VAL.endIso.slice(0, 10)} | ${b.HOLDOUT.startIso.slice(0, 10)} → ${b.HOLDOUT.endIso.slice(0, 10)} |`
    );
  }
  lines.push("");

  lines.push("## 3. Baseline Matrix (4 Profiles × 1.0x / 1.5x Cost Stress)");
  lines.push("");
  lines.push("| Profile | Cost | Split | Trades | W/L | Win Rate (Wilson 95% CI) | Exp R | Total R | PF | Max DD | Avg Hold | Med Loser MFE | Med Winner MAE | Tr/Day | Power |");
  lines.push("| :--- | ---: | :--- | ---: | ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |");
  for (const r of results) {
    const splitList: (SplitEvaluation | null)[] = [r.splits.DEV, r.splits.VAL];
    if (holdoutRevealed) splitList.push(r.splits.HOLDOUT);
    for (const s of splitList) {
      if (!s) continue;
      const powerTag = r.samplePowerOk ? `OK (${r.devValTrades})` : `LOW (${r.devValTrades}/${r.samplePowerMinTrades})`;
      lines.push(
        `| ${r.instrument}:${r.mode} | ${r.costMultiplier.toFixed(1)}x | ${s.split} | ${s.trades} | ${s.wins}/${s.losses} | ${s.winRatePct.toFixed(1)}% [${s.wilson95LowPct.toFixed(1)}–${s.wilson95HighPct.toFixed(1)}%] | ${s.expectancyR >= 0 ? "+" : ""}${s.expectancyR.toFixed(3)}R | ${s.totalNetR >= 0 ? "+" : ""}${s.totalNetR.toFixed(2)}R | ${s.profitFactor.toFixed(2)} | ${s.maxDrawdownPct.toFixed(2)}% | ${s.avgHoldMinutes.toFixed(0)}m | ${s.medianLoserMfeR.toFixed(2)}R | ${s.medianWinnerMaeR.toFixed(2)}R | ${s.tradesPerTradingDay.toFixed(2)} | ${powerTag} |`
      );
    }
  }
  lines.push("");

  lines.push("## 4. DEV-Split Attribution Tables (1.0x Cost)");
  lines.push("");
  for (const r of results.filter((x) => x.costMultiplier === 1.0)) {
    const dev = r.splits.DEV;
    lines.push(`### ${r.instrument} — ${r.mode} (DEV: ${dev.trades} closed / ${dev.dossiersGenerated} dossiers)`);
    lines.push("");
    lines.push(...fmtAttrTable("HTF Bias Alignment", dev.attribution.byBiasAlignment));
    lines.push(...fmtAttrTable("Session", dev.attribution.bySession));
    lines.push(...fmtAttrTable("UTC Entry Hour", dev.attribution.byHourUtc));
    lines.push(...fmtAttrTable("Target R:R Bucket", dev.attribution.byTargetRRBucket));
    lines.push(...fmtAttrTable("Displacement Body Ratio", dev.attribution.byBodyRatioBucket));
    lines.push("#### 4-Layer Candidate Rejection Funnel", "");
    lines.push("| Status | Count | Share |");
    lines.push("| :--- | ---: | ---: |");
    for (const f of dev.attribution.candidateFunnel) {
      lines.push(`| \`${f.status}\` | ${f.count} | ${f.sharePct.toFixed(1)}% |`);
    }
    lines.push("");
  }

  const jsonPayload = {
    schemaVersion: "1.0.0",
    generatedAtIso,
    isDemo,
    holdoutRevealed,
    durationMs,
    datasets,
    results: results.map((r) => ({
      ...r,
      splits: {
        DEV: stripTrades(r.splits.DEV),
        VAL: stripTrades(r.splits.VAL),
        HOLDOUT: stripTrades(r.splits.HOLDOUT),
      },
    })),
  };

  lines.push("## 5. Structured JSON Appendix");
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify(jsonPayload, null, 2));
  lines.push("```");
  lines.push("");

  return lines.join("\n");
}

function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: npx tsx src/cli/baseline-report.ts [--demo] [--days=180] [--instrument=ALL|XAUUSD|BTCUSD] [--mode=ALL|SCALP|SWING] [--reveal-holdout]"
    );
    return;
  }

  const startedAt = Date.now();
  loadLocalEnv();
  const riskEnv = getRiskEnvConfig();

  const isDemo = process.argv.includes("--demo");
  const revealHoldout = process.argv.includes("--reveal-holdout");
  const rawDays = Number(parseArg("--days=", "180"));
  const demoDays = Number.isFinite(rawDays) ? Math.max(30, Math.min(730, Math.floor(rawDays))) : 180;

  const rawInst = parseArg("--instrument=", "ALL").toUpperCase();
  if (rawInst !== "ALL" && rawInst !== "XAUUSD" && rawInst !== "BTCUSD") {
    console.error(`ERROR: Invalid --instrument=${rawInst}. Expected ALL, XAUUSD, or BTCUSD.`);
    process.exit(1);
  }
  const instruments: Instrument[] = rawInst === "ALL" ? ["XAUUSD", "BTCUSD"] : [rawInst];

  const rawMode = parseArg("--mode=", "ALL").toUpperCase();
  if (rawMode !== "ALL" && rawMode !== "SCALP" && rawMode !== "SWING") {
    console.error(`ERROR: Invalid --mode=${rawMode}. Expected ALL, SCALP, or SWING.`);
    process.exit(1);
  }
  const modes: TradingMode[] = rawMode === "ALL" ? ["SCALP", "SWING"] : [rawMode];
  const costMultipliers = [1.0, 1.5];

  if (revealHoldout) {
    console.warn(
      "WARNING: --reveal-holdout enabled. HOLDOUT partition will be evaluated and logged — do NOT tune rules on HOLDOUT!"
    );
  }

  const datasets: DatasetSummary[] = [];
  const results: ValidationSuiteResult[] = [];

  for (const instrument of instruments) {
    const { candles, summary } = loadDataset(instrument, isDemo, demoDays);
    datasets.push(summary);
    console.log(
      `[baseline] Loaded ${instrument} (${summary.source}): ${summary.barCount.toLocaleString()} bars, coverage=${summary.coveragePct.toFixed(2)}%`
    );

    for (const mode of modes) {
      for (const costMultiplier of costMultipliers) {
        const res = runEmbargoedValidationSuite({
          instrument,
          mode,
          candles1m: candles,
          costMultiplier,
          includeHoldout: revealHoldout,
          initialEquityUsd: riskEnv.accountEquityUsd,
          riskPctOverride: mode === "SCALP" ? riskEnv.scalpRiskPct : riskEnv.swingRiskPct,
        });
        results.push(res);
        console.log(
          `  -> ${instrument}:${mode} @ ${costMultiplier.toFixed(1)}x | DEV=${res.splits.DEV.trades}t (${res.splits.DEV.expectancyR}R) | VAL=${res.splits.VAL.trades}t (${res.splits.VAL.expectancyR}R)${res.splits.HOLDOUT ? ` | HOLDOUT=${res.splits.HOLDOUT.trades}t (${res.splits.HOLDOUT.expectancyR}R)` : " | HOLDOUT=SEALED"} | Power=${res.samplePowerOk ? "OK" : "LOW"}`
        );
      }
    }
  }

  const now = new Date();
  const dateStamp = now.toISOString().slice(0, 10);
  const reportsDir = path.join(process.cwd(), "reports");
  fs.mkdirSync(reportsDir, { recursive: true });
  const outPath = path.join(reportsDir, `phase2-baseline-${dateStamp}.md`);

  const md = buildMarkdownReport({
    generatedAtIso: now.toISOString(),
    holdoutRevealed: revealHoldout,
    isDemo,
    datasets,
    results,
    durationMs: Date.now() - startedAt,
  });

  fs.writeFileSync(outPath, md, "utf-8");
  console.log(`\n[baseline] Saved report -> ${outPath} (${(Buffer.byteLength(md, "utf-8") / 1024).toFixed(1)} KB, ${Date.now() - startedAt} ms)`);
}

main();
