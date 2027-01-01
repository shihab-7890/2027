import { scoreTradeConviction } from "./conviction";
import { detectCausalRsiDivergence } from "./divergence";
import {
  estimateRoundTripCost,
  getCandleGeometry,
  getLatestAtr,
  getLatestEma,
  roundToTick,
} from "./indicators";
import { evaluateNewsBlackoutWindow } from "./news-blackout";
import { evaluateParticipation } from "./participation";
import type { DeskPsychologyTracker } from "./psychology-guard";
import { classifyCausalRegime, type CausalRegimeClassification } from "./regime";
import { isBarQualityAcceptable } from "./ring-buffer";
import {
  computeDealingRangeMetrics,
  evaluateOpposingMagnetWall,
} from "./structure";
import {
  type Candle,
  type CandidateAuditRecord,
  type CostModel,
  type DeskPsychologyConfig,
  type Direction,
  type Instrument,
  type MagnetLevel,
  type ModeProfile,
  type PlaybookId,
  type StrategyExperimentConfig,
  type TradeDossier,
  type V5EntryModel,
  type V5ExitMode,
} from "./types";
import type { SessionVwapSnapshot } from "./vwap";

export interface V5ActivePoi {
  id: string;
  playbookId: "M1_TREND_MICRO_PULLBACK" | "M1_RANGE_SWEEP_RECLAIM";
  direction: Direction;
  zoneLow: number;
  zoneHigh: number;
  anchorPrice: number;
  anchorLabel: string;
  createdAt: number;
  expiresAt: number;
  tradesUsed: number;
}

export const V5_DEFAULT_PLAYBOOKS: readonly PlaybookId[] = [
  "M1_TREND_MICRO_PULLBACK",
  "M1_RANGE_SWEEP_RECLAIM",
];

export const V5_MICRO_PSYCHOLOGY_CONFIG: DeskPsychologyConfig = {
  maxConsecutiveLosses: 3,
  dailyMaxLossR: 2.5,
  maxDailyTrades: 6,
  dailyProfitTargetStopR: 6.0,
  postLossCooldownMinutes: 15,
  postWinCooldownMinutes: 5,
  maxAdrConsumptionBeforeEntry: 0.95,
  maxDistanceFromEma20Atr: 2.0,
  maxTriggerBarRangeAtr: 2.8,
  fridayHardCutoffUtcHour: 17,
  dealingRangeLookbackBars: 24,
};

export function isV5MicroModel(scalpModel?: StrategyExperimentConfig["scalpModel"]): boolean {
  return scalpModel === "V5_MICRO_SCALP_1M";
}

export function getV5PsychologyConfig(
  overrides?: Partial<DeskPsychologyConfig>,
  strategyOverrides?: StrategyExperimentConfig
): DeskPsychologyConfig {
  return {
    ...V5_MICRO_PSYCHOLOGY_CONFIG,
    ...(strategyOverrides?.v5TiltLossLock !== undefined
      ? { maxConsecutiveLosses: strategyOverrides.v5TiltLossLock }
      : {}),
    ...(strategyOverrides?.v5PostWinCooldownMin !== undefined
      ? { postWinCooldownMinutes: strategyOverrides.v5PostWinCooldownMin }
      : {}),
    ...(strategyOverrides?.v5PostLossCooldownMin !== undefined
      ? { postLossCooldownMinutes: strategyOverrides.v5PostLossCooldownMin }
      : {}),
    ...(strategyOverrides?.v5DailyLossLimitR !== undefined
      ? { dailyMaxLossR: Math.abs(strategyOverrides.v5DailyLossLimitR) }
      : {}),
    ...(strategyOverrides?.v5MaxDailyTrades !== undefined
      ? { maxDailyTrades: strategyOverrides.v5MaxDailyTrades }
      : {}),
    ...(strategyOverrides?.adrFomoLimitPct !== undefined
      ? { maxAdrConsumptionBeforeEntry: strategyOverrides.adrFomoLimitPct }
      : {}),
    ...overrides,
  };
}

