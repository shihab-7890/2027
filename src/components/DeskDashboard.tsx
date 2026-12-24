"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  Candle,
  EngineSnapshot,
  HumanDecision,
  Instrument,
  Timeframe,
  TradeDossier,
  TradeOutcome,
  TradingMode,
} from "@/core/types";
import {
  Activity,
  AlertTriangle,
  Calendar,
  CheckCircle2,
  Cpu,
  Download,
  Info,
  Layers,
  Loader2,
  RefreshCw,
  Target,
  X,
} from "lucide-react";
import { BacktestPanel } from "./BacktestPanel";
import { DossierInbox } from "./DossierInbox";
import { PriceChart } from "./PriceChart";

interface JournalStats {
  totalDossiers: number;
  pendingCount: number;
  approvedCount: number;
  vetoedCount: number;
  allClosed: { total: number; wins: number; losses: number; winRatePct: number; totalR: number };
  humanApprovedClosed: {
    total: number;
    wins: number;
    losses: number;
    winRatePct: number;
    totalR: number;
  };
}

interface FetchReport {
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

interface RangeAnalysisStats {
  warmupBarsProcessed: number;
  evaluationBarsProcessed: number;
  totalBarsProcessed: number;
  activeRegimeEvaluations: number;
  blockedBySession: number;
  blockedByAtr: number;
  blockedByNews: number;
  signalsFound: number;
  longSignals: number;
  shortSignals: number;
  analysisDurationMs: number;
}

interface StatusPayload {
  hasFinageKey: boolean;
  mode: string;
  memoryMb: number;
  runs: Record<
    string,
    {
      sourceUsed: "FINAGE_REST" | "DEMO_SIMULATION";
      fetchedAt: number;
      durationMs: number;
      barsAnalyzed: number;
      signalCount: number;
      liveSpread: number | null;
      fetchReport: FetchReport;
      analysisStats: RangeAnalysisStats;
      candidateSummary?: {
        totalCandidates: number;
        rejectedOrBlocked: number;
        confirmed: number;
      };
    }
  >;
  journalStats: JournalStats;
}

interface AnalyzeResponse {
  instrument: Instrument;
  mode: TradingMode;
  sourceUsed: "FINAGE_REST" | "DEMO_SIMULATION";
  fetchedAt: number;
  durationMs: number;
  barsAnalyzed: number;
  daysRequested: number;
  liveSpread: number | null;
  fetchReport: FetchReport;
  analysisStats: RangeAnalysisStats;
  candidateSummary?: {
    totalCandidates: number;
    rejectedOrBlocked: number;
    confirmed: number;
  };
  snapshot: EngineSnapshot;
  candlesByTf: Record<Timeframe, Candle[]>;
  signals: TradeDossier[];
  journalStats: JournalStats;
}

const PRESET_RANGES = [3, 5, 7, 14, 30] as const;

function todayUtcString(): string {
  return new Date().toISOString().slice(0, 10);
}

function shiftUtcDays(iso: string, delta: number): string {
  const ms = Date.parse(`${iso}T00:00:00Z`);
  return new Date(ms + delta * 86_400_000).toISOString().slice(0, 10);
}

export function DeskDashboard() {
  const [instrument, setInstrument] = useState<Instrument>("XAUUSD");
  const [mode, setMode] = useState<TradingMode>("SCALP");
  const [tf, setTf] = useState<Timeframe>("5m");
  const [days, setDays] = useState<number>(7);
  const [useCustomDates, setUseCustomDates] = useState(false);
  const [startDate, setStartDate] = useState<string>(() => shiftUtcDays(todayUtcString(), -6));
  const [endDate, setEndDate] = useState<string>(() => todayUtcString());
  const [sourceChoice, setSourceChoice] = useState<"AUTO" | "DEMO">("AUTO");
  const [forceRefresh, setForceRefresh] = useState(false);

  const [candlesByTf, setCandlesByTf] = useState<Partial<Record<Timeframe, Candle[]>>>({});
  const [snapshot, setSnapshot] = useState<EngineSnapshot | null>(null);
  const [lastRunMeta, setLastRunMeta] = useState<{
    key: string;
    sourceUsed: "FINAGE_REST" | "DEMO_SIMULATION";
    fetchedAt: number;
    durationMs: number;
    barsAnalyzed: number;
    liveSpread: number | null;
    fetchReport: FetchReport;
    analysisStats: RangeAnalysisStats;
    candidateSummary?: {
      totalCandidates: number;
      rejectedOrBlocked: number;
      confirmed: number;
    };
    signalIds: Set<string>;
  } | null>(null);

  const [dossiers, setDossiers] = useState<TradeDossier[]>([]);
  const [selectedDossierId, setSelectedDossierId] = useState<string | null>(null);
  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [analyzing, setAnalyzing] = useState(false);
  const [downloadingReport, setDownloadingReport] = useState<"md" | "json" | null>(null);
  const [analyzePhase, setAnalyzePhase] = useState("");
  const [analyzeElapsedSec, setAnalyzeElapsedSec] = useState(0);
  const [lastSuccessNotice, setLastSuccessNotice] = useState<string | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);

