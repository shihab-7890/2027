import { scoreTradeConviction } from "./conviction";
import {
  computeEmaSeries,
  estimateRoundTripCost,
  getAtrRatio,
  getCandleGeometry,
  getLatestAtr,
  getLatestEma,
  roundToTick,
} from "./indicators";
import {
  DeskPsychologyTracker,
  isFridayCutoffActive,
} from "./psychology-guard";
import { classifySessionUtc, type RegimeGateConfig } from "./regime-gate";
import { isBarQualityAcceptable } from "./ring-buffer";
import {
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
  type SetupArchetype,
  type StrategyExperimentConfig,
  type TradeDossier,
} from "./types";

export type HighWrEvalResult =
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
 * Compute causal EMA20 / EMA50 trend stack label & direction from closed 1H and 15m candles.
 */
export function computeHighWrTrendStack(
  h1Candles: readonly Candle[],
  m15Candles: readonly Candle[]
): {
  trendDirection: Direction | null;
  bias: MarketBias;
  label: string;
  h1Ema20: number | null;
  h1Ema50: number | null;
  h1Atr: number | null;
  m15Ema20: number | null;
  m15Ema50: number | null;
} {
  if (h1Candles.length < 53 || m15Candles.length < 50) {
    return {
      trendDirection: null,
      bias: "NEUTRAL_RANGE",
      label: "WARMING_UP",
      h1Ema20: null,
      h1Ema50: null,
      h1Atr: null,
      m15Ema20: null,
      m15Ema50: null,
    };
  }

  const h1Ema20Series = computeEmaSeries(h1Candles, 20);
  const h1Ema20 = h1Ema20Series[h1Ema20Series.length - 1];
  const h1Ema20Prev3 = h1Ema20Series[h1Ema20Series.length - 4];
  const h1Ema50 = getLatestEma(h1Candles, 50);
  const h1Atr = getLatestAtr(h1Candles, 14);
  const m15Ema20 = getLatestEma(m15Candles, 20);
  const m15Ema50 = getLatestEma(m15Candles, 50);
  const last15m = m15Candles[m15Candles.length - 1];

  if (
    h1Ema20 === null ||
    h1Ema20Prev3 === null ||
    h1Ema50 === null ||
    h1Atr === null ||
    h1Atr <= 0 ||
    m15Ema20 === null ||
    m15Ema50 === null ||
    !last15m
  ) {
    return {
      trendDirection: null,
      bias: "NEUTRAL_RANGE",
      label: "WARMING_UP",
      h1Ema20,
      h1Ema50,
      h1Atr,
      m15Ema20,
      m15Ema50,
    };
  }

  const h1Separation = Math.abs(h1Ema20 - h1Ema50);
  const bull1h = h1Ema20 > h1Ema50 && h1Ema20 >= h1Ema20Prev3 && h1Separation >= 0.18 * h1Atr;
  const bear1h = h1Ema20 < h1Ema50 && h1Ema20 <= h1Ema20Prev3 && h1Separation >= 0.18 * h1Atr;
  const bull15m = m15Ema20 > m15Ema50 && last15m.close > m15Ema20;
  const bear15m = m15Ema20 < m15Ema50 && last15m.close < m15Ema20;

  if (bull1h && bull15m) {
    return {
      trendDirection: "LONG",
      bias: "BULLISH_DRAW",
      label: "1H BULL + 15m BULL",
      h1Ema20,
      h1Ema50,
      h1Atr,
      m15Ema20,
      m15Ema50,
    };
  }

  if (bear1h && bear15m) {
    return {
      trendDirection: "SHORT",
      bias: "BEARISH_DRAW",
      label: "1H BEAR + 15m BEAR",
      h1Ema20,
      h1Ema50,
      h1Atr,
      m15Ema20,
      m15Ema50,
    };
  }

  if (bull1h) {
    return {
      trendDirection: null,
      bias: "BULLISH_DRAW",
      label: "1H BULL / 15m MIXED",
      h1Ema20,
      h1Ema50,
      h1Atr,
      m15Ema20,
      m15Ema50,
    };
  }

  if (bear1h) {
    return {
      trendDirection: null,
      bias: "BEARISH_DRAW",
      label: "1H BEAR / 15m MIXED",
      h1Ema20,
      h1Ema50,
      h1Atr,
      m15Ema20,
      m15Ema50,
    };
  }

  return {
    trendDirection: null,
    bias: "NEUTRAL_RANGE",
    label: "CHOP / FLAT STACK",
    h1Ema20,
    h1Ema50,
    h1Atr,
    m15Ema20,
    m15Ema50,
  };
}

