import { scoreTradeConviction } from "./conviction";
import {
  estimateRoundTripCost,
  findConfirmedPivots,
  getCandleGeometry,
  getLatestAtr,
  getLatestEma,
  roundToTick,
} from "./indicators";
import { isBarQualityAcceptable } from "./ring-buffer";
import {
  MODE_PROFILES,
  TF_MS,
  type Candle,
  type CandidateAuditRecord,
  type CostModel,
  type Direction,
  type Instrument,
  type MagnetLevel,
  type MarketBias,
  type ModeProfile,
  type RegimeStatus,
  type SessionTag,
  type SetupGrade,
  type StrategyExperimentConfig,
  type TradeDossier,
  type TradingMode,
} from "./types";

export interface SetupGradeInput {
  direction: Direction;
  bias: MarketBias;
  session: SessionTag;
  bodyRatio: number;
  netRR: number;
  atrRatio: number | null;
  isExternalSweep: boolean;
  entryType?: "MARKET" | "LIMIT";
}

/**
 * Deterministic conviction grading delegating directly to pure Layer 3.5 `scoreTradeConviction`.
 */
export function computeSetupGrade(input: SetupGradeInput): {
  setupGrade: SetupGrade;
  convictionScore: number;
  deskRecommendation: "AUTO_APPROVE" | "HUMAN_REVIEW" | "AUTO_VETO";
  gradeReasons: string[];
} {
  return scoreTradeConviction(input);
}

/**
 * Resolves effective minimum Net R:R for fill-time revalidation across backtest & physics simulators.
 * Preserves Phase 2-5 exact defaults whenever scalpModel is omitted or EXTERNAL_SWEEP_V1.
 */
export function resolveEffectiveMinNetRR(
  mode: TradingMode,
  overrides?: StrategyExperimentConfig
): number {
  if (overrides?.minNetRROverride !== undefined) {
    return overrides.minNetRROverride;
  }
  if (
    overrides?.scalpModel === "V4_MULTI_PLAYBOOK_5M" ||
    overrides?.scalpModel === "V4_2_PRO_DESK" ||
    overrides?.scalpModel === "V4_1_MULTI_PLAYBOOK_5M" ||
    overrides?.scalpModel === "V4_5_PHASE1_ACCURACY" ||
    overrides?.scalpModel === "V4_5_PHASE1_A_PLUS_ONLY" ||
    overrides?.scalpModel === "V4_5_COMPOUNDER" ||
    overrides?.scalpModel === "V4_5_ALL_WEATHER" ||
    overrides?.scalpModel === "V5_MARKET_INTELLIGENCE" ||
    overrides?.scalpModel === "C1_SELECTIVE_LIQUIDITY" ||
    overrides?.scalpModel === "V6_ACCURACY_FIRST"
  ) {
    return 0.95;
  }
  if (overrides?.scalpModel === "V5_MICRO_SCALP_1M") {
    return 1.35;
  }
  if (overrides?.scalpModel === "V4_MULTI_PLAYBOOK_15M") {
    return 1.05;
  }
  if (overrides?.scalpModel === "BREAKOUT_RETEST_CONTINUATION") {
    return 1.05;
  }
  if (overrides?.scalpModel === "BTC_STRUCTURE_MOMENTUM") {
    return 1.15;
  }
  if (mode === "SCALP") {
    if (overrides?.scalpModel === "REVERSAL_TIGHT_15R") {
      return 1.4;
    }
    if (
      overrides?.scalpModel === "TREND_PULLBACK_FVG" ||
      overrides?.scalpModel === "HYBRID_DUAL_SCALP"
    ) {
      return 1.2;
    }
    if (
      overrides?.scalpModel === "HIGH_WR_15M_PULLBACK" ||
      overrides?.scalpModel === "HIGH_WR_15M_DUAL"
    ) {
      return Math.min(1.1, Math.max(1.0, (overrides.targetNetRR ?? 1.5) - 0.1));
    }
  }
  return MODE_PROFILES[mode].minNetRR;
}

