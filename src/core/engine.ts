import { getLatestAtr } from "./indicators";
import { computeMarketBias, MagnetMap } from "./magnets";
import {
  DEFAULT_REGIME_CONFIG,
  evaluateRegimeGate,
  type RegimeGateConfig,
} from "./regime-gate";
import { MtfRingAggregator } from "./ring-buffer";
import {
  detectLiquiditySweep,
  evaluateDisplacementConfirmation,
} from "./sweep-trigger";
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
  private readonly onCandidateResolved?: (record: CandidateAuditRecord) => void;
  private pendingSweep: PendingSweep | null = null;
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
    this.regimeConfig = {
      ...DEFAULT_REGIME_CONFIG,
      ...options.regimeConfig,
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

  private getDedupTolerance(): number {
    const setupAtr = getLatestAtr(this.aggregator.getCandles(MODE_PROFILES[this.mode].setupTf), 14);
    return setupAtr && setupAtr > 0 ? 0.15 * setupAtr : 0;
  }

  getSnapshot(): EngineSnapshot {
    const dedupTol = this.getDedupTolerance();
    return {
      instrument: this.instrument,
      mode: this.mode,
      lastPrice: this.lastPrice,
      lastCandleTime: this.lastCandleTime,
      bias: this.lastBias,
      regime: this.lastRegime,
      magnets: this.magnets.getActiveMagnets(this.lastPrice ?? undefined, dedupTol),
      pendingSweep: this.pendingSweep,
    };
  }

  /**
   * Process one closed canonical 1-minute candle.
   * Returns a TradeDossier ONLY when Layers 1, 2, and 3 all pass on a Trigger TF close.
   */
  onClosed1mCandle(bar: Candle, liveSpread?: number): TradeDossier | null {
    this.lastPrice = bar.close;
    this.lastCandleTime = bar.time;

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

    // Refresh Context Bias & Layer 1 Regime Gate whenever Setup or Trigger TF closes
    const shouldEvaluate = Boolean(closed[profile.setupTf] || closed[profile.triggerTf]);
    if (!shouldEvaluate) return null;

    const contextCandles = this.aggregator.getCandles(profile.contextSecondary);
    this.lastBias = computeMarketBias(contextCandles);
    this.lastRegime = evaluateRegimeGate(
      this.instrument,
      bar.time,
      contextCandles,
      this.regimeConfig
    );

    const setupAtrForDedup = getLatestAtr(this.aggregator.getCandles(profile.setupTf), 14);
    const dedupTol = setupAtrForDedup && setupAtrForDedup > 0 ? 0.15 * setupAtrForDedup : 0;
    const activeMagnets = this.magnets.getActiveMagnets(bar.close, dedupTol);
    let justArmed = false;

    // Layer 3A: Arm new sweep on Setup TF close (only when Layer 1 allows trading)
    if (closed[profile.setupTf]) {
      const setupCandles = this.aggregator.getCandles(profile.setupTf);
      if (!this.pendingSweep) {
        if (this.lastRegime.allowed) {
          this.lastL1BlockedKey = null;
          const sweep = detectLiquiditySweep(
            this.instrument,
            profile,
            setupCandles,
            this.aggregator.getCandles(profile.triggerTf),
            activeMagnets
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
            activeMagnets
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
      this.magnets.retireConsumed(
        closed[profile.setupTf]!,
        setupAtrForDedup,
        this.pendingSweep?.magnet.id
      );
    }

    // Layer 3B: Confirm displacement shift on NEXT Trigger TF close (never on the arming candle)
    if (closed[profile.triggerTf] && this.pendingSweep && !justArmed) {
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
      });

      if (evalResult.status === "CONFIRMED") {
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

    return null;
  }
}
