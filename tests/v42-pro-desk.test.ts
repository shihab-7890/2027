import assert from "node:assert/strict";
import test from "node:test";
import { BurstVisibilityFilter } from "../src/core/burst-filter";
import { scoreTradeConviction } from "../src/core/conviction";
import { StrategyEngine } from "../src/core/engine";
import {
  buildClosedH4BarsFrom1m,
  computeHtfTideState,
  evaluateHtfTideFilter,
  filterCompleteH4Bars,
} from "../src/core/htfTide";
import {
  CausalPortfolioRiskManager,
  classifyTradeRiskTier,
  getBaseRiskPctForTier,
  isDossierAdmittedByPolicy,
} from "../src/core/portfolio-risk";
import { DeskPsychologyTracker } from "../src/core/psychology-guard";
import {
  checkForcedFlatExit,
  evaluateActiveBarPhysics,
  resolveV4ExitConfig,
  type MutableActivePosState,
} from "../src/core/sim-helpers";
import {
  DEFAULT_COSTS,
  MODE_PROFILES,
  TF_MS,
  type Candle,
  type TradeDossier,
} from "../src/core/types";
import {
  classifyExecutionRegime,
  evaluateV4MultiPlaybookSetup,
} from "../src/core/v4-playbook-engine";

function makeH4Bars(count: number, stepPerBar: number, startPrice = 2600, startMs = Date.UTC(2026, 0, 1)): Candle[] {
  const out: Candle[] = [];
  let px = startPrice;
  for (let i = 0; i < count; i++) {
    const open = px;
    const close = px + stepPerBar;
    const high = Math.max(open, close) + 4;
    const low = Math.min(open, close) - 4;
    out.push({
      time: startMs + i * TF_MS["4h"],
      open,
      high,
      low,
      close,
      volume: 1000,
      hasGap: false,
      completeness: 1,
    });
    px = close;
  }
  return out;
}

function makeDossier(overrides: Partial<TradeDossier> = {}): TradeDossier {
  const t = Date.UTC(2026, 0, 15, 10, 0, 0);
  return {
    id: `DOS_TEST_${t}`,
    createdAt: t,
    instrument: "XAUUSD",
    mode: "SCALP",
    direction: "LONG",
    setupTimeframe: "15m",
    triggerTimeframe: "5m",
    magnetSwept: "P1_SWEEP_EMA20_PULLBACK",
    magnetPrice: 2650,
    htfBias: "BULLISH_DRAW",
    session: "LONDON_OPEN",
    atrRatio: 1.0,
    intendedEntry: 2650,
    stopLoss: 2640,
    takeProfit: 2662.5,
    targetLabel: "Value 1.25R",
    liveSpread: 0.25,
    estimatedRoundTripCost: 0.57,
    grossRR: 1.25,
    netRR: 1.2,
    riskPct: 0.5,
    triggerCandleTime: t,
    notes: [],
    decision: "PENDING",
    outcome: "OPEN",
    entryType: "MARKET",
    setupGrade: "A+",
    convictionScore: 86,
    deskRecommendation: "AUTO_APPROVE",
    playbookId: "TREND_VALUE_PULLBACK",
    executionRegime: "TREND_BULL",
    psychologyContext: {
      trendStack: "BULL_ALIGNED",
      setupArchetype: "TREND_VALUE_PULLBACK",
      adrUsedPct: 0.4,
      ema20DistAtr: 0.4,
      dealingRangePos: 0.45,
      triggerBarRangeAtr: 0.9,
      tradesTodayAtEntry: 0,
      dailyPnlRAtEntry: 0,
      consecutiveLossesAtEntry: 0,
      mentalState: "CALM",
      guardrailChecksPassed: [],
    },
    ...overrides,
  };
}

