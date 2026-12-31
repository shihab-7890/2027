/**
 * Zero-Overhead Offline Backtester (runs 2 years of 1m data in seconds).
 *
 * Usage:
 *   npm run backtest:demo
 *   npx tsx src/cli/backtest.ts --instrument=XAUUSD --mode=SCALP --costMult=1.5
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { runFastBacktest } from "../core/backtest-runner";
import type { Candle, Instrument, TradingMode } from "../core/types";
import { generateRealisticDemoCandles } from "../data/demo-generator";
import { getRiskEnvConfig, loadLocalEnv } from "../lib/env";

function parseArg(prefix: string, fallback: string): string {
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
      "Usage: npx tsx src/cli/backtest.ts [--instrument=XAUUSD|BTCUSD] [--mode=SCALP|SWING] [--costMult=1.0] [--days=90] [--demo]"
    );
    return;
  }

  loadLocalEnv();
  const riskEnv = getRiskEnvConfig();

  const isDemo = process.argv.includes("--demo");
  const rawInst = parseArg("--instrument=", "XAUUSD").toUpperCase();
  if (rawInst !== "XAUUSD" && rawInst !== "BTCUSD") {
    console.error(`ERROR: Invalid --instrument=${rawInst}. Expected XAUUSD or BTCUSD.`);
    process.exit(1);
  }
  const instrument: Instrument = rawInst;

  const rawMode = parseArg("--mode=", "SCALP").toUpperCase();
  if (rawMode !== "SCALP" && rawMode !== "SWING") {
    console.error(`ERROR: Invalid --mode=${rawMode}. Expected SCALP or SWING.`);
    process.exit(1);
  }
  const mode: TradingMode = rawMode;

  const rawCost = Number(parseArg("--costMult=", "1.0"));
  const costMultiplier = Number.isFinite(rawCost) ? Math.max(0.5, Math.min(3.0, rawCost)) : 1.0;

  const rawDays = Number(parseArg("--days=", "90"));
  const demoDays = Number.isFinite(rawDays) ? Math.max(14, Math.min(365, Math.floor(rawDays))) : 90;

  let candles = isDemo ? null : loadLocalHistory(instrument);
  let source = "LOCAL_FINAGE_FILE";
  if (!candles) {
    source = `DEMO_SYNTHETIC (${demoDays}d)`;
    candles = generateRealisticDemoCandles(instrument, demoDays);
  }

  console.log(`\n=== Finage Desk Fast Backtest ===`);
  console.log(`Instrument : ${instrument} | Mode: ${mode} | Source: ${source}`);
  console.log(
    `Cost Stress: ${costMultiplier}x | Bars: ${candles.length.toLocaleString()} | News Filter: DISABLED (ATR shock guard only)`
  );

  const result = runFastBacktest({
    instrument,
    mode,
    candles1m: candles,
    initialEquityUsd: riskEnv.accountEquityUsd,
    riskPctOverride: mode === "SCALP" ? riskEnv.scalpRiskPct : riskEnv.swingRiskPct,
    costMultiplier,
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
