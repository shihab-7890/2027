import {
  estimateRoundTripCost,
  getCandleGeometry,
  getLatestAtr,
  roundToTick,
} from "./indicators";
import { scoreTradeConviction } from "./conviction";
import { isBarQualityAcceptable } from "./ring-buffer";
import {
  TF_MS,
  type Candle,
  type CandidateAuditMetrics,
  type CandidateTerminalStatus,
  type CostModel,
  type Direction,
  type Instrument,
  type MagnetLevel,
  type MarketBias,
  type ModeProfile,
  type PendingSweep,
  type RegimeStatus,
  type StrategyExperimentConfig,
  type TradeDossier,
} from "./types";

export { estimateRoundTripCost } from "./indicators";

/**
 * Computes the immediate pre-sweep micro-structure level supporting the sweep push
 * (the higher-low before a bearish high sweep, or lower-high before a bullish low sweep).
 */
function findPreSweepShiftLevel(
  direction: Direction,
  triggerCandles: readonly Candle[],
  sweepExtreme: number,
  setupAtr: number,
  tightShiftAnchor = false
): number {
  const window = triggerCandles.slice(-6);
  if (window.length === 0) return 0;
  const lookback = tightShiftAnchor ? 1 : 2;

  if (direction === "SHORT") {
    let peakIdx = 0;
    for (let i = 1; i < window.length; i++) {
      if (window[i].high >= window[peakIdx].high) peakIdx = i;
    }
    const startIdx = Math.max(0, peakIdx - lookback);
    let minLow = window[startIdx].low;
    for (let i = startIdx + 1; i <= peakIdx; i++) {
      if (window[i].low < minLow) minLow = window[i].low;
    }
    return tightShiftAnchor ? Math.max(minLow, sweepExtreme - 1.8 * setupAtr) : minLow;
  } else {
    let troughIdx = 0;
    for (let i = 1; i < window.length; i++) {
      if (window[i].low <= window[troughIdx].low) troughIdx = i;
    }
    const startIdx = Math.max(0, troughIdx - lookback);
    let maxHigh = window[startIdx].high;
    for (let i = startIdx + 1; i <= troughIdx; i++) {
      if (window[i].high > maxHigh) maxHigh = window[i].high;
    }
    return tightShiftAnchor ? Math.min(maxHigh, sweepExtreme + 1.8 * setupAtr) : maxHigh;
  }
}

/**
 * LAYER 3A: Detect a clean Liquidity Sweep & Reclaim on the Setup Timeframe (15m Scalp / 1h Swing).
 */
