import { NextResponse } from "next/server";
import {
  DEFAULT_MATCH_WINDOW_MS,
  parseLiveFillsCsv,
  reconcileLiveFills,
  type LiveFillStatus,
  type LiveSimRefTrade,
  type ParsedLiveFillInput,
} from "@/core/phase4-reconciliation";
import type { Direction, Instrument } from "@/core/types";
import { getDeskStore } from "@/db/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function buildSimRefs(store: ReturnType<typeof getDeskStore>): LiveSimRefTrade[] {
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
      exitTime: o?.exitTime ?? null,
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
  const fills = store.listLiveFills(500);
  const simRefs = buildSimRefs(store);
  const summary = reconcileLiveFills(fills, simRefs, DEFAULT_MATCH_WINDOW_MS);
  return {
    fills,
    summary,
    humanVetoScorecard: store.getHumanVetoScorecard(),
  };
}

function normalizeStatus(raw: unknown): LiveFillStatus {
  const upper = typeof raw === "string" ? raw.trim().toUpperCase() : "FILLED";
  if (upper === "MISSED") return "MISSED";
  if (upper === "MANUAL_SKIP" || upper === "SKIP" || upper === "SKIPPED") return "MANUAL_SKIP";
  return "FILLED";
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
    const parsed = parseLiveFillsCsv(body.csvText);
    if (parsed.fills.length === 0) {
      return NextResponse.json(
        { error: parsed.errors[0] ?? "No valid rows found in CSV.", errors: parsed.errors },
        { status: 400 }
      );
    }
    const inserted = store.insertLiveFills(parsed.fills);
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
    const status = normalizeStatus(f.status);

    const fillTimeRaw = f.fillTime;
    const fillTimeMs =
      typeof fillTimeRaw === "number" && Number.isFinite(fillTimeRaw)
        ? fillTimeRaw
        : typeof fillTimeRaw === "string" && fillTimeRaw.trim().length > 0
          ? Date.parse(/Z|[+-]\d{2}:?\d{2}$/i.test(fillTimeRaw.trim()) ? fillTimeRaw.trim() : `${fillTimeRaw.trim()}Z`)
          : NaN;

    if (!Number.isFinite(fillTimeMs)) {
      return NextResponse.json({ error: "Valid fillTime (UTC ISO) is required." }, { status: 400 });
    }

    const fillPriceRaw = f.brokerFillPrice ?? f.fillPrice;
    const fillPriceNum =
      fillPriceRaw !== undefined && fillPriceRaw !== "" && fillPriceRaw !== null
        ? Number(fillPriceRaw)
        : NaN;
    const brokerFillPrice =
      Number.isFinite(fillPriceNum) && fillPriceNum > 0 ? fillPriceNum : null;

    if (status === "FILLED" && brokerFillPrice === null) {
      return NextResponse.json(
        { error: "FILLED status requires a positive brokerFillPrice." },
        { status: 400 }
      );
    }

    const exitTimeRaw = f.exitTime;
    const exitTimeMs =
      typeof exitTimeRaw === "number" && Number.isFinite(exitTimeRaw)
        ? exitTimeRaw
        : typeof exitTimeRaw === "string" && exitTimeRaw.trim().length > 0
          ? Date.parse(/Z|[+-]\d{2}:?\d{2}$/i.test(exitTimeRaw.trim()) ? exitTimeRaw.trim() : `${exitTimeRaw.trim()}Z`)
          : NaN;

    const exitPriceRaw = f.brokerExitPrice ?? f.exitPrice;
    const exitPriceNum =
      exitPriceRaw !== undefined && exitPriceRaw !== "" && exitPriceRaw !== null
        ? Number(exitPriceRaw)
        : NaN;
    const netRRaw = f.brokerNetR ?? f.netR;
    const netRNum = netRRaw !== undefined && netRRaw !== "" && netRRaw !== null ? Number(netRRaw) : NaN;
    const lotNum = f.lotSize !== undefined && f.lotSize !== "" && f.lotSize !== null ? Number(f.lotSize) : NaN;

    const numOrZero = (v: unknown) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : 0;
    };

    const row: ParsedLiveFillInput = {
      dossierId:
        typeof f.dossierId === "string" && f.dossierId.trim().length > 0
          ? f.dossierId.trim()
          : null,
      instrument,
      direction,
      status,
      fillTime: fillTimeMs,
      exitTime: Number.isFinite(exitTimeMs) ? exitTimeMs : null,
      brokerFillPrice,
      brokerExitPrice: Number.isFinite(exitPriceNum) && exitPriceNum > 0 ? exitPriceNum : null,
      brokerSpreadUsd: Math.max(0, numOrZero(f.brokerSpreadUsd ?? f.spread)),
      brokerCommissionUsd: Math.max(0, numOrZero(f.brokerCommissionUsd ?? f.commission)),
      brokerSwapUsd: Math.max(0, numOrZero(f.brokerSwapUsd ?? f.swap)),
      brokerSlippageUsd: numOrZero(f.brokerSlippageUsd ?? f.slippage),
      brokerNetR: Number.isFinite(netRNum) ? netRNum : null,
      lotSize: Number.isFinite(lotNum) && lotNum > 0 ? lotNum : null,
      notes: typeof f.notes === "string" ? f.notes.trim().slice(0, 300) : "",
    };

    const inserted = store.insertLiveFills([row]);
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
  const deleted = store.deleteLiveFill(id);
  if (!deleted) {
    return NextResponse.json({ error: "Live fill not found." }, { status: 404 });
  }
  return NextResponse.json({ deletedId: id, ...buildPayload(store) });
}
