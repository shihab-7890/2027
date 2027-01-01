import fs from "node:fs";
import path from "node:path";
import { resolveEffectiveDeskConfig } from "@/core/config-resolver";
import { computeEmaSeries } from "@/core/indicators";
import { annotateSignalsWithMarketContextStream } from "@/core/market-context";
import { assessNewsCalendarCoverage } from "@/core/news-blackout";
import {
  PRODUCTION_PROFILES,
  resolveActiveProfile,
  type ProductionProfileEntry,
} from "@/core/production-profiles";
import { ExpandingProbabilityCalibrator } from "@/core/probability-calibrator";
import { evaluateDossierSignalQuality } from "@/core/signal-quality";
import {
  analyzeMergedCandlesStartToEnd,
  analyzeStreamedCandlesStartToEnd,
  type RangeAnalysisStats,
} from "@/core/range-analyzer";
import {
  buildDeepReportCsv,
  buildDeepReportJson,
  buildDeepReportMarkdown,
  computePortfolioSummary,
  computeWeightedPortfolioSummary,
  type PortfolioSummaryStats,
  type WeightedPortfolioSummaryStats,
} from "@/core/report-builder";
import {
  resolveCostModelForPreset,
  type AutoApprovePolicy,
  type Candle,
  type CandidateAuditRecord,
  type CostPreset,
  type DataQualityAudit,
  type EngineSnapshot,
  type ExitReason,
  type Instrument,
  type NewsBlackoutEventInput,
  type ScalpModel,
  type SignalPhysicsAudit,
  type StrategyExperimentConfig,
  type Timeframe,
  type TradeDossier,
  type TradingMode,
} from "@/core/types";
import { generateRealisticDemoCandles } from "@/data/demo-generator";
import {
  buildDynamicFinageChunks,
  fetchLiveSpread,
  fetchMergedFinageRange,
  isValidIsoDate,
  MAX_DAYS_PER_CHUNK,
  shiftIsoDateDays,
  type FetchReport,
} from "@/data/finage-rest";
import { getDeskStore } from "@/db/store";
import { getLocalArchivesStatus } from "@/lib/archives";
import { getRiskEnvConfig } from "@/lib/env";

function loadNewsBlackoutFileEvents(): {
  bufferMinutes: number;
  events: NewsBlackoutEventInput[];
} {
  try {
    const filePath = path.join(process.cwd(), "data", "news-blackouts.json");
    if (!fs.existsSync(filePath)) return { bufferMinutes: 15, events: [] };
    const raw = JSON.parse(fs.readFileSync(filePath, "utf-8")) as {
      bufferMinutes?: number;
      events?: { name?: string; utc?: string; impact?: string }[];
    };
    const events: NewsBlackoutEventInput[] = [];
    for (const ev of raw.events ?? []) {
      if (!ev.utc) continue;
      const utcMs = Date.parse(ev.utc);
      if (!Number.isFinite(utcMs)) continue;
      events.push({
        name: ev.name ?? "USD Macro Event",
        utcMs,
        impact: ev.impact,
      });
    }
    return {
      bufferMinutes:
        typeof raw.bufferMinutes === "number" && Number.isFinite(raw.bufferMinutes)
          ? raw.bufferMinutes
          : 15,
      events,
    };
  } catch {
    return { bufferMinutes: 15, events: [] };
  }
}

export type DataSourceRequest = "AUTO" | "FINAGE" | "DEMO";
export type DataSourceUsed = "FINAGE_REST" | "DEMO_SIMULATION";

const MAX_BROWSER_DAYS = 90;

export class AnalyzeInputError extends Error {
  public readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "AnalyzeInputError";
  }
}

export interface AnalyzeRequestParams {
  instrument: Instrument;
  mode: TradingMode;
  days?: number;
  startDate?: string;
  endDate?: string;
  source?: DataSourceRequest;
  forceRefresh?: boolean;
  useBaseline?: boolean;
  scalpVariant?: ScalpModel;
  autoApprovePolicy?: AutoApprovePolicy;
  costPreset?: CostPreset;
  enableMacroNewsBlackout?: boolean;
  maxDailyTrades?: number;
  cleanOldRecords?: boolean;
}

export interface SignalOutcomeEntry {
  simStatus: SignalPhysicsAudit["simStatus"];
  exitReason?: ExitReason;
  netR: number | null;
  fillTime: number | null;
  exitTime: number | null;
  fillPrice?: number | null;
  exitPrice?: number | null;
  mfeR?: number;
  maeR?: number;
  barsHeld?: number;
  overlapSkipped?: boolean;
  tp1Hit?: boolean;
  crossedDataGap?: boolean;
  note?: string;
}

export interface EmaOverlaySeries {
  ema20: { time: number; value: number }[];
  ema50: { time: number; value: number }[];
}

function buildEmaOverlay(candles: readonly Candle[]): EmaOverlaySeries {
  if (candles.length === 0) return { ema20: [], ema50: [] };
  const e20 = computeEmaSeries(candles, 20);
  const e50 = computeEmaSeries(candles, 50);
  const ema20: { time: number; value: number }[] = [];
  const ema50: { time: number; value: number }[] = [];
  for (let i = 0; i < candles.length; i++) {
    const v20 = e20[i];
    if (v20 !== null) ema20.push({ time: candles[i].time, value: Number(v20.toFixed(4)) });
    const v50 = e50[i];
    if (v50 !== null) ema50.push({ time: candles[i].time, value: Number(v50.toFixed(4)) });
  }
  return { ema20, ema50 };
}

export interface CachedAnalysisRun {
  instrument: Instrument;
  mode: TradingMode;
  sourceUsed: DataSourceUsed;
  fetchedAt: number;
  durationMs: number;
  barsAnalyzed: number;
  daysRequested: number;
  liveSpread: number | null;
  strategyProfile: {
    key: ProductionProfileEntry["key"];
    status: ProductionProfileEntry["status"];
    badgeLabel: string;
    useBaseline: boolean;
    scalpVariant?: ScalpModel;
    executedStrategyId?: string;
    signalGateReferenceCostPreset?: CostPreset;
    autoApprovePolicy: AutoApprovePolicy;
    effectiveConfigFingerprint?: string;
    configWarnings?: string[];
    overrides: StrategyExperimentConfig;
  };
  fetchReport: FetchReport;
  analysisStats: RangeAnalysisStats;
  dataQuality: DataQualityAudit;
  snapshot: EngineSnapshot;
  candlesByTf: Record<Timeframe, Candle[]>;
  emaByTf: Partial<Record<Timeframe, EmaOverlaySeries>>;
  signals: TradeDossier[];
  /** Suppression audit kept outside the actionable signal/history list. */
  suppressedSignals?: TradeDossier[];
  /** Strictly in-memory diagnostic telemetry (zero SQLite bloat; replaced on next Fetch) */
  candidates: CandidateAuditRecord[];
  signalPhysics: SignalPhysicsAudit[];
}

