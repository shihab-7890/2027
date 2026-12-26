import { NextResponse } from "next/server";
import type { Instrument, TradingMode } from "@/core/types";
import { getDeskRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type CleanupAction = "KEEP_RUN_SIGNALS" | "CLEAR_ALL_DOSSIERS" | "FULL_RESET";

export async function POST(request: Request) {
  let body: {
    action?: unknown;
    keepIds?: unknown;
    instrument?: unknown;
    mode?: unknown;
    preserveManualOutcomes?: unknown;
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

  const rawAction =
    typeof body.action === "string" ? body.action.toUpperCase() : "KEEP_RUN_SIGNALS";
  if (
    rawAction !== "KEEP_RUN_SIGNALS" &&
    rawAction !== "CLEAR_ALL_DOSSIERS" &&
    rawAction !== "FULL_RESET"
  ) {
    return NextResponse.json(
      { error: "action must be KEEP_RUN_SIGNALS, CLEAR_ALL_DOSSIERS, or FULL_RESET" },
      { status: 400 }
    );
  }
  const action: CleanupAction = rawAction;

  let instrument: Instrument | undefined;
  if (body.instrument !== undefined && body.instrument !== null && body.instrument !== "") {
    if (typeof body.instrument !== "string") {
      return NextResponse.json({ error: "instrument must be XAUUSD or BTCUSD" }, { status: 400 });
    }
    const rawInst = body.instrument.toUpperCase();
    if (rawInst !== "XAUUSD" && rawInst !== "BTCUSD") {
      return NextResponse.json({ error: "instrument must be XAUUSD or BTCUSD" }, { status: 400 });
    }
    instrument = rawInst;
  }

  let mode: TradingMode | undefined;
  if (body.mode !== undefined && body.mode !== null && body.mode !== "") {
    if (typeof body.mode !== "string") {
      return NextResponse.json({ error: "mode must be SCALP or SWING" }, { status: 400 });
    }
    const rawMode = body.mode.toUpperCase();
    if (rawMode !== "SCALP" && rawMode !== "SWING") {
      return NextResponse.json({ error: "mode must be SCALP or SWING" }, { status: 400 });
    }
    mode = rawMode;
  }

  let keepIds: string[] = [];
  if (body.keepIds !== undefined && body.keepIds !== null) {
    if (!Array.isArray(body.keepIds)) {
      return NextResponse.json({ error: "keepIds must be an array of strings" }, { status: 400 });
    }
    keepIds = body.keepIds.filter((id): id is string => typeof id === "string" && id.length > 0);
  }

  const preserveManualOutcomes = body.preserveManualOutcomes === true;

  const result = getDeskRuntime().cleanupRecords({
    action,
    keepIds,
    instrument,
    mode,
    preserveManualOutcomes,
  });

  return NextResponse.json(result);
}
