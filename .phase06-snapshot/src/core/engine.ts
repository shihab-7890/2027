import {
  computeHighWrTrendStack,
  evaluateHighWr15mGate,
  evaluateHighWr15mSetup,
} from "./high-wr-engine";
import { computeRollingAdr, getLatestAtr, getLatestEma } from "./indicators";
import { evaluateMacroNewsBlackout } from "./macro-calendar";
import { computeMarketBias, MagnetMap } from "./magnets";
import {
  DeskPsychologyTracker,
  isFridayCutoffActive,
} from "./psychology-guard";
import {
  DEFAULT_REGIME_CONFIG,
  evaluateRegimeGate,
  isXauMarketClosedUtc,
  type RegimeGateConfig,
} from "./regime-gate";
import {
  buildStructuralOpportunityId,
  StructuralReentryLedger,
  type StructuralOpportunityKey,
} from "./reentry-control";
import { MtfRingAggregator } from "./ring-buffer";
import { evaluateTrendPullbackFvg, resolveReversalOverrides } from "./scalp-v2";
import {
  detectLiquiditySweep,
  evaluateDisplacementConfirmation,
} from "./sweep-trigger";
import {
  classifyExecutionRegime,
  evaluateV4MultiPlaybookSetup,
  getV4PsychologyConfig,
  isV4MultiPlaybookModel,
  type V4RegimeClassification,
} from "./v4-playbook-engine";
import {
  classifyV41ExecutionRegime,
  evaluateV41MultiPlaybookSetup,
  getV41PsychologyConfig,
  isV41Model,
} from "./v4-1-engine";
import {
  classifyV5MicroRegime,
  evaluateV5MicroScalp1m,
  getV5PsychologyConfig,
  isV5MicroModel,
  V5PoiTracker,
} from "./v5-micro-engine";
import type { CausalRegimeClassification } from "./regime";
import { evaluateNewsBlackoutWindow } from "./news-blackout";
import { SessionVwapTracker, type SessionVwapSnapshot } from "./vwap";
import {
  DEFAULT_COSTS,
  MODE_PROFILES,
  TF_MS,
  type Candle,
  type CandidateAuditRecord,
  type CostModel,
  type EngineSnapshot,
  type Instrument,
  type MarketBias,
  type PendingSweep,
  type RegimeStatus,
  type StrategyExperimentConfig,
  type Timeframe,
  type TradeDossier,
  type TradingMode,
} from "./types";

export interface EngineOptions {
  instrument: Instrument;
  mode: TradingMode;
  regimeConfig?: Partial<RegimeGateConfig>;
  costModel?: Partial<CostModel>;
  maxBarsPerTf?: number;
  riskPctOverride?: number;
  /** Opt-in Phase 3+ experiment overrides (omitted/empty = exact baseline) */
  strategyOverrides?: StrategyExperimentConfig;
  /** Optional read-only diagnostic hook invoked whenever a sweep candidate resolves or is blocked by Layer 1 */
  onCandidateResolved?: (record: CandidateAuditRecord) => void;
  /** Optional pure causal USD-impulse opposing check (e.g. from cached EURUSD 1m bars) */
  usdImpulseLookup?: (barTimeMs: number, direction: "LONG" | "SHORT") => boolean;
}

/**
 * Pure Functional Strategy Core — shared identically between live execution and offline backtests.
 * Zero network, database, or UI dependencies.
 */
export class StrategyEngine {
  public readonly instrument: Instrument;
  public readonly mode: TradingMode;
  private readonly aggregator: MtfRingAggregator;
  private readonly magnets: MagnetMap;
  private readonly regimeConfig: RegimeGateConfig;
  private readonly costs: CostModel;
  private readonly riskPctOverride?: number;
  private readonly strategyOverrides?: StrategyExperimentConfig;
  private readonly reversalOverrides?: StrategyExperimentConfig;
  private readonly onCandidateResolved?: (record: CandidateAuditRecord) => void;
  private readonly usdImpulseLookup?: (barTimeMs: number, direction: "LONG" | "SHORT") => boolean;
  private readonly psychTracker: DeskPsychologyTracker;
  private pendingSweep: PendingSweep | null = null;
  private lastTrendSignalTime: number | null = null;
  private lastHighWrSignalTime: number | null = null;
  private lastV4SignalTime: number | null = null;
  private lastV41SignalTime: number | null = null;
  private lastV4NewsBlackoutEventId: string | null = null;
  private lastV5SignalTime: number | null = null;
  private lastV4Classification: V4RegimeClassification | null = null;
  private lastCausalClassification: CausalRegimeClassification | null = null;
  private readonly vwapTracker = new SessionVwapTracker(0);
  private lastVwapSnap: SessionVwapSnapshot | null = null;
  private readonly v5PoiTracker = new V5PoiTracker();
  private currentDayKey: number | null = null;
  private currentDayHigh: number | null = null;
  private currentDayLow: number | null = null;
  private dailyLevelSweeps: { price: number; count: number }[] = [];
  private readonly magnetLossStreaks = new Map<string, number>();
  private readonly reentryLedger = new StructuralReentryLedger();
  private readonly candidateOppKeys = new Map<string, StructuralOpportunityKey>();
  private pendingE1Wait: {
    playbookId: string;
    direction: "LONG" | "SHORT";
    sweepExtreme: number;
    armedBarTime: number;
  } | null = null;
  private lastTrendStackLabel = "WARMING_UP";
  private lastRegime: RegimeStatus = {
    allowed: false,
    reason: "WARMING_UP",
    session: "OFF_HOURS",
    atr: null,
    atrRatio: null,
    inNewsBlackout: false,
  };
  private lastBias: MarketBias = "NEUTRAL_RANGE";
  private lastPrice: number | null = null;
  private lastCandleTime: number | null = null;
  private lastL1BlockedKey: string | null = null;

