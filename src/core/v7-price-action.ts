import {
  estimateRoundTripCost,
  getCandleGeometry,
  getLatestAtr,
  roundToTick,
} from "./indicators";
import {
  computeCorrectedOpposingTarget,
  MarketContextShadowTracker,
  type InternalLevelSnapshot,
} from "./market-context";
import { classifySessionUtc, isXauMarketClosedUtc } from "./regime-gate";
import { isUsMacro0830EtWindowIntl } from "./sim-helpers";
import {
  resolveCostModelForPreset,
  TF_MS,
  type Candle,
  type CostModel,
  type CostPreset,
  type Direction,
  type MarketContextCondition,
  type MarketContextHtfDirection,
  type MarketContextLevelKind,
  type MarketContextLevelLifecycle,
  type PlaybookId,
  type SessionTag,
  type TradeDossier,
  type V7SetupId,
  type V7SignalMetadata,
} from "./types";

const S1_ALLOWED_KINDS = new Set<MarketContextLevelKind>([
  "PWH",
  "PWL",
  "PDH",
  "PDL",
  "H4_SWING_HIGH",
  "H4_SWING_LOW",
  "H1_SWING_HIGH",
  "H1_SWING_LOW",
  "LONDON_HIGH",
  "LONDON_LOW",
  "ASIA_HIGH",
  "ASIA_LOW",
  "EQH",
  "EQL",
  "BROKEN_RES_AS_SUP",
  "BROKEN_SUP_AS_RES",
]);

const S2_ALLOWED_KINDS = new Set<MarketContextLevelKind>([
  "PWH",
  "PWL",
  "PDH",
  "PDL",
  "H4_SWING_HIGH",
  "H4_SWING_LOW",
  "H1_SWING_HIGH",
  "H1_SWING_LOW",
  "LONDON_HIGH",
  "LONDON_LOW",
  "ASIA_HIGH",
  "ASIA_LOW",
  "EQH",
  "EQL",
  "CONSOL_HIGH",
  "CONSOL_LOW",
]);

const S3_ALLOWED_KINDS = new Set<MarketContextLevelKind>([
  "PWH",
  "PWL",
  "PDH",
  "PDL",
  "H4_SWING_HIGH",
  "H4_SWING_LOW",
  "H1_SWING_HIGH",
  "H1_SWING_LOW",
  "LONDON_HIGH",
  "LONDON_LOW",
  "ASIA_HIGH",
  "ASIA_LOW",
  "CONSOL_HIGH",
  "CONSOL_LOW",
]);

export interface V7EngineConfig {
  costModel: CostModel;
  gateCostPreset?: CostPreset;
  minBarCompleteness?: number;
  targetRMultiple?: number;
  minNetRR?: number;
  minStopAtr15m?: number;
  maxStopAtr15m?: number;
  slBufferAtr5m?: number;
  enforceSessionGate?: boolean;
}

export interface V7SignalCandidate {
  id: string;
  setupId: V7SetupId;
  setupName: string;
  playbookId: PlaybookId;
  direction: Direction;
  signalTimeMs: number;
  session: SessionTag;
  intendedEntry: number;
  stopLoss: number;
  takeProfit: number;
  targetLabel: string;
  estimatedRoundTripCost: number;
  grossRR: number;
  netRR: number;
  atr15m: number;
  atr5m: number;
  structuralLevelId: string;
  structuralLevelKind: MarketContextLevelKind;
  structuralLevelPrice: number;
  structuralLevelLifecycle: MarketContextLevelLifecycle;
  priorIndependentTests: number;
  invalidationPrice: number;
  invalidationReason: string;
  entryReason: string;
  confirmationReason: string;
  h4Alignment: "ALIGNED" | "CONFLICTING" | "NEUTRAL" | "INSUFFICIENT_DATA";
  h1Direction: MarketContextHtfDirection;
  m15Condition: MarketContextCondition;
  correctedNearestTargetKind: MarketContextLevelKind | null;
  correctedNearestTargetPrice: number | null;
  correctedAvailableSpaceR: number | null;
  correctedSpaceStatus: "MAPPED" | "UNMAPPED";
  sweepOrBreakoutBarTimeMs: number | null;
  retestOrReclaimBarTimeMs: number | null;
}

export interface V7FunnelCounts {
  detected: number;
  uniqueValid: number;
  approved: number;
  rejectedStopBounds: number;
  rejectedInsufficientRR: number;
  rejectedSessionOrData: number;
  rejectedAcceptedBreakout: number;
  rejectedConsumed: number;
  rejectedNoPriorTest: number;
  rejectedRunaway: number;
  rejectedDuplicateOrCooldown: number;
  rejectedConflictSameBar: number;
  expired: number;
  invalidated: number;
}

export interface V7IngestResult {
  s1: V7SignalCandidate | null;
  s2: V7SignalCandidate | null;
  s3: V7SignalCandidate | null;
  v7: V7SignalCandidate | null;
}

interface ActiveSweepState {
  levelId: string;
  levelKind: MarketContextLevelKind;
  levelPrice: number;
  levelLifecycleAtArm: MarketContextLevelLifecycle;
  priorIndependentTests: number;
  direction: Direction;
  sweepBarTimeMs: number;
  sweepBarIdx5m: number;
  sweepExtreme: number;
  hasStrongSweepWick: boolean;
  consecutiveClosesBeyond: number;
}

interface ActiveBreakoutState {
  levelId: string;
  levelKind: MarketContextLevelKind;
  levelPrice: number;
  levelLifecycleAtArm: MarketContextLevelLifecycle;
  priorIndependentTests: number;
  direction: Direction;
  breakoutBarTimeMs: number;
  breakoutBarIdx5m: number;
  consecutiveClosesInside: number;
  retestSeen: boolean;
  retestBarTimeMs: number | null;
  retestExtreme: number | null;
}

function computeH4Alignment(
  direction: Direction,
  h4Dir: MarketContextHtfDirection
): "ALIGNED" | "CONFLICTING" | "NEUTRAL" | "INSUFFICIENT_DATA" {
  if (h4Dir === "UNCLEAR") return "INSUFFICIENT_DATA";
  if (h4Dir === "RANGE") return "NEUTRAL";
  if (direction === "LONG") return h4Dir === "BULLISH" ? "ALIGNED" : "CONFLICTING";
  return h4Dir === "BEARISH" ? "ALIGNED" : "CONFLICTING";
}