export interface AnalyzeResponsePayload extends Omit<CachedAnalysisRun, "candidates" | "signalPhysics"> {
  candidateSummary: {
    totalCandidates: number;
    rejectedOrBlocked: number;
    confirmed: number;
  };
  blockedCandidates: CandidateAuditRecord[];
  newsStatus: "ACTIVE" | "MISSING" | "DISABLED";
  portfolioSummary: PortfolioSummaryStats;
  approvedPortfolioSummary: PortfolioSummaryStats;
  weightedApprovedSummary: WeightedPortfolioSummaryStats;
  signalOutcomes: Record<string, SignalOutcomeEntry>;
  journalStats: ReturnType<ReturnType<typeof getDeskStore>["getJournalStats"]>;
  prunedOldCount: number;
  latestCandleTime: number | null;
}

export interface DeskScanPlaybookStat {
  playbookId: string;
  signals: number;
  closedTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  totalNetR: number;
}

export interface DeskScanProfileSummary {
  key: `${Instrument}:${TradingMode}`;
  instrument: Instrument;
  mode: TradingMode;
  sourceUsed: DataSourceUsed;
  badgeLabel: string;
  status: ProductionProfileEntry["status"];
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
  approvedClosedTrades: number;
  approvedWins: number;
  approvedLosses: number;
  approvedWinRatePct: number;
  approvedNetR: number;
  approvedProfitFactor: number;
  byPlaybook: DeskScanPlaybookStat[];
}

export interface DeskScanProfileRunMeta {
  key: `${Instrument}:${TradingMode}`;
  instrument: Instrument;
  mode: TradingMode;
  sourceUsed: DataSourceUsed;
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
  signalOutcomes: Record<string, SignalOutcomeEntry>;
  signalIds: string[];
}

export interface DeskScanResponsePayload {
  scannedAt: number;
  durationMs: number;
  daysRequested: number;
  profiles: DeskScanProfileSummary[];
  profileRuns: Record<string, DeskScanProfileRunMeta>;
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
  allSignals: TradeDossier[];
  recentSignals: TradeDossier[];
  signalOutcomes: Record<string, SignalOutcomeEntry>;
  journalStats: ReturnType<ReturnType<typeof getDeskStore>["getJournalStats"]>;
}

/**
 * On-Demand Multi-Chunk Trading Desk Runtime.
 * - Zero WebSockets, zero background polling timers, zero Finage API calls on startup.
 * - Uses dynamic <=5-day chunk batching + causal warmup + start-to-end candle-by-candle analysis.
 * - Caches full evaluation-window candles across all 6 timeframes per `${instrument}:${mode}`.
 */
class OnDemandDeskRuntime {
  private readonly cache = new Map<string, CachedAnalysisRun>();

  private key(instrument: Instrument, mode: TradingMode): string {
    return `${instrument}:${mode}`;
  }

  hasFinageKey(): boolean {
    return (process.env.FINAGE_API_KEY || "").trim().length > 0;
  }

  /**
   * Releases transient SQLite page cache and optional V8 garbage-collectable heap.
   * Safe to invoke at start/end/error paths of analyze() and deskScan().
   */
  purgeTransientHeap(clearProfileKey?: string): void {
    if (clearProfileKey) {
      this.cache.delete(clearProfileKey);
    }
    try {
      getDeskStore().shrinkMemory();
    } catch {
      // Ignore shrink_memory errors when DB isn't initialized yet
    }
    const maybeGc = (globalThis as { gc?: () => void }).gc;
    if (typeof maybeGc === "function") {
      try {
        maybeGc();
      } catch {
        // Ignore gc errors
      }
    }
  }

