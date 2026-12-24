import { StrategyEngine } from "./engine";
import { getLatestAtr } from "./indicators";
import { isXauMarketClosedUtc, type RegimeGateConfig } from "./regime-gate";
import { estimateRoundTripCost } from "./sweep-trigger";
import {
  DEFAULT_COSTS,
  MODE_PROFILES,
  TF_MS,
  type Candle,
  type CandidateAuditRecord,
  type CostModel,
  type DataQualityAudit,
  type EngineSnapshot,
  type Instrument,
  type SignalPhysicsAudit,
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
 * Matches backtest-runner.ts exactly:
 * - Zero fill lookahead: scans strictly bar.time >= triggerCandleTime + TF_MS[triggerTimeframe]
 * - MARKET_NEXT_OPEN from bar.open + halfSpread + entrySlip (deterministic costs only)
 * - Expiry window matching backtest-runner.ts (confirmCloseTime - 60_000 + entryExpiryMinutes * 60_000)
 * - Max adverse gap check (0.35 * triggerAtr) & fill-time Net R:R revalidation
 * - Worst-case SL-before-TP intrabar tie-breaking & adverse open gap-through-stop fills
 * - Enforces 1 active concurrent position per instrument + mode (marks overlaps SKIPPED_WHILE_BUSY)
 */
export function computeSignalPhysics(
  instrument: Instrument,
  mode: TradingMode,
  signals: readonly TradeDossier[],
  candles1m: readonly Candle[],
  analysisEndMs: number,
  costs: CostModel,
  triggerAtrByDossierId: ReadonlyMap<string, number> = new Map()
): SignalPhysicsAudit[] {
  if (signals.length === 0) return [];
  const profile = MODE_PROFILES[mode];
  const orderedSignals = [...signals].sort((a, b) => a.triggerCandleTime - b.triggerCandleTime);
  const resultsById = new Map<string, SignalPhysicsAudit>();
  let busyUntilExitTime: number | null = null;

  for (const d of orderedSignals) {
    const confirmCloseTime = d.triggerCandleTime + TF_MS[d.triggerTimeframe];
    const signalCloseBarTime = confirmCloseTime - 60_000;

    // Enforce 1 active concurrent position per instrument + mode (matches backtest-runner.ts)
    if (busyUntilExitTime !== null && busyUntilExitTime > signalCloseBarTime) {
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
        note:
          busyUntilExitTime === Number.POSITIVE_INFINITY
            ? "Skipped: earlier position remained open at end of window"
            : "Skipped: earlier position still active when signal confirmed",
      });
      continue;
    }

    const expiresAt = signalCloseBarTime + profile.entryExpiryMinutes * 60_000;
    const triggerAtr = triggerAtrByDossierId.get(d.id) ?? 1;
    const maxAdverseGap = 0.35 * triggerAtr;

    // Binary search strictly for first 1m bar AT OR AFTER confirmation candle close
    let lo = 0;
    let hi = candles1m.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (candles1m[mid].time < confirmCloseTime) lo = mid + 1;
      else hi = mid;
    }

    const fillBar = candles1m[lo];
    if (!fillBar || fillBar.time > analysisEndMs || fillBar.time > expiresAt) {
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
        note: "No eligible post-close open fill before expiry/range end",
      });
      continue;
    }

    const fillCosts = estimateRoundTripCost(instrument, fillBar.open, costs);
    const entryEmbedded = fillCosts.spread / 2 + fillCosts.perSideSlippage;
    const remainingCost = Math.max(0, fillCosts.roundTripCost - entryEmbedded);
    const fillPrice =
      d.direction === "LONG"
        ? fillBar.open + entryEmbedded
        : fillBar.open - entryEmbedded;

    const adverseGap =
      d.direction === "LONG"
        ? fillBar.open - d.intendedEntry
        : d.intendedEntry - fillBar.open;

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
      adverseGap > maxAdverseGap ||
      plannedRisk <= 0 ||
      actualNetRR < profile.minNetRR
    ) {
      let reason = "Order skipped at open revalidation";
      if (gappedPastStop || gappedPastTarget) {
        reason = "Open gapped past Stop Loss or Take Profit";
      } else if (adverseGap > maxAdverseGap) {
        reason = `Adverse open gap ${adverseGap.toFixed(2)} > max ${maxAdverseGap.toFixed(2)} (0.35x trigger ATR)`;
      } else if (actualNetRR < profile.minNetRR) {
        reason = `Fill-time Net R:R ${actualNetRR.toFixed(2)} < min ${profile.minNetRR.toFixed(2)}`;
      }
      resultsById.set(d.id, {
        dossierId: d.id,
        simStatus: "UNFILLED",
        fillTime: fillBar.time,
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
        note: reason,
      });
      continue;
    }

    let mfeR = 0;
    let maeR = 0;
    let barsHeld = 0;
    let resolved: SignalPhysicsAudit | null = null;

    for (let i = lo; i < candles1m.length; i++) {
      const bar = candles1m[i];
      if (bar.time > analysisEndMs) break;
      barsHeld += 1;

      const favMove =
        d.direction === "LONG" ? bar.high - fillPrice : fillPrice - bar.low;
      const advMove =
        d.direction === "LONG" ? fillPrice - bar.low : bar.high - fillPrice;
      const curMfe = Math.max(0, favMove / plannedRisk);
      const curMae = Math.max(0, advMove / plannedRisk);
      if (curMfe > mfeR) mfeR = curMfe;
      if (curMae > maeR) maeR = curMae;

      const hitSl = d.direction === "LONG" ? bar.low <= d.stopLoss : bar.high >= d.stopLoss;
      const hitTp = d.direction === "LONG" ? bar.high >= d.takeProfit : bar.low <= d.takeProfit;

      if (hitSl || hitTp) {
        const isLoss = hitSl;
        let exitPrice = isLoss ? d.stopLoss : d.takeProfit;
        let gapped = false;
        if (isLoss) {
          if (d.direction === "LONG" && bar.open < d.stopLoss) {
            exitPrice = bar.open;
            gapped = true;
          } else if (d.direction === "SHORT" && bar.open > d.stopLoss) {
            exitPrice = bar.open;
            gapped = true;
          }
        }
        const grossMove =
          d.direction === "LONG" ? exitPrice - fillPrice : fillPrice - exitPrice;
        const netR = (grossMove - remainingCost) / plannedRisk;
        resolved = {
          dossierId: d.id,
          simStatus: isLoss ? "LOSS" : "WIN",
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
            : isLoss
            ? "Stop hit before target"
            : "Target hit",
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

/**
 * Pure Start-to-End Candle-by-Candle Causal Range Analyzer.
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

  const candidates: CandidateAuditRecord[] = [];
  const engine = new StrategyEngine({
    instrument: params.instrument,
    mode: params.mode,
    riskPctOverride: params.riskPctOverride,
    regimeConfig: params.regimeConfig,
    costModel: params.costModel,
    onCandidateResolved: (record) => {
      if (record.resolvedAt >= params.analysisStartMs && record.resolvedAt <= params.analysisEndMs) {
        candidates.push(record);
      }
    },
  });

  const collector = new FullWindowChartCollector(params.analysisStartMs, params.analysisEndMs);
  const signals: TradeDossier[] = [];
  const triggerAtrByDossierId = new Map<string, number>();
  const eligibleCandles1m: Candle[] = [];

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
    eligibleCandles1m.push(bar);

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

    if (closed[profile.setupTf] || closed[profile.triggerTf]) {
      const regime = engine.getSnapshot().regime;
      if (regime.allowed) {
        activeRegimeEvaluations += 1;
      } else if (
        regime.reason.startsWith("XAU_WEEKEND") ||
        regime.reason.startsWith("XAU_OUTSIDE") ||
        regime.reason.startsWith("BTC_LOW")
      ) {
        blockedBySession += 1;
      } else if (
        regime.reason.startsWith("DEAD_CHOP") ||
        regime.reason.startsWith("EXTREME_PANIC") ||
        regime.reason.startsWith("WARMING_UP")
      ) {
        blockedByAtr += 1;
      }
    }

    if (dossier && dossier.triggerCandleTime >= params.analysisStartMs) {
      signals.push(dossier);
      const triggerAtr = getLatestAtr(engine.getCandles(profile.triggerTf), 14) ?? 1;
      triggerAtrByDossierId.set(dossier.id, triggerAtr);
      if (dossier.direction === "LONG") longSignals += 1;
      else shortSignals += 1;
    }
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

  const signalPhysics = computeSignalPhysics(
    params.instrument,
    params.mode,
    signals,
    eligibleCandles1m,
    params.analysisEndMs,
    mergedCosts,
    triggerAtrByDossierId
  );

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