function emptyFunnel(): V7FunnelCounts {
  return {
    detected: 0,
    uniqueValid: 0,
    approved: 0,
    rejectedStopBounds: 0,
    rejectedInsufficientRR: 0,
    rejectedSessionOrData: 0,
    rejectedAcceptedBreakout: 0,
    rejectedConsumed: 0,
    rejectedNoPriorTest: 0,
    rejectedRunaway: 0,
    rejectedDuplicateOrCooldown: 0,
    rejectedConflictSameBar: 0,
    expired: 0,
    invalidated: 0,
  };
}

function pruneSet(set: Set<string>, maxSize = 500): void {
  while (set.size > maxSize) {
    const first = set.values().next().value;
    if (first === undefined) break;
    set.delete(first);
  }
}

function pruneMap<K, V>(map: Map<K, V>, maxSize = 500): void {
  while (map.size > maxSize) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}

/**
 * Check if UTC timestamp is inside the frozen Phase 08 active XAUUSD session window
 * (06:30-17:30 UTC, excluding CME/weekend closed & DST-exact 08:25-08:45 ET macro guard).
 */
export function isWithinV7ActiveSession(timestampMs: number): boolean {
  if (isXauMarketClosedUtc(timestampMs)) return false;
  if (isUsMacro0830EtWindowIntl(timestampMs)) return false;
  const d = new Date(timestampMs);
  const minsUtc = d.getUTCHours() * 60 + d.getUTCMinutes();
  // 06:30 UTC (390) .. 17:30 UTC (1050)
  return minsUtc >= 390 && minsUtc < 1050;
}

/**
 * Pure, causal, zero-IO Phase 08 engine implementing:
 * - S1: Tested-Level Trend Pullback
 * - S2: Liquidity Sweep / Failed Breakout
 * - S3: Confirmed Breakout & Retest (research-only, strictly excluded from V7)
 * - V7: Deterministic combined stream (S1 + S2, tie-breaker S2 > S1, conflict drops both)
 */
export class V7PriceActionEngine {
  private readonly cfg: Required<
    Pick<
      V7EngineConfig,
      | "minBarCompleteness"
      | "targetRMultiple"
      | "minNetRR"
      | "minStopAtr15m"
      | "maxStopAtr15m"
      | "slBufferAtr5m"
      | "enforceSessionGate"
    >
  > & { costModel: CostModel; gateCostModel: CostModel };

  private readonly tracker: MarketContextShadowTracker;
  private lastBucket5m: number | null = null;
  private pre5mLevels: InternalLevelSnapshot[] = [];
  private pre5mAtr15m = 2.0;
  private lastSeenClosed5mCount = 0;

  // Bounded state maps
  private readonly activeSweeps = new Map<string, ActiveSweepState>();
  private readonly activeBreakouts = new Map<string, ActiveBreakoutState>();
  private readonly s1CooldownByKey = new Map<string, number>(); // key -> last barIdx5m
  private readonly s2CooldownByLevel = new Map<string, number>(); // levelId -> last sweep barIdx5m
  private readonly emittedEventIds = new Set<string>();
  // Track consecutive closes beyond each level strictly from closed 5m bars for S3
  private readonly s3BeyondCount = new Map<string, { dir: Direction; count: number; levelPrice: number }>();

  public readonly funnels: Record<"S1" | "S2" | "S3" | "V7", V7FunnelCounts> = {
    S1: emptyFunnel(),
    S2: emptyFunnel(),
    S3: emptyFunnel(),
    V7: emptyFunnel(),
  };

  constructor(config: V7EngineConfig) {
    const gateCostModel = config.gateCostPreset
      ? resolveCostModelForPreset("XAUUSD", config.gateCostPreset)
      : config.costModel;
    this.cfg = {
      costModel: config.costModel,
      gateCostModel,
      minBarCompleteness: config.minBarCompleteness ?? 0.75,
      targetRMultiple: config.targetRMultiple ?? 1.25,
      minNetRR: config.minNetRR ?? 1.05,
      minStopAtr15m: config.minStopAtr15m ?? 0.35,
      maxStopAtr15m: config.maxStopAtr15m ?? 2.4,
      slBufferAtr5m: config.slBufferAtr5m ?? 0.15,
      enforceSessionGate: config.enforceSessionGate ?? true,
    };
    this.tracker = new MarketContextShadowTracker("XAUUSD");
  }

  /**
   * Read-only snapshot of pre-5m levels captured before the current 5m candle opened.
   * Exposed solely for strict causal unit-test verification.
   */
  getPre5mLevelsForAudit(): readonly InternalLevelSnapshot[] {
    return this.pre5mLevels;
  }

  /**
   * Stream a single closed canonical 1m candle strictly chronologically.
   */
  ingest1m(bar: Candle): V7IngestResult {
    const empty: V7IngestResult = { s1: null, s2: null, s3: null, v7: null };
    const bucket5m = Math.floor(bar.time / TF_MS["5m"]) * TF_MS["5m"];

    // Capture strict pre-bar level snapshot BEFORE the first 1m bar of this 5m bucket is ingested
    if (this.lastBucket5m === null || bucket5m !== this.lastBucket5m) {
      this.pre5mLevels = this.tracker.getActiveInternalLevelsSnapshot();
      this.pre5mAtr15m = this.tracker.getCurrentAtr15m();
      this.lastBucket5m = bucket5m;
    }

    this.tracker.ingest1m(bar);

    const closed5mCount = this.tracker.getClosed5mCount();
    if (closed5mCount <= this.lastSeenClosed5mCount) {
      return empty;
    }
    this.lastSeenClosed5mCount = closed5mCount;

    const m5 = this.tracker.getClosedCandles("5m");
    const m15 = this.tracker.getClosedCandles("15m");
    const h1 = this.tracker.getClosedCandles("1h");
    if (m5.length < 16 || m15.length < 16 || h1.length < 8) {
      return empty;
    }

    const lastM5 = m5[m5.length - 1];
    const prevM5 = m5[m5.length - 2];
    const closeTimeMs = lastM5.time + TF_MS["5m"];
    if (
      lastM5.completeness !== undefined &&
      lastM5.completeness < this.cfg.minBarCompleteness
    ) {
      return empty;
    }

    const atr15m = Math.max(getLatestAtr(m15, 14) ?? this.pre5mAtr15m, 0.25);
    const atr5m = Math.max(getLatestAtr(m5, 14) ?? atr15m * 0.55, 0.25);
    const ctxSnap = this.tracker.getSnapshot(lastM5.close, null);
    const session = classifySessionUtc(closeTimeMs);
    const inActiveSession = !this.cfg.enforceSessionGate || isWithinV7ActiveSession(closeTimeMs);

    // Strictly pre-existing levels confirmed BEFORE this 5m bar opened
    const eligiblePreLevels = this.pre5mLevels.filter(
      (l) => l.lifecycle !== "INVALIDATED" && l.confirmedAt <= lastM5.time
    );

    const s1 = this.evaluateS1({
      lastM5,
      prevM5,
      m15,
      atr15m,
      atr5m,
      closeTimeMs,
      closed5mCount,
      session,
      inActiveSession,
      preLevels: eligiblePreLevels,
      ctxSnap,
    });

    const s2 = this.evaluateS2({
      lastM5,
      prevM5,
      atr15m,
      atr5m,
      closeTimeMs,
      closed5mCount,
      session,
      inActiveSession,
      preLevels: eligiblePreLevels,
      ctxSnap,
    });

    const s3 = this.evaluateS3({
      lastM5,
      prevM5,
      atr15m,
      atr5m,
      closeTimeMs,
      closed5mCount,
      session,
      inActiveSession,
      preLevels: eligiblePreLevels,
      ctxSnap,
    });

    // Deterministic V7 combination (S1 + S2 ONLY; S3 strictly excluded)
    let v7: V7SignalCandidate | null = null;
    if (s1 && s2) {
      if (s1.direction !== s2.direction) {
        this.funnels.V7.detected += 1;
        this.funnels.V7.rejectedConflictSameBar += 1;
        v7 = null;
      } else {
        this.funnels.V7.detected += 1;
        this.funnels.V7.uniqueValid += 1;
        this.funnels.V7.approved += 1;
        // Pre-registered tie-breaker: S2 > S1
        v7 = s2;
      }
    } else if (s2) {
      this.funnels.V7.detected += 1;
      this.funnels.V7.uniqueValid += 1;
      this.funnels.V7.approved += 1;
      v7 = s2;
    } else if (s1) {
      this.funnels.V7.detected += 1;
      this.funnels.V7.uniqueValid += 1;
      this.funnels.V7.approved += 1;
      v7 = s1;
    }

    return { s1, s2, s3, v7 };
  }

