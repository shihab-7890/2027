import { NextResponse } from "next/server";
import type { Instrument } from "@/core/types";
import { getArchiveJobManager } from "@/server/archive-job";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json(getArchiveJobManager().getState(), {
    headers: { "Cache-Control": "no-store" },
  });
}

export async function POST(request: Request) {
  let body: {
    instrument?: unknown;
    days?: unknown;
    startDate?: unknown;
    endDate?: unknown;
    force?: unknown;
  } = {};

  try {
    const text = await request.text();
    if (text.trim()) {
      body = JSON.parse(text) as typeof body;
    }
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const rawInst = typeof body.instrument === "string" ? body.instrument.toUpperCase() : "ALL";
  if (rawInst !== "ALL" && rawInst !== "XAUUSD" && rawInst !== "BTCUSD") {
    return NextResponse.json({ error: "instrument must be ALL, XAUUSD, or BTCUSD" }, { status: 400 });
  }
  const instruments: Instrument[] = rawInst === "ALL" ? ["XAUUSD", "BTCUSD"] : [rawInst];

  try {
    const state = getArchiveJobManager().start({
      instruments,
      days: body.days !== undefined ? Number(body.days) : 730,
      startDate: typeof body.startDate === "string" ? body.startDate.trim() : undefined,
      endDate: typeof body.endDate === "string" ? body.endDate.trim() : undefined,
      force: body.force === true,
    });
    return NextResponse.json(state, { status: state.status === "RUNNING" ? 202 : 200 });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to start archive download";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
