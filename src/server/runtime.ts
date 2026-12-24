import { analyzeMergedCandlesStartToEnd, type RangeAnalysisStats } from "@/core/range-analyzer";
import { buildDeepReportJson, buildDeepReportMarkdown } from "@/core/report-builder";
import type {
  Candle,
  CandidateAuditRecord,
  DataQualityAudit,
  EngineSnapshot,
  Instrument,
  SignalPhysicsAudit,
  Timeframe,
  TradeDossier,
  TradingMode,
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
import { getRiskEnvConfig } from "@/lib/env";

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
  fetchReport: FetchReport;
  analysisStats: RangeAnalysisStats;
  dataQuality: DataQualityAudit;
  snapshot: EngineSnapshot;
  candlesByTf: Record<Timeframe, Candle[]>;
  signals: TradeDossier[];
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

  async analyze(params: AnalyzeRequestParams): Promise<AnalyzeResponsePayload> {
    const startedAt = Date.now();
    const { instrument, mode } = params;
    const currentMinuteUtc = Math.floor(Date.now() / 60_000) * 60_000;
    const todayUtcIso = new Date(currentMinuteUtc).toISOString().slice(0, 10);
    const warmupDays = mode === "SCALP" ? 4 : 10;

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
      const defaultDays = mode === "SCALP" ? 7 : 14;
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

    let sourceUsed: DataSourceUsed;
    if (requestedSource === "FINAGE") {
      if (!apiKey) {
        throw new AnalyzeInputError(
          "FINAGE_API_KEY is not configured on the server. Add it in Settings → Secrets or switch source to Demo."
        );
      }
      sourceUsed = "FINAGE_REST";
    } else if (requestedSource === "DEMO") {
      sourceUsed = "DEMO_SIMULATION";
    } else {
      sourceUsed = apiKey ? "FINAGE_REST" : "DEMO_SIMULATION";
    }

    const store = getDeskStore();
    let mergedBars: Candle[] = [];
    let liveSpread: number | null = null;
    let fetchReport: FetchReport;

    if (sourceUsed === "FINAGE_REST") {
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
          getCachedRange: (fromMs, toMsInclusive) =>
            store.getCachedCandlesInRange(instrument, fromMs, toMsInclusive),
          onNewBars: (newBars) => store.upsertCandles(instrument, newBars),
        }),
      ]);

      if (quote) liveSpread = quote.spread;
      mergedBars = rangeResult.candles;
      fetchReport = rangeResult.fetchReport;

      if (mergedBars.length === 0) {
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
      mergedBars = rawDemo.filter((b) => b.time >= warmupStartMs && b.time <= analysisEndMs);

      fetchReport = {
        totalChunks: plannedChunks.length,
        chunksFetchedFromApi: 0,
        chunksReusedFromCache: plannedChunks.length,
        failedChunks: [],
        warmupStartIso,
        analysisStartIso,
        analysisEndIso,
        totalMerged1mBars: mergedBars.length,
        fetchDurationMs: Date.now() - fetchStartedAt,
      };
    }

    // Phase 2: Pure Start-to-End Candle-by-Candle Causal Analysis
    // Use deterministic DEFAULT_COSTS[instrument] for historical reproducibility (liveSpread stays UI/meta only).
    const riskEnv = getRiskEnvConfig();
    const analysis = analyzeMergedCandlesStartToEnd({
      instrument,
      mode,
      candles1m: mergedBars,
      analysisStartMs,
      analysisEndMs,
      riskPctOverride: mode === "SCALP" ? riskEnv.scalpRiskPct : riskEnv.swingRiskPct,
    });

    // Persist emitted dossiers syncing fresh math payload_json while strictly preserving human workflow fields
    const signals: TradeDossier[] = [];
    for (const d of analysis.signals) {
      store.saveDossier(d);
      const hydrated = store.getDossierById(d.id) ?? d;
      signals.push(hydrated);
    }
    signals.reverse(); // Newest first

    const run: CachedAnalysisRun = {
      instrument,
      mode,
      sourceUsed,
      fetchedAt: Date.now(),
      durationMs: Date.now() - startedAt,
      barsAnalyzed: analysis.analysisStats.totalBarsProcessed,
      daysRequested,
      liveSpread,
      fetchReport,
      analysisStats: analysis.analysisStats,
      dataQuality: analysis.dataQuality,
      snapshot: analysis.snapshot,
      candlesByTf: analysis.chartCandlesByTf,
      signals,
      candidates: analysis.candidates,
      signalPhysics: analysis.signalPhysics,
    };

    this.cache.set(this.key(instrument, mode), run);

    const { candidates, signalPhysics: _physics, ...publicRun } = run;
    void _physics;
    const confirmed = candidates.filter((c) => c.status === "CONFIRMED_SIGNAL").length;

    return {
      ...publicRun,
      candidateSummary: {
        totalCandidates: candidates.length,
        rejectedOrBlocked: candidates.length - confirmed,
        confirmed,
      },
      journalStats: store.getJournalStats(),
    };
  }

  /**
   * Builds a self-contained Deep Diagnostic Report (.md or .json) strictly from the cached run
   * plus the latest Human Veto decisions/outcomes from SQLite. ZERO Finage API calls.
   */
  buildDeepReport(
    instrument: Instrument,
    mode: TradingMode,
    format: "md" | "json"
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
      fetchReport: run.fetchReport,
      analysisStats: run.analysisStats,
      dataQuality: run.dataQuality,
      snapshot: run.snapshot,
      signals: hydratedSignals,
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
  ): { candles: Candle[]; snapshot: EngineSnapshot | null; cached: boolean; fetchedAt: number | null } {
    const run = this.cache.get(this.key(instrument, mode));
    if (!run) {
      return { candles: [], snapshot: null, cached: false, fetchedAt: null };
    }
    return {
      candles: run.candlesByTf[tf] ?? [],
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
        fetchReport: FetchReport;
        analysisStats: RangeAnalysisStats;
        candidateSummary: {
          totalCandidates: number;
          rejectedOrBlocked: number;
          confirmed: number;
        };
      }
    > = {};

    for (const [k, r] of this.cache.entries()) {
      const confirmed = r.candidates.filter((c) => c.status === "CONFIRMED_SIGNAL").length;
      runs[k] = {
        sourceUsed: r.sourceUsed,
        fetchedAt: r.fetchedAt,
        durationMs: r.durationMs,
        barsAnalyzed: r.barsAnalyzed,
        signalCount: r.signals.length,
        liveSpread: r.liveSpread,
        fetchReport: r.fetchReport,
        analysisStats: r.analysisStats,
        candidateSummary: {
          totalCandidates: r.candidates.length,
          rejectedOrBlocked: r.candidates.length - confirmed,
          confirmed,
        },
      };
    }

    return {
      hasFinageKey: this.hasFinageKey(),
      mode: "ON_DEMAND",
      memoryMb: Number((process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1)),
      runs,
      journalStats: getDeskStore().getJournalStats(),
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
