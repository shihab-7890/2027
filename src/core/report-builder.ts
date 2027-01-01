import {
  MACRO_CALENDAR_COUNT_2026,
  MACRO_CALENDAR_COUNT_2027,
} from "./macro-calendar";
import { classifyTradeRiskTier, MtdDrawdownLadder } from "./portfolio-risk";
import type { RangeAnalysisStats } from "./range-analyzer";
import { isXauMarketClosedUtc } from "./regime-gate";
import {
  computeMaxDrawdownR,
  computeMedian,
  computeWilson95,
} from "./sim-helpers";
import type {
  CandidateAuditRecord,
  CandidateTerminalStatus,
  DataQualityAudit,
  DeskPsychologyTelemetry,
  EngineSnapshot,
  Instrument,
  NewsBlackoutCoverage,
  PsychologyBlockReason,
  SignalPhysicsAudit,
  TradeDossier,
  TradingMode,
  VisibilityReason,
} from "./types";

export interface ReportFetchSummary {
  totalChunks: number;
  chunksFetchedFromApi: number;
  chunksReusedFromCache: number;
  failedChunks: string[];
  warmupStartIso: string;
  analysisStartIso: string;
  analysisEndIso: string;
  totalMerged1mBars: number;
  fetchDurationMs: number;
  warnings?: string[];
}

export interface ReportStrategyProfile {
  key: string;
  status: string;
  badgeLabel: string;
  useBaseline?: boolean;
  scalpVariant?: string;
  executedStrategyId?: string;
  autoApprovePolicy?: string;
  overrides: Record<string, unknown>;
}

export interface DeepReportInput {
  instrument: Instrument;
  mode: TradingMode;
  sourceUsed: "FINAGE_REST" | "DEMO_SIMULATION";
  fetchedAt: number;
  durationMs: number;
  liveSpread: number | null;
  strategyProfile?: ReportStrategyProfile;
  fetchReport: ReportFetchSummary;
  analysisStats: RangeAnalysisStats;
  dataQuality: DataQualityAudit;
  snapshot: EngineSnapshot;
  /** Signals already re-hydrated with latest SQLite Human Veto decisions/outcomes */
  signals: TradeDossier[];
  /** Decision-time suppressions, separate from the actionable feed. */
  suppressedSignals?: TradeDossier[];
  candidates: CandidateAuditRecord[];
  signalPhysics: SignalPhysicsAudit[];
  generatedAt?: number;
}

export interface CandidateFunnelRow {
  status: CandidateTerminalStatus;
  count: number;
  sharePct: number;
}

export interface PortfolioSummaryStats {
  closedTrades: number;
  wins: number;
  losses: number;
  breakevens: number;
  winRatePct: number;
  wilson95LowPct: number;
  wilson95HighPct: number;
  expectancyR: number;
  profitFactor: number;
  totalNetR: number;
  maxDrawdownR: number;
  medianHoldMinutes: number;
  partialTp1Count: number;
  limitOrdersPlaced: number;
  limitOrdersFilled: number;
  limitFillRatePct: number | null;
  fillRatePct: number;
  signalsPerDay: number;
  filledTradesPerDay: number;
  skippedWhileBusy: number;
  unfilled: number;
  openAtEnd: number;
}

export interface WeightedPortfolioSummaryStats {
  closedTrades: number;
  wins: number;
  losses: number;
  breakevens: number;
  winRatePct: number;
  wilson95LowPct: number;
  wilson95HighPct: number;
  expectancyR: number;
  profitFactor: number;
  totalNetR: number;
  maxDrawdownR: number;
  highVolAtrRiskMult: number;
  mtdSoftLadderEnabled: boolean;
  highVolTradesCount: number;
  mtdThrottledTradesCount: number;
}

export interface BreakdownRow {
  label: string;
  signals: number;
  closed: number;
  wins: number;
  losses: number;
  breakevens: number;
  unfilled: number;
  skippedBusy: number;
  winRatePct: number;
  expectancyR: number;
  profitFactor: number;
  totalNetR: number;
}

export interface DeepDiagnosticReport {
  schemaVersion: "1.3.0";
  generatedAtIso: string;
  meta: {
    instrument: Instrument;
    mode: TradingMode;
    sourceUsed: "FINAGE_REST" | "DEMO_SIMULATION";
    fetchedAtIso: string;
    durationMs: number;
    liveSpread: number | null;
    newsCalendarCoverage: NewsBlackoutCoverage | "DISABLED";
    strategyProfile: ReportStrategyProfile | null;
    window: {
      warmupStartIso: string;
      analysisStartIso: string;
      analysisEndIso: string;
    };
  };
  fetchReport: ReportFetchSummary;
  analysisStats: RangeAnalysisStats;
  dataQuality: DataQualityAudit;
  funnel: CandidateFunnelRow[];
  psychologyAudit: {
    liveTelemetry: DeskPsychologyTelemetry | null;
    totalPsychBlocked: number;
    blocksByReason: Partial<Record<PsychologyBlockReason, number>>;
    nonCalmEntries: number;
  };
  humanVetoSummary: {
    pending: number;
    approved: number;
    vetoed: number;
    overlapInfo: number;
    suppressed: number;
    settledWins: number;
    settledLosses: number;
    settledBreakeven: number;
  };
  burstFilterPrecisionAudit: {
    visibleSignals: number;
    hiddenSignals: number;
    overlapSignals: number;
    hiddenByReason: Partial<Record<VisibilityReason, number>>;
    hiddenClosedCount: number;
    hiddenWins: number;
    hiddenLosses: number;
    hiddenBreakevens: number;
    hiddenExpR: number;
    hiddenTotalNetR: number;
  };
  portfolioSummary: PortfolioSummaryStats;
  exOutagePortfolioSummary: PortfolioSummaryStats;
  approvedPortfolioSummary: PortfolioSummaryStats;
  weightedApprovedSummary: WeightedPortfolioSummaryStats;
  approvedAPlusOnlyPortfolioSummary: PortfolioSummaryStats;
  breakdowns: {
    byDecision: BreakdownRow[];
    byGrade: BreakdownRow[];
    byPlaybook: BreakdownRow[];
    byArchetype: BreakdownRow[];
    byDirection: BreakdownRow[];
    byEntryType: BreakdownRow[];
    bySession: BreakdownRow[];
    byHourUtc: BreakdownRow[];
    byHtfBias: BreakdownRow[];
    byMagnet: BreakdownRow[];
    byRegime: BreakdownRow[];
    byFairValueBand: BreakdownRow[];
    byDealingRangeBucket: BreakdownRow[];
    byExitReason: BreakdownRow[];
  };
  bottlenecks: string[];
  signals: {
    dossier: TradeDossier;
    physics: SignalPhysicsAudit | null;
  }[];
  suppressedSignals: TradeDossier[];
  rejectedOrBlockedCandidates: CandidateAuditRecord[];
}

const ALL_STATUSES: CandidateTerminalStatus[] = [
  "CONFIRMED_SIGNAL",
  "INVALIDATED_SWEEP_EXTREME",
  "EXPIRED_NO_DISPLACEMENT",
  "REJECTED_STOP_TOO_TIGHT",
  "REJECTED_STOP_TOO_WIDE",
  "REJECTED_NO_OPPOSING_MAGNET",
  "REJECTED_BLOCKED_BY_OPPOSING_MAGNET",
  "REJECTED_NET_RR_TOO_LOW",
  "CANCELLED_NEWS_BLACKOUT",
  "BLOCKED_BY_LAYER1_REGIME",
  "BLOCKED_BY_PSYCHOLOGY_GUARD",
  "BLOCKED_BY_HTF_TIDE",
  "BLOCKED_DATA_GAP",
  "REJECTED_SETUP_QUALITY_GATE",
  "BLOCKED_LBMA_FIX",
  "BLOCKED_USD_IMPULSE",
  "BLOCKED_LEVEL_EXHAUSTED",
  "BLOCKED_MAGNET_STREAK_LOCK",
];

function fmtUtc(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return "-";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19) + "Z";
}

export function bucketDealingRangePos(pos: number | null | undefined): string {
  if (pos === null || pos === undefined || !Number.isFinite(pos)) return "UNAVAILABLE";
  if (pos < 0.2) return "DISCOUNT_EXTREME";
  if (pos < 0.4) return "DISCOUNT";
  if (pos <= 0.6) return "MID_EQUILIBRIUM";
  if (pos <= 0.8) return "PREMIUM";
  return "PREMIUM_EXTREME";
}