export function detectLiquiditySweep(
  instrument: Instrument,
  profile: ModeProfile,
  setupCandles: readonly Candle[],
  triggerCandles: readonly Candle[],
  activeMagnets: readonly MagnetLevel[],
  strategyOverrides?: StrategyExperimentConfig
): PendingSweep | null {
  if (setupCandles.length < 20 || triggerCandles.length < 6 || activeMagnets.length === 0) {
    return null;
  }

  const bar = setupCandles[setupCandles.length - 1];
  const prevBar = setupCandles[setupCandles.length - 2];
  const minCompleteness = strategyOverrides?.minBarCompleteness ?? 1.0;

  // Strict setup data integrity: never arm a new sweep on an incomplete setup candle
  if (!isBarQualityAcceptable(bar, minCompleteness)) return null;

  const setupAtr = getLatestAtr(setupCandles, 14);
  if (!setupAtr || setupAtr <= 0) return null;

  const minPenetration = 0.05 * setupAtr;
  const maxAdverseClose = 1.0 * setupAtr;
  const armedCloseTime = bar.time + TF_MS[profile.setupTf];
  const prevBarValid = isBarQualityAcceptable(prevBar, minCompleteness);

  // Evaluate magnets closest to current close first for deterministic tie-breaking
  const orderedMagnets = [...activeMagnets]
    .filter((m) => !m.mitigated && m.createdAt <= bar.time)
    .sort((a, b) => Math.abs(a.price - bar.close) - Math.abs(b.price - bar.close));

  for (const magnet of orderedMagnets) {
    if (magnet.side === "HIGH") {
      // Bearish Liquidity Sweep (High taken, price reclaims back below level)
      const wickAbove = bar.high - magnet.price;
      const twoBarWickAbove = prevBarValid ? prevBar.high - magnet.price : -1;
      const singleBarSweep = wickAbove >= minPenetration && bar.close < magnet.price;
      const twoBarSweep =
        twoBarWickAbove >= minPenetration &&
        prevBar.close <= magnet.price + maxAdverseClose &&
        bar.close < magnet.price;

      if (singleBarSweep || twoBarSweep) {
        const sweepExtreme = Math.max(bar.high, twoBarSweep ? prevBar.high : bar.high);
        const shiftLevel = findPreSweepShiftLevel(
          "SHORT",
          triggerCandles,
          sweepExtreme,
          setupAtr,
          Boolean(strategyOverrides?.tightShiftAnchor)
        );

        return {
          id: `SWP_${instrument}_${profile.mode}_${magnet.kind}_${bar.time}`,
          instrument,
          mode: profile.mode,
          direction: "SHORT",
          magnet,
          sweepExtreme,
          shiftLevel,
          armedAt: bar.time,
          armedCloseTime,
          expiresAfterTriggerBars: 4,
          triggerBarsElapsed: 0,
          lastEvaluatedTriggerTime: -1,
          setupAtr,
        };
      }
    } else {
      // Bullish Liquidity Sweep (Low taken, price reclaims back above level)
      const wickBelow = magnet.price - bar.low;
      const twoBarWickBelow = prevBarValid ? magnet.price - prevBar.low : -1;
      const singleBarSweep = wickBelow >= minPenetration && bar.close > magnet.price;
      const twoBarSweep =
        twoBarWickBelow >= minPenetration &&
        prevBar.close >= magnet.price - maxAdverseClose &&
        bar.close > magnet.price;

      if (singleBarSweep || twoBarSweep) {
        const sweepExtreme = Math.min(bar.low, twoBarSweep ? prevBar.low : bar.low);
        const shiftLevel = findPreSweepShiftLevel(
          "LONG",
          triggerCandles,
          sweepExtreme,
          setupAtr,
          Boolean(strategyOverrides?.tightShiftAnchor)
        );

        return {
          id: `SWP_${instrument}_${profile.mode}_${magnet.kind}_${bar.time}`,
          instrument,
          mode: profile.mode,
          direction: "LONG",
          magnet,
          sweepExtreme,
          shiftLevel,
          armedAt: bar.time,
          armedCloseTime,
          expiresAfterTriggerBars: 4,
          triggerBarsElapsed: 0,
          lastEvaluatedTriggerTime: -1,
          setupAtr,
        };
      }
    }
  }

  return null;
}

export type DisplacementEvalResult =
  | {
      status: "CONFIRMED";
      terminalStatus: "CONFIRMED_SIGNAL";
      reasonDetail: string;
      metrics: CandidateAuditMetrics;
      dossier: TradeDossier;
    }
  | { status: "WAITING" }
  | {
      status: "INVALIDATED" | "EXPIRED" | "REJECTED_RR";
      terminalStatus: CandidateTerminalStatus;
      reasonDetail: string;
      metrics: CandidateAuditMetrics;
    };

/**
 * LAYER 3B: Confirm Displacement Shift on Trigger TF (5m Scalp / 15m Swing) and validate Net R:R.
 */