export function classifyV5MicroRegime(params: {
  instrument: Instrument;
  barTimeMs: number;
  candles15m: readonly Candle[];
  candles1h: readonly Candle[];
  candles5m: readonly Candle[];
  strategyOverrides?: StrategyExperimentConfig;
}): CausalRegimeClassification {
  const {
    instrument,
    barTimeMs,
    candles15m,
    candles1h,
    candles5m,
    strategyOverrides,
  } = params;

  const base = classifyCausalRegime({
    instrument,
    barTimeMs,
    contextCandles: candles15m,
    macroCandles: candles1h,
    triggerCandles: candles5m,
    minBarCompleteness: strategyOverrides?.minBarCompleteness ?? 0.8,
    entryCutoffUtcHour: strategyOverrides?.entryCutoffUtcHour ?? 17,
    fridayCutoffUtcHour: strategyOverrides?.fridayCutoffUtcHour ?? 17,
    excludeUtcHours: strategyOverrides?.excludeUtcHours ?? [],
    tfLabel: "15m/5m->1m",
  });

  if (strategyOverrides?.enableNewsBlackout && strategyOverrides.newsBlackoutEvents?.length) {
    const news = evaluateNewsBlackoutWindow({
      barTimeMs,
      events: strategyOverrides.newsBlackoutEvents,
      bufferMinutes: strategyOverrides.newsBufferMinutes ?? 15,
      enabled: true,
    });
    if (news.inNewsBlackout) {
      return {
        ...base,
        executionRegime: "TRANSITION_CHOP",
        regime: {
          ...base.regime,
          allowed: false,
          inNewsBlackout: true,
          reason: news.reason,
        },
      };
    }
  }

  return base;
}

/**
 * Pure Causal V5 5m/15m Point-of-Interest (POI) Tracker.
 * Maintains active POIs created strictly on closed 5m/15m bars (max 6 x 5m bars = 30m lifetime,
 * max 2 trades per POI). Zero lookahead.
 */
export class V5PoiTracker {
  private pois: V5ActivePoi[] = [];
  private tradesPerPoi = new Map<string, number>();

  pruneExpired(nowMs: number, maxTradesPerPoi: number): void {
    this.pois = this.pois.filter(
      (p) => nowMs <= p.expiresAt && (this.tradesPerPoi.get(p.id) ?? 0) < maxTradesPerPoi
    );
  }

  markPoiTradeUsed(poiId: string): void {
    this.tradesPerPoi.set(poiId, (this.tradesPerPoi.get(poiId) ?? 0) + 1);
  }

  getActivePois(): readonly V5ActivePoi[] {
    return this.pois;
  }

