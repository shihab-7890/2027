import { NextResponse } from "next/server";
import {
  parseMt5ShadowCsv,
  reconcileShadowFills,
  type ParsedShadowFillInput,
  type SimulatedRefTrade,
} from "@/core/trade-thesis";
import type { Direction, Instrument } from "@/core/types";
import { getDeskStore } from "@/db/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function buildSimulatedRefs(store: ReturnType<typeof getDeskStore>): SimulatedRefTrade[] {
  const dossiers = store.listDossiers(1000);
  const outcomes = store.getSignalOutcomesMap(dossiers.map((d) => d.id));
  return dossiers.map((d) => {
    const o = outcomes[d.id];
    const isManualClosed =
      d.outcome === "WIN" || d.outcome === "LOSS" || d.outcome === "BREAKEVEN";
    return {
      dossierId: d.id,
      instrument: d.instrument,
      direction: d.direction,
      triggerTime: d.triggerCandleTime,
      fillTime: o?.fillTime ?? null,
      entryPrice: o?.fillPrice ?? d.intendedEntry,
      exitPrice: o?.exitPrice ?? null,
      stopLoss: d.stopLoss,
      takeProfit: d.takeProfit,
      spread: d.liveSpread,
      roundTripCost: d.estimatedRoundTripCost,
      simStatus: isManualClosed ? d.outcome : o?.simStatus ?? "OPEN",
      netR: isManualClosed ? d.realizedR ?? null : o?.netR ?? null,
      approved:
        d.decision === "APPROVED" &&
        d.deskStatus !== "OVERLAP_INFO" &&
        d.alertSuppressed !== true &&
        d.visibleOnChart !== false,
    };
  });
}

function buildPayload(store: ReturnType<typeof getDeskStore>) {
  const fills = store.listMt5ShadowFills(500);
  const simRefs = buildSimulatedRefs(store);
  const summary = reconcileShadowFills(fills, simRefs);
  return { fills, summary };
}

export async function GET() {
  const store = getDeskStore();
  return NextResponse.json(buildPayload(store));
}

export async function POST(request: Request) {
  let body: {
    csvText?: unknown;
    fill?: Record<string, unknown>;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "JSON body must be an object" }, { status: 400 });
  }

  const store = getDeskStore();

  if (typeof body.csvText === "string" && body.csvText.trim().length > 0) {
    const parsed = parseMt5ShadowCsv(body.csvText);
    if (parsed.fills.length === 0) {
      return NextResponse.json(
        { error: parsed.errors[0] ?? "No valid rows found in CSV.", errors: parsed.errors },
        { status: 400 }
      );
    }
    const inserted = store.insertMt5ShadowFills(parsed.fills);
    return NextResponse.json({
      insertedCount: inserted.length,
      parseErrors: parsed.errors,
      ...buildPayload(store),
    });
  }

  if (body.fill && typeof body.fill === "object" && !Array.isArray(body.fill)) {
    const f = body.fill;
    const rawInst = typeof f.instrument === "string" ? f.instrument.toUpperCase() : "XAUUSD";
    const instrument: Instrument = rawInst === "BTCUSD" ? "BTCUSD" : "XAUUSD";
    const rawDir = typeof f.direction === "string" ? f.direction.toUpperCase() : "LONG";
    const direction: Direction = rawDir === "SHORT" || rawDir === "SELL" ? "SHORT" : "LONG";

    const fillTimeMs =
      typeof f.fillTime === "number" && Number.isFinite(f.fillTime)
        ? f.fillTime
        : typeof f.fillTime === "string"
          ? Date.parse(f.fillTime.endsWith("Z") ? f.fillTime : `${f.fillTime}Z`)
          : NaN;
    const fillPrice = Number(f.fillPrice);

    if (!Number.isFinite(fillTimeMs) || !Number.isFinite(fillPrice) || fillPrice <= 0) {
      return NextResponse.json(
        { error: "Valid fillTime (UTC ISO) and positive fillPrice are required." },
        { status: 400 }
      );
    }

    const exitTimeRaw =
      typeof f.exitTime === "string" && f.exitTime.trim().length > 0
        ? Date.parse(f.exitTime.endsWith("Z") ? f.exitTime : `${f.exitTime}Z`)
        : typeof f.exitTime === "number" && Number.isFinite(f.exitTime)
          ? f.exitTime
          : NaN;

    const exitPriceNum = f.exitPrice !== undefined && f.exitPrice !== "" && f.exitPrice !== null ? Number(f.exitPrice) : NaN;
    const netRNum = f.netR !== undefined && f.netR !== "" && f.netR !== null ? Number(f.netR) : NaN;
    const lotNum = f.lotSize !== undefined && f.lotSize !== "" && f.lotSize !== null ? Number(f.lotSize) : NaN;

    const row: ParsedShadowFillInput = {
      dossierId:
        typeof f.dossierId === "string" && f.dossierId.trim().length > 0
          ? f.dossierId.trim()
          : null,
      instrument,
      direction,
      fillTime: fillTimeMs,
      exitTime: Number.isFinite(exitTimeRaw) ? exitTimeRaw : null,
      fillPrice,
      exitPrice: Number.isFinite(exitPriceNum) && exitPriceNum > 0 ? exitPriceNum : null,
      spread: Number.isFinite(Number(f.spread)) ? Math.max(0, Number(f.spread)) : 0,
      commission: Number.isFinite(Number(f.commission)) ? Math.max(0, Number(f.commission)) : 0,
      slippage: Number.isFinite(Number(f.slippage)) ? Number(f.slippage) : 0,
      netR: Number.isFinite(netRNum) ? netRNum : null,
      lotSize: Number.isFinite(lotNum) && lotNum > 0 ? lotNum : null,
      notes: typeof f.notes === "string" ? f.notes.trim().slice(0, 300) : "",
    };

    const inserted = store.insertMt5ShadowFills([row]);
    return NextResponse.json({
      insertedCount: inserted.length,
      parseErrors: [],
      ...buildPayload(store),
    });
  }

  return NextResponse.json(
    { error: "Provide either csvText or a single fill object." },
    { status: 400 }
  );
}

export async function DELETE(request: Request) {
  const { searchParams } = new URL(request.url);
  const id = (searchParams.get("id") || "").trim();
  if (!id) {
    return NextResponse.json({ error: "Missing fill id query parameter." }, { status: 400 });
  }
  const store = getDeskStore();
  const deleted = store.deleteMt5ShadowFill(id);
  if (!deleted) {
    return NextResponse.json({ error: "Shadow fill not found." }, { status: 404 });
  }
  return NextResponse.json({ deletedId: id, ...buildPayload(store) });
}
