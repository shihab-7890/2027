import type {
  CandidateAuditRecord,
  Direction,
  Instrument,
  SessionTag,
  SignalPhysicsAudit,
  TradeDossier,
} from "./types";
import { isXauMarketClosedUtc } from "./regime-gate";
import { formatDstRolloverCountdown } from "./phase4-reconciliation";

export type AmdPhaseCode =
  | "ACCUMULATION"
  | "MANIPULATION"
  | "DISTRIBUTION"
  | "EXPANSION"
  | "LATE_DISTRIBUTION"
  | "OFF_HOURS";

export interface AmdPhaseInfo {
  code: AmdPhaseCode;
  label: string;
  shortLabel: string;
}

export type PathClearanceStatus = "CLEAN" | "CAUTION" | "BLOCKED" | "OPEN";

export interface TradeThesisPoint {
  index: 1 | 2 | 3 | 4 | 5 | 6;
  title: string;
  primary: string;
  detail: string;
  tone: "good" | "warn" | "bad" | "neutral";
}

export interface TradeThesisModel {
  id: string;
  sourceKind: "DOSSIER" | "BLOCKED_CANDIDATE";
  instrument: Instrument;
  direction: Direction;
  headline: string;
  statusTag: string;
  statusTone: "good" | "warn" | "bad" | "neutral";
  timestampMs: number;
  amd: AmdPhaseInfo;
  pathClearance: PathClearanceStatus;
  opposingWallDistR: number | null;
  dealingRangeZone: "DISCOUNT" | "EQUILIBRIUM" | "PREMIUM" | "UNKNOWN";
  dealingRangePct: number | null;
  points: [
    TradeThesisPoint,
    TradeThesisPoint,
    TradeThesisPoint,
    TradeThesisPoint,
    TradeThesisPoint,
    TradeThesisPoint,
  ];
  rawRubric: { label: string; value: string }[];
  rawNotes: string[];
}

export interface Mt5ShadowFillRecord {
  id: string;
  dossierId: string | null;
  instrument: Instrument;
  direction: Direction;
  fillTime: number;
  exitTime: number | null;
  fillPrice: number;
  exitPrice: number | null;
  spread: number;
  commission: number;
  slippage: number;
  netR: number | null;
  lotSize: number | null;
  notes: string;
  createdAt: number;
}

