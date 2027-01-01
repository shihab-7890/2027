import { BurstVisibilityFilter } from "./burst-filter";
import { StrategyEngine } from "./engine";
import { getLatestAtr } from "./indicators";
import { assessMacroCalendarCoverage } from "./macro-calendar";
import { isDossierAdmittedByPolicy } from "./portfolio-risk";
import { isXauMarketClosedUtc, type RegimeGateConfig } from "./regime-gate";
import { resolveEffectiveMinNetRR } from "./scalp-v2";
import {
  checkForcedFlatExit,
  evaluateActiveBarPhysics,
  resolveV4ExitConfig,
  simulateSingleSignalOutcome,
  type MutableActivePosState,
} from "./sim-helpers";
import { estimateRoundTripCost } from "./sweep-trigger";
import { isV4MultiPlaybookModel } from "./v4-playbook-engine";
import { isV41Model } from "./v4-1-engine";
import { isV5MicroModel } from "./v5-micro-engine";
import {
  DEFAULT_COSTS,
  MODE_PROFILES,
  resolveCostModelForPreset,
  TF_MS,
  type AutoApprovePolicy,
  type Candle,
  type CandidateAuditRecord,
  type CostModel,
  type DataQualityAudit,
  type EngineSnapshot,
  type Instrument,
  type NewsBlackoutCoverage,
  type SignalPhysicsAudit,
  type StrategyExperimentConfig,
  type Timeframe,
  type TradeDossier,
  type TradingMode,
} from "./types";

const DERIVED_TFS: Timeframe[] = ["5m", "15m", "1h", "4h", "1d"];
const MAX_CHART_1M_BARS = 1_500;

interface BucketAcc {
  bucketStart: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  count: number;
  expectedCount: number;
}

export interface RangePipelineCounts {
  detectedCandidates: number;
  emittedSignals: number;
  approvedSignals: number;
  manualApprovedSignals: number;
  pendingReviewSignals: number;
  autoVetoedSignals: number;
  burstSuppressedSignals: number;
  overlapSkippedSignals: number;
  unfilledSignals: number;
  filledTrades: number;
  closedTrades: number;
  openAtEndTrades: number;
}

export interface RangeAnalysisStats {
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
  pipelineCounts?: RangePipelineCounts;
}

export interface RangeAnalysisParams {
  instrument: Instrument;
  mode: TradingMode;
  candles1m: readonly Candle[];
  analysisStartMs: number;
  analysisEndMs: number;
  liveSpread?: number;
  riskPctOverride?: number;
  regimeConfig?: Partial<RegimeGateConfig>;
  costModel?: Partial<CostModel>;
  strategyOverrides?: StrategyExperimentConfig;
  /**
   * When provided, enforces causal decision-time policy admission inside the 1m loop.
   * Unapproved PENDING / AUTO_VETO signals never enter pendingOrder/activePos and never
   * mutate cooldowns, daily trade caps, consecutive losses, or overlap state.
   */
  autoApprovePolicy?: AutoApprovePolicy;
  /** Research-only causal admission decision. Called at the dossier decision close (undefined for B0). */
  researchAdmission?: (dossier: TradeDossier, decisionTimeMs: number, baselineAdmitted: boolean) => boolean;
  /**
   * Optional causal manual approvals mapping dossierId -> approval timestamp (ms UTC).
   * Orders are only eligible to fill at bars >= approvalTimeMs (never retroactively).
   */
  manualApprovals?: Readonly<Record<string, number>>;
}

export interface StreamedRangeAnalysisParams
  extends Omit<RangeAnalysisParams, "candles1m"> {
  candles1m: Iterable<Candle>;
  /**
   * Optional streaming cursor opener for counterfactual standalone outcomes of
   * suppressed/overlap-skipped signals (avoids retaining the full 1m array in RAM).
   */
  open1mCursor?: (fromMs: number) => IterableIterator<Candle>;
}

export interface RangeAnalysisResult {
  snapshot: EngineSnapshot;
  signals: TradeDossier[];
  /** Populated only when strategyOverrides.suppressOverlappingSignals === true. */
  suppressedSignals?: TradeDossier[];
  candidates: CandidateAuditRecord[];
  signalPhysics: SignalPhysicsAudit[];
  dataQuality: DataQualityAudit;
  chartCandlesByTf: Record<Timeframe, Candle[]>;
  analysisStats: RangeAnalysisStats;
}

function isValidCandle(bar: Candle): boolean {
  return (
    Number.isFinite(bar.time) &&
    Number.isFinite(bar.open) &&
    Number.isFinite(bar.high) &&
    Number.isFinite(bar.low) &&
    Number.isFinite(bar.close) &&
    bar.high >= bar.low &&
    bar.high >= Math.max(bar.open, bar.close) &&
    bar.low <= Math.min(bar.open, bar.close)
  );
}

function isBarEligibleForMarket(instrument: Instrument, bar: Candle): boolean {
  if (instrument === "XAUUSD") {
    return !isXauMarketClosedUtc(bar.time, bar);
  }
  return true;
}

function countEligibleMarketMinutes(
  instrument: Instrument,
  startMs: number,
  endMs: number
): number {
  const firstMin = Math.ceil(startMs / 60_000) * 60_000;
  const lastMin = Math.floor(endMs / 60_000) * 60_000;
  if (lastMin < firstMin) return 0;
  if (instrument !== "XAUUSD") {
    return Math.floor((lastMin - firstMin) / 60_000) + 1;
  }
  let count = 0;
  for (let t = firstMin; t <= lastMin; t += 60_000) {
    if (!isXauMarketClosedUtc(t)) count += 1;
  }
  return count;
}

function countMissingEligibleMinutesBetween(
  instrument: Instrument,
  prevMs: number,
  curMs: number
): number {
  if (curMs <= prevMs + 60_000) return 0;
  if (instrument !== "XAUUSD") {
    return Math.round((curMs - prevMs) / 60_000) - 1;
  }
  let missing = 0;
  for (let t = prevMs + 60_000; t < curMs; t += 60_000) {
    if (!isXauMarketClosedUtc(t)) missing += 1;
  }
  return missing;
}

class FullWindowChartCollector {
  private readonly active: Partial<Record<Timeframe, BucketAcc>> = {};
  private readonly series: Record<Timeframe, Candle[]> = {
    "1m": [],
    "5m": [],
    "15m": [],
    "1h": [],
    "4h": [],
    "1d": [],
  };
  private lastTime = -1;

  constructor(
    private readonly analysisStartMs: number,
    private readonly analysisEndMs: number
  ) {}

  ingest(bar: Candle): Partial<Record<Timeframe, Candle>> {
    const closed: Partial<Record<Timeframe, Candle>> = {};
    if (!isValidCandle(bar) || bar.time <= this.lastTime) {
      return closed;
    }
    this.lastTime = bar.time;

    const safeBar: Candle = Number.isFinite(bar.volume) ? bar : { ...bar, volume: 0 };
    const inEval = safeBar.time >= this.analysisStartMs && safeBar.time <= this.analysisEndMs;
    if (inEval) {
      this.series["1m"].push(safeBar);
      if (this.series["1m"].length > MAX_CHART_1M_BARS) {
        this.series["1m"].shift();
      }
    }
    closed["1m"] = safeBar;

    for (const tf of DERIVED_TFS) {
      const span = TF_MS[tf];
      const bucketStart = Math.floor(safeBar.time / span) * span;
      const expectedCount = span / TF_MS["1m"];
      const acc = this.active[tf];

      if (!acc) {
        this.active[tf] = {
          bucketStart,
          open: safeBar.open,
          high: safeBar.high,
          low: safeBar.low,
          close: safeBar.close,
          volume: safeBar.volume,
          count: 1,
          expectedCount,
        };
      } else if (bucketStart > acc.bucketStart) {
        const finalized: Candle = {
          time: acc.bucketStart,
          open: acc.open,
          high: acc.high,
          low: acc.low,
          close: acc.close,
          volume: acc.volume,
          hasGap: acc.count < acc.expectedCount,
        };
        closed[tf] = finalized;
        this.recordIfInWindow(tf, finalized);

        this.active[tf] = {
          bucketStart,
          open: safeBar.open,
          high: safeBar.high,
          low: safeBar.low,
          close: safeBar.close,
          volume: safeBar.volume,
          count: 1,
          expectedCount,
        };
      } else {
        acc.high = Math.max(acc.high, safeBar.high);
        acc.low = Math.min(acc.low, safeBar.low);
        acc.close = safeBar.close;
        acc.volume += safeBar.volume;
        acc.count += 1;
      }

      const cur = this.active[tf];
      if (cur && safeBar.time + TF_MS["1m"] === cur.bucketStart + span) {
        const finalized: Candle = {
          time: cur.bucketStart,
          open: cur.open,
          high: cur.high,
          low: cur.low,
          close: cur.close,
          volume: cur.volume,
          hasGap: cur.count < cur.expectedCount,
        };
        closed[tf] = finalized;
        this.recordIfInWindow(tf, finalized);
        delete this.active[tf];
      }
    }

    return closed;
  }

