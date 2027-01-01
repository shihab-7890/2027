import { getCandleGeometry, getLatestAtr, getLatestEma } from "./indicators";
import type {
  Candle,
  Direction,
  MarketBehaviourEvidence,
  MarketBehaviourReport,
  MarketBehaviourState,
  PlaybookId,
} from "./types";

interface ConfirmedSwingPivot {
  index: number;
  time: number;
  price: number;
  kind: "HIGH" | "LOW";
}

/**
 * Pure causal confirmed swing pivot extractor (leftBars=2, rightBars=2).
 * Only evaluates indices where `i + rightBars <= candles.length - 1` (strictly closed bars).
 */
export function extractConfirmedSwings(
  candles: readonly Candle[],
  leftBars = 2,
  rightBars = 2,
  maxLookbackBars = 48
): ConfirmedSwingPivot[] {
  const n = candles.length;
  if (n < leftBars + rightBars + 1) return [];
  const start = Math.max(leftBars, n - maxLookbackBars);
  const end = n - 1 - rightBars;
  const pivots: ConfirmedSwingPivot[] = [];

  for (let i = start; i <= end; i++) {
    const p = candles[i];
    let isHigh = true;
    let isLow = true;
    for (let k = i - leftBars; k <= i + rightBars; k++) {
      if (k === i) continue;
      if (candles[k].high >= p.high) isHigh = false;
      if (candles[k].low <= p.low) isLow = false;
      if (!isHigh && !isLow) break;
    }
    if (isHigh) {
      pivots.push({ index: i, time: p.time, price: p.high, kind: "HIGH" });
    }
    if (isLow) {
      pivots.push({ index: i, time: p.time, price: p.low, kind: "LOW" });
    }
  }
  return pivots;
}

/**
 * Computes measurable price-action evidence strictly from closed candles & existing primitives
 * (EMA20, EMA50, ATR14, candle geometry, confirmed swings). ZERO new indicators.
 */
