import { scoreTradeConviction } from "./conviction";
import { detectCausalRsiDivergence } from "./divergence";
import {
  estimateRoundTripCost,
  getCandleGeometry,
  getLatestAtr,
  getLatestEma,
  roundToTick,
} from "./indicators";
import { evaluateNewsBlackoutWindow } from "./news-blackout";
import { evaluateParticipation } from "./participation";
import type { DeskPsychologyTracker } from "./psychology-guard";
import { classifyCausalRegime, type CausalRegimeClassification } from "./regime";
import { isBarQualityAcceptable } from "./ring-buffer";
import {
  computeDealingRangeMetrics,
  evaluateOpposingMagnetWall,
  validateTurtleSoupSweep,
} from "./structure";
import {
  TF_MS,
  type Candle,
  type CandidateAuditRecord,
  type CostModel,
  type DeskPsychologyConfig,
  type Direction,
  type Instrument,
  type MagnetLevel,
  type ModeProfile,
  type PlaybookId,
  type StrategyExperimentConfig,
  type TradeDossier,
  type TradingMode,
  type V4TargetMode,
} from "./types";
import type { SessionVwapSnapshot } from "./vwap";

export const V4_1_DEFAULT_PLAYBOOKS: readonly PlaybookId[] = [
  "TREND_VALUE_PULLBACK",
  "RANGE_SWEEP_REVERSION",
];

export const V4_1_SCALP_PSYCHOLOGY_CONFIG: DeskPsychologyConfig = {
  maxConsecutiveLosses: 2,
  dailyMaxLossR: 2.0,
  maxDailyTrades: 5,
  dailyProfitTargetStopR: 4.5,
  postLossCooldownMinutes: 45,
  postWinCooldownMinutes: 15,
  maxAdrConsumptionBeforeEntry: 0.85,
  maxDistanceFromEma20Atr: 1.65,
  maxTriggerBarRangeAtr: 2.6,
  fridayHardCutoffUtcHour: 17,
  dealingRangeLookbackBars: 24,
};

export function isV41Model(scalpModel?: StrategyExperimentConfig["scalpModel"]): boolean {
  return scalpModel === "V4_1_MULTI_PLAYBOOK_5M";
}

export function getV41PsychologyConfig(
  overrides?: Partial<DeskPsychologyConfig>,
  strategyOverrides?: StrategyExperimentConfig
): DeskPsychologyConfig {
  return {
    ...V4_1_SCALP_PSYCHOLOGY_CONFIG,
    ...(strategyOverrides?.adrFomoLimitPct !== undefined
      ? { maxAdrConsumptionBeforeEntry: strategyOverrides.adrFomoLimitPct }
      : {}),
    ...overrides,
  };
}

export function classifyV41ExecutionRegime(params: {
  instrument: Instrument;
  barTimeMs: number;
  contextCandles: readonly Candle[];
  macroCandles: readonly Candle[];
  triggerCandles: readonly Candle[];
  strategyOverrides?: StrategyExperimentConfig;
}): CausalRegimeClassification {
  const {
    instrument,
    barTimeMs,
    contextCandles,
    macroCandles,
    triggerCandles,
    strategyOverrides,
  } = params;

  const isHardCutoff16 = strategyOverrides?.nyLateMode === "HARD_CUTOFF_16";
  const base = classifyCausalRegime({
    instrument,
    barTimeMs,
    contextCandles,
    macroCandles,
    triggerCandles,
    minBarCompleteness: strategyOverrides?.minBarCompleteness ?? 0.8,
    entryCutoffUtcHour: isHardCutoff16 ? 16 : strategyOverrides?.entryCutoffUtcHour ?? 17,
    entryCutoffUtcMinute: isHardCutoff16 ? 0 : strategyOverrides?.entryCutoffUtcMinute ?? 30,
    fridayCutoffUtcHour: strategyOverrides?.fridayCutoffUtcHour ?? 17,
    excludeUtcHours: strategyOverrides?.excludeUtcHours ?? [],
    tfLabel: "15m/5m",
  });

  if (strategyOverrides?.enableNewsBlackout && strategyOverrides.newsBlackoutEvents?.length) {
    const news = evaluateNewsBlackoutWindow({
      barTimeMs,
      events: strategyOverrides.newsBlackoutEvents,
      bufferMinutes: strategyOverrides.newsBufferMinutes ?? 15,
      enabled: true,
    });
    if (news.inNewsBlackout) {
      return {
        ...base,
        executionRegime: "TRANSITION_CHOP",
        regime: {
          ...base.regime,
          allowed: false,
          inNewsBlackout: true,
          reason: news.reason,
        },
      };
    }
  }

  return base;
}

interface V41Draft {
  playbookId: PlaybookId;
  direction: Direction;
  magnetKind: string;
  magnetAnchorPrice: number;
  rawStopLoss: number;
  maxStopAtrMult: number;
  sweepExtreme: number;
  shiftLevel: number;
  reclaimedPriorBoundary: boolean;
  reasonPrefix: string;
}