function escapeCell(raw: string): string {
  return raw.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function csvCell(val: string | number | boolean | null | undefined): string {
  if (val === null || val === undefined) return "";
  const s = String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function buildBreakdown(
  signals: readonly TradeDossier[],
  physicsById: ReadonlyMap<string, SignalPhysicsAudit>,
  keyFn: (d: TradeDossier) => string
): BreakdownRow[] {
  const groups = new Map<string, TradeDossier[]>();
  for (const d of signals) {
    const k = keyFn(d);
    const list = groups.get(k);
    if (list) list.push(d);
    else groups.set(k, [d]);
  }
  const rows: BreakdownRow[] = [];
  for (const [label, list] of groups.entries()) {
    const s = computePortfolioSummary(list, physicsById);
    rows.push({
      label,
      signals: list.length,
      closed: s.closedTrades,
      wins: s.wins,
      losses: s.losses,
      breakevens: s.breakevens,
      unfilled: s.unfilled,
      skippedBusy: s.skippedWhileBusy,
      winRatePct: s.winRatePct,
      expectancyR: s.expectancyR,
      profitFactor: s.profitFactor,
      totalNetR: s.totalNetR,
    });
  }
  return rows.sort((a, b) => b.signals - a.signals || b.totalNetR - a.totalNetR);
}

function renderBreakdownTable(lines: string[], title: string, rows: readonly BreakdownRow[]): void {
  lines.push(`### ${title}`);
  if (rows.length === 0) {
    lines.push("_No data._");
    lines.push("");
    return;
  }
  lines.push("| Group | Signals | Closed | W/L/BE | WR% | Unfilled | Busy | Net R | Exp R | PF |");
  lines.push("| :--- | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const r of rows) {
    lines.push(
      `| ${escapeCell(r.label)} | ${r.signals} | ${r.closed} | ${r.wins}/${r.losses}/${r.breakevens} | ${r.winRatePct.toFixed(1)}% | ${r.unfilled} | ${r.skippedBusy} | ${r.totalNetR >= 0 ? "+" : ""}${r.totalNetR.toFixed(2)}R | ${r.expectancyR >= 0 ? "+" : ""}${r.expectancyR.toFixed(3)}R | ${r.profitFactor.toFixed(2)} |`
    );
  }
  lines.push("");
}

function computeBottlenecks(input: {
  funnel: CandidateFunnelRow[];
  totalCandidates: number;
  signals: TradeDossier[];
  physicsById: Map<string, SignalPhysicsAudit>;
  analysisStats: RangeAnalysisStats;
  dataQuality: DataQualityAudit;
  fetchReport: ReportFetchSummary;
}): string[] {
  const out: string[] = [];
  const countOf = (s: CandidateTerminalStatus) =>
    input.funnel.find((f) => f.status === s)?.count ?? 0;

  if (input.fetchReport.failedChunks.length > 0) {
    out.push(
      `Data completeness warning: ${input.fetchReport.failedChunks.length} chunk(s) failed (${input.fetchReport.failedChunks.join(", ")}). Re-run with Force Refresh before drawing strategy conclusions.`
    );
  }

  if (input.dataQuality.gapped15m > 0 || input.dataQuality.gapped5m > 0) {
    out.push(
      `Integrity gaps skipped ${input.dataQuality.gapped5m} gapped 5m and ${input.dataQuality.gapped15m} gapped 15m buckets (${input.dataQuality.missingMinutes} missing non-weekend 1m minutes; largest gap ${input.dataQuality.largestGapMinutes}m).`
    );
  }

  const nonConfirmed = input.funnel
    .filter((f) => f.status !== "CONFIRMED_SIGNAL" && f.count > 0)
    .sort((a, b) => b.count - a.count);
  if (nonConfirmed.length > 0) {
    const top = nonConfirmed[0];
    const pct = input.totalCandidates > 0 ? ((top.count / input.totalCandidates) * 100).toFixed(1) : "0.0";
    out.push(
      `Primary candidate bottleneck: ${top.status} eliminated ${top.count} of ${input.totalCandidates} sweep events (${pct}%).`
    );
  }

  const rrLow = countOf("REJECTED_NET_RR_TOO_LOW");
  const noOpp = countOf("REJECTED_NO_OPPOSING_MAGNET");
  if (rrLow > 0 || noOpp > 0) {
    out.push(
      `Target geometry filter rejected ${rrLow} setup(s) for Net R:R below floor and ${noOpp} for no active opposing magnet. Review magnet density and spread/cost drag.`
    );
  }

  const expired = countOf("EXPIRED_NO_DISPLACEMENT");
  if (expired > 0 && expired >= Math.max(2, input.signals.length)) {
    out.push(
      `High displacement expiry (${expired} expired vs ${input.signals.length} confirmed): price swept liquidity but stalled beyond 4 trigger slots without shifting micro-structure.`
    );
  }

  const blockedL1 = countOf("BLOCKED_BY_LAYER1_REGIME");
  if (blockedL1 > 0) {
    out.push(
      `Layer 1 Gate held back ${blockedL1} deduplicated setup-bar sweep(s) during off-hours or chop/panic ATR.`
    );
  }

  // Forward physics observations (MFE left on table / counter-HTF split)
  const lossWithHighMfe = input.signals.filter((s) => {
    const p = input.physicsById.get(s.id);
    return p && p.simStatus === "LOSS" && p.mfeR >= 1.2;
  });
  if (lossWithHighMfe.length > 0) {
    out.push(
      `${lossWithHighMfe.length} simulated LOSS signal(s) reached >= 1.2R MFE before stopping out — inspect whether targets were stretched too far into opposing structure.`
    );
  }

  const counterHtf = input.signals.filter((s) => {
    if (s.htfBias === "NEUTRAL_RANGE") return false;
    return (
      (s.direction === "LONG" && s.htfBias === "BEARISH_DRAW") ||
      (s.direction === "SHORT" && s.htfBias === "BULLISH_DRAW")
    );
  });
  if (input.signals.length > 0 && counterHtf.length > 0) {
    out.push(
      `${counterHtf.length}/${input.signals.length} emitted signal(s) were counter-HTF bias — prioritize checking their Human Veto win rate separately.`
    );
  }

  if (out.length === 0) {
    out.push("No major pipeline or data-quality anomalies detected in this evaluation window.");
  }
  return out;
}

export function computePortfolioSummary(
  signals: readonly TradeDossier[],
  physicsById: ReadonlyMap<string, SignalPhysicsAudit>,
  windowDays = 1
): PortfolioSummaryStats {
  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  let skippedWhileBusy = 0;
  let unfilled = 0;
  let openAtEnd = 0;
  let partialTp1Count = 0;
  const closedNetRs: number[] = [];
  const holdMinutesList: number[] = [];

  const chronological = [...signals].sort(
    (a, b) => a.triggerCandleTime - b.triggerCandleTime
  );

  for (const s of chronological) {
    const p = physicsById.get(s.id);
    if (!p) continue;
    if (p.overlapSkipped || p.simStatus === "SKIPPED_WHILE_BUSY") {
      skippedWhileBusy += 1;
    } else if (p.simStatus === "UNFILLED") {
      unfilled += 1;
    } else if (p.simStatus === "OPEN_AT_END") {
      openAtEnd += 1;
    } else if (p.simStatus === "WIN" && p.netR !== null) {
      wins += 1;
      if (p.tp1Hit) partialTp1Count += 1;
      closedNetRs.push(p.netR);
      if (p.barsHeld > 0) holdMinutesList.push(p.barsHeld);
      if (p.netR >= 0) grossWinR += p.netR;
      else grossLossR += Math.abs(p.netR);
    } else if (p.simStatus === "LOSS" && p.netR !== null) {
      losses += 1;
      if (p.tp1Hit) partialTp1Count += 1;
      closedNetRs.push(p.netR);
      if (p.barsHeld > 0) holdMinutesList.push(p.barsHeld);
      if (p.netR <= 0) grossLossR += Math.abs(p.netR);
      else grossWinR += p.netR;
    } else if (p.simStatus === "BREAKEVEN") {
      breakevens += 1;
      if (p.tp1Hit) partialTp1Count += 1;
      if (p.barsHeld > 0) holdMinutesList.push(p.barsHeld);
      if (p.netR !== null) {
        closedNetRs.push(p.netR);
        if (p.netR >= 0) grossWinR += p.netR;
        else grossLossR += Math.abs(p.netR);
      } else {
        closedNetRs.push(0);
      }
    }
  }

  const limitSignals = signals.filter((s) => (s.entryType ?? "MARKET") === "LIMIT");
  const limitOrdersPlaced = limitSignals.filter((s) => {
    const p = physicsById.get(s.id);
    return p ? !p.overlapSkipped && p.simStatus !== "SKIPPED_WHILE_BUSY" : true;
  }).length;
  const limitOrdersFilled = limitSignals.filter((s) => {
    const p = physicsById.get(s.id);
    return (
      p &&
      !p.overlapSkipped &&
      p.simStatus !== "SKIPPED_WHILE_BUSY" &&
      p.simStatus !== "UNFILLED" &&
      p.fillTime !== null
    );
  }).length;

  const closedTrades = wins + losses + breakevens;
  const filledTotal = closedTrades + openAtEnd;
  const nonBusyTotal = filledTotal + unfilled;
  const safeDays = Math.max(1, windowDays);
  const totalNetR = grossWinR - grossLossR;
  const wilson = computeWilson95(wins, closedTrades);

  return {
    closedTrades,
    wins,
    losses,
    breakevens,
    winRatePct: closedTrades > 0 ? Number(((wins / closedTrades) * 100).toFixed(2)) : 0,
    wilson95LowPct: wilson.lowPct,
    wilson95HighPct: wilson.highPct,
    expectancyR: closedTrades > 0 ? Number((totalNetR / closedTrades).toFixed(3)) : 0,
    profitFactor:
      grossLossR > 0 ? Number((grossWinR / grossLossR).toFixed(2)) : grossWinR > 0 ? 99 : 0,
    totalNetR: Number(totalNetR.toFixed(2)),
    maxDrawdownR: computeMaxDrawdownR(closedNetRs),
    medianHoldMinutes: computeMedian(holdMinutesList),
    partialTp1Count,
    limitOrdersPlaced,
    limitOrdersFilled,
    limitFillRatePct:
      limitOrdersPlaced > 0
        ? Number(((limitOrdersFilled / limitOrdersPlaced) * 100).toFixed(1))
        : null,
    fillRatePct:
      nonBusyTotal > 0 ? Number(((filledTotal / nonBusyTotal) * 100).toFixed(1)) : 0,
    signalsPerDay: Number((signals.length / safeDays).toFixed(2)),
    filledTradesPerDay: Number((filledTotal / safeDays).toFixed(2)),
    skippedWhileBusy,
    unfilled,
    openAtEnd,
  };
}

/**
 * Computes risk-weighted R for approved trades matching Phase 3 math:
 * `highVolAtrRiskMult` (default 0.75) on `HIGH_VOL_A_PLUS` × causal `MtdDrawdownLadder` multiplier (when enabled).
 */
export function computeWeightedPortfolioSummary(
  signals: readonly TradeDossier[],
  physicsById: ReadonlyMap<string, SignalPhysicsAudit>,
  options?: { highVolAtrRiskMult?: number; mtdSoftLadder?: boolean }
): WeightedPortfolioSummaryStats {
  const highVolAtrRiskMult = options?.highVolAtrRiskMult ?? 0.75;
  const mtdSoftLadderEnabled = Boolean(options?.mtdSoftLadder);
  const ladder = new MtdDrawdownLadder();

  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  let highVolTradesCount = 0;
  let mtdThrottledTradesCount = 0;
  const weightedRs: number[] = [];

  const chronological = [...signals].sort(
    (a, b) => a.triggerCandleTime - b.triggerCandleTime
  );

  for (const s of chronological) {
    const p = physicsById.get(s.id);
    if (!p || p.overlapSkipped || p.simStatus === "SKIPPED_WHILE_BUSY") continue;
    if (p.simStatus !== "WIN" && p.simStatus !== "LOSS" && p.simStatus !== "BREAKEVEN") continue;
    if (p.netR === null && p.simStatus !== "BREAKEVEN") continue;

    const rawR = p.netR ?? 0;
    const tier = classifyTradeRiskTier(s);
    const isHighVol = tier === "HIGH_VOL_A_PLUS";
    const atrWeight = isHighVol ? highVolAtrRiskMult : 1.0;
    if (isHighVol) highVolTradesCount += 1;

    const entryMs = p.fillTime ?? s.triggerCandleTime;
    const exitMs = p.exitTime ?? entryMs;
    const mtdMult = mtdSoftLadderEnabled ? ladder.getRiskMultiplier(entryMs).mult : 1.0;
    if (mtdSoftLadderEnabled && mtdMult < 1.0) mtdThrottledTradesCount += 1;

    const wR = rawR * atrWeight * mtdMult;
    weightedRs.push(wR);
    if (mtdSoftLadderEnabled) {
      ladder.recordClosedTrade(exitMs, wR);
    }

    if (p.simStatus === "WIN") wins += 1;
    else if (p.simStatus === "LOSS") losses += 1;
    else breakevens += 1;

    if (wR >= 0) grossWinR += wR;
    else grossLossR += Math.abs(wR);
  }

  const closedTrades = wins + losses + breakevens;
  const totalNetR = grossWinR - grossLossR;
  const wilson = computeWilson95(wins, closedTrades);

  return {
    closedTrades,
    wins,
    losses,
    breakevens,
    winRatePct: closedTrades > 0 ? Number(((wins / closedTrades) * 100).toFixed(2)) : 0,
    wilson95LowPct: wilson.lowPct,
    wilson95HighPct: wilson.highPct,
    expectancyR: closedTrades > 0 ? Number((totalNetR / closedTrades).toFixed(3)) : 0,
    profitFactor:
      grossLossR > 0 ? Number((grossWinR / grossLossR).toFixed(2)) : grossWinR > 0 ? 99 : 0,
    totalNetR: Number(totalNetR.toFixed(2)),
    maxDrawdownR: computeMaxDrawdownR(weightedRs),
    highVolAtrRiskMult,
    mtdSoftLadderEnabled,
    highVolTradesCount,
    mtdThrottledTradesCount,
  };
}

export function buildDeepReportJson(input: DeepReportInput): DeepDiagnosticReport {
  const generatedAt = input.generatedAt ?? Date.now();
  const physicsById = new Map<string, SignalPhysicsAudit>();
  for (const p of input.signalPhysics) {
    physicsById.set(p.dossierId, p);
  }

  const counts = new Map<CandidateTerminalStatus, number>();
  for (const st of ALL_STATUSES) counts.set(st, 0);
  for (const c of input.candidates) {
    counts.set(c.status, (counts.get(c.status) ?? 0) + 1);
  }

  const totalCandidates = input.candidates.length;
  const funnel: CandidateFunnelRow[] = ALL_STATUSES.map((status) => {
    const count = counts.get(status) ?? 0;
    return {
      status,
      count,
      sharePct: totalCandidates > 0 ? Number(((count / totalCandidates) * 100).toFixed(1)) : 0,
    };
  });

  const isOverlapSignal = (s: TradeDossier) =>
    s.deskStatus === "OVERLAP_INFO" || Boolean(physicsById.get(s.id)?.overlapSkipped);
  const isSuppressedSignal = (s: TradeDossier) =>
    isOverlapSignal(s) || Boolean(s.alertSuppressed);

  const humanVetoSummary = {
    pending: input.signals.filter((s) => !isSuppressedSignal(s) && s.decision === "PENDING").length,
    approved: input.signals.filter((s) => !isSuppressedSignal(s) && s.decision === "APPROVED").length,
    vetoed: input.signals.filter((s) => !isSuppressedSignal(s) && s.decision === "VETOED").length,
    overlapInfo: input.signals.filter((s) => isOverlapSignal(s)).length,
    suppressed: input.signals.filter((s) => Boolean(s.alertSuppressed) && !isOverlapSignal(s)).length,
    settledWins: input.signals.filter((s) => s.outcome === "WIN").length,
    settledLosses: input.signals.filter((s) => s.outcome === "LOSS").length,
    settledBreakeven: input.signals.filter((s) => s.outcome === "BREAKEVEN").length,
  };

  const hiddenByReason: Partial<Record<VisibilityReason, number>> = {};
  let visibleSignals = 0;
  let hiddenSignals = 0;
  let overlapSignals = 0;
  let hiddenWins = 0;
  let hiddenLosses = 0;
  let hiddenBreakevens = 0;
  let hiddenTotalNetR = 0;

  for (const s of input.signals) {
    const p = physicsById.get(s.id);
    if (isOverlapSignal(s)) {
      overlapSignals += 1;
      continue;
    }
    if (s.alertSuppressed) {
      hiddenSignals += 1;
      const vr = s.visibilityReason ?? "HIDDEN_LOW_QUALITY_BURST";
      hiddenByReason[vr] = (hiddenByReason[vr] ?? 0) + 1;
      const st = p?.standaloneOutcome;
      if (st) {
        if (st.simStatus === "WIN" && st.netR !== null) {
          hiddenWins += 1;
          hiddenTotalNetR += st.netR;
        } else if (st.simStatus === "LOSS" && st.netR !== null) {
          hiddenLosses += 1;
          hiddenTotalNetR += st.netR;
        } else if (st.simStatus === "BREAKEVEN") {
          hiddenBreakevens += 1;
          hiddenTotalNetR += st.netR ?? 0;
        }
      }
    } else {
      visibleSignals += 1;
    }
  }
  const hiddenClosedCount = hiddenWins + hiddenLosses + hiddenBreakevens;
  const burstFilterPrecisionAudit = {
    visibleSignals,
    hiddenSignals,
    overlapSignals,
    hiddenByReason,
    hiddenClosedCount,
    hiddenWins,
    hiddenLosses,
    hiddenBreakevens,
    hiddenExpR:
      hiddenClosedCount > 0 ? Number((hiddenTotalNetR / hiddenClosedCount).toFixed(3)) : 0,
    hiddenTotalNetR: Number(hiddenTotalNetR.toFixed(2)),
  };

  const bottlenecks = computeBottlenecks({
    funnel,
    totalCandidates,
    signals: input.signals,
    physicsById,
    analysisStats: input.analysisStats,
    dataQuality: input.dataQuality,
    fetchReport: input.fetchReport,
  });

  const rejectedOrBlockedCandidates = [...input.candidates]
    .filter((c) => c.status !== "CONFIRMED_SIGNAL")
    .sort((a, b) => b.resolvedAt - a.resolvedAt);

  const startMs = Date.parse(input.fetchReport.analysisStartIso);
  const endMs = Date.parse(input.fetchReport.analysisEndIso);
  const windowDays =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
      ? Math.max(1, Math.round((endMs - startMs) / 86_400_000) || 1)
      : Math.max(1, Math.round(input.analysisStats.evaluationBarsProcessed / 1380) || 1);

  const portfolioSummary = computePortfolioSummary(input.signals, physicsById, windowDays);
  const exOutagePortfolioSummary = computePortfolioSummary(
    input.signals.filter((s) => !physicsById.get(s.id)?.crossedOutage),
    physicsById,
    windowDays
  );
  const approvedSignals = input.signals.filter(
    (s) => s.decision === "APPROVED" && !isOverlapSignal(s)
  );
  const approvedPortfolioSummary = computePortfolioSummary(
    approvedSignals,
    physicsById,
    windowDays
  );
  const highVolAtrRiskMult =
    typeof input.strategyProfile?.overrides?.highVolAtrRiskMult === "number"
      ? input.strategyProfile.overrides.highVolAtrRiskMult
      : 0.75;
  const mtdSoftLadder = Boolean(input.strategyProfile?.overrides?.mtdSoftLadder);
  const weightedApprovedSummary = computeWeightedPortfolioSummary(approvedSignals, physicsById, {
    highVolAtrRiskMult,
    mtdSoftLadder,
  });
  const approvedAPlusOnlyPortfolioSummary = computePortfolioSummary(
    input.signals.filter(
      (s) => s.decision === "APPROVED" && s.setupGrade === "A+" && !isOverlapSignal(s)
    ),
    physicsById,
    windowDays
  );

  const breakdowns = {
    byDecision: buildBreakdown(input.signals, physicsById, (d) => {
      if (isOverlapSignal(d)) return "OVERLAP_INFO";
      if (d.alertSuppressed) return d.visibilityReason ?? "HIDDEN_BURST";
      const isAuto = (d.decisionNote ?? "").startsWith("Auto-");
      if (d.decision === "APPROVED") return isAuto ? "AUTO-APPROVED" : "MANUAL APPROVED";
      if (d.decision === "VETOED") return isAuto ? "AUTO-VETOED" : "MANUAL VETOED";
      return "PENDING";
    }),
    byGrade: buildBreakdown(input.signals, physicsById, (d) => d.setupGrade ?? "UNSCORED"),
    byPlaybook: buildBreakdown(
      input.signals,
      physicsById,
      (d) => d.playbookId ?? d.setupArchetype ?? "EXTERNAL_SWEEP"
    ),
    byArchetype: buildBreakdown(
      input.signals,
      physicsById,
      (d) => d.setupArchetype ?? "EXTERNAL_SWEEP"
    ),
    byDirection: buildBreakdown(input.signals, physicsById, (d) => d.direction),
    byEntryType: buildBreakdown(input.signals, physicsById, (d) => d.entryType ?? "MARKET"),
    bySession: buildBreakdown(input.signals, physicsById, (d) => d.session),
    byHourUtc: buildBreakdown(
      input.signals,
      physicsById,
      (d) => `${String(new Date(d.triggerCandleTime).getUTCHours()).padStart(2, "0")}:00 UTC`
    ),
    byHtfBias: buildBreakdown(input.signals, physicsById, (d) => d.htfBias),
    byMagnet: buildBreakdown(input.signals, physicsById, (d) => d.magnetSwept),
    byRegime: buildBreakdown(input.signals, physicsById, (d) => d.executionRegime ?? "UNKNOWN"),
    byFairValueBand: buildBreakdown(input.signals, physicsById, (d) =>
      d.fairValueBand
        ? `${d.fairValueBand}${d.fairValueBasis ? ` (${d.fairValueBasis})` : ""}`
        : "UNAVAILABLE"
    ),
    byDealingRangeBucket: buildBreakdown(
      input.signals,
      physicsById,
      (d) => d.dealingRangeBucket ?? bucketDealingRangePos(d.psychologyContext?.dealingRangePos)
    ),
    byExitReason: buildBreakdown(input.signals, physicsById, (d) => {
      const p = physicsById.get(d.id);
      return p?.exitReason ?? p?.simStatus ?? "UNKNOWN";
    }),
  };

  const blocksByReason: Partial<Record<PsychologyBlockReason, number>> = {
    ...(input.snapshot.psychology?.blocksByReason ?? {}),
  };
  let candBlockedCount = 0;
  for (const c of input.candidates) {
    if (c.status === "BLOCKED_BY_PSYCHOLOGY_GUARD") {
      candBlockedCount += 1;
      const reason = c.metrics?.psychBlockReason;
      if (reason && Object.keys(blocksByReason).length === 0) {
        blocksByReason[reason] = (blocksByReason[reason] ?? 0) + 1;
      }
    }
  }
  const totalPsychBlocked = input.snapshot.psychology?.totalBlocked ?? candBlockedCount;
  const nonCalmEntries = input.signals.filter(
    (s) => s.psychologyContext && s.psychologyContext.mentalState !== "CALM"
  ).length;

  const newsCalendarCoverage: NewsBlackoutCoverage | "DISABLED" =
    input.analysisStats.newsCalendarCoverage ??
    (input.strategyProfile?.overrides?.enableMacroNewsBlackout
      ? "FULL"
      : input.strategyProfile?.overrides?.enableNewsBlackout
        ? "MISSING"
        : "DISABLED");

  return {
    schemaVersion: "1.3.0",
    generatedAtIso: new Date(generatedAt).toISOString(),
    meta: {
      instrument: input.instrument,
      mode: input.mode,
      sourceUsed: input.sourceUsed,
      fetchedAtIso: new Date(input.fetchedAt).toISOString(),
      durationMs: input.durationMs,
      liveSpread: input.liveSpread,
      newsCalendarCoverage,
      strategyProfile: input.strategyProfile ?? null,
      window: {
        warmupStartIso: input.fetchReport.warmupStartIso,
        analysisStartIso: input.fetchReport.analysisStartIso,
        analysisEndIso: input.fetchReport.analysisEndIso,
      },
    },
    fetchReport: input.fetchReport,
    analysisStats: input.analysisStats,
    dataQuality: input.dataQuality,
    funnel,
    psychologyAudit: {
      liveTelemetry: input.snapshot.psychology ?? null,
      totalPsychBlocked,
      blocksByReason,
      nonCalmEntries,
    },
    humanVetoSummary,
    burstFilterPrecisionAudit,
    portfolioSummary,
    exOutagePortfolioSummary,
    approvedPortfolioSummary,
    weightedApprovedSummary,
    approvedAPlusOnlyPortfolioSummary,
    breakdowns,
    bottlenecks,
    signals: input.signals.map((dossier) => ({
      dossier,
      physics: physicsById.get(dossier.id) ?? null,
    })),
    suppressedSignals: input.suppressedSignals ?? [],
    rejectedOrBlockedCandidates,
  };
}

export function buildDeepReportMarkdown(input: DeepReportInput): string {
  const report = buildDeepReportJson(input);
  const {
    meta,
    fetchReport,
    analysisStats,
    dataQuality,
    funnel,
    humanVetoSummary,
    portfolioSummary,
    exOutagePortfolioSummary,
    approvedPortfolioSummary,
    weightedApprovedSummary,
    approvedAPlusOnlyPortfolioSummary,
    bottlenecks,
  } = report;

  const isClosedMarketSpread =
    meta.instrument === "XAUUSD" && isXauMarketClosedUtc(input.fetchedAt);
  const spreadLabel = isClosedMarketSpread
    ? `informational (stale/closed-market): ${meta.liveSpread !== null ? meta.liveSpread.toFixed(4) : "N/A"}`
    : `informational live spread: ${meta.liveSpread !== null ? meta.liveSpread.toFixed(4) : "N/A"}`;

  const lines: string[] = [];
  lines.push(`# Finage Desk Deep Diagnostic Report — ${meta.instrument} (${meta.mode})`);
  lines.push("");
  if (
    meta.strategyProfile?.scalpVariant === "EXTERNAL_SWEEP_V1" ||
    meta.strategyProfile?.useBaseline === true
  ) {
    lines.push(
      `> **WARNING: Retired \`EXTERNAL_SWEEP_V1\` engine active.** Results reflect the legacy baseline rather than production \`V4_MULTI_PLAYBOOK_5M\`.`
    );
    lines.push("");
  }
  lines.push(`- **Generated At:** ${report.generatedAtIso} (Schema \`${report.schemaVersion}\`)`);
  lines.push(`- **Data Source:** \`${meta.sourceUsed}\` (fetched ${meta.fetchedAtIso}, runtime ${meta.durationMs} ms)`);
  lines.push(
    `- **Window:** Eval \`${meta.window.analysisStartIso}\` → \`${meta.window.analysisEndIso}\` (Warmup from \`${meta.window.warmupStartIso}\`)`
  );
  const macroEnabled = Boolean(meta.strategyProfile?.overrides?.enableMacroNewsBlackout);
  const effectiveCostPreset = meta.strategyProfile?.overrides?.costPreset ?? "FINAGE_STRESS";
  const gateRefCostPreset = meta.strategyProfile?.overrides?.signalGateReferenceCostPreset as
    | string
    | undefined;
  const executedStrategyId =
    meta.strategyProfile?.executedStrategyId ??
    (meta.strategyProfile?.overrides?.scalpModel as string | undefined) ??
    meta.strategyProfile?.scalpVariant;
  const configFp = (
    meta.strategyProfile as { effectiveConfigFingerprint?: string } | undefined
  )?.effectiveConfigFingerprint;
  const macroCoverageLabel = macroEnabled
    ? `ARMED (${meta.newsCalendarCoverage} • ${MACRO_CALENDAR_COUNT_2026} 2026 + ${MACRO_CALENDAR_COUNT_2027} Jan 2027 events)`
    : meta.newsCalendarCoverage;
  const costBasisLabel = gateRefCostPreset
    ? `Execution \`${effectiveCostPreset}\` / Signal-Gate Ref \`${gateRefCostPreset}\``
    : `\`${effectiveCostPreset}\``;
  lines.push(
    `- **Historical Cost Basis:** ${costBasisLabel} (${meta.instrument} • ${spreadLabel})${configFp ? ` • Config FP \`${configFp}\`` : ""} • News Calendar Coverage: \`${macroCoverageLabel}\``
  );
  lines.push(
    `- **Chunks:** ${fetchReport.totalChunks} planned (${fetchReport.chunksFetchedFromApi} API / ${fetchReport.chunksReusedFromCache} Cache / ${fetchReport.failedChunks.length} Failed)`
  );
  if (fetchReport.warnings && fetchReport.warnings.length > 0) {
    lines.push(`- **Fetch Warnings:** ${fetchReport.warnings.join(" | ")}`);
  }
  lines.push(
    `- **Merged 1m Bars:** ${fetchReport.totalMerged1mBars.toLocaleString()} (${analysisStats.warmupBarsProcessed.toLocaleString()} warmup + ${analysisStats.evaluationBarsProcessed.toLocaleString()} eval)`
  );
  const pc = analysisStats.pipelineCounts;
  if (pc) {
    lines.push(
      `- **Pipeline Denominators:** Detected ${pc.detectedCandidates} → Emitted ${pc.emittedSignals} → Approved ${pc.approvedSignals} (Manual ${pc.manualApprovedSignals}) / Pending ${pc.pendingReviewSignals} / AutoVeto ${pc.autoVetoedSignals} / BurstSuppressed ${pc.burstSuppressedSignals} / OverlapSkipped ${pc.overlapSkippedSignals} / Unfilled ${pc.unfilledSignals} / Filled ${pc.filledTrades} (Closed ${pc.closedTrades} / OpenAtEnd ${pc.openAtEndTrades})`
    );
  }
  lines.push(
    `- **Signals Emitted:** ${report.signals.length} (${portfolioSummary.signalsPerDay.toFixed(2)} Signals/Day • ${portfolioSummary.filledTradesPerDay.toFixed(2)} Filled/Day • Fill Rate ${portfolioSummary.fillRatePct.toFixed(1)}%) — ${analysisStats.longSignals} LONG / ${analysisStats.shortSignals} SHORT — Veto: ${humanVetoSummary.pending} Pending / ${humanVetoSummary.approved} Approved / ${humanVetoSummary.vetoed} Vetoed / ${humanVetoSummary.overlapInfo} OverlapInfo / ${humanVetoSummary.suppressed} Suppressed`
  );
  if (report.burstFilterPrecisionAudit.hiddenSignals > 0) {
    const ba = report.burstFilterPrecisionAudit;
    lines.push(
      `- **Adaptive Burst Filter Precision Audit:** ${ba.visibleSignals} visible / ${ba.hiddenSignals} hidden (${ba.hiddenWins}W Missed Winners vs ${ba.hiddenLosses}L Avoided Losers${ba.hiddenBreakevens > 0 ? `/${ba.hiddenBreakevens}BE` : ""}, Hidden Exp ${ba.hiddenExpR >= 0 ? "+" : ""}${ba.hiddenExpR.toFixed(3)}R, Net ${ba.hiddenTotalNetR >= 0 ? "+" : ""}${ba.hiddenTotalNetR.toFixed(2)}R)`
    );
  }
  lines.push(
    `- **All Signals Physics (Raw):** ${portfolioSummary.closedTrades} closed (${portfolioSummary.wins}W/${portfolioSummary.losses}L${portfolioSummary.breakevens > 0 ? `/${portfolioSummary.breakevens}BE` : ""}, ${portfolioSummary.winRatePct.toFixed(1)}% WR [95% Wilson ${portfolioSummary.wilson95LowPct.toFixed(1)}%–${portfolioSummary.wilson95HighPct.toFixed(1)}%], Net ${portfolioSummary.totalNetR.toFixed(2)}R, Exp ${portfolioSummary.expectancyR.toFixed(3)}R, PF ${portfolioSummary.profitFactor.toFixed(2)}, MaxDD ${portfolioSummary.maxDrawdownR.toFixed(2)}R, MedHold ${portfolioSummary.medianHoldMinutes}m, TP1 ${portfolioSummary.partialTp1Count}) | ${portfolioSummary.skippedWhileBusy} overlap-skipped / ${portfolioSummary.unfilled} unfilled / ${portfolioSummary.openAtEnd} open`
  );
  lines.push(
    `- **All Signals Physics (Ex-Outage >60m):** ${exOutagePortfolioSummary.closedTrades} closed (${exOutagePortfolioSummary.wins}W/${exOutagePortfolioSummary.losses}L${exOutagePortfolioSummary.breakevens > 0 ? `/${exOutagePortfolioSummary.breakevens}BE` : ""}, ${exOutagePortfolioSummary.winRatePct.toFixed(1)}% WR [95% Wilson ${exOutagePortfolioSummary.wilson95LowPct.toFixed(1)}%–${exOutagePortfolioSummary.wilson95HighPct.toFixed(1)}%], Net ${exOutagePortfolioSummary.totalNetR.toFixed(2)}R, Exp ${exOutagePortfolioSummary.expectancyR.toFixed(3)}R, PF ${exOutagePortfolioSummary.profitFactor.toFixed(2)}, MaxDD ${exOutagePortfolioSummary.maxDrawdownR.toFixed(2)}R)`
  );
  lines.push(
    `- **Approved Signals Only Physics:** Raw 1.0x — ${approvedPortfolioSummary.closedTrades} closed (${approvedPortfolioSummary.wins}W/${approvedPortfolioSummary.losses}L${approvedPortfolioSummary.breakevens > 0 ? `/${approvedPortfolioSummary.breakevens}BE` : ""}, ${approvedPortfolioSummary.winRatePct.toFixed(1)}% WR [95% Wilson ${approvedPortfolioSummary.wilson95LowPct.toFixed(1)}%–${approvedPortfolioSummary.wilson95HighPct.toFixed(1)}%], Net ${approvedPortfolioSummary.totalNetR.toFixed(2)}R, Exp ${approvedPortfolioSummary.expectancyR.toFixed(3)}R, PF ${approvedPortfolioSummary.profitFactor.toFixed(2)}, MaxDD ${approvedPortfolioSummary.maxDrawdownR.toFixed(2)}R) | ${approvedPortfolioSummary.unfilled} unfilled / ${approvedPortfolioSummary.openAtEnd} open`
  );
  lines.push(
    `- **Approved Signals Risk-Weighted (${weightedApprovedSummary.highVolAtrRiskMult.toFixed(2)}x High-ATR${weightedApprovedSummary.mtdSoftLadderEnabled ? " × MTD_LADDER_SOFT" : ""}):** ${weightedApprovedSummary.closedTrades} closed (${weightedApprovedSummary.wins}W/${weightedApprovedSummary.losses}L${weightedApprovedSummary.breakevens > 0 ? `/${weightedApprovedSummary.breakevens}BE` : ""}, ${weightedApprovedSummary.winRatePct.toFixed(1)}% WR, Weighted Net ${weightedApprovedSummary.totalNetR >= 0 ? "+" : ""}${weightedApprovedSummary.totalNetR.toFixed(2)}R, Exp ${weightedApprovedSummary.expectancyR >= 0 ? "+" : ""}${weightedApprovedSummary.expectancyR.toFixed(3)}R, PF ${weightedApprovedSummary.profitFactor.toFixed(2)}, MaxDD ${weightedApprovedSummary.maxDrawdownR.toFixed(2)}R) | ${weightedApprovedSummary.highVolTradesCount} High-Vol / ${weightedApprovedSummary.mtdThrottledTradesCount} MTD-throttled`
  );
  lines.push(
    `- **Approved A+ Only Physics:** ${approvedAPlusOnlyPortfolioSummary.closedTrades} closed (${approvedAPlusOnlyPortfolioSummary.wins}W/${approvedAPlusOnlyPortfolioSummary.losses}L${approvedAPlusOnlyPortfolioSummary.breakevens > 0 ? `/${approvedAPlusOnlyPortfolioSummary.breakevens}BE` : ""}, ${approvedAPlusOnlyPortfolioSummary.winRatePct.toFixed(1)}% WR, Net ${approvedAPlusOnlyPortfolioSummary.totalNetR.toFixed(2)}R, PF ${approvedAPlusOnlyPortfolioSummary.profitFactor.toFixed(2)})`
  );
  if (meta.strategyProfile) {
    lines.push(
      `- **Strategy Profile:** \`${meta.strategyProfile.key}\` • **${meta.strategyProfile.badgeLabel}** (\`${meta.strategyProfile.status}\`)${meta.strategyProfile.scalpVariant ? ` • Requested \`${meta.strategyProfile.scalpVariant}\`` : ""}${executedStrategyId ? ` • Executed \`${executedStrategyId}\`` : ""}${meta.strategyProfile.autoApprovePolicy ? ` • Desk Policy \`${meta.strategyProfile.autoApprovePolicy}\`` : ""}${configFp ? ` • FP \`${configFp}\`` : ""}`
    );
    lines.push(`- **Config Overrides:** \`${JSON.stringify(meta.strategyProfile.overrides)}\``);
  }
  lines.push("");

  lines.push("## 1. Automated Strategy-Improvement Bottlenecks");
  lines.push("");
  for (const b of bottlenecks) {
    lines.push(`- ${b}`);
  }
  lines.push("");

  lines.push("## 1B. Performance Breakdowns (Simulated Post-Close Physics)");
  lines.push("");
  renderBreakdownTable(lines, "By Playbook", report.breakdowns.byPlaybook);
  renderBreakdownTable(lines, "By Decision / Auto-Triage", report.breakdowns.byDecision);
  renderBreakdownTable(lines, "By Conviction Grade", report.breakdowns.byGrade);
  renderBreakdownTable(lines, "By Execution Regime", report.breakdowns.byRegime);
  renderBreakdownTable(lines, "By Fair Value Band (VWAP/TWAP)", report.breakdowns.byFairValueBand);
  renderBreakdownTable(lines, "By Dealing Range Bucket", report.breakdowns.byDealingRangeBucket);
  renderBreakdownTable(lines, "By Exit Reason", report.breakdowns.byExitReason);
  renderBreakdownTable(lines, "By Setup Archetype", report.breakdowns.byArchetype);
  renderBreakdownTable(lines, "By Direction", report.breakdowns.byDirection);
  renderBreakdownTable(lines, "By Entry Type", report.breakdowns.byEntryType);
  renderBreakdownTable(lines, "By Session", report.breakdowns.bySession);
  renderBreakdownTable(lines, "By Trigger Hour (UTC)", report.breakdowns.byHourUtc);
  renderBreakdownTable(lines, "By HTF Bias", report.breakdowns.byHtfBias);
  renderBreakdownTable(lines, "By Swept Magnet / Setup Kind", report.breakdowns.byMagnet);

  lines.push("## 2. Layer 1 Regime Gate Breakdown");
  lines.push("");
  lines.push("| Metric | Count |");
  lines.push("| :--- | ---: |");
  lines.push(`| Active Regime Evaluations | ${analysisStats.activeRegimeEvaluations} |`);
  lines.push(`| Blocked by Session Clock | ${analysisStats.blockedBySession} |`);
  lines.push(`| Blocked by ATR Chop/Panic | ${analysisStats.blockedByAtr} |`);
  lines.push(
    `| Blocked by News Blackout (${meta.newsCalendarCoverage}) | ${analysisStats.blockedByNews} |`
  );
  lines.push("");

  lines.push("## 2B. Desk Psychology & Anti-Tilt Guardrails Audit");
  lines.push("");
  const pt = report.psychologyAudit.liveTelemetry;
  lines.push(
    `- **Total Signals Blocked by Psychology Guardrails:** ${report.psychologyAudit.totalPsychBlocked} (non-CALM entries admitted: ${report.psychologyAudit.nonCalmEntries})`
  );
  if (pt) {
    lines.push(
      `- **End-of-Window Desk State:** \`${pt.mentalState}\` • Trades Today: ${pt.tradesToday} • Daily PnL: ${pt.dailyPnlR >= 0 ? "+" : ""}${pt.dailyPnlR.toFixed(2)}R • Streak: ${pt.consecutiveLosses}L • ADR Used: ${(pt.adrUsedPct * 100).toFixed(0)}% • 15m EMA20 Dist: ${pt.ema20DistAtr !== null ? `${pt.ema20DistAtr.toFixed(2)} ATR` : "-"} • Stack: \`${pt.trendStack}\``
    );
  }
  const blockEntries = Object.entries(report.psychologyAudit.blocksByReason)
    .filter(([, count]) => (count ?? 0) > 0)
    .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0));
  if (blockEntries.length > 0) {
    lines.push("");
    lines.push("| Guardrail Reason | Blocked Setups |");
    lines.push("| :--- | ---: |");
    for (const [reason, count] of blockEntries) {
      lines.push(`| \`${reason}\` | ${count ?? 0} |`);
    }
  }
  lines.push("");

  lines.push("## 3. Sweep Candidate Funnel & Rejection Audit");
  lines.push("");
  lines.push("| Terminal Status | Count | Share |");
  lines.push("| :--- | ---: | ---: |");
  for (const row of funnel) {
    lines.push(`| \`${row.status}\` | ${row.count} | ${row.sharePct.toFixed(1)}% |`);
  }
  lines.push("");

  lines.push("## 4. Emitted Signals (Human Veto + Post-Close Single-Position Physics)");
  lines.push("");
  if (report.signals.length === 0) {
    lines.push("_No confirmed signals were emitted in this evaluation window._");
  } else {
    lines.push(
      "| # | Trigger UTC | Fill UTC | Exit UTC | Dir | Grade | Type | Entry | Fill | SL | TP | Exit | Net R:R | Swept Magnet | Target | Bias | Decision | Paper Outcome | Sim Status | MFE (R) | MAE (R) | Sim Net R | Held (1m) |"
    );
    lines.push(
      "| ---: | :--- | :--- | :--- | :--- | :---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- | :--- | :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: |"
    );
    report.signals.forEach(({ dossier: d, physics: p }, idx) => {
      const outcomeStr =
        d.realizedR !== undefined ? `${d.outcome} (${d.realizedR}R)` : d.outcome;
      const entryTypeLabel =
        (d.entryType ?? "MARKET") === "LIMIT"
          ? `LIMIT (${d.limitExpiryMinutes ?? "-"}m)`
          : "MARKET";
      const gradeLabel = d.setupGrade
        ? d.convictionScore !== undefined
          ? `${d.setupGrade} (${d.convictionScore})`
          : d.setupGrade
        : "-";
      lines.push(
        `| ${idx + 1} | ${fmtUtc(d.triggerCandleTime)} | ${fmtUtc(p?.fillTime)} | ${fmtUtc(p?.exitTime)} | ${d.direction} | ${gradeLabel} | ${entryTypeLabel} | ${d.intendedEntry.toFixed(2)} | ${p?.fillPrice !== null && p?.fillPrice !== undefined ? p.fillPrice.toFixed(2) : "-"} | ${d.stopLoss.toFixed(2)} | ${d.takeProfit.toFixed(2)} | ${p?.exitPrice !== null && p?.exitPrice !== undefined ? p.exitPrice.toFixed(2) : "-"} | 1:${d.netRR.toFixed(2)} | ${escapeCell(d.magnetSwept)} | ${escapeCell(d.targetLabel)} | ${d.htfBias} | ${d.decision} | ${outcomeStr} | ${p?.simStatus ?? "-"} | ${p ? p.mfeR.toFixed(2) : "-"} | ${p ? p.maeR.toFixed(2) : "-"} | ${p?.netR !== null && p?.netR !== undefined ? p.netR.toFixed(2) : "-"} | ${p ? p.barsHeld : "-"} |`
      );
    });
    lines.push("");

    lines.push("### 4B. Complete Per-Trade Audit Log (Every Emitted Trade)");
    lines.push("");
    report.signals.forEach(({ dossier: d, physics: p }, idx) => {
      const entryTypeLabel =
        (d.entryType ?? "MARKET") === "LIMIT"
          ? `LIMIT (expiry ${d.limitExpiryMinutes ?? "-"}m)`
          : "MARKET";
      lines.push(
        `#### Trade #${idx + 1} — \`${d.id}\` (${d.direction} ${d.instrument} ${d.mode} • ${d.setupArchetype ?? "EXTERNAL_SWEEP"} • ${d.setupGrade ?? "-"}${d.convictionScore !== undefined ? ` ${d.convictionScore}/100` : ""} • ${d.deskStatus ?? d.decision})`
      );
      lines.push(`- **Timestamps:** Trigger ${fmtUtc(d.triggerCandleTime)} | Fill ${fmtUtc(p?.fillTime)} | Exit ${fmtUtc(p?.exitTime)} | Decision ${fmtUtc(d.decidedAt)}`);
      lines.push(`- **Execution:** ${entryTypeLabel} | Intended ${d.intendedEntry.toFixed(2)} | Actual Fill ${p?.fillPrice !== null && p?.fillPrice !== undefined ? p.fillPrice.toFixed(2) : "-"} | SL ${d.stopLoss.toFixed(2)} | TP ${d.takeProfit.toFixed(2)}${d.tp1Price !== undefined ? ` (TP1 ${d.tp1Price.toFixed(2)}${p?.tp1Hit ? " HIT" : ""})` : ""} | Exit ${p?.exitPrice !== null && p?.exitPrice !== undefined ? p.exitPrice.toFixed(2) : "-"}`);
      lines.push(`- **Setup & Context:** Archetype \`${d.setupArchetype ?? "EXTERNAL_SWEEP"}\`${d.executionRegime ? ` | Regime \`${d.executionRegime}\`` : ""} | Swept \`${d.magnetSwept}\` @ ${d.magnetPrice.toFixed(2)} | Target: ${d.targetLabel} | Bias: ${d.htfBias} | Session: ${d.session} | ATR Ratio: ${d.atrRatio.toFixed(2)}x | Timeframes: ${d.setupTimeframe}/${d.triggerTimeframe}`);
      if (d.fairValueBand || d.dealingRangeBucket || d.rsiDivergence) {
        lines.push(
          `- **Fair Value & Structure:** ${d.fairValueBand ? `${d.fairValueBand} (${d.fairValueBasis ?? "VWAP"}, σ=${d.fairValueSigma !== undefined ? d.fairValueSigma.toFixed(2) : "-"})` : "-"} | DR: ${d.dealingRangePos !== undefined ? `${(d.dealingRangePos * 100).toFixed(0)}% [${d.dealingRangeBucket ?? "-"}]` : "-"}${d.rsiDivergence ? ` | RSI Div: ${d.rsiDivergence}` : ""}`
        );
      }
      lines.push(`- **Risk & Costs:** Risk ${d.riskPct}% | Gross 1:${d.grossRR.toFixed(2)} | Net 1:${d.netRR.toFixed(2)} | Fill Net R:R ${p?.fillNetRR !== undefined ? `1:${p.fillNetRR.toFixed(2)}` : "-"} | Spread ${d.liveSpread.toFixed(4)} | Est Round-Trip Cost ${d.estimatedRoundTripCost.toFixed(4)}${p?.adverseGap ? ` | Adverse Gap ${p.adverseGap.toFixed(4)}` : ""}${p?.gappedThroughStop ? " | **Gapped Through Stop**" : ""}${p?.crossedDataGap ? " | **Crossed >3m Data Gap**" : ""}`);
      if (d.psychologyContext) {
        const pc = d.psychologyContext;
        lines.push(
          `- **Psychology Context:** Stack \`${pc.trendStack}\` | Mental \`${pc.mentalState}\` | Trades Today ${pc.tradesTodayAtEntry} | Daily PnL ${pc.dailyPnlRAtEntry >= 0 ? "+" : ""}${pc.dailyPnlRAtEntry.toFixed(2)}R | ADR Used ${(pc.adrUsedPct * 100).toFixed(0)}% | EMA20 Dist ${pc.ema20DistAtr.toFixed(2)} ATR | Dealing Range ${(pc.dealingRangePos * 100).toFixed(0)}% | Trigger Bar ${pc.triggerBarRangeAtr.toFixed(2)} ATR`
        );
      }
      lines.push(`- **Human Veto / Triage:** ${d.deskStatus ?? d.decision} (Rec: ${d.deskRecommendation ?? "-"})${d.decisionNote ? ` — ${d.decisionNote}` : ""} | Logged Paper Outcome: ${d.outcome}${d.realizedR !== undefined ? ` (${d.realizedR >= 0 ? "+" : ""}${d.realizedR.toFixed(2)}R)` : ""}`);
      lines.push(`- **Simulated Physics:** ${p ? `${p.simStatus}${p.exitReason ? ` [${p.exitReason}]` : ""} | Net ${p.netR !== null ? `${p.netR >= 0 ? "+" : ""}${p.netR.toFixed(3)}R` : "-"} | MFE ${p.mfeR.toFixed(2)}R | MAE ${p.maeR.toFixed(2)}R | Held ${p.barsHeld}m${p.overlapSkipped ? " | SKIPPED_WHILE_BUSY" : ""}${p.note ? ` | ${p.note}` : ""}` : "No forward physics record."}`);
      if (d.gradeReasons && d.gradeReasons.length > 0) {
        lines.push(`- **Conviction Rubric:** ${d.gradeReasons.join(" • ")}`);
      }
      if (d.notes.length > 0) {
        lines.push(`- **Engine Notes:** ${d.notes.join(" | ")}`);
      }
      lines.push("");
    });
  }
  lines.push("");

  lines.push("## 5. Rejected / Expired / Invalidated / Layer-1-Blocked Candidates");
  lines.push("");
  if (report.rejectedOrBlockedCandidates.length === 0) {
    lines.push("_No rejected, expired, invalidated, or Layer-1-blocked sweep candidates in this run._");
  } else {
    lines.push(
      "| Resolved UTC | Dir | Status | Magnet | Session | Bias | ATRx | Slots | Best Net R:R | Reason Detail |"
    );
    lines.push(
      "| :--- | :--- | :--- | :--- | :--- | :--- | ---: | ---: | ---: | :--- |"
    );
    for (const c of report.rejectedOrBlockedCandidates) {
      lines.push(
        `| ${fmtUtc(c.resolvedAt)} | ${c.direction} | \`${c.status}\` | ${c.magnetKind} @ ${c.magnetPrice.toFixed(2)} | ${c.session} | ${c.htfBias} | ${c.atrRatio !== null ? c.atrRatio.toFixed(2) : "-"} | ${c.slotsElapsed} | ${c.metrics?.bestNetRR !== undefined ? c.metrics.bestNetRR.toFixed(2) : "-"} | ${escapeCell(c.reasonDetail)} |`
      );
    }
  }
  lines.push("");

  lines.push("## 6. Data Quality & Gap Hygiene");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| :--- | ---: |");
  lines.push(`| Evaluation 1m Bars | ${dataQuality.evalBars1m.toLocaleString()} |`);
  if (dataQuality.eligibleMinutes !== undefined) {
    lines.push(`| Eligible Market-Open Minutes | ${dataQuality.eligibleMinutes.toLocaleString()} |`);
  }
  lines.push(`| Eligible Gap Events | ${dataQuality.gapEvents} |`);
  lines.push(`| Missing Eligible Minutes | ${dataQuality.missingMinutes} |`);
  lines.push(`| Largest Gap (Minutes) | ${dataQuality.largestGapMinutes} |`);
  lines.push(`| Gapped 5m Buckets | ${dataQuality.gapped5m} |`);
  lines.push(`| Gapped 15m Buckets | ${dataQuality.gapped15m} |`);
  lines.push(`| Gapped 1h Buckets | ${dataQuality.gapped1h} |`);
  lines.push(`| Gapped 4h Buckets | ${dataQuality.gapped4h} |`);
  lines.push("");

  lines.push("## 7. Structured JSON Appendix");
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify(report, null, 2));
  lines.push("```");
  lines.push("");

  return lines.join("\n");
}

