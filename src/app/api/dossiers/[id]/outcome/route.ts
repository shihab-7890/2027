import { NextResponse } from "next/server";
import type { TradeOutcome } from "@/core/types";
import { getDeskStore } from "@/db/store";
import { getDeskRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  let body: { outcome?: TradeOutcome; realizedR?: number };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "JSON body must be an object" }, { status: 400 });
  }

  if (!body.outcome || !["WIN", "LOSS", "BREAKEVEN", "EXPIRED"].includes(body.outcome)) {
    return NextResponse.json({ error: "Invalid outcome" }, { status: 400 });
  }

  const rawR = Number(body.realizedR ?? 0);
  if (!Number.isFinite(rawR) || Math.abs(rawR) > 25) {
    return NextResponse.json({ error: "realizedR must be a finite number between -25 and 25" }, { status: 400 });
  }

  const store = getDeskStore();
  const updated = store.updateOutcome(id, body.outcome, rawR);
  if (!updated) {
    return NextResponse.json({ error: "Dossier not found" }, { status: 404 });
  }

  getDeskRuntime().patchCachedSignal(updated);
  return NextResponse.json({ dossier: updated, stats: store.getJournalStats() });
}
