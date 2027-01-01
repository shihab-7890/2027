import { roundToTick } from "./indicators";
import type { Candle, CostModel, Direction } from "./types";

export interface ManagedExitEligibility {
  eligible: boolean;
  reason: string;
  opposingNetSpaceR: number | null;
  origTargetNetRR: number;
}

export interface ManagedExitSimulationInput {
  direction: Direction;
  fillPrice: number;
  initialStopLoss: number;
  originalTakeProfit: number;
  fillBarIdx: number;
  bars1m: readonly Candle[];
  costModel: CostModel;
  /** Pre-computed strictly causal opposing target price at entry (null if UNMAPPED) */
  correctedOpposingTargetPrice: number | null;
  correctedOpposingSpaceStatus: "MAPPED" | "UNMAPPED";
  /** Forced exit check matching C1 DST rollover / weekend flat rules */
  isForcedExit: (barTimeMs: number) => "ROLLOVER_FLAT" | "WEEKEND_FLAT" | null;
  /** Optional max hold safety in minutes (default 1440 = 24h) */
  maxHoldMinutes?: number;
  /** Optional fixed tick size (default 0.01) */
  tickSize?: number;
  /** Exact round-trip cost override (defaults to spread + commission + 2*slippage) */
  roundTripCostOverride?: number;
  /** Force bypass managed rule to simulate baseline C1 identically for parity testing */
  forceBaseline?: boolean;
}

export interface ManagedExitSimulationResult {
  eligible: boolean;
  eligibilityReason: string;
  opposingNetSpaceR: number | null;
  origTargetNetRR: number;
  tp1Price: number | null;
  tp2Price: number | null;
  beStopPrice: number | null;
  tp1Hit: boolean;
  tp1HitTimeMs: number | null;
  leg1NetR: number | null;
  leg2NetR: number | null;
  exitPrice: number;
  exitTimeMs: number;
  exitReason: "TP" | "SL" | "TP1_TP2" | "TP1_BE" | "TP1_GAP_SL" | "TP1_FORCED_FLAT" | "ROLLOVER_FLAT" | "WEEKEND_FLAT" | "TIME_STOP" | "OPEN_AT_END";
  outcome: "WIN" | "LOSS" | "BREAKEVEN" | "OPEN_AT_END";
  netR: number;
  barsHeld: number;
  mfeR: number;
  maeR: number;
  gappedThroughStop: boolean;
  /** First bar offset (minutes from fill) reaching +0.25R/+0.50R/+0.75R/+1.00R/+1.25R net */
  reachedThresholds: {
    r025: boolean;
    r050: boolean;
    r075: boolean;
    r100: boolean;
    r125: boolean;
  };
  minutesToFirstFav025R: number | null;
  minutesToExit: number;
  immediateAdverseR1m: number;
  immediateAdverseR5m: number;
  encounteredOpposingBeforeTp: boolean;
}

