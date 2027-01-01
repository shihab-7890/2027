"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getProductionProfile, resolveScalpProfile } from "@/core/production-profiles";
import { isXauMarketClosedUtc } from "@/core/regime-gate";
import { computeMaxDrawdownR, computeMedian, computeWilson95 } from "@/core/sim-helpers";
import {
  buildTradeThesisFromCandidate,
  buildTradeThesisFromDossier,
  classifyAmdPhase,
  type TradeThesisModel,
} from "@/core/trade-thesis";
import {
  formatDstRolloverCountdown,
  type HumanVetoScorecard,
} from "@/core/phase4-reconciliation";
import { formatMacroGuardStatus } from "@/core/macro-calendar";
import type { WeightedPortfolioSummaryStats } from "@/core/report-builder";
import type {
  AutoApprovePolicy,
  Candle,
  CandidateAuditRecord,
  CostPreset,
  EngineSnapshot,
  HumanDecision,
  Instrument,
  NewsBlackoutCoverage,
  PlaybookId,
  ScalpModel,
  Timeframe,
  TradeDossier,
  TradeOutcome,
  TradingMode,
} from "@/core/types";
import {
  Activity,
  AlertTriangle,
  Brain,
  Calendar,
  CheckCircle2,
  Cpu,
  Download,
  Info,
  Layers,
  Loader2,
  Radar,
  RefreshCw,
  ShieldCheck,
  Target,
  Trash2,
  X,
} from "lucide-react";
import {
  collectActiveRunKeepIds,
  mergeDossiersById,
  profileRunKey,
  replaceProfileDossiers,
  selectInboxDossiers,
  type InboxScope,
} from "@/lib/desk-run-utils";
import { DossierInbox } from "./DossierInbox";
import { PriceChart, type ChartEmaSeries, type ChartSignalOutcome } from "./PriceChart";
import { SignalHistoryView } from "./SignalHistoryView";
import { TradeThesisCard } from "./TradeThesisCard";

interface JournalStats {
  totalDossiers: number;
  pendingCount: number;
  approvedCount: number;
  vetoedCount: number;
  allClosed: {
    total: number;
    wins: number;
    losses: number;
    breakevens?: number;
    winRatePct: number;
    totalR: number;
    expectancyR?: number;
    profitFactor?: number;
  };
  humanApprovedClosed: {
    total: number;
    wins: number;
    losses: number;
    breakevens?: number;
    winRatePct: number;
    totalR: number;
    expectancyR?: number;
    profitFactor?: number;
    manualClosed?: number;
    simClosed?: number;
    unfilled?: number;
  };
  humanVetoScorecard?: HumanVetoScorecard;
  mtdPnlR?: number;
  mtdLadderMult?: 1 | 0.75 | 0.5 | 0.25;
  mtdLadderTier?: string;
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
  newsCalendarCoverage?: NewsBlackoutCoverage;
  signalsFound: number;
  longSignals: number;
  shortSignals: number;
  analysisDurationMs: number;
}

interface CachedInstrumentSummary {
  barCount: number;
  firstIso: string | null;
  lastIso: string | null;
  maxTimeMs: number | null;
}

interface StatusPayload {
  hasFinageKey: boolean;
  mode: string;
  memoryMb: number;
  cachedInstruments?: Record<Instrument, CachedInstrumentSummary>;
  runs: Record<
    string,
    {
      sourceUsed: "FINAGE_REST" | "DEMO_SIMULATION";
      fetchedAt: number;
      durationMs: number;
      barsAnalyzed: number;
      signalCount: number;
      liveSpread: number | null;
      newsStatus?: "ACTIVE" | "MISSING" | "DISABLED";
      strategyProfile?: {
        key: string;
        status: string;
        badgeLabel: string;
        scalpVariant?: ScalpModel;
        costPreset?: CostPreset;
      };
      fetchReport: FetchReport;
      analysisStats: RangeAnalysisStats;
      candidateSummary?: {
        totalCandidates: number;
        rejectedOrBlocked: number;
        confirmed: number;
      };
      blockedCandidates?: CandidateAuditRecord[];
      latestCandleTime?: number | null;
    }
  >;
  journalStats: JournalStats;
}

interface PortfolioSummaryStats {
  closedTrades: number;
  wins: number;
  losses: number;
  breakevens?: number;
  winRatePct: number;
  wilson95LowPct?: number;
  wilson95HighPct?: number;
  expectancyR: number;
  profitFactor: number;
  totalNetR: number;
  maxDrawdownR?: number;
  medianHoldMinutes?: number;
  partialTp1Count?: number;
  limitOrdersPlaced: number;
  limitOrdersFilled: number;
  limitFillRatePct: number | null;
  skippedWhileBusy: number;
  unfilled: number;
  openAtEnd: number;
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
  blockedCandidates?: CandidateAuditRecord[];
  newsStatus?: "ACTIVE" | "MISSING" | "DISABLED";
  strategyProfile?: {
    key: string;
    status: string;
    badgeLabel: string;
    scalpVariant?: ScalpModel;
    overrides?: { costPreset?: CostPreset };
  };
  portfolioSummary?: PortfolioSummaryStats;
  approvedPortfolioSummary?: PortfolioSummaryStats;
  weightedApprovedSummary?: WeightedPortfolioSummaryStats;
  signalOutcomes?: Record<string, ChartSignalOutcome>;
  snapshot: EngineSnapshot;
  candlesByTf: Record<Timeframe, Candle[]>;
  emaByTf?: Partial<Record<Timeframe, ChartEmaSeries>>;
  signals: TradeDossier[];
  journalStats: JournalStats;
  prunedOldCount?: number;
  latestCandleTime?: number | null;
}

interface DeskScanProfileSummary {
  key: string;
  instrument: Instrument;
  mode: TradingMode;
  sourceUsed: "FINAGE_REST" | "DEMO_SIMULATION";
  badgeLabel: string;
  status: string;
  daysRequested: number;
  signalsTotal: number;
  approvedCount: number;
  signalsPerDay: number;
  filledTradesPerDay: number;
  closedTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  expectancyR: number;
  profitFactor: number;
  totalNetR: number;
}

interface DeskScanProfileRunMeta {
  key: string;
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
  candidateSummary: {
    totalCandidates: number;
    rejectedOrBlocked: number;
    confirmed: number;
  };
  portfolioSummary: PortfolioSummaryStats;
  approvedPortfolioSummary: PortfolioSummaryStats;
  weightedApprovedSummary?: WeightedPortfolioSummaryStats;
  effectiveConfigFingerprint?: string;
  signalOutcomes: Record<string, ChartSignalOutcome>;
  signalIds: string[];
}

interface DeskScanResponse {
  scannedAt: number;
  durationMs: number;
  daysRequested: number;
  profiles: DeskScanProfileSummary[];
  profileRuns?: Record<string, DeskScanProfileRunMeta>;
  combinedSummary: {
    scalpsTotal: number;
    swingsTotal: number;
    combinedScalpsPerDay: number;
    combinedSwingsPerDay: number;
    combinedScalpFilledPerDay: number;
    combinedSwingFilledPerDay: number;
    totalSignals: number;
    approvedCount: number;
    closedTrades: number;
    wins: number;
    losses: number;
    winRatePct: number;
    expectancyR: number;
    profitFactor: number;
    totalNetR: number;
    approvedClosedTrades: number;
    approvedWins: number;
    approvedLosses: number;
    approvedWinRatePct: number;
    approvedNetR: number;
    approvedProfitFactor: number;
  };
  allSignals?: TradeDossier[];
  recentSignals: TradeDossier[];
  signalOutcomes: Record<string, ChartSignalOutcome>;
  journalStats: JournalStats;
}

interface RunMeta {
  key: string;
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
  blockedCandidates?: CandidateAuditRecord[];
  newsStatus?: "ACTIVE" | "MISSING" | "DISABLED";
  portfolioSummary?: PortfolioSummaryStats;
  approvedPortfolioSummary?: PortfolioSummaryStats;
  weightedApprovedSummary?: WeightedPortfolioSummaryStats;
  signalOutcomes?: Record<string, ChartSignalOutcome>;
  signalIds: Set<string>;
  latestCandleTime?: number | null;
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
  const [days, setDays] = useState<number>(14);
  const [useCustomDates, setUseCustomDates] = useState(false);
  const [clientNowMs, setClientNowMs] = useState<number | null>(null);
  const [mainTab, setMainTab] = useState<"ANALYSIS" | "HISTORY">("ANALYSIS");
  const [startDate, setStartDate] = useState<string>("");
  const [endDate, setEndDate] = useState<string>("");
  const [forceRefresh, setForceRefresh] = useState(false);
  const [scalpVariant, setScalpVariant] = useState<ScalpModel>("V4_5_COMPOUNDER");
  const [costPreset, setCostPreset] = useState<CostPreset>("RAW_ECN");
  const [enableMacroNewsBlackout, setEnableMacroNewsBlackout] = useState<boolean>(true);
  const [maxDailyTrades, setMaxDailyTrades] = useState<2 | 3 | 4>(4);
  const [autoApprovePolicy, setAutoApprovePolicy] =
    useState<AutoApprovePolicy>("AUTO_A_PLUS_PLUS_HIGH_ATR");
  const [markersFilter, setMarkersFilter] = useState<"ALL" | "APPROVED_ONLY">("APPROVED_ONLY");
  const [showFilteredSignals, setShowFilteredSignals] = useState(false);
  const [playbookFilter, setPlaybookFilter] = useState<"ALL" | PlaybookId>("ALL");
  const [inboxScope, setInboxScope] = useState<InboxScope>("CURRENT_RUN");
  const [showEmas, setShowEmas] = useState(true);
  const [showStructureOverlay, setShowStructureOverlay] = useState(false);
  const [triaging, setTriaging] = useState(false);
  const [scanningDesk, setScanningDesk] = useState(false);
  const [deskScanData, setDeskScanData] = useState<DeskScanResponse | null>(null);

  const [candlesByTf, setCandlesByTf] = useState<Partial<Record<Timeframe, Candle[]>>>({});
  const [emaByTf, setEmaByTf] = useState<Partial<Record<Timeframe, ChartEmaSeries>>>({});
  const [snapshot, setSnapshot] = useState<EngineSnapshot | null>(null);
  const [runsMetaByKey, setRunsMetaByKey] = useState<Record<string, RunMeta>>({});

