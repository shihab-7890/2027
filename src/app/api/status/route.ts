import { NextResponse } from "next/server";
import { getDeskRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json(getDeskRuntime().getStatus());
}
