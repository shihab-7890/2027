import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { NextResponse } from "next/server";
import { runFastBacktest } from "@/core/backtest-runner";
import { resolveEffectiveDeskConfig } from "@/core/config-resolver";
import type { Candle } from "@/core/types";
import { generateRealisticDemoCandles } from "@/data/demo-generator";
import { getRiskEnvConfig } from "@/lib/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  let body: {
    instrument?: unknown;
    mode?: unknown;
    scalpVariant?: unknown;
    costPreset?: unknown;
    enableMacroNewsBlackout?: unknown;
    maxDailyTrades?: unknown;
    autoApprovePolicy?: unknown;
    costMultiplier?: unknown;
    days?: unknown;
    useLocalHistory?: unknown;
    useBaseline?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "JSON body must be an object" }, { status: 400 });
  }

  const resolved = resolveEffectiveDeskConfig({
    instrument: body.instrument,
    mode: body.mode,
    scalpVariant: body.scalpVariant,
    costPreset: body.costPreset,
    enableMacroNewsBlackout: body.enableMacroNewsBlackout,
    maxDailyTrades: body.maxDailyTrades,
    autoApprovePolicy: body.autoApprovePolicy,
    costMultiplier: body.costMultiplier,
    useBaseline: body.useBaseline,
  });
  if (!resolved.ok) {
    return NextResponse.json({ error: `${resolved.field}: ${resolved.error}` }, { status: 400 });
  }

  const {
    instrument,
    mode,
    scalpVariant,
    costPreset,
    enableMacroNewsBlackout,
    maxDailyTrades,
    autoApprovePolicy,
    costMultiplier,
    useBaseline,
    strategyOverrides,
    profileKey,
    profileStatus,
    profileLabel,
    executedStrategyId,
    signalGateReferenceCostPreset,
    effectiveConfigFingerprint,
    warnings,
  } = resolved.config;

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

  return NextResponse.json({
    source,
    strategyProfile: {
      key: profileKey,
      status: profileStatus,
      badgeLabel: profileLabel,
      useBaseline,
      ...(mode === "SCALP" ? { scalpVariant } : {}),
      executedStrategyId,
      costPreset,
      ...(signalGateReferenceCostPreset ? { signalGateReferenceCostPreset } : {}),
      enableMacroNewsBlackout,
      maxDailyTrades,
      autoApprovePolicy,
      effectiveConfigFingerprint,
      ...(warnings.length > 0 ? { configWarnings: warnings } : {}),
    },
    result,
  });
}
