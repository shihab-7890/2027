import { NextResponse } from "next/server";
import { getDeskStore } from "@/db/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const store = getDeskStore();
  const dossiers = store.listDossiers(500);
  return NextResponse.json({
    dossiers,
    signalOutcomes: store.getSignalOutcomesMap(dossiers.map((d) => d.id)),
    stats: store.getJournalStats(),
  });
}
