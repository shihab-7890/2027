import {
  estimateRoundTripCost,
  getCandleGeometry,
  getLatestAtr,
  getLatestEma,
  roundToTick,
} from "./indicators";
import { extractConfirmedSwings } from "./market-behaviour";
import {
  resolveCostModelForPreset,
  TF_MS,
  type Candle,
  type CostModel,
  type CostPreset,
  type Direction,
  type Phase4SignalExplanation,
} from "./types";

export type BtcExecutionVenue = "SPOT" | "PERP";

export interface BtcExchangeSpecs {
  tickSize: number;
  qtyStep: number;
  minQty: number;
  minNotionalUsd: number;
  fundingRatePer8h: number;
  fundingMultiplier: number;
}

export const DEFAULT_BTC_EXCHANGE_SPECS: BtcExchangeSpecs = {
  tickSize: 0.01,
  qtyStep: 0.0001,
  minQty: 0.0001,
  minNotionalUsd: 10.0,
  fundingRatePer8h: 0.0001, // Modeled assumption: 0.01% (1 bp) per 8h interval on PERP
  fundingMultiplier: 1.0,
};

export interface BtcMomentumConfig {
  costModel: CostModel;
  gateCostPreset?: CostPreset;
  venue: BtcExecutionVenue;
  specs?: Partial<BtcExchangeSpecs>;
  accountEquityUsd?: number;
  riskPct?: number;
  targetRR?: number;
  minNetRR?: number;
  maxStopAtrMult?: number;
  minStopAtrMult?: number;
  minBarCompleteness?: number;
}

export interface BtcFunnelStats {
  h4ContextEvaluations: number;
  setupCandidates: number;
  confirmedOpportunities: number;
  rejectedSpotShort: number;
  rejectedMinOrder: number;
  rejectedStopFeasibilityContradiction: number;
  rejectedStopTooTight: number;
  rejectedStopTooWide: number;
  rejectedInsufficientNetRR: number;
  rejectedNoStructure: number;
  duplicatesSkipped: number;
  weekendSignals: number;
}

export interface BtcSignalCandidate {
  id: string;
  instrument: "BTCUSD";
  direction: Direction;
  playbookId: "BTC_STRUCTURE_MOMENTUM";
  venue: BtcExecutionVenue;
  signalTimeMs: number;
  intendedEntry: number;
  stopLoss: number;
  takeProfit: number;
  targetLabel: string;
  qtyBtc: number;
  notionalUsd: number;
  estimatedRoundTripCost: number;
  estimatedCostR: number;
  fundingModeledBps8h: number;
  grossRR: number;
  netRR: number;
  h4Context: string;
  h1Structure: string;
  m15Setup: "COMPRESSION_BREAK" | "CONTROLLED_PULLBACK";
  m15KeyLevel: number;
  isWeekendUtc: boolean;
  phase4Explanation: Phase4SignalExplanation;
}

/**
 * Pure diagnostic helper explaining whether BTCUSD's percentage transaction costs
 * create a mathematical minStopDist > maxStopDist infeasibility on the current ATR.
 */
export function diagnoseBtcStopFeasibility(params: {
  entryPrice: number;
  trigAtr: number;
  roundTripCostUsd: number;
  minStopAtrMult?: number;
  maxStopAtrMult?: number;
  minCostMult?: number;
}): {
  minStopDist: number;
  maxStopDist: number;
  contradictory: boolean;
  costAsPctOfPrice: number;
  atrAsPctOfPrice: number;
  minAtrNeededForFeasibility: number;
  reason: string;
} {
  const minAtrM = params.minStopAtrMult ?? 0.75;
  const maxAtrM = params.maxStopAtrMult ?? 2.4;
  const minCostM = params.minCostMult ?? 3.5;
  const minStopDist = Math.max(minAtrM * params.trigAtr, minCostM * params.roundTripCostUsd);
  const maxStopDist = maxAtrM * params.trigAtr;
  const contradictory = minStopDist > maxStopDist;
  const costAsPctOfPrice = params.entryPrice > 0 ? params.roundTripCostUsd / params.entryPrice : 0;
  const atrAsPctOfPrice = params.entryPrice > 0 ? params.trigAtr / params.entryPrice : 0;
  const minAtrNeededForFeasibility = maxAtrM > 0 ? (minCostM * params.roundTripCostUsd) / maxAtrM : Infinity;
  return {
    minStopDist: Number(minStopDist.toFixed(2)),
    maxStopDist: Number(maxStopDist.toFixed(2)),
    contradictory,
    costAsPctOfPrice: Number((costAsPctOfPrice * 100).toFixed(4)),
    atrAsPctOfPrice: Number((atrAsPctOfPrice * 100).toFixed(4)),
    minAtrNeededForFeasibility: Number(minAtrNeededForFeasibility.toFixed(2)),
    reason: contradictory
      ? `INFEASIBLE: 3.5x cost ($${(minCostM * params.roundTripCostUsd).toFixed(2)}) > ${maxAtrM.toFixed(1)}x ATR ($${maxStopDist.toFixed(2)}); needs ATR >= $${minAtrNeededForFeasibility.toFixed(2)}`
      : `FEASIBLE: min $${minStopDist.toFixed(2)} <= max $${maxStopDist.toFixed(2)}`,
  };
}

