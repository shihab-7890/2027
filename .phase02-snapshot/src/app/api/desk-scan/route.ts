import { NextResponse } from "next/server";
import type { AutoApprovePolicy } from "@/core/types";
import {
  AnalyzeInputError,
  getDeskRuntime,
  type DataSourceRequest,
} from "@/server/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  let body: {
    days?: unknown;
    startDate?: unknown;
    endDate?: unknown;
    source?: unknown;
    forceRefresh?: unknown;
    autoApprovePolicy?: unknown;
    cleanOldRecords?: unknown;
  } = {};

  try {
    const text = await request.text();
    if (text.trim().length > 0) {
      body = JSON.parse(text) as typeof body;
    }
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "JSON body must be an object" }, { status: 400 });
  }

  let days: number | undefined;
  if (body.days !== undefined) {
    const rawDays = Number(body.days);
    if (!Number.isFinite(rawDays)) {
      return NextResponse.json({ error: "days must be a finite number" }, { status: 400 });
    }
    days = Math.max(1, Math.min(90, Math.floor(rawDays)));
  }

  let startDate: string | undefined;
  if (body.startDate !== undefined && body.startDate !== null && body.startDate !== "") {
    if (typeof body.startDate !== "string") {
      return NextResponse.json({ error: "startDate must be a YYYY-MM-DD string" }, { status: 400 });
    }
    startDate = body.startDate.trim();
  }

  let endDate: string | undefined;
  if (body.endDate !== undefined && body.endDate !== null && body.endDate !== "") {
    if (typeof body.endDate !== "string") {
      return NextResponse.json({ error: "endDate must be a YYYY-MM-DD string" }, { status: 400 });
    }
    endDate = body.endDate.trim();
  }

  const rawSource = typeof body.source === "string" ? body.source.toUpperCase() : "AUTO";
  if (rawSource !== "AUTO" && rawSource !== "FINAGE" && rawSource !== "DEMO") {
    return NextResponse.json({ error: "source must be AUTO, FINAGE, or DEMO" }, { status: 400 });
  }
  const source: DataSourceRequest = rawSource;
  const forceRefresh = body.forceRefresh === true;
  const cleanOldRecords = body.cleanOldRecords === undefined ? undefined : body.cleanOldRecords !== false;

  let autoApprovePolicy: AutoApprovePolicy | undefined;
  if (
    body.autoApprovePolicy !== undefined &&
    body.autoApprovePolicy !== null &&
    body.autoApprovePolicy !== ""
  ) {
    if (typeof body.autoApprovePolicy !== "string") {
      return NextResponse.json({ error: "autoApprovePolicy must be a string" }, { status: 400 });
    }
    const p = body.autoApprovePolicy.toUpperCase();
    if (
      p !== "AUTO_A_PLUS_A" &&
      p !== "AUTO_A_PLUS_ONLY" &&
      p !== "AUTO_A_PLUS_PLUS_HIGH_ATR" &&
      p !== "MANUAL_ONLY"
    ) {
      return NextResponse.json(
        {
          error:
            "autoApprovePolicy must be AUTO_A_PLUS_A, AUTO_A_PLUS_ONLY, AUTO_A_PLUS_PLUS_HIGH_ATR, or MANUAL_ONLY",
        },
        { status: 400 }
      );
    }
    autoApprovePolicy = p;
  }

  try {
    const result = await getDeskRuntime().deskScan({
      days,
      startDate,
      endDate,
      source,
      forceRefresh,
      autoApprovePolicy,
      ...(cleanOldRecords !== undefined ? { cleanOldRecords } : {}),
    });
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof AnalyzeInputError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    const message = err instanceof Error ? err.message : "Failed to run desk scan";
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