/**
 * Resolves effective external-sweep overrides when Scalp v2 tight reversal or HIGH_WR_15M_DUAL is active.
 * Returns raw `overrides` untouched for EXTERNAL_SWEEP_V1 or SWING mode (zero default drift).
 */
export function resolveReversalOverrides(
  mode: TradingMode,
  overrides?: StrategyExperimentConfig
): StrategyExperimentConfig | undefined {
  if (mode !== "SCALP") return overrides;
  const scalpModel = overrides?.scalpModel ?? "EXTERNAL_SWEEP_V1";
  if (
    scalpModel !== "REVERSAL_TIGHT_15R" &&
    scalpModel !== "HYBRID_DUAL_SCALP" &&
    scalpModel !== "HIGH_WR_15M_DUAL"
  ) {
    return overrides;
  }
  const merged: StrategyExperimentConfig =
    scalpModel === "HIGH_WR_15M_DUAL"
      ? {
          blockNeutralRange: true,
          requireHtfAligned: true,
          allowTwoBarShift: true,
          tightShiftAnchor: true,
          minBarCompleteness: 0.8,
          minNetRROverride: 1.25,
          maxTargetRROverride: 1.65,
          farTargetCapR: 1.5,
        }
      : {
          blockNeutralRange: true,
          requireHtfAlignedUtcHours: [13, 14],
          allowTwoBarShift: true,
          tightShiftAnchor: true,
          minBarCompleteness: 0.8,
          minNetRROverride: 1.4,
          maxTargetRROverride: 2.0,
          farTargetCapR: 1.8,
        };
  if (overrides) {
    for (const [key, value] of Object.entries(overrides) as [
      keyof StrategyExperimentConfig,
      StrategyExperimentConfig[keyof StrategyExperimentConfig],
    ][]) {
      if (value !== undefined) {
        (merged as Record<string, unknown>)[key] = value;
      }
    }
  }
  return merged;
}

export type TrendPullbackEvalResult =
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
 * Pure causal Scalp v2 Model 2: HTF-Aligned Trend Pullback / 5m FVG + Internal Sweep Continuation.
 * Strictly zero lookahead, no Node/Next/React/DB dependencies.
 */