export function evaluateDisplacementConfirmation(params: {
  pending: PendingSweep;
  profile: ModeProfile;
  triggerCandles: readonly Candle[];
  activeMagnets: readonly MagnetLevel[];
  bias: MarketBias;
  regime: RegimeStatus;
  costs: CostModel;
  liveSpread?: number;
  strategyOverrides?: StrategyExperimentConfig;
}): DisplacementEvalResult {
  const {
    pending,
    profile,
    triggerCandles,
    activeMagnets,
    bias,
    regime,
    costs,
    liveSpread,
    strategyOverrides,
  } = params;

  const bar = triggerCandles[triggerCandles.length - 1];
  if (!bar) return { status: "WAITING" };

  // Never evaluate on the arming candle itself or re-evaluate the same trigger bar twice
  if (bar.time < pending.armedCloseTime || bar.time <= pending.lastEvaluatedTriggerTime) {
    return { status: "WAITING" };
  }
  pending.lastEvaluatedTriggerTime = bar.time;

  // Deterministic expected-slot counting (missing bars do NOT extend expiry)
  const triggerSpan = TF_MS[profile.triggerTf];
  const elapsedSlots = Math.floor((bar.time - pending.armedCloseTime) / triggerSpan) + 1;
  pending.triggerBarsElapsed = elapsedSlots;

  // Check slot expiry FIRST so expired slot-5+ candles are always classified as EXPIRED_NO_DISPLACEMENT
  if (elapsedSlots > pending.expiresAfterTriggerBars) {
    return {
      status: "EXPIRED",
      terminalStatus: "EXPIRED_NO_DISPLACEMENT",
      reasonDetail: `${pending.expiresAfterTriggerBars} ${profile.triggerTf} trigger slots elapsed without valid displacement close beyond ${pending.shiftLevel.toFixed(2)}`,
      metrics: { triggerClose: bar.close },
    };
  }

  const triggerAtr = getLatestAtr(triggerCandles, 14);
  const wickBufferAtr = strategyOverrides?.sweepWickBufferAtr ?? 0;
  const wickBuffer =
    wickBufferAtr > 0 && triggerAtr && triggerAtr > 0 ? wickBufferAtr * triggerAtr : 0;

  // Check invalidation (sweep extreme broken before confirmation)
  if (pending.direction === "SHORT") {
    if (bar.close > pending.sweepExtreme || bar.high > pending.sweepExtreme + wickBuffer) {
      return {
        status: "INVALIDATED",
        terminalStatus: "INVALIDATED_SWEEP_EXTREME",
        reasonDetail: `Price broke above sweep high ${pending.sweepExtreme.toFixed(2)} (hit ${bar.high.toFixed(2)}) before displacement`,
        metrics: { triggerClose: bar.close },
      };
    }
    if (wickBuffer > 0 && bar.high > pending.sweepExtreme) {
      pending.sweepExtreme = bar.high;
    }
  } else {
    if (bar.close < pending.sweepExtreme || bar.low < pending.sweepExtreme - wickBuffer) {
      return {
        status: "INVALIDATED",
        terminalStatus: "INVALIDATED_SWEEP_EXTREME",
        reasonDetail: `Price broke below sweep low ${pending.sweepExtreme.toFixed(2)} (hit ${bar.low.toFixed(2)}) before displacement`,
        metrics: { triggerClose: bar.close },
      };
    }
    if (wickBuffer > 0 && bar.low < pending.sweepExtreme) {
      pending.sweepExtreme = bar.low;
    }
  }

  // Confirmation data integrity check (strict !hasGap by default, configurable via minBarCompleteness)
  const minCompleteness = strategyOverrides?.minBarCompleteness ?? 1.0;
  if (!isBarQualityAcceptable(bar, minCompleteness)) {
    return { status: "WAITING" };
  }

  if (!triggerAtr || triggerAtr <= 0) return { status: "WAITING" };

  const geom = getCandleGeometry(bar);
  const minBodyRatio = strategyOverrides?.minBodyRatio ?? 0.55;
  const minBodyAtrMult = strategyOverrides?.minBodyAtrMult ?? 0.7;
  const direction: Direction = pending.direction;

  const singleBarDisp = geom.bodyRatio >= minBodyRatio && geom.body >= minBodyAtrMult * triggerAtr;
  const singleBarShift =
    singleBarDisp &&
    (direction === "SHORT"
      ? geom.isBearish && bar.close < pending.shiftLevel
      : geom.isBullish && bar.close > pending.shiftLevel);

  let usedTwoBarShift = false;
  let effectiveBodyRatio = geom.bodyRatio;
  let dispOpen = bar.open;
  const prevTrigger =
    triggerCandles.length >= 2 ? triggerCandles[triggerCandles.length - 2] : undefined;

  if (!singleBarShift && strategyOverrides?.allowTwoBarShift && prevTrigger) {
    const prevPostArm = prevTrigger.time >= pending.armedCloseTime;
    const prevQualityOk = isBarQualityAcceptable(prevTrigger, minCompleteness);
    if (prevPostArm && prevQualityOk) {
      const prevGeom = getCandleGeometry(prevTrigger);
      const sameDir =
        direction === "LONG"
          ? prevGeom.isBullish && geom.isBullish
          : prevGeom.isBearish && geom.isBearish;
      if (sameDir) {
        const combOpen = prevTrigger.open;
        const combClose = bar.close;
        const combHigh = Math.max(prevTrigger.high, bar.high);
        const combLow = Math.min(prevTrigger.low, bar.low);
        const combBody = Math.abs(combClose - combOpen);
        const combBodyRatio = combBody / Math.max(1e-9, combHigh - combLow);
        const brokeShift =
          direction === "SHORT" ? bar.close < pending.shiftLevel : bar.close > pending.shiftLevel;
        if (combBody >= 1.0 * triggerAtr && combBodyRatio >= 0.65 && brokeShift) {
          usedTwoBarShift = true;
          effectiveBodyRatio = combBodyRatio;
          dispOpen = combOpen;
        }
      }
    }
  }

  if (!singleBarShift && !usedTwoBarShift) return { status: "WAITING" };

  const alignedWithHtf =
    (direction === "LONG" && bias === "BULLISH_DRAW") ||
    (direction === "SHORT" && bias === "BEARISH_DRAW");
  const triggerHourUtc = new Date(bar.time).getUTCHours();
  const hourRequiresAligned = Boolean(
    strategyOverrides?.requireHtfAlignedUtcHours?.includes(triggerHourUtc)
  );
  const mustBeAligned = Boolean(strategyOverrides?.requireHtfAligned || hourRequiresAligned);

  if (mustBeAligned && !alignedWithHtf) {
    return {
      status: "REJECTED_RR",
      terminalStatus: "BLOCKED_BY_LAYER1_REGIME",
      reasonDetail: hourRequiresAligned
        ? `UTC hour ${String(triggerHourUtc).padStart(2, "0")}:00 requires HTF alignment (${direction} vs ${bias})`
        : `Strategy filter requires HTF alignment (${direction} vs ${bias})`,
      metrics: {
        triggerClose: bar.close,
        bodyRatio: Number(effectiveBodyRatio.toFixed(3)),
      },
    };
  }
  if (strategyOverrides?.blockNeutralRange && bias === "NEUTRAL_RANGE") {
    return {
      status: "REJECTED_RR",
      terminalStatus: "BLOCKED_BY_LAYER1_REGIME",
      reasonDetail: "Strategy filter blocked NEUTRAL_RANGE bias",
      metrics: {
        triggerClose: bar.close,
        bodyRatio: Number(effectiveBodyRatio.toFixed(3)),
      },
    };
  }

  // Stop & Planned Entry Geometry (compute stopLoss first so limit entries can validate strictly against stopLoss..bar.close)
  const stopBuffer = 0.10 * triggerAtr;
  const rawStop =
    direction === "SHORT"
      ? pending.sweepExtreme + stopBuffer
      : pending.sweepExtreme - stopBuffer;
  const stopLoss = roundToTick(rawStop, costs.tickSize);

  const entryModel = strategyOverrides?.entryModel ?? "MARKET_NEXT_OPEN";
  const marketEntry = roundToTick(bar.close, costs.tickSize);
  const midpointEntry = roundToTick((dispOpen + bar.close) / 2, costs.tickSize);
  const chaseDist = Math.abs(bar.close - pending.magnet.price);
  const hybridCap = strategyOverrides?.hybridChaseAtrCap ?? 0.8;

  let entry = marketEntry;
  let entryType: "MARKET" | "LIMIT" = "MARKET";

  if (entryModel === "LIMIT_BODY_MIDPOINT") {
    entry = midpointEntry;
    entryType = "LIMIT";
  } else if (entryModel === "HYBRID_CHASE_CAP") {
    if (chaseDist <= hybridCap * pending.setupAtr) {
      entry = marketEntry;
      entryType = "MARKET";
    } else {
      entry = midpointEntry;
      entryType = "LIMIT";
    }
  } else if (entryModel === "LIMIT_MAGNET_RETEST") {
    entry = roundToTick(pending.magnet.price, costs.tickSize);
    entryType = "LIMIT";
  }

  if (entryType === "LIMIT") {
    const strictlyBetween =
      direction === "LONG"
        ? stopLoss < entry && entry < bar.close
        : bar.close < entry && entry < stopLoss;
    if (!strictlyBetween) {
      if (entryModel === "LIMIT_MAGNET_RETEST") {
        const beyondClose = direction === "LONG" ? entry >= bar.close : entry <= bar.close;
        if (beyondClose) {
          return { status: "WAITING" };
        }
      } else if (entryModel === "HYBRID_CHASE_CAP") {
        entry = marketEntry;
        entryType = "MARKET";
      } else if (direction === "LONG" ? entry >= bar.close : entry <= bar.close) {
        entry = marketEntry;
        entryType = "MARKET";
      }
    }
  }

  const { spread, roundTripCost: effectiveRoundTripCost } = estimateRoundTripCost(
    pending.instrument,
    entry,
    costs,
    liveSpread,
    entryType
  );

  const grossRisk = direction === "SHORT" ? stopLoss - entry : entry - stopLoss;

  const minStopDist = Math.max(0.25 * triggerAtr, 3 * effectiveRoundTripCost);
  const maxStopDist = 3.5 * pending.setupAtr;
  const baseMetrics: CandidateAuditMetrics = {
    triggerClose: bar.close,
    bodyRatio: Number(effectiveBodyRatio.toFixed(3)),
    grossRisk: Number(grossRisk.toFixed(4)),
    minStopDist: Number(minStopDist.toFixed(4)),
    maxStopDist: Number(maxStopDist.toFixed(4)),
    roundTripCost: Number(effectiveRoundTripCost.toFixed(4)),
  };

  if (grossRisk < minStopDist) {
    return {
      status: "REJECTED_RR",
      terminalStatus: "REJECTED_STOP_TOO_TIGHT",
      reasonDetail: `Stop distance ${grossRisk.toFixed(2)} < minimum ${minStopDist.toFixed(2)} (0.25x trigger ATR or 3x cost)`,
      metrics: baseMetrics,
    };
  }
  if (grossRisk > maxStopDist) {
    return {
      status: "REJECTED_RR",
      terminalStatus: "REJECTED_STOP_TOO_WIDE",
      reasonDetail: `Stop distance ${grossRisk.toFixed(2)} > maximum ${maxStopDist.toFixed(2)} (3.5x setup ATR)`,
      metrics: baseMetrics,
    };
  }

  // Structural Take-Profit: nearest opposing active magnet satisfying minNetRR <= R <= maxTargetRR
  const opposingMagnets = activeMagnets
    .filter((m) =>
      !m.mitigated &&
      m.id !== pending.magnet.id &&
      (direction === "SHORT" ? m.price < entry : m.price > entry)
    )
    .sort((a, b) =>
      direction === "SHORT" ? b.price - a.price : a.price - b.price
    );

  if (opposingMagnets.length === 0) {
    return {
      status: "REJECTED_RR",
      terminalStatus: "REJECTED_NO_OPPOSING_MAGNET",
      reasonDetail: `No active opposing liquidity magnet available ${direction === "SHORT" ? "below" : "above"} entry ${entry.toFixed(2)}`,
      metrics: { ...baseMetrics, opposingMagnetCount: 0 },
    };
  }

  // Phase 2 opt-in hard opposing wall clearance veto (matches V4 cost-adjusted front-run distance)
  const hardWallNetR = strategyOverrides?.hardOpposingWallDistNetR;
  if (hardWallNetR !== undefined && hardWallNetR !== null && hardWallNetR > 0) {
    const nearestWall = opposingMagnets[0];
    const wallBuffer = 0.1 * triggerAtr;
    const rawWallDist =
      direction === "SHORT"
        ? entry - (nearestWall.price + wallBuffer)
        : nearestWall.price - wallBuffer - entry;
    const wallDistNetR =
      (rawWallDist - effectiveRoundTripCost) / (grossRisk + effectiveRoundTripCost);
    if (wallDistNetR < hardWallNetR) {
      return {
        status: "REJECTED_RR",
        terminalStatus: "REJECTED_BLOCKED_BY_OPPOSING_MAGNET",
        reasonDetail: `Unmitigated ${nearestWall.kind} @ ${nearestWall.price.toFixed(2)} front-run path ${wallDistNetR.toFixed(2)}R < min ${hardWallNetR.toFixed(2)}R`,
        metrics: { ...baseMetrics, opposingMagnetCount: opposingMagnets.length, bestNetRR: Number(wallDistNetR.toFixed(2)) },
      };
    }
  }

  const effectiveMinNetRR = strategyOverrides?.minNetRROverride ?? profile.minNetRR;
  const effectiveMaxTargetRR = strategyOverrides?.maxTargetRROverride ?? profile.maxTargetRR;
  const effectiveFarCapR = strategyOverrides?.farTargetCapR ?? 2.5;
  const farCapLabel = Number.isInteger(effectiveFarCapR)
    ? effectiveFarCapR.toFixed(1)
    : String(effectiveFarCapR);

  let chosenTarget: number | null = null;
  let targetLabel = "";
  let bestNetRR = -Infinity;
  let bestMagnetKind = opposingMagnets[0].kind;
  const nearestMagnet = opposingMagnets[0];
  const nearestGrossReward =
    direction === "SHORT" ? entry - nearestMagnet.price : nearestMagnet.price - entry;
  const nearestNetRR =
    (nearestGrossReward - effectiveRoundTripCost) / (grossRisk + effectiveRoundTripCost);

  for (const mag of opposingMagnets) {
    const grossReward = direction === "SHORT" ? entry - mag.price : mag.price - entry;
    const netReward = grossReward - effectiveRoundTripCost;
    const netRisk = grossRisk + effectiveRoundTripCost;
    const netRR = netReward / netRisk;
    if (netRR > bestNetRR) {
      bestNetRR = netRR;
      bestMagnetKind = mag.kind;
    }
    if (netRR >= effectiveMinNetRR && netRR <= effectiveMaxTargetRR) {
      chosenTarget = roundToTick(mag.price, costs.tickSize);
      targetLabel = `${mag.kind} (${chosenTarget.toFixed(2)})`;
      break;
    }
  }

  // If nearest opposing magnet lies beyond effectiveMaxTargetRR, cap cleanly at effectiveFarCapR en route to that liquidity pool
  if (chosenTarget === null && opposingMagnets.length > 0) {
    const farMag = opposingMagnets[0];
    const farReward = direction === "SHORT" ? entry - farMag.price : farMag.price - entry;
    const farNetRR =
      (farReward - effectiveRoundTripCost) / (grossRisk + effectiveRoundTripCost);
    if (farNetRR > effectiveMaxTargetRR) {
      const cappedDist =
        (grossRisk + effectiveRoundTripCost) * effectiveFarCapR + effectiveRoundTripCost;
      chosenTarget = roundToTick(
        direction === "SHORT" ? entry - cappedDist : entry + cappedDist,
        costs.tickSize
      );
      targetLabel = `Capped ${farCapLabel}R en route to ${farMag.kind}`;
    }
  }

  const fullMetrics: CandidateAuditMetrics = {
    ...baseMetrics,
    opposingMagnetCount: opposingMagnets.length,
    bestNetRR: Number.isFinite(bestNetRR) ? Number(bestNetRR.toFixed(2)) : undefined,
  };

  if (chosenTarget === null) {
    const reasonDetail =
      bestNetRR > effectiveMaxTargetRR && nearestNetRR < effectiveMinNetRR
        ? `Nearest opposing magnet ${nearestMagnet.kind} gave Net R:R ${nearestNetRR.toFixed(2)} < min ${effectiveMinNetRR.toFixed(2)} (farther ${bestMagnetKind} ${bestNetRR.toFixed(2)}R > max cap ${effectiveMaxTargetRR.toFixed(2)}R)`
        : `Best opposing magnet ${bestMagnetKind} gave Net R:R ${bestNetRR.toFixed(2)} < min ${effectiveMinNetRR.toFixed(2)}`;
    return {
      status: "REJECTED_RR",
      terminalStatus: "REJECTED_NET_RR_TOO_LOW",
      reasonDetail,
      metrics: fullMetrics,
    };
  }

  const grossReward = direction === "SHORT" ? entry - chosenTarget : chosenTarget - entry;
  const grossRR = grossReward / grossRisk;
  const netRR =
    (grossReward - effectiveRoundTripCost) / (grossRisk + effectiveRoundTripCost);

  if (netRR < effectiveMinNetRR) {
    return {
      status: "REJECTED_RR",
      terminalStatus: "REJECTED_NET_RR_TOO_LOW",
      reasonDetail: `Target ${targetLabel} after rounding/cost gave Net R:R ${netRR.toFixed(2)} < min ${effectiveMinNetRR.toFixed(2)}`,
      metrics: { ...fullMetrics, bestNetRR: Number(netRR.toFixed(2)) },
    };
  }

  const limitExpiryMinutes =
    (strategyOverrides?.limitExpiryTriggerBars ?? 3) * (TF_MS[profile.triggerTf] / 60_000);

  const notes: string[] = [
    `Swept ${pending.magnet.kind} @ ${pending.magnet.price.toFixed(2)}`,
    `${profile.triggerTf} ${usedTwoBarShift ? "2-bar " : ""}displacement body ${(effectiveBodyRatio * 100).toFixed(0)}% of range`,
  ];

  if (entryType === "LIMIT") {
    notes.push(`Limit entry @ ${entry.toFixed(2)} (exp ${limitExpiryMinutes}m)`);
  }

  if (alignedWithHtf) {
    notes.push(`Aligned with HTF ${bias}`);
  } else if (bias !== "NEUTRAL_RANGE") {
    notes.push(`Counter-HTF (${bias}) — scrutinize closely in Human Veto`);
  }

  const { setupGrade, convictionScore, deskRecommendation, gradeReasons } = scoreTradeConviction({
    direction,
    bias,
    session: regime.session,
    bodyRatio: effectiveBodyRatio,
    netRR,
    atrRatio: regime.atrRatio,
    isExternalSweep: true,
    entryType,
  });
  notes.push(`Conviction Grade ${setupGrade} (${convictionScore}/100 • ${deskRecommendation})`);

  const dossier: TradeDossier = {
    id: `DOS_${pending.instrument}_${profile.mode}_${direction}_${bar.time}`,
    createdAt: bar.time,
    instrument: pending.instrument,
    mode: profile.mode,
    direction,
    setupTimeframe: profile.setupTf,
    triggerTimeframe: profile.triggerTf,
    magnetSwept: `${pending.magnet.kind} (${pending.magnet.price.toFixed(2)})`,
    magnetPrice: pending.magnet.price,
    htfBias: bias,
    session: regime.session,
    atrRatio: Number((regime.atrRatio ?? 1).toFixed(2)),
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
    ...(entryType === "LIMIT" ? { entryType: "LIMIT" as const, limitExpiryMinutes } : {}),
    setupGrade,
    convictionScore,
    deskRecommendation,
    gradeReasons,
  };

  return {
    status: "CONFIRMED",
    terminalStatus: "CONFIRMED_SIGNAL",
    reasonDetail: `Confirmed ${direction} signal targeting ${targetLabel} (Net 1:${netRR.toFixed(2)})`,
    metrics: { ...fullMetrics, bestNetRR: Number(netRR.toFixed(2)) },
    dossier,
  };
}