  private recordIfInWindow(tf: Timeframe, candle: Candle): void {
    const bucketCloseLast1m = candle.time + TF_MS[tf] - TF_MS["1m"];
    if (bucketCloseLast1m >= this.analysisStartMs && candle.time <= this.analysisEndMs) {
      this.series[tf].push(candle);
    }
  }

  getSeries(): Record<Timeframe, Candle[]> {
    return this.series;
  }
}

/**
 * Computes honest forward MFE/MAE & conservative SL-before-TP trade physics per emitted dossier
 * over the eligible closed 1m candles inside [analysisStartMs, analysisEndMs].
 * Matches backtest-runner.ts & validation-splits.ts identically:
 * - Zero fill lookahead: scans strictly bar.time >= triggerCandleTime + TF_MS[triggerTimeframe]
 * - MARKET_NEXT_OPEN from bar.open + halfSpread + entrySlip (deterministic costs only)
 * - Expiry window matching backtest-runner.ts
 * - Worst-case SL-before-TP intrabar tie-breaking & adverse open gap-through-stop fills
 * - Optional end-of-bar breakevenAtR ratchet & maxHoldMinutes time-stop
 * - Enforces 1 active concurrent position per instrument + mode (marks overlaps SKIPPED_WHILE_BUSY)
 */