export function computeMarketBehaviourEvidence(params: {
  contextCandles: readonly Candle[];
  triggerCandles?: readonly Candle[];
}): MarketBehaviourEvidence {
  const ctx = params.contextCandles;
  const n = ctx.length;
  const atr = getLatestAtr(ctx, 14) ?? 1;
  const safeAtr = atr > 0 ? atr : 1;
  const ema20 = getLatestEma(ctx, 20);
  const ema50 = getLatestEma(ctx, 50);

  const pivots = extractConfirmedSwings(ctx, 2, 2, 48);
  const highs = pivots.filter((p) => p.kind === "HIGH");
  const lows = pivots.filter((p) => p.kind === "LOW");

  let swingStructure: MarketBehaviourEvidence["swingStructure"] = "FLAT";
  if (highs.length >= 2 && lows.length >= 2) {
    const h1 = highs[highs.length - 1].price;
    const h0 = highs[highs.length - 2].price;
    const l1 = lows[lows.length - 1].price;
    const l0 = lows[lows.length - 2].price;
    if (h1 > h0 && l1 > l0) swingStructure = "HH_HL";
    else if (h1 < h0 && l1 < l0) swingStructure = "LH_LL";
    else swingStructure = "MIXED";
  }

  // Causal BOS / CHoCH relative to most recent confirmed swing pivots
  let bosDirection: Direction | null = null;
  let chochDirection: Direction | null = null;
  const lastBar = ctx[n - 1];
  if (lastBar && highs.length >= 1 && lows.length >= 1) {
    const lastHigh = highs[highs.length - 1];
    const lastLow = lows[lows.length - 1];
    const brokeUp = lastBar.close > lastHigh.price;
    const brokeDown = lastBar.close < lastLow.price;
    if (brokeUp && !brokeDown) {
      if (swingStructure === "HH_HL") bosDirection = "LONG";
      else if (swingStructure === "LH_LL") chochDirection = "LONG";
      else bosDirection = "LONG";
    } else if (brokeDown && !brokeUp) {
      if (swingStructure === "LH_LL") bosDirection = "SHORT";
      else if (swingStructure === "HH_HL") chochDirection = "SHORT";
      else bosDirection = "SHORT";
    }
  }

  // Directional efficiency over last 12 closed context bars: |netMove| / sum(|barMove|)
  const effWin = Math.min(12, n - 1);
  let netMove = 0;
  let pathLen = 0;
  let overlapSum = 0;
  let overlapPairs = 0;
  let bodySum = 0;
  let wickSum = 0;
  if (effWin >= 2) {
    netMove = ctx[n - 1].close - ctx[n - 1 - effWin].close;
    for (let i = n - effWin; i < n; i++) {
      const b = ctx[i];
      const prev = ctx[i - 1];
      pathLen += Math.abs(b.close - prev.close);
      const ovLow = Math.max(b.low, prev.low);
      const ovHigh = Math.min(b.high, prev.high);
      const unionRange = Math.max(b.high, prev.high) - Math.min(b.low, prev.low);
      if (unionRange > 0) {
        overlapSum += Math.max(0, ovHigh - ovLow) / unionRange;
        overlapPairs += 1;
      }
      const g = getCandleGeometry(b);
      bodySum += g.body;
      wickSum += Math.max(0, g.range - g.body);
    }
  }
  const directionalEfficiency = pathLen > 0 ? Math.abs(netMove) / pathLen : 0;
  const barOverlapRatio = overlapPairs > 0 ? overlapSum / overlapPairs : 0.5;
  const bodyToWickRatio = wickSum > 0 ? bodySum / wickSum : bodySum > 0 ? 3.0 : 0;

  // ATR-normalized net displacement across last 6 bars and max single-bar displacement in last 3
  const dispWin = Math.min(6, n - 1);
  const atrNormalizedMove =
    dispWin >= 1 ? (ctx[n - 1].close - ctx[n - 1 - dispWin].close) / safeAtr : 0;
  let displacementAtr = 0;
  for (let i = Math.max(0, n - 3); i < n; i++) {
    const g = getCandleGeometry(ctx[i]);
    const dAtr = g.body / safeAtr;
    if (dAtr > displacementAtr) displacementAtr = dAtr;
  }

  // Consecutive same-direction close strength ending at last closed bar
  let consecutiveStrengthBars = 0;
  if (n >= 2) {
    const sign = ctx[n - 1].close >= ctx[n - 1].open ? 1 : -1;
    for (let i = n - 1; i >= Math.max(0, n - 8); i--) {
      const b = ctx[i];
      const bSign = b.close > b.open ? 1 : b.close < b.open ? -1 : 0;
      if (bSign === sign) consecutiveStrengthBars += 1;
      else break;
    }
  }

  // Pullback depth & impulse-to-pullback ratio over last 16 bars
  const pbWin = Math.min(16, n);
  let hi16 = -Infinity;
  let lo16 = Infinity;
  let hiIdx = n - pbWin;
  let loIdx = n - pbWin;
  for (let i = n - pbWin; i < n; i++) {
    if (ctx[i].high > hi16) {
      hi16 = ctx[i].high;
      hiIdx = i;
    }
    if (ctx[i].low < lo16) {
      lo16 = ctx[i].low;
      loIdx = i;
    }
  }
  const range16 = Math.max(hi16 - lo16, 1e-6);
  const lastClose = lastBar ? lastBar.close : 0;
  const uptrendRecent = loIdx < hiIdx;
  const pullbackDepthRatio = uptrendRecent
    ? Math.max(0, (hi16 - lastClose) / range16)
    : Math.max(0, (lastClose - lo16) / range16);
  const impulseSize = Math.abs(hi16 - lo16);
  const currentPullbackSize = uptrendRecent ? hi16 - lastClose : lastClose - lo16;
  const impulseToPullbackRatio =
    currentPullbackSize > 1e-6 ? Math.min(10, impulseSize / currentPullbackSize) : 10;

  // Distance from EMA20/EMA50 structure in ATR units
  const structuralDistAtr =
    ema20 !== null && ema50 !== null && lastBar
      ? Math.max(Math.abs(lastBar.close - ema20), Math.abs(lastBar.close - ema50)) / safeAtr
      : 0;

  return {
    swingStructure,
    bosDirection,
    chochDirection,
    displacementAtr: Number(displacementAtr.toFixed(3)),
    atrNormalizedMove: Number(atrNormalizedMove.toFixed(3)),
    bodyToWickRatio: Number(bodyToWickRatio.toFixed(3)),
    consecutiveStrengthBars,
    barOverlapRatio: Number(barOverlapRatio.toFixed(3)),
    pullbackDepthRatio: Number(pullbackDepthRatio.toFixed(3)),
    structuralDistAtr: Number(structuralDistAtr.toFixed(3)),
    directionalEfficiency: Number(directionalEfficiency.toFixed(3)),
    impulseToPullbackRatio: Number(impulseToPullbackRatio.toFixed(3)),
  };
}

