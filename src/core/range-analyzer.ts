import { StrategyEngine } from "./engine";
import { getLatestAtr, roundToTick } from "./indicators";
import { isXauMarketClosedUtc, type RegimeGateConfig } from "./regime-gate";
import { resolveEffectiveMinNetRR } from "./scalp-v2";
import { estimateRoundTripCost } from "./sweep-trigger";
import { isV4MultiPlaybookModel } from "./v4-playbook-engine";
import {
  DEFAULT_COSTS,
  MODE_PROFILES,
  TF_MS,
  type Candle,
  type CandidateAuditRecord,
  type CostModel,
  type DataQualityAudit,
  type EngineSnapshot,
  type ExitReason,
  type Instrument,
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

export interface RangeAnalysisStats {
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
}

export interface RangeAnalysisResult {
  snapshot: EngineSnapshot;
  signals: TradeDossier[];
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

    let activeStop = d.stopLoss;
    let breakevenMoved = false;
    let mfeR = 0;
    let maeR = 0;
    let barsHeld = 0;
    let resolved: SignalPhysicsAudit | null = null;

    for (let i = fillIdx; i < candles1m.length; i++) {
      const bar = candles1m[i];
      if (bar.time > analysisEndMs) break;
      barsHeld += 1;
      const onLimitFillBar = isLimit && i === fillIdx;

      const favMove =
        d.direction === "LONG" ? bar.high - fillPrice : fillPrice - bar.low;
      const advMove =
        d.direction === "LONG" ? fillPrice - bar.low : bar.high - fillPrice;
      const curMfe = onLimitFillBar ? 0 : Math.max(0, favMove / plannedRisk);
      const curMae = Math.max(0, advMove / plannedRisk);
      if (curMfe > mfeR) mfeR = curMfe;
      if (curMae > maeR) maeR = curMae;

      const hitSl = d.direction === "LONG" ? bar.low <= activeStop : bar.high >= activeStop;
      const hitTp = onLimitFillBar
        ? false
        : d.direction === "LONG"
        ? bar.high >= d.takeProfit
        : bar.low <= d.takeProfit;

      if (hitSl || hitTp) {
        let exitPrice = hitSl ? activeStop : d.takeProfit;
        let gapped = false;
        if (hitSl) {
          if (d.direction === "LONG" && bar.open < activeStop) {
            exitPrice = bar.open;
            gapped = true;
          } else if (d.direction === "SHORT" && bar.open > activeStop) {
            exitPrice = bar.open;
            gapped = true;
          }
        }
        const grossMove =
          d.direction === "LONG" ? exitPrice - fillPrice : fillPrice - exitPrice;
        const netR = (grossMove - remainingCost) / plannedRisk;
        const simStatus: SignalPhysicsAudit["simStatus"] = hitTp
          ? "WIN"
          : breakevenMoved
          ? netR >= 0.05
            ? "WIN"
            : netR <= -0.05
            ? "LOSS"
            : "BREAKEVEN"
          : "LOSS";
        const exitReason: ExitReason = hitTp
          ? "TP"
          : breakevenMoved
          ? "BREAKEVEN_STOP"
          : "SL";

        resolved = {
          dossierId: d.id,
          simStatus,
          exitReason,
          fillTime: fillBar.time,
          exitTime: bar.time,
          fillPrice: Number(fillPrice.toFixed(2)),
          exitPrice: Number(exitPrice.toFixed(2)),
          mfeR: Number(mfeR.toFixed(2)),
          maeR: Number(maeR.toFixed(2)),
          barsHeld,
          netR: Number(netR.toFixed(2)),
          overlapSkipped: false,
          adverseGap: Number(adverseGap.toFixed(4)),
          fillNetRR: Number(actualNetRR.toFixed(2)),
          gappedThroughStop: gapped || undefined,
          note: gapped
            ? "Gapped through stop — filled at adverse open"
            : exitReason === "BREAKEVEN_STOP"
            ? "Protected breakeven stop triggered"
            : exitReason === "SL"
            ? "Stop hit before target"
            : "Target hit",
        };
        busyUntilExitTime = bar.time;
        break;
      }

      if (
        maxHoldMinutes !== undefined &&
        bar.time - fillBar.time >= maxHoldMinutes * 60_000
      ) {
        const exitPrice = bar.close;
        const grossMove =
          d.direction === "LONG" ? exitPrice - fillPrice : fillPrice - exitPrice;
        const netR = (grossMove - remainingCost) / plannedRisk;
        const simStatus: SignalPhysicsAudit["simStatus"] =
          netR >= 0.05 ? "WIN" : netR <= -0.05 ? "LOSS" : "BREAKEVEN";
        const exitReason: ExitReason =
          simStatus === "WIN"
            ? "TIME_STOP_WIN"
            : simStatus === "LOSS"
            ? "TIME_STOP_LOSS"
            : "TIME_STOP_BE";

        resolved = {
          dossierId: d.id,
          simStatus,
          exitReason,
          fillTime: fillBar.time,
          exitTime: bar.time,
          fillPrice: Number(fillPrice.toFixed(2)),
          exitPrice: Number(exitPrice.toFixed(2)),
          mfeR: Number(mfeR.toFixed(2)),
          maeR: Number(maeR.toFixed(2)),
          barsHeld,
          netR: Number(netR.toFixed(2)),
          overlapSkipped: false,
          adverseGap: Number(adverseGap.toFixed(4)),
          fillNetRR: Number(actualNetRR.toFixed(2)),
          note: `Max-hold time stop (${maxHoldMinutes}m) closed @ ${exitPrice.toFixed(2)}`,
        };
        busyUntilExitTime = bar.time;
        break;
      }

      if (breakevenAtR !== undefined && !breakevenMoved && !onLimitFillBar) {
        if (favMove / plannedRisk >= breakevenAtR) {
          const beStop = roundToTick(
            d.direction === "LONG" ? fillPrice + remainingCost : fillPrice - remainingCost,
            costs.tickSize
          );
          if (
            (d.direction === "LONG" && beStop > activeStop) ||
            (d.direction === "SHORT" && beStop < activeStop)
          ) {
            activeStop = beStop;
            breakevenMoved = true;
          }
        }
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
        mfeR: Number(mfeR.toFixed(2)),
        maeR: Number(maeR.toFixed(2)),
        barsHeld,
        netR: null,
        overlapSkipped: false,
        adverseGap: Number(adverseGap.toFixed(4)),
        fillNetRR: Number(actualNetRR.toFixed(2)),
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
  maxAdverseGap: number;
}

interface InlineActivePos {
  dossier: TradeDossier;
  fillTime: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  remainingCostPerUnit: number;
  plannedRiskPerUnit: number;
  adverseGap: number;
  fillNetRR: number;
  mfeR: number;
  maeR: number;
  barsHeld: number;
  breakevenMoved?: boolean;
}

/**
 * Pure Start-to-End Candle-by-Candle Causal Range Analyzer.
 * Tracks inline forward fills & exits in the same 1m loop so StrategyEngine's
 * DeskPsychologyTracker receives real-time fill/close notifications (full parity
 * with backtest-runner.ts and validation-splits.ts).
 * Zero network, DB, React, or Node imports.
 */
export function analyzeMergedCandlesStartToEnd(
  params: RangeAnalysisParams
): RangeAnalysisResult {
  const startedAt = Date.now();
  const profile = MODE_PROFILES[params.mode];
  const mergedCosts: CostModel = {
    ...DEFAULT_COSTS[params.instrument],
    ...params.costModel,
  };
  const effectiveMinNetRR = resolveEffectiveMinNetRR(params.mode, params.strategyOverrides);
  const scalpModel = params.strategyOverrides?.scalpModel;
  const isV4 = isV4MultiPlaybookModel(scalpModel);
  const isHighWr15m =
    params.mode === "SCALP" &&
    (scalpModel === "HIGH_WR_15M_PULLBACK" || scalpModel === "HIGH_WR_15M_DUAL");
  const useTrendCooldown =
    params.mode === "SCALP" &&
    (scalpModel === "TREND_PULLBACK_FVG" || scalpModel === "HYBRID_DUAL_SCALP");
  const postCloseCooldownMs = useTrendCooldown ? 3 * TF_MS["5m"] : 0;
  const breakevenAtR = params.strategyOverrides?.breakevenAtR;
  const maxHoldMinutes = params.strategyOverrides?.maxHoldMinutes;

  const candidates: CandidateAuditRecord[] = [];
  const engine = new StrategyEngine({
    instrument: params.instrument,
    mode: params.mode,
    riskPctOverride: params.riskPctOverride,
    regimeConfig: params.regimeConfig,
    costModel: params.costModel,
    strategyOverrides: params.strategyOverrides,
    onCandidateResolved: (record) => {
      if (record.resolvedAt >= params.analysisStartMs && record.resolvedAt <= params.analysisEndMs) {
        candidates.push(record);
      }
    },
  });

  const collector = new FullWindowChartCollector(params.analysisStartMs, params.analysisEndMs);
  const signals: TradeDossier[] = [];
  const physicsById = new Map<string, SignalPhysicsAudit>();

  let pendingOrder: InlinePendingOrder | null = null;
  let activePos: InlineActivePos | null = null;
  let lastTradeExitTime: number | null = null;

  let warmupBarsProcessed = 0;
  let evaluationBarsProcessed = 0;
  let activeRegimeEvaluations = 0;
  let blockedBySession = 0;
  let blockedByAtr = 0;
  const blockedByNews = 0;
  let longSignals = 0;
  let shortSignals = 0;

  let prevEvalBarTime = -1;
  let gapEvents = 0;
  let missingMinutes = 0;
  let largestGapMinutes = 0;

  for (let i = 0; i < params.candles1m.length; i++) {
    const bar = params.candles1m[i];
    if (bar.time > params.analysisEndMs) {
      continue;
    }
    if (!isBarEligibleForMarket(params.instrument, bar)) {
      continue;
    }

    let justFilledLimitOnThisBar = false;

    // STEP 1: Inline pending order fill on bar open / limit touch (after analysisStartMs)
    if (bar.time >= params.analysisStartMs && pendingOrder && !activePos) {
      if (bar.time > pendingOrder.expiresAt) {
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

            if (plannedRisk <= 0 || actualNetRR < effectiveMinNetRR) {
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
                mfeR: 0,
                maeR: 0,
                barsHeld: 0,
              };
              engine.notifyTradeOpened(bar.time);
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

          if (
            gappedPastStop ||
            gappedPastTarget ||
            adverseGap > pendingOrder.maxAdverseGap ||
            plannedRisk <= 0 ||
            actualNetRR < effectiveMinNetRR
          ) {
            const cancelReason =
              gappedPastStop || gappedPastTarget
                ? "Open gapped past Stop Loss or Take Profit"
                : adverseGap > pendingOrder.maxAdverseGap
                ? `Adverse open gap ${adverseGap.toFixed(2)} > max ${pendingOrder.maxAdverseGap.toFixed(2)} (0.35x trigger ATR)`
                : actualNetRR < effectiveMinNetRR
                ? `Fill-time Net R:R ${actualNetRR.toFixed(2)} < min ${effectiveMinNetRR.toFixed(2)}`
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
              mfeR: 0,
              maeR: 0,
              barsHeld: 0,
            };
            engine.notifyTradeOpened(bar.time);
            pendingOrder = null;
          }
        }
      }
    }

    // STEP 2: Inline active position evaluation (SL before TP; conservative breakeven ratchet & time-stop)
    if (bar.time >= params.analysisStartMs && activePos) {
      const {
        dossier,
        entryPrice,
        stopLoss,
        takeProfit,
        remainingCostPerUnit,
        plannedRiskPerUnit,
      } = activePos;
      activePos.barsHeld += 1;

      const favMove =
        dossier.direction === "LONG" ? bar.high - entryPrice : entryPrice - bar.low;
      const advMove =
        dossier.direction === "LONG" ? entryPrice - bar.low : bar.high - entryPrice;
      const curMfe =
        !justFilledLimitOnThisBar && plannedRiskPerUnit > 0
          ? Math.max(0, favMove / plannedRiskPerUnit)
          : 0;
      const curMae =
        plannedRiskPerUnit > 0 ? Math.max(0, advMove / plannedRiskPerUnit) : 0;
      if (curMfe > activePos.mfeR) activePos.mfeR = curMfe;
      if (curMae > activePos.maeR) activePos.maeR = curMae;

      const hitSl =
        dossier.direction === "LONG" ? bar.low <= stopLoss : bar.high >= stopLoss;
      const hitTp = justFilledLimitOnThisBar
        ? false
        : dossier.direction === "LONG"
        ? bar.high >= takeProfit
        : bar.low <= takeProfit;

      if (hitSl || hitTp) {
        let exitPrice = hitSl ? stopLoss : takeProfit;
        let gapped = false;
        if (hitSl) {
          if (dossier.direction === "LONG" && bar.open < stopLoss) {
            exitPrice = bar.open;
            gapped = true;
          } else if (dossier.direction === "SHORT" && bar.open > stopLoss) {
            exitPrice = bar.open;
            gapped = true;
          }
        }
        const grossMove =
          dossier.direction === "LONG" ? exitPrice - entryPrice : entryPrice - exitPrice;
        const netR =
          plannedRiskPerUnit > 0 ? (grossMove - remainingCostPerUnit) / plannedRiskPerUnit : -1;
        const simStatus: SignalPhysicsAudit["simStatus"] = hitTp
          ? "WIN"
          : activePos.breakevenMoved
          ? netR >= 0.05
            ? "WIN"
            : netR <= -0.05
            ? "LOSS"
            : "BREAKEVEN"
          : "LOSS";
        const exitReason: ExitReason = hitTp
          ? "TP"
          : activePos.breakevenMoved
          ? "BREAKEVEN_STOP"
          : "SL";

        physicsById.set(dossier.id, {
          dossierId: dossier.id,
          simStatus,
          exitReason,
          fillTime: activePos.fillTime,
          exitTime: bar.time,
          fillPrice: Number(entryPrice.toFixed(2)),
          exitPrice: Number(exitPrice.toFixed(2)),
          mfeR: Number(activePos.mfeR.toFixed(2)),
          maeR: Number(activePos.maeR.toFixed(2)),
          barsHeld: activePos.barsHeld,
          netR: Number(netR.toFixed(2)),
          overlapSkipped: false,
          adverseGap: Number(activePos.adverseGap.toFixed(4)),
          fillNetRR: Number(activePos.fillNetRR.toFixed(2)),
          gappedThroughStop: gapped || undefined,
          note: gapped
            ? "Gapped through stop — filled at adverse open"
            : exitReason === "BREAKEVEN_STOP"
            ? "Protected breakeven stop triggered"
            : exitReason === "SL"
            ? "Stop hit before target"
            : "Target hit",
        });

        const closedOutcome: "WIN" | "LOSS" | "BREAKEVEN" =
          simStatus === "WIN" ? "WIN" : simStatus === "BREAKEVEN" ? "BREAKEVEN" : "LOSS";
        engine.notifyTradeClosed(bar.time, closedOutcome, netR);
        lastTradeExitTime = bar.time;
        activePos = null;
      } else if (
        maxHoldMinutes !== undefined &&
        bar.time - activePos.fillTime >= maxHoldMinutes * 60_000
      ) {
        const exitPrice = bar.close;
        const grossMove =
          dossier.direction === "LONG" ? exitPrice - entryPrice : entryPrice - exitPrice;
        const netR =
          plannedRiskPerUnit > 0 ? (grossMove - remainingCostPerUnit) / plannedRiskPerUnit : -1;
        const simStatus: SignalPhysicsAudit["simStatus"] =
          netR >= 0.05 ? "WIN" : netR <= -0.05 ? "LOSS" : "BREAKEVEN";
        const exitReason: ExitReason =
          simStatus === "WIN"
            ? "TIME_STOP_WIN"
            : simStatus === "LOSS"
            ? "TIME_STOP_LOSS"
            : "TIME_STOP_BE";

        physicsById.set(dossier.id, {
          dossierId: dossier.id,
          simStatus,
          exitReason,
          fillTime: activePos.fillTime,
          exitTime: bar.time,
          fillPrice: Number(entryPrice.toFixed(2)),
          exitPrice: Number(exitPrice.toFixed(2)),
          mfeR: Number(activePos.mfeR.toFixed(2)),
          maeR: Number(activePos.maeR.toFixed(2)),
          barsHeld: activePos.barsHeld,
          netR: Number(netR.toFixed(2)),
          overlapSkipped: false,
          adverseGap: Number(activePos.adverseGap.toFixed(4)),
          fillNetRR: Number(activePos.fillNetRR.toFixed(2)),
          note: `Max-hold time stop (${maxHoldMinutes}m) closed @ ${exitPrice.toFixed(2)}`,
        });

        const closedOutcome: "WIN" | "LOSS" | "BREAKEVEN" =
          simStatus === "WIN" ? "WIN" : simStatus === "BREAKEVEN" ? "BREAKEVEN" : "LOSS";
        engine.notifyTradeClosed(bar.time, closedOutcome, netR);
        lastTradeExitTime = bar.time;
        activePos = null;
      } else if (
        breakevenAtR !== undefined &&
        !activePos.breakevenMoved &&
        !justFilledLimitOnThisBar &&
        plannedRiskPerUnit > 0
      ) {
        if (favMove / plannedRiskPerUnit >= breakevenAtR) {
          const beStop = roundToTick(
            dossier.direction === "LONG"
              ? entryPrice + remainingCostPerUnit
              : entryPrice - remainingCostPerUnit,
            mergedCosts.tickSize
          );
          if (
            (dossier.direction === "LONG" && beStop > activePos.stopLoss) ||
            (dossier.direction === "SHORT" && beStop < activePos.stopLoss)
          ) {
            activePos.stopLoss = beStop;
            activePos.breakevenMoved = true;
          }
        }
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
      : Boolean(closed[profile.setupTf] || closed[profile.triggerTf]);
    if (regimeEvalTrigger) {
      const regime = engine.getSnapshot().regime;
      if (regime.allowed) {
        activeRegimeEvaluations += 1;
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
        regime.reason.startsWith("REGIME_INCOMPLETE")
      ) {
        blockedByAtr += 1;
      }
    }

    if (dossier && dossier.triggerCandleTime >= params.analysisStartMs) {
      signals.push(dossier);
      if (dossier.direction === "LONG") longSignals += 1;
      else shortSignals += 1;

      const blockedByActive = Boolean(activePos || pendingOrder);
      const blockedByCooldown =
        !blockedByActive &&
        lastTradeExitTime !== null &&
        postCloseCooldownMs > 0 &&
        bar.time - lastTradeExitTime < postCloseCooldownMs;

      if (!blockedByActive && !blockedByCooldown) {
        const effectiveTriggerTf =
          isHighWr15m || isV4 ? dossier.triggerTimeframe : profile.triggerTf;
        const triggerAtr = getLatestAtr(engine.getCandles(effectiveTriggerTf), 14) ?? 1;
        const isLimit = (dossier.entryType ?? "MARKET") === "LIMIT";
        const expiryMinutes = isLimit
          ? dossier.limitExpiryMinutes ?? profile.entryExpiryMinutes
          : profile.entryExpiryMinutes;
        pendingOrder = {
          dossier,
          expiresAt: bar.time + expiryMinutes * 60_000,
          maxAdverseGap: 0.35 * triggerAtr,
        };
      } else {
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

  const signalPhysics = signals
    .map((s) => physicsById.get(s.id))
    .filter((r): r is SignalPhysicsAudit => r !== undefined);

  return {
    snapshot: engine.getSnapshot(),
    signals,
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
      signalsFound: signals.length,
      longSignals,
      shortSignals,
      analysisDurationMs: Date.now() - startedAt,
    },
  };
}
