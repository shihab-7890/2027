"use client";

import { useEffect, useMemo, useRef, useState } from "react";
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
  type VisibilityReason,
} from "@/core/types";
import { BarChart3, Loader2, X } from "lucide-react";

export interface ChartSignalOutcome {
  simStatus: SignalPhysicsAudit["simStatus"];
  exitReason?: ExitReason;
  netR: number | null;
  fillTime: number | null;
  exitTime: number | null;
  barsHeld?: number;
  tp1Hit?: boolean;
  standaloneOutcome?: {
    simStatus: "WIN" | "LOSS" | "BREAKEVEN" | "UNFILLED" | "OPEN_AT_END";
    exitReason?: ExitReason;
    netR: number | null;
    fillTime: number | null;
    exitTime: number | null;
    barsHeld: number;
  };
}

export interface ChartEmaSeries {
  ema20: { time: number; value: number }[];
  ema50: { time: number; value: number }[];
}

interface PriceChartProps {
  candles: Candle[];
  emaSeries?: ChartEmaSeries | null;
  showEmas?: boolean;
  showStructureOverlay?: boolean;
  timeframe: Timeframe;
  resetKey: string;
  magnets: MagnetLevel[];
  dossiers: TradeDossier[];
  selectedDossier: TradeDossier | null;
  signalOutcomes?: Record<string, ChartSignalOutcome>;
  markersFilter?: "ALL" | "APPROVED_ONLY";
  showFiltered?: boolean;
  onSelectDossier?: (dossier: TradeDossier | null) => void;
  onOpenThesis?: (dossier: TradeDossier) => void;
  emptyCta?: string;
  loading?: boolean;
  loadingLabel?: string;
  loadingSublabel?: string;
}

function isSignalHiddenOrFiltered(
  d: TradeDossier,
  out?: ChartSignalOutcome
): boolean {
  if (d.visibleOnChart === false || d.alertSuppressed === true) return true;
  if (d.deskStatus === "OVERLAP_INFO") return true;
  if (d.decision === "VETOED") return true;
  if (out?.simStatus === "UNFILLED" || out?.simStatus === "SKIPPED_WHILE_BUSY") return true;
  return false;
}

function formatUtcShort(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  return `${new Date(ms).toISOString().slice(5, 16).replace("T", " ")}Z`;
}

function formatVisibilityTag(reason?: VisibilityReason): string | null {
  if (!reason || reason === "VISIBLE_EXECUTABLE") return null;
  return reason.replace(/^HIDDEN_/, "").replace(/_/g, " ");
}

