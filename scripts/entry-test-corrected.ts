/**
 * Isolated corrected entry comparison: Normal C1 (Arm A, early switch disabled)
 * vs Early 1m P1 (Arm B, SAME C1 protections, magnets, DeskPsychology, approval,
 * BurstFilter, fill revalidation, SL-first physics, and independent position state).
 *
 * Strictly zero production modifications (0 files touched in src/).
 * Strictly zero trading costs throughout (runtime asserted).
 * Strictly no data after 2026-12-30.
 */

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { BurstVisibilityFilter } from "../src/core/burst-filter";
import { scoreTradeConviction } from "../src/core/conviction";
import { StrategyEngine } from "../src/core/engine";
import { computeRollingAdr, getLatestAtr, getLatestEma, roundToTick } from "../src/core/indicators";
import { isDossierAdmittedByPolicy } from "../src/core/portfolio-risk";
import { resolveScalpProfile } from "../src/core/production-profiles";
import { analyzeMergedCandlesStartToEnd } from "../src/core/range-analyzer";
import { isXauMarketClosedUtc } from "../src/core/regime-gate";
import { resolveEffectiveMinNetRR } from "../src/core/scalp-v2";
import {
  checkForcedFlatExit,
  computeWilson95,
  evaluateActiveBarPhysics,
  resolveV4ExitConfig,
  type MutableActivePosState,
} from "../src/core/sim-helpers";
import { estimateRoundTripCost } from "../src/core/sweep-trigger";
import {
  MODE_PROFILES,
  TF_MS,
  type Candle,
  type CostModel,
  type Direction,
  type MagnetLevel,
  type SignalPhysicsAudit,
  type StrategyExperimentConfig,
  type TradeDossier,
} from "../src/core/types";

const ARCHIVE_PATH = path.resolve("data/phase02b-candles.sqlite");
const OUT_DIR = path.resolve("data/audit/entry-test-corrected");
const DAY_MS = 86_400_000;
const M5_MS = 300_000;
const WARMUP_DAYS = 24;

const WINDOWS = [
  { id: "2024", startIso: "2024-01-01", endIso: "2024-12-31" },
  { id: "2025_H1", startIso: "2025-01-01", endIso: "2025-06-30" },
  { id: "2026", startIso: "2026-01-01", endIso: "2026-12-29" },
] as const;

const ZERO_COST: CostModel = {
  spread: 0,
  commissionPerUnit: 0,
  slippagePerSide: 0,
  feePctPerSide: 0,
  makerFeePctPerSide: 0,
  slippagePctPerSide: 0,
  tickSize: 0.01,
  minStep: 0.01,
};

function assertZeroCost(label: string): void {
  const est = estimateRoundTripCost("XAUUSD", 2500, ZERO_COST, 0, "MARKET");
  if (
    est.spread !== 0 ||
    est.roundTripCost !== 0 ||
    est.perSideSlippage !== 0 ||
    est.entryEmbeddedCost !== 0 ||
    est.remainingExitCost !== 0
  ) {
    throw new Error(`ZERO_COST_VIOLATION[${label}]: ${JSON.stringify(est)}`);
  }
}

function makeZeroOverrides(base: StrategyExperimentConfig): StrategyExperimentConfig {
  const copy: StrategyExperimentConfig = { ...base };
  delete copy.costPreset;
  delete copy.signalGateReferenceCostPreset;
  return copy;
}

const round = (v: number, dp = 4) => {
  const f = 10 ** dp;
  return Math.round(v * f) / f;
};
const utcDayKey = (ts: number) => new Date(ts).toISOString().slice(0, 10);

function seededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x1_000_0000;
  };
}

function stableSetupKey(bucketStartMs: number, direction: Direction, playbookId: string): string {
  return `${bucketStartMs}_${direction}_${playbookId}`;
}

function loadCandles(db: Database.Database, startMs: number, endMs: number): Candle[] {
  const rows = db
    .prepare(
      `SELECT time, open, high, low, close, volume FROM candles_cache
       WHERE instrument='XAUUSD' AND time >= ? AND time <= ?
       ORDER BY time ASC`
    )
    .all(startMs, endMs) as Candle[];
  return rows.map((r) => ({ ...r, completeness: 1 }));
}

function computeEligibleStats(bars: Candle[], ws: number, we: number) {
  const days = new Set<string>();
  const presentMins = new Set<number>();
  for (const b of bars) {
    if (b.time < ws || b.time > we) continue;
    if (!isXauMarketClosedUtc(b.time)) {
      const d = new Date(b.time);
      const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
      if (mins >= 390 && mins < 1050) {
        days.add(utcDayKey(b.time));
        presentMins.add(Math.floor(b.time / 60_000) * 60_000);
      }
    }
  }
  const expected = days.size * 660;
  return {
    eligibleDays: [...days].sort(),
    expectedSessionMins: expected,
    presentSessionMins: presentMins.size,
    missingSessionMins: Math.max(0, expected - presentMins.size),
  };
}

interface PillarBreakdown {
  p1Mtf: number;
  p2Value: number;
  p3Trap: number;
  p4Candle: number;
  p5Target: number;
  p6PsychRegime: number;
  midRangePen: number;
  convPen: number;
  ema20DistAtr: number;
  dealingRangePos: number;
  adrUsedPct: number;
  bodyRatio: number;
  atrRatio: number;
  mentalState: string;
}

function parsePillars(d: TradeDossier): PillarBreakdown {
  const reasons = d.gradeReasons ?? [];
  const grab = (re: RegExp): number => {
    for (const r of reasons) {
      const m = r.match(re);
      if (m) return Number(m[1]);
    }
    return 0;
  };
  const p1Mtf = grab(/^([+-]?\d+)\s+(?:MTF aligned|HTF aligned|Counter-HTF|Neutral HTF|Clean Range)/);
  const p2Value = grab(/^([+-]?\d+)\s+(?:Optimal value|Acceptable value|Extended zone|Outer range|Range boundary|Sub-optimal|Limit value|Market displacement)/);
  const midRangePen = grab(/^(-?\d+)\s+Mid-range reversion trap/);
  const p3Trap = grab(/^([+-]?\d+)\s+(?:Trend value pullback|Range liquidity sweep|External liquidity|Value sweep|Session BOS|FVG continuation|Standard structure)/);
  const p4Candle = grab(/^([+-]?\d+)\s+Candle\s+\d+%/);
  const p5Target = grab(/^([+-]?\d+)\s+(?:High-prob target|Realistic target|Moderate target|Stretched target|Over-stretched target)/);
  const p6PsychRegime = grab(/^([+-]?\d+)\s+Psych=/);
  const convPen = d.convictionPenalty ?? 0;
  return {
    p1Mtf,
    p2Value,
    p3Trap,
    p4Candle,
    p5Target,
    p6PsychRegime,
    midRangePen,
    convPen,
    ema20DistAtr: round(d.psychologyContext?.ema20DistAtr ?? 0, 3),
    dealingRangePos: round(d.psychologyContext?.dealingRangePos ?? 0, 3),
    adrUsedPct: round((d.psychologyContext?.adrUsedPct ?? 0) * 100, 1),
    bodyRatio: round(d.bodyRatio ?? 0, 3),
    atrRatio: round(d.atrRatio ?? 1, 2),
    mentalState: d.psychologyContext?.mentalState ?? "CALM",
  };
}

interface EarlyGateCounts {
  earlyBucketsWithTrigger: number;
  skippedMissingPrebucket: number;
  skippedMacroNews: number;
  skippedCooldown2Bar: number;
  skippedStopBounds: number;
  skippedHardWall025: number;
  skippedMajorDailyWall: number;
  skippedPsychGuard: number;
  skippedConvictionNotAdmitted: number;
  skippedBurstFilter: number;
  skippedOverlapBusy: number;
  earlyEmitted: number;
  earlyApproved: number;
  earlyUnfilled: number;
  earlyFilled: number;
  earlyUnmappedOpposingAllowed: number;
  normal5mDedupedSameBucket: number;
  normal5mRetainedAfterEarlySkip: number;
}

interface SimRecord {
  arm: "A" | "B";
  windowId: string;
  setupKey: string;
  dossierId: string;
  source: "NORMAL_C1" | "EARLY_P1_1M";
  bucketStartMs: number;
  decisionTimeMs: number;
  fillTimeMs: number | null;
  exitTimeMs: number | null;
  direction: Direction;
  playbookId: string;
  session: string;
  dayKey: string;
  simStatus: SignalPhysicsAudit["simStatus"];
  exitReason: string;
  fillPrice: number | null;
  stopLoss: number;
  takeProfit: number;
  exitPrice: number | null;
  netR: number | null;
  mfeR: number;
  maeR: number;
  barsHeld: number;
  adverseGap: number;
  fillNetRR: number;
  gappedThroughStop: boolean;
  crossedDataGap: boolean;
  crossedOutage: boolean;
  convictionScore: number;
  setupGrade: string;
  deskRecommendation: string;
  deskStatus: string;
  opposingMagnetCount: number;
  opposingWallDistNetR: number | null;
  softMagnetWarning: string;
  pillars: PillarBreakdown;
  note: string;
}

