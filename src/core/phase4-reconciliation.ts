import { getNewYorkLocalTime } from "./sim-helpers";
import { isXauMarketClosedUtc } from "./regime-gate";
import type { Direction, Instrument, TradeDossier, TradeOutcome } from "./types";

/**
 * Phase 4 Pure Reconciliation, Human Veto Lift, MTD Ladder & Pre-Exit Lock Module.
 * Zero Node.js, Next.js, React, SQLite, or environment dependencies.
 */

export type LiveFillStatus = "FILLED" | "MISSED" | "MANUAL_SKIP";

export interface LiveFillRecord {
  id: string;
  dossierId: string | null;
  instrument: Instrument;
  direction: Direction;
  status: LiveFillStatus;
  fillTime: number;
  exitTime: number | null;
  brokerFillPrice: number | null;
  brokerExitPrice: number | null;
  brokerSpreadUsd: number;
  brokerCommissionUsd: number;
  brokerSwapUsd: number;
  brokerSlippageUsd: number;
  brokerNetR: number | null;
  lotSize: number | null;
  notes: string;
  createdAt: number;
}

export interface ParsedLiveFillInput {
  dossierId: string | null;
  instrument: Instrument;
  direction: Direction;
  status: LiveFillStatus;
  fillTime: number;
  exitTime: number | null;
  brokerFillPrice: number | null;
  brokerExitPrice: number | null;
  brokerSpreadUsd: number;
  brokerCommissionUsd: number;
  brokerSwapUsd: number;
  brokerSlippageUsd: number;
  brokerNetR: number | null;
  lotSize: number | null;
  notes: string;
}

export interface LiveSimRefTrade {
  dossierId: string;
  instrument: Instrument;
  direction: Direction;
  triggerTime: number;
  fillTime: number | null;
  exitTime: number | null;
  entryPrice: number;
  exitPrice: number | null;
  stopLoss: number;
  takeProfit: number;
  spread: number;
  roundTripCost: number;
  simStatus: string;
  netR: number | null;
  approved: boolean;
}

export interface LiveReconcileRow {
  fill: LiveFillRecord;
  matched: LiveSimRefTrade | null;
  matchType: "DOSSIER_ID" | "TIMESTAMP_WINDOW" | "UNMATCHED";
  entrySlippageUsd: number | null;
  allInCostUsdPerOz: number | null;
  netRDelta: number | null;
}

export interface LiveDriftSummary {
  totalLoggedFills: number;
  filledCount: number;
  missedLoggedCount: number;
  manualSkipCount: number;
  matchedTrades: number;
  unmatchedCount: number;
  simulatedInWindowCount: number;
  missedSimCount: number;
  missedSignalPct: number | null;
  avgEntrySlippageUsd: number | null;
  avgSpreadUsd: number | null;
  avgCommissionUsd: number | null;
  avgSwapUsd: number | null;
  avgAllInCostUsdPerOz: number | null;
  rolling20TradesCount: number;
  rolling20AvgAllInCostUsdPerOz: number | null;
  rolling20MissedSignalPct: number | null;
  cumulativeRDelta: number | null;
  avgRDelta: number | null;
  rawEcnBaselineUsd: number;
  stressBaselineUsd: number;
  highCostWarning: boolean;
  highMissWarning: boolean;
  amberWarning: boolean;
  warningReasons: string[];
  verdict: "EMPTY" | "SAMPLE_SMALL" | "WARN_DRIFT" | "ON_MODEL";
  verdictDetail: string;
  rows: LiveReconcileRow[];
}

export const RAW_ECN_BASELINE_USD_PER_OZ = 0.25;
export const STRESS_BASELINE_USD_PER_OZ = 0.57;
export const WARN_ALL_IN_COST_USD_PER_OZ = 0.35;
export const WARN_MISSED_SIGNAL_PCT = 15;
export const DEFAULT_MATCH_WINDOW_MS = 5 * 60_000;

/**
 * Matches the frozen Phase 3 MTD_LADDER_SOFT throttle used by V4_5_COMPOUNDER.
 */