function buildMarkersFromInputs(params: {
  formatted: { time: UTCTimestamp }[];
  timeframe: Timeframe;
  dossiers: TradeDossier[];
  selectedDossier: TradeDossier | null;
  signalOutcomes?: Record<string, ChartSignalOutcome>;
  markersFilter: "ALL" | "APPROVED_ONLY";
  showFiltered: boolean;
  compact: boolean;
}): {
  markers: SeriesMarker<Time>[];
  bySec: Map<number, TradeDossier[]>;
} {
  const {
    formatted,
    timeframe,
    dossiers,
    selectedDossier,
    signalOutcomes,
    markersFilter,
    showFiltered,
    compact,
  } = params;

  const bySec = new Map<number, TradeDossier[]>();
  if (formatted.length === 0) {
    return { markers: [], bySec };
  }

  const spanMs = TF_MS[timeframe];
  const validSecSet = new Set(formatted.map((b) => Number(b.time)));
  const minSec = Number(formatted[0].time);
  const idxBySec = new Map<number, number>();
  formatted.forEach((b, i) => idxBySec.set(Number(b.time), i));

  const filteredForMarkers = dossiers.filter((d) => {
    const out = signalOutcomes?.[d.id];
    const isSelected = selectedDossier?.id === d.id;
    if (!showFiltered && !isSelected && isSignalHiddenOrFiltered(d, out)) {
      return false;
    }
    if (markersFilter === "APPROVED_ONLY" && !isSelected && d.decision !== "APPROVED") {
      return false;
    }
    return true;
  });

  const ordered = filteredForMarkers
    .map((d) => {
      const snappedSec = Math.floor((Math.floor(d.triggerCandleTime / spanMs) * spanMs) / 1000);
      return { d, snappedSec, barIdx: idxBySec.get(snappedSec) ?? -1 };
    })
    .filter(({ snappedSec, barIdx }) => snappedSec >= minSec && validSecSet.has(snappedSec) && barIdx >= 0)
    .sort((a, b) => a.snappedSec - b.snappedSec);

  let lastBelowBarIdx = -999;
  let lastAboveBarIdx = -999;

  const markers: SeriesMarker<Time>[] = ordered.map(({ d, snappedSec, barIdx }) => {
    const list = bySec.get(snappedSec) ?? [];
    list.push(d);
    bySec.set(snappedSec, list);

    const out = signalOutcomes?.[d.id];
    const isLong = d.direction === "LONG";
    const isSelected = selectedDossier?.id === d.id;
    const isSuppressed = d.alertSuppressed === true || d.visibleOnChart === false;
    const lastSideIdx = isLong ? lastBelowBarIdx : lastAboveBarIdx;
    const crowdedNearby = barIdx - lastSideIdx <= 4;

    if (isLong) {
      lastBelowBarIdx = barIdx;
    } else {
      lastAboveBarIdx = barIdx;
    }

    const gradeShort = d.setupGrade ?? "";
    const gradeTag = gradeShort ? ` [${gradeShort}]` : "";

    let color = "#22d3ee";
    let fullText = `● ${d.direction}${gradeTag}`;
    let compactText = `● ${gradeShort || d.direction[0]}`;
    let denseText = "●";

    if (isSuppressed && d.deskStatus !== "OVERLAP_INFO") {
      color = "#64748b";
      fullText = `HID ${d.direction}`;
      compactText = "HID";
      denseText = "·";
    } else if (d.decision === "VETOED") {
      color = "#6b7280";
      fullText = `VET ${d.direction}`;
      compactText = "VET";
      denseText = "·";
    } else if (out?.simStatus === "WIN" && out.netR !== null) {
      color = "#10b981";
      const prefix =
        out.exitReason === "TIME_STOP_WIN"
          ? "T✓"
          : out.exitReason === "TP1_TP2"
            ? "TP2✓"
            : out.exitReason === "TP1_BE"
              ? "TP1✓"
              : out.exitReason === "ROLLOVER_FLAT" || out.exitReason === "WEEKEND_FLAT"
                ? "F✓"
                : "✓";
      fullText = `${prefix} ${d.direction} +${out.netR.toFixed(1)}R`;
      compactText = `✓ +${out.netR.toFixed(1)}R`;
      denseText = "✓";
    } else if (out?.simStatus === "LOSS") {
      color = "#e11d48";
      const prefix =
        out.exitReason === "TIME_STOP_LOSS"
          ? "T✕"
          : out.exitReason === "ROLLOVER_FLAT" || out.exitReason === "WEEKEND_FLAT"
            ? "F✕"
            : "✕";
      const rStr = out.netR !== null ? out.netR.toFixed(1) : "-1.0";
      fullText = `${prefix} ${d.direction} ${rStr}R`;
      compactText = `✕ ${rStr}R`;
      denseText = "✕";
    } else if (out?.simStatus === "BREAKEVEN") {
      color = "#94a3b8";
      const r = out.netR ?? 0;
      fullText = `BE ${d.direction} ${r >= 0 ? "+" : ""}${r.toFixed(1)}R`;
      compactText = `BE ${r >= 0 ? "+" : ""}${r.toFixed(1)}`;
      denseText = "BE";
    } else if (out?.simStatus === "UNFILLED" || out?.simStatus === "SKIPPED_WHILE_BUSY") {
      color = "#6b7280";
      fullText = out.simStatus === "UNFILLED" ? `UNF ${d.direction}` : `BSY ${d.direction}`;
      compactText = out.simStatus === "UNFILLED" ? "UNF" : "BSY";
      denseText = "·";
    } else if (d.outcome === "WIN") {
      color = "#10b981";
      const rVal = (d.realizedR ?? d.netRR).toFixed(1);
      fullText = `✓ ${d.direction} +${rVal}R`;
      compactText = `✓ +${rVal}R`;
      denseText = "✓";
    } else if (d.outcome === "LOSS") {
      color = "#e11d48";
      const rVal = (d.realizedR ?? -1).toFixed(1);
      fullText = `✕ ${d.direction} ${rVal}R`;
      compactText = `✕ ${rVal}R`;
      denseText = "✕";
    } else if (d.outcome === "BREAKEVEN") {
      color = "#94a3b8";
      fullText = `BE ${d.direction}`;
      compactText = "BE";
      denseText = "BE";
    }

    // On narrow mobile viewports show compact dots/symbols unless actively selected so badges never stack
    const isClusterTight = compact && barIdx - lastSideIdx <= 6;
    const text = isSelected
      ? compact
        ? compactText
        : fullText
      : compact
        ? isClusterTight
          ? ""
          : denseText
        : crowdedNearby
          ? compactText
          : fullText;

    return {
      time: snappedSec as UTCTimestamp,
      position: isLong ? "belowBar" : "aboveBar",
      color,
      shape: compact && !isSelected ? "circle" : isLong ? "arrowUp" : "arrowDown",
      size: compact && !isSelected ? 0.7 : 1,
      text,
    };
  });

  return { markers, bySec };
}

