import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { assessNewsCalendarCoverage } from "../src/core/news-blackout";
import {
  OPT_IN_V44_PROFILES,
  PRODUCTION_PROFILES,
  resolveActiveProfile,
} from "../src/core/production-profiles";
import { DeskPsychologyTracker } from "../src/core/psychology-guard";
import {
  bucketDealingRangePos,
  buildDeepReportJson,
  buildDeepReportMarkdown,
  type DeepReportInput,
} from "../src/core/report-builder";
import {
  evaluateActiveBarPhysics,
  type MutableActivePosState,
} from "../src/core/sim-helpers";
import { evaluateDisplacementConfirmation } from "../src/core/sweep-trigger";
import {
  MODE_PROFILES,
  resolveCostModelForPreset,
  type Candle,
  type MagnetLevel,
  type PendingSweep,
  type SignalPhysicsAudit,
  type StrategyExperimentConfig,
  type TradeDossier,
  type TradePsychologyContext,
} from "../src/core/types";
import {
  evaluateV4MultiPlaybookSetup,
  type V4RegimeClassification,
} from "../src/core/v4-playbook-engine";
import { fetchMergedFinageRange } from "../src/data/finage-rest";

const FIVE_MIN = 300_000;
const FIFTEEN_MIN = 900_000;
const ONE_MIN = 60_000;

function makeBar(
  time: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 100
): Candle {
  return { time, open, high, low, close, volume };
}

function makeMagnet(
  id: string,
  kind: MagnetLevel["kind"],
  side: MagnetLevel["side"],
  price: number,
  createdAt: number,
  mitigated = false
): MagnetLevel {
  return { id, instrument: "XAUUSD", kind, side, price, createdAt, mitigated };
}

function makePsychCtx(dealingRangePos: number): TradePsychologyContext {
  return {
    trendStack: "BULL_ALIGNED",
    setupArchetype: "TREND_VALUE_PULLBACK",
    adrUsedPct: 0.35,
    ema20DistAtr: 0.25,
    dealingRangePos,
    triggerBarRangeAtr: 1.0,
    tradesTodayAtEntry: 0,
    dailyPnlRAtEntry: 0,
    consecutiveLossesAtEntry: 0,
    mentalState: "CALM",
    guardrailChecksPassed: ["SESSION_OK"],
  };
}

function makeDossier(overrides?: Partial<TradeDossier>): TradeDossier {
  return {
    id: "TEST_V44_1",
    createdAt: Date.parse("2026-02-10T10:00:00Z"),
    instrument: "XAUUSD",
    mode: "SCALP",
    direction: "LONG",
    setupTimeframe: "15m",
    triggerTimeframe: "5m",
    magnetSwept: "P1_SWEEP_EMA20_PULLBACK",
    magnetPrice: 2900,
    htfBias: "BULLISH_DRAW",
    session: "LONDON_OPEN",
    atrRatio: 1.0,
    intendedEntry: 2900,
    stopLoss: 2890,
    takeProfit: 2920,
    targetLabel: "Value 2.00R",
    liveSpread: 0.3,
    estimatedRoundTripCost: 0.57,
    grossRR: 2.0,
    netRR: 1.85,
    riskPct: 0.25,
    triggerCandleTime: Date.parse("2026-02-10T10:00:00Z"),
    notes: [],
    decision: "PENDING",
    outcome: "OPEN",
    setupGrade: "A+",
    convictionScore: 88,
    deskRecommendation: "AUTO_APPROVE",
    playbookId: "TREND_VALUE_PULLBACK",
    executionRegime: "TREND_BULL",
    ...overrides,
  };
}

/**
 * Builds a deterministic 56-bar 5m uptrend pullback series + 30-bar 15m context
 * centered near entry so TREND_VALUE_PULLBACK LONG fires cleanly without hitting
 * the psychology overextension guard.
 */