  private buildCandidate(params: {
    setupId: V7SetupId;
    setupName: string;
    playbookId: PlaybookId;
    direction: Direction;
    signalTimeMs: number;
    session: SessionTag;
    entryPrice: number;
    stopLossRaw: number;
    atr15m: number;
    atr5m: number;
    level: InternalLevelSnapshot;
    invalidationPrice: number;
    invalidationReason: string;
    entryReason: string;
    confirmationReason: string;
    h4Dir: MarketContextHtfDirection;
    h1Dir: MarketContextHtfDirection;
    m15Condition: MarketContextCondition;
    sweepOrBreakoutBarTimeMs: number | null;
    retestOrReclaimBarTimeMs: number | null;
    eventKey: string;
    funnel: V7FunnelCounts;
  }): V7SignalCandidate | null {
    const tickSize = this.cfg.costModel.tickSize || 0.01;
    const isLong = params.direction === "LONG";
    const entry = roundToTick(params.entryPrice, tickSize);
    const stopLoss = roundToTick(params.stopLossRaw, tickSize);
    const grossRisk = isLong ? entry - stopLoss : stopLoss - entry;

    const minStopDist = this.cfg.minStopAtr15m * params.atr15m;
    const maxStopDist = this.cfg.maxStopAtr15m * params.atr15m;
    if (grossRisk <= 0 || grossRisk < minStopDist || grossRisk > maxStopDist) {
      params.funnel.rejectedStopBounds += 1;
      return null;
    }

    const execCost = estimateRoundTripCost(
      "XAUUSD",
      entry,
      this.cfg.costModel,
      undefined,
      "MARKET"
    ).roundTripCost;
    const gateCost = estimateRoundTripCost(
      "XAUUSD",
      entry,
      this.cfg.gateCostModel,
      undefined,
      "MARKET"
    ).roundTripCost;

    // Fixed comparable 1.25R Net-equivalent gross target (no SL/TP optimization)
    const grossReward = (grossRisk + gateCost) * this.cfg.targetRMultiple + gateCost;
    const takeProfit = roundToTick(
      isLong ? entry + grossReward : entry - grossReward,
      tickSize
    );
    const grossRR = grossReward / grossRisk;
    const netRR = (grossReward - gateCost) / (grossRisk + gateCost);
    if (netRR < this.cfg.minNetRR) {
      params.funnel.rejectedInsufficientRR += 1;
      return null;
    }

    // Corrected opposing target space (strictly informational in Phase 08 — NO rejection enforced)
    const corrected = computeCorrectedOpposingTarget({
      levels: this.pre5mLevels,
      direction: params.direction,
      entryPrice: entry,
      riskDist: grossRisk,
      atr15m: params.atr15m,
      triggerLevelId: params.level.id,
      triggerLevelPrice: params.level.price,
    });

    if (this.emittedEventIds.has(params.eventKey)) {
      params.funnel.rejectedDuplicateOrCooldown += 1;
      return null;
    }
    this.emittedEventIds.add(params.eventKey);
    pruneSet(this.emittedEventIds, 500);

    params.funnel.uniqueValid += 1;
    params.funnel.approved += 1;

    return {
      id: params.eventKey,
      setupId: params.setupId,
      setupName: params.setupName,
      playbookId: params.playbookId,
      direction: params.direction,
      signalTimeMs: params.signalTimeMs,
      session: params.session,
      intendedEntry: entry,
      stopLoss,
      takeProfit,
      targetLabel: `V7_${params.setupId}_${this.cfg.targetRMultiple.toFixed(2)}R`,
      estimatedRoundTripCost: Number(execCost.toFixed(4)),
      grossRR: Number(grossRR.toFixed(2)),
      netRR: Number(netRR.toFixed(2)),
      atr15m: Number(params.atr15m.toFixed(2)),
      atr5m: Number(params.atr5m.toFixed(2)),
      structuralLevelId: params.level.id,
      structuralLevelKind: params.level.kind,
      structuralLevelPrice: Number(params.level.price.toFixed(2)),
      structuralLevelLifecycle: params.level.lifecycle,
      priorIndependentTests: params.level.independentTests,
      invalidationPrice: roundToTick(params.invalidationPrice, tickSize),
      invalidationReason: params.invalidationReason,
      entryReason: params.entryReason,
      confirmationReason: params.confirmationReason,
      h4Alignment: computeH4Alignment(params.direction, params.h4Dir),
      h1Direction: params.h1Dir,
      m15Condition: params.m15Condition,
      correctedNearestTargetKind: corrected.target?.kind ?? null,
      correctedNearestTargetPrice: corrected.target?.price ?? null,
      correctedAvailableSpaceR: corrected.spaceR,
      correctedSpaceStatus: corrected.status,
      sweepOrBreakoutBarTimeMs: params.sweepOrBreakoutBarTimeMs,
      retestOrReclaimBarTimeMs: params.retestOrReclaimBarTimeMs,
    };
  }