function detectV41TrendPullback(params: {
  direction: Direction;
  triggerCandles: readonly Candle[];
  trigEma20: number;
  trigEma50: number;
  trigAtr: number;
  minComp: number;
  tickSize: number;
  disableP1Wick: boolean;
  vwapSnap: SessionVwapSnapshot | null;
  drPos: number;
  trendMinBodyRatio?: number;
}): V41Draft | null {
  const {
    direction,
    triggerCandles,
    trigEma20,
    trigEma50,
    trigAtr,
    minComp,
    tickSize,
    disableP1Wick,
    vwapSnap,
    drPos,
    trendMinBodyRatio = 0,
  } = params;
  const n = triggerCandles.length;
  const c = triggerCandles[n - 1];
  const prev = triggerCandles[n - 2];
  const prev2 = triggerCandles[n - 3];
  const geom = getCandleGeometry(c);
  if (geom.range <= 0) return null;
  if (trendMinBodyRatio > 0 && geom.bodyRatio < trendMinBodyRatio) return null;

  const lowerWickRatio = (Math.min(c.open, c.close) - c.low) / geom.range;
  const upperWickRatio = (c.high - Math.max(c.open, c.close)) / geom.range;
  const closePosInRange = (c.close - c.low) / geom.range;

  const recentLow = Math.min(c.low, prev.low);
  const recentHigh = Math.max(c.high, prev.high);

  if (direction === "LONG") {
    if (recentLow > trigEma20 + 0.3 * trigAtr) return null;
    if (recentLow < trigEma50 - 0.5 * trigAtr) return null;
    if (c.close <= c.open || c.close <= trigEma20 || geom.body < 0.3 * trigAtr) return null;
    const engulfBreak = c.close > prev.high && geom.bodyRatio >= 0.5;
    const rejectionClose = closePosInRange >= 0.65 && lowerWickRatio >= 0.3;
    if (!engulfBreak && !rejectionClose) return null;
  } else {
    if (recentHigh < trigEma20 - 0.3 * trigAtr) return null;
    if (recentHigh > trigEma50 + 0.5 * trigAtr) return null;
    if (c.close >= c.open || c.close >= trigEma20 || geom.body < 0.3 * trigAtr) return null;
    const engulfBreak = c.close < prev.low && geom.bodyRatio >= 0.5;
    const rejectionClose = closePosInRange <= 0.35 && upperWickRatio >= 0.3;
    if (!engulfBreak && !rejectionClose) return null;
  }

  // Inducement 1 (Primary edge): Swept prior 1-3 bar trigger low/high
  const priorStart = Math.max(0, n - 5);
  let sweptPriorMicro = false;
  if (direction === "LONG") {
    let priorMin = Infinity;
    for (let i = priorStart; i <= n - 3; i++) {
      if (triggerCandles[i].low < priorMin) priorMin = triggerCandles[i].low;
    }
    if (Number.isFinite(priorMin) && Math.min(c.low, prev.low) < priorMin) {
      sweptPriorMicro = true;
    }
  } else {
    let priorMax = -Infinity;
    for (let i = priorStart; i <= n - 3; i++) {
      if (triggerCandles[i].high > priorMax) priorMax = triggerCandles[i].high;
    }
    if (Number.isFinite(priorMax) && Math.max(c.high, prev.high) > priorMax) {
      sweptPriorMicro = true;
    }
  }

  // Inducement 2 (Gated in v4.1): Causal 3-bar FVG tap only in non-chasing discount/premium + fair value zone
  let tappedCausalFvg = false;
  let fvgMid = trigEma20;
  const fvgDiscountOk =
    direction === "LONG"
      ? drPos <= 0.72 && (vwapSnap === null || vwapSnap.distFromFairValueSigma <= 1.25)
      : drPos >= 0.28 && (vwapSnap === null || vwapSnap.distFromFairValueSigma >= -1.25);

  if (fvgDiscountOk) {
    const fvgStart = Math.max(2, n - 12);
    for (let k = n - 3; k >= fvgStart; k--) {
      const b0 = triggerCandles[k - 2];
      const b1 = triggerCandles[k - 1];
      const b2 = triggerCandles[k];
      if (
        !isBarQualityAcceptable(b0, minComp) ||
        !isBarQualityAcceptable(b1, minComp) ||
        !isBarQualityAcceptable(b2, minComp)
      ) {
        continue;
      }
      if (direction === "LONG") {
        const fvgLow = b0.high;
        const fvgHigh = b2.low;
        if (fvgHigh - fvgLow < 0.05 * trigAtr) continue;
        let broken = false;
        for (let m = k + 1; m <= n - 2; m++) {
          if (triggerCandles[m].close < fvgLow) {
            broken = true;
            break;
          }
        }
        if (broken) continue;
        if (recentLow <= fvgHigh && c.close > fvgLow) {
          tappedCausalFvg = true;
          fvgMid = roundToTick((fvgLow + fvgHigh) / 2, tickSize);
          break;
        }
      } else {
        const fvgHigh = b0.low;
        const fvgLow = b2.high;
        if (fvgHigh - fvgLow < 0.05 * trigAtr) continue;
        let broken = false;
        for (let m = k + 1; m <= n - 2; m++) {
          if (triggerCandles[m].close > fvgHigh) {
            broken = true;
            break;
          }
        }
        if (broken) continue;
        if (recentHigh >= fvgLow && c.close < fvgHigh) {
          tappedCausalFvg = true;
          fvgMid = roundToTick((fvgLow + fvgHigh) / 2, tickSize);
          break;
        }
      }
    }
  }

  const wickBounceOffEma20 =
    !disableP1Wick &&
    (direction === "LONG"
      ? lowerWickRatio >= 0.3 && Math.min(c.low, prev.low) <= trigEma20 + 0.25 * trigAtr
      : upperWickRatio >= 0.3 && Math.max(c.high, prev.high) >= trigEma20 - 0.25 * trigAtr);

  if (!sweptPriorMicro && !tappedCausalFvg && !wickBounceOffEma20) {
    return null;
  }

  const swing3Extreme =
    direction === "LONG"
      ? Math.min(c.low, prev.low, prev2.low)
      : Math.max(c.high, prev.high, prev2.high);
  const rawStopLoss =
    direction === "LONG" ? swing3Extreme - 0.4 * trigAtr : swing3Extreme + 0.4 * trigAtr;
  const proofTag = sweptPriorMicro
    ? "P1_SWEEP_EMA20_PULLBACK"
    : tappedCausalFvg
      ? "P1_FVG_EMA20_PULLBACK"
      : "P1_WICK_EMA20_PULLBACK";

  return {
    playbookId: "TREND_VALUE_PULLBACK",
    direction,
    magnetKind: proofTag,
    magnetAnchorPrice: roundToTick(tappedCausalFvg && !sweptPriorMicro ? fvgMid : trigEma20, tickSize),
    rawStopLoss: roundToTick(rawStopLoss, tickSize),
    maxStopAtrMult: 2.4,
    sweepExtreme: swing3Extreme,
    shiftLevel: roundToTick(direction === "LONG" ? prev.high : prev.low, tickSize),
    reclaimedPriorBoundary: true,
    reasonPrefix: proofTag,
  };
}

