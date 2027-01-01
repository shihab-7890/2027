import { scoreTradeConviction } from "./conviction";
import { computeHtfTideState, evaluateHtfTideFilter } from "./htfTide";
import {
  estimateRoundTripCost,
  getCandleGeometry,
  getLatestAtr,
  getLatestEma,
  roundToTick,
} from "./indicators";
import {
  isFridayCutoffActive,
  type DeskPsychologyTracker,
} from "./psychology-guard";
import { evaluateLbmaFixGuard } from "./lbma-guard";
import { evaluateLiquidityTrap } from "./liquidity-trap";
import { evaluateMacroNewsBlackout } from "./macro-calendar";
import {
  classifyMarketBehaviour,
  extractConfirmedSwings,
  isPlaybookCompatibleWithBehaviour,
} from "./market-behaviour";
import { isXauMarketClosedUtc } from "./regime-gate";
import type { StructuralOpportunityKey } from "./reentry-control";
import { isBarQualityAcceptable } from "./ring-buffer";
import { getLatestConfirmedSwingStop, isUsMacro0830EtWindowIntl } from "./sim-helpers";
import {
  resolveCostModelForPreset,
  TF_MS,
  type Candle,
  type CandidateAuditRecord,
  type CostModel,
  type DeskPsychologyConfig,
  type Direction,
  type ExecutionRegime,
  type Instrument,
  type LiquidityTrapAssessment,
  type MagnetLevel,
  type MarketBehaviourReport,
  type MarketBias,
  type ModeProfile,
  type Phase3DecisionExplanation,
  type PlaybookId,
  type ReentryClassification,
  type RegimeStatus,
  type SessionTag,
  type StrategyExperimentConfig,
  type TradeDossier,
  type TradingMode,
} from "./types";

export const ALL_V4_PLAYBOOKS: readonly PlaybookId[] = [
  "TREND_VALUE_PULLBACK",
  "SESSION_BOS_CONTINUATION",
  "RANGE_SWEEP_REVERSION",
];

export const V4_SCALP_PSYCHOLOGY_CONFIG: DeskPsychologyConfig = {
  maxConsecutiveLosses: 2,
  dailyMaxLossR: 2.0,
  maxDailyTrades: 4,
  dailyProfitTargetStopR: 4.0,
  postLossCooldownMinutes: 45,
  postWinCooldownMinutes: 15,
  maxAdrConsumptionBeforeEntry: 0.85,
  maxDistanceFromEma20Atr: 1.65,
  maxTriggerBarRangeAtr: 2.6,
  fridayHardCutoffUtcHour: 17,
  dealingRangeLookbackBars: 20,
};

export const V4_SWING_PSYCHOLOGY_CONFIG: DeskPsychologyConfig = {
  maxConsecutiveLosses: 2,
  dailyMaxLossR: 2.0,
  maxDailyTrades: 2,
  dailyProfitTargetStopR: 3.5,
  postLossCooldownMinutes: 60,
  postWinCooldownMinutes: 30,
  maxAdrConsumptionBeforeEntry: 0.82,
  maxDistanceFromEma20Atr: 1.55,
  maxTriggerBarRangeAtr: 2.6,
  fridayHardCutoffUtcHour: 17,
  dealingRangeLookbackBars: 20,
};

export function isV4MultiPlaybookModel(scalpModel?: StrategyExperimentConfig["scalpModel"]): boolean {
  return (
    scalpModel === "V4_MULTI_PLAYBOOK_5M" ||
    scalpModel === "V4_MULTI_PLAYBOOK_15M" ||
    scalpModel === "V4_2_PRO_DESK" ||
    scalpModel === "V4_5_PHASE1_ACCURACY" ||
    scalpModel === "V4_5_PHASE1_A_PLUS_ONLY" ||
    scalpModel === "V4_5_COMPOUNDER" ||
    scalpModel === "V4_5_ALL_WEATHER" ||
    scalpModel === "V5_MARKET_INTELLIGENCE" ||
    scalpModel === "C1_SELECTIVE_LIQUIDITY" ||
    scalpModel === "V6_ACCURACY_FIRST"
  );
}

/**
 * Pure causal micro-structure entry confirmation check (B3 / E1).
 * Requires favorable close inside outer 65% of trigger bar, adverse wick <= 35%,
 * and either a break of prior trigger bar extreme OR a decisive 2-bar reclaim.
 */
export function checkConfirmedEntryE1(
  bar: Candle,
  prev: Candle,
  direction: Direction
): { confirmed: boolean; reason: string } {
  const geom = getCandleGeometry(bar);
  if (geom.range <= 0) {
    return { confirmed: false, reason: "Zero-range trigger bar" };
  }
  const closePos = (bar.close - bar.low) / geom.range;
  const upperWickRatio = (bar.high - Math.max(bar.open, bar.close)) / geom.range;
  const lowerWickRatio = (Math.min(bar.open, bar.close) - bar.low) / geom.range;

  if (direction === "LONG") {
    if (bar.close <= bar.open) {
      return { confirmed: false, reason: "E1 LONG requires bullish close" };
    }
    if (closePos < 0.65) {
      return { confirmed: false, reason: `E1 LONG closePos ${(closePos * 100).toFixed(0)}% < 65%` };
    }
    if (upperWickRatio > 0.35) {
      return {
        confirmed: false,
        reason: `E1 LONG upper wick ${(upperWickRatio * 100).toFixed(0)}% > 35%`,
      };
    }
    const brokePrevHigh = bar.close > prev.high;
    const prevMid = (prev.open + prev.close) / 2;
    const twoBarReclaim =
      prev.close > prev.open && bar.close > prevMid && geom.bodyRatio >= 0.45;
    if (!brokePrevHigh && !twoBarReclaim) {
      return {
        confirmed: false,
        reason: "E1 LONG missing prior-high break or 2-bar reclaim",
      };
    }
    return {
      confirmed: true,
      reason: brokePrevHigh ? "E1_CONFIRMED_PREV_HIGH_BREAK" : "E1_CONFIRMED_2BAR_RECLAIM",
    };
  }

  if (bar.close >= bar.open) {
    return { confirmed: false, reason: "E1 SHORT requires bearish close" };
  }
  if (closePos > 0.35) {
    return { confirmed: false, reason: `E1 SHORT closePos ${(closePos * 100).toFixed(0)}% > 35%` };
  }
  if (lowerWickRatio > 0.35) {
    return {
      confirmed: false,
      reason: `E1 SHORT lower wick ${(lowerWickRatio * 100).toFixed(0)}% > 35%`,
    };
  }
  const brokePrevLow = bar.close < prev.low;
  const prevMid = (prev.open + prev.close) / 2;
  const twoBarReclaim =
    prev.close < prev.open && bar.close < prevMid && geom.bodyRatio >= 0.45;
  if (!brokePrevLow && !twoBarReclaim) {
    return {
      confirmed: false,
      reason: "E1 SHORT missing prior-low break or 2-bar reclaim",
    };
  }
  return {
    confirmed: true,
    reason: brokePrevLow ? "E1_CONFIRMED_PREV_LOW_BREAK" : "E1_CONFIRMED_2BAR_RECLAIM",
  };
}