export function evaluateTrendPullbackFvg(params: {
  instrument: Instrument;
  profile: ModeProfile;
  setupCandles: readonly Candle[];
  triggerCandles: readonly Candle[];
  activeMagnets: readonly MagnetLevel[];
  bias: MarketBias;
  regime: RegimeStatus;
  costs: CostModel;
  liveSpread?: number;
  lastSignalTime: number | null;
  strategyOverrides?: StrategyExperimentConfig;
}): TrendPullbackEvalResult {
  const {
    instrument,
    profile,
    setupCandles,
    triggerCandles,
    activeMagnets,
    bias,
    regime,
    costs,
    liveSpread,
    lastSignalTime,
    strategyOverrides,
  } = params;

  if (profile.mode !== "SCALP" || !regime.allowed) {
    return { status: "NONE" };
  }
  if (bias === "NEUTRAL_RANGE") {
    return { status: "NONE" };
  }
  if (setupCandles.length < 20 || triggerCandles.length < 20) {
    return { status: "NONE" };
  }

  const n = triggerCandles.length;
  const bar = triggerCandles[n - 1];
  const prevBar = triggerCandles[n - 2];
  const lastSetup = setupCandles[setupCandles.length - 1];
  if (!bar || !prevBar || !lastSetup) {
    return { status: "NONE" };
  }

  // Cooldown: >= 3x 5m bars (15m) between signals
  if (lastSignalTime !== null && bar.time - lastSignalTime < 3 * TF_MS["5m"]) {
    return { status: "NONE" };
  }

  const minCompleteness = strategyOverrides?.minBarCompleteness ?? 0.8;
  if (
    !isBarQualityAcceptable(bar, minCompleteness) ||
    !isBarQualityAcceptable(prevBar, minCompleteness) ||
    !isBarQualityAcceptable(lastSetup, minCompleteness)
  ) {
    return { status: "NONE" };
  }

  const triggerAtr = getLatestAtr(triggerCandles, 14);
  const setupAtr = getLatestAtr(setupCandles, 14);
  const ema20 = getLatestEma(setupCandles, 20);
  if (!triggerAtr || triggerAtr <= 0 || !setupAtr || setupAtr <= 0 || ema20 === null) {
    return { status: "NONE" };
  }

  const direction: Direction = bias === "BULLISH_DRAW" ? "LONG" : "SHORT";

  // 15m EMA(20) trend alignment
  if (direction === "LONG" && lastSetup.close <= ema20) {
    return { status: "NONE" };
  }
  if (direction === "SHORT" && lastSetup.close >= ema20) {
    return { status: "NONE" };
  }

  // Confirmation bar check: strong continuation body closing past prior 5m bar high/low
  const geom = getCandleGeometry(bar);
  if (geom.bodyRatio < 0.6 || geom.body < 0.6 * triggerAtr) {
    return { status: "NONE" };
  }
  if (direction === "LONG" && (!geom.isBullish || bar.close <= prevBar.high)) {
    return { status: "NONE" };
  }
  if (direction === "SHORT" && (!geom.isBearish || bar.close >= prevBar.low)) {
    return { status: "NONE" };
  }

  // Pullback window: recent 2-3 bars [n-4 .. n-2]
  const pbStart = Math.max(0, n - 4);
  let hasPullbackAction = false;
  for (let i = pbStart; i <= n - 2; i++) {
    const c = triggerCandles[i];
    if (direction === "LONG") {
      if (c.close < c.open || (i > 0 && c.low < triggerCandles[i - 1].low)) {
        hasPullbackAction = true;
      }
    } else {
      if (c.close > c.open || (i > 0 && c.high > triggerCandles[i - 1].high)) {
        hasPullbackAction = true;
      }
    }
  }
  if (!hasPullbackAction) {
    return { status: "NONE" };
  }

  // Pullback extreme covers the entire pullback window [pbStart .. n - 1] so stop sits outside the true low/high
  let pullbackExtreme =
    direction === "LONG" ? triggerCandles[pbStart].low : triggerCandles[pbStart].high;
  for (let i = pbStart + 1; i < n; i++) {
    pullbackExtreme =
      direction === "LONG"
        ? Math.min(pullbackExtreme, triggerCandles[i].low)
        : Math.max(pullbackExtreme, triggerCandles[i].high);
  }

  // Protected 15m swing guard: pullback extreme must respect latest confirmed 15m swing
  const setupWindow = setupCandles.slice(-24);
  const setupPivots = findConfirmedPivots(setupWindow);
  const sameSideType = direction === "LONG" ? "LOW" : "HIGH";
  let latestProtectedSwing: number | null = null;
  for (let i = setupPivots.length - 1; i >= 0; i--) {
    if (setupPivots[i].type === sameSideType) {
      latestProtectedSwing = setupPivots[i].price;
      break;
    }
  }
  if (latestProtectedSwing !== null) {
    if (direction === "LONG" && pullbackExtreme <= latestProtectedSwing) {
      return { status: "NONE" };
    }
    if (direction === "SHORT" && pullbackExtreme >= latestProtectedSwing) {
      return { status: "NONE" };
    }
  }

  // Detect Condition A (Unmitigated 5m FVG) OR Condition B (Internal 5m swing sweep)
  let patternTag: string | null = null;
  let patternAnchorPrice = bar.close;

  // Condition A: Unmitigated 5m FVG created cleanly before pullback window
  const fvgSearchStart = Math.max(2, n - 14);
  for (let k = n - 3; k >= fvgSearchStart; k--) {
    const c0 = triggerCandles[k - 2];
    const c1 = triggerCandles[k - 1];
    const c2 = triggerCandles[k];
    if (
      !isBarQualityAcceptable(c0, minCompleteness) ||
      !isBarQualityAcceptable(c1, minCompleteness) ||
      !isBarQualityAcceptable(c2, minCompleteness)
    ) {
      continue;
    }

    if (direction === "LONG") {
      const fvgLow = c0.high;
      const fvgHigh = c2.low;
      if (fvgHigh - fvgLow < 0.05 * triggerAtr) continue;

      let invalidatedEarlier = false;
      for (let m = k + 1; m <= n - 2; m++) {
        if (triggerCandles[m].close < fvgLow) {
          invalidatedEarlier = true;
          break;
        }
      }
      if (invalidatedEarlier) continue;

      let touchedZone = false;
      for (let m = Math.max(k + 1, pbStart); m <= n - 2; m++) {
        if (triggerCandles[m].low <= fvgHigh) {
          touchedZone = true;
          break;
        }
      }
      if (touchedZone && pullbackExtreme >= fvgLow - 0.35 * triggerAtr && bar.close > fvgLow) {
        patternTag = "5M_FVG_PULLBACK";
        patternAnchorPrice = roundToTick((fvgLow + fvgHigh) / 2, costs.tickSize);
        break;
      }
    } else {
      const fvgHigh = c0.low;
      const fvgLow = c2.high;
      if (fvgHigh - fvgLow < 0.05 * triggerAtr) continue;

      let invalidatedEarlier = false;
      for (let m = k + 1; m <= n - 2; m++) {
        if (triggerCandles[m].close > fvgHigh) {
          invalidatedEarlier = true;
          break;
        }
      }
      if (invalidatedEarlier) continue;

      let touchedZone = false;
      for (let m = Math.max(k + 1, pbStart); m <= n - 2; m++) {
        if (triggerCandles[m].high >= fvgLow) {
          touchedZone = true;
          break;
        }
      }
      if (touchedZone && pullbackExtreme <= fvgHigh + 0.35 * triggerAtr && bar.close < fvgHigh) {
        patternTag = "5M_FVG_PULLBACK";
        patternAnchorPrice = roundToTick((fvgLow + fvgHigh) / 2, costs.tickSize);
        break;
      }
    }
  }

  // Condition B: Internal 5m swing sweep in pullback window
  if (!patternTag) {
    const swStart = Math.max(1, n - 18);
    for (let k = n - 5; k >= swStart; k--) {
      const cPrev = triggerCandles[k - 1];
      const cMid = triggerCandles[k];
      const cNext = triggerCandles[k + 1];
      if (!isBarQualityAcceptable(cMid, minCompleteness)) continue;

      if (direction === "LONG") {
        const isInternalLow = cMid.low <= cPrev.low && cMid.low < cNext.low;
        if (!isInternalLow) continue;

        let brokenEarlier = false;
        for (let m = k + 1; m < Math.max(k + 1, n - 4); m++) {
          if (triggerCandles[m].low <= cMid.low) {
            brokenEarlier = true;
            break;
          }
        }
        if (brokenEarlier) continue;

        let sweptInPullback = false;
        for (let m = Math.max(k + 2, n - 4); m <= n - 2; m++) {
          if (triggerCandles[m].low < cMid.low - 0.02 * triggerAtr) {
            sweptInPullback = true;
            break;
          }
        }
        if (sweptInPullback && bar.close > cMid.low) {
          patternTag = "5M_INTERNAL_SWEEP";
          patternAnchorPrice = roundToTick(cMid.low, costs.tickSize);
          break;
        }
      } else {
        const isInternalHigh = cMid.high >= cPrev.high && cMid.high > cNext.high;
        if (!isInternalHigh) continue;

        let brokenEarlier = false;
        for (let m = k + 1; m < Math.max(k + 1, n - 4); m++) {
          if (triggerCandles[m].high >= cMid.high) {
            brokenEarlier = true;
            break;
          }
        }
        if (brokenEarlier) continue;

        let sweptInPullback = false;
        for (let m = Math.max(k + 2, n - 4); m <= n - 2; m++) {
          if (triggerCandles[m].high > cMid.high + 0.02 * triggerAtr) {
            sweptInPullback = true;
            break;
          }
        }
        if (sweptInPullback && bar.close < cMid.high) {
          patternTag = "5M_INTERNAL_SWEEP";
          patternAnchorPrice = roundToTick(cMid.high, costs.tickSize);
          break;
        }
      }
    }
  }

  if (!patternTag) {
    return { status: "NONE" };
  }

  // Stop Loss: pullback extreme +/- 0.15 * triggerAtr
  const rawStop =
    direction === "LONG"
      ? pullbackExtreme - 0.15 * triggerAtr
      : pullbackExtreme + 0.15 * triggerAtr;
  const stopLoss = roundToTick(rawStop, costs.tickSize);

  const entryModel = strategyOverrides?.entryModel ?? "MARKET_NEXT_OPEN";
  const marketEntry = roundToTick(bar.close, costs.tickSize);
  const midpointEntry = roundToTick((bar.open + bar.close) / 2, costs.tickSize);

  let entry = marketEntry;
  let entryType: "MARKET" | "LIMIT" = "MARKET";

  if (entryModel === "LIMIT_BODY_MIDPOINT") {
    const strictlyBetween =
      direction === "LONG"
        ? stopLoss < midpointEntry && midpointEntry < bar.close
        : bar.close < midpointEntry && midpointEntry < stopLoss;
    if (strictlyBetween) {
      entry = midpointEntry;
      entryType = "LIMIT";
    }
  }

  const { spread, roundTripCost: effectiveRoundTripCost } = estimateRoundTripCost(
    instrument,
    entry,
    costs,
    liveSpread,
    entryType
  );

  const grossRisk = direction === "LONG" ? entry - stopLoss : stopLoss - entry;
  const minStopDist = Math.max(0.35 * triggerAtr, 3 * effectiveRoundTripCost);
  const maxStopDist = 2.2 * setupAtr;

  const candidateId = `TPB_${instrument}_${profile.mode}_${direction}_${bar.time}`;
  const mkCandidate = (
    status: CandidateAuditRecord["status"],
    reasonDetail: string,
    bestNetRR?: number,
    opposingMagnetCount?: number,
    dossierId?: string
  ): CandidateAuditRecord => ({
    id: candidateId,
    instrument,
    mode: profile.mode,
    direction,
    armedAt: prevBar.time,
    resolvedAt: bar.time,
    magnetKind: patternTag!,
    magnetPrice: patternAnchorPrice,
    sweepExtreme: pullbackExtreme,
    shiftLevel: roundToTick(direction === "LONG" ? prevBar.high : prevBar.low, costs.tickSize),
    session: regime.session,
    htfBias: bias,
    atrRatio: regime.atrRatio !== null ? Number(regime.atrRatio.toFixed(2)) : null,
    slotsElapsed: 1,
    status,
    reasonDetail,
    metrics: {
      triggerClose: bar.close,
      bodyRatio: Number(geom.bodyRatio.toFixed(3)),
      grossRisk: Number(grossRisk.toFixed(4)),
      minStopDist: Number(minStopDist.toFixed(4)),
      maxStopDist: Number(maxStopDist.toFixed(4)),
      roundTripCost: Number(effectiveRoundTripCost.toFixed(4)),
      bestNetRR,
      opposingMagnetCount,
    },
    dossierId,
  });

  if (grossRisk < minStopDist) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "REJECTED_STOP_TOO_TIGHT",
        `Trend pullback stop ${grossRisk.toFixed(2)} < min ${minStopDist.toFixed(2)} (0.35x trigger ATR or 3x cost)`
      ),
    };
  }
  if (grossRisk > maxStopDist) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "REJECTED_STOP_TOO_WIDE",
        `Trend pullback stop ${grossRisk.toFixed(2)} > max ${maxStopDist.toFixed(2)} (2.2x setup ATR)`
      ),
    };
  }

  // Opposing active liquidity magnets check: skip if nearest magnet blocks path < 1.2R
  const opposingMagnets = activeMagnets
    .filter((m) => !m.mitigated && (direction === "LONG" ? m.price > entry : m.price < entry))
    .sort((a, b) => (direction === "LONG" ? a.price - b.price : b.price - a.price));

  const targetR = strategyOverrides?.scalpTargetR ?? 1.6;
  const fixedDist = (grossRisk + effectiveRoundTripCost) * targetR + effectiveRoundTripCost;
  const fixedTp = roundToTick(
    direction === "LONG" ? entry + fixedDist : entry - fixedDist,
    costs.tickSize
  );

  let chosenTarget = fixedTp;
  let targetLabel = `Trend ${targetR.toFixed(1)}R`;
  let nearestNetRR: number | undefined;

  if (opposingMagnets.length > 0) {
    const nearestMag = opposingMagnets[0];
    const magReward = direction === "LONG" ? nearestMag.price - entry : entry - nearestMag.price;
    const magNetRR =
      (magReward - effectiveRoundTripCost) / (grossRisk + effectiveRoundTripCost);
    nearestNetRR = Number(magNetRR.toFixed(2));

    if (magNetRR < 1.2) {
      return {
        status: "REJECTED",
        candidate: mkCandidate(
          "REJECTED_NET_RR_TOO_LOW",
          `Opposing magnet ${nearestMag.kind} @ ${nearestMag.price.toFixed(2)} blocks trend target at ${magNetRR.toFixed(2)}R < 1.20R`,
          nearestNetRR,
          opposingMagnets.length
        ),
      };
    }

    const magnetCloserThanFixed =
      direction === "LONG" ? nearestMag.price < fixedTp : nearestMag.price > fixedTp;
    if (magnetCloserThanFixed) {
      chosenTarget = roundToTick(nearestMag.price, costs.tickSize);
      targetLabel = `${nearestMag.kind} (${chosenTarget.toFixed(2)})`;
    }
  }

  const grossReward = direction === "LONG" ? chosenTarget - entry : entry - chosenTarget;
  const grossRR = grossReward / grossRisk;
  const netRR =
    (grossReward - effectiveRoundTripCost) / (grossRisk + effectiveRoundTripCost);
  const minAcceptedNetRR = resolveEffectiveMinNetRR(profile.mode, strategyOverrides);

  if (netRR < minAcceptedNetRR) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "REJECTED_NET_RR_TOO_LOW",
        `Trend pullback ${targetLabel} yielded Net R:R ${netRR.toFixed(2)} < min ${minAcceptedNetRR.toFixed(2)}`,
        Number(netRR.toFixed(2)),
        opposingMagnets.length
      ),
    };
  }

  const limitExpiryMinutes =
    (strategyOverrides?.limitExpiryTriggerBars ?? 2) * (TF_MS[profile.triggerTf] / 60_000);
  const { setupGrade, convictionScore, deskRecommendation, gradeReasons } = scoreTradeConviction({
    direction,
    bias,
    session: regime.session,
    bodyRatio: geom.bodyRatio,
    netRR,
    atrRatio: regime.atrRatio,
    isExternalSweep: false,
    entryType,
  });

  const notes: string[] = [
    `Scalp v2 ${patternTag} @ ${patternAnchorPrice.toFixed(2)} (15m EMA20=${ema20.toFixed(2)})`,
    `5m continuation body ${(geom.bodyRatio * 100).toFixed(0)}% of range`,
    `Aligned with HTF ${bias}`,
    `Conviction Grade ${setupGrade} (${convictionScore}/100 • ${deskRecommendation})`,
  ];
  if (entryType === "LIMIT") {
    notes.push(`Limit entry @ ${entry.toFixed(2)} (exp ${limitExpiryMinutes}m)`);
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
    magnetSwept: `${patternTag} (${patternAnchorPrice.toFixed(2)})`,
    magnetPrice: patternAnchorPrice,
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
    status: "SIGNAL",
    dossier,
    candidate: mkCandidate(
      "CONFIRMED_SIGNAL",
      `Confirmed ${direction} Scalp v2 ${patternTag} targeting ${targetLabel} (Net 1:${netRR.toFixed(2)}, Grade ${setupGrade})`,
      Number(netRR.toFixed(2)),
      opposingMagnets.length,
      dossierId
    ),
  };
}
