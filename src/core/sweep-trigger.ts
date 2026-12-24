import { getCandleGeometry, getLatestAtr, roundToTick } from "./indicators";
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
  type TradeDossier,
} from "./types";

/**
 * Compute dynamic round-trip trading cost in price units per 1 unit of asset.
 * Supports both fixed-unit costs (XAUUSD) and percentage fees/slippage (BTCUSD) so
 * backtest stress multipliers scale every cost component accurately.
 */
export function estimateRoundTripCost(
  instrument: Instrument,
  entryPrice: number,
  costs: CostModel,
  liveSpread?: number
): { spread: number; roundTripCost: number; perSideSlippage: number } {
  const spread = liveSpread !== undefined && liveSpread > 0 ? liveSpread : costs.spread;
  if (
    instrument === "BTCUSD" ||
    costs.feePctPerSide !== undefined ||
    costs.slippagePctPerSide !== undefined
  ) {
    const feePct = costs.feePctPerSide ?? 0.0006;
    const slipPct = costs.slippagePctPerSide ?? 0.0003;
    const perSideSlippage = entryPrice * slipPct;
    const variableRoundTrip = entryPrice * 2 * (feePct + slipPct);
    return {
      spread,
      roundTripCost: spread + variableRoundTrip,
      perSideSlippage,
    };
  }
  const roundTripCost = spread + costs.commissionPerUnit + 2 * costs.slippagePerSide;
  return { spread, roundTripCost, perSideSlippage: costs.slippagePerSide };
}

/**
 * Computes the immediate pre-sweep micro-structure level supporting the sweep push
 * (the higher-low before a bearish high sweep, or lower-high before a bullish low sweep).
 */