  async analyze(params: AnalyzeRequestParams): Promise<AnalyzeResponsePayload> {
    const startedAt = Date.now();
    const { instrument, mode } = params;
    const profileKey = this.key(instrument, mode);
    this.purgeTransientHeap(profileKey);
    const currentMinuteUtc = Math.floor(Date.now() / 60_000) * 60_000;
    const todayUtcIso = new Date(currentMinuteUtc).toISOString().slice(0, 10);
    const warmupDays = mode === "SCALP" ? 24 : 10;

    let analysisStartIso: string;
    let analysisEndIso: string;
    let daysRequested: number;

    const hasStart = typeof params.startDate === "string" && params.startDate.trim().length > 0;
    const hasEnd = typeof params.endDate === "string" && params.endDate.trim().length > 0;

    if (hasStart || hasEnd) {
      if (!hasStart || !hasEnd) {
        throw new AnalyzeInputError("Both startDate and endDate (YYYY-MM-DD UTC) are required.");
      }
      const s = params.startDate!.trim();
      const e = params.endDate!.trim();
      if (!isValidIsoDate(s) || !isValidIsoDate(e)) {
        throw new AnalyzeInputError("startDate and endDate must be valid YYYY-MM-DD UTC dates.");
      }
      const startDayMs = Date.parse(`${s}T00:00:00Z`);
      const endDayMs = Date.parse(`${e}T00:00:00Z`);
      if (startDayMs > endDayMs) {
        throw new AnalyzeInputError("startDate must be on or before endDate.");
      }
      if (e > todayUtcIso) {
        throw new AnalyzeInputError("endDate cannot be in the future (UTC).");
      }
      daysRequested = Math.round((endDayMs - startDayMs) / 86_400_000) + 1;
      if (daysRequested > MAX_BROWSER_DAYS) {
        throw new AnalyzeInputError(
          `Custom browser date range cannot exceed ${MAX_BROWSER_DAYS} days (use CLI downloader for 730 days).`
        );
      }
      analysisStartIso = s;
      analysisEndIso = e;
    } else {
      const defaultDays = mode === "SCALP" ? 14 : 30;
      const rawDays = Number(params.days ?? defaultDays);
      if (!Number.isFinite(rawDays)) {
        throw new AnalyzeInputError("days must be a finite number.");
      }
      daysRequested = Math.max(1, Math.min(MAX_BROWSER_DAYS, Math.floor(rawDays)));
      analysisEndIso = todayUtcIso;
      analysisStartIso = shiftIsoDateDays(analysisEndIso, -(daysRequested - 1));
    }

    const warmupStartIso = shiftIsoDateDays(analysisStartIso, -warmupDays);
    const warmupStartMs = Date.parse(`${warmupStartIso}T00:00:00Z`);
    const analysisStartMs = Date.parse(`${analysisStartIso}T00:00:00Z`);
    const analysisEndMs = Math.min(
      currentMinuteUtc - 60_000,
      Date.parse(`${analysisEndIso}T23:59:59.999Z`)
    );

    const requestedSource: DataSourceRequest = params.source ?? "AUTO";
    const apiKey = (process.env.FINAGE_API_KEY || "").trim();
    const store = getDeskStore();

    let sourceUsed: DataSourceUsed;
    let useOfflineSqliteStream = false;
    if (requestedSource === "FINAGE") {
      if (!apiKey) {
        const totalCached = store.getCachedCandleCountInRange(instrument, warmupStartMs, analysisEndMs);
        const evalCached = store.getCachedCandleCountInRange(instrument, analysisStartMs, analysisEndMs);
        if (totalCached >= 1000 && evalCached >= Math.max(300, daysRequested * 300)) {
          sourceUsed = "FINAGE_REST";
          useOfflineSqliteStream = true;
        } else {
          throw new AnalyzeInputError(
            `Real historical market data is unavailable for ${instrument} (${analysisStartIso}..${analysisEndIso}). Cached bars found: ${evalCached.toLocaleString()}. Configure FINAGE_API_KEY to fetch real market data (synthetic fallback disabled).`
          );
        }
      } else {
        sourceUsed = "FINAGE_REST";
      }
    } else if (requestedSource === "DEMO") {
      sourceUsed = "DEMO_SIMULATION";
    } else if (apiKey) {
      sourceUsed = "FINAGE_REST";
    } else {
      // AUTO without FINAGE_API_KEY: reuse real cached Finage SQLite candles via COUNT(*) without synthetic fallback
      const totalCached = store.getCachedCandleCountInRange(instrument, warmupStartMs, analysisEndMs);
      const evalCached = store.getCachedCandleCountInRange(instrument, analysisStartMs, analysisEndMs);
      if (totalCached >= 1000 && evalCached >= Math.max(300, daysRequested * 300)) {
        sourceUsed = "FINAGE_REST";
        useOfflineSqliteStream = true;
      } else {
        throw new AnalyzeInputError(
          `Real historical market data is unavailable for ${instrument} (${analysisStartIso}..${analysisEndIso}). Configure FINAGE_API_KEY or load verified cached candles (synthetic fallback disabled).`
        );
      }
    }

    let demoBarsForRun: Candle[] | null = null;
    let liveSpread: number | null = null;
    let latestCandleTime: number | null = null;
    let fetchReport: FetchReport;

    try {
      if (sourceUsed === "FINAGE_REST" && useOfflineSqliteStream) {
        const fetchStartedAt = Date.now();
        const plannedChunks = buildDynamicFinageChunks(
          warmupStartIso,
          analysisEndIso,
          MAX_DAYS_PER_CHUNK
        );
        const totalMerged1mBars = store.getCachedCandleCountInRange(
          instrument,
          warmupStartMs,
          analysisEndMs
        );
        latestCandleTime = store.getLatestCandleTimeInRange(
          instrument,
          warmupStartMs,
          analysisEndMs
        );
        fetchReport = {
          totalChunks: plannedChunks.length,
          chunksFetchedFromApi: 0,
          chunksReusedFromCache: plannedChunks.length,
          failedChunks: [],
          warmupStartIso,
          analysisStartIso,
          analysisEndIso,
          totalMerged1mBars,
          fetchDurationMs: Date.now() - fetchStartedAt,
        };
      } else if (sourceUsed === "FINAGE_REST") {
        const [quote, rangeResult] = await Promise.all([
          fetchLiveSpread(instrument, apiKey),
          fetchMergedFinageRange({
            instrument,
            warmupStartIso,
            analysisStartIso,
            endIso: analysisEndIso,
            apiKey,
            forceRefresh: Boolean(params.forceRefresh),
            maxDaysPerChunk: MAX_DAYS_PER_CHUNK,
            streamToStoreOnly: true,
            getCachedDayCounts: (fromMs, toMsInclusive) =>
              store.getDayCountsInRange(instrument, fromMs, toMsInclusive),
            onChunkBars: (chunkBars) => store.upsertCandles(instrument, chunkBars),
          }),
        ]);

        if (quote) liveSpread = quote.spread;
        fetchReport = rangeResult.fetchReport;
        const storedCount = store.getCachedCandleCountInRange(
          instrument,
          warmupStartMs,
          analysisEndMs
        );
        latestCandleTime = store.getLatestCandleTimeInRange(
          instrument,
          warmupStartMs,
          analysisEndMs
        );

        if (storedCount === 0) {
          throw new Error(
            `Finage returned 0 closed 1-minute candles for ${instrument} (${analysisStartIso} to ${analysisEndIso}). Verify your Finage plan includes this symbol or try Demo mode.`
          );
        }
      } else {
        const fetchStartedAt = Date.now();
        const plannedChunks = buildDynamicFinageChunks(
          warmupStartIso,
          analysisEndIso,
          MAX_DAYS_PER_CHUNK
        );
        const totalSpanDays = warmupDays + daysRequested;
        const rawDemo = generateRealisticDemoCandles(instrument, totalSpanDays, analysisEndMs);
        demoBarsForRun = rawDemo.filter(
          (b) => b.time >= warmupStartMs && b.time <= analysisEndMs
        );
        latestCandleTime =
          demoBarsForRun.length > 0
            ? demoBarsForRun[demoBarsForRun.length - 1].time
            : null;

        fetchReport = {
          totalChunks: plannedChunks.length,
          chunksFetchedFromApi: 0,
          chunksReusedFromCache: plannedChunks.length,
          failedChunks: [],
          warmupStartIso,
          analysisStartIso,
          analysisEndIso,
          totalMerged1mBars: demoBarsForRun.length,
          fetchDurationMs: Date.now() - fetchStartedAt,
        };
      }

      // Architecture v4 / v4.1 / v5: Pure Start-to-End Candle-by-Candle Causal Analysis
      const resolvedCfg = resolveEffectiveDeskConfig({
        instrument,
        mode,
        scalpVariant: params.scalpVariant,
        costPreset: params.costPreset,
        enableMacroNewsBlackout: params.enableMacroNewsBlackout,
        maxDailyTrades: params.maxDailyTrades,
        autoApprovePolicy: params.autoApprovePolicy,
        useBaseline: Boolean(params.useBaseline),
      });
      if (!resolvedCfg.ok) {
        throw new AnalyzeInputError(`${resolvedCfg.field}: ${resolvedCfg.error}`);
      }
      const {
        useBaseline,
        scalpVariant,
        executedStrategyId,
        signalGateReferenceCostPreset,
        autoApprovePolicy,
        strategyOverrides: baseOverrides,
        costModel: resolvedCostModel,
        effectiveConfigFingerprint,
        warnings: configWarnings,
      } = resolvedCfg.config;
      const activeProfile = resolveActiveProfile(instrument, mode, scalpVariant, useBaseline);

      if (baseOverrides.enableNewsBlackout) {
        const newsFile = loadNewsBlackoutFileEvents();
        const coverage = assessNewsCalendarCoverage({
          events: newsFile.events,
          windowStartMs: analysisStartMs,
          windowEndMs: analysisEndMs,
        });
        baseOverrides.newsBlackoutEvents = newsFile.events;
        baseOverrides.newsBufferMinutes = baseOverrides.newsBufferMinutes ?? newsFile.bufferMinutes;
        baseOverrides.newsCalendarCoverage = coverage;
      }

      const costModelOverride =
        params.costPreset || baseOverrides.costPreset ? resolvedCostModel : undefined;

      const strategyOverrides: StrategyExperimentConfig = baseOverrides;
      const riskEnv = getRiskEnvConfig();
      const analysis =
        sourceUsed === "FINAGE_REST"
          ? analyzeStreamedCandlesStartToEnd({
              instrument,
              mode,
              candles1m: store.iterateCandlesInRange(
                instrument,
                warmupStartMs,
                analysisEndMs
              ),
              open1mCursor: (fromMs) =>
                store.iterateCandlesInRange(instrument, fromMs, analysisEndMs),
              analysisStartMs,
              analysisEndMs,
              riskPctOverride: mode === "SCALP" ? riskEnv.scalpRiskPct : riskEnv.swingRiskPct,
              costModel: costModelOverride,
              strategyOverrides,
              autoApprovePolicy,
            })
          : analyzeMergedCandlesStartToEnd({
              instrument,
              mode,
              candles1m: demoBarsForRun ?? [],
              analysisStartMs,
              analysisEndMs,
              riskPctOverride: mode === "SCALP" ? riskEnv.scalpRiskPct : riskEnv.swingRiskPct,
              costModel: costModelOverride,
              strategyOverrides,
              autoApprovePolicy,
            });
      // Phase 07 Shadow Market Context (XAUUSD SCALP only, strictly read-only, zero mutation to trading fields)
      if (instrument === "XAUUSD" && mode === "SCALP" && analysis.signals.length > 0) {
        const ctxRun = annotateSignalsWithMarketContextStream({
          instrument,
          candles1m:
            sourceUsed === "FINAGE_REST"
              ? store.iterateCandlesInRange(instrument, warmupStartMs, analysisEndMs)
              : demoBarsForRun ?? [],
          dossiers: analysis.signals,
        });
        for (const sig of analysis.signals) {
          const ctx = ctxRun.assessmentsById.get(sig.id);
          if (ctx) sig.marketContext = ctx;
        }
      }
      // Drop demo bar array immediately after analysis completes
      demoBarsForRun = null;

    // Prune stale unlogged dossiers for this (instrument, mode) outside the active analyzed window
    // before saving fresh dossiers so old runs never clutter All Saved or SQLite Ledger.
    const cleanOldRecords = params.cleanOldRecords !== false;
    const emittedIds = analysis.signals.map((s) => s.id);
    const prunedOldCount = cleanOldRecords
      ? store.pruneProfileDossiersOutsideRun(instrument, mode, emittedIds, true)
      : 0;

    const physicsById = new Map<string, SignalPhysicsAudit>();
    const signalOutcomes: Record<string, SignalOutcomeEntry> = {};
    for (const p of analysis.signalPhysics) {
      physicsById.set(p.dossierId, p);
      signalOutcomes[p.dossierId] = {
        simStatus: p.simStatus,
        exitReason: p.exitReason,
        netR: p.netR,
        fillTime: p.fillTime,
        exitTime: p.exitTime,
        fillPrice: p.fillPrice,
        exitPrice: p.exitPrice,
        mfeR: p.mfeR,
        maeR: p.maeR,
        barsHeld: p.barsHeld,
        overlapSkipped: p.overlapSkipped,
        tp1Hit: p.tp1Hit,
        crossedDataGap: p.crossedDataGap,
        note: p.note,
      };
    }

    // Persist emitted dossiers syncing fresh math payload_json while strictly preserving human workflow fields,
    // then apply non-destructive auto-triage when policy allows (skipping OVERLAP_INFO signals).
    const signals: TradeDossier[] = [];
    const v6Calibrator =
      strategyOverrides.scalpModel === "V6_ACCURACY_FIRST"
        ? new ExpandingProbabilityCalibrator({ useDirectionalCalibration: false })
        : null;
    for (const d of analysis.signals) {
      const phys = physicsById.get(d.id);
      if (v6Calibrator) {
        const q = evaluateDossierSignalQuality(d);
        const est = v6Calibrator.evaluate(
          {
            signalTimeMs: d.triggerCandleTime,
            playbookId: d.playbookId ?? d.setupArchetype ?? "TREND_VALUE_PULLBACK",
            direction: d.direction,
            convictionBand: q.convictionBand,
            liquidityTier: q.liquidityTier,
            locationTier: q.locationTier,
            wallClearanceTier: q.wallClearanceTier,
            costToRiskBand: q.costToRiskBand,
          },
          false
        );
        d.phase5Calibration = {
          reliability: est.reliability,
          calibratedProbability: est.calibratedProbability,
          baseRate: est.baseRate,
          expectedNetValueR: est.expectedNetValueR,
          sampleSize: est.sampleSize,
          qualityIndex: q.compositeIndex,
          note: est.reason,
        };
        if (
          phys &&
          phys.exitTime !== null &&
          phys.netR !== null &&
          (phys.simStatus === "WIN" || phys.simStatus === "LOSS" || phys.simStatus === "BREAKEVEN")
        ) {
          v6Calibrator.enqueueOutcome({
            id: d.id,
            signalTimeMs: d.triggerCandleTime,
            exitTimeMs: phys.exitTime,
            playbookId: d.playbookId ?? d.setupArchetype ?? "TREND_VALUE_PULLBACK",
            direction: d.direction,
            convictionBand: q.convictionBand,
            liquidityTier: q.liquidityTier,
            locationTier: q.locationTier,
            wallClearanceTier: q.wallClearanceTier,
            costToRiskBand: q.costToRiskBand,
            outcome: phys.simStatus,
            netR: phys.netR,
          });
        }
      }
      if (
        phys?.overlapSkipped ||
        d.deskStatus === "OVERLAP_INFO" ||
        d.visibilityReason === "SUPPRESSED_OPEN_POSITION" ||
        d.visibilityReason === "SUPPRESSED_RISK_LOCK"
      ) {
        d.deskStatus = "OVERLAP_INFO";
      }
      store.saveDossier(d);
      if (phys) {
        store.saveSimulatedPhysics(phys);
      }
      if (
        d.deskStatus !== "OVERLAP_INFO" &&
        d.alertSuppressed !== true &&
        d.decision !== "APPROVED" &&
        d.decision !== "VETOED" &&
        (autoApprovePolicy === "AUTO_A_PLUS_A" ||
          autoApprovePolicy === "AUTO_A_PLUS_ONLY" ||
          autoApprovePolicy === "AUTO_A_PLUS_PLUS_HIGH_ATR")
      ) {
        store.applyAutoTriage(d.id, autoApprovePolicy);
      }
      const hydrated = store.getDossierById(d.id) ?? d;
      signals.push(hydrated);
    }
    signals.reverse(); // Newest first

    const portfolioSummary = computePortfolioSummary(signals, physicsById, daysRequested);
    const approvedSignals = signals.filter(
      (s) => s.decision === "APPROVED" && s.deskStatus !== "OVERLAP_INFO"
    );
    const approvedPortfolioSummary = computePortfolioSummary(
      approvedSignals,
      physicsById,
      daysRequested
    );
    const weightedApprovedSummary: WeightedPortfolioSummaryStats = computeWeightedPortfolioSummary(
      approvedSignals,
      physicsById,
      {
        highVolAtrRiskMult: strategyOverrides.highVolAtrRiskMult ?? 0.75,
        mtdSoftLadder: Boolean(strategyOverrides.mtdSoftLadder),
      }
    );

    const emaByTf: Partial<Record<Timeframe, EmaOverlaySeries>> = {
      "5m": buildEmaOverlay(analysis.chartCandlesByTf["5m"] ?? []),
      "15m": buildEmaOverlay(analysis.chartCandlesByTf["15m"] ?? []),
      "1h": buildEmaOverlay(analysis.chartCandlesByTf["1h"] ?? []),
    };

    const run: CachedAnalysisRun = {
      instrument,
      mode,
      sourceUsed,
      fetchedAt: Date.now(),
      durationMs: Date.now() - startedAt,
      barsAnalyzed: analysis.analysisStats.totalBarsProcessed,
      daysRequested,
      liveSpread,
      strategyProfile: {
        key: activeProfile.key,
        status: activeProfile.status,
        badgeLabel: activeProfile.badgeLabel,
        useBaseline,
        ...(mode === "SCALP" ? { scalpVariant } : {}),
        executedStrategyId,
        ...(signalGateReferenceCostPreset ? { signalGateReferenceCostPreset } : {}),
        autoApprovePolicy,
        effectiveConfigFingerprint,
        ...(configWarnings.length > 0 ? { configWarnings } : {}),
        overrides: strategyOverrides,
      },
      fetchReport,
      analysisStats: analysis.analysisStats,
      dataQuality: analysis.dataQuality,
      snapshot: analysis.snapshot,
      candlesByTf: analysis.chartCandlesByTf,
      emaByTf,
      signals,
      suppressedSignals: analysis.suppressedSignals,
      candidates: analysis.candidates,
      signalPhysics: analysis.signalPhysics,
    };

    this.cache.set(this.key(instrument, mode), run);

    const { candidates, signalPhysics: _physics, ...publicRun } = run;
    void _physics;
    const confirmed = candidates.filter((c) => c.status === "CONFIRMED_SIGNAL").length;
    const blockedCandidates = candidates
      .filter((c) => c.status !== "CONFIRMED_SIGNAL")
      .sort((a, b) => (b.resolvedAt || b.armedAt) - (a.resolvedAt || a.armedAt))
      .slice(0, 40);
    const newsStatus: "ACTIVE" | "MISSING" | "DISABLED" =
      !strategyOverrides.enableNewsBlackout && !strategyOverrides.enableMacroNewsBlackout
        ? "DISABLED"
        : analysis.analysisStats.newsCalendarCoverage === "MISSING"
          ? "MISSING"
          : "ACTIVE";

      return {
        ...publicRun,
        candidateSummary: {
          totalCandidates: candidates.length,
          rejectedOrBlocked: candidates.length - confirmed,
          confirmed,
        },
        blockedCandidates,
        newsStatus,
        portfolioSummary,
        approvedPortfolioSummary,
        weightedApprovedSummary,
        signalOutcomes,
        journalStats: store.getJournalStats(),
        prunedOldCount,
        latestCandleTime,
      };
    } finally {
      demoBarsForRun = null;
      this.purgeTransientHeap();
    }
  }