interface PendingOrder {
  dossier: TradeDossier;
  expiresAt: number;
  eligibleFromMs: number;
  maxAdverseGap: number;
  triggerAtr: number;
  setupKey: string;
  source: "NORMAL_C1" | "EARLY_P1_1M";
  bucketStartMs: number;
  decisionTimeMs: number;
  opposingMagnetCount: number;
}

interface InlineActivePos extends MutableActivePosState {
  adverseGap: number;
  fillNetRR: number;
  triggerAtr: number;
  setupKey: string;
  source: "NORMAL_C1" | "EARLY_P1_1M";
  bucketStartMs: number;
  decisionTimeMs: number;
  opposingMagnetCount: number;
}

interface EarlyEvalOutput {
  emitted: boolean;
  skipReason?: string;
  dossier?: TradeDossier;
  triggerAtr?: number;
  opposingMagnetCount?: number;
  unmappedOpposing?: boolean;
}

function evaluateEarlyP1WithFullC1Checks(params: {
  engine: StrategyEngine;
  bar: Candle;
  m1sInBucket: readonly Candle[];
  bucketStartMs: number;
  overrides: StrategyExperimentConfig;
  effectivePolicy: string;
}): EarlyEvalOutput {
  const { engine, bar, m1sInBucket, bucketStartMs, overrides } = params;
  const eng = engine as unknown as Record<string, any>;
  const cls = eng.lastV4Classification;
  if (!cls || !cls.regime?.allowed) return { emitted: false };
  if (cls.executionRegime !== "TREND_BULL" && cls.executionRegime !== "TREND_BEAR") {
    return { emitted: false };
  }

  const m5Pre: Candle[] = eng.aggregator.getCandles("5m");
  if (!m5Pre || m5Pre.length < 52) {
    return { emitted: false, skipReason: "MISSING_PREBUCKET" };
  }
  const trigAtr = getLatestAtr(m5Pre, 14);
  const trigEma20 = getLatestEma(m5Pre, 20);
  const trigEma50 = getLatestEma(m5Pre, 50);
  if (!trigAtr || trigAtr <= 0 || trigEma20 === null || trigEma50 === null) {
    return { emitted: false, skipReason: "MISSING_PREBUCKET" };
  }

  const dir: Direction = cls.executionRegime === "TREND_BULL" ? "LONG" : "SHORT";
  const isLong = dir === "LONG";

  // Previously registered early 1m P1 rule: first closed 1m rejection i, then later closed 1m confirm j > i
  // Trigger ONLY on the exact bar where confBar j closes (zero backdating!).
  if (m1sInBucket.length < 2) return { emitted: false };
  let rejIdx = -1;
  let confIdx = -1;
  for (let i = 0; i < m1sInBucket.length - 1; i++) {
    const bi = m1sInBucket[i];
    const isRej = isLong
      ? bi.low <= trigEma20 && bi.close > trigEma20
      : bi.high >= trigEma20 && bi.close < trigEma20;
    if (!isRej) continue;
    for (let j = i + 1; j < m1sInBucket.length; j++) {
      const bj = m1sInBucket[j];
      const isConf = isLong ? bj.close > bi.high : bj.close < bi.low;
      if (isConf) {
        rejIdx = i;
        confIdx = j;
        break;
      }
    }
    if (confIdx >= 0) break;
  }
  if (confIdx !== m1sInBucket.length - 1) return { emitted: false };

  // We have a genuine registered trigger firing RIGHT NOW on bar close!
  if (overrides.enableMacroNewsBlackout && cls.regime.inNewsBlackout) {
    return { emitted: false, skipReason: "MACRO_NEWS" };
  }
  const lastSigTime: number | null = eng.lastV4SignalTime ?? null;
  if (lastSigTime !== null && bucketStartMs - lastSigTime < 2 * M5_MS) {
    return { emitted: false, skipReason: "COOLDOWN_2BAR" };
  }

  const confBar = m1sInBucket[confIdx];
  const entry = roundToTick(confBar.close, ZERO_COST.tickSize);
  const partialHigh = Math.max(...m1sInBucket.map((b) => b.high));
  const partialLow = Math.min(...m1sInBucket.map((b) => b.low));
  const partialVol = m1sInBucket.reduce((s, b) => s + b.volume, 0);
  const partial5m: Candle = {
    time: bucketStartMs,
    open: m1sInBucket[0].open,
    high: partialHigh,
    low: partialLow,
    close: confBar.close,
    volume: partialVol,
    completeness: m1sInBucket.length / 5,
  };
  const partialRange = partial5m.high - partial5m.low;
  const bodyRatio = partialRange > 0 ? Math.abs(partial5m.close - partial5m.open) / partialRange : 0;
  const barRangeAtr = partialRange / trigAtr;

  // Same stop formula as C1 (known extremes from last 2 closed 5m bars + closed 1m bars [0..confIdx])
  const prev2 = m5Pre.slice(-2);
  const swingExt = isLong
    ? Math.min(...prev2.map((b) => b.low), partialLow)
    : Math.max(...prev2.map((b) => b.high), partialHigh);
  const rawSL = roundToTick(
    isLong ? swingExt - 0.4 * trigAtr : swingExt + 0.4 * trigAtr,
    ZERO_COST.tickSize
  );
  const minStopDist = 0.75 * trigAtr; // gateRoundTripCost = 0
  const maxStopDist = 2.4 * trigAtr;
  let stopLoss = rawSL;
  let grossRisk = isLong ? entry - rawSL : rawSL - entry;
  if (grossRisk > 0 && grossRisk < minStopDist) {
    stopLoss = roundToTick(isLong ? entry - minStopDist : entry + minStopDist, ZERO_COST.tickSize);
    grossRisk = isLong ? entry - stopLoss : stopLoss - entry;
  }
  if (grossRisk <= 0 || grossRisk < minStopDist * 0.98 || grossRisk > maxStopDist) {
    return { emitted: false, skipReason: "STOP_BOUNDS" };
  }

  // Same 1.25R zero-cost target logic
  const targetR = overrides.targetNetRR ?? 1.25;
  let chosenTarget = roundToTick(
    isLong ? entry + targetR * grossRisk : entry - targetR * grossRisk,
    ZERO_COST.tickSize
  );
  let targetLabel = `Value ${targetR.toFixed(2)}R`;

  // REAL active magnets from engine (NEVER hardcoded UNMAPPED!)
  const setupAtrForDedup = getLatestAtr(eng.aggregator.getCandles("15m"), 14);
  const dedupTol = setupAtrForDedup && setupAtrForDedup > 0 ? 0.15 * setupAtrForDedup : 0;
  const activeMagnets: MagnetLevel[] = eng.magnets.getActiveMagnets(entry, dedupTol);
  const opposingMagnets = activeMagnets
    .filter((m) => !m.mitigated && (isLong ? m.price > entry : m.price < entry))
    .sort((a, b) => (isLong ? a.price - b.price : b.price - a.price));
  const unmappedOpposing = opposingMagnets.length === 0;

  const opposingWallDistNetR =
    opposingMagnets.length > 0
      ? (() => {
          const nearest = opposingMagnets[0];
          const frPx = roundToTick(
            isLong ? nearest.price - 0.1 * trigAtr : nearest.price + 0.1 * trigAtr,
            ZERO_COST.tickSize
          );
          const frRew = isLong ? frPx - entry : entry - frPx;
          return Math.max(0, frRew / grossRisk);
        })()
      : null;

  const hardWallNetR = overrides.hardOpposingWallDistNetR ?? 0.25;
  if (hardWallNetR > 0 && opposingWallDistNetR !== null && opposingWallDistNetR < hardWallNetR) {
    return { emitted: false, skipReason: "HARD_WALL_025" };
  }

  const minFrontRunR = overrides.minNetRROverride ?? 1.05;
  const softHandling = overrides.softOpposingMagnetHandling ?? true;
  let softMagnetWarning: string | undefined;
  let convictionPenalty = 0;

  if (opposingMagnets.length > 0) {
    const nearest = opposingMagnets[0];
    const between = isLong ? nearest.price <= chosenTarget : nearest.price >= chosenTarget;
    if (between) {
      const frPx = roundToTick(
        isLong ? nearest.price - 0.1 * trigAtr : nearest.price + 0.1 * trigAtr,
        ZERO_COST.tickSize
      );
      const frRew = isLong ? frPx - entry : entry - frPx;
      const frNetRR = frRew / grossRisk;
      if (frNetRR >= minFrontRunR) {
        chosenTarget = frPx;
        targetLabel = `Front-Run ${nearest.kind} (${frNetRR.toFixed(2)}R)`;
      } else {
        const isMajorDaily = nearest.kind === "PDH" || nearest.kind === "PDL";
        if (isMajorDaily && frNetRR < 0.65) {
          return { emitted: false, skipReason: "MAJOR_DAILY_WALL" };
        }
        if (!softHandling) {
          return { emitted: false, skipReason: "HARD_WALL_025" };
        }
        softMagnetWarning = `Nearby opposing ${nearest.kind} (${Math.max(0, frNetRR).toFixed(2)}R) — watch reaction`;
        convictionPenalty = -8;
      }
    }
  }

  const grossReward = isLong ? chosenTarget - entry : entry - chosenTarget;
  const grossRR = grossReward / grossRisk;
  const netRR = grossRR;

  // REAL DeskPsychologyTracker gate (ADR exhaustion, climax, chop, daily locks, cooldowns!)
  const d1Candles: Candle[] = eng.aggregator.getCandles("1d");
  const adr10 = computeRollingAdr(d1Candles, 10);
  const psychResult = eng.psychTracker.evaluateGate({
    nowMs: bar.time,
    instrument: "XAUUSD",
    direction: dir,
    entryPrice: entry,
    triggerBar: partial5m,
    m15Candles: [...m5Pre, partial5m],
    ema20: trigEma20,
    atr15m: trigAtr,
    adr10,
    currentDayHigh: eng.currentDayHigh,
    currentDayLow: eng.currentDayLow,
    trendStack: cls.trendStackLabel,
    setupArchetype: "TREND_VALUE_PULLBACK",
    reclaimedPriorBoundary: false,
    enableGuards: overrides.enablePsychologyGuards ?? true,
    fridayCutoffUtcHour: overrides.fridayCutoffUtcHour,
  });
  if (!psychResult.allowed) {
    return { emitted: false, skipReason: "PSYCH_GUARD" };
  }

  // Exact same conviction scoring rubric as C1
  const { setupGrade, convictionScore, deskRecommendation, gradeReasons } = scoreTradeConviction({
    direction: dir,
    bias: cls.bias,
    session: cls.regime.session,
    bodyRatio,
    netRR,
    atrRatio: cls.regime.atrRatio,
    isExternalSweep: false,
    entryType: "MARKET",
    isMtfAligned1h15m: true,
    dealingRangePos: psychResult.context.dealingRangePos,
    ema20DistAtr: psychResult.context.ema20DistAtr,
    adrUsedPct: psychResult.context.adrUsedPct,
    setupArchetype: "TREND_VALUE_PULLBACK",
    mentalState: psychResult.mentalState,
    playbookId: "TREND_VALUE_PULLBACK",
    executionRegime: cls.executionRegime,
    convictionPenalty,
    softMagnetWarning,
    autoApprovePolicy: overrides.autoApprovePolicy,
    allowHighAtrExpansion: overrides.allowHighAtrExpansion,
  });

  const dossierId = `DOS_EARLY_P1_${dir}_${bucketStartMs}_${confBar.time}`;
  const dossier: TradeDossier = {
    id: dossierId,
    createdAt: bar.time,
    instrument: "XAUUSD",
    mode: "SCALP",
    direction: dir,
    setupTimeframe: "15m",
    triggerTimeframe: "5m",
    magnetSwept: "P1_EARLY_1M_EMA20",
    magnetPrice: roundToTick(trigEma20, ZERO_COST.tickSize),
    htfBias: cls.bias,
    session: cls.regime.session,
    atrRatio: Number((cls.regime.atrRatio ?? 1).toFixed(2)),
    intendedEntry: entry,
    stopLoss,
    takeProfit: chosenTarget,
    targetLabel,
    liveSpread: 0,
    estimatedRoundTripCost: 0,
    grossRR: Number(grossRR.toFixed(2)),
    netRR: Number(netRR.toFixed(2)),
    riskPct: MODE_PROFILES.SCALP.riskPct,
    triggerCandleTime: bar.time,
    notes: [`Early 1m P1 (conf idx ${confIdx} of bucket ${bucketStartMs}, rej idx ${rejIdx})`],
    decision: "PENDING",
    outcome: "OPEN",
    entryType: "MARKET",
    setupGrade,
    convictionScore,
    deskRecommendation,
    gradeReasons,
    setupArchetype: "TREND_VALUE_PULLBACK",
    playbookId: "TREND_VALUE_PULLBACK",
    executionRegime: cls.executionRegime,
    ...(softMagnetWarning ? { softMagnetWarning } : {}),
    ...(convictionPenalty !== 0 ? { convictionPenalty } : {}),
    opposingWallDistR: opposingWallDistNetR !== null ? Number(opposingWallDistNetR.toFixed(3)) : null,
    opposingWallDistNetR: opposingWallDistNetR !== null ? Number(opposingWallDistNetR.toFixed(3)) : null,
    triggerBarRangeAtr: Number(barRangeAtr.toFixed(3)),
    bodyRatio: Number(bodyRatio.toFixed(3)),
    psychologyContext: psychResult.context,
  };

  // Mark lastV4SignalTime only when emitting a genuine signal (exact parity with engine.ts:1054)
  eng.lastV4SignalTime = bar.time;
  return {
    emitted: true,
    dossier,
    triggerAtr: trigAtr,
    opposingMagnetCount: opposingMagnets.length,
    unmappedOpposing,
  };
}