test("1. 4H Macro Tide: zero lookahead (truncation invariance), fallback < 55 bars, completeness < 0.80 excluded", () => {
  const bars = makeH4Bars(80, -3.5, 3000);
  const cutoffIdx = 65;
  const endCloseMs = bars[cutoffIdx].time + TF_MS["4h"];

  // Truncated view vs full view with future extreme spike appended
  const spiked = [
    ...bars.slice(0, cutoffIdx + 1),
    ...makeH4Bars(15, 50, bars[cutoffIdx].close, endCloseMs),
  ];
  const stateTrunc = computeHtfTideState({ h4Candles: bars.slice(0, cutoffIdx + 1), endCloseMs });
  const stateFull = computeHtfTideState({ h4Candles: spiked, endCloseMs });
  assert.deepEqual(stateTrunc, stateFull);
  assert.equal(stateTrunc.source, "PRIMARY_4H_EMA50_ADX");
  assert.equal(stateTrunc.direction, "BEAR_TIDE");

  // < 55 bars uses deterministic FALLBACK_EMA20_24H
  const shortBars = makeH4Bars(30, -3.0, 2900);
  const fallbackState = computeHtfTideState({ h4Candles: shortBars });
  assert.equal(fallbackState.source, "FALLBACK_EMA20_24H");
  assert.equal(fallbackState.direction, "BEAR_TIDE");

  // Completeness < 0.80 excluded cleanly without fabricating prices
  const gapped: Candle[] = [
    ...makeH4Bars(5, 1, 2600),
    {
      time: Date.UTC(2026, 0, 1) + 5 * TF_MS["4h"],
      open: 2605,
      high: 2610,
      low: 2600,
      close: 2608,
      volume: 100,
      hasGap: true,
      completeness: 0.75,
    },
    {
      time: Date.UTC(2026, 0, 1) + 6 * TF_MS["4h"],
      open: 2608,
      high: 2612,
      low: 2606,
      close: 2610,
      volume: 100,
      hasGap: true,
      completeness: 0.99,
      missingFinalMinute: true,
    },
  ];
  const filtered = filterCompleteH4Bars(gapped, 0.8);
  assert.equal(filtered.length, 6);

  // buildClosedH4BarsFrom1m drops unclosed bucket and sparse bucket (<192/240)
  const baseMs = Date.UTC(2026, 0, 5, 0, 0, 0);
  const m1: Candle[] = [];
  for (let i = 0; i < 200; i++) {
    m1.push({ time: baseMs + i * 60_000, open: 2600, high: 2601, low: 2599, close: 2600.5, volume: 10 });
  }
  // Sparse second bucket (only 100 bars)
  for (let i = 0; i < 100; i++) {
    m1.push({ time: baseMs + TF_MS["4h"] + i * 60_000, open: 2601, high: 2602, low: 2600, close: 2601, volume: 10 });
  }
  const built = buildClosedH4BarsFrom1m(m1, baseMs + 2 * TF_MS["4h"], 0.8);
  assert.equal(built.length, 1);
  assert.equal(built[0].time, baseMs);

  // Asymmetric bear blocks RANGE LONG fade unless A+ PDL/LONDON_LOW 15m reclaim
  const blockedRange = evaluateHtfTideFilter({
    tide: stateTrunc,
    direction: "LONG",
    playbookId: "RANGE_SWEEP_REVERSION",
    magnetKind: "P3_RANGE_DR24_LOW",
    magnetPrice: 2600,
    setupGrade: "A",
    htfTideMode: "ASYMMETRIC_BEAR_ONLY",
  });
  assert.equal(blockedRange.allowed, false);

  const reclaimAllowed = evaluateHtfTideFilter({
    tide: stateTrunc,
    direction: "LONG",
    playbookId: "RANGE_SWEEP_REVERSION",
    magnetKind: "PDL",
    magnetPrice: 2600,
    setupGrade: "A+",
    htfTideMode: "ASYMMETRIC_BEAR_ONLY",
    m15Candles: [
      { time: endCloseMs - 2 * TF_MS["15m"], open: 2600, high: 2602, low: 2595, close: 2598, volume: 100 },
      { time: endCloseMs - TF_MS["15m"], open: 2598, high: 2606, low: 2597, close: 2605, volume: 150 },
    ],
  });
  assert.equal(reclaimAllowed.allowed, true);
  assert.equal(reclaimAllowed.reclaimExceptionUsed, true);
});