  /**
   * Unified Multi-Asset Desk Scanner across XAUUSD + BTCUSD (SCALP + SWING).
   * Populates all 4 cached views & SQLite Signal List without requiring redundant fetches.
   */
  async deskScan(params?: {
    days?: number;
    startDate?: string;
    endDate?: string;
    source?: DataSourceRequest;
    forceRefresh?: boolean;
    scalpVariant?: ScalpModel;
    costPreset?: CostPreset;
    enableMacroNewsBlackout?: boolean;
    maxDailyTrades?: number;
    autoApprovePolicy?: AutoApprovePolicy;
    useBaseline?: boolean;
    cleanOldRecords?: boolean;
  }): Promise<DeskScanResponsePayload> {
    const startedAt = Date.now();
    const hasStart = typeof params?.startDate === "string" && params.startDate.trim().length > 0;
    const hasEnd = typeof params?.endDate === "string" && params.endDate.trim().length > 0;
    const rawDays = Number(params?.days ?? 14);
    if (!hasStart && !hasEnd && !Number.isFinite(rawDays)) {
      throw new AnalyzeInputError("days must be a finite number.");
    }
    const days = Math.max(1, Math.min(MAX_BROWSER_DAYS, Math.floor(rawDays || 14)));
    const source: DataSourceRequest = params?.source ?? "AUTO";
    const forceRefresh = Boolean(params?.forceRefresh);
    const autoApprovePolicy: AutoApprovePolicy = params?.autoApprovePolicy ?? "AUTO_A_PLUS_A";
    const cleanOldRecords = params?.cleanOldRecords !== false;

    const pairs: [Instrument, TradingMode][] = [
      ["XAUUSD", "SCALP"],
      ["BTCUSD", "SCALP"],
      ["XAUUSD", "SWING"],
      ["BTCUSD", "SWING"],
    ];

    this.purgeTransientHeap();
    const results: AnalyzeResponsePayload[] = [];
    try {
      for (const [instrument, mode] of pairs) {
        const res = await this.analyze({
          instrument,
          mode,
          ...(hasStart || hasEnd
            ? { startDate: params?.startDate, endDate: params?.endDate }
            : { days }),
          source,
          forceRefresh,
          autoApprovePolicy,
          ...(mode === "SCALP" && params?.scalpVariant ? { scalpVariant: params.scalpVariant } : {}),
          ...(params?.costPreset ? { costPreset: params.costPreset } : {}),
          ...(params?.enableMacroNewsBlackout !== undefined
            ? { enableMacroNewsBlackout: params.enableMacroNewsBlackout }
            : {}),
          ...(params?.maxDailyTrades !== undefined ? { maxDailyTrades: params.maxDailyTrades } : {}),
          ...(params?.useBaseline !== undefined ? { useBaseline: params.useBaseline } : {}),
          cleanOldRecords,
        });
        results.push(res);
      }
    } finally {
      this.purgeTransientHeap();
    }

    const profiles: DeskScanProfileSummary[] = [];
    const profileRuns: Record<string, DeskScanProfileRunMeta> = {};
    const allOutcomes: Record<string, SignalOutcomeEntry> = {};
    const allSignalsMap = new Map<string, TradeDossier>();

    let scalpsTotal = 0;
    let swingsTotal = 0;
    let combinedScalpsPerDay = 0;
    let combinedSwingsPerDay = 0;
    let combinedScalpFilledPerDay = 0;
    let combinedSwingFilledPerDay = 0;
    let totalSignals = 0;
    let approvedCount = 0;

    let allWins = 0;
    let allLosses = 0;
    let allClosed = 0;
    let allGrossWinR = 0;
    let allGrossLossR = 0;

    let appWins = 0;
    let appLosses = 0;
    let appClosed = 0;
    let appGrossWinR = 0;
    let appGrossLossR = 0;

    for (const r of results) {
      const ps = r.portfolioSummary;
      const aps = r.approvedPortfolioSummary;
      const approved = r.signals.filter((s) => s.decision === "APPROVED").length;
      const signalsPerDay = ps.signalsPerDay ?? Number((r.signals.length / Math.max(1, r.daysRequested)).toFixed(2));
      const filledTradesPerDay =
        ps.filledTradesPerDay ?? Number((ps.closedTrades / Math.max(1, r.daysRequested)).toFixed(2));

      const playbookMap = new Map<
        string,
        { signals: number; closed: number; wins: number; losses: number; netR: number }
      >();
      for (const s of r.signals) {
        const pb = s.playbookId ?? s.setupArchetype ?? "LEGACY";
        const cur = playbookMap.get(pb) ?? { signals: 0, closed: 0, wins: 0, losses: 0, netR: 0 };
        cur.signals += 1;
        const out = r.signalOutcomes[s.id];
        if (out && (out.simStatus === "WIN" || out.simStatus === "LOSS" || out.simStatus === "BREAKEVEN")) {
          cur.closed += 1;
          if (out.simStatus === "WIN") cur.wins += 1;
          else if (out.simStatus === "LOSS") cur.losses += 1;
          cur.netR += out.netR ?? 0;
        }
        playbookMap.set(pb, cur);
      }

      const byPlaybook: DeskScanPlaybookStat[] = Array.from(playbookMap.entries()).map(
        ([playbookId, v]) => ({
          playbookId,
          signals: v.signals,
          closedTrades: v.closed,
          wins: v.wins,
          losses: v.losses,
          winRatePct: v.closed > 0 ? Number(((v.wins / v.closed) * 100).toFixed(1)) : 0,
          totalNetR: Number(v.netR.toFixed(2)),
        })
      );

      const key = `${r.instrument}:${r.mode}` as `${Instrument}:${TradingMode}`;
      profileRuns[key] = {
        key,
        instrument: r.instrument,
        mode: r.mode,
        sourceUsed: r.sourceUsed,
        fetchedAt: r.fetchedAt,
        durationMs: r.durationMs,
        barsAnalyzed: r.barsAnalyzed,
        daysRequested: r.daysRequested,
        liveSpread: r.liveSpread,
        fetchReport: r.fetchReport,
        analysisStats: r.analysisStats,
        candidateSummary: r.candidateSummary,
        portfolioSummary: ps,
        approvedPortfolioSummary: aps,
        weightedApprovedSummary: r.weightedApprovedSummary,
        effectiveConfigFingerprint: r.strategyProfile.effectiveConfigFingerprint,
        signalOutcomes: r.signalOutcomes,
        signalIds: r.signals.map((s) => s.id),
      };

      profiles.push({
        key,
        instrument: r.instrument,
        mode: r.mode,
        sourceUsed: r.sourceUsed,
        badgeLabel: r.strategyProfile.badgeLabel,
        status: r.strategyProfile.status,
        daysRequested: r.daysRequested,
        signalsTotal: r.signals.length,
        approvedCount: approved,
        signalsPerDay,
        filledTradesPerDay,
        closedTrades: ps.closedTrades,
        wins: ps.wins,
        losses: ps.losses,
        winRatePct: ps.winRatePct,
        expectancyR: ps.expectancyR,
        profitFactor: ps.profitFactor,
        totalNetR: ps.totalNetR,
        approvedClosedTrades: aps.closedTrades,
        approvedWins: aps.wins,
        approvedLosses: aps.losses,
        approvedWinRatePct: aps.winRatePct,
        approvedNetR: aps.totalNetR,
        approvedProfitFactor: aps.profitFactor,
        byPlaybook,
      });

      if (r.mode === "SCALP") {
        scalpsTotal += r.signals.length;
        combinedScalpsPerDay += signalsPerDay;
        combinedScalpFilledPerDay += filledTradesPerDay;
      } else {
        swingsTotal += r.signals.length;
        combinedSwingsPerDay += signalsPerDay;
        combinedSwingFilledPerDay += filledTradesPerDay;
      }

      totalSignals += r.signals.length;
      approvedCount += approved;

      allWins += ps.wins;
      allLosses += ps.losses;
      allClosed += ps.closedTrades;

      appWins += aps.wins;
      appLosses += aps.losses;
      appClosed += aps.closedTrades;

      for (const s of r.signals) {
        allSignalsMap.set(s.id, s);
        const out = r.signalOutcomes[s.id];
        if (out) {
          allOutcomes[s.id] = out;
          if (out.simStatus === "WIN" || out.simStatus === "LOSS" || out.simStatus === "BREAKEVEN") {
            const netR = out.netR ?? 0;
            if (netR >= 0) allGrossWinR += netR;
            else allGrossLossR += Math.abs(netR);

            if (s.decision === "APPROVED") {
              if (netR >= 0) appGrossWinR += netR;
              else appGrossLossR += Math.abs(netR);
            }
          }
        }
      }
    }

    const totalNetR = Number((allGrossWinR - allGrossLossR).toFixed(2));
    const appNetR = Number((appGrossWinR - appGrossLossR).toFixed(2));
    const effectiveDays = results[0]?.daysRequested ?? days;

    const allSignals = Array.from(allSignalsMap.values()).sort(
      (a, b) => b.triggerCandleTime - a.triggerCandleTime
    );
    const recentSignals = allSignals.slice(0, 20);

    return {
      scannedAt: Date.now(),
      durationMs: Date.now() - startedAt,
      daysRequested: effectiveDays,
      profiles,
      profileRuns,
      combinedSummary: {
        scalpsTotal,
        swingsTotal,
        combinedScalpsPerDay: Number(combinedScalpsPerDay.toFixed(2)),
        combinedSwingsPerDay: Number(combinedSwingsPerDay.toFixed(2)),
        combinedScalpFilledPerDay: Number(combinedScalpFilledPerDay.toFixed(2)),
        combinedSwingFilledPerDay: Number(combinedSwingFilledPerDay.toFixed(2)),
        totalSignals,
        approvedCount,
        closedTrades: allClosed,
        wins: allWins,
        losses: allLosses,
        winRatePct: allClosed > 0 ? Number(((allWins / allClosed) * 100).toFixed(1)) : 0,
        expectancyR: allClosed > 0 ? Number((totalNetR / allClosed).toFixed(3)) : 0,
        profitFactor:
          allGrossLossR > 0 ? Number((allGrossWinR / allGrossLossR).toFixed(2)) : allGrossWinR > 0 ? 99 : 0,
        totalNetR,
        approvedClosedTrades: appClosed,
        approvedWins: appWins,
        approvedLosses: appLosses,
        approvedWinRatePct: appClosed > 0 ? Number(((appWins / appClosed) * 100).toFixed(1)) : 0,
        approvedNetR: appNetR,
        approvedProfitFactor:
          appGrossLossR > 0 ? Number((appGrossWinR / appGrossLossR).toFixed(2)) : appGrossWinR > 0 ? 99 : 0,
      },
      allSignals,
      recentSignals,
      signalOutcomes: allOutcomes,
      journalStats: getDeskStore().getJournalStats(),
    };
  }