function detectV41SessionBos(params: {
  instrument: Instrument;
  direction: Direction;
  barTimeMs: number;
  triggerCandles: readonly Candle[];
  trigEma20: number;
  trigAtr: number;
  adrUsedPct: number;
  tickSize: number;
}): V41Draft | null {
  const {
    instrument,
    direction,
    barTimeMs,
    triggerCandles,
    trigEma20,
    trigAtr,
    adrUsedPct,
    tickSize,
  } = params;
  const d = new Date(barTimeMs);
  const utcMin = d.getUTCHours() * 60 + d.getUTCMinutes();
  const inMomentumWindow =
    instrument === "XAUUSD"
      ? (utcMin >= 7 * 60 && utcMin < 11 * 60 + 30) ||
        (utcMin >= 12 * 60 + 30 && utcMin < 17 * 60)
      : utcMin >= 6 * 60 && utcMin < 22 * 60;
  if (!inMomentumWindow || adrUsedPct > 0.8) return null;

  const n = triggerCandles.length;
  if (n < 12) return null;
  const c = triggerCandles[n - 1];
  const prev = triggerCandles[n - 2];
  const geom = getCandleGeometry(c);

  let boxHigh = -Infinity;
  let boxLow = Infinity;
  for (let i = n - 9; i <= n - 2; i++) {
    if (triggerCandles[i].high > boxHigh) boxHigh = triggerCandles[i].high;
    if (triggerCandles[i].low < boxLow) boxLow = triggerCandles[i].low;
  }
  const boxHeight = boxHigh - boxLow;
  if (!Number.isFinite(boxHeight) || boxHeight <= 0 || boxHeight > 2.4 * trigAtr) {
    return null;
  }
  if (geom.bodyRatio < 0.6 || geom.body < 0.55 * trigAtr) return null;

  if (direction === "LONG") {
    if (c.close <= c.open || c.close <= boxHigh || c.close <= trigEma20) return null;
    if (c.close - trigEma20 > 1.65 * trigAtr) return null;
  } else {
    if (c.close >= c.open || c.close >= boxLow || c.close >= trigEma20) return null;
    if (trigEma20 - c.close > 1.65 * trigAtr) return null;
  }

  const extreme2 =
    direction === "LONG" ? Math.min(c.low, prev.low) : Math.max(c.high, prev.high);
  const boundaryLevel = direction === "LONG" ? boxHigh : boxLow;

  return {
    playbookId: "SESSION_BOS_CONTINUATION",
    direction,
    magnetKind: "P2_SCALP_SESSION_BOS",
    magnetAnchorPrice: roundToTick(boundaryLevel, tickSize),
    rawStopLoss: roundToTick(
      direction === "LONG" ? extreme2 - 0.3 * trigAtr : extreme2 + 0.3 * trigAtr,
      tickSize
    ),
    maxStopAtrMult: 2.2,
    sweepExtreme: extreme2,
    shiftLevel: roundToTick(boundaryLevel, tickSize),
    reclaimedPriorBoundary: true,
    reasonPrefix: `P2_BOS_BOX (${(boxHeight / trigAtr).toFixed(2)} ATR box)`,
  };
}