/**
 * Generates a spreadsheet-ready CSV containing every emitted trade with full execution,
 * cost, conviction, human veto, and forward physics columns (one row per trade).
 */
export function buildDeepReportCsv(input: DeepReportInput): string {
  const report = buildDeepReportJson(input);
  const headers = [
    "trade_num",
    "id",
    "instrument",
    "mode",
    "direction",
    "playbook_id",
    "soft_magnet_warning",
    "setup_archetype",
    "setup_tf",
    "trigger_tf",
    "trigger_utc",
    "fill_utc",
    "exit_utc",
    "entry_type",
    "limit_expiry_min",
    "intended_entry",
    "fill_price",
    "stop_loss",
    "take_profit",
    "exit_price",
    "swept_magnet",
    "magnet_price",
    "target_label",
    "htf_bias",
    "session",
    "atr_ratio",
    "risk_pct",
    "spread",
    "est_round_trip_cost",
    "gross_rr",
    "net_rr",
    "fill_net_rr",
    "setup_grade",
    "conviction_score",
    "desk_recommendation",
    "decision",
    "decision_note",
    "decided_utc",
    "paper_outcome",
    "paper_realized_r",
    "sim_status",
    "exit_reason",
    "sim_net_r",
    "sim_mfe_r",
    "sim_mae_r",
    "sim_bars_held",
    "overlap_skipped",
    "adverse_gap",
    "gapped_through_stop",
    "sim_note",
    "trend_stack",
    "adr_used_pct",
    "ema20_dist_atr",
    "dealing_range_pos",
    "trigger_bar_range_atr",
    "mental_state",
    "daily_pnl_r_at_entry",
    "guardrail_checks_passed",
    "grade_reasons",
    "engine_notes",
    "fair_value_basis",
    "fair_value_sigma",
    "fair_value_band",
    "dealing_range_bucket",
    "execution_regime",
    "tp1_price",
    "tp1_hit",
    "crossed_data_gap",
    "rsi_divergence",
    "desk_status",
    "visible_on_chart",
    "alert_suppressed",
    "visibility_reason",
    "soft_magnet_wall_r",
    "opposing_wall_dist_net_r",
    "crossed_outage",
  ];

  const rows: string[] = [headers.join(",")];
  report.signals.forEach(({ dossier: d, physics: p }, idx) => {
    const pc = d.psychologyContext;
    const vals = [
      idx + 1,
      d.id,
      d.instrument,
      d.mode,
      d.direction,
      d.playbookId ?? d.setupArchetype ?? "EXTERNAL_SWEEP",
      d.softMagnetWarning ?? "",
      d.setupArchetype ?? "EXTERNAL_SWEEP",
      d.setupTimeframe,
      d.triggerTimeframe,
      fmtUtc(d.triggerCandleTime),
      fmtUtc(p?.fillTime),
      fmtUtc(p?.exitTime),
      d.entryType ?? "MARKET",
      d.limitExpiryMinutes ?? "",
      d.intendedEntry.toFixed(4),
      p?.fillPrice !== null && p?.fillPrice !== undefined ? p.fillPrice.toFixed(4) : "",
      d.stopLoss.toFixed(4),
      d.takeProfit.toFixed(4),
      p?.exitPrice !== null && p?.exitPrice !== undefined ? p.exitPrice.toFixed(4) : "",
      d.magnetSwept,
      d.magnetPrice.toFixed(4),
      d.targetLabel,
      d.htfBias,
      d.session,
      d.atrRatio.toFixed(3),
      d.riskPct,
      d.liveSpread.toFixed(4),
      d.estimatedRoundTripCost.toFixed(4),
      d.grossRR.toFixed(3),
      d.netRR.toFixed(3),
      p?.fillNetRR !== undefined ? p.fillNetRR.toFixed(3) : "",
      d.setupGrade ?? "",
      d.convictionScore ?? "",
      d.deskRecommendation ?? "",
      d.decision,
      d.decisionNote ?? "",
      fmtUtc(d.decidedAt),
      d.outcome,
      d.realizedR ?? "",
      p?.simStatus ?? "",
      p?.exitReason ?? "",
      p?.netR !== null && p?.netR !== undefined ? p.netR.toFixed(4) : "",
      p ? p.mfeR.toFixed(3) : "",
      p ? p.maeR.toFixed(3) : "",
      p ? p.barsHeld : "",
      p?.overlapSkipped ? "true" : "false",
      p?.adverseGap ?? "",
      p?.gappedThroughStop ? "true" : "false",
      p?.note ?? "",
      pc?.trendStack ?? "",
      pc ? (pc.adrUsedPct * 100).toFixed(1) : "",
      pc ? pc.ema20DistAtr.toFixed(3) : "",
      pc ? (pc.dealingRangePos * 100).toFixed(1) : "",
      pc ? pc.triggerBarRangeAtr.toFixed(3) : "",
      pc?.mentalState ?? "",
      pc ? pc.dailyPnlRAtEntry.toFixed(2) : "",
      pc ? pc.guardrailChecksPassed.join(" | ") : "",
      (d.gradeReasons ?? []).join(" | "),
      d.notes.join(" | "),
      d.fairValueBasis ?? "",
      d.fairValueSigma !== undefined ? d.fairValueSigma.toFixed(3) : "",
      d.fairValueBand ?? "",
      d.dealingRangeBucket ?? "",
      d.executionRegime ?? "",
      d.tp1Price !== undefined ? d.tp1Price.toFixed(4) : "",
      p?.tp1Hit ? "true" : "false",
      p?.crossedDataGap ? "true" : "false",
      d.rsiDivergence ?? "",
      d.deskStatus ?? d.decision,
      d.visibleOnChart === undefined ? "true" : String(d.visibleOnChart),
      d.alertSuppressed ? "true" : "false",
      d.visibilityReason ?? "VISIBLE_EXECUTABLE",
      d.softMagnetWallR !== undefined ? d.softMagnetWallR.toFixed(3) : "",
      d.opposingWallDistNetR !== null && d.opposingWallDistNetR !== undefined
        ? d.opposingWallDistNetR.toFixed(3)
        : "",
      p?.crossedOutage ? "true" : "false",
    ];
    rows.push(vals.map(csvCell).join(","));
  });

  return rows.join("\n") + "\n";
}
