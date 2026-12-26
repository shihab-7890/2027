"use client";

import { useEffect, useRef } from "react";
import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  LineSeries,
  LineStyle,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import {
  TF_MS,
  type Candle,
  type ExitReason,
  type MagnetLevel,
  type SignalPhysicsAudit,
  type Timeframe,
  type TradeDossier,
} from "@/core/types";
import { BarChart3, Loader2 } from "lucide-react";

export interface ChartSignalOutcome {
  simStatus: SignalPhysicsAudit["simStatus"];
  exitReason?: ExitReason;
  netR: number | null;
  fillTime: number | null;
  exitTime: number | null;
}

export interface ChartEmaSeries {
  ema20: { time: number; value: number }[];
  ema50: { time: number; value: number }[];
}

interface PriceChartProps {
  candles: Candle[];
  emaSeries?: ChartEmaSeries | null;
  showEmas?: boolean;
  timeframe: Timeframe;
  resetKey: string;
  magnets: MagnetLevel[];
  dossiers: TradeDossier[];
  selectedDossier: TradeDossier | null;
  signalOutcomes?: Record<string, ChartSignalOutcome>;
  markersFilter?: "ALL" | "APPROVED_ONLY";
  emptyCta?: string;
  loading?: boolean;
  loadingLabel?: string;
  loadingSublabel?: string;
}

