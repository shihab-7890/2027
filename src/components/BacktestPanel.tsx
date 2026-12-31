"use client";

import { useEffect, useState } from "react";
import type {
  AutoApprovePolicy,
  BacktestResult,
  CostPreset,
  Instrument,
  ScalpModel,
  TradingMode,
} from "@/core/types";
import { AlertTriangle, ChevronDown, ChevronUp, Database, Loader2, Play } from "lucide-react";

interface LocalArchiveInfo {
  exists: boolean;
  fileName: string;
  sizeMb: number;
  barCount: number;
  firstIso: string | null;
  lastIso: string | null;
}

interface BacktestPanelProps {
  instrument: Instrument;
  mode: TradingMode;
  scalpVariant?: ScalpModel;
  costPreset?: CostPreset;
  enableMacroNewsBlackout?: boolean;
  maxDailyTrades?: number;
  autoApprovePolicy?: AutoApprovePolicy;
}

function EquitySparkline({ points }: { points: { time: number; equity: number }[] }) {
  if (points.length < 2) return null;
  const values = points.map((p) => p.equity);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const width = 480;
  const height = 72;

  const coords = points
    .map((p, idx) => {
      const x = (idx / (points.length - 1)) * width;
      const y = height - ((p.equity - min) / span) * (height - 12) - 6;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  const positive = values[values.length - 1] >= values[0];

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-3">
      <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-500">
        <span>Compounded Equity Curve ({points.length} closed trades)</span>
        <span className="font-mono text-zinc-300">
          ${values[0].toLocaleString()} → ${values[values.length - 1].toLocaleString()}
        </span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} className="h-16 w-full overflow-visible">
        <polyline
          fill="none"
          stroke={positive ? "#10b981" : "#ef4444"}
          strokeWidth="2"
          points={coords}
        />
      </svg>
    </div>
  );
}

