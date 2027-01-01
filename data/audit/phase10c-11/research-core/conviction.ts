import type {
  AutoApprovePolicy,
  DeskMentalState,
  DeskRecommendation,
  Direction,
  ExecutionRegime,
  MarketBias,
  PlaybookId,
  SessionTag,
  SetupArchetype,
  SetupGrade,
} from "./types";

export interface ConvictionInput {
  direction: Direction;
  bias: MarketBias;
  session: SessionTag;
  bodyRatio: number;
  netRR: number;
  atrRatio: number | null;
  isExternalSweep: boolean;
  entryType?: "MARKET" | "LIMIT";
  /** Optional v3/v4/v5 multi-timeframe alignment & psychology fields */
  isMtfAligned1h15m?: boolean;
  dealingRangePos?: number;
  ema20DistAtr?: number;
  adrUsedPct?: number;
  setupArchetype?: SetupArchetype;
  mentalState?: DeskMentalState;
  playbookId?: PlaybookId;
  executionRegime?: ExecutionRegime;
  convictionPenalty?: number;
  softMagnetWarning?: string;
  fairValueSigma?: number;
  rsiDivergenceBonus?: boolean;
  autoApprovePolicy?: AutoApprovePolicy;
  /** Phase 1 opt-in: allow otherwise A+ setups with ATR ratio in (1.65, 2.2] without Cap B demotion (sized at 0.75x risk) */
  allowHighAtrExpansion?: boolean;
}

export interface ConvictionResult {
  convictionScore: number;
  setupGrade: SetupGrade;
  deskRecommendation: DeskRecommendation;
  gradeReasons: string[];
}

/**
 * Pure Layer 3.5 Institutional 6-Pillar 100-Point Conviction & Auto-Approval Classifier.
 * Zero Node, Next.js, React, SQLite, fetch, or environment dependencies.
 *
 * 100-Point 6-Pillar Rubric:
 * 1. MTF Trend & Bias Confluence (30): +30 1H+15m+HTF aligned, +20 HTF aligned only, +8 external counter-HTF, +0 neutral
 * 2. Value Zone & Dealing Range Position (20): +20 pullback value / limit / optimal EMA zone, +12 acceptable, +4 offside
 * 3. Retail Trap / Liquidity Inducement (15): +15 sweep reclaim / external sweep, +11 FVG continuation, +6 fallback
 * 4. Confirmation Candle & Entry Efficiency (15): up to +10 candle body quality + +5 clean value/limit entry
 * 5. Target Realism & Clear Path (10): +10 (<= 1.85R), +8 (<= 2.25R), +5 (<= 2.55R), +2 (<= 3.0R), +0 (> 3.0R)
 * 6. Trader Psychology & Regime Calmness (10): +4 CALM mental state, +3 killzone / +1 active session, +3 healthy ATR & ADR
 *
 * Safety Caps:
 * - NEUTRAL_RANGE is hard-capped at Grade C (score <= 49) -> AUTO_VETO.
 * - Counter-HTF, target > 2.55R, elevated ATR > 1.65x, or non-CALM mentalState -> capped at Grade B -> HUMAN_REVIEW.
 */