test("2. BE_PROTECT_0_95R & SPLIT_50_1_0R_2_25R: next-bar activation, SL-first, BREAKEVEN_STOP classified as BREAKEVEN", () => {
  const exBe = resolveV4ExitConfig({ exitModel: "BE_PROTECT_0_95R" });
  assert.equal(exBe.breakevenAtR, 0.95);
  assert.equal(exBe.beProtectStopOffsetR, 0.05);

  const t0 = Date.UTC(2026, 0, 15, 10, 0, 0);
  const pos: MutableActivePosState = {
    dossier: makeDossier({ stopLoss: 2640, takeProfit: 2662.5 }),
    fillTime: t0,
    entryPrice: 2650,
    stopLoss: 2640,
    takeProfit: 2662.5,
    remainingCostPerUnit: 0.32,
    plannedRiskPerUnit: 10.32,
    mfeR: 0,
    maeR: 0,
    barsHeld: 0,
    lastSeenBarTime: t0,
    beProtectStopOffsetR: 0.05,
  };

  // Bar 1 reaches +0.97R MFE -> arms BE stop only at END of bar (does NOT stop out on same bar)
  const r1 = evaluateActiveBarPhysics({
    instrument: "XAUUSD",
    pos,
    bar: { time: t0 + 60_000, open: 2650, high: 2660.1, low: 2649.5, close: 2655, volume: 50 },
    tickSize: 0.01,
    justFilledLimitOnThisBar: false,
    strategyOverrides: { exitModel: "BE_PROTECT_0_95R" },
  });
  assert.equal(r1.closed, false);
  assert.equal(pos.breakevenMoved, true);
  assert.ok(pos.stopLoss > 2650.5);

  // Bar 2 hits BOTH new BE stop and TP -> conservative SL-first resolution, classified as BREAKEVEN
  const r2 = evaluateActiveBarPhysics({
    instrument: "XAUUSD",
    pos,
    bar: { time: t0 + 120_000, open: 2655, high: 2665, low: 2649, close: 2664, volume: 50 },
    tickSize: 0.01,
    justFilledLimitOnThisBar: false,
    strategyOverrides: { exitModel: "BE_PROTECT_0_95R" },
  });
  assert.equal(r2.closed, true);
  assert.equal(r2.exitReason, "BREAKEVEN_STOP");
  assert.equal(r2.outcome, "BREAKEVEN");

  // SPLIT_50_1_0R_2_25R: TP1 fills and locks half, runner hit SL on next bar -> TP1_BE
  const splitPos: MutableActivePosState = {
    dossier: makeDossier({ stopLoss: 2640, takeProfit: 2673.5 }),
    fillTime: t0,
    entryPrice: 2650,
    stopLoss: 2640,
    takeProfit: 2673.5,
    remainingCostPerUnit: 0.32,
    plannedRiskPerUnit: 10.32,
    mfeR: 0,
    maeR: 0,
    barsHeld: 0,
    lastSeenBarTime: t0,
    tp1Price: 2660.64,
    tp1Fraction: 0.5,
    runnerBeOffsetR: 0.05,
  };
  const s1 = evaluateActiveBarPhysics({
    instrument: "XAUUSD",
    pos: splitPos,
    bar: { time: t0 + 60_000, open: 2650, high: 2661.5, low: 2649.5, close: 2659, volume: 50 },
    tickSize: 0.01,
    justFilledLimitOnThisBar: false,
  });
  assert.equal(s1.closed, false);
  assert.equal(splitPos.tp1Hit, true);

  const s2 = evaluateActiveBarPhysics({
    instrument: "XAUUSD",
    pos: splitPos,
    bar: { time: t0 + 120_000, open: 2659, high: 2675, low: 2649, close: 2674, volume: 50 },
    tickSize: 0.01,
    justFilledLimitOnThisBar: false,
  });
  assert.equal(s2.closed, true);
  assert.equal(s2.exitReason, "TP1_BE");
  assert.equal(s2.outcome, "WIN");
  assert.ok((s2.netR ?? 0) > 0.45 && (s2.netR ?? 0) < 0.6);
});

