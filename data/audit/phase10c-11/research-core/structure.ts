import type { Candle, Direction, MagnetLevel } from "./types";

export interface DealingRangeMetrics {
  drHigh: number;
  drLow: number;
  drPos: number;
  dealingRangeBucket: string;
}

export function bucketDealingRangePos(drPos: number): string {
  const clamped = Math.max(0, Math.min(1, drPos));
  if (clamped <= 0.25) return "0-25%";
  if (clamped <= 0.5) return "25-50%";
  if (clamped <= 0.75) return "50-75%";
  return "75-100%";
}

/**
 * Computes causal ICT dealing range position over the last `lookbackBars` closed candles.
 */
export function computeDealingRangeMetrics(
  candles: readonly Candle[],
  price: number,
  lookbackBars = 24
): DealingRangeMetrics {
  if (candles.length === 0) {
    return {
      drHigh: price,
      drLow: price,
      drPos: 0.5,
      dealingRangeBucket: "25-50%",
    };
  }
  const start = Math.max(0, candles.length - lookbackBars);
  let drHigh = -Infinity;
  let drLow = Infinity;
  for (let i = start; i < candles.length; i++) {
    if (candles[i].high > drHigh) drHigh = candles[i].high;
    if (candles[i].low < drLow) drLow = candles[i].low;
  }
  if (!Number.isFinite(drHigh) || !Number.isFinite(drLow) || drHigh <= drLow) {
    return {
      drHigh: price,
      drLow: price,
      drPos: 0.5,
      dealingRangeBucket: "25-50%",
    };
  }
  const drPos = Math.max(0, Math.min(1, (price - drLow) / (drHigh - drLow)));
  return {
    drHigh,
    drLow,
    drPos: Number(drPos.toFixed(3)),
    dealingRangeBucket: bucketDealingRangePos(drPos),
  };
}

/**
 * Checks whether a trend pullback entry avoids buying extreme highs / selling extreme lows.
 */
export function isWithinTrendDealingRangeCap(
  direction: Direction,
  drPos: number,
  maxChasing = 0.85
): boolean {
  return direction === "LONG" ? drPos <= maxChasing : drPos >= 1 - maxChasing;
}

export interface TurtleSoupValidation {
  valid: boolean;
  sweptBeyondLevel: number;
  reclaimedClose: number;
  pierceAtr: number;
}

/**
 * Causal Turtle-Soup sweep & body-reclaim check across the last 1-2 closed bars.
 * Requires pierce >= minPierceAtr * atr beyond `levelPrice` and close back inside `levelPrice`.
 */
export function validateTurtleSoupSweep(params: {
  candles: readonly Candle[];
  direction: Direction;
  levelPrice: number;
  atr: number;
  minPierceAtr?: number;
}): TurtleSoupValidation {
  const { candles, direction, levelPrice, atr, minPierceAtr = 0.05 } = params;
  const n = candles.length;
  if (n < 2 || atr <= 0) {
    return { valid: false, sweptBeyondLevel: 0, reclaimedClose: 0, pierceAtr: 0 };
  }
  const c = candles[n - 1];
  const prev = candles[n - 2];

  if (direction === "LONG") {
    const sweptLow = Math.min(c.low, prev.low);
    const pierce = levelPrice - sweptLow;
    const pierceAtr = pierce / atr;
    const valid = pierceAtr >= minPierceAtr && c.close > levelPrice && c.close > c.open;
    return {
      valid,
      sweptBeyondLevel: sweptLow,
      reclaimedClose: c.close,
      pierceAtr: Number(pierceAtr.toFixed(3)),
    };
  }

  const sweptHigh = Math.max(c.high, prev.high);
  const pierce = sweptHigh - levelPrice;
  const pierceAtr = pierce / atr;
  const valid = pierceAtr >= minPierceAtr && c.close < levelPrice && c.close < c.open;
  return {
    valid,
    sweptBeyondLevel: sweptHigh,
    reclaimedClose: c.close,
    pierceAtr: Number(pierceAtr.toFixed(3)),
  };
}

export interface OpposingWallCheck {
  nearestMagnet: MagnetLevel | null;
  opposingWallDistR: number | null;
  frontRunPrice: number | null;
  frontRunNetR: number | null;
}

/**
 * Measures net-R distance to the nearest unmitigated opposing HTF magnet.
 */
export function evaluateOpposingMagnetWall(params: {
  direction: Direction;
  entryPrice: number;
  grossRisk: number;
  roundTripCost: number;
  triggerAtr: number;
  activeMagnets: readonly MagnetLevel[];
}): OpposingWallCheck {
  const { direction, entryPrice, grossRisk, roundTripCost, triggerAtr, activeMagnets } = params;
  const opposing = activeMagnets
    .filter((m) => !m.mitigated && (direction === "LONG" ? m.price > entryPrice : m.price < entryPrice))
    .sort((a, b) => (direction === "LONG" ? a.price - b.price : b.price - a.price));

  if (opposing.length === 0 || grossRisk + roundTripCost <= 0) {
    return {
      nearestMagnet: null,
      opposingWallDistR: null,
      frontRunPrice: null,
      frontRunNetR: null,
    };
  }

  const nearest = opposing[0];
  const rawDist =
    direction === "LONG" ? nearest.price - entryPrice : entryPrice - nearest.price;
  const distR = (rawDist - roundTripCost) / (grossRisk + roundTripCost);
  const frontRunPrice =
    direction === "LONG"
      ? nearest.price - 0.1 * triggerAtr
      : nearest.price + 0.1 * triggerAtr;
  const frReward =
    direction === "LONG" ? frontRunPrice - entryPrice : entryPrice - frontRunPrice;
  const frontRunNetR = (frReward - roundTripCost) / (grossRisk + roundTripCost);

  return {
    nearestMagnet: nearest,
    opposingWallDistR: Number(distR.toFixed(3)),
    frontRunPrice,
    frontRunNetR: Number(frontRunNetR.toFixed(3)),
  };
}
