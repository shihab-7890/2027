import { NextResponse } from "next/server";
import type { Instrument, TradingMode } from "@/core/types";
import { getDeskRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const rawInst = (searchParams.get("instrument") || "XAUUSD").toUpperCase();
  if (rawInst !== "XAUUSD" && rawInst !== "BTCUSD") {
    return NextResponse.json({ error: "instrument must be XAUUSD or BTCUSD" }, { status: 400 });
  }
  const instrument: Instrument = rawInst;

  const rawMode = (searchParams.get("mode") || "SCALP").toUpperCase();
  if (rawMode !== "SCALP" && rawMode !== "SWING") {
    return NextResponse.json({ error: "mode must be SCALP or SWING" }, { status: 400 });
  }
  const mode: TradingMode = rawMode;

  const rawFormat = (searchParams.get("format") || "md").toLowerCase();
  if (rawFormat !== "md" && rawFormat !== "json" && rawFormat !== "csv") {
    return NextResponse.json({ error: "format must be md, json, or csv" }, { status: 400 });
  }
  const format: "md" | "json" | "csv" = rawFormat;

  const report = getDeskRuntime().buildDeepReport(instrument, mode, format);
  if (!report) {
    return NextResponse.json(
      {
        error: `No analyzed run cached for ${instrument} (${mode}). Click Fetch & Analyze first.`,
      },
      { status: 404 }
    );
  }

  return new NextResponse(report.body, {
    status: 200,
    headers: {
      "Content-Type": report.contentType,
      "Content-Disposition": `attachment; filename="${report.filename}"`,
      "Cache-Control": "no-store",
    },
  });
}