  /**
   * Builds a self-contained Deep Diagnostic Report (.md or .json) strictly from the cached run
   * plus the latest Human Veto decisions/outcomes from SQLite. ZERO Finage API calls.
   */
  buildDeepReport(
    instrument: Instrument,
    mode: TradingMode,
    format: "md" | "json" | "csv"
  ): { filename: string; contentType: string; body: string } | null {
    const run = this.cache.get(this.key(instrument, mode));
    if (!run) return null;

    const store = getDeskStore();
    const hydratedSignals = run.signals.map((s) => store.getDossierById(s.id) ?? s);

    const input = {
      instrument: run.instrument,
      mode: run.mode,
      sourceUsed: run.sourceUsed,
      fetchedAt: run.fetchedAt,
      durationMs: run.durationMs,
      liveSpread: run.liveSpread,
      strategyProfile: {
        ...run.strategyProfile,
        overrides: { ...run.strategyProfile.overrides },
      },
      fetchReport: run.fetchReport,
      analysisStats: run.analysisStats,
      dataQuality: run.dataQuality,
      snapshot: run.snapshot,
      signals: hydratedSignals,
      suppressedSignals: run.suppressedSignals,
      candidates: run.candidates,
      signalPhysics: run.signalPhysics,
    };

    const stamp = run.fetchReport.analysisEndIso;
    if (format === "json") {
      return {
        filename: `finage-deep-report-${instrument}-${mode}-${stamp}.json`,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify(buildDeepReportJson(input), null, 2),
      };
    }
    if (format === "csv") {
      return {
        filename: `finage-trades-${instrument}-${mode}-${stamp}.csv`,
        contentType: "text/csv; charset=utf-8",
        body: buildDeepReportCsv(input),
      };
    }
    return {
      filename: `finage-deep-report-${instrument}-${mode}-${stamp}.md`,
      contentType: "text/markdown; charset=utf-8",
      body: buildDeepReportMarkdown(input),
    };
  }