  constructor(options: EngineOptions) {
    this.instrument = options.instrument;
    this.mode = options.mode;
    this.aggregator = new MtfRingAggregator(options.maxBarsPerTf ?? 500);
    this.magnets = new MagnetMap(options.instrument);
    this.strategyOverrides = options.strategyOverrides;
    this.reversalOverrides = resolveReversalOverrides(
      options.mode,
      options.strategyOverrides
    );
    const scalpModel = options.strategyOverrides?.scalpModel;
    const isV4 = isV4MultiPlaybookModel(scalpModel);
    const isV41 = isV41Model(scalpModel);
    const isV5 = isV5MicroModel(scalpModel);
    this.psychTracker = new DeskPsychologyTracker(
      isV5
        ? getV5PsychologyConfig(options.strategyOverrides?.psychologyConfig, options.strategyOverrides)
        : isV41
          ? getV41PsychologyConfig(options.strategyOverrides?.psychologyConfig, options.strategyOverrides)
          : isV4
            ? getV4PsychologyConfig(
                options.mode,
                options.strategyOverrides?.psychologyConfig,
                options.strategyOverrides
              )
            : options.strategyOverrides?.psychologyConfig
    );
    this.regimeConfig = {
      ...DEFAULT_REGIME_CONFIG,
      ...options.regimeConfig,
      ...(options.strategyOverrides?.excludeUtcHours !== undefined
        ? { excludeUtcHours: options.strategyOverrides.excludeUtcHours }
        : {}),
      ...(options.strategyOverrides?.swingSessionWindowUtc !== undefined
        ? { swingSessionWindowUtc: options.strategyOverrides.swingSessionWindowUtc }
        : {}),
    };
    this.costs = {
      ...DEFAULT_COSTS[options.instrument],
      ...options.costModel,
    };
    this.riskPctOverride = options.riskPctOverride;
    this.onCandidateResolved = options.onCandidateResolved;
    this.usdImpulseLookup = options.usdImpulseLookup;
  }

  getCandles(tf: Timeframe): readonly Candle[] {
    return this.aggregator.getCandles(tf);
  }

  notifyTradeOpened(fillTimeMs: number, opportunityId?: string): void {
    this.psychTracker.onTradeOpened(fillTimeMs);
    if (opportunityId) {
      const key = this.candidateOppKeys.get(opportunityId);
      if (key) {
        this.reentryLedger.recordApprovedFill({ ...key, barTimeMs: fillTimeMs });
      }
    }
  }

  notifyTradeClosed(
    exitTimeMs: number,
    outcome: "WIN" | "LOSS" | "BREAKEVEN",
    netR: number,
    context?: {
      magnetPrice?: number;
      magnetKind?: string;
      direction?: "LONG" | "SHORT";
      atr?: number;
      entryTimeMs?: number;
      opportunityId?: string;
    }
  ): void {
    const dayKey = Math.floor(exitTimeMs / 86_400_000);
    if (this.currentDayKey === null || dayKey > this.currentDayKey) {
      this.dailyLevelSweeps = [];
      this.magnetLossStreaks.clear();
      this.candidateOppKeys.clear();
    }
    if (context?.magnetKind) {
      if (outcome === "LOSS") {
        this.magnetLossStreaks.set(
          context.magnetKind,
          (this.magnetLossStreaks.get(context.magnetKind) ?? 0) + 1
        );
      } else if (outcome === "WIN") {
        this.magnetLossStreaks.set(context.magnetKind, 0);
      }
    }
    if (context?.opportunityId) {
      this.reentryLedger.recordApprovedClose(context.opportunityId, outcome, exitTimeMs);
    }
    this.psychTracker.onTradeClosed(exitTimeMs, outcome, netR, {
      ...context,
      useEntryDayKeyRisk: this.strategyOverrides?.useEntryDayKeyRisk,
    });
  }

  /** Diagnostic read-only getter for regression testing pending-trade isolation */
  getReentryLedgerSize(): number {
    return this.reentryLedger.getSize();
  }

  private getDailyLevelSweepCount(magnetPrice: number, atr15m: number): number {
    const tol = 0.3 * Math.max(atr15m, 0);
    let total = 0;
    for (const s of this.dailyLevelSweeps) {
      if (Math.abs(s.price - magnetPrice) <= tol) {
        total += s.count;
      }
    }
    return total;
  }

  private recordDailyLevelSweep(magnetPrice: number, atr15m: number): void {
    const tol = 0.3 * Math.max(atr15m, 0);
    const existing = this.dailyLevelSweeps.find((s) => Math.abs(s.price - magnetPrice) <= tol);
    if (existing) {
      existing.count += 1;
    } else {
      this.dailyLevelSweeps.push({ price: magnetPrice, count: 1 });
    }
  }