function buildTrendPullbackLongSeries(): {
  candles: Candle[];
  contextCandles: Candle[];
  nowMs: number;
  classification: V4RegimeClassification;
} {
  const startMs = Date.parse("2026-02-10T05:00:00Z");
  const candles: Candle[] = [];
  let px = 2880;

  for (let i = 0; i < 45; i++) {
    const t = startMs + i * FIVE_MIN;
    const open = px;
    const close = px + 0.5;
    const high = close + 0.6;
    const low = open - 0.4;
    candles.push(makeBar(t, open, high, low, close));
    px = close;
  }

  // Gentle consolidation around EMA20 so pullback stays inside the 1.45 ATR chase cap
  for (let i = 45; i < 53; i++) {
    const t = startMs + i * FIVE_MIN;
    const delta = i % 2 === 0 ? 0.3 : -0.2;
    const open = px;
    const close = px + delta;
    const high = Math.max(open, close) + 0.6;
    const low = Math.min(open, close) - 0.6;
    candles.push(makeBar(t, open, high, low, close));
    px = close;
  }

  // Bar 53 (prevBar2): mild dip
  const t53 = startMs + 53 * FIVE_MIN;
  candles.push(makeBar(t53, px, px + 0.4, px - 1.6, px - 1.1));

  // Bar 54 (prevBar): liquidity dip below recent lows and near EMA20
  const t54 = startMs + 54 * FIVE_MIN;
  const dipLow = px - 3.0;
  candles.push(makeBar(t54, px - 1.1, px - 0.5, dipLow, px - 1.5));

  // Bar 55 (trigger bar): sweeps prevBar low slightly, closes bullish near EMA20
  const t55 = startMs + 55 * FIVE_MIN;
  const trigClose = px + 0.6;
  candles.push(makeBar(t55, px - 1.6, px + 0.8, dipLow - 0.4, trigClose));

  // 15m context candles clustered cleanly around trigClose so EMA20 dist is ~0.1-0.4 ATR
  const contextCandles: Candle[] = [];
  for (let i = 0; i < 30; i++) {
    const t = t55 - (30 - i) * FIFTEEN_MIN;
    const base = trigClose - 2.0 + i * 0.06;
    contextCandles.push(makeBar(t, base, base + 2.2, base - 2.0, base + 0.2));
  }

  const lastBar = candles[candles.length - 1];
  const classification: V4RegimeClassification = {
    executionRegime: "TREND_BULL",
    bias: "BULLISH_DRAW",
    trendStackLabel: "BULL_ALIGNED",
    regime: {
      allowed: true,
      reason: "Test trend regime",
      session: "LONDON_OPEN",
      atr: 4.0,
      atrRatio: 1.0,
      inNewsBlackout: false,
    },
    contextAtr: 4.0,
  };

  return { candles, contextCandles, nowMs: lastBar.time + FIVE_MIN, classification };
}

