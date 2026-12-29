import { NextResponse } from "next/server";
import type { HumanDecision } from "@/core/types";
import { getDeskStore } from "@/db/store";
import { getDeskRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  let body: { decision?: HumanDecision; note?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "JSON body must be an object" }, { status: 400 });
  }

  if (body.decision !== "APPROVED" && body.decision !== "VETOED") {
    return NextResponse.json({ error: "decision must be APPROVED or VETOED" }, { status: 400 });
  }

  const note = typeof body.note === "string" ? body.note.slice(0, 280) : undefined;
  const store = getDeskStore();
  const result = store.updateDecisionLocked(id, body.decision, note);
  if (!result.dossier) {
    return NextResponse.json({ error: "Dossier not found" }, { status: 404 });
  }
  if (result.locked) {
    return NextResponse.json(
      {
        error: result.reason ?? "Decision locked after trade exit.",
        dossier: result.dossier,
        stats: store.getJournalStats(),
      },
      { status: 409 }
    );
  }

  getDeskRuntime().patchCachedSignal(result.dossier);
  return NextResponse.json({ dossier: result.dossier, stats: store.getJournalStats() });
}
