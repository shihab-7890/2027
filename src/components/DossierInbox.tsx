"use client";

import { useState } from "react";
import {
  classifyAmdPhase,
  classifyDealingRangeZone,
  classifyPathClearance,
} from "@/core/trade-thesis";
import { TF_MS, type HumanDecision, type TradeDossier, type TradeOutcome } from "@/core/types";
import {
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Compass,
  Loader2,
  ShieldAlert,
  Trash2,
  XCircle,
} from "lucide-react";

import type { InboxScope } from "@/lib/desk-run-utils";
import type { ChartSignalOutcome } from "./PriceChart";

interface DossierInboxProps {
  dossiers: TradeDossier[];
  signalOutcomes?: Record<string, ChartSignalOutcome>;
  runSignalIds?: Set<string> | null;
  hasActiveRun?: boolean;
  runSignalCount?: number;
  allHistoryCount?: number;
  runLabel?: string;
  inboxScope?: InboxScope;
  onScopeChange?: (scope: InboxScope) => void;
  showFiltered?: boolean;
  filteredOutCount?: number;
  selectedId: string | null;
  loading?: boolean;
  loadingText?: string;
  triaging?: boolean;
  cleaningOld?: boolean;
  onAutoTriage?: () => Promise<void>;
  onCleanOldProfile?: () => Promise<void>;
  onSelect: (d: TradeDossier) => void;
  onOpenThesis?: (d: TradeDossier) => void;
  onDecision: (id: string, decision: HumanDecision, note?: string) => Promise<void>;
  onOutcome: (id: string, outcome: TradeOutcome, realizedR: number) => Promise<void>;
}

type FilterTab = "ALL" | "PENDING" | "APPROVED" | "VETOED";