function runArmReplay(params: {
  windowId: string;
  arm: "A" | "B";
  bars: readonly Candle[];
  ws: number;
  we: number;
  overrides: StrategyExperimentConfig;
  enableEarlyP1: boolean;
}) {
  const { windowId, arm, bars, ws, we, overrides, enableEarlyP1 } = params;
  const profile = MODE_PROFILES.SCALP;
  const effectivePolicy = overrides.autoApprovePolicy ?? "AUTO_A_PLUS_PLUS_HIGH_ATR";
  const effectiveMinNetRR = resolveEffectiveMinNetRR("SCALP", overrides);
  const resolvedExit = resolveV4ExitConfig(overrides);
  const maxHoldMinutes = overrides.maxHoldMinutes;

  const engine = new StrategyEngine({
    instrument: "XAUUSD",
    mode: "SCALP",
    riskPctOverride: 0.25,
    costModel: ZERO_COST,
    strategyOverrides: overrides,
  });
  const burstFilter = new BurstVisibilityFilter(overrides);

  let pendingOrder: PendingOrder | null = null;
  let activePos: InlineActivePos | null = null;
  let lastTradeExitTime: number | null = null;

  const records: SimRecord[] = [];
  const recById = new Map<string, SimRecord>();
  const approvedByDay = new Map<string, number>();
  let uniqueApprovals = 0;
  let pendingReviewCount = 0;
  let vetoedCount = 0;
  let overlapSkippedCount = 0;

  const earlyBuckets = new Map<number, Candle[]>();
  const earlyClaimedBuckets = new Set<number>();
  const earlySkipReasonsLogged = new Set<number>();
  const earlyCounts: EarlyGateCounts = {
    earlyBucketsWithTrigger: 0,
    skippedMissingPrebucket: 0,
    skippedMacroNews: 0,
    skippedCooldown2Bar: 0,
    skippedStopBounds: 0,
    skippedHardWall025: 0,
    skippedMajorDailyWall: 0,
    skippedPsychGuard: 0,
    skippedConvictionNotAdmitted: 0,
    skippedBurstFilter: 0,
    skippedOverlapBusy: 0,
    earlyEmitted: 0,
    earlyApproved: 0,
    earlyUnfilled: 0,
    earlyFilled: 0,
    earlyUnmappedOpposingAllowed: 0,
    normal5mDedupedSameBucket: 0,
    normal5mRetainedAfterEarlySkip: 0,
  };

  for (const bar of bars) {
    if (bar.time > we) continue;
    if (isXauMarketClosedUtc(bar.time, bar)) continue;

    // STEP 1: Pending market order fill on exact next eligible 1m open
    if (bar.time >= ws && pendingOrder && !activePos && bar.time >= pendingOrder.eligibleFromMs) {
      const forcedFlatPending = checkForcedFlatExit("XAUUSD", bar.time, overrides);
      if (bar.time > pendingOrder.expiresAt || forcedFlatPending !== null) {
        const d = pendingOrder.dossier;
        const r = recById.get(d.id);
        if (r) {
          r.simStatus = "UNFILLED";
          r.note = forcedFlatPending
            ? `Cancelled before fill at ${forcedFlatPending} window`
            : "No eligible post-close open fill before expiry/range end";
        }
        if (pendingOrder.source === "EARLY_P1_1M") earlyCounts.earlyUnfilled++;
        pendingOrder = null;
      } else {
        const d = pendingOrder.dossier;
        const fillCosts = estimateRoundTripCost("XAUUSD", bar.open, ZERO_COST, undefined, "MARKET");
        const fillPrice =
          d.direction === "LONG"
            ? bar.open + fillCosts.entryEmbeddedCost
            : bar.open - fillCosts.entryEmbeddedCost;
        const adverseGap =
          d.direction === "LONG" ? bar.open - d.intendedEntry : d.intendedEntry - bar.open;
        const gappedPastStop =
          d.direction === "LONG" ? fillPrice <= d.stopLoss : fillPrice >= d.stopLoss;
        const gappedPastTarget =
          d.direction === "LONG" ? fillPrice >= d.takeProfit : fillPrice <= d.takeProfit;
        const rawRisk = d.direction === "LONG" ? fillPrice - d.stopLoss : d.stopLoss - fillPrice;
        const rawReward = d.direction === "LONG" ? d.takeProfit - fillPrice : fillPrice - d.takeProfit;
        const plannedRisk = rawRisk;
        const plannedReward = rawReward;
        const actualNetRR = plannedRisk > 0 ? plannedReward / plannedRisk : 0;

        if (
          gappedPastStop ||
          gappedPastTarget ||
          adverseGap > pendingOrder.maxAdverseGap ||
          plannedRisk <= 0 ||
          actualNetRR < effectiveMinNetRR
        ) {
          const r = recById.get(d.id);
          if (r) {
            r.simStatus = "UNFILLED";
            r.fillTimeMs = bar.time;
            r.fillPrice = Number(fillPrice.toFixed(2));
            r.adverseGap = Number(adverseGap.toFixed(4));
            r.fillNetRR = Number(actualNetRR.toFixed(2));
            r.note =
              gappedPastStop || gappedPastTarget
                ? "Open gapped past Stop Loss or Take Profit"
                : adverseGap > pendingOrder.maxAdverseGap
                  ? `Adverse open gap ${adverseGap.toFixed(2)} > max ${pendingOrder.maxAdverseGap.toFixed(2)} (0.35x trigger ATR)`
                  : actualNetRR < effectiveMinNetRR
                    ? `Fill-time Net R:R ${actualNetRR.toFixed(2)} < min ${effectiveMinNetRR.toFixed(2)}`
                    : "Order skipped at open revalidation";
          }
          if (pendingOrder.source === "EARLY_P1_1M") earlyCounts.earlyUnfilled++;
          pendingOrder = null;
        } else {
          activePos = {
            dossier: d,
            fillTime: bar.time,
            entryPrice: fillPrice,
            stopLoss: d.stopLoss,
            takeProfit: d.takeProfit,
            remainingCostPerUnit: 0,
            plannedRiskPerUnit: plannedRisk,
            adverseGap,
            fillNetRR: actualNetRR,
            triggerAtr: pendingOrder.triggerAtr,
            mfeR: 0,
            maeR: 0,
            barsHeld: 0,
            lastSeenBarTime: bar.time,
            tp1Price: d.tp1Price,
            tp1Fraction: d.tp1Fraction,
            runnerBeOffsetR: d.runnerBeOffsetR,
            beProtectStopOffsetR: resolvedExit.beProtectStopOffsetR,
            setupKey: pendingOrder.setupKey,
            source: pendingOrder.source,
            bucketStartMs: pendingOrder.bucketStartMs,
            decisionTimeMs: pendingOrder.decisionTimeMs,
            opposingMagnetCount: pendingOrder.opposingMagnetCount,
          };
          if (pendingOrder.source === "EARLY_P1_1M") {
            earlyCounts.earlyFilled++;
            earlyClaimedBuckets.add(pendingOrder.bucketStartMs);
          }
          engine.notifyTradeOpened(bar.time, d.phase3Decision?.opportunityId);
          pendingOrder = null;
        }
      }
    }

    // STEP 2: Active position bar-by-bar physics (exact SL-first convention)
    if (bar.time >= ws && activePos) {
      const stepRes = evaluateActiveBarPhysics({
        instrument: "XAUUSD",
        pos: activePos,
        bar,
        justFilledLimitOnThisBar: false,
        tickSize: ZERO_COST.tickSize,
        breakevenAtR: resolvedExit.breakevenAtR,
        maxHoldMinutes,
        strategyOverrides: overrides,
      });

      if (stepRes.closed && stepRes.exitPrice !== undefined && stepRes.netR !== undefined) {
        const simStatus: SignalPhysicsAudit["simStatus"] =
          stepRes.outcome === "WIN"
            ? "WIN"
            : stepRes.outcome === "BREAKEVEN"
              ? "BREAKEVEN"
              : "LOSS";
        const r = recById.get(activePos.dossier.id);
        if (r) {
          r.simStatus = simStatus;
          r.exitReason = stepRes.exitReason ?? simStatus;
          r.fillTimeMs = activePos.fillTime;
          r.exitTimeMs = bar.time;
          r.dayKey = utcDayKey(activePos.fillTime);
          r.fillPrice = Number(activePos.entryPrice.toFixed(2));
          r.exitPrice = Number(stepRes.exitPrice.toFixed(2));
          r.netR = Number(stepRes.netR.toFixed(2));
          r.mfeR = Number(activePos.mfeR.toFixed(2));
          r.maeR = Number(activePos.maeR.toFixed(2));
          r.barsHeld = activePos.barsHeld;
          r.adverseGap = Number(activePos.adverseGap.toFixed(4));
          r.fillNetRR = Number(activePos.fillNetRR.toFixed(2));
          r.gappedThroughStop = Boolean(stepRes.gappedThroughStop);
          r.crossedDataGap = Boolean(activePos.crossedDataGap);
          r.crossedOutage = Boolean(activePos.crossedOutage);
          r.note = stepRes.note ?? "";
        }
        const closeOutcome = stepRes.outcome ?? "LOSS";
        engine.notifyTradeClosed(bar.time, closeOutcome, stepRes.netR, {
          magnetPrice: activePos.dossier.magnetPrice,
          magnetKind: activePos.dossier.magnetSwept,
          direction: activePos.dossier.direction,
          atr: activePos.triggerAtr,
          entryTimeMs: activePos.fillTime,
          opportunityId: activePos.dossier.phase3Decision?.opportunityId,
        });
        burstFilter.recordClosedOutcome({
          exitTimeMs: bar.time,
          outcome: closeOutcome,
          direction: activePos.dossier.direction,
          magnetKind: activePos.dossier.magnetSwept,
          magnetPrice: activePos.dossier.magnetPrice,
          entryPrice: activePos.dossier.intendedEntry,
          atr: activePos.triggerAtr,
        });
        lastTradeExitTime = bar.time;
        activePos = null;
      }
    }

    // Track current 5m bucket closed 1m bars causally
    const bucketStartMs = Math.floor(bar.time / M5_MS) * M5_MS;
    if (bar.time >= ws) {
      let arr = earlyBuckets.get(bucketStartMs);
      if (!arr) {
        arr = [];
        earlyBuckets.set(bucketStartMs, arr);
        // keep memory bounded
        if (earlyBuckets.size > 16) {
          const oldest = earlyBuckets.keys().next().value;
          if (oldest !== undefined) earlyBuckets.delete(oldest);
        }
      }
      arr.push(bar);
    }

    // Feed closed 1m bar to engine (exact causal state update)
    const normalDossier = engine.onClosed1mCandle(bar, 0);

    if (bar.time < ws) continue;

    let emittedDossier: TradeDossier | null = null;
    let emittedSource: "NORMAL_C1" | "EARLY_P1_1M" = "NORMAL_C1";
    let emittedTriggerAtr = 1;
    let emittedOppCount = 0;

    // Early 1m P1 route ONLY inside non-closing minutes (0, 1, 2, 3) of a 5m bucket
    const is5mCloseMin = bar.time - bucketStartMs >= 4 * 60_000;
    if (enableEarlyP1 && !is5mCloseMin && !earlyClaimedBuckets.has(bucketStartMs)) {
      const m1s = earlyBuckets.get(bucketStartMs) ?? [];
      const earlyRes = evaluateEarlyP1WithFullC1Checks({
        engine,
        bar,
        m1sInBucket: m1s,
        bucketStartMs,
        overrides,
        effectivePolicy,
      });
      if (earlyRes.skipReason) {
        earlyCounts.earlyBucketsWithTrigger++;
        earlySkipReasonsLogged.add(bucketStartMs);
        switch (earlyRes.skipReason) {
          case "MISSING_PREBUCKET": earlyCounts.skippedMissingPrebucket++; break;
          case "MACRO_NEWS": earlyCounts.skippedMacroNews++; break;
          case "COOLDOWN_2BAR": earlyCounts.skippedCooldown2Bar++; break;
          case "STOP_BOUNDS": earlyCounts.skippedStopBounds++; break;
          case "HARD_WALL_025": earlyCounts.skippedHardWall025++; break;
          case "MAJOR_DAILY_WALL": earlyCounts.skippedMajorDailyWall++; break;
          case "PSYCH_GUARD": earlyCounts.skippedPsychGuard++; break;
        }
      } else if (earlyRes.emitted && earlyRes.dossier) {
        earlyCounts.earlyBucketsWithTrigger++;
        earlyCounts.earlyEmitted++;
        if (earlyRes.unmappedOpposing) earlyCounts.earlyUnmappedOpposingAllowed++;
        emittedDossier = earlyRes.dossier;
        emittedSource = "EARLY_P1_1M";
        emittedTriggerAtr = earlyRes.triggerAtr ?? 1;
        emittedOppCount = earlyRes.opposingMagnetCount ?? 0;
      }
    }

    // Normal 5m C1 dossier (closing minute)
    if (normalDossier && normalDossier.triggerCandleTime >= ws) {
      const normBucket = Math.floor(normalDossier.triggerCandleTime / M5_MS) * M5_MS;
      if (
        enableEarlyP1 &&
        normalDossier.playbookId === "TREND_VALUE_PULLBACK" &&
        earlyClaimedBuckets.has(normBucket)
      ) {
        earlyCounts.normal5mDedupedSameBucket++;
      } else {
        if (enableEarlyP1 && normalDossier.playbookId === "TREND_VALUE_PULLBACK" && earlySkipReasonsLogged.has(normBucket)) {
          earlyCounts.normal5mRetainedAfterEarlySkip++;
        }
        emittedDossier = normalDossier;
        emittedSource = "NORMAL_C1";
        emittedTriggerAtr = getLatestAtr(engine.getCandles("5m"), 14) ?? 1;
        emittedOppCount =
          normalDossier.opposingWallDistNetR !== null && normalDossier.opposingWallDistNetR !== undefined
            ? 1
            : 0;
      }
    }

    if (!emittedDossier) continue;

    const decisionTimeMs =
      emittedSource === "EARLY_P1_1M"
        ? bar.time + 60_000
        : emittedDossier.triggerCandleTime + TF_MS[emittedDossier.triggerTimeframe];
    const setupKey = stableSetupKey(
      emittedSource === "EARLY_P1_1M"
        ? bucketStartMs
        : Math.floor(emittedDossier.triggerCandleTime / M5_MS) * M5_MS,
      emittedDossier.direction,
      emittedDossier.playbookId ?? "UNKNOWN"
    );
    const expiryMinutes = profile.entryExpiryMinutes;
    const expiresAt = bar.time + expiryMinutes * 60_000;

    const rec: SimRecord = {
      arm,
      windowId,
      setupKey,
      dossierId: emittedDossier.id,
      source: emittedSource,
      bucketStartMs:
        emittedSource === "EARLY_P1_1M"
          ? bucketStartMs
          : Math.floor(emittedDossier.triggerCandleTime / M5_MS) * M5_MS,
      decisionTimeMs,
      fillTimeMs: null,
      exitTimeMs: null,
      direction: emittedDossier.direction,
      playbookId: emittedDossier.playbookId ?? "UNKNOWN",
      session: emittedDossier.session,
      dayKey: utcDayKey(decisionTimeMs),
      simStatus: "UNFILLED",
      exitReason: "",
      fillPrice: null,
      stopLoss: emittedDossier.stopLoss,
      takeProfit: emittedDossier.takeProfit,
      exitPrice: null,
      netR: null,
      mfeR: 0,
      maeR: 0,
      barsHeld: 0,
      adverseGap: 0,
      fillNetRR: 0,
      gappedThroughStop: false,
      crossedDataGap: false,
      crossedOutage: false,
      convictionScore: emittedDossier.convictionScore ?? 0,
      setupGrade: emittedDossier.setupGrade ?? "A",
      deskRecommendation: emittedDossier.deskRecommendation ?? "HUMAN_REVIEW",
      deskStatus: "PENDING",
      opposingMagnetCount: emittedOppCount,
      opposingWallDistNetR: emittedDossier.opposingWallDistNetR ?? null,
      softMagnetWarning: emittedDossier.softMagnetWarning ?? "",
      pillars: parsePillars(emittedDossier),
      note: "",
    };
    records.push(rec);
    recById.set(rec.dossierId, rec);

    // Causal policy admission gate (identical to range-analyzer.ts:1252-1319)
    if (emittedDossier.deskRecommendation === "AUTO_VETO") {
      vetoedCount++;
      rec.deskStatus = "VETOED";
      rec.note = `[POLICY_VETO:${effectivePolicy}]`;
      if (emittedSource === "EARLY_P1_1M") earlyCounts.skippedConvictionNotAdmitted++;
      continue;
    }
    const autoAdmitted = isDossierAdmittedByPolicy(emittedDossier, effectivePolicy as any);
    if (!autoAdmitted) {
      pendingReviewCount++;
      rec.deskStatus = "PENDING";
      rec.note = `[POLICY_PENDING:${effectivePolicy}]`;
      if (emittedSource === "EARLY_P1_1M") earlyCounts.skippedConvictionNotAdmitted++;
      continue;
    }

    rec.deskStatus = "APPROVED";
    uniqueApprovals++;
    const appDay = utcDayKey(decisionTimeMs);
    approvedByDay.set(appDay, (approvedByDay.get(appDay) ?? 0) + 1);
    if (emittedSource === "EARLY_P1_1M") earlyCounts.earlyApproved++;

    const blockedByActive = Boolean(activePos || pendingOrder);
    if (blockedByActive) {
      overlapSkippedCount++;
      rec.deskStatus = "OVERLAP_INFO";
      rec.simStatus = "SKIPPED_WHILE_BUSY";
      rec.note = "Skipped: earlier position still active when signal confirmed";
      if (emittedSource === "EARLY_P1_1M") earlyCounts.skippedOverlapBusy++;
      continue;
    }

    const burstDec = burstFilter.evaluate(emittedDossier, emittedTriggerAtr);
    if (burstDec.alertSuppressed) {
      rec.simStatus = "UNFILLED";
      rec.note = `[SUPPRESSED:${burstDec.visibilityReason}] ${burstDec.detail}`;
      if (emittedSource === "EARLY_P1_1M") earlyCounts.skippedBurstFilter++;
      continue;
    }

    pendingOrder = {
      dossier: emittedDossier,
      expiresAt,
      eligibleFromMs: bar.time + 1,
      maxAdverseGap: 0.35 * emittedTriggerAtr,
      triggerAtr: emittedTriggerAtr,
      setupKey,
      source: emittedSource,
      bucketStartMs: rec.bucketStartMs,
      decisionTimeMs,
      opposingMagnetCount: emittedOppCount,
    };
  }

  // Finalize open position or pending order at window end
  if (pendingOrder) {
    const r = recById.get(pendingOrder.dossier.id);
    if (r) {
      r.simStatus = "UNFILLED";
      r.note = "No eligible post-close open fill before window end";
    }
    if (pendingOrder.source === "EARLY_P1_1M") earlyCounts.earlyUnfilled++;
  }
  if (activePos) {
    const r = recById.get(activePos.dossier.id);
    if (r) {
      r.simStatus = "OPEN_AT_END";
      r.fillTimeMs = activePos.fillTime;
      r.fillPrice = Number(activePos.entryPrice.toFixed(2));
      r.mfeR = Number(activePos.mfeR.toFixed(2));
      r.maeR = Number(activePos.maeR.toFixed(2));
      r.barsHeld = activePos.barsHeld;
      r.crossedDataGap = Boolean(activePos.crossedDataGap);
      r.crossedOutage = Boolean(activePos.crossedOutage);
      r.note = "Position still open at end of fetched window";
    }
  }

  void lastTradeExitTime;
  return {
    records,
    uniqueApprovals,
    approvedByDay: Object.fromEntries(approvedByDay.entries()),
    pendingReviewCount,
    vetoedCount,
    overlapSkippedCount,
    earlyCounts,
  };
}