/**
 * Pure causal Layer 1 Regime Gate tailored specifically for HIGH_WR_15M_* engine.
 */
export function evaluateHighWr15mGate(
  instrument: Instrument,
  barTimeMs: number,
  h1Candles: readonly Candle[],
  m15Candles: readonly Candle[],
  regimeConfig: RegimeGateConfig,
  overrides?: StrategyExperimentConfig
): RegimeStatus {
  const session = classifySessionUtc(barTimeMs);
  const d = new Date(barTimeMs);
  const utcDay = d.getUTCDay();
  const utcHour = d.getUTCHours();
  const utcMin = d.getUTCMinutes();
  const minutesUtc = utcHour * 60 + utcMin;

  if (overrides?.excludeUtcHours && overrides.excludeUtcHours.includes(utcHour)) {
    return {
      allowed: false,
      reason: `EXCLUDED_HOUR_${utcHour}_UTC`,
      session,
      atr: null,
      atrRatio: null,
      inNewsBlackout: false,
    };
  }

  // Compute 1H ATR & ratio against trailing 50-bar baseline
  const { atr: latestAtr, ratio: rawRatio } = getAtrRatio(h1Candles, 14, 50);
  const atrRatio = rawRatio !== null ? Number(rawRatio.toFixed(3)) : null;

  if (latestAtr === null || atrRatio === null) {
    return {
      allowed: false,
      reason: "WARMING_UP_1H_ATR",
      session,
      atr: latestAtr,
      atrRatio,
      inNewsBlackout: false,
    };
  }

  // Latest 15m candle data integrity check
  const last15m = m15Candles[m15Candles.length - 1];
  const minComp = overrides?.minBarCompleteness ?? 0.8;
  if (!last15m || !isBarQualityAcceptable(last15m, minComp)) {
    return {
      allowed: false,
      reason: "DIRTY_15M_DATA",
      session,
      atr: latestAtr,
      atrRatio,
      inNewsBlackout: false,
    };
  }

  // Instrument trading windows
  if (instrument === "XAUUSD") {
    const fridayCutoff = overrides?.fridayCutoffUtcHour ?? 17;
    if (utcDay === 6 || (utcDay === 0 && utcHour < 22) || isFridayCutoffActive(barTimeMs, fridayCutoff)) {
      return {
        allowed: false,
        reason: "WEEKEND_OR_FRIDAY_ROLLOVER",
        session,
        atr: latestAtr,
        atrRatio,
        inNewsBlackout: false,
      };
    }
    const inMorning = minutesUtc >= 7 * 60 && minutesUtc <= 11 * 60 + 29;
    const inAfternoon = minutesUtc >= 12 * 60 + 30 && minutesUtc <= 16 * 60 + 59;
    if (!inMorning && !inAfternoon) {
      return {
        allowed: false,
        reason: `OUTSIDE_XAU_WINDOWS (${utcHour.toString().padStart(2, "0")}:${utcMin.toString().padStart(2, "0")} UTC)`,
        session,
        atr: latestAtr,
        atrRatio,
        inNewsBlackout: false,
      };
    }
  } else {
    // BTCUSD: 07:00-20:59 UTC active window
    if (utcHour < 7 || utcHour > 20) {
      return {
        allowed: false,
        reason: `OUTSIDE_BTC_WINDOW (${utcHour} UTC)`,
        session,
        atr: latestAtr,
        atrRatio,
        inNewsBlackout: false,
      };
    }
    if ((utcDay === 6 || utcDay === 0) && atrRatio < 1.0) {
      return {
        allowed: false,
        reason: `BTC_WEEKEND_THIN_ATR (${atrRatio.toFixed(2)}x < 1.00x)`,
        session,
        atr: latestAtr,
        atrRatio,
        inNewsBlackout: false,
      };
    }
  }

  if (atrRatio < 0.75 || atrRatio > 2.25) {
    return {
      allowed: false,
      reason: `ATR_OUT_OF_RANGE (${atrRatio.toFixed(2)}x outside 0.75..2.25x)`,
      session,
      atr: latestAtr,
      atrRatio,
      inNewsBlackout: false,
    };
  }

  if (utcHour === 13 && atrRatio > 1.85) {
    return {
      allowed: false,
      reason: `NY_13H_MACRO_SPIKE (${atrRatio.toFixed(2)}x > 1.85x)`,
      session,
      atr: latestAtr,
      atrRatio,
      inNewsBlackout: false,
    };
  }

  // Optional blackout check (kept [] by default)
  const inNewsBlackout = regimeConfig.newsEvents.some(
    (ev) => Math.abs(barTimeMs - ev.utcMs) <= regimeConfig.newsBufferMinutes * 60_000
  );
  if (inNewsBlackout) {
    return {
      allowed: false,
      reason: "NEWS_BLACKOUT",
      session,
      atr: latestAtr,
      atrRatio,
      inNewsBlackout: true,
    };
  }

  return {
    allowed: true,
    reason: "ACTIVE_15M_HIGH_WR_REGIME",
    session,
    atr: latestAtr,
    atrRatio,
    inNewsBlackout: false,
  };
}