export function computeMtdLadderMultiplier(mtdPnlR: number): {
  mult: 1 | 0.75 | 0.5 | 0.25;
  tier: string;
} {
  if (!Number.isFinite(mtdPnlR)) return { mult: 1, tier: "NORMAL" };
  if (mtdPnlR <= -7) return { mult: 0.25, tier: "MTD <= -7R" };
  if (mtdPnlR <= -5) return { mult: 0.5, tier: "MTD <= -5R" };
  if (mtdPnlR <= -3) return { mult: 0.75, tier: "MTD <= -3R" };
  return { mult: 1, tier: "NORMAL" };
}

/**
 * Pure DST-exact ET rollover countdown matching `dstRolloverFlatEt: true` on V4_5_COMPOUNDER:
 * Daily flat at 16:30 ET, Friday weekend flat at 15:30 ET.
 */
export function formatDstRolloverCountdown(
  refMs: number,
  instrument: Instrument = "XAUUSD"
): {
  label: string;
  shortLabel: string;
  isClosed: boolean;
  isPastCutoff: boolean;
  etClock: string;
} {
  if (instrument === "BTCUSD") {
    return {
      label: "24/7 Spot (No Rollover Flat)",
      shortLabel: "24/7 Open",
      isClosed: false,
      isPastCutoff: false,
      etClock: "24/7",
    };
  }
  const ny = getNewYorkLocalTime(refMs);
  const etClock = `${String(ny.hour).padStart(2, "0")}:${String(ny.minute).padStart(2, "0")} ET`;
  const closed = isXauMarketClosedUtc(refMs);
  if (closed) {
    return {
      label: `Market Closed (${ny.weekday} ${etClock})`,
      shortLabel: "STALE/CLOSED",
      isClosed: true,
      isPastCutoff: true,
      etClock,
    };
  }

  const isFriday = ny.weekday === "Fri";
  const targetMin = isFriday ? 15 * 60 + 30 : 16 * 60 + 30;
  const targetLabel = isFriday ? "Fri 15:30 ET" : "Flat 16:30 ET";
  const diffMin = targetMin - ny.minutesSinceMidnight;

  if (diffMin <= 0) {
    return {
      label: `Past ${targetLabel} (${etClock})`,
      shortLabel: `Past ${targetLabel}`,
      isClosed: false,
      isPastCutoff: true,
      etClock,
    };
  }

  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  return {
    label: `${targetLabel} in ${hours}h ${String(mins).padStart(2, "0")}m`,
    shortLabel: `${targetLabel} · ${hours}h${String(mins).padStart(2, "0")}m`,
    isClosed: false,
    isPastCutoff: false,
    etClock,
  };
}

/**
 * Pure pre-exit lock check preventing hindsight edits to human APPROVED/VETOED decisions.
 */
export function checkPreExitDecisionLock(params: {
  outcome: TradeOutcome;
  simExitTime: number | null | undefined;
  nowMs: number;
}): { locked: boolean; reason: string | null } {
  const settled = new Set<TradeOutcome>(["WIN", "LOSS", "BREAKEVEN", "EXPIRED"]);
  if (settled.has(params.outcome)) {
    return {
      locked: true,
      reason: `Decision locked: trade is already settled (${params.outcome}).`,
    };
  }
  if (
    params.simExitTime !== null &&
    params.simExitTime !== undefined &&
    Number.isFinite(params.simExitTime) &&
    params.nowMs >= params.simExitTime
  ) {
    return {
      locked: true,
      reason: `Decision locked: trade exited at ${new Date(params.simExitTime).toISOString().slice(0, 16)}Z (decidedAt must be < exitTime).`,
    };
  }
  return { locked: false, reason: null };
}

function splitCsvLine(line: string): string[] {
  const result: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      result.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  result.push(cur.trim());
  return result;
}

function parseTimestampMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{10}$/.test(trimmed)) return Number(trimmed) * 1000;
  if (/^\d{13}$/.test(trimmed)) return Number(trimmed);
  const normalized = trimmed.replace(/\./g, "-").replace(" ", "T");
  const withZ = /Z|[+-]\d{2}:?\d{2}$/i.test(normalized) ? normalized : `${normalized}Z`;
  const parsed = Date.parse(withZ);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeStatus(raw: string | undefined): LiveFillStatus {
  const upper = (raw ?? "FILLED").trim().toUpperCase();
  if (upper === "MISSED") return "MISSED";
  if (upper === "MANUAL_SKIP" || upper === "SKIP" || upper === "SKIPPED") return "MANUAL_SKIP";
  return "FILLED";
}

export function parseLiveFillsCsv(csvText: string): {
  fills: ParsedLiveFillInput[];
  errors: string[];
} {
  const lines = csvText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) {
    return { fills: [], errors: ["CSV needs a header row and at least one row."] };
  }

  const headers = splitCsvLine(lines[0]).map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ""));
  const col = (...aliases: string[]) => headers.findIndex((h) => aliases.includes(h));

  const idxDossier = col("dossierid", "signalid", "id");
  const idxInst = col("instrument", "symbol", "pair");
  const idxDir = col("direction", "side", "type");
  const idxStatus = col("status", "fillstatus");
  const idxFillTime = col("filltime", "entrytime", "opentime", "time", "timestamp");
  const idxExitTime = col("exittime", "closetime");
  const idxFillPrice = col("brokerfillprice", "fillprice", "entryprice", "openprice", "price");
  const idxExitPrice = col("brokerexitprice", "exitprice", "closeprice");
  const idxSpread = col("brokerspreadusd", "spreadusd", "spread");
  const idxComm = col("brokercommissionusd", "commissionusd", "commission", "comm");
  const idxSwap = col("brokerswapusd", "swapusd", "swap");
  const idxSlip = col("brokerslippageusd", "slippageusd", "slippage", "slip");
  const idxNetR = col("brokernetr", "netr", "rmultiple", "r", "realizedr");
  const idxLots = col("lotsize", "lots", "volume");
  const idxNotes = col("notes", "comment");

  if (idxFillTime === -1) {
    return {
      fills: [],
      errors: ["CSV must include fillTime (or entry_time / open_time / timestamp)."],
    };
  }

  const fills: ParsedLiveFillInput[] = [];
  const errors: string[] = [];

  for (let i = 1; i < lines.length; i += 1) {
    const cells = splitCsvLine(lines[i]);
    const rawTime = cells[idxFillTime] ?? "";
    const fillTime = parseTimestampMs(rawTime);
    if (fillTime === null) {
      errors.push(`Row ${i + 1}: invalid fillTime ("${rawTime}").`);
      continue;
    }

    const status = normalizeStatus(idxStatus !== -1 ? cells[idxStatus] : undefined);
    const fillPriceRaw = idxFillPrice !== -1 ? cells[idxFillPrice] ?? "" : "";
    const fillPriceNum = fillPriceRaw !== "" ? Number(fillPriceRaw) : NaN;
    const brokerFillPrice =
      Number.isFinite(fillPriceNum) && fillPriceNum > 0 ? fillPriceNum : null;

    if (status === "FILLED" && brokerFillPrice === null) {
      errors.push(`Row ${i + 1}: FILLED row requires positive brokerFillPrice/fillPrice.`);
      continue;
    }

    const rawInst = (idxInst !== -1 ? cells[idxInst] : "XAUUSD")?.toUpperCase() ?? "XAUUSD";
    const instrument: Instrument = rawInst.includes("BTC") ? "BTCUSD" : "XAUUSD";

    const rawDir = (idxDir !== -1 ? cells[idxDir] : "LONG")?.toUpperCase() ?? "LONG";
    const direction: Direction =
      rawDir.includes("SELL") || rawDir.includes("SHORT") ? "SHORT" : "LONG";

    const exitTimeRaw = idxExitTime !== -1 ? cells[idxExitTime] ?? "" : "";
    const exitTime = exitTimeRaw ? parseTimestampMs(exitTimeRaw) : null;
    const exitPriceRaw = idxExitPrice !== -1 ? cells[idxExitPrice] ?? "" : "";
    const exitPriceNum = exitPriceRaw !== "" ? Number(exitPriceRaw) : NaN;
    const brokerExitPrice =
      Number.isFinite(exitPriceNum) && exitPriceNum > 0 ? exitPriceNum : null;

    const toNum = (idx: number): number => {
      if (idx === -1) return 0;
      const n = Number(cells[idx] ?? "");
      return Number.isFinite(n) ? n : 0;
    };
    const netRRaw = idxNetR !== -1 ? cells[idxNetR] ?? "" : "";
    const netRNum = netRRaw !== "" ? Number(netRRaw) : NaN;
    const brokerNetR = Number.isFinite(netRNum) ? netRNum : null;

    const lotsRaw = idxLots !== -1 ? cells[idxLots] ?? "" : "";
    const lotsNum = lotsRaw !== "" ? Number(lotsRaw) : NaN;
    const lotSize = Number.isFinite(lotsNum) && lotsNum > 0 ? lotsNum : null;

    fills.push({
      dossierId: idxDossier !== -1 && cells[idxDossier] ? cells[idxDossier] : null,
      instrument,
      direction,
      status,
      fillTime,
      exitTime,
      brokerFillPrice,
      brokerExitPrice,
      brokerSpreadUsd: Math.max(0, toNum(idxSpread)),
      brokerCommissionUsd: Math.max(0, toNum(idxComm)),
      brokerSwapUsd: Math.max(0, toNum(idxSwap)),
      brokerSlippageUsd: toNum(idxSlip),
      brokerNetR,
      lotSize,
      notes: idxNotes !== -1 ? cells[idxNotes] ?? "" : "",
    });
  }

  return { fills, errors };
}