function detectV41RangeSweep(params: {
  triggerCandles: readonly Candle[];
  activeMagnets: readonly MagnetLevel[];
  trigAtr: number;
  tickSize: number;
  drPos: number;
  blockWrongSideRangeFade?: boolean;
}): V41Draft | null {
  const {
    triggerCandles,
    activeMagnets,
    trigAtr,
    tickSize,
    drPos,
    blockWrongSideRangeFade = false,
  } = params;
  const n = triggerCandles.length;
  if (n < 26) return null;
  const c = triggerCandles[n - 1];
  const geom = getCandleGeometry(c);
  if (geom.range <= 0 || geom.body < 0.25 * trigAtr) return null;

  const lowerWickRatio = geom.lowerWick / geom.range;
  const upperWickRatio = geom.upperWick / geom.range;
  const closePosInRange = (c.close - c.low) / geom.range;

  let drHigh = -Infinity;
  let drLow = Infinity;
  for (let i = n - 25; i <= n - 2; i++) {
    if (triggerCandles[i].high > drHigh) drHigh = triggerCandles[i].high;
    if (triggerCandles[i].low < drLow) drLow = triggerCandles[i].low;
  }

  const upperBounds: { label: string; price: number; priority: number }[] = [];
  const lowerBounds: { label: string; price: number; priority: number }[] = [];
  for (const m of activeMagnets) {
    if (m.mitigated) continue;
    if (m.side === "HIGH") upperBounds.push({ label: m.kind, price: m.price, priority: 2 });
    else lowerBounds.push({ label: m.kind, price: m.price, priority: 2 });
  }
  if (Number.isFinite(drHigh)) upperBounds.push({ label: "DR24_HIGH", price: drHigh, priority: 1 });
  if (Number.isFinite(drLow)) lowerBounds.push({ label: "DR24_LOW", price: drLow, priority: 1 });

  const shortSideAllowed = !blockWrongSideRangeFade || drPos >= 0.35;
  const longSideAllowed = !blockWrongSideRangeFade || drPos <= 0.65;

  if (
    shortSideAllowed &&
    c.close < c.open &&
    ((closePosInRange <= 0.35 && upperWickRatio >= 0.3) || geom.bodyRatio >= 0.55)
  ) {
    const sorted = [...upperBounds].sort((a, b) => b.priority - a.priority || b.price - a.price);
    for (const bound of sorted) {
      const turtle = validateTurtleSoupSweep({
        candles: triggerCandles,
        direction: "SHORT",
        levelPrice: bound.price,
        atr: trigAtr,
        minPierceAtr: 0.05,
      });
      if (turtle.valid) {
        return {
          playbookId: "RANGE_SWEEP_REVERSION",
          direction: "SHORT",
          magnetKind: `P3_RANGE_${bound.label}`,
          magnetAnchorPrice: roundToTick(bound.price, tickSize),
          rawStopLoss: roundToTick(turtle.sweptBeyondLevel + 0.4 * trigAtr, tickSize),
          maxStopAtrMult: 2.4,
          sweepExtreme: turtle.sweptBeyondLevel,
          shiftLevel: roundToTick(bound.price, tickSize),
          reclaimedPriorBoundary: true,
          reasonPrefix: `P3_RANGE_SHORT (${bound.label})`,
        };
      }
    }
  }

  if (
    longSideAllowed &&
    c.close > c.open &&
    ((closePosInRange >= 0.65 && lowerWickRatio >= 0.3) || geom.bodyRatio >= 0.55)
  ) {
    const sorted = [...lowerBounds].sort((a, b) => b.priority - a.priority || a.price - b.price);
    for (const bound of sorted) {
      const turtle = validateTurtleSoupSweep({
        candles: triggerCandles,
        direction: "LONG",
        levelPrice: bound.price,
        atr: trigAtr,
        minPierceAtr: 0.05,
      });
      if (turtle.valid) {
        return {
          playbookId: "RANGE_SWEEP_REVERSION",
          direction: "LONG",
          magnetKind: `P3_RANGE_${bound.label}`,
          magnetAnchorPrice: roundToTick(bound.price, tickSize),
          rawStopLoss: roundToTick(turtle.sweptBeyondLevel - 0.4 * trigAtr, tickSize),
          maxStopAtrMult: 2.4,
          sweepExtreme: turtle.sweptBeyondLevel,
          shiftLevel: roundToTick(bound.price, tickSize),
          reclaimedPriorBoundary: true,
          reasonPrefix: `P3_RANGE_LONG (${bound.label})`,
        };
      }
    }
  }

  return null;
}

export type V41EvalResult =
  | { status: "SIGNAL"; dossier: TradeDossier; candidate: CandidateAuditRecord }
  | { status: "REJECTED"; candidate: CandidateAuditRecord }
  | { status: "NONE" };

/**
 * Pure Layer 3 V4.1 Multi-Playbook 5m Engine.
 * Integrates causal Session VWAP/TWAP, ADX/CHOP regime matching, RVOL/climax guard,
 * split playbook conviction rubric, dealing-range chase caps, RSI divergence bonus,
 * and configurable target modes (FIXED_1_25, FIXED_1_50, SPLIT_1_25_AND_2_25).
 */