function isClosed(r: SimRecord): boolean {
  return r.simStatus === "WIN" || r.simStatus === "LOSS" || r.simStatus === "BREAKEVEN";
}

function runSingleWindow(windowId: string): void {
  assertZeroCost(`init_${windowId}`);
  const win = WINDOWS.find((w) => w.id === windowId);
  if (!win) throw new Error(`Unknown window ${windowId}`);
  const ws = Date.parse(`${win.startIso}T00:00:00.000Z`);
  const we = Date.parse(`${win.endIso}T23:59:59.999Z`);
  const db = new Database(ARCHIVE_PATH, { readonly: true });
  const postReserve = db
    .prepare("SELECT COUNT(*) as n FROM candles_cache WHERE instrument='XAUUSD' AND time > ?")
    .get(Date.parse("2026-12-30T23:59:59.999Z")) as { n: number };
  if (postReserve.n !== 0) {
    throw new Error(`FORWARD_RESERVE_GUARD: found ${postReserve.n} rows after 2026-12-30!`);
  }
  const bars = loadCandles(db, ws - WARMUP_DAYS * DAY_MS, we);
  db.close();

  const eligStats = computeEligibleStats(bars, ws, we);
  const c1Prof = resolveScalpProfile("XAUUSD", "C1_SELECTIVE_LIQUIDITY");
  const c1Overrides = makeZeroOverrides(c1Prof.overrides);

  // 1. Canonical direct zero-cost C1 run (ground truth control)
  const canonRes = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: bars,
    analysisStartMs: ws,
    analysisEndMs: we,
    riskPctOverride: 0.25,
    costModel: ZERO_COST,
    strategyOverrides: c1Overrides,
    autoApprovePolicy: c1Overrides.autoApprovePolicy ?? "AUTO_A_PLUS_PLUS_HIGH_ATR",
  });
  for (const s of canonRes.signals) {
    if (s.liveSpread !== 0 || s.estimatedRoundTripCost !== 0) {
      throw new Error(`ZERO_COST_LEAK_CANON: ${s.id}`);
    }
  }
  const canonExec = canonRes.signalPhysics
    .filter((p) => p.simStatus === "WIN" || p.simStatus === "LOSS" || p.simStatus === "BREAKEVEN")
    .sort((a, b) => (a.fillTime ?? 0) - (b.fillTime ?? 0));

  // 2. Arm A replay (early switch DISABLED) — must match canonical trade-by-trade!
  const armA = runArmReplay({ windowId, arm: "A", bars, ws, we, overrides: c1Overrides, enableEarlyP1: false });
  const armAExec = armA.records.filter(isClosed).sort((a, b) => (a.fillTimeMs ?? 0) - (b.fillTimeMs ?? 0));

  const parityMismatches: string[] = [];
  if (canonExec.length !== armAExec.length) {
    parityMismatches.push(`COUNT_MISMATCH: canon=${canonExec.length} armA=${armAExec.length}`);
  }
  for (let i = 0; i < Math.min(canonExec.length, armAExec.length); i++) {
    const c = canonExec[i];
    const a = armAExec[i];
    if (
      c.dossierId !== a.dossierId ||
      c.fillTime !== a.fillTimeMs ||
      c.exitTime !== a.exitTimeMs ||
      c.simStatus !== a.simStatus ||
      c.netR !== a.netR ||
      c.fillPrice !== a.fillPrice ||
      c.exitPrice !== a.exitPrice
    ) {
      parityMismatches.push(`IDX_${i}: canon=${c.dossierId}/${c.netR}/${c.fillPrice} vs armA=${a.dossierId}/${a.netR}/${a.fillPrice}`);
      if (parityMismatches.length >= 10) break;
    }
  }

  // 3. Arm B replay (early 1m P1 switch ENABLED, full C1 protections, independent state!)
  const armB = runArmReplay({ windowId, arm: "B", bars, ws, we, overrides: c1Overrides, enableEarlyP1: true });
  const armBExec = armB.records.filter(isClosed);

  // 4. Causal lookahead truncation tests on BOTH arms (including early-only & replaced same-bucket!)
  const aExecKeys = new Set(armAExec.map((r) => r.setupKey));
  const bExecKeys = new Set(armBExec.map((r) => r.setupKey));
  const sampleA = [
    armAExec.find((r) => r.playbookId === "TREND_VALUE_PULLBACK" && r.direction === "LONG"),
    armAExec.find((r) => r.playbookId === "TREND_VALUE_PULLBACK" && r.direction === "SHORT"),
  ].filter((x): x is SimRecord => Boolean(x));
  const sampleEarlyOnly = armBExec.find((r) => r.source === "EARLY_P1_1M" && !aExecKeys.has(r.setupKey));
  const sampleReplaced = armBExec.find((r) => r.source === "EARLY_P1_1M" && aExecKeys.has(r.setupKey));
  const truncChecks: Array<{ arm: string; kind: string; id: string; match: boolean; note: string }> = [];

  for (const tgt of sampleA) {
    const cutBars = bars.filter((b) => b.time < tgt.decisionTimeMs && b.time >= tgt.decisionTimeMs - 26 * DAY_MS);
    const tRun = runArmReplay({
      windowId, arm: "A", bars: cutBars, ws: Math.max(ws, tgt.decisionTimeMs - 2 * DAY_MS),
      we: tgt.decisionTimeMs - 1, overrides: c1Overrides, enableEarlyP1: false,
    });
    const found = tRun.records.find((r) => r.dossierId === tgt.dossierId);
    const match = Boolean(
      found &&
      found.direction === tgt.direction &&
      found.stopLoss === tgt.stopLoss &&
      found.takeProfit === tgt.takeProfit &&
      found.convictionScore === tgt.convictionScore &&
      found.setupGrade === tgt.setupGrade
    );
    truncChecks.push({ arm: "A", kind: "CONTROL_P1", id: tgt.dossierId, match, note: found ? (match ? "EXACT_MATCH" : "FIELD_DIFF") : "MISSING" });
  }

  for (const [kind, tgt] of [["EARLY_ONLY", sampleEarlyOnly], ["REPLACED_SAME_BUCKET", sampleReplaced]] as const) {
    if (!tgt) continue;
    const cutBars = bars.filter((b) => b.time < tgt.decisionTimeMs && b.time >= tgt.decisionTimeMs - 26 * DAY_MS);
    const tRun = runArmReplay({
      windowId, arm: "B", bars: cutBars, ws: Math.max(ws, tgt.decisionTimeMs - 2 * DAY_MS),
      we: tgt.decisionTimeMs - 1, overrides: c1Overrides, enableEarlyP1: true,
    });
    const found = tRun.records.find((r) => r.dossierId === tgt.dossierId);
    const match = Boolean(
      found &&
      found.direction === tgt.direction &&
      found.stopLoss === tgt.stopLoss &&
      found.takeProfit === tgt.takeProfit &&
      found.convictionScore === tgt.convictionScore &&
      found.setupGrade === tgt.setupGrade
    );
    truncChecks.push({ arm: "B", kind, id: tgt.dossierId, match, note: found ? (match ? "EXACT_MATCH" : "FIELD_DIFF") : "MISSING" });
  }

  // Verify one position per opportunity inside each arm
  const dupOppA = armAExec.length - aExecKeys.size;
  const dupOppB = armBExec.length - bExecKeys.size;

  // Record canonical vs Arm A diff (should be 0!)
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const cachePath = path.join(OUT_DIR, `etc-win-${windowId}.json`);
  fs.writeFileSync(cachePath, JSON.stringify({
    windowId,
    eligStats,
    canonExecCount: canonExec.length,
    canonNetR: round(canonExec.reduce((s, p) => s + (p.netR ?? 0), 0), 4),
    parityMismatches,
    dupOppA,
    dupOppB,
    truncChecks,
    armA,
    armB,
  }));
  console.log(
    `[etc][${windowId}] canon=${canonExec.length} armA=${armAExec.length} parityErr=${parityMismatches.length} armB=${armBExec.length} earlyEmit=${armB.earlyCounts.earlyEmitted} earlyFill=${armB.earlyCounts.earlyFilled} dupA=${dupOppA} dupB=${dupOppB} trunc=${truncChecks.filter((t) => t.match).length}/${truncChecks.length}`
  );
}

