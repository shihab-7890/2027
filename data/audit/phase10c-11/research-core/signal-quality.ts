import type {
  Direction,
  PlaybookId,
  SetupGrade,
  TradeDossier,
} from "./types";

export type QualityTier = "STRONG" | "NEUTRAL" | "WEAK";

export interface SignalQualityDimension {
  key:
    | "DIRECTIONAL_QUALITY"
    | "PRICE_LOCATION"
    | "LIQUIDITY_QUALITY"
    | "ENTRY_QUALITY"
    | "EXECUTION_QUALITY";
  label: string;
  tier: QualityTier;
  score: number; // 0..100 informational index (NOT a win probability!)
  summary: string;
}

export interface SignalQualityAssessment {
  dimensions: SignalQualityDimension[];
  directionalTier: QualityTier;
  locationTier: "PREMIUM_EDGE" | "DISCOUNT_EDGE" | "MID_RANGE" | "EXTENDED";
  liquidityTier: "HIGH" | "STANDARD" | "LOW";
  wallClearanceTier: "CLEAR" | "MODERATE" | "TIGHT";
  costToRiskBand: "LOW" | "MED" | "HIGH";
  convictionBand: "A_PLUS" | "A" | "OTHER";
  costToRiskRatio: number;
  opposingWallR: number | null;
  compositeIndex: number; // Equal-weighted 0..100 descriptive summary (NOT a win probability!)
  notes: string[];
}

export interface SignalQualityInput {
  playbookId: PlaybookId | string;
  direction: Direction;
  setupGrade?: SetupGrade | string | null;
  convictionScore?: number | null;
  intendedEntry: number;
  stopLoss: number;
  takeProfit: number;
  estimatedRoundTripCost: number;
  grossRR: number;
  netRR: number;
  atrRatio?: number | null;
  opposingWallDistR?: number | null;
  dealingRangePos?: number | null;
  htfBias?: string | null;
  htfTideAligned?: boolean | null;
  emaSlopeAligned?: boolean | null;
  liquidityState?: string | null;
  rejectionQuality?: string | null;
  magnetSwept?: string | null;
  marketBehaviour?: string | null;
  distFromEma20Atr?: number | null;
  opposingWickRatio?: number | null;
  stopFeasible?: boolean | null;
  spreadSensitive?: boolean | null;
}

function clamp100(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)));
}

function scoreToTier(score: number): QualityTier {
  if (score >= 67) return "STRONG";
  if (score >= 42) return "NEUTRAL";
  return "WEAK";
}

/**
 * Pure, compact, strictly pre-entry 5-dimension Signal Quality Intelligence evaluator.
 * - Reuses existing strategy/dossier telemetry with zero duplicate engines or lookahead.
 * - Evaluates independent dimensions without turning every factor into a hard filter.
 * - Scores are descriptive structural quality indices (0..100), NOT statistical win probabilities.
 */