  private isHighWr15mMode(): boolean {
    const scalpModel =
      this.mode === "SCALP"
        ? this.strategyOverrides?.scalpModel ?? "EXTERNAL_SWEEP_V1"
        : "EXTERNAL_SWEEP_V1";
    return (
      this.mode === "SCALP" &&
      (scalpModel === "HIGH_WR_15M_PULLBACK" || scalpModel === "HIGH_WR_15M_DUAL")
    );
  }

  private getDedupTolerance(): number {
    const setupTf = this.isHighWr15mMode() ? "1h" : MODE_PROFILES[this.mode].setupTf;
    const setupAtr = getLatestAtr(this.aggregator.getCandles(setupTf), 14);
    return setupAtr && setupAtr > 0 ? 0.15 * setupAtr : 0;
  }

  getSnapshot(): EngineSnapshot {
    const dedupTol = this.getDedupTolerance();
    const scalpModel = this.strategyOverrides?.scalpModel;
    const isV4 = isV4MultiPlaybookModel(scalpModel);
    const isV41 = isV41Model(scalpModel);
    const isV5 = isV5MicroModel(scalpModel);
    const telemetryTf = isV4 || isV41 || isV5 ? MODE_PROFILES[this.mode].triggerTf : "15m";
    const telemetryCandles = this.aggregator.getCandles(telemetryTf);
    const d1Candles = this.aggregator.getCandles("1d");
    const psychology = this.psychTracker.getTelemetry({
      nowMs: this.lastCandleTime,
      instrument: this.instrument,
      currentPrice: this.lastPrice,
      adr10: computeRollingAdr(d1Candles, 10),
      currentDayHigh: this.currentDayHigh,
      currentDayLow: this.currentDayLow,
      ema20: getLatestEma(telemetryCandles, 20),
      atr15m: getLatestAtr(telemetryCandles, 14),
      trendStack: this.lastTrendStackLabel,
      fridayCutoffUtcHour: this.strategyOverrides?.fridayCutoffUtcHour,
    });
    return {
      instrument: this.instrument,
      mode: this.mode,
      lastPrice: this.lastPrice,
      lastCandleTime: this.lastCandleTime,
      bias: this.lastBias,
      regime: this.lastRegime,
      magnets: this.magnets.getActiveMagnets(this.lastPrice ?? undefined, dedupTol),
      pendingSweep: this.pendingSweep,
      psychology,
    };
  }

