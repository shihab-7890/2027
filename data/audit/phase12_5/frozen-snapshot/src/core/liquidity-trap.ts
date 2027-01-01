import { getCandleGeometry } from "./indicators";
import type {
  Candle,
  Direction,
  LiquidityEventState,
  LiquidityTrapAssessment,
  PlaybookId,
} from "./types";

/**
 * Pure causal liquidity-event lifecycle & trap validator (B2).
 * Answers objectively from closed candles without claiming institutional intent
 * or double-counting correlated features:
 *  - level freshness vs prior tests/penetrations
 *  - sweep & reclaim vs accepted breakout vs consumed level
 *  - rejection quality (strong vs weak vs neutral)
 *  - opposing fresh wall room
 */
export function evaluateLiquidityTrap(params: {
  playbookId: PlaybookId;
  direction: Direction;
  levelLabel: string;
  levelPrice: number;
  triggerCandles: readonly Candle[];
  trigAtr: number;
  opposingWallDistNetR: number | null;
  lookbackBars?: number;
}): LiquidityTrapAssessment {
  const {
    playbookId,
    direction,
    levelLabel,
    levelPrice,
    triggerCandles,
    trigAtr,
    opposingWallDistNetR,
  } = params;
  const n = triggerCandles.length;
  const safeAtr = trigAtr > 0 ? trigAtr : 1;
  const lookback = Math.min(params.lookbackBars ?? 36, Math.max(0, n - 2));
  const c = triggerCandles[n - 1];
  const prev = triggerCandles[n - 2];

  if (!c || !prev || n < 6) {
    return {
      levelLabel,
      levelPrice,
      levelState: "FRESH_LEVEL",
      rejectionQuality: "NEUTRAL",
      priorTestsCount: 0,
      closesBeyondCount: 0,
      penetrationDepthAtr: 0,
      reclaimedInside: false,
      opposingFreshWallNetR: opposingWallDistNetR,
      allowed: true,
      reason: "Insufficient bars for liquidity trap assessment",
    };
  }

  const isUpperBoundary = direction === "SHORT";
  const tol = 0.08 * safeAtr;
  const acceptMargin = 0.06 * safeAtr;

  // Scan strictly PRIOR closed bars [n - 2 - lookback .. n - 3] so current signal bar isn't self-counted
  const scanStart = Math.max(0, n - 2 - lookback);
  const scanEnd = n - 3;
  let priorTestsCount = 0;
  let priorPenetrations = 0;
  let closesBeyondCount = 0;
  let consecutiveClosesBeyond = 0;
  let maxConsecutiveClosesBeyond = 0;
  let inPenetration = false;

  for (let i = scanStart; i <= scanEnd; i++) {
    const b = triggerCandles[i];
    const touched = isUpperBoundary
      ? b.high >= levelPrice - tol
      : b.low <= levelPrice + tol;
    const penetrated = isUpperBoundary
      ? b.high > levelPrice + acceptMargin
      : b.low < levelPrice - acceptMargin;
    const closedBeyond = isUpperBoundary
      ? b.close > levelPrice + acceptMargin
      : b.close < levelPrice - acceptMargin;

    if (touched) priorTestsCount += 1;
    if (penetrated && !inPenetration) {
      priorPenetrations += 1;
      inPenetration = true;
    } else if (!penetrated) {
      inPenetration = false;
    }
    if (closedBeyond) {
      closesBeyondCount += 1;
      consecutiveClosesBeyond += 1;
      if (consecutiveClosesBeyond > maxConsecutiveClosesBeyond) {
        maxConsecutiveClosesBeyond = consecutiveClosesBeyond;
      }
    } else {
      consecutiveClosesBeyond = 0;
    }
  }

  // Evaluate current 2-bar event at the level
  const extreme = isUpperBoundary
    ? Math.max(c.high, prev.high)
    : Math.min(c.low, prev.low);
  const penetrationDepthAtr = isUpperBoundary
    ? Math.max(0, (extreme - levelPrice) / safeAtr)
    : Math.max(0, (levelPrice - extreme) / safeAtr);
  const reclaimedInside = isUpperBoundary ? c.close < levelPrice : c.close > levelPrice;

  const geom = getCandleGeometry(c);
  const safeRange = geom.range > 0 ? geom.range : 1e-6;
  const favorableWickRatio = isUpperBoundary
    ? (c.high - Math.max(c.open, c.close)) / safeRange
    : (Math.min(c.open, c.close) - c.low) / safeRange;
  const opposingWickRatio = isUpperBoundary
    ? (Math.min(c.open, c.close) - c.low) / safeRange
    : (c.high - Math.max(c.open, c.close)) / safeRange;
  const closePos = (c.close - c.low) / safeRange;
  const favorableClosePos = isUpperBoundary ? 1 - closePos : closePos;

  // Rejection quality on the closed trigger bar
  let rejectionQuality: LiquidityTrapAssessment["rejectionQuality"] = "NEUTRAL";
  const hasStrongWick = favorableWickRatio >= 0.35 && favorableClosePos >= 0.5;
  const hasStrongBody =
    geom.bodyRatio >= 0.45 &&
    ((isUpperBoundary && c.close < c.open) || (!isUpperBoundary && c.close > c.open)) &&
    favorableClosePos >= 0.55;
  if (hasStrongWick || hasStrongBody) {
    rejectionQuality = "STRONG_REJECTION";
  } else if (favorableWickRatio < 0.25 && geom.bodyRatio < 0.45) {
    rejectionQuality = "WEAK_REJECTION";
  } else if (favorableClosePos < 0.45) {
    rejectionQuality = "WEAK_REJECTION";
  }

  // Classify causal lifecycle state of the level/event
  let levelState: LiquidityEventState = "FRESH_LEVEL";
  if (maxConsecutiveClosesBeyond >= 3 || closesBeyondCount >= 5) {
    levelState = "CONSUMED";
  } else if (!reclaimedInside && penetrationDepthAtr > 0.1) {
    levelState = maxConsecutiveClosesBeyond >= 2 ? "ACCEPTED_BREAKOUT" : "PENETRATED";
  } else if (maxConsecutiveClosesBeyond >= 2 && reclaimedInside) {
    levelState = "FAILED_BREAKOUT";
  } else if (reclaimedInside && penetrationDepthAtr >= 0.05) {
    levelState = "RECLAIMED_SWEEP";
  } else if (priorTestsCount >= 1) {
    levelState = "TESTED";
  }

  // Pre-registered strict validation rules (B2)
  if (playbookId === "RANGE_SWEEP_REVERSION") {
    if (levelState === "CONSUMED") {
      return {
        levelLabel,
        levelPrice,
        levelState,
        rejectionQuality,
        priorTestsCount,
        closesBeyondCount,
        penetrationDepthAtr: Number(penetrationDepthAtr.toFixed(3)),
        reclaimedInside,
        opposingFreshWallNetR: opposingWallDistNetR,
        allowed: false,
        reason: `Range fade blocked: ${levelLabel} is CONSUMED (${closesBeyondCount} prior closes beyond, max consec ${maxConsecutiveClosesBeyond})`,
      };
    }
    if (levelState === "ACCEPTED_BREAKOUT") {
      return {
        levelLabel,
        levelPrice,
        levelState,
        rejectionQuality,
        priorTestsCount,
        closesBeyondCount,
        penetrationDepthAtr: Number(penetrationDepthAtr.toFixed(3)),
        reclaimedInside,
        opposingFreshWallNetR: opposingWallDistNetR,
        allowed: false,
        reason: `Range fade blocked: ${levelLabel} shows ACCEPTED_BREAKOUT (no reclaim close inside)`,
      };
    }
    if (rejectionQuality === "WEAK_REJECTION") {
      return {
        levelLabel,
        levelPrice,
        levelState,
        rejectionQuality,
        priorTestsCount,
        closesBeyondCount,
        penetrationDepthAtr: Number(penetrationDepthAtr.toFixed(3)),
        reclaimedInside,
        opposingFreshWallNetR: opposingWallDistNetR,
        allowed: false,
        reason: `Range fade blocked: WEAK_REJECTION at ${levelLabel} (wick ${(favorableWickRatio * 100).toFixed(0)}%, body ${(geom.bodyRatio * 100).toFixed(0)}%, closePos ${(favorableClosePos * 100).toFixed(0)}%)`,
      };
    }
    if (penetrationDepthAtr > 1.5 && maxConsecutiveClosesBeyond >= 1) {
      return {
        levelLabel,
        levelPrice,
        levelState,
        rejectionQuality,
        priorTestsCount,
        closesBeyondCount,
        penetrationDepthAtr: Number(penetrationDepthAtr.toFixed(3)),
        reclaimedInside,
        opposingFreshWallNetR: opposingWallDistNetR,
        allowed: false,
        reason: `Range fade blocked: extreme breakout penetration (${penetrationDepthAtr.toFixed(2)} ATR > 1.50 ATR) at ${levelLabel}`,
      };
    }
    if (priorPenetrations >= 2) {
      return {
        levelLabel,
        levelPrice,
        levelState,
        rejectionQuality,
        priorTestsCount,
        closesBeyondCount,
        penetrationDepthAtr: Number(penetrationDepthAtr.toFixed(3)),
        reclaimedInside,
        opposingFreshWallNetR: opposingWallDistNetR,
        allowed: false,
        reason: `Range fade blocked: ${levelLabel} already penetrated ${priorPenetrations}x in lookback (liquidity degraded)`,
      };
    }
  } else {
    // Continuation playbooks (TREND_VALUE_PULLBACK, SESSION_BOS_*)
    if (opposingWallDistNetR !== null && opposingWallDistNetR < 0.5) {
      return {
        levelLabel,
        levelPrice,
        levelState,
        rejectionQuality,
        priorTestsCount,
        closesBeyondCount,
        penetrationDepthAtr: Number(penetrationDepthAtr.toFixed(3)),
        reclaimedInside,
        opposingFreshWallNetR: opposingWallDistNetR,
        allowed: false,
        reason: `Continuation blocked: opposing liquidity wall only ${opposingWallDistNetR.toFixed(2)}R away (< 0.50R)`,
      };
    }
    if (opposingWickRatio >= 0.55) {
      return {
        levelLabel,
        levelPrice,
        levelState,
        rejectionQuality,
        priorTestsCount,
        closesBeyondCount,
        penetrationDepthAtr: Number(penetrationDepthAtr.toFixed(3)),
        reclaimedInside,
        opposingFreshWallNetR: opposingWallDistNetR,
        allowed: false,
        reason: `Continuation blocked: strong opposing rejection wick (${(opposingWickRatio * 100).toFixed(0)}% >= 55%)`,
      };
    }
  }

  return {
    levelLabel,
    levelPrice,
    levelState,
    rejectionQuality,
    priorTestsCount,
    closesBeyondCount,
    penetrationDepthAtr: Number(penetrationDepthAtr.toFixed(3)),
    reclaimedInside,
    opposingFreshWallNetR: opposingWallDistNetR,
    allowed: true,
    reason: `Liquidity check passed (${levelState} / ${rejectionQuality})`,
  };
}
