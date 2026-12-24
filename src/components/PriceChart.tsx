"use client";

import { useEffect, useRef } from "react";
import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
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
  type MagnetLevel,
  type Timeframe,
  type TradeDossier,
} from "@/core/types";
import { BarChart3, Loader2 } from "lucide-react";

interface PriceChartProps {
  candles: Candle[];
  timeframe: Timeframe;
  resetKey: string;
  magnets: MagnetLevel[];
  dossiers: TradeDossier[];
  selectedDossier: TradeDossier | null;
  emptyCta?: string;
  loading?: boolean;
  loadingLabel?: string;
  loadingSublabel?: string;
}

export function PriceChart({
  candles,
  timeframe,
  resetKey,
  magnets,
  dossiers,
  selectedDossier,
  emptyCta,
  loading = false,
  loadingLabel,
  loadingSublabel,
}: PriceChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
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

    const markersPlugin = createSeriesMarkers(series, []);

    chartRef.current = chart;
    seriesRef.current = series;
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
          color: "#e5e7eb",
          lineWidth: 2,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          title: `ENTRY (${selectedDossier.direction})`,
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

        const markers: SeriesMarker<Time>[] = dossiers
          .map((d) => {
            const snappedSec = Math.floor((Math.floor(d.triggerCandleTime / spanMs) * spanMs) / 1000);
            return { d, snappedSec };
          })
          .filter(({ snappedSec }) => snappedSec >= minSec && validSecSet.has(snappedSec))
          .sort((a, b) => a.snappedSec - b.snappedSec)
          .map(({ d, snappedSec }) => ({
            time: snappedSec as UTCTimestamp,
            position: d.direction === "LONG" ? "belowBar" : "aboveBar",
            color:
              d.decision === "VETOED"
                ? "#6b7280"
                : d.direction === "LONG"
                ? "#10b981"
                : "#ef4444",
            shape: d.direction === "LONG" ? "arrowUp" : "arrowDown",
            text: `${d.direction} ${d.netRR}R`,
          }));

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
  }, [candles, timeframe, resetKey, magnets, dossiers, selectedDossier]);

  return (
    <div className="relative w-full overflow-hidden rounded-xl border border-zinc-800 bg-[#0d1117]">
      <div ref={containerRef} className="w-full" />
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