export function getV4PsychologyConfig(
  mode: TradingMode,
  overrides?: Partial<DeskPsychologyConfig>,
  strategyOverrides?: StrategyExperimentConfig
): DeskPsychologyConfig {
  const base = mode === "SCALP" ? V4_SCALP_PSYCHOLOGY_CONFIG : V4_SWING_PSYCHOLOGY_CONFIG;
  return {
    ...base,
    ...(strategyOverrides?.maxDailyTrades !== undefined
      ? { maxDailyTrades: strategyOverrides.maxDailyTrades }
      : {}),
    ...(strategyOverrides?.postWinCooldownMinOverride !== undefined
      ? { postWinCooldownMinutes: strategyOverrides.postWinCooldownMinOverride }
      : {}),
    ...(strategyOverrides?.postLossCooldownMinOverride !== undefined
      ? { postLossCooldownMinutes: strategyOverrides.postLossCooldownMinOverride }
      : {}),
    ...overrides,
  };
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function computeBaselineAtr(candles: readonly Candle[], period = 14, window = 30): number | null {
  if (candles.length < period + 2) return null;
  const atrs: number[] = [];
  const start = Math.max(period + 1, candles.length - window);
  for (let end = start; end <= candles.length; end++) {
    const a = getLatestAtr(candles.slice(0, end), period);
    if (a !== null && a > 0) atrs.push(a);
  }
  return atrs.length > 0 ? median(atrs) : null;
}

function resolveV4SessionTag(utcMin: number): SessionTag {
  if (utcMin < 7 * 60) return "ASIAN";
  if (utcMin < 9 * 60) return "LONDON_OPEN";
  if (utcMin < 12 * 60) return "LONDON_MID";
  if (utcMin < 16 * 60) return "NY_OPEN_OVERLAP";
  if (utcMin < 21 * 60) return "NY_LATE";
  return "OFF_HOURS";
}

export interface V4RegimeClassification {
  executionRegime: ExecutionRegime;
  bias: MarketBias;
  trendStackLabel: string;
  regime: RegimeStatus;
  contextAtr: number | null;
}

/**
 * Pure Layer 1 Causal Regime Classifier for Architecture v4.
 * Runs on context timeframe (15m for SCALP, 1h for SWING) paired with macro anchor (1h / 4h).
 * Strictly zero lookahead.
 */
export function classifyExecutionRegime(params: {
  instrument: Instrument;
  mode: TradingMode;
  barTimeMs: number;
  contextCandles: readonly Candle[];
  macroCandles: readonly Candle[];
  lastTriggerBar: Candle | undefined;
  strategyOverrides?: StrategyExperimentConfig;
}): V4RegimeClassification {
  const {
    instrument,
    mode,
    barTimeMs,
    contextCandles,
    macroCandles,
    lastTriggerBar,
    strategyOverrides,
  } = params;

  const d = new Date(barTimeMs);
  const hour = d.getUTCHours();
  const minute = d.getUTCMinutes();
  const utcMin = hour * 60 + minute;
  const day = d.getUTCDay();
  const session = resolveV4SessionTag(utcMin);
  const minComp = strategyOverrides?.minBarCompleteness ?? 0.8;
  const tfTag = mode === "SCALP" ? "15m/5m" : "1h/15m";

  const makeBlocked = (
    reason: string,
    atr: number | null,
    atrRatio: number | null,
    bias: MarketBias = "NEUTRAL_RANGE",
    label = reason
  ): V4RegimeClassification => ({
    executionRegime: "UNTRADEABLE_NOISE",
    bias,
    trendStackLabel: label,
    contextAtr: atr,
    regime: {
      allowed: false,
      reason,
      session,
      atr,
      atrRatio,
      inNewsBlackout: false,
    },
  });

  if (instrument === "XAUUSD") {
    if (isXauMarketClosedUtc(barTimeMs)) {
      return makeBlocked("XAU_WEEKEND_CLOSED", null, null);
    }
    const friCutoff = strategyOverrides?.fridayCutoffUtcHour ?? 17;
    if (isFridayCutoffActive(barTimeMs, friCutoff)) {
      return makeBlocked(
        `FRIDAY_ROLLOVER_CUTOFF (>= ${friCutoff}:00 UTC)`,
        null,
        null
      );
    }
    // Session window profile (undefined / LEGACY_0630_1730 keeps exact legacy 06:30–17:30 UTC)
    const sessionProfile = strategyOverrides?.sessionProfile ?? "LEGACY_0630_1730";
    if (sessionProfile === "DROP_ASIAN_AND_10Z") {
      const inLondonAm = utcMin >= 420 && utcMin < 600; // 07:00–09:55Z
      const inMainSession = utcMin >= 660 && utcMin < 1020; // 11:00–17:00Z
      if (!inLondonAm && !inMainSession) {
        return makeBlocked("OUTSIDE_XAU_LIQUIDITY (DROP_ASIAN_AND_10Z)", null, null);
      }
    } else if (sessionProfile === "DROP_DEAD_AND_NY_LATE") {
      const inLondonAm = utcMin >= 420 && utcMin < 600; // 07:00–09:55Z
      const inNyCore = utcMin >= 660 && utcMin < 960; // 11:00–16:00Z
      if (!inLondonAm && !inNyCore) {
        return makeBlocked("OUTSIDE_XAU_LIQUIDITY (DROP_DEAD_AND_NY_LATE)", null, null);
      }
    } else if (utcMin < 390 || utcMin >= 1050) {
      // Extended active London + Pre-NY + NY liquidity window: 06:30 - 17:30 UTC
      return makeBlocked("OUTSIDE_XAU_LIQUIDITY (06:30-17:30Z)", null, null);
    }

    if (
      strategyOverrides?.usMacro0830Guard === "SKIP_0825_0845_ET" &&
      isUsMacro0830EtWindowIntl(barTimeMs)
    ) {
      return makeBlocked("US_MACRO_0830_ET_GUARD (08:25-08:45 ET)", null, null);
    }

    if (strategyOverrides?.enableMacroNewsBlackout) {
      const macro = evaluateMacroNewsBlackout(barTimeMs, true);
      if (macro.blocked) {
        return {
          executionRegime: "UNTRADEABLE_NOISE",
          bias: "NEUTRAL_RANGE",
          trendStackLabel: macro.reason,
          contextAtr: null,
          regime: {
            allowed: false,
            reason: macro.reason,
            session,
            atr: null,
            atrRatio: null,
            inNewsBlackout: true,
          },
        };
      }
    }
  } else {
    // BTCUSD active Europe + US liquidity window: 06:00 - 22:00 UTC
    if (utcMin < 360 || utcMin >= 1320) {
      return makeBlocked("OUTSIDE_BTC_LIQUIDITY (06:00-22:00Z)", null, null);
    }
  }

  if (strategyOverrides?.excludeUtcHours?.includes(hour)) {
    return makeBlocked(`EXCLUDED_UTC_HOUR (${hour}Z)`, null, null);
  }

  if (contextCandles.length < 55 || macroCandles.length < 52 || !lastTriggerBar) {
    return makeBlocked("WARMING_UP_INDICATORS", null, null);
  }

  const lastCtx = contextCandles[contextCandles.length - 1];
  if (
    !isBarQualityAcceptable(lastCtx, minComp) ||
    !isBarQualityAcceptable(lastTriggerBar, minComp)
  ) {
    return makeBlocked("REGIME_INCOMPLETE_BAR", null, null);
  }

  const ctxAtr = getLatestAtr(contextCandles, 14);
  const baseAtr = computeBaselineAtr(contextCandles, 14, 30);
  const atrRatio =
    ctxAtr !== null && baseAtr !== null && baseAtr > 0 ? ctxAtr / baseAtr : 1.0;

  if (!ctxAtr || ctxAtr <= 0) {
    return makeBlocked("WARMING_UP_ATR", null, null);
  }

  const ema20Now = getLatestEma(contextCandles, 20);
  const ema20Prev3 = getLatestEma(contextCandles.slice(0, -3), 20);
  const ema50Now = getLatestEma(contextCandles, 50);
  const macroEma50 = getLatestEma(macroCandles, 50);
  const macroAtr = getLatestAtr(macroCandles, 14);
  const macroLast = macroCandles[macroCandles.length - 1];

  if (
    ema20Now === null ||
    ema20Prev3 === null ||
    ema50Now === null ||
    macroEma50 === null ||
    !macroAtr ||
    macroAtr <= 0
  ) {
    return makeBlocked("WARMING_UP_EMA", ctxAtr, Number(atrRatio.toFixed(2)));
  }

  const isWeekend = day === 0 || day === 6;
  if (instrument === "BTCUSD" && isWeekend && atrRatio < 0.9) {
    return makeBlocked(
      `BTC_WEEKEND_THIN_ATR (${atrRatio.toFixed(2)}x < 0.90x)`,
      ctxAtr,
      Number(atrRatio.toFixed(2))
    );
  }
  if (atrRatio < 0.72) {
    return makeBlocked(
      `DEAD_CHOP_ATR (${atrRatio.toFixed(2)}x < 0.72x)`,
      ctxAtr,
      Number(atrRatio.toFixed(2))
    );
  }
  if (atrRatio > 2.4) {
    return makeBlocked(
      `EXTREME_PANIC_ATR (${atrRatio.toFixed(2)}x > 2.40x)`,
      ctxAtr,
      Number(atrRatio.toFixed(2))
    );
  }

  const isTrendBull =
    lastCtx.close > ema20Now &&
    ema20Now > ema50Now &&
    ema20Now > ema20Prev3 &&
    ema20Now - ema50Now >= 0.12 * ctxAtr &&
    macroLast.close >= macroEma50 - 0.25 * macroAtr;

  if (isTrendBull) {
    return {
      executionRegime: "TREND_BULL",
      bias: "BULLISH_DRAW",
      trendStackLabel: `${tfTag} TREND_BULL`,
      contextAtr: ctxAtr,
      regime: {
        allowed: true,
        reason: `V4_TREND_BULL (${tfTag}, ATR ${atrRatio.toFixed(2)}x)`,
        session,
        atr: ctxAtr,
        atrRatio: Number(atrRatio.toFixed(2)),
        inNewsBlackout: false,
      },
    };
  }

  const isTrendBear =
    lastCtx.close < ema20Now &&
    ema20Now < ema50Now &&
    ema20Now < ema20Prev3 &&
    ema50Now - ema20Now >= 0.12 * ctxAtr &&
    macroLast.close <= macroEma50 + 0.25 * macroAtr;

  if (isTrendBear) {
    return {
      executionRegime: "TREND_BEAR",
      bias: "BEARISH_DRAW",
      trendStackLabel: `${tfTag} TREND_BEAR`,
      contextAtr: ctxAtr,
      regime: {
        allowed: true,
        reason: `V4_TREND_BEAR (${tfTag}, ATR ${atrRatio.toFixed(2)}x)`,
        session,
        atr: ctxAtr,
        atrRatio: Number(atrRatio.toFixed(2)),
        inNewsBlackout: false,
      },
    };
  }

  // Evaluate CLEAN_RANGE on last 20 closed context bars
  const lookback = contextCandles.slice(-20);
  let highest20 = -Infinity;
  let lowest20 = Infinity;
  for (const bar of lookback) {
    if (bar.high > highest20) highest20 = bar.high;
    if (bar.low < lowest20) lowest20 = bar.low;
  }
  const rangeHeight = highest20 - lowest20;
  if (atrRatio >= 0.72 && atrRatio <= 1.85 && rangeHeight >= 1.5 * ctxAtr) {
    return {
      executionRegime: "CLEAN_RANGE",
      bias: "NEUTRAL_RANGE",
      trendStackLabel: `${tfTag} CLEAN_RANGE`,
      contextAtr: ctxAtr,
      regime: {
        allowed: true,
        reason: `V4_CLEAN_RANGE (${tfTag}, ${(rangeHeight / ctxAtr).toFixed(1)} ATR box)`,
        session,
        atr: ctxAtr,
        atrRatio: Number(atrRatio.toFixed(2)),
        inNewsBlackout: false,
      },
    };
  }

  return makeBlocked(
    `UNTRADEABLE_NOISE (${tfTag}, ATR ${atrRatio.toFixed(2)}x)`,
    ctxAtr,
    Number(atrRatio.toFixed(2))
  );
}

interface PlaybookDraft {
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
  sweepDepthAtr?: number;
  rejectionWickRatio?: number;
}

function detectTrendValuePullback(params: {
  mode: TradingMode;
  executionRegime: "TREND_BULL" | "TREND_BEAR";
  triggerCandles: readonly Candle[];
  trigEma20: number;
  trigEma50: number;
  trigAtr: number;
  minComp: number;
  tickSize: number;
}): PlaybookDraft | null {
  const {
    mode,
    executionRegime,
    triggerCandles,
    trigEma20,
    trigEma50,
    trigAtr,
    minComp,
    tickSize,
  } = params;
  const n = triggerCandles.length;
  const c = triggerCandles[n - 1];
  const prev = triggerCandles[n - 2];
  const prev2 = triggerCandles[n - 3];
  const direction: Direction = executionRegime === "TREND_BULL" ? "LONG" : "SHORT";
  const geom = getCandleGeometry(c);
  if (geom.range <= 0) return null;

  const lowerWickRatio = (Math.min(c.open, c.close) - c.low) / geom.range;
  const upperWickRatio = (c.high - Math.max(c.open, c.close)) / geom.range;
  const closePosInRange = (c.close - c.low) / geom.range;

  // 1. Pullback into EMA20 value within last 1-2 closed trigger bars while defending EMA50
  const recentLow = Math.min(c.low, prev.low);
  const recentHigh = Math.max(c.high, prev.high);
  if (direction === "LONG") {
    if (recentLow > trigEma20 + 0.3 * trigAtr) return null;
    if (recentLow < trigEma50 - 0.5 * trigAtr) return null;
  } else {
    if (recentHigh < trigEma20 - 0.3 * trigAtr) return null;
    if (recentHigh > trigEma50 + 0.5 * trigAtr) return null;
  }

  // 2. Decisive confirmation close
  if (direction === "LONG") {
    if (c.close <= c.open || c.close <= trigEma20 || geom.body < 0.3 * trigAtr) return null;
    const engulfBreak = c.close > prev.high && geom.bodyRatio >= 0.5;
    const rejectionClose = closePosInRange >= 0.65 && lowerWickRatio >= 0.3;
    if (!engulfBreak && !rejectionClose) return null;
  } else {
    if (c.close >= c.open || c.close >= trigEma20 || geom.body < 0.3 * trigAtr) return null;
    const engulfBreak = c.close < prev.low && geom.bodyRatio >= 0.5;
    const rejectionClose = closePosInRange <= 0.35 && upperWickRatio >= 0.3;
    if (!engulfBreak && !rejectionClose) return null;
  }

  // 3. Inducement proof: swept prior 1-3 bar trigger low/high OR tapped causal 3-bar FVG OR clean EMA20 rejection wick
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

  let tappedCausalFvg = false;
  let fvgMid = trigEma20;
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
      if (fvgHigh - fvgLow < 0.04 * trigAtr) continue;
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
      if (fvgHigh - fvgLow < 0.04 * trigAtr) continue;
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

  const wickBounceOffEma20 =
    direction === "LONG"
      ? lowerWickRatio >= 0.3 && Math.min(c.low, prev.low) <= trigEma20 + 0.25 * trigAtr
      : upperWickRatio >= 0.3 && Math.max(c.high, prev.high) >= trigEma20 - 0.25 * trigAtr;

  if (!sweptPriorMicro && !tappedCausalFvg && !wickBounceOffEma20) {
    return null;
  }

  const padMult = mode === "SCALP" ? 0.4 : 0.35;
  const maxStopAtrMult = mode === "SCALP" ? 2.4 : 2.5;
  const swing3Extreme =
    direction === "LONG"
      ? Math.min(c.low, prev.low, prev2.low)
      : Math.max(c.high, prev.high, prev2.high);
  const rawStopLoss =
    direction === "LONG"
      ? swing3Extreme - padMult * trigAtr
      : swing3Extreme + padMult * trigAtr;

  const proofTag = tappedCausalFvg
    ? "P1_FVG_EMA20_PULLBACK"
    : sweptPriorMicro
      ? "P1_SWEEP_EMA20_PULLBACK"
      : "P1_WICK_EMA20_PULLBACK";

  const sweepDepthAtr = (() => {
    const start = Math.max(0, n - 5);
    if (direction === "LONG") {
      let priorMin = Infinity;
      for (let i = start; i <= n - 3; i++) {
        if (triggerCandles[i].low < priorMin) priorMin = triggerCandles[i].low;
      }
      return Number.isFinite(priorMin)
        ? Math.max(0, (priorMin - Math.min(c.low, prev.low)) / trigAtr)
        : 0;
    }
    let priorMax = -Infinity;
    for (let i = start; i <= n - 3; i++) {
      if (triggerCandles[i].high > priorMax) priorMax = triggerCandles[i].high;
    }
    return Number.isFinite(priorMax)
      ? Math.max(0, (Math.max(c.high, prev.high) - priorMax) / trigAtr)
      : 0;
  })();

  return {
    playbookId: "TREND_VALUE_PULLBACK",
    direction,
    magnetKind: proofTag,
    magnetAnchorPrice: roundToTick(tappedCausalFvg ? fvgMid : trigEma20, tickSize),
    rawStopLoss: roundToTick(rawStopLoss, tickSize),
    maxStopAtrMult,
    sweepExtreme: swing3Extreme,
    shiftLevel: roundToTick(direction === "LONG" ? prev.high : prev.low, tickSize),
    reclaimedPriorBoundary: true,
    reasonPrefix: proofTag,
    sweepDepthAtr: Number(sweepDepthAtr.toFixed(3)),
    rejectionWickRatio: Number((direction === "LONG" ? lowerWickRatio : upperWickRatio).toFixed(3)),
  };
}

function detectSessionBosContinuation(params: {
  instrument: Instrument;
  mode: TradingMode;
  executionRegime: "TREND_BULL" | "TREND_BEAR";
  barTimeMs: number;
  triggerCandles: readonly Candle[];
  trigEma20: number;
  trigAtr: number;
  adrUsedPct: number;
  tickSize: number;
}): PlaybookDraft | null {
  const {
    instrument,
    mode,
    executionRegime,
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
  if (!inMomentumWindow) return null;

  if (adrUsedPct > 0.8) return null;

  const n = triggerCandles.length;
  if (n < 12) return null;
  const c = triggerCandles[n - 1];
  const prev = triggerCandles[n - 2];
  const direction: Direction = executionRegime === "TREND_BULL" ? "LONG" : "SHORT";
  const geom = getCandleGeometry(c);

  // Prior 8-bar consolidation box strictly excluding current bar c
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

  // Decisive institutional breakout close, not overextended from EMA20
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
  const rawStopLoss =
    direction === "LONG" ? extreme2 - 0.3 * trigAtr : extreme2 + 0.3 * trigAtr;
  const boundaryLevel = direction === "LONG" ? boxHigh : boxLow;

  return {
    playbookId: "SESSION_BOS_CONTINUATION",
    direction,
    magnetKind: `P2_${mode}_SESSION_BOS`,
    magnetAnchorPrice: roundToTick(boundaryLevel, tickSize),
    rawStopLoss: roundToTick(rawStopLoss, tickSize),
    maxStopAtrMult: 2.2,
    sweepExtreme: extreme2,
    shiftLevel: roundToTick(boundaryLevel, tickSize),
    reclaimedPriorBoundary: true,
    reasonPrefix: `P2_BOS_BOX (${(boxHeight / trigAtr).toFixed(2)} ATR box)`,
    sweepDepthAtr: 0,
    rejectionWickRatio: Number(
      ((direction === "LONG" ? Math.min(c.open, c.close) - c.low : c.high - Math.max(c.open, c.close)) /
        Math.max(geom.range, 1e-6)).toFixed(3)
    ),
  };
}

/**
 * Isolated Track B expansion module: P2_SESSION_BOS_RETEST.
 * Strictly causal: requires a completed ASIA (00:00–06:30Z) or LONDON (07:00–12:00Z) box,
 * a Step-1 decisive acceptance close (body >= 55%, >= 0.15 ATR beyond boundary) within the
 * active breakout window, and a Step-2 retest within 6 closed 5m bars (±0.25 ATR) closing back
 * in breakout direction. Never fires unless explicitly enabled in `enabledPlaybooks`.
 */
function detectSessionBosRetest(params: {
  instrument: Instrument;
  executionRegime: "TREND_BULL" | "TREND_BEAR";
  barTimeMs: number;
  triggerCandles: readonly Candle[];
  trigEma20: number;
  trigAtr: number;
  tickSize: number;
}): PlaybookDraft | null {
  const {
    instrument,
    executionRegime,
    barTimeMs,
    triggerCandles,
    trigEma20,
    trigAtr,
    tickSize,
  } = params;
  if (instrument !== "XAUUSD") return null;

  const d = new Date(barTimeMs);
  const utcDayKey = Math.floor(barTimeMs / 86_400_000);
  const utcMin = d.getUTCHours() * 60 + d.getUTCMinutes();

  // Determine which completed session box applies to this breakout window
  let sessionLabel: "ASIA" | "LONDON" | null = null;
  let boxStartMin = 0;
  let boxEndMin = 0;
  if (utcMin >= 7 * 60 && utcMin < 11 * 60 + 30) {
    sessionLabel = "ASIA";
    boxStartMin = 0;
    boxEndMin = 6 * 60 + 30;
  } else if (utcMin >= 12 * 60 + 30 && utcMin < 16 * 60) {
    sessionLabel = "LONDON";
    boxStartMin = 7 * 60;
    boxEndMin = 12 * 60;
  }
  if (!sessionLabel) return null;

  const n = triggerCandles.length;
  if (n < 16) return null;

  let boxHigh = -Infinity;
  let boxLow = Infinity;
  let boxBars = 0;
  for (let i = 0; i < n; i++) {
    const b = triggerCandles[i];
    if (Math.floor(b.time / 86_400_000) !== utcDayKey) continue;
    const bd = new Date(b.time);
    const bMin = bd.getUTCHours() * 60 + bd.getUTCMinutes();
    if (bMin >= boxStartMin && bMin < boxEndMin) {
      if (b.high > boxHigh) boxHigh = b.high;
      if (b.low < boxLow) boxLow = b.low;
      boxBars += 1;
    }
  }
  if (boxBars < 6 || !Number.isFinite(boxHigh) || !Number.isFinite(boxLow) || boxHigh <= boxLow) {
    return null;
  }

  const direction: Direction = executionRegime === "TREND_BULL" ? "LONG" : "SHORT";
  const boundary = direction === "LONG" ? boxHigh : boxLow;
  const c = triggerCandles[n - 1];
  const prev = triggerCandles[n - 2];
  const geom = getCandleGeometry(c);
  if (geom.range <= 0) return null;

  // Step 2: Retest & close back in breakout direction (no chasing past 1.65 ATR from EMA20)
  const retestTol = 0.25 * trigAtr;
  if (direction === "LONG") {
    if (c.close <= c.open || c.close <= boundary) return null;
    if (c.close - trigEma20 > 1.65 * trigAtr) return null;
    const touchedRetest =
      Math.min(c.low, prev.low) <= boundary + retestTol &&
      Math.min(c.low, prev.low) >= boundary - 1.2 * trigAtr;
    if (!touchedRetest) return null;
  } else {
    if (c.close >= c.open || c.close >= boundary) return null;
    if (trigEma20 - c.close > 1.65 * trigAtr) return null;
    const touchedRetest =
      Math.max(c.high, prev.high) >= boundary - retestTol &&
      Math.max(c.high, prev.high) <= boundary + 1.2 * trigAtr;
    if (!touchedRetest) return null;
  }

  // Step 1: Decisive acceptance close within prior 1..6 closed 5m bars
  let breakoutIdx = -1;
  const earliest = Math.max(0, n - 7);
  for (let k = n - 2; k >= earliest; k--) {
    const bk = triggerCandles[k];
    if (Math.floor(bk.time / 86_400_000) !== utcDayKey) continue;
    const bkd = new Date(bk.time);
    const bkMin = bkd.getUTCHours() * 60 + bkd.getUTCMinutes();
    if (bkMin < boxEndMin) break;
    const bg = getCandleGeometry(bk);
    if (bg.bodyRatio < 0.55) continue;
    if (direction === "LONG" && bk.close >= boundary + 0.15 * trigAtr) {
      breakoutIdx = k;
      break;
    }
    if (direction === "SHORT" && bk.close <= boundary - 0.15 * trigAtr) {
      breakoutIdx = k;
      break;
    }
  }
  if (breakoutIdx < 0) return null;

  const retestExtreme =
    direction === "LONG" ? Math.min(c.low, prev.low) : Math.max(c.high, prev.high);
  const rawStopLoss =
    direction === "LONG" ? retestExtreme - 0.35 * trigAtr : retestExtreme + 0.35 * trigAtr;
  const sweepDepthAtr =
    direction === "LONG"
      ? Math.max(0, (boundary - retestExtreme) / trigAtr)
      : Math.max(0, (retestExtreme - boundary) / trigAtr);
  const wickRatio =
    direction === "LONG"
      ? (Math.min(c.open, c.close) - c.low) / geom.range
      : (c.high - Math.max(c.open, c.close)) / geom.range;

  return {
    playbookId: "P2_SESSION_BOS_RETEST",
    direction,
    magnetKind: `P2_RETEST_${sessionLabel}_${direction === "LONG" ? "HIGH" : "LOW"}`,
    magnetAnchorPrice: roundToTick(boundary, tickSize),
    rawStopLoss: roundToTick(rawStopLoss, tickSize),
    maxStopAtrMult: 2.4,
    sweepExtreme: retestExtreme,
    shiftLevel: roundToTick(boundary, tickSize),
    reclaimedPriorBoundary: true,
    reasonPrefix: `P2_BOS_RETEST (${sessionLabel} box, +${n - 1 - breakoutIdx}b)`,
    sweepDepthAtr: Number(sweepDepthAtr.toFixed(3)),
    rejectionWickRatio: Number(wickRatio.toFixed(3)),
  };
}

function detectRangeSweepReversion(params: {
  mode: TradingMode;
  triggerCandles: readonly Candle[];
  activeMagnets: readonly MagnetLevel[];
  trigAtr: number;
  tickSize: number;
  minSweepDepthAtr?: number;
  minRejectionWickRatio?: number;
}): PlaybookDraft | null {
  const {
    mode,
    triggerCandles,
    activeMagnets,
    trigAtr,
    tickSize,
    minSweepDepthAtr,
    minRejectionWickRatio,
  } = params;
  const effMinSweep =
    minSweepDepthAtr !== undefined && minSweepDepthAtr > 0 ? minSweepDepthAtr : 0.05;
  const effMinWick =
    minRejectionWickRatio !== undefined && minRejectionWickRatio > 0
      ? minRejectionWickRatio
      : 0.3;
  const n = triggerCandles.length;
  if (n < 26) return null;

  const c = triggerCandles[n - 1];
  const prev = triggerCandles[n - 2];
  const geom = getCandleGeometry(c);
  if (geom.range <= 0 || geom.body < 0.25 * trigAtr) return null;

  const lowerWickRatio = (Math.min(c.open, c.close) - c.low) / geom.range;
  const upperWickRatio = (c.high - Math.max(c.open, c.close)) / geom.range;
  const closePosInRange = (c.close - c.low) / geom.range;

  // Causal 24-bar dealing-range boundaries strictly excluding current bar c
  let drHigh = -Infinity;
  let drLow = Infinity;
  for (let i = n - 25; i <= n - 2; i++) {
    if (triggerCandles[i].high > drHigh) drHigh = triggerCandles[i].high;
    if (triggerCandles[i].low < drLow) drLow = triggerCandles[i].low;
  }

  interface BoundaryCand {
    label: string;
    price: number;
    priority: number;
  }
  const upperBounds: BoundaryCand[] = [];
  const lowerBounds: BoundaryCand[] = [];

  for (const m of activeMagnets) {
    if (m.mitigated) continue;
    if (m.side === "HIGH") {
      upperBounds.push({ label: m.kind, price: m.price, priority: 2 });
    } else {
      lowerBounds.push({ label: m.kind, price: m.price, priority: 2 });
    }
  }
  if (Number.isFinite(drHigh)) {
    upperBounds.push({ label: "DR24_HIGH", price: drHigh, priority: 1 });
  }
  if (Number.isFinite(drLow)) {
    lowerBounds.push({ label: "DR24_LOW", price: drLow, priority: 1 });
  }

  const padMult = mode === "SCALP" ? 0.4 : 0.35;
  const maxStopAtrMult = mode === "SCALP" ? 2.4 : 2.5;

  // Bearish sweep & reclaim inside upper range boundary
  if (
    c.close < c.open &&
    ((closePosInRange <= 0.35 && upperWickRatio >= effMinWick) || geom.bodyRatio >= 0.55)
  ) {
    const sweptHigh = Math.max(c.high, prev.high);
    const matching = upperBounds
      .filter((b) => sweptHigh >= b.price + effMinSweep * trigAtr && c.close < b.price)
      .sort((a, b) => b.priority - a.priority || b.price - a.price);
    if (matching.length > 0) {
      const bound = matching[0];
      const depthAtr = Math.max(0, (sweptHigh - bound.price) / trigAtr);
      return {
        playbookId: "RANGE_SWEEP_REVERSION",
        direction: "SHORT",
        magnetKind: `P3_RANGE_${bound.label}`,
        magnetAnchorPrice: roundToTick(bound.price, tickSize),
        rawStopLoss: roundToTick(sweptHigh + padMult * trigAtr, tickSize),
        maxStopAtrMult,
        sweepExtreme: sweptHigh,
        shiftLevel: roundToTick(bound.price, tickSize),
        reclaimedPriorBoundary: true,
        reasonPrefix: `P3_RANGE_SHORT (${bound.label})`,
        sweepDepthAtr: Number(depthAtr.toFixed(3)),
        rejectionWickRatio: Number(upperWickRatio.toFixed(3)),
      };
    }
  }

  // Bullish sweep & reclaim inside lower range boundary
  if (
    c.close > c.open &&
    ((closePosInRange >= 0.65 && lowerWickRatio >= effMinWick) || geom.bodyRatio >= 0.55)
  ) {
    const sweptLow = Math.min(c.low, prev.low);
    const matching = lowerBounds
      .filter((b) => sweptLow <= b.price - effMinSweep * trigAtr && c.close > b.price)
      .sort((a, b) => b.priority - a.priority || a.price - b.price);
    if (matching.length > 0) {
      const bound = matching[0];
      const depthAtr = Math.max(0, (bound.price - sweptLow) / trigAtr);
      return {
        playbookId: "RANGE_SWEEP_REVERSION",
        direction: "LONG",
        magnetKind: `P3_RANGE_${bound.label}`,
        magnetAnchorPrice: roundToTick(bound.price, tickSize),
        rawStopLoss: roundToTick(sweptLow - padMult * trigAtr, tickSize),
        maxStopAtrMult,
        sweepExtreme: sweptLow,
        shiftLevel: roundToTick(bound.price, tickSize),
        reclaimedPriorBoundary: true,
        reasonPrefix: `P3_RANGE_LONG (${bound.label})`,
        sweepDepthAtr: Number(depthAtr.toFixed(3)),
        rejectionWickRatio: Number(lowerWickRatio.toFixed(3)),
      };
    }
  }

  return null;
}

export type V4PlaybookEvalResult =
  | {
      status: "SIGNAL";
      dossier: TradeDossier;
      candidate: CandidateAuditRecord;
    }
  | {
      status: "REJECTED";
      candidate: CandidateAuditRecord;
    }
  | {
      status: "NONE";
    };

/**
 * Pure Layer 3 Multi-Playbook Execution Router (Architecture v4).
 * Supports both SCALP (15m -> 5m via V4_MULTI_PLAYBOOK_5M) and SWING (1h -> 15m via V4_MULTI_PLAYBOOK_15M).
 * Zero Node, Next.js, React, SQLite, fetch, or env dependencies.
 */
export function evaluateV4MultiPlaybookSetup(params: {
  instrument: Instrument;
  profile: ModeProfile;
  nowMs: number;
  classification: V4RegimeClassification;
  triggerCandles: readonly Candle[];
  activeMagnets: readonly MagnetLevel[];
  costs: CostModel;
  liveSpread?: number;
  adr10: number | null;
  currentDayHigh: number | null;
  currentDayLow: number | null;
  lastSignalTime: number | null;
  psychTracker: DeskPsychologyTracker;
  strategyOverrides?: StrategyExperimentConfig;
  contextCandles?: readonly Candle[];
  h1Candles?: readonly Candle[];
  h4Candles?: readonly Candle[];
  missing1mLast60m?: number;
  /** Optional causal USD impulse check from real EURUSD 1m bars (true = USD strongly opposing XAU direction) */
  usdImpulseOpposing?: boolean;
  /** Optional causal per-UTC-day level sweep count lookup */
  getDailyLevelSweepCount?: (magnetPrice: number, atr15m: number) => number;
  /** Optional causal per-UTC-day consecutive loss streak lookup per magnetKind */
  getMagnetConsecutiveLosses?: (magnetKind: string) => number;
  /** Optional Phase 03 structural reentry ledger check (strictly pure lookup; never mutates here) */
  checkStructuralReentry?: (
    key: StructuralOpportunityKey,
    contextAtr: number
  ) => {
    allowed: boolean;
    classification: ReentryClassification;
    opportunityId: string;
    reason: string;
  };
  /** Optional flag indicating this bar is the causal 1-bar delayed confirmation retry for E1 */
  isDelayedE1Retry?: boolean;
  /** Optional callback to arm a strictly causal 1-bar E1 confirmation wait in engine.ts */
  onAwaitE1Confirmation?: (waitState: {
    playbookId: PlaybookId;
    direction: Direction;
    sweepExtreme: number;
    armedBarTime: number;
  }) => void;
}): V4PlaybookEvalResult {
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
    strategyOverrides,
    contextCandles,
    h1Candles,
    h4Candles,
    missing1mLast60m,
    usdImpulseOpposing,
    getDailyLevelSweepCount,
    getMagnetConsecutiveLosses,
    checkStructuralReentry,
    isDelayedE1Retry,
    onAwaitE1Confirmation,
  } = params;

  if (!classification.regime.allowed || classification.executionRegime === "UNTRADEABLE_NOISE") {
    return { status: "NONE" };
  }

  const n = triggerCandles.length;
  if (n < 52) {
    return { status: "NONE" };
  }

  const bar = triggerCandles[n - 1];
  const prevBar = triggerCandles[n - 2];
  if (!bar || !prevBar) return { status: "NONE" };

  const minComp = strategyOverrides?.minBarCompleteness ?? 0.8;
  if (
    !isBarQualityAcceptable(bar, minComp) ||
    !isBarQualityAcceptable(prevBar, minComp)
  ) {
    return { status: "NONE" };
  }

  // Cooldown: at least 2 trigger bars between emitted dossiers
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
      : ALL_V4_PLAYBOOKS
  );

  const adrUsedPct =
    adr10 !== null &&
    adr10 > 0 &&
    currentDayHigh !== null &&
    currentDayLow !== null
      ? Math.max(0, (currentDayHigh - currentDayLow) / adr10)
      : 0;

  let draft: PlaybookDraft | null = null;
  if (
    classification.executionRegime === "TREND_BULL" ||
    classification.executionRegime === "TREND_BEAR"
  ) {
    if (enabledPlaybooks.has("TREND_VALUE_PULLBACK")) {
      draft = detectTrendValuePullback({
        mode: profile.mode,
        executionRegime: classification.executionRegime,
        triggerCandles,
        trigEma20,
        trigEma50,
        trigAtr,
        minComp,
        tickSize: costs.tickSize,
      });
    }
    if (!draft && enabledPlaybooks.has("SESSION_BOS_CONTINUATION")) {
      draft = detectSessionBosContinuation({
        instrument,
        mode: profile.mode,
        executionRegime: classification.executionRegime,
        barTimeMs: nowMs,
        triggerCandles,
        trigEma20,
        trigAtr,
        adrUsedPct,
        tickSize: costs.tickSize,
      });
    }
    if (!draft && enabledPlaybooks.has("P2_SESSION_BOS_RETEST")) {
      draft = detectSessionBosRetest({
        instrument,
        executionRegime: classification.executionRegime,
        barTimeMs: nowMs,
        triggerCandles,
        trigEma20,
        trigAtr,
        tickSize: costs.tickSize,
      });
    }
  } else if (classification.executionRegime === "CLEAN_RANGE") {
    if (enabledPlaybooks.has("RANGE_SWEEP_REVERSION")) {
      draft = detectRangeSweepReversion({
        mode: profile.mode,
        triggerCandles,
        activeMagnets,
        trigAtr,
        tickSize: costs.tickSize,
        minSweepDepthAtr: strategyOverrides?.p3MinSweepDepthAtr,
        minRejectionWickRatio: strategyOverrides?.p3MinRejectionWickRatio,
      });
    }
  }

  if (!draft) {
    return { status: "NONE" };
  }

  const {
    playbookId,
    direction,
    magnetKind,
    magnetAnchorPrice,
    rawStopLoss: draftRawStopLoss,
    maxStopAtrMult: draftMaxStopAtrMult,
    sweepExtreme,
    shiftLevel,
    reclaimedPriorBoundary,
  } = draft;

  const p3MbMode = strategyOverrides?.marketBehaviourMode ?? "OFF";
  const p3LtMode = strategyOverrides?.liquidityTrapMode ?? "OFF";
  const p3EntryMode = strategyOverrides?.entryTimingMode ?? "LEGACY";
  const p3StopMode = strategyOverrides?.structuralStopMode ?? "LEGACY";
  const p3ReentryMode = strategyOverrides?.reentryControlMode ?? "OFF";
  const p3Active =
    p3MbMode !== "OFF" ||
    p3LtMode !== "OFF" ||
    p3EntryMode !== "LEGACY" ||
    p3StopMode !== "LEGACY" ||
    p3ReentryMode !== "OFF";

  // Pre-compute Phase 03 Market Behaviour report ONLY when opted in
  let p3Behaviour: MarketBehaviourReport | null = null;
  if (p3Active && contextCandles && contextCandles.length >= 20) {
    p3Behaviour = classifyMarketBehaviour({
      contextCandles,
      triggerCandles,
      atrRatio: classification.regime.atrRatio,
      executionRegime: classification.executionRegime,
    });
  }

  // B5: Structural invalidation stop placement (never blindly widens; never shrinks TP)
  let rawStopLoss = draftRawStopLoss;
  let maxStopAtrMult = draftMaxStopAtrMult;
  let p3LegacyStopDistForTp: number | null = null;
  let p3StopNote = "LEGACY_STOP";
  if (p3StopMode === "STRUCTURAL_S1") {
    const legacyDist =
      direction === "LONG" ? bar.close - draftRawStopLoss : draftRawStopLoss - bar.close;
    p3LegacyStopDistForTp = legacyDist > 0 ? legacyDist : null;
    const confirmedSwing = getLatestConfirmedSwingStop({
      candles: triggerCandles.slice(-14),
      direction,
      atr: trigAtr,
      leftBars: 2,
      rightBars: 2,
      bufferAtrMult: 0.25,
      tickSize: costs.tickSize,
    });
    const sweepBuffered = roundToTick(
      direction === "LONG" ? sweepExtreme - 0.55 * trigAtr : sweepExtreme + 0.55 * trigAtr,
      costs.tickSize
    );
    const maxS1Dist = 3.0 * trigAtr;
    let chosenStop = draftRawStopLoss;
    let chosenNote = "S1_KEPT_LEGACY";
    const candidates: { px: number; label: string }[] = [
      { px: sweepBuffered, label: "S1_SWEEP_0_55ATR" },
    ];
    if (confirmedSwing !== null) {
      candidates.push({ px: confirmedSwing, label: "S1_CONFIRMED_SWING_0_25ATR" });
    }
    for (const cand of candidates) {
      const dist = direction === "LONG" ? bar.close - cand.px : cand.px - bar.close;
      if (dist <= 0 || dist > maxS1Dist) continue;
      const isWiderThanCurrent =
        direction === "LONG" ? cand.px < chosenStop : cand.px > chosenStop;
      if (isWiderThanCurrent) {
        chosenStop = cand.px;
        chosenNote = cand.label;
      }
    }
    rawStopLoss = roundToTick(chosenStop, costs.tickSize);
    maxStopAtrMult = 3.0;
    p3StopNote = chosenNote;
  }

  const geom = getCandleGeometry(bar);
  const barRangeAtr = geom.range / trigAtr;
  const entryModel = strategyOverrides?.entryModel ?? "HYBRID_CHASE_CAP";
  const hybridEntryMode = strategyOverrides?.hybridEntryMode ?? "LEGACY";
  const impulseThreshold = strategyOverrides?.hybridImpulseAtrThreshold ?? 1.5;

  let entry = roundToTick(bar.close, costs.tickSize);
  let entryType: "MARKET" | "LIMIT" = "MARKET";
  let wideBarHybridLimitApplied = false;
  let wideStopRecovered = false;
  let entryPullbackNote = "35% pullback";
  let p3EntryNote = p3EntryMode === "CONFIRMED_E1" ? "E1_PENDING_CHECK" : p3EntryMode === "RETEST_E2" ? "E2_RETEST_LIMIT" : "LEGACY_MARKET";
  let p3RetestOriginalTpPrice: number | null = null;

  const wideBarLimitRetracePct = strategyOverrides?.wideBarLimitRetracePct;
  if (
    wideBarLimitRetracePct !== undefined &&
    wideBarLimitRetracePct !== null &&
    wideBarLimitRetracePct > 0
  ) {
    if (barRangeAtr > 1.2 && barRangeAtr <= 2.6) {
      const frac = wideBarLimitRetracePct;
      const retraceEntry = roundToTick(
        direction === "LONG"
          ? bar.close - frac * geom.range
          : bar.close + frac * geom.range,
        costs.tickSize
      );
      const validRetrace =
        direction === "LONG"
          ? rawStopLoss < retraceEntry && retraceEntry < bar.close
          : bar.close < retraceEntry && retraceEntry < rawStopLoss;
      if (validRetrace) {
        entry = retraceEntry;
        entryType = "LIMIT";
        wideBarHybridLimitApplied = true;
        entryPullbackNote = `${(frac * 100).toFixed(1)}% bar retrace`;
      }
    } else {
      entry = roundToTick(bar.close, costs.tickSize);
      entryType = "MARKET";
    }
  } else if (hybridEntryMode === "LIMIT_25_ON_WIDE_1_2" || hybridEntryMode === "LIMIT_38_ON_WIDE_1_2") {
    if (barRangeAtr > 1.2 && barRangeAtr <= 2.6) {
      const frac = hybridEntryMode === "LIMIT_38_ON_WIDE_1_2" ? 0.382 : 0.25;
      const retraceEntry = roundToTick(
        direction === "LONG"
          ? bar.close - frac * geom.range
          : bar.close + frac * geom.range,
        costs.tickSize
      );
      const validRetrace =
        direction === "LONG"
          ? rawStopLoss < retraceEntry && retraceEntry < bar.close
          : bar.close < retraceEntry && retraceEntry < rawStopLoss;
      if (validRetrace) {
        entry = retraceEntry;
        entryType = "LIMIT";
        wideBarHybridLimitApplied = true;
        entryPullbackNote = `${(frac * 100).toFixed(1)}% bar retrace`;
      }
    }
  } else if (entryModel === "LIMIT_BODY_MIDPOINT") {
    const mid = roundToTick((bar.open + bar.close) / 2, costs.tickSize);
    const validMid =
      direction === "LONG"
        ? rawStopLoss < mid && mid < bar.close
        : bar.close < mid && mid < rawStopLoss;
    if (validMid) {
      entry = mid;
      entryType = "LIMIT";
      entryPullbackNote = "body midpoint";
    }
  } else if (entryModel === "HYBRID_CHASE_CAP") {
    if (barRangeAtr > impulseThreshold && barRangeAtr <= 2.6) {
      const impulseBody = Math.max(Math.abs(bar.close - bar.open), 0.4 * geom.range);
      const tightPullback = roundToTick(
        direction === "LONG"
          ? bar.close - 0.35 * impulseBody
          : bar.close + 0.35 * impulseBody,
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
  }

  // B4: Passive structural retest LIMIT entry (E2) — never shrinks TP price!
  if (p3EntryMode === "RETEST_E2") {
    const midPx = roundToTick((bar.open + bar.close) / 2, costs.tickSize);
    let candidateLimit = midPx;
    if (playbookId === "RANGE_SWEEP_REVERSION") {
      const distToBound =
        direction === "LONG"
          ? bar.close - magnetAnchorPrice
          : magnetAnchorPrice - bar.close;
      if (distToBound >= 0.1 * trigAtr && distToBound <= 0.55 * geom.range) {
        candidateLimit = roundToTick(magnetAnchorPrice, costs.tickSize);
        entryPullbackNote = "E2 boundary retest";
      } else {
        entryPullbackNote = "E2 bar midpoint retest";
      }
    } else {
      const distToAnchor =
        direction === "LONG"
          ? bar.close - magnetAnchorPrice
          : magnetAnchorPrice - bar.close;
      const distToMid = Math.abs(bar.close - midPx);
      if (
        distToAnchor >= 0.15 * trigAtr &&
        distToAnchor < distToMid &&
        distToAnchor <= 0.7 * geom.range
      ) {
        candidateLimit = roundToTick(magnetAnchorPrice, costs.tickSize);
        entryPullbackNote = "E2 FVG/EMA20 retest";
      } else {
        entryPullbackNote = "E2 bar midpoint retest";
      }
    }
    const minFromStop =
      direction === "LONG"
        ? candidateLimit - rawStopLoss
        : rawStopLoss - candidateLimit;
    const betterThanClose =
      direction === "LONG"
        ? candidateLimit < bar.close - 0.05 * trigAtr
        : candidateLimit > bar.close + 0.05 * trigAtr;
    if (betterThanClose && minFromStop >= 0.35 * trigAtr) {
      // Anchor minimum TP price to the original bar.close entry distance so TP never shrinks
      const origRisk = Math.max(
        0.01,
        direction === "LONG" ? bar.close - rawStopLoss : rawStopLoss - bar.close
      );
      const origRefPreset = strategyOverrides?.signalGateReferenceCostPreset;
      const origGateCost = origRefPreset
        ? estimateRoundTripCost(
            instrument,
            bar.close,
            resolveCostModelForPreset(instrument, origRefPreset),
            undefined,
            "MARKET"
          ).roundTripCost
        : estimateRoundTripCost(instrument, bar.close, costs, liveSpread, "MARKET").roundTripCost;
      const origTargetR =
        strategyOverrides?.targetNetRR !== undefined
          ? playbookId === "RANGE_SWEEP_REVERSION"
            ? Math.min(strategyOverrides.targetNetRR, profile.mode === "SCALP" ? 1.4 : 1.75)
            : strategyOverrides.targetNetRR
          : profile.mode === "SCALP"
            ? playbookId === "RANGE_SWEEP_REVERSION"
              ? 1.25
              : 1.35
            : playbookId === "RANGE_SWEEP_REVERSION"
              ? 1.5
              : 1.6;
      const origRew = (origRisk + origGateCost) * origTargetR + origGateCost;
      p3RetestOriginalTpPrice = roundToTick(
        direction === "LONG" ? bar.close + origRew : bar.close - origRew,
        costs.tickSize
      );
      entry = candidateLimit;
      entryType = "LIMIT";
      p3EntryNote = entryPullbackNote;
    } else {
      p3EntryNote = "E2_NO_VALID_RETEST_MARKET";
    }
  }

  let { spread, roundTripCost: effectiveRoundTripCost } = estimateRoundTripCost(
    instrument,
    entry,
    costs,
    liveSpread,
    entryType
  );

  // Phase 3 signal-gate cost decoupling: when signalGateReferenceCostPreset is set,
  // evaluate ALL admission gates (minStopDist, costR trigger, wall veto, front-run, netRR, target)
  // against the fixed reference friction so cheaper broker costs strictly improve PnL on identical trades.
  const refGatePreset = strategyOverrides?.signalGateReferenceCostPreset;
  const gateCostModel = refGatePreset
    ? resolveCostModelForPreset(instrument, refGatePreset)
    : null;
  let gateRoundTripCost = gateCostModel
    ? estimateRoundTripCost(instrument, entry, gateCostModel, undefined, entryType).roundTripCost
    : effectiveRoundTripCost;

  // Noise-proof structural stop enforcement
  let minStopDist =
    profile.mode === "SCALP"
      ? Math.max(0.75 * trigAtr, 3.5 * gateRoundTripCost)
      : Math.max(0.7 * trigAtr, 4.0 * gateRoundTripCost);
  const maxStopDist = maxStopAtrMult * trigAtr;

  // Phase 1/2 opt-in volatility-scaled minimum raw structural stop floor (rejects without padding SL)
  const rawStructuralRisk = direction === "LONG" ? entry - rawStopLoss : rawStopLoss - entry;
  const estCostR =
    rawStructuralRisk + gateRoundTripCost > 0
      ? gateRoundTripCost / (rawStructuralRisk + gateRoundTripCost)
      : 1;
  const highVolFloor = strategyOverrides?.highVolMinStopPctOfPrice;
  const highVolCostThresh = strategyOverrides?.highVolMinStopCostRThreshold ?? 0.1;
  const highVolAtrPctThresh = strategyOverrides?.highVolMinStopAtrPctThreshold ?? 0.014;
  // Rolling daily realized volatility % from causal adr10 / entry (fallback: trigAtr ratio when adr10 unavailable)
  const rollingDailyAtrPct = adr10 !== null && adr10 > 0 && entry > 0 ? adr10 / entry : 0;
  const isHighVolStopStress =
    highVolFloor !== undefined &&
    highVolFloor !== null &&
    highVolFloor > 0 &&
    (estCostR > highVolCostThresh || rollingDailyAtrPct >= highVolAtrPctThresh);
  const minStopPctFloor =
    strategyOverrides?.minStopPctOfPrice !== undefined &&
    strategyOverrides.minStopPctOfPrice !== null
      ? strategyOverrides.minStopPctOfPrice
      : isHighVolStopStress
        ? highVolFloor
        : null;
  const failsMinStopPctFloor =
    minStopPctFloor !== undefined &&
    minStopPctFloor !== null &&
    minStopPctFloor > 0 &&
    entry > 0 &&
    rawStructuralRisk < entry * minStopPctFloor;

  let stopLoss = rawStopLoss;
  let grossRisk = rawStructuralRisk;
  if (!failsMinStopPctFloor && grossRisk > 0 && grossRisk < minStopDist) {
    stopLoss = roundToTick(
      direction === "LONG" ? entry - minStopDist : entry + minStopDist,
      costs.tickSize
    );
    grossRisk = direction === "LONG" ? entry - stopLoss : stopLoss - entry;
  }

  // V4.3 Opt-In Wide-Stop Limit Recovery (never exceeds 3.8x ATR or maxStopPctOfPrice)
  const recoveryMode = strategyOverrides?.wideStopLimitRecovery ?? "OFF";
  if (
    recoveryMode !== "OFF" &&
    grossRisk > maxStopDist &&
    grossRisk <= 3.8 * trigAtr
  ) {
    const frac = recoveryMode === "LIMIT_50_PCT" ? 0.5 : 0.4;
    const recoveredEntry = roundToTick(
      direction === "LONG"
        ? bar.close - frac * geom.range
        : bar.close + frac * geom.range,
      costs.tickSize
    );
    const validRecovered =
      direction === "LONG"
        ? rawStopLoss < recoveredEntry && recoveredEntry < bar.close
        : bar.close < recoveredEntry && recoveredEntry < rawStopLoss;
    if (validRecovered) {
      const recCost = estimateRoundTripCost(
        instrument,
        recoveredEntry,
        costs,
        liveSpread,
        "LIMIT"
      );
      const recGateCost = gateCostModel
        ? estimateRoundTripCost(instrument, recoveredEntry, gateCostModel, undefined, "LIMIT")
        : recCost;
      const recMinStop =
        profile.mode === "SCALP"
          ? Math.max(0.75 * trigAtr, 3.5 * recGateCost.roundTripCost)
          : Math.max(0.7 * trigAtr, 4.0 * recGateCost.roundTripCost);
      const recRisk =
        direction === "LONG" ? recoveredEntry - rawStopLoss : rawStopLoss - recoveredEntry;
      if (recRisk >= recMinStop * 0.98 && recRisk <= maxStopDist) {
        entry = recoveredEntry;
        entryType = "LIMIT";
        stopLoss = rawStopLoss;
        grossRisk = recRisk;
        spread = recCost.spread;
        effectiveRoundTripCost = recCost.roundTripCost;
        gateRoundTripCost = recGateCost.roundTripCost;
        minStopDist = recMinStop;
        wideStopRecovered = true;
        entryPullbackNote = `wide-stop ${(frac * 100).toFixed(0)}% recovery`;
      }
    }
  }

  const candidateId = `V4_${playbookId}_${instrument}_${profile.mode}_${direction}_${bar.time}`;
  const mkCandidate = (
    status: CandidateAuditRecord["status"],
    reasonDetail: string,
    bestNetRR?: number,
    opposingMagnetCount?: number,
    dossierId?: string,
    psychBlockReason?: CandidateAuditRecord["metrics"] extends infer M
      ? M extends { psychBlockReason?: infer P }
        ? P
        : never
      : never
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

  if (failsMinStopPctFloor && minStopPctFloor && entry > 0) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "REJECTED_STOP_TOO_TIGHT",
        `${playbookId} raw stop ${rawStructuralRisk.toFixed(2)} (${((rawStructuralRisk / entry) * 100).toFixed(3)}%) < min floor ${(minStopPctFloor * 100).toFixed(2)}%`
      ),
    };
  }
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
        `${playbookId} stop dist ${grossRisk.toFixed(2)} > max ${maxStopDist.toFixed(2)} (${maxStopAtrMult.toFixed(1)}x ${profile.triggerTf} ATR)`
      ),
    };
  }

  // V4.2 Data-Gap Shield (strictly opt-in via maxMissing1mInLast60m)
  if (
    strategyOverrides?.maxMissing1mInLast60m !== undefined &&
    missing1mLast60m !== undefined &&
    missing1mLast60m > strategyOverrides.maxMissing1mInLast60m
  ) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "BLOCKED_DATA_GAP",
        `${playbookId} blocked by data-gap shield (${missing1mLast60m} > ${strategyOverrides.maxMissing1mInLast60m} missing 1m bars in last 60m)`
      ),
    };
  }

  // V4.3 LBMA Auction Window Guard (strictly opt-in via lbmaFixGuard)
  if (strategyOverrides?.lbmaFixGuard && strategyOverrides.lbmaFixGuard !== "OFF") {
    const lbma = evaluateLbmaFixGuard(nowMs, strategyOverrides.lbmaFixGuard);
    if (lbma.blocked) {
      return {
        status: "REJECTED",
        candidate: mkCandidate(
          "BLOCKED_LBMA_FIX",
          lbma.reason ?? `Blocked by LBMA fix guard (${strategyOverrides.lbmaFixGuard})`
        ),
      };
    }
  }

  // V4.3 Real-Data Cross-Asset USD Impulse Veto (strictly opt-in via usdImpulseVeto)
  if (strategyOverrides?.usdImpulseVeto && usdImpulseOpposing) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "BLOCKED_USD_IMPULSE",
        `${playbookId} ${direction} vetoed by opposing EURUSD 15m impulse`
      ),
    };
  }

  // V4.3 Per-UTC-Day Level Sweep Exhaustion Guard (strictly opt-in)
  if (
    strategyOverrides?.maxSweepsPerLevelPerSession !== undefined &&
    strategyOverrides.maxSweepsPerLevelPerSession !== null &&
    getDailyLevelSweepCount &&
    classification.contextAtr &&
    classification.contextAtr > 0
  ) {
    const count = getDailyLevelSweepCount(magnetAnchorPrice, classification.contextAtr);
    if (count >= strategyOverrides.maxSweepsPerLevelPerSession) {
      return {
        status: "REJECTED",
        candidate: mkCandidate(
          "BLOCKED_LEVEL_EXHAUSTED",
          `${magnetKind} @ ${magnetAnchorPrice.toFixed(2)} swept ${count}x today >= limit ${strategyOverrides.maxSweepsPerLevelPerSession}`
        ),
      };
    }
  }

  // V4.3 Per-Magnet Consecutive Stop Lockout (strictly opt-in)
  if (
    strategyOverrides?.lockMagnetAfterConsecutiveLosses !== undefined &&
    strategyOverrides.lockMagnetAfterConsecutiveLosses !== null &&
    getMagnetConsecutiveLosses
  ) {
    const streak = getMagnetConsecutiveLosses(magnetKind);
    if (streak >= strategyOverrides.lockMagnetAfterConsecutiveLosses) {
      return {
        status: "REJECTED",
        candidate: mkCandidate(
          "BLOCKED_MAGNET_STREAK_LOCK",
          `${magnetKind} locked after ${streak} consecutive stops today`
        ),
      };
    }
  }

  // V4.2 Max Stop % of Price Gate (strictly opt-in via maxStopPctOfPrice)
  if (
    strategyOverrides?.maxStopPctOfPrice !== undefined &&
    strategyOverrides.maxStopPctOfPrice !== null &&
    entry > 0 &&
    grossRisk / entry > strategyOverrides.maxStopPctOfPrice
  ) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "REJECTED_STOP_TOO_WIDE",
        `${playbookId} stop pct ${((grossRisk / entry) * 100).toFixed(3)}% > max ${(strategyOverrides.maxStopPctOfPrice * 100).toFixed(2)}%`
      ),
    };
  }

  // V4.2 Gate 2: trendMinBodyRatio (TREND_VALUE_PULLBACK only; RANGE_SWEEP_REVERSION exempt!)
  if (
    playbookId === "TREND_VALUE_PULLBACK" &&
    strategyOverrides?.trendMinBodyRatio !== undefined &&
    strategyOverrides.trendMinBodyRatio > 0 &&
    geom.bodyRatio < strategyOverrides.trendMinBodyRatio
  ) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "REJECTED_SETUP_QUALITY_GATE",
        `TREND_VALUE_PULLBACK body ratio ${(geom.bodyRatio * 100).toFixed(1)}% < min ${(strategyOverrides.trendMinBodyRatio * 100).toFixed(0)}%`
      ),
    };
  }

  // V4.4 Opt-In P1 gates: disableP1Wick & p1MinSweepDepthAtr (TREND_VALUE_PULLBACK only)
  if (
    playbookId === "TREND_VALUE_PULLBACK" &&
    strategyOverrides?.disableP1Wick &&
    magnetKind === "P1_WICK_EMA20_PULLBACK"
  ) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "REJECTED_SETUP_QUALITY_GATE",
        `TREND_VALUE_PULLBACK P1_WICK_EMA20_PULLBACK disabled by disableP1Wick`
      ),
    };
  }
  if (
    playbookId === "TREND_VALUE_PULLBACK" &&
    strategyOverrides?.p1MinSweepDepthAtr !== undefined &&
    strategyOverrides.p1MinSweepDepthAtr > 0 &&
    (draft.sweepDepthAtr ?? 0) < strategyOverrides.p1MinSweepDepthAtr
  ) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "REJECTED_SETUP_QUALITY_GATE",
        `TREND_VALUE_PULLBACK sweep depth ${(draft.sweepDepthAtr ?? 0).toFixed(3)} ATR < min ${strategyOverrides.p1MinSweepDepthAtr.toFixed(3)} ATR`
      ),
    };
  }

  // V4.4 Opt-In trendMaxEma20DistAtr (TREND_VALUE_PULLBACK only)
  if (
    playbookId === "TREND_VALUE_PULLBACK" &&
    strategyOverrides?.trendMaxEma20DistAtr !== undefined &&
    strategyOverrides.trendMaxEma20DistAtr !== null &&
    trigAtr > 0
  ) {
    const absEmaDistAtr = Math.abs(entry - trigEma20) / trigAtr;
    if (absEmaDistAtr > strategyOverrides.trendMaxEma20DistAtr) {
      return {
        status: "REJECTED",
        candidate: mkCandidate(
          "REJECTED_SETUP_QUALITY_GATE",
          `TREND_VALUE_PULLBACK |entry - EMA20| ${absEmaDistAtr.toFixed(2)} ATR > max ${strategyOverrides.trendMaxEma20DistAtr.toFixed(2)} ATR`
        ),
      };
    }
  }

  // Target selection (supports V4.2 & V4.3 Pay-Yourself-First exitModel when explicitly set)
  const exitModel = strategyOverrides?.exitModel;
  const isHybridRangeSplit =
    exitModel === "HYBRID_TREND_FIX_RANGE_SPLIT60" && playbookId === "RANGE_SWEEP_REVERSION";
  const isHybridTrendFix =
    exitModel === "HYBRID_TREND_FIX_RANGE_SPLIT60" && playbookId !== "RANGE_SWEEP_REVERSION";
  const isSplit50 = exitModel === "SPLIT_50_1_0R_2_25R";
  const isSplit60 = exitModel === "SPLIT_60_0_90R_2_0R" || isHybridRangeSplit;
  const splitTp1R = isSplit50 ? 1.0 : isSplit60 ? 0.9 : undefined;
  const splitTp2R = isSplit50 ? 2.25 : isSplit60 ? 2.0 : undefined;
  const splitFraction = isSplit50 ? 0.5 : isSplit60 ? 0.6 : undefined;

  const defaultTargetR =
    isHybridTrendFix
      ? 1.25
      : exitModel === "FIXED_1_15"
        ? 1.15
        : profile.mode === "SCALP"
          ? playbookId === "RANGE_SWEEP_REVERSION"
            ? 1.25
            : 1.35
          : playbookId === "RANGE_SWEEP_REVERSION"
            ? 1.5
            : 1.6;
  const baseTargetR =
    strategyOverrides?.targetNetRR !== undefined
      ? playbookId === "RANGE_SWEEP_REVERSION"
        ? Math.min(strategyOverrides.targetNetRR, profile.mode === "SCALP" ? 1.4 : 1.75)
        : strategyOverrides.targetNetRR
      : defaultTargetR;
  const targetR = splitTp2R ?? baseTargetR;

  const baseRiskForTarget =
    p3StopMode === "STRUCTURAL_S1" && p3LegacyStopDistForTp !== null
      ? Math.min(grossRisk, p3LegacyStopDistForTp)
      : grossRisk;
  const rewardForTarget =
    (baseRiskForTarget + gateRoundTripCost) * targetR + gateRoundTripCost;
  let chosenTarget = roundToTick(
    direction === "LONG" ? entry + rewardForTarget : entry - rewardForTarget,
    costs.tickSize
  );
  // E2 Retest guarantee: never shrink TP below the original signal-close TP price
  if (p3RetestOriginalTpPrice !== null) {
    if (direction === "LONG" && p3RetestOriginalTpPrice > chosenTarget) {
      chosenTarget = p3RetestOriginalTpPrice;
    } else if (direction === "SHORT" && p3RetestOriginalTpPrice < chosenTarget) {
      chosenTarget = p3RetestOriginalTpPrice;
    }
  }
  let tp1Price: number | undefined;
  let tp1Fraction: number | undefined;
  let runnerBeOffsetR: number | undefined;
  if (splitTp1R !== undefined && splitFraction !== undefined) {
    const rewardForTp1 =
      (grossRisk + gateRoundTripCost) * splitTp1R + gateRoundTripCost;
    tp1Price = roundToTick(
      direction === "LONG" ? entry + rewardForTp1 : entry - rewardForTp1,
      costs.tickSize
    );
    tp1Fraction = splitFraction;
    runnerBeOffsetR = 0.05;
  } else if (
    exitModel === "BE_PROTECT_0_95R" ||
    exitModel === "BE_PROTECT_0_90R" ||
    exitModel === "BE_PROTECT_1_10R"
  ) {
    runnerBeOffsetR = strategyOverrides?.beProtectStopOffsetR ?? 0.05;
  }

  let targetLabel =
    isSplit50
      ? `Split 50% 1.00R / 2.25R`
      : isSplit60
        ? `Split 60% 0.90R / 2.00R`
        : exitModel === "SWING_HL_LH_TRAIL"
          ? `SwingTrail ${targetR.toFixed(2)}R`
          : `${playbookId === "RANGE_SWEEP_REVERSION" ? "Range" : playbookId === "SESSION_BOS_CONTINUATION" || playbookId === "P2_SESSION_BOS_RETEST" ? "BOS" : "Value"} ${targetR.toFixed(2)}R`;

  // Opposing active HTF magnets check (smart front-run + soft penalty instead of blind kills)
  const softHandling = strategyOverrides?.softOpposingMagnetHandling ?? true;
  const minFrontRunR =
    strategyOverrides?.minNetRROverride ?? (profile.mode === "SCALP" ? 1.05 : 1.2);

  const opposingMagnets = activeMagnets
    .filter((m) => !m.mitigated && (direction === "LONG" ? m.price > entry : m.price < entry))
    .sort((a, b) => (direction === "LONG" ? a.price - b.price : b.price - a.price));

  // Exact cost-adjusted front-run distance matching softMagnetWarning (0.1 * trigAtr buffer)
  const opposingWallDistNetR =
    opposingMagnets.length > 0 && grossRisk + gateRoundTripCost > 0
      ? (() => {
          const nearest = opposingMagnets[0];
          const frPx = roundToTick(
            direction === "LONG"
              ? nearest.price - 0.1 * trigAtr
              : nearest.price + 0.1 * trigAtr,
            costs.tickSize
          );
          const frRew = direction === "LONG" ? frPx - entry : entry - frPx;
          return Math.max(
            0,
            (frRew - gateRoundTripCost) / (grossRisk + gateRoundTripCost)
          );
        })()
      : null;

  // V4.4 Opt-In DOL_MAGNET_ANCHORED target mode (nearest unmitigated ERL/IRL pool, 0.08 * 15m ATR front-run, 1.10..2.40R, cap 2.00R)
  if (strategyOverrides?.targetMode === "DOL_MAGNET_ANCHORED" && opposingMagnets.length > 0) {
    const ctxAtr15m =
      classification.contextAtr && classification.contextAtr > 0
        ? classification.contextAtr
        : trigAtr * 1.5;
    const dolPool = opposingMagnets[0];
    const dolFrontRun = roundToTick(
      direction === "LONG"
        ? dolPool.price - 0.08 * ctxAtr15m
        : dolPool.price + 0.08 * ctxAtr15m,
      costs.tickSize
    );
    const dolReward = direction === "LONG" ? dolFrontRun - entry : entry - dolFrontRun;
    const dolNetRR =
      (dolReward - gateRoundTripCost) / (grossRisk + gateRoundTripCost);
    if (dolNetRR >= 1.1 && dolNetRR <= 2.4) {
      const cappedR = Math.min(dolNetRR, 2.0);
      if (dolNetRR > 2.0) {
        const capDist =
          (grossRisk + gateRoundTripCost) * 2.0 + gateRoundTripCost;
        chosenTarget = roundToTick(
          direction === "LONG" ? entry + capDist : entry - capDist,
          costs.tickSize
        );
        targetLabel = `DOL ${dolPool.kind} (cap 2.00R)`;
      } else {
        chosenTarget = dolFrontRun;
        targetLabel = `DOL ${dolPool.kind} (${cappedR.toFixed(2)}R)`;
      }
    }
  }

  // V4.4 / Phase 1 Opt-In hardOpposingWallDistNetR (and V4.4 alias hardOpposingWallDistR)
  const effectiveHardWallNetR =
    strategyOverrides?.hardOpposingWallDistNetR !== undefined &&
    strategyOverrides.hardOpposingWallDistNetR !== null
      ? strategyOverrides.hardOpposingWallDistNetR
      : strategyOverrides?.hardOpposingWallDistR;
  if (
    effectiveHardWallNetR !== undefined &&
    effectiveHardWallNetR !== null &&
    effectiveHardWallNetR > 0 &&
    opposingWallDistNetR !== null &&
    opposingWallDistNetR < effectiveHardWallNetR
  ) {
    const nearest = opposingMagnets[0];
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "REJECTED_BLOCKED_BY_OPPOSING_MAGNET",
        `Unmitigated ${nearest.kind} @ ${nearest.price.toFixed(2)} front-run path ${opposingWallDistNetR.toFixed(2)}R < min ${effectiveHardWallNetR.toFixed(2)}R`,
        Number(opposingWallDistNetR.toFixed(2)),
        opposingMagnets.length
      ),
    };
  }

  let softMagnetWarning: string | undefined;
  let convictionPenalty = 0;

  if (opposingMagnets.length > 0) {
    const nearest = opposingMagnets[0];
    const magnetBetweenEntryAndTp =
      direction === "LONG" ? nearest.price <= chosenTarget : nearest.price >= chosenTarget;

    if (magnetBetweenEntryAndTp) {
      const frontRunPrice = roundToTick(
        direction === "LONG" ? nearest.price - 0.1 * trigAtr : nearest.price + 0.1 * trigAtr,
        costs.tickSize
      );
      const frReward = direction === "LONG" ? frontRunPrice - entry : entry - frontRunPrice;
      const frNetRR =
        (frReward - gateRoundTripCost) / (grossRisk + gateRoundTripCost);

      if (frNetRR >= minFrontRunR) {
        chosenTarget = frontRunPrice;
        targetLabel = `Front-Run ${nearest.kind} (${frNetRR.toFixed(2)}R)`;
      } else {
        const isMajorDaily = nearest.kind === "PDH" || nearest.kind === "PDL";
        if (isMajorDaily && frNetRR < 0.65) {
          return {
            status: "REJECTED",
            candidate: mkCandidate(
              "REJECTED_BLOCKED_BY_OPPOSING_MAGNET",
              `Unmitigated ${nearest.kind} @ ${nearest.price.toFixed(2)} blocks path at ${Math.max(0, frNetRR).toFixed(2)}R < 0.65R`,
              Number(frNetRR.toFixed(2)),
              opposingMagnets.length
            ),
          };
        }
        if (!softHandling) {
          return {
            status: "REJECTED",
            candidate: mkCandidate(
              "REJECTED_BLOCKED_BY_OPPOSING_MAGNET",
              `Opposing ${nearest.kind} @ ${nearest.price.toFixed(2)} (${Math.max(0, frNetRR).toFixed(2)}R < ${minFrontRunR.toFixed(2)}R)`,
              Number(frNetRR.toFixed(2)),
              opposingMagnets.length
            ),
          };
        }
        softMagnetWarning = `Nearby opposing ${nearest.kind} (${Math.max(0, frNetRR).toFixed(2)}R) — watch reaction`;
        convictionPenalty = -8;
      }
    }
  }

  const grossReward = direction === "LONG" ? chosenTarget - entry : entry - chosenTarget;
  const grossRR = grossReward / grossRisk;
  const netRR =
    (grossReward - gateRoundTripCost) / (grossRisk + gateRoundTripCost);
  const opposingWallDistR =
    opposingMagnets.length > 0 && grossRisk + gateRoundTripCost > 0
      ? Math.max(
          0,
          ((direction === "LONG"
            ? opposingMagnets[0].price - entry
            : entry - opposingMagnets[0].price) -
            gateRoundTripCost) /
            (grossRisk + gateRoundTripCost)
        )
      : null;
  const minAcceptedNetRR =
    p3StopMode === "STRUCTURAL_S1"
      ? 1.0
      : wideStopRecovered
        ? Math.max(minFrontRunR, 1.25)
        : wideBarHybridLimitApplied
          ? Math.max(minFrontRunR, 1.15)
          : minFrontRunR;

  if (netRR < minAcceptedNetRR) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "REJECTED_NET_RR_TOO_LOW",
        `${playbookId} ${targetLabel} Net R:R ${netRR.toFixed(2)} < min ${minAcceptedNetRR.toFixed(2)}`,
        Number(netRR.toFixed(2)),
        opposingMagnets.length
      ),
    };
  }

  // V4.3 Opt-In SMART_TREND_150 ADR policy
  const isSmartTrendAdr = strategyOverrides?.adrPolicy === "SMART_TREND_150";
  const ema20DistFromEntryAtr =
    trigAtr > 0
      ? (direction === "LONG" ? entry - trigEma20 : trigEma20 - entry) / trigAtr
      : 0;
  let maxAdrConsumptionOverride: number | undefined;
  if (isSmartTrendAdr) {
    if (playbookId === "RANGE_SWEEP_REVERSION") {
      maxAdrConsumptionOverride = 0.9;
    } else if (
      (playbookId === "TREND_VALUE_PULLBACK" || playbookId === "P2_SESSION_BOS_RETEST") &&
      ema20DistFromEntryAtr <= 1.25
    ) {
      maxAdrConsumptionOverride = 1.5;
    }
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
    fridayCutoffUtcHour: strategyOverrides?.fridayCutoffUtcHour,
    maxAdrConsumptionOverride,
  });

  if (!psychResult.allowed) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "BLOCKED_BY_PSYCHOLOGY_GUARD",
        psychResult.detail,
        Number(netRR.toFixed(2)),
        opposingMagnets.length,
        undefined,
        psychResult.reason
      ),
    };
  }

  // V4.2 Gate 1 & Gate 3: trendLongMaxDrPos & blockWrongSideRangeFade using exact dealingRangePos
  const drPos = psychResult.context.dealingRangePos;
  if (
    playbookId === "TREND_VALUE_PULLBACK" &&
    direction === "LONG" &&
    strategyOverrides?.trendLongMaxDrPos !== undefined &&
    strategyOverrides.trendLongMaxDrPos !== null &&
    drPos > strategyOverrides.trendLongMaxDrPos
  ) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "REJECTED_SETUP_QUALITY_GATE",
        `TREND_VALUE_PULLBACK LONG DR ${(drPos * 100).toFixed(0)}% > max ${(strategyOverrides.trendLongMaxDrPos * 100).toFixed(0)}%`,
        Number(netRR.toFixed(2)),
        opposingMagnets.length
      ),
    };
  }
  if (
    playbookId === "TREND_VALUE_PULLBACK" &&
    direction === "SHORT" &&
    strategyOverrides?.trendShortMinDrPos !== undefined &&
    strategyOverrides.trendShortMinDrPos !== null &&
    drPos < strategyOverrides.trendShortMinDrPos
  ) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "REJECTED_SETUP_QUALITY_GATE",
        `TREND_VALUE_PULLBACK SHORT DR ${(drPos * 100).toFixed(0)}% < min ${(strategyOverrides.trendShortMinDrPos * 100).toFixed(0)}%`,
        Number(netRR.toFixed(2)),
        opposingMagnets.length
      ),
    };
  }
  if (playbookId === "RANGE_SWEEP_REVERSION" && strategyOverrides?.disableDr24Low) {
    if (magnetKind === "P3_RANGE_DR24_LOW") {
      return {
        status: "REJECTED",
        candidate: mkCandidate(
          "REJECTED_SETUP_QUALITY_GATE",
          `P3_RANGE_DR24_LOW disabled by disableDr24Low`,
          Number(netRR.toFixed(2)),
          opposingMagnets.length
        ),
      };
    }
  }
  if (playbookId === "RANGE_SWEEP_REVERSION" && strategyOverrides?.blockMidRangeReversion) {
    if (drPos >= 0.35 && drPos <= 0.65) {
      return {
        status: "REJECTED",
        candidate: mkCandidate(
          "REJECTED_SETUP_QUALITY_GATE",
          `Mid-range P3 reversion blocked at DR ${(drPos * 100).toFixed(0)}% in [35%, 65%]`,
          Number(netRR.toFixed(2)),
          opposingMagnets.length
        ),
      };
    }
  }
  if (
    playbookId === "RANGE_SWEEP_REVERSION" &&
    strategyOverrides?.p3RequireNoH1ImpulseConflict &&
    h1Candles &&
    h1Candles.length >= 52
  ) {
    const h1Ema20Now = getLatestEma(h1Candles, 20);
    const h1Ema20Prev3 = getLatestEma(h1Candles.slice(0, -3), 20);
    const h1Ema50Now = getLatestEma(h1Candles, 50);
    const h1Atr = getLatestAtr(h1Candles, 14);
    if (
      h1Ema20Now !== null &&
      h1Ema20Prev3 !== null &&
      h1Ema50Now !== null &&
      h1Atr !== null &&
      h1Atr > 0
    ) {
      const slopeNorm = (h1Ema20Now - h1Ema20Prev3) / h1Atr;
      const len = h1Candles.length;
      let swingHigh = -Infinity;
      let swingLow = Infinity;
      for (let i = len - 8; i <= len - 3; i++) {
        if (i < 0) continue;
        if (h1Candles[i].high > swingHigh) swingHigh = h1Candles[i].high;
        if (h1Candles[i].low < swingLow) swingLow = h1Candles[i].low;
      }
      const c1 = h1Candles[len - 1];
      const c2 = h1Candles[len - 2];
      const strongBearImpulse =
        h1Ema20Now < h1Ema50Now &&
        slopeNorm <= -0.25 &&
        c1.close < swingLow &&
        c2.close < swingLow;
      const strongBullImpulse =
        h1Ema20Now > h1Ema50Now &&
        slopeNorm >= 0.25 &&
        c1.close > swingHigh &&
        c2.close > swingHigh;
      if (
        (direction === "LONG" && strongBearImpulse) ||
        (direction === "SHORT" && strongBullImpulse)
      ) {
        return {
          status: "REJECTED",
          candidate: mkCandidate(
            "REJECTED_SETUP_QUALITY_GATE",
            `P3 ${direction} blocked by opposing 1H impulse (slope ${slopeNorm.toFixed(2)}, 2 closes outside 6-bar 1H swing)`,
            Number(netRR.toFixed(2)),
            opposingMagnets.length
          ),
        };
      }
    }
  }
  if (playbookId === "RANGE_SWEEP_REVERSION" && strategyOverrides?.blockWrongSideRangeFade) {
    if (direction === "SHORT" && drPos < 0.35) {
      return {
        status: "REJECTED",
        candidate: mkCandidate(
          "REJECTED_SETUP_QUALITY_GATE",
          `Wrong-side RANGE SHORT fade at DR ${(drPos * 100).toFixed(0)}% < 35%`,
          Number(netRR.toFixed(2)),
          opposingMagnets.length
        ),
      };
    }
    if (direction === "LONG" && drPos > 0.65) {
      return {
        status: "REJECTED",
        candidate: mkCandidate(
          "REJECTED_SETUP_QUALITY_GATE",
          `Wrong-side RANGE LONG fade at DR ${(drPos * 100).toFixed(0)}% > 65%`,
          Number(netRR.toFixed(2)),
          opposingMagnets.length
        ),
      };
    }
  }

  const limitExpiryBars =
    p3EntryMode === "RETEST_E2"
      ? 3
      : strategyOverrides?.limitExpiryTriggerBars ?? 2;
  const limitExpiryMinutes = limitExpiryBars * (TF_MS[profile.triggerTf] / 60_000);

  // --- Phase 03 Opt-In Market Intelligence Gates (strictly skipped when OFF/LEGACY) ---
  let p3Trap: LiquidityTrapAssessment | null = null;
  let p3ReentryClass: ReentryClassification = "GENUINE_NEW_OPPORTUNITY";
  let p3OpportunityId: string | undefined;

  const mkP3Explain = (
    outcome: "APPROVED" | "REJECTED",
    reason: string
  ): Phase3DecisionExplanation | undefined => {
    if (!p3Active) return undefined;
    return {
      marketBehaviour: p3Behaviour?.state ?? "TRANSITIONAL_CONFLICT",
      marketBehaviourReason: p3Behaviour?.reason ?? "N/A",
      playbook: playbookId,
      liquidityEvent: magnetKind,
      liquidityState: p3Trap?.levelState ?? "FRESH_LEVEL",
      rejectionQuality: p3Trap?.rejectionQuality ?? "NEUTRAL",
      entryConfirmation: p3EntryNote,
      structuralInvalidation: p3StopNote,
      targetJustification: targetLabel,
      opposingWallDistNetR:
        opposingWallDistNetR !== null ? Number(opposingWallDistNetR.toFixed(3)) : null,
      executionCostUsd: Number(effectiveRoundTripCost.toFixed(4)),
      netRR: Number(netRR.toFixed(2)),
      reentryClassification: p3ReentryClass,
      ...(p3OpportunityId ? { opportunityId: p3OpportunityId } : {}),
      outcome,
      reason,
    };
  };

  if (p3Active) {
    // B1: Market Behaviour Routing
    if (p3MbMode === "ROUTING" && p3Behaviour) {
      const compat = isPlaybookCompatibleWithBehaviour(playbookId, p3Behaviour.state);
      if (!compat.allowed) {
        const rej = mkCandidate(
          "REJECTED_SETUP_QUALITY_GATE",
          `[P3_B1] ${compat.reason} (${p3Behaviour.reason})`,
          Number(netRR.toFixed(2)),
          opposingMagnets.length
        );
        rej.phase3Decision = mkP3Explain("REJECTED", compat.reason);
        return { status: "REJECTED", candidate: rej };
      }
    }

    // B2: Liquidity Trap Validation (STRICT = all playbooks, RANGE_ONLY_STRICT = C1 RANGE_SWEEP_REVERSION only)
    const shouldRunLt =
      p3LtMode === "SHADOW" ||
      p3LtMode === "STRICT" ||
      (p3LtMode === "RANGE_ONLY_STRICT" && playbookId === "RANGE_SWEEP_REVERSION");
    if (shouldRunLt) {
      p3Trap = evaluateLiquidityTrap({
        playbookId,
        direction,
        levelLabel: magnetKind,
        levelPrice: magnetAnchorPrice,
        triggerCandles,
        trigAtr,
        opposingWallDistNetR,
      });
      const enforceLtBlock =
        p3LtMode === "STRICT" ||
        (p3LtMode === "RANGE_ONLY_STRICT" && playbookId === "RANGE_SWEEP_REVERSION");
      if (enforceLtBlock && !p3Trap.allowed) {
        const rej = mkCandidate(
          "REJECTED_SETUP_QUALITY_GATE",
          `[${p3LtMode === "RANGE_ONLY_STRICT" ? "P4_C1" : "P3_B2"}] ${p3Trap.reason}`,
          Number(netRR.toFixed(2)),
          opposingMagnets.length
        );
        rej.phase3Decision = mkP3Explain("REJECTED", p3Trap.reason);
        return { status: "REJECTED", candidate: rej };
      }
    }

    // B3: Confirmed Entry (E1) — causal micro confirmation + optional 1-bar delayed wait
    if (p3EntryMode === "CONFIRMED_E1") {
      const conf = checkConfirmedEntryE1(bar, prevBar, direction);
      p3EntryNote = conf.reason;
      if (!conf.confirmed) {
        if (!isDelayedE1Retry && onAwaitE1Confirmation) {
          onAwaitE1Confirmation({
            playbookId,
            direction,
            sweepExtreme,
            armedBarTime: bar.time,
          });
        }
        const rej = mkCandidate(
          "REJECTED_SETUP_QUALITY_GATE",
          `[P3_B3] ${conf.reason}${!isDelayedE1Retry ? " (awaiting 1-bar confirm)" : " (expired)"}`,
          Number(netRR.toFixed(2)),
          opposingMagnets.length
        );
        rej.phase3Decision = mkP3Explain("REJECTED", conf.reason);
        return { status: "REJECTED", candidate: rej };
      }
    }

    // B6: Structural Repeated-Entry Control (pure lookup; ledger mutates ONLY on actual fills/closes!)
    if (p3ReentryMode === "STRUCTURAL" && checkStructuralReentry) {
      const ctxPivots = contextCandles ? extractConfirmedSwings(contextCandles, 2, 2, 36) : [];
      const latestPivotTime =
        ctxPivots.length > 0 ? ctxPivots[ctxPivots.length - 1].time : Math.floor(bar.time / (4 * 3_600_000));
      const dayKey = Math.floor(bar.time / 86_400_000);
      const priceBucket = trigAtr > 0 ? Math.round(magnetAnchorPrice / (0.5 * trigAtr)) : Math.round(magnetAnchorPrice);
      const oppKey: StructuralOpportunityKey = {
        instrument,
        direction,
        playbookId,
        impulseLegId: `LEG_${latestPivotTime}`,
        liquidityEventId: `EVT_${dayKey}_${magnetKind}_${priceBucket}`,
        levelId: magnetKind,
        levelPrice: magnetAnchorPrice,
        barTimeMs: bar.time,
      };
      const reentry = checkStructuralReentry(oppKey, classification.contextAtr ?? trigAtr);
      p3ReentryClass = reentry.classification;
      p3OpportunityId = reentry.opportunityId;
      if (!reentry.allowed) {
        const rej = mkCandidate(
          "REJECTED_SETUP_QUALITY_GATE",
          `[P3_B6] ${reentry.reason}`,
          Number(netRR.toFixed(2)),
          opposingMagnets.length
        );
        rej.phase3Decision = mkP3Explain("REJECTED", reentry.reason);
        return { status: "REJECTED", candidate: rej };
      }
    }
  }

  // Decouple Pillar 5 Target Realism for SPLIT_* exits so exitModel ablations never flip conviction grades
  const convictionNetRR = splitTp1R !== undefined ? baseTargetR : netRR;
  const autoApprovePolicy = strategyOverrides?.autoApprovePolicy;

  const { setupGrade, convictionScore, deskRecommendation, gradeReasons } = scoreTradeConviction({
    direction,
    bias: classification.bias,
    session: classification.regime.session,
    bodyRatio: geom.bodyRatio,
    netRR: convictionNetRR,
    atrRatio: classification.regime.atrRatio,
    isExternalSweep: playbookId === "RANGE_SWEEP_REVERSION",
    entryType,
    isMtfAligned1h15m: playbookId !== "RANGE_SWEEP_REVERSION",
    dealingRangePos: psychResult.context.dealingRangePos,
    ema20DistAtr: psychResult.context.ema20DistAtr,
    adrUsedPct: psychResult.context.adrUsedPct,
    setupArchetype: playbookId,
    mentalState: psychResult.mentalState,
    playbookId,
    executionRegime: classification.executionRegime,
    convictionPenalty,
    softMagnetWarning,
    autoApprovePolicy,
    allowHighAtrExpansion: strategyOverrides?.allowHighAtrExpansion,
  });

  // V4.2 Top-Down 4H Macro Tide Filter (strictly opt-in via htfTideMode)
  const htfTideMode = strategyOverrides?.htfTideMode ?? "OFF";
  let htfTideInfo: {
    direction: "BULL_TIDE" | "BEAR_TIDE" | "NEUTRAL_TIDE";
    source: "PRIMARY_4H_EMA50_ADX" | "FALLBACK_EMA20_24H";
    adx?: number;
    slope?: number;
  } | null = null;
  if (htfTideMode !== "OFF") {
    const endCloseMs = bar.time + TF_MS[profile.triggerTf];
    const tide = computeHtfTideState({
      h4Candles: h4Candles ?? [],
      minCompleteness: 0.8,
      endCloseMs,
    });
    htfTideInfo = {
      direction: tide.direction,
      source: tide.source,
      adx: tide.adx14 ?? undefined,
      slope: tide.ema20SlopeNorm ?? undefined,
    };
    const tideRes = evaluateHtfTideFilter({
      tide,
      direction,
      playbookId,
      magnetKind,
      magnetPrice: magnetAnchorPrice,
      setupGrade,
      m15Candles: contextCandles,
      htfTideMode,
      blockTrendAgainst4HTide: strategyOverrides?.blockTrendAgainst4HTide,
    });
    if (!tideRes.allowed) {
      return {
        status: "REJECTED",
        candidate: mkCandidate(
          "BLOCKED_BY_HTF_TIDE",
          tideRes.reason,
          Number(netRR.toFixed(2)),
          opposingMagnets.length
        ),
      };
    }
  }

  // Classify V4.2 / V4.3 risk tier cleanly
  const atrVal = classification.regime.atrRatio ?? 1;
  const isP1Wick = magnetKind.startsWith("P1_WICK");
  const isAdrExpandedTrend =
    isSmartTrendAdr &&
    (playbookId === "TREND_VALUE_PULLBACK" || playbookId === "P2_SESSION_BOS_RETEST") &&
    psychResult.context.adrUsedPct > 0.85 &&
    psychResult.context.adrUsedPct <= 1.5;
  const isHighAtrAPlus =
    setupGrade === "A+" &&
    atrVal > 1.65 &&
    (!strategyOverrides?.allowHighAtrExpansion || atrVal <= 2.2) &&
    convictionScore >= 80 &&
    (strategyOverrides?.allowHighAtrExpansion ? true : !isP1Wick) &&
    psychResult.mentalState === "CALM" &&
    convictionNetRR <= 2.55;
  const riskTier =
    isAdrExpandedTrend && setupGrade === "A+"
      ? ("ADR_EXPANSION_A_PLUS" as const)
      : setupGrade === "A+" && atrVal <= 1.65
        ? ("A_PLUS" as const)
        : isHighAtrAPlus &&
            (autoApprovePolicy === "AUTO_A_PLUS_PLUS_HIGH_ATR" ||
              strategyOverrides?.allowHighAtrExpansion)
          ? ("HIGH_VOL_A_PLUS" as const)
          : setupGrade === "A"
            ? ("GRADE_A" as const)
            : ("OTHER" as const);

  const notes: string[] = [
    `v4 ${playbookId} (${classification.trendStackLabel})`,
    `${profile.triggerTf} body ${(geom.bodyRatio * 100).toFixed(0)}% • ${entryType}${entryType === "LIMIT" ? ` (${entryPullbackNote}, ${limitExpiryMinutes}m exp)` : " (next open)"}`,
    `ADR ${(psychResult.context.adrUsedPct * 100).toFixed(0)}% • EMA20 ${psychResult.context.ema20DistAtr >= 0 ? "+" : ""}${psychResult.context.ema20DistAtr.toFixed(2)} ATR • State ${psychResult.mentalState}`,
    `Grade ${setupGrade} (${convictionScore}/100 • ${deskRecommendation})`,
  ];
  if (htfTideInfo) {
    notes.push(`4H Tide ${htfTideInfo.direction} (${htfTideInfo.source})`);
  }
  if (softMagnetWarning) {
    notes.push(`Warning: ${softMagnetWarning} (${convictionPenalty}pt)`);
  }

  const dossierId = `DOS_${instrument}_${profile.mode}_${direction}_${bar.time}`;
  const dossier: TradeDossier = {
    id: dossierId,
    createdAt: bar.time,
    instrument,
    mode: profile.mode,
    direction,
    setupTimeframe: profile.setupTf,
    triggerTimeframe: profile.triggerTf,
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
    ...(tp1Price !== undefined ? { tp1Price, tp1Fraction, runnerBeOffsetR } : {}),
    ...(tp1Price === undefined && runnerBeOffsetR !== undefined ? { runnerBeOffsetR } : {}),
    ...(exitModel ? { exitModel } : {}),
    setupGrade,
    convictionScore,
    deskRecommendation,
    gradeReasons,
    setupArchetype: playbookId,
    playbookId,
    executionRegime: classification.executionRegime,
    ...(softMagnetWarning ? { softMagnetWarning } : {}),
    ...(convictionPenalty !== 0 ? { convictionPenalty } : {}),
    ...(htfTideInfo
      ? {
          htfTideDirection: htfTideInfo.direction,
          htfTideSource: htfTideInfo.source,
          ...(htfTideInfo.adx !== undefined ? { htfTideAdx: htfTideInfo.adx } : {}),
          ...(htfTideInfo.slope !== undefined ? { htfTideSlope: htfTideInfo.slope } : {}),
        }
      : {}),
    ...(strategyOverrides?.htfTideMode ||
    strategyOverrides?.exitModel ||
    strategyOverrides?.adrPolicy === "SMART_TREND_150" ||
    strategyOverrides?.autoApprovePolicy === "AUTO_A_PLUS_PLUS_HIGH_ATR" ||
    strategyOverrides?.allowHighAtrExpansion
      ? { riskTier }
      : {}),
    ...(draft.sweepDepthAtr !== undefined ? { sweepDepthAtr: draft.sweepDepthAtr } : {}),
    ...(draft.rejectionWickRatio !== undefined
      ? { rejectionWickRatio: draft.rejectionWickRatio }
      : {}),
    stopPctOfPrice: entry > 0 ? Number((grossRisk / entry).toFixed(5)) : 0,
    opposingWallDistR:
      opposingWallDistR !== null ? Number(opposingWallDistR.toFixed(3)) : null,
    opposingWallDistNetR:
      opposingWallDistNetR !== null ? Number(opposingWallDistNetR.toFixed(3)) : null,
    triggerBarRangeAtr: Number(barRangeAtr.toFixed(3)),
    bodyRatio: Number(geom.bodyRatio.toFixed(3)),
    ...(missing1mLast60m !== undefined ? { missing1mLast60m } : {}),
    ...(wideStopRecovered ? { wideStopRecovered: true } : {}),
    psychologyContext: psychResult.context,
    ...(p3Active
      ? {
          phase3Decision: mkP3Explain(
            "APPROVED",
            `Confirmed ${direction} ${playbookId} (${p3Behaviour?.state ?? "N/A"}, ${p3EntryNote}, ${p3StopNote})`
          ),
        }
      : {}),
  };

  const outCandidate = mkCandidate(
    "CONFIRMED_SIGNAL",
    `Confirmed ${direction} ${playbookId} targeting ${targetLabel} (Net 1:${netRR.toFixed(2)}, Grade ${setupGrade})`,
    Number(netRR.toFixed(2)),
    opposingMagnets.length,
    dossierId
  );
  if (p3Active && dossier.phase3Decision) {
    outCandidate.phase3Decision = dossier.phase3Decision;
  }

  return {
    status: "SIGNAL",
    dossier,
    candidate: outCandidate,
  };
}