  const [dossiers, setDossiers] = useState<TradeDossier[]>([]);
  const [persistedOutcomes, setPersistedOutcomes] = useState<Record<string, ChartSignalOutcome>>({});
  const [selectedDossierId, setSelectedDossierId] = useState<string | null>(null);
  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [analyzing, setAnalyzing] = useState(false);
  const analyzeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setClientNowMs(Date.now());
    const today = todayUtcString();
    setStartDate((prev) => prev || shiftUtcDays(today, -13));
    setEndDate((prev) => prev || today);
    return () => {
      analyzeAbortRef.current?.abort();
    };
  }, []);
  const [downloadingReport, setDownloadingReport] = useState<"md" | "json" | "csv" | null>(null);
  const [analyzePhase, setAnalyzePhase] = useState("");
  const [analyzeElapsedSec, setAnalyzeElapsedSec] = useState(0);
  const [lastSuccessNotice, setLastSuccessNotice] = useState<string | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [cleaningBusy, setCleaningBusy] = useState(false);
  const [confirmCleanupAction, setConfirmCleanupAction] = useState<
    null | "CLEAR_ALL_DOSSIERS" | "FULL_RESET"
  >(null);
  const [asideTab, setAsideTab] = useState<"SIGNALS" | "BLOCKED">("SIGNALS");
  const [thesisModel, setThesisModel] = useState<TradeThesisModel | null>(null);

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
      ])) as [
        {
          dossiers: TradeDossier[];
          signalOutcomes?: Record<string, ChartSignalOutcome>;
          stats: JournalStats;
        },
        StatusPayload
      ];
      setDossiers(dJson.dossiers);
      if (dJson.signalOutcomes) {
        setPersistedOutcomes(dJson.signalOutcomes);
      }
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
          emaSeries?: ChartEmaSeries | null;
          snapshot: EngineSnapshot | null;
        };
        if (json.cached) {
          setCandlesByTf((prev) => (replaceAll ? { [t]: json.candles } : { ...prev, [t]: json.candles }));
          if (json.emaSeries) {
            const nextEma = json.emaSeries;
            setEmaByTf((prev) => (replaceAll ? { [t]: nextEma } : { ...prev, [t]: nextEma }));
          } else if (replaceAll) {
            setEmaByTf({});
          }
          setSnapshot(json.snapshot);
        } else {
          setCandlesByTf({});
          setEmaByTf({});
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
    const hasCachedLocal = (status?.cachedInstruments?.[targetInst]?.barCount ?? 0) > 0;
    const spanLabel = useCustomDates ? `${startDate} → ${endDate}` : `${days}D`;
    analyzeAbortRef.current?.abort();
    const abortController = new AbortController();
    analyzeAbortRef.current = abortController;
    setAnalyzing(true);
    setFetchError(null);
    setLastSuccessNotice(null);
    setAnalyzeElapsedSec(0);
    setAnalyzePhase(
      hasCachedLocal && !status?.hasFinageKey
        ? `Loading cached Finage 1m bars for ${targetInst} (${spanLabel}) + warmup…`
        : `Fetching verified 5-day chunks for ${targetInst} (${spanLabel}) + warmup…`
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
            source: "FINAGE",
            forceRefresh,
            ...(targetMode === "SCALP"
              ? { scalpVariant, costPreset, enableMacroNewsBlackout, maxDailyTrades }
              : {}),
            autoApprovePolicy,
          }
        : {
            instrument: targetInst,
            mode: targetMode,
            days,
            source: "FINAGE",
            forceRefresh,
            ...(targetMode === "SCALP"
              ? { scalpVariant, costPreset, enableMacroNewsBlackout, maxDailyTrades }
              : {}),
            autoApprovePolicy,
          };

      const res = await fetch("/api/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: abortController.signal,
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `Analyze failed (HTTP ${res.status})`);
      }

      setAnalyzePhase("Updating full-window chart overlays & persisted Signal List…");
      const json = (await res.json()) as AnalyzeResponse;
      const runKey = profileRunKey(json.instrument, json.mode);
      setDeskScanData(null);
      setCandlesByTf(json.candlesByTf);
      setEmaByTf(json.emaByTf ?? {});
      setSnapshot(json.snapshot);
      setPlaybookFilter("ALL");
      setInboxScope("CURRENT_RUN");
      setSelectedDossierId(null);
      setDossiers((prev) =>
        replaceProfileDossiers(json.signals, prev, json.instrument, json.mode)
      );
      if (json.signalOutcomes) {
        setPersistedOutcomes((prev) => ({ ...prev, ...json.signalOutcomes }));
      }
      setRunsMetaByKey((prev) => ({
        ...prev,
        [runKey]: {
          key: runKey,
          sourceUsed: json.sourceUsed,
          fetchedAt: json.fetchedAt,
          durationMs: json.durationMs,
          barsAnalyzed: json.barsAnalyzed,
          daysRequested: json.daysRequested,
          liveSpread: json.liveSpread,
          fetchReport: json.fetchReport,
          analysisStats: json.analysisStats,
          candidateSummary: json.candidateSummary,
          blockedCandidates: json.blockedCandidates,
          newsStatus: json.newsStatus,
          portfolioSummary: json.portfolioSummary,
          approvedPortfolioSummary: json.approvedPortfolioSummary,
          weightedApprovedSummary: json.weightedApprovedSummary,
          signalOutcomes: json.signalOutcomes,
          signalIds: new Set(json.signals.map((s) => s.id)),
          latestCandleTime: json.latestCandleTime ?? null,
        },
      }));

      const sourceLabel =
        json.sourceUsed === "FINAGE_REST" ? "FINAGE VERIFIED" : json.sourceUsed;
      const sigWord = json.signals.length === 1 ? "signal" : "signals";
      const appCount = json.signals.filter((s) => s.decision === "APPROVED").length;
      const prunedSuffix =
        (json.prunedOldCount ?? 0) > 0 ? ` • cleaned ${json.prunedOldCount} old` : "";
      setLastSuccessNotice(
        `Analyzed ${json.analysisStats.evaluationBarsProcessed.toLocaleString()} eval + ${json.analysisStats.warmupBarsProcessed.toLocaleString()} warmup bars (${json.daysRequested}D ${json.instrument} ${json.mode}) across ${json.fetchReport.totalChunks} chunk(s) in ${json.durationMs} ms • ${json.signals.length} ${sigWord} (${appCount} approved • ${sourceLabel}${prunedSuffix})`
      );

      // Refresh full persisted SQLite Signal List & status
      await loadPersisted();
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      if (err instanceof Error && err.name === "AbortError") {
        return;
      }
      setFetchError(err instanceof Error ? err.message : "Failed to fetch & analyze market data.");
    } finally {
      window.clearInterval(timer);
      if (analyzeAbortRef.current === abortController) {
        analyzeAbortRef.current = null;
        setAnalyzePhase("");
        setAnalyzing(false);
      }
    }
  }

  async function handleDeskScan() {
    if (scanningDesk || analyzing) return;
    setScanningDesk(true);
    setFetchError(null);
    setLastSuccessNotice(null);
    try {
      const scanBody = {
        ...(useCustomDates ? { startDate, endDate } : { days }),
        source: "FINAGE",
        forceRefresh,
        scalpVariant,
        costPreset,
        enableMacroNewsBlackout,
        maxDailyTrades,
        autoApprovePolicy,
      };
      const res = await fetch("/api/desk-scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(scanBody),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `Desk scan failed (HTTP ${res.status})`);
      }
      const scanJson = (await res.json()) as DeskScanResponse;
      setDeskScanData(scanJson);
      setPlaybookFilter("ALL");
      setInboxScope("CURRENT_RUN");
      setSelectedDossierId(null);
      setPersistedOutcomes((prev) => ({ ...prev, ...scanJson.signalOutcomes }));
      const scannedSignals = scanJson.allSignals ?? scanJson.recentSignals ?? [];
      setDossiers((prev) => {
        let next = prev;
        for (const prof of scanJson.profiles) {
          const profSignals = scannedSignals.filter(
            (s) => s.instrument === prof.instrument && s.mode === prof.mode
          );
          next = replaceProfileDossiers(profSignals, next, prof.instrument, prof.mode);
        }
        return mergeDossiersById(scannedSignals, next);
      });
      if (scanJson.profileRuns) {
        setRunsMetaByKey((prev) => {
          const next = { ...prev };
          for (const [k, pr] of Object.entries(scanJson.profileRuns!)) {
            next[k] = {
              key: pr.key,
              sourceUsed: pr.sourceUsed,
              fetchedAt: pr.fetchedAt,
              durationMs: pr.durationMs,
              barsAnalyzed: pr.barsAnalyzed,
              daysRequested: pr.daysRequested,
              liveSpread: pr.liveSpread,
              fetchReport: pr.fetchReport,
              analysisStats: pr.analysisStats,
              candidateSummary: pr.candidateSummary,
              portfolioSummary: pr.portfolioSummary,
              approvedPortfolioSummary: pr.approvedPortfolioSummary,
              signalOutcomes: pr.signalOutcomes,
              signalIds: new Set(pr.signalIds),
            };
          }
          return next;
        });
      }
      setLastSuccessNotice(
        `Full Desk Scan (${scanJson.daysRequested}D) complete in ${scanJson.durationMs} ms: ${scanJson.combinedSummary.totalSignals} signals (${scanJson.combinedSummary.approvedCount} approved • ${scanJson.combinedSummary.combinedScalpsPerDay.toFixed(2)} scalps/d, ${scanJson.combinedSummary.combinedSwingsPerDay.toFixed(2)} swings/d)`
      );
      await Promise.all([loadPersisted(), loadCachedView(instrument, mode, tf, true)]);
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : "Failed to scan full desk.");
    } finally {
      setScanningDesk(false);
    }
  }

  async function handleDecision(id: string, decision: HumanDecision, note?: string) {
    try {
      const res = await fetch(`/api/dossiers/${encodeURIComponent(id)}/decision`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision, ...(note ? { note } : {}) }),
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

  async function handleAutoTriage() {
    if (triaging) return;
    setTriaging(true);
    setFetchError(null);
    try {
      const res = await fetch("/api/dossiers/auto-triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          policy: autoApprovePolicy === "MANUAL_ONLY" ? "AUTO_A_PLUS_A" : autoApprovePolicy,
        }),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        setFetchError(errBody.error || `Auto-triage failed (HTTP ${res.status}).`);
        return;
      }
      const data = (await res.json()) as {
        approved: number;
        vetoed: number;
        leftPending: number;
      };
      setLastSuccessNotice(
        `Auto-Triage complete: ${data.approved} approved, ${data.vetoed} vetoed, ${data.leftPending} left pending for review.`
      );
      await loadPersisted();
    } catch {
      setFetchError("Network error while running auto-triage.");
    } finally {
      setTriaging(false);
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

  async function handleCleanupRecords(
    action: "KEEP_RUN_SIGNALS" | "CLEAR_ALL_DOSSIERS" | "FULL_RESET",
    scopeOverride?: { instrument?: Instrument; mode?: TradingMode }
  ) {
    if (cleaningBusy) return;
    setCleaningBusy(true);
    setFetchError(null);
    setConfirmCleanupAction(null);
    try {
      const keepIds =
        action === "KEEP_RUN_SIGNALS"
          ? scopeOverride?.instrument && scopeOverride?.mode
            ? Array.from(
                runsMetaByKey[profileRunKey(scopeOverride.instrument, scopeOverride.mode)]
                  ?.signalIds ?? []
              )
            : collectActiveRunKeepIds(runsMetaByKey)
          : [];

      const res = await fetch("/api/dossiers/cleanup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          keepIds,
          ...(scopeOverride?.instrument ? { instrument: scopeOverride.instrument } : {}),
          ...(scopeOverride?.mode ? { mode: scopeOverride.mode } : {}),
          preserveManualOutcomes: false,
        }),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `Cleanup failed (HTTP ${res.status})`);
      }
      const data = (await res.json()) as {
        action: string;
        deletedDossiers: number;
        deletedCandles: number;
        dossiers: TradeDossier[];
        signalOutcomes: Record<string, ChartSignalOutcome>;
        status: StatusPayload;
      };

      setDossiers(data.dossiers);
      setPersistedOutcomes(data.signalOutcomes ?? {});
      setStatus(data.status);
      setSelectedDossierId(null);

      if (action === "CLEAR_ALL_DOSSIERS" || action === "FULL_RESET") {
        setRunsMetaByKey({});
        setDeskScanData(null);
      }
      if (action === "FULL_RESET") {
        setCandlesByTf({});
        setEmaByTf({});
        setSnapshot(null);
      }

      if (action === "FULL_RESET") {
        setLastSuccessNotice(
          `Full reset complete: removed ${data.deletedDossiers} saved record(s) and ${data.deletedCandles.toLocaleString()} cached 1m bars. Click Fetch & Analyze for a fresh Finage pull.`
        );
      } else if (action === "CLEAR_ALL_DOSSIERS") {
        setLastSuccessNotice(
          `Cleared ${data.deletedDossiers} saved dossier record(s) from SQLite Ledger.`
        );
      } else {
        setLastSuccessNotice(
          `Cleaned ${data.deletedDossiers} stale record(s) outside active run (kept ${data.dossiers.length}).`
        );
      }
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : "Failed to clean old records.");
    } finally {
      setCleaningBusy(false);
    }
  }

  async function handleDownloadReport(format: "md" | "json" | "csv" = "md") {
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
  const activeRunKey = profileRunKey(instrument, mode);
  const currentRunMeta = runsMetaByKey[activeRunKey] ?? null;
  const cachedStatusRun = status?.runs?.[activeRunKey];

  const mergedOutcomes = useMemo(
    () => ({
      ...persistedOutcomes,
      ...(currentRunMeta?.signalOutcomes ?? {}),
    }),
    [persistedOutcomes, currentRunMeta]
  );

  // Dynamically recompute latest-run All vs Approved summaries whenever decisions/overrides/outcomes change
  const { liveAllSummary, liveApprovedSummary } = useMemo(() => {
    if (!currentRunMeta) {
      return { liveAllSummary: null, liveApprovedSummary: null };
    }
    const compute = (list: TradeDossier[]): PortfolioSummaryStats => {
      let wins = 0;
      let losses = 0;
      let breakevens = 0;
      let grossWinR = 0;
      let grossLossR = 0;
      let skippedWhileBusy = 0;
      let unfilled = 0;
      let openAtEnd = 0;
      let limitOrdersPlaced = 0;
      let limitOrdersFilled = 0;
      let partialTp1Count = 0;
      const netRs: number[] = [];
      const holdMins: number[] = [];

      const orderedList = [...list].sort((a, b) => a.triggerCandleTime - b.triggerCandleTime);
      for (const d of orderedList) {
        const o = mergedOutcomes[d.id];
        const isManualClosed =
          d.outcome === "WIN" || d.outcome === "LOSS" || d.outcome === "BREAKEVEN";
        const isLimit = (d.entryType ?? "MARKET") === "LIMIT";

        if (isManualClosed) {
          const r = d.realizedR ?? 0;
          netRs.push(r);
          if (d.outcome === "WIN") {
            wins += 1;
            if (r > 0) grossWinR += r;
          } else if (d.outcome === "LOSS") {
            losses += 1;
            if (r < 0) grossLossR += Math.abs(r);
          } else {
            breakevens += 1;
            if (r > 0) grossWinR += r;
            else if (r < 0) grossLossR += Math.abs(r);
          }
          if (isLimit) {
            limitOrdersPlaced += 1;
            limitOrdersFilled += 1;
          }
          continue;
        }
        if (!o) continue;
        if (o.simStatus === "SKIPPED_WHILE_BUSY") {
          skippedWhileBusy += 1;
        } else if (o.simStatus === "UNFILLED") {
          unfilled += 1;
          if (isLimit) limitOrdersPlaced += 1;
        } else if (o.simStatus === "OPEN_AT_END") {
          openAtEnd += 1;
          if (isLimit) {
            limitOrdersPlaced += 1;
            if (o.fillTime !== null) limitOrdersFilled += 1;
          }
        } else if (o.simStatus === "WIN" && o.netR !== null) {
          wins += 1;
          if (o.tp1Hit) partialTp1Count += 1;
          netRs.push(o.netR);
          if (o.barsHeld && o.barsHeld > 0) holdMins.push(o.barsHeld);
          if (o.netR >= 0) grossWinR += o.netR;
          else grossLossR += Math.abs(o.netR);
          if (isLimit) {
            limitOrdersPlaced += 1;
            limitOrdersFilled += 1;
          }
        } else if (o.simStatus === "LOSS" && o.netR !== null) {
          losses += 1;
          if (o.tp1Hit) partialTp1Count += 1;
          netRs.push(o.netR);
          if (o.barsHeld && o.barsHeld > 0) holdMins.push(o.barsHeld);
          if (o.netR <= 0) grossLossR += Math.abs(o.netR);
          else grossWinR += o.netR;
          if (isLimit) {
            limitOrdersPlaced += 1;
            limitOrdersFilled += 1;
          }
        } else if (o.simStatus === "BREAKEVEN") {
          breakevens += 1;
          if (o.tp1Hit) partialTp1Count += 1;
          if (o.barsHeld && o.barsHeld > 0) holdMins.push(o.barsHeld);
          if (o.netR !== null) {
            netRs.push(o.netR);
            if (o.netR >= 0) grossWinR += o.netR;
            else grossLossR += Math.abs(o.netR);
          } else {
            netRs.push(0);
          }
          if (isLimit) {
            limitOrdersPlaced += 1;
            limitOrdersFilled += 1;
          }
        }
      }

      const closedTrades = wins + losses + breakevens;
      const totalNetR = grossWinR - grossLossR;
      const wilson = computeWilson95(wins, closedTrades);
      return {
        closedTrades,
        wins,
        losses,
        breakevens,
        winRatePct: closedTrades > 0 ? Number(((wins / closedTrades) * 100).toFixed(1)) : 0,
        wilson95LowPct: wilson.lowPct,
        wilson95HighPct: wilson.highPct,
        expectancyR: closedTrades > 0 ? Number((totalNetR / closedTrades).toFixed(3)) : 0,
        profitFactor:
          grossLossR > 0 ? Number((grossWinR / grossLossR).toFixed(2)) : grossWinR > 0 ? 99 : 0,
        totalNetR: Number(totalNetR.toFixed(2)),
        maxDrawdownR: computeMaxDrawdownR(netRs),
        medianHoldMinutes: computeMedian(holdMins),
        partialTp1Count,
        limitOrdersPlaced,
        limitOrdersFilled,
        limitFillRatePct:
          limitOrdersPlaced > 0
            ? Number(((limitOrdersFilled / limitOrdersPlaced) * 100).toFixed(1))
            : null,
        skippedWhileBusy,
        unfilled,
        openAtEnd,
      };
    };

    const runSignals = dossiers.filter((d) => currentRunMeta.signalIds.has(d.id));
    if (runSignals.length === 0) {
      return {
        liveAllSummary: currentRunMeta.portfolioSummary ?? null,
        liveApprovedSummary: currentRunMeta.approvedPortfolioSummary ?? null,
      };
    }
    return {
      liveAllSummary: compute(runSignals),
      liveApprovedSummary: compute(
        runSignals.filter(
          (d) =>
            d.decision === "APPROVED" &&
            d.deskStatus !== "OVERLAP_INFO" &&
            !d.alertSuppressed &&
            d.visibleOnChart !== false
        )
      ),
    };
  }, [currentRunMeta, dossiers, mergedOutcomes]);

  const directionStats = useMemo(() => {
    const scope = currentRunMeta
      ? dossiers.filter((d) => currentRunMeta.signalIds.has(d.id))
      : [];
    let buyN = 0;
    let buyW = 0;
    let buyR = 0;
    let sellN = 0;
    let sellW = 0;
    let sellR = 0;
    for (const d of scope) {
      const o = mergedOutcomes[d.id];
      const closed = o && (o.simStatus === "WIN" || o.simStatus === "LOSS" || o.simStatus === "BREAKEVEN");
      if (!closed) continue;
      if (d.direction === "LONG") {
        buyN += 1;
        if (o.simStatus === "WIN") buyW += 1;
        buyR += o.netR ?? 0;
      } else {
        sellN += 1;
        if (o.simStatus === "WIN") sellW += 1;
        sellR += o.netR ?? 0;
      }
    }
    return {
      buyN,
      buyWr: buyN > 0 ? `${((buyW / buyN) * 100).toFixed(1)}%` : "N/A",
      buyR,
      sellN,
      sellWr: sellN > 0 ? `${((sellW / sellN) * 100).toFixed(1)}%` : "N/A",
      sellR,
    };
  }, [currentRunMeta, dossiers, mergedOutcomes]);

  const inboxPartition = useMemo(
    () =>
      selectInboxDossiers({
        dossiers,
        instrument,
        mode,
        activeRunSignalIds: currentRunMeta ? currentRunMeta.signalIds : null,
        inboxScope,
      }),
    [dossiers, instrument, mode, currentRunMeta, inboxScope]
  );

  const scopedDossiers = inboxPartition.visibleBase;

  const playbookStats = useMemo(() => {
    const ids: PlaybookId[] = [
      "TREND_VALUE_PULLBACK",
      "SESSION_BOS_CONTINUATION",
      "RANGE_SWEEP_REVERSION",
      "M1_TREND_MICRO_PULLBACK",
      "M1_RANGE_SWEEP_RECLAIM",
    ];
    const stats: Record<PlaybookId, { count: number; closed: number; wins: number; wr: number }> = {
      TREND_VALUE_PULLBACK: { count: 0, closed: 0, wins: 0, wr: 0 },
      SESSION_BOS_CONTINUATION: { count: 0, closed: 0, wins: 0, wr: 0 },
      RANGE_SWEEP_REVERSION: { count: 0, closed: 0, wins: 0, wr: 0 },
      P2_SESSION_BOS_RETEST: { count: 0, closed: 0, wins: 0, wr: 0 },
      M1_TREND_MICRO_PULLBACK: { count: 0, closed: 0, wins: 0, wr: 0 },
      M1_RANGE_SWEEP_RECLAIM: { count: 0, closed: 0, wins: 0, wr: 0 },
      BREAKOUT_RETEST_CONTINUATION: { count: 0, closed: 0, wins: 0, wr: 0 },
      BTC_STRUCTURE_MOMENTUM: { count: 0, closed: 0, wins: 0, wr: 0 },
      V7_TESTED_PULLBACK: { count: 0, closed: 0, wins: 0, wr: 0 },
      V7_LIQUIDITY_SWEEP: { count: 0, closed: 0, wins: 0, wr: 0 },
      V7_BREAKOUT_RETEST: { count: 0, closed: 0, wins: 0, wr: 0 },
    };
    for (const d of scopedDossiers) {
      const pb = (d.playbookId ?? d.setupArchetype) as PlaybookId | undefined;
      if (!pb || !stats[pb]) continue;
      stats[pb].count += 1;
      const o = mergedOutcomes[d.id];
      if (o && (o.simStatus === "WIN" || o.simStatus === "LOSS" || o.simStatus === "BREAKEVEN")) {
        stats[pb].closed += 1;
        if (o.simStatus === "WIN") stats[pb].wins += 1;
      }
    }
    for (const id of ids) {
      stats[id].wr =
        stats[id].closed > 0 ? Number(((stats[id].wins / stats[id].closed) * 100).toFixed(0)) : 0;
    }
    return { total: scopedDossiers.length, byId: stats };
  }, [scopedDossiers, mergedOutcomes]);

  const playbookFilteredDossiers = useMemo(() => {
    if (playbookFilter === "ALL") return scopedDossiers;
    return scopedDossiers.filter((d) => (d.playbookId ?? d.setupArchetype) === playbookFilter);
  }, [scopedDossiers, playbookFilter]);

  const filteredOutCount = useMemo(
    () =>
      playbookFilteredDossiers.filter(
        (d) =>
          d.alertSuppressed === true ||
          d.visibleOnChart === false ||
          d.deskStatus === "OVERLAP_INFO"
      ).length,
    [playbookFilteredDossiers]
  );

  const inboxDossiers = useMemo(() => {
    if (showFilteredSignals) return playbookFilteredDossiers;
    return playbookFilteredDossiers.filter(
      (d) =>
        d.alertSuppressed !== true &&
        d.visibleOnChart !== false &&
        d.deskStatus !== "OVERLAP_INFO"
    );
  }, [playbookFilteredDossiers, showFilteredSignals]);

  const chartDossiers = playbookFilteredDossiers;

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
  const activeKeepIds = useMemo(
    () => collectActiveRunKeepIds(runsMetaByKey),
    [runsMetaByKey]
  );
  const displayedLatestBarTime = useMemo(() => {
    if (currentRunMeta?.latestCandleTime) return currentRunMeta.latestCandleTime;
    const c1 = candlesByTf["1m"];
    if (c1 && c1.length > 0) return c1[c1.length - 1].time;
    if (activeCandles.length > 0) return activeCandles[activeCandles.length - 1].time;
    return null;
  }, [currentRunMeta, candlesByTf, activeCandles]);

  const displayedBlockedCandidates =
    currentRunMeta?.blockedCandidates ?? cachedStatusRun?.blockedCandidates ?? [];
  const displayedNewsStatus: "ACTIVE" | "MISSING" | "DISABLED" =
    currentRunMeta?.newsStatus ??
    cachedStatusRun?.newsStatus ??
    (displayedAnalysisStats?.newsCalendarCoverage === "FULL" ||
    displayedAnalysisStats?.newsCalendarCoverage === "PARTIAL"
      ? "ACTIVE"
      : displayedAnalysisStats?.newsCalendarCoverage === "MISSING"
        ? "MISSING"
        : "DISABLED");
  const activeEngineLabel =
    mode === "SCALP"
      ? scalpVariant === "EXTERNAL_SWEEP_V1"
        ? "EXTERNAL_SWEEP_V1 (RETIRED)"
        : scalpVariant === "V4_5_ALL_WEATHER"
          ? "V4.5 ALL-WEATHER (RETIRED OVERFIT)"
          : scalpVariant === "V4_5_COMPOUNDER"
            ? "V4_5_COMPOUNDER"
            : scalpVariant === "V4_MULTI_PLAYBOOK_5M"
              ? "V4_MULTI_PLAYBOOK_5M (LEGACY BENCHMARK)"
              : scalpVariant === "V4_5_PHASE1_A_PLUS_ONLY"
                ? "V4.5 A+ • WALL 0.25"
                : scalpVariant === "V4_5_PHASE1_ACCURACY"
                  ? "V4.5 WALL 0.25"
                  : scalpVariant
      : getProductionProfile(instrument, mode).key;
  const isRetiredEngine =
    mode === "SCALP" &&
    (scalpVariant === "EXTERNAL_SWEEP_V1" || scalpVariant === "V4_5_ALL_WEATHER");
  const isLegacyBenchmark =
    mode === "SCALP" && scalpVariant === "V4_MULTI_PLAYBOOK_5M";
  const costBasisLabel =
    costPreset === "RAW_ECN"
      ? "RAW_ECN $0.25"
      : costPreset === "MODERATE_LIVE"
        ? "MODERATE $0.40"
        : "STRESS $0.57";
  const macroGuardStatus =
    clientNowMs !== null
      ? formatMacroGuardStatus(clientNowMs, enableMacroNewsBlackout)
      : {
          state: enableMacroNewsBlackout ? ("ARMED" as const) : ("DISABLED" as const),
          label: enableMacroNewsBlackout ? "News Guard: ARMED" : "News Guard: DISABLED",
          shortLabel: enableMacroNewsBlackout ? "News Guard: ARMED" : "News Guard: OFF",
          activeEvent: null,
          nextEvent: null,
        };
  const marketClosedNow =
    clientNowMs !== null && instrument === "XAUUSD" && isXauMarketClosedUtc(clientNowMs);
  const dstRollover =
    clientNowMs !== null
      ? formatDstRolloverCountdown(clientNowMs, instrument)
      : {
          label: instrument === "BTCUSD" ? "24/7 Spot (No Rollover Flat)" : "Flat 16:30 ET",
          shortLabel: instrument === "BTCUSD" ? "24/7 Open" : "Flat 16:30 ET",
          isClosed: false,
          isPastCutoff: false,
          etClock: "",
        };
  const mtdPnlR = status?.journalStats?.mtdPnlR ?? 0;
  const mtdLadderMult = status?.journalStats?.mtdLadderMult ?? 1;
  const amdTimestampMs = displayedLatestBarTime ?? clientNowMs;
  const activeAmd =
    amdTimestampMs !== null
      ? classifyAmdPhase(amdTimestampMs, regime?.session ?? null)
      : { code: "OFF_HOURS" as const, label: "—", shortLabel: "—" };

  return (
    <div className="mx-auto max-w-[1480px] space-y-4 px-3 pt-2 pb-24 sm:px-4 md:space-y-5 md:p-6 md:pb-12">
      {/* Persistent Active Engine Header & Guardrails Bar */}
      <div
        data-testid="active-engine-guardrails-bar"
        className="sticky top-0 z-30 -mx-3 border-b border-zinc-800/90 bg-[#090b10]/95 px-3 py-2 backdrop-blur-md sm:-mx-4 sm:px-4 md:-mx-6 md:px-6"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 font-mono text-[10px] tabular-nums sm:text-[11px]">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span
              className={`inline-flex items-center gap-1 whitespace-nowrap rounded border px-1.5 py-0.5 text-[10px] font-semibold ${
                isRetiredEngine || isLegacyBenchmark
                  ? "border-amber-500/50 bg-amber-500/20 text-amber-200"
                  : "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
              }`}
            >
              {(isRetiredEngine || isLegacyBenchmark) && (
                <AlertTriangle className="h-3 w-3 shrink-0" />
              )}
              {activeEngineLabel}
            </span>
            <span className="whitespace-nowrap text-zinc-300">
              {costBasisLabel}
            </span>
            <span className="hidden text-zinc-700 sm:inline">·</span>
            <span className="inline-flex items-center gap-1 whitespace-nowrap text-zinc-300">
              Spr {displayedSpread !== null ? `$${displayedSpread.toFixed(2)}` : "—"}
              {marketClosedNow && (
                <span className="rounded border border-amber-500/40 bg-amber-500/15 px-1 py-px text-[9px] font-semibold text-amber-200">
                  STALE/CLOSED
                </span>
              )}
            </span>
            <span className="hidden text-zinc-700 sm:inline">·</span>
            <span
              title={dstRollover.label}
              className={`whitespace-nowrap ${
                dstRollover.isClosed || dstRollover.isPastCutoff
                  ? "text-amber-300"
                  : "text-cyan-300"
              }`}
            >
              {dstRollover.shortLabel}
            </span>
            <span className="hidden text-zinc-700 md:inline">·</span>
            <span
              data-testid="macro-news-guard-badge"
              title={macroGuardStatus.label}
              className={`hidden whitespace-nowrap rounded border px-1.5 py-px text-[10px] font-semibold md:inline ${
                macroGuardStatus.state === "BLACKOUT"
                  ? "border-rose-500/50 bg-rose-500/20 text-rose-200"
                  : macroGuardStatus.state === "ARMED"
                    ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-300"
                    : "border-zinc-700 bg-zinc-900 text-zinc-400"
              }`}
            >
              {macroGuardStatus.shortLabel}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-zinc-400 sm:text-[11px]">
            <span className="whitespace-nowrap">
              MTD{" "}
              <strong className={mtdPnlR >= 0 ? "text-emerald-400" : "text-rose-400"}>
                {mtdPnlR >= 0 ? "+" : ""}
                {mtdPnlR.toFixed(2)}R
              </strong>
            </span>
            <span
              data-testid="mtd-ladder-badge"
              className={`whitespace-nowrap rounded border px-1.5 py-px text-[9px] font-semibold sm:text-[10px] ${
                mtdLadderMult < 1
                  ? "border-amber-500/45 bg-amber-500/15 text-amber-200"
                  : "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
              }`}
              title={`MTD_LADDER_SOFT active risk multiplier (${status?.journalStats?.mtdLadderTier ?? "NORMAL"})`}
            >
              Risk {mtdLadderMult.toFixed(2)}x
            </span>
            <span className="hidden text-zinc-700 sm:inline">/</span>
            <span
              data-testid="memory-health-badge"
              className="hidden whitespace-nowrap rounded border border-zinc-700 bg-zinc-900 px-1.5 py-px text-[9px] text-zinc-300 sm:inline sm:text-[10px]"
              title="purgeTransientHeap verified active"
            >
              Mem {status?.memoryMb ? `${status.memoryMb.toFixed(0)}MB` : "OK"} · Purge ON
            </span>
            <span className="hidden text-zinc-700 lg:inline">/</span>
            <span className="hidden whitespace-nowrap text-zinc-300 lg:inline">
              {activeAmd.shortLabel}
            </span>
          </div>
        </div>
      </div>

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
              ? "FINAGE VERIFIED"
              : status?.hasFinageKey
              ? "READY (FINAGE KEY SET)"
              : (status?.cachedInstruments?.[instrument]?.barCount ?? 0) > 0
              ? "LOCAL SQLITE CACHE READY"
              : "FINAGE DATA UNAVAILABLE"}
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

          <a
            href="/api/evidence-zip"
            download="FINAGE_8_MONTH_EVIDENCE.zip"
            className="flex items-center gap-1.5 rounded-md border border-emerald-500/50 bg-emerald-500/20 px-3 py-1 font-sans text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/30 active:scale-[0.98]"
          >
            <Download className="h-3.5 w-3.5" />
            Evidence ZIP (8.44 MB)
          </a>
        </div>
      </header>

      {/* Primary Two-Tab Navigation: Analysis & Signal History */}
      <nav aria-label="Primary workspace tabs" className="flex items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-950/75 px-3 py-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setMainTab("ANALYSIS")}
            className={`rounded-lg px-4 py-1.5 text-xs font-semibold transition ${
              mainTab === "ANALYSIS"
                ? "bg-emerald-600 text-white"
                : "bg-zinc-900 text-zinc-400 hover:text-zinc-100"
            }`}
          >
            Analysis
          </button>
          <button
            type="button"
            onClick={() => setMainTab("HISTORY")}
            className={`rounded-lg px-4 py-1.5 text-xs font-semibold transition ${
              mainTab === "HISTORY"
                ? "bg-emerald-600 text-white"
                : "bg-zinc-900 text-zinc-400 hover:text-zinc-100"
            }`}
          >
            Signal History ({dossiers.length})
          </button>
        </div>
        <div className="font-mono text-[11px] text-zinc-400">
          Active Engine:{" "}
          <strong className="text-zinc-100">
            {instrument} {mode} • {mode === "SCALP" ? scalpVariant : "SWING_V1"}
          </strong>
        </div>
      </nav>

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

      {!initialLoading && status && !status.hasFinageKey && (() => {
        const cachedXau = status.cachedInstruments?.XAUUSD;
        const cachedBtc = status.cachedInstruments?.BTCUSD;
        const activeCached = status.cachedInstruments?.[instrument];
        return (
          <div className="flex items-center gap-2 rounded-xl border border-sky-500/30 bg-sky-500/10 px-4 py-2 text-xs text-sky-200">
            <Info className="h-4 w-4 shrink-0 text-sky-400" />
            <span>
              {(activeCached?.barCount ?? 0) > 0 ? (
                <>
                  <strong>Real Finage SQLite Cache Ready ({instrument}):</strong>{" "}
                  {activeCached!.barCount.toLocaleString()} closed 1m bars ({activeCached!.firstIso} →{" "}
                  {activeCached!.lastIso}).{" "}
                </>
              ) : (
                <>
                  <strong>
                    No live{" "}
                    <code className="rounded bg-sky-950/80 px-1.5 py-0.5 font-mono text-[11px] text-sky-300">
                      FINAGE_API_KEY
                    </code>{" "}
                    &amp; 0 cached {instrument} bars:
                  </strong>{" "}
                  Synthetic demo fallback is disabled in historical analysis
                  {(cachedXau?.barCount ?? 0) > 0 && (cachedBtc?.barCount ?? 0) === 0
                    ? ` (verified SQLite cache is available for XAUUSD: ${cachedXau!.barCount.toLocaleString()} bars).`
                    : "."}
                </>
              )}{" "}
              Add <code className="rounded bg-sky-950/80 px-1.5 py-0.5 font-mono text-[11px] text-sky-300">FINAGE_API_KEY</code> in{" "}
              <strong>Settings → Secrets</strong> to pull new verified bars.
            </span>
          </div>
        );
      })()}

      {mainTab === "HISTORY" ? (
        <SignalHistoryView
          dossiers={dossiers}
          signalOutcomes={mergedOutcomes}
          activeEngineLabel={`${instrument} ${mode} • ${mode === "SCALP" ? scalpVariant : "SWING_V1"}`}
        />
      ) : (
        <>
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
                  setPlaybookFilter("ALL");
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
            {(["SCALP", "SWING"] as TradingMode[]).map((m) => {
              const prof =
                m === "SCALP"
                  ? resolveScalpProfile(instrument, scalpVariant)
                  : getProductionProfile(instrument, m);
              const isSelected = mode === m;
              const isRetired = prof.status === "RETIRED_RESEARCH_ONLY";
              const isValidated =
                prof.status === "V4_VALIDATED" || prof.status === "HIGH_WR_ACTIVE";
              return (
                <button
                  key={m}
                  type="button"
                  onClick={() => {
                    const defaultTf: Timeframe =
                      m === "SCALP"
                        ? scalpVariant === "V5_MICRO_SCALP_1M"
                          ? "1m"
                          : scalpVariant.startsWith("HIGH_WR_15M")
                            ? "15m"
                            : "5m"
                        : "15m";
                    setMode(m);
                    setTf(defaultTf);
                    setPlaybookFilter("ALL");
                    setSelectedDossierId(null);
                    void loadCachedView(instrument, m, defaultTf, true);
                  }}
                  className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                    isSelected
                      ? isRetired
                        ? "border border-amber-500/40 bg-amber-500/15 text-amber-200"
                        : isValidated
                        ? "border border-emerald-500/45 bg-emerald-500/20 text-emerald-200"
                        : m === "SCALP"
                        ? "border border-cyan-500/40 bg-cyan-500/15 text-cyan-200"
                        : "border border-emerald-500/40 bg-emerald-500/20 text-emerald-300"
                      : "bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  <span>
                    {m}{" "}
                    <span className="text-[10px] opacity-75">
                      {m === "SCALP"
                        ? scalpVariant === "V5_MICRO_SCALP_1M"
                          ? "(5m → 1m • v5)"
                          : scalpVariant === "V4_5_ALL_WEATHER"
                            ? "(15m → 5m • v4.5 All-Weather)"
                            : scalpVariant === "V4_5_COMPOUNDER"
                              ? "(15m → 5m • v4.5 Compounder)"
                              : scalpVariant === "V4_5_PHASE1_A_PLUS_ONLY"
                                ? "(15m → 5m • v4.5 A+)"
                                : scalpVariant === "V4_5_PHASE1_ACCURACY"
                                  ? "(15m → 5m • v4.5)"
                                  : scalpVariant === "V4_1_MULTI_PLAYBOOK_5M"
                                    ? "(15m → 5m • v4.1)"
                                    : scalpVariant.startsWith("HIGH_WR_15M")
                                      ? "(15m v3)"
                                      : "(15m → 5m • v4)"
                        : "(1h → 15m • v4)"}
                    </span>
                  </span>
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold tracking-wide ${
                      isRetired
                        ? "bg-amber-500/20 text-amber-300"
                        : isValidated
                        ? "bg-emerald-500/25 text-emerald-300"
                        : m === "SCALP"
                        ? "bg-cyan-500/20 text-cyan-300"
                        : "bg-emerald-500/20 text-emerald-300"
                    }`}
                  >
                    {prof.badgeLabel}
                  </span>
                </button>
              );
            })}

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

            {/* Desk Auto-Approval Policy Cycle */}
            {/* Auto-Approve Policy */}
            <button
              type="button"
              onClick={() =>
                setAutoApprovePolicy((prev) =>
                  prev === "AUTO_A_PLUS_PLUS_HIGH_ATR"
                    ? "AUTO_A_PLUS_ONLY"
                    : prev === "AUTO_A_PLUS_ONLY"
                      ? "AUTO_A_PLUS_A"
                      : prev === "AUTO_A_PLUS_A"
                        ? "MANUAL_ONLY"
                        : "AUTO_A_PLUS_PLUS_HIGH_ATR"
                )
              }
              className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                autoApprovePolicy === "AUTO_A_PLUS_PLUS_HIGH_ATR" ||
                autoApprovePolicy === "AUTO_A_PLUS_A"
                  ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                  : autoApprovePolicy === "AUTO_A_PLUS_ONLY"
                    ? "border-cyan-500/40 bg-cyan-500/15 text-cyan-200"
                    : "border-zinc-700 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
              }`}
              title="Cycle Desk Auto-Approval policy: A+ + High-ATR -> A+ Only -> A+/A -> Manual Only"
            >
              {autoApprovePolicy === "AUTO_A_PLUS_PLUS_HIGH_ATR"
                ? "Auto-Approve: A+ (High-ATR)"
                : autoApprovePolicy === "AUTO_A_PLUS_ONLY"
                  ? "Auto-Approve: A+ Only"
                  : autoApprovePolicy === "AUTO_A_PLUS_A"
                    ? "Auto-Approve: A+/A"
                    : "Desk Policy: Manual Only"}
            </button>

            {/* Cost Preset + Daily Cap + Macro News Guard */}
            {mode === "SCALP" && (
              <>
                <label className="flex items-center gap-1.5 text-xs text-zinc-400">
                  Cost
                  <select
                    value={costPreset}
                    onChange={(e) => setCostPreset(e.target.value as CostPreset)}
                    className="rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200"
                  >
                    <option value="RAW_ECN">Raw ECN ($0.25)</option>
                    <option value="MODERATE_LIVE">Moderate Live ($0.40)</option>
                    <option value="FINAGE_STRESS">Finage Stress ($0.57)</option>
                  </select>
                </label>
                <label className="flex items-center gap-1.5 text-xs text-zinc-400">
                  Cap
                  <select
                    aria-label="Max daily trades cap"
                    value={maxDailyTrades}
                    onChange={(e) => setMaxDailyTrades(Number(e.target.value) as 2 | 3 | 4)}
                    className="rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200"
                  >
                    <option value={2}>2/day</option>
                    <option value={3}>3/day</option>
                    <option value={4}>4/day</option>
                  </select>
                </label>
                <label className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900/70 px-2.5 py-1.5 text-xs text-zinc-300 hover:text-zinc-100">
                  <input
                    type="checkbox"
                    checked={enableMacroNewsBlackout}
                    onChange={(e) => setEnableMacroNewsBlackout(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-zinc-600 bg-zinc-950 accent-emerald-500"
                  />
                  News Guard
                </label>
              </>
            )}

            {/* Data Source (Verified Real / Local SQLite Only) */}
            <span className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 font-mono text-[11px] text-emerald-300">
              {status?.hasFinageKey
                ? "Source: Finage Live + Cache"
                : (status?.cachedInstruments?.[instrument]?.barCount ?? 0) > 0
                  ? "Source: Verified SQLite Cache"
                  : "Source: Key/Cache Required"}
            </span>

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

          {/* Primary Fetch & Analyze + Scan Full Desk Buttons */}
          <div className="flex flex-wrap items-center gap-2.5">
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
              onClick={() => void handleDeskScan()}
              disabled={scanningDesk || analyzing || (mode === "SCALP" && scalpVariant === "BTC_STRUCTURE_MOMENTUM")}
              title={
                mode === "SCALP" && scalpVariant === "BTC_STRUCTURE_MOMENTUM"
                  ? "C3 BTC Momentum is BTCUSD-only; use Fetch & Analyze on BTCUSD or choose another engine."
                  : undefined
              }
              className="flex items-center gap-1.5 rounded-lg border border-cyan-500/40 bg-cyan-500/15 px-3.5 py-2 text-xs font-semibold text-cyan-200 shadow-sm transition hover:bg-cyan-500/25 disabled:opacity-60"
            >
              {scanningDesk ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Radar className="h-4 w-4" />
              )}
              {scanningDesk ? "Scanning XAU + BTC..." : "Scan Full Desk (XAU + BTC)"}
            </button>

            <button
              type="button"
              onClick={() => void handleFetchAndAnalyze()}
              disabled={analyzing || scanningDesk}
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

        {/* SCALP Engine Switcher + Honest Lab / v4 / v4.1 / v5 Banner */}
        {mode === "SCALP" && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-zinc-500">SCALP Engine:</span>
              {(
                [
                  { id: "V4_5_COMPOUNDER", label: "V4.5 Compounder (Reference)" },
                  { id: "V6_ACCURACY_FIRST", label: "V6 Accuracy-First (P5 Exp)" },
                  { id: "V5_MARKET_INTELLIGENCE", label: "V5 Market Intel (Exp)" },
                  { id: "C1_SELECTIVE_LIQUIDITY", label: "C1 Selective Liq (P4 Exp)" },
                  { id: "BREAKOUT_RETEST_CONTINUATION", label: "C2 Breakout-Retest (P4 Exp)" },
                  { id: "BTC_STRUCTURE_MOMENTUM", label: "C3 BTC Momentum (P4 Exp)" },
                  { id: "V4_MULTI_PLAYBOOK_5M", label: "v4 Multi-Playbook 5m (Benchmark)" },
                  { id: "V4_5_PHASE1_A_PLUS_ONLY", label: "V4.5 A+ Wall 0.25" },
                  { id: "V4_5_PHASE1_ACCURACY", label: "V4.5 Wall 0.25 (All)" },
                  { id: "V4_1_MULTI_PLAYBOOK_5M", label: "v4.1 Multi-Playbook 5m" },
                  { id: "V5_MICRO_SCALP_1M", label: "v5 Micro-Scalp 1m" },
                  { id: "HIGH_WR_15M_PULLBACK", label: "v3 15m Pullback" },
                  { id: "HYBRID_DUAL_SCALP", label: "v2 Legacy (5m)" },
                  { id: "EXTERNAL_SWEEP_V1", label: "V1 Retired" },
                ] as { id: ScalpModel; label: string }[]
              ).map((opt) => {
                const disabledForInstrument =
                  opt.id === "BTC_STRUCTURE_MOMENTUM" && instrument !== "BTCUSD";
                return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={disabledForInstrument}
                  title={
                    disabledForInstrument
                      ? "BTC_STRUCTURE_MOMENTUM is only supported for BTCUSD."
                      : undefined
                  }
                  onClick={() => {
                    setScalpVariant(opt.id);
                    if (
                      opt.id === "V4_5_COMPOUNDER" ||
                      opt.id === "V6_ACCURACY_FIRST" ||
                      opt.id === "V4_5_ALL_WEATHER" ||
                      opt.id === "V5_MARKET_INTELLIGENCE" ||
                      opt.id === "C1_SELECTIVE_LIQUIDITY" ||
                      opt.id === "BREAKOUT_RETEST_CONTINUATION" ||
                      opt.id === "BTC_STRUCTURE_MOMENTUM"
                    ) {
                      setAutoApprovePolicy("AUTO_A_PLUS_PLUS_HIGH_ATR");
                      setTf("5m");
                    } else if (opt.id === "V4_5_PHASE1_A_PLUS_ONLY") {
                      setAutoApprovePolicy("AUTO_A_PLUS_ONLY");
                      setTf("5m");
                    } else if (opt.id === "V4_5_PHASE1_ACCURACY") {
                      setAutoApprovePolicy("AUTO_A_PLUS_A");
                      setTf("5m");
                    } else if (opt.id === "V5_MICRO_SCALP_1M") {
                      setTf("1m");
                    } else if (opt.id.startsWith("HIGH_WR_15M")) {
                      setTf("15m");
                    } else {
                      setTf("5m");
                    }
                  }}
                  className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
                    scalpVariant === opt.id
                      ? opt.id === "EXTERNAL_SWEEP_V1" || opt.id === "V4_5_ALL_WEATHER"
                        ? "border-amber-500/40 bg-amber-500/15 text-amber-200"
                        : opt.id === "V4_5_COMPOUNDER" ||
                            opt.id === "V4_5_PHASE1_A_PLUS_ONLY" ||
                            opt.id === "V4_5_PHASE1_ACCURACY" ||
                            opt.id === "V4_MULTI_PLAYBOOK_5M" ||
                            opt.id === "V4_1_MULTI_PLAYBOOK_5M" ||
                            opt.id === "HIGH_WR_15M_PULLBACK"
                        ? "border-emerald-500/45 bg-emerald-500/20 text-emerald-200"
                        : "border-cyan-500/40 bg-cyan-500/15 text-cyan-200"
                      : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {opt.label}
                </button>
                );
              })}
            </div>

            {scalpVariant === "EXTERNAL_SWEEP_V1" ? (
              <div
                role="status"
                className="flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-200"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                <span>
                  <strong>V1 RETIRED</strong> — External session-extreme fades showed negative
                  expectancy on 5m scalps. Switch to <strong>v4 Multi-Playbook 5m (Default)</strong> or{" "}
                  <strong>SWING</strong>.
                </span>
              </div>
            ) : scalpVariant === "V4_1_MULTI_PLAYBOOK_5M" ? (
              <div
                role="status"
                className="flex items-center gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-100"
              >
                <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-300" />
                <span>
                  <strong>V4.1 MULTI-PLAYBOOK 5M</strong> — Causal VWAP/TWAP + ADX/CHOP + Trend
                  body &ge; 0.35 + wrong-side range guard + Adaptive Burst Filter (15m win / 45m
                  loss / 60m same-zone, 2/hr cap) + NY_LATE A+ P1_SWEEP. Benchmark via{" "}
                  <code className="font-mono">npm run ablate:v5</code>.
                </span>
              </div>
            ) : scalpVariant === "V5_MICRO_SCALP_1M" ? (
              <div
                role="status"
                className="flex items-center gap-2 rounded-lg border border-cyan-500/35 bg-cyan-500/10 px-3.5 py-2 text-xs text-cyan-100"
              >
                <ShieldCheck className="h-4 w-4 shrink-0 text-cyan-300" />
                <span>
                  <strong>V5 MICRO-SCALP 1M</strong> — 1H/15m/5m POI + causal 1m micro-sweep &amp;
                  displacement BOS (1:2–1:3 R:R split TP1 + next-bar BE), cost-aware SL bounds
                  ($2.50–$5.00), 30m time-stop &amp; rollover flat-out. Benchmark via{" "}
                  <code className="font-mono">npm run ablate:v5</code>.
                </span>
              </div>
            ) : scalpVariant === "V4_5_COMPOUNDER" ? (
              <div
                role="status"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/45 bg-emerald-500/12 px-3.5 py-2 text-xs text-emerald-100"
              >
                <div className="flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-300" />
                  <span>
                    <strong>V4.5 COMPOUNDER</strong> — Higher-flow finalist: Wall &ge; 0.25R (@
                    fixed $0.57 gate) + Entry-Day Risk + MTD Soft Ladder (0.75x/0.50x/0.25x) +
                    High-ATR A+ (0.75x).
                  </span>
                </div>
                <div className="flex items-center gap-1.5 font-mono text-[10px]">
                  <span className="rounded border border-emerald-400/40 bg-emerald-500/20 px-1.5 py-0.5 text-emerald-200">
                    Ex-Outage (&gt;60m)
                  </span>
                  <span className="rounded border border-cyan-400/40 bg-cyan-500/20 px-1.5 py-0.5 text-cyan-200">
                    DST Rollover 16:30 ET
                  </span>
                </div>
              </div>
            ) : scalpVariant === "V6_ACCURACY_FIRST" ? (
              <div
                role="status"
                className="flex items-center gap-2 rounded-lg border border-cyan-500/45 bg-cyan-500/12 px-3.5 py-2 text-xs text-cyan-100"
              >
                <ShieldCheck className="h-4 w-4 shrink-0 text-cyan-300" />
                <span>
                  <strong>V6 ACCURACY-FIRST (PHASE 05 EXPERIMENTAL)</strong> — Built on C1 Selective
                  Liquidity with chronological expanding Empirical-Bayes probability annotation (default
                  disabled; opt-in research profile). Unseen validation post-2026-12-30 pending.
                </span>
              </div>
            ) : scalpVariant === "V4_5_ALL_WEATHER" ? (
              <div
                role="status"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/50 bg-amber-500/15 px-3.5 py-2 text-xs text-amber-100"
              >
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                  <span>
                    <strong>V4.5 ALL-WEATHER — RETIRED_OVERFIT_HOLDOUT</strong> — Failed blind
                    May–Aug 2026 holdout (62t, 38.7% WR, -8.20R / PF 0.75 @ $0.57; -6.96R @ $0.25).
                    Use <strong>V4.5 Compounder</strong> for forward micro-lot tracking.
                  </span>
                </div>
              </div>
            ) : scalpVariant === "V4_5_PHASE1_A_PLUS_ONLY" ? (
              <div
                role="status"
                className="flex items-center gap-2 rounded-lg border border-emerald-500/45 bg-emerald-500/12 px-3.5 py-2 text-xs text-emerald-100"
              >
                <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-300" />
                <span>
                  <strong>V4.5 A+ WALL 0.25 (7/8 Mo)</strong> — Phase 1 promoted accuracy preset:
                  V4 Multi-Playbook 5m + hard opposing wall veto (&lt; 0.25R) +{" "}
                  <strong>AUTO_A_PLUS_ONLY</strong>. Verified across 8 real 2026 months (272t,
                  51.8% WR, +43.96R, PF 1.34, MaxDD 12.52R, 7/8 pos mo @ $0.57 stress).
                </span>
              </div>
            ) : scalpVariant === "V4_5_PHASE1_ACCURACY" ? (
              <div
                role="status"
                className="flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-100"
              >
                <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-300" />
                <span>
                  <strong>V4.5 WALL 0.25 (ALL SIGNALS)</strong> — V4 Multi-Playbook 5m + hard
                  opposing wall veto (&lt; 0.25R). Verified across 8 real 2026 months (363t,
                  50.4% WR, +47.20R, PF 1.26, MaxDD 15.42R, 6/8 pos mo @ $0.57 stress).
                </span>
              </div>
            ) : scalpVariant === "V4_MULTI_PLAYBOOK_5M" ? (
              <div
                role="status"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/45 bg-amber-500/12 px-3.5 py-2 text-xs text-amber-100"
              >
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-300" />
                  <span>
                    <strong className="mr-1.5 rounded border border-amber-400/50 bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] text-amber-200">
                      LEGACY BENCHMARK
                    </strong>
                    <strong>V4 MULTI-PLAYBOOK 5M</strong> — Frozen comparison baseline (8.5R deeper
                    drawdown vs. Compounder). Switch back to <strong>V4.5 Compounder</strong> for
                    live paper trading.
                  </span>
                </div>
              </div>
            ) : scalpVariant === "HIGH_WR_15M_PULLBACK" || scalpVariant === "HIGH_WR_15M_DUAL" ? (
              <div
                role="status"
                className="flex items-center gap-2 rounded-lg border border-cyan-500/35 bg-cyan-500/10 px-3.5 py-2 text-xs text-cyan-100"
              >
                <ShieldCheck className="h-4 w-4 shrink-0 text-cyan-300" />
                <span>
                  <strong>
                    {scalpVariant === "HIGH_WR_15M_PULLBACK" ? "HIGH-WR 15M v3" : "HIGH-WR DUAL LAB"}
                  </strong>{" "}
                  — Legacy 1H+15m EMA20/50 trend-value pullbacks (low cadence). Switch to{" "}
                  <strong>v4 Multi-Playbook 5m</strong> for full 15m→5m scalp cadence.
                </span>
              </div>
            ) : (
              <div
                role="status"
                className="flex items-center gap-2 rounded-lg border border-cyan-500/35 bg-cyan-500/10 px-3.5 py-2 text-xs text-cyan-100"
              >
                <Info className="h-4 w-4 shrink-0 text-cyan-300" />
                <span>
                  <strong>SCALP V2 LEGACY</strong> — 5m FVG + Tight Reversal comparison mode (1.8R LIMIT). Switch to{" "}
                  <strong>v4 Multi-Playbook 5m</strong> for Multi-Playbook Regime-Adaptive execution.
                </span>
              </div>
            )}
          </div>
        )}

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
              Includes automatic +{mode === "SCALP" ? 14 : 10}d indicator warmup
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

        {/* Live Desk Psychology & Regime Telemetry Strip */}
        {snapshot?.psychology && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800/90 bg-zinc-900/60 px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="flex items-center gap-1.5 font-medium text-zinc-300">
                <Brain className="h-3.5 w-3.5 text-cyan-400" />
                Desk State:
              </span>
              <span
                className={`rounded px-2 py-0.5 font-mono text-[11px] font-semibold ${
                  snapshot.psychology.mentalState === "CALM"
                    ? "bg-emerald-500/15 text-emerald-300"
                    : snapshot.psychology.mentalState.includes("LOCK")
                    ? "bg-rose-500/15 text-rose-300"
                    : "bg-amber-500/15 text-amber-300"
                }`}
              >
                {snapshot.psychology.mentalState}
              </span>
              <span className="font-mono text-[11px] text-zinc-300">
                Stack: <strong className="text-cyan-300">{snapshot.psychology.trendStack}</strong>
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-zinc-400">
              <span>
                Trades/Day:{" "}
                <strong className="text-zinc-200">
                  {snapshot.psychology.tradesToday}/{mode === "SCALP" ? maxDailyTrades : 2}
                </strong>
              </span>
              <span>
                Day PnL:{" "}
                <strong
                  className={
                    snapshot.psychology.dailyPnlR >= 0 ? "text-emerald-400" : "text-rose-400"
                  }
                >
                  {snapshot.psychology.dailyPnlR >= 0 ? "+" : ""}
                  {snapshot.psychology.dailyPnlR.toFixed(2)}R
                </strong>
              </span>
              <span>
                Streak: <strong className="text-zinc-200">{snapshot.psychology.consecutiveLosses}L</strong>
              </span>
              <span>
                ADR:{" "}
                <strong className="text-zinc-200">
                  {(snapshot.psychology.adrUsedPct * 100).toFixed(0)}%
                </strong>
              </span>
              <span>
                15m EMA20:{" "}
                <strong className="text-zinc-200">
                  {snapshot.psychology.ema20DistAtr !== null
                    ? `${snapshot.psychology.ema20DistAtr.toFixed(2)} ATR`
                    : "-"}
                </strong>
              </span>
              <span>
                Psych Blocked:{" "}
                <strong className="text-amber-300">{snapshot.psychology.totalBlocked}</strong>
              </span>
            </div>
          </div>
        )}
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
                {displayedSource === "FINAGE_REST" ? "FINAGE VERIFIED" : displayedSource}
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
              {displayedAnalysisStats.newsCalendarCoverage && (
                <>
                  <span className="text-zinc-600">|</span>
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                      displayedAnalysisStats.newsCalendarCoverage === "FULL"
                        ? "bg-emerald-500/15 text-emerald-300"
                        : "bg-amber-500/15 text-amber-300"
                    }`}
                  >
                    News: {displayedAnalysisStats.newsCalendarCoverage} ({displayedAnalysisStats.blockedByNews} blk)
                  </span>
                </>
              )}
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
              {displayedLatestBarTime && (
                <span
                  className="rounded bg-zinc-900 px-1.5 py-0.5 text-zinc-300"
                  title="Latest closed candle timestamp in this analyzed dataset (UTC)"
                >
                  Last bar {new Date(displayedLatestBarTime).toISOString().slice(0, 16).replace("T", " ")}Z
                </span>
              )}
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
              <button
                type="button"
                onClick={() => void handleDownloadReport("csv")}
                disabled={downloadingReport !== null}
                title="Download spreadsheet-ready CSV of every trade"
                className="rounded-md border border-sky-500/40 bg-sky-500/10 px-2 py-1 font-mono text-[11px] text-sky-300 transition hover:border-sky-400 hover:bg-sky-500/20 disabled:opacity-60"
              >
                {downloadingReport === "csv" ? "..." : ".csv"}
              </button>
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
            <div className="flex items-center justify-between gap-2 text-[11px] text-emerald-300/90">
              <div className="flex items-center gap-1.5">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                <span>{lastSuccessNotice}</span>
              </div>
              <button
                type="button"
                onClick={() => setLastSuccessNotice(null)}
                aria-label="Dismiss run summary"
                className="rounded p-0.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      )}

      {/* Unified Multi-Asset Daily Desk Cadence Card (from Scan Full Desk) */}
      {deskScanData && (
        <section className="space-y-3 rounded-xl border border-cyan-500/30 bg-zinc-950/85 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Radar className="h-4 w-4 text-cyan-400" />
              <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-100">
                Daily Desk Cadence ({deskScanData.daysRequested}D Multi-Asset • XAUUSD + BTCUSD)
              </h2>
            </div>
            <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-zinc-400">
              <span>
                Scalps/Day:{" "}
                <strong className="text-cyan-300">
                  {deskScanData.combinedSummary.combinedScalpsPerDay.toFixed(2)}
                </strong>{" "}
                ({deskScanData.combinedSummary.combinedScalpFilledPerDay.toFixed(2)} filled)
              </span>
              <span>
                Swings/Day:{" "}
                <strong className="text-emerald-300">
                  {deskScanData.combinedSummary.combinedSwingsPerDay.toFixed(2)}
                </strong>{" "}
                ({deskScanData.combinedSummary.combinedSwingFilledPerDay.toFixed(2)} filled)
              </span>
              <span>
                Approved:{" "}
                <strong className="text-zinc-100">
                  {deskScanData.combinedSummary.approvedCount}/{deskScanData.combinedSummary.totalSignals}
                </strong>
              </span>
              <span>
                WR%:{" "}
                <strong className="text-emerald-400">
                  {deskScanData.combinedSummary.winRatePct.toFixed(1)}%
                </strong>
              </span>
              <span>
                Net R:{" "}
                <strong
                  className={
                    deskScanData.combinedSummary.totalNetR >= 0
                      ? "text-emerald-400"
                      : "text-rose-400"
                  }
                >
                  {deskScanData.combinedSummary.totalNetR >= 0 ? "+" : ""}
                  {deskScanData.combinedSummary.totalNetR.toFixed(2)}R
                </strong>
              </span>
              <span>
                PF:{" "}
                <strong className="text-zinc-100">
                  {deskScanData.combinedSummary.profitFactor.toFixed(2)}
                </strong>
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {deskScanData.profiles.map((p) => (
              <button
                key={p.key}
                type="button"
                onClick={() => {
                  const nextTf: Timeframe = p.mode === "SCALP" ? "5m" : "15m";
                  setInstrument(p.instrument);
                  setMode(p.mode);
                  setTf(nextTf);
                  setPlaybookFilter("ALL");
                  setSelectedDossierId(null);
                  void loadCachedView(p.instrument, p.mode, nextTf, true);
                }}
                className={`rounded-lg border p-2.5 text-left transition ${
                  instrument === p.instrument && mode === p.mode
                    ? "border-cyan-500/60 bg-cyan-500/10"
                    : "border-zinc-800 bg-zinc-900/60 hover:border-zinc-700"
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="font-mono text-xs font-semibold text-zinc-100">
                    {p.instrument} {p.mode}
                  </span>
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold ${
                      p.sourceUsed === "FINAGE_REST"
                        ? "bg-emerald-500/20 text-emerald-300"
                        : "bg-amber-500/15 text-amber-300"
                    }`}
                  >
                    {p.sourceUsed === "FINAGE_REST" ? "FINAGE" : p.sourceUsed}
                  </span>
                </div>
                <div className="mt-1 flex items-center justify-between font-mono text-[11px] text-zinc-400">
                  <span>
                    {p.signalsTotal} sig ({p.signalsPerDay.toFixed(2)}/d)
                  </span>
                  <span className="text-zinc-200">{p.winRatePct.toFixed(1)}% WR</span>
                  <span className={p.totalNetR >= 0 ? "text-emerald-400" : "text-rose-400"}>
                    {p.totalNetR >= 0 ? "+" : ""}
                    {p.totalNetR.toFixed(2)}R
                  </span>
                </div>
              </button>
            ))}
          </div>

          {deskScanData.recentSignals.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              <span className="text-[11px] text-zinc-500">Latest Cross-Asset Signals:</span>
              {deskScanData.recentSignals.slice(0, 6).map((sig) => (
                <button
                  key={sig.id}
                  type="button"
                  onClick={() => {
                    const nextTf: Timeframe = sig.triggerTimeframe;
                    setInstrument(sig.instrument);
                    setMode(sig.mode);
                    setTf(nextTf);
                    setPlaybookFilter("ALL");
                    setSelectedDossierId(sig.id);
                    void loadCachedView(sig.instrument, sig.mode, nextTf, true);
                  }}
                  className="flex items-center gap-1 rounded border border-zinc-800 bg-zinc-900/80 px-2 py-0.5 font-mono text-[10px] text-zinc-300 transition hover:border-cyan-500/50 hover:text-white"
                >
                  <span
                    className={sig.direction === "LONG" ? "text-emerald-400" : "text-rose-400"}
                  >
                    {sig.direction === "LONG" ? "▲" : "▼"}
                  </span>
                  <span>
                    {sig.instrument} {sig.mode}
                  </span>
                  {sig.setupGrade && <span className="text-zinc-400">[{sig.setupGrade}]</span>}
                </button>
              ))}
            </div>
          )}
        </section>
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
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-zinc-500">Markers:</span>
                <button
                  type="button"
                  onClick={() => setMarkersFilter("ALL")}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                    markersFilter === "ALL"
                      ? "bg-zinc-200 text-zinc-950"
                      : "bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  All Signals
                </button>
                <button
                  type="button"
                  onClick={() => setMarkersFilter("APPROVED_ONLY")}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                    markersFilter === "APPROVED_ONLY"
                      ? "bg-emerald-500/25 text-emerald-200 border border-emerald-500/40"
                      : "bg-zinc-900 text-zinc-400 hover:text-zinc-200 border border-transparent"
                  }`}
                >
                  Approved Only
                </button>
                <button
                  type="button"
                  onClick={() => setShowEmas((prev) => !prev)}
                  className={`rounded-md border px-2.5 py-1 font-mono text-[11px] font-medium transition ${
                    showEmas
                      ? "border-cyan-500/40 bg-cyan-500/15 text-cyan-200"
                      : "border-zinc-800 bg-zinc-900 text-zinc-500 hover:text-zinc-200"
                  }`}
                  title="Toggle causal EMA 20 (cyan) and EMA 50 (violet) overlays"
                >
                  EMA 20/50: {showEmas ? "ON" : "OFF"}
                </button>
                <button
                  type="button"
                  onClick={() => setShowStructureOverlay((prev) => !prev)}
                  className={`rounded-md border px-2.5 py-1 font-mono text-[11px] font-medium transition ${
                    showStructureOverlay
                      ? "border-sky-500/40 bg-sky-500/15 text-sky-200"
                      : "border-zinc-800 bg-zinc-900 text-zinc-500 hover:text-zinc-200"
                  }`}
                  title="Toggle optional experimental Market Context support/resistance/invalidation lines for selected signal"
                >
                  Structure (Exp): {showStructureOverlay ? "ON" : "OFF"}
                </button>
                <button
                  type="button"
                  aria-pressed={showFilteredSignals}
                  onClick={() => setShowFilteredSignals((prev) => !prev)}
                  className={`rounded-md border px-2.5 py-1 font-mono text-[11px] font-medium transition ${
                    showFilteredSignals
                      ? "border-amber-500/45 bg-amber-500/20 text-amber-200"
                      : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                  }`}
                  title="Show burst-suppressed, overlap, and unfilled/vetoed markers on chart & Signal List"
                >
                  Show Filtered ({filteredOutCount})
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-3 font-mono text-[10px] text-zinc-500">
                <span className="text-emerald-400">✓ WIN</span>
                <span className="text-rose-400">✕ LOSS</span>
                <span className="text-slate-300">BE</span>
                <span className="text-cyan-300">● LIVE [A+]</span>
                <span>UNFILLED / VETOED</span>
              </div>
            </div>

            {/* Playbook Filter & WR% Breakdown Pill Bar */}
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="text-[11px] text-zinc-500">Playbooks:</span>
              <button
                type="button"
                onClick={() => setPlaybookFilter("ALL")}
                className={`rounded-md border px-2.5 py-1 font-mono text-[11px] transition ${
                  playbookFilter === "ALL"
                    ? "border-zinc-500 bg-zinc-200 font-semibold text-zinc-950"
                    : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                }`}
              >
                All Playbooks ({playbookStats.total})
              </button>
              {(
                (scalpVariant === "V5_MICRO_SCALP_1M" && mode === "SCALP"
                  ? [
                      { id: "M1_TREND_MICRO_PULLBACK", label: "M1 Pullback" },
                      { id: "M1_RANGE_SWEEP_RECLAIM", label: "M1 Range Sweep" },
                    ]
                  : [
                      { id: "TREND_VALUE_PULLBACK", label: "P1 Pullback" },
                      { id: "SESSION_BOS_CONTINUATION", label: "P2 Session BOS" },
                      { id: "RANGE_SWEEP_REVERSION", label: "P3 Range Sweep" },
                    ]) as { id: PlaybookId; label: string }[]
              )
                .filter((pb) => playbookStats.byId[pb.id].count > 0 || playbookFilter === pb.id)
                .map((pb) => {
                  const st = playbookStats.byId[pb.id];
                  const isActive = playbookFilter === pb.id;
                  return (
                    <button
                      key={pb.id}
                      type="button"
                      onClick={() => setPlaybookFilter(isActive ? "ALL" : pb.id)}
                      className={`rounded-md border px-2.5 py-1 font-mono text-[11px] tabular-nums transition ${
                        isActive
                          ? "border-cyan-500/50 bg-cyan-500/20 text-cyan-200 font-semibold"
                          : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {pb.label} ({st.count}
                      {st.closed > 0 ? ` • ${st.wr}% WR` : ""})
                    </button>
                  );
                })}
            </div>
          </div>

          <PriceChart
            candles={activeCandles}
            emaSeries={emaByTf[tf] ?? null}
            showEmas={showEmas}
            showStructureOverlay={showStructureOverlay}
            timeframe={tf}
            resetKey={`${instrument}:${mode}:${tf}:${displayedFetchedAt ?? 0}`}
            magnets={snapshot?.magnets ?? []}
            dossiers={chartDossiers}
            selectedDossier={selectedDossier}
            signalOutcomes={mergedOutcomes}
            markersFilter={markersFilter}
            showFiltered={showFilteredSignals}
            onSelectDossier={(d) => setSelectedDossierId(d ? d.id : null)}
            onOpenThesis={(d) =>
              setThesisModel(
                buildTradeThesisFromDossier(d, mergedOutcomes[d.id] ?? null, { mtdLadderMult })
              )
            }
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

          {/* Side-by-Side Latest Run: All Emitted Signals vs Approved Signals Only */}
          {liveAllSummary && liveApprovedSummary && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-3.5">
                <div className="flex items-center justify-between text-[11px] font-medium text-zinc-400">
                  <span>
                    All Emitted Signals ({currentRunMeta?.daysRequested ?? days}D {instrument} {mode})
                  </span>
                  <span className="font-mono text-[10px] text-zinc-500">
                    Exp {liveAllSummary.expectancyR >= 0 ? "+" : ""}
                    {liveAllSummary.expectancyR.toFixed(3)}R
                  </span>
                </div>
                <div className="mt-1.5 grid grid-cols-4 gap-2 font-mono text-xs">
                  <div>
                    <div className="text-[10px] text-zinc-500">Closed</div>
                    <div className="text-sm font-bold text-zinc-100">
                      {liveAllSummary.closedTrades}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-zinc-500">WR%</div>
                    <div className="text-sm font-bold text-zinc-100">
                      {liveAllSummary.closedTrades > 0
                        ? `${liveAllSummary.winRatePct.toFixed(1)}%`
                        : "N/A"}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-zinc-500">Net R</div>
                    <div
                      className={`text-sm font-bold ${
                        liveAllSummary.totalNetR >= 0
                          ? "text-emerald-400"
                          : "text-rose-400"
                      }`}
                    >
                      {liveAllSummary.totalNetR >= 0 ? "+" : ""}
                      {liveAllSummary.totalNetR.toFixed(2)}R
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-zinc-500">PF</div>
                    <div className="text-sm font-bold text-zinc-100">
                      {liveAllSummary.profitFactor.toFixed(2)}
                    </div>
                  </div>
                </div>
                <div className="mt-1.5 font-mono text-[10px] text-zinc-500">
                  {liveAllSummary.wins}W / {liveAllSummary.losses}L
                  {(liveAllSummary.breakevens ?? 0) > 0 ? ` / ${liveAllSummary.breakevens}BE` : ""} •{" "}
                  {liveAllSummary.unfilled} unfilled • {liveAllSummary.skippedWhileBusy} busy
                  {liveAllSummary.limitFillRatePct !== null
                    ? ` • Fill ${liveAllSummary.limitFillRatePct.toFixed(0)}%`
                    : ""}
                  {snapshot?.psychology ? ` • PsychBlk ${snapshot.psychology.totalBlocked}` : ""}
                </div>
                <div className="mt-1 font-mono text-[10px] text-zinc-400">
                  BUY: <span className="text-emerald-400">{directionStats.buyWr}</span> ({directionStats.buyN}t, {directionStats.buyR >= 0 ? "+" : ""}{directionStats.buyR.toFixed(2)}R) • SELL:{" "}
                  <span className="text-rose-400">{directionStats.sellWr}</span> ({directionStats.sellN}t, {directionStats.sellR >= 0 ? "+" : ""}{directionStats.sellR.toFixed(2)}R)
                </div>
                {liveAllSummary.closedTrades > 0 && (
                  <div className="mt-1 font-mono text-[10px] text-zinc-400">
                    Wilson [{(liveAllSummary.wilson95LowPct ?? 0).toFixed(0)}–{(liveAllSummary.wilson95HighPct ?? 0).toFixed(0)}%] • MaxDD {(liveAllSummary.maxDrawdownR ?? 0).toFixed(2)}R • MedHold {liveAllSummary.medianHoldMinutes ?? 0}m
                  </div>
                )}
              </div>

              <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-3.5">
                <div className="flex items-center justify-between text-[11px] font-medium text-emerald-300">
                  <span>
                    Approved Signals ({currentRunMeta?.daysRequested ?? days}D {instrument} {mode})
                  </span>
                  <span className="font-mono text-[10px] text-emerald-400/80">
                    Exp {liveApprovedSummary.expectancyR >= 0 ? "+" : ""}
                    {liveApprovedSummary.expectancyR.toFixed(3)}R
                  </span>
                </div>
                <div className="mt-1.5 grid grid-cols-4 gap-2 font-mono text-xs">
                  <div>
                    <div className="text-[10px] text-zinc-500">Closed</div>
                    <div className="text-sm font-bold text-zinc-100">
                      {liveApprovedSummary.closedTrades}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-zinc-500">WR%</div>
                    <div className="text-sm font-bold text-emerald-300">
                      {liveApprovedSummary.closedTrades > 0
                        ? `${liveApprovedSummary.winRatePct.toFixed(1)}%`
                        : "N/A"}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-zinc-500">Net R</div>
                    <div
                      className={`text-sm font-bold ${
                        liveApprovedSummary.totalNetR >= 0
                          ? "text-emerald-400"
                          : "text-rose-400"
                      }`}
                    >
                      {liveApprovedSummary.totalNetR >= 0 ? "+" : ""}
                      {liveApprovedSummary.totalNetR.toFixed(2)}R
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-zinc-500">PF</div>
                    <div className="text-sm font-bold text-zinc-100">
                      {liveApprovedSummary.profitFactor.toFixed(2)}
                    </div>
                  </div>
                </div>
                <div className="mt-1.5 font-mono text-[10px] text-zinc-500">
                  {liveApprovedSummary.wins}W / {liveApprovedSummary.losses}L
                  {(liveApprovedSummary.breakevens ?? 0) > 0
                    ? ` / ${liveApprovedSummary.breakevens}BE`
                    : ""}{" "}
                  • {liveApprovedSummary.unfilled} unfilled •{" "}
                  {liveApprovedSummary.skippedWhileBusy} busy
                  {liveApprovedSummary.limitFillRatePct !== null
                    ? ` • Fill ${liveApprovedSummary.limitFillRatePct.toFixed(0)}%`
                    : ""}
                </div>
                {liveApprovedSummary.closedTrades > 0 && (
                  <div className="mt-1 font-mono text-[10px] text-emerald-300/80">
                    Wilson [{(liveApprovedSummary.wilson95LowPct ?? 0).toFixed(0)}–{(liveApprovedSummary.wilson95HighPct ?? 0).toFixed(0)}%] • MaxDD {(liveApprovedSummary.maxDrawdownR ?? 0).toFixed(2)}R • MedHold {liveApprovedSummary.medianHoldMinutes ?? 0}m
                  </div>
                )}
                {currentRunMeta?.weightedApprovedSummary &&
                  currentRunMeta.weightedApprovedSummary.closedTrades > 0 && (
                    <div className="mt-1 font-mono text-[10px] text-cyan-300/90">
                      Risk-Weighted ({currentRunMeta.weightedApprovedSummary.highVolAtrRiskMult.toFixed(2)}x High-ATR
                      {currentRunMeta.weightedApprovedSummary.mtdSoftLadderEnabled ? " × MTD" : ""}
                      ):{" "}
                      <strong>
                        {currentRunMeta.weightedApprovedSummary.totalNetR >= 0 ? "+" : ""}
                        {currentRunMeta.weightedApprovedSummary.totalNetR.toFixed(2)}R
                      </strong>{" "}
                      • PF {currentRunMeta.weightedApprovedSummary.profitFactor.toFixed(2)} • MaxDD{" "}
                      {currentRunMeta.weightedApprovedSummary.maxDrawdownR.toFixed(2)}R
                    </div>
                  )}
              </div>
            </div>
          )}

          {/* Journal Summary Comparison (SQLite Persisted: Manual + Forward Sim Physics) */}
          {status?.journalStats && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 px-0.5 text-[11px] text-zinc-500">
                <span>All-Time SQLite Ledger (All Saved Runs • XAUUSD + BTCUSD)</span>
                <div className="flex flex-wrap items-center gap-1.5 font-mono">
                  <span>{status.journalStats.totalDossiers} total saved</span>
                  {activeKeepIds.length > 0 &&
                    status.journalStats.totalDossiers > activeKeepIds.length && (
                      <button
                        type="button"
                        disabled={cleaningBusy}
                        onClick={() => void handleCleanupRecords("KEEP_RUN_SIGNALS")}
                        className="flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold text-amber-200 transition hover:bg-amber-500/20 disabled:opacity-50"
                        title="Delete older SQLite records outside the current active run(s)"
                      >
                        <Trash2 className="h-3 w-3" />
                        Clean Old ({status.journalStats.totalDossiers - activeKeepIds.length})
                      </button>
                    )}
                  {confirmCleanupAction ? (
                    <span className="flex items-center gap-1 rounded border border-rose-500/50 bg-rose-500/15 px-2 py-0.5 text-[10px] text-rose-200">
                      <span>
                        {confirmCleanupAction === "FULL_RESET"
                          ? "Reset signals + candle cache?"
                          : "Clear all saved dossiers?"}
                      </span>
                      <button
                        type="button"
                        disabled={cleaningBusy}
                        onClick={() => void handleCleanupRecords(confirmCleanupAction)}
                        className="rounded bg-rose-600 px-1.5 py-0.5 font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                      >
                        {cleaningBusy ? "Cleaning..." : "Confirm"}
                      </button>
                      <button
                        type="button"
                        disabled={cleaningBusy}
                        onClick={() => setConfirmCleanupAction(null)}
                        className="rounded bg-zinc-800 px-1.5 py-0.5 text-zinc-300 hover:bg-zinc-700"
                      >
                        Cancel
                      </button>
                    </span>
                  ) : (
                    <>
                      {status.journalStats.totalDossiers > 0 && (
                        <button
                          type="button"
                          disabled={cleaningBusy}
                          onClick={() => setConfirmCleanupAction("CLEAR_ALL_DOSSIERS")}
                          className="flex items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[10px] text-zinc-300 transition hover:border-rose-500/50 hover:text-rose-200 disabled:opacity-50"
                        >
                          <Trash2 className="h-3 w-3" />
                          Clear Saved
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={cleaningBusy}
                        onClick={() => setConfirmCleanupAction("FULL_RESET")}
                        className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[10px] text-zinc-400 transition hover:border-rose-500/50 hover:text-rose-200 disabled:opacity-50"
                        title="Clear all saved signals and cached 1m bars so next fetch pulls fresh from Finage"
                      >
                        Reset Cache + Data
                      </button>
                    </>
                  )}
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3.5">
                  <div className="text-[11px] text-zinc-500">Awaiting Review (Ledger)</div>
                  <div className="mt-1 font-mono text-xl font-bold text-amber-300">
                    {status.journalStats.pendingCount}
                  </div>
                </div>
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3.5">
                  <div className="text-[11px] text-zinc-500">Approved / Vetoed (Ledger)</div>
                  <div className="mt-1 font-mono text-xl font-bold text-zinc-100">
                    {status.journalStats.approvedCount} / {status.journalStats.vetoedCount}
                  </div>
                </div>
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3.5">
                  <div className="text-[11px] text-zinc-500">Ledger Approved WR</div>
                  <div
                    className={`mt-1 font-mono text-xl font-bold ${
                      status.journalStats.humanApprovedClosed.total === 0
                        ? "text-zinc-400"
                        : status.journalStats.humanApprovedClosed.winRatePct >= 50
                        ? "text-emerald-400"
                        : "text-rose-400"
                    }`}
                  >
                    {status.journalStats.humanApprovedClosed.winRatePct.toFixed(1)}%
                  </div>
                  <div className="mt-0.5 font-mono text-[10px] text-zinc-500">
                    {status.journalStats.humanApprovedClosed.wins}W /{" "}
                    {status.journalStats.humanApprovedClosed.losses}L
                    {status.journalStats.humanApprovedClosed.profitFactor !== undefined
                      ? ` • PF ${status.journalStats.humanApprovedClosed.profitFactor.toFixed(2)}`
                      : ""}
                    {(status.journalStats.humanApprovedClosed.simClosed ?? 0) > 0 &&
                      ` (${status.journalStats.humanApprovedClosed.manualClosed ?? 0}M/${status.journalStats.humanApprovedClosed.simClosed ?? 0}S)`}
                  </div>
                </div>
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-3.5">
                  <div className="text-[11px] text-zinc-500">Ledger Approved Net R</div>
                  <div
                    className={`mt-1 font-mono text-xl font-bold ${
                      status.journalStats.humanApprovedClosed.totalR >= 0
                        ? "text-emerald-400"
                        : "text-rose-400"
                    }`}
                  >
                    {status.journalStats.humanApprovedClosed.totalR >= 0 ? "+" : ""}
                    {status.journalStats.humanApprovedClosed.totalR.toFixed(2)}R
                  </div>
                  <div className="mt-0.5 font-mono text-[10px] text-zinc-500">
                    All closed: {status.journalStats.allClosed.totalR >= 0 ? "+" : ""}
                    {status.journalStats.allClosed.totalR.toFixed(2)}R (
                    {status.journalStats.allClosed.wins}W/{status.journalStats.allClosed.losses}L)
                  </div>
                </div>
              </div>

              {/* Phase 4: Objective Human Edge Scorecard (Pre-Exit Locked) */}
              {status.journalStats.humanVetoScorecard && (
                <div
                  data-testid="human-edge-scorecard"
                  className="grid grid-cols-1 gap-2.5 rounded-xl border border-zinc-800 bg-zinc-950/80 p-3.5 font-mono text-xs tabular-nums sm:grid-cols-3"
                >
                  <div className="space-y-0.5">
                    <div className="text-[10px] uppercase tracking-wider text-emerald-400">
                      Approved (Realized)
                    </div>
                    <div className="text-sm font-bold text-zinc-100">
                      {status.journalStats.humanVetoScorecard.approved.total}t ·{" "}
                      {status.journalStats.humanVetoScorecard.approved.wins}W/
                      {status.journalStats.humanVetoScorecard.approved.losses}L ·{" "}
                      {status.journalStats.humanVetoScorecard.approved.winRatePct.toFixed(1)}%
                    </div>
                    <div className="text-[11px] text-zinc-400">
                      Net{" "}
                      <strong
                        className={
                          status.journalStats.humanVetoScorecard.approved.netR >= 0
                            ? "text-emerald-400"
                            : "text-rose-400"
                        }
                      >
                        {status.journalStats.humanVetoScorecard.approved.netR >= 0 ? "+" : ""}
                        {status.journalStats.humanVetoScorecard.approved.netR.toFixed(2)}R
                      </strong>{" "}
                      · PF {status.journalStats.humanVetoScorecard.approved.profitFactor.toFixed(2)}
                    </div>
                  </div>
                  <div className="space-y-0.5 border-t border-zinc-800 pt-2 sm:border-t-0 sm:border-l sm:pt-0 sm:pl-3">
                    <div className="text-[10px] uppercase tracking-wider text-amber-300">
                      Vetoed (Counterfactual)
                    </div>
                    <div className="text-sm font-bold text-zinc-100">
                      {status.journalStats.humanVetoScorecard.vetoedCounterfactual.total}t ·{" "}
                      {status.journalStats.humanVetoScorecard.vetoedCounterfactual.wins}W/
                      {status.journalStats.humanVetoScorecard.vetoedCounterfactual.losses}L ·{" "}
                      {status.journalStats.humanVetoScorecard.vetoedCounterfactual.winRatePct.toFixed(1)}%
                    </div>
                    <div className="text-[11px] text-zinc-400">
                      Sim{" "}
                      <strong
                        className={
                          status.journalStats.humanVetoScorecard.vetoedCounterfactual.netR >= 0
                            ? "text-emerald-400"
                            : "text-rose-400"
                        }
                      >
                        {status.journalStats.humanVetoScorecard.vetoedCounterfactual.netR >= 0
                          ? "+"
                          : ""}
                        {status.journalStats.humanVetoScorecard.vetoedCounterfactual.netR.toFixed(2)}R
                      </strong>{" "}
                      · PF{" "}
                      {status.journalStats.humanVetoScorecard.vetoedCounterfactual.profitFactor.toFixed(
                        2
                      )}
                    </div>
                  </div>
                  <div className="space-y-0.5 border-t border-zinc-800 pt-2 sm:border-t-0 sm:border-l sm:pt-0 sm:pl-3">
                    <div className="text-[10px] uppercase tracking-wider text-cyan-300">
                      Human Veto Lift (R)
                    </div>
                    <div
                      className={`text-lg font-bold ${
                        status.journalStats.humanVetoScorecard.humanVetoLiftR > 0
                          ? "text-emerald-400"
                          : status.journalStats.humanVetoScorecard.humanVetoLiftR < 0
                            ? "text-rose-400"
                            : "text-zinc-300"
                      }`}
                    >
                      {status.journalStats.humanVetoScorecard.humanVetoLiftR >= 0 ? "+" : ""}
                      {status.journalStats.humanVetoScorecard.humanVetoLiftR.toFixed(2)}R
                    </div>
                    <div className="text-[10px] text-zinc-500">
                      Approved − All-Emitted (
                      {status.journalStats.humanVetoScorecard.allEmitted.netR >= 0 ? "+" : ""}
                      {status.journalStats.humanVetoScorecard.allEmitted.netR.toFixed(2)}R)
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Right Column: Signal List / Layer 4 Human Veto Desk + Blocked Candidates */}
        <aside className="space-y-3 lg:col-span-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-zinc-100">
              Layer 4 Desk
            </h2>
            <div className="flex items-center gap-1 text-[11px]">
              <button
                type="button"
                onClick={() => setAsideTab("SIGNALS")}
                className={`rounded-md border px-2.5 py-1 font-mono transition ${
                  asideTab === "SIGNALS"
                    ? "border-emerald-500/45 bg-emerald-500/15 font-semibold text-emerald-200"
                    : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                }`}
              >
                Signals ({inboxDossiers.length})
              </button>
              <button
                type="button"
                onClick={() => setAsideTab("BLOCKED")}
                className={`rounded-md border px-2.5 py-1 font-mono transition ${
                  asideTab === "BLOCKED"
                    ? "border-amber-500/45 bg-amber-500/15 font-semibold text-amber-200"
                    : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                }`}
              >
                Blocked ({displayedBlockedCandidates.length})
              </button>
            </div>
          </div>

          {asideTab === "SIGNALS" ? (
            <DossierInbox
              dossiers={inboxDossiers}
              signalOutcomes={mergedOutcomes}
              runSignalIds={currentRunMeta?.signalIds ?? null}
              hasActiveRun={currentRunMeta !== null}
              runSignalCount={inboxPartition.currentRunCount}
              allHistoryCount={inboxPartition.allHistoryCount}
              runLabel={currentRunMeta ? `${currentRunMeta.daysRequested}D Run` : undefined}
              inboxScope={inboxScope}
              onScopeChange={setInboxScope}
              showFiltered={showFilteredSignals}
              filteredOutCount={filteredOutCount}
              selectedId={selectedDossierId}
              loading={initialLoading || analyzing}
              loadingText={
                analyzing
                  ? "Scanning candles for Layer 1–3 signals…"
                  : "Loading saved Signal List from SQLite…"
              }
              triaging={triaging}
              cleaningOld={cleaningBusy}
              onAutoTriage={handleAutoTriage}
              onCleanOldProfile={() =>
                handleCleanupRecords("KEEP_RUN_SIGNALS", { instrument, mode })
              }
              onSelect={(d) => {
                setSelectedDossierId(d.id);
                if (d.instrument !== instrument || d.mode !== mode) {
                  const nextTf: Timeframe = d.triggerTimeframe;
                  setInstrument(d.instrument);
                  setMode(d.mode);
                  setTf(nextTf);
                  setPlaybookFilter("ALL");
                  void loadCachedView(d.instrument, d.mode, nextTf, true);
                }
              }}
              onOpenThesis={(d) =>
                setThesisModel(
                  buildTradeThesisFromDossier(d, mergedOutcomes[d.id] ?? null, { mtdLadderMult })
                )
              }
              onDecision={handleDecision}
              onOutcome={handleOutcome}
            />
          ) : (
            <div className="max-h-[680px] space-y-2.5 overflow-y-auto pr-1">
              {displayedBlockedCandidates.length === 0 ? (
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-6 text-center text-xs text-zinc-500">
                  No blocked candidates captured yet. Run Fetch &amp; Analyze to inspect filtered sweeps in the 6-point Trade Thesis drawer.
                </div>
              ) : (
                displayedBlockedCandidates.map((c) => {
                  const amd = classifyAmdPhase(c.resolvedAt || c.armedAt, c.session);
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setThesisModel(buildTradeThesisFromCandidate(c))}
                      className="w-full rounded-xl border border-zinc-800 bg-zinc-950/75 p-3 text-left transition hover:border-amber-500/45 hover:bg-zinc-900/70"
                    >
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="flex items-center gap-1.5 font-mono">
                          <span
                            className={
                              c.direction === "LONG"
                                ? "font-semibold text-emerald-400"
                                : "font-semibold text-rose-400"
                            }
                          >
                            {c.direction}
                          </span>
                          <span className="text-zinc-200">{c.magnetKind}</span>
                        </span>
                        <span className="rounded border border-rose-500/35 bg-rose-500/10 px-1.5 py-0.5 font-mono text-[9px] text-rose-300">
                          {c.status.replace(/^REJECTED_|^EXPIRED_/, "").slice(0, 18)}
                        </span>
                      </div>
                      <p className="mt-1 line-clamp-2 text-[11px] text-zinc-400">
                        {c.reasonDetail}
                      </p>
                      <div className="mt-1.5 flex items-center justify-between font-mono text-[10px] text-zinc-500 tabular-nums">
                        <span>{amd.shortLabel} · {c.htfBias}</span>
                        <span>
                          {new Date(c.resolvedAt || c.armedAt)
                            .toISOString()
                            .slice(5, 16)
                            .replace("T", " ")}Z
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          )}
        </aside>
      </div>
        </>
      )}

      {/* 6-Point Institutional Trade Thesis Drawer / Bottom Sheet */}
      {thesisModel && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Trade thesis drawer"
          data-testid="trade-thesis-drawer"
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 backdrop-blur-[2px] sm:items-center sm:p-4"
          onClick={() => setThesisModel(null)}
        >
          <div
            className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-t-2xl border border-zinc-800 bg-zinc-950 p-3 pb-24 shadow-2xl sm:rounded-2xl sm:p-4 sm:pb-4"
            onClick={(e) => e.stopPropagation()}
          >
            <TradeThesisCard thesis={thesisModel} onClose={() => setThesisModel(null)} />
          </div>
        </div>
      )}
    </div>
  );
}