  on5mClose(params: {
    nowMs: number;
    classification: CausalRegimeClassification;
    candles5m: readonly Candle[];
    candles15m: readonly Candle[];
    activeMagnets: readonly MagnetLevel[];
    vwapSnap: SessionVwapSnapshot | null;
    strategyOverrides?: StrategyExperimentConfig;
  }): void {
    const {
      nowMs,
      classification,
      candles5m,
      candles15m,
      activeMagnets,
      vwapSnap,
      strategyOverrides,
    } = params;
    const maxPoiBars = strategyOverrides?.v5PoiMaxBars ?? 6;
    const maxTradesPerPoi = strategyOverrides?.v5MaxTradesPerPoi ?? 2;
    this.pruneExpired(nowMs, maxTradesPerPoi);

    if (
      !classification.regime.allowed ||
      classification.executionRegime === "TRANSITION_CHOP" ||
      classification.executionRegime === "UNTRADEABLE_NOISE"
    ) {
      return;
    }

    if (candles5m.length < 25 || candles15m.length < 25) return;
    const bar5 = candles5m[candles5m.length - 1];
    const atr5 = getLatestAtr(candles5m, 14);
    const ema20_5m = getLatestEma(candles5m, 20);
    const ema50_5m = getLatestEma(candles5m, 50);
    const ema20_15m = getLatestEma(candles15m, 20);
    if (!atr5 || atr5 <= 0 || ema20_5m === null) return;

    const dr15 = computeDealingRangeMetrics(candles15m, bar5.close, 24);
    const expiryMs = bar5.time + maxPoiBars * 5 * 60_000;
    const enabledPlaybooks = new Set<PlaybookId>(
      strategyOverrides?.enabledPlaybooks && strategyOverrides.enabledPlaybooks.length > 0
        ? strategyOverrides.enabledPlaybooks
        : V5_DEFAULT_PLAYBOOKS
    );

    const addOrRefreshPoi = (candidate: V5ActivePoi) => {
      const existsSimilar = this.pois.some(
        (p) =>
          p.playbookId === candidate.playbookId &&
          p.direction === candidate.direction &&
          Math.abs(p.anchorPrice - candidate.anchorPrice) <= 0.4 * atr5
      );
      if (existsSimilar) return;
      this.pois.push(candidate);
      if (this.pois.length > 6) this.pois.shift();
    };

    // 1. Trend Micro Pullback POI (TREND_BULL / TREND_BEAR)
    if (
      enabledPlaybooks.has("M1_TREND_MICRO_PULLBACK") &&
      (classification.executionRegime === "TREND_BULL" ||
        classification.executionRegime === "TREND_BEAR")
    ) {
      const dir: Direction =
        classification.executionRegime === "TREND_BULL" ? "LONG" : "SHORT";
      const anchor = ema20_5m;
      const inValuePullback =
        dir === "LONG"
          ? bar5.low <= anchor + 0.55 * atr5 &&
            bar5.close >= (ema50_5m ?? anchor - 1.5 * atr5) - 0.5 * atr5 &&
            dr15.drPos <= 0.85
          : bar5.high >= anchor - 0.55 * atr5 &&
            bar5.close <= (ema50_5m ?? anchor + 1.5 * atr5) + 0.5 * atr5 &&
            dr15.drPos >= 0.15;

      if (inValuePullback) {
        const secondaryRef =
          ema20_15m !== null && Math.abs(ema20_15m - anchor) <= 1.2 * atr5
            ? ema20_15m
            : anchor;
        const zoneLow = Math.min(anchor, secondaryRef) - 0.5 * atr5;
        const zoneHigh = Math.max(anchor, secondaryRef) + 0.5 * atr5;
        addOrRefreshPoi({
          id: `POI_TREND_${dir}_${bar5.time}`,
          playbookId: "M1_TREND_MICRO_PULLBACK",
          direction: dir,
          zoneLow,
          zoneHigh,
          anchorPrice: anchor,
          anchorLabel: "5m/15m EMA20 Value",
          createdAt: bar5.time,
          expiresAt: expiryMs,
          tradesUsed: 0,
        });
      }
    }

    // 2. Range Sweep Reclaim POI (CLEAN_RANGE or VWAP +/-1.25sigma / active magnet boundary)
    if (
      enabledPlaybooks.has("M1_RANGE_SWEEP_RECLAIM") &&
      classification.executionRegime === "CLEAN_RANGE"
    ) {
      // Lower range / -1.25sigma VWAP -> LONG POI
      const lowerMagnets = activeMagnets
        .filter((m) => !m.mitigated && m.side === "LOW")
        .sort((a, b) => Math.abs(a.price - bar5.close) - Math.abs(b.price - bar5.close));
      const lowBoundary = lowerMagnets[0]?.price ?? dr15.drLow;
      const nearLower =
        dr15.drPos <= 0.35 ||
        Math.abs(bar5.low - lowBoundary) <= 0.75 * atr5 ||
        (vwapSnap !== null && vwapSnap.distFromFairValueSigma <= -1.2);
      if (nearLower) {
        addOrRefreshPoi({
          id: `POI_RANGE_LONG_${bar5.time}`,
          playbookId: "M1_RANGE_SWEEP_RECLAIM",
          direction: "LONG",
          zoneLow: lowBoundary - 0.6 * atr5,
          zoneHigh: lowBoundary + 0.6 * atr5,
          anchorPrice: lowBoundary,
          anchorLabel: lowerMagnets[0]?.kind ?? "DR15_LOW",
          createdAt: bar5.time,
          expiresAt: expiryMs,
          tradesUsed: 0,
        });
      }

      // Upper range / +1.25sigma VWAP -> SHORT POI
      const upperMagnets = activeMagnets
        .filter((m) => !m.mitigated && m.side === "HIGH")
        .sort((a, b) => Math.abs(a.price - bar5.close) - Math.abs(b.price - bar5.close));
      const highBoundary = upperMagnets[0]?.price ?? dr15.drHigh;
      const nearUpper =
        dr15.drPos >= 0.65 ||
        Math.abs(bar5.high - highBoundary) <= 0.75 * atr5 ||
        (vwapSnap !== null && vwapSnap.distFromFairValueSigma >= 1.2);
      if (nearUpper) {
        addOrRefreshPoi({
          id: `POI_RANGE_SHORT_${bar5.time}`,
          playbookId: "M1_RANGE_SWEEP_RECLAIM",
          direction: "SHORT",
          zoneLow: highBoundary - 0.6 * atr5,
          zoneHigh: highBoundary + 0.6 * atr5,
          anchorPrice: highBoundary,
          anchorLabel: upperMagnets[0]?.kind ?? "DR15_HIGH",
          createdAt: bar5.time,
          expiresAt: expiryMs,
          tradesUsed: 0,
        });
      }
    }
  }
}