export function BacktestPanel({
  instrument,
  mode,
  scalpVariant,
  costPreset,
  enableMacroNewsBlackout,
  maxDailyTrades,
  autoApprovePolicy,
}: BacktestPanelProps) {
  const [costMult, setCostMult] = useState(1.0);
  const [days, setDays] = useState(60);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showTrades, setShowTrades] = useState(false);
  const [data, setData] = useState<{
    source: string;
    strategyProfile?: {
      scalpVariant?: string;
      costPreset?: string;
      enableMacroNewsBlackout?: boolean;
      maxDailyTrades?: number;
      autoApprovePolicy?: string;
      effectiveConfigFingerprint?: string;
    };
    result: BacktestResult;
  } | null>(null);
  const [archives, setArchives] = useState<Record<Instrument, LocalArchiveInfo> | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/status", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { localArchives?: Record<Instrument, LocalArchiveInfo> } | null) => {
        if (active && json?.localArchives) {
          setArchives(json.localArchives);
        }
      })
      .catch(() => {
        // Silent — non-critical status badge
      });
    return () => {
      active = false;
    };
  }, []);

  const currentArchive = archives?.[instrument] ?? null;

  async function runBacktest() {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/backtest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          instrument,
          mode,
          costMultiplier: costMult,
          days,
          ...(mode === "SCALP" && scalpVariant ? { scalpVariant } : {}),
          ...(costPreset ? { costPreset } : {}),
          ...(enableMacroNewsBlackout !== undefined ? { enableMacroNewsBlackout } : {}),
          ...(maxDailyTrades !== undefined ? { maxDailyTrades } : {}),
          ...(autoApprovePolicy ? { autoApprovePolicy } : {}),
        }),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `Backtest failed (HTTP ${res.status})`);
      }
      const json = (await res.json()) as {
        source: string;
        strategyProfile?: {
          scalpVariant?: string;
          costPreset?: string;
          enableMacroNewsBlackout?: boolean;
          maxDailyTrades?: number;
          autoApprovePolicy?: string;
          effectiveConfigFingerprint?: string;
        };
        result: BacktestResult;
      };
      setData(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unexpected backtest error");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-950/70 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-zinc-100">
            Stage 1 Fast In-Memory Backtester ({instrument} • {mode})
          </h2>
          <p className="text-xs text-zinc-500">
            Uses your local Finage .jsonl.gz archive if downloaded, otherwise runs synthetic demo candles. Next-open fills, ATR shock guard, and SL-before-TP tie-breaking.
            {data?.strategyProfile?.effectiveConfigFingerprint && (
              <span className="ml-2 font-mono text-zinc-400">
                [{data.strategyProfile.costPreset ?? "FINAGE_STRESS"} • {data.strategyProfile.effectiveConfigFingerprint}]
              </span>
            )}
          </p>
          {currentArchive && (
            <div className="mt-1.5 inline-flex items-center gap-1.5 rounded border border-zinc-800 bg-zinc-900/70 px-2 py-0.5 text-[11px] font-mono">
              <Database
                className={`h-3 w-3 ${currentArchive.exists ? "text-emerald-400" : "text-amber-400"}`}
              />
              {currentArchive.exists ? (
                <span className="text-emerald-300">
                  Archive Ready: {currentArchive.fileName} • {currentArchive.barCount.toLocaleString()} bars
                  {currentArchive.firstIso && currentArchive.lastIso
                    ? ` (${currentArchive.firstIso} → ${currentArchive.lastIso})`
                    : ""}
                </span>
              ) : (
                <span className="text-amber-300">
                  No local archive ({currentArchive.fileName}) — using Demo candles
                </span>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs text-zinc-400">
            Cost Stress
            <select
              value={costMult}
              onChange={(e) => setCostMult(Number(e.target.value))}
              className="rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-zinc-200"
            >
              <option value={1.0}>1.0x Normal</option>
              <option value={1.5}>1.5x Stress</option>
              <option value={2.0}>2.0x Extreme</option>
            </select>
          </label>

          <label className="flex items-center gap-1.5 text-xs text-zinc-400">
            Demo Window
            <select
              value={days}
              onChange={(e) => setDays(Number(e.target.value))}
              className="rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-zinc-200"
            >
              <option value={30}>30 Days</option>
              <option value={60}>60 Days</option>
              <option value={120}>120 Days</option>
            </select>
          </label>

          <button
            type="button"
            onClick={() => void runBacktest()}
            disabled={loading}
            className="flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-60"
          >
            {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
            {loading ? "Running Backtest…" : "Run Backtest"}
          </button>
        </div>
      </div>

      {loading && (
        <div className="flex items-center gap-2.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-3 text-xs text-emerald-200">
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-emerald-400" />
          <span>
            Simulating {instrument} {mode} ({days}d demo / local Finage file) at {costMult}x cost
            stress with SL-before-TP tie-breaking…
          </span>
        </div>
      )}

      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {data && (
        <div className="space-y-4">
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-zinc-400">
            <span>
              Run: <strong className="font-mono text-zinc-200">{data.result.instrument} {data.result.mode}</strong>
            </span>
            <span>
              Source: <strong className="text-zinc-200">{data.source}</strong>
            </span>
            <span>
              Bars: <strong className="font-mono text-zinc-200">{data.result.barsProcessed.toLocaleString()}</strong>
            </span>
            <span>
              Speed: <strong className="font-mono text-emerald-400">{data.result.durationMs} ms</strong>
            </span>
            <span className="font-mono">
              Dossiers: <strong className="text-zinc-200">{data.result.dossiersGenerated}</strong> (
              {data.result.overall.trades} closed + {data.result.unfilledOrders} unfilled +{" "}
              {data.result.skippedWhileBusy} busy-skipped + {data.result.openAtRangeEnd ? 1 : 0} open)
            </span>
          </div>

          <EquitySparkline points={data.result.equityCurve} />

          <div className="overflow-x-auto">
            <table className="w-full text-left font-mono text-xs">
              <thead className="border-b border-zinc-800 text-zinc-500">
                <tr>
                  <th className="py-2 pr-4">Split</th>
                  <th className="py-2 px-3">Trades</th>
                  <th className="py-2 px-3">Win Rate</th>
                  <th className="py-2 px-3">Expectancy</th>
                  <th className="py-2 px-3">Profit Factor</th>
                  <th className="py-2 px-3">Max DD</th>
                  <th className="py-2 pl-3">Net Return</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/70">
                {[data.result.overall, data.result.inSample, data.result.outOfSample].map((s) => (
                  <tr key={s.label}>
                    <td className="py-2 pr-4 font-sans text-zinc-200">{s.label}</td>
                    <td className="py-2 px-3 text-zinc-300">
                      {s.trades} ({s.wins}W/{s.losses}L)
                    </td>
                    <td className="py-2 px-3 text-zinc-200">{s.winRatePct}%</td>
                    <td
                      className={`py-2 px-3 ${
                        s.expectancyR >= 0 ? "text-emerald-400" : "text-rose-400"
                      }`}
                    >
                      {s.expectancyR >= 0 ? "+" : ""}
                      {s.expectancyR}R
                    </td>
                    <td className="py-2 px-3 text-zinc-200">{s.profitFactor}</td>
                    <td className="py-2 px-3 text-amber-300">{s.maxDrawdownPct}%</td>
                    <td
                      className={`py-2 pl-3 ${
                        s.netReturnPct >= 0 ? "text-emerald-400" : "text-rose-400"
                      }`}
                    >
                      {s.netReturnPct >= 0 ? "+" : ""}
                      {s.netReturnPct}%
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {data.result.hourlyBreakdown.length > 0 && (
            <div>
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-zinc-500">
                Hourly Loss Autopsy (UTC)
              </h3>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 md:grid-cols-6">
                {data.result.hourlyBreakdown.map((h) => (
                  <div
                    key={h.hourUtc}
                    className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2 font-mono text-xs"
                  >
                    <div className="text-[11px] text-zinc-500">
                      {String(h.hourUtc).padStart(2, "0")}:00 UTC
                    </div>
                    <div className="mt-0.5 text-zinc-200">
                      {h.trades}t • {h.winRatePct}%
                    </div>
                    <div className={h.netR >= 0 ? "text-emerald-400" : "text-rose-400"}>
                      {h.netR >= 0 ? "+" : ""}
                      {h.netR}R
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {data.result.recentTrades.length > 0 && (
            <div>
              <button
                type="button"
                onClick={() => setShowTrades((v) => !v)}
                className="flex items-center gap-1.5 text-xs font-medium text-zinc-400 hover:text-zinc-200"
              >
                {showTrades ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                {showTrades ? "Hide" : "Show"} Recent Simulated Trades ({data.result.recentTrades.length})
              </button>

              {showTrades && (
                <div className="mt-2 overflow-x-auto rounded-lg border border-zinc-800">
                  <table className="w-full text-left font-mono text-[11px]">
                    <thead className="bg-zinc-900/80 text-zinc-500">
                      <tr>
                        <th className="px-2.5 py-2">Fill UTC</th>
                        <th className="px-2.5 py-2">Dir</th>
                        <th className="px-2.5 py-2">Magnet</th>
                        <th className="px-2.5 py-2">Entry → Exit</th>
                        <th className="px-2.5 py-2">Result</th>
                        <th className="px-2.5 py-2">P&L</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/70">
                      {data.result.recentTrades.slice(0, 20).map((t) => (
                        <tr key={t.dossierId}>
                          <td className="px-2.5 py-1.5 text-zinc-400">
                            {new Date(t.fillTime).toISOString().slice(5, 16).replace("T", " ")}Z
                          </td>
                          <td className={`px-2.5 py-1.5 font-semibold ${t.direction === "LONG" ? "text-emerald-400" : "text-rose-400"}`}>
                            {t.direction}
                          </td>
                          <td className="px-2.5 py-1.5 text-zinc-300">{t.magnetSwept}</td>
                          <td className="px-2.5 py-1.5 text-zinc-300">
                            {t.entryPrice.toFixed(2)} → {t.exitPrice.toFixed(2)}
                            {t.gappedThroughStop && (
                              <span className="ml-1.5 rounded bg-amber-500/20 px-1 py-0.5 text-[10px] text-amber-300">
                                GAP
                              </span>
                            )}
                          </td>
                          <td className={`px-2.5 py-1.5 ${t.outcome === "WIN" ? "text-emerald-400" : "text-rose-400"}`}>
                            {t.netR >= 0 ? "+" : ""}{t.netR.toFixed(2)}R
                          </td>
                          <td className={`px-2.5 py-1.5 ${t.pnlUsd >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
                            {t.pnlUsd >= 0 ? "+" : ""}${t.pnlUsd.toFixed(2)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
