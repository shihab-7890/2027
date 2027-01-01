import { NextResponse } from "next/server";
import { resolveEffectiveDeskConfig } from "@/core/config-resolver";
import type { AutoApprovePolicy, CostPreset, ScalpModel } from "@/core/types";
import {
  AnalyzeInputError,
  getDeskRuntime,
  type DataSourceRequest,
} from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  let body: {
    days?: unknown;
    startDate?: unknown;
    endDate?: unknown;
    source?: unknown;
    forceRefresh?: unknown;
    scalpVariant?: unknown;
    costPreset?: unknown;
    enableMacroNewsBlackout?: unknown;
    maxDailyTrades?: unknown;
    autoApprovePolicy?: unknown;
    useBaseline?: unknown;
    cleanOldRecords?: unknown;
  } = {};

  try {
    const text = await request.text();
    if (text.trim().length > 0) {
      body = JSON.parse(text) as typeof body;
    }
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "JSON body must be an object" }, { status: 400 });
  }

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
  const cleanOldRecords =
    body.cleanOldRecords === undefined ? undefined : body.cleanOldRecords !== false;

  // Validate overrides through shared pure config resolver (never silently drop explicit controls)
  const resolved = resolveEffectiveDeskConfig({
    instrument: "XAUUSD",
    mode: "SCALP",
    scalpVariant: body.scalpVariant,
    costPreset: body.costPreset,
    enableMacroNewsBlackout: body.enableMacroNewsBlackout,
    maxDailyTrades: body.maxDailyTrades,
    autoApprovePolicy: body.autoApprovePolicy,
    useBaseline,
    fromIso: startDate,
    toIso: endDate,
  });
  if (!resolved.ok) {
    return NextResponse.json({ error: `${resolved.field}: ${resolved.error}` }, { status: 400 });
  }

  const scalpVariant: ScalpModel | undefined =
    body.scalpVariant !== undefined && body.scalpVariant !== null && body.scalpVariant !== ""
      ? resolved.config.scalpVariant
      : undefined;
  const costPreset: CostPreset | undefined =
    body.costPreset !== undefined && body.costPreset !== null && body.costPreset !== ""
      ? resolved.config.costPreset
      : undefined;
  const enableMacroNewsBlackout =
    body.enableMacroNewsBlackout === undefined
      ? undefined
      : body.enableMacroNewsBlackout === true;
  const maxDailyTrades =
    body.maxDailyTrades !== undefined && body.maxDailyTrades !== null && body.maxDailyTrades !== ""
      ? resolved.config.maxDailyTrades
      : undefined;
  const autoApprovePolicy: AutoApprovePolicy | undefined =
    body.autoApprovePolicy !== undefined &&
    body.autoApprovePolicy !== null &&
    body.autoApprovePolicy !== ""
      ? resolved.config.autoApprovePolicy
      : undefined;

  try {
    const result = await getDeskRuntime().deskScan({
      days,
      startDate,
      endDate,
      source,
      forceRefresh,
      ...(scalpVariant ? { scalpVariant } : {}),
      ...(costPreset ? { costPreset } : {}),
      ...(enableMacroNewsBlackout !== undefined ? { enableMacroNewsBlackout } : {}),
      ...(maxDailyTrades !== undefined ? { maxDailyTrades } : {}),
      ...(autoApprovePolicy ? { autoApprovePolicy } : {}),
      useBaseline,
      ...(cleanOldRecords !== undefined ? { cleanOldRecords } : {}),
    });
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof AnalyzeInputError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    const message = err instanceof Error ? err.message : "Failed to run desk scan";
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