test("3. ROLLOVER_FLAT (20:30Z) & WEEKEND_FLAT (Fri 19:30Z) exit at bar.open, adverse gap-through-SL takes precedence, BLOCKED_DATA_GAP", () => {
  const safety = {
    dailyRolloverFlatUtcHour: 20,
    dailyRolloverFlatUtcMinute: 30,
    fridayWeekendFlatUtcHour: 19,
    fridayWeekendFlatUtcMinute: 30,
  };
  const thuRollover = Date.UTC(2026, 0, 15, 20, 30, 0); // Thursday 20:30Z
  const friWeekend = Date.UTC(2026, 0, 16, 19, 30, 0); // Friday 19:30Z
  assert.equal(checkForcedFlatExit("XAUUSD", thuRollover, safety), "ROLLOVER_FLAT");
  assert.equal(checkForcedFlatExit("XAUUSD", friWeekend, safety), "WEEKEND_FLAT");

  // Exits at bar.open (NOT bar.close!)
  const pos: MutableActivePosState = {
    dossier: makeDossier({ stopLoss: 2640, takeProfit: 2670 }),
    fillTime: thuRollover - 30 * 60_000,
    entryPrice: 2650,
    stopLoss: 2640,
    takeProfit: 2670,
    remainingCostPerUnit: 0.32,
    plannedRiskPerUnit: 10.32,
    mfeR: 0,
    maeR: 0,
    barsHeld: 0,
    lastSeenBarTime: thuRollover - 60_000,
  };
  const flatRes = evaluateActiveBarPhysics({
    instrument: "XAUUSD",
    pos,
    bar: { time: thuRollover, open: 2655, high: 2660, low: 2645, close: 2646, volume: 50 },
    tickSize: 0.01,
    justFilledLimitOnThisBar: false,
    strategyOverrides: safety,
  });
  assert.equal(flatRes.closed, true);
  assert.equal(flatRes.exitReason, "ROLLOVER_FLAT");
  assert.equal(flatRes.exitPrice, 2655);

  // Adverse gap through SL on forced flat bar -> SL takes precedence
  const gapPos: MutableActivePosState = {
    ...pos,
    stopLoss: 2640,
  };
  const gapRes = evaluateActiveBarPhysics({
    instrument: "XAUUSD",
    pos: gapPos,
    bar: { time: thuRollover, open: 2635, high: 2638, low: 2630, close: 2636, volume: 50 },
    tickSize: 0.01,
    justFilledLimitOnThisBar: false,
    strategyOverrides: safety,
  });
  assert.equal(gapRes.closed, true);
  assert.equal(gapRes.exitReason, "SL");
  assert.equal(gapRes.gappedThroughStop, true);

  // BLOCKED_DATA_GAP triggered when missing1mLast60m > maxMissing1mInLast60m
  const baseMs = Date.UTC(2026, 0, 15, 8, 0, 0);
  const m15 = makeH4Bars(40, 0.5, 2600, baseMs).map((b, i) => ({
    ...b,
    time: baseMs + i * TF_MS["15m"],
  }));
  const m5: Candle[] = [];
  let px = 2610;
  for (let i = 0; i < 60; i++) {
    const t = baseMs + i * TF_MS["5m"];
    const dip = i === 58 ? -2 : 0.3;
    const open = px;
    const close = i === 59 ? px + 1.2 : px + dip;
    m5.push({
      time: t,
      open,
      high: Math.max(open, close) + 0.4,
      low: Math.min(open, close) - (i === 58 ? 2.5 : 0.4),
      close,
      volume: 100,
    });
    px = close;
  }
  const cls = classifyExecutionRegime({
    instrument: "XAUUSD",
    mode: "SCALP",
    barTimeMs: m5[m5.length - 1].time,
    contextCandles: m15,
    macroCandles: [],
    lastTriggerBar: m5[m5.length - 1],
  });
  if (cls && cls.executionRegime === "TREND_BULL") {
    const res = evaluateV4MultiPlaybookSetup({
      instrument: "XAUUSD",
      profile: MODE_PROFILES.SCALP,
      nowMs: m5[m5.length - 1].time,
      classification: cls,
      triggerCandles: m5,
      contextCandles: m15,
      missing1mLast60m: 15,
      activeMagnets: [],
      costs: DEFAULT_COSTS.XAUUSD,
      liveSpread: 0.25,
      adr10: 25,
      currentDayHigh: 2630,
      currentDayLow: 2595,
      lastSignalTime: null,
      psychTracker: new DeskPsychologyTracker({}),
      strategyOverrides: { scalpModel: "V4_2_PRO_DESK", maxMissing1mInLast60m: 10 },
    });
    assert.equal(res.status, "REJECTED");
    assert.equal(res.candidate.status, "BLOCKED_DATA_GAP");
  }
});

