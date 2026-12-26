import { scoreTradeConviction } from "./conviction";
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
import { isXauMarketClosedUtc } from "./regime-gate";
import { isBarQualityAcceptable } from "./ring-buffer";
import {
  TF_MS,
  type Candle,
  type CandidateAuditRecord,
  type CostModel,
  type DeskPsychologyConfig,
  type Direction,
  type ExecutionRegime,
  type Instrument,
  type MagnetLevel,
  type MarketBias,
  type ModeProfile,
  type PlaybookId,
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
  return scalpModel === "V4_MULTI_PLAYBOOK_5M" || scalpModel === "V4_MULTI_PLAYBOOK_15M";
}

export function getV4PsychologyConfig(
  mode: TradingMode,
  overrides?: Partial<DeskPsychologyConfig>
): DeskPsychologyConfig {
  const base = mode === "SCALP" ? V4_SCALP_PSYCHOLOGY_CONFIG : V4_SWING_PSYCHOLOGY_CONFIG;
  return overrides ? { ...base, ...overrides } : { ...base };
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
    // Extended active London + Pre-NY + NY liquidity window: 06:30 - 17:30 UTC
    if (utcMin < 390 || utcMin >= 1050) {
      return makeBlocked("OUTSIDE_XAU_LIQUIDITY (06:30-17:30Z)", null, null);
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
  };
}