function summarizeRecords(execs: SimRecord[], eligDays: string[], approvedByDay: Record<string, number>, uniqueApprovals: number) {
  const n = execs.length;
  const W = execs.filter((r) => (r.netR ?? 0) > 0).length;
  const L = execs.filter((r) => (r.netR ?? 0) < 0).length;
  const F = execs.filter((r) => (r.netR ?? 0) === 0).length;
  const fullTp = execs.filter((r) => r.exitReason === "TP").length;
  const netR = round(execs.reduce((s, r) => s + (r.netR ?? 0), 0), 2);
  const gp = execs.filter((r) => (r.netR ?? 0) > 0).reduce((s, r) => s + (r.netR ?? 0), 0);
  const gl = Math.abs(execs.filter((r) => (r.netR ?? 0) < 0).reduce((s, r) => s + (r.netR ?? 0), 0));
  const ci = computeWilson95(W, n);
  const tpCi = computeWilson95(fullTp, n);
  let eq = 1, peakEq = 1, maxDdEq = 0, cumR = 0, peakR = 0, maxDdR = 0;
  for (const r of [...execs].sort((a, b) => (a.exitTimeMs ?? 0) - (b.exitTimeMs ?? 0))) {
    const v = r.netR ?? 0;
    cumR += v; if (cumR > peakR) peakR = cumR; if (peakR - cumR > maxDdR) maxDdR = peakR - cumR;
    eq *= 1 + (v * 0.25) / 100; if (eq > peakEq) peakEq = eq;
    const dd = peakEq > 0 ? ((peakEq - eq) / peakEq) * 100 : 0; if (dd > maxDdEq) maxDdEq = dd;
  }
  const execByDay = new Map<string, number>();
  for (const r of execs) execByDay.set(r.dayKey, (execByDay.get(r.dayKey) ?? 0) + 1);
  let zeroDays = 0, app3to5 = 0, exec3to4 = 0, over4 = 0;
  for (const d of eligDays) {
    const ac = approvedByDay[d] ?? 0;
    const ec = execByDay.get(d) ?? 0;
    if (ec === 0) zeroDays++;
    if (ac >= 3 && ac <= 5) app3to5++;
    if (ec >= 3 && ec <= 4) exec3to4++;
    if (ec > 4) over4++;
  }
  return {
    n, wins: W, losses: L, flats: F,
    wrPct: n > 0 ? round((W / n) * 100, 2) : 0,
    wrCi95: [round(ci.lowPct, 2), round(ci.highPct, 2)],
    fullTpCount: fullTp,
    fullTpPct: n > 0 ? round((fullTp / n) * 100, 2) : 0,
    fullTpCi95: [round(tpCi.lowPct, 2), round(tpCi.highPct, 2)],
    netR,
    expR: n > 0 ? round(netR / n, 4) : 0,
    pf: gl > 0 ? round(gp / gl, 2) : gp > 0 ? 99 : 0,
    maxDdR: round(maxDdR, 2),
    maxDdEquityPct: round(maxDdEq, 2),
    uniqueApprovals,
    approvalsPerDay: round(uniqueApprovals / eligDays.length, 2),
    fillsPerDay: round(n / eligDays.length, 2),
    zeroDays,
    daysWith3to5Approvals: app3to5,
    daysWith3to4Executions: exec3to4,
    daysOver4Executions: over4,
    censoredDataGap: execs.filter((r) => r.crossedDataGap || r.crossedOutage).length,
    gappedThroughStop: execs.filter((r) => r.gappedThroughStop).length,
  };
}