  getCachedRun(instrument: Instrument, mode: TradingMode): CachedAnalysisRun | null {
    return this.cache.get(this.key(instrument, mode)) ?? null;
  }

  getCandles(
    instrument: Instrument,
    mode: TradingMode,
    tf: Timeframe
  ): {
    candles: Candle[];
    emaSeries: EmaOverlaySeries | null;
    snapshot: EngineSnapshot | null;
    cached: boolean;
    fetchedAt: number | null;
  } {
    const run = this.cache.get(this.key(instrument, mode));
    if (!run) {
      return { candles: [], emaSeries: null, snapshot: null, cached: false, fetchedAt: null };
    }
    const candles = run.candlesByTf[tf] ?? [];
    const emaSeries = run.emaByTf[tf] ?? buildEmaOverlay(candles);
    return {
      candles,
      emaSeries,
      snapshot: run.snapshot,
      cached: true,
      fetchedAt: run.fetchedAt,
    };
  }

  patchCachedSignal(updated: TradeDossier): void {
    for (const run of this.cache.values()) {
      const idx = run.signals.findIndex((s) => s.id === updated.id);
      if (idx !== -1) {
        run.signals[idx] = updated;
      }
    }
  }

  cleanupRecords(params: {
    action: "KEEP_RUN_SIGNALS" | "CLEAR_ALL_DOSSIERS" | "FULL_RESET";
    keepIds?: readonly string[];
    instrument?: Instrument;
    mode?: TradingMode;
    preserveManualOutcomes?: boolean;
  }) {
    const store = getDeskStore();
    let deletedDossiers = 0;
    let deletedCandles = 0;
    let clearedInMemoryRuns = 0;

    if (params.action === "FULL_RESET") {
      deletedDossiers = store.cleanupDossiers({
        scope: "CLEAR_ALL",
        instrument: params.instrument,
        preserveManualOutcomes: false,
      });
      deletedCandles = store.clearCandleCache(params.instrument);
      if (params.instrument) {
        for (const [k, run] of this.cache.entries()) {
          if (run.instrument === params.instrument) {
            this.cache.delete(k);
            clearedInMemoryRuns += 1;
          }
        }
      } else {
        clearedInMemoryRuns = this.cache.size;
        this.cache.clear();
      }
    } else if (params.action === "CLEAR_ALL_DOSSIERS") {
      deletedDossiers = store.cleanupDossiers({
        scope: "CLEAR_ALL",
        instrument: params.instrument,
        mode: params.mode,
        preserveManualOutcomes: params.preserveManualOutcomes ?? false,
      });
      for (const [k, run] of this.cache.entries()) {
        const matchInst = !params.instrument || run.instrument === params.instrument;
        const matchMode = !params.mode || run.mode === params.mode;
        if (matchInst && matchMode) {
          this.cache.delete(k);
          clearedInMemoryRuns += 1;
        }
      }
    } else {
      const keepSet = new Set(params.keepIds ?? []);
      deletedDossiers = store.cleanupDossiers({
        scope: "KEEP_IDS",
        keepIds: Array.from(keepSet),
        instrument: params.instrument,
        mode: params.mode,
        preserveManualOutcomes: params.preserveManualOutcomes ?? false,
      });
      for (const [k, run] of this.cache.entries()) {
        const matchInst = !params.instrument || run.instrument === params.instrument;
        const matchMode = !params.mode || run.mode === params.mode;
        if (!matchInst || !matchMode) continue;
        const remaining = run.signals.filter((s) => keepSet.has(s.id));
        if (remaining.length !== run.signals.length) {
          if (remaining.length === 0 && keepSet.size === 0) {
            this.cache.delete(k);
            clearedInMemoryRuns += 1;
          } else {
            run.signals = remaining;
          }
        }
      }
    }

    const dossiers = store.listDossiers(500);
    return {
      action: params.action,
      deletedDossiers,
      deletedCandles,
      clearedInMemoryRuns,
      dossiers,
      signalOutcomes: store.getSignalOutcomesMap(dossiers.map((d) => d.id)),
      stats: store.getJournalStats(),
      status: this.getStatus(),
    };
  }