function round(v: number, dp = 4): number {
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

/**
 * Pure causal eligibility check for Phase 09 C1_MANAGED_EXIT.
 * Uses ONLY liquidity state known strictly at entry (zero future bars).
 */
export function evaluateManagedExitEligibility(params: {
  direction: Direction;
  entryPrice: number;
  initialStopLoss: number;
  originalTakeProfit: number;
  roundTripCost: number;
  correctedOpposingTargetPrice: number | null;
  correctedOpposingSpaceStatus: "MAPPED" | "UNMAPPED";
}): ManagedExitEligibility {
  const {
    direction,
    entryPrice,
    initialStopLoss,
    originalTakeProfit,
    roundTripCost,
    correctedOpposingTargetPrice,
    correctedOpposingSpaceStatus,
  } = params;
  const isLong = direction === "LONG";
  const stopDist = isLong ? entryPrice - initialStopLoss : initialStopLoss - entryPrice;
  if (!(stopDist > 0)) {
    return {
      eligible: false,
      reason: "INVALID_STOP_DIST",
      opposingNetSpaceR: null,
      origTargetNetRR: 0,
    };
  }
  const riskDenom = stopDist + roundTripCost;
  const origReward = isLong ? originalTakeProfit - entryPrice : entryPrice - originalTakeProfit;
  const origTargetNetRR = round((origReward - roundTripCost) / riskDenom, 4);

  if (
    correctedOpposingSpaceStatus !== "MAPPED" ||
    correctedOpposingTargetPrice === null
  ) {
    return {
      eligible: false,
      reason: "OPPOSING_UNMAPPED",
      opposingNetSpaceR: null,
      origTargetNetRR,
    };
  }

  const oppDist = isLong
    ? correctedOpposingTargetPrice - entryPrice
    : entryPrice - correctedOpposingTargetPrice;
  const opposingNetSpaceR = round((oppDist - roundTripCost) / riskDenom, 4);

  if (opposingNetSpaceR < 1.5) {
    return {
      eligible: false,
      reason: "OPPOSING_SPACE_BELOW_1_50R",
      opposingNetSpaceR,
      origTargetNetRR,
    };
  }

  if (origTargetNetRR < 1.0 || origTargetNetRR > 1.5) {
    return {
      eligible: false,
      reason: origTargetNetRR < 1.0 ? "ORIG_TP_BELOW_1_00R" : "ORIG_TP_ABOVE_1_50R",
      opposingNetSpaceR,
      origTargetNetRR,
    };
  }

  return {
    eligible: true,
    reason: "ELIGIBLE_SPACE_GTE_1_50R_TP_1_00_TO_1_50R",
    opposingNetSpaceR,
    origTargetNetRR,
  };
}

/**
 * Pure, causal, zero-IO chronological 1m trade replay engine for C1_MANAGED_EXIT.
 * - Counts both 50% partial exits as ONE trade.
 * - Charges exact proportional execution cost once per leg (ZERO double-charging).
 * - Measures R strictly against original full-position risk (stopDist + rtCost).
 * - Activates cost-adjusted breakeven stop strictly from the NEXT 1m candle after TP1 fills.
 * - Enforces SL-before-TP, adverse gap open execution, and forced session exits.
 * - Classifies WIN/LOSS/BREAKEVEN strictly from combined realized netR (never auto-win on TP1).
 */
export function simulateManagedExit1m(
  input: ManagedExitSimulationInput
): ManagedExitSimulationResult {
  const {
    direction,
    fillPrice,
    initialStopLoss,
    originalTakeProfit,
    fillBarIdx,
    bars1m,
    costModel,
    correctedOpposingTargetPrice,
    correctedOpposingSpaceStatus,
    isForcedExit,
    maxHoldMinutes = 1440,
    tickSize = costModel.tickSize || 0.01,
    forceBaseline = false,
  } = input;

  const isLong = direction === "LONG";
  const rtCost =
    input.roundTripCostOverride ??
    costModel.spread + costModel.commissionPerUnit + 2 * costModel.slippagePerSide;
  const stopDist = Math.max(isLong ? fillPrice - initialStopLoss : initialStopLoss - fillPrice, 1e-6);
  const riskDenom = stopDist + rtCost;

  const elig = evaluateManagedExitEligibility({
    direction,
    entryPrice: fillPrice,
    initialStopLoss,
    originalTakeProfit,
    roundTripCost: rtCost,
    correctedOpposingTargetPrice,
    correctedOpposingSpaceStatus,
  });

  const activeManaged = !forceBaseline && elig.eligible;
  const tp1Price = activeManaged
    ? roundToTick(
        isLong ? fillPrice + 1.0 * riskDenom + rtCost : fillPrice - 1.0 * riskDenom - rtCost,
        tickSize
      )
    : null;
  const tp2Price = activeManaged
    ? roundToTick(
        isLong ? fillPrice + 1.5 * riskDenom + rtCost : fillPrice - 1.5 * riskDenom - rtCost,
        tickSize
      )
    : null;
  const beStopPrice = activeManaged
    ? roundToTick(
        isLong ? fillPrice + rtCost : fillPrice - rtCost,
        tickSize
      )
    : null;

  const calcLegNetR = (exitPx: number): number => {
    const grossMove = isLong ? exitPx - fillPrice : fillPrice - exitPx;
    return (grossMove - rtCost) / riskDenom;
  };

  let activeStop = initialStopLoss;
  let tp1Hit = false;
  let tp1HitTimeMs: number | null = null;
  let tp1BarIdx = -1;
  let leg1NetR: number | null = null;
  let maxFavR = 0;
  let maxAdvR = 0;
  let minutesToFirstFav025R: number | null = null;
  let immediateAdverseR1m = 0;
  let immediateAdverseR5m = 0;
  let encounteredOpposingBeforeTp = false;
  let barsHeld = 0;

  const reached = {
    r025: false,
    r050: false,
    r075: false,
    r100: false,
    r125: false,
  };

  const classify = (netR: number): "WIN" | "LOSS" | "BREAKEVEN" => {
    if (netR > 0.02) return "WIN";
    if (netR < -0.02) return "LOSS";
    return "BREAKEVEN";
  };

  for (let i = fillBarIdx; i < bars1m.length; i += 1) {
    const b = bars1m[i];
    barsHeld += 1;

    // Activate BE stop strictly from the NEXT 1m bar after TP1 fills
    if (activeManaged && tp1Hit && i > tp1BarIdx && beStopPrice !== null) {
      if ((isLong && beStopPrice > activeStop) || (!isLong && beStopPrice < activeStop)) {
        activeStop = beStopPrice;
      }
    }

    // Track net favorable / adverse excursions (including cost deduction on favorable)
    const favGross = isLong ? b.high - fillPrice : fillPrice - b.low;
    const advGross = isLong ? fillPrice - b.low : b.high - fillPrice;
    const favNetR = (favGross - rtCost) / riskDenom;
    const advGrossR = advGross / riskDenom;
    if (favNetR > maxFavR) maxFavR = favNetR;
    if (advGrossR > maxAdvR) maxAdvR = advGrossR;

    if (barsHeld === 1) immediateAdverseR1m = round(advGrossR, 2);
    if (barsHeld <= 5 && advGrossR > immediateAdverseR5m) {
      immediateAdverseR5m = round(advGrossR, 2);
    }

    if (favNetR >= 0.25 && !reached.r025) {
      reached.r025 = true;
      minutesToFirstFav025R = barsHeld;
    }
    if (favNetR >= 0.5) reached.r050 = true;
    if (favNetR >= 0.75) reached.r075 = true;
    if (favNetR >= 1.0) reached.r100 = true;
    if (favNetR >= 1.25) reached.r125 = true;

    if (
      correctedOpposingSpaceStatus === "MAPPED" &&
      correctedOpposingTargetPrice !== null
    ) {
      const hitOpp = isLong
        ? b.high >= correctedOpposingTargetPrice
        : b.low <= correctedOpposingTargetPrice;
      const beforeTp = isLong
        ? correctedOpposingTargetPrice < originalTakeProfit
        : correctedOpposingTargetPrice > originalTakeProfit;
      if (hitOpp && beforeTp) encounteredOpposingBeforeTp = true;
    }

    // 1. Check adverse gap through active stop at bar OPEN
    const gappedStop = isLong ? b.open <= activeStop : b.open >= activeStop;
    if (gappedStop) {
      const legExit = b.open;
      const legNetR = calcLegNetR(legExit);
      const netR =
        activeManaged && tp1Hit && leg1NetR !== null
          ? round(0.5 * leg1NetR + 0.5 * legNetR, 4)
          : round(legNetR, 4);
      const exitReason =
        activeManaged && tp1Hit
          ? netR >= -0.02 && netR <= 0.6
            ? "TP1_BE"
            : "TP1_GAP_SL"
          : "SL";
      return {
        eligible: activeManaged,
        eligibilityReason: elig.reason,
        opposingNetSpaceR: elig.opposingNetSpaceR,
        origTargetNetRR: elig.origTargetNetRR,
        tp1Price,
        tp2Price,
        beStopPrice,
        tp1Hit,
        tp1HitTimeMs,
        leg1NetR: leg1NetR !== null ? round(leg1NetR, 4) : null,
        leg2NetR: round(legNetR, 4),
        exitPrice: legExit,
        exitTimeMs: b.time,
        exitReason,
        outcome: classify(netR),
        netR,
        barsHeld,
        mfeR: round(maxFavR, 2),
        maeR: round(maxAdvR, 2),
        gappedThroughStop: true,
        reachedThresholds: reached,
        minutesToFirstFav025R,
        minutesToExit: barsHeld,
        immediateAdverseR1m,
        immediateAdverseR5m,
        encounteredOpposingBeforeTp,
      };
    }

    // 2. Conservative intrabar SL-before-TP check (initial SL or post-TP1 BE stop)
    const hitStop = isLong ? b.low <= activeStop : b.high >= activeStop;
    if (hitStop) {
      const legExit = activeStop;
      const legNetR = calcLegNetR(legExit);
      const netR =
        activeManaged && tp1Hit && leg1NetR !== null
          ? round(0.5 * leg1NetR + 0.5 * legNetR, 4)
          : round(legNetR, 4);
      const exitReason = activeManaged && tp1Hit ? "TP1_BE" : "SL";
      return {
        eligible: activeManaged,
        eligibilityReason: elig.reason,
        opposingNetSpaceR: elig.opposingNetSpaceR,
        origTargetNetRR: elig.origTargetNetRR,
        tp1Price,
        tp2Price,
        beStopPrice,
        tp1Hit,
        tp1HitTimeMs,
        leg1NetR: leg1NetR !== null ? round(leg1NetR, 4) : null,
        leg2NetR: round(legNetR, 4),
        exitPrice: legExit,
        exitTimeMs: b.time + 60_000,
        exitReason,
        outcome: classify(netR),
        netR,
        barsHeld,
        mfeR: round(maxFavR, 2),
        maeR: round(maxAdvR, 2),
        gappedThroughStop: false,
        reachedThresholds: reached,
        minutesToFirstFav025R,
        minutesToExit: barsHeld,
        immediateAdverseR1m,
        immediateAdverseR5m,
        encounteredOpposingBeforeTp,
      };
    }

    // 3. TP1 partial check (when managed & not yet hit; SL already cleared above!)
    let justHitTp1 = false;
    if (activeManaged && !tp1Hit && tp1Price !== null) {
      const hitTp1 = isLong ? b.high >= tp1Price : b.low <= tp1Price;
      if (hitTp1) {
        tp1Hit = true;
        tp1HitTimeMs = b.time + 60_000;
        tp1BarIdx = i;
        leg1NetR = calcLegNetR(tp1Price);
        justHitTp1 = true;
        // Note: BE stop applies strictly starting at bar i + 1 (never same-bar!)
      }
    }

    // 4. Target check (TP2 runner for managed, original TP for baseline; never same-bar as TP1)
    if (activeManaged && tp1Hit && !justHitTp1 && tp2Price !== null) {
      const hitTp2 = isLong ? b.high >= tp2Price : b.low <= tp2Price;
      if (hitTp2) {
        const leg2NetR = calcLegNetR(tp2Price);
        const netR = round(0.5 * (leg1NetR ?? 0) + 0.5 * leg2NetR, 4);
        return {
          eligible: true,
          eligibilityReason: elig.reason,
          opposingNetSpaceR: elig.opposingNetSpaceR,
          origTargetNetRR: elig.origTargetNetRR,
          tp1Price,
          tp2Price,
          beStopPrice,
          tp1Hit: true,
          tp1HitTimeMs,
          leg1NetR: leg1NetR !== null ? round(leg1NetR, 4) : null,
          leg2NetR: round(leg2NetR, 4),
          exitPrice: tp2Price,
          exitTimeMs: b.time + 60_000,
          exitReason: "TP1_TP2",
          outcome: classify(netR),
          netR,
          barsHeld,
          mfeR: round(maxFavR, 2),
          maeR: round(maxAdvR, 2),
          gappedThroughStop: false,
          reachedThresholds: reached,
          minutesToFirstFav025R,
          minutesToExit: barsHeld,
          immediateAdverseR1m,
          immediateAdverseR5m,
          encounteredOpposingBeforeTp,
        };
      }
    } else if (!activeManaged) {
      const hitTp = isLong ? b.high >= originalTakeProfit : b.low <= originalTakeProfit;
      if (hitTp) {
        const netR = round(calcLegNetR(originalTakeProfit), 4);
        return {
          eligible: false,
          eligibilityReason: elig.reason,
          opposingNetSpaceR: elig.opposingNetSpaceR,
          origTargetNetRR: elig.origTargetNetRR,
          tp1Price: null,
          tp2Price: null,
          beStopPrice: null,
          tp1Hit: false,
          tp1HitTimeMs: null,
          leg1NetR: null,
          leg2NetR: netR,
          exitPrice: originalTakeProfit,
          exitTimeMs: b.time + 60_000,
          exitReason: "TP",
          outcome: classify(netR),
          netR,
          barsHeld,
          mfeR: round(maxFavR, 2),
          maeR: round(maxAdvR, 2),
          gappedThroughStop: false,
          reachedThresholds: reached,
          minutesToFirstFav025R,
          minutesToExit: barsHeld,
          immediateAdverseR1m,
          immediateAdverseR5m,
          encounteredOpposingBeforeTp,
        };
      }
    }

    // 5. Forced DST rollover / weekend flat exit
    const forced = isForcedExit(b.time);
    if (forced) {
      const legNetR = calcLegNetR(b.close);
      const netR =
        activeManaged && tp1Hit && leg1NetR !== null
          ? round(0.5 * leg1NetR + 0.5 * legNetR, 4)
          : round(legNetR, 4);
      return {
        eligible: activeManaged,
        eligibilityReason: elig.reason,
        opposingNetSpaceR: elig.opposingNetSpaceR,
        origTargetNetRR: elig.origTargetNetRR,
        tp1Price,
        tp2Price,
        beStopPrice,
        tp1Hit,
        tp1HitTimeMs,
        leg1NetR: leg1NetR !== null ? round(leg1NetR, 4) : null,
        leg2NetR: round(legNetR, 4),
        exitPrice: b.close,
        exitTimeMs: b.time + 60_000,
        exitReason: activeManaged && tp1Hit ? "TP1_FORCED_FLAT" : forced,
        outcome: classify(netR),
        netR,
        barsHeld,
        mfeR: round(maxFavR, 2),
        maeR: round(maxAdvR, 2),
        gappedThroughStop: false,
        reachedThresholds: reached,
        minutesToFirstFav025R,
        minutesToExit: barsHeld,
        immediateAdverseR1m,
        immediateAdverseR5m,
        encounteredOpposingBeforeTp,
      };
    }

    // 6. Max hold safety
    if (barsHeld >= maxHoldMinutes) {
      const legNetR = calcLegNetR(b.close);
      const netR =
        activeManaged && tp1Hit && leg1NetR !== null
          ? round(0.5 * leg1NetR + 0.5 * legNetR, 4)
          : round(legNetR, 4);
      return {
        eligible: activeManaged,
        eligibilityReason: elig.reason,
        opposingNetSpaceR: elig.opposingNetSpaceR,
        origTargetNetRR: elig.origTargetNetRR,
        tp1Price,
        tp2Price,
        beStopPrice,
        tp1Hit,
        tp1HitTimeMs,
        leg1NetR: leg1NetR !== null ? round(leg1NetR, 4) : null,
        leg2NetR: round(legNetR, 4),
        exitPrice: b.close,
        exitTimeMs: b.time + 60_000,
        exitReason: "TIME_STOP",
        outcome: classify(netR),
        netR,
        barsHeld,
        mfeR: round(maxFavR, 2),
        maeR: round(maxAdvR, 2),
        gappedThroughStop: false,
        reachedThresholds: reached,
        minutesToFirstFav025R,
        minutesToExit: barsHeld,
        immediateAdverseR1m,
        immediateAdverseR5m,
        encounteredOpposingBeforeTp,
      };
    }
  }

  const lastBar = bars1m[bars1m.length - 1];
  const legNetR = calcLegNetR(lastBar.close);
  const netR =
    activeManaged && tp1Hit && leg1NetR !== null
      ? round(0.5 * leg1NetR + 0.5 * legNetR, 4)
      : round(legNetR, 4);
  return {
    eligible: activeManaged,
    eligibilityReason: elig.reason,
    opposingNetSpaceR: elig.opposingNetSpaceR,
    origTargetNetRR: elig.origTargetNetRR,
    tp1Price,
    tp2Price,
    beStopPrice,
    tp1Hit,
    tp1HitTimeMs,
    leg1NetR: leg1NetR !== null ? round(leg1NetR, 4) : null,
    leg2NetR: round(legNetR, 4),
    exitPrice: lastBar.close,
    exitTimeMs: lastBar.time + 60_000,
    exitReason: "OPEN_AT_END",
    outcome: "OPEN_AT_END",
    netR,
    barsHeld,
    mfeR: round(maxFavR, 2),
    maeR: round(maxAdvR, 2),
    gappedThroughStop: false,
    reachedThresholds: reached,
    minutesToFirstFav025R,
    minutesToExit: barsHeld,
    immediateAdverseR1m,
    immediateAdverseR5m,
    encounteredOpposingBeforeTp,
  };
}