function buildMinimalDeepReportInput(overrides?: Partial<DeepReportInput>): DeepReportInput {
  const closedSat = Date.parse("2026-02-14T15:00:00Z"); // Saturday (XAUUSD closed)
  const sig1 = makeDossier({
    id: "SIG_CLEAN",
    psychologyContext: makePsychCtx(0.15),
  });
  const sig2 = makeDossier({
    id: "SIG_OUTAGE",
    psychologyContext: makePsychCtx(0.85),
  });
  const phys: SignalPhysicsAudit[] = [
    {
      dossierId: "SIG_CLEAN",
      simStatus: "WIN",
      exitReason: "TP",
      fillTime: closedSat - 3600_000,
      exitTime: closedSat - 2100_000,
      fillPrice: 2900,
      exitPrice: 2912.5,
      mfeR: 1.35,
      maeR: 0.1,
      barsHeld: 25,
      netR: 1.25,
      crossedOutage: false,
      note: "",
    },
    {
      dossierId: "SIG_OUTAGE",
      simStatus: "WIN",
      exitReason: "TP",
      fillTime: closedSat - 120_000_000,
      exitTime: closedSat - 600_000,
      fillPrice: 2900,
      exitPrice: 2967.3,
      mfeR: 6.8,
      maeR: 0.1,
      barsHeld: 1990,
      netR: 6.73,
      crossedOutage: true,
      note: "",
    },
  ];
  return {
    instrument: "XAUUSD",
    mode: "SCALP",
    sourceUsed: "FINAGE_REST",
    fetchedAt: closedSat,
    durationMs: 120,
    liveSpread: 0.42,
    fetchReport: {
      totalChunks: 1,
      chunksFetchedFromApi: 0,
      chunksReusedFromCache: 1,
      failedChunks: [],
      warmupStartIso: "2026-01-20T00:00:00Z",
      analysisStartIso: "2026-02-01T00:00:00Z",
      analysisEndIso: "2026-02-14T15:00:00Z",
      totalMerged1mBars: 10000,
      fetchDurationMs: 50,
    },
    analysisStats: {
      warmupBarsProcessed: 5000,
      evaluationBarsProcessed: 5000,
      totalBarsProcessed: 10000,
      activeRegimeEvaluations: 100,
      blockedBySession: 10,
      blockedByAtr: 5,
      blockedByNews: 0,
      signalsFound: 2,
      longSignals: 2,
      shortSignals: 0,
      analysisDurationMs: 120,
    },
    dataQuality: {
      evalBars1m: 5000,
      eligibleMinutes: 5000,
      gapEvents: 0,
      missingMinutes: 0,
      largestGapMinutes: 0,
      gapped5m: 0,
      gapped15m: 0,
      gapped1h: 0,
      gapped4h: 0,
    },
    snapshot: {
      instrument: "XAUUSD",
      mode: "SCALP",
      lastPrice: 2905,
      lastCandleTime: closedSat,
      bias: "BULLISH_DRAW",
      regime: {
        allowed: true,
        reason: "ok",
        session: "LONDON_OPEN",
        atr: 2.0,
        atrRatio: 1.0,
        inNewsBlackout: false,
      },
      magnets: [],
      pendingSweep: null,
    },
    signals: [sig1, sig2],
    candidates: [],
    signalPhysics: phys,
    generatedAt: closedSat,
    ...overrides,
  };
}

