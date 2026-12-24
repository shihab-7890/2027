import { NextResponse } from "next/server";
import type { Instrument, TradingMode } from "@/core/types";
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

  try {
    const result = await getDeskRuntime().analyze({
      instrument,
      mode,
      days,
      startDate,
      endDate,
      source,
      forceRefresh,
    });
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof AnalyzeInputError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    const message = err instanceof Error ? err.message : "Failed to fetch and analyze candles";
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
