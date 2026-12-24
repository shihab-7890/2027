import type { RangeAnalysisStats } from "./range-analyzer";
import type {
  CandidateAuditRecord,
  CandidateTerminalStatus,
  DataQualityAudit,
  EngineSnapshot,
  Instrument,
  SignalPhysicsAudit,
  TradeDossier,
  TradingMode,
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
}

export interface DeepReportInput {
  instrument: Instrument;
  mode: TradingMode;
  sourceUsed: "FINAGE_REST" | "DEMO_SIMULATION";
  fetchedAt: number;
  durationMs: number;
  liveSpread: number | null;
  fetchReport: ReportFetchSummary;
  analysisStats: RangeAnalysisStats;
  dataQuality: DataQualityAudit;
  snapshot: EngineSnapshot;
  /** Signals already re-hydrated with latest SQLite Human Veto decisions/outcomes */
  signals: TradeDossier[];
  candidates: CandidateAuditRecord[];
  signalPhysics: SignalPhysicsAudit[];
  generatedAt?: number;
}

export interface CandidateFunnelRow {
  status: CandidateTerminalStatus;
  count: number;
  sharePct: number;
}

export interface DeepDiagnosticReport {
  schemaVersion: "1.0.0";
  generatedAtIso: string;
  meta: {
    instrument: Instrument;
    mode: TradingMode;
    sourceUsed: "FINAGE_REST" | "DEMO_SIMULATION";
    fetchedAtIso: string;
    durationMs: number;
    liveSpread: number | null;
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
  humanVetoSummary: {
    pending: number;
    approved: number;
    vetoed: number;
    settledWins: number;
    settledLosses: number;
    settledBreakeven: number;
  };
  portfolioSummary: {
    closedTrades: number;
    wins: number;
    losses: number;
    winRatePct: number;
    expectancyR: number;
    profitFactor: number;
    totalNetR: number;
    skippedWhileBusy: number;
    unfilled: number;
    openAtEnd: number;
  };
  bottlenecks: string[];
  signals: {
    dossier: TradeDossier;
    physics: SignalPhysicsAudit | null;
  }[];
  rejectedOrBlockedCandidates: CandidateAuditRecord[];
}

const ALL_STATUSES: CandidateTerminalStatus[] = [
  "CONFIRMED_SIGNAL",
  "INVALIDATED_SWEEP_EXTREME",
  "EXPIRED_NO_DISPLACEMENT",
  "REJECTED_STOP_TOO_TIGHT",
  "REJECTED_STOP_TOO_WIDE",
  "REJECTED_NO_OPPOSING_MAGNET",
  "REJECTED_NET_RR_TOO_LOW",
  "CANCELLED_NEWS_BLACKOUT",
  "BLOCKED_BY_LAYER1_REGIME",
];

function fmtUtc(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return "-";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19) + "Z";
}