function mean(vals: readonly number[]): number | null {
  if (vals.length === 0) return null;
  return Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(3));
}

export function reconcileLiveFills(
  liveFills: readonly LiveFillRecord[],
  simulatedTrades: readonly LiveSimRefTrade[],
  matchWindowMs = DEFAULT_MATCH_WINDOW_MS
): LiveDriftSummary {
  if (liveFills.length === 0) {
    return {
      totalLoggedFills: 0,
      filledCount: 0,
      missedLoggedCount: 0,
      manualSkipCount: 0,
      matchedTrades: 0,
      unmatchedCount: 0,
      simulatedInWindowCount: 0,
      missedSimCount: 0,
      missedSignalPct: null,
      avgEntrySlippageUsd: null,
      avgSpreadUsd: null,
      avgCommissionUsd: null,
      avgSwapUsd: null,
      avgAllInCostUsdPerOz: null,
      rolling20TradesCount: 0,
      rolling20AvgAllInCostUsdPerOz: null,
      rolling20MissedSignalPct: null,
      cumulativeRDelta: null,
      avgRDelta: null,
      rawEcnBaselineUsd: RAW_ECN_BASELINE_USD_PER_OZ,
      stressBaselineUsd: STRESS_BASELINE_USD_PER_OZ,
      highCostWarning: false,
      highMissWarning: false,
      amberWarning: false,
      warningReasons: [],
      verdict: "EMPTY",
      verdictDetail:
        "Log real Raw ECN demo/micro-lot fills (or MISSED / MANUAL_SKIP) to measure broker cost vs. $0.25 model and cumulative R delta.",
      rows: [],
    };
  }

  const byId = new Map<string, LiveSimRefTrade>();
  for (const s of simulatedTrades) {
    byId.set(s.dossierId, s);
  }

  const sorted = [...liveFills].sort((a, b) => b.fillTime - a.fillTime);
  const matchedSimIds = new Set<string>();
  const rows: LiveReconcileRow[] = [];

  for (const fill of sorted) {
    let matched: LiveSimRefTrade | null = null;
    let matchType: LiveReconcileRow["matchType"] = "UNMATCHED";

    if (fill.dossierId && byId.has(fill.dossierId)) {
      matched = byId.get(fill.dossierId) ?? null;
      matchType = "DOSSIER_ID";
    } else {
      let bestDist = Infinity;
      for (const s of simulatedTrades) {
        if (s.instrument !== fill.instrument || s.direction !== fill.direction) continue;
        if (matchedSimIds.has(s.dossierId)) continue;
        const refTime = s.fillTime ?? s.triggerTime;
        const dist = Math.abs(refTime - fill.fillTime);
        if (dist <= matchWindowMs && dist < bestDist) {
          bestDist = dist;
          matched = s;
          matchType = "TIMESTAMP_WINDOW";
        }
      }
    }

    if (matched) matchedSimIds.add(matched.dossierId);

    const isFilled = fill.status === "FILLED";
    const entrySlippageUsd =
      isFilled && fill.brokerFillPrice !== null && matched
        ? fill.direction === "LONG"
          ? Number((fill.brokerFillPrice - matched.entryPrice).toFixed(3))
          : Number((matched.entryPrice - fill.brokerFillPrice).toFixed(3))
        : isFilled
          ? Number(fill.brokerSlippageUsd.toFixed(3))
          : null;

    // Half-spread overlap note: matched.entryPrice already embeds ~0.5 * matched.spread on simulated fills.
    const estimatedSpreadOverlapUsd =
      isFilled && fill.brokerFillPrice !== null && matched && fill.brokerSpreadUsd > matched.spread
        ? Number((0.5 * (fill.brokerSpreadUsd - matched.spread)).toFixed(3))
        : 0;

    const allInCostUsdPerOz = isFilled
      ? Number(
          (
            fill.brokerSpreadUsd +
            fill.brokerCommissionUsd +
            fill.brokerSwapUsd +
            Math.max(0, entrySlippageUsd ?? 0)
          ).toFixed(3)
        )
      : null;

    const adjustedAllInCostUsdPerOz =
      isFilled && allInCostUsdPerOz !== null
        ? Number(Math.max(0, allInCostUsdPerOz - estimatedSpreadOverlapUsd).toFixed(3))
        : null;

    const netRDelta =
      isFilled && matched && fill.brokerNetR !== null && matched.netR !== null
        ? Number((fill.brokerNetR - matched.netR).toFixed(3))
        : null;

    rows.push({
      fill,
      matched,
      matchType,
      entrySlippageUsd,
      allInCostUsdPerOz,
      ...(estimatedSpreadOverlapUsd > 0 ? { estimatedSpreadOverlapUsd, adjustedAllInCostUsdPerOz } : {}),
      netRDelta,
    } as LiveReconcileRow);
  }

  const filledRows = rows.filter((r) => r.fill.status === "FILLED");
  const missedLoggedCount = rows.filter((r) => r.fill.status === "MISSED").length;
  const manualSkipCount = rows.filter((r) => r.fill.status === "MANUAL_SKIP").length;
  const matchedTrades = rows.filter((r) => r.matched !== null).length;
  const unmatchedCount = rows.length - matchedTrades;

  const minFillMs = Math.min(...sorted.map((f) => f.fillTime));
  const maxFillMs = Math.max(...sorted.map((f) => f.fillTime));
  const simulatedInWindow = simulatedTrades.filter(
    (s) =>
      s.approved &&
      (s.simStatus === "WIN" || s.simStatus === "LOSS" || s.simStatus === "BREAKEVEN") &&
      (s.fillTime ?? s.triggerTime) >= minFillMs - matchWindowMs &&
      (s.fillTime ?? s.triggerTime) <= maxFillMs + matchWindowMs
  );
  const unmatchedSimCount = simulatedInWindow.filter(
    (s) => !matchedSimIds.has(s.dossierId)
  ).length;
  const missedSimCount = missedLoggedCount + unmatchedSimCount;
  const denominator = Math.max(
    filledRows.length + missedLoggedCount + unmatchedSimCount,
    simulatedInWindow.length
  );
  const missedSignalPct =
    denominator > 0 ? Number(((missedSimCount / denominator) * 100).toFixed(1)) : null;

  const avgEntrySlippageUsd = mean(
    filledRows
      .map((r) => r.entrySlippageUsd)
      .filter((v): v is number => v !== null && Number.isFinite(v))
  );
  const avgSpreadUsd = mean(filledRows.map((r) => r.fill.brokerSpreadUsd));
  const avgCommissionUsd = mean(filledRows.map((r) => r.fill.brokerCommissionUsd));
  const avgSwapUsd = mean(filledRows.map((r) => r.fill.brokerSwapUsd));
  const avgAllInCostUsdPerOz = mean(
    filledRows
      .map((r) => r.allInCostUsdPerOz)
      .filter((v): v is number => v !== null && Number.isFinite(v))
  );

  const rDeltas = filledRows
    .map((r) => r.netRDelta)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const cumulativeRDelta =
    rDeltas.length > 0 ? Number(rDeltas.reduce((a, b) => a + b, 0).toFixed(3)) : null;
  const avgRDelta =
    cumulativeRDelta !== null && rDeltas.length > 0
      ? Number((cumulativeRDelta / rDeltas.length).toFixed(3))
      : null;

  // Rolling 20-trade warning checks (most recent 20 logged non-manual-skip events)
  const rolling20Window = rows.filter((r) => r.fill.status !== "MANUAL_SKIP").slice(0, 20);
  const rolling20Filled = rolling20Window.filter((r) => r.fill.status === "FILLED");
  const rolling20Missed = rolling20Window.filter((r) => r.fill.status === "MISSED").length;
  const rolling20AvgAllInCostUsdPerOz = mean(
    rolling20Filled
      .map((r) => r.allInCostUsdPerOz)
      .filter((v): v is number => v !== null && Number.isFinite(v))
  );
  const rolling20MissedSignalPct =
    rolling20Window.length > 0
      ? Number(((rolling20Missed / rolling20Window.length) * 100).toFixed(1))
      : missedSignalPct;

  const effectiveMissForWarn =
    rolling20Missed > 0
      ? rolling20MissedSignalPct
      : missedSignalPct;
  const highCostWarning =
    rolling20AvgAllInCostUsdPerOz !== null &&
    rolling20AvgAllInCostUsdPerOz > WARN_ALL_IN_COST_USD_PER_OZ;
  const highMissWarning =
    effectiveMissForWarn !== null && effectiveMissForWarn > WARN_MISSED_SIGNAL_PCT;
  const warningReasons: string[] = [];
  if (highCostWarning && rolling20AvgAllInCostUsdPerOz !== null) {
    warningReasons.push(
      `Rolling 20-trade all-in cost $${rolling20AvgAllInCostUsdPerOz.toFixed(2)}/oz exceeds $${WARN_ALL_IN_COST_USD_PER_OZ.toFixed(2)} ceiling (vs. $0.25 Raw ECN model).`
    );
  }
  if (highMissWarning && effectiveMissForWarn !== null) {
    warningReasons.push(
      `Missed signal rate ${effectiveMissForWarn.toFixed(1)}% exceeds ${WARN_MISSED_SIGNAL_PCT}% tolerance.`
    );
  }
  const amberWarning = warningReasons.length > 0;

  let verdict: LiveDriftSummary["verdict"] = "SAMPLE_SMALL";
  let verdictDetail = `Keep micro-lot sizing (0.25% risk) until 60–100 forward trades (${filledRows.length}/60 filled).`;

  if (amberWarning) {
    verdict = "WARN_DRIFT";
    verdictDetail = warningReasons.join(" ");
  } else if (filledRows.length >= 20) {
    verdict = "ON_MODEL";
    verdictDetail = `Execution tracks Raw ECN baseline ($${avgAllInCostUsdPerOz?.toFixed(2) ?? "—"}/oz all-in, ${missedSignalPct?.toFixed(1) ?? "0.0"}% missed).`;
  }

  return {
    totalLoggedFills: liveFills.length,
    filledCount: filledRows.length,
    missedLoggedCount,
    manualSkipCount,
    matchedTrades,
    unmatchedCount,
    simulatedInWindowCount: simulatedInWindow.length,
    missedSimCount,
    missedSignalPct,
    avgEntrySlippageUsd,
    avgSpreadUsd,
    avgCommissionUsd,
    avgSwapUsd,
    avgAllInCostUsdPerOz,
    rolling20TradesCount: rolling20Window.length,
    rolling20AvgAllInCostUsdPerOz,
    rolling20MissedSignalPct,
    cumulativeRDelta,
    avgRDelta,
    rawEcnBaselineUsd: RAW_ECN_BASELINE_USD_PER_OZ,
    stressBaselineUsd: STRESS_BASELINE_USD_PER_OZ,
    highCostWarning,
    highMissWarning,
    amberWarning,
    warningReasons,
    verdict,
    verdictDetail,
    rows,
  };
}