export function PriceChart({
  candles,
  emaSeries,
  showEmas = true,
  showStructureOverlay = false,
  timeframe,
  resetKey,
  magnets,
  dossiers,
  selectedDossier,
  signalOutcomes,
  markersFilter = "APPROVED_ONLY",
  showFiltered = false,
  onSelectDossier,
  onOpenThesis,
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

  const isCompactViewportRef = useRef(false);
  const isZoomedOutRef = useRef(false);
  const markersBySecRef = useRef<Map<number, TradeDossier[]>>(new Map());
  const onSelectDossierRef = useRef(onSelectDossier);
  onSelectDossierRef.current = onSelectDossier;

  const [dismissedId, setDismissedId] = useState<string | null>(null);

  const latestPropsRef = useRef<{
    formatted: { time: UTCTimestamp }[];
    timeframe: Timeframe;
    dossiers: TradeDossier[];
    selectedDossier: TradeDossier | null;
    signalOutcomes?: Record<string, ChartSignalOutcome>;
    markersFilter: "ALL" | "APPROVED_ONLY";
    showFiltered: boolean;
  }>({
    formatted: [],
    timeframe,
    dossiers,
    selectedDossier,
    signalOutcomes,
    markersFilter,
    showFiltered,
  });

  useEffect(() => {
    if (!selectedDossier) {
      if (dismissedId !== null) setDismissedId(null);
    } else if (selectedDossier.id !== dismissedId) {
      setDismissedId(null);
    }
  }, [selectedDossier, dismissedId]);

  useEffect(() => {
    if (!containerRef.current) return;

    const initialWidth = containerRef.current.clientWidth;
    isCompactViewportRef.current = initialWidth > 0 && initialWidth < 640;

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
      width: initialWidth,
      height: initialWidth > 0 && initialWidth < 640 ? 360 : 450,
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

    const refreshMarkersForCompactMode = () => {
      if (!markersRef.current) return;
      const cur = latestPropsRef.current;
      const compact = isCompactViewportRef.current || isZoomedOutRef.current;
      const { markers, bySec } = buildMarkersFromInputs({
        ...cur,
        compact,
      });
      markersBySecRef.current = bySec;
      markersRef.current.setMarkers(markers);
    };

    const handleVisibleTimeRange = (range: { from: Time; to: Time } | null) => {
      if (!range || typeof range.from !== "number" || typeof range.to !== "number") return;
      const spanSec = range.to - range.from;
      const nextZoomedOut = spanSec > 1.5 * 86400;
      if (nextZoomedOut !== isZoomedOutRef.current) {
        isZoomedOutRef.current = nextZoomedOut;
        refreshMarkersForCompactMode();
      }
    };
    chart.timeScale().subscribeVisibleTimeRangeChange(handleVisibleTimeRange);

    const handleChartClick = (param: { time?: Time }) => {
      if (param.time === undefined || param.time === null) return;
      const clickedSec = Number(param.time);
      if (!Number.isFinite(clickedSec)) return;
      const map = markersBySecRef.current;
      let matched = map.get(clickedSec);
      if (!matched || matched.length === 0) {
        // Fallback within 1 bar bucket for mobile touch tolerance
        const tolSec = Math.floor(TF_MS[latestPropsRef.current.timeframe] / 1000);
        let bestDist = Infinity;
        for (const [sec, list] of map.entries()) {
          const dist = Math.abs(sec - clickedSec);
          if (dist <= tolSec && dist < bestDist) {
            bestDist = dist;
            matched = list;
          }
        }
      }
      if (matched && matched.length > 0) {
        setDismissedId(null);
        onSelectDossierRef.current?.(matched[0]);
      }
    };
    chart.subscribeClick(handleChartClick);

    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && chartRef.current) {
        const nextCompact = rect.width > 0 && rect.width < 640;
        chartRef.current.applyOptions({
          width: rect.width,
          height: nextCompact ? 360 : 450,
        });
        if (nextCompact !== isCompactViewportRef.current) {
          isCompactViewportRef.current = nextCompact;
          refreshMarkersForCompactMode();
        }
      }
    });
    observer.observe(containerRef.current);

    return () => {
      observer.disconnect();
      chart.unsubscribeClick(handleChartClick);
      chart.timeScale().unsubscribeVisibleTimeRangeChange(handleVisibleTimeRange);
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

    for (const line of priceLinesRef.current) {
      series.removePriceLine(line);
    }
    priceLinesRef.current = [];

    const riskDist =
      selectedDossier !== null
        ? Math.abs(selectedDossier.intendedEntry - selectedDossier.stopLoss)
        : 0;
    const refEntry = selectedDossier?.intendedEntry ?? (candles.length > 0 ? candles[candles.length - 1].close : null);

    for (const m of magnets) {
      let wallTitle: string = m.kind;
      if (selectedDossier && riskDist > 0 && refEntry !== null) {
        const signedDelta =
          selectedDossier.direction === "LONG" ? m.price - refEntry : refEntry - m.price;
        if (signedDelta > 0) {
          wallTitle = `${m.kind} +${(signedDelta / riskDist).toFixed(2)}R path`;
        }
      }
      const line = series.createPriceLine({
        price: m.price,
        color: m.side === "HIGH" ? "#f59e0b" : "#38bdf8",
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: wallTitle,
      });
      priceLinesRef.current.push(line);
    }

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
      if (showStructureOverlay && selectedDossier.marketContext) {
        const mc = selectedDossier.marketContext;
        if (mc.nearestSupport) {
          priceLinesRef.current.push(
            series.createPriceLine({
              price: mc.nearestSupport.price,
              color: "#22d3ee",
              lineWidth: 1,
              lineStyle: LineStyle.SparseDotted,
              axisLabelVisible: true,
              title: `SUP ${mc.nearestSupport.kind} (${mc.nearestSupport.lifecycle})`,
            })
          );
        }
        if (mc.nearestResistance) {
          priceLinesRef.current.push(
            series.createPriceLine({
              price: mc.nearestResistance.price,
              color: "#f472b6",
              lineWidth: 1,
              lineStyle: LineStyle.SparseDotted,
              axisLabelVisible: true,
              title: `RES ${mc.nearestResistance.kind} (${mc.nearestResistance.lifecycle})`,
            })
          );
        }
        if (mc.structuralInvalidation !== null) {
          priceLinesRef.current.push(
            series.createPriceLine({
              price: mc.structuralInvalidation,
              color: "#a78bfa",
              lineWidth: 1,
              lineStyle: LineStyle.LargeDashed,
              axisLabelVisible: true,
              title: "HTF INVAL (EXP)",
            })
          );
        }
      }
    }

    latestPropsRef.current = {
      formatted,
      timeframe,
      dossiers,
      selectedDossier,
      signalOutcomes,
      markersFilter,
      showFiltered,
    };

    const spanMs = TF_MS[timeframe];
    if (markersRef.current) {
      const compact = isCompactViewportRef.current || isZoomedOutRef.current;
      const { markers, bySec } = buildMarkersFromInputs({
        formatted,
        timeframe,
        dossiers,
        selectedDossier,
        signalOutcomes,
        markersFilter,
        showFiltered,
        compact,
      });
      markersBySecRef.current = bySec;
      markersRef.current.setMarkers(markers);
    }

    if (candles.length > 0 && lastFittedKeyRef.current !== resetKey) {
      chart.timeScale().fitContent();
      lastFittedKeyRef.current = resetKey;
    }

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
  }, [
    candles,
    emaSeries,
    showEmas,
    showStructureOverlay,
    timeframe,
    resetKey,
    magnets,
    dossiers,
    selectedDossier,
    signalOutcomes,
    markersFilter,
    showFiltered,
  ]);

  const activeDrawer = useMemo(() => {
    if (!selectedDossier || selectedDossier.id === dismissedId) return null;
    return selectedDossier;
  }, [selectedDossier, dismissedId]);

  const drawerOutcome = activeDrawer ? signalOutcomes?.[activeDrawer.id] : undefined;
  const drawerVisibilityTag = formatVisibilityTag(activeDrawer?.visibilityReason);

  return (
    <div className="relative w-full overflow-hidden rounded-xl border border-zinc-800 bg-[#0d1117]">
      <div ref={containerRef} data-testid="price-chart-canvas" className="w-full" />

      {activeDrawer && candles.length > 0 && !loading && (
        <div
          role="dialog"
          aria-label="Selected signal details"
          data-testid="signal-detail-drawer"
          className="absolute inset-x-2 bottom-4 z-20 rounded-xl border border-zinc-700/90 bg-zinc-950/95 p-3 font-mono text-[11px] text-zinc-200 shadow-2xl backdrop-blur-sm sm:inset-x-auto sm:bottom-auto sm:left-3 sm:top-3 sm:w-80"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={
                  activeDrawer.direction === "LONG"
                    ? "rounded bg-emerald-500/20 px-1.5 py-0.5 font-bold text-emerald-300"
                    : "rounded bg-rose-500/20 px-1.5 py-0.5 font-bold text-rose-300"
                }
              >
                {activeDrawer.direction}
              </span>
              {activeDrawer.setupGrade && (
                <span className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[10px] font-bold text-zinc-100">
                  {activeDrawer.setupGrade}
                  {activeDrawer.convictionScore !== undefined
                    ? ` ${activeDrawer.convictionScore}`
                    : ""}
                </span>
              )}
              {(activeDrawer.playbookId || activeDrawer.setupArchetype) && (
                <span className="rounded bg-cyan-500/15 px-1.5 py-0.5 text-[10px] text-cyan-300">
                  {(activeDrawer.playbookId ?? activeDrawer.setupArchetype)
                    ?.replace(/_/g, " ")
                    .slice(0, 22)}
                </span>
              )}
              {drawerVisibilityTag && (
                <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-300">
                  {drawerVisibilityTag}
                </span>
              )}
            </div>
            <button
              type="button"
              aria-label="Close signal details"
              onClick={() => {
                setDismissedId(activeDrawer.id);
                onSelectDossier?.(null);
              }}
              className="rounded p-0.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="mt-2 grid grid-cols-3 gap-1.5 rounded-lg bg-zinc-900/80 px-2 py-1.5 text-[10px]">
            <div>
              <div className="text-zinc-500">
                {(activeDrawer.entryType ?? "MARKET") === "LIMIT" ? "LIMIT" : "MARKET"}
              </div>
              <div className="font-semibold text-zinc-100">
                {activeDrawer.intendedEntry.toFixed(2)}
              </div>
            </div>
            <div>
              <div className="text-rose-400/80">SL</div>
              <div className="font-semibold text-rose-300">{activeDrawer.stopLoss.toFixed(2)}</div>
            </div>
            <div>
              <div className="text-emerald-400/80">TP ({activeDrawer.netRR}R)</div>
              <div className="font-semibold text-emerald-300">
                {activeDrawer.takeProfit.toFixed(2)}
              </div>
            </div>
          </div>

          <div className="mt-2 space-y-1 text-[10px] text-zinc-400">
            <div className="flex items-center justify-between">
              <span>Trigger: {formatUtcShort(activeDrawer.triggerCandleTime)}</span>
              <span>
                {drawerOutcome?.fillTime ? `Fill: ${formatUtcShort(drawerOutcome.fillTime)}` : "Unfilled"}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span>
                {drawerOutcome?.exitTime ? `Exit: ${formatUtcShort(drawerOutcome.exitTime)}` : "Open / Pending"}
              </span>
              <span
                className={
                  (drawerOutcome?.netR ?? 0) > 0
                    ? "font-semibold text-emerald-300"
                    : (drawerOutcome?.netR ?? 0) < 0
                      ? "font-semibold text-rose-300"
                      : "text-zinc-300"
                }
              >
                {drawerOutcome
                  ? `${drawerOutcome.simStatus}${
                      drawerOutcome.netR !== null
                        ? ` (${drawerOutcome.netR >= 0 ? "+" : ""}${drawerOutcome.netR.toFixed(2)}R)`
                        : ""
                    }`
                  : activeDrawer.outcome}
              </span>
            </div>
            {activeDrawer.psychologyContext && (
              <div className="flex items-center justify-between text-zinc-300">
                <span>
                  DR {(activeDrawer.psychologyContext.dealingRangePos * 100).toFixed(0)}% • ADR{" "}
                  {(activeDrawer.psychologyContext.adrUsedPct * 100).toFixed(0)}%
                </span>
                <span>EMA {activeDrawer.psychologyContext.ema20DistAtr.toFixed(2)} ATR</span>
              </div>
            )}
            {drawerOutcome?.standaloneOutcome && (
              <div className="rounded bg-zinc-900/90 px-1.5 py-1 text-[10px] text-amber-200/90">
                Counterfactual: {drawerOutcome.standaloneOutcome.simStatus}
                {drawerOutcome.standaloneOutcome.netR !== null
                  ? ` (${drawerOutcome.standaloneOutcome.netR >= 0 ? "+" : ""}${drawerOutcome.standaloneOutcome.netR.toFixed(2)}R)`
                  : ""}
              </div>
            )}
            {activeDrawer.softMagnetWarning && (
              <div className="rounded bg-amber-500/10 px-1.5 py-1 text-[10px] text-amber-300">
                {activeDrawer.softMagnetWarning}
              </div>
            )}
            {onOpenThesis && (
              <button
                type="button"
                onClick={() => onOpenThesis(activeDrawer)}
                className="mt-1.5 w-full rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1.5 font-sans text-[11px] font-semibold text-emerald-200 transition hover:bg-emerald-500/25"
              >
                Open 6-Point Trade Thesis
              </button>
            )}
          </div>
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
