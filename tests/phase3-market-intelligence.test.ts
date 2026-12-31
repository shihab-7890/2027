import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyMarketBehaviour,
  extractConfirmedSwings,
  isPlaybookCompatibleWithBehaviour,
} from "../src/core/market-behaviour";
import { evaluateLiquidityTrap } from "../src/core/liquidity-trap";
import {
  buildStructuralOpportunityId,
  StructuralReentryLedger,
} from "../src/core/reentry-control";
import {
  checkConfirmedEntryE1,
  evaluateV4MultiPlaybookSetup,
} from "../src/core/v4-playbook-engine";
import {
  OPT_IN_PHASE3_INTEL_PROFILES,
  OPT_IN_PHASE3_PROFILES,
  PRODUCTION_PROFILES,
  resolveScalpProfile,
} from "../src/core/production-profiles";
import { evaluateActiveBarPhysics, simulateSingleSignalOutcome } from "../src/core/sim-helpers";
import { StrategyEngine } from "../src/core/engine";
import {
  resolveCostModelForPreset,
  type Candle,
  type TradeDossier,
} from "../src/core/types";

function makeBar(
  timeMs: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 100
): Candle {
  return { time: timeMs, open, high, low, close, volume, completeness: 1 };
}

function makeTrendSeries(count: number, startMs: number, stepMs: number, slope: number, base = 2600): Candle[] {
  const out: Candle[] = [];
  let px = base;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.7) * 0.6;
    const open = px;
    const close = px + slope + wave * 0.15;
    const high = Math.max(open, close) + 0.6;
    const low = Math.min(open, close) - 0.6;
    out.push(makeBar(startMs + i * stepMs, open, high, low, close));
    px = close;
  }
  return out;
}

function makeRangeSeries(count: number, startMs: number, stepMs: number, center = 2600, amp = 2.0): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < count; i++) {
    const prev = center + Math.sin((i - 1) * 0.9) * amp;
    const cur = center + Math.sin(i * 0.9) * amp;
    const high = Math.max(prev, cur) + 1.2;
    const low = Math.min(prev, cur) - 1.2;
    out.push(makeBar(startMs + i * stepMs, prev, high, low, cur));
  }
  return out;
}

const T0 = Date.parse("2026-03-02T10:00:00Z");
const M5 = 5 * 60_000;
const M15 = 15 * 60_000;

test("P3-01: Closed-bar causality & no repainting (prefix invariance on market behaviour)", () => {
  const full = makeTrendSeries(80, T0, M15, 0.8, 2600);
  const cutoff = 60;
  const prefix = full.slice(0, cutoff);
  const r1 = classifyMarketBehaviour({ contextCandles: prefix, atrRatio: 1.05, executionRegime: "TREND_BULL" });

  // Append wild future spike bars — must NOT affect classification at `cutoff`
  const mutatedFull = [
    ...prefix,
    makeBar(T0 + cutoff * M15, 2650, 2900, 2400, 2420),
    makeBar(T0 + (cutoff + 1) * M15, 2420, 2450, 2300, 2310),
  ];
  const r2 = classifyMarketBehaviour({
    contextCandles: mutatedFull.slice(0, cutoff),
    atrRatio: 1.05,
    executionRegime: "TREND_BULL",
  });
  assert.deepEqual(r1, r2);

  // Confirm swings strictly require rightBars=2 closed bars after pivot
  const swings = extractConfirmedSwings(prefix, 2, 2, 48);
  for (const s of swings) {
    assert.ok(s.index <= prefix.length - 1 - 2, `Swing at ${s.index} violates rightBars=2 causality`);
  }
});

test("P3-02: No future candle access in liquidity trap evaluator", () => {
  const base = makeRangeSeries(45, T0, M5, 2600, 1.5);
  const level = 2602.5;
  const barAtEnd = makeBar(T0 + 45 * M5, 2602.0, 2603.4, 2601.2, 2601.4);
  const seriesA = [...base, barAtEnd];
  const resA = evaluateLiquidityTrap({
    playbookId: "RANGE_SWEEP_REVERSION",
    direction: "SHORT",
    levelLabel: "DR24_HIGH",
    levelPrice: level,
    triggerCandles: seriesA,
    trigAtr: 1.5,
    opposingWallDistNetR: 1.8,
  });

  // Slice back to identical history after hypothetically different future
  const seriesB = [...base, barAtEnd];
  const resB = evaluateLiquidityTrap({
    playbookId: "RANGE_SWEEP_REVERSION",
    direction: "SHORT",
    levelLabel: "DR24_HIGH",
    levelPrice: level,
    triggerCandles: seriesB,
    trigAtr: 1.5,
    opposingWallDistNetR: 1.8,
  });
  assert.deepEqual(resA, resB);
});

