import { NextResponse } from "next/server";
import { getDeskStore } from "@/db/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const store = getDeskStore();
  return NextResponse.json({
    dossiers: store.listDossiers(100),
    stats: store.getJournalStats(),
  });
}