export function evaluateSignalQuality(input: SignalQualityInput): SignalQualityAssessment {
  const notes: string[] = [];
  const rawStopDist = Math.abs(input.intendedEntry - input.stopLoss);
  const costUsd = Math.max(0, input.estimatedRoundTripCost);
  const plannedRiskUsd = Math.max(rawStopDist + costUsd, 1e-6);
  const costToRiskRatio = costUsd / plannedRiskUsd;

  // A. Directional Quality (HTF agreement, structure, impulse vs opposing pressure)
  let dirScore = 50;
  if (input.htfBias) {
    const bullMatch = input.direction === "LONG" && /BULL/i.test(input.htfBias);
    const bearMatch = input.direction === "SHORT" && /BEAR/i.test(input.htfBias);
    const oppMatch =
      (input.direction === "LONG" && /BEAR/i.test(input.htfBias)) ||
      (input.direction === "SHORT" && /BULL/i.test(input.htfBias));
    if (bullMatch || bearMatch) dirScore += 20;
    else if (oppMatch) dirScore -= 20;
  }
  if (input.htfTideAligned === true) dirScore += 12;
  else if (input.htfTideAligned === false) dirScore -= 12;
  if (input.emaSlopeAligned === true) dirScore += 8;
  else if (input.emaSlopeAligned === false) dirScore -= 8;
  if (input.marketBehaviour) {
    if (
      /TREND_EXPANSION|PULLBACK/.test(input.marketBehaviour) &&
      input.playbookId === "TREND_VALUE_PULLBACK"
    ) {
      dirScore += 10;
    } else if (
      /RANGE|BALANCED/.test(input.marketBehaviour) &&
      input.playbookId === "RANGE_SWEEP_REVERSION"
    ) {
      dirScore += 10;
    } else if (/UNSTABLE|VOLATILE_WHIP/.test(input.marketBehaviour)) {
      dirScore -= 15;
    }
  }
  const finalDirScore = clamp100(dirScore);
  const directionalTier = scoreToTier(finalDirScore);

  // B. Price Location (range location, opposing liquidity wall, target room, chasing extension)
  let locScore = 52;
  const dr = input.dealingRangePos;
  let locationTier: SignalQualityAssessment["locationTier"] = "MID_RANGE";
  if (dr !== undefined && dr !== null && Number.isFinite(dr)) {
    const favorableEdge =
      (input.direction === "LONG" && dr <= 0.35) ||
      (input.direction === "SHORT" && dr >= 0.65);
    const extendedChase =
      (input.direction === "LONG" && dr >= 0.85) ||
      (input.direction === "SHORT" && dr <= 0.15);
    if (favorableEdge) {
      locScore += 22;
      locationTier = input.direction === "LONG" ? "DISCOUNT_EDGE" : "PREMIUM_EDGE";
    } else if (extendedChase) {
      locScore -= 24;
      locationTier = "EXTENDED";
      notes.push("Entry near extended dealing-range extreme");
    } else {
      locationTier = "MID_RANGE";
    }
  }

  const wallR =
    input.opposingWallDistR !== undefined && input.opposingWallDistR !== null
      ? input.opposingWallDistR
      : null;
  let wallClearanceTier: SignalQualityAssessment["wallClearanceTier"] = "CLEAR";
  if (wallR !== null && Number.isFinite(wallR)) {
    if (wallR < 0.5) {
      locScore -= 24;
      wallClearanceTier = "TIGHT";
      notes.push(`Opposing wall tight (${wallR.toFixed(2)}R)`);
    } else if (wallR < 1.0) {
      locScore -= 8;
      wallClearanceTier = "MODERATE";
    } else {
      locScore += 14;
      wallClearanceTier = "CLEAR";
    }
  } else {
    locScore += 8;
  }

  if (input.distFromEma20Atr !== undefined && input.distFromEma20Atr !== null) {
    if (input.distFromEma20Atr > 1.5) {
      locScore -= 14;
      locationTier = "EXTENDED";
      notes.push("Stretched beyond 1.5x ATR from EMA20");
    } else if (input.distFromEma20Atr <= 0.65) {
      locScore += 8;
    }
  }
  const finalLocScore = clamp100(locScore);

  // C. Liquidity Quality (sweep/reclaim quality, structural significance, failed breakout)
  let liqScore = 50;
  const liqStr = `${input.liquidityState ?? ""} ${input.rejectionQuality ?? ""}`.toUpperCase();
  if (/TRAP_REJECTED|EXHAUSTION_TRAP|FAKEOUT_RISK|WEAK/.test(liqStr)) {
    liqScore -= 25;
  } else if (/VALID_SWEEP|CLEAN_RECLAIM|STRONG|ACCEPTED/.test(liqStr)) {
    liqScore += 24;
  }
  if (input.magnetSwept) {
    if (/PDH|PDL|WEEK|PWH|PWL|LONDON|ASIA/.test(input.magnetSwept.toUpperCase())) {
      liqScore += 12;
    } else if (/MINOR|MICRO/.test(input.magnetSwept.toUpperCase())) {
      liqScore -= 6;
    }
  }
  const finalLiqScore = clamp100(liqScore);
  const liquidityTier: SignalQualityAssessment["liquidityTier"] =
    finalLiqScore >= 67 ? "HIGH" : finalLiqScore >= 42 ? "STANDARD" : "LOW";

  // D. Entry Quality (stop efficiency, volatility ratio, opposing wick pressure)
  let entryScore = 52;
  const atr = input.atrRatio ?? null;
  if (atr !== null && Number.isFinite(atr)) {
    if (atr >= 0.8 && atr <= 1.6) entryScore += 16;
    else if (atr > 2.2) {
      entryScore -= 18;
      notes.push(`Elevated ATR regime (${atr.toFixed(2)}x)`);
    } else if (atr < 0.65) {
      entryScore -= 12;
      notes.push(`Compressed low-ATR regime (${atr.toFixed(2)}x)`);
    }
  }
  if (input.opposingWickRatio !== undefined && input.opposingWickRatio !== null) {
    if (input.opposingWickRatio > 0.45) entryScore -= 18;
    else if (input.opposingWickRatio <= 0.25) entryScore += 10;
  }
  if (input.netRR >= 1.35) entryScore += 12;
  else if (input.netRR < 1.0) entryScore -= 14;
  const finalEntryScore = clamp100(entryScore);

  // E. Execution Quality (single-counted cost-to-risk, net R:R, stop & target feasibility)
  let execScore = 60;
  const costToRiskBand: SignalQualityAssessment["costToRiskBand"] =
    costToRiskRatio < 0.07 ? "LOW" : costToRiskRatio <= 0.11 ? "MED" : "HIGH";
  if (costToRiskBand === "LOW") execScore += 22;
  else if (costToRiskBand === "MED") execScore += 4;
  else {
    execScore -= 28;
    notes.push(`High cost drag (${(costToRiskRatio * 100).toFixed(1)}% of risk)`);
  }
  if (input.stopFeasible === false) {
    execScore -= 30;
    notes.push("Stop distance infeasible relative to cost/ATR");
  }
  if (input.spreadSensitive === true) execScore -= 12;
  if (input.grossRR > 0 && input.netRR / input.grossRR < 0.72) {
    execScore -= 12;
    notes.push("Cost compression >28% between gross and net R:R");
  }
  const finalExecScore = clamp100(execScore);

  const grade = String(input.setupGrade ?? "").toUpperCase();
  const convictionBand: SignalQualityAssessment["convictionBand"] =
    grade === "A+" || grade === "A_PLUS" || (input.convictionScore ?? 0) >= 82
      ? "A_PLUS"
      : grade === "A" || (input.convictionScore ?? 0) >= 70
        ? "A"
        : "OTHER";

  const dimensions: SignalQualityDimension[] = [
    {
      key: "DIRECTIONAL_QUALITY",
      label: "Directional",
      tier: directionalTier,
      score: finalDirScore,
      summary: `${directionalTier} (${input.htfBias ?? "Neutral HTF"})`,
    },
    {
      key: "PRICE_LOCATION",
      label: "Location",
      tier: scoreToTier(finalLocScore),
      score: finalLocScore,
      summary: `${locationTier} • Wall ${wallR !== null ? `${wallR.toFixed(2)}R` : "Clear"}`,
    },
    {
      key: "LIQUIDITY_QUALITY",
      label: "Liquidity",
      tier: scoreToTier(finalLiqScore),
      score: finalLiqScore,
      summary: `${liquidityTier}${input.magnetSwept ? ` (${input.magnetSwept})` : ""}`,
    },
    {
      key: "ENTRY_QUALITY",
      label: "Entry",
      tier: scoreToTier(finalEntryScore),
      score: finalEntryScore,
      summary: `Net 1:${input.netRR.toFixed(2)}${atr !== null ? ` • ATR ${atr.toFixed(2)}x` : ""}`,
    },
    {
      key: "EXECUTION_QUALITY",
      label: "Execution",
      tier: scoreToTier(finalExecScore),
      score: finalExecScore,
      summary: `${costToRiskBand} cost (${(costToRiskRatio * 100).toFixed(1)}% of R)`,
    },
  ];

  const compositeIndex = clamp100(
    (finalDirScore + finalLocScore + finalLiqScore + finalEntryScore + finalExecScore) / 5
  );

  return {
    dimensions,
    directionalTier,
    locationTier,
    liquidityTier,
    wallClearanceTier,
    costToRiskBand,
    convictionBand,
    costToRiskRatio: Number(costToRiskRatio.toFixed(4)),
    opposingWallR: wallR,
    compositeIndex,
    notes,
  };
}

