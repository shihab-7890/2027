import {
  computeHighWrTrendStack,
  evaluateHighWr15mGate,
  evaluateHighWr15mSetup,
} from "./high-wr-engine";
import { computeRollingAdr, getLatestAtr, getLatestEma } from "./indicators";
import { computeMarketBias, MagnetMap } from "./magnets";
import {
  DeskPsychologyTracker,
  isFridayCutoffActive,
} from "./psychology-guard";
import {
  DEFAULT_REGIME_CONFIG,
  evaluateRegimeGate,
  type RegimeGateConfig,
} from "./regime-gate";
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
  DEFAULT_COSTS,
  MODE_PROFILES,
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
  private readonly psychTracker: DeskPsychologyTracker;
  private pendingSweep: PendingSweep | null = null;
  private lastTrendSignalTime: number | null = null;
  private lastHighWrSignalTime: number | null = null;
  private lastV4SignalTime: number | null = null;
  private lastV4Classification: V4RegimeClassification | null = null;
  private currentDayKey: number | null = null;
  private currentDayHigh: number | null = null;
  private currentDayLow: number | null = null;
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
    const isV4 = isV4MultiPlaybookModel(options.strategyOverrides?.scalpModel);
    this.psychTracker = new DeskPsychologyTracker(
      isV4
        ? getV4PsychologyConfig(options.mode, options.strategyOverrides?.psychologyConfig)
        : options.strategyOverrides?.psychologyConfig
    );
    this.regimeConfig = {
      ...DEFAULT_REGIME_CONFIG,
      ...options.regimeConfig,
      ...(options.strategyOverrides?.excludeUtcHours !== undefined
        ? { excludeUtcHours: options.strategyOverrides.excludeUtcHours }
        : {}),
    };
    this.costs = {
      ...DEFAULT_COSTS[options.instrument],
      ...options.costModel,
    };
    this.riskPctOverride = options.riskPctOverride;
    this.onCandidateResolved = options.onCandidateResolved;
  }

  getCandles(tf: Timeframe): readonly Candle[] {
    return this.aggregator.getCandles(tf);
  }

  notifyTradeOpened(fillTimeMs: number): void {
    this.psychTracker.onTradeOpened(fillTimeMs);
  }

  notifyTradeClosed(
    exitTimeMs: number,
    outcome: "WIN" | "LOSS" | "BREAKEVEN",
    netR: number
  ): void {
    this.psychTracker.onTradeClosed(exitTimeMs, outcome, netR);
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
    const isV4 = isV4MultiPlaybookModel(this.strategyOverrides?.scalpModel);
    const telemetryTf = isV4 ? MODE_PROFILES[this.mode].triggerTf : "15m";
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
    this.lastPrice = bar.close;
    this.lastCandleTime = bar.time;

    const dayKey = Math.floor(bar.time / 86_400_000);
    if (this.currentDayKey === null || dayKey > this.currentDayKey) {
      this.currentDayKey = dayKey;
      this.currentDayHigh = bar.high;
      this.currentDayLow = bar.low;
    } else {
      this.currentDayHigh = Math.max(this.currentDayHigh ?? bar.high, bar.high);
      this.currentDayLow = Math.min(this.currentDayLow ?? bar.low, bar.low);
    }

    const { closed } = this.aggregator.ingest1m(bar);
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

    const isV4 = isV4MultiPlaybookModel(this.strategyOverrides?.scalpModel);
    const scalpModel =
      this.mode === "SCALP"
        ? this.strategyOverrides?.scalpModel ?? "EXTERNAL_SWEEP_V1"
        : isV4
          ? this.strategyOverrides!.scalpModel!
          : "EXTERNAL_SWEEP_V1";
    const isHighWr15m =
      this.mode === "SCALP" &&
      (scalpModel === "HIGH_WR_15M_PULLBACK" || scalpModel === "HIGH_WR_15M_DUAL");

    // Refresh Context Bias & Layer 1 Regime Gate whenever Setup or Trigger TF closes
    const shouldEvaluate = isHighWr15m
      ? Boolean(closed["1h"] || closed["15m"] || closed["5m"])
      : Boolean(closed[profile.setupTf] || closed[profile.triggerTf]);
    if (!shouldEvaluate) return null;

    if (isV4) {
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
        const triggerCandles = this.aggregator.getCandles(profile.triggerTf);
        const d1Candles = this.aggregator.getCandles("1d");
        const adr10 = computeRollingAdr(d1Candles, 10);
        const v4Eval = evaluateV4MultiPlaybookSetup({
          instrument: this.instrument,
          profile,
          nowMs: bar.time,
          classification: this.lastV4Classification,
          triggerCandles,
          activeMagnets,
          costs: this.costs,
          liveSpread,
          adr10,
          currentDayHigh: this.currentDayHigh,
          currentDayLow: this.currentDayLow,
          lastSignalTime: this.lastV4SignalTime,
          psychTracker: this.psychTracker,
          strategyOverrides: this.strategyOverrides,
        });
        if (v4Eval.status === "SIGNAL") {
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