  /**
   * S1: Tested-Level Trend Pullback
   * - Requires closed 1H directional swing structure (HH_HL for LONG, LH_LL for SHORT)
   * - Requires pre-existing confirmed level with independentTests >= 1 AND TESTED/RETESTED
   *   strictly BEFORE the current 5m bar opened (trigger bar NEVER self-qualifies TESTED!)
   * - Requires controlled 15M pullback into zone within last 6 closed 15M bars
   * - Requires closed 5M touch + close back on trend side + rejection/body + local structural recovery
   */
  private evaluateS1(params: {
    lastM5: Candle;
    prevM5: Candle;
    m15: readonly Candle[];
    atr15m: number;
    atr5m: number;
    closeTimeMs: number;
    closed5mCount: number;
    session: SessionTag;
    inActiveSession: boolean;
    preLevels: readonly InternalLevelSnapshot[];
    ctxSnap: ReturnType<MarketContextShadowTracker["getSnapshot"]>;
  }): V7SignalCandidate | null {
    const {
      lastM5,
      prevM5,
      m15,
      atr15m,
      atr5m,
      closeTimeMs,
      closed5mCount,
      session,
      inActiveSession,
      preLevels,
      ctxSnap,
    } = params;
    const h1Dir = ctxSnap.h1Structure.direction;
    const h1Pattern = ctxSnap.h1Structure.pattern;
    if (h1Dir !== "BULLISH" && h1Dir !== "BEARISH") return null;
    if (h1Pattern !== "HH_HL" && h1Pattern !== "LH_LL") return null;
    const direction: Direction = h1Dir === "BULLISH" ? "LONG" : "SHORT";
    const isLong = direction === "LONG";

    // Reject if 1H pattern mismatches direction
    if ((isLong && h1Pattern !== "HH_HL") || (!isLong && h1Pattern !== "LH_LL")) return null;

    // Controlled pullback depth check when 1H impulse leg is known
    const impulseHi = ctxSnap.h1Structure.lastConfirmedHigh;
    const impulseLo = ctxSnap.h1Structure.lastConfirmedLow;
    if (impulseHi !== null && impulseLo !== null && impulseHi > impulseLo) {
      const leg = impulseHi - impulseLo;
      const depth = isLong ? (impulseHi - lastM5.close) / leg : (lastM5.close - impulseLo) / leg;
      if (depth > 0.85 || depth < 0) return null;
    }

    const touchTol = 0.35 * atr15m;
    const breakTol = 0.35 * atr15m;
    const recentM15 = m15.slice(-6);

    const g = getCandleGeometry(lastM5);
    if (g.range <= 0) return null;
    const closeLoc = (lastM5.close - lastM5.low) / g.range;
    const lowerWick = (Math.min(lastM5.open, lastM5.close) - lastM5.low) / g.range;
    const upperWick = (lastM5.high - Math.max(lastM5.open, lastM5.close)) / g.range;

    const favReject = isLong
      ? (lowerWick >= 0.25 || (lastM5.close > lastM5.open && g.bodyRatio >= 0.45)) && closeLoc >= 0.55
      : (upperWick >= 0.25 || (lastM5.close < lastM5.open && g.bodyRatio >= 0.45)) && closeLoc <= 0.45;
    if (!favReject) return null;

    const prevBodyHigh = Math.max(prevM5.open, prevM5.close);
    const prevBodyLow = Math.min(prevM5.open, prevM5.close);
    const recoveredLocal = isLong
      ? lastM5.close > prevBodyHigh || lastM5.close > prevM5.high
      : lastM5.close < prevBodyLow || lastM5.close < prevM5.low;
    if (!recoveredLocal) return null;

    const candidates = preLevels.filter((lvl) => {
      if (!S1_ALLOWED_KINDS.has(lvl.kind)) return false;
      if (lvl.lifecycle === "CONSUMED" || lvl.lifecycle === "INVALIDATED") return false;
      // Strict role alignment: support for LONG, resistance for SHORT
      if (isLong && lvl.side !== "SUPPORT") return false;
      if (!isLong && lvl.side !== "RESISTANCE") return false;
      // Prior independent test MUST already exist strictly before this 5m bar opened
      const hasPriorTest =
        lvl.independentTests >= 1 &&
        (lvl.lifecycle === "TESTED" || lvl.lifecycle === "RETESTED");
      if (!hasPriorTest) return false;
      return true;
    });

    if (candidates.length === 0) return null;

    // Sort closest to current price
    candidates.sort((a, b) => Math.abs(a.price - lastM5.close) - Math.abs(b.price - lastM5.close));

    for (const lvl of candidates) {
      // Trigger 5m bar must touch/retest zone and close back on trend side
      const m5Touched = isLong
        ? lastM5.low <= lvl.price + touchTol && lastM5.low >= lvl.price - breakTol
        : lastM5.high >= lvl.price - touchTol && lastM5.high <= lvl.price + breakTol;
      const closedTrendSide = isLong
        ? lastM5.close > lvl.price
        : lastM5.close < lvl.price;
      if (!m5Touched || !closedTrendSide) continue;

      // Controlled 15M pullback into zone without decisive break beyond invalidation
      const m15PulledBack = recentM15.some((b) =>
        isLong
          ? b.low <= lvl.price + touchTol && b.close >= lvl.price - breakTol
          : b.high >= lvl.price - touchTol && b.close <= lvl.price + breakTol
      );
      if (!m15PulledBack) continue;

      this.funnels.S1.detected += 1;

      if (!inActiveSession) {
        this.funnels.S1.rejectedSessionOrData += 1;
        return null;
      }

      const coolKey = `${lvl.id}_${direction}`;
      const lastCoolIdx = this.s1CooldownByKey.get(coolKey);
      if (lastCoolIdx !== undefined && closed5mCount - lastCoolIdx < 6) {
        this.funnels.S1.rejectedDuplicateOrCooldown += 1;
        continue;
      }

      const invalidationPrice = isLong
        ? Math.min(lastM5.low, prevM5.low, lvl.zoneLow)
        : Math.max(lastM5.high, prevM5.high, lvl.zoneHigh);
      const stopLossRaw = isLong
        ? invalidationPrice - this.cfg.slBufferAtr5m * atr5m
        : invalidationPrice + this.cfg.slBufferAtr5m * atr5m;

      const built = this.buildCandidate({
        setupId: "S1",
        setupName: "Tested-Level Trend Pullback",
        playbookId: "V7_TESTED_PULLBACK",
        direction,
        signalTimeMs: closeTimeMs,
        session,
        entryPrice: lastM5.close,
        stopLossRaw,
        atr15m,
        atr5m,
        level: lvl,
        invalidationPrice,
        invalidationReason: `Closed 5M breaks beyond ${lvl.kind} (${invalidationPrice.toFixed(2)}) or 1H structure flips`,
        entryReason: `1H ${h1Dir} (${h1Pattern}) pullback into prior-tested ${lvl.kind} (${lvl.independentTests} prior test(s))`,
        confirmationReason: `Closed 5M rejection & local recovery (${isLong ? `close>${prevBodyHigh.toFixed(2)}` : `close<${prevBodyLow.toFixed(2)}`}, body ${(g.bodyRatio * 100).toFixed(0)}%, closeLoc ${(closeLoc * 100).toFixed(0)}%)`,
        h4Dir: ctxSnap.h4Structure.direction,
        h1Dir,
        m15Condition: ctxSnap.m15Context.condition,
        sweepOrBreakoutBarTimeMs: null,
        retestOrReclaimBarTimeMs: lastM5.time,
        eventKey: `V7_S1_${direction}_${lvl.id}_${lastM5.time}`,
        funnel: this.funnels.S1,
      });

      if (built) {
        this.s1CooldownByKey.set(coolKey, closed5mCount);
        pruneMap(this.s1CooldownByKey, 300);
        return built;
      }
      return null;
    }

    return null;
  }