describe("V4.4_SCALP_MASTER Suite", () => {
  it("1. opposingWallDistNetR matches softMagnetWarning frNetRR formula (0.1 * trigAtr buffer)", () => {
    const { candles, contextCandles, nowMs, classification } = buildTrendPullbackLongSeries();
    const costs = resolveCostModelForPreset("XAUUSD", "FINAGE_STRESS");
    const lastClose = candles[candles.length - 1].close;
    const magnets: MagnetLevel[] = [
      makeMagnet("M_ASIA_H", "ASIA_HIGH", "HIGH", lastClose + 2.0, nowMs - 3600_000),
    ];

    const res = evaluateV4MultiPlaybookSetup({
      instrument: "XAUUSD",
      profile: MODE_PROFILES.SCALP,
      nowMs,
      classification,
      triggerCandles: candles,
      contextCandles,
      activeMagnets: magnets,
      costs,
      adr10: 40,
      currentDayHigh: lastClose + 10,
      currentDayLow: lastClose - 10,
      lastSignalTime: null,
      psychTracker: new DeskPsychologyTracker(),
      strategyOverrides: {
        scalpModel: "V4_MULTI_PLAYBOOK_5M",
        softOpposingMagnetHandling: true,
        costPreset: "FINAGE_STRESS",
      },
    });

    assert.equal(
      res.status,
      "SIGNAL",
      `Expected SIGNAL, got ${res.status} (${res.status === "REJECTED" ? res.candidate.reasonDetail : ""})`
    );
    assert.ok(
      res.dossier.opposingWallDistNetR !== null &&
        res.dossier.opposingWallDistNetR !== undefined,
      "Expected opposingWallDistNetR to be populated"
    );
    if (res.dossier.softMagnetWarning) {
      const m = res.dossier.softMagnetWarning.match(/\(([0-9.]+)R\)/);
      assert.ok(m, "Expected frNetRR in softMagnetWarning");
      assert.equal(
        Number(res.dossier.opposingWallDistNetR.toFixed(2)),
        Number(m[1]),
        "opposingWallDistNetR must match softMagnetWarning frNetRR"
      );
    } else {
      assert.ok(res.dossier.opposingWallDistNetR >= 1.05);
    }
  });

  it("2. hardOpposingWallDistR rejects nearby opposing magnet with REJECTED_BLOCKED_BY_OPPOSING_MAGNET", () => {
    const { candles, contextCandles, nowMs, classification } = buildTrendPullbackLongSeries();
    const costs = resolveCostModelForPreset("XAUUSD", "FINAGE_STRESS");
    const lastClose = candles[candles.length - 1].close;
    const magnets: MagnetLevel[] = [
      makeMagnet("M_WALL", "LONDON_HIGH", "HIGH", lastClose + 1.5, nowMs - 3600_000),
    ];

    const baselineRes = evaluateV4MultiPlaybookSetup({
      instrument: "XAUUSD",
      profile: MODE_PROFILES.SCALP,
      nowMs,
      classification,
      triggerCandles: candles,
      contextCandles,
      activeMagnets: magnets,
      costs,
      adr10: 40,
      currentDayHigh: lastClose + 10,
      currentDayLow: lastClose - 10,
      lastSignalTime: null,
      psychTracker: new DeskPsychologyTracker(),
      strategyOverrides: { scalpModel: "V4_MULTI_PLAYBOOK_5M", softOpposingMagnetHandling: true },
    });
    assert.equal(
      baselineRes.status,
      "SIGNAL",
      `Expected SIGNAL, got ${baselineRes.status} (${baselineRes.status === "REJECTED" ? baselineRes.candidate.reasonDetail : ""})`
    );

    const blockedRes = evaluateV4MultiPlaybookSetup({
      instrument: "XAUUSD",
      profile: MODE_PROFILES.SCALP,
      nowMs,
      classification,
      triggerCandles: candles,
      contextCandles,
      activeMagnets: magnets,
      costs,
      adr10: 40,
      currentDayHigh: lastClose + 10,
      currentDayLow: lastClose - 10,
      lastSignalTime: null,
      psychTracker: new DeskPsychologyTracker(),
      strategyOverrides: {
        scalpModel: "V4_MULTI_PLAYBOOK_5M",
        softOpposingMagnetHandling: true,
        hardOpposingWallDistR: 0.8,
      },
    });
    assert.equal(blockedRes.status, "REJECTED");
    assert.equal(blockedRes.candidate.status, "REJECTED_BLOCKED_BY_OPPOSING_MAGNET");
  });

  it("3. sweep-trigger.ts distinguishes nearest magnet < minNetRR from farther magnet > maxTargetRR", () => {
    const startMs = Date.parse("2026-03-16T08:00:00Z");
    const triggerCandles: Candle[] = [];
    for (let i = 0; i < 20; i++) {
      triggerCandles.push(makeBar(startMs + i * FIVE_MIN, 2900, 2904, 2898, 2901));
    }
    const armedTime = triggerCandles[triggerCandles.length - 1].time;
    const dispBar = makeBar(armedTime + FIVE_MIN, 2900, 2908, 2899, 2907);
    triggerCandles.push(dispBar);

    const pending: PendingSweep = {
      id: "SWEEP_TEST_1",
      instrument: "XAUUSD",
      mode: "SCALP",
      direction: "LONG",
      magnet: makeMagnet("M_LOW", "ASIA_LOW", "LOW", 2898, armedTime - 3600_000, true),
      armedAt: armedTime,
      armedCloseTime: armedTime,
      expiresAfterTriggerBars: 4,
      triggerBarsElapsed: 0,
      lastEvaluatedTriggerTime: 0,
      sweepExtreme: 2896,
      shiftLevel: 2904,
      setupAtr: 4.0,
    };

    const magnets: MagnetLevel[] = [
      makeMagnet("M_NEAR", "LONDON_HIGH", "HIGH", 2911, armedTime - 3600_000),
      makeMagnet("M_FAR", "H4_SWING_HIGH", "HIGH", 3020, armedTime - 7200_000),
    ];

    const res = evaluateDisplacementConfirmation({
      pending,
      profile: MODE_PROFILES.SCALP,
      triggerCandles,
      activeMagnets: magnets,
      bias: "BULLISH_DRAW",
      regime: {
        allowed: true,
        reason: "ok",
        session: "LONDON_OPEN",
        atr: 4.0,
        atrRatio: 1.0,
        inNewsBlackout: false,
      },
      costs: resolveCostModelForPreset("XAUUSD", "FINAGE_STRESS"),
      strategyOverrides: { minNetRROverride: 1.8, maxTargetRROverride: 4.0 },
    });

    assert.equal(res.status, "REJECTED_RR");
    assert.match(res.reasonDetail, /Nearest opposing magnet LONDON_HIGH/);
    assert.match(res.reasonDetail, /< min 1\.80/);
    assert.match(res.reasonDetail, /farther H4_SWING_HIGH/);
    assert.match(res.reasonDetail, /> max cap 4\.00R/);
  });

  it("4. fetchMergedFinageRange skips gappier refetch, keeps cached bars, and emits SKIPPED_GAPPIER_REFETCH", async () => {
    const dayStart = Date.parse("2026-02-04T08:00:00Z"); // Wednesday
    const cachedBars: Candle[] = [
      makeBar(dayStart + 0 * ONE_MIN, 2900, 2901, 2899, 2900.5),
      makeBar(dayStart + 1 * ONE_MIN, 2900.5, 2902, 2900, 2901.5),
      makeBar(dayStart + 2 * ONE_MIN, 2901.5, 2903, 2901, 2902.5),
      makeBar(dayStart + 3 * ONE_MIN, 2902.5, 2904, 2902, 2903.5),
    ];
    const gappierBars: Candle[] = [
      makeBar(dayStart + 0 * ONE_MIN, 2900, 2901, 2899, 2900.5, 50),
    ];
    const onNewBarsCalls: (readonly Candle[])[] = [];

    const result = await fetchMergedFinageRange({
      instrument: "XAUUSD",
      warmupStartIso: "2026-02-04",
      endIso: "2026-02-04",
      apiKey: "TEST_KEY",
      forceRefresh: true,
      pacingMs: 0,
      retryBaseMs: 0,
      nowMs: Date.parse("2026-02-10T00:00:00Z"),
      getCachedRange: () => cachedBars,
      onNewBars: (bars) => onNewBarsCalls.push(bars),
      chunkFetcher: async () => gappierBars,
    });

    assert.equal(onNewBarsCalls.length, 0, "Must not overwrite cache with gappier refetch");
    assert.equal(result.candles.length, 4, "Must preserve all 4 cached bars");
    assert.ok(
      result.fetchReport.warnings?.some((w) => w.startsWith("SKIPPED_GAPPIER_REFETCH:")),
      "Expected SKIPPED_GAPPIER_REFETCH warning"
    );
  });

  it("5. bucketDealingRangePos, exOutagePortfolioSummary, stale spread tag, and retired V1 banner", () => {
    assert.equal(bucketDealingRangePos(0.1), "DISCOUNT_EXTREME");
    assert.equal(bucketDealingRangePos(0.3), "DISCOUNT");
    assert.equal(bucketDealingRangePos(0.5), "MID_EQUILIBRIUM");
    assert.equal(bucketDealingRangePos(0.7), "PREMIUM");
    assert.equal(bucketDealingRangePos(0.9), "PREMIUM_EXTREME");
    assert.equal(bucketDealingRangePos(null), "UNAVAILABLE");
    assert.equal(bucketDealingRangePos(undefined), "UNAVAILABLE");

    const input = buildMinimalDeepReportInput({
      strategyProfile: {
        key: "XAUUSD:SCALP",
        status: "EXPERIMENTAL",
        badgeLabel: "V1 Legacy",
        useBaseline: true,
        scalpVariant: "EXTERNAL_SWEEP_V1",
        overrides: {},
      },
    });
    const json = buildDeepReportJson(input);
    const md = buildDeepReportMarkdown(input);

    assert.equal(json.portfolioSummary.closedTrades, 2);
    assert.equal(json.exOutagePortfolioSummary.closedTrades, 1);
    assert.equal(json.exOutagePortfolioSummary.totalNetR, 1.25);

    const drLabels = json.breakdowns.byDealingRangeBucket.map((r) => r.label);
    assert.ok(drLabels.includes("DISCOUNT_EXTREME"));
    assert.ok(drLabels.includes("PREMIUM_EXTREME"));
    assert.ok(!drLabels.includes("UNKNOWN"));

    assert.match(md, /Retired `EXTERNAL_SWEEP_V1` engine active/);
    assert.match(md, /stale\/closed-market/);
  });

  it("6. TIME_STOP exits strictly at bar.open and evaluates adverse open gap-through-SL first", () => {
    const t0 = Date.parse("2026-02-10T10:00:00Z");

    // Case A: profitable TIME_STOP exits at bar.open
    const posNormal: MutableActivePosState = {
      dossier: makeDossier({ stopLoss: 2890, takeProfit: 2925 }),
      fillTime: t0,
      entryPrice: 2900,
      stopLoss: 2890,
      takeProfit: 2925,
      remainingCostPerUnit: 0.32,
      plannedRiskPerUnit: 10.32,
      mfeR: 0,
      maeR: 0,
      barsHeld: 0,
      lastSeenBarTime: t0,
    };
    const rOpen = evaluateActiveBarPhysics({
      instrument: "XAUUSD",
      pos: posNormal,
      bar: makeBar(t0 + 180 * ONE_MIN, 2906, 2912, 2904, 2911),
      justFilledLimitOnThisBar: false,
      tickSize: 0.01,
      maxHoldMinutes: 180,
    });
    assert.equal(rOpen.closed, true);
    assert.equal(rOpen.exitReason, "TIME_STOP_WIN");
    assert.equal(rOpen.exitPrice, 2906); // MUST exit at bar.open, NOT bar.close (2911)

    // Case B: adverse open gap-through-SL on TIME_STOP bar MUST resolve as SL first
    const posGap: MutableActivePosState = {
      dossier: makeDossier({ stopLoss: 2890, takeProfit: 2925 }),
      fillTime: t0,
      entryPrice: 2900,
      stopLoss: 2890,
      takeProfit: 2925,
      remainingCostPerUnit: 0.32,
      plannedRiskPerUnit: 10.32,
      mfeR: 0,
      maeR: 0,
      barsHeld: 0,
      lastSeenBarTime: t0,
    };
    const rGap = evaluateActiveBarPhysics({
      instrument: "XAUUSD",
      pos: posGap,
      bar: makeBar(t0 + 180 * ONE_MIN, 2888, 2895, 2887, 2894),
      justFilledLimitOnThisBar: false,
      tickSize: 0.01,
      maxHoldMinutes: 180,
    });
    assert.equal(rGap.closed, true);
    assert.equal(rGap.exitReason, "SL");
    assert.equal(rGap.outcome, "LOSS");
    assert.equal(rGap.exitPrice, 2888);
  });

  it("7. Opt-in P1/EMA20/DR gates reject TREND_VALUE_PULLBACK without touching RANGE_SWEEP_REVERSION", () => {
    const { candles, contextCandles, nowMs, classification } = buildTrendPullbackLongSeries();
    const costs = resolveCostModelForPreset("XAUUSD", "FINAGE_STRESS");
    const lastClose = candles[candles.length - 1].close;

    const baseCall = (overrides: StrategyExperimentConfig) =>
      evaluateV4MultiPlaybookSetup({
        instrument: "XAUUSD",
        profile: MODE_PROFILES.SCALP,
        nowMs,
        classification,
        triggerCandles: candles,
        contextCandles,
        activeMagnets: [],
        costs,
        adr10: 40,
        currentDayHigh: lastClose + 5,
        currentDayLow: lastClose - 15,
        lastSignalTime: null,
        psychTracker: new DeskPsychologyTracker(),
        strategyOverrides: { scalpModel: "V4_MULTI_PLAYBOOK_5M", ...overrides },
      });

    // Baseline produces TREND_VALUE_PULLBACK LONG
    const ok = baseCall({});
    assert.equal(
      ok.status,
      "SIGNAL",
      `Expected SIGNAL, got ${ok.status} (${ok.status === "REJECTED" ? ok.candidate.reasonDetail : ""})`
    );
    assert.equal(ok.dossier.playbookId, "TREND_VALUE_PULLBACK");

    // trendMaxEma20DistAtr rejects overly stretched pullback
    const emaBlocked = baseCall({ trendMaxEma20DistAtr: 0.01 });
    assert.equal(emaBlocked.status, "REJECTED");
    assert.equal(emaBlocked.candidate.status, "REJECTED_SETUP_QUALITY_GATE");

    // p1MinSweepDepthAtr rejects shallow sweep depth
    const sweepBlocked = baseCall({ p1MinSweepDepthAtr: 5.0 });
    assert.equal(sweepBlocked.status, "REJECTED");
    assert.equal(sweepBlocked.candidate.status, "REJECTED_SETUP_QUALITY_GATE");

    // RANGE_SWEEP_REVERSION is unaffected by TREND-only gates
    const rangeBars = candles.map((b) => ({ ...b }));
    const rangeLow = rangeBars[rangeBars.length - 2].low - 0.5;
    rangeBars[rangeBars.length - 1] = makeBar(
      rangeBars[rangeBars.length - 1].time,
      rangeLow + 0.6,
      rangeLow + 2.2,
      rangeLow - 0.5,
      rangeLow + 1.8
    );
    const rangeClass: V4RegimeClassification = {
      ...classification,
      executionRegime: "CLEAN_RANGE",
      bias: "NEUTRAL_RANGE",
    };
    const rangeMagnets: MagnetLevel[] = [
      makeMagnet("M_DR_LOW", "ASIA_LOW", "LOW", rangeLow, nowMs - 3600_000),
    ];
    const rangeRes = evaluateV4MultiPlaybookSetup({
      instrument: "XAUUSD",
      profile: MODE_PROFILES.SCALP,
      nowMs,
      classification: rangeClass,
      triggerCandles: rangeBars,
      contextCandles,
      activeMagnets: rangeMagnets,
      costs,
      adr10: 40,
      currentDayHigh: rangeLow + 20,
      currentDayLow: rangeLow - 1,
      lastSignalTime: null,
      psychTracker: new DeskPsychologyTracker(),
      strategyOverrides: {
        scalpModel: "V4_MULTI_PLAYBOOK_5M",
        disableP1Wick: true,
        p1MinSweepDepthAtr: 5.0,
        trendMaxEma20DistAtr: 0.01,
        trendShortMinDrPos: 0.99,
      },
    });
    assert.notEqual(
      rangeRes.status === "REJECTED" &&
        rangeRes.candidate.reasonDetail.includes("TREND_VALUE_PULLBACK"),
      true,
      "TREND-only gates must never reject RANGE_SWEEP_REVERSION"
    );
  });

  it("8. DOL_MAGNET_ANCHORED targets nearest unmitigated pool within [1.10, 2.40]R and caps at 2.00R", () => {
    const { candles, contextCandles, nowMs, classification } = buildTrendPullbackLongSeries();
    const costs = resolveCostModelForPreset("XAUUSD", "FINAGE_STRESS");
    const lastClose = candles[candles.length - 1].close;

    const resCapped = evaluateV4MultiPlaybookSetup({
      instrument: "XAUUSD",
      profile: MODE_PROFILES.SCALP,
      nowMs,
      classification,
      triggerCandles: candles,
      contextCandles,
      activeMagnets: [
        makeMagnet("M_DOL", "PDH", "HIGH", lastClose + 10.0, nowMs - 7200_000),
      ],
      costs,
      adr10: 40,
      currentDayHigh: lastClose + 20,
      currentDayLow: lastClose - 10,
      lastSignalTime: null,
      psychTracker: new DeskPsychologyTracker(),
      strategyOverrides: {
        scalpModel: "V4_MULTI_PLAYBOOK_5M",
        targetMode: "DOL_MAGNET_ANCHORED",
      },
    });
    assert.equal(
      resCapped.status,
      "SIGNAL",
      `Expected SIGNAL, got ${resCapped.status} (${resCapped.status === "REJECTED" ? resCapped.candidate.reasonDetail : ""})`
    );
    assert.ok(
      resCapped.dossier.targetLabel.startsWith("DOL "),
      `Expected DOL targetLabel, got ${resCapped.dossier.targetLabel}`
    );
    assert.ok(
      resCapped.dossier.netRR <= 2.02,
      `Expected DOL netRR capped at 2.00R, got ${resCapped.dossier.netRR}`
    );
    assert.ok(
      resCapped.dossier.netRR >= 1.09,
      `Expected DOL netRR >= 1.10R, got ${resCapped.dossier.netRR}`
    );
  });

  it("9. Legacy V4_MULTI_PLAYBOOK_5M default profile remains untouched with no silent V1 fallback", () => {
    const prod = PRODUCTION_PROFILES["XAUUSD:SCALP"];
    assert.equal(prod.overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");
    assert.equal(prod.overrides.hardOpposingWallDistR, undefined);
    assert.equal(prod.overrides.trendMaxEma20DistAtr, undefined);
    assert.equal(prod.overrides.p1MinSweepDepthAtr, undefined);
    assert.equal(prod.overrides.disableP1Wick, undefined);
    assert.equal(prod.overrides.targetMode, undefined);
    assert.equal(prod.overrides.htfTideMode, undefined);
    assert.equal(prod.overrides.burstFilterEnabled, undefined);

    const active = resolveActiveProfile("XAUUSD", "SCALP");
    assert.equal(active.overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");
    assert.notEqual(active.overrides.scalpModel, "EXTERNAL_SWEEP_V1");
  });

  it("10. Verified 2026 news-blackouts.json provides FULL coverage across all 2026 months with zero placeholders", () => {
    const filePath = path.join(process.cwd(), "data", "news-blackouts.json");
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
      bufferMinutes: number;
      events: { name: string; utc: string; impact: string }[];
    };
    assert.equal(parsed.bufferMinutes, 30);
    assert.equal(parsed.events.length, 32);
    assert.equal(
      parsed.events.some((e) => e.name.toLowerCase().includes("example")),
      false
    );
    const events = parsed.events.map((e) => ({
      name: e.name,
      utcMs: Date.parse(e.utc),
    }));
    for (const ev of events) {
      assert.ok(Number.isFinite(ev.utcMs), `Invalid UTC timestamp: ${ev.name}`);
    }
    for (const m of ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"]) {
      const start = Date.parse(`2026-${m}-01T00:00:00Z`);
      const end =
        m === "12"
          ? Date.parse("2026-12-31T23:59:59Z")
          : Date.parse(`2026-${String(Number(m) + 1).padStart(2, "0")}-01T00:00:00Z`) - 1;
      assert.equal(
        assessNewsCalendarCoverage({ events, windowStartMs: start, windowEndMs: end }),
        "FULL",
        `Expected FULL news coverage for 2026-${m}`
      );
    }
  });

  it("11. OPT_IN_V44_PROFILES exposes C3B_GATES_DR88, V44_STRICT_WF, and COMBO_V44 without mutating defaults", () => {
    assert.equal(OPT_IN_V44_PROFILES.C3B_GATES_DR88.overrides.wideStopLimitRecovery, undefined);
    assert.equal(OPT_IN_V44_PROFILES.V44_STRICT_WF.overrides.wideStopLimitRecovery, "LIMIT_50_PCT");
    assert.equal(OPT_IN_V44_PROFILES.V44_STRICT_WF.overrides.enabledPlaybooks, undefined);
    assert.equal(OPT_IN_V44_PROFILES.COMBO_V44.overrides.wideStopLimitRecovery, "LIMIT_50_PCT");
    assert.deepEqual(OPT_IN_V44_PROFILES.COMBO_V44.overrides.enabledPlaybooks, [
      "TREND_VALUE_PULLBACK",
      "RANGE_SWEEP_REVERSION",
      "P2_SESSION_BOS_RETEST",
    ]);
    assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.wideStopLimitRecovery, undefined);
  });
});