export function DossierInbox({
  dossiers,
  signalOutcomes,
  runSignalIds,
  hasActiveRun = false,
  runSignalCount,
  allHistoryCount,
  runLabel,
  inboxScope = "CURRENT_RUN",
  onScopeChange,
  showFiltered = false,
  filteredOutCount = 0,
  selectedId,
  loading = false,
  loadingText,
  triaging = false,
  cleaningOld = false,
  onAutoTriage,
  onCleanOldProfile,
  onSelect,
  onOpenThesis,
  onDecision,
  onOutcome,
}: DossierInboxProps) {
  const [filter, setFilter] = useState<FilterTab>("ALL");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expandedPsych, setExpandedPsych] = useState<Record<string, boolean>>({});
  const [expandedContext, setExpandedContext] = useState<Record<string, boolean>>({});

  const pendingCount = dossiers.filter(
    (d) =>
      d.deskStatus !== "OVERLAP_INFO" &&
      !d.alertSuppressed &&
      d.visibleOnChart !== false &&
      d.decision === "PENDING"
  ).length;
  const visible =
    filter === "ALL" ? dossiers : dossiers.filter((d) => d.decision === filter);

  async function runAction(id: string, fn: () => Promise<void>) {
    if (busyId) return;
    setBusyId(id);
    try {
      await fn();
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-3">
      {/* Run Scope Switcher (Active Fetch vs All Saved SQLite History) */}
      {hasActiveRun && onScopeChange && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <button
            type="button"
            onClick={() => onScopeChange("CURRENT_RUN")}
            className={`rounded-md border px-2.5 py-1 font-mono transition ${
              inboxScope === "CURRENT_RUN"
                ? "border-emerald-500/50 bg-emerald-500/20 font-semibold text-emerald-200"
                : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
            }`}
          >
            {runLabel ?? "Latest Run"} ({runSignalCount ?? dossiers.length})
          </button>
          <button
            type="button"
            onClick={() => onScopeChange("ALL_HISTORY")}
            className={`rounded-md border px-2.5 py-1 font-mono transition ${
              inboxScope === "ALL_HISTORY"
                ? "border-sky-500/50 bg-sky-500/20 font-semibold text-sky-200"
                : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
            }`}
          >
            All Saved ({allHistoryCount ?? dossiers.length})
          </button>
          {onCleanOldProfile &&
            (allHistoryCount ?? 0) > (runSignalCount ?? dossiers.length) && (
              <button
                type="button"
                disabled={cleaningOld}
                onClick={() => void onCleanOldProfile()}
                className="ml-auto flex items-center gap-1 rounded-md border border-rose-500/40 bg-rose-500/10 px-2 py-1 font-mono text-[10px] font-semibold text-rose-300 transition hover:bg-rose-500/20 disabled:opacity-50"
                title="Remove older saved records for this pair/mode outside the current run"
              >
                {cleaningOld ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Trash2 className="h-3 w-3" />
                )}
                Clean Old ({(allHistoryCount ?? 0) - (runSignalCount ?? dossiers.length)})
              </button>
            )}
        </div>
      )}

      {/* Summary Header & Filter Pills */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
        <span>
          Showing <strong className="text-zinc-200">{visible.length}</strong> of{" "}
          <strong className="text-zinc-200">{dossiers.length}</strong>{" "}
          {hasActiveRun && inboxScope === "CURRENT_RUN" ? "run signals" : "persisted signals"}
          {!showFiltered && filteredOutCount > 0 ? ` (${filteredOutCount} filtered)` : ""}
        </span>
        <div className="flex items-center gap-1.5">
          {runSignalIds && (
            <span className="rounded bg-emerald-500/10 px-2 py-0.5 font-mono text-emerald-400">
              {runSignalIds.size} in latest fetch
            </span>
          )}
          {pendingCount > 0 && onAutoTriage && (
            <button
              type="button"
              disabled={triaging}
              onClick={() => void onAutoTriage()}
              className="flex items-center gap-1 rounded border border-cyan-500/40 bg-cyan-500/15 px-2 py-0.5 font-medium text-cyan-200 transition hover:bg-cyan-500/25 disabled:opacity-50"
            >
              {triaging && <Loader2 className="h-3 w-3 animate-spin" />}
              Auto-Triage Pending ({pendingCount})
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {(["ALL", "PENDING", "APPROVED", "VETOED"] as FilterTab[]).map((tab) => {
          const count =
            tab === "ALL"
              ? dossiers.length
              : dossiers.filter((d) => d.decision === tab).length;
          return (
            <button
              key={tab}
              type="button"
              onClick={() => setFilter(tab)}
              className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                filter === tab
                  ? "bg-zinc-200 text-zinc-950"
                  : "bg-zinc-900 text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {tab} ({count})
            </button>
          );
        })}
      </div>

      {loading && (
        <div className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-200">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-400" />
          <span>{loadingText ?? "Updating Signal List…"}</span>
        </div>
      )}

      {loading && dossiers.length === 0 ? (
        <div className="space-y-3">
          {[0, 1].map((idx) => (
            <div
              key={idx}
              className="h-36 rounded-xl border border-zinc-800 bg-zinc-950/60"
            />
          ))}
        </div>
      ) : visible.length === 0 ? (
        <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-950/70 p-6 text-center text-sm text-zinc-500">
          {dossiers.length === 0 ? (
            hasActiveRun && inboxScope === "CURRENT_RUN" ? (
              <>
                <p>
                  0 signals emitted in this {runLabel ?? "active"} window.
                </p>
                {(allHistoryCount ?? 0) > 0 && onScopeChange && (
                  <button
                    type="button"
                    onClick={() => onScopeChange("ALL_HISTORY")}
                    className="rounded-md border border-sky-500/40 bg-sky-500/15 px-3 py-1 text-xs font-medium text-sky-200 transition hover:bg-sky-500/25"
                  >
                    View {allHistoryCount} Prior Saved Signal{allHistoryCount === 1 ? "" : "s"}
                  </button>
                )}
              </>
            ) : (
              <p>No A+ signals yet. Click Fetch &amp; Analyze to scan candles through Layers 1–3.</p>
            )
          ) : (
            <p>{`No ${filter.toLowerCase()} signals.`}</p>
          )}
        </div>
      ) : (
        <div className="max-h-[680px] space-y-3 overflow-y-auto pr-1">
          {visible.map((d) => {
            const isSelected = selectedId === d.id;
            const isLong = d.direction === "LONG";
            const isBusy = busyId === d.id;
            const inLatestRun = runSignalIds?.has(d.id) ?? false;

            return (
              <div
                key={d.id}
                onClick={() => onSelect(d)}
                className={`cursor-pointer rounded-xl border p-4 transition ${
                  isSelected
                    ? "border-emerald-500/70 bg-zinc-900/95 ring-1 ring-emerald-500/20"
                    : "border-zinc-800/90 bg-zinc-950/75 hover:border-zinc-700"
                }`}
              >
                {/* Header Badges */}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`rounded px-2 py-0.5 text-xs font-semibold ${
                        isLong
                          ? "bg-emerald-500/15 text-emerald-400"
                          : "bg-rose-500/15 text-rose-400"
                      }`}
                    >
                      {d.direction}
                    </span>
                    <span className="font-mono text-sm font-semibold text-zinc-100">
                      {d.instrument}
                    </span>
                    <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">
                      {d.mode}
                    </span>
                    {d.setupGrade && (
                      <span
                        title={d.gradeReasons?.join(" • ")}
                        className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                          d.setupGrade === "A+"
                            ? "border border-emerald-500/40 bg-emerald-500/20 text-emerald-300"
                            : d.setupGrade === "A"
                            ? "border border-sky-500/40 bg-sky-500/20 text-sky-300"
                            : d.setupGrade === "B"
                            ? "border border-amber-500/35 bg-amber-500/15 text-amber-300"
                            : "border border-rose-500/35 bg-rose-500/15 text-rose-300"
                        }`}
                      >
                        {d.setupGrade}
                        {d.convictionScore !== undefined ? ` ${d.convictionScore}` : ""}
                      </span>
                    )}
                    {(d.playbookId || d.setupArchetype) &&
                      (() => {
                        const tag = d.playbookId ?? d.setupArchetype!;
                        const cfg =
                          tag === "TREND_VALUE_PULLBACK"
                            ? {
                                label: "P1 PULLBACK",
                                cls: "border-cyan-500/35 bg-cyan-500/10 text-cyan-300",
                              }
                            : tag === "SESSION_BOS_CONTINUATION"
                            ? {
                                label: "P2 BOS",
                                cls: "border-amber-500/35 bg-amber-500/10 text-amber-300",
                              }
                            : tag === "RANGE_SWEEP_REVERSION"
                            ? {
                                label: "P3 RANGE",
                                cls: "border-violet-500/35 bg-violet-500/10 text-violet-300",
                              }
                            : tag === "M1_TREND_MICRO_PULLBACK"
                            ? {
                                label: "M1 PULLBACK",
                                cls: "border-emerald-500/35 bg-emerald-500/10 text-emerald-300",
                              }
                            : tag === "M1_RANGE_SWEEP_RECLAIM"
                            ? {
                                label: "M1 RANGE",
                                cls: "border-fuchsia-500/35 bg-fuchsia-500/10 text-fuchsia-300",
                              }
                            : tag === "VALUE_SWEEP_RECLAIM"
                            ? {
                                label: "SWEEP RECLAIM",
                                cls: "border-cyan-500/35 bg-cyan-500/10 text-cyan-300",
                              }
                            : tag === "FVG_TREND_CONTINUATION"
                            ? {
                                label: "FVG CONT",
                                cls: "border-violet-500/35 bg-violet-500/10 text-violet-300",
                              }
                            : {
                                label: "EXT SWEEP",
                                cls: "border-zinc-700 bg-zinc-900 text-zinc-400",
                              };
                        return (
                          <span
                            className={`rounded border px-1.5 py-0.5 font-mono text-[9px] font-semibold ${cfg.cls}`}
                          >
                            {cfg.label}
                          </span>
                        );
                      })()}
                    {d.softMagnetWarning && (
                      <span
                        title={d.softMagnetWarning}
                        className="rounded border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-amber-300"
                      >
                        SOFT MAGNET
                      </span>
                    )}
                    {inLatestRun && (
                      <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-300">
                        NEW RUN
                      </span>
                    )}
                  </div>

                  {(() => {
                    const isOverlap = d.deskStatus === "OVERLAP_INFO";
                    const isSuppressed =
                      !isOverlap && (d.alertSuppressed === true || d.visibleOnChart === false);
                    const isAuto = (d.decisionNote ?? "").startsWith("Auto-");
                    const label = isOverlap
                      ? "OVERLAP_INFO"
                      : isSuppressed
                        ? (d.visibilityReason ?? "HIDDEN_BURST").replace(/^HIDDEN_/, "HIDDEN: ")
                        : d.decision === "APPROVED"
                          ? isAuto
                            ? "AUTO-APPROVED"
                            : "MANUAL"
                          : d.decision === "VETOED"
                            ? isAuto
                              ? "AUTO-VETOED"
                              : "MANUAL"
                            : "PENDING";
                    return (
                      <span
                        title={d.visibilityReason ?? d.deskStatus ?? d.decision}
                        className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                          isOverlap || isSuppressed
                            ? "bg-zinc-800 text-amber-300/90"
                            : d.decision === "APPROVED"
                              ? isAuto
                                ? "bg-emerald-500/20 text-emerald-300"
                                : "bg-sky-500/20 text-sky-300"
                              : d.decision === "VETOED"
                                ? isAuto
                                  ? "bg-zinc-800 text-zinc-400"
                                  : "bg-rose-500/15 text-rose-300"
                                : "bg-amber-500/20 text-amber-300"
                        }`}
                      >
                        {label}
                      </span>
                    );
                  })()}
                </div>

                {/* Price Grid */}
                <div className="mt-2.5 grid grid-cols-3 gap-2 rounded-lg bg-zinc-900/70 p-2.5 font-mono text-xs">
                  <div>
                    <div className="flex items-center gap-1 text-[10px] text-zinc-500">
                      <span>ENTRY</span>
                      <span
                        title={
                          (d.entryType ?? "MARKET") === "LIMIT"
                            ? "Passive LIMIT entry"
                            : "MARKET next-open"
                        }
                        className={`rounded px-1 py-px text-[8px] font-semibold ${
                          (d.entryType ?? "MARKET") === "LIMIT"
                            ? "border border-sky-500/35 bg-sky-500/15 text-sky-300"
                            : "bg-zinc-800 text-zinc-400"
                        }`}
                      >
                        {(d.entryType ?? "MARKET") === "LIMIT" ? "LIMIT" : "MKT"}
                      </span>
                    </div>
                    <div className="mt-0.5 text-zinc-100">{d.intendedEntry.toFixed(2)}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-rose-400/80">STOP LOSS</div>
                    <div className="mt-0.5 text-rose-300">{d.stopLoss.toFixed(2)}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-emerald-400/80">TAKE PROFIT</div>
                    <div className="mt-0.5 text-emerald-300">{d.takeProfit.toFixed(2)}</div>
                  </div>
                </div>

                {/* Swept Magnet & Target / Cost Context */}
                <div className="mt-2.5 space-y-1 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-zinc-400">
                    <span>
                      Swept: <strong className="text-zinc-200">{d.magnetSwept}</strong>
                    </span>
                    <span className="font-mono font-semibold text-emerald-400 tabular-nums">
                      Net 1:{d.netRR.toFixed(2)}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
                    <span>Target: {d.targetLabel}</span>
                    <span className="font-mono tabular-nums">
                      Gross 1:{d.grossRR.toFixed(2)} • Spr {d.liveSpread.toFixed(2)} / Cost{" "}
                      {d.estimatedRoundTripCost.toFixed(2)}
                    </span>
                  </div>
                  {d.phase3Decision && (
                    <div className="mt-1.5 rounded border border-cyan-500/20 bg-cyan-500/5 px-2 py-1.5 text-[10px] leading-relaxed text-zinc-300">
                      <div className="flex flex-wrap items-center justify-between gap-1 font-mono text-[9px] text-cyan-300">
                        <span>{d.phase3Decision.marketBehaviour}</span>
                        <span>
                          {d.phase3Decision.liquidityState} • {d.phase3Decision.rejectionQuality}
                        </span>
                      </div>
                      <div className="mt-0.5 text-zinc-400">
                        Entry: {d.phase3Decision.entryConfirmation} • Stop:{" "}
                        {d.phase3Decision.structuralInvalidation} • Wall:{" "}
                        {d.phase3Decision.opposingWallDistNetR !== null
                          ? `${d.phase3Decision.opposingWallDistNetR.toFixed(2)}R`
                          : "Clear"}{" "}
                        • Re-entry: {d.phase3Decision.reentryClassification}
                      </div>
                    </div>
                  )}
                  {d.phase4Explanation && (
                    <div className="mt-1.5 rounded border border-indigo-500/20 bg-indigo-500/5 px-2 py-1.5 text-[10px] leading-relaxed text-zinc-300">
                      <div className="flex flex-wrap items-center justify-between gap-1 font-mono text-[9px] text-indigo-300">
                        <span>
                          {d.phase4Explanation.playbook}
                          {d.phase4Explanation.executionMode
                            ? ` • ${d.phase4Explanation.executionMode}`
                            : ""}
                        </span>
                        <span>{d.phase4Explanation.approvalStatus}</span>
                      </div>
                      <div className="mt-0.5 text-zinc-400">
                        {d.phase4Explanation.structuralContext} •{" "}
                        {d.phase4Explanation.keyLevelLabel} @{" "}
                        {d.phase4Explanation.keyLevelPrice.toFixed(2)} • Cost $
                        {d.phase4Explanation.estimatedCostUsd.toFixed(2)}
                        {d.phase4Explanation.fundingModeledBps8h
                          ? ` • Fund ${d.phase4Explanation.fundingModeledBps8h.toFixed(2)}bps/8h`
                          : ""}
                      </div>
                      <div className="mt-0.5 text-zinc-500">
                        {d.phase4Explanation.breakoutOrMomentumEvidence}
                        {d.phase4Explanation.retestEvidence
                          ? ` • ${d.phase4Explanation.retestEvidence}`
                          : ""}
                        {d.phase4Explanation.invalidationReason
                          ? ` • ${d.phase4Explanation.invalidationReason}`
                          : ""}
                      </div>
                    </div>
                  )}
                  {d.phase5Calibration && (
                    <div className="mt-1.5 rounded border border-cyan-500/25 bg-cyan-500/5 px-2 py-1 text-[10px] font-mono text-zinc-300">
                      <div className="flex flex-wrap items-center justify-between gap-1 text-[9px] text-cyan-300">
                        <span>
                          P5 Prob:{" "}
                          {d.phase5Calibration.reliability === "RELIABLE" &&
                          d.phase5Calibration.calibratedProbability !== null
                            ? `${(d.phase5Calibration.calibratedProbability * 100).toFixed(1)}%`
                            : "INSUFFICIENT_HISTORY"}
                        </span>
                        <span>
                          EV:{" "}
                          {d.phase5Calibration.expectedNetValueR !== null
                            ? `${d.phase5Calibration.expectedNetValueR >= 0 ? "+" : ""}${d.phase5Calibration.expectedNetValueR.toFixed(3)}R`
                            : "N/A"}{" "}
                          • n={d.phase5Calibration.sampleSize}
                        </span>
                      </div>
                    </div>
                  )}
                </div>

                {/* Compact 1-Line Institutional Thesis Cue */}
                {(() => {
                  const amd = classifyAmdPhase(d.triggerCandleTime, d.session);
                  const wallR =
                    d.opposingWallDistR !== undefined && d.opposingWallDistR !== null
                      ? d.opposingWallDistR
                      : d.softMagnetWallR ?? null;
                  const pathStatus = classifyPathClearance(wallR);
                  const drRaw = d.psychologyContext?.dealingRangePos ?? d.dealingRangePos ?? null;
                  const drZone = classifyDealingRangeZone(drRaw);
                  const pathColor =
                    pathStatus === "BLOCKED"
                      ? "text-rose-400"
                      : pathStatus === "CAUTION"
                        ? "text-amber-300"
                        : "text-emerald-400";
                  return (
                    <div className="mt-2 flex items-center justify-between gap-2 border-t border-zinc-800/70 pt-2 font-mono text-[10px] text-zinc-400 tabular-nums">
                      <span className="truncate">
                        {amd.shortLabel}
                        <span className="mx-1 text-zinc-600">·</span>
                        <span className={pathColor}>
                          {pathStatus}
                          {wallR !== null ? ` ${wallR.toFixed(2)}R` : ""}
                        </span>
                        {drRaw !== null && (
                          <>
                            <span className="mx-1 text-zinc-600">·</span>
                            <span>
                              {drZone.slice(0, 4)} {(drRaw * 100).toFixed(0)}%
                            </span>
                          </>
                        )}
                      </span>
                      {onOpenThesis && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenThesis(d);
                          }}
                          className="shrink-0 rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 font-sans text-[10px] font-medium text-zinc-200 transition hover:border-emerald-500/50 hover:text-emerald-200"
                        >
                          Thesis
                        </button>
                      )}
                    </div>
                  );
                })()}

                {/* Session / Bias / ATR / Exact UTC Timestamp & Limit Expiry */}
                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1 text-[11px] text-zinc-500">
                  <span>
                    {d.session} • {d.htfBias} • ATR {d.atrRatio.toFixed(2)}x
                  </span>
                  <span className="font-mono">
                    {new Date(d.triggerCandleTime).toISOString().slice(0, 16).replace("T", " ")}Z
                  </span>
                </div>
                {(d.entryType ?? "MARKET") === "LIMIT" && (
                  <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-sky-300/90">
                    <span>Limit Expiry ({d.limitExpiryMinutes ?? 45}m window)</span>
                    <span>
                      {new Date(
                        d.triggerCandleTime +
                          TF_MS[d.triggerTimeframe] +
                          (d.limitExpiryMinutes ?? 45) * 60_000
                      )
                        .toISOString()
                        .slice(0, 16)
                        .replace("T", " ")}
                      Z
                    </span>
                  </div>
                )}

                {/* Setup Notes */}
                {d.notes.length > 0 && (
                  <ul className="mt-2 space-y-0.5 text-[11px] text-zinc-400">
                    {d.notes.map((n, idx) => (
                      <li key={idx} className="flex items-start gap-1.5">
                        <ShieldAlert className="mt-0.5 h-3 w-3 shrink-0 text-zinc-500" />
                        <span>{n}</span>
                      </li>
                    ))}
                  </ul>
                )}

                {d.psychologyContext && (
                  <div className="mt-2 rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-2.5 py-1.5 text-[11px]">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setExpandedPsych((prev) => ({ ...prev, [d.id]: !prev[d.id] }));
                      }}
                      className="flex w-full items-center justify-between gap-2 text-left text-zinc-300 hover:text-zinc-100"
                    >
                      <span className="flex items-center gap-1.5 font-mono text-[10px]">
                        <Brain className="h-3 w-3 text-cyan-400" />
                        <span>
                          {d.psychologyContext.trendStack} • ADR{" "}
                          {(d.psychologyContext.adrUsedPct * 100).toFixed(0)}% • EMA{" "}
                          {d.psychologyContext.ema20DistAtr.toFixed(2)}ATR
                        </span>
                      </span>
                      {expandedPsych[d.id] ? (
                        <ChevronUp className="h-3.5 w-3.5 text-zinc-500" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5 text-zinc-500" />
                      )}
                    </button>
                    {expandedPsych[d.id] && (
                      <div className="mt-1.5 space-y-1 border-t border-zinc-800 pt-1.5 font-mono text-[10px] text-zinc-400">
                        <div>
                          Mental: <strong className="text-zinc-200">{d.psychologyContext.mentalState}</strong>{" "}
                          • Trades/Day {d.psychologyContext.tradesTodayAtEntry} • Day PnL{" "}
                          {d.psychologyContext.dailyPnlRAtEntry >= 0 ? "+" : ""}
                          {d.psychologyContext.dailyPnlRAtEntry.toFixed(2)}R
                        </div>
                        <div>
                          Dealing Range {(d.psychologyContext.dealingRangePos * 100).toFixed(0)}% • Bar{" "}
                          {d.psychologyContext.triggerBarRangeAtr.toFixed(2)} ATR • Streak{" "}
                          {d.psychologyContext.consecutiveLossesAtEntry}L
                        </div>
                        {d.psychologyContext.guardrailChecksPassed.length > 0 && (
                          <div className="text-emerald-300/80">
                            Checks: {d.psychologyContext.guardrailChecksPassed.join(", ")}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {d.marketContext && (
                  <div className="mt-2 rounded-lg border border-sky-500/25 bg-sky-950/15 px-2.5 py-1.5 text-[11px]">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setExpandedContext((prev) => ({ ...prev, [d.id]: !prev[d.id] }));
                      }}
                      className="flex w-full items-center justify-between gap-2 text-left text-sky-200 hover:text-sky-100"
                    >
                      <span className="flex min-w-0 items-center gap-1.5 font-mono text-[10px]">
                        <Compass className="h-3 w-3 shrink-0 text-sky-400" />
                        <span className="truncate">
                          Market Context (Exp) • 4H {d.marketContext.htfStructure.direction} / 1H{" "}
                          {d.marketContext.h1Structure.direction} •{" "}
                          {d.marketContext.entryLocation.replace(/_/g, " ")}
                          {d.marketContext.warnings.length > 0
                            ? ` • ${d.marketContext.warnings.length} warn`
                            : ""}
                        </span>
                      </span>
                      {expandedContext[d.id] ? (
                        <ChevronUp className="h-3.5 w-3.5 shrink-0 text-sky-400/70" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-sky-400/70" />
                      )}
                    </button>
                    {expandedContext[d.id] && (
                      <div className="mt-1.5 space-y-1 border-t border-sky-500/20 pt-1.5 text-[10px] text-zinc-300">
                        <div className="text-[9px] uppercase tracking-wider text-sky-400/90">
                          Experimental Shadow Analysis — Informational Only (Does Not Filter Trades)
                        </div>
                        <p className="leading-relaxed text-zinc-300">
                          {d.marketContext.explanation}
                        </p>
                        <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 font-mono text-[10px] text-zinc-400">
                          <span>15M: {d.marketContext.marketCondition.replace(/_/g, " ")}</span>
                          <span>5M: {d.marketContext.m5Reaction.reactionStrength.replace(/_/g, " ")}</span>
                          <span>Liquidity: {d.marketContext.liquidityStatus.replace(/_/g, " ")}</span>
                          <span>Cost/Risk: {(d.marketContext.costToRiskRatio * 100).toFixed(1)}%</span>
                          <span>
                            Support: {d.marketContext.nearestSupport ? `${d.marketContext.nearestSupport.kind} ${d.marketContext.nearestSupport.price.toFixed(2)}` : "—"}
                          </span>
                          <span>
                            Resist: {d.marketContext.nearestResistance ? `${d.marketContext.nearestResistance.kind} ${d.marketContext.nearestResistance.price.toFixed(2)}` : "—"}
                          </span>
                          <span>
                            Invalidation: {d.marketContext.structuralInvalidation !== null ? d.marketContext.structuralInvalidation.toFixed(2) : "—"}
                          </span>
                          <span>
                            Opposing Room: {d.marketContext.availableTradingSpaceR !== null ? `${d.marketContext.availableTradingSpaceR.toFixed(2)}R` : "—"}
                          </span>
                          {d.marketContext.correctedSpaceStatus && (
                            <span className="col-span-2 text-sky-300/90">
                              Corrected Target Space:{" "}
                              {d.marketContext.correctedSpaceStatus === "MAPPED" &&
                              typeof d.marketContext.correctedAvailableSpaceR === "number"
                                ? `${d.marketContext.correctedAvailableSpaceR.toFixed(2)}R (${d.marketContext.correctedNearestTarget?.kind ?? "LEVEL"} ${d.marketContext.correctedNearestTarget?.price.toFixed(2) ?? ""})`
                                : "UNMAPPED"}
                            </span>
                          )}
                        </div>
                        {d.marketContext.warnings.length > 0 && (
                          <div className="font-mono text-[10px] text-amber-300/90">
                            Warnings: {d.marketContext.warnings.map((w) => w.replace(/_/g, " ")).join(" • ")}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {d.v7Metadata && (
                  <div className="mt-2 rounded-lg border border-violet-500/30 bg-violet-950/20 px-2.5 py-1.5 text-[10px] text-zinc-300">
                    <div className="flex items-center justify-between gap-2 font-mono text-[10px] text-violet-300">
                      <span>
                        V7 {d.v7Metadata.setupId}: {d.v7Metadata.setupName} • {d.v7Metadata.direction}
                      </span>
                      <span className="rounded bg-violet-500/20 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-violet-200">
                        {d.v7Metadata.experimentalStatus}
                      </span>
                    </div>
                    <div className="mt-1 space-y-0.5 leading-relaxed text-zinc-300">
                      <div>
                        <span className="text-zinc-500">Level:</span>{" "}
                        <span className="font-mono">
                          {d.v7Metadata.structuralLevelKind} {d.v7Metadata.structuralLevelPrice.toFixed(2)} ({d.v7Metadata.structuralLevelLifecycle}, {d.v7Metadata.priorIndependentTests} prior tests)
                        </span>
                      </div>
                      <div>
                        <span className="text-zinc-500">Entry:</span> {d.v7Metadata.entryReason}
                      </div>
                      <div>
                        <span className="text-zinc-500">Confirm:</span> {d.v7Metadata.confirmationReason}
                      </div>
                      <div className="flex flex-wrap gap-x-3 font-mono text-zinc-400">
                        <span>Invalidation: {d.v7Metadata.invalidationPrice.toFixed(2)}</span>
                        <span>
                          Corrected Space:{" "}
                          {d.v7Metadata.correctedSpaceStatus === "MAPPED" &&
                          d.v7Metadata.correctedAvailableSpaceR !== null
                            ? `${d.v7Metadata.correctedAvailableSpaceR.toFixed(2)}R (${d.v7Metadata.correctedNearestTargetKind ?? "LVL"})`
                            : "UNMAPPED"}
                        </span>
                        <span>
                          4H: {d.v7Metadata.h4Alignment} / 1H: {d.v7Metadata.h1Direction} / 15M: {d.v7Metadata.m15Condition.replace(/_/g, " ")}
                        </span>
                      </div>
                    </div>
                  </div>
                )}

                {d.decisionNote && (
                  <div className="mt-1.5 text-[11px] italic text-zinc-500">
                    Note: {d.decisionNote}
                  </div>
                )}

                {/* Layer 4 Human Veto & 1-Click Override Actions */}
                {d.deskStatus !== "OVERLAP_INFO" && d.decision === "PENDING" && (
                  <div className="mt-3 flex gap-2">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={(e) => {
                        e.stopPropagation();
                        void runAction(d.id, () =>
                          onDecision(d.id, "APPROVED", "Manual Approve")
                        );
                      }}
                      className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      {isBusy ? "Saving..." : "Approve"}
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={(e) => {
                        e.stopPropagation();
                        void runAction(d.id, () =>
                          onDecision(d.id, "VETOED", "Manual Veto")
                        );
                      }}
                      className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
                    >
                      <XCircle className="h-3.5 w-3.5" />
                      Veto
                    </button>
                  </div>
                )}

                {d.decision === "APPROVED" && d.outcome === "OPEN" && (
                  <div className="mt-2 flex justify-end">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={(e) => {
                        e.stopPropagation();
                        void runAction(d.id, () =>
                          onDecision(d.id, "VETOED", "Manual Override → Veto")
                        );
                      }}
                      className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[10px] font-medium text-zinc-300 transition hover:border-rose-500/50 hover:text-rose-200 disabled:opacity-50"
                    >
                      Override → Veto
                    </button>
                  </div>
                )}

                {d.decision === "VETOED" &&
                  (d.outcome === "OPEN" || d.outcome === "SKIPPED") && (
                    <div className="mt-2 flex justify-end">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={(e) => {
                          e.stopPropagation();
                          void runAction(d.id, () =>
                            onDecision(d.id, "APPROVED", "Manual Override → Approve")
                          );
                        }}
                        className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[10px] font-medium text-zinc-300 transition hover:border-emerald-500/50 hover:text-emerald-200 disabled:opacity-50"
                      >
                        Override → Approve
                      </button>
                    </div>
                  )}

                {/* Paper Outcome Logger for Approved Signals */}
                {d.decision === "APPROVED" && d.outcome === "OPEN" && (
                  <div className="mt-3 flex items-center gap-1.5">
                    <span className="mr-auto text-[11px] text-zinc-500">Log Outcome:</span>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={(e) => {
                        e.stopPropagation();
                        void runAction(d.id, () => onOutcome(d.id, "WIN", d.netRR));
                      }}
                      className="rounded bg-emerald-500/20 px-2 py-1 text-[11px] font-medium text-emerald-300 hover:bg-emerald-500/30 disabled:opacity-50"
                    >
                      +{d.netRR}R Win
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={(e) => {
                        e.stopPropagation();
                        void runAction(d.id, () => onOutcome(d.id, "BREAKEVEN", 0));
                      }}
                      className="rounded bg-zinc-800 px-2 py-1 text-[11px] font-medium text-zinc-300 hover:bg-zinc-700 disabled:opacity-50"
                    >
                      BE
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={(e) => {
                        e.stopPropagation();
                        void runAction(d.id, () => onOutcome(d.id, "LOSS", -1));
                      }}
                      className="rounded bg-rose-500/20 px-2 py-1 text-[11px] font-medium text-rose-300 hover:bg-rose-500/30 disabled:opacity-50"
                    >
                      -1R Loss
                    </button>
                  </div>
                )}

                {(() => {
                  if (d.outcome !== "OPEN" && d.outcome !== "SKIPPED") {
                    return (
                      <div className="mt-2.5 flex items-center justify-between border-t border-zinc-800 pt-2 text-xs">
                        <span className="text-zinc-500">Paper Result (Logged)</span>
                        <span
                          className={`font-mono font-semibold ${
                            (d.realizedR ?? 0) > 0
                              ? "text-emerald-400"
                              : (d.realizedR ?? 0) < 0
                              ? "text-rose-400"
                              : "text-zinc-400"
                          }`}
                        >
                          {d.outcome} ({(d.realizedR ?? 0) >= 0 ? "+" : ""}
                          {(d.realizedR ?? 0).toFixed(2)}R)
                        </span>
                      </div>
                    );
                  }
                  const sim = signalOutcomes?.[d.id];
                  if (!sim) return null;
                  const tone =
                    sim.simStatus === "WIN"
                      ? "text-emerald-400"
                      : sim.simStatus === "LOSS"
                      ? "text-rose-400"
                      : sim.simStatus === "BREAKEVEN"
                      ? "text-slate-300"
                      : sim.simStatus === "OPEN_AT_END"
                      ? "text-cyan-300"
                      : "text-zinc-500";
                  const exitTag =
                    sim.exitReason === "TP1_TP2"
                      ? " [TP1+TP2]"
                      : sim.exitReason === "TP1_BE"
                      ? " [TP1+BE]"
                      : sim.exitReason === "ROLLOVER_FLAT"
                      ? " [ROLLOVER]"
                      : sim.exitReason === "WEEKEND_FLAT"
                      ? " [WKND]"
                      : sim.exitReason === "TIME_STOP_WIN" ||
                          sim.exitReason === "TIME_STOP_LOSS" ||
                          sim.exitReason === "TIME_STOP_BE" ||
                          sim.exitReason === "TIME_STOP"
                      ? " [TIME]"
                      : sim.exitReason === "BREAKEVEN_STOP"
                      ? " [BE]"
                      : "";
                  const label =
                    sim.simStatus === "WIN" ||
                    sim.simStatus === "LOSS" ||
                    sim.simStatus === "BREAKEVEN"
                      ? `${sim.simStatus}${exitTag} (${(sim.netR ?? 0) >= 0 ? "+" : ""}${(sim.netR ?? 0).toFixed(2)}R)`
                      : sim.simStatus === "SKIPPED_WHILE_BUSY"
                      ? "BUSY (Overlap Skipped)"
                      : sim.simStatus === "OPEN_AT_END"
                      ? "OPEN AT END"
                      : "UNFILLED";
                  return (
                    <div className="mt-2.5 space-y-1 border-t border-zinc-800 pt-2 text-[11px]">
                      <div className="flex items-center justify-between">
                        <span className="text-zinc-500">Sim Physics Result</span>
                        <span className={`font-mono font-semibold ${tone}`}>{label}</span>
                      </div>
                      {sim.standaloneOutcome && (
                        <div className="flex items-center justify-between text-[10px] text-amber-200/80">
                          <span>Counterfactual (if executed)</span>
                          <span className="font-mono">
                            {sim.standaloneOutcome.simStatus}
                            {sim.standaloneOutcome.netR !== null
                              ? ` (${sim.standaloneOutcome.netR >= 0 ? "+" : ""}${sim.standaloneOutcome.netR.toFixed(2)}R)`
                              : ""}
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