  /**
   * S2: Liquidity Sweep / Failed Breakout
   * - Distinguishes wick penetration (arm only), accepted breakout (2+ closes beyond -> reject),
   *   consumed liquidity (reject), and genuine reclaim (close strictly back inside within 4 bars +
   *   rejection wick + local 5M micro-structure recovery).
   */
  private evaluateS2(params: {
    lastM5: Candle;
    prevM5: Candle;
    atr15m: number;
    atr5m: number;
    closeTimeMs: number;
    closed5mCount: number;
    session: SessionTag;
    inActiveSession: boolean;
    preLevels: readonly InternalLevelSnapshot[];
    ctxSnap: ReturnType<MarketContextShadowTracker["getSnapshot"]>;
  }): V7SignalCandidate | null {
    const {
      lastM5,
      prevM5,
      atr15m,
      atr5m,
      closeTimeMs,
      closed5mCount,
      session,
      inActiveSession,
      preLevels,
      ctxSnap,
    } = params;

    const sweepMin = 0.05 * atr5m;
    const breakMargin = 0.1 * atr5m;
    const extBreakTol = 0.25 * atr5m;
    const g = getCandleGeometry(lastM5);
    const closeLoc = g.range > 0 ? (lastM5.close - lastM5.low) / g.range : 0.5;
    const lowerWick = g.range > 0 ? (Math.min(lastM5.open, lastM5.close) - lastM5.low) / g.range : 0;
    const upperWick = g.range > 0 ? (lastM5.high - Math.max(lastM5.open, lastM5.close)) / g.range : 0;
    const prevMid = (prevM5.open + prevM5.close) / 2;

    const preById = new Map<string, InternalLevelSnapshot>();
    for (const lvl of preLevels) preById.set(lvl.id, lvl);

    // 1. Advance existing armed sweep states strictly causally
    let triggered: V7SignalCandidate | null = null;
    for (const [levelId, st] of [...this.activeSweeps.entries()]) {
      const elapsed = closed5mCount - st.sweepBarIdx5m;
      if (elapsed > 4) {
        this.funnels.S2.expired += 1;
        this.activeSweeps.delete(levelId);
        continue;
      }

      const isLong = st.direction === "LONG";
      const closedBeyond = isLong
        ? lastM5.close < st.levelPrice - breakMargin
        : lastM5.close > st.levelPrice + breakMargin;
      const closedInside = isLong
        ? lastM5.close > st.levelPrice
        : lastM5.close < st.levelPrice;
      const brokeSweepExtreme = isLong
        ? lastM5.low < st.sweepExtreme - extBreakTol && lastM5.close < st.sweepExtreme
        : lastM5.high > st.sweepExtreme + extBreakTol && lastM5.close > st.sweepExtreme;

      if (brokeSweepExtreme) {
        this.funnels.S2.invalidated += 1;
        this.activeSweeps.delete(levelId);
        continue;
      }

      if (closedBeyond) {
        st.consecutiveClosesBeyond += 1;
        if (st.consecutiveClosesBeyond >= 2) {
          this.funnels.S2.rejectedAcceptedBreakout += 1;
          this.activeSweeps.delete(levelId);
        }
        continue;
      }
      st.consecutiveClosesBeyond = 0;

      // Update extreme if wick extended modestly before reclaim
      if (isLong) st.sweepExtreme = Math.min(st.sweepExtreme, lastM5.low);
      else st.sweepExtreme = Math.max(st.sweepExtreme, lastM5.high);

      const curWickStrong = isLong ? lowerWick >= 0.3 : upperWick >= 0.3;
      if (curWickStrong) st.hasStrongSweepWick = true;

      if (closedInside && !triggered) {
        const curSnap = preById.get(levelId);
        if (curSnap && curSnap.lifecycle === "CONSUMED") {
          this.funnels.S2.rejectedConsumed += 1;
          this.activeSweeps.delete(levelId);
          continue;
        }

        const localRecovery = isLong
          ? closeLoc >= 0.55 && lastM5.close > lastM5.open && lastM5.close > prevMid
          : closeLoc <= 0.45 && lastM5.close < lastM5.open && lastM5.close < prevMid;

        if (st.hasStrongSweepWick && localRecovery) {
          this.funnels.S2.detected += 1;
          if (!inActiveSession) {
            this.funnels.S2.rejectedSessionOrData += 1;
            this.activeSweeps.delete(levelId);
            continue;
          }

          const lvlRef: InternalLevelSnapshot = curSnap ?? {
            id: st.levelId,
            kind: st.levelKind,
            originSide: isLong ? "LOW" : "HIGH",
            side: isLong ? "SUPPORT" : "RESISTANCE",
            price: st.levelPrice,
            zoneLow: st.levelPrice - 0.15 * atr15m,
            zoneHigh: st.levelPrice + 0.15 * atr15m,
            originTf: "15m",
            lifecycle: st.levelLifecycleAtArm,
            createdAt: st.sweepBarTimeMs,
            confirmedAt: st.sweepBarTimeMs - TF_MS["5m"],
            independentTests: st.priorIndependentTests,
            lastTestBarIdx5m: st.sweepBarIdx5m,
            closesBeyond: 0,
            consecutiveClosesBeyond: 0,
            sweptAt: st.sweepBarTimeMs,
            brokenAt: null,
            previousReactions: ["PENETRATED"],
          };

          const stopLossRaw = isLong
            ? st.sweepExtreme - this.cfg.slBufferAtr5m * atr5m
            : st.sweepExtreme + this.cfg.slBufferAtr5m * atr5m;

          const built = this.buildCandidate({
            setupId: "S2",
            setupName: "Liquidity Sweep / Failed Breakout",
            playbookId: "V7_LIQUIDITY_SWEEP",
            direction: st.direction,
            signalTimeMs: closeTimeMs,
            session,
            entryPrice: lastM5.close,
            stopLossRaw,
            atr15m,
            atr5m,
            level: lvlRef,
            invalidationPrice: st.sweepExtreme,
            invalidationReason: `Price accepts beyond sweep extreme (${st.sweepExtreme.toFixed(2)}) or 2 consecutive closes beyond ${st.levelKind}`,
            entryReason: `Sweep & genuine reclaim of ${st.levelKind} (${st.levelPrice.toFixed(2)}, sweep extreme ${st.sweepExtreme.toFixed(2)})`,
            confirmationReason: `Closed reclaim inside ${st.levelKind} with rejection wick & local recovery (closeLoc ${(closeLoc * 100).toFixed(0)}%, ${elapsed} bar(s) post-sweep)`,
            h4Dir: ctxSnap.h4Structure.direction,
            h1Dir: ctxSnap.h1Structure.direction,
            m15Condition: ctxSnap.m15Context.condition,
            sweepOrBreakoutBarTimeMs: st.sweepBarTimeMs,
            retestOrReclaimBarTimeMs: lastM5.time,
            eventKey: `V7_S2_${st.direction}_${st.levelId}_${st.sweepBarTimeMs}`,
            funnel: this.funnels.S2,
          });
          this.s2CooldownByLevel.set(st.levelId, st.sweepBarIdx5m);
          pruneMap(this.s2CooldownByLevel, 300);
          this.activeSweeps.delete(levelId);
          if (built) triggered = built;
        }
      }
    }

    // 2. Detect NEW wick penetrations strictly against pre-existing unconsumed levels
    //    (A wick penetration arms a sweep state; single-bar reclaim ALSO requires strong rejection +
    //     recovery on the same bar only if strictly reclaiming inside — NEVER wick-only entry!)
    for (const lvl of preLevels) {
      if (!S2_ALLOWED_KINDS.has(lvl.kind)) continue;
      if (lvl.lifecycle === "CONSUMED" || lvl.lifecycle === "INVALIDATED") continue;
      if (this.activeSweeps.has(lvl.id)) continue;

      const lastSweepIdx = this.s2CooldownByLevel.get(lvl.id);
      if (lastSweepIdx !== undefined && closed5mCount - lastSweepIdx < 6) continue;

      const isSupport = lvl.side === "SUPPORT";
      const sweptLow = isSupport && lastM5.low < lvl.price - sweepMin;
      const sweptHigh = !isSupport && lastM5.high > lvl.price + sweepMin;
      if (!sweptLow && !sweptHigh) continue;

      const direction: Direction = sweptLow ? "LONG" : "SHORT";
      const isLong = direction === "LONG";
      const closedBeyond = isLong
        ? lastM5.close < lvl.price - breakMargin
        : lastM5.close > lvl.price + breakMargin;
      const closedInside = isLong ? lastM5.close > lvl.price : lastM5.close < lvl.price;
      const sweepExtreme = isLong ? lastM5.low : lastM5.high;
      const strongWick = isLong ? lowerWick >= 0.3 : upperWick >= 0.3;

      // Single-bar genuine sweep + reclaim + local recovery
      const singleBarReclaim =
        closedInside &&
        strongWick &&
        !triggered &&
        (isLong
          ? closeLoc >= 0.55 && lastM5.close > lastM5.open && lastM5.close > prevMid
          : closeLoc <= 0.45 && lastM5.close < lastM5.open && lastM5.close < prevMid);

      if (singleBarReclaim) {
        this.funnels.S2.detected += 1;
        if (!inActiveSession) {
          this.funnels.S2.rejectedSessionOrData += 1;
          continue;
        }
        const stopLossRaw = isLong
          ? sweepExtreme - this.cfg.slBufferAtr5m * atr5m
          : sweepExtreme + this.cfg.slBufferAtr5m * atr5m;
        const built = this.buildCandidate({
          setupId: "S2",
          setupName: "Liquidity Sweep / Failed Breakout",
          playbookId: "V7_LIQUIDITY_SWEEP",
          direction,
          signalTimeMs: closeTimeMs,
          session,
          entryPrice: lastM5.close,
          stopLossRaw,
          atr15m,
          atr5m,
          level: lvl,
          invalidationPrice: sweepExtreme,
          invalidationReason: `Price accepts beyond sweep extreme (${sweepExtreme.toFixed(2)}) or 2 consecutive closes beyond ${lvl.kind}`,
          entryReason: `Single-bar sweep & reclaim of ${lvl.kind} (${lvl.price.toFixed(2)}, sweep extreme ${sweepExtreme.toFixed(2)})`,
          confirmationReason: `Closed reclaim inside ${lvl.kind} with rejection wick ${(Math.max(isLong ? lowerWick : upperWick, 0) * 100).toFixed(0)}% & local recovery (closeLoc ${(closeLoc * 100).toFixed(0)}%)`,
          h4Dir: ctxSnap.h4Structure.direction,
          h1Dir: ctxSnap.h1Structure.direction,
          m15Condition: ctxSnap.m15Context.condition,
          sweepOrBreakoutBarTimeMs: lastM5.time,
          retestOrReclaimBarTimeMs: lastM5.time,
          eventKey: `V7_S2_${direction}_${lvl.id}_${lastM5.time}`,
          funnel: this.funnels.S2,
        });
        this.s2CooldownByLevel.set(lvl.id, closed5mCount);
        pruneMap(this.s2CooldownByLevel, 300);
        if (built) triggered = built;
      } else {
        // Arm sweep candidate to wait for genuine reclaim within max 4 closed 5M bars
        this.activeSweeps.set(lvl.id, {
          levelId: lvl.id,
          levelKind: lvl.kind,
          levelPrice: lvl.price,
          levelLifecycleAtArm: lvl.lifecycle,
          priorIndependentTests: lvl.independentTests,
          direction,
          sweepBarTimeMs: lastM5.time,
          sweepBarIdx5m: closed5mCount,
          sweepExtreme,
          hasStrongSweepWick: strongWick,
          consecutiveClosesBeyond: closedBeyond ? 1 : 0,
        });
        pruneMap(this.activeSweeps, 100);
      }
    }

    return triggered;
  }

