"use client";

import { useState } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import type { TradeThesisModel, TradeThesisPoint } from "@/core/trade-thesis";

interface TradeThesisCardProps {
  thesis: TradeThesisModel;
  onClose?: () => void;
  compact?: boolean;
}

function toneClass(tone: TradeThesisPoint["tone"]): string {
  if (tone === "good") return "text-emerald-300";
  if (tone === "warn") return "text-amber-300";
  if (tone === "bad") return "text-rose-300";
  return "text-zinc-200";
}

function badgeClass(tone: TradeThesisModel["statusTone"]): string {
  if (tone === "good") return "border-emerald-500/40 bg-emerald-500/15 text-emerald-300";
  if (tone === "warn") return "border-amber-500/40 bg-amber-500/15 text-amber-200";
  if (tone === "bad") return "border-rose-500/40 bg-rose-500/15 text-rose-300";
  return "border-zinc-700 bg-zinc-900 text-zinc-300";
}

export function TradeThesisCard({ thesis, onClose, compact = false }: TradeThesisCardProps) {
  const [showRaw, setShowRaw] = useState(false);

  return (
    <div
      data-testid="trade-thesis-card"
      className="flex flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-950 p-4 text-xs text-zinc-200"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b border-zinc-800/80 pb-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`font-mono text-[11px] font-bold ${
                thesis.direction === "LONG" ? "text-emerald-400" : "text-rose-400"
              }`}
            >
              {thesis.direction}
            </span>
            <h3 className="truncate text-sm font-semibold text-zinc-100">{thesis.headline}</h3>
          </div>
          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-zinc-400 tabular-nums">
            <span>
              {new Date(thesis.timestampMs).toISOString().slice(0, 16).replace("T", " ")}Z
            </span>
            <span className="text-zinc-600">·</span>
            <span>{thesis.amd.shortLabel}</span>
            <span className="text-zinc-600">·</span>
            <span className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${badgeClass(thesis.statusTone)}`}>
              {thesis.statusTag}
            </span>
          </div>
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close trade thesis drawer"
            className="shrink-0 rounded-md p-1 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* 6-Point Institutional Trade Thesis */}
      <ol className={`grid gap-2.5 ${compact ? "grid-cols-1" : "grid-cols-1 sm:grid-cols-2"}`}>
        {thesis.points.map((pt) => (
          <li
            key={pt.index}
            className="flex flex-col gap-1 border-b border-zinc-800/70 pb-2.5 last:border-b-0 sm:border-b sm:pb-2.5"
          >
            <div className="flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-wider text-zinc-500">
              <span className="font-mono text-zinc-600 tabular-nums">0{pt.index}</span>
              <span>{pt.title}</span>
            </div>
            <div className={`font-mono text-[12px] font-semibold tabular-nums ${toneClass(pt.tone)}`}>
              {pt.primary}
            </div>
            <div className="text-[11px] leading-snug text-zinc-400">{pt.detail}</div>
          </li>
        ))}
      </ol>

      {/* Expandable Raw Rubric & Notes */}
      <div className="border-t border-zinc-800/80 pt-2">
        <button
          type="button"
          onClick={() => setShowRaw((prev) => !prev)}
          className="flex w-full items-center justify-between py-1 text-left font-mono text-[11px] text-zinc-400 transition hover:text-zinc-200"
        >
          <span>Raw Rubric &amp; Engine Notes ({thesis.rawRubric.length})</span>
          {showRaw ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
        </button>

        {showRaw && (
          <div className="mt-2 space-y-2 rounded-lg bg-zinc-900/70 p-3 font-mono text-[11px]">
            <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 sm:grid-cols-2">
              {thesis.rawRubric.map((item) => (
                <div key={item.label} className="flex items-baseline justify-between gap-2">
                  <dt className="shrink-0 text-zinc-500">{item.label}</dt>
                  <dd className="truncate text-right text-zinc-200 tabular-nums" title={item.value}>
                    {item.value}
                  </dd>
                </div>
              ))}
            </dl>
            {thesis.rawNotes.length > 0 && (
              <div className="border-t border-zinc-800 pt-2 text-[10px] text-zinc-400">
                {thesis.rawNotes.map((n, i) => (
                  <p key={i} className="leading-relaxed">
                    {n}
                  </p>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