export function computeSignalPhysics(
  instrument: Instrument,
  mode: TradingMode,
  signals: readonly TradeDossier[],
  candles1m: readonly Candle[],
  analysisEndMs: number,
  costs: CostModel,
  triggerAtrByDossierId: ReadonlyMap<string, number> = new Map(),
  minNetRROverride?: number,
  postCloseCooldownMs = 0,
  breakevenAtR?: number,
  maxHoldMinutes?: number
): SignalPhysicsAudit[] {
  if (signals.length === 0) return [];
  const profile = MODE_PROFILES[mode];
  const effectiveMinNetRR = minNetRROverride ?? profile.minNetRR;
  const orderedSignals = [...signals].sort((a, b) => a.triggerCandleTime - b.triggerCandleTime);
  const resultsById = new Map<string, SignalPhysicsAudit>();
  let busyUntilExitTime: number | null = null;

  for (const d of orderedSignals) {
    const confirmCloseTime = d.triggerCandleTime + TF_MS[d.triggerTimeframe];
    const signalCloseBarTime = confirmCloseTime - 60_000;

    const blockedByActive =
      busyUntilExitTime !== null && busyUntilExitTime > signalCloseBarTime;
    const blockedByCooldown =
      !blockedByActive &&
      busyUntilExitTime !== null &&
      postCloseCooldownMs > 0 &&
      signalCloseBarTime - busyUntilExitTime < postCloseCooldownMs;
    if (blockedByActive || blockedByCooldown) {
      resultsById.set(d.id, {
        dossierId: d.id,
        simStatus: "SKIPPED_WHILE_BUSY",
        fillTime: null,
        exitTime: null,
        fillPrice: null,
        exitPrice: null,
        mfeR: 0,
        maeR: 0,
        barsHeld: 0,
        netR: null,
        overlapSkipped: true,
        skipReason: "SKIPPED_WHILE_BUSY",
        note: blockedByCooldown
          ? `Skipped: within ${Math.round(postCloseCooldownMs / 60_000)}m post-close cooldown after prior trade exit`
          : busyUntilExitTime === Number.POSITIVE_INFINITY
          ? "Skipped: earlier position remained open at end of window"
          : "Skipped: earlier position still active when signal confirmed",
      });
      continue;
    }

    const isLimit = (d.entryType ?? "MARKET") === "LIMIT";
    const expiryMinutes = isLimit
      ? d.limitExpiryMinutes ?? profile.entryExpiryMinutes
      : profile.entryExpiryMinutes;
    const expiresAt = signalCloseBarTime + expiryMinutes * 60_000;
    const triggerAtr = triggerAtrByDossierId.get(d.id) ?? 1;
    const maxAdverseGap = 0.35 * triggerAtr;

    let lo = 0;
    let hi = candles1m.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (candles1m[mid].time < confirmCloseTime) lo = mid + 1;
      else hi = mid;
    }

    let fillIdx = -1;
    let fillBar: Candle | undefined;
    let fillPrice = 0;
    let remainingCost = 0;
    let plannedRisk = 0;
    let adverseGap = 0;
    let actualNetRR = 0;
    let cancelReason = "No eligible post-close open fill before expiry/range end";

    if (isLimit) {
      for (let k = lo; k < candles1m.length; k++) {
        const b = candles1m[k];
        if (b.time > analysisEndMs || b.time > expiresAt) {
          cancelReason = "Limit order expired before limit price was touched";
          break;
        }
        const touchedLimit =
          d.direction === "LONG" ? b.low <= d.intendedEntry : b.high >= d.intendedEntry;
        const gappedPastStopOnOpen =
          d.direction === "LONG" ? b.open <= d.stopLoss : b.open >= d.stopLoss;
        const missedRunaway =
          d.direction === "LONG"
            ? b.open >= d.takeProfit || (!touchedLimit && b.high >= d.takeProfit)
            : b.open <= d.takeProfit || (!touchedLimit && b.low <= d.takeProfit);

        if (gappedPastStopOnOpen || missedRunaway) {
          cancelReason = gappedPastStopOnOpen
            ? "Cancelled: open gapped past Stop Loss before limit fill"
            : "Cancelled: runaway hit Take Profit before touching limit";
          break;
        }
        if (touchedLimit) {
          const limitAnchor = d.intendedEntry;
          const fillCosts = estimateRoundTripCost(
            instrument,
            limitAnchor,
            costs,
            undefined,
            "LIMIT"
          );
          const entryEmbedded = fillCosts.entryEmbeddedCost;
          remainingCost = fillCosts.remainingExitCost;
          fillPrice =
            d.direction === "LONG"
              ? limitAnchor + entryEmbedded
              : limitAnchor - entryEmbedded;
          const rawRisk =
            d.direction === "LONG" ? fillPrice - d.stopLoss : d.stopLoss - fillPrice;
          const rawReward =
            d.direction === "LONG" ? d.takeProfit - fillPrice : fillPrice - d.takeProfit;
          plannedRisk = rawRisk + remainingCost;
          const plannedReward = rawReward - remainingCost;
          actualNetRR = plannedRisk > 0 ? plannedReward / plannedRisk : 0;
          if (plannedRisk <= 0 || actualNetRR < effectiveMinNetRR) {
            cancelReason = `Fill-time Net R:R ${actualNetRR.toFixed(2)} < min ${effectiveMinNetRR.toFixed(2)}`;
            break;
          }
          fillIdx = k;
          fillBar = b;
          break;
        }
      }
    } else {
      const candidateBar = candles1m[lo];
      if (candidateBar && candidateBar.time <= analysisEndMs && candidateBar.time <= expiresAt) {
        const fillCosts = estimateRoundTripCost(
          instrument,
          candidateBar.open,
          costs,
          undefined,
          "MARKET"
        );
        const entryEmbedded = fillCosts.entryEmbeddedCost;
        remainingCost = fillCosts.remainingExitCost;
        fillPrice =
          d.direction === "LONG"
            ? candidateBar.open + entryEmbedded
            : candidateBar.open - entryEmbedded;

        adverseGap =
          d.direction === "LONG"
            ? candidateBar.open - d.intendedEntry
            : d.intendedEntry - candidateBar.open;

        const gappedPastStop =
          d.direction === "LONG" ? fillPrice <= d.stopLoss : fillPrice >= d.stopLoss;
        const gappedPastTarget =
          d.direction === "LONG" ? fillPrice >= d.takeProfit : fillPrice <= d.takeProfit;

        const rawRisk =
          d.direction === "LONG" ? fillPrice - d.stopLoss : d.stopLoss - fillPrice;
        const rawReward =
          d.direction === "LONG" ? d.takeProfit - fillPrice : fillPrice - d.takeProfit;
        plannedRisk = rawRisk + remainingCost;
        const plannedReward = rawReward - remainingCost;
        actualNetRR = plannedRisk > 0 ? plannedReward / plannedRisk : 0;

        if (
          gappedPastStop ||
          gappedPastTarget ||
          adverseGap > maxAdverseGap ||
          plannedRisk <= 0 ||
          actualNetRR < effectiveMinNetRR
        ) {
          if (gappedPastStop || gappedPastTarget) {
            cancelReason = "Open gapped past Stop Loss or Take Profit";
          } else if (adverseGap > maxAdverseGap) {
            cancelReason = `Adverse open gap ${adverseGap.toFixed(2)} > max ${maxAdverseGap.toFixed(2)} (0.35x trigger ATR)`;
          } else if (actualNetRR < effectiveMinNetRR) {
            cancelReason = `Fill-time Net R:R ${actualNetRR.toFixed(2)} < min ${effectiveMinNetRR.toFixed(2)}`;
          } else {
            cancelReason = "Order skipped at open revalidation";
          }
          resultsById.set(d.id, {
            dossierId: d.id,
            simStatus: "UNFILLED",
            fillTime: candidateBar.time,
            exitTime: null,
            fillPrice: Number(fillPrice.toFixed(2)),
            exitPrice: null,
            mfeR: 0,
            maeR: 0,
            barsHeld: 0,
            netR: null,
            overlapSkipped: false,
            adverseGap: Number(adverseGap.toFixed(4)),
            fillNetRR: Number(actualNetRR.toFixed(2)),
            note: cancelReason,
          });
          continue;
        }
        fillIdx = lo;
        fillBar = candidateBar;
      }
    }

    if (fillIdx < 0 || !fillBar) {
      resultsById.set(d.id, {
        dossierId: d.id,
        simStatus: "UNFILLED",
        fillTime: null,
        exitTime: null,
        fillPrice: null,
        exitPrice: null,
        mfeR: 0,
        maeR: 0,
        barsHeld: 0,
        netR: null,
        overlapSkipped: false,
        note: cancelReason,
      });
      continue;
    }

    let activeState: MutableActivePosState = {
      dossier: d,
      fillTime: fillBar.time,
      entryPrice: fillPrice,
      stopLoss: d.stopLoss,
      takeProfit: d.takeProfit,
      remainingCostPerUnit: remainingCost,
      plannedRiskPerUnit: plannedRisk,
      mfeR: 0,
      maeR: 0,
      barsHeld: 0,
      lastSeenBarTime: fillBar.time,
      tp1Price: d.tp1Price,
      tp1Fraction: d.tp1Fraction,
      runnerBeOffsetR: d.runnerBeOffsetR,
    };
    let resolved: SignalPhysicsAudit | null = null;

    for (let i = fillIdx; i < candles1m.length; i++) {
      const bar = candles1m[i];
      if (bar.time > analysisEndMs) break;
      const onLimitFillBar = isLimit && i === fillIdx;
      const stepRes = evaluateActiveBarPhysics({
        instrument,
        pos: activeState,
        bar,
        justFilledLimitOnThisBar: onLimitFillBar,
        tickSize: costs.tickSize,
        breakevenAtR,
        maxHoldMinutes,
      });

      if (stepRes.closed && stepRes.exitPrice !== undefined && stepRes.netR !== undefined) {
        const simStatus: SignalPhysicsAudit["simStatus"] =
          stepRes.outcome === "WIN"
            ? "WIN"
            : stepRes.outcome === "BREAKEVEN"
              ? "BREAKEVEN"
              : "LOSS";

        resolved = {
          dossierId: d.id,
          simStatus,
          exitReason: stepRes.exitReason,
          fillTime: fillBar.time,
          exitTime: bar.time,
          fillPrice: Number(fillPrice.toFixed(2)),
          exitPrice: Number(stepRes.exitPrice.toFixed(2)),
          mfeR: Number(activeState.mfeR.toFixed(2)),
          maeR: Number(activeState.maeR.toFixed(2)),
          barsHeld: activeState.barsHeld,
          netR: Number(stepRes.netR.toFixed(2)),
          overlapSkipped: false,
          adverseGap: Number(adverseGap.toFixed(4)),
          fillNetRR: Number(actualNetRR.toFixed(2)),
          gappedThroughStop: stepRes.gappedThroughStop || undefined,
          crossedDataGap: activeState.crossedDataGap || undefined,
          crossedOutage: activeState.crossedOutage || undefined,
          tp1Price: activeState.tp1Price,
          tp1Hit: activeState.tp1Hit || undefined,
          tp1HitTime: activeState.tp1HitTime ?? undefined,
          note: stepRes.note ?? "",
        };
        busyUntilExitTime = bar.time;
        break;
      }
    }

    if (resolved) {
      resultsById.set(d.id, resolved);
    } else {
      busyUntilExitTime = Number.POSITIVE_INFINITY;
      resultsById.set(d.id, {
        dossierId: d.id,
        simStatus: "OPEN_AT_END",
        fillTime: fillBar.time,
        exitTime: null,
        fillPrice: Number(fillPrice.toFixed(2)),
        exitPrice: null,
        mfeR: Number(activeState.mfeR.toFixed(2)),
        maeR: Number(activeState.maeR.toFixed(2)),
        barsHeld: activeState.barsHeld,
        netR: null,
        overlapSkipped: false,
        adverseGap: Number(adverseGap.toFixed(4)),
        fillNetRR: Number(actualNetRR.toFixed(2)),
        crossedDataGap: activeState.crossedDataGap || undefined,
        crossedOutage: activeState.crossedOutage || undefined,
        tp1Price: activeState.tp1Price,
        tp1Hit: activeState.tp1Hit || undefined,
        tp1HitTime: activeState.tp1HitTime ?? undefined,
        note: "Position still open at end of fetched window",
      });
    }
  }

  return signals
    .map((s) => resultsById.get(s.id))
    .filter((r): r is SignalPhysicsAudit => r !== undefined);
}

interface InlinePendingOrder {
  dossier: TradeDossier;
  expiresAt: number;
  eligibleFromMs: number;
  maxAdverseGap: number;
  triggerAtr: number;
}

interface InlineActivePos extends MutableActivePosState {
  adverseGap: number;
  fillNetRR: number;
  triggerAtr: number;
}

/**
 * Pure Start-to-End Candle-by-Candle Causal Range Analyzer.
 * Tracks inline forward fills & exits in the same 1m loop so StrategyEngine's
 * DeskPsychologyTracker receives real-time fill/close notifications (full parity
 * with backtest-runner.ts and validation-splits.ts).
 * Zero network, DB, React, or Node imports.
 */
