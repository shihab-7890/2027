"use client";

import { useState } from "react";
import type { HumanDecision, TradeDossier, TradeOutcome } from "@/core/types";
import { CheckCircle2, Loader2, ShieldAlert, XCircle } from "lucide-react";

interface DossierInboxProps {
  dossiers: TradeDossier[];
  runSignalIds?: Set<string> | null;
  selectedId: string | null;
  loading?: boolean;
  loadingText?: string;
  onSelect: (d: TradeDossier) => void;
  onDecision: (id: string, decision: HumanDecision) => Promise<void>;
  onOutcome: (id: string, outcome: TradeOutcome, realizedR: number) => Promise<void>;
}

type FilterTab = "ALL" | "PENDING" | "APPROVED" | "VETOED";

export function DossierInbox({
  dossiers,
  runSignalIds,
  selectedId,
  loading = false,
  loadingText,
  onSelect,
  onDecision,
  onOutcome,
}: DossierInboxProps) {
  const [filter, setFilter] = useState<FilterTab>("ALL");
  const [busyId, setBusyId] = useState<string | null>(null);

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
      {/* Summary Header & Filter Pills */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
        <span>
          Showing <strong className="text-zinc-200">{visible.length}</strong> of{" "}
          <strong className="text-zinc-200">{dossiers.length}</strong> persisted signals
        </span>
        {runSignalIds && (
          <span className="rounded bg-emerald-500/10 px-2 py-0.5 font-mono text-emerald-400">
            {runSignalIds.size} in latest fetch
          </span>
        )}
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
              className="h-36 animate-pulse rounded-xl border border-zinc-800 bg-zinc-950/60"
            />
          ))}
        </div>
      ) : visible.length === 0 ? (
        <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-6 text-center text-sm text-zinc-500">
          {dossiers.length === 0
            ? "No A+ signals yet. Click Fetch & Analyze to scan candles through Layers 1–3."
            : `No ${filter.toLowerCase()} signals.`}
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
                    {inLatestRun && (
                      <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-300">
                        NEW RUN
                      </span>
                    )}
                  </div>

                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                      d.decision === "APPROVED"
                        ? "bg-emerald-500/20 text-emerald-300"
                        : d.decision === "VETOED"
                        ? "bg-zinc-800 text-zinc-400"
                        : "bg-amber-500/20 text-amber-300"
                    }`}
                  >
                    {d.decision}
                  </span>
                </div>

                {/* Price Grid */}
                <div className="mt-2.5 grid grid-cols-3 gap-2 rounded-lg bg-zinc-900/70 p-2.5 font-mono text-xs">
                  <div>
                    <div className="text-[10px] text-zinc-500">ENTRY</div>
                    <div className="text-zinc-100">{d.intendedEntry.toFixed(2)}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-rose-400/80">STOP LOSS</div>
                    <div className="text-rose-300">{d.stopLoss.toFixed(2)}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-emerald-400/80">TAKE PROFIT</div>
                    <div className="text-emerald-300">{d.takeProfit.toFixed(2)}</div>
                  </div>
                </div>

                {/* Swept Magnet & Target / Cost Context */}
                <div className="mt-2.5 space-y-1 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-zinc-400">
                    <span>
                      Swept: <strong className="text-zinc-200">{d.magnetSwept}</strong>
                    </span>
                    <span className="font-mono font-semibold text-emerald-400">
                      Net 1:{d.netRR.toFixed(2)}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
                    <span>Target: {d.targetLabel}</span>
                    <span className="font-mono">
                      Gross 1:{d.grossRR.toFixed(2)} • Spr {d.liveSpread.toFixed(2)} / Cost{" "}
                      {d.estimatedRoundTripCost.toFixed(2)}
                    </span>
                  </div>
                </div>

                {/* Session / Bias / ATR / Exact UTC Timestamp */}
                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1 text-[11px] text-zinc-500">
                  <span>
                    {d.session} • {d.htfBias} • ATR {d.atrRatio.toFixed(2)}x
                  </span>
                  <span className="font-mono">
                    {new Date(d.triggerCandleTime).toISOString().slice(0, 16).replace("T", " ")}Z
                  </span>
                </div>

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

                {d.decisionNote && (
                  <div className="mt-1.5 text-[11px] italic text-zinc-500">
                    Note: {d.decisionNote}
                  </div>
                )}

                {/* Layer 4 Human Veto Actions */}
                {d.decision === "PENDING" && (
                  <div className="mt-3 flex gap-2">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={(e) => {
                        e.stopPropagation();
                        void runAction(d.id, () => onDecision(d.id, "APPROVED"));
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
                        void runAction(d.id, () => onDecision(d.id, "VETOED"));
                      }}
                      className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
                    >
                      <XCircle className="h-3.5 w-3.5" />
                      Veto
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

                {d.outcome !== "OPEN" && d.outcome !== "SKIPPED" && (
                  <div className="mt-2.5 flex items-center justify-between border-t border-zinc-800 pt-2 text-xs">
                    <span className="text-zinc-500">Paper Result</span>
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
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