export interface SimulatedRefTrade {
  dossierId: string;
  instrument: Instrument;
  direction: Direction;
  triggerTime: number;
  fillTime: number | null;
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

export interface ShadowMatchRow {
  fill: Mt5ShadowFillRecord;
  matched: SimulatedRefTrade | null;
  matchType: "DOSSIER_ID" | "TIMESTAMP_WINDOW" | "UNMATCHED";
  entrySlippageUsd: number | null;
  spreadUsd: number;
  netRDelta: number | null;
}

export interface ShadowDriftSummary {
  totalBrokerFills: number;
  matchedCount: number;
  unmatchedBrokerCount: number;
  simulatedInWindowCount: number;
  missedSimCount: number;
  missRatePct: number | null;
  avgEntrySlippageUsd: number | null;
  avgSpreadUsd: number | null;
  avgNetRDelta: number | null;
  totalNetRDelta: number | null;
  verdict: "EMPTY" | "SAMPLE_SMALL" | "DRIFT_HIGH" | "SCALE_READY";
  verdictDetail: string;
  rows: ShadowMatchRow[];
}

export function classifyAmdPhase(
  timestampMs: number,
  session?: SessionTag | null
): AmdPhaseInfo {
  if (session === "ASIAN") {
    return {
      code: "ACCUMULATION",
      label: "Accumulation (Asia Range)",
      shortLabel: "Accumulation",
    };
  }
  if (session === "LONDON_OPEN") {
    return {
      code: "MANIPULATION",
      label: "Manipulation (London Sweep)",
      shortLabel: "Manipulation",
    };
  }
  if (session === "LONDON_MID") {
    return {
      code: "DISTRIBUTION",
      label: "Distribution (London Follow-Through)",
      shortLabel: "Distribution",
    };
  }
  if (session === "NY_OPEN_OVERLAP") {
    return {
      code: "EXPANSION",
      label: "Expansion (NY Killzone)",
      shortLabel: "Expansion",
    };
  }
  if (session === "NY_LATE") {
    return {
      code: "LATE_DISTRIBUTION",
      label: "Late Distribution (Cutoff Window)",
      shortLabel: "Late Dist.",
    };
  }
  if (session === "OFF_HOURS") {
    return {
      code: "OFF_HOURS",
      label: "Off-Hours / Rollover",
      shortLabel: "Off-Hours",
    };
  }

  const d = new Date(timestampMs);
  const hour = d.getUTCHours();
  if (hour >= 0 && hour < 6) {
    return {
      code: "ACCUMULATION",
      label: "Accumulation (Asia Range)",
      shortLabel: "Accumulation",
    };
  }
  if (hour >= 6 && hour < 9) {
    return {
      code: "MANIPULATION",
      label: "Manipulation (London Sweep)",
      shortLabel: "Manipulation",
    };
  }
  if (hour >= 9 && hour < 12) {
    return {
      code: "DISTRIBUTION",
      label: "Distribution (London Follow-Through)",
      shortLabel: "Distribution",
    };
  }
  if (hour >= 12 && hour < 16) {
    return {
      code: "EXPANSION",
      label: "Expansion (NY Killzone)",
      shortLabel: "Expansion",
    };
  }
  if (hour >= 16 && hour < 20) {
    return {
      code: "LATE_DISTRIBUTION",
      label: "Late Distribution (Cutoff Window)",
      shortLabel: "Late Dist.",
    };
  }
  return {
    code: "OFF_HOURS",
    label: "Off-Hours / Rollover",
    shortLabel: "Off-Hours",
  };
}

export function classifyPathClearance(
  distR: number | null | undefined
): PathClearanceStatus {
  if (distR === null || distR === undefined || !Number.isFinite(distR)) {
    return "OPEN";
  }
  if (distR >= 0.65) return "CLEAN";
  if (distR >= 0.4) return "CAUTION";
  return "BLOCKED";
}

export function classifyDealingRangeZone(
  pos: number | null | undefined
): "DISCOUNT" | "EQUILIBRIUM" | "PREMIUM" | "UNKNOWN" {
  if (pos === null || pos === undefined || !Number.isFinite(pos)) {
    return "UNKNOWN";
  }
  if (pos < 0.4) return "DISCOUNT";
  if (pos > 0.6) return "PREMIUM";
  return "EQUILIBRIUM";
}

export function formatRolloverCountdown(
  refMs: number,
  instrument: Instrument = "XAUUSD"
): string {
  if (instrument === "BTCUSD") {
    return "24/7 Spot (No Rollover Flat)";
  }
  if (isXauMarketClosedUtc(refMs)) {
    return "Market Closed (Weekend / Rollover)";
  }
  const d = new Date(refMs);
  const day = d.getUTCDay();
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

  let label = "Rollover Flat 20:30Z";
  if (day === 5) {
    target.setUTCHours(19, 30, 0, 0);
    label = "Weekend Flat 19:30Z";
  } else {
    target.setUTCHours(20, 30, 0, 0);
  }

  let diffMs = target.getTime() - refMs;
  if (diffMs < 0) {
    // Already past flat cutoff for today
    return `Past ${label}`;
  }
  const totalMin = Math.floor(diffMs / 60_000);
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return `${label} in ${hours}h ${String(mins).padStart(2, "0")}m`;
}

function formatPlaybookLabel(raw?: string): string {
  if (!raw) return "Liquidity Sweep";
  const map: Record<string, string> = {
    TREND_VALUE_PULLBACK: "P1 Trend Pullback",
    SESSION_BOS_CONTINUATION: "P2 Session BOS",
    P2_SESSION_BOS_RETEST: "P2 BOS Retest",
    RANGE_SWEEP_REVERSION: "P3 Range Sweep",
    M1_TREND_MICRO_PULLBACK: "M1 Trend Pullback",
    M1_RANGE_SWEEP_RECLAIM: "M1 Range Sweep",
    VALUE_SWEEP_RECLAIM: "Sweep Reclaim",
    FVG_TREND_CONTINUATION: "FVG Continuation",
    EXTERNAL_SWEEP_V1: "External Sweep (V1)",
  };
  return map[raw] ?? raw.replace(/_/g, " ");
}

function formatRiskTierLabel(d: TradeDossier): { label: string; tone: "good" | "warn" | "bad" | "neutral" } {
  const tier = d.riskTier;
  const isHighAtrExpansion = (d.gradeReasons ?? []).some((r) => r.includes("High-ATR expansion"));
  if (tier === "A_PLUS") return { label: "A+ Full (1.0x)", tone: "good" };
  if (tier === "HIGH_VOL_A_PLUS") {
    return {
      label: isHighAtrExpansion ? "High-Vol A+ (0.75x)" : "High-Vol A+ (0.5x)",
      tone: "warn",
    };
  }
  if (isHighAtrExpansion && d.atrRatio > 1.65 && d.atrRatio <= 2.2) {
    return { label: "High-Vol A+ (0.75x)", tone: "warn" };
  }
  if (tier === "ADR_EXPANSION_A_PLUS") return { label: "ADR-150 A+ (0.5x)", tone: "warn" };
  if (tier === "GRADE_A") return { label: "Grade A (0.5x)", tone: "warn" };
  const adrPct = d.psychologyContext?.adrUsedPct ?? 0;
  if (adrPct >= 1.5) return { label: "ADR-150 (0.5x)", tone: "warn" };
  if (d.setupGrade === "A+") return { label: "A+ Full", tone: "good" };
  if (d.setupGrade === "A") return { label: "Grade A", tone: "neutral" };
  if (d.setupGrade === "B") return { label: "Grade B", tone: "warn" };
  if (d.setupGrade === "C") return { label: "Grade C", tone: "bad" };
  return { label: `Standard (${d.riskPct.toFixed(2)}%)`, tone: "neutral" };
}

function extractBodyRatioFromNotes(notes: readonly string[]): number | null {
  for (const n of notes) {
    const pctMatch = n.match(/body[^0-9]{0,20}(\d{1,3}(?:\.\d+)?)\s*%/i);
    if (pctMatch) {
      const val = Number(pctMatch[1]) / 100;
      if (Number.isFinite(val) && val > 0 && val <= 1) return val;
    }
    const decMatch = n.match(/body(?:Ratio)?\s*[:=]?\s*(0?\.\d+|1\.0+)/i);
    if (decMatch) {
      const val = Number(decMatch[1]);
      if (Number.isFinite(val)) return val;
    }
  }
  return null;
}

export function buildTradeThesisFromDossier(
  d: TradeDossier,
  outcome?: Pick<
    SignalPhysicsAudit,
    "simStatus" | "netR" | "exitReason" | "fillTime" | "exitTime" | "fillNetRR" | "standaloneOutcome"
  > | null,
  options?: { mtdLadderMult?: number }
): TradeThesisModel {
  const amd = classifyAmdPhase(d.triggerCandleTime, d.session);
  const playbook = formatPlaybookLabel(d.playbookId ?? d.setupArchetype);
  const wallR =
    d.opposingWallDistNetR !== undefined && d.opposingWallDistNetR !== null
      ? d.opposingWallDistNetR
      : d.opposingWallDistR !== undefined && d.opposingWallDistR !== null
        ? d.opposingWallDistR
        : d.softMagnetWallR ?? null;
  const pathClearance = classifyPathClearance(wallR);
  const drRaw = d.psychologyContext?.dealingRangePos ?? d.dealingRangePos ?? null;
  const dealingRangeZone = classifyDealingRangeZone(drRaw);
  const dealingRangePct = drRaw !== null && Number.isFinite(drRaw) ? Number((drRaw * 100).toFixed(0)) : null;

  const bodyRatio = extractBodyRatioFromNotes(d.notes);
  const sweepTxt =
    d.sweepDepthAtr !== undefined && Number.isFinite(d.sweepDepthAtr)
      ? `Sweep ${d.sweepDepthAtr.toFixed(2)} ATR`
      : "Sweep n/a";
  const wickTxt =
    d.rejectionWickRatio !== undefined && Number.isFinite(d.rejectionWickRatio)
      ? `Wick ${(d.rejectionWickRatio * 100).toFixed(0)}%`
      : "Wick n/a";
  const bodyTxt = bodyRatio !== null ? `Body ${(bodyRatio * 100).toFixed(0)}%` : "Body n/a";

  const sweepTone: "good" | "warn" | "bad" | "neutral" =
    d.sweepDepthAtr !== undefined && d.sweepDepthAtr === 0
      ? "warn"
      : d.sweepDepthAtr !== undefined && d.sweepDepthAtr >= 0.15
        ? "good"
        : "neutral";

  const pathTone: "good" | "warn" | "bad" | "neutral" =
    pathClearance === "BLOCKED"
      ? "bad"
      : pathClearance === "CAUTION"
        ? "warn"
        : "good";

  const drTone: "good" | "warn" | "bad" | "neutral" =
    dealingRangeZone === "UNKNOWN"
      ? "neutral"
      : (d.direction === "LONG" && dealingRangeZone === "DISCOUNT") ||
          (d.direction === "SHORT" && dealingRangeZone === "PREMIUM")
        ? "good"
        : dealingRangeZone === "EQUILIBRIUM"
          ? "neutral"
          : "warn";

  const entryKind = d.entryType ?? "MARKET";
  const entryLabel =
    entryKind === "LIMIT"
      ? `LIMIT @ ${d.intendedEntry.toFixed(2)} (${d.limitExpiryMinutes ?? 45}m exp)`
      : `MARKET @ ${d.intendedEntry.toFixed(2)}`;
  const countdown = formatDstRolloverCountdown(d.triggerCandleTime, d.instrument).label;

  const tierInfo = formatRiskTierLabel(d);
  const mtdMult = options?.mtdLadderMult ?? 1;
  const mtdLabel = mtdMult < 1 ? ` × ${mtdMult.toFixed(2)}x MTD` : " × 1.00x MTD";
  const effectiveFillNetRR =
    outcome?.fillNetRR !== undefined && outcome.fillNetRR !== null && Number.isFinite(outcome.fillNetRR)
      ? outcome.fillNetRR
      : d.netRR;
  const mentalState = d.psychologyContext?.mentalState ?? "UNKNOWN";
  const adrPct =
    d.psychologyContext?.adrUsedPct !== undefined
      ? `${(d.psychologyContext.adrUsedPct * 100).toFixed(0)}% ADR`
      : "ADR n/a";

  let statusTag: string = d.decision;
  let statusTone: "good" | "warn" | "bad" | "neutral" =
    d.decision === "APPROVED" ? "good" : d.decision === "VETOED" ? "bad" : "warn";
  if (d.deskStatus === "OVERLAP_INFO") {
    statusTag = "OVERLAP INFO";
    statusTone = "neutral";
  } else if (d.alertSuppressed || d.visibleOnChart === false) {
    statusTag = (d.visibilityReason ?? "SUPPRESSED").replace(/^HIDDEN_/, "").replace(/_/g, " ");
    statusTone = "warn";
  } else if (outcome?.simStatus === "WIN") {
    statusTag = `WIN ${outcome.netR !== null ? `+${outcome.netR.toFixed(2)}R` : ""}`.trim();
    statusTone = "good";
  } else if (outcome?.simStatus === "LOSS") {
    statusTag = `LOSS ${outcome.netR !== null ? `${outcome.netR.toFixed(2)}R` : ""}`.trim();
    statusTone = "bad";
  }

  const rawRubric: { label: string; value: string }[] = [
    { label: "Dossier ID", value: d.id },
    { label: "Setup Grade", value: `${d.setupGrade ?? "—"} (${d.convictionScore ?? "—"}/100)` },
    { label: "HTF Bias / Session", value: `${d.htfBias} · ${d.session}` },
    { label: "Magnet Swept", value: `${d.magnetSwept} @ ${d.magnetPrice.toFixed(2)}` },
    { label: "ATR Ratio", value: `${d.atrRatio.toFixed(2)}x` },
    {
      label: "Stop Distance",
      value: `${Math.abs(d.intendedEntry - d.stopLoss).toFixed(2)}${d.stopPctOfPrice !== undefined ? ` (${d.stopPctOfPrice.toFixed(3)}%)` : ""}`,
    },
    { label: "Gross / Net R:R", value: `1:${d.grossRR.toFixed(2)} / 1:${d.netRR.toFixed(2)}` },
    {
      label: "Spread / All-In Cost",
      value: `$${d.liveSpread.toFixed(2)} / $${d.estimatedRoundTripCost.toFixed(2)}`,
    },
  ];
  if (d.htfTideDirection) {
    rawRubric.push({
      label: "4H Macro Tide",
      value: `${d.htfTideDirection}${d.htfTideAdx !== undefined ? ` (ADX ${d.htfTideAdx.toFixed(1)})` : ""}`,
    });
  }
  if (d.triggerBarRangeAtr !== undefined) {
    rawRubric.push({
      label: "Trigger Bar Range",
      value: `${d.triggerBarRangeAtr.toFixed(2)} ATR`,
    });
  }
  if (d.psychologyContext?.guardrailChecksPassed?.length) {
    rawRubric.push({
      label: "Guardrails Passed",
      value: d.psychologyContext.guardrailChecksPassed.join(", "),
    });
  }
  if (d.gradeReasons?.length) {
    rawRubric.push({ label: "Grade Reasons", value: d.gradeReasons.join(" · ") });
  }
  if (d.decisionNote) {
    rawRubric.push({ label: "Decision Note", value: d.decisionNote });
  }

  return {
    id: d.id,
    sourceKind: "DOSSIER",
    instrument: d.instrument,
    direction: d.direction,
    headline: `${d.instrument} — ${playbook}`,
    statusTag,
    statusTone,
    timestampMs: d.triggerCandleTime,
    amd,
    pathClearance,
    opposingWallDistR: wallR,
    dealingRangeZone,
    dealingRangePct,
    points: [
      {
        index: 1,
        title: "Narrative & AMD Phase",
        primary: amd.label,
        detail: `${playbook} · HTF ${d.htfBias} · Swept ${d.magnetSwept} (${d.magnetPrice.toFixed(2)})`,
        tone: "neutral",
      },
      {
        index: 2,
        title: "Trigger & Inducement",
        primary: `${sweepTxt} · ${wickTxt} · ${bodyTxt}`,
        detail:
          d.sweepDepthAtr === 0
            ? "No fresh liquidity sweep (0.00 ATR inducement) — monitor lower conviction."
            : `ATR regime ${d.atrRatio.toFixed(2)}x${d.triggerBarRangeAtr !== undefined ? ` · Bar ${d.triggerBarRangeAtr.toFixed(2)} ATR` : ""}`,
        tone: sweepTone,
      },
      {
        index: 3,
        title: "Target & Ref-Cost Wall (>=0.25R)",
        primary: `${d.targetLabel} · ${wallR !== null ? `${pathClearance} (${wallR.toFixed(2)}R) · ${wallR >= 0.25 ? "PASS" : "BLOCK"}` : "OPEN"}`,
        detail:
          d.softMagnetWarning ??
          (wallR !== null
            ? `Ref-cost ($0.57) opposing wall clearance: ${wallR.toFixed(2)}R (hard veto < 0.25R · CLEAN >= 0.65R)`
            : "No closer unmitigated opposing wall inside target path."),
        tone: wallR !== null && wallR < 0.25 ? "bad" : pathTone,
      },
      {
        index: 4,
        title: "Dealing Range Location",
        primary:
          dealingRangePct !== null
            ? `${dealingRangeZone} (${dealingRangePct}%)`
            : "UNAVAILABLE",
        detail:
          d.psychologyContext
            ? `15m EMA20 dist ${d.psychologyContext.ema20DistAtr.toFixed(2)} ATR · ${d.psychologyContext.trendStack}`
            : `Bias ${d.htfBias} · Target ${d.takeProfit.toFixed(2)}`,
        tone: drTone,
      },
      {
        index: 5,
        title: "Execution Plan (ET Flat)",
        primary: `${entryLabel} · fillNet 1:${effectiveFillNetRR.toFixed(2)}`,
        detail: `SL ${d.stopLoss.toFixed(2)} · TP ${d.takeProfit.toFixed(2)} · Cost $${d.estimatedRoundTripCost.toFixed(2)} · ${countdown}`,
        tone: effectiveFillNetRR >= 1.1 ? "good" : "warn",
      },
      {
        index: 6,
        title: "Active Risk Tier × MTD Ladder",
        primary: `${tierInfo.label}${mtdLabel} · ${mentalState}`,
        detail: `${adrPct}${d.psychologyContext ? ` · Day PnL ${d.psychologyContext.dailyPnlRAtEntry >= 0 ? "+" : ""}${d.psychologyContext.dailyPnlRAtEntry.toFixed(2)}R · Streak ${d.psychologyContext.consecutiveLossesAtEntry}L` : ""}`,
        tone:
          mentalState.includes("LOCK") || tierInfo.tone === "bad"
            ? "bad"
            : mtdMult < 1 || (mentalState !== "CALM" && mentalState !== "UNKNOWN")
              ? "warn"
              : tierInfo.tone,
      },
    ],
    rawRubric,
    rawNotes: d.notes,
  };
}

export function buildTradeThesisFromCandidate(
  c: CandidateAuditRecord
): TradeThesisModel {
  const amd = classifyAmdPhase(c.resolvedAt || c.armedAt, c.session);
  const playbook = formatPlaybookLabel(c.playbookId);
  const bodyTxt =
    c.metrics?.bodyRatio !== undefined
      ? `Body ${(c.metrics.bodyRatio * 100).toFixed(0)}%`
      : "Body n/a";
  const atrTxt = c.atrRatio !== null ? `ATR ${c.atrRatio.toFixed(2)}x` : "ATR n/a";
  const wallR = null;
  const statusTag = c.status.replace(/^REJECTED_|^EXPIRED_/, "").replace(/_/g, " ");

  const rawRubric: { label: string; value: string }[] = [
    { label: "Candidate ID", value: c.id },
    { label: "Terminal Status", value: c.status },
    { label: "Reason Detail", value: c.reasonDetail },
    { label: "Magnet", value: `${c.magnetKind} @ ${c.magnetPrice.toFixed(2)}` },
    { label: "Sweep Extreme", value: c.sweepExtreme.toFixed(2) },
    { label: "Shift Level", value: c.shiftLevel.toFixed(2) },
    { label: "Slots Elapsed", value: String(c.slotsElapsed) },
    { label: "HTF Bias / Session", value: `${c.htfBias} · ${c.session}` },
  ];
  if (c.metrics?.bestNetRR !== undefined) {
    rawRubric.push({ label: "Best Net R:R", value: `1:${c.metrics.bestNetRR.toFixed(2)}` });
  }
  if (c.metrics?.opposingMagnetCount !== undefined) {
    rawRubric.push({
      label: "Opposing Magnets",
      value: String(c.metrics.opposingMagnetCount),
    });
  }
  if (c.metrics?.roundTripCost !== undefined) {
    rawRubric.push({
      label: "Round-Trip Cost",
      value: `$${c.metrics.roundTripCost.toFixed(2)}`,
    });
  }
  if (c.metrics?.psychBlockReason) {
    rawRubric.push({ label: "Psych Block", value: c.metrics.psychBlockReason });
  }

  return {
    id: c.id,
    sourceKind: "BLOCKED_CANDIDATE",
    instrument: c.instrument,
    direction: c.direction,
    headline: `${c.instrument} — Blocked (${playbook})`,
    statusTag,
    statusTone: "bad",
    timestampMs: c.resolvedAt || c.armedAt,
    amd,
    pathClearance:
      c.status === "REJECTED_BLOCKED_BY_OPPOSING_MAGNET" ||
      (c.metrics?.opposingMagnetCount ?? 0) > 0
        ? "BLOCKED"
        : "OPEN",
    opposingWallDistR: wallR,
    dealingRangeZone: "UNKNOWN",
    dealingRangePct: null,
    points: [
      {
        index: 1,
        title: "Narrative & AMD Phase",
        primary: amd.label,
        detail: `${playbook} · HTF ${c.htfBias} · Watching ${c.magnetKind} (${c.magnetPrice.toFixed(2)})`,
        tone: "neutral",
      },
      {
        index: 2,
        title: "Trigger & Inducement",
        primary: `${bodyTxt} · ${atrTxt}`,
        detail: `Sweep extreme ${c.sweepExtreme.toFixed(2)} · Shift level ${c.shiftLevel.toFixed(2)}`,
        tone: "warn",
      },
      {
        index: 3,
        title: "Draw on Liquidity (DOL) & Path",
        primary:
          c.status === "REJECTED_BLOCKED_BY_OPPOSING_MAGNET"
            ? "BLOCKED (< 0.40R / Wall)"
            : `${c.metrics?.opposingMagnetCount ?? 0} opposing wall(s)`,
        detail: c.reasonDetail,
        tone: c.status === "REJECTED_BLOCKED_BY_OPPOSING_MAGNET" ? "bad" : "neutral",
      },
      {
        index: 4,
        title: "Dealing Range Location",
        primary: "Not Committed (Blocked Pre-Entry)",
        detail: `Resolved after ${c.slotsElapsed} bar slot(s) on ${c.session}.`,
        tone: "neutral",
      },
      {
        index: 5,
        title: "Execution Plan",
        primary:
          c.metrics?.bestNetRR !== undefined
            ? `Best Net 1:${c.metrics.bestNetRR.toFixed(2)} (No Order Placed)`
            : "No Order Placed",
        detail: `All-in cost $${(c.metrics?.roundTripCost ?? 0).toFixed(2)} · ${formatRolloverCountdown(c.resolvedAt || c.armedAt, c.instrument)}`,
        tone: "warn",
      },
      {
        index: 6,
        title: "Risk Tier & Desk State",
        primary: c.metrics?.psychBlockReason
          ? `Blocked: ${c.metrics.psychBlockReason}`
          : `Filtered: ${statusTag}`,
        detail: c.reasonDetail,
        tone: "bad",
      },
    ],
    rawRubric,
    rawNotes: [c.reasonDetail],
  };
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
  if (/^\d{10}$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  if (/^\d{13}$/.test(trimmed)) {
    return Number(trimmed);
  }
  // Support MT5 format like "2026.03.12 08:15:00"
  const normalized = trimmed.replace(/\./g, "-").replace(" ", "T");
  const withZ = /Z|[+-]\d{2}:?\d{2}$/i.test(normalized) ? normalized : `${normalized}Z`;
  const parsed = Date.parse(withZ);
  return Number.isFinite(parsed) ? parsed : null;
}

export interface ParsedShadowFillInput {
  dossierId: string | null;
  instrument: Instrument;
  direction: Direction;
  fillTime: number;
  exitTime: number | null;
  fillPrice: number;
  exitPrice: number | null;
  spread: number;
  commission: number;
  slippage: number;
  netR: number | null;
  lotSize: number | null;
  notes: string;
}

export function parseMt5ShadowCsv(csvText: string): {
  fills: ParsedShadowFillInput[];
  errors: string[];
} {
  const lines = csvText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) {
    return { fills: [], errors: ["CSV needs a header row and at least one trade row."] };
  }

  const headers = splitCsvLine(lines[0]).map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ""));
  const col = (...aliases: string[]) => headers.findIndex((h) => aliases.includes(h));

  const idxDossier = col("dossierid", "signalid", "id");
  const idxInst = col("instrument", "symbol", "pair");
  const idxDir = col("direction", "side", "type");
  const idxFillTime = col("filltime", "entrytime", "opentime", "time");
  const idxExitTime = col("exittime", "closetime");
  const idxFillPrice = col("fillprice", "entryprice", "openprice", "price");
  const idxExitPrice = col("exitprice", "closeprice");
  const idxSpread = col("spread");
  const idxComm = col("commission", "comm");
  const idxSlip = col("slippage", "slip");
  const idxNetR = col("netr", "rmultiple", "r", "realizedr");
  const idxLots = col("lotsize", "lots", "volume");
  const idxNotes = col("notes", "comment");

  if (idxFillTime === -1 || idxFillPrice === -1) {
    return {
      fills: [],
      errors: [
        "CSV must include fillTime (or entry_time/open_time) and fillPrice (or entry_price/open_price) columns.",
      ],
    };
  }

  const fills: ParsedShadowFillInput[] = [];
  const errors: string[] = [];

  for (let i = 1; i < lines.length; i += 1) {
    const cells = splitCsvLine(lines[i]);
    const rawTime = cells[idxFillTime] ?? "";
    const fillTime = parseTimestampMs(rawTime);
    const fillPrice = Number(cells[idxFillPrice] ?? "");
    if (fillTime === null || !Number.isFinite(fillPrice) || fillPrice <= 0) {
      errors.push(`Row ${i + 1}: invalid fillTime ("${rawTime}") or fillPrice ("${cells[idxFillPrice] ?? ""}").`);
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
    const exitPriceNum = exitPriceRaw ? Number(exitPriceRaw) : NaN;
    const exitPrice = Number.isFinite(exitPriceNum) && exitPriceNum > 0 ? exitPriceNum : null;

    const toNum = (idx: number): number => {
      if (idx === -1) return 0;
      const n = Number(cells[idx] ?? "");
      return Number.isFinite(n) ? n : 0;
    };
    const netRRaw = idxNetR !== -1 ? cells[idxNetR] ?? "" : "";
    const netRNum = netRRaw !== "" ? Number(netRRaw) : NaN;
    const netR = Number.isFinite(netRNum) ? netRNum : null;

    const lotsRaw = idxLots !== -1 ? cells[idxLots] ?? "" : "";
    const lotsNum = lotsRaw !== "" ? Number(lotsRaw) : NaN;
    const lotSize = Number.isFinite(lotsNum) && lotsNum > 0 ? lotsNum : null;

    fills.push({
      dossierId: idxDossier !== -1 && cells[idxDossier] ? cells[idxDossier] : null,
      instrument,
      direction,
      fillTime,
      exitTime,
      fillPrice,
      exitPrice,
      spread: Math.max(0, toNum(idxSpread)),
      commission: Math.max(0, toNum(idxComm)),
      slippage: toNum(idxSlip),
      netR,
      lotSize,
      notes: idxNotes !== -1 ? cells[idxNotes] ?? "" : "",
    });
  }

  return { fills, errors };
}

