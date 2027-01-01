"use client";

import { Fragment, useMemo, useState } from "react";
import type { ChartSignalOutcome } from "./PriceChart";
import type { TradeDossier } from "@/core/types";

interface SignalHistoryViewProps {
  dossiers: TradeDossier[];
  signalOutcomes: Record<string, ChartSignalOutcome>;
  activeEngineLabel: string;
}

function fmtRate(wins: number, closed: number): string {
  if (closed <= 0) return "N/A";
  return `${((wins / closed) * 100).toFixed(1)}%`;
}

export function SignalHistoryView({
  dossiers,
  signalOutcomes,
  activeEngineLabel,
}: SignalHistoryViewProps) {
  const [expandedCtxId, setExpandedCtxId] = useState<string | null>(null);
  const rows = useMemo(() => {
    return [...dossiers].sort((a, b) => b.triggerCandleTime - a.triggerCandleTime);
  }, [dossiers]);

  const summary = useMemo(() => {
    let buyN = 0;
    let buyW = 0;
    let buyR = 0;
    let sellN = 0;
    let sellW = 0;
    let sellR = 0;
    const byMonth = new Map<string, { n: number; wins: number; netR: number }>();

    for (const d of rows) {
      const o = signalOutcomes[d.id];
      const closed = o && (o.simStatus === "WIN" || o.simStatus === "LOSS" || o.simStatus === "BREAKEVEN");
      if (!closed) continue;
      const netR = o.netR ?? 0;
      const isWin = o.simStatus === "WIN";
      if (d.direction === "LONG") {
        buyN += 1;
        if (isWin) buyW += 1;
        buyR += netR;
      } else {
        sellN += 1;
        if (isWin) sellW += 1;
        sellR += netR;
      }
      const mk = new Date(d.triggerCandleTime).toISOString().slice(0, 7);
      const cur = byMonth.get(mk) ?? { n: 0, wins: 0, netR: 0 };
      cur.n += 1;
      if (isWin) cur.wins += 1;
      cur.netR += netR;
      byMonth.set(mk, cur);
    }

    const totalClosed = buyN + sellN;
    const totalWins = buyW + sellW;
    const totalNetR = buyR + sellR;
    return {
      totalSignals: rows.length,
      totalClosed,
      totalWins,
      totalNetR,
      buyN,
      buyW,
      buyR,
      sellN,
      sellW,
      sellR,
      months: [...byMonth.entries()].sort((a, b) => b[0].localeCompare(a[0])),
    };
  }, [rows, signalOutcomes]);

  return (
    <section className="space-y-4">
      {/* Summary Strip: Overall, BUY vs SELL */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-3.5">
          <div className="text-[11px] text-zinc-500">Overall Accuracy</div>
          <div className="mt-1 font-mono text-lg font-bold text-zinc-100 tabular-nums">
            {fmtRate(summary.totalWins, summary.totalClosed)}
          </div>
          <div className="text-[11px] text-zinc-500">
            {summary.totalClosed} closed / {summary.totalSignals} stored
          </div>
        </div>
        <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-3.5">
          <div className="text-[11px] text-zinc-500">BUY Accuracy</div>
          <div className="mt-1 font-mono text-lg font-bold text-emerald-400 tabular-nums">
            {fmtRate(summary.buyW, summary.buyN)}
          </div>
          <div className="text-[11px] text-zinc-500 tabular-nums">
            {summary.buyN} trades • {summary.buyR >= 0 ? "+" : ""}
            {summary.buyR.toFixed(2)}R
          </div>
        </div>
        <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-3.5">
          <div className="text-[11px] text-zinc-500">SELL Accuracy</div>
          <div className="mt-1 font-mono text-lg font-bold text-rose-400 tabular-nums">
            {fmtRate(summary.sellW, summary.sellN)}
          </div>
          <div className="text-[11px] text-zinc-500 tabular-nums">
            {summary.sellN} trades • {summary.sellR >= 0 ? "+" : ""}
            {summary.sellR.toFixed(2)}R
          </div>
        </div>
        <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-3.5">
          <div className="text-[11px] text-zinc-500">Cumulative Net R</div>
          <div
            className={`mt-1 font-mono text-lg font-bold tabular-nums ${
              summary.totalNetR >= 0 ? "text-emerald-400" : "text-rose-400"
            }`}
          >
            {summary.totalClosed === 0
              ? "N/A"
              : `${summary.totalNetR >= 0 ? "+" : ""}${summary.totalNetR.toFixed(2)}R`}
          </div>
          <div className="truncate text-[11px] text-zinc-500">{activeEngineLabel}</div>
        </div>
      </div>

      {/* Monthly Performance Summary */}
      {summary.months.length > 0 && (
        <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-3.5">
          <div className="mb-2 text-xs font-semibold text-zinc-300">Monthly Performance</div>
          <div className="flex flex-wrap gap-2">
            {summary.months.map(([m, st]) => (
              <div
                key={m}
                className="rounded-lg border border-zinc-800 bg-zinc-900/70 px-2.5 py-1.5 font-mono text-[11px] tabular-nums"
              >
                <span className="text-zinc-400">{m}:</span>{" "}
                <span className="text-zinc-200">{fmtRate(st.wins, st.n)}</span>{" "}
                <span className={st.netR >= 0 ? "text-emerald-400" : "text-rose-400"}>
                  ({st.netR >= 0 ? "+" : ""}
                  {st.netR.toFixed(2)}R, {st.n}t)
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Signal History Table */}
      <div className="overflow-x-auto rounded-xl border border-zinc-800 bg-zinc-950/85">
        <table className="w-full min-w-[980px] text-left text-xs">
          <thead className="border-b border-zinc-800 bg-zinc-900/70 text-[11px] text-zinc-400">
            <tr>
              <th className="px-3 py-2.5">Side</th>
              <th className="px-3 py-2.5">Date &amp; Time (UTC)</th>
              <th className="px-3 py-2.5">Entry</th>
              <th className="px-3 py-2.5">Stop-Loss</th>
              <th className="px-3 py-2.5">Take-Profit</th>
              <th className="px-3 py-2.5">Strategy</th>
              <th className="px-3 py-2.5">Conviction</th>
              <th className="px-3 py-2.5">Calibrated Prob</th>
              <th className="px-3 py-2.5">Explanation</th>
              <th className="px-3 py-2.5">Context (Exp)</th>
              <th className="px-3 py-2.5">Result</th>
              <th className="px-3 py-2.5 text-right">Net R</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-800/70 font-mono tabular-nums">
            {rows.length === 0 ? (
              <tr>
                <td colSpan={12} className="px-4 py-8 text-center font-sans text-zinc-500">
                  No stored signals yet. Run Fetch &amp; Analyze on the Analysis tab to populate real historical signal records.
                </td>
              </tr>
            ) : (
              rows.map((d) => {
                const o = signalOutcomes[d.id];
                const sideLabel = d.direction === "LONG" ? "BUY" : "SELL";
                const cal = d.phase5Calibration;
                const probText = cal
                  ? cal.reliability === "RELIABLE" && cal.calibratedProbability !== null
                    ? `${(cal.calibratedProbability * 100).toFixed(1)}% (n=${cal.sampleSize})`
                    : "INSUFFICIENT_HISTORY"
                  : "INSUFFICIENT_HISTORY";
                const expl =
                  d.phase4Explanation?.breakoutOrMomentumEvidence ??
                  d.phase3Decision?.marketBehaviour ??
                  d.targetLabel ??
                  d.magnetSwept;
                const resStatus = o?.simStatus ?? "PENDING";
                const netR = o?.netR;

                const mc = d.marketContext;
                const isCtxOpen = expandedCtxId === d.id;

                return (
                  <Fragment key={d.id}>
                    <tr className="hover:bg-zinc-900/40">
                      <td className="px-3 py-2 font-semibold">
                        <span
                          className={
                            d.direction === "LONG" ? "text-emerald-400" : "text-rose-400"
                          }
                        >
                          {sideLabel}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-zinc-300">
                        {new Date(d.triggerCandleTime).toISOString().slice(0, 16).replace("T", " ")}Z
                      </td>
                      <td className="px-3 py-2 text-zinc-200">{d.intendedEntry.toFixed(2)}</td>
                      <td className="px-3 py-2 text-rose-300">{d.stopLoss.toFixed(2)}</td>
                      <td className="px-3 py-2 text-emerald-300">{d.takeProfit.toFixed(2)}</td>
                      <td className="px-3 py-2 font-sans text-[11px] text-zinc-300">
                        {d.playbookId ?? d.setupArchetype ?? d.mode}
                      </td>
                      <td className="px-3 py-2 text-zinc-300">
                        {d.setupGrade ?? "—"}
                        {d.convictionScore !== undefined && d.convictionScore !== null
                          ? ` (${d.convictionScore})`
                          : ""}
                      </td>
                      <td className="px-3 py-2 font-sans text-[11px] text-cyan-300">
                        {probText}
                      </td>
                      <td className="max-w-[240px] truncate px-3 py-2 font-sans text-[11px] text-zinc-400" title={expl}>
                        {expl}
                      </td>
                      <td className="px-3 py-2 font-sans text-[11px]">
                        {mc ? (
                          <button
                            type="button"
                            onClick={() => setExpandedCtxId(isCtxOpen ? null : d.id)}
                            className="rounded border border-sky-500/35 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] text-sky-200 hover:bg-sky-500/20"
                          >
                            {isCtxOpen ? "Hide" : mc.entryLocation.replace(/_/g, " ").slice(0, 14)}
                          </button>
                        ) : (
                          <span className="text-zinc-600">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        <span
                          className={
                            resStatus === "WIN"
                              ? "text-emerald-400"
                              : resStatus === "LOSS"
                                ? "text-rose-400"
                                : "text-zinc-400"
                          }
                        >
                          {resStatus}
                        </span>
                      </td>
                      <td
                        className={`px-3 py-2 text-right font-semibold ${
                          netR === null || netR === undefined
                            ? "text-zinc-500"
                            : netR >= 0
                              ? "text-emerald-400"
                              : "text-rose-400"
                        }`}
                      >
                        {netR === null || netR === undefined
                          ? "—"
                          : `${netR >= 0 ? "+" : ""}${netR.toFixed(2)}R`}
                      </td>
                    </tr>
                    {mc && isCtxOpen && (
                      <tr className="bg-sky-950/15">
                        <td colSpan={12} className="px-4 py-2.5 font-sans text-[11px] text-zinc-300">
                          <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-sky-400">
                            Experimental Shadow Market Context — Informational Only
                          </div>
                          <p className="mb-1.5 text-zinc-200">{mc.explanation}</p>
                          <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-[10px] text-zinc-400">
                            <span>4H: {mc.htfStructure.direction}</span>
                            <span>1H: {mc.h1Structure.direction}</span>
                            <span>15M: {mc.marketCondition.replace(/_/g, " ")}</span>
                            <span>5M: {mc.m5Reaction.reactionStrength.replace(/_/g, " ")}</span>
                            <span>Liquidity: {mc.liquidityStatus.replace(/_/g, " ")}</span>
                            <span>
                              Invalidation: {mc.structuralInvalidation !== null ? mc.structuralInvalidation.toFixed(2) : "—"}
                            </span>
                            <span>
                              Opposing: {mc.availableTradingSpaceR !== null ? `${mc.availableTradingSpaceR.toFixed(2)}R` : "—"}
                            </span>
                            {mc.correctedSpaceStatus && (
                              <span className="text-sky-300">
                                Corrected Space:{" "}
                                {mc.correctedSpaceStatus === "MAPPED" &&
                                typeof mc.correctedAvailableSpaceR === "number"
                                  ? `${mc.correctedAvailableSpaceR.toFixed(2)}R (${mc.correctedNearestTarget?.kind ?? "LVL"})`
                                  : "UNMAPPED"}
                              </span>
                            )}
                            <span>Cost/R: {(mc.costToRiskRatio * 100).toFixed(1)}%</span>
                          </div>
                          {mc.warnings.length > 0 && (
                            <div className="mt-1 font-mono text-[10px] text-amber-300">
                              Shadow Warnings: {mc.warnings.map((w) => w.replace(/_/g, " ")).join(" • ")}
                            </div>
                          )}
                          {d.v7Metadata && (
                            <div className="mt-2 border-t border-violet-500/25 pt-1.5 text-[10px] text-violet-200">
                              <span className="font-semibold uppercase">
                                {d.v7Metadata.experimentalStatus} • V7 {d.v7Metadata.setupId} ({d.v7Metadata.setupName})
                              </span>
                              <div className="mt-0.5 text-zinc-300">
                                Level: {d.v7Metadata.structuralLevelKind} {d.v7Metadata.structuralLevelPrice.toFixed(2)} ({d.v7Metadata.structuralLevelLifecycle}) • Entry: {d.v7Metadata.entryReason} • Confirm: {d.v7Metadata.confirmationReason} • Invalidation: {d.v7Metadata.invalidationPrice.toFixed(2)}
                              </div>
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