/**
 * Pure causal High-WR 15m Session-Structure Engine (Archetype A Value Sweep Reclaim + Archetype B FVG Continuation).
 */
export function evaluateHighWr15mSetup(params: {
  instrument: Instrument;
  profile: ModeProfile;
  nowMs: number;
  h1Candles: readonly Candle[];
  m15Candles: readonly Candle[];
  activeMagnets: readonly MagnetLevel[];
  regime: RegimeStatus;
  costs: CostModel;
  liveSpread?: number;
  adr10: number | null;
  currentDayHigh: number | null;
  currentDayLow: number | null;
  lastSignalTime: number | null;
  psychTracker: DeskPsychologyTracker;
  strategyOverrides?: StrategyExperimentConfig;
}): HighWrEvalResult {
  const {
    instrument,
    profile,
    nowMs,
    h1Candles,
    m15Candles,
    activeMagnets,
    regime,
    costs,
    liveSpread,
    adr10,
    currentDayHigh,
    currentDayLow,
    lastSignalTime,
    psychTracker,
    strategyOverrides,
  } = params;

  if (profile.mode !== "SCALP" || !regime.allowed) {
    return { status: "NONE" };
  }
  if (m15Candles.length < 52 || h1Candles.length < 53) {
    return { status: "NONE" };
  }

  const stack = computeHighWrTrendStack(h1Candles, m15Candles);
  if (!stack.trendDirection || stack.m15Ema20 === null || stack.m15Ema50 === null) {
    return { status: "NONE" };
  }

  const direction = stack.trendDirection;
  const n = m15Candles.length;
  const bar = m15Candles[n - 1];
  const prevBar = m15Candles[n - 2];
  if (!bar || !prevBar) return { status: "NONE" };

  // Minimum 30m (2x 15m bars) spacing between signals from same engine
  if (lastSignalTime !== null && bar.time - lastSignalTime < 2 * TF_MS["15m"]) {
    return { status: "NONE" };
  }

  const minComp = strategyOverrides?.minBarCompleteness ?? 0.8;
  if (!isBarQualityAcceptable(bar, minComp) || !isBarQualityAcceptable(prevBar, minComp)) {
    return { status: "NONE" };
  }

  const atr15m = getLatestAtr(m15Candles, 14);
  if (!atr15m || atr15m <= 0) return { status: "NONE" };

  const ema20 = stack.m15Ema20;
  const ema50 = stack.m15Ema50;

  // Confirmation 15m close body requirements (stricter during 13:00-13:59 UTC macro window)
  const utcHour = new Date(nowMs).getUTCHours();
  const minBodyRatio = utcHour === 13 ? 0.65 : 0.55;
  const geom = getCandleGeometry(bar);
  if (geom.bodyRatio < minBodyRatio || geom.body < 0.45 * atr15m) {
    return { status: "NONE" };
  }
  const prevBearish = prevBar.close < prevBar.open;
  const prevBullish = prevBar.close > prevBar.open;
  const longEngulfLevel = prevBearish ? prevBar.open : prevBar.high;
  const shortEngulfLevel = prevBullish ? prevBar.open : prevBar.low;
  if (direction === "LONG" && (!geom.isBullish || bar.close <= longEngulfLevel)) {
    return { status: "NONE" };
  }
  if (direction === "SHORT" && (!geom.isBearish || bar.close >= shortEngulfLevel)) {
    return { status: "NONE" };
  }

  // Value-zone pullback requirement across [n-3 .. n-1]:
  // 1) At least one bar touched EMA20 +/- 0.25*atr15m zone
  // 2) EMA50 +/- 0.45*atr15m was NOT violated on close across [n-3 .. n-1]
  const pbStart = Math.max(0, n - 3);
  let touchedEma20Zone = false;
  let defendedEma50 = true;
  for (let i = pbStart; i < n; i++) {
    const c = m15Candles[i];
    if (direction === "LONG") {
      if (c.low <= ema20 + 0.25 * atr15m) touchedEma20Zone = true;
      if (c.close < ema50 - 0.45 * atr15m) defendedEma50 = false;
    } else {
      if (c.high >= ema20 - 0.25 * atr15m) touchedEma20Zone = true;
      if (c.close > ema50 + 0.45 * atr15m) defendedEma50 = false;
    }
  }
  if (!touchedEma20Zone || !defendedEma50) {
    return { status: "NONE" };
  }

  // Archetype A: VALUE_SWEEP_RECLAIM (sweeps internal 15m swing OR Layer 2 magnet & reclaims)
  let setupArchetype: SetupArchetype | null = null;
  let patternTag = "";
  let patternAnchorPrice = roundToTick(ema20, costs.tickSize);
  let reclaimedPriorBoundary = false;

  const sweepSearchStart = Math.max(1, n - 18);
  const sweepEnd = n - 4;

  // Check active Layer 2 magnets first
  for (const mag of activeMagnets) {
    if (mag.mitigated) continue;
    if (direction === "LONG" && mag.side === "LOW") {
      let dippedThrough = false;
      for (let m = pbStart; m < n; m++) {
        if (m15Candles[m].low < mag.price - 0.03 * atr15m) {
          dippedThrough = true;
          break;
        }
      }
      if (dippedThrough && bar.close > mag.price) {
        setupArchetype = "VALUE_SWEEP_RECLAIM";
        patternTag = `MAGNET_RECLAIM_${mag.kind}`;
        patternAnchorPrice = roundToTick(mag.price, costs.tickSize);
        reclaimedPriorBoundary = true;
        break;
      }
    } else if (direction === "SHORT" && mag.side === "HIGH") {
      let pokedThrough = false;
      for (let m = pbStart; m < n; m++) {
        if (m15Candles[m].high > mag.price + 0.03 * atr15m) {
          pokedThrough = true;
          break;
        }
      }
      if (pokedThrough && bar.close < mag.price) {
        setupArchetype = "VALUE_SWEEP_RECLAIM";
        patternTag = `MAGNET_RECLAIM_${mag.kind}`;
        patternAnchorPrice = roundToTick(mag.price, costs.tickSize);
        reclaimedPriorBoundary = true;
        break;
      }
    }
  }

  // Otherwise check internal 15m swing low/high reclaim
  if (!setupArchetype && sweepEnd >= sweepSearchStart) {
    for (let k = sweepEnd; k >= sweepSearchStart; k--) {
      const cPrev = m15Candles[k - 1];
      const cMid = m15Candles[k];
      const cNext = m15Candles[k + 1];
      if (!isBarQualityAcceptable(cMid, minComp)) continue;

      if (direction === "LONG") {
        if (!(cMid.low <= cPrev.low && cMid.low < cNext.low)) continue;
        let brokenEarlier = false;
        for (let m = k + 2; m < pbStart; m++) {
          if (m15Candles[m].low <= cMid.low) {
            brokenEarlier = true;
            break;
          }
        }
        if (brokenEarlier) continue;
        let sweptRecent = false;
        for (let m = pbStart; m < n; m++) {
          if (m15Candles[m].low < cMid.low - 0.02 * atr15m) {
            sweptRecent = true;
            break;
          }
        }
        if (sweptRecent && bar.close > cMid.low) {
          setupArchetype = "VALUE_SWEEP_RECLAIM";
          patternTag = "15M_VALUE_SWEEP_RECLAIM";
          patternAnchorPrice = roundToTick(cMid.low, costs.tickSize);
          reclaimedPriorBoundary = true;
          break;
        }
      } else {
        if (!(cMid.high >= cPrev.high && cMid.high > cNext.high)) continue;
        let brokenEarlier = false;
        for (let m = k + 2; m < pbStart; m++) {
          if (m15Candles[m].high >= cMid.high) {
            brokenEarlier = true;
            break;
          }
        }
        if (brokenEarlier) continue;
        let sweptRecent = false;
        for (let m = pbStart; m < n; m++) {
          if (m15Candles[m].high > cMid.high + 0.02 * atr15m) {
            sweptRecent = true;
            break;
          }
        }
        if (sweptRecent && bar.close < cMid.high) {
          setupArchetype = "VALUE_SWEEP_RECLAIM";
          patternTag = "15M_VALUE_SWEEP_RECLAIM";
          patternAnchorPrice = roundToTick(cMid.high, costs.tickSize);
          reclaimedPriorBoundary = true;
          break;
        }
      }
    }
  }

  // Archetype B: FVG_TREND_CONTINUATION on 15m
  if (!setupArchetype) {
    const fvgStart = Math.max(2, n - 14);
    for (let k = n - 3; k >= fvgStart; k--) {
      const c0 = m15Candles[k - 2];
      const c1 = m15Candles[k - 1];
      const c2 = m15Candles[k];
      if (
        !isBarQualityAcceptable(c0, minComp) ||
        !isBarQualityAcceptable(c1, minComp) ||
        !isBarQualityAcceptable(c2, minComp)
      ) {
        continue;
      }

      if (direction === "LONG") {
        const fvgLow = c0.high;
        const fvgHigh = c2.low;
        if (fvgHigh - fvgLow < 0.08 * atr15m) continue;
        let invalidated = false;
        for (let m = k + 1; m <= n - 2; m++) {
          if (m15Candles[m].close < fvgLow) {
            invalidated = true;
            break;
          }
        }
        if (invalidated) continue;
        let touched = false;
        for (let m = Math.max(k + 1, pbStart); m <= n - 2; m++) {
          if (m15Candles[m].low <= fvgHigh) {
            touched = true;
            break;
          }
        }
        if (touched && bar.close > fvgLow) {
          setupArchetype = "FVG_TREND_CONTINUATION";
          patternTag = "15M_FVG_CONTINUATION";
          patternAnchorPrice = roundToTick((fvgLow + fvgHigh) / 2, costs.tickSize);
          break;
        }
      } else {
        const fvgHigh = c0.low;
        const fvgLow = c2.high;
        if (fvgHigh - fvgLow < 0.08 * atr15m) continue;
        let invalidated = false;
        for (let m = k + 1; m <= n - 2; m++) {
          if (m15Candles[m].close > fvgHigh) {
            invalidated = true;
            break;
          }
        }
        if (invalidated) continue;
        let touched = false;
        for (let m = Math.max(k + 1, pbStart); m <= n - 2; m++) {
          if (m15Candles[m].high >= fvgLow) {
            touched = true;
            break;
          }
        }
        if (touched && bar.close < fvgHigh) {
          setupArchetype = "FVG_TREND_CONTINUATION";
          patternTag = "15M_FVG_CONTINUATION";
          patternAnchorPrice = roundToTick((fvgLow + fvgHigh) / 2, costs.tickSize);
          break;
        }
      }
    }
  }

  if (!setupArchetype) {
    return { status: "NONE" };
  }

  // Entry model (default MARKET_NEXT_OPEN; H5 can test LIMIT_BODY_MIDPOINT)
  const entryModel = strategyOverrides?.entryModel ?? "MARKET_NEXT_OPEN";
  let entry = roundToTick(bar.close, costs.tickSize);
  let entryType: "MARKET" | "LIMIT" = "MARKET";

  // 2-bar pullback + trigger structural swing stop +/- 0.25 * atr15m
  let swingExtreme = direction === "LONG" ? Math.min(prevBar.low, bar.low) : Math.max(prevBar.high, bar.high);
  const structuralStop = roundToTick(
    direction === "LONG"
      ? swingExtreme - 0.25 * atr15m
      : swingExtreme + 0.25 * atr15m,
    costs.tickSize
  );

  let stopLoss = structuralStop;
  const prelimCost = estimateRoundTripCost(
    instrument,
    entry,
    costs,
    liveSpread,
    entryType
  );
  const minNoiseStop = Math.max(0.65 * atr15m, 4 * prelimCost.roundTripCost);
  const maxStopDist = 2.85 * atr15m;

  // Enforce stop distance >= minNoiseStop so structural stops never sit inside 15m wick noise
  const rawRisk = direction === "LONG" ? entry - stopLoss : stopLoss - entry;
  if (rawRisk < minNoiseStop) {
    stopLoss = roundToTick(
      direction === "LONG" ? entry - minNoiseStop : entry + minNoiseStop,
      costs.tickSize
    );
  }

  if (entryModel === "LIMIT_BODY_MIDPOINT") {
    const mid = roundToTick((bar.open + bar.close) / 2, costs.tickSize);
    const validMid =
      direction === "LONG" ? stopLoss < mid && mid < bar.close : bar.close < mid && mid < stopLoss;
    if (validMid) {
      entry = mid;
      entryType = "LIMIT";
    }
  }

  const { spread, roundTripCost } = estimateRoundTripCost(
    instrument,
    entry,
    costs,
    liveSpread,
    entryType
  );
  const grossRisk = direction === "LONG" ? entry - stopLoss : stopLoss - entry;

  const candidateId = `HWR15_${instrument}_${profile.mode}_${direction}_${bar.time}`;
  const mkCandidate = (
    status: CandidateAuditRecord["status"],
    reasonDetail: string,
    opts?: {
      bestNetRR?: number;
      opposingMagnetCount?: number;
      psychBlockReason?: CandidateAuditRecord["metrics"] extends infer M
        ? M extends { psychBlockReason?: infer P }
          ? P
          : never
        : never;
      dossierId?: string;
    }
  ): CandidateAuditRecord => ({
    id: candidateId,
    instrument,
    mode: profile.mode,
    direction,
    armedAt: prevBar.time,
    resolvedAt: bar.time,
    magnetKind: patternTag,
    magnetPrice: patternAnchorPrice,
    sweepExtreme: swingExtreme,
    shiftLevel: roundToTick(direction === "LONG" ? prevBar.high : prevBar.low, costs.tickSize),
    session: regime.session,
    htfBias: stack.bias,
    atrRatio: regime.atrRatio !== null ? Number(regime.atrRatio.toFixed(2)) : null,
    slotsElapsed: 1,
    status,
    reasonDetail,
    metrics: {
      triggerClose: bar.close,
      bodyRatio: Number(geom.bodyRatio.toFixed(3)),
      grossRisk: Number(grossRisk.toFixed(4)),
      minStopDist: Number(minNoiseStop.toFixed(4)),
      maxStopDist: Number(maxStopDist.toFixed(4)),
      roundTripCost: Number(roundTripCost.toFixed(4)),
      bestNetRR: opts?.bestNetRR,
      opposingMagnetCount: opts?.opposingMagnetCount,
      psychBlockReason: opts?.psychBlockReason,
    },
    dossierId: opts?.dossierId,
  });

  if (grossRisk > maxStopDist) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "REJECTED_STOP_TOO_WIDE",
        `High-WR 15m structural stop ${grossRisk.toFixed(2)} > max ${maxStopDist.toFixed(2)} (2.4x 15m ATR)`
      ),
    };
  }

  // Target Net R:R geometry & opposing HTF liquidity magnet check (PDH, PDL, H4_SWING)
  const targetNetRR = strategyOverrides?.targetNetRR ?? 1.5;
  const reqGrossReward = targetNetRR * (grossRisk + roundTripCost) + roundTripCost;
  let chosenTarget = roundToTick(
    direction === "LONG" ? entry + reqGrossReward : entry - reqGrossReward,
    costs.tickSize
  );
  let targetLabel = `15m Value ${targetNetRR.toFixed(2)}R`;

  const isMajorHtfMagnet = (kind: string) =>
    kind === "PDH" || kind === "PDL" || kind === "H4_SWING_HIGH" || kind === "H4_SWING_LOW";
  const opposingMagnets = activeMagnets
    .filter(
      (m) =>
        !m.mitigated &&
        isMajorHtfMagnet(m.kind) &&
        (direction === "LONG" ? m.price > entry : m.price < entry)
    )
    .sort((a, b) => (direction === "LONG" ? a.price - b.price : b.price - a.price));

  if (opposingMagnets.length > 0) {
    const nearestMag = opposingMagnets[0];
    const magReward = direction === "LONG" ? nearestMag.price - entry : entry - nearestMag.price;
    const allowFrontRun = strategyOverrides?.allowMagnetFrontRun ?? true;

    if (magReward < reqGrossReward) {
      const frontRunBuf = Math.max(costs.tickSize, 0.05 * atr15m);
      const frontRunPrice = roundToTick(
        direction === "LONG" ? nearestMag.price - frontRunBuf : nearestMag.price + frontRunBuf,
        costs.tickSize
      );
      const frontRunReward =
        direction === "LONG" ? frontRunPrice - entry : entry - frontRunPrice;
      const frontRunNetRR = (frontRunReward - roundTripCost) / (grossRisk + roundTripCost);

      if (allowFrontRun && frontRunNetRR >= 1.15) {
        chosenTarget = frontRunPrice;
        targetLabel = `Front-Run ${nearestMag.kind} (${chosenTarget.toFixed(2)})`;
      } else {
        const magNetRR = (magReward - roundTripCost) / (grossRisk + roundTripCost);
        return {
          status: "REJECTED",
          candidate: mkCandidate(
            "REJECTED_BLOCKED_BY_OPPOSING_MAGNET",
            `Opposing HTF ${nearestMag.kind} @ ${nearestMag.price.toFixed(2)} blocks path at ${magNetRR.toFixed(2)}R (< 1.15R)`,
            {
              bestNetRR: Number(magNetRR.toFixed(2)),
              opposingMagnetCount: opposingMagnets.length,
            }
          ),
        };
      }
    }
  }

  const grossReward = direction === "LONG" ? chosenTarget - entry : entry - chosenTarget;
  const grossRR = grossReward / grossRisk;
  const netRR = (grossReward - roundTripCost) / (grossRisk + roundTripCost);

  // Layer 3.25: Anti-Tilt & Anti-FOMO Desk Psychology Gate
  const enablePsychologyGuards = strategyOverrides?.enablePsychologyGuards ?? true;
  const psychResult = psychTracker.evaluateGate({
    nowMs,
    instrument,
    direction,
    entryPrice: entry,
    triggerBar: bar,
    m15Candles,
    ema20,
    atr15m,
    adr10,
    currentDayHigh,
    currentDayLow,
    trendStack: stack.label,
    setupArchetype,
    reclaimedPriorBoundary,
    enableGuards: enablePsychologyGuards,
    fridayCutoffUtcHour: strategyOverrides?.fridayCutoffUtcHour,
  });

  if (!psychResult.allowed) {
    return {
      status: "REJECTED",
      candidate: mkCandidate("BLOCKED_BY_PSYCHOLOGY_GUARD", psychResult.detail, {
        bestNetRR: Number(netRR.toFixed(2)),
        opposingMagnetCount: opposingMagnets.length,
        psychBlockReason: psychResult.reason,
      }),
    };
  }

  const { setupGrade, convictionScore, deskRecommendation, gradeReasons } =
    scoreTradeConviction({
      direction,
      bias: stack.bias,
      session: regime.session,
      bodyRatio: geom.bodyRatio,
      netRR,
      atrRatio: regime.atrRatio,
      isExternalSweep: false,
      entryType,
      isMtfAligned1h15m: true,
      dealingRangePos: psychResult.context.dealingRangePos,
      ema20DistAtr: psychResult.context.ema20DistAtr,
      adrUsedPct: psychResult.context.adrUsedPct,
      setupArchetype,
      mentalState: psychResult.mentalState,
    });

  const limitExpiryMinutes =
    (strategyOverrides?.limitExpiryTriggerBars ?? 2) * (TF_MS["15m"] / 60_000);

  const notes: string[] = [
    `15m High-WR ${setupArchetype} (${patternTag} @ ${patternAnchorPrice.toFixed(2)})`,
    `MTF Stack: ${stack.label} (15m EMA20=${ema20.toFixed(2)}, EMA50=${ema50.toFixed(2)})`,
    `Desk Psych: ${psychResult.mentalState} • ADR ${(psychResult.context.adrUsedPct * 100).toFixed(0)}% • EMA dist ${psychResult.context.ema20DistAtr.toFixed(2)} ATR • DR ${(psychResult.context.dealingRangePos * 100).toFixed(0)}%`,
    `Conviction Grade ${setupGrade} (${convictionScore}/100 • ${deskRecommendation})`,
  ];

  const dossierId = `DOS_${instrument}_${profile.mode}_${direction}_${bar.time}`;
  const dossier: TradeDossier = {
    id: dossierId,
    createdAt: bar.time,
    instrument,
    mode: "SCALP",
    direction,
    setupTimeframe: "1h",
    triggerTimeframe: "15m",
    magnetSwept: `${patternTag} (${patternAnchorPrice.toFixed(2)})`,
    magnetPrice: patternAnchorPrice,
    htfBias: stack.bias,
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
    ...(entryType === "LIMIT" ? { entryType: "LIMIT" as const, limitExpiryMinutes } : {}),
    setupGrade,
    convictionScore,
    deskRecommendation,
    gradeReasons,
    setupArchetype,
    psychologyContext: psychResult.context,
  };

  return {
    status: "SIGNAL",
    dossier,
    candidate: mkCandidate(
      "CONFIRMED_SIGNAL",
      `Confirmed ${direction} ${setupArchetype} targeting ${targetLabel} (Net 1:${netRR.toFixed(2)}, Grade ${setupGrade})`,
      {
        bestNetRR: Number(netRR.toFixed(2)),
        opposingMagnetCount: opposingMagnets.length,
        dossierId,
      }
    ),
  };
}