  /**
   * Process one closed canonical 1-minute candle.
   * Returns a TradeDossier ONLY when Layers 1, 2, and 3 (and Layer 3.25 psychology if active) all pass.
   */
  onClosed1mCandle(bar: Candle, liveSpread?: number): TradeDossier | null {
    // Pre-aggregation hygiene: strip closed-market XAUUSD weekend/flat ticks before MtfRingAggregator
    if (this.instrument === "XAUUSD" && isXauMarketClosedUtc(bar.time, bar)) {
      return null;
    }

    this.lastPrice = bar.close;
    this.lastCandleTime = bar.time;

    const dayKey = Math.floor(bar.time / 86_400_000);
    if (this.currentDayKey === null || dayKey > this.currentDayKey) {
      this.currentDayKey = dayKey;
      this.currentDayHigh = bar.high;
      this.currentDayLow = bar.low;
      this.dailyLevelSweeps = [];
      this.magnetLossStreaks.clear();
      this.candidateOppKeys.clear();
      this.pendingE1Wait = null;
    } else {
      this.currentDayHigh = Math.max(this.currentDayHigh ?? bar.high, bar.high);
      this.currentDayLow = Math.min(this.currentDayLow ?? bar.low, bar.low);
    }

    const { closed } = this.aggregator.ingest1m(bar);
    this.lastVwapSnap = this.vwapTracker.ingest1m(bar);
    const baseProfile = MODE_PROFILES[this.mode];
    const profile =
      this.riskPctOverride !== undefined
        ? { ...baseProfile, riskPct: this.riskPctOverride }
        : baseProfile;

    // Layer 2 magnet updates on higher timeframe closures
    if (closed["15m"]) {
      this.magnets.on15mClose(closed["15m"]);
    }
    if (closed["4h"]) {
      this.magnets.on4hClose(this.aggregator.getCandles("4h"));
    }
    if (closed["1d"]) {
      this.magnets.onDailyClose(closed["1d"]);
    }

    const rawScalpModel = this.strategyOverrides?.scalpModel;
    const isV4 = isV4MultiPlaybookModel(rawScalpModel);
    const isV41 = isV41Model(rawScalpModel);
    const isV5 = isV5MicroModel(rawScalpModel);
    const scalpModel =
      this.mode === "SCALP"
        ? rawScalpModel ?? "EXTERNAL_SWEEP_V1"
        : isV4
          ? rawScalpModel!
          : "EXTERNAL_SWEEP_V1";
    const isHighWr15m =
      this.mode === "SCALP" &&
      (scalpModel === "HIGH_WR_15M_PULLBACK" || scalpModel === "HIGH_WR_15M_DUAL");

    // Refresh Context Bias & Layer 1 Regime Gate whenever Setup or Trigger TF closes
    const shouldEvaluate = isV5
      ? true
      : isHighWr15m
        ? Boolean(closed["1h"] || closed["15m"] || closed["5m"])
        : Boolean(closed[profile.setupTf] || closed[profile.triggerTf]);
    if (!shouldEvaluate) return null;

    if (isV5) {
      if (closed["15m"] || closed["5m"] || closed["1h"] || !this.lastCausalClassification) {
        const classification = classifyV5MicroRegime({
          instrument: this.instrument,
          barTimeMs: bar.time,
          candles15m: this.aggregator.getCandles("15m"),
          candles1h: this.aggregator.getCandles("1h"),
          candles5m: this.aggregator.getCandles("5m"),
          strategyOverrides: this.strategyOverrides,
        });
        this.lastCausalClassification = classification;
        this.lastBias = classification.bias;
        this.lastTrendStackLabel = classification.trendStackLabel;
        this.lastRegime = classification.regime;
      } else if (
        this.strategyOverrides?.enableNewsBlackout &&
        this.strategyOverrides.newsBlackoutEvents?.length
      ) {
        const news = evaluateNewsBlackoutWindow({
          barTimeMs: bar.time,
          events: this.strategyOverrides.newsBlackoutEvents,
          bufferMinutes: this.strategyOverrides.newsBufferMinutes ?? 15,
          enabled: true,
        });
        if (news.inNewsBlackout) {
          this.lastRegime = {
            ...this.lastRegime,
            allowed: false,
            inNewsBlackout: true,
            reason: news.reason,
          };
        }
      }
    } else if (isV41) {
      const classification = classifyV41ExecutionRegime({
        instrument: this.instrument,
        barTimeMs: bar.time,
        contextCandles: this.aggregator.getCandles(profile.setupTf),
        macroCandles: this.aggregator.getCandles(profile.contextSecondary),
        triggerCandles: this.aggregator.getCandles(profile.triggerTf),
        strategyOverrides: this.strategyOverrides,
      });
      this.lastCausalClassification = classification;
      this.lastBias = classification.bias;
      this.lastTrendStackLabel = classification.trendStackLabel;
      this.lastRegime = classification.regime;
    } else if (isV4) {
      const contextCandles = this.aggregator.getCandles(profile.setupTf);
      const macroCandles = this.aggregator.getCandles(profile.contextSecondary);
      const triggerCandles = this.aggregator.getCandles(profile.triggerTf);
      const lastTriggerBar = triggerCandles[triggerCandles.length - 1];
      const classification = classifyExecutionRegime({
        instrument: this.instrument,
        mode: this.mode,
        barTimeMs: bar.time,
        contextCandles,
        macroCandles,
        lastTriggerBar,
        strategyOverrides: this.strategyOverrides,
      });
      this.lastV4Classification = classification;
      this.lastBias = classification.bias;
      this.lastTrendStackLabel = classification.trendStackLabel;
      this.lastRegime = classification.regime;
    } else if (isHighWr15m) {
      const h1Candles = this.aggregator.getCandles("1h");
      const m15Candles = this.aggregator.getCandles("15m");
      const stack = computeHighWrTrendStack(h1Candles, m15Candles);
      this.lastBias = stack.bias;
      this.lastTrendStackLabel = stack.label;
      this.lastRegime = evaluateHighWr15mGate(
        this.instrument,
        bar.time,
        h1Candles,
        m15Candles,
        this.regimeConfig,
        this.strategyOverrides
      );
    } else {
      const contextCandles = this.aggregator.getCandles(profile.contextSecondary);
      this.lastBias = computeMarketBias(contextCandles);
      this.lastTrendStackLabel = this.lastBias;
      let regime = evaluateRegimeGate(
        this.instrument,
        bar.time,
        contextCandles,
        this.regimeConfig
      );
      if (
        regime.allowed &&
        this.mode === "SWING" &&
        this.instrument === "XAUUSD" &&
        this.strategyOverrides?.fridayCutoffUtcHour !== undefined &&
        isFridayCutoffActive(bar.time, this.strategyOverrides.fridayCutoffUtcHour)
      ) {
        regime = {
          ...regime,
          allowed: false,
          reason: `FRIDAY_ROLLOVER_CUTOFF (>= ${this.strategyOverrides.fridayCutoffUtcHour}:00 UTC)`,
        };
      }
      this.lastRegime = regime;
    }

    const setupAtrForDedup = getLatestAtr(
      this.aggregator.getCandles(isHighWr15m ? "1h" : profile.setupTf),
      14
    );
    const dedupTol = setupAtrForDedup && setupAtrForDedup > 0 ? 0.15 * setupAtrForDedup : 0;
    const activeMagnets = this.magnets.getActiveMagnets(bar.close, dedupTol);

    // Layer 3 V5 1m Micro-Scalp Engine
    if (isV5) {
      if (closed["15m"]) {
        this.magnets.retireConsumed(
          closed["15m"],
          setupAtrForDedup,
          this.pendingSweep?.magnet.id
        );
      }
      if (closed["5m"] && this.lastCausalClassification) {
        this.v5PoiTracker.on5mClose({
          nowMs: bar.time,
          classification: this.lastCausalClassification,
          candles5m: this.aggregator.getCandles("5m"),
          candles15m: this.aggregator.getCandles("15m"),
          activeMagnets,
          vwapSnap: this.lastVwapSnap,
          strategyOverrides: this.strategyOverrides,
        });
      }
      if (this.lastCausalClassification && this.lastRegime.allowed) {
        const d1Candles = this.aggregator.getCandles("1d");
        const adr10 = computeRollingAdr(d1Candles, 10);
        const v5Eval = evaluateV5MicroScalp1m({
          instrument: this.instrument,
          profile: { ...profile, setupTf: "15m", triggerTf: "1m" },
          nowMs: bar.time,
          classification: this.lastCausalClassification,
          candles1m: this.aggregator.getCandles("1m"),
          candles5m: this.aggregator.getCandles("5m"),
          candles15m: this.aggregator.getCandles("15m"),
          poiTracker: this.v5PoiTracker,
          activeMagnets,
          costs: this.costs,
          liveSpread,
          adr10,
          currentDayHigh: this.currentDayHigh,
          currentDayLow: this.currentDayLow,
          lastSignalTime: this.lastV5SignalTime,
          psychTracker: this.psychTracker,
          vwapSnap: this.lastVwapSnap,
          strategyOverrides: this.strategyOverrides,
        });
        if (v5Eval.status === "SIGNAL") {
          this.lastV5SignalTime = bar.time;
          this.v5PoiTracker.markPoiTradeUsed(v5Eval.poiId);
          this.onCandidateResolved?.(v5Eval.candidate);
          return v5Eval.dossier;
        }
        if (v5Eval.status === "REJECTED") {
          this.onCandidateResolved?.(v5Eval.candidate);
        }
      }
      return null;
    }

    // Layer 3 V4.1 Multi-Playbook 5m Engine
    if (isV41) {
      if (closed[profile.setupTf]) {
        this.magnets.retireConsumed(
          closed[profile.setupTf]!,
          setupAtrForDedup,
          this.pendingSweep?.magnet.id
        );
      }
      if (closed[profile.triggerTf] && this.lastCausalClassification) {
        const triggerCandles = this.aggregator.getCandles(profile.triggerTf);
        const d1Candles = this.aggregator.getCandles("1d");
        const adr10 = computeRollingAdr(d1Candles, 10);
        const v41Eval = evaluateV41MultiPlaybookSetup({
          instrument: this.instrument,
          profile,
          nowMs: bar.time,
          classification: this.lastCausalClassification,
          triggerCandles,
          activeMagnets,
          costs: this.costs,
          liveSpread,
          adr10,
          currentDayHigh: this.currentDayHigh,
          currentDayLow: this.currentDayLow,
          lastSignalTime: this.lastV41SignalTime,
          psychTracker: this.psychTracker,
          vwapSnap: this.lastVwapSnap,
          strategyOverrides: this.strategyOverrides,
        });
        if (v41Eval.status === "SIGNAL") {
          this.lastV41SignalTime = bar.time;
          this.onCandidateResolved?.(v41Eval.candidate);
          return v41Eval.dossier;
        }
        if (v41Eval.status === "REJECTED") {
          this.onCandidateResolved?.(v41Eval.candidate);
        }
      }
      return null;
    }

    // Layer 3 Architecture v4 Multi-Playbook Engine (runs cleanly on closed trigger TF: 5m SCALP / 15m SWING)
    if (isV4) {
      if (closed[profile.setupTf]) {
        this.magnets.retireConsumed(
          closed[profile.setupTf]!,
          setupAtrForDedup,
          this.pendingSweep?.magnet.id
        );
      }
      if (closed[profile.triggerTf] && this.lastV4Classification) {
        if (
          this.strategyOverrides?.enableMacroNewsBlackout &&
          this.lastV4Classification.regime.inNewsBlackout
        ) {
          const macro = evaluateMacroNewsBlackout(bar.time, true);
          if (macro.blocked && macro.event && this.lastV4NewsBlackoutEventId !== macro.event.id) {
            this.lastV4NewsBlackoutEventId = macro.event.id;
            this.onCandidateResolved?.({
              id: `CAND_NEWS_${this.instrument}_${this.mode}_${macro.event.id}`,
              instrument: this.instrument,
              mode: this.mode,
              direction: "LONG",
              magnetKind: "MACRO_EVENT",
              magnetPrice: bar.close,
              sweepExtreme: bar.close,
              shiftLevel: bar.close,
              armedAt: bar.time,
              resolvedAt: bar.time,
              status: "CANCELLED_NEWS_BLACKOUT",
              reasonDetail: macro.reason,
              session: this.lastV4Classification.regime.session,
              htfBias: this.lastV4Classification.bias,
              atrRatio: this.lastV4Classification.regime.atrRatio,
              slotsElapsed: 0,
            });
          }
          return null;
        }
        if (
          this.strategyOverrides?.enableMacroNewsBlackout &&
          !this.lastV4Classification.regime.inNewsBlackout
        ) {
          this.lastV4NewsBlackoutEventId = null;
        }
        const triggerCandles = this.aggregator.getCandles(profile.triggerTf);
        const contextCandles = this.aggregator.getCandles(profile.setupTf);
        const h4Candles = this.aggregator.getCandles("4h");
        const d1Candles = this.aggregator.getCandles("1d");
        const adr10 = computeRollingAdr(d1Candles, 10);

        let missing1mLast60m: number | undefined;
        {
          const bars1m = this.aggregator.getCandles("1m");
          const winStart = bar.time - 59 * 60_000;
          const present = new Set<number>();
          for (let k = bars1m.length - 1; k >= 0; k--) {
            const t = bars1m[k].time;
            if (t < winStart) break;
            if (t <= bar.time) present.add(t);
          }
          let missing = 0;
          for (let t = winStart; t <= bar.time; t += 60_000) {
            if (this.instrument === "XAUUSD" && isXauMarketClosedUtc(t)) continue;
            if (!present.has(t)) missing += 1;
          }
          missing1mLast60m = missing;
        }

        const lastTrigBar = triggerCandles[triggerCandles.length - 1];
        let isDelayedE1Retry = false;
        if (this.pendingE1Wait && lastTrigBar) {
          const trigMs = TF_MS[profile.triggerTf];
          const barsSince = Math.round((lastTrigBar.time - this.pendingE1Wait.armedBarTime) / trigMs);
          if (barsSince > 1) {
            this.pendingE1Wait = null;
          } else if (barsSince === 1) {
            const invalidated =
              this.pendingE1Wait.direction === "LONG"
                ? lastTrigBar.low < this.pendingE1Wait.sweepExtreme
                : lastTrigBar.high > this.pendingE1Wait.sweepExtreme;
            if (invalidated) {
              this.pendingE1Wait = null;
            } else {
              isDelayedE1Retry = true;
              this.pendingE1Wait = null;
            }
          }
        }

        const v4Eval = evaluateV4MultiPlaybookSetup({
          instrument: this.instrument,
          profile,
          nowMs: bar.time,
          classification: this.lastV4Classification,
          triggerCandles,
          contextCandles,
          h1Candles: this.aggregator.getCandles("1h"),
          h4Candles,
          missing1mLast60m,
          activeMagnets,
          costs: this.costs,
          liveSpread,
          adr10,
          currentDayHigh: this.currentDayHigh,
          currentDayLow: this.currentDayLow,
          lastSignalTime: this.lastV4SignalTime,
          psychTracker: this.psychTracker,
          strategyOverrides: this.strategyOverrides,
          getDailyLevelSweepCount: (price, atr) => this.getDailyLevelSweepCount(price, atr),
          getMagnetConsecutiveLosses: (kind) => this.magnetLossStreaks.get(kind) ?? 0,
          checkStructuralReentry:
            this.strategyOverrides?.reentryControlMode === "STRUCTURAL"
              ? (key, contextAtr) => {
                  const res = this.reentryLedger.evaluate(key, contextAtr);
                  const oppId = buildStructuralOpportunityId(key);
                  // Cache metadata ONLY for potential fill lookup; NEVER mutates reentryLedger here!
                  this.candidateOppKeys.set(oppId, key);
                  if (this.candidateOppKeys.size > 16) {
                    const first = this.candidateOppKeys.keys().next().value;
                    if (first !== undefined) this.candidateOppKeys.delete(first);
                  }
                  return res;
                }
              : undefined,
          isDelayedE1Retry,
          onAwaitE1Confirmation:
            this.strategyOverrides?.entryTimingMode === "CONFIRMED_E1"
              ? (waitState) => {
                  this.pendingE1Wait = waitState;
                }
              : undefined,
        });
        if (v4Eval.status === "SIGNAL") {
          if (
            this.strategyOverrides?.usdImpulseVeto &&
            this.usdImpulseLookup?.(bar.time, v4Eval.dossier.direction)
          ) {
            this.onCandidateResolved?.({
              ...v4Eval.candidate,
              status: "BLOCKED_USD_IMPULSE",
              reasonDetail: `${v4Eval.dossier.playbookId} ${v4Eval.dossier.direction} vetoed by opposing EURUSD 15m impulse`,
              dossierId: undefined,
            });
            return null;
          }
          const ctxAtr = this.lastV4Classification.contextAtr ?? 0;
          if (ctxAtr > 0) {
            this.recordDailyLevelSweep(v4Eval.dossier.magnetPrice, ctxAtr);
          }
          this.lastV4SignalTime = bar.time;
          this.onCandidateResolved?.(v4Eval.candidate);
          return v4Eval.dossier;
        }
        if (v4Eval.status === "REJECTED") {
          this.onCandidateResolved?.(v4Eval.candidate);
        }
      }
      return null;
    }

    // Layer 3 High-WR 15m Session-Structure Engine (runs cleanly on closed 15m bars)
    if (isHighWr15m && closed["15m"]) {
      const h1Candles = this.aggregator.getCandles("1h");
      const m15Candles = this.aggregator.getCandles("15m");
      const d1Candles = this.aggregator.getCandles("1d");
      const adr10 = computeRollingAdr(d1Candles, 10);

      const highWrEval = evaluateHighWr15mSetup({
        instrument: this.instrument,
        profile,
        nowMs: bar.time,
        h1Candles,
        m15Candles,
        activeMagnets,
        regime: this.lastRegime,
        costs: this.costs,
        liveSpread,
        adr10,
        currentDayHigh: this.currentDayHigh,
        currentDayLow: this.currentDayLow,
        lastSignalTime: this.lastHighWrSignalTime,
        psychTracker: this.psychTracker,
        strategyOverrides: this.strategyOverrides,
      });

      // Retire magnets decisively blown through on 15m/1h
      this.magnets.retireConsumed(closed["15m"], setupAtrForDedup, this.pendingSweep?.magnet.id);

      if (highWrEval.status === "SIGNAL") {
        this.lastHighWrSignalTime = bar.time;
        this.onCandidateResolved?.(highWrEval.candidate);
        return highWrEval.dossier;
      }
      if (highWrEval.status === "REJECTED") {
        this.onCandidateResolved?.(highWrEval.candidate);
      }
    }

    const runExternalSweep =
      scalpModel !== "TREND_PULLBACK_FVG" && scalpModel !== "HIGH_WR_15M_PULLBACK";
    const runTrendPullback =
      this.mode === "SCALP" &&
      (scalpModel === "TREND_PULLBACK_FVG" || scalpModel === "HYBRID_DUAL_SCALP");

    let justArmed = false;

    // Layer 3A: Arm new sweep on Setup TF close (only when Layer 1 allows trading)
    if (closed[profile.setupTf]) {
      const setupCandles = this.aggregator.getCandles(profile.setupTf);
      if (runExternalSweep && !this.pendingSweep) {
        if (this.lastRegime.allowed) {
          this.lastL1BlockedKey = null;
          const sweep = detectLiquiditySweep(
            this.instrument,
            profile,
            setupCandles,
            this.aggregator.getCandles(profile.triggerTf),
            activeMagnets,
            this.reversalOverrides
          );
          if (sweep) {
            this.pendingSweep = sweep;
            justArmed = true;
          }
        } else if (this.onCandidateResolved) {
          // Read-only diagnostic check: capture sweeps blocked by Layer 1 without arming or mutating state
          const blockedSweep = detectLiquiditySweep(
            this.instrument,
            profile,
            setupCandles,
            this.aggregator.getCandles(profile.triggerTf),
            activeMagnets,
            this.reversalOverrides
          );
          if (blockedSweep) {
            const reasonCategory = this.lastRegime.reason.split(" (")[0];
            const blockKey = `${blockedSweep.magnet.id}|${this.lastRegime.session}|${reasonCategory}`;
            if (this.lastL1BlockedKey !== blockKey) {
              this.lastL1BlockedKey = blockKey;
              this.onCandidateResolved({
                id: blockedSweep.id,
                instrument: this.instrument,
                mode: this.mode,
                direction: blockedSweep.direction,
                armedAt: blockedSweep.armedAt,
                resolvedAt: bar.time,
                magnetKind: blockedSweep.magnet.kind,
                magnetPrice: blockedSweep.magnet.price,
                sweepExtreme: blockedSweep.sweepExtreme,
                shiftLevel: blockedSweep.shiftLevel,
                session: this.lastRegime.session,
                htfBias: this.lastBias,
                atrRatio:
                  this.lastRegime.atrRatio !== null
                    ? Number(this.lastRegime.atrRatio.toFixed(2))
                    : null,
                slotsElapsed: 0,
                status: "BLOCKED_BY_LAYER1_REGIME",
                reasonDetail: `Layer 1 Gate blocked sweep: ${this.lastRegime.reason}`,
              });
            }
          } else {
            this.lastL1BlockedKey = null;
          }
        }
      }

      // Retire any unmitigated magnet blown through decisively (> 1 ATR close beyond level)
      if (!isHighWr15m) {
        this.magnets.retireConsumed(
          closed[profile.setupTf]!,
          setupAtrForDedup,
          this.pendingSweep?.magnet.id
        );
      }
    }

    // Layer 3B: Confirm displacement shift on NEXT Trigger TF close (never on the arming candle)
    if (runExternalSweep && closed[profile.triggerTf] && this.pendingSweep && !justArmed) {
      const currentPending = this.pendingSweep;
      const freshMagnets = this.magnets.getActiveMagnets(bar.close, dedupTol);
      const evalResult = evaluateDisplacementConfirmation({
        pending: currentPending,
        profile,
        triggerCandles: this.aggregator.getCandles(profile.triggerTf),
        activeMagnets: freshMagnets,
        bias: this.lastBias,
        regime: this.lastRegime,
        costs: this.costs,
        liveSpread,
        strategyOverrides: this.reversalOverrides,
      });

      if (evalResult.status === "CONFIRMED") {
        // Optional psychology gate for legacy/SWING experiments only when explicitly requested
        if (this.strategyOverrides?.enablePsychologyGuards) {
          const m15Candles = this.aggregator.getCandles("15m");
          const atr15m = getLatestAtr(m15Candles, 14) ?? (this.lastRegime.atr ?? 1);
          const triggerBar = closed[profile.triggerTf]!;
          const psychResult = this.psychTracker.evaluateGate({
            nowMs: bar.time,
            instrument: this.instrument,
            direction: evalResult.dossier.direction,
            entryPrice: evalResult.dossier.intendedEntry,
            triggerBar,
            m15Candles,
            ema20: getLatestEma(m15Candles, 20),
            atr15m,
            adr10: computeRollingAdr(this.aggregator.getCandles("1d"), 10),
            currentDayHigh: this.currentDayHigh,
            currentDayLow: this.currentDayLow,
            trendStack: this.lastTrendStackLabel,
            setupArchetype: "EXTERNAL_SWEEP",
            reclaimedPriorBoundary: true,
            enableGuards: true,
            fridayCutoffUtcHour: this.strategyOverrides.fridayCutoffUtcHour,
          });
          if (!psychResult.allowed) {
            this.onCandidateResolved?.({
              id: currentPending.id,
              instrument: this.instrument,
              mode: this.mode,
              direction: currentPending.direction,
              armedAt: currentPending.armedAt,
              resolvedAt: bar.time,
              magnetKind: currentPending.magnet.kind,
              magnetPrice: currentPending.magnet.price,
              sweepExtreme: currentPending.sweepExtreme,
              shiftLevel: currentPending.shiftLevel,
              session: this.lastRegime.session,
              htfBias: this.lastBias,
              atrRatio:
                this.lastRegime.atrRatio !== null
                  ? Number(this.lastRegime.atrRatio.toFixed(2))
                  : null,
              slotsElapsed: currentPending.triggerBarsElapsed,
              status: "BLOCKED_BY_PSYCHOLOGY_GUARD",
              reasonDetail: psychResult.detail,
              metrics: {
                ...evalResult.metrics,
                psychBlockReason: psychResult.reason,
              },
            });
            this.magnets.markMitigated(currentPending.magnet.id, dedupTol);
            this.pendingSweep = null;
            return null;
          }
          evalResult.dossier.setupArchetype = "EXTERNAL_SWEEP";
          evalResult.dossier.psychologyContext = psychResult.context;
        }

        if (this.onCandidateResolved) {
          this.onCandidateResolved({
            id: currentPending.id,
            instrument: this.instrument,
            mode: this.mode,
            direction: currentPending.direction,
            armedAt: currentPending.armedAt,
            resolvedAt: bar.time,
            magnetKind: currentPending.magnet.kind,
            magnetPrice: currentPending.magnet.price,
            sweepExtreme: currentPending.sweepExtreme,
            shiftLevel: currentPending.shiftLevel,
            session: this.lastRegime.session,
            htfBias: this.lastBias,
            atrRatio:
              this.lastRegime.atrRatio !== null
                ? Number(this.lastRegime.atrRatio.toFixed(2))
                : null,
            slotsElapsed: currentPending.triggerBarsElapsed,
            status: evalResult.terminalStatus,
            reasonDetail: evalResult.reasonDetail,
            metrics: evalResult.metrics,
            dossierId: evalResult.dossier.id,
          });
        }
        this.magnets.markMitigated(currentPending.magnet.id, dedupTol);
        this.pendingSweep = null;
        return evalResult.dossier;
      }

      if (
        evalResult.status === "INVALIDATED" ||
        evalResult.status === "EXPIRED" ||
        evalResult.status === "REJECTED_RR"
      ) {
        if (this.onCandidateResolved) {
          this.onCandidateResolved({
            id: currentPending.id,
            instrument: this.instrument,
            mode: this.mode,
            direction: currentPending.direction,
            armedAt: currentPending.armedAt,
            resolvedAt: bar.time,
            magnetKind: currentPending.magnet.kind,
            magnetPrice: currentPending.magnet.price,
            sweepExtreme: currentPending.sweepExtreme,
            shiftLevel: currentPending.shiftLevel,
            session: this.lastRegime.session,
            htfBias: this.lastBias,
            atrRatio:
              this.lastRegime.atrRatio !== null
                ? Number(this.lastRegime.atrRatio.toFixed(2))
                : null,
            slotsElapsed: currentPending.triggerBarsElapsed,
            status: evalResult.terminalStatus,
            reasonDetail: evalResult.reasonDetail,
            metrics: evalResult.metrics,
          });
        }
        if (evalResult.status === "INVALIDATED") {
          this.magnets.markMitigated(currentPending.magnet.id, dedupTol);
        }
        this.pendingSweep = null;
      }
    }

    // Scalp v2 Model 2: HTF-Aligned Trend Pullback / 5m FVG + Internal Sweep Continuation
    if (runTrendPullback && closed[profile.triggerTf] && this.lastRegime.allowed) {
      const freshMagnets = this.magnets.getActiveMagnets(bar.close, dedupTol);
      const trendEval = evaluateTrendPullbackFvg({
        instrument: this.instrument,
        profile,
        setupCandles: this.aggregator.getCandles(profile.setupTf),
        triggerCandles: this.aggregator.getCandles(profile.triggerTf),
        activeMagnets: freshMagnets,
        bias: this.lastBias,
        regime: this.lastRegime,
        costs: this.costs,
        liveSpread,
        lastSignalTime: this.lastTrendSignalTime,
        strategyOverrides: this.strategyOverrides,
      });

      if (trendEval.status === "SIGNAL") {
        this.lastTrendSignalTime = bar.time;
        if (this.onCandidateResolved) {
          this.onCandidateResolved(trendEval.candidate);
        }
        return trendEval.dossier;
      }

      if (trendEval.status === "REJECTED" && this.onCandidateResolved) {
        this.onCandidateResolved(trendEval.candidate);
      }
    }

    return null;
  }
}