  const loadPersisted = useCallback(async () => {
    try {
      const [dRes, sRes] = await Promise.all([
        fetch("/api/dossiers"),
        fetch("/api/status"),
      ]);
      if (!dRes.ok || !sRes.ok) return;
      const [dJson, sJson] = (await Promise.all([
        dRes.json(),
        sRes.json(),
      ])) as [{ dossiers: TradeDossier[]; stats: JournalStats }, StatusPayload];
      setDossiers(dJson.dossiers);
      setStatus(sJson);
    } catch {
      // Initial silent check — user can still trigger Fetch & Analyze
    } finally {
      setInitialLoading(false);
    }
  }, []);

  // Load persisted SQLite signals & status once on mount (zero external API calls)
  useEffect(() => {
    void loadPersisted();
  }, [loadPersisted]);

  // Load already-cached timeframe candles from memory when switching instrument/mode (zero Finage calls)
  const loadCachedView = useCallback(
    async (inst: Instrument, m: TradingMode, t: Timeframe, replaceAll = false) => {
      try {
        const res = await fetch(`/api/candles?instrument=${inst}&mode=${m}&tf=${t}`);
        if (!res.ok) return;
        const json = (await res.json()) as {
          cached: boolean;
          candles: Candle[];
          snapshot: EngineSnapshot | null;
        };
        if (json.cached) {
          setCandlesByTf((prev) => (replaceAll ? { [t]: json.candles } : { ...prev, [t]: json.candles }));
          setSnapshot(json.snapshot);
        } else {
          setCandlesByTf({});
          setSnapshot(null);
        }
      } catch {
        // Ignore cache lookup failure
      }
    },
    []
  );