/**
 * Pure closed-bar Market Behaviour Classifier (9 mutually exclusive states).
 * Strictly causal; zero lookahead; reuses only existing EMA/ATR/geometry/swing primitives.
 */
export function classifyMarketBehaviour(params: {
  contextCandles: readonly Candle[];
  triggerCandles?: readonly Candle[];
  atrRatio: number | null;
  executionRegime?: string;
}): MarketBehaviourReport {
  const { contextCandles, triggerCandles, atrRatio, executionRegime } = params;
  const effAtrRatio = atrRatio ?? 1.0;
  const n = contextCandles.length;

  const evidence = computeMarketBehaviourEvidence({ contextCandles, triggerCandles });
  if (n < 20) {
    return {
      state: "TRANSITIONAL_CONFLICT",
      direction: null,
      reason: "Insufficient closed bars (<20) for behaviour classification",
      evidence,
    };
  }

  const lastBar = contextCandles[n - 1];
  const ema20Now = getLatestEma(contextCandles, 20);
  const ema20Prev3 = n >= 23 ? getLatestEma(contextCandles.slice(0, -3), 20) : ema20Now;
  const ema50Now = getLatestEma(contextCandles, 50);
  const atr = getLatestAtr(contextCandles, 14) ?? 1;
  const safeAtr = atr > 0 ? atr : 1;

  const trendDir: Direction | null =
    ema20Now !== null && ema50Now !== null
      ? ema20Now > ema50Now
        ? "LONG"
        : ema20Now < ema50Now
          ? "SHORT"
          : null
      : null;
  const emaSlopeAtr =
    ema20Now !== null && ema20Prev3 !== null ? (ema20Now - ema20Prev3) / safeAtr : 0;
  const absMove = Math.abs(evidence.atrNormalizedMove);
  const moveDir: Direction | null =
    evidence.atrNormalizedMove > 0.15
      ? "LONG"
      : evidence.atrNormalizedMove < -0.15
        ? "SHORT"
        : null;

  // Check for FAILED_BREAKOUT: recent 3 closed bars poked beyond prior 20-bar high/low and closed back inside
  const priorStart = Math.max(0, n - 23);
  const priorEnd = n - 4;
  if (priorEnd > priorStart + 5) {
    let boxHi = -Infinity;
    let boxLo = Infinity;
    for (let i = priorStart; i <= priorEnd; i++) {
      if (contextCandles[i].high > boxHi) boxHi = contextCandles[i].high;
      if (contextCandles[i].low < boxLo) boxLo = contextCandles[i].low;
    }
    let recentHi = -Infinity;
    let recentLo = Infinity;
    for (let i = n - 3; i < n; i++) {
      if (contextCandles[i].high > recentHi) recentHi = contextCandles[i].high;
      if (contextCandles[i].low < recentLo) recentLo = contextCandles[i].low;
    }
    const fakeHigh = recentHi > boxHi + 0.08 * safeAtr && lastBar.close < boxHi;
    const fakeLow = recentLo < boxLo - 0.08 * safeAtr && lastBar.close > boxLo;
    if ((fakeHigh || fakeLow) && evidence.directionalEfficiency < 0.55) {
      const state: MarketBehaviourState = "FAILED_BREAKOUT";
      return {
        state,
        direction: fakeHigh ? "SHORT" : "LONG",
        reason: fakeHigh
          ? `Upside probe failed & reclaimed below 20-bar high (${boxHi.toFixed(2)})`
          : `Downside probe failed & reclaimed above 20-bar low (${boxLo.toFixed(2)})`,
        evidence,
      };
    }
  }

  // 1. VOLATILITY_COMPRESSION: tight ATR ratio & high overlap / low range
  if (effAtrRatio <= 0.85 && evidence.barOverlapRatio >= 0.42 && absMove < 1.2) {
    return {
      state: "VOLATILITY_COMPRESSION",
      direction: null,
      reason: `Compressed vol (ATR ${effAtrRatio.toFixed(2)}x, overlap ${(evidence.barOverlapRatio * 100).toFixed(0)}%)`,
      evidence,
    };
  }

  // 2. DIRECTIONAL_EXPANSION: strong impulse displacement & efficiency (never fade this!)
  if (
    evidence.directionalEfficiency >= 0.52 &&
    (evidence.displacementAtr >= 1.15 || absMove >= 2.2) &&
    evidence.bodyToWickRatio >= 1.05
  ) {
    return {
      state: "DIRECTIONAL_EXPANSION",
      direction: moveDir ?? trendDir,
      reason: `Strong expansion (eff ${evidence.directionalEfficiency.toFixed(2)}, move ${evidence.atrNormalizedMove.toFixed(2)} ATR, disp ${evidence.displacementAtr.toFixed(2)} ATR)`,
      evidence,
    };
  }

  // 3. Trend-regime sub-states
  const isAlignedTrend =
    (executionRegime === "TREND_BULL" ||
      (trendDir === "LONG" && evidence.swingStructure === "HH_HL")) ||
    (executionRegime === "TREND_BEAR" ||
      (trendDir === "SHORT" && evidence.swingStructure === "LH_LL"));

  if (isAlignedTrend && trendDir !== null) {
    const structAligned =
      (trendDir === "LONG" && evidence.swingStructure === "HH_HL") ||
      (trendDir === "SHORT" && evidence.swingStructure === "LH_LL");
    const structOpposing =
      (trendDir === "LONG" && evidence.swingStructure === "LH_LL") ||
      (trendDir === "SHORT" && evidence.swingStructure === "HH_HL");
    const slopeAligned =
      (trendDir === "LONG" && emaSlopeAtr >= 0.05) ||
      (trendDir === "SHORT" && emaSlopeAtr <= -0.05);

    // MATURE_EXTENDED: far stretched from EMA50/20 structure or deep late move
    if (evidence.structuralDistAtr >= 2.6 || absMove >= 3.2) {
      return {
        state: "MATURE_EXTENDED",
        direction: trendDir,
        reason: `Extended ${trendDir} trend (${evidence.structuralDistAtr.toFixed(2)} ATR from EMA structure, 6-bar move ${absMove.toFixed(2)} ATR)`,
        evidence,
      };
    }

    // WEAKENING_TREND: structure opposing or slope flattening with high bar overlap / deep pullback
    if (
      structOpposing ||
      evidence.chochDirection === (trendDir === "LONG" ? "SHORT" : "LONG") ||
      (!slopeAligned && evidence.barOverlapRatio >= 0.5) ||
      (evidence.pullbackDepthRatio >= 0.65 && evidence.directionalEfficiency < 0.3)
    ) {
      return {
        state: "WEAKENING_TREND",
        direction: trendDir,
        reason: `Weakening ${trendDir} trend (struct ${evidence.swingStructure}, eff ${evidence.directionalEfficiency.toFixed(2)}, slope ${emaSlopeAtr.toFixed(2)} ATR)`,
        evidence,
      };
    }

    // FRESH_TREND: clean BOS or young slope with modest extension
    if (
      (evidence.bosDirection === trendDir || evidence.chochDirection === trendDir) &&
      evidence.structuralDistAtr <= 1.8
    ) {
      return {
        state: "FRESH_TREND",
        direction: trendDir,
        reason: `Fresh ${trendDir} trend (BOS/CHoCH confirmed, dist ${evidence.structuralDistAtr.toFixed(2)} ATR)`,
        evidence,
      };
    }

    // HEALTHY_CONTINUATION: aligned trend, moderate pullback, healthy efficiency
    if (structAligned || (slopeAligned && evidence.directionalEfficiency >= 0.25)) {
      return {
        state: "HEALTHY_CONTINUATION",
        direction: trendDir,
        reason: `Healthy ${trendDir} continuation (struct ${evidence.swingStructure}, eff ${evidence.directionalEfficiency.toFixed(2)})`,
        evidence,
      };
    }

    return {
      state: "TRANSITIONAL_CONFLICT",
      direction: null,
      reason: `Trend-structure conflict (${trendDir} EMA vs ${evidence.swingStructure}, eff ${evidence.directionalEfficiency.toFixed(2)})`,
      evidence,
    };
  }

  // 4. BALANCED_RANGE: non-trending with contained efficiency & overlapping bars
  if (
    evidence.directionalEfficiency <= 0.42 &&
    (evidence.barOverlapRatio >= 0.38 || evidence.swingStructure === "MIXED" || evidence.swingStructure === "FLAT")
  ) {
    return {
      state: "BALANCED_RANGE",
      direction: null,
      reason: `Balanced range (eff ${evidence.directionalEfficiency.toFixed(2)}, overlap ${(evidence.barOverlapRatio * 100).toFixed(0)}%, struct ${evidence.swingStructure})`,
      evidence,
    };
  }

  // 5. Fallback: unresolved conflict
  return {
    state: "TRANSITIONAL_CONFLICT",
    direction: null,
    reason: `Transitional conflict (eff ${evidence.directionalEfficiency.toFixed(2)}, struct ${evidence.swingStructure}, ATR ${effAtrRatio.toFixed(2)}x)`,
    evidence,
  };
}