export function PriceChart({
  candles,
  emaSeries,
  showEmas = true,
  timeframe,
  resetKey,
  magnets,
  dossiers,
  selectedDossier,
  signalOutcomes,
  markersFilter = "ALL",
  emptyCta,
  loading = false,
  loadingLabel,
  loadingSublabel,
}: PriceChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const ema20Ref = useRef<ISeriesApi<"Line"> | null>(null);
  const ema50Ref = useRef<ISeriesApi<"Line"> | null>(null);
  const markersRef = useRef<ReturnType<typeof createSeriesMarkers<Time>> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const lastFittedKeyRef = useRef<string>("");
  const lastFocusedSignalRef = useRef<string | null>(null);

  useEffect(() => {
    if (!containerRef.current) return;

    const chart = createChart(containerRef.current, {
      layout: {
        background: { type: ColorType.Solid, color: "#0d1117" },
        textColor: "#9ca3af",
      },
      grid: {
        vertLines: { color: "#1a202c" },
        horzLines: { color: "#1a202c" },
      },
      crosshair: { mode: 0 },
      rightPriceScale: { borderColor: "#1f2937" },
      timeScale: { borderColor: "#1f2937", timeVisible: true, secondsVisible: false },
      width: containerRef.current.clientWidth,
      height: 450,
    });

    const series = chart.addSeries(CandlestickSeries, {
      upColor: "#10b981",
      downColor: "#ef4444",
      borderUpColor: "#10b981",
      borderDownColor: "#ef4444",
      wickUpColor: "#10b981",
      wickDownColor: "#ef4444",
    });

    const ema20Series = chart.addSeries(LineSeries, {
      color: "#22d3ee",
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });

    const ema50Series = chart.addSeries(LineSeries, {
      color: "#a78bfa",
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });

    const markersPlugin = createSeriesMarkers(series, []);

    chartRef.current = chart;
    seriesRef.current = series;
    ema20Ref.current = ema20Series;
    ema50Ref.current = ema50Series;
    markersRef.current = markersPlugin;

    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && chartRef.current) {
        chartRef.current.applyOptions({ width: rect.width });
      }
    });
    observer.observe(containerRef.current);

    return () => {
      observer.disconnect();
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      ema20Ref.current = null;
      ema50Ref.current = null;
      markersRef.current = null;
      priceLinesRef.current = [];
    };
  }, []);

  useEffect(() => {
    const series = seriesRef.current;
    const chart = chartRef.current;
    if (!series || !chart) return;

    const formatted = candles.map((c) => ({
      time: Math.floor(c.time / 1000) as UTCTimestamp,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
    }));
    series.setData(formatted);

    if (ema20Ref.current && ema50Ref.current) {
      if (showEmas && emaSeries && candles.length > 0) {
        ema20Ref.current.setData(
          emaSeries.ema20.map((pt) => ({
            time: Math.floor(pt.time / 1000) as UTCTimestamp,
            value: pt.value,
          }))
        );
        ema50Ref.current.setData(
          emaSeries.ema50.map((pt) => ({
            time: Math.floor(pt.time / 1000) as UTCTimestamp,
            value: pt.value,
          }))
        );
      } else {
        ema20Ref.current.setData([]);
        ema50Ref.current.setData([]);
      }
    }

    // Clear prior price lines cleanly
    for (const line of priceLinesRef.current) {
      series.removePriceLine(line);
    }
    priceLinesRef.current = [];

    // Draw Layer 2 Active Liquidity Magnets (max 6 lines)
    for (const m of magnets) {
      const line = series.createPriceLine({
        price: m.price,
        color: m.side === "HIGH" ? "#f59e0b" : "#38bdf8",
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: m.kind,
      });
      priceLinesRef.current.push(line);
    }

    // Highlight selected Signal Entry / SL / TP + Swept Magnet
    if (selectedDossier) {
      const sweptIsHigh = selectedDossier.direction === "SHORT";
      priceLinesRef.current.push(
        series.createPriceLine({
          price: selectedDossier.magnetPrice,
          color: sweptIsHigh ? "#fbbf24" : "#38bdf8",
          lineWidth: 2,
          lineStyle: LineStyle.LargeDashed,
          axisLabelVisible: true,
          title: `SWEPT (${selectedDossier.magnetSwept.split(" ")[0]})`,
        }),
        series.createPriceLine({
          price: selectedDossier.intendedEntry,
          color: (selectedDossier.entryType ?? "MARKET") === "LIMIT" ? "#38bdf8" : "#e5e7eb",
          lineWidth: 2,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          title:
            (selectedDossier.entryType ?? "MARKET") === "LIMIT"
              ? `LIMIT 50% (${selectedDossier.direction})`
              : `MARKET (${selectedDossier.direction})`,
        }),
        series.createPriceLine({
          price: selectedDossier.stopLoss,
          color: "#ef4444",
          lineWidth: 2,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: true,
          title: "STOP LOSS",
        }),
        series.createPriceLine({
          price: selectedDossier.takeProfit,
          color: "#10b981",
          lineWidth: 2,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: true,
          title: `TARGET (${selectedDossier.netRR}R)`,
        })
      );
    }

    // Snap signal confirmation timestamps onto actual rendered timeframe buckets
    const spanMs = TF_MS[timeframe];
    if (markersRef.current) {
      if (candles.length === 0) {
        markersRef.current.setMarkers([]);
      } else {
        const validSecSet = new Set(formatted.map((b) => Number(b.time)));
        const minSec = Number(formatted[0].time);

        const filteredForMarkers =
          markersFilter === "APPROVED_ONLY"
            ? dossiers.filter((d) => d.decision === "APPROVED")
            : dossiers;

        const markers: SeriesMarker<Time>[] = filteredForMarkers
          .map((d) => {
            const snappedSec = Math.floor((Math.floor(d.triggerCandleTime / spanMs) * spanMs) / 1000);
            return { d, snappedSec };
          })
          .filter(({ snappedSec }) => snappedSec >= minSec && validSecSet.has(snappedSec))
          .sort((a, b) => a.snappedSec - b.snappedSec)
          .map(({ d, snappedSec }) => {
            const out = signalOutcomes?.[d.id];
            const isLong = d.direction === "LONG";
            const gradeTag = d.setupGrade ? ` [${d.setupGrade}]` : "";

            let color = isLong ? "#22d3ee" : "#22d3ee";
            let text = `● ${d.direction}${gradeTag}`;

            if (d.decision === "VETOED") {
              color = "#6b7280";
              text = `VETOED ${d.direction}`;
            } else if (out?.simStatus === "WIN" && out.netR !== null) {
              color = "#10b981";
              const prefix = out.exitReason === "TIME_STOP_WIN" ? "T✓" : "✓";
              text = `${prefix} ${d.direction} +${out.netR.toFixed(1)}R`;
            } else if (out?.simStatus === "LOSS") {
              color = "#e11d48";
              const prefix = out.exitReason === "TIME_STOP_LOSS" ? "T✕" : "✕";
              const rStr = out.netR !== null ? out.netR.toFixed(1) : "-1";
              text = `${prefix} ${d.direction} ${rStr}R`;
            } else if (out?.simStatus === "BREAKEVEN") {
              color = "#94a3b8";
              const r = out.netR ?? 0;
              text = `BE ${d.direction} ${r >= 0 ? "+" : ""}${r.toFixed(1)}R`;
            } else if (out?.simStatus === "UNFILLED" || out?.simStatus === "SKIPPED_WHILE_BUSY") {
              color = "#6b7280";
              text = out.simStatus === "UNFILLED" ? `UNFILLED ${d.direction}` : `BUSY ${d.direction}`;
            } else if (d.outcome === "WIN") {
              color = "#10b981";
              text = `✓ ${d.direction} +${(d.realizedR ?? d.netRR).toFixed(1)}R`;
            } else if (d.outcome === "LOSS") {
              color = "#e11d48";
              text = `✕ ${d.direction} ${(d.realizedR ?? -1).toFixed(1)}R`;
            } else if (d.outcome === "BREAKEVEN") {
              color = "#94a3b8";
              text = `BE ${d.direction}`;
            } else {
              color = "#22d3ee";
              text = `● ${d.direction}${gradeTag}`;
            }

            return {
              time: snappedSec as UTCTimestamp,
              position: isLong ? "belowBar" : "aboveBar",
              color,
              shape: isLong ? "arrowUp" : "arrowDown",
              text,
            };
          });

        markersRef.current.setMarkers(markers);
      }
    }

    // Fit chart viewport only on fresh fetch / instrument / timeframe change
    if (candles.length > 0 && lastFittedKeyRef.current !== resetKey) {
      chart.timeScale().fitContent();
      lastFittedKeyRef.current = resetKey;
    }

    // Focus the chart smoothly on the clicked signal's confirmation bar (once per selection/tf)
    const focusToken = selectedDossier ? `${selectedDossier.id}:${timeframe}` : null;
    if (selectedDossier && candles.length > 0 && lastFocusedSignalRef.current !== focusToken) {
      const snappedSec = Math.floor(
        (Math.floor(selectedDossier.triggerCandleTime / spanMs) * spanMs) / 1000
      );
      const barIdx = formatted.findIndex((b) => Number(b.time) === snappedSec);
      if (barIdx !== -1) {
        const halfWindow = 35;
        const from = Math.max(0, barIdx - halfWindow);
        const to = Math.min(formatted.length - 1, barIdx + halfWindow);
        chart.timeScale().setVisibleLogicalRange({ from, to });
      }
      lastFocusedSignalRef.current = focusToken;
    } else if (!selectedDossier) {
      lastFocusedSignalRef.current = null;
    }
  }, [candles, emaSeries, showEmas, timeframe, resetKey, magnets, dossiers, selectedDossier, signalOutcomes, markersFilter]);

  return (
    <div className="relative w-full overflow-hidden rounded-xl border border-zinc-800 bg-[#0d1117]">
      <div ref={containerRef} className="w-full" />
      {selectedDossier && candles.length > 0 && !loading && (
        <div className="pointer-events-none absolute left-3 top-3 z-10 flex flex-wrap items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/85 px-2.5 py-1 font-mono text-[11px] text-zinc-200">
          <span
            className={
              selectedDossier.direction === "LONG" ? "font-semibold text-emerald-400" : "font-semibold text-rose-400"
            }
          >
            {selectedDossier.direction}
          </span>
          <span
            className={
              (selectedDossier.entryType ?? "MARKET") === "LIMIT"
                ? "rounded bg-sky-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-sky-300"
                : "rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-300"
            }
          >
            {(selectedDossier.entryType ?? "MARKET") === "LIMIT" ? "LIMIT (50% Midpoint)" : "MARKET"}
          </span>
          <span>@ {selectedDossier.intendedEntry.toFixed(2)}</span>
          {(selectedDossier.entryType ?? "MARKET") === "LIMIT" && (
            <span className="text-sky-300/90">
              Exp{" "}
              {new Date(
                selectedDossier.triggerCandleTime +
                  TF_MS[selectedDossier.triggerTimeframe] +
                  (selectedDossier.limitExpiryMinutes ?? 45) * 60_000
              )
                .toISOString()
                .slice(11, 16)}
              Z
            </span>
          )}
        </div>
      )}
      {candles.length === 0 && !loading && (
        <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-[#0d1117]/95 px-6 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-900 text-emerald-400">
            <BarChart3 className="h-5 w-5" />
          </div>
          <p className="max-w-md text-sm text-zinc-300">
            {emptyCta ??
              "Select XAUUSD or BTCUSD and click Fetch & Analyze to pull candles and run 4-Layer analysis."}
          </p>
          <p className="text-xs text-zinc-500">
            Zero background API polling — data is fetched strictly on demand.
          </p>
        </div>
      )}
      {loading && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-[#0d1117]/85 px-6 text-center backdrop-blur-[2px]">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-emerald-500/30 bg-emerald-500/10 text-emerald-400 shadow-lg">
            <Loader2 className="h-6 w-6 animate-spin" />
          </div>
          <div className="space-y-1">
            <p className="text-sm font-semibold text-zinc-100">
              {loadingLabel ?? "Fetching candles & running 4-Layer analysis…"}
            </p>
            <p className="text-xs text-zinc-400">
              {loadingSublabel ?? "Aggregating 1m–1d ring buffers, Layer 1 regime gate, magnets & sweeps"}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