  /**
   * S3: Confirmed Breakout & Retest (Research-Only — strictly excluded from V7!)
   * - Uses frozen Phase 07 accepted breakout definition: 2 consecutive closed 5M bars strictly beyond boundary +/- 0.10*atr5m
   * - Enforces strict separation: retestBarTime > breakoutBarTime (breakout candle can NEVER retest itself!)
   * - Rejects runaway moves (> 2.20*atr15m beyond boundary before retest)
   * - Invalidates on 2 consecutive closes back inside (>0.10*atr5m) or 1 close deep inside (>0.35*atr5m)
   */
  private evaluateS3(params: {
    lastM5: Candle;
    prevM5: Candle;
    atr15m: number;
    atr5m: number;
    closeTimeMs: number;
    closed5mCount: number;
    session: SessionTag;
    inActiveSession: boolean;
    preLevels: readonly InternalLevelSnapshot[];
    ctxSnap: ReturnType<MarketContextShadowTracker["getSnapshot"]>;
  }): V7SignalCandidate | null {
    const {
      lastM5,
      prevM5,
      atr15m,
      atr5m,
      closeTimeMs,
      closed5mCount,
      session,
      inActiveSession,
      preLevels,
      ctxSnap,
    } = params;

    const breakMargin = 0.1 * atr5m;
    const retestTol = 0.3 * atr5m;
    const wickInsideTol = 0.25 * atr5m;
    const deepInsideTol = 0.35 * atr5m;
    const runawayDist = 2.2 * atr15m;
    const g = getCandleGeometry(lastM5);
    const closeLoc = g.range > 0 ? (lastM5.close - lastM5.low) / g.range : 0.5;

    let triggered: V7SignalCandidate | null = null;

    // 1. Advance active accepted breakouts (STRICTLY retestBarTime > breakoutBarTime!)
    for (const [key, bo] of [...this.activeBreakouts.entries()]) {
      const elapsed = closed5mCount - bo.breakoutBarIdx5m;
      if (elapsed > 12) {
        this.funnels.S3.expired += 1;
        this.activeBreakouts.delete(key);
        continue;
      }

      const isLong = bo.direction === "LONG";
      // Never allow breakout candle itself to retest
      if (lastM5.time <= bo.breakoutBarTimeMs) continue;

      const distBeyond = isLong ? lastM5.close - bo.levelPrice : bo.levelPrice - lastM5.close;
      if (!bo.retestSeen && distBeyond > runawayDist) {
        this.funnels.S3.rejectedRunaway += 1;
        this.activeBreakouts.delete(key);
        continue;
      }

      const deepInside = isLong
        ? lastM5.close < bo.levelPrice - deepInsideTol
        : lastM5.close > bo.levelPrice + deepInsideTol;
      const closedInside = isLong
        ? lastM5.close < bo.levelPrice - breakMargin
        : lastM5.close > bo.levelPrice + breakMargin;

      if (deepInside) {
        this.funnels.S3.invalidated += 1;
        this.activeBreakouts.delete(key);
        continue;
      }
      if (closedInside) {
        bo.consecutiveClosesInside += 1;
        if (bo.consecutiveClosesInside >= 2) {
          this.funnels.S3.invalidated += 1;
          this.activeBreakouts.delete(key);
        }
        continue;
      }
      bo.consecutiveClosesInside = 0;

      const touchedBoundary = isLong
        ? lastM5.low <= bo.levelPrice + retestTol && lastM5.low >= bo.levelPrice - wickInsideTol
        : lastM5.high >= bo.levelPrice - retestTol && lastM5.high <= bo.levelPrice + wickInsideTol;

      if (touchedBoundary) {
        bo.retestSeen = true;
        bo.retestBarTimeMs = lastM5.time;
        bo.retestExtreme = isLong
          ? Math.min(bo.retestExtreme ?? lastM5.low, lastM5.low)
          : Math.max(bo.retestExtreme ?? lastM5.high, lastM5.high);
      }

      if (bo.retestSeen && !triggered) {
        const heldOutside = isLong
          ? lastM5.close > bo.levelPrice && closeLoc >= 0.55 && lastM5.close > prevM5.close
          : lastM5.close < bo.levelPrice && closeLoc <= 0.45 && lastM5.close < prevM5.close;

        if (heldOutside) {
          this.funnels.S3.detected += 1;
          if (!inActiveSession) {
            this.funnels.S3.rejectedSessionOrData += 1;
            this.activeBreakouts.delete(key);
            continue;
          }
          const ext = bo.retestExtreme ?? (isLong ? lastM5.low : lastM5.high);
          const anchor = isLong ? Math.min(ext, bo.levelPrice) : Math.max(ext, bo.levelPrice);
          const stopLossRaw = isLong
            ? anchor - this.cfg.slBufferAtr5m * atr5m
            : anchor + this.cfg.slBufferAtr5m * atr5m;

          const lvlRef: InternalLevelSnapshot = {
            id: bo.levelId,
            kind: bo.levelKind,
            originSide: isLong ? "HIGH" : "LOW",
            side: isLong ? "RESISTANCE" : "SUPPORT",
            price: bo.levelPrice,
            zoneLow: bo.levelPrice - 0.15 * atr15m,
            zoneHigh: bo.levelPrice + 0.15 * atr15m,
            originTf: "15m",
            lifecycle: "RETESTED",
            createdAt: bo.breakoutBarTimeMs,
            confirmedAt: bo.breakoutBarTimeMs - TF_MS["5m"],
            independentTests: bo.priorIndependentTests,
            lastTestBarIdx5m: closed5mCount,
            closesBeyond: 2,
            consecutiveClosesBeyond: 2,
            sweptAt: null,
            brokenAt: bo.breakoutBarTimeMs,
            previousReactions: ["CLOSED_BEYOND", "CLOSED_BEYOND", "REJECTED"],
          };

          const built = this.buildCandidate({
            setupId: "S3",
            setupName: "Confirmed Breakout & Retest (Research-Only)",
            playbookId: "V7_BREAKOUT_RETEST",
            direction: bo.direction,
            signalTimeMs: closeTimeMs,
            session,
            entryPrice: lastM5.close,
            stopLossRaw,
            atr15m,
            atr5m,
            level: lvlRef,
            invalidationPrice: anchor,
            invalidationReason: `2 closes back inside ${bo.levelKind} or single close >0.35 ATR inside`,
            entryReason: `Accepted breakout (2 closes) of ${bo.levelKind} (${bo.levelPrice.toFixed(2)}) followed by separate retest & hold`,
            confirmationReason: `Closed 5M directional hold outside broken ${bo.levelKind} (${elapsed} bar(s) post-breakout, closeLoc ${(closeLoc * 100).toFixed(0)}%)`,
            h4Dir: ctxSnap.h4Structure.direction,
            h1Dir: ctxSnap.h1Structure.direction,
            m15Condition: ctxSnap.m15Context.condition,
            sweepOrBreakoutBarTimeMs: bo.breakoutBarTimeMs,
            retestOrReclaimBarTimeMs: bo.retestBarTimeMs ?? lastM5.time,
            eventKey: `V7_S3_${bo.direction}_${bo.levelId}_${bo.breakoutBarTimeMs}`,
            funnel: this.funnels.S3,
          });
          this.activeBreakouts.delete(key);
          if (built) triggered = built;
        }
      }
    }

    // 2. Track consecutive closes beyond pre-existing boundaries to detect NEW accepted breakouts
    //    (Both LONG above resistance and SHORT below support — symmetric!)
    const activeIds = new Set<string>();
    for (const lvl of preLevels) {
      if (!S3_ALLOWED_KINDS.has(lvl.kind)) continue;
      if (lvl.lifecycle === "INVALIDATED") continue;
      activeIds.add(lvl.id);

      const isRes = lvl.side === "RESISTANCE";
      const broke = isRes
        ? lastM5.close > lvl.price + breakMargin
        : lastM5.close < lvl.price - breakMargin;
      if (!broke) {
        this.s3BeyondCount.delete(lvl.id);
        continue;
      }

      const dir: Direction = isRes ? "LONG" : "SHORT";
      const prev = this.s3BeyondCount.get(lvl.id);
      const nextCount = prev && prev.dir === dir ? prev.count + 1 : 1;
      this.s3BeyondCount.set(lvl.id, { dir, count: nextCount, levelPrice: lvl.price });

      const boKey = `${lvl.id}_${dir}`;
      if (nextCount === 2 && !this.activeBreakouts.has(boKey)) {
        this.activeBreakouts.set(boKey, {
          levelId: lvl.id,
          levelKind: lvl.kind,
          levelPrice: lvl.price,
          levelLifecycleAtArm: lvl.lifecycle,
          priorIndependentTests: lvl.independentTests,
          direction: dir,
          breakoutBarTimeMs: lastM5.time,
          breakoutBarIdx5m: closed5mCount,
          consecutiveClosesInside: 0,
          retestSeen: false,
          retestBarTimeMs: null,
          retestExtreme: null,
        });
        pruneMap(this.activeBreakouts, 100);
      }
    }
    // Prune tracking entries for levels no longer active
    for (const k of [...this.s3BeyondCount.keys()]) {
      if (!activeIds.has(k)) this.s3BeyondCount.delete(k);
    }

    return triggered;
  }