export function evaluateV41MultiPlaybookSetup(params: {
  instrument: Instrument;
  profile: ModeProfile;
  nowMs: number;
  classification: CausalRegimeClassification;
  triggerCandles: readonly Candle[];
  activeMagnets: readonly MagnetLevel[];
  costs: CostModel;
  liveSpread?: number;
  adr10: number | null;
  currentDayHigh: number | null;
  currentDayLow: number | null;
  lastSignalTime: number | null;
  psychTracker: DeskPsychologyTracker;
  vwapSnap: SessionVwapSnapshot | null;
  strategyOverrides?: StrategyExperimentConfig;
}): V41EvalResult {
  const {
    instrument,
    profile,
    nowMs,
    classification,
    triggerCandles,
    activeMagnets,
    costs,
    liveSpread,
    adr10,
    currentDayHigh,
    currentDayLow,
    lastSignalTime,
    psychTracker,
    vwapSnap,
    strategyOverrides,
  } = params;

  if (
    !classification.regime.allowed ||
    classification.executionRegime === "TRANSITION_CHOP" ||
    classification.executionRegime === "UNTRADEABLE_NOISE"
  ) {
    return { status: "NONE" };
  }

  const n = triggerCandles.length;
  if (n < 52) return { status: "NONE" };

  const bar = triggerCandles[n - 1];
  const prevBar = triggerCandles[n - 2];
  if (!bar || !prevBar) return { status: "NONE" };

  const minComp = strategyOverrides?.minBarCompleteness ?? 0.8;
  if (!isBarQualityAcceptable(bar, minComp) || !isBarQualityAcceptable(prevBar, minComp)) {
    return { status: "NONE" };
  }

  if (lastSignalTime !== null && bar.time - lastSignalTime < 2 * TF_MS[profile.triggerTf]) {
    return { status: "NONE" };
  }

  const trigAtr = getLatestAtr(triggerCandles, 14);
  const trigEma20 = getLatestEma(triggerCandles, 20);
  const trigEma50 = getLatestEma(triggerCandles, 50);
  if (!trigAtr || trigAtr <= 0 || trigEma20 === null || trigEma50 === null) {
    return { status: "NONE" };
  }

  const enabledPlaybooks = new Set<PlaybookId>(
    strategyOverrides?.enabledPlaybooks && strategyOverrides.enabledPlaybooks.length > 0
      ? strategyOverrides.enabledPlaybooks
      : V4_1_DEFAULT_PLAYBOOKS
  );
  const requireMatch = strategyOverrides?.requireRegimePlaybookMatch ?? true;
  const disableP1Wick = strategyOverrides?.disableP1Wick ?? true;

  const drMetrics = computeDealingRangeMetrics(triggerCandles, bar.close, 24);
  const adrUsedPct =
    adr10 !== null &&
    adr10 > 0 &&
    currentDayHigh !== null &&
    currentDayLow !== null
      ? Math.max(0, (currentDayHigh - currentDayLow) / adr10)
      : 0;

  const trendMinBodyRatio = strategyOverrides?.trendMinBodyRatio ?? 0;
  const blockWrongSideRangeFade = Boolean(strategyOverrides?.blockWrongSideRangeFade);

  let draft: V41Draft | null = null;
  if (
    classification.executionRegime === "TREND_BULL" ||
    classification.executionRegime === "TREND_BEAR"
  ) {
    const dir: Direction =
      classification.executionRegime === "TREND_BULL" ? "LONG" : "SHORT";
    if (enabledPlaybooks.has("TREND_VALUE_PULLBACK")) {
      draft = detectV41TrendPullback({
        direction: dir,
        triggerCandles,
        trigEma20,
        trigEma50,
        trigAtr,
        minComp,
        tickSize: costs.tickSize,
        disableP1Wick,
        vwapSnap,
        drPos: drMetrics.drPos,
        trendMinBodyRatio,
      });
    }
    if (!draft && enabledPlaybooks.has("SESSION_BOS_CONTINUATION")) {
      draft = detectV41SessionBos({
        instrument,
        direction: dir,
        barTimeMs: nowMs,
        triggerCandles,
        trigEma20,
        trigAtr,
        adrUsedPct,
        tickSize: costs.tickSize,
      });
    }
    if (!draft && !requireMatch && enabledPlaybooks.has("RANGE_SWEEP_REVERSION")) {
      draft = detectV41RangeSweep({
        triggerCandles,
        activeMagnets,
        trigAtr,
        tickSize: costs.tickSize,
        drPos: drMetrics.drPos,
        blockWrongSideRangeFade,
      });
    }
  } else if (classification.executionRegime === "CLEAN_RANGE") {
    if (enabledPlaybooks.has("RANGE_SWEEP_REVERSION")) {
      draft = detectV41RangeSweep({
        triggerCandles,
        activeMagnets,
        trigAtr,
        tickSize: costs.tickSize,
        drPos: drMetrics.drPos,
        blockWrongSideRangeFade,
      });
    }
  }

  if (!draft) return { status: "NONE" };

  const {
    playbookId,
    direction,
    magnetKind,
    magnetAnchorPrice,
    rawStopLoss,
    maxStopAtrMult,
    sweepExtreme,
    shiftLevel,
    reclaimedPriorBoundary,
  } = draft;

  const geom = getCandleGeometry(bar);
  const barRangeAtr = geom.range / trigAtr;
  const entryModel = strategyOverrides?.entryModel ?? "MARKET_NEXT_OPEN";
  const impulseThreshold = strategyOverrides?.hybridImpulseAtrThreshold ?? 1.5;

  let entry = roundToTick(bar.close, costs.tickSize);
  let entryType: "MARKET" | "LIMIT" = "MARKET";

  if (entryModel === "LIMIT_BODY_MIDPOINT") {
    const mid = roundToTick((bar.open + bar.close) / 2, costs.tickSize);
    const validMid =
      direction === "LONG"
        ? rawStopLoss < mid && mid < bar.close
        : bar.close < mid && mid < rawStopLoss;
    if (validMid) {
      entry = mid;
      entryType = "LIMIT";
    }
  } else if (entryModel === "HYBRID_CHASE_CAP" && barRangeAtr > impulseThreshold && barRangeAtr <= 2.6) {
    const impulseBody = Math.max(Math.abs(bar.close - bar.open), 0.4 * geom.range);
    const tightPullback = roundToTick(
      direction === "LONG" ? bar.close - 0.35 * impulseBody : bar.close + 0.35 * impulseBody,
      costs.tickSize
    );
    const validTight =
      direction === "LONG"
        ? rawStopLoss < tightPullback && tightPullback < bar.close
        : bar.close < tightPullback && tightPullback < rawStopLoss;
    if (validTight) {
      entry = tightPullback;
      entryType = "LIMIT";
    }
  }

  const { spread, roundTripCost: effectiveRoundTripCost } = estimateRoundTripCost(
    instrument,
    entry,
    costs,
    liveSpread,
    entryType
  );

  const minStopDist = Math.max(0.75 * trigAtr, 3.5 * effectiveRoundTripCost);
  const maxStopDist = maxStopAtrMult * trigAtr;
  let stopLoss = rawStopLoss;
  let grossRisk = direction === "LONG" ? entry - stopLoss : stopLoss - entry;
  if (grossRisk > 0 && grossRisk < minStopDist) {
    stopLoss = roundToTick(
      direction === "LONG" ? entry - minStopDist : entry + minStopDist,
      costs.tickSize
    );
    grossRisk = direction === "LONG" ? entry - stopLoss : stopLoss - entry;
  }

  const candidateId = `V41_${playbookId}_${instrument}_${profile.mode}_${direction}_${bar.time}`;
  const mkCandidate = (
    status: CandidateAuditRecord["status"],
    reasonDetail: string,
    bestNetRR?: number,
    opposingMagnetCount?: number,
    dossierId?: string,
    psychBlockReason?: NonNullable<CandidateAuditRecord["metrics"]>["psychBlockReason"]
  ): CandidateAuditRecord => ({
    id: candidateId,
    instrument,
    mode: profile.mode,
    direction,
    armedAt: prevBar.time,
    resolvedAt: bar.time,
    magnetKind,
    magnetPrice: magnetAnchorPrice,
    sweepExtreme,
    shiftLevel,
    session: classification.regime.session,
    htfBias: classification.bias,
    atrRatio: classification.regime.atrRatio,
    slotsElapsed: 1,
    status,
    reasonDetail,
    playbookId,
    metrics: {
      triggerClose: bar.close,
      bodyRatio: Number(geom.bodyRatio.toFixed(3)),
      grossRisk: Number(grossRisk.toFixed(4)),
      minStopDist: Number(minStopDist.toFixed(4)),
      maxStopDist: Number(maxStopDist.toFixed(4)),
      roundTripCost: Number(effectiveRoundTripCost.toFixed(4)),
      bestNetRR,
      opposingMagnetCount,
      ...(psychBlockReason ? { psychBlockReason } : {}),
    },
    dossierId,
  });

  if (grossRisk <= 0 || grossRisk < minStopDist * 0.98) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "REJECTED_STOP_TOO_TIGHT",
        `${playbookId} stop dist ${grossRisk.toFixed(2)} < min ${minStopDist.toFixed(2)}`
      ),
    };
  }
  if (grossRisk > maxStopDist) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "REJECTED_STOP_TOO_WIDE",
        `${playbookId} stop dist ${grossRisk.toFixed(2)} > max ${maxStopDist.toFixed(2)}`
      ),
    };
  }

  // Participation & Exhaustion-Climax Gate
  const participation = evaluateParticipation({
    candles: triggerCandles,
    direction,
    atr: trigAtr,
  });
  if (participation.isExhaustionClimaxBar) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "BLOCKED_BY_PSYCHOLOGY_GUARD",
        `V4.1 Climax Trap: ${participation.reason}`,
        undefined,
        0,
        undefined,
        "PSYCH_CLIMAX_CANDLE_TRAP"
      ),
    };
  }

  // Asymmetric Dealing-Range chasing cap on Trend Pullbacks
  const symmetricCap =
    strategyOverrides?.trendDealingRangeMaxChasing === undefined
      ? 0.85
      : strategyOverrides.trendDealingRangeMaxChasing;
  const longMaxDrPos =
    strategyOverrides?.trendLongMaxDrPos !== undefined
      ? strategyOverrides.trendLongMaxDrPos
      : symmetricCap;
  const shortMinDrPos =
    strategyOverrides?.trendShortMinDrPos !== undefined
      ? strategyOverrides.trendShortMinDrPos
      : symmetricCap === null
        ? null
        : Number((1 - symmetricCap).toFixed(3));
  const drChasingViolated =
    playbookId !== "RANGE_SWEEP_REVERSION" &&
    ((direction === "LONG" && longMaxDrPos !== null && drMetrics.drPos > longMaxDrPos) ||
      (direction === "SHORT" && shortMinDrPos !== null && drMetrics.drPos < shortMinDrPos));
  if (drChasingViolated) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "BLOCKED_BY_PSYCHOLOGY_GUARD",
        `Trend chasing violation: ${direction} at DR ${(drMetrics.drPos * 100).toFixed(0)}% (limit ${direction === "LONG" ? `<=${((longMaxDrPos ?? 1) * 100).toFixed(0)}%` : `>=${((shortMinDrPos ?? 0) * 100).toFixed(0)}%`})`,
        undefined,
        0,
        undefined,
        "PSYCH_PREMIUM_DISCOUNT_VIOLATION"
      ),
    };
  }

  // Target mode resolution
  const targetMode: V4TargetMode = strategyOverrides?.targetMode ?? "FIXED_1_25";
  let targetR =
    targetMode === "FIXED_1_50"
      ? 1.5
      : targetMode === "SPLIT_1_25_AND_2_25"
        ? 2.25
        : strategyOverrides?.targetNetRR ?? 1.25;
  if (playbookId === "RANGE_SWEEP_REVERSION" && targetMode !== "SPLIT_1_25_AND_2_25") {
    targetR = Math.min(targetR, 1.5);
  }

  const rewardForR = (rMult: number) =>
    (grossRisk + effectiveRoundTripCost) * rMult + effectiveRoundTripCost;

  let chosenTarget = roundToTick(
    direction === "LONG" ? entry + rewardForR(targetR) : entry - rewardForR(targetR),
    costs.tickSize
  );
  let tp1Price: number | undefined;
  let tp1Fraction: number | undefined;
  let runnerBeOffsetR: number | undefined;

  if (targetMode === "SPLIT_1_25_AND_2_25") {
    tp1Price = roundToTick(
      direction === "LONG" ? entry + rewardForR(1.25) : entry - rewardForR(1.25),
      costs.tickSize
    );
    tp1Fraction = 0.5;
    runnerBeOffsetR = 0.05;
  }

  let targetLabel =
    targetMode === "SPLIT_1_25_AND_2_25"
      ? `Split 1.25R / 2.25R`
      : `${playbookId === "RANGE_SWEEP_REVERSION" ? "Range" : playbookId === "SESSION_BOS_CONTINUATION" ? "BOS" : "Value"} ${targetR.toFixed(2)}R`;

  // Opposing magnet wall check (hardBlockOpposingWallR ablation: 0 / 0.25 / 0.30)
  const hardWallR = strategyOverrides?.hardBlockOpposingWallR ?? 0.25;
  const wall = evaluateOpposingMagnetWall({
    direction,
    entryPrice: entry,
    grossRisk,
    roundTripCost: effectiveRoundTripCost,
    triggerAtr: trigAtr,
    activeMagnets,
  });

  let softMagnetWarning: string | undefined;
  let convictionPenalty = 0;

  if (wall.nearestMagnet && wall.opposingWallDistR !== null) {
    if (hardWallR > 0 && wall.opposingWallDistR < hardWallR) {
      return {
        status: "REJECTED",
        candidate: mkCandidate(
          "REJECTED_BLOCKED_BY_OPPOSING_MAGNET",
          `Hard wall: ${wall.nearestMagnet.kind} @ ${wall.nearestMagnet.price.toFixed(2)} only ${wall.opposingWallDistR.toFixed(2)}R away (< ${hardWallR.toFixed(2)}R)`,
          wall.opposingWallDistR,
          1
        ),
      };
    }

    const magnetBetweenEntryAndTp =
      direction === "LONG"
        ? wall.nearestMagnet.price <= chosenTarget
        : wall.nearestMagnet.price >= chosenTarget;
    const minFrontRunR = strategyOverrides?.minNetRROverride ?? 1.05;

    if (magnetBetweenEntryAndTp && wall.frontRunPrice !== null && wall.frontRunNetR !== null) {
      if (wall.frontRunNetR >= minFrontRunR) {
        chosenTarget = roundToTick(wall.frontRunPrice, costs.tickSize);
        if (tp1Price !== undefined) {
          const tp1Between =
            direction === "LONG" ? tp1Price >= chosenTarget : tp1Price <= chosenTarget;
          if (tp1Between) {
            tp1Price = undefined;
            tp1Fraction = undefined;
          }
        }
        targetLabel = `Front-Run ${wall.nearestMagnet.kind} (${wall.frontRunNetR.toFixed(2)}R)`;
      } else {
        const isMajorDaily =
          wall.nearestMagnet.kind === "PDH" || wall.nearestMagnet.kind === "PDL";
        if (isMajorDaily && wall.frontRunNetR < 0.65) {
          return {
            status: "REJECTED",
            candidate: mkCandidate(
              "REJECTED_BLOCKED_BY_OPPOSING_MAGNET",
              `Unmitigated ${wall.nearestMagnet.kind} @ ${wall.nearestMagnet.price.toFixed(2)} blocks path at ${Math.max(0, wall.frontRunNetR).toFixed(2)}R < 0.65R`,
              Number(wall.frontRunNetR.toFixed(2)),
              1
            ),
          };
        }
        if (strategyOverrides?.softOpposingMagnetHandling === false) {
          return {
            status: "REJECTED",
            candidate: mkCandidate(
              "REJECTED_BLOCKED_BY_OPPOSING_MAGNET",
              `Opposing ${wall.nearestMagnet.kind} (${wall.frontRunNetR.toFixed(2)}R < ${minFrontRunR.toFixed(2)}R)`,
              Number(wall.frontRunNetR.toFixed(2)),
              1
            ),
          };
        }
        softMagnetWarning = `Nearby opposing ${wall.nearestMagnet.kind} (${Math.max(0, wall.frontRunNetR).toFixed(2)}R)`;
        convictionPenalty = -8;
      }
    }
  }

  const grossReward = direction === "LONG" ? chosenTarget - entry : entry - chosenTarget;
  const grossRR = grossReward / grossRisk;
  const netRR =
    (grossReward - effectiveRoundTripCost) / (grossRisk + effectiveRoundTripCost);
  const minAcceptedNetRR = strategyOverrides?.minNetRROverride ?? 1.05;

  if (netRR < minAcceptedNetRR) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "REJECTED_NET_RR_TOO_LOW",
        `${playbookId} Net R:R ${netRR.toFixed(2)} < min ${minAcceptedNetRR.toFixed(2)}`,
        Number(netRR.toFixed(2)),
        wall.nearestMagnet ? 1 : 0
      ),
    };
  }

  const enableGuards = strategyOverrides?.enablePsychologyGuards ?? true;
  const psychResult = psychTracker.evaluateGate({
    nowMs,
    instrument,
    direction,
    entryPrice: entry,
    triggerBar: bar,
    m15Candles: triggerCandles,
    ema20: trigEma20,
    atr15m: trigAtr,
    adr10,
    currentDayHigh,
    currentDayLow,
    trendStack: classification.trendStackLabel,
    setupArchetype: playbookId,
    reclaimedPriorBoundary,
    enableGuards,
    fridayCutoffUtcHour: strategyOverrides?.fridayCutoffUtcHour ?? 17,
    magnetPrice: magnetAnchorPrice,
    sameZonePostLossCooldownMinutes:
      strategyOverrides?.sameZonePostLossCooldownMinutes ?? 60,
  });

  if (!psychResult.allowed) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "BLOCKED_BY_PSYCHOLOGY_GUARD",
        psychResult.detail,
        Number(netRR.toFixed(2)),
        wall.nearestMagnet ? 1 : 0,
        undefined,
        psychResult.reason
      ),
    };
  }

  // Strictly causal RSI(14) divergence bonus (+6 pts) ONLY for RANGE_SWEEP_REVERSION
  const rsiDiv =
    playbookId === "RANGE_SWEEP_REVERSION" &&
    (strategyOverrides?.enableRsiDivergenceBonus ?? true)
      ? detectCausalRsiDivergence(triggerCandles, 40, 2, 2)
      : null;
  const rsiBonus = Boolean(
    rsiDiv &&
      ((direction === "LONG" && rsiDiv.bullishDiv) ||
        (direction === "SHORT" && rsiDiv.bearishDiv))
  );

  const { setupGrade, convictionScore, deskRecommendation, gradeReasons } =
    scoreTradeConviction({
      direction,
      bias: classification.bias,
      session: classification.regime.session,
      bodyRatio: geom.bodyRatio,
      netRR,
      atrRatio: classification.regime.atrRatio,
      isExternalSweep: playbookId === "RANGE_SWEEP_REVERSION",
      entryType,
      isMtfAligned1h15m: playbookId !== "RANGE_SWEEP_REVERSION",
      dealingRangePos: drMetrics.drPos,
      ema20DistAtr: psychResult.context.ema20DistAtr,
      adrUsedPct: psychResult.context.adrUsedPct,
      setupArchetype: playbookId,
      mentalState: psychResult.mentalState,
      playbookId,
      executionRegime: classification.executionRegime,
      convictionPenalty,
      softMagnetWarning,
      fairValueSigma: vwapSnap?.distFromFairValueSigma,
      rsiDivergenceBonus: rsiBonus,
      autoApprovePolicy: strategyOverrides?.autoApprovePolicy,
    });

  const limitExpiryBars = strategyOverrides?.limitExpiryTriggerBars ?? 2;
  const limitExpiryMinutes = limitExpiryBars * (TF_MS[profile.triggerTf] / 60_000);

  const fvTag = vwapSnap
    ? `${vwapSnap.fairValueBasis} ${vwapSnap.distFromFairValueSigma >= 0 ? "+" : ""}${vwapSnap.distFromFairValueSigma.toFixed(2)}σ`
    : "FV N/A";
  const notes: string[] = [
    `v4.1 ${playbookId} (${classification.trendStackLabel})`,
    `${profile.triggerTf} body ${(geom.bodyRatio * 100).toFixed(0)}% • ${entryType} • ${fvTag} • DR ${(drMetrics.drPos * 100).toFixed(0)}%`,
    `ADR ${(psychResult.context.adrUsedPct * 100).toFixed(0)}% • EMA20 ${psychResult.context.ema20DistAtr >= 0 ? "+" : ""}${psychResult.context.ema20DistAtr.toFixed(2)} ATR${participation.rvol !== null ? ` • RVOL ${participation.rvol.toFixed(2)}x` : ""}`,
    `Grade ${setupGrade} (${convictionScore}/100 • ${deskRecommendation})`,
  ];
  if (rsiBonus && rsiDiv) notes.push(`Confluence: ${rsiDiv.detail}`);
  if (softMagnetWarning) notes.push(`Warning: ${softMagnetWarning}`);

  const dossierId = `DOS_V41_${playbookId}_${instrument}_${direction}_${bar.time}`;
  const dossier: TradeDossier = {
    id: dossierId,
    createdAt: bar.time,
    instrument,
    mode: profile.mode,
    direction,
    setupTimeframe: "15m",
    triggerTimeframe: "5m",
    magnetSwept: magnetKind,
    magnetPrice: magnetAnchorPrice,
    htfBias: classification.bias,
    session: classification.regime.session,
    atrRatio: Number((classification.regime.atrRatio ?? 1).toFixed(2)),
    intendedEntry: entry,
    stopLoss,
    takeProfit: chosenTarget,
    targetLabel,
    liveSpread: Number(spread.toFixed(4)),
    estimatedRoundTripCost: Number(effectiveRoundTripCost.toFixed(4)),
    grossRR: Number(grossRR.toFixed(2)),
    netRR: Number(netRR.toFixed(2)),
    riskPct: profile.riskPct,
    triggerCandleTime: bar.time,
    notes,
    decision: "PENDING",
    outcome: "OPEN",
    ...(entryType === "LIMIT"
      ? { entryType: "LIMIT" as const, limitExpiryMinutes }
      : { entryType: "MARKET" as const }),
    setupGrade,
    convictionScore,
    deskRecommendation,
    gradeReasons,
    setupArchetype: playbookId,
    playbookId,
    executionRegime: classification.executionRegime,
    ...(softMagnetWarning ? { softMagnetWarning } : {}),
    ...(convictionPenalty !== 0 ? { convictionPenalty } : {}),
    ...(vwapSnap
      ? {
          fairValueBasis: vwapSnap.fairValueBasis,
          fairValueSigma: vwapSnap.distFromFairValueSigma,
          fairValueBand: vwapSnap.fairValueBand,
        }
      : {}),
    dealingRangePos: drMetrics.drPos,
    dealingRangeBucket: drMetrics.dealingRangeBucket,
    rsiDivergence: rsiBonus && rsiDiv ? rsiDiv.signal : null,
    ...(tp1Price !== undefined
      ? { tp1Price, tp1Fraction, runnerBeOffsetR }
      : {}),
    targetMode,
    ...(wall.opposingWallDistR !== null ? { softMagnetWallR: wall.opposingWallDistR } : {}),
    psychologyContext: {
      ...psychResult.context,
      dealingRangePos: drMetrics.drPos,
    },
  };

  return {
    status: "SIGNAL",
    dossier,
    candidate: mkCandidate(
      "CONFIRMED_SIGNAL",
      `v4.1 Confirmed ${direction} ${playbookId} targeting ${targetLabel} (Net 1:${netRR.toFixed(2)}, Grade ${setupGrade})`,
      Number(netRR.toFixed(2)),
      wall.nearestMagnet ? 1 : 0,
      dossierId
    ),
  };
}