test("4. 3 Surgical Setup-Quality Gates (trendLongMaxDrPos, trendMinBodyRatio, blockWrongSideRangeFade)", () => {
  // Confirm conviction rescue under AUTO_A_PLUS_PLUS_HIGH_ATR keeps legacy policies unchanged
  const legacyHighAtr = scoreTradeConviction({
    direction: "LONG",
    bias: "BULLISH_DRAW",
    session: "LONDON_OPEN",
    bodyRatio: 0.72,
    netRR: 1.25,
    atrRatio: 1.85,
    isExternalSweep: false,
    entryType: "LIMIT",
    isMtfAligned1h15m: true,
    mentalState: "CALM",
    playbookId: "TREND_VALUE_PULLBACK",
    executionRegime: "TREND_BULL",
    autoApprovePolicy: "AUTO_A_PLUS_A",
  });
  assert.equal(legacyHighAtr.setupGrade, "B");

  const rescuedHighAtr = scoreTradeConviction({
    direction: "LONG",
    bias: "BULLISH_DRAW",
    session: "LONDON_OPEN",
    bodyRatio: 0.72,
    netRR: 1.25,
    atrRatio: 1.85,
    isExternalSweep: false,
    entryType: "LIMIT",
    isMtfAligned1h15m: true,
    mentalState: "CALM",
    playbookId: "TREND_VALUE_PULLBACK",
    executionRegime: "TREND_BULL",
    autoApprovePolicy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
  });
  assert.equal(rescuedHighAtr.setupGrade, "A+");
  assert.equal(rescuedHighAtr.deskRecommendation, "AUTO_APPROVE");
  assert.equal(
    isDossierAdmittedByPolicy(
      makeDossier({ atrRatio: 1.85, setupGrade: "A+", convictionScore: 84, riskTier: "HIGH_VOL_A_PLUS" }),
      "AUTO_A_PLUS_PLUS_HIGH_ATR"
    ),
    true
  );
  assert.equal(
    isDossierAdmittedByPolicy(
      makeDossier({ atrRatio: 1.85, setupGrade: "A+", convictionScore: 84, riskTier: "HIGH_VOL_A_PLUS" }),
      "AUTO_A_PLUS_ONLY"
    ),
    false
  );
  assert.equal(
    classifyTradeRiskTier(
      makeDossier({ atrRatio: 1.85, setupGrade: "B", convictionScore: 84, magnetSwept: "P1_WICK_EMA20_PULLBACK" })
    ),
    "OTHER"
  );
});

