import { getCandleGeometry } from "./indicators";
import type { Candle, Direction } from "./types";

export interface ParticipationAudit {
  hasVolume: boolean;
  rvol: number | null;
  triggerBarRangeAtr: number;
  opposingWickRatio: number;
  isExhaustionClimaxBar: boolean;
  reason: string;
}

/**
 * Pure Causal Participation & Exhaustion-Climax Evaluator.
 * Computes RVOL(20) dynamically when >= 80% of recent bars carry real positive volume,
 * else keeps rvol = null (never fabricates volume or silently zero-drops setups).
 * Flags exhaustion climax bars (range > 1.80 ATR with > 45% opposing rejection wick or RVOL > 2.5).
 */
export function evaluateParticipation(params: {
  candles: readonly Candle[];
  direction: Direction;
  atr: number;
  lookback?: number;
}): ParticipationAudit {
  const { candles, direction, atr, lookback = 20 } = params;
  const n = candles.length;
  if (n === 0 || atr <= 0) {
    return {
      hasVolume: false,
      rvol: null,
      triggerBarRangeAtr: 0,
      opposingWickRatio: 0,
      isExhaustionClimaxBar: false,
      reason: "Insufficient data",
    };
  }

  const bar = candles[n - 1];
  const geom = getCandleGeometry(bar);
  const triggerBarRangeAtr = geom.range / atr;
  const opposingWick = direction === "LONG" ? geom.upperWick : geom.lowerWick;
  const opposingWickRatio = geom.range > 0 ? opposingWick / geom.range : 0;

  const priorStart = Math.max(0, n - 1 - lookback);
  const priorEnd = n - 1;
  let validVolCount = 0;
  let volSum = 0;
  const priorCount = priorEnd - priorStart;

  for (let i = priorStart; i < priorEnd; i++) {
    const v = candles[i].volume;
    if (Number.isFinite(v) && v > 0) {
      validVolCount += 1;
      volSum += v;
    }
  }

  const curVolOk = Number.isFinite(bar.volume) && bar.volume > 0;
  const hasVolume =
    curVolOk && priorCount >= 10 && validVolCount / priorCount >= 0.8 && volSum > 0;
  const rvol = hasVolume
    ? Number((bar.volume / (volSum / validVolCount)).toFixed(2))
    : null;

  const highRange = triggerBarRangeAtr > 1.8;
  const largeOpposingWick = opposingWickRatio > 0.45;
  const rvolClimax = rvol !== null && rvol > 2.5;
  const isExhaustionClimaxBar = highRange && (largeOpposingWick || rvolClimax);

  const reason = isExhaustionClimaxBar
    ? rvolClimax
      ? `Exhaustion climax: range ${triggerBarRangeAtr.toFixed(2)} ATR & RVOL ${rvol?.toFixed(2)}`
      : `Exhaustion climax: range ${triggerBarRangeAtr.toFixed(2)} ATR with ${(opposingWickRatio * 100).toFixed(0)}% opposing wick`
    : "Normal participation";

  return {
    hasVolume,
    rvol,
    triggerBarRangeAtr: Number(triggerBarRangeAtr.toFixed(2)),
    opposingWickRatio: Number(opposingWickRatio.toFixed(3)),
    isExhaustionClimaxBar,
    reason,
  };
}