export function reconcileShadowFills(
  mt5Fills: readonly Mt5ShadowFillRecord[],
  simulatedTrades: readonly SimulatedRefTrade[],
  matchWindowMs = 30 * 60_000
): ShadowDriftSummary {
  if (mt5Fills.length === 0) {
    return {
      totalBrokerFills: 0,
      matchedCount: 0,
      unmatchedBrokerCount: 0,
      simulatedInWindowCount: 0,
      missedSimCount: 0,
      missRatePct: null,
      avgEntrySlippageUsd: null,
      avgSpreadUsd: null,
      avgNetRDelta: null,
      totalNetRDelta: null,
      verdict: "EMPTY",
      verdictDetail:
        "Import real MT5 demo or micro-lot fills (CSV or manual) to measure live slippage, spread, miss-rate, and R delta before scaling risk.",
      rows: [],
    };
  }

  const byId = new Map<string, SimulatedRefTrade>();
  for (const s of simulatedTrades) {
    byId.set(s.dossierId, s);
  }

  const matchedSimIds = new Set<string>();
  const rows: ShadowMatchRow[] = [];

  for (const fill of mt5Fills) {
    let matched: SimulatedRefTrade | null = null;
    let matchType: ShadowMatchRow["matchType"] = "UNMATCHED";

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

    if (matched) {
      matchedSimIds.add(matched.dossierId);
    }

    // Positive slippage = worse fill than model (paid more on LONG, sold lower on SHORT)
    const entrySlippageUsd = matched
      ? fill.direction === "LONG"
        ? Number((fill.fillPrice - matched.entryPrice).toFixed(3))
        : Number((matched.entryPrice - fill.fillPrice).toFixed(3))
      : Number.isFinite(fill.slippage)
        ? Number(fill.slippage.toFixed(3))
        : null;

    const netRDelta =
      matched && fill.netR !== null && matched.netR !== null
        ? Number((fill.netR - matched.netR).toFixed(3))
        : null;

    rows.push({
      fill,
      matched,
      matchType,
      entrySlippageUsd,
      spreadUsd: Number(fill.spread.toFixed(3)),
      netRDelta,
    });
  }

  const minFillMs = Math.min(...mt5Fills.map((f) => f.fillTime));
  const maxFillMs = Math.max(...mt5Fills.map((f) => f.fillTime));
  const simulatedInWindow = simulatedTrades.filter(
    (s) =>
      s.approved &&
      (s.simStatus === "WIN" || s.simStatus === "LOSS" || s.simStatus === "BREAKEVEN") &&
      (s.fillTime ?? s.triggerTime) >= minFillMs - matchWindowMs &&
      (s.fillTime ?? s.triggerTime) <= maxFillMs + matchWindowMs
  );
  const missedSimCount = simulatedInWindow.filter(
    (s) => !matchedSimIds.has(s.dossierId)
  ).length;
  const missRatePct =
    simulatedInWindow.length > 0
      ? Number(((missedSimCount / simulatedInWindow.length) * 100).toFixed(1))
      : null;

  const slipValues = rows
    .map((r) => r.entrySlippageUsd)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const avgEntrySlippageUsd =
    slipValues.length > 0
      ? Number((slipValues.reduce((a, b) => a + b, 0) / slipValues.length).toFixed(3))
      : null;

  const spreadValues = rows.map((r) => r.spreadUsd).filter((v) => Number.isFinite(v));
  const avgSpreadUsd =
    spreadValues.length > 0
      ? Number((spreadValues.reduce((a, b) => a + b, 0) / spreadValues.length).toFixed(3))
      : null;

  const rDeltas = rows
    .map((r) => r.netRDelta)
    .filter((v): v is number => v !== null && Number.isFinite(v));
  const totalNetRDelta =
    rDeltas.length > 0
      ? Number(rDeltas.reduce((a, b) => a + b, 0).toFixed(3))
      : null;
  const avgNetRDelta =
    rDeltas.length > 0 && totalNetRDelta !== null
      ? Number((totalNetRDelta / rDeltas.length).toFixed(3))
      : null;

  const matchedCount = rows.filter((r) => r.matched !== null).length;
  const unmatchedBrokerCount = rows.length - matchedCount;

  let verdict: ShadowDriftSummary["verdict"] = "SAMPLE_SMALL";
  let verdictDetail = `Need at least 15 matched live/demo fills before scaling risk from 0.25% (currently ${matchedCount}/15).`;

  if (matchedCount >= 15) {
    const highSlip = avgEntrySlippageUsd !== null && avgEntrySlippageUsd > 0.25;
    const highMiss = missRatePct !== null && missRatePct > 15;
    const badR = avgNetRDelta !== null && avgNetRDelta < -0.15;
    if (highSlip || highMiss || badR) {
      verdict = "DRIFT_HIGH";
      verdictDetail = `Hold at 0.25% risk — broker drift exceeds tolerance (slip ${avgEntrySlippageUsd?.toFixed(2) ?? "—"}, miss ${missRatePct?.toFixed(1) ?? "—"}%, avg ΔR ${avgNetRDelta?.toFixed(2) ?? "—"}).`;
    } else {
      verdict = "SCALE_READY";
      verdictDetail = `Execution tracks model within tolerance across ${matchedCount} fills — eligible to step risk toward 0.50%.`;
    }
  }

  return {
    totalBrokerFills: mt5Fills.length,
    matchedCount,
    unmatchedBrokerCount,
    simulatedInWindowCount: simulatedInWindow.length,
    missedSimCount,
    missRatePct,
    avgEntrySlippageUsd,
    avgSpreadUsd,
    avgNetRDelta,
    totalNetRDelta,
    verdict,
    verdictDetail,
    rows,
  };
}