export function check1mContinuityGuard(
  candles1m: readonly Candle[],
  atr1m: number,
  lookbackBars = 5
): { ok: boolean; reason: string } {
  const n = candles1m.length;
  if (n < lookbackBars + 1) return { ok: false, reason: "Insufficient 1m history" };
  for (let i = n - lookbackBars + 1; i < n; i++) {
    const prev = candles1m[i - 1];
    const cur = candles1m[i];
    if (cur.time - prev.time !== 60_000) {
      return {
        ok: false,
        reason: `1m data gap inside prior ${lookbackBars} bars (${Math.round((cur.time - prev.time) / 60_000)}m)`,
      };
    }
    const barGap = Math.max(
      cur.high - cur.low,
      Math.abs(cur.open - prev.close)
    );
    if (atr1m > 0 && barGap > 3.5 * atr1m) {
      return {
        ok: false,
        reason: `1m bar spike/gap ${barGap.toFixed(2)} > 3.5x 1m ATR`,
      };
    }
  }
  return { ok: true, reason: "Continuous 1m feed" };
}

export type V5EvalResult =
  | { status: "SIGNAL"; dossier: TradeDossier; candidate: CandidateAuditRecord; poiId: string }
  | { status: "REJECTED"; candidate: CandidateAuditRecord }
  | { status: "NONE" };

/**
 * Pure Layer 3 V5 1m Micro-Scalp Execution Engine (1:2 - 1:3 R:R).
 * Confirms strictly on closed 1m displacement after micro-sweep + 3-bar BOS inside an active 5m/15m POI.
 */