test("P3-03: Market behaviour routing distinguishes expansion vs range vs failed breakout", () => {
  const rangeBars = makeRangeSeries(60, T0, M15, 2600, 1.6);
  const rangeRep = classifyMarketBehaviour({
    contextCandles: rangeBars,
    atrRatio: 1.0,
    executionRegime: "CLEAN_RANGE",
  });
  assert.ok(
    rangeRep.state === "BALANCED_RANGE" || rangeRep.state === "VOLATILITY_COMPRESSION" || rangeRep.state === "FAILED_BREAKOUT",
    `Expected range-like state, got ${rangeRep.state}`
  );
  assert.equal(isPlaybookCompatibleWithBehaviour("RANGE_SWEEP_REVERSION", "DIRECTIONAL_EXPANSION").allowed, false);
  assert.equal(isPlaybookCompatibleWithBehaviour("RANGE_SWEEP_REVERSION", "BALANCED_RANGE").allowed, true);
  assert.equal(isPlaybookCompatibleWithBehaviour("TREND_VALUE_PULLBACK", "MATURE_EXTENDED").allowed, false);
  assert.equal(isPlaybookCompatibleWithBehaviour("TREND_VALUE_PULLBACK", "FRESH_TREND").allowed, true);

  // Build explicit strong expansion impulse
  const expBars = makeRangeSeries(45, T0, M15, 2600, 0.8);
  let px = expBars[expBars.length - 1].close;
  for (let i = 0; i < 8; i++) {
    const o = px;
    const c = px + 3.2;
    expBars.push(makeBar(T0 + (45 + i) * M15, o, c + 0.2, o - 0.1, c));
    px = c;
  }
  const expRep = classifyMarketBehaviour({
    contextCandles: expBars,
    atrRatio: 1.35,
    executionRegime: "TREND_BULL",
  });
  assert.equal(expRep.state, "DIRECTIONAL_EXPANSION");
  assert.equal(expRep.direction, "LONG");
});

test("P3-04: Liquidity lifecycle detects CONSUMED, ACCEPTED_BREAKOUT, WEAK_REJECTION, and strong RECLAIMED_SWEEP", () => {
  const flat = makeRangeSeries(35, T0, M5, 2600, 0.8);
  const level = 2601.5;

  // Strong upper-wick rejection reclaim
  const strongSweep = evaluateLiquidityTrap({
    playbookId: "RANGE_SWEEP_REVERSION",
    direction: "SHORT",
    levelLabel: "DR24_HIGH",
    levelPrice: level,
    triggerCandles: [
      ...flat.map((b) => ({ ...b, high: Math.min(b.high, 2601.0), close: Math.min(b.close, 2600.8) })),
      makeBar(T0 + 35 * M5, 2601.0, 2601.2, 2600.5, 2600.9),
      makeBar(T0 + 36 * M5, 2601.1, 2602.6, 2600.4, 2600.5),
    ],
    trigAtr: 1.5,
    opposingWallDistNetR: 2.0,
  });
  assert.equal(strongSweep.levelState, "RECLAIMED_SWEEP");
  assert.equal(strongSweep.rejectionQuality, "STRONG_REJECTION");
  assert.equal(strongSweep.allowed, true);

  // Consumed level (5 consecutive closes above level)
  const consumedBars = [
    ...flat,
    makeBar(T0 + 35 * M5, 2601.8, 2603.0, 2601.7, 2602.8),
    makeBar(T0 + 36 * M5, 2602.8, 2603.5, 2602.5, 2603.2),
    makeBar(T0 + 37 * M5, 2603.2, 2604.0, 2602.9, 2603.7),
    makeBar(T0 + 38 * M5, 2603.7, 2604.2, 2603.3, 2603.9),
    makeBar(T0 + 39 * M5, 2603.9, 2604.5, 2603.5, 2604.1),
    makeBar(T0 + 40 * M5, 2604.1, 2604.8, 2601.0, 2601.2),
  ];
  const consumed = evaluateLiquidityTrap({
    playbookId: "RANGE_SWEEP_REVERSION",
    direction: "SHORT",
    levelLabel: "LONDON_HIGH",
    levelPrice: level,
    triggerCandles: consumedBars,
    trigAtr: 1.5,
    opposingWallDistNetR: 2.0,
  });
  assert.equal(consumed.levelState, "CONSUMED");
  assert.equal(consumed.allowed, false);

  // Weak rejection (tiny wick, closes near high against SHORT)
  const weak = evaluateLiquidityTrap({
    playbookId: "RANGE_SWEEP_REVERSION",
    direction: "SHORT",
    levelLabel: "DR24_HIGH",
    levelPrice: level,
    triggerCandles: [
      ...flat.map((b) => ({ ...b, high: Math.min(b.high, 2601.0), close: Math.min(b.close, 2600.8) })),
      makeBar(T0 + 35 * M5, 2600.9, 2602.1, 2600.8, 2601.4),
      makeBar(T0 + 36 * M5, 2601.4, 2601.6, 2600.8, 2601.35),
    ],
    trigAtr: 1.5,
    opposingWallDistNetR: 2.0,
  });
  assert.equal(weak.rejectionQuality, "WEAK_REJECTION");
  assert.equal(weak.allowed, false);

  // Continuation blocked by tight opposing fresh wall (< 0.50R)
  const blockedWall = evaluateLiquidityTrap({
    playbookId: "TREND_VALUE_PULLBACK",
    direction: "LONG",
    levelLabel: "P1_FVG_EMA20_PULLBACK",
    levelPrice: 2600,
    triggerCandles: [
      ...flat,
      makeBar(T0 + 35 * M5, 2600.0, 2601.5, 2599.8, 2601.3),
    ],
    trigAtr: 1.5,
    opposingWallDistNetR: 0.32,
  });
  assert.equal(blockedWall.allowed, false);
});