/**
 * Convenience mapper from a persisted TradeDossier to SignalQualityAssessment.
 */
export function evaluateDossierSignalQuality(d: TradeDossier): SignalQualityAssessment {
  return evaluateSignalQuality({
    playbookId: d.playbookId ?? d.setupArchetype ?? "TREND_VALUE_PULLBACK",
    direction: d.direction,
    setupGrade: d.setupGrade ?? null,
    convictionScore: d.convictionScore ?? null,
    intendedEntry: d.intendedEntry,
    stopLoss: d.stopLoss,
    takeProfit: d.takeProfit,
    estimatedRoundTripCost: d.estimatedRoundTripCost,
    grossRR: d.grossRR,
    netRR: d.netRR,
    atrRatio: d.atrRatio,
    opposingWallDistR:
      d.opposingWallDistR !== undefined
        ? d.opposingWallDistR
        : (d.softMagnetWallR ?? null),
    dealingRangePos: d.psychologyContext?.dealingRangePos ?? d.dealingRangePos ?? null,
    htfBias: d.htfBias ?? null,
    liquidityState: d.phase3Decision?.liquidityState ?? null,
    rejectionQuality: d.phase3Decision?.rejectionQuality ?? null,
    magnetSwept: d.magnetSwept,
    marketBehaviour: d.phase3Decision?.marketBehaviour ?? null,
  });
}