/**
 * Computes modeled perpetual funding cost in price units (USD per BTC) across 8h UTC boundaries
 * (00:00Z, 08:00Z, 16:00Z) strictly between fillTimeMs and exitTimeMs.
 * Positive rate means longs pay shorts; here we conservatively apply funding friction as an
 * absolute cost stress when `conservativeBothSides` is true, or signed directional cost otherwise.
 */
export function computeModeledBtcFundingUsdPerBtc(params: {
  entryPrice: number;
  direction: Direction;
  fillTimeMs: number;
  exitTimeMs: number;
  fundingRatePer8h: number;
  fundingMultiplier?: number;
  venue: BtcExecutionVenue;
  conservativeAlwaysCost?: boolean;
}): { fundingIntervals: number; fundingCostUsdPerBtc: number } {
  if (params.venue === "SPOT" || params.fundingRatePer8h <= 0 || params.exitTimeMs <= params.fillTimeMs) {
    return { fundingIntervals: 0, fundingCostUsdPerBtc: 0 };
  }
  const eightHoursMs = 8 * 3_600_000;
  const firstBoundary = Math.ceil((params.fillTimeMs + 1) / eightHoursMs) * eightHoursMs;
  let intervals = 0;
  for (let t = firstBoundary; t <= params.exitTimeMs; t += eightHoursMs) {
    intervals += 1;
  }
  if (intervals === 0) return { fundingIntervals: 0, fundingCostUsdPerBtc: 0 };
  const effRate = params.fundingRatePer8h * (params.fundingMultiplier ?? 1.0);
  const absCost = intervals * params.entryPrice * effRate;
  if (params.conservativeAlwaysCost) {
    return { fundingIntervals: intervals, fundingCostUsdPerBtc: absCost };
  }
  // Standard positive funding regime: longs pay (+cost), shorts receive (-cost)
  return {
    fundingIntervals: intervals,
    fundingCostUsdPerBtc: params.direction === "LONG" ? absCost : -absCost,
  };
}

/**
 * Pure causal independent BTCUSD structural momentum engine (C3: BTC_STRUCTURE_MOMENTUM).
 *
 * Hierarchy:
 * - 4H directional context (EMA20/50 stack & slope)
 * - 1H confirmed swing structure (HH_HL / LH_LL or EMA20 alignment)
 * - 15m compression breakout or controlled pullback into EMA20/swing zone
 * - 5m closed-bar directional acceptance
 * - 1m next eligible open execution (zero resting limit assumption, zero lookahead)
 *
 * Continuous 24/7 UTC participation (NO XAUUSD session gates, NO US macro blackouts,
 * NO Friday rollover cutoff, NO arbitrary losing-hour exclusions).
 */
export class BtcStructureMomentumEngine {
  private readonly costModel: CostModel;
  private readonly gateCostModel: CostModel;
  private readonly venue: BtcExecutionVenue;
  private readonly specs: BtcExchangeSpecs;
  private readonly accountEquityUsd: number;
  private readonly riskPct: number;
  private readonly targetRR: number;
  private readonly minNetRR: number;
  private readonly maxStopAtrMult: number;
  private readonly minStopAtrMult: number;
  private readonly minBarCompleteness: number;

  private lastSignalTimeMs: number | null = null;
  private lastSignalDir: Direction | null = null;

  public readonly funnel: BtcFunnelStats = {
    h4ContextEvaluations: 0,
    setupCandidates: 0,
    confirmedOpportunities: 0,
    rejectedSpotShort: 0,
    rejectedMinOrder: 0,
    rejectedStopFeasibilityContradiction: 0,
    rejectedStopTooTight: 0,
    rejectedStopTooWide: 0,
    rejectedInsufficientNetRR: 0,
    rejectedNoStructure: 0,
    duplicatesSkipped: 0,
    weekendSignals: 0,
  };