export function evaluateV5MicroScalp1m(params: {
  instrument: Instrument;
  profile: ModeProfile;
  nowMs: number;
  classification: CausalRegimeClassification;
  candles1m: readonly Candle[];
  candles5m: readonly Candle[];
  candles15m: readonly Candle[];
  poiTracker: V5PoiTracker;
  activeMagnets: readonly MagnetLevel[];
  costs: CostModel;
  liveSpread?: number;
  adr10: number | null;
  currentDayHigh: number | null;
  currentDayLow: number | null;
  lastSignalTime: number | null;
  psychTracker: DeskPsychologyTracker;
  vwapSnap: SessionVwapSnapshot | null;
  strategyOverrides?: StrategyExperimentConfig;
}): V5EvalResult {
  const {
    instrument,
    profile,
    nowMs,
    classification,
    candles1m,
    candles5m,
    candles15m,
    poiTracker,
    activeMagnets,
    costs,
    liveSpread,
    adr10,
    currentDayHigh,
    currentDayLow,
    lastSignalTime,
    psychTracker,
    vwapSnap,
    strategyOverrides,
  } = params;

  if (
    !classification.regime.allowed ||
    classification.executionRegime === "TRANSITION_CHOP" ||
    classification.executionRegime === "UNTRADEABLE_NOISE"
  ) {
    return { status: "NONE" };
  }

  const maxTradesPerPoi = strategyOverrides?.v5MaxTradesPerPoi ?? 2;
  poiTracker.pruneExpired(nowMs, maxTradesPerPoi);
  const activePois = poiTracker.getActivePois();
  if (activePois.length === 0) return { status: "NONE" };

  const n = candles1m.length;
  if (n < 30 || candles5m.length < 25 || candles15m.length < 25) {
    return { status: "NONE" };
  }

  const bar = candles1m[n - 1];
  const prevBar = candles1m[n - 2];
  const prev2Bar = candles1m[n - 3];

  // Min spacing between emitted 1m signals: at least 3 minutes
  if (lastSignalTime !== null && bar.time - lastSignalTime < 3 * 60_000) {
    return { status: "NONE" };
  }

  const atr1m = getLatestAtr(candles1m, 14);
  const atr5m = getLatestAtr(candles5m, 14);
  const ema20_5m = getLatestEma(candles5m, 20);
  if (!atr1m || atr1m <= 0 || !atr5m || atr5m <= 0 || ema20_5m === null) {
    return { status: "NONE" };
  }

  const continuity = check1mContinuityGuard(candles1m, atr1m, 5);
  if (!continuity.ok) return { status: "NONE" };

  const geom = getCandleGeometry(bar);
  if (geom.range <= 0 || geom.bodyRatio < 0.55 || geom.body < 0.35 * atr1m) {
    return { status: "NONE" };
  }

  // Match closed 1m displacement against an active 5m/15m POI
  const enabledPlaybooks = new Set<PlaybookId>(
    strategyOverrides?.enabledPlaybooks && strategyOverrides.enabledPlaybooks.length > 0
      ? strategyOverrides.enabledPlaybooks
      : V5_DEFAULT_PLAYBOOKS
  );

  let matchedPoi: V5ActivePoi | null = null;
  let sweepExtreme = 0;
  let microBosLevel = 0;

  // Prior 3-bar swing (n-4 .. n-2) for micro-BOS and prior 6-bar sweep (n-7 .. n-3) for sweep proof
  let bosHigh3 = -Infinity;
  let bosLow3 = Infinity;
  for (let i = n - 4; i <= n - 2; i++) {
    if (candles1m[i].high > bosHigh3) bosHigh3 = candles1m[i].high;
    if (candles1m[i].low < bosLow3) bosLow3 = candles1m[i].low;
  }
  let sweepRefLow = Infinity;
  let sweepRefHigh = -Infinity;
  for (let i = Math.max(0, n - 8); i <= n - 3; i++) {
    if (candles1m[i].low < sweepRefLow) sweepRefLow = candles1m[i].low;
    if (candles1m[i].high > sweepRefHigh) sweepRefHigh = candles1m[i].high;
  }

  for (const poi of [...activePois].reverse()) {
    if (!enabledPlaybooks.has(poi.playbookId)) continue;
    if (poi.direction === "LONG") {
      if (!geom.isBullish || bar.close <= bosHigh3) continue;
      const tappedPoi =
        Math.min(bar.low, prevBar.low) <= poi.zoneHigh &&
        bar.close >= poi.zoneLow - 0.5 * atr5m;
      const swept1m = Math.min(bar.low, prevBar.low) < sweepRefLow;
      if (tappedPoi && swept1m) {
        matchedPoi = poi;
        sweepExtreme = Math.min(bar.low, prevBar.low, prev2Bar.low);
        microBosLevel = bosHigh3;
        break;
      }
    } else {
      if (!geom.isBearish || bar.close >= bosLow3) continue;
      const tappedPoi =
        Math.max(bar.high, prevBar.high) >= poi.zoneLow &&
        bar.close <= poi.zoneHigh + 0.5 * atr5m;
      const swept1m = Math.max(bar.high, prevBar.high) > sweepRefHigh;
      if (tappedPoi && swept1m) {
        matchedPoi = poi;
        sweepExtreme = Math.max(bar.high, prevBar.high, prev2Bar.high);
        microBosLevel = bosLow3;
        break;
      }
    }
  }

  if (!matchedPoi) return { status: "NONE" };

  const direction = matchedPoi.direction;
  const playbookId = matchedPoi.playbookId;

  // Participation & Exhaustion-Climax Guard on 1m displacement bar
  const participation = evaluateParticipation({
    candles: candles1m,
    direction,
    atr: atr1m,
    lookback: 20,
  });
  if (participation.isExhaustionClimaxBar) {
    return {
      status: "REJECTED",
      candidate: {
        id: `V5_${playbookId}_${instrument}_${direction}_${bar.time}`,
        instrument,
        mode: profile.mode,
        direction,
        armedAt: prevBar.time,
        resolvedAt: bar.time,
        magnetKind: matchedPoi.anchorLabel,
        magnetPrice: matchedPoi.anchorPrice,
        sweepExtreme,
        shiftLevel: microBosLevel,
        session: classification.regime.session,
        htfBias: classification.bias,
        atrRatio: classification.regime.atrRatio,
        slotsElapsed: 1,
        status: "BLOCKED_BY_PSYCHOLOGY_GUARD",
        reasonDetail: `V5 Climax Trap on 1m: ${participation.reason}`,
        playbookId,
        metrics: { psychBlockReason: "PSYCH_CLIMAX_CANDLE_TRAP" },
      },
    };
  }

  // Entry Model Selection
  const v5EntryModel: V5EntryModel =
    strategyOverrides?.v5EntryModel ?? "LIMIT_50_DISPLACEMENT";
  let entry = roundToTick(bar.close, costs.tickSize);
  let entryType: "MARKET" | "LIMIT" = "MARKET";
  let limitExpiryMinutes = 2;

  if (v5EntryModel === "LIMIT_50_DISPLACEMENT") {
    const mid = roundToTick((bar.open + bar.close) / 2, costs.tickSize);
    const valid =
      direction === "LONG" ? sweepExtreme < mid && mid < bar.close : bar.close < mid && mid < sweepExtreme;
    if (!valid) return { status: "NONE" };
    entry = mid;
    entryType = "LIMIT";
    limitExpiryMinutes = 3;
  } else if (v5EntryModel === "LIMIT_1M_FVG") {
    // Causal 3-bar 1m FVG across [n-3, n-2, n-1], falling back to 50% displacement midpoint
    const b0 = candles1m[n - 3];
    const b2 = candles1m[n - 1];
    let limitAnchor = roundToTick((bar.open + bar.close) / 2, costs.tickSize);
    if (direction === "LONG" && b2.low > b0.high) {
      limitAnchor = roundToTick((b0.high + b2.low) / 2, costs.tickSize);
    } else if (direction === "SHORT" && b0.low > b2.high) {
      limitAnchor = roundToTick((b2.high + b0.low) / 2, costs.tickSize);
    }
    const valid =
      direction === "LONG"
        ? sweepExtreme < limitAnchor && limitAnchor < bar.close
        : bar.close < limitAnchor && limitAnchor < sweepExtreme;
    if (!valid) return { status: "NONE" };
    entry = limitAnchor;
    entryType = "LIMIT";
    limitExpiryMinutes = 3;
  }

  const { spread, roundTripCost: effectiveRoundTripCost } = estimateRoundTripCost(
    instrument,
    entry,
    costs,
    liveSpread,
    entryType
  );

  // Cost-aware structural stop loss — reject cleanly rather than distorting stop beyond swing extreme
  const slBuffer =
    instrument === "XAUUSD"
      ? Math.max(0.15 * atr1m, 0.25)
      : Math.max(0.2 * atr1m, 0.1 * effectiveRoundTripCost);
  const stopLoss = roundToTick(
    direction === "LONG" ? sweepExtreme - slBuffer : sweepExtreme + slBuffer,
    costs.tickSize
  );
  const grossRisk = direction === "LONG" ? entry - stopLoss : stopLoss - entry;

  const minStopDist =
    instrument === "XAUUSD"
      ? Math.max(2.0, 5 * effectiveRoundTripCost)
      : Math.max(0.8 * atr1m, 5 * effectiveRoundTripCost);
  const maxStopDist =
    instrument === "XAUUSD"
      ? Math.max(minStopDist + 0.5, Math.min(5.5, 2.5 * atr5m))
      : Math.max(minStopDist + 0.5 * atr5m, 2.5 * atr5m);

  const candidateId = `V5_${playbookId}_${instrument}_${direction}_${bar.time}`;
  const mkCandidate = (
    status: CandidateAuditRecord["status"],
    reasonDetail: string,
    bestNetRR?: number,
    opposingMagnetCount?: number,
    dossierId?: string,
    psychBlockReason?: NonNullable<CandidateAuditRecord["metrics"]>["psychBlockReason"]
  ): CandidateAuditRecord => ({
    id: candidateId,
    instrument,
    mode: profile.mode,
    direction,
    armedAt: prevBar.time,
    resolvedAt: bar.time,
    magnetKind: matchedPoi.anchorLabel,
    magnetPrice: matchedPoi.anchorPrice,
    sweepExtreme,
    shiftLevel: microBosLevel,
    session: classification.regime.session,
    htfBias: classification.bias,
    atrRatio: classification.regime.atrRatio,
    slotsElapsed: 1,
    status,
    reasonDetail,
    playbookId,
    metrics: {
      triggerClose: bar.close,
      bodyRatio: Number(geom.bodyRatio.toFixed(3)),
      grossRisk: Number(grossRisk.toFixed(4)),
      minStopDist: Number(minStopDist.toFixed(4)),
      maxStopDist: Number(maxStopDist.toFixed(4)),
      roundTripCost: Number(effectiveRoundTripCost.toFixed(4)),
      bestNetRR,
      opposingMagnetCount,
      ...(psychBlockReason ? { psychBlockReason } : {}),
    },
    dossierId,
  });

  if (grossRisk <= 0 || grossRisk < minStopDist) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "REJECTED_STOP_TOO_TIGHT",
        `1m structural SL dist ${grossRisk.toFixed(2)} < cost-aware floor ${minStopDist.toFixed(2)}`
      ),
    };
  }
  if (grossRisk > maxStopDist) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "REJECTED_STOP_TOO_WIDE",
        `1m structural SL dist ${grossRisk.toFixed(2)} > cap ${maxStopDist.toFixed(2)}`
      ),
    };
  }

  // Exit Mode & Targets (1:2 - 1:3 R:R)
  const v5ExitMode: V5ExitMode = strategyOverrides?.v5ExitMode ?? "FIXED_2_5R";
  const targetR =
    v5ExitMode === "FIXED_2_0R"
      ? 2.0
      : v5ExitMode === "FIXED_2_5R"
        ? 2.5
        : 3.0;
  const rewardForR = (rMult: number) =>
    (grossRisk + effectiveRoundTripCost) * rMult + effectiveRoundTripCost;

  const chosenTarget = roundToTick(
    direction === "LONG" ? entry + rewardForR(targetR) : entry - rewardForR(targetR),
    costs.tickSize
  );

  let tp1Price: number | undefined;
  let tp1Fraction: number | undefined;
  let runnerBeOffsetR: number | undefined;
  if (v5ExitMode === "SPLIT_1_25_AND_3_0") {
    tp1Price = roundToTick(
      direction === "LONG" ? entry + rewardForR(1.25) : entry - rewardForR(1.25),
      costs.tickSize
    );
    tp1Fraction = 0.5;
    runnerBeOffsetR = 0.05;
  } else if (v5ExitMode === "SPLIT_1_5_AND_3_0") {
    tp1Price = roundToTick(
      direction === "LONG" ? entry + rewardForR(1.5) : entry - rewardForR(1.5),
      costs.tickSize
    );
    tp1Fraction = 0.5;
    runnerBeOffsetR = 0.1;
  }

  const targetLabel =
    v5ExitMode === "SPLIT_1_25_AND_3_0"
      ? "V5 Split 1.25R / 3.0R"
      : v5ExitMode === "SPLIT_1_5_AND_3_0"
        ? "V5 Split 1.50R / 3.0R"
        : `V5 Micro ${targetR.toFixed(1)}R`;

  // Opposing wall check: block if unmitigated opposing HTF magnet blocks TP1 / < 0.85R path
  const wall = evaluateOpposingMagnetWall({
    direction,
    entryPrice: entry,
    grossRisk,
    roundTripCost: effectiveRoundTripCost,
    triggerAtr: atr5m,
    activeMagnets,
  });

  let softMagnetWarning: string | undefined;
  let convictionPenalty = 0;
  if (wall.nearestMagnet && wall.opposingWallDistR !== null) {
    const hardWall = strategyOverrides?.hardBlockOpposingWallR ?? 0.8;
    if (wall.opposingWallDistR < hardWall) {
      return {
        status: "REJECTED",
        candidate: mkCandidate(
          "REJECTED_BLOCKED_BY_OPPOSING_MAGNET",
          `V5 Opposing magnet ${wall.nearestMagnet.kind} only ${wall.opposingWallDistR.toFixed(2)}R away (< ${hardWall.toFixed(2)}R)`,
          wall.opposingWallDistR,
          1
        ),
      };
    }
    if (wall.opposingWallDistR < targetR) {
      softMagnetWarning = `Opposing ${wall.nearestMagnet.kind} at ${wall.opposingWallDistR.toFixed(2)}R (< ${targetR.toFixed(1)}R TP)`;
      convictionPenalty = -6;
    }
  }

  const grossReward = direction === "LONG" ? chosenTarget - entry : entry - chosenTarget;
  const grossRR = grossReward / grossRisk;
  const netRR =
    (grossReward - effectiveRoundTripCost) / (grossRisk + effectiveRoundTripCost);

  const enableGuards = strategyOverrides?.enablePsychologyGuards ?? true;
  const psychResult = psychTracker.evaluateGate({
    nowMs,
    instrument,
    direction,
    entryPrice: entry,
    triggerBar: bar,
    m15Candles: candles5m,
    ema20: ema20_5m,
    atr15m: atr5m,
    adr10,
    currentDayHigh,
    currentDayLow,
    trendStack: classification.trendStackLabel,
    setupArchetype: playbookId,
    reclaimedPriorBoundary: true,
    enableGuards,
    fridayCutoffUtcHour: strategyOverrides?.fridayCutoffUtcHour ?? 17,
  });

  if (!psychResult.allowed) {
    return {
      status: "REJECTED",
      candidate: mkCandidate(
        "BLOCKED_BY_PSYCHOLOGY_GUARD",
        psychResult.detail,
        Number(netRR.toFixed(2)),
        wall.nearestMagnet ? 1 : 0,
        undefined,
        psychResult.reason
      ),
    };
  }

  // Strictly causal RSI(14) divergence bonus (+6 pts) on 1m micro-sweeps
  const rsiDiv =
    strategyOverrides?.enableRsiDivergenceBonus !== false
      ? detectCausalRsiDivergence(candles1m, 40, 2, 2)
      : null;
  const rsiBonus = Boolean(
    rsiDiv &&
      ((direction === "LONG" && rsiDiv.bullishDiv) ||
        (direction === "SHORT" && rsiDiv.bearishDiv))
  );

  const dr15 = computeDealingRangeMetrics(candles15m, entry, 24);
  const { setupGrade, convictionScore, deskRecommendation, gradeReasons } =
    scoreTradeConviction({
      direction,
      bias: classification.bias,
      session: classification.regime.session,
      bodyRatio: geom.bodyRatio,
      netRR,
      atrRatio: classification.regime.atrRatio,
      isExternalSweep: playbookId === "M1_RANGE_SWEEP_RECLAIM",
      entryType,
      isMtfAligned1h15m: playbookId === "M1_TREND_MICRO_PULLBACK",
      dealingRangePos: dr15.drPos,
      ema20DistAtr: psychResult.context.ema20DistAtr,
      adrUsedPct: psychResult.context.adrUsedPct,
      setupArchetype: playbookId,
      mentalState: psychResult.mentalState,
      playbookId,
      executionRegime: classification.executionRegime,
      convictionPenalty,
      softMagnetWarning,
      fairValueSigma: vwapSnap?.distFromFairValueSigma,
      rsiDivergenceBonus: rsiBonus,
      autoApprovePolicy: strategyOverrides?.autoApprovePolicy,
    });

  const fvTag = vwapSnap
    ? `${vwapSnap.fairValueBasis} ${vwapSnap.distFromFairValueSigma >= 0 ? "+" : ""}${vwapSnap.distFromFairValueSigma.toFixed(2)}σ`
    : "FV N/A";
  const notes: string[] = [
    `v5 1m ${playbookId} (${classification.trendStackLabel})`,
    `1m body ${(geom.bodyRatio * 100).toFixed(0)}% • ${v5EntryModel} • ${fvTag} • SL $${grossRisk.toFixed(2)}`,
    `POI ${matchedPoi.anchorLabel} (${matchedPoi.anchorPrice.toFixed(2)}) • ${targetLabel}`,
    `Grade ${setupGrade} (${convictionScore}/100 • ${deskRecommendation})`,
  ];
  if (rsiBonus && rsiDiv) notes.push(`Confluence: ${rsiDiv.detail}`);
  if (softMagnetWarning) notes.push(`Warning: ${softMagnetWarning}`);

  const dossierId = `DOS_V5_${playbookId}_${instrument}_${direction}_${bar.time}`;
  const dossier: TradeDossier = {
    id: dossierId,
    createdAt: bar.time,
    instrument,
    mode: "SCALP",
    direction,
    setupTimeframe: "15m",
    triggerTimeframe: "1m",
    magnetSwept: `${playbookId}:${matchedPoi.anchorLabel}`,
    magnetPrice: roundToTick(matchedPoi.anchorPrice, costs.tickSize),
    htfBias: classification.bias,
    session: classification.regime.session,
    atrRatio: Number((classification.regime.atrRatio ?? 1).toFixed(2)),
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
    entryType,
    limitExpiryMinutes,
    setupGrade,
    convictionScore,
    deskRecommendation,
    gradeReasons,
    setupArchetype: playbookId,
    playbookId,
    executionRegime: classification.executionRegime,
    ...(softMagnetWarning ? { softMagnetWarning } : {}),
    ...(convictionPenalty !== 0 ? { convictionPenalty } : {}),
    ...(vwapSnap
      ? {
          fairValueBasis: vwapSnap.fairValueBasis,
          fairValueSigma: vwapSnap.distFromFairValueSigma,
          fairValueBand: vwapSnap.fairValueBand,
        }
      : {}),
    dealingRangePos: dr15.drPos,
    dealingRangeBucket: dr15.dealingRangeBucket,
    rsiDivergence: rsiBonus && rsiDiv ? rsiDiv.signal : null,
    ...(tp1Price !== undefined ? { tp1Price, tp1Fraction, runnerBeOffsetR } : {}),
    v5ExitMode,
    psychologyContext: {
      ...psychResult.context,
      dealingRangePos: dr15.drPos,
    },
  };

  return {
    status: "SIGNAL",
    poiId: matchedPoi.id,
    dossier,
    candidate: mkCandidate(
      "CONFIRMED_SIGNAL",
      `v5 Confirmed ${direction} ${playbookId} (${v5EntryModel}, ${targetLabel}, Net 1:${netRR.toFixed(2)})`,
      Number(netRR.toFixed(2)),
      wall.nearestMagnet ? 1 : 0,
      dossierId
    ),
  };
}