function findPreSweepShiftLevel(
  direction: Direction,
  triggerCandles: readonly Candle[]
): number {
  const window = triggerCandles.slice(-6);
  if (window.length === 0) return 0;

  if (direction === "SHORT") {
    let peakIdx = 0;
    for (let i = 1; i < window.length; i++) {
      if (window[i].high >= window[peakIdx].high) peakIdx = i;
    }
    const startIdx = Math.max(0, peakIdx - 2);
    let minLow = window[startIdx].low;
    for (let i = startIdx + 1; i <= peakIdx; i++) {
      if (window[i].low < minLow) minLow = window[i].low;
    }
    return minLow;
  } else {
    let troughIdx = 0;
    for (let i = 1; i < window.length; i++) {
      if (window[i].low <= window[troughIdx].low) troughIdx = i;
    }
    const startIdx = Math.max(0, troughIdx - 2);
    let maxHigh = window[startIdx].high;
    for (let i = startIdx + 1; i <= troughIdx; i++) {
      if (window[i].high > maxHigh) maxHigh = window[i].high;
    }
    return maxHigh;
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
  activeMagnets: readonly MagnetLevel[]
): PendingSweep | null {
  if (setupCandles.length < 20 || triggerCandles.length < 6 || activeMagnets.length === 0) {
    return null;
  }

  const bar = setupCandles[setupCandles.length - 1];
  const prevBar = setupCandles[setupCandles.length - 2];

  // Strict setup data integrity: never arm a new sweep on a gapped setup candle
  if (bar.hasGap) return null;

  const setupAtr = getLatestAtr(setupCandles, 14);
  if (!setupAtr || setupAtr <= 0) return null;

  const minPenetration = 0.05 * setupAtr;
  const maxAdverseClose = 1.0 * setupAtr;
  const armedCloseTime = bar.time + TF_MS[profile.setupTf];

  // Evaluate magnets closest to current close first for deterministic tie-breaking
  const orderedMagnets = [...activeMagnets]
    .filter((m) => !m.mitigated && m.createdAt <= bar.time)
    .sort((a, b) => Math.abs(a.price - bar.close) - Math.abs(b.price - bar.close));

  for (const magnet of orderedMagnets) {
    if (magnet.side === "HIGH") {
      // Bearish Liquidity Sweep (High taken, price reclaims back below level)
      const wickAbove = bar.high - magnet.price;
      const twoBarWickAbove = !prevBar.hasGap ? prevBar.high - magnet.price : -1;
      const singleBarSweep = wickAbove >= minPenetration && bar.close < magnet.price;
      const twoBarSweep =
        twoBarWickAbove >= minPenetration &&
        prevBar.close <= magnet.price + maxAdverseClose &&
        bar.close < magnet.price;

      if (singleBarSweep || twoBarSweep) {
        const sweepExtreme = Math.max(bar.high, twoBarSweep ? prevBar.high : bar.high);
        const shiftLevel = findPreSweepShiftLevel("SHORT", triggerCandles);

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
      const twoBarWickBelow = !prevBar.hasGap ? magnet.price - prevBar.low : -1;
      const singleBarSweep = wickBelow >= minPenetration && bar.close > magnet.price;
      const twoBarSweep =
        twoBarWickBelow >= minPenetration &&
        prevBar.close >= magnet.price - maxAdverseClose &&
        bar.close > magnet.price;

      if (singleBarSweep || twoBarSweep) {
        const sweepExtreme = Math.min(bar.low, twoBarSweep ? prevBar.low : bar.low);
        const shiftLevel = findPreSweepShiftLevel("LONG", triggerCandles);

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
}): DisplacementEvalResult {
  const { pending, profile, triggerCandles, activeMagnets, bias, regime, costs, liveSpread } = params;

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

  // Check invalidation (sweep extreme broken before confirmation)
  if (pending.direction === "SHORT" && bar.high > pending.sweepExtreme) {
    return {
      status: "INVALIDATED",
      terminalStatus: "INVALIDATED_SWEEP_EXTREME",
      reasonDetail: `Price broke above sweep high ${pending.sweepExtreme.toFixed(2)} (hit ${bar.high.toFixed(2)}) before displacement`,
      metrics: { triggerClose: bar.close },
    };
  }
  if (pending.direction === "LONG" && bar.low < pending.sweepExtreme) {
    return {
      status: "INVALIDATED",
      terminalStatus: "INVALIDATED_SWEEP_EXTREME",
      reasonDetail: `Price broke below sweep low ${pending.sweepExtreme.toFixed(2)} (hit ${bar.low.toFixed(2)}) before displacement`,
      metrics: { triggerClose: bar.close },
    };
  }

  // Strict confirmation integrity: zero missing minutes allowed on the confirmation candle
  if (bar.hasGap) {
    return { status: "WAITING" };
  }

  const triggerAtr = getLatestAtr(triggerCandles, 14);
  if (!triggerAtr || triggerAtr <= 0) return { status: "WAITING" };

  const geom = getCandleGeometry(bar);
  const isDisplacement = geom.bodyRatio >= 0.55 && geom.body >= 0.70 * triggerAtr;
  if (!isDisplacement) return { status: "WAITING" };

  const direction: Direction = pending.direction;
  const confirmedShift =
    direction === "SHORT"
      ? geom.isBearish && bar.close < pending.shiftLevel
      : geom.isBullish && bar.close > pending.shiftLevel;

  if (!confirmedShift) return { status: "WAITING" };

  // Hard Risk Math
  const entry = roundToTick(bar.close, costs.tickSize);
  const { spread, roundTripCost } = estimateRoundTripCost(
    pending.instrument,
    entry,
    costs,
    liveSpread
  );

  const stopBuffer = 0.10 * triggerAtr;
  const rawStop =
    direction === "SHORT"
      ? pending.sweepExtreme + stopBuffer
      : pending.sweepExtreme - stopBuffer;
  const stopLoss = roundToTick(rawStop, costs.tickSize);
  const grossRisk = direction === "SHORT" ? stopLoss - entry : entry - stopLoss;

  const minStopDist = Math.max(0.25 * triggerAtr, 3 * roundTripCost);
  const maxStopDist = 3.5 * pending.setupAtr;
  const baseMetrics: CandidateAuditMetrics = {
    triggerClose: bar.close,
    bodyRatio: Number(geom.bodyRatio.toFixed(3)),
    grossRisk: Number(grossRisk.toFixed(4)),
    minStopDist: Number(minStopDist.toFixed(4)),
    maxStopDist: Number(maxStopDist.toFixed(4)),
    roundTripCost: Number(roundTripCost.toFixed(4)),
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

  let chosenTarget: number | null = null;
  let targetLabel = "";
  let bestNetRR = -Infinity;
  let bestMagnetKind = opposingMagnets[0].kind;

  for (const mag of opposingMagnets) {
    const grossReward = direction === "SHORT" ? entry - mag.price : mag.price - entry;
    const netReward = grossReward - roundTripCost;
    const netRisk = grossRisk + roundTripCost;
    const netRR = netReward / netRisk;
    if (netRR > bestNetRR) {
      bestNetRR = netRR;
      bestMagnetKind = mag.kind;
    }
    if (netRR >= profile.minNetRR && netRR <= profile.maxTargetRR) {
      chosenTarget = roundToTick(mag.price, costs.tickSize);
      targetLabel = `${mag.kind} (${chosenTarget.toFixed(2)})`;
      break;
    }
  }

  // If nearest opposing magnet lies beyond 4R, cap cleanly at 2.5R en route to that liquidity pool
  if (chosenTarget === null && opposingMagnets.length > 0) {
    const farMag = opposingMagnets[0];
    const farReward = direction === "SHORT" ? entry - farMag.price : farMag.price - entry;
    const farNetRR = (farReward - roundTripCost) / (grossRisk + roundTripCost);
    if (farNetRR > profile.maxTargetRR) {
      const cappedDist = (grossRisk + roundTripCost) * 2.5 + roundTripCost;
      chosenTarget = roundToTick(
        direction === "SHORT" ? entry - cappedDist : entry + cappedDist,
        costs.tickSize
      );
      targetLabel = `Capped 2.5R en route to ${farMag.kind}`;
    }
  }

  const fullMetrics: CandidateAuditMetrics = {
    ...baseMetrics,
    opposingMagnetCount: opposingMagnets.length,
    bestNetRR: Number.isFinite(bestNetRR) ? Number(bestNetRR.toFixed(2)) : undefined,
  };

  if (chosenTarget === null) {
    return {
      status: "REJECTED_RR",
      terminalStatus: "REJECTED_NET_RR_TOO_LOW",
      reasonDetail: `Best opposing magnet ${bestMagnetKind} gave Net R:R ${bestNetRR.toFixed(2)} < min ${profile.minNetRR.toFixed(2)}`,
      metrics: fullMetrics,
    };
  }

  const grossReward = direction === "SHORT" ? entry - chosenTarget : chosenTarget - entry;
  const grossRR = grossReward / grossRisk;
  const netRR = (grossReward - roundTripCost) / (grossRisk + roundTripCost);

  if (netRR < profile.minNetRR) {
    return {
      status: "REJECTED_RR",
      terminalStatus: "REJECTED_NET_RR_TOO_LOW",
      reasonDetail: `Target ${targetLabel} after rounding/cost gave Net R:R ${netRR.toFixed(2)} < min ${profile.minNetRR.toFixed(2)}`,
      metrics: { ...fullMetrics, bestNetRR: Number(netRR.toFixed(2)) },
    };
  }

  const notes: string[] = [
    `Swept ${pending.magnet.kind} @ ${pending.magnet.price.toFixed(2)}`,
    `${profile.triggerTf} displacement body ${(geom.bodyRatio * 100).toFixed(0)}% of range`,
  ];

  const alignedWithHtf =
    (direction === "LONG" && bias === "BULLISH_DRAW") ||
    (direction === "SHORT" && bias === "BEARISH_DRAW");
  if (alignedWithHtf) {
    notes.push(`Aligned with HTF ${bias}`);
  } else if (bias !== "NEUTRAL_RANGE") {
    notes.push(`Counter-HTF (${bias}) — scrutinize closely in Human Veto`);
  }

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
    estimatedRoundTripCost: Number(roundTripCost.toFixed(4)),
    grossRR: Number(grossRR.toFixed(2)),
    netRR: Number(netRR.toFixed(2)),
    riskPct: profile.riskPct,
    triggerCandleTime: bar.time,
    notes,
    decision: "PENDING",
    outcome: "OPEN",
  };

  return {
    status: "CONFIRMED",
    terminalStatus: "CONFIRMED_SIGNAL",
    reasonDetail: `Confirmed ${direction} signal targeting ${targetLabel} (Net 1:${netRR.toFixed(2)})`,
    metrics: { ...fullMetrics, bestNetRR: Number(netRR.toFixed(2)) },
    dossier,
  };
}
