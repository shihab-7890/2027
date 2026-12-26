import { NextResponse } from "next/server";
import type { Instrument, Timeframe, TradingMode } from "@/core/types";
import { getDeskRuntime } from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VALID_TFS: Timeframe[] = ["1m", "5m", "15m", "1h", "4h", "1d"];

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const instrument: Instrument =
    searchParams.get("instrument") === "BTCUSD" ? "BTCUSD" : "XAUUSD";
  const mode: TradingMode = searchParams.get("mode") === "SWING" ? "SWING" : "SCALP";
  const tfParam = searchParams.get("tf") as Timeframe | null;
  const tf: Timeframe = tfParam && VALID_TFS.includes(tfParam) ? tfParam : "15m";

  const cached = getDeskRuntime().getCandles(instrument, mode, tf);
  return NextResponse.json({
    instrument,
    mode,
    timeframe: tf,
    cached: cached.cached,
    fetchedAt: cached.fetchedAt,
    candles: cached.candles,
    emaSeries: cached.emaSeries,
    snapshot: cached.snapshot,
  });
}