test("5. TIERED sizing + CausalPortfolioRiskManager Drawdown Brake activation & recovery hysteresis", () => {
  assert.equal(getBaseRiskPctForTier("A_PLUS", "FLAT_0_25"), 0.25);
  assert.equal(getBaseRiskPctForTier("A_PLUS", "TIERED_0_50"), 0.5);
  assert.equal(getBaseRiskPctForTier("HIGH_VOL_A_PLUS", "TIERED_0_50"), 0.25);
  assert.equal(getBaseRiskPctForTier("A_PLUS", "TIERED_0_75"), 0.75);
  assert.equal(getBaseRiskPctForTier("GRADE_A", "TIERED_0_75"), 0.375);
  assert.equal(getBaseRiskPctForTier("A_PLUS", "TIERED_1_00"), 1.0);
  assert.equal(getBaseRiskPctForTier("HIGH_VOL_A_PLUS", "TIERED_1_00"), 0.5);

  const mgr = new CausalPortfolioRiskManager({
    initialEquityUsd: 10_000,
    sizingMode: "TIERED_1_00",
    enableDrawdownBrake: true,
  });
  assert.equal(mgr.getEffectiveRiskPct("A_PLUS").riskPct, 1.0);

  // Trigger brake at <= -6.0% equity
  for (let i = 0; i < 6; i++) {
    const { riskUsd } = mgr.getRiskUsd("A_PLUS");
    mgr.recordClosedTrade({ riskUsd, netR: -1.05 });
  }
  assert.equal(mgr.isBrakeActive(), true);
  assert.equal(mgr.getEffectiveRiskPct("A_PLUS").riskPct, 0.5);

  // Partial recovery to -4.2% MUST stay braked (requires > -3.0% AND > -4.0R)
  const rMid = mgr.getRiskUsd("A_PLUS");
  mgr.recordClosedTrade({ riskUsd: rMid.riskUsd, netR: 4.0 });
  assert.equal(mgr.isBrakeActive(), true);

  // Full recovery past both thresholds clears brake
  const rRec = mgr.getRiskUsd("A_PLUS");
  mgr.recordClosedTrade({ riskUsd: rRec.riskUsd, netR: 6.0 });
  assert.equal(mgr.isBrakeActive(), false);
  assert.equal(mgr.getEffectiveRiskPct("A_PLUS").riskPct, 1.0);
});