function escapeCell(raw: string): string {
  return raw.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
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

  const humanVetoSummary = {
    pending: input.signals.filter((s) => s.decision === "PENDING").length,
    approved: input.signals.filter((s) => s.decision === "APPROVED").length,
    vetoed: input.signals.filter((s) => s.decision === "VETOED").length,
    settledWins: input.signals.filter((s) => s.outcome === "WIN").length,
    settledLosses: input.signals.filter((s) => s.outcome === "LOSS").length,
    settledBreakeven: input.signals.filter((s) => s.outcome === "BREAKEVEN").length,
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

  let wins = 0;
  let losses = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  let skippedWhileBusy = 0;
  let unfilled = 0;
  let openAtEnd = 0;

  for (const s of input.signals) {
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
      grossWinR += p.netR;
    } else if (p.simStatus === "LOSS" && p.netR !== null) {
      losses += 1;
      grossLossR += Math.abs(p.netR);
    }
  }
  const closedTrades = wins + losses;
  const totalNetR = grossWinR - grossLossR;
  const portfolioSummary = {
    closedTrades,
    wins,
    losses,
    winRatePct: closedTrades > 0 ? Number(((wins / closedTrades) * 100).toFixed(2)) : 0,
    expectancyR: closedTrades > 0 ? Number((totalNetR / closedTrades).toFixed(3)) : 0,
    profitFactor:
      grossLossR > 0 ? Number((grossWinR / grossLossR).toFixed(2)) : grossWinR > 0 ? 99 : 0,
    totalNetR: Number(totalNetR.toFixed(2)),
    skippedWhileBusy,
    unfilled,
    openAtEnd,
  };

  return {
    schemaVersion: "1.0.0",
    generatedAtIso: new Date(generatedAt).toISOString(),
    meta: {
      instrument: input.instrument,
      mode: input.mode,
      sourceUsed: input.sourceUsed,
      fetchedAtIso: new Date(input.fetchedAt).toISOString(),
      durationMs: input.durationMs,
      liveSpread: input.liveSpread,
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
    humanVetoSummary,
    portfolioSummary,
    bottlenecks,
    signals: input.signals.map((dossier) => ({
      dossier,
      physics: physicsById.get(dossier.id) ?? null,
    })),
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
    bottlenecks,
  } = report;

  const lines: string[] = [];
  lines.push(`# Finage Desk Deep Diagnostic Report — ${meta.instrument} (${meta.mode})`);
  lines.push("");
  lines.push(`- **Generated At:** ${report.generatedAtIso}`);
  lines.push(`- **Data Source:** \`${meta.sourceUsed}\` (fetched ${meta.fetchedAtIso}, runtime ${meta.durationMs} ms)`);
  lines.push(
    `- **Window:** Eval \`${meta.window.analysisStartIso}\` → \`${meta.window.analysisEndIso}\` (Warmup from \`${meta.window.warmupStartIso}\`)`
  );
  lines.push(
    `- **Historical Cost Basis:** Deterministic \`DEFAULT_COSTS[${meta.instrument}]\` (informational live spread: ${meta.liveSpread !== null ? meta.liveSpread.toFixed(4) : "N/A"})`
  );
  lines.push(
    `- **Chunks:** ${fetchReport.totalChunks} planned (${fetchReport.chunksFetchedFromApi} API / ${fetchReport.chunksReusedFromCache} Cache / ${fetchReport.failedChunks.length} Failed)`
  );
  lines.push(
    `- **Merged 1m Bars:** ${fetchReport.totalMerged1mBars.toLocaleString()} (${analysisStats.warmupBarsProcessed.toLocaleString()} warmup + ${analysisStats.evaluationBarsProcessed.toLocaleString()} eval)`
  );
  lines.push(
    `- **Signals Emitted:** ${report.signals.length} (${analysisStats.longSignals} LONG / ${analysisStats.shortSignals} SHORT) — Veto: ${humanVetoSummary.pending} Pending / ${humanVetoSummary.approved} Approved / ${humanVetoSummary.vetoed} Vetoed`
  );
  lines.push(
    `- **Single-Position Portfolio Sim:** ${portfolioSummary.closedTrades} closed (${portfolioSummary.wins}W/${portfolioSummary.losses}L, ${portfolioSummary.winRatePct.toFixed(1)}% WR, Net ${portfolioSummary.totalNetR.toFixed(2)}R, Exp ${portfolioSummary.expectancyR.toFixed(3)}R, PF ${portfolioSummary.profitFactor.toFixed(2)}) | ${portfolioSummary.skippedWhileBusy} overlap-skipped / ${portfolioSummary.unfilled} unfilled / ${portfolioSummary.openAtEnd} open`
  );
  lines.push("");

  lines.push("## 1. Automated Strategy-Improvement Bottlenecks");
  lines.push("");
  for (const b of bottlenecks) {
    lines.push(`- ${b}`);
  }
  lines.push("");

  lines.push("## 2. Layer 1 Regime Gate Breakdown");
  lines.push("");
  lines.push("| Metric | Count |");
  lines.push("| :--- | ---: |");
  lines.push(`| Active Regime Evaluations | ${analysisStats.activeRegimeEvaluations} |`);
  lines.push(`| Blocked by Session Clock | ${analysisStats.blockedBySession} |`);
  lines.push(`| Blocked by ATR Chop/Panic | ${analysisStats.blockedByAtr} |`);
  lines.push(`| Blocked by News Blackout (disabled) | ${analysisStats.blockedByNews} |`);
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
      "| Trigger UTC | Fill UTC | Dir | Entry | SL | TP | Net R:R | Swept Magnet | Target | Bias | Decision | Paper Outcome | Sim Status | MFE (R) | MAE (R) | Sim Net R | Held (1m) |"
    );
    lines.push(
      "| :--- | :--- | :--- | ---: | ---: | ---: | ---: | :--- | :--- | :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: |"
    );
    for (const { dossier: d, physics: p } of report.signals) {
      const outcomeStr =
        d.realizedR !== undefined ? `${d.outcome} (${d.realizedR}R)` : d.outcome;
      lines.push(
        `| ${fmtUtc(d.triggerCandleTime)} | ${fmtUtc(p?.fillTime)} | ${d.direction} | ${d.intendedEntry.toFixed(2)} | ${d.stopLoss.toFixed(2)} | ${d.takeProfit.toFixed(2)} | 1:${d.netRR.toFixed(2)} | ${escapeCell(d.magnetSwept)} | ${escapeCell(d.targetLabel)} | ${d.htfBias} | ${d.decision} | ${outcomeStr} | ${p?.simStatus ?? "-"} | ${p ? p.mfeR.toFixed(2) : "-"} | ${p ? p.maeR.toFixed(2) : "-"} | ${p?.netR !== null && p?.netR !== undefined ? p.netR.toFixed(2) : "-"} | ${p ? p.barsHeld : "-"} |`
      );
    }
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