function detectRangeSweepReversion(params: {
  mode: TradingMode;
  triggerCandles: readonly Candle[];
  activeMagnets: readonly MagnetLevel[];
  trigAtr: number;
  tickSize: number;
}): PlaybookDraft | null {
  const { mode, triggerCandles, activeMagnets, trigAtr, tickSize } = params;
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
  if (c.close < c.open && ((closePosInRange <= 0.35 && upperWickRatio >= 0.3) || geom.bodyRatio >= 0.55)) {
    const sweptHigh = Math.max(c.high, prev.high);
    const matching = upperBounds
      .filter((b) => sweptHigh >= b.price + 0.05 * trigAtr && c.close < b.price)
      .sort((a, b) => b.priority - a.priority || b.price - a.price);
    if (matching.length > 0) {
      const bound = matching[0];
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
      };
    }
  }

  // Bullish sweep & reclaim inside lower range boundary
  if (c.close > c.open && ((closePosInRange >= 0.65 && lowerWickRatio >= 0.3) || geom.bodyRatio >= 0.55)) {
    const sweptLow = Math.min(c.low, prev.low);
    const matching = lowerBounds
      .filter((b) => sweptLow <= b.price - 0.05 * trigAtr && c.close > b.price)
      .sort((a, b) => b.priority - a.priority || a.price - b.price);
    if (matching.length > 0) {
      const bound = matching[0];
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
  } else if (classification.executionRegime === "CLEAN_RANGE") {
    if (enabledPlaybooks.has("RANGE_SWEEP_REVERSION")) {
      draft = detectRangeSweepReversion({
        mode: profile.mode,
        triggerCandles,
        activeMagnets,
        trigAtr,
        tickSize: costs.tickSize,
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
    rawStopLoss,
    maxStopAtrMult,
    sweepExtreme,
    shiftLevel,
    reclaimedPriorBoundary,
  } = draft;

  const geom = getCandleGeometry(bar);
  const barRangeAtr = geom.range / trigAtr;
  const entryModel = strategyOverrides?.entryModel ?? "HYBRID_CHASE_CAP";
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

  const { spread, roundTripCost: effectiveRoundTripCost } = estimateRoundTripCost(
    instrument,
    entry,
    costs,
    liveSpread,
    entryType
  );

  // Noise-proof structural stop enforcement
  const minStopDist =
    profile.mode === "SCALP"
      ? Math.max(0.75 * trigAtr, 3.5 * effectiveRoundTripCost)
      : Math.max(0.7 * trigAtr, 4.0 * effectiveRoundTripCost);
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

  // Target selection
  const defaultTargetR =
    profile.mode === "SCALP"
      ? playbookId === "RANGE_SWEEP_REVERSION"
        ? 1.25
        : 1.35
      : playbookId === "RANGE_SWEEP_REVERSION"
        ? 1.5
        : 1.6;
  const targetR =
    strategyOverrides?.targetNetRR !== undefined
      ? playbookId === "RANGE_SWEEP_REVERSION"
        ? Math.min(strategyOverrides.targetNetRR, profile.mode === "SCALP" ? 1.4 : 1.75)
        : strategyOverrides.targetNetRR
      : defaultTargetR;

  const rewardForTarget =
    (grossRisk + effectiveRoundTripCost) * targetR + effectiveRoundTripCost;
  let chosenTarget = roundToTick(
    direction === "LONG" ? entry + rewardForTarget : entry - rewardForTarget,
    costs.tickSize
  );
  let targetLabel = `${playbookId === "RANGE_SWEEP_REVERSION" ? "Range" : playbookId === "SESSION_BOS_CONTINUATION" ? "BOS" : "Value"} ${targetR.toFixed(2)}R`;

  // Opposing active HTF magnets check (smart front-run + soft penalty instead of blind kills)
  const softHandling = strategyOverrides?.softOpposingMagnetHandling ?? true;
  const minFrontRunR =
    strategyOverrides?.minNetRROverride ?? (profile.mode === "SCALP" ? 1.05 : 1.2);

  const opposingMagnets = activeMagnets
    .filter((m) => !m.mitigated && (direction === "LONG" ? m.price > entry : m.price < entry))
    .sort((a, b) => (direction === "LONG" ? a.price - b.price : b.price - a.price));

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
        (frReward - effectiveRoundTripCost) / (grossRisk + effectiveRoundTripCost);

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
    (grossReward - effectiveRoundTripCost) / (grossRisk + effectiveRoundTripCost);
  const minAcceptedNetRR = minFrontRunR;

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

  const limitExpiryBars = strategyOverrides?.limitExpiryTriggerBars ?? 2;
  const limitExpiryMinutes = limitExpiryBars * (TF_MS[profile.triggerTf] / 60_000);

  const { setupGrade, convictionScore, deskRecommendation, gradeReasons } = scoreTradeConviction({
    direction,
    bias: classification.bias,
    session: classification.regime.session,
    bodyRatio: geom.bodyRatio,
    netRR,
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
  });

  const notes: string[] = [
    `v4 ${playbookId} (${classification.trendStackLabel})`,
    `${profile.triggerTf} body ${(geom.bodyRatio * 100).toFixed(0)}% • ${entryType}${entryType === "LIMIT" ? ` (35% pullback, ${limitExpiryMinutes}m exp)` : " (next open)"}`,
    `ADR ${(psychResult.context.adrUsedPct * 100).toFixed(0)}% • EMA20 ${psychResult.context.ema20DistAtr >= 0 ? "+" : ""}${psychResult.context.ema20DistAtr.toFixed(2)} ATR • State ${psychResult.mentalState}`,
    `Grade ${setupGrade} (${convictionScore}/100 • ${deskRecommendation})`,
  ];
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
    setupGrade,
    convictionScore,
    deskRecommendation,
    gradeReasons,
    setupArchetype: playbookId,
    playbookId,
    executionRegime: classification.executionRegime,
    ...(softMagnetWarning ? { softMagnetWarning } : {}),
    ...(convictionPenalty !== 0 ? { convictionPenalty } : {}),
    psychologyContext: psychResult.context,
  };

  return {
    status: "SIGNAL",
    dossier,
    candidate: mkCandidate(
      "CONFIRMED_SIGNAL",
      `Confirmed ${direction} ${playbookId} targeting ${targetLabel} (Net 1:${netRR.toFixed(2)}, Grade ${setupGrade})`,
      Number(netRR.toFixed(2)),
      opposingMagnets.length,
      dossierId
    ),
  };
}