function pairedDayBlockBootstrap(armB: SimRecord[], armA: SimRecord[], eligDays: string[], isFullTp: boolean, seed: number, iters = 2000) {
  const bW = new Map<string, number>(), bN = new Map<string, number>();
  const aW = new Map<string, number>(), aN = new Map<string, number>();
  for (const r of armB) {
    bN.set(r.dayKey, (bN.get(r.dayKey) ?? 0) + 1);
    if (isFullTp ? r.exitReason === "TP" : (r.netR ?? 0) > 0) bW.set(r.dayKey, (bW.get(r.dayKey) ?? 0) + 1);
  }
  for (const r of armA) {
    aN.set(r.dayKey, (aN.get(r.dayKey) ?? 0) + 1);
    if (isFullTp ? r.exitReason === "TP" : (r.netR ?? 0) > 0) aW.set(r.dayKey, (aW.get(r.dayKey) ?? 0) + 1);
  }
  const rng = seededRng(seed);
  const diffs: number[] = [];
  for (let i = 0; i < iters; i++) {
    let bw = 0, bn = 0, aw = 0, an = 0;
    for (let j = 0; j < eligDays.length; j++) {
      const d = eligDays[Math.floor(rng() * eligDays.length)];
      bw += bW.get(d) ?? 0; bn += bN.get(d) ?? 0;
      aw += aW.get(d) ?? 0; an += aN.get(d) ?? 0;
    }
    const rB = bn > 0 ? (bw / bn) * 100 : 0;
    const rA = an > 0 ? (aw / an) * 100 : 0;
    diffs.push(rB - rA);
  }
  diffs.sort((x, y) => x - y);
  const obsB = armB.length > 0 ? (armB.filter((r) => (isFullTp ? r.exitReason === "TP" : (r.netR ?? 0) > 0)).length / armB.length) * 100 : 0;
  const obsA = armA.length > 0 ? (armA.filter((r) => (isFullTp ? r.exitReason === "TP" : (r.netR ?? 0) > 0)).length / armA.length) * 100 : 0;
  return {
    armAPct: round(obsA, 2),
    armBPct: round(obsB, 2),
    diffPp: round(obsB - obsA, 2),
    ci95LowPp: round(diffs[Math.floor(iters * 0.025)] ?? 0, 2),
    ci95HighPp: round(diffs[Math.floor(iters * 0.975)] ?? 0, 2),
  };
}

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return s.includes(",") || s.includes('"') || s.includes("\n") ? `"${s.replace(/"/g, '""')}"` : s;
}

