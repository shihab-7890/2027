import { computeEmaSeries, getLatestAtr } from "./indicators";
import { isXauMarketClosedUtc } from "./regime-gate";
import { isBarQualityAcceptable } from "./ring-buffer";
import type {
  Candle,
  ExecutionRegime,
  Instrument,
  MarketBias,
  RegimeStatus,
  SessionTag,
} from "./types";

export interface AdxPoint {
  adx: number;
  plusDi: number;
  minusDi: number;
}

/**
 * Pure Causal Wilder ADX(period) +DI / -DI series.
 * Returns null prior to index (2 * period).
 */
export function computeAdxSeries(
  candles: readonly Candle[],
  period = 14
): (AdxPoint | null)[] {
  const n = candles.length;
  const out: (AdxPoint | null)[] = new Array(n).fill(null);
  if (period < 2 || n <= 2 * period) return out;

  const trs: number[] = new Array(n).fill(0);
  const plusDms: number[] = new Array(n).fill(0);
  const minusDms: number[] = new Array(n).fill(0);

  for (let i = 1; i < n; i++) {
    const cur = candles[i];
    const prev = candles[i - 1];
    trs[i] = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
    const upMove = cur.high - prev.high;
    const downMove = prev.low - cur.low;
    plusDms[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDms[i] = downMove > upMove && downMove > 0 ? downMove : 0;
  }

  let smoothTr = 0;
  let smoothPlusDm = 0;
  let smoothMinusDm = 0;
  for (let i = 1; i <= period; i++) {
    smoothTr += trs[i];
    smoothPlusDm += plusDms[i];
    smoothMinusDm += minusDms[i];
  }

  const dxValues: number[] = new Array(n).fill(0);
  const plusDiSeries: number[] = new Array(n).fill(0);
  const minusDiSeries: number[] = new Array(n).fill(0);

  const calcDiDx = (idx: number) => {
    const plusDi = smoothTr > 0 ? (100 * smoothPlusDm) / smoothTr : 0;
    const minusDi = smoothTr > 0 ? (100 * smoothMinusDm) / smoothTr : 0;
    const diSum = plusDi + minusDi;
    const dx = diSum > 0 ? (100 * Math.abs(plusDi - minusDi)) / diSum : 0;
    plusDiSeries[idx] = plusDi;
    minusDiSeries[idx] = minusDi;
    dxValues[idx] = dx;
  };

  calcDiDx(period);
  for (let i = period + 1; i < n; i++) {
    smoothTr = smoothTr - smoothTr / period + trs[i];
    smoothPlusDm = smoothPlusDm - smoothPlusDm / period + plusDms[i];
    smoothMinusDm = smoothMinusDm - smoothMinusDm / period + minusDms[i];
    calcDiDx(i);
  }

  let adxSum = 0;
  for (let i = period; i < 2 * period; i++) {
    adxSum += dxValues[i];
  }
  let adx = adxSum / period;
  out[2 * period - 1] = {
    adx: Number(adx.toFixed(2)),
    plusDi: Number(plusDiSeries[2 * period - 1].toFixed(2)),
    minusDi: Number(minusDiSeries[2 * period - 1].toFixed(2)),
  };

  for (let i = 2 * period; i < n; i++) {
    adx = (adx * (period - 1) + dxValues[i]) / period;
    out[i] = {
      adx: Number(adx.toFixed(2)),
      plusDi: Number(plusDiSeries[i].toFixed(2)),
      minusDi: Number(minusDiSeries[i].toFixed(2)),
    };
  }

  return out;
}

export function getLatestAdx(candles: readonly Candle[], period = 14): AdxPoint | null {
  const series = computeAdxSeries(candles, period);
  return series[series.length - 1] ?? null;
}

/**
 * Pure Causal Choppiness Index (14):
 * 100 * log10(sum(TR, period) / (HH - LL)) / log10(period)
 * Range ~ 0..100 (>= 61.8 = high chop / range consolidation, <= 38.2 = strong trend).
 */
export function computeLatestChoppinessIndex(
  candles: readonly Candle[],
  period = 14
): number | null {
  if (period < 2 || candles.length <= period) return null;
  const start = candles.length - period;
  let sumTr = 0;
  let highest = -Infinity;
  let lowest = Infinity;

  for (let i = start; i < candles.length; i++) {
    const cur = candles[i];
    const prev = candles[i - 1];
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
    sumTr += tr;
    if (cur.high > highest) highest = cur.high;
    if (cur.low < lowest) lowest = cur.low;
  }

  const span = highest - lowest;
  if (span <= 0 || sumTr <= 0) return 100;
  const chop = (100 * Math.log10(sumTr / span)) / Math.log10(period);
  return Number(Math.max(0, Math.min(100, chop)).toFixed(2));
}

export function resolveCausalSessionTag(utcMin: number): SessionTag {
  if (utcMin < 7 * 60) return "ASIAN";
  if (utcMin < 9 * 60) return "LONDON_OPEN";
  if (utcMin < 12 * 60) return "LONDON_MID";
  if (utcMin < 16 * 60) return "NY_OPEN_OVERLAP";
  if (utcMin < 21 * 60) return "NY_LATE";
  return "OFF_HOURS";
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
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

export interface CausalRegimeClassification {
  executionRegime: ExecutionRegime;
  bias: MarketBias;
  trendStackLabel: string;
  regime: RegimeStatus;
  contextAtr: number | null;
  adx14: AdxPoint | null;
  choppiness14: number | null;
  ema20: number | null;
  ema50: number | null;
  ema100: number | null;
  ema200: number | null;
}

/**
 * Pure Causal Multi-Factor Regime Classifier (EMA 20/50/100/200 + ADX14 + ChoppinessIndex14).
 * Consumes strictly closed bars (`minBarCompleteness` default 0.80). Zero lookahead.
 */
export function classifyCausalRegime(params: {
  instrument: Instrument;
  barTimeMs: number;
  contextCandles: readonly Candle[];
  macroCandles: readonly Candle[];
  triggerCandles: readonly Candle[];
  minBarCompleteness?: number;
  entryCutoffUtcHour?: number;
  entryCutoffUtcMinute?: number;
  fridayCutoffUtcHour?: number;
  excludeUtcHours?: readonly number[];
  tfLabel?: string;
}): CausalRegimeClassification {
  const {
    instrument,
    barTimeMs,
    contextCandles,
    macroCandles,
    triggerCandles,
    minBarCompleteness = 0.8,
    entryCutoffUtcHour = 17,
    entryCutoffUtcMinute = 30,
    fridayCutoffUtcHour = 17,
    excludeUtcHours = [],
    tfLabel = "15m/5m",
  } = params;

  const d = new Date(barTimeMs);
  const hour = d.getUTCHours();
  const minute = d.getUTCMinutes();
  const utcMin = hour * 60 + minute;
  const day = d.getUTCDay();
  const session = resolveCausalSessionTag(utcMin);

  const makeChop = (
    reason: string,
    allowed = false,
    atr: number | null = null,
    atrRatio: number | null = null,
    adx14: AdxPoint | null = null,
    choppiness14: number | null = null,
    emas?: { e20: number | null; e50: number | null; e100: number | null; e200: number | null }
  ): CausalRegimeClassification => ({
    executionRegime: "TRANSITION_CHOP",
    bias: "NEUTRAL_RANGE",
    trendStackLabel: reason,
    contextAtr: atr,
    adx14,
    choppiness14,
    ema20: emas?.e20 ?? null,
    ema50: emas?.e50 ?? null,
    ema100: emas?.e100 ?? null,
    ema200: emas?.e200 ?? null,
    regime: {
      allowed,
      reason,
      session,
      atr,
      atrRatio,
      inNewsBlackout: false,
    },
  });

  if (instrument === "XAUUSD") {
    if (isXauMarketClosedUtc(barTimeMs)) {
      return makeChop("XAU_WEEKEND_CLOSED");
    }
    const nextMin = new Date(barTimeMs + 60_000);
    if (
      (day === 5 && hour >= fridayCutoffUtcHour) ||
      (nextMin.getUTCDay() === 5 && nextMin.getUTCHours() >= fridayCutoffUtcHour)
    ) {
      return makeChop(`FRIDAY_ROLLOVER_CUTOFF (>= ${fridayCutoffUtcHour}:00 UTC)`);
    }
    const cutoffMin = entryCutoffUtcHour * 60 + entryCutoffUtcMinute;
    if (utcMin < 390 || utcMin >= cutoffMin) {
      return makeChop(
        `OUTSIDE_XAU_LIQUIDITY (06:30-${String(entryCutoffUtcHour).padStart(2, "0")}:${String(entryCutoffUtcMinute).padStart(2, "0")}Z)`
      );
    }
  } else if (utcMin < 360 || utcMin >= 1320) {
    return makeChop("OUTSIDE_BTC_LIQUIDITY (06:00-22:00Z)");
  }

  if (excludeUtcHours.includes(hour)) {
    return makeChop(`EXCLUDED_UTC_HOUR (${hour}Z)`);
  }

  const lastTriggerBar = triggerCandles[triggerCandles.length - 1];
  if (contextCandles.length < 55 || macroCandles.length < 52 || !lastTriggerBar) {
    return makeChop("WARMING_UP_INDICATORS");
  }

  const lastCtx = contextCandles[contextCandles.length - 1];
  if (
    !isBarQualityAcceptable(lastCtx, minBarCompleteness) ||
    !isBarQualityAcceptable(lastTriggerBar, minBarCompleteness)
  ) {
    return makeChop("REGIME_INCOMPLETE_BAR");
  }

  const ctxAtr = getLatestAtr(contextCandles, 14);
  const baseAtr = computeBaselineAtr(contextCandles, 14, 30);
  const atrRatio =
    ctxAtr !== null && baseAtr !== null && baseAtr > 0
      ? Number((ctxAtr / baseAtr).toFixed(2))
      : 1.0;

  if (!ctxAtr || ctxAtr <= 0) {
    return makeChop("WARMING_UP_ATR");
  }

  const ema20Series = computeEmaSeries(contextCandles, 20);
  const ema50Series = computeEmaSeries(contextCandles, 50);
  const ema100Series = computeEmaSeries(contextCandles, 100);
  const ema200Series = computeEmaSeries(contextCandles, 200);

  const ema20Now = ema20Series[ema20Series.length - 1] ?? null;
  const ema20Prev3 = ema20Series[ema20Series.length - 4] ?? null;
  const ema50Now = ema50Series[ema50Series.length - 1] ?? null;
  const ema100Now = ema100Series[ema100Series.length - 1] ?? null;
  const ema200Now = ema200Series[ema200Series.length - 1] ?? null;

  const macroEma50Series = computeEmaSeries(macroCandles, 50);
  const macroEma50 = macroEma50Series[macroEma50Series.length - 1] ?? null;
  const macroAtr = getLatestAtr(macroCandles, 14);
  const macroLast = macroCandles[macroCandles.length - 1];

  const adx14 = getLatestAdx(contextCandles, 14);
  const chop14 = computeLatestChoppinessIndex(contextCandles, 14);

  const emas = {
    e20: ema20Now,
    e50: ema50Now,
    e100: ema100Now,
    e200: ema200Now,
  };

  if (
    ema20Now === null ||
    ema20Prev3 === null ||
    ema50Now === null ||
    macroEma50 === null ||
    !macroAtr ||
    macroAtr <= 0
  ) {
    return makeChop("WARMING_UP_EMA", false, ctxAtr, atrRatio, adx14, chop14, emas);
  }

  if (atrRatio < 0.72) {
    return makeChop(
      `DEAD_CHOP_ATR (${atrRatio.toFixed(2)}x < 0.72x)`,
      false,
      ctxAtr,
      atrRatio,
      adx14,
      chop14,
      emas
    );
  }
  if (atrRatio > 2.4) {
    return makeChop(
      `EXTREME_PANIC_ATR (${atrRatio.toFixed(2)}x > 2.40x)`,
      false,
      ctxAtr,
      atrRatio,
      adx14,
      chop14,
      emas
    );
  }

  const fullBullStack =
    ema20Now > ema50Now &&
    (ema100Now === null || ema50Now >= ema100Now - 0.1 * ctxAtr) &&
    (ema200Now === null || ema100Now === null || ema100Now >= ema200Now - 0.2 * ctxAtr);
  const fullBearStack =
    ema20Now < ema50Now &&
    (ema100Now === null || ema50Now <= ema100Now + 0.1 * ctxAtr) &&
    (ema200Now === null || ema100Now === null || ema100Now <= ema200Now + 0.2 * ctxAtr);

  const bullDirectionalOk =
    adx14 === null ||
    (adx14.plusDi > adx14.minusDi && (adx14.adx >= 18 || fullBullStack));
  const bearDirectionalOk =
    adx14 === null ||
    (adx14.minusDi > adx14.plusDi && (adx14.adx >= 18 || fullBearStack));
  const notSuperChop = chop14 === null || chop14 < 61.8;

  const isTrendBull =
    lastCtx.close > ema20Now &&
    ema20Now > ema50Now &&
    ema20Now > ema20Prev3 &&
    ema20Now - ema50Now >= 0.12 * ctxAtr &&
    macroLast.close >= macroEma50 - 0.25 * macroAtr &&
    bullDirectionalOk &&
    notSuperChop;

  if (isTrendBull) {
    return {
      executionRegime: "TREND_BULL",
      bias: "BULLISH_DRAW",
      trendStackLabel: `${tfLabel} TREND_BULL (ADX ${adx14?.adx.toFixed(0) ?? "-"} • CHOP ${chop14?.toFixed(0) ?? "-"})`,
      contextAtr: ctxAtr,
      adx14,
      choppiness14: chop14,
      ema20: ema20Now,
      ema50: ema50Now,
      ema100: ema100Now,
      ema200: ema200Now,
      regime: {
        allowed: true,
        reason: `CAUSAL_TREND_BULL (${tfLabel}, ATR ${atrRatio.toFixed(2)}x)`,
        session,
        atr: ctxAtr,
        atrRatio,
        inNewsBlackout: false,
      },
    };
  }

  const isTrendBear =
    lastCtx.close < ema20Now &&
    ema20Now < ema50Now &&
    ema20Now < ema20Prev3 &&
    ema50Now - ema20Now >= 0.12 * ctxAtr &&
    macroLast.close <= macroEma50 + 0.25 * macroAtr &&
    bearDirectionalOk &&
    notSuperChop;

  if (isTrendBear) {
    return {
      executionRegime: "TREND_BEAR",
      bias: "BEARISH_DRAW",
      trendStackLabel: `${tfLabel} TREND_BEAR (ADX ${adx14?.adx.toFixed(0) ?? "-"} • CHOP ${chop14?.toFixed(0) ?? "-"})`,
      contextAtr: ctxAtr,
      adx14,
      choppiness14: chop14,
      ema20: ema20Now,
      ema50: ema50Now,
      ema100: ema100Now,
      ema200: ema200Now,
      regime: {
        allowed: true,
        reason: `CAUSAL_TREND_BEAR (${tfLabel}, ATR ${atrRatio.toFixed(2)}x)`,
        session,
        atr: ctxAtr,
        atrRatio,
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
  const adxRangeOk = adx14 === null || adx14.adx < 26;
  const chopRangeOk = chop14 === null || (chop14 >= 44 && chop14 <= 68);

  if (
    atrRatio >= 0.72 &&
    atrRatio <= 1.85 &&
    rangeHeight >= 1.5 * ctxAtr &&
    adxRangeOk &&
    chopRangeOk
  ) {
    return {
      executionRegime: "CLEAN_RANGE",
      bias: "NEUTRAL_RANGE",
      trendStackLabel: `${tfLabel} CLEAN_RANGE (ADX ${adx14?.adx.toFixed(0) ?? "-"} • CHOP ${chop14?.toFixed(0) ?? "-"})`,
      contextAtr: ctxAtr,
      adx14,
      choppiness14: chop14,
      ema20: ema20Now,
      ema50: ema50Now,
      ema100: ema100Now,
      ema200: ema200Now,
      regime: {
        allowed: true,
        reason: `CAUSAL_CLEAN_RANGE (${tfLabel}, ${(rangeHeight / ctxAtr).toFixed(1)} ATR box)`,
        session,
        atr: ctxAtr,
        atrRatio,
        inNewsBlackout: false,
      },
    };
  }

  return makeChop(
    `TRANSITION_CHOP (${tfLabel}, ATR ${atrRatio.toFixed(2)}x, ADX ${adx14?.adx.toFixed(0) ?? "-"}, CHOP ${chop14?.toFixed(0) ?? "-"})`,
    false,
    ctxAtr,
    atrRatio,
    adx14,
    chop14,
    emas
  );
}