  getStatus() {
    const runs: Record<
      string,
      {
        sourceUsed: DataSourceUsed;
        fetchedAt: number;
        durationMs: number;
        barsAnalyzed: number;
        signalCount: number;
        liveSpread: number | null;
        newsStatus: "ACTIVE" | "MISSING" | "DISABLED";
        strategyProfile: {
          key: string;
          status: ProductionProfileEntry["status"];
          badgeLabel: string;
          scalpVariant?: ScalpModel;
          costPreset?: CostPreset;
        };
        fetchReport: FetchReport;
        analysisStats: RangeAnalysisStats;
        candidateSummary: {
          totalCandidates: number;
          rejectedOrBlocked: number;
          confirmed: number;
        };
        blockedCandidates: CandidateAuditRecord[];
        latestCandleTime: number | null;
      }
    > = {};

    for (const [k, r] of this.cache.entries()) {
      const confirmed = r.candidates.filter((c) => c.status === "CONFIRMED_SIGNAL").length;
      const newsStatus: "ACTIVE" | "MISSING" | "DISABLED" =
        !r.strategyProfile.overrides.enableNewsBlackout &&
        !r.strategyProfile.overrides.enableMacroNewsBlackout
          ? "DISABLED"
          : r.analysisStats.newsCalendarCoverage === "MISSING"
            ? "MISSING"
            : "ACTIVE";
      const blockedCandidates = r.candidates
        .filter((c) => c.status !== "CONFIRMED_SIGNAL")
        .sort((a, b) => (b.resolvedAt || b.armedAt) - (a.resolvedAt || a.armedAt))
        .slice(0, 40);
      runs[k] = {
        sourceUsed: r.sourceUsed,
        fetchedAt: r.fetchedAt,
        durationMs: r.durationMs,
        barsAnalyzed: r.barsAnalyzed,
        signalCount: r.signals.length,
        liveSpread: r.liveSpread,
        newsStatus,
        strategyProfile: {
          key: r.strategyProfile.key,
          status: r.strategyProfile.status,
          badgeLabel: r.strategyProfile.badgeLabel,
          scalpVariant: r.strategyProfile.scalpVariant,
          costPreset: r.strategyProfile.overrides.costPreset,
        },
        fetchReport: r.fetchReport,
        analysisStats: r.analysisStats,
        candidateSummary: {
          totalCandidates: r.candidates.length,
          rejectedOrBlocked: r.candidates.length - confirmed,
          confirmed,
        },
        blockedCandidates,
        latestCandleTime:
          r.snapshot.lastCandleTime ??
          (r.candlesByTf["1m"]?.length
            ? r.candlesByTf["1m"][r.candlesByTf["1m"].length - 1].time
            : null),
      };
    }

    const store = getDeskStore();
    return {
      hasFinageKey: this.hasFinageKey(),
      mode: "ON_DEMAND",
      memoryMb: Number((process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1)),
      localArchives: getLocalArchivesStatus(),
      cachedInstruments: {
        XAUUSD: store.getCachedSummary("XAUUSD"),
        BTCUSD: store.getCachedSummary("BTCUSD"),
      },
      productionProfiles: PRODUCTION_PROFILES,
      runs,
      journalStats: store.getJournalStats(),
    };
  }
}

const globalForDesk = globalThis as unknown as { __finageDeskRuntime?: OnDemandDeskRuntime };

export function getDeskRuntime(): OnDemandDeskRuntime {
  if (!globalForDesk.__finageDeskRuntime) {
    globalForDesk.__finageDeskRuntime = new OnDemandDeskRuntime();
  }
  return globalForDesk.__finageDeskRuntime;
}