  async function handleFetchAndAnalyze(overrideInst?: Instrument, overrideMode?: TradingMode) {
    const targetInst = overrideInst ?? instrument;
    const targetMode = overrideMode ?? mode;
    const startedAt = Date.now();
    const useDemo = sourceChoice === "DEMO" || !status?.hasFinageKey;
    const spanLabel = useCustomDates ? `${startDate} → ${endDate}` : `${days}D`;
    setAnalyzing(true);
    setFetchError(null);
    setLastSuccessNotice(null);
    setAnalyzeElapsedSec(0);
    setAnalyzePhase(
      useDemo
        ? `Generating ${targetInst} (${spanLabel}) + warmup demo candles…`
        : `Fetching 5-day chunks for ${targetInst} (${spanLabel}) + warmup…`
    );

    const timer = window.setInterval(() => {
      const elapsed = Math.floor((Date.now() - startedAt) / 1000);
      setAnalyzeElapsedSec(elapsed);
      if (elapsed >= 1) {
        setAnalyzePhase("Running full start-to-end 4-Layer candle-by-candle analysis…");
      }
    }, 500);

    try {
      const payload = useCustomDates
        ? {
            instrument: targetInst,
            mode: targetMode,
            startDate,
            endDate,
            source: sourceChoice,
            forceRefresh,
          }
        : {
            instrument: targetInst,
            mode: targetMode,
            days,
            source: sourceChoice,
            forceRefresh,
          };

      const res = await fetch("/api/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `Analyze failed (HTTP ${res.status})`);
      }

      setAnalyzePhase("Updating full-window chart overlays & persisted Signal List…");
      const json = (await res.json()) as AnalyzeResponse;
      setCandlesByTf(json.candlesByTf);
      setSnapshot(json.snapshot);
      setLastRunMeta({
        key: `${json.instrument}:${json.mode}`,
        sourceUsed: json.sourceUsed,
        fetchedAt: json.fetchedAt,
        durationMs: json.durationMs,
        barsAnalyzed: json.barsAnalyzed,
        liveSpread: json.liveSpread,
        fetchReport: json.fetchReport,
        analysisStats: json.analysisStats,
        candidateSummary: json.candidateSummary,
        signalIds: new Set(json.signals.map((s) => s.id)),
      });

      const sourceLabel =
        json.sourceUsed === "FINAGE_REST" ? "FINAGE REST" : "DEMO SIMULATION";
      const sigWord = json.signals.length === 1 ? "signal" : "signals";
      setLastSuccessNotice(
        `Analyzed ${json.analysisStats.evaluationBarsProcessed.toLocaleString()} eval + ${json.analysisStats.warmupBarsProcessed.toLocaleString()} warmup bars across ${json.fetchReport.totalChunks} chunk(s) in ${json.durationMs} ms • ${json.signals.length} ${sigWord} (${sourceLabel})`
      );

      // Refresh full persisted SQLite Signal List & status
      await loadPersisted();
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : "Failed to fetch & analyze market data.");
    } finally {
      window.clearInterval(timer);
      setAnalyzePhase("");
      setAnalyzing(false);
    }
  }

  async function handleDecision(id: string, decision: HumanDecision) {
    try {
      const res = await fetch(`/api/dossiers/${encodeURIComponent(id)}/decision`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision }),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        setFetchError(errBody.error || `Failed to save decision (HTTP ${res.status}).`);
        return;
      }
      setFetchError(null);
      await loadPersisted();
    } catch {
      setFetchError("Network error while saving human veto decision.");
    }
  }

  async function handleOutcome(id: string, outcome: TradeOutcome, realizedR: number) {
    try {
      const res = await fetch(`/api/dossiers/${encodeURIComponent(id)}/outcome`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ outcome, realizedR }),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        setFetchError(errBody.error || `Failed to log paper outcome (HTTP ${res.status}).`);
        return;
      }
      setFetchError(null);
      await loadPersisted();
    } catch {
      setFetchError("Network error while logging paper outcome.");
    }
  }

  async function handleDownloadReport(format: "md" | "json" = "md") {
    if (downloadingReport) return;
    setDownloadingReport(format);
    setFetchError(null);
    try {
      const res = await fetch(
        `/api/report?instrument=${encodeURIComponent(instrument)}&mode=${encodeURIComponent(mode)}&format=${format}`
      );
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `Report download failed (HTTP ${res.status})`);
      }
      const disposition = res.headers.get("Content-Disposition") || "";
      const match = disposition.match(/filename="([^"]+)"/);
      const filename = match?.[1] ?? `finage-deep-report-${instrument}-${mode}.${format}`;

      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : "Failed to download deep report.");
    } finally {
      setDownloadingReport(null);
    }
  }

  const activeCandles = candlesByTf[tf] ?? [];
  const activeRunKey = `${instrument}:${mode}`;
  const currentRunMeta = lastRunMeta?.key === activeRunKey ? lastRunMeta : null;
  const cachedStatusRun = status?.runs?.[activeRunKey];

  const filteredDossiers = useMemo(
    () => dossiers.filter((d) => d.instrument === instrument),
    [dossiers, instrument]
  );

  const selectedDossier = useMemo(
    () => dossiers.find((d) => d.id === selectedDossierId) ?? null,
    [dossiers, selectedDossierId]
  );

  const regime = snapshot?.regime;
  const displayedSource = currentRunMeta?.sourceUsed ?? cachedStatusRun?.sourceUsed ?? null;
  const displayedSpread = currentRunMeta?.liveSpread ?? cachedStatusRun?.liveSpread ?? null;
  const displayedFetchedAt = currentRunMeta?.fetchedAt ?? cachedStatusRun?.fetchedAt ?? null;
  const displayedBars = currentRunMeta?.barsAnalyzed ?? cachedStatusRun?.barsAnalyzed ?? null;
  const displayedDuration = currentRunMeta?.durationMs ?? cachedStatusRun?.durationMs ?? null;
  const displayedFetchReport = currentRunMeta?.fetchReport ?? cachedStatusRun?.fetchReport ?? null;
  const displayedAnalysisStats = currentRunMeta?.analysisStats ?? cachedStatusRun?.analysisStats ?? null;
  const displayedCandidateSummary =
    currentRunMeta?.candidateSummary ?? cachedStatusRun?.candidateSummary ?? null;

  return (
    <div className="mx-auto max-w-[1480px] space-y-5 p-4 md:p-6">
      {/* Header */}
      <header className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-zinc-800 bg-zinc-950/85 px-5 py-3.5">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
            <Layers className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-base font-bold tracking-tight text-zinc-100">
              Finage Desk <span className="text-emerald-400">Co-Pilot</span>
            </h1>
            <p className="text-xs text-zinc-500">
              4-Layer Human-Desk Architecture • On-Demand Fetch &amp; Analyze • Veto Inbox
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span
            className={`rounded-md border px-2.5 py-1 font-mono ${
              displayedSource === "FINAGE_REST"
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                : displayedSource === "DEMO_SIMULATION"
                ? "border-amber-500/40 bg-amber-500/10 text-amber-300"
                : "border-zinc-800 bg-zinc-900 text-zinc-400"
            }`}
          >
            {displayedSource === "FINAGE_REST"
              ? "FINAGE REST"
              : displayedSource === "DEMO_SIMULATION"
              ? "DEMO SIMULATION"
              : status?.hasFinageKey
              ? "READY (FINAGE KEY SET)"
              : "READY (DEMO MODE)"}
          </span>

          {displayedSpread !== null && (
            <span className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 font-mono text-zinc-300">
              Spread {displayedSpread.toFixed(2)}
            </span>
          )}

          <span className="flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 font-mono text-zinc-400">
            <Cpu className="h-3.5 w-3.5 text-sky-400" />
            Heap {status?.memoryMb ?? 0} MB
          </span>
        </div>
      </header>

      {fetchError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-300"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>{fetchError}</span>
          </div>
          <button
            type="button"
            onClick={() => setFetchError(null)}
            aria-label="Dismiss error"
            className="rounded p-1 text-rose-300/80 transition hover:bg-rose-500/20 hover:text-rose-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {!initialLoading && status && !status.hasFinageKey && (
        <div className="flex items-center gap-2 rounded-xl border border-sky-500/30 bg-sky-500/10 px-4 py-2 text-xs text-sky-200">
          <Info className="h-4 w-4 shrink-0 text-sky-400" />
          <span>
            <strong>Demo Simulation Mode active.</strong> To pull live Finage market data, add{" "}
            <code className="rounded bg-sky-950/80 px-1.5 py-0.5 font-mono text-[11px] text-sky-300">
              FINAGE_API_KEY
            </code>{" "}
            in <strong>Settings → Secrets</strong> and refresh.
          </span>
        </div>
      )}

      {/* On-Demand Control Toolbar */}
      <section className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-950/70 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {/* Instrument */}
            {(["XAUUSD", "BTCUSD"] as Instrument[]).map((inst) => (
              <button
                key={inst}
                type="button"
                onClick={() => {
                  setInstrument(inst);
                  setSelectedDossierId(null);
                  void loadCachedView(inst, mode, tf, true);
                }}
                className={`rounded-lg px-3.5 py-1.5 font-mono text-xs font-semibold transition ${
                  instrument === inst
                    ? "bg-zinc-100 text-zinc-950"
                    : "bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                }`}
              >
                {inst}
              </button>
            ))}

            <div className="mx-0.5 h-5 w-px bg-zinc-800" />

            {/* Mode */}
            {(["SCALP", "SWING"] as TradingMode[]).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => {
                  const defaultTf: Timeframe = m === "SCALP" ? "5m" : "15m";
                  setMode(m);
                  setTf(defaultTf);
                  setDays(m === "SCALP" ? 7 : 14);
                  setSelectedDossierId(null);
                  void loadCachedView(instrument, m, defaultTf, true);
                }}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                  mode === m
                    ? "border border-emerald-500/40 bg-emerald-500/20 text-emerald-300"
                    : "bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                }`}
              >
                {m} <span className="text-[10px] opacity-75">{m === "SCALP" ? "(15m/5m)" : "(1h/15m)"}</span>
              </button>
            ))}

            <div className="mx-0.5 h-5 w-px bg-zinc-800" />

            {/* Range Preset Pills + Custom UTC Date Toggle */}
            <div className="flex flex-wrap items-center gap-1">
              {PRESET_RANGES.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => {
                    setUseCustomDates(false);
                    setDays(preset);
                  }}
                  className={`rounded-md px-2.5 py-1.5 font-mono text-xs transition ${
                    !useCustomDates && days === preset
                      ? "bg-sky-500/20 text-sky-300 border border-sky-500/40"
                      : "bg-zinc-900 text-zinc-400 hover:text-zinc-200 border border-transparent"
                  }`}
                >
                  {preset}D
                </button>
              ))}
              <button
                type="button"
                onClick={() => setUseCustomDates((prev) => !prev)}
                className={`flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs transition ${
                  useCustomDates
                    ? "bg-sky-500/20 text-sky-300 border border-sky-500/40"
                    : "bg-zinc-900 text-zinc-400 hover:text-zinc-200 border border-transparent"
                }`}
              >
                <Calendar className="h-3.5 w-3.5" />
                Custom
              </button>
            </div>

            <div className="mx-0.5 h-5 w-px bg-zinc-800" />

            {/* Source */}
            <label className="flex items-center gap-1.5 text-xs text-zinc-400">
              Source
              <select
                value={sourceChoice}
                onChange={(e) => setSourceChoice(e.target.value as "AUTO" | "DEMO")}
                className="rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200"
              >
                <option value="AUTO">
                  Auto ({status?.hasFinageKey ? "Finage Live" : "Demo — key unset"})
                </option>
                <option value="DEMO">Demo</option>
              </select>
            </label>

            <label className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900/70 px-2.5 py-1.5 text-xs text-zinc-400 hover:text-zinc-200">
              <input
                type="checkbox"
                checked={forceRefresh}
                onChange={(e) => setForceRefresh(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-zinc-600 bg-zinc-950 accent-emerald-500"
              />
              Force Refresh
            </label>
          </div>

          {/* Primary Fetch & Analyze Button */}
          <div className="flex flex-wrap items-center gap-3">
            {displayedFetchedAt && (
              <div className="text-right font-mono text-[11px] text-zinc-500">
                <div>
                  Fetched {new Date(displayedFetchedAt).toISOString().slice(11, 19)}Z
                </div>
                <div>
                  {displayedBars?.toLocaleString() ?? 0} bars • {displayedDuration ?? 0} ms
                </div>
              </div>
            )}

            <button
              type="button"
              onClick={() => void handleFetchAndAnalyze()}
              disabled={analyzing}
              className="flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-emerald-500 disabled:opacity-60"
            >
              {analyzing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4" />
              )}
              {analyzing ? "Fetching 5-day chunks & analyzing..." : "Fetch & Analyze"}
            </button>
          </div>
        </div>

        {/* Expandable Custom UTC Date Range Picker */}
        {useCustomDates && (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-sky-500/25 bg-sky-500/5 px-3.5 py-2.5 text-xs text-zinc-300">
            <span className="font-medium text-sky-300">Custom UTC Range (max 90D):</span>
            <label className="flex items-center gap-1.5 text-zinc-400">
              Start
              <input
                type="date"
                value={startDate}
                max={endDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono text-xs text-zinc-100"
              />
            </label>
            <span className="text-zinc-600">→</span>
            <label className="flex items-center gap-1.5 text-zinc-400">
              End
              <input
                type="date"
                value={endDate}
                min={startDate}
                max={todayUtcString()}
                onChange={(e) => setEndDate(e.target.value)}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono text-xs text-zinc-100"
              />
            </label>
            <span className="text-[11px] text-zinc-500">
              Includes automatic +{mode === "SCALP" ? 4 : 10}d indicator warmup
            </span>
          </div>
        )}

        {/* Timeframe Switcher + Layer 1 & 2 Telemetry */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800/80 pt-3">
          <div className="flex flex-wrap items-center gap-1">
            <span className="mr-1.5 text-[11px] text-zinc-500">TF:</span>
            {(["1m", "5m", "15m", "1h", "4h", "1d"] as Timeframe[]).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => {
                  setTf(t);
                  if (!candlesByTf[t] && snapshot) {
                    void loadCachedView(instrument, mode, t);
                  }
                }}
                className={`rounded px-2.5 py-1 font-mono text-xs transition ${
                  tf === t
                    ? "bg-zinc-800 text-zinc-100"
                    : "text-zinc-500 hover:bg-zinc-900 hover:text-zinc-300"
                }`}
              >
                {t}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs">
            <div className="flex items-center gap-1.5">
              <Activity className="h-3.5 w-3.5 text-zinc-500" />
              <span className="text-zinc-500">Gate:</span>
              <span
                className={`rounded px-2 py-0.5 font-mono font-medium ${
                  regime?.allowed
                    ? "bg-emerald-500/15 text-emerald-400"
                    : regime
                    ? "bg-amber-500/15 text-amber-300"
                    : "bg-zinc-900 text-zinc-500"
                }`}
              >
                {regime?.reason ?? "NOT_ANALYZED"}
              </span>
            </div>
            <span className="text-zinc-500">
              Bias: <strong className="text-zinc-200">{snapshot?.bias ?? "-"}</strong>
            </span>
            <span className="font-mono text-zinc-500">
              ATR:{" "}
              <strong className="text-zinc-200">
                {regime?.atrRatio !== null && regime?.atrRatio !== undefined
                  ? `${regime.atrRatio.toFixed(2)}x`
                  : "-"}
              </strong>
            </span>
            <span className="font-mono text-zinc-500">
              Magnets:{" "}
              <strong className="text-sky-400">{snapshot?.magnets.length ?? 0}/6</strong>
            </span>
          </div>
        </div>
      </section>

      {/* Live Fetch & Analyze Progress Banner */}
      {analyzing && (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200"
        >
          <div className="flex items-center gap-2.5">
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-emerald-400" />
            <span>
              <strong>Analyzing {instrument} ({mode})…</strong>{" "}
              <span className="text-emerald-200/85">
                {analyzePhase || "Running 4-Layer Sweep, Regime & Magnet analysis…"}
              </span>
            </span>
          </div>
          <span className="font-mono text-[11px] text-emerald-300/90">
            {analyzeElapsedSec}s elapsed
          </span>
        </div>
      )}

      {/* Pipeline Telemetry Banner (Post-Fetch Chunk & Start-to-End Report) */}
      {displayedFetchReport && displayedAnalysisStats && !analyzing && (
        <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`rounded border px-2 py-0.5 font-mono text-[11px] font-semibold ${
                  displayedSource === "FINAGE_REST"
                    ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                    : "border-amber-500/40 bg-amber-500/10 text-amber-300"
                }`}
              >
                {displayedSource === "FINAGE_REST" ? "FINAGE REST" : "DEMO"}
              </span>
              <span className="font-mono text-zinc-200">
                {displayedFetchReport.totalChunks} chunks × 5d •{" "}
                <strong className="text-emerald-400">
                  {displayedFetchReport.chunksFetchedFromApi} API
                </strong>{" "}
                /{" "}
                <strong className="text-sky-400">
                  {displayedFetchReport.chunksReusedFromCache} Cache
                </strong>
              </span>
              <span className="text-zinc-600">|</span>
              <span className="font-mono text-zinc-300">
                {displayedFetchReport.totalMerged1mBars.toLocaleString()} merged 1m
              </span>
              <span className="text-zinc-600">|</span>
              <span className="font-mono text-zinc-300">
                {displayedAnalysisStats.warmupBarsProcessed.toLocaleString()} warmup +{" "}
                {displayedAnalysisStats.evaluationBarsProcessed.toLocaleString()} eval
              </span>
              <span className="text-zinc-600">|</span>
              <span className="font-mono text-zinc-200">
                {displayedAnalysisStats.signalsFound} signals (
                <span className="text-emerald-400">{displayedAnalysisStats.longSignals}L</span>/
                <span className="text-rose-400">{displayedAnalysisStats.shortSignals}S</span>)
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-zinc-400">
              {displayedCandidateSummary && (
                <span className="rounded bg-zinc-900 px-2 py-0.5 text-zinc-300">
                  {displayedCandidateSummary.totalCandidates} sweeps ({displayedCandidateSummary.rejectedOrBlocked} filtered)
                </span>
              )}
              <span>
                {displayedFetchReport.analysisStartIso} → {displayedFetchReport.analysisEndIso}
              </span>
              <span>{displayedDuration ?? 0} ms</span>
              <button
                type="button"
                onClick={() => void handleDownloadReport("md")}
                disabled={downloadingReport !== null}
                className="flex items-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 font-sans text-[11px] font-semibold text-emerald-300 transition hover:bg-emerald-500/25 disabled:opacity-60"
              >
                {downloadingReport === "md" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                Download Deep Report
              </button>
              <button
                type="button"
                onClick={() => void handleDownloadReport("json")}
                disabled={downloadingReport !== null}
                title="Download structured JSON diagnostic report"
                className="rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono text-[11px] text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100 disabled:opacity-60"
              >
                {downloadingReport === "json" ? "..." : ".json"}
              </button>
              {lastSuccessNotice && (
                <button
                  type="button"
                  onClick={() => setLastSuccessNotice(null)}
                  aria-label="Dismiss run summary"
                  className="rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          {displayedFetchReport.failedChunks.length > 0 && (
            <div className="flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-200">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
              <span>
                Partial chunk failures ({displayedFetchReport.failedChunks.length}):{" "}
                <span className="font-mono">{displayedFetchReport.failedChunks.join(", ")}</span>.
                Click Fetch &amp; Analyze with Force Refresh to retry missing ranges.
              </span>
            </div>
          )}

          {lastSuccessNotice && !fetchError && (
            <div className="flex items-center gap-1.5 text-[11px] text-emerald-300/90">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
              <span>{lastSuccessNotice}</span>
            </div>
          )}
        </div>
      )}

      {/* Armed Sweep Alert Banner */}
      {snapshot?.pendingSweep && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200">
          <div className="flex items-center gap-2">
            <Target className="h-4 w-4 text-amber-400" />
            <span>
              <strong>ARMED SWEEP ({snapshot.pendingSweep.direction}):</strong> Swept{" "}
              <span className="font-mono">{snapshot.pendingSweep.magnet.kind}</span> @{" "}
              <span className="font-mono">{snapshot.pendingSweep.magnet.price.toFixed(2)}</span> —
              watching for displacement close beyond{" "}
              <span className="font-mono">{snapshot.pendingSweep.shiftLevel.toFixed(2)}</span>
            </span>
          </div>
          <span className="font-mono text-[11px] text-amber-300/80">
            Slot {snapshot.pendingSweep.triggerBarsElapsed}/
            {snapshot.pendingSweep.expiresAfterTriggerBars}
          </span>
        </div>
      )}

      {/* Main Grid: Chart + Signal List (Layer 4 Human Veto Desk) */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="space-y-4 lg:col-span-8">
          <PriceChart
            candles={activeCandles}
            timeframe={tf}
            resetKey={`${instrument}:${mode}:${tf}:${displayedFetchedAt ?? 0}`}
            magnets={snapshot?.magnets ?? []}
            dossiers={filteredDossiers}
            selectedDossier={selectedDossier}
            emptyCta={`Select ${instrument} (${mode}) and click Fetch & Analyze to pull candles and run 4-Layer analysis.`}
            loading={analyzing}
            loadingLabel={`Analyzing ${instrument} (${mode})`}
            loadingSublabel={
              analyzePhase || "Fetching candles and running 4-Layer quantitative analysis…"
            }
          />

          {/* Active Magnets Strip */}
          {snapshot && snapshot.magnets.length > 0 && (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-6">
              {snapshot.magnets.map((m) => (
                <div
                  key={m.id}
                  className="rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2 font-mono text-xs"
                >
                  <div className={m.side === "HIGH" ? "text-amber-400" : "text-sky-400"}>
                    {m.kind}
                  </div>
                  <div className="mt-0.5 text-sm font-semibold text-zinc-100">
                    {m.price.toFixed(2)}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Journal Summary Comparison */}
          {status?.journalStats && (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3.5">
                <div className="text-[11px] text-zinc-500">Awaiting Human Veto</div>
                <div className="mt-1 font-mono text-xl font-bold text-amber-300">
                  {status.journalStats.pendingCount}
                </div>
              </div>
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3.5">
                <div className="text-[11px] text-zinc-500">Approved / Vetoed</div>
                <div className="mt-1 font-mono text-xl font-bold text-zinc-100">
                  {status.journalStats.approvedCount} / {status.journalStats.vetoedCount}
                </div>
              </div>
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3.5">
                <div className="text-[11px] text-zinc-500">Human-Approved Win Rate</div>
                <div className="mt-1 font-mono text-xl font-bold text-emerald-400">
                  {status.journalStats.humanApprovedClosed.winRatePct}%
                </div>
                <div className="mt-0.5 font-mono text-[10px] text-zinc-500">
                  {status.journalStats.humanApprovedClosed.wins}W /{" "}
                  {status.journalStats.humanApprovedClosed.losses}L
                </div>
              </div>
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3.5">
                <div className="text-[11px] text-zinc-500">Human-Approved Net R</div>
                <div className="mt-1 font-mono text-xl font-bold text-zinc-100">
                  {status.journalStats.humanApprovedClosed.totalR >= 0 ? "+" : ""}
                  {status.journalStats.humanApprovedClosed.totalR}R
                </div>
                <div className="mt-0.5 font-mono text-[10px] text-zinc-500">
                  All closed: {status.journalStats.allClosed.totalR >= 0 ? "+" : ""}
                  {status.journalStats.allClosed.totalR}R
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Right Column: Signal List / Layer 4 Human Veto Desk */}
        <aside className="space-y-3 lg:col-span-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-zinc-100">
              Signal List — Layer 4 Veto Desk
            </h2>
            <span className="text-[11px] text-zinc-500">Click to focus chart</span>
          </div>
          <DossierInbox
            dossiers={dossiers}
            runSignalIds={currentRunMeta?.signalIds ?? null}
            selectedId={selectedDossierId}
            loading={initialLoading || analyzing}
            loadingText={
              analyzing
                ? "Scanning candles for Layer 1–3 signals…"
                : "Loading saved Signal List from SQLite…"
            }
            onSelect={(d) => {
              setSelectedDossierId(d.id);
              if (d.instrument !== instrument || d.mode !== mode) {
                const nextTf: Timeframe = d.mode !== mode ? (d.mode === "SCALP" ? "5m" : "15m") : tf;
                setInstrument(d.instrument);
                setMode(d.mode);
                setTf(nextTf);
                void loadCachedView(d.instrument, d.mode, nextTf, true);
              }
            }}
            onDecision={handleDecision}
            onOutcome={handleOutcome}
          />
        </aside>
      </div>

      {/* Stage 1 Built-In Fast Backtester */}
      <BacktestPanel instrument={instrument} mode={mode} />
    </div>
  );
}