/**
 * Pure Start-to-End Streaming Causal Range Analyzer.
 * Accepts any single-pass Iterable<Candle> (e.g. better-sqlite3 stmt.iterate()) so the server
 * never holds tens of thousands of raw 1m bars in heap RAM. Byte-for-byte parity with
 * analyzeMergedCandlesStartToEnd().
 */
export function analyzeStreamedCandlesStartToEnd(
  params: StreamedRangeAnalysisParams
): RangeAnalysisResult {
  return runRangeAnalysisCore(params, params.candles1m, params.open1mCursor);
}

export function analyzeMergedCandlesStartToEnd(
  params: RangeAnalysisParams
): RangeAnalysisResult {
  return runRangeAnalysisCore(params, params.candles1m, undefined, params.candles1m);
}

function runRangeAnalysisCore(
  params: Omit<RangeAnalysisParams, "candles1m">,
  candleSource: Iterable<Candle>,
  open1mCursor?: (fromMs: number) => IterableIterator<Candle>,
  bufferedCandlesForCounterfactual?: readonly Candle[]
): RangeAnalysisResult {
  const startedAt = Date.now();
  const profile = MODE_PROFILES[params.mode];
  const baseCosts = params.strategyOverrides?.costPreset
    ? resolveCostModelForPreset(params.instrument, params.strategyOverrides.costPreset)
    : DEFAULT_COSTS[params.instrument];
  const mergedCosts: CostModel = {
    ...baseCosts,
    ...params.costModel,
  };
  const gateCosts: CostModel | null = params.strategyOverrides?.signalGateReferenceCostPreset
    ? resolveCostModelForPreset(
        params.instrument,
        params.strategyOverrides.signalGateReferenceCostPreset
      )
    : null;
  const effectiveMinNetRR = resolveEffectiveMinNetRR(params.mode, params.strategyOverrides);
  const scalpModel = params.strategyOverrides?.scalpModel;
  const isV4 = isV4MultiPlaybookModel(scalpModel);
  const isV41 = isV41Model(scalpModel);
  const isV5 = isV5MicroModel(scalpModel);
  const isHighWr15m =
    params.mode === "SCALP" &&
    (scalpModel === "HIGH_WR_15M_PULLBACK" || scalpModel === "HIGH_WR_15M_DUAL");
  const useTrendCooldown =
    params.mode === "SCALP" &&
    (scalpModel === "TREND_PULLBACK_FVG" || scalpModel === "HYBRID_DUAL_SCALP");
  const postCloseCooldownMs = useTrendCooldown ? 3 * TF_MS["5m"] : 0;
  const resolvedExit = resolveV4ExitConfig(params.strategyOverrides);
  const breakevenAtR = resolvedExit.breakevenAtR;
  const beProtectStopOffsetR = resolvedExit.beProtectStopOffsetR;
  const maxHoldMinutes =
    params.strategyOverrides?.maxHoldMinutes ??
    (isV5 ? params.strategyOverrides?.v5TimeStopMinutes ?? 30 : undefined);

  const candidates: CandidateAuditRecord[] = [];
  const engine = new StrategyEngine({
    instrument: params.instrument,
    mode: params.mode,
    riskPctOverride: params.riskPctOverride,
    regimeConfig: params.regimeConfig,
    costModel: mergedCosts,
    strategyOverrides: params.strategyOverrides,
    onCandidateResolved: (record) => {
      if (record.resolvedAt >= params.analysisStartMs && record.resolvedAt <= params.analysisEndMs) {
        candidates.push(record);
      }
    },
  });

  const collector = new FullWindowChartCollector(params.analysisStartMs, params.analysisEndMs);
  const signals: TradeDossier[] = [];
  const suppressedSignals: TradeDossier[] = [];
  const suppressOverlap = Boolean(params.strategyOverrides?.suppressOverlappingSignals);
  const physicsById = new Map<string, SignalPhysicsAudit>();
  const burstFilter = new BurstVisibilityFilter(params.strategyOverrides);
  const suppressedOrOverlapAudit = new Map<string, { dossier: TradeDossier; triggerAtr: number }>();

  let pendingOrder: InlinePendingOrder | null = null;
  let activePos: InlineActivePos | null = null;
  let lastTradeExitTime: number | null = null;
  const effectivePolicy = params.autoApprovePolicy;
  const waitingManualApprovals: {
    dossier: TradeDossier;
    triggerAtr: number;
    approvalTimeMs: number;
    expiresAt: number;
  }[] = [];

  let approvedSignals = 0;
  let manualApprovedSignals = 0;
  let pendingReviewSignals = 0;
  let autoVetoedSignals = 0;
  let burstSuppressedSignals = 0;
  let overlapSkippedSignals = 0;

  let warmupBarsProcessed = 0;
  let evaluationBarsProcessed = 0;
  let activeRegimeEvaluations = 0;
  let blockedBySession = 0;
  let blockedByAtr = 0;
  let blockedByNews = 0;
  let longSignals = 0;
  let shortSignals = 0;

  let prevEvalBarTime = -1;
  let gapEvents = 0;
  let missingMinutes = 0;
  let largestGapMinutes = 0;

  const iterator = candleSource[Symbol.iterator]();
  try {
    let step: IteratorResult<Candle>;
    while (!(step = iterator.next()).done) {
      const bar = step.value;
      if (bar.time > params.analysisEndMs) {
        continue;
      }
      if (!isBarEligibleForMarket(params.instrument, bar)) {
        continue;
      }

    let justFilledLimitOnThisBar = false;

    // STEP 0: Activate any delayed manual approvals whose approval timestamp has arrived causally
    if (bar.time >= params.analysisStartMs && waitingManualApprovals.length > 0) {
      for (let wi = waitingManualApprovals.length - 1; wi >= 0; wi -= 1) {
        const w = waitingManualApprovals[wi];
        if (bar.time > w.expiresAt) {
          waitingManualApprovals.splice(wi, 1);
          physicsById.set(w.dossier.id, {
            dossierId: w.dossier.id,
            simStatus: "UNFILLED",
            fillTime: null,
            exitTime: null,
            fillPrice: null,
            exitPrice: null,
            mfeR: 0,
            maeR: 0,
            barsHeld: 0,
            netR: null,
            overlapSkipped: false,
            note: "[MANUAL_APPROVAL_EXPIRED] Approval arrived after signal expiry window",
          });
          continue;
        }
        if (bar.time >= w.approvalTimeMs) {
          waitingManualApprovals.splice(wi, 1);
          const blockedByActive = Boolean(activePos || pendingOrder);
          const blockedByCooldown =
            !blockedByActive &&
            lastTradeExitTime !== null &&
            postCloseCooldownMs > 0 &&
            bar.time - lastTradeExitTime < postCloseCooldownMs;
          if (!blockedByActive && !blockedByCooldown) {
            w.dossier.deskStatus = "APPROVED";
            w.dossier.decision = "APPROVED";
            w.dossier.decidedAt = w.approvalTimeMs;
            manualApprovedSignals += 1;
            approvedSignals += 1;
            pendingOrder = {
              dossier: w.dossier,
              expiresAt: w.expiresAt,
              eligibleFromMs: w.approvalTimeMs,
              maxAdverseGap: 0.35 * w.triggerAtr,
              triggerAtr: w.triggerAtr,
            };
          } else {
            overlapSkippedSignals += 1;
            w.dossier.deskStatus = "OVERLAP_INFO";
            w.dossier.visibleOnChart = false;
            w.dossier.alertSuppressed = true;
            w.dossier.visibilityReason = "OVERLAP_INFO";
            suppressedOrOverlapAudit.set(w.dossier.id, { dossier: w.dossier, triggerAtr: w.triggerAtr });
            physicsById.set(w.dossier.id, {
              dossierId: w.dossier.id,
              simStatus: "SKIPPED_WHILE_BUSY",
              fillTime: null,
              exitTime: null,
              fillPrice: null,
              exitPrice: null,
              mfeR: 0,
              maeR: 0,
              barsHeld: 0,
              netR: null,
              overlapSkipped: true,
              skipReason: "SKIPPED_WHILE_BUSY",
              note: blockedByCooldown
                ? "Manual approval skipped: within post-close cooldown"
                : "Manual approval skipped: earlier approved position still active",
            });
          }
        }
      }
    }

    // STEP 1: Inline pending order fill on bar open / limit touch (after analysisStartMs)
    if (
      bar.time >= params.analysisStartMs &&
      pendingOrder &&
      !activePos &&
      bar.time >= pendingOrder.eligibleFromMs
    ) {
      const forcedFlatPending = checkForcedFlatExit(
        params.instrument,
        bar.time,
        params.strategyOverrides
      );
      if (bar.time > pendingOrder.expiresAt || forcedFlatPending !== null) {
        const d = pendingOrder.dossier;
        physicsById.set(d.id, {
          dossierId: d.id,
          simStatus: "UNFILLED",
          fillTime: null,
          exitTime: null,
          fillPrice: null,
          exitPrice: null,
          mfeR: 0,
          maeR: 0,
          barsHeld: 0,
          netR: null,
          overlapSkipped: false,
          note: forcedFlatPending
            ? `Cancelled before fill at ${forcedFlatPending} window`
            : (d.entryType ?? "MARKET") === "LIMIT"
              ? "Limit order expired before limit price was touched"
              : "No eligible post-close open fill before expiry/range end",
        });
        pendingOrder = null;
      } else {
        const d = pendingOrder.dossier;
        const isLimit = (d.entryType ?? "MARKET") === "LIMIT";

        if (isLimit) {
          const touchedLimit =
            d.direction === "LONG" ? bar.low <= d.intendedEntry : bar.high >= d.intendedEntry;
          const gappedPastStopOnOpen =
            d.direction === "LONG" ? bar.open <= d.stopLoss : bar.open >= d.stopLoss;
          const missedRunaway =
            d.direction === "LONG"
              ? bar.open >= d.takeProfit || (!touchedLimit && bar.high >= d.takeProfit)
              : bar.open <= d.takeProfit || (!touchedLimit && bar.low <= d.takeProfit);

          if (gappedPastStopOnOpen || missedRunaway) {
            physicsById.set(d.id, {
              dossierId: d.id,
              simStatus: "UNFILLED",
              fillTime: null,
              exitTime: null,
              fillPrice: null,
              exitPrice: null,
              mfeR: 0,
              maeR: 0,
              barsHeld: 0,
              netR: null,
              overlapSkipped: false,
              note: gappedPastStopOnOpen
                ? "Cancelled: open gapped past Stop Loss before limit fill"
                : "Cancelled: runaway hit Take Profit before touching limit",
            });
            pendingOrder = null;
          } else if (touchedLimit) {
            const limitAnchor = d.intendedEntry;
            const fillCosts = estimateRoundTripCost(
              params.instrument,
              limitAnchor,
              mergedCosts,
              undefined,
              "LIMIT"
            );
            const entryEmbedded = fillCosts.entryEmbeddedCost;
            const remainingCost = fillCosts.remainingExitCost;
            const fillPrice =
              d.direction === "LONG" ? limitAnchor + entryEmbedded : limitAnchor - entryEmbedded;
            const rawRisk =
              d.direction === "LONG" ? fillPrice - d.stopLoss : d.stopLoss - fillPrice;
            const rawReward =
              d.direction === "LONG" ? d.takeProfit - fillPrice : fillPrice - d.takeProfit;
            const plannedRisk = rawRisk + remainingCost;
            const plannedReward = rawReward - remainingCost;
            const actualNetRR = plannedRisk > 0 ? plannedReward / plannedRisk : 0;
            let gateNetRR = actualNetRR;
            if (gateCosts) {
              const gfc = estimateRoundTripCost(
                params.instrument,
                limitAnchor,
                gateCosts,
                undefined,
                "LIMIT"
              );
              const gFill =
                d.direction === "LONG"
                  ? limitAnchor + gfc.entryEmbeddedCost
                  : limitAnchor - gfc.entryEmbeddedCost;
              const gRawRisk = d.direction === "LONG" ? gFill - d.stopLoss : d.stopLoss - gFill;
              const gRawReward =
                d.direction === "LONG" ? d.takeProfit - gFill : gFill - d.takeProfit;
              const gRisk = gRawRisk + gfc.remainingExitCost;
              const gReward = gRawReward - gfc.remainingExitCost;
              gateNetRR = gRisk > 0 ? gReward / gRisk : 0;
            }

            if (plannedRisk <= 0 || gateNetRR < effectiveMinNetRR) {
              physicsById.set(d.id, {
                dossierId: d.id,
                simStatus: "UNFILLED",
                fillTime: null,
                exitTime: null,
                fillPrice: null,
                exitPrice: null,
                mfeR: 0,
                maeR: 0,
                barsHeld: 0,
                netR: null,
                overlapSkipped: false,
                note: `Fill-time Net R:R ${actualNetRR.toFixed(2)} < min ${effectiveMinNetRR.toFixed(2)}`,
              });
              pendingOrder = null;
            } else {
              justFilledLimitOnThisBar = true;
              activePos = {
                dossier: d,
                fillTime: bar.time,
                entryPrice: fillPrice,
                stopLoss: d.stopLoss,
                takeProfit: d.takeProfit,
                remainingCostPerUnit: remainingCost,
                plannedRiskPerUnit: plannedRisk,
                adverseGap: 0,
                fillNetRR: actualNetRR,
                triggerAtr: pendingOrder.triggerAtr,
                mfeR: 0,
                maeR: 0,
                barsHeld: 0,
                lastSeenBarTime: bar.time,
                tp1Price: d.tp1Price,
                tp1Fraction: d.tp1Fraction,
                runnerBeOffsetR: d.runnerBeOffsetR,
                beProtectStopOffsetR,
              };
              engine.notifyTradeOpened(bar.time, d.phase3Decision?.opportunityId);
              pendingOrder = null;
            }
          }
        } else {
          const fillCosts = estimateRoundTripCost(
            params.instrument,
            bar.open,
            mergedCosts,
            undefined,
            "MARKET"
          );
          const entryEmbedded = fillCosts.entryEmbeddedCost;
          const remainingCost = fillCosts.remainingExitCost;
          const fillPrice =
            d.direction === "LONG" ? bar.open + entryEmbedded : bar.open - entryEmbedded;

          const adverseGap =
            d.direction === "LONG" ? bar.open - d.intendedEntry : d.intendedEntry - bar.open;
          const gappedPastStop =
            d.direction === "LONG" ? fillPrice <= d.stopLoss : fillPrice >= d.stopLoss;
          const gappedPastTarget =
            d.direction === "LONG" ? fillPrice >= d.takeProfit : fillPrice <= d.takeProfit;

          const rawRisk =
            d.direction === "LONG" ? fillPrice - d.stopLoss : d.stopLoss - fillPrice;
          const rawReward =
            d.direction === "LONG" ? d.takeProfit - fillPrice : fillPrice - d.takeProfit;
          const plannedRisk = rawRisk + remainingCost;
          const plannedReward = rawReward - remainingCost;
          const actualNetRR = plannedRisk > 0 ? plannedReward / plannedRisk : 0;
          let gateNetRR = actualNetRR;
          if (gateCosts) {
            const gfc = estimateRoundTripCost(
              params.instrument,
              bar.open,
              gateCosts,
              undefined,
              "MARKET"
            );
            const gFill =
              d.direction === "LONG"
                ? bar.open + gfc.entryEmbeddedCost
                : bar.open - gfc.entryEmbeddedCost;
            const gRawRisk = d.direction === "LONG" ? gFill - d.stopLoss : d.stopLoss - gFill;
            const gRawReward =
              d.direction === "LONG" ? d.takeProfit - gFill : gFill - d.takeProfit;
            const gRisk = gRawRisk + gfc.remainingExitCost;
            const gReward = gRawReward - gfc.remainingExitCost;
            gateNetRR = gRisk > 0 ? gReward / gRisk : 0;
          }

          if (
            gappedPastStop ||
            gappedPastTarget ||
            adverseGap > pendingOrder.maxAdverseGap ||
            plannedRisk <= 0 ||
            gateNetRR < effectiveMinNetRR
          ) {
            const cancelReason =
              gappedPastStop || gappedPastTarget
                ? "Open gapped past Stop Loss or Take Profit"
                : adverseGap > pendingOrder.maxAdverseGap
                  ? `Adverse open gap ${adverseGap.toFixed(2)} > max ${pendingOrder.maxAdverseGap.toFixed(2)} (0.35x trigger ATR)`
                  : gateNetRR < effectiveMinNetRR
                    ? `Fill-time Net R:R ${gateNetRR.toFixed(2)} < min ${effectiveMinNetRR.toFixed(2)}`
                    : "Order skipped at open revalidation";
            physicsById.set(d.id, {
              dossierId: d.id,
              simStatus: "UNFILLED",
              fillTime: bar.time,
              exitTime: null,
              fillPrice: Number(fillPrice.toFixed(2)),
              exitPrice: null,
              mfeR: 0,
              maeR: 0,
              barsHeld: 0,
              netR: null,
              overlapSkipped: false,
              adverseGap: Number(adverseGap.toFixed(4)),
              fillNetRR: Number(actualNetRR.toFixed(2)),
              note: cancelReason,
            });
            pendingOrder = null;
          } else {
            activePos = {
              dossier: d,
              fillTime: bar.time,
              entryPrice: fillPrice,
              stopLoss: d.stopLoss,
              takeProfit: d.takeProfit,
              remainingCostPerUnit: remainingCost,
              plannedRiskPerUnit: plannedRisk,
              adverseGap,
              fillNetRR: actualNetRR,
              triggerAtr: pendingOrder.triggerAtr,
              mfeR: 0,
              maeR: 0,
              barsHeld: 0,
              lastSeenBarTime: bar.time,
              tp1Price: d.tp1Price,
              tp1Fraction: d.tp1Fraction,
              runnerBeOffsetR: d.runnerBeOffsetR,
              beProtectStopOffsetR,
            };
            engine.notifyTradeOpened(bar.time, d.phase3Decision?.opportunityId);
            pendingOrder = null;
          }
        }
      }
    }

    // STEP 2: Inline active position evaluation via shared conservative physics
    if (bar.time >= params.analysisStartMs && activePos) {
      const stepRes = evaluateActiveBarPhysics({
        instrument: params.instrument,
        pos: activePos,
        bar,
        justFilledLimitOnThisBar,
        tickSize: mergedCosts.tickSize,
        breakevenAtR,
        maxHoldMinutes,
        strategyOverrides: params.strategyOverrides,
      });

      if (stepRes.closed && stepRes.exitPrice !== undefined && stepRes.netR !== undefined) {
        const simStatus: SignalPhysicsAudit["simStatus"] =
          stepRes.outcome === "WIN"
            ? "WIN"
            : stepRes.outcome === "BREAKEVEN"
              ? "BREAKEVEN"
              : "LOSS";

        physicsById.set(activePos.dossier.id, {
          dossierId: activePos.dossier.id,
          simStatus,
          exitReason: stepRes.exitReason,
          fillTime: activePos.fillTime,
          exitTime: bar.time,
          fillPrice: Number(activePos.entryPrice.toFixed(2)),
          exitPrice: Number(stepRes.exitPrice.toFixed(2)),
          mfeR: Number(activePos.mfeR.toFixed(2)),
          maeR: Number(activePos.maeR.toFixed(2)),
          barsHeld: activePos.barsHeld,
          netR: Number(stepRes.netR.toFixed(2)),
          overlapSkipped: false,
          adverseGap: Number(activePos.adverseGap.toFixed(4)),
          fillNetRR: Number(activePos.fillNetRR.toFixed(2)),
          gappedThroughStop: stepRes.gappedThroughStop || undefined,
          crossedDataGap: activePos.crossedDataGap || undefined,
          crossedOutage: activePos.crossedOutage || undefined,
          tp1Price: activePos.tp1Price,
          tp1Hit: activePos.tp1Hit || undefined,
          tp1HitTime: activePos.tp1HitTime ?? undefined,
          note: stepRes.note ?? "",
        });

        const closeOutcome = stepRes.outcome ?? "LOSS";
        engine.notifyTradeClosed(bar.time, closeOutcome, stepRes.netR, {
          magnetPrice: activePos.dossier.magnetPrice,
          magnetKind: activePos.dossier.magnetSwept,
          direction: activePos.dossier.direction,
          atr: activePos.triggerAtr,
          entryTimeMs: activePos.fillTime,
          opportunityId: activePos.dossier.phase3Decision?.opportunityId,
        });
        burstFilter.recordClosedOutcome({
          exitTimeMs: bar.time,
          outcome: closeOutcome,
          direction: activePos.dossier.direction,
          magnetKind: activePos.dossier.magnetSwept,
          magnetPrice: activePos.dossier.magnetPrice,
          entryPrice: activePos.dossier.intendedEntry,
          atr: activePos.triggerAtr,
        });
        lastTradeExitTime = bar.time;
        activePos = null;
      }
    }

    const closed = collector.ingest(bar);
    const dossier = engine.onClosed1mCandle(bar, params.liveSpread);

    if (bar.time < params.analysisStartMs) {
      warmupBarsProcessed += 1;
      continue;
    }

    evaluationBarsProcessed += 1;

    if (prevEvalBarTime > 0 && bar.time > prevEvalBarTime) {
      const missing = countMissingEligibleMinutesBetween(
        params.instrument,
        prevEvalBarTime,
        bar.time
      );
      if (missing > 0) {
        gapEvents += 1;
        missingMinutes += missing;
        if (missing > largestGapMinutes) largestGapMinutes = missing;
      }
    }
    prevEvalBarTime = bar.time;

    const regimeEvalTrigger = isHighWr15m
      ? Boolean(closed["1h"] || closed["15m"])
      : isV5
        ? Boolean(closed["15m"] || closed["5m"])
        : Boolean(closed[profile.setupTf] || closed[profile.triggerTf]);
    if (regimeEvalTrigger) {
      const regime = engine.getSnapshot().regime;
      if (regime.allowed) {
        activeRegimeEvaluations += 1;
      } else if (regime.inNewsBlackout) {
        blockedByNews += 1;
      } else if (
        regime.reason.startsWith("XAU_WEEKEND") ||
        regime.reason.startsWith("XAU_OUTSIDE") ||
        regime.reason.startsWith("BTC_LOW") ||
        regime.reason.startsWith("OUTSIDE_") ||
        regime.reason.startsWith("WEEKEND_") ||
        regime.reason.startsWith("FRIDAY_") ||
        regime.reason.startsWith("EXCLUDED_")
      ) {
        blockedBySession += 1;
      } else if (
        regime.reason.startsWith("DEAD_CHOP") ||
        regime.reason.startsWith("EXTREME_PANIC") ||
        regime.reason.startsWith("WARMING_UP") ||
        regime.reason.startsWith("ATR_") ||
        regime.reason.startsWith("BTC_WEEKEND") ||
        regime.reason.startsWith("NY_13H") ||
        regime.reason.startsWith("UNTRADEABLE_NOISE") ||
        regime.reason.startsWith("TRANSITION_CHOP") ||
        regime.reason.startsWith("REGIME_INCOMPLETE")
      ) {
        blockedByAtr += 1;
      }
    }

    if (dossier && dossier.triggerCandleTime >= params.analysisStartMs) {
      const effectiveTriggerTf =
        isHighWr15m || isV4 || isV41 || isV5
          ? dossier.triggerTimeframe
          : profile.triggerTf;
      const triggerAtr = getLatestAtr(engine.getCandles(effectiveTriggerTf), 14) ?? 1;
      const decisionTimeMs = dossier.triggerCandleTime + TF_MS[dossier.triggerTimeframe];
      const isLimit = (dossier.entryType ?? "MARKET") === "LIMIT";
      const expiryMinutes = isLimit
        ? dossier.limitExpiryMinutes ?? profile.entryExpiryMinutes
        : profile.entryExpiryMinutes;
      const expiresAt = bar.time + expiryMinutes * 60_000;

      // When suppressOverlappingSignals is ON, route signals blocked by an active position/pending order
      // or active daily risk/fill-cap lock into suppressedSignals instead of actionable signals.
      if (suppressOverlap) {
        const mutexActive = Boolean(activePos || pendingOrder);
        const cooldownActive = !mutexActive && lastTradeExitTime !== null &&
          postCloseCooldownMs > 0 && bar.time - lastTradeExitTime < postCloseCooldownMs;
        const snapMental = engine.getSnapshot().psychology?.mentalState;
        const snapTradesToday = engine.getSnapshot().psychology?.tradesToday ?? 0;
        const maxDaily = params.strategyOverrides?.maxDailyTrades ?? 4;
        const riskLocked = cooldownActive ||
          snapMental === "DAILY_DD_LOCKED" ||
          snapMental === "TILT_LOCKED" ||
          snapMental === "FRIDAY_CUTOFF" ||
          snapMental === "PROFIT_PROTECTED" ||
          snapMental === "POST_LOSS_COOLDOWN" ||
          snapMental === "POST_WIN_COOLDOWN" ||
          snapTradesToday >= maxDaily;

        if (mutexActive || riskLocked) {
          const reason = mutexActive ? "SUPPRESSED_OPEN_POSITION" : "SUPPRESSED_RISK_LOCK";
          overlapSkippedSignals += 1;
          dossier.deskStatus = "OVERLAP_INFO";
          dossier.decision = "PENDING";
          dossier.visibleOnChart = false;
          dossier.alertSuppressed = true;
          dossier.visibilityReason = reason;
          suppressedSignals.push(dossier);
          suppressedOrOverlapAudit.set(dossier.id, { dossier, triggerAtr });
          physicsById.set(dossier.id, {
            dossierId: dossier.id,
            simStatus: "SKIPPED_WHILE_BUSY",
            fillTime: null,
            exitTime: null,
            fillPrice: null,
            exitPrice: null,
            mfeR: 0,
            maeR: 0,
            barsHeld: 0,
            netR: null,
            overlapSkipped: true,
            skipReason: "SKIPPED_WHILE_BUSY",
            note: mutexActive
              ? "[SUPPRESSED_OPEN_POSITION] Position or pending order already active"
              : `[SUPPRESSED_RISK_LOCK] Active lock (${cooldownActive ? "COOLDOWN" : snapMental ?? "DAILY_CAP"}, tradesToday=${snapTradesToday})`,
          });
          continue;
        }
      }

      signals.push(dossier);
      if (dossier.direction === "LONG") longSignals += 1;
      else shortSignals += 1;

      // Causal policy admission gate (prevents unapproved PENDING/VETO signals from contaminating state)
      if (effectivePolicy) {
        const manualApprovalTs = params.manualApprovals?.[dossier.id];
        if (dossier.deskRecommendation === "AUTO_VETO") {
          autoVetoedSignals += 1;
          dossier.deskStatus = "VETOED";
          dossier.decision = "VETOED";
          dossier.decidedAt = decisionTimeMs;
          suppressedOrOverlapAudit.set(dossier.id, { dossier, triggerAtr });
          physicsById.set(dossier.id, {
            dossierId: dossier.id,
            simStatus: "UNFILLED",
            fillTime: null,
            exitTime: null,
            fillPrice: null,
            exitPrice: null,
            mfeR: 0,
            maeR: 0,
            barsHeld: 0,
            netR: null,
            overlapSkipped: false,
            note: `[POLICY_VETO:${effectivePolicy}] Auto-vetoed at decision time (isolated counterfactual only)`,
          });
          continue;
        }

        const baselineAdmitted = isDossierAdmittedByPolicy(dossier, effectivePolicy);
        const autoAdmitted = params.researchAdmission
          ? params.researchAdmission(dossier, decisionTimeMs, baselineAdmitted)
          : baselineAdmitted;
        if (!autoAdmitted) {
          if (manualApprovalTs !== undefined && Number.isFinite(manualApprovalTs)) {
            const causalApprovalMs = Math.max(decisionTimeMs, manualApprovalTs);
            waitingManualApprovals.push({
              dossier,
              triggerAtr,
              approvalTimeMs: causalApprovalMs,
              expiresAt,
            });
            dossier.deskStatus = "PENDING";
            dossier.decision = "PENDING";
            continue;
          }
          pendingReviewSignals += 1;
          dossier.deskStatus = "PENDING";
          dossier.decision = "PENDING";
          if (suppressOverlap) {
            // Also keep unapproved pending spam out of actionable feed when flag is ON
            dossier.visibleOnChart = false;
            dossier.alertSuppressed = true;
            dossier.visibilityReason = "PENDING_HUMAN_REVIEW";
            const idxPop = signals.indexOf(dossier);
            if (idxPop >= 0) signals.splice(idxPop, 1);
            if (dossier.direction === "LONG") longSignals = Math.max(0, longSignals - 1);
            else shortSignals = Math.max(0, shortSignals - 1);
            suppressedSignals.push(dossier);
          }
          suppressedOrOverlapAudit.set(dossier.id, { dossier, triggerAtr });
          physicsById.set(dossier.id, {
            dossierId: dossier.id,
            simStatus: "UNFILLED",
            fillTime: null,
            exitTime: null,
            fillPrice: null,
            exitPrice: null,
            mfeR: 0,
            maeR: 0,
            barsHeld: 0,
            netR: null,
            overlapSkipped: false,
            note: `[POLICY_PENDING:${effectivePolicy}] Awaiting manual approval (isolated counterfactual; zero state impact)`,
          });
          continue;
        }

        // Admitted causally by policy at signal close
        dossier.deskStatus = "APPROVED";
        dossier.decision = "APPROVED";
        dossier.decidedAt = decisionTimeMs;
        approvedSignals += 1;
      } else {
        approvedSignals += 1;
      }

      const blockedByActive = Boolean(activePos || pendingOrder);
      const blockedByCooldown =
        !blockedByActive &&
        lastTradeExitTime !== null &&
        postCloseCooldownMs > 0 &&
        bar.time - lastTradeExitTime < postCloseCooldownMs;

      if (!blockedByActive && !blockedByCooldown) {
        const burstDec = burstFilter.evaluate(dossier, triggerAtr);
        if (params.strategyOverrides?.burstFilterEnabled) {
          dossier.visibleOnChart = burstDec.visibleOnChart;
          dossier.alertSuppressed = burstDec.alertSuppressed;
          dossier.visibilityReason = burstDec.visibilityReason;
        }
        if (burstDec.alertSuppressed) {
          burstSuppressedSignals += 1;
          suppressedOrOverlapAudit.set(dossier.id, { dossier, triggerAtr });
          physicsById.set(dossier.id, {
            dossierId: dossier.id,
            simStatus: "UNFILLED",
            fillTime: null,
            exitTime: null,
            fillPrice: null,
            exitPrice: null,
            mfeR: 0,
            maeR: 0,
            barsHeld: 0,
            netR: null,
            overlapSkipped: false,
            note: `[SUPPRESSED:${burstDec.visibilityReason}] ${burstDec.detail}`,
          });
        } else {
          pendingOrder = {
            dossier,
            expiresAt,
            eligibleFromMs: bar.time + 1,
            maxAdverseGap: 0.35 * triggerAtr,
            triggerAtr,
          };
        }
      } else {
        overlapSkippedSignals += 1;
        dossier.deskStatus = "OVERLAP_INFO";
        dossier.visibleOnChart = false;
        dossier.alertSuppressed = true;
        dossier.visibilityReason = "OVERLAP_INFO";
        suppressedOrOverlapAudit.set(dossier.id, { dossier, triggerAtr });
        physicsById.set(dossier.id, {
          dossierId: dossier.id,
          simStatus: "SKIPPED_WHILE_BUSY",
          fillTime: null,
          exitTime: null,
          fillPrice: null,
          exitPrice: null,
          mfeR: 0,
          maeR: 0,
          barsHeld: 0,
          netR: null,
          overlapSkipped: true,
          skipReason: "SKIPPED_WHILE_BUSY",
          note: blockedByCooldown
            ? `Skipped: within ${Math.round(postCloseCooldownMs / 60_000)}m post-close cooldown after prior trade exit`
            : "Skipped: earlier position still active when signal confirmed",
        });
      }
    }
    }
  } finally {
    if (typeof iterator.return === "function") {
      try {
        iterator.return();
      } catch {
        // Ignore cursor close errors
      }
    }
  }

  // Finalize any unfilled pending order or still-open active position cleanly at analysisEndMs
  if (pendingOrder) {
    const d = pendingOrder.dossier;
    physicsById.set(d.id, {
      dossierId: d.id,
      simStatus: "UNFILLED",
      fillTime: null,
      exitTime: null,
      fillPrice: null,
      exitPrice: null,
      mfeR: 0,
      maeR: 0,
      barsHeld: 0,
      netR: null,
      overlapSkipped: false,
      note:
        (d.entryType ?? "MARKET") === "LIMIT"
          ? "Limit order expired before limit price was touched"
          : "No eligible post-close open fill before expiry/range end",
    });
    pendingOrder = null;
  }

  if (activePos) {
    physicsById.set(activePos.dossier.id, {
      dossierId: activePos.dossier.id,
      simStatus: "OPEN_AT_END",
      fillTime: activePos.fillTime,
      exitTime: null,
      fillPrice: Number(activePos.entryPrice.toFixed(2)),
      exitPrice: null,
      mfeR: Number(activePos.mfeR.toFixed(2)),
      maeR: Number(activePos.maeR.toFixed(2)),
      barsHeld: activePos.barsHeld,
      netR: null,
      overlapSkipped: false,
      adverseGap: Number(activePos.adverseGap.toFixed(4)),
      fillNetRR: Number(activePos.fillNetRR.toFixed(2)),
      note: "Position still open at end of fetched window",
    });
  }

  const eligibleMinutes = countEligibleMarketMinutes(
    params.instrument,
    params.analysisStartMs,
    params.analysisEndMs
  );
  const chartCandlesByTf = collector.getSeries();
  const dataQuality: DataQualityAudit = {
    evalBars1m: evaluationBarsProcessed,
    eligibleMinutes,
    gapEvents,
    missingMinutes,
    largestGapMinutes,
    gapped5m: chartCandlesByTf["5m"].filter((c) => c.hasGap).length,
    gapped15m: chartCandlesByTf["15m"].filter((c) => c.hasGap).length,
    gapped1h: chartCandlesByTf["1h"].filter((c) => c.hasGap).length,
    gapped4h: chartCandlesByTf["4h"].filter((c) => c.hasGap).length,
  };

  // Attach standalone counterfactual outcomes for suppressed/overlap signals (Filter Precision Audit)
  for (const [id, item] of suppressedOrOverlapAudit.entries()) {
    const existing = physicsById.get(id);
    if (!existing) continue;
    if (bufferedCandlesForCounterfactual) {
      existing.standaloneOutcome = simulateSingleSignalOutcome({
        dossier: item.dossier,
        candles1m: bufferedCandlesForCounterfactual,
        analysisEndMs: params.analysisEndMs,
        costs: mergedCosts,
        triggerAtr: item.triggerAtr,
        minNetRR: effectiveMinNetRR,
        breakevenAtR,
        maxHoldMinutes,
        strategyOverrides: params.strategyOverrides,
      });
    } else if (open1mCursor) {
      const confirmCloseTime =
        item.dossier.triggerCandleTime + TF_MS[item.dossier.triggerTimeframe];
      const cursor = open1mCursor(confirmCloseTime);
      const localSlice: Candle[] = [];
      try {
        for (const cb of cursor) {
          if (cb.time > params.analysisEndMs) break;
          localSlice.push(cb);
          if (localSlice.length > 4_320) break; // cap counterfactual slice at 3 trading days
        }
      } finally {
        if (typeof cursor.return === "function") {
          try {
            cursor.return();
          } catch {
            // Ignore cursor close errors
          }
        }
      }
      existing.standaloneOutcome = simulateSingleSignalOutcome({
        dossier: item.dossier,
        candles1m: localSlice,
        analysisEndMs: params.analysisEndMs,
        costs: mergedCosts,
        triggerAtr: item.triggerAtr,
        minNetRR: effectiveMinNetRR,
        breakevenAtR,
        maxHoldMinutes,
        strategyOverrides: params.strategyOverrides,
      });
    }
  }

  // Finalize any waiting manual approvals still pending at range end
  for (const w of waitingManualApprovals) {
    pendingReviewSignals += 1;
    w.dossier.deskStatus = "PENDING";
    w.dossier.decision = "PENDING";
    physicsById.set(w.dossier.id, {
      dossierId: w.dossier.id,
      simStatus: "UNFILLED",
      fillTime: null,
      exitTime: null,
      fillPrice: null,
      exitPrice: null,
      mfeR: 0,
      maeR: 0,
      barsHeld: 0,
      netR: null,
      overlapSkipped: false,
      note: "[MANUAL_APPROVAL_AFTER_END] Approval timestamp fell after analysisEndMs",
    });
  }

  const signalPhysics = signals
    .map((s) => physicsById.get(s.id))
    .filter((r): r is SignalPhysicsAudit => r !== undefined);

  const closedTradesCount = signalPhysics.filter(
    (p) => p.simStatus === "WIN" || p.simStatus === "LOSS" || p.simStatus === "BREAKEVEN"
  ).length;
  const openAtEndTradesCount = signalPhysics.filter((p) => p.simStatus === "OPEN_AT_END").length;
  const filledTradesCount = closedTradesCount + openAtEndTradesCount;
  const unfilledSignalsCount = signalPhysics.filter(
    (p) => p.simStatus === "UNFILLED" && !p.overlapSkipped
  ).length;

  return {
    snapshot: engine.getSnapshot(),
    signals,
    ...(suppressOverlap ? { suppressedSignals } : {}),
    candidates,
    signalPhysics,
    dataQuality,
    chartCandlesByTf,
    analysisStats: {
      warmupBarsProcessed,
      evaluationBarsProcessed,
      totalBarsProcessed: warmupBarsProcessed + evaluationBarsProcessed,
      activeRegimeEvaluations,
      blockedBySession,
      blockedByAtr,
      blockedByNews,
      ...(params.strategyOverrides?.newsCalendarCoverage
        ? { newsCalendarCoverage: params.strategyOverrides.newsCalendarCoverage }
        : params.strategyOverrides?.enableMacroNewsBlackout
          ? {
              newsCalendarCoverage: assessMacroCalendarCoverage(
                params.analysisStartMs,
                params.analysisEndMs
              ),
            }
          : {}),
      signalsFound: signals.length,
      longSignals,
      shortSignals,
      analysisDurationMs: Date.now() - startedAt,
      pipelineCounts: {
        detectedCandidates: candidates.length,
        emittedSignals: signals.length,
        approvedSignals,
        manualApprovedSignals,
        pendingReviewSignals,
        autoVetoedSignals,
        burstSuppressedSignals,
        overlapSkippedSignals,
        unfilledSignals: unfilledSignalsCount,
        filledTrades: filledTradesCount,
        closedTrades: closedTradesCount,
        openAtEndTrades: openAtEndTradesCount,
      },
    },
  };
}
