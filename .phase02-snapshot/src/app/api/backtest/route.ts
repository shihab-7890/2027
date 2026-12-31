import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { NextResponse } from "next/server";
import { runFastBacktest } from "@/core/backtest-runner";
import { getProductionProfile } from "@/core/production-profiles";
import type { Candle, Instrument, TradingMode } from "@/core/types";
import { generateRealisticDemoCandles } from "@/data/demo-generator";
import { getRiskEnvConfig } from "@/lib/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  let body: {
    instrument?: Instrument;
    mode?: TradingMode;
    costMultiplier?: number;
    days?: number;
    useLocalHistory?: boolean;
    useBaseline?: boolean;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "JSON body must be an object" }, { status: 400 });
  }

  const instrument: Instrument = body.instrument === "BTCUSD" ? "BTCUSD" : "XAUUSD";
  const mode: TradingMode = body.mode === "SWING" ? "SWING" : "SCALP";
  const rawCost = Number(body.costMultiplier ?? 1.0);
  const costMultiplier = Number.isFinite(rawCost) ? Math.max(0.5, Math.min(3.0, rawCost)) : 1.0;
  const rawDays = Number(body.days ?? 60);
  const days = Number.isFinite(rawDays) ? Math.max(14, Math.min(180, Math.floor(rawDays))) : 60;

  let candles: Candle[] | null = null;
  let source = `DEMO_SYNTHETIC (${days}d)`;

  if (body.useLocalHistory !== false) {
    const filePath = path.join(process.cwd(), "data", `${instrument.toLowerCase()}_1m.jsonl.gz`);
    if (fs.existsSync(filePath)) {
      const text = zlib.gunzipSync(fs.readFileSync(filePath)).toString("utf-8");
      const parsed: Candle[] = [];
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const c = JSON.parse(line) as Candle;
          if (Number.isFinite(c.time) && Number.isFinite(c.close)) parsed.push(c);
        } catch {
          // Skip malformed line
        }
      }
      if (parsed.length > 0) {
        parsed.sort((a, b) => a.time - b.time);
        candles = parsed;
        source = `LOCAL_FINAGE_FILE (${candles.length.toLocaleString()} bars)`;
      }
    }
  }

  if (!candles) {
    candles = generateRealisticDemoCandles(instrument, days);
  }

  const riskEnv = getRiskEnvConfig();
  const prodProfile = getProductionProfile(instrument, mode);
  const strategyOverrides = body.useBaseline === true ? {} : prodProfile.overrides;

  const result = runFastBacktest({
    instrument,
    mode,
    candles1m: candles,
    initialEquityUsd: riskEnv.accountEquityUsd,
    riskPctOverride: mode === "SCALP" ? riskEnv.scalpRiskPct : riskEnv.swingRiskPct,
    costMultiplier,
    strategyOverrides,
  });

  return NextResponse.json({
    source,
    strategyProfile: {
      key: prodProfile.key,
      status: prodProfile.status,
      badgeLabel: prodProfile.badgeLabel,
      useBaseline: body.useBaseline === true,
    },
    result,
  });
}