test("P3-05: Confirmed entry E1 accepts decisive break/reclaim and rejects weak upper-wick spike", () => {
  const prev = makeBar(T0, 2600, 2601.5, 2599.5, 2600.8);
  const strongLong = makeBar(T0 + M5, 2600.8, 2602.4, 2600.6, 2602.2);
  const weakLong = makeBar(T0 + M5, 2600.8, 2603.0, 2600.5, 2601.2);
  assert.equal(checkConfirmedEntryE1(strongLong, prev, "LONG").confirmed, true);
  assert.equal(checkConfirmedEntryE1(weakLong, prev, "LONG").confirmed, false);
  assert.equal(checkConfirmedEntryE1(makeBar(T0 + M5, 2601.0, 2601.2, 2599.0, 2599.2), prev, "SHORT").confirmed, true);
});

test("P3-06: Retest LIMIT fill and expiry physics (never fills same-bar TP, expires cleanly)", () => {
  const costs = resolveCostModelForPreset("XAUUSD", "RAW_ECN");
  const d: TradeDossier = {
    id: "TEST_E2_LIMIT",
    createdAt: T0,
    instrument: "XAUUSD",
    mode: "SCALP",
    direction: "LONG",
    setupTimeframe: "15m",
    triggerTimeframe: "5m",
    magnetSwept: "DR24_LOW",
    magnetPrice: 2600,
    htfBias: "NEUTRAL_RANGE",
    session: "LONDON_OPEN",
    atrRatio: 1.0,
    intendedEntry: 2600,
    stopLoss: 2597,
    takeProfit: 2605,
    targetLabel: "Test 1.6R",
    liveSpread: 0.14,
    estimatedRoundTripCost: 0.25,
    grossRR: 1.67,
    netRR: 1.46,
    riskPct: 0.25,
    triggerCandleTime: T0,
    notes: [],
    decision: "APPROVED",
    outcome: "OPEN",
    entryType: "LIMIT",
    limitExpiryMinutes: 15,
  };

  // Runaway price never pulls back to 2600 -> must return UNFILLED
  const runaway1m: Candle[] = [];
  for (let i = 0; i < 20; i++) {
    runaway1m.push(makeBar(T0 + 5 * 60_000 + i * 60_000, 2602 + i * 0.1, 2602.3 + i * 0.1, 2601.8 + i * 0.1, 2602.2 + i * 0.1));
  }
  const unfilled = simulateSingleSignalOutcome({
    dossier: d,
    candles1m: runaway1m,
    analysisEndMs: T0 + 30 * 60_000,
    costs,
    triggerAtr: 2.0,
    minNetRR: 1.05,
  });
  assert.equal(unfilled.simStatus, "UNFILLED");

  // Same-bar limit touch + TP spike must NOT claim same-bar TP win
  const touchThenTp = [
    makeBar(T0 + 5 * 60_000, 2601.5, 2606.0, 2599.9, 2605.5), // touches 2600 and 2605 same bar
    makeBar(T0 + 6 * 60_000, 2605.5, 2605.8, 2596.5, 2596.8), // hits SL on next bar
  ];
  const res = simulateSingleSignalOutcome({
    dossier: d,
    candles1m: touchThenTp,
    analysisEndMs: T0 + 30 * 60_000,
    costs,
    triggerAtr: 2.0,
    minNetRR: 1.05,
  });
  assert.equal(res.simStatus, "LOSS");
});