function mergeAll(): void {
  const eligDays: string[] = [];
  const missingByWin: Record<string, unknown> = {};
  const parityAll: string[] = [];
  const truncAll: Array<{ windowId: string; arm: string; kind: string; id: string; match: boolean; note: string }> = [];
  const allAExec: SimRecord[] = [];
  const allBExec: SimRecord[] = [];
  const allARecs: SimRecord[] = [];
  const allBRecs: SimRecord[] = [];
  const appByDayA: Record<string, number> = {};
  const appByDayB: Record<string, number> = {};
  let uniqAppA = 0, uniqAppB = 0, canonTotal = 0, canonNetR = 0;
  let dupOppATot = 0, dupOppBTot = 0;
  const earlyTotals: EarlyGateCounts = {
    earlyBucketsWithTrigger: 0, skippedMissingPrebucket: 0, skippedMacroNews: 0,
    skippedCooldown2Bar: 0, skippedStopBounds: 0, skippedHardWall025: 0,
    skippedMajorDailyWall: 0, skippedPsychGuard: 0, skippedConvictionNotAdmitted: 0,
    skippedBurstFilter: 0, skippedOverlapBusy: 0, earlyEmitted: 0, earlyApproved: 0,
    earlyUnfilled: 0, earlyFilled: 0, earlyUnmappedOpposingAllowed: 0,
    normal5mDedupedSameBucket: 0, normal5mRetainedAfterEarlySkip: 0,
  };

  for (const w of WINDOWS) {
    const raw = JSON.parse(fs.readFileSync(path.join(OUT_DIR, `etc-win-${w.id}.json`), "utf8"));
    eligDays.push(...raw.eligStats.eligibleDays);
    missingByWin[w.id] = raw.eligStats;
    canonTotal += raw.canonExecCount;
    canonNetR += raw.canonNetR;
    parityAll.push(...raw.parityMismatches.map((m: string) => `[${w.id}] ${m}`));
    dupOppATot += raw.dupOppA;
    dupOppBTot += raw.dupOppB;
    for (const tc of raw.truncChecks) truncAll.push({ windowId: w.id, ...tc });
    allARecs.push(...raw.armA.records);
    allBRecs.push(...raw.armB.records);
    allAExec.push(...(raw.armA.records as SimRecord[]).filter(isClosed));
    allBExec.push(...(raw.armB.records as SimRecord[]).filter(isClosed));
    uniqAppA += raw.armA.uniqueApprovals;
    uniqAppB += raw.armB.uniqueApprovals;
    Object.assign(appByDayA, raw.armA.approvedByDay);
    Object.assign(appByDayB, raw.armB.approvedByDay);
    for (const k of Object.keys(earlyTotals) as Array<keyof EarlyGateCounts>) {
      earlyTotals[k] += raw.armB.earlyCounts[k];
    }
  }
  eligDays.sort();

  const sumA = summarizeRecords(allAExec, eligDays, appByDayA, uniqAppA);
  const sumB = summarizeRecords(allBExec, eligDays, appByDayB, uniqAppB);
  const bootWr = pairedDayBlockBootstrap(allBExec, allAExec, eligDays, false, 7001, 2000);
  const bootTp = pairedDayBlockBootstrap(allBExec, allAExec, eligDays, true, 7002, 2000);

  const byWindow: Record<string, { A: any; B: any }> = {};
  for (const w of WINDOWS) {
    const wDays = eligDays.filter((d) => d.startsWith(w.id === "2025_H1" ? "2025" : w.id));
    const wAppA = wDays.reduce((s, d) => s + (appByDayA[d] ?? 0), 0);
    const wAppB = wDays.reduce((s, d) => s + (appByDayB[d] ?? 0), 0);
    byWindow[w.id] = {
      A: summarizeRecords(allAExec.filter((r) => r.windowId === w.id), wDays, appByDayA, wAppA),
      B: summarizeRecords(allBExec.filter((r) => r.windowId === w.id), wDays, appByDayB, wAppB),
    };
  }

  // Classify every unique stable setupKey across Arm A and Arm B executed sets
  const aByKey = new Map(allAExec.map((r) => [r.setupKey, r]));
  const bByKey = new Map(allBExec.map((r) => [r.setupKey, r]));
  const allKeys = new Set([...aByKey.keys(), ...bByKey.keys()]);
  const joinedRows: Array<Record<string, unknown>> = [];
  let unchanged = 0, sameOppEarlier = 0, baselineOnly = 0, baselineOnlyP1 = 0, baselineOnlyP3 = 0, earlyOnly = 0, normalBOnly = 0;
  let winsGained = 0, winnersLost = 0, changedLossToWin = 0, changedWinToLoss = 0;

  for (const k of [...allKeys].sort()) {
    const a = aByKey.get(k);
    const b = bByKey.get(k);
    let category = "";
    if (a && b) {
      if (a.dossierId === b.dossierId) {
        category = "UNCHANGED";
        unchanged++;
      } else {
        category = "SAME_OPP_ENTERED_EARLIER";
        sameOppEarlier++;
        if ((a.netR ?? 0) <= 0 && (b.netR ?? 0) > 0) changedLossToWin++;
        if ((a.netR ?? 0) > 0 && (b.netR ?? 0) <= 0) changedWinToLoss++;
      }
    } else if (a && !b) {
      category = a.playbookId === "RANGE_SWEEP_REVERSION" ? "BASELINE_ONLY_BLOCKED_P3" : "BASELINE_ONLY_P1";
      baselineOnly++;
      if (a.playbookId === "RANGE_SWEEP_REVERSION") baselineOnlyP3++;
      else baselineOnlyP1++;
      if ((a.netR ?? 0) > 0) winnersLost++;
    } else if (!a && b) {
      if (b.source === "EARLY_P1_1M") {
        category = "EARLY_ONLY";
        earlyOnly++;
      } else {
        category = "NORMAL_B_ONLY";
        normalBOnly++;
      }
      if ((b.netR ?? 0) > 0) winsGained++;
    }
    const ref = b ?? a!;
    joinedRows.push({
      setupKey: k,
      windowId: ref.windowId,
      category,
      playbookId: ref.playbookId,
      direction: ref.direction,
      session: ref.session,
      a_dossierId: a?.dossierId ?? "",
      a_source: a?.source ?? "",
      a_fillTimeIso: a?.fillTimeMs ? new Date(a.fillTimeMs).toISOString() : "",
      a_fillPrice: a?.fillPrice ?? "",
      a_exitReason: a?.exitReason ?? "",
      a_netR: a?.netR ?? "",
      a_score: a?.convictionScore ?? "",
      b_dossierId: b?.dossierId ?? "",
      b_source: b?.source ?? "",
      b_fillTimeIso: b?.fillTimeMs ? new Date(b.fillTimeMs).toISOString() : "",
      b_fillPrice: b?.fillPrice ?? "",
      b_exitReason: b?.exitReason ?? "",
      b_netR: b?.netR ?? "",
      b_score: b?.convictionScore ?? "",
    });
  }

  // Write joined CSV
  const csvHeaders = Object.keys(joinedRows[0] ?? {});
  const csvBody = [
    csvHeaders.join(","),
    ...joinedRows.map((row) => csvHeaders.map((h) => csvCell(row[h])).join(",")),
  ].join("\n");
  fs.writeFileSync(path.join(OUT_DIR, "entry-test-corrected-joined.csv"), csvBody);

  // P1 Score 90+ vs <90 decomposition from canonical Arm A control run!
  const p1A = allAExec.filter((r) => r.playbookId === "TREND_VALUE_PULLBACK");
  const avg = (arr: SimRecord[], fn: (r: SimRecord) => number) =>
    arr.length ? round(arr.reduce((s, r) => s + fn(r), 0) / arr.length, 2) : 0;
  const groupStats = (arr: SimRecord[]) => {
    const w = arr.filter((r) => (r.netR ?? 0) > 0).length;
    const ci = computeWilson95(w, arr.length);
    return {
      n: arr.length,
      wins: w,
      losses: arr.filter((r) => (r.netR ?? 0) < 0).length,
      flats: arr.filter((r) => (r.netR ?? 0) === 0).length,
      wrPct: arr.length ? round((w / arr.length) * 100, 1) : 0,
      ci95: [round(ci.lowPct, 1), round(ci.highPct, 1)],
      netR: round(arr.reduce((s, r) => s + (r.netR ?? 0), 0), 2),
      avgScore: avg(arr, (r) => r.convictionScore),
      avgP1Mtf: avg(arr, (r) => r.pillars.p1Mtf),
      avgP2Value: avg(arr, (r) => r.pillars.p2Value),
      avgP3Trap: avg(arr, (r) => r.pillars.p3Trap),
      avgP4Candle: avg(arr, (r) => r.pillars.p4Candle),
      avgP5Target: avg(arr, (r) => r.pillars.p5Target),
      avgP6Psych: avg(arr, (r) => r.pillars.p6PsychRegime),
      avgConvPen: avg(arr, (r) => r.pillars.convPen),
      avgBodyRatio: avg(arr, (r) => r.pillars.bodyRatio),
      avgEmaDist: avg(arr, (r) => r.pillars.ema20DistAtr),
      avgAdrPct: avg(arr, (r) => r.pillars.adrUsedPct),
      avgAtrRatio: avg(arr, (r) => r.pillars.atrRatio),
    };
  };

  const p1ScoreByDir: Record<string, any> = {};
  for (const dir of ["LONG", "SHORT"] as const) {
    p1ScoreByDir[`${dir}_LT90`] = groupStats(p1A.filter((r) => r.direction === dir && r.convictionScore < 90));
    p1ScoreByDir[`${dir}_90PLUS`] = groupStats(p1A.filter((r) => r.direction === dir && r.convictionScore >= 90));
  }
  const p1ScoreBySession: Record<string, any> = {};
  for (const sess of [...new Set(p1A.map((r) => r.session))].sort()) {
    p1ScoreBySession[`${sess}_LT90`] = groupStats(p1A.filter((r) => r.session === sess && r.convictionScore < 90));
    p1ScoreBySession[`${sess}_90PLUS`] = groupStats(p1A.filter((r) => r.session === sess && r.convictionScore >= 90));
  }
  const p1ScoreByWindow: Record<string, any> = {};
  for (const w of WINDOWS) {
    p1ScoreByWindow[`${w.id}_LT90`] = groupStats(p1A.filter((r) => r.windowId === w.id && r.convictionScore < 90));
    p1ScoreByWindow[`${w.id}_90PLUS`] = groupStats(p1A.filter((r) => r.windowId === w.id && r.convictionScore >= 90));
  }

  // Pick one matched winner (<90) and loser (90+) in P1 on same direction & session, closest date
  const p190Losses = p1A.filter((r) => r.convictionScore >= 90 && (r.netR ?? 0) < 0);
  const p1Lt90Wins = p1A.filter((r) => r.convictionScore < 90 && (r.netR ?? 0) > 0);
  let bestPair: { win: SimRecord; loss: SimRecord; diffDays: number } | null = null;
  for (const loss of p190Losses) {
    for (const win of p1Lt90Wins) {
      if (win.direction !== loss.direction || win.session !== loss.session) continue;
      const dd = Math.abs(win.bucketStartMs - loss.bucketStartMs) / DAY_MS;
      if (!bestPair || dd < bestPair.diffDays) {
        bestPair = { win, loss, diffDays: round(dd, 2) };
      }
    }
  }

  // Check pillar-by-pillar sub-scores inside P1 (e.g. P4 candle body, P6 killzone/ADR)
  const p1SubSplits = {
    body_gte_070: groupStats(p1A.filter((r) => r.pillars.bodyRatio >= 0.7)),
    body_060_069: groupStats(p1A.filter((r) => r.pillars.bodyRatio >= 0.6 && r.pillars.bodyRatio < 0.7)),
    body_lt_060: groupStats(p1A.filter((r) => r.pillars.bodyRatio < 0.6)),
    adr_lte_65: groupStats(p1A.filter((r) => r.pillars.adrUsedPct <= 65)),
    adr_gt_65: groupStats(p1A.filter((r) => r.pillars.adrUsedPct > 65)),
    softWall_yes: groupStats(p1A.filter((r) => r.pillars.convPen < 0)),
    softWall_no: groupStats(p1A.filter((r) => r.pillars.convPen === 0)),
    p2_20: groupStats(p1A.filter((r) => r.pillars.p2Value === 20)),
    p2_lt20: groupStats(p1A.filter((r) => r.pillars.p2Value < 20)),
  };

  // Cleanup temp per-window cache files
  for (const w of WINDOWS) {
    const p = path.join(OUT_DIR, `etc-win-${w.id}.json`);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  const results = {
    generatedAtIso: new Date().toISOString(),
    strategyIds: {
      browserDefault: "V4_5_COMPOUNDER",
      apiDefaultWhenOmitted: "V4_MULTI_PLAYBOOK_5M",
      researchControlArmA: "C1_SELECTIVE_LIQUIDITY (zero-cost, early switch disabled)",
      treatmentArmB: "C1_SELECTIVE_LIQUIDITY + EARLY_P1_1M (zero-cost, full C1 protections)",
    },
    eligibleDaysTotal: eligDays.length,
    missingByWin,
    parity: {
      canonicalExecTotal: canonTotal,
      canonicalNetR: round(canonNetR, 2),
      armAExecTotal: sumA.n,
      armANetR: sumA.netR,
      mismatchCount: parityAll.length,
      mismatches: parityAll,
      status: parityAll.length === 0 ? "EXACT_TRADE_BY_TRADE_PARITY" : "INCONCLUSIVE_DRIFT",
    },
    duplicateOpportunities: { armA: dupOppATot, armB: dupOppBTot },
    lookaheadTruncationChecks: truncAll,
    overall: { armA: sumA, armB: sumB },
    byWindow,
    pairedBootstrap: { winRate: bootWr, fullTpRate: bootTp },
    earlyGateCounts: earlyTotals,
    setupClassification: {
      unchanged,
      sameOppEarlier,
      changedLossToWin,
      changedWinToLoss,
      baselineOnly,
      baselineOnlyP1,
      baselineOnlyP3,
      earlyOnly,
      normalBOnly,
      winsGainedFromNewEntries: winsGained,
      winnersLostFromBaselineOnly: winnersLost,
    },
    armRecordStatusCounts: {
      A_total: allARecs.length,
      A_openAtEnd: allARecs.filter((r) => r.simStatus === "OPEN_AT_END").length,
      A_unfilled: allARecs.filter((r) => r.simStatus === "UNFILLED").length,
      A_overlapSkipped: allARecs.filter((r) => r.simStatus === "SKIPPED_WHILE_BUSY").length,
      B_total: allBRecs.length,
      B_openAtEnd: allBRecs.filter((r) => r.simStatus === "OPEN_AT_END").length,
      B_unfilled: allBRecs.filter((r) => r.simStatus === "UNFILLED").length,
      B_overlapSkipped: allBRecs.filter((r) => r.simStatus === "SKIPPED_WHILE_BUSY").length,
    },
    p1Score90Forensics: {
      overall_LT90: groupStats(p1A.filter((r) => r.convictionScore < 90)),
      overall_90PLUS: groupStats(p1A.filter((r) => r.convictionScore >= 90)),
      byDirection: p1ScoreByDir,
      bySession: p1ScoreBySession,
      byWindow: p1ScoreByWindow,
      subSplits: p1SubSplits,
      matchedPair: bestPair,
    },
  };

  fs.writeFileSync(path.join(OUT_DIR, "entry-test-corrected-results.json"), JSON.stringify(results, null, 2));
  console.log("=== ENTRY TEST CORRECTED MERGE COMPLETE ===");
  console.log("Parity:", results.parity.status, `canon=${canonTotal}`, `armA=${sumA.n}`, `mismatches=${parityAll.length}`);
  console.log("Arm A:", JSON.stringify(sumA));
  console.log("Arm B:", JSON.stringify(sumB));
  console.log("Bootstrap WR:", JSON.stringify(bootWr));
  console.log("Bootstrap TP:", JSON.stringify(bootTp));
  console.log("Setup class:", JSON.stringify(results.setupClassification));
  console.log("Early gates:", JSON.stringify(earlyTotals));
  console.log("Trunc checks:", `${truncAll.filter((t) => t.match).length}/${truncAll.length}`);
}

const arg = process.argv[2] ?? "";
if (arg.startsWith("--window=")) {
  runSingleWindow(arg.slice("--window=".length));
} else if (arg === "--merge") {
  mergeAll();
} else {
  console.error("Usage: tsx scripts/entry-test-corrected.ts --window=2024|2025_H1|2026 | --merge");
  process.exit(1);
}
