import { NextResponse } from "next/server";
import type { AutoApprovePolicy } from "@/core/types";
import { getDeskStore } from "@/db/store";
import { getDeskRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  let body: { policy?: unknown } = {};
  try {
    const text = await request.text();
    if (text.trim().length > 0) {
      body = JSON.parse(text) as { policy?: unknown };
    }
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const rawPolicy =
    typeof body?.policy === "string" ? body.policy.toUpperCase() : "AUTO_A_PLUS_A";
  if (
    rawPolicy !== "AUTO_A_PLUS_A" &&
    rawPolicy !== "AUTO_A_PLUS_ONLY" &&
    rawPolicy !== "AUTO_A_PLUS_PLUS_HIGH_ATR" &&
    rawPolicy !== "MANUAL_ONLY"
  ) {
    return NextResponse.json(
      {
        error:
          "policy must be AUTO_A_PLUS_A, AUTO_A_PLUS_ONLY, AUTO_A_PLUS_PLUS_HIGH_ATR, or MANUAL_ONLY",
      },
      { status: 400 }
    );
  }
  const policy: AutoApprovePolicy = rawPolicy;

  const store = getDeskStore();
  const runtimeRef = getDeskRuntime();
  const summary = store.autoTriagePending(policy);

  for (const id of summary.updatedIds) {
    const updated = store.getDossierById(id);
    if (updated) {
      runtimeRef.patchCachedSignal(updated);
    }
  }

  return NextResponse.json({
    policy,
    ...summary,
    stats: store.getJournalStats(),
  });
}