  /**
   * Convert a V7SignalCandidate into a standard TradeDossier with full Phase 08 metadata.
   */
  toTradeDossier(sig: V7SignalCandidate, riskPct = 0.25): TradeDossier {
    const v7Metadata: V7SignalMetadata = {
      experimentalStatus: "EXPERIMENTAL_PAPER",
      setupId: sig.setupId,
      setupName: sig.setupName,
      direction: sig.direction,
      structuralLevelKind: sig.structuralLevelKind,
      structuralLevelPrice: sig.structuralLevelPrice,
      structuralLevelLifecycle: sig.structuralLevelLifecycle,
      priorIndependentTests: sig.priorIndependentTests,
      entryReason: sig.entryReason,
      confirmationReason: sig.confirmationReason,
      invalidationPrice: sig.invalidationPrice,
      invalidationReason: sig.invalidationReason,
      h4Alignment: sig.h4Alignment,
      h1Direction: sig.h1Direction,
      m15Condition: sig.m15Condition,
      correctedNearestTargetKind: sig.correctedNearestTargetKind,
      correctedNearestTargetPrice: sig.correctedNearestTargetPrice,
      correctedAvailableSpaceR: sig.correctedAvailableSpaceR,
      correctedSpaceStatus: sig.correctedSpaceStatus,
      sweepOrBreakoutBarTimeMs: sig.sweepOrBreakoutBarTimeMs,
      retestOrReclaimBarTimeMs: sig.retestOrReclaimBarTimeMs,
    };

    return {
      id: sig.id,
      createdAt: sig.signalTimeMs,
      instrument: "XAUUSD",
      mode: "SCALP",
      direction: sig.direction,
      setupTimeframe: "15m",
      triggerTimeframe: "5m",
      magnetSwept: sig.structuralLevelKind,
      magnetPrice: sig.structuralLevelPrice,
      htfBias:
        sig.h1Direction === "BULLISH"
          ? "BULLISH_DRAW"
          : sig.h1Direction === "BEARISH"
            ? "BEARISH_DRAW"
            : "NEUTRAL_RANGE",
      session: sig.session,
      atrRatio: 1,
      intendedEntry: sig.intendedEntry,
      stopLoss: sig.stopLoss,
      takeProfit: sig.takeProfit,
      targetLabel: sig.targetLabel,
      liveSpread: this.cfg.costModel.spread,
      estimatedRoundTripCost: sig.estimatedRoundTripCost,
      grossRR: sig.grossRR,
      netRR: sig.netRR,
      riskPct,
      triggerCandleTime: sig.signalTimeMs,
      notes: [sig.entryReason, sig.confirmationReason],
      decision: "PENDING",
      outcome: "OPEN",
      entryType: "MARKET",
      setupArchetype: sig.playbookId,
      playbookId: sig.playbookId,
      executionRegime:
        sig.h1Direction === "BULLISH"
          ? "TREND_BULL"
          : sig.h1Direction === "BEARISH"
            ? "TREND_BEAR"
            : "CLEAN_RANGE",
      setupGrade: "A",
      convictionScore: 76,
      deskRecommendation: "HUMAN_REVIEW",
      v7Metadata,
    };
  }
}
