import { NextResponse } from "next/server";
import type { AutoApprovePolicy, Instrument, ScalpModel, TradingMode } from "@/core/types";
import {
  AnalyzeInputError,
  getDeskRuntime,
  type DataSourceRequest,
} from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  let body: {
    instrument?: unknown;
    mode?: unknown;
    days?: unknown;
    startDate?: unknown;
    endDate?: unknown;
    source?: unknown;
    forceRefresh?: unknown;
    useBaseline?: unknown;
    scalpVariant?: unknown;
    autoApprovePolicy?: unknown;
    costPreset?: unknown;
    enableMacroNewsBlackout?: unknown;
    maxDailyTrades?: unknown;
    cleanOldRecords?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "JSON body must be an object" }, { status: 400 });
  }

  const rawInst = typeof body.instrument === "string" ? body.instrument.toUpperCase() : "XAUUSD";
  if (rawInst !== "XAUUSD" && rawInst !== "BTCUSD") {
    return NextResponse.json({ error: "instrument must be XAUUSD or BTCUSD" }, { status: 400 });
  }
  const instrument: Instrument = rawInst;

  const rawMode = typeof body.mode === "string" ? body.mode.toUpperCase() : "SCALP";
  if (rawMode !== "SCALP" && rawMode !== "SWING") {
    return NextResponse.json({ error: "mode must be SCALP or SWING" }, { status: 400 });
  }
  const mode: TradingMode = rawMode;

  let days: number | undefined;
  if (body.days !== undefined) {
    const rawDays = Number(body.days);
    if (!Number.isFinite(rawDays)) {
      return NextResponse.json({ error: "days must be a finite number" }, { status: 400 });
    }
    days = Math.max(1, Math.min(90, Math.floor(rawDays)));
  }

  let startDate: string | undefined;
  if (body.startDate !== undefined && body.startDate !== null && body.startDate !== "") {
    if (typeof body.startDate !== "string") {
      return NextResponse.json({ error: "startDate must be a YYYY-MM-DD string" }, { status: 400 });
    }
    startDate = body.startDate.trim();
  }

  let endDate: string | undefined;
  if (body.endDate !== undefined && body.endDate !== null && body.endDate !== "") {
    if (typeof body.endDate !== "string") {
      return NextResponse.json({ error: "endDate must be a YYYY-MM-DD string" }, { status: 400 });
    }
    endDate = body.endDate.trim();
  }

  const rawSource = typeof body.source === "string" ? body.source.toUpperCase() : "AUTO";
  if (rawSource !== "AUTO" && rawSource !== "FINAGE" && rawSource !== "DEMO") {
    return NextResponse.json({ error: "source must be AUTO, FINAGE, or DEMO" }, { status: 400 });
  }
  const source: DataSourceRequest = rawSource;
  const forceRefresh = body.forceRefresh === true;
  const useBaseline = body.useBaseline === true;
  const cleanOldRecords = body.cleanOldRecords === undefined ? undefined : body.cleanOldRecords !== false;

  let scalpVariant: ScalpModel | undefined;
  if (body.scalpVariant !== undefined && body.scalpVariant !== null && body.scalpVariant !== "") {
    if (typeof body.scalpVariant !== "string") {
      return NextResponse.json({ error: "scalpVariant must be a string" }, { status: 400 });
    }
    const v = body.scalpVariant.toUpperCase();
    if (
      v !== "V4_MULTI_PLAYBOOK_5M" &&
      v !== "V4_5_COMPOUNDER" &&
      v !== "V4_5_ALL_WEATHER" &&
      v !== "V4_5_PHASE1_A_PLUS_ONLY" &&
      v !== "V4_5_PHASE1_ACCURACY" &&
      v !== "V4_2_PRO_DESK" &&
      v !== "V4_MULTI_PLAYBOOK_15M" &&
      v !== "V4_1_MULTI_PLAYBOOK_5M" &&
      v !== "V5_MICRO_SCALP_1M" &&
      v !== "V5_MARKET_INTELLIGENCE" &&
      v !== "C1_SELECTIVE_LIQUIDITY" &&
      v !== "BREAKOUT_RETEST_CONTINUATION" &&
      v !== "BTC_STRUCTURE_MOMENTUM" &&
      v !== "V6_ACCURACY_FIRST" &&
      v !== "EXTERNAL_SWEEP_V1" &&
      v !== "REVERSAL_TIGHT_15R" &&
      v !== "TREND_PULLBACK_FVG" &&
      v !== "HYBRID_DUAL_SCALP" &&
      v !== "HIGH_WR_15M_PULLBACK" &&
      v !== "HIGH_WR_15M_DUAL"
    ) {
      return NextResponse.json(
        {
          error:
            "scalpVariant must be V4_MULTI_PLAYBOOK_5M, V4_5_COMPOUNDER, V4_5_ALL_WEATHER, V4_5_PHASE1_A_PLUS_ONLY, V4_5_PHASE1_ACCURACY, V4_2_PRO_DESK, V4_1_MULTI_PLAYBOOK_5M, V5_MICRO_SCALP_1M, V5_MARKET_INTELLIGENCE, C1_SELECTIVE_LIQUIDITY, BREAKOUT_RETEST_CONTINUATION, BTC_STRUCTURE_MOMENTUM, V6_ACCURACY_FIRST, V4_MULTI_PLAYBOOK_15M, HIGH_WR_15M_PULLBACK, HIGH_WR_15M_DUAL, HYBRID_DUAL_SCALP, TREND_PULLBACK_FVG, REVERSAL_TIGHT_15R, or EXTERNAL_SWEEP_V1",
        },
        { status: 400 }
      );
    }
    scalpVariant = v;
  }

  let autoApprovePolicy: AutoApprovePolicy | undefined;
  if (
    body.autoApprovePolicy !== undefined &&
    body.autoApprovePolicy !== null &&
    body.autoApprovePolicy !== ""
  ) {
    if (typeof body.autoApprovePolicy !== "string") {
      return NextResponse.json({ error: "autoApprovePolicy must be a string" }, { status: 400 });
    }
    const p = body.autoApprovePolicy.toUpperCase();
    if (
      p !== "AUTO_A_PLUS_A" &&
      p !== "AUTO_A_PLUS_ONLY" &&
      p !== "AUTO_A_PLUS_PLUS_HIGH_ATR" &&
      p !== "MANUAL_ONLY"
    ) {
      return NextResponse.json(
        {
          error:
            "autoApprovePolicy must be AUTO_A_PLUS_A, AUTO_A_PLUS_ONLY, AUTO_A_PLUS_PLUS_HIGH_ATR, or MANUAL_ONLY",
        },
        { status: 400 }
      );
    }
    autoApprovePolicy = p;
  }

  let costPreset: "RAW_ECN" | "MODERATE_LIVE" | "FINAGE_STRESS" | undefined;
  if (body.costPreset !== undefined && body.costPreset !== null && body.costPreset !== "") {
    if (typeof body.costPreset !== "string") {
      return NextResponse.json({ error: "costPreset must be a string" }, { status: 400 });
    }
    const cp = body.costPreset.toUpperCase();
    if (cp !== "RAW_ECN" && cp !== "MODERATE_LIVE" && cp !== "FINAGE_STRESS") {
      return NextResponse.json(
        { error: "costPreset must be RAW_ECN, MODERATE_LIVE, or FINAGE_STRESS" },
        { status: 400 }
      );
    }
    costPreset = cp;
  }

  const enableMacroNewsBlackout =
    body.enableMacroNewsBlackout === undefined
      ? undefined
      : body.enableMacroNewsBlackout === true;

  let maxDailyTrades: 2 | 3 | 4 | undefined;
  if (body.maxDailyTrades !== undefined && body.maxDailyTrades !== null && body.maxDailyTrades !== "") {
    const rawCap = Number(body.maxDailyTrades);
    if (rawCap !== 2 && rawCap !== 3 && rawCap !== 4) {
      return NextResponse.json(
        { error: "maxDailyTrades must be 2, 3, or 4" },
        { status: 400 }
      );
    }
    maxDailyTrades = rawCap;
  }

  const deskRuntime = getDeskRuntime();
  try {
    const result = await deskRuntime.analyze({
      instrument,
      mode,
      days,
      startDate,
      endDate,
      source,
      forceRefresh,
      useBaseline,
      scalpVariant,
      autoApprovePolicy,
      costPreset,
      ...(enableMacroNewsBlackout !== undefined ? { enableMacroNewsBlackout } : {}),
      ...(maxDailyTrades !== undefined ? { maxDailyTrades } : {}),
      ...(cleanOldRecords !== undefined ? { cleanOldRecords } : {}),
    });
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof AnalyzeInputError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    const message = err instanceof Error ? err.message : "Failed to fetch and analyze candles";
    return NextResponse.json({ error: message }, { status: 502 });
  } finally {
    deskRuntime.purgeTransientHeap();
  }
}
