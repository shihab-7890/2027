/**
 * Zero-Overhead Offline Backtester (runs 2 years of 1m data in seconds).
 *
 * Usage:
 *   npm run backtest:demo
 *   npx tsx src/cli/backtest.ts --instrument=XAUUSD --mode=SCALP --scalpVariant=V4_5_COMPOUNDER --costPreset=RAW_ECN --news=on --maxDailyTrades=4 --policy=AUTO_A_PLUS_PLUS_HIGH_ATR
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { runFastBacktest } from "../core/backtest-runner";
import { resolveEffectiveDeskConfig } from "../core/config-resolver";
import type { Candle, Instrument } from "../core/types";
import { generateRealisticDemoCandles } from "../data/demo-generator";
import { getRiskEnvConfig, loadLocalEnv } from "../lib/env";

function parseArg(prefix: string, fallback = ""): string {
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

function loadLocalHistory(instrument: Instrument): Candle[] | null {
  const filePath = path.join(process.cwd(), "data", `${instrument.toLowerCase()}_1m.jsonl.gz`);
  if (!fs.existsSync(filePath)) return null;
  const text = zlib.gunzipSync(fs.readFileSync(filePath)).toString("utf-8");
  const bars: Candle[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Candle;
      if (Number.isFinite(parsed.time) && Number.isFinite(parsed.close)) {
        bars.push(parsed);
      }
    } catch {
      // Skip malformed line safely
    }
  }
  bars.sort((a, b) => a.time - b.time);
  return bars.length > 0 ? bars : null;
}

function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: npx tsx src/cli/backtest.ts [--instrument=XAUUSD|BTCUSD] [--mode=SCALP|SWING] [--scalpVariant=...] [--costPreset=RAW_ECN|MODERATE_LIVE|FINAGE_STRESS] [--news=on|off] [--maxDailyTrades=2|3|4] [--policy=AUTO_A_PLUS_A|AUTO_A_PLUS_ONLY|AUTO_A_PLUS_PLUS_HIGH_ATR|MANUAL_ONLY] [--costMult=1.0] [--days=90] [--baseline] [--demo]"
    );
    return;
  }

  loadLocalEnv();
  const riskEnv = getRiskEnvConfig();

  const isDemo = process.argv.includes("--demo");
  const useBaseline = process.argv.includes("--baseline");
  const rawNews = parseArg("--news=", "").toLowerCase();
  const enableMacroNewsBlackout =
    rawNews === "on" || rawNews === "true" || rawNews === "1"
      ? true
      : rawNews === "off" || rawNews === "false" || rawNews === "0"
        ? false
        : undefined;

  const resolved = resolveEffectiveDeskConfig({
    instrument: parseArg("--instrument=", "XAUUSD"),
    mode: parseArg("--mode=", "SCALP"),
    scalpVariant: parseArg("--scalpVariant=", "") || undefined,
    costPreset: parseArg("--costPreset=", "") || undefined,
    enableMacroNewsBlackout,
    maxDailyTrades: parseArg("--maxDailyTrades=", "") || undefined,
    autoApprovePolicy: parseArg("--policy=", "") || undefined,
    costMultiplier: parseArg("--costMult=", "1.0"),
    useBaseline,
  });

  if (!resolved.ok) {
    console.error(`ERROR: Invalid --${resolved.field}: ${resolved.error}`);
    process.exit(1);
  }

  const {
    instrument,
    mode,
    scalpVariant,
    costPreset,
    enableMacroNewsBlackout: resolvedNews,
    maxDailyTrades,
    autoApprovePolicy,
    costMultiplier,
    strategyOverrides,
    effectiveConfigFingerprint,
    warnings,
  } = resolved.config;

  const rawDays = Number(parseArg("--days=", "90"));
  const demoDays = Number.isFinite(rawDays) ? Math.max(14, Math.min(365, Math.floor(rawDays))) : 90;

  let candles = isDemo ? null : loadLocalHistory(instrument);
  let source = "LOCAL_FINAGE_FILE";
  if (!candles) {
    source = `DEMO_SYNTHETIC (${demoDays}d)`;
    candles = generateRealisticDemoCandles(instrument, demoDays);
  }

  console.log(`\n=== Finage Desk Fast Backtest ===`);
  console.log(`Instrument : ${instrument} | Mode: ${mode} | Variant: ${scalpVariant ?? "SWING"} | Source: ${source}`);
  console.log(
    `Config FP  : ${effectiveConfigFingerprint} | Cost: ${costPreset} (${costMultiplier}x) | News: ${resolvedNews ? "ON" : "OFF"} | Cap: ${maxDailyTrades} | Policy: ${autoApprovePolicy}`
  );
  if (warnings.length > 0) {
    console.log(`Warnings   : ${warnings.join(" | ")}`);
  }

  const result = runFastBacktest({
    instrument,
    mode,
    candles1m: candles,
    initialEquityUsd: riskEnv.accountEquityUsd,
    riskPctOverride: mode === "SCALP" ? riskEnv.scalpRiskPct : riskEnv.swingRiskPct,
    costMultiplier,
    strategyOverrides,
    autoApprovePolicy,
  });

  console.log(
    `Runtime    : ${result.durationMs} ms | Peak Heap: ${(
      process.memoryUsage().heapUsed /
      1024 /
      1024
    ).toFixed(1)} MB`
  );
  console.log(
    `Dossiers   : ${result.dossiersGenerated} = ${result.overall.trades} closed + ${result.unfilledOrders} unfilled + ${result.skippedWhileBusy} busy-skipped + ${result.openAtRangeEnd ? 1 : 0} open-at-end\n`
  );

  console.table([result.overall, result.inSample, result.outOfSample]);

  if (result.hourlyBreakdown.length > 0) {
    console.log("\nHourly Loss Autopsy (UTC):");
    console.table(result.hourlyBreakdown);
  }
}

main();