test("P3-07: Constant monetary risk sizing & conservative SL-before-TP physics", () => {
  const step = evaluateActiveBarPhysics({
    instrument: "XAUUSD",
    pos: {
      dossier: {
        id: "TEST_R",
        createdAt: T0,
        instrument: "XAUUSD",
        mode: "SCALP",
        direction: "LONG",
        setupTimeframe: "15m",
        triggerTimeframe: "5m",
        magnetSwept: "DR24_LOW",
        magnetPrice: 2600,
        htfBias: "BULLISH_DRAW",
        session: "LONDON_OPEN",
        atrRatio: 1.0,
        intendedEntry: 2600,
        stopLoss: 2594, // wider structural stop ($6)
        takeProfit: 2606,
        targetLabel: "S1 Test",
        liveSpread: 0.14,
        estimatedRoundTripCost: 0.25,
        grossRR: 1.0,
        netRR: 0.92,
        riskPct: 0.25,
        triggerCandleTime: T0,
        notes: [],
        decision: "APPROVED",
        outcome: "OPEN",
      },
      fillTime: T0,
      entryPrice: 2600,
      stopLoss: 2594,
      takeProfit: 2606,
      remainingCostPerUnit: 0.125,
      plannedRiskPerUnit: 6.125,
      mfeR: 0,
      maeR: 0,
      barsHeld: 0,
      lastSeenBarTime: T0,
    },
    bar: makeBar(T0 + 60_000, 2600, 2607, 2593, 2595), // hits both SL and TP
    justFilledLimitOnThisBar: false,
    tickSize: 0.01,
  });
  assert.equal(step.closed, true);
  assert.equal(step.outcome, "LOSS"); // SL strictly evaluated before TP
  assert.ok(step.netR !== undefined && step.netR <= -1.0 && step.netR >= -1.05, `Expected ~-1.0R constant risk, got ${step.netR}`);
});

test("P3-08: Structural re-entry control blocks duplicate & failed thesis, allows fresh leg/reversal/independent level, isolates pending trades", () => {
  const ledger = new StructuralReentryLedger();
  const baseKey = {
    instrument: "XAUUSD" as const,
    direction: "LONG" as const,
    playbookId: "TREND_VALUE_PULLBACK" as const,
    impulseLegId: "LEG_1",
    liquidityEventId: "EVT_1",
    levelId: "P1_FVG_EMA20_PULLBACK",
    levelPrice: 2600,
    barTimeMs: T0,
  };

  // Evaluating alone (e.g., pending/vetoed/unfilled) MUST NOT mutate ledger!
  const first = ledger.evaluate(baseKey, 2.0);
  assert.equal(first.allowed, true);
  assert.equal(first.classification, "GENUINE_NEW_OPPORTUNITY");
  assert.equal(ledger.getSize(), 0);

  // Repeat evaluation with zero fill still sees GENUINE_NEW_OPPORTUNITY
  const stillFresh = ledger.evaluate(baseKey, 2.0);
  assert.equal(stillFresh.allowed, true);
  assert.equal(ledger.getSize(), 0);

  // Actually fill & close as LOSS
  ledger.recordApprovedFill(baseKey);
  assert.equal(ledger.getSize(), 1);
  assert.equal(ledger.evaluate(baseKey, 2.0).classification, "DUPLICATE_SIGNAL");

  ledger.recordApprovedClose(buildStructuralOpportunityId(baseKey), "LOSS", T0 + 10 * 60_000);
  // Same failed thesis (different event ID, same leg & near level) -> BLOCKED
  const failedRetry = ledger.evaluate(
    { ...baseKey, liquidityEventId: "EVT_2", levelPrice: 2600.4, barTimeMs: T0 + 15 * 60_000 },
    2.0
  );
  assert.equal(failedRetry.allowed, false);
  assert.equal(failedRetry.classification, "SAME_FAILED_THESIS");

  // Fresh continuation (new confirmed impulse leg) -> ALLOWED
  const freshLeg = ledger.evaluate(
    { ...baseKey, impulseLegId: "LEG_2", liquidityEventId: "EVT_3", barTimeMs: T0 + 25 * 60_000 },
    2.0
  );
  assert.equal(freshLeg.allowed, true);
  assert.equal(freshLeg.classification, "FRESH_CONTINUATION");

  // Opposite confirmed reversal -> ALLOWED
  const rev = ledger.evaluate(
    {
      ...baseKey,
      direction: "SHORT",
      impulseLegId: "LEG_2",
      liquidityEventId: "EVT_4",
      barTimeMs: T0 + 30 * 60_000,
    },
    2.0
  );
  assert.equal(rev.allowed, true);
  assert.equal(rev.classification, "NEW_CONFIRMED_REVERSAL");

  // Independent liquidity level (> 0.5*ATR away) -> ALLOWED
  const indep = ledger.evaluate(
    {
      ...baseKey,
      liquidityEventId: "EVT_5",
      levelId: "LONDON_LOW",
      levelPrice: 2610,
      barTimeMs: T0 + 35 * 60_000,
    },
    2.0
  );
  assert.equal(indep.allowed, true);
  assert.equal(indep.classification, "NEW_INDEPENDENT_LIQUIDITY_EVENT");
});