export interface VetoBucketStats {
  total: number;
  wins: number;
  losses: number;
  breakevens: number;
  winRatePct: number;
  netR: number;
  profitFactor: number;
}

export interface HumanVetoScorecard {
  approved: VetoBucketStats;
  vetoedCounterfactual: VetoBucketStats;
  allEmitted: VetoBucketStats;
  /** Positive = human vetoing added R relative to taking every emitted signal untouched */
  humanVetoLiftR: number;
  resolvedCount: number;
}

export interface HumanVetoEntry {
  decision: TradeDossier["decision"];
  outcome: TradeOutcome;
  realizedR: number | null;
  simStatus: string | null;
  simNetR: number | null;
  overlapSkipped: boolean;
  isSuppressed?: boolean;
}

function summarizeBucket(rows: readonly { status: "WIN" | "LOSS" | "BREAKEVEN"; r: number }[]): VetoBucketStats {
  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let netR = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  for (const row of rows) {
    if (row.status === "WIN") wins += 1;
    else if (row.status === "LOSS") losses += 1;
    else breakevens += 1;
    netR += row.r;
    if (row.r > 0) grossWinR += row.r;
    else if (row.r < 0) grossLossR += Math.abs(row.r);
  }
  const total = rows.length;
  return {
    total,
    wins,
    losses,
    breakevens,
    winRatePct: total > 0 ? Number(((wins / total) * 100).toFixed(1)) : 0,
    netR: Number(netR.toFixed(2)),
    profitFactor:
      grossLossR > 0 ? Number((grossWinR / grossLossR).toFixed(2)) : grossWinR > 0 ? 99 : 0,
  };
}