/**
 * Playbook compatibility routing rules (pre-registered in data/audit/phase3-intel-registry.json).
 */
export function isPlaybookCompatibleWithBehaviour(
  playbookId: PlaybookId,
  state: MarketBehaviourState
): { allowed: boolean; reason: string } {
  if (playbookId === "TREND_VALUE_PULLBACK") {
    const allowed =
      state === "FRESH_TREND" ||
      state === "HEALTHY_CONTINUATION" ||
      state === "DIRECTIONAL_EXPANSION";
    return {
      allowed,
      reason: allowed
        ? `TREND_VALUE_PULLBACK compatible with ${state}`
        : `TREND_VALUE_PULLBACK blocked in ${state}`,
    };
  }

  if (playbookId === "RANGE_SWEEP_REVERSION") {
    const allowed =
      state === "BALANCED_RANGE" ||
      state === "FAILED_BREAKOUT" ||
      state === "VOLATILITY_COMPRESSION";
    return {
      allowed,
      reason: allowed
        ? `RANGE_SWEEP_REVERSION compatible with ${state}`
        : `RANGE_SWEEP_REVERSION blocked in ${state}`,
    };
  }

  if (
    playbookId === "SESSION_BOS_CONTINUATION" ||
    playbookId === "P2_SESSION_BOS_RETEST"
  ) {
    const allowed =
      state === "FRESH_TREND" ||
      state === "HEALTHY_CONTINUATION" ||
      state === "DIRECTIONAL_EXPANSION" ||
      state === "VOLATILITY_COMPRESSION";
    return {
      allowed,
      reason: allowed
        ? `${playbookId} compatible with ${state}`
        : `${playbookId} blocked in ${state}`,
    };
  }

  return { allowed: true, reason: `No routing restriction for ${playbookId}` };
}