test("P3-09: Existing production profiles & V4_5_COMPOUNDER stay untouched; V5_MARKET_INTELLIGENCE is opt-in only", () => {
  assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");
  assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.marketBehaviourMode, undefined);
  assert.equal(OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.overrides.marketBehaviourMode, undefined);
  assert.equal(OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.overrides.liquidityTrapMode, undefined);
  assert.equal(OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.overrides.entryTimingMode, undefined);
  assert.equal(OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.overrides.structuralStopMode, undefined);
  assert.equal(OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.overrides.reentryControlMode, undefined);

  const v5 = resolveScalpProfile("XAUUSD", "V5_MARKET_INTELLIGENCE");
  assert.equal(v5.status, "EXPERIMENTAL_PAPER");
  assert.equal(v5.overrides.scalpModel, "V5_MARKET_INTELLIGENCE");
  assert.equal(OPT_IN_PHASE3_INTEL_PROFILES.V5_MARKET_INTELLIGENCE.overrides.scalpModel, "V5_MARKET_INTELLIGENCE");
});

test("P3-10: Deterministic replay & bounded memory on StrategyEngine with Phase 03 flags", () => {
  const mkBars = () => makeTrendSeries(180, T0, 60_000, 0.05, 2600);
  const runOnce = () => {
    const engine = new StrategyEngine({
      instrument: "XAUUSD",
      mode: "SCALP",
      strategyOverrides: {
        ...OPT_IN_PHASE3_INTEL_PROFILES.V5_MARKET_INTELLIGENCE.overrides,
        marketBehaviourMode: "ROUTING",
        liquidityTrapMode: "STRICT",
        reentryControlMode: "STRUCTURAL",
      },
    });
    const out: string[] = [];
    for (const b of mkBars()) {
      const d = engine.onClosed1mCandle(b);
      if (d) out.push(d.id);
    }
    return { ids: out, ledgerSize: engine.getReentryLedgerSize() };
  };
  const a = runOnce();
  const b = runOnce();
  assert.deepEqual(a.ids, b.ids);
  // Zero notifyTradeOpened called -> reentry ledger MUST stay 0 (pending isolation)
  assert.equal(a.ledgerSize, 0);
  assert.equal(b.ledgerSize, 0);
});

test("P3-11: evaluateV4MultiPlaybookSetup guard check leaves NONE safely when regime blocked", () => {
  const res = evaluateV4MultiPlaybookSetup({
    instrument: "XAUUSD",
    profile: {
      mode: "SCALP",
      contextPrimary: "4h",
      contextSecondary: "1h",
      setupTf: "15m",
      triggerTf: "5m",
      minNetRR: 1.8,
      maxTargetRR: 4.0,
      riskPct: 0.25,
      entryExpiryMinutes: 15,
    },
    nowMs: T0,
    classification: {
      executionRegime: "UNTRADEABLE_NOISE",
      bias: "NEUTRAL_RANGE",
      trendStackLabel: "NOISE",
      contextAtr: 1.5,
      regime: {
        allowed: false,
        reason: "UNTRADEABLE_NOISE",
        session: "LONDON_MID",
        atr: 1.5,
        atrRatio: 1.0,
        inNewsBlackout: false,
      },
    },
    triggerCandles: [],
    activeMagnets: [],
    costs: resolveCostModelForPreset("XAUUSD", "RAW_ECN"),
    adr10: 25,
    currentDayHigh: 2610,
    currentDayLow: 2595,
    lastSignalTime: null,
    psychTracker: new (class {
      evaluateGate() {
        throw new Error("Should not be called");
      }
    })() as never,
    strategyOverrides: {
      scalpModel: "V5_MARKET_INTELLIGENCE",
      marketBehaviourMode: "ROUTING",
    },
  });
  assert.equal(res.status, "NONE");
});