  constructor(cfg: BtcMomentumConfig) {
    this.costModel = cfg.costModel;
    this.gateCostModel = cfg.gateCostPreset
      ? resolveCostModelForPreset("BTCUSD", cfg.gateCostPreset)
      : cfg.costModel;
    this.venue = cfg.venue;
    this.specs = { ...DEFAULT_BTC_EXCHANGE_SPECS, ...(cfg.specs ?? {}) };
    this.accountEquityUsd = cfg.accountEquityUsd ?? 10_000;
    this.riskPct = cfg.riskPct ?? 0.25;
    this.targetRR = cfg.targetRR ?? 1.85;
    this.minNetRR = cfg.minNetRR ?? 1.15;
    this.maxStopAtrMult = cfg.maxStopAtrMult ?? 2.4;
    this.minStopAtrMult = cfg.minStopAtrMult ?? 0.75;
    this.minBarCompleteness = cfg.minBarCompleteness ?? 0.75;
  }

  public evaluateOnClosed5m(params: {
    h4Candles: readonly Candle[];
    h1Candles: readonly Candle[];
    m15Candles: readonly Candle[];
    m5Candles: readonly Candle[];
  }): BtcSignalCandidate | null {
    const { h4Candles, h1Candles, m15Candles, m5Candles } = params;
    if (h4Candles.length < 25 || h1Candles.length < 30 || m15Candles.length < 24 || m5Candles.length < 22) {
      return null;
    }

    const bar = m5Candles[m5Candles.length - 1];
    const prev5m = m5Candles[m5Candles.length - 2];
    if (
      (bar.completeness !== undefined && bar.completeness < this.minBarCompleteness) ||
      (prev5m.completeness !== undefined && prev5m.completeness < this.minBarCompleteness)
    ) {
      return null;
    }

    // 1. 4H directional context (zero losing-hour exclusions; continuous 24/7)
    this.funnel.h4ContextEvaluations += 1;
    const h4Ema20 = getLatestEma(h4Candles, 20);
    const h4Ema50 = h4Candles.length >= 52 ? getLatestEma(h4Candles, 50) : null;
    const h4PrevEma20 = getLatestEma(h4Candles.slice(0, -2), 20);
    const h4Close = h4Candles[h4Candles.length - 1].close;
    if (h4Ema20 === null || h4PrevEma20 === null) return null;

    let direction: Direction | null = null;
    let h4Context = "4H_NEUTRAL";
    if (h4Ema50 !== null) {
      if (h4Close > h4Ema20 && h4Ema20 > h4Ema50 && h4Ema20 >= h4PrevEma20) {
        direction = "LONG";
        h4Context = "4H_BULL_EMA20_50";
      } else if (h4Close < h4Ema20 && h4Ema20 < h4Ema50 && h4Ema20 <= h4PrevEma20) {
        direction = "SHORT";
        h4Context = "4H_BEAR_EMA20_50";
      }
    } else if (h4Close > h4Ema20 && h4Ema20 > h4PrevEma20) {
      direction = "LONG";
      h4Context = "4H_BULL_EMA20";
    } else if (h4Close < h4Ema20 && h4Ema20 < h4PrevEma20) {
      direction = "SHORT";
      h4Context = "4H_BEAR_EMA20";
    }
    if (!direction) return null;

    // 2. 1H confirmed structure (HH_HL / LH_LL via confirmed left=2,right=2 swings + EMA20)
    const h1Swings = extractConfirmedSwings(h1Candles, 2, 2, 40);
    const h1Highs = h1Swings.filter((s) => s.kind === "HIGH");
    const h1Lows = h1Swings.filter((s) => s.kind === "LOW");
    const h1Ema20 = getLatestEma(h1Candles, 20);
    const h1Close = h1Candles[h1Candles.length - 1].close;
    if (h1Ema20 === null || h1Highs.length < 2 || h1Lows.length < 2) {
      this.funnel.rejectedNoStructure += 1;
      return null;
    }
    const hhHl =
      h1Highs[h1Highs.length - 1].price > h1Highs[h1Highs.length - 2].price &&
      h1Lows[h1Lows.length - 1].price > h1Lows[h1Lows.length - 2].price;
    const lhLl =
      h1Highs[h1Highs.length - 1].price < h1Highs[h1Highs.length - 2].price &&
      h1Lows[h1Lows.length - 1].price < h1Lows[h1Lows.length - 2].price;
    const h1Aligned =
      direction === "LONG"
        ? h1Close > h1Ema20 && hhHl
        : h1Close < h1Ema20 && lhLl;
    if (!h1Aligned) {
      this.funnel.rejectedNoStructure += 1;
      return null;
    }
    const h1Structure = direction === "LONG" ? "1H_HH_HL_ABOVE_EMA20" : "1H_LH_LL_BELOW_EMA20";

    // 3. 15m compression breakout OR controlled pullback into EMA20/value zone
    const m15Atr = getLatestAtr(m15Candles, 14);
    const m15Ema20 = getLatestEma(m15Candles, 20);
    if (!m15Atr || m15Atr <= 0 || m15Ema20 === null) return null;

    const m15Len = m15Candles.length;
    const last15 = m15Candles[m15Len - 1];
    const prior15 = m15Candles.slice(m15Len - 7, m15Len - 1);
    let compHigh = -Infinity;
    let compLow = Infinity;
    for (const c of prior15) {
      if (c.high > compHigh) compHigh = c.high;
      if (c.low < compLow) compLow = c.low;
    }
    const compWidthAtr = (compHigh - compLow) / m15Atr;
    const isCompression = compWidthAtr > 0 && compWidthAtr <= 2.2;
    const isCompressionBreak =
      isCompression &&
      (direction === "LONG" ? bar.close > compHigh : bar.close < compLow);

    const pullbackDistAtr =
      direction === "LONG"
        ? Math.abs(last15.low - m15Ema20) / m15Atr
        : Math.abs(last15.high - m15Ema20) / m15Atr;
    const isControlledPullback =
      pullbackDistAtr <= 0.65 &&
      (direction === "LONG"
        ? last15.close >= m15Ema20 - 0.15 * m15Atr && last15.close - m15Ema20 <= 1.25 * m15Atr
        : last15.close <= m15Ema20 + 0.15 * m15Atr && m15Ema20 - last15.close <= 1.25 * m15Atr);

    if (!isCompressionBreak && !isControlledPullback) {
      return null;
    }
    const m15Setup: BtcSignalCandidate["m15Setup"] = isCompressionBreak
      ? "COMPRESSION_BREAK"
      : "CONTROLLED_PULLBACK";
    const m15KeyLevel = isCompressionBreak
      ? direction === "LONG"
        ? compHigh
        : compLow
      : m15Ema20;

    // 4. 5m directional acceptance candle
    const geom = getCandleGeometry(bar);
    const trigAtr = getLatestAtr(m5Candles, 14);
    if (!trigAtr || trigAtr <= 0 || geom.range <= 0) return null;
    const closePos = (bar.close - bar.low) / geom.range;
    const accepted =
      direction === "LONG"
        ? bar.close > bar.open && geom.bodyRatio >= 0.5 && closePos >= 0.65 && bar.close > prev5m.high
        : bar.close < bar.open && geom.bodyRatio >= 0.5 && closePos <= 0.35 && bar.close < prev5m.low;
    if (!accepted) return null;

    this.funnel.setupCandidates += 1;

    // Cooldown: at least 6x 5m bars (30m) between same-direction BTC momentum entries
    if (
      this.lastSignalTimeMs !== null &&
      this.lastSignalDir === direction &&
      bar.time - this.lastSignalTimeMs < 6 * TF_MS["5m"]
    ) {
      this.funnel.duplicatesSkipped += 1;
      return null;
    }

    // 5. SPOT venue guard: reject unsupported shorts honestly
    if (this.venue === "SPOT" && direction === "SHORT") {
      this.funnel.rejectedSpotShort += 1;
      return null;
    }

    const entry = roundToTick(bar.close, this.specs.tickSize);
    const execCostUsd = estimateRoundTripCost(
      "BTCUSD",
      entry,
      this.costModel,
      undefined,
      "MARKET"
    ).roundTripCost;
    const gateCostUsd = estimateRoundTripCost(
      "BTCUSD",
      entry,
      this.gateCostModel,
      undefined,
      "MARKET"
    ).roundTripCost;

    // 6. Stop placement anchored behind 15m swing/pullback extreme + 0.35 * m15Atr
    // Note: BTC uses 15m volatility structure for economic cost viability WITHOUT blindly widening maxStopAtrMult!
    const structuralAnchor =
      direction === "LONG"
        ? Math.min(last15.low, prev5m.low, bar.low)
        : Math.max(last15.high, prev5m.high, bar.high);
    const rawStopLoss = roundToTick(
      direction === "LONG"
        ? structuralAnchor - 0.35 * m15Atr
        : structuralAnchor + 0.35 * m15Atr,
      this.specs.tickSize
    );
    const grossRisk = direction === "LONG" ? entry - rawStopLoss : rawStopLoss - entry;

    // Honest stop-feasibility diagnosis on 15m structural ATR (NOT artificially inflated!)
    const feas = diagnoseBtcStopFeasibility({
      entryPrice: entry,
      trigAtr: m15Atr,
      roundTripCostUsd: gateCostUsd,
      minStopAtrMult: this.minStopAtrMult,
      maxStopAtrMult: this.maxStopAtrMult,
      minCostMult: 3.5,
    });
    if (feas.contradictory) {
      this.funnel.rejectedStopFeasibilityContradiction += 1;
      return null;
    }
    if (grossRisk <= 0 || grossRisk < feas.minStopDist) {
      this.funnel.rejectedStopTooTight += 1;
      return null;
    }
    if (grossRisk > feas.maxStopDist) {
      this.funnel.rejectedStopTooWide += 1;
      return null;
    }

    // 7. Exchange precision & minimum order/notional validation
    const riskUsd = this.accountEquityUsd * (this.riskPct / 100);
    const rawQty = riskUsd / (grossRisk + execCostUsd);
    const qtyBtc = Math.floor(rawQty / this.specs.qtyStep) * this.specs.qtyStep;
    const notionalUsd = qtyBtc * entry;
    if (qtyBtc < this.specs.minQty || notionalUsd < this.specs.minNotionalUsd) {
      this.funnel.rejectedMinOrder += 1;
      return null;
    }

    // 8. Target & realistic net R:R after percentage costs
    const rewardDist = (grossRisk + gateCostUsd) * this.targetRR + gateCostUsd;
    const takeProfit = roundToTick(
      direction === "LONG" ? entry + rewardDist : entry - rewardDist,
      this.specs.tickSize
    );
    const grossReward = direction === "LONG" ? takeProfit - entry : entry - takeProfit;
    const grossRR = grossReward / grossRisk;
    const netRR = (grossReward - gateCostUsd) / (grossRisk + gateCostUsd);
    if (netRR < this.minNetRR) {
      this.funnel.rejectedInsufficientNetRR += 1;
      return null;
    }

    const dow = new Date(bar.time).getUTCDay();
    const isWeekendUtc = dow === 0 || dow === 6;
    if (isWeekendUtc) this.funnel.weekendSignals += 1;

    this.lastSignalTimeMs = bar.time;
    this.lastSignalDir = direction;
    this.funnel.confirmedOpportunities += 1;

    const costR = execCostUsd / (grossRisk + execCostUsd);
    const fundingBps8h =
      this.venue === "PERP"
        ? Number((this.specs.fundingRatePer8h * this.specs.fundingMultiplier * 10_000).toFixed(2))
        : 0;
    const evidence = `${h4Context} + ${h1Structure} + ${m15Setup} (15m ATR $${m15Atr.toFixed(0)}, costR ${(costR * 100).toFixed(1)}%, ${this.venue})`;

    return {
      id: `DOS_BTC_${this.venue}_${direction}_${bar.time}`,
      instrument: "BTCUSD",
      direction,
      playbookId: "BTC_STRUCTURE_MOMENTUM",
      venue: this.venue,
      signalTimeMs: bar.time,
      intendedEntry: entry,
      stopLoss: rawStopLoss,
      takeProfit,
      targetLabel: `BTC_MOM_${this.targetRR.toFixed(2)}R`,
      qtyBtc: Number(qtyBtc.toFixed(4)),
      notionalUsd: Number(notionalUsd.toFixed(2)),
      estimatedRoundTripCost: Number(execCostUsd.toFixed(2)),
      estimatedCostR: Number(costR.toFixed(4)),
      fundingModeledBps8h: fundingBps8h,
      grossRR: Number(grossRR.toFixed(2)),
      netRR: Number(netRR.toFixed(2)),
      h4Context,
      h1Structure,
      m15Setup,
      m15KeyLevel: roundToTick(m15KeyLevel, this.specs.tickSize),
      isWeekendUtc,
      phase4Explanation: {
        instrument: "BTCUSD",
        direction,
        playbook: "BTC_STRUCTURE_MOMENTUM",
        structuralContext: `${h4Context} / ${h1Structure}`,
        keyLevelLabel: m15Setup,
        keyLevelPrice: roundToTick(m15KeyLevel, this.specs.tickSize),
        breakoutOrMomentumEvidence: evidence,
        retestEvidence: null,
        entryPrice: entry,
        stopLoss: rawStopLoss,
        takeProfit,
        netRR: Number(netRR.toFixed(2)),
        estimatedCostUsd: Number(execCostUsd.toFixed(2)),
        executionMode: this.venue,
        fundingModeledBps8h: fundingBps8h,
        invalidationReason: null,
        approvalStatus: "APPROVED",
      },
    };
  }
}