export function scoreTradeConviction(input: ConvictionInput): ConvictionResult {
  const {
    direction,
    bias,
    session,
    bodyRatio,
    netRR,
    atrRatio,
    isExternalSweep,
    entryType = "MARKET",
    isMtfAligned1h15m,
    dealingRangePos,
    ema20DistAtr,
    adrUsedPct,
    setupArchetype,
    mentalState = "CALM",
    playbookId,
    executionRegime,
    convictionPenalty = 0,
    softMagnetWarning,
    fairValueSigma,
    rsiDivergenceBonus = false,
    autoApprovePolicy = "AUTO_A_PLUS_A",
    allowHighAtrExpansion = false,
  } = input;

  const isCleanRangePlaybook =
    playbookId === "RANGE_SWEEP_REVERSION" || playbookId === "M1_RANGE_SWEEP_RECLAIM";
  const isMicro1mPlaybook =
    playbookId === "M1_TREND_MICRO_PULLBACK" || playbookId === "M1_RANGE_SWEEP_RECLAIM";
  const alignedWithHtf =
    (direction === "LONG" && bias === "BULLISH_DRAW") ||
    (direction === "SHORT" && bias === "BEARISH_DRAW");
  const isNeutral = bias === "NEUTRAL_RANGE";
  const counterHtf = !isNeutral && !alignedWithHtf;
  const inKillzone = session === "LONDON_OPEN" || session === "NY_OPEN_OVERLAP";
  const isActiveSession =
    inKillzone || session === "ASIAN" || session === "LONDON_MID" || session === "NY_LATE";
  const atrVal = atrRatio ?? 1.0;

  let score = 0;
  const reasons: string[] = [];

  // Pillar 1: MTF Trend & Bias Confluence (0..30)
  if (isCleanRangePlaybook) {
    const pts = executionRegime === "CLEAN_RANGE" ? 26 : 18;
    score += pts;
    reasons.push(`+${pts} Clean Range reversion (${executionRegime ?? "CLEAN_RANGE"})`);
  } else if (alignedWithHtf && (isMtfAligned1h15m === true || isMtfAligned1h15m === undefined)) {
    score += 30;
    reasons.push(`+30 MTF aligned (${bias})`);
  } else if (alignedWithHtf) {
    score += 20;
    reasons.push(`+20 HTF aligned (${bias})`);
  } else if (counterHtf && isExternalSweep) {
    score += 8;
    reasons.push(`+8 Counter-HTF external sweep (${bias})`);
  } else {
    reasons.push(
      isNeutral ? "+0 Neutral HTF range (veto gate)" : `+0 Counter-HTF (${bias})`
    );
  }

  // Pillar 2: Value Zone & Dealing Range Position (0..20) — Split by Playbook!
  let midRangePenalty = 0;
  if (isCleanRangePlaybook) {
    const dr = dealingRangePos ?? 0.5;
    const sigma = fairValueSigma;
    const sigmaLabel = sigma !== undefined ? `, FV ${sigma >= 0 ? "+" : ""}${sigma.toFixed(2)}σ` : "";
    const outerExtreme =
      direction === "LONG"
        ? dr <= 0.25 || (sigma !== undefined && sigma <= -1.5)
        : dr >= 0.75 || (sigma !== undefined && sigma >= 1.5);
    const moderateBoundary =
      direction === "LONG"
        ? dr <= 0.35 || (sigma !== undefined && sigma <= -1.0)
        : dr >= 0.65 || (sigma !== undefined && sigma >= 1.0);
    const midRangeTrap =
      dr >= 0.35 && dr <= 0.65 && (sigma === undefined || Math.abs(sigma) < 0.8);

    if (outerExtreme) {
      score += 20;
      reasons.push(`+20 Outer range extreme (DR ${(dr * 100).toFixed(0)}%${sigmaLabel})`);
    } else if (moderateBoundary) {
      score += 12;
      reasons.push(`+12 Range boundary value (DR ${(dr * 100).toFixed(0)}%${sigmaLabel})`);
    } else if (midRangeTrap) {
      midRangePenalty = -10;
      reasons.push(`-10 Mid-range reversion trap (DR ${(dr * 100).toFixed(0)}%${sigmaLabel})`);
    } else {
      score += 4;
      reasons.push(`+4 Sub-optimal range zone (DR ${(dr * 100).toFixed(0)}%${sigmaLabel})`);
    }
  } else if (ema20DistAtr !== undefined || dealingRangePos !== undefined) {
    const dist = ema20DistAtr ?? 0.5;
    const dr = dealingRangePos ?? 0.5;
    const goodDr = direction === "LONG" ? dr <= 0.7 : dr >= 0.3;
    const inSweetSpot = dist >= -0.35 && dist <= 1.05 && goodDr;
    const acceptableZone = dist >= -0.65 && dist <= 1.45;
    if (inSweetSpot) {
      score += 20;
      reasons.push(`+20 Optimal value zone (EMA ${dist.toFixed(2)} ATR, DR ${(dr * 100).toFixed(0)}%)`);
    } else if (acceptableZone) {
      score += 12;
      reasons.push(`+12 Acceptable value zone (EMA ${dist.toFixed(2)} ATR)`);
    } else {
      score += 4;
      reasons.push(`+4 Extended zone (EMA ${dist.toFixed(2)} ATR)`);
    }
  } else if (entryType === "LIMIT") {
    score += 20;
    reasons.push("+20 Limit value-zone pullback");
  } else {
    score += 12;
    reasons.push("+12 Market displacement zone");
  }

  // Pillar 3: Retail Trap / Liquidity Inducement (0..15)
  if (
    setupArchetype === "VALUE_SWEEP_RECLAIM" ||
    playbookId === "TREND_VALUE_PULLBACK" ||
    playbookId === "RANGE_SWEEP_REVERSION" ||
    playbookId === "M1_TREND_MICRO_PULLBACK" ||
    playbookId === "M1_RANGE_SWEEP_RECLAIM" ||
    isExternalSweep
  ) {
    score += 15;
    reasons.push(
      playbookId === "M1_RANGE_SWEEP_RECLAIM"
        ? "+15 1m Range sweep & displacement reclaim"
        : playbookId === "M1_TREND_MICRO_PULLBACK"
          ? "+15 1m Trend micro-sweep & POI reclaim"
          : playbookId === "RANGE_SWEEP_REVERSION"
            ? "+15 Range liquidity sweep & reclaim"
            : playbookId === "TREND_VALUE_PULLBACK"
              ? "+15 Trend value pullback & inducement"
              : setupArchetype === "VALUE_SWEEP_RECLAIM"
                ? "+15 Value sweep & reclaim trap"
                : "+15 External liquidity sweep"
    );
  } else if (
    setupArchetype === "FVG_TREND_CONTINUATION" ||
    playbookId === "SESSION_BOS_CONTINUATION"
  ) {
    score += playbookId === "SESSION_BOS_CONTINUATION" ? 13 : 11;
    reasons.push(
      playbookId === "SESSION_BOS_CONTINUATION"
        ? "+13 Session BOS consolidation breakout"
        : "+11 FVG continuation retest"
    );
  } else {
    score += 6;
    reasons.push("+6 Standard structure trigger");
  }

  // Pillar 4: Confirmation Candle & Entry Efficiency (0..15)
  const bodyPct = (bodyRatio * 100).toFixed(0);
  let candlePts = 0;
  if (bodyRatio >= 0.7) candlePts += 10;
  else if (bodyRatio >= 0.6) candlePts += 8;
  else if (bodyRatio >= 0.55) candlePts += 5;
  else if (playbookId && bodyRatio >= 0.4) candlePts += 5;

  const cleanEntry =
    entryType === "LIMIT" || (ema20DistAtr !== undefined && ema20DistAtr <= 1.25);
  candlePts += cleanEntry ? 5 : 2;
  score += candlePts;
  reasons.push(`+${candlePts} Candle ${bodyPct}% (${entryType})`);

  // Pillar 5: Target Realism & Clear Path (0..10)
  if (netRR <= 1.85) {
    score += 10;
    reasons.push(`+10 High-prob target 1:${netRR.toFixed(2)}`);
  } else if (netRR <= 2.25) {
    score += 8;
    reasons.push(`+8 Realistic target 1:${netRR.toFixed(2)}`);
  } else if (netRR <= 2.55) {
    score += 5;
    reasons.push(`+5 Moderate target 1:${netRR.toFixed(2)}`);
  } else if (netRR <= 3.0) {
    score += 2;
    reasons.push(`+2 Stretched target 1:${netRR.toFixed(2)}`);
  } else {
    reasons.push(`+0 Over-stretched target 1:${netRR.toFixed(2)}`);
  }

  // Pillar 6: Trader Psychology & Regime Calmness (0..10)
  let psychRegimePts = 0;
  if (mentalState === "CALM") psychRegimePts += 4;
  if (inKillzone) psychRegimePts += 3;
  else if (isActiveSession) psychRegimePts += 1;

  const adrHealthy = adrUsedPct === undefined || adrUsedPct <= 0.65;
  if (atrVal >= 0.82 && atrVal <= 1.65 && adrHealthy) psychRegimePts += 3;
  else if (atrVal >= 0.7 && atrVal <= 1.9) psychRegimePts += 1;

  score += psychRegimePts;
  reasons.push(
    `+${psychRegimePts} Psych=${mentalState} • ${session} • ATR ${atrVal.toFixed(2)}x`
  );

  if (midRangePenalty !== 0) {
    score += midRangePenalty;
  }

  if (rsiDivergenceBonus && (isCleanRangePlaybook || isMicro1mPlaybook)) {
    score += 6;
    reasons.push("+6 Causal RSI(14) divergence confluence");
  }

  if (convictionPenalty !== 0) {
    score += convictionPenalty;
    reasons.push(
      softMagnetWarning
        ? `${convictionPenalty} Soft magnet warning: ${softMagnetWarning}`
        : `${convictionPenalty} Setup quality penalty`
    );
  }

  // Hard cap for NEUTRAL_RANGE chop (except v4/v5 CLEAN_RANGE reversion playbooks)
  if (isNeutral && !isCleanRangePlaybook) {
    const capped = Math.min(score, 49);
    reasons.push("Hard cap: NEUTRAL_RANGE -> Grade C (Auto-Veto)");
    return {
      convictionScore: capped,
      setupGrade: "C",
      deskRecommendation: "AUTO_VETO",
      gradeReasons: reasons,
    };
  }

  const finalScore = Math.max(0, Math.min(100, Math.round(score)));
  const maxSafetyNetRR = isMicro1mPlaybook ? 3.25 : 2.55;
  const highAtrOnlyCap =
    atrVal > 1.65 &&
    !(!isCleanRangePlaybook && counterHtf) &&
    netRR <= maxSafetyNetRR &&
    mentalState === "CALM";
  const safetyCapB =
    (!isCleanRangePlaybook && counterHtf) ||
    netRR > maxSafetyNetRR ||
    atrVal > 1.65 ||
    mentalState !== "CALM";

  if (safetyCapB) {
    if (finalScore < 45) {
      return {
        convictionScore: finalScore,
        setupGrade: "C",
        deskRecommendation: "AUTO_VETO",
        gradeReasons: reasons,
      };
    }
    const admitHighAtrExpansion =
      allowHighAtrExpansion &&
      highAtrOnlyCap &&
      atrVal <= 2.2 &&
      finalScore >= 80;
    const admitHighAtrAPlus =
      admitHighAtrExpansion ||
      (autoApprovePolicy === "AUTO_A_PLUS_PLUS_HIGH_ATR" &&
        highAtrOnlyCap &&
        finalScore >= 80);
    const capReason =
      mentalState !== "CALM"
        ? `Cap B: Mental state ${mentalState} requires human review`
        : counterHtf
          ? "Cap B: Counter-HTF requires human review"
          : netRR > maxSafetyNetRR
            ? `Cap B: Target > ${maxSafetyNetRR.toFixed(2)}R requires human review`
            : admitHighAtrExpansion
              ? `High-ATR expansion (${atrVal.toFixed(2)}x <= 2.20x) A+ admitted at 0.75x risk`
              : admitHighAtrAPlus
                ? "High-ATR >1.65x A+ rescued at half risk (AUTO_A_PLUS_PLUS_HIGH_ATR)"
                : "Cap B: Elevated ATR > 1.65x requires human review";
    reasons.push(capReason);
    return {
      convictionScore: finalScore,
      setupGrade: admitHighAtrAPlus ? "A+" : "B",
      deskRecommendation: admitHighAtrAPlus ? "AUTO_APPROVE" : "HUMAN_REVIEW",
      gradeReasons: reasons,
    };
  }

  if (finalScore >= 80) {
    return {
      convictionScore: finalScore,
      setupGrade: "A+",
      deskRecommendation:
        autoApprovePolicy === "MANUAL_ONLY" ? "HUMAN_REVIEW" : "AUTO_APPROVE",
      gradeReasons: reasons,
    };
  }
  if (finalScore >= 65) {
    return {
      convictionScore: finalScore,
      setupGrade: "A",
      deskRecommendation:
        autoApprovePolicy === "AUTO_A_PLUS_A" ? "AUTO_APPROVE" : "HUMAN_REVIEW",
      gradeReasons: reasons,
    };
  }
  if (finalScore >= 45) {
    return {
      convictionScore: finalScore,
      setupGrade: "B",
      deskRecommendation: "HUMAN_REVIEW",
      gradeReasons: reasons,
    };
  }
  return {
    convictionScore: finalScore,
    setupGrade: "C",
    deskRecommendation: "AUTO_VETO",
    gradeReasons: reasons,
  };
}