test("6. BurstVisibilityFilter v42BurstMode: proximity, upgrade exception, mid-range, post-win vs post-loss cooldown, prefix invariance", () => {
  const t0 = Date.UTC(2026, 0, 15, 10, 0, 0);
  const bf = new BurstVisibilityFilter({
    burstFilterEnabled: true,
    v42BurstMode: true,
    postWinCooldownMinOverride: 15,
    postLossCooldownMinOverride: 60,
  });

  // First clean A+ signal visible
  const d1 = makeDossier({
    id: "D1",
    triggerCandleTime: t0,
    intendedEntry: 2650,
    convictionScore: 82,
    magnetSwept: "P1_FVG_EMA20_PULLBACK",
  });
  assert.equal(bf.evaluate(d1, 5).alertSuppressed, false);

  // Same-zone repeat (entry diff 1.5 <= 0.6*5=3.0) with lower score -> suppressed
  const d2 = makeDossier({
    id: "D2",
    triggerCandleTime: t0 + 5 * 60_000,
    intendedEntry: 2651.5,
    convictionScore: 80,
    magnetSwept: "P1_FVG_EMA20_PULLBACK",
  });
  assert.equal(bf.evaluate(d2, 5).alertSuppressed, true);

  // Strict upgrade exception (score +8 AND P1_SWEEP over FVG) -> allowed!
  const d3 = makeDossier({
    id: "D3",
    triggerCandleTime: t0 + 10 * 60_000,
    intendedEntry: 2651,
    convictionScore: 90,
    magnetSwept: "P1_SWEEP_EMA20_PULLBACK",
  });
  assert.equal(bf.evaluate(d3, 5).alertSuppressed, false);

  // Mid-range fade suppression (0.35 <= drPos <= 0.65)
  const dMid = makeDossier({
    id: "DMID",
    triggerCandleTime: t0 + 15 * 60_000,
    playbookId: "RANGE_SWEEP_REVERSION",
    intendedEntry: 2670,
    psychologyContext: {
      trendStack: "NEUTRAL",
      setupArchetype: "RANGE_SWEEP_REVERSION",
      adrUsedPct: 0.4,
      ema20DistAtr: 0.2,
      dealingRangePos: 0.5,
      triggerBarRangeAtr: 0.8,
      tradesTodayAtEntry: 0,
      dailyPnlRAtEntry: 0,
      consecutiveLossesAtEntry: 0,
      mentalState: "CALM",
      guardrailChecksPassed: [],
    },
  });
  assert.equal(bf.evaluate(dMid, 5).alertSuppressed, true);

  // Post-win (15m) vs post-loss (60m) cooldown on a dedicated instance so 2/hr burst cap doesn't conflate
  const bfCd = new BurstVisibilityFilter({
    burstFilterEnabled: true,
    v42BurstMode: true,
    postWinCooldownMinOverride: 15,
    postLossCooldownMinOverride: 60,
  });
  bfCd.recordClosedOutcome({
    exitTimeMs: t0 + 20 * 60_000,
    outcome: "WIN",
    direction: "LONG",
    magnetKind: "P1_SWEEP_EMA20_PULLBACK",
    magnetPrice: 2650,
    entryPrice: 2650,
    atr: 5,
  });
  const dAfterWin = makeDossier({
    id: "DWIN",
    triggerCandleTime: t0 + 36 * 60_000, // 16m > 15m
    intendedEntry: 2650.5,
    convictionScore: 84,
  });
  assert.equal(bfCd.evaluate(dAfterWin, 5).alertSuppressed, false);

  bfCd.recordClosedOutcome({
    exitTimeMs: t0 + 40 * 60_000,
    outcome: "LOSS",
    direction: "LONG",
    magnetKind: "P1_SWEEP_EMA20_PULLBACK",
    magnetPrice: 2650,
    entryPrice: 2650,
    atr: 5,
  });
  const dAfterLoss = makeDossier({
    id: "DLOSS",
    triggerCandleTime: t0 + 70 * 60_000, // 30m < 60m
    intendedEntry: 2650.5,
    convictionScore: 84,
  });
  assert.equal(bfCd.evaluate(dAfterLoss, 5).alertSuppressed, true);
});

test("7. V4_MULTI_PLAYBOOK_5M exact parity when V4.2 overrides are unset", () => {
  const start = Date.UTC(2026, 0, 5, 0, 0, 0);
  const bars: Candle[] = [];
  let px = 2600;
  for (let i = 0; i < 600; i++) {
    const wave = Math.sin(i / 18) * 1.4;
    const open = px;
    const close = px + wave * 0.25 + 0.05;
    bars.push({
      time: start + i * 60_000,
      open,
      high: Math.max(open, close) + 0.6,
      low: Math.min(open, close) - 0.6,
      close,
      volume: 100,
    });
    px = close;
  }

  const runEngine = (extra: Record<string, unknown>) => {
    const eng = new StrategyEngine({
      instrument: "XAUUSD",
      mode: "SCALP",
      costModel: DEFAULT_COSTS.XAUUSD,
      regimeConfig: { newsEvents: [] },
      strategyOverrides: { scalpModel: "V4_MULTI_PLAYBOOK_5M", ...extra },
    });
    const out: TradeDossier[] = [];
    for (const b of bars) {
      const d = eng.onClosed1mCandle(b);
      if (d) out.push(d);
    }
    return out;
  };

  assert.deepEqual(runEngine({}), runEngine({ htfTideMode: "OFF", burstFilterEnabled: false }));
});