/**
 * Computes objective Human Edge Scorecard:
 * - APPROVED: realized outcome (manual outcome takes precedence over verified sim)
 * - VETOED: counterfactual simulated outcome (what would have happened if not vetoed)
 * - ALL EMITTED: combined closed signals (approved + vetoed + pending resolved)
 * - Human Veto Lift (R) = Approved Net R - All-Emitted Net R
 */
export function computeHumanVetoScorecard(
  entries: readonly HumanVetoEntry[]
): HumanVetoScorecard {
  const approvedRows: { status: "WIN" | "LOSS" | "BREAKEVEN"; r: number }[] = [];
  const vetoedRows: { status: "WIN" | "LOSS" | "BREAKEVEN"; r: number }[] = [];
  const allRows: { status: "WIN" | "LOSS" | "BREAKEVEN"; r: number }[] = [];

  for (const e of entries) {
    if (e.overlapSkipped || e.isSuppressed) continue;

    let status: "WIN" | "LOSS" | "BREAKEVEN" | null = null;
    let r: number | null = null;

    if (e.outcome === "WIN" || e.outcome === "LOSS" || e.outcome === "BREAKEVEN") {
      status = e.outcome;
      r = e.realizedR ?? 0;
    } else if (e.simStatus === "WIN" || e.simStatus === "LOSS" || e.simStatus === "BREAKEVEN") {
      status = e.simStatus;
      r = e.simNetR ?? 0;
    }

    if (!status || r === null || !Number.isFinite(r)) continue;
    allRows.push({ status, r });
    if (e.decision === "APPROVED") approvedRows.push({ status, r });
    else if (e.decision === "VETOED") vetoedRows.push({ status, r });
  }

  const approved = summarizeBucket(approvedRows);
  const vetoedCounterfactual = summarizeBucket(vetoedRows);
  const allEmitted = summarizeBucket(allRows);
  const humanVetoLiftR = Number((approved.netR - allEmitted.netR).toFixed(2));

  return {
    approved,
    vetoedCounterfactual,
    allEmitted,
    humanVetoLiftR,
    resolvedCount: allEmitted.total,
  };
}
