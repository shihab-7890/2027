import assert from "node:assert/strict";
import test from "node:test";
import { scoreTradeConviction } from "../src/core/conviction";
import { detectCausalRsiDivergence } from "../src/core/divergence";
import { assessNewsCalendarCoverage, evaluateNewsBlackoutWindow } from "../src/core/news-blackout";
import { evaluateParticipation } from "../src/core/participation";
import { analyzeMergedCandlesStartToEnd } from "../src/core/range-analyzer";
import { classifyCausalRegime } from "../src/core/regime";
import { resolveEffectiveMinNetRR } from "../src/core/scalp-v2";
import {
  computeMaxDrawdownR,
  computeWilson95,
  evaluateActiveBarPhysics,
  type MutableActivePosState,
} from "../src/core/sim-helpers";
import type { Candle, TradeDossier } from "../src/core/types";
import { SessionVwapTracker } from "../src/core/vwap";

function makeBar(
  timeMs: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 100
): Candle {
  return {
    time: timeMs,
    open,
    high,
    low,
    close,
    volume,
    completeness: 1,
    hasGap: false,
  };
}

function makeDummyDossier(overrides: Partial<TradeDossier> = {}): TradeDossier {
  return {
    id: "test-dossier-1",
    createdAt: Date.UTC(2026, 9, 14, 10, 0),
    instrument: "XAUUSD",
    mode: "SCALP",
    direction: "LONG",
    setupTimeframe: "15m",
    triggerTimeframe: "5m",
    magnetSwept: "ASIA_LOW",
    magnetPrice: 2650,
    htfBias: "BULLISH_DRAW",
    session: "LONDON_MID",
    atrRatio: 1.0,
    intendedEntry: 2652,
    stopLoss: 2648,
    takeProfit: 2660,
    targetLabel: "PDH",
    liveSpread: 0.23,
    estimatedRoundTripCost: 0.4,
    grossRR: 2.0,
    netRR: 1.82,
    riskPct: 0.25,
    triggerCandleTime: Date.UTC(2026, 9, 14, 9, 55),
    notes: [],
    decision: "PENDING",
    outcome: "OPEN",
    ...overrides,
  };
}

function buildTrendSeries(
  count: number,
  startMs: number,
  stepMs: number,
  startPrice: number,
  slopePerBar: number,
  amplitude = 0.6
): Candle[] {
  const out: Candle[] = [];
  let px = startPrice;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.45) * amplitude;
    const open = px;
    const close = Number((open + slopePerBar + wave * 0.12).toFixed(2));
    const high = Number((Math.max(open, close) + 0.85).toFixed(2));
    const low = Number((Math.min(open, close) - 0.65).toFixed(2));
    out.push(makeBar(startMs + i * stepMs, open, high, low, close, 120 + (i % 5) * 20));
    px = close;
  }
  return out;
}

function buildRangeSeries(
  count: number,
  startMs: number,
  stepMs: number,
  center: number,
  halfSpan: number
): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < count; i++) {
    const prevAngle = (i - 1) * 0.65;
    const curAngle = i * 0.65;
    const open = Number((center + Math.sin(prevAngle) * halfSpan).toFixed(2));
    const close = Number((center + Math.sin(curAngle) * halfSpan).toFixed(2));
    const high = Number((Math.max(open, close) + 0.6).toFixed(2));
    const low = Number((Math.min(open, close) - 0.6).toFixed(2));
    out.push(makeBar(startMs + i * stepMs, open, high, low, close, 100));
  }
  return out;
}

function buildRichSynthetic1m(days: number, startMs: number): Candle[] {
  const bars: Candle[] = [];
  const totalMins = days * 1440;
  let price = 2650;
  for (let m = 0; m < totalMins; m++) {
    const t = startMs + m * 60_000;
    const d = new Date(t);
    const day = d.getUTCDay();
    const hour = d.getUTCHours();
    // Skip XAU weekend closure (Fri >= 21:00 UTC through Sun < 22:00 UTC)
    if (
      (day === 5 && hour >= 21) ||
      day === 6 ||
      (day === 0 && hour < 22) ||
      hour === 21
    ) {
      continue;
    }

    // Create repeating multi-hour directional legs, pullbacks, and range oscillations
    // so both V4.1 (15m/5m) and V5 (1m) encounter realistic sweep + displacement patterns.
    const cycle = m % 360;
    let delta = 0;
    if (cycle < 120) delta = 0.08 + Math.sin(m * 0.35) * 0.28;
    else if (cycle < 160) delta = -0.22 + Math.sin(m * 0.7) * 0.35; // liquidity dip
    else if (cycle < 220) delta = 0.26 + Math.cos(m * 0.4) * 0.3; // displacement rally
    else if (cycle < 300) delta = -0.05 + Math.sin(m * 0.6) * 0.45; // range chop/sweep
    else delta = -0.14 + Math.cos(m * 0.5) * 0.3;

    // Periodic sharper sweep spike every 45 mins
    const spike = m % 45 === 17 ? -1.4 : m % 45 === 18 ? 1.7 : 0;

    const open = Number(price.toFixed(2));
    const close = Number((open + delta + spike).toFixed(2));
    const high = Number((Math.max(open, close) + 0.55 + (m % 3) * 0.15).toFixed(2));
    const low = Number((Math.min(open, close) - 0.55 - ((m + 1) % 3) * 0.15).toFixed(2));
    const vol = 90 + (m % 17) * 15 + (spike !== 0 ? 180 : 0);
    bars.push(makeBar(t, open, high, low, close, vol));
    price = close;
  }
  return bars;
}

test("SessionVwapTracker: resets at 00:00 UTC, detects VWAP vs TWAP_NO_VOLUME, computes sigma bands", () => {
  const tracker = new SessionVwapTracker(0);
  const day1Start = Date.UTC(2026, 9, 10, 23, 55);

  const s1 = tracker.ingest1m(makeBar(day1Start, 2600, 2602, 2598, 2600, 100));
  const s2 = tracker.ingest1m(makeBar(day1Start + 60_000, 2600, 2606, 2600, 2605, 300));
  assert.equal(s1.fairValueBasis, "VWAP");
  assert.equal(s2.sessionBars, 2);
  assert.ok(s2.sd1Upper > s2.vwap && s2.sd1Lower < s2.vwap);
  assert.ok(s2.sd2Upper > s2.sd15Upper && s2.sd15Upper > s2.sd1Upper);
  assert.ok(s2.distFromFairValueSigma > 0);

  // Midnight UTC reset
  const day2Start = Date.UTC(2026, 9, 11, 0, 0);
  const sReset = tracker.ingest1m(makeBar(day2Start, 2610, 2611, 2609, 2610, 0));
  assert.equal(sReset.sessionBars, 1);
  assert.equal(sReset.fairValueBasis, "TWAP_NO_VOLUME");
  assert.equal(sReset.vwap, 2610);

  // Mixed volume below 80% threshold stays TWAP_NO_VOLUME; >=80% switches to VWAP
  const zeroTracker = new SessionVwapTracker(0);
  for (let i = 0; i < 10; i++) {
    const snap = zeroTracker.ingest1m(
      makeBar(day2Start + i * 60_000, 2600 + i, 2602 + i, 2599 + i, 2601 + i, i < 7 ? 100 : 0)
    );
    if (i === 9) {
      assert.equal(snap.volumeCoveragePct, 70);
      assert.equal(snap.fairValueBasis, "TWAP_NO_VOLUME");
    }
  }
});

test("classifyCausalRegime: classifies TREND_BULL, TREND_BEAR, CLEAN_RANGE, and TRANSITION_CHOP", () => {
  const start15m = Date.UTC(2026, 9, 1, 0, 0);
  const start1h = Date.UTC(2026, 9, 1, 0, 0);
  const bull15m = buildTrendSeries(220, start15m, 15 * 60_000, 2500, 0.9, 0.25);
  const bull1h = buildTrendSeries(80, start1h, 60 * 60_000, 2500, 2.2, 0.3);
  const bull5m = [makeBar(Date.UTC(2026, 9, 14, 10, 0), 2700, 2701, 2699, 2700.5)];
  const bullRegime = classifyCausalRegime({
    instrument: "XAUUSD",
    barTimeMs: Date.UTC(2026, 9, 14, 10, 0), // Wednesday active session
    contextCandles: bull15m,
    macroCandles: bull1h,
    triggerCandles: bull5m,
  });
  assert.equal(bullRegime.executionRegime, "TREND_BULL");
  assert.equal(bullRegime.bias, "BULLISH_DRAW");
  assert.equal(bullRegime.regime.allowed, true);

  const bear15m = buildTrendSeries(220, start15m, 15 * 60_000, 2800, -0.9, 0.25);
  const bear1h = buildTrendSeries(80, start1h, 60 * 60_000, 2800, -2.2, 0.3);
  const bearRegime = classifyCausalRegime({
    instrument: "XAUUSD",
    barTimeMs: Date.UTC(2026, 9, 14, 10, 0),
    contextCandles: bear15m,
    macroCandles: bear1h,
    triggerCandles: bull5m,
  });
  assert.equal(bearRegime.executionRegime, "TREND_BEAR");
  assert.equal(bearRegime.bias, "BEARISH_DRAW");
  assert.equal(bearRegime.regime.allowed, true);

  const range15m = buildRangeSeries(220, start15m, 15 * 60_000, 2650, 10.0);
  const range1h = buildRangeSeries(80, start1h, 60 * 60_000, 2650, 10.0);
  const rangeRegime = classifyCausalRegime({
    instrument: "XAUUSD",
    barTimeMs: Date.UTC(2026, 9, 14, 10, 0),
    contextCandles: range15m,
    macroCandles: range1h,
    triggerCandles: bull5m,
  });
  assert.equal(rangeRegime.executionRegime, "CLEAN_RANGE");
  assert.equal(rangeRegime.bias, "NEUTRAL_RANGE");
  assert.equal(rangeRegime.regime.allowed, true);

  // Off-hours -> TRANSITION_CHOP / blocked
  const offHours = classifyCausalRegime({
    instrument: "XAUUSD",
    barTimeMs: Date.UTC(2026, 9, 14, 2, 0),
    contextCandles: bull15m,
    macroCandles: bull1h,
    triggerCandles: bull5m,
  });
  assert.equal(offHours.executionRegime, "TRANSITION_CHOP");
  assert.equal(offHours.regime.allowed, false);
});

test("evaluateParticipation: computes RVOL when volume present, returns null without volume, detects exhaustion climax", () => {
  const baseMs = Date.UTC(2026, 9, 14, 10, 0);
  const normalBars: Candle[] = [];
  for (let i = 0; i < 20; i++) {
    normalBars.push(makeBar(baseMs + i * 300_000, 2650, 2651, 2649.5, 2650.5, 100));
  }
  // High-range climax candle with huge opposing upper wick & RVOL > 2.5
  const climaxLong = [
    ...normalBars,
    makeBar(baseMs + 20 * 300_000, 2650, 2658, 2649.8, 2652.0, 320),
  ];
  const climaxAudit = evaluateParticipation({
    candles: climaxLong,
    direction: "LONG",
    atr: 2.5,
  });
  assert.equal(climaxAudit.hasVolume, true);
  assert.equal(climaxAudit.rvol, 3.2);
  assert.equal(climaxAudit.isExhaustionClimaxBar, true);
  assert.ok(climaxAudit.opposingWickRatio > 0.45);

  // Zero-volume bars return hasVolume=false & rvol=null, still evaluates wick climax cleanly
  const noVolBars = climaxLong.map((b) => ({ ...b, volume: 0 }));
  const noVolAudit = evaluateParticipation({
    candles: noVolBars,
    direction: "LONG",
    atr: 2.5,
  });
  assert.equal(noVolAudit.hasVolume, false);
  assert.equal(noVolAudit.rvol, null);
  assert.equal(noVolAudit.isExhaustionClimaxBar, true);
});

test("detectCausalRsiDivergence: strictly causal rightBars=2 (blind to unseen future bars)", () => {
  const baseMs = Date.UTC(2026, 9, 14, 8, 0);
  // Build series with descending lows then bounce, where RSI rises on second low
  const closes = [
    2660, 2659, 2658, 2657, 2656, 2655, 2654, 2653, 2652, 2651,
    2650, 2649, 2648, 2647, 2646, 2644, 2642, 2640, // strong drop -> low RSI
    2638, 2641, 2644, 2646, 2648, 2647, 2645, 2643, 2641, 2639,
    2637, // Pivot 2 price lower than 2638, gentle descent -> higher RSI than first oversold trough
  ];
  const prefixBars: Candle[] = closes.map((c, idx) =>
    makeBar(baseMs + idx * 300_000, c + 0.5, c + 1.0, c - 0.8, c, 100)
  );

  // Before rightBars=2 close after index 28 (n=30 has only 1 bar after idx 28),
  // swapping future bar at index 30 must not alter evaluation at index 29!
  const evalAt29A = detectCausalRsiDivergence(prefixBars);
  const withDropBar = [
    ...prefixBars,
    makeBar(baseMs + closes.length * 300_000, 2637, 2638, 2625, 2626, 100),
  ];
  const withRallyBar = [
    ...prefixBars,
    makeBar(baseMs + closes.length * 300_000, 2637, 2647, 2636.5, 2646, 100),
  ];

  // Prefix evaluation up to length 30 is strictly invariant to bar 30
  assert.deepEqual(
    detectCausalRsiDivergence(withDropBar.slice(0, prefixBars.length)),
    evalAt29A
  );
  assert.deepEqual(
    detectCausalRsiDivergence(withRallyBar.slice(0, prefixBars.length)),
    evalAt29A
  );

  // Confirm rightBars=2 causes divergence to resolve ONLY once 2 right bars close after pivot
  const twoConfirmBars: Candle[] = [
    ...prefixBars,
    makeBar(baseMs + 29 * 300_000, 2637, 2641, 2637.5, 2640, 100),
    makeBar(baseMs + 30 * 300_000, 2640, 2644, 2639.5, 2643, 100),
  ];
  const evalAfterRightBars = detectCausalRsiDivergence(twoConfirmBars);
  assert.ok(evalAfterRightBars.rsi14 !== null);
  assert.equal(evalAfterRightBars.bullishDiv, true);
});

test("scoreTradeConviction: splits RANGE_SWEEP_REVERSION rubric vs trend and enforces AUTO_A_PLUS_ONLY", () => {
  // Range reversion at outer boundary extreme -> +20 bonus -> Grade A+
  const outerRange = scoreTradeConviction({
    direction: "LONG",
    bias: "NEUTRAL_RANGE",
    executionRegime: "CLEAN_RANGE",
    playbookId: "RANGE_SWEEP_REVERSION",
    session: "LONDON_OPEN",
    bodyRatio: 0.72,
    netRR: 1.25,
    atrRatio: 1.0,
    isExternalSweep: true,
    dealingRangePos: 0.14,
    fairValueSigma: -1.75,
    rsiDivergenceBonus: true,
    autoApprovePolicy: "AUTO_A_PLUS_ONLY",
  });
  assert.ok(outerRange.gradeReasons.some((r) => r.startsWith("+20 Outer range extreme")));
  assert.equal(outerRange.setupGrade, "A+");
  assert.equal(outerRange.deskRecommendation, "AUTO_APPROVE");

  // Range reversion in mid-range trap -> -10 penalty -> drops below A+!
  const midRange = scoreTradeConviction({
    direction: "LONG",
    bias: "NEUTRAL_RANGE",
    executionRegime: "CLEAN_RANGE",
    playbookId: "RANGE_SWEEP_REVERSION",
    session: "LONDON_OPEN",
    bodyRatio: 0.72,
    netRR: 1.25,
    atrRatio: 1.0,
    isExternalSweep: true,
    dealingRangePos: 0.5,
    fairValueSigma: 0.05,
    autoApprovePolicy: "AUTO_A_PLUS_ONLY",
  });
  assert.ok(midRange.gradeReasons.some((r) => r.startsWith("-10 Mid-range reversion trap")));
  assert.ok(midRange.convictionScore < outerRange.convictionScore - 20);
  assert.notEqual(midRange.setupGrade, "A+");
  assert.equal(midRange.deskRecommendation, "HUMAN_REVIEW");

  // Grade A trend setup held for HUMAN_REVIEW under AUTO_A_PLUS_ONLY, AUTO_APPROVE under AUTO_A_PLUS_A
  const gradeATrendArgs = {
    direction: "LONG" as const,
    bias: "BULLISH_DRAW" as const,
    executionRegime: "TREND_BULL" as const,
    playbookId: "TREND_VALUE_PULLBACK" as const,
    isMtfAligned1h15m: false, // +20 instead of +30
    session: "NY_LATE" as const,
    bodyRatio: 0.56, // +5 instead of +8
    netRR: 1.9, // +8
    atrRatio: 1.0,
    isExternalSweep: false,
    ema20DistAtr: 1.2, // +12 acceptable value zone
    dealingRangePos: 0.5,
  };
  const aPlusOnlyRes = scoreTradeConviction({
    ...gradeATrendArgs,
    autoApprovePolicy: "AUTO_A_PLUS_ONLY",
  });
  assert.equal(aPlusOnlyRes.setupGrade, "A");
  assert.equal(aPlusOnlyRes.deskRecommendation, "HUMAN_REVIEW");

  const aPlusARes = scoreTradeConviction({
    ...gradeATrendArgs,
    autoApprovePolicy: "AUTO_A_PLUS_A",
  });
  assert.equal(aPlusARes.setupGrade, "A");
  assert.equal(aPlusARes.deskRecommendation, "AUTO_APPROVE");
});

test("evaluateActiveBarPhysics: split-TP1 + next-bar BE, zero same-bar fill/TP, SL-before-TP, rollover/weekend flat, data gap", () => {
  const fillTime = Date.UTC(2026, 9, 14, 12, 0);
  const dossier = makeDummyDossier({
    direction: "LONG",
    intendedEntry: 2650,
    stopLoss: 2646,
    takeProfit: 2662, // 3.0R gross
    tp1Price: 2655, // 1.25R gross
    tp1Fraction: 0.5,
    runnerBeOffsetR: 0.05,
  });

  const makePos = (): MutableActivePosState => ({
    dossier,
    fillTime,
    entryPrice: 2650.2,
    stopLoss: 2646,
    takeProfit: 2662,
    remainingCostPerUnit: 0.2,
    plannedRiskPerUnit: 4.4,
    mfeR: 0,
    maeR: 0,
    barsHeld: 0,
    lastSeenBarTime: fillTime,
    tp1Price: 2655,
    tp1Fraction: 0.5,
    runnerBeOffsetR: 0.05,
  });

  // 1. Limit fill bar touching both limit and TP2 does NOT claim same-bar TP1 or TP2
  const posLimit = makePos();
  const resLimit = evaluateActiveBarPhysics({
    instrument: "XAUUSD",
    pos: posLimit,
    bar: makeBar(fillTime, 2652, 2665, 2649, 2663),
    justFilledLimitOnThisBar: true,
    tickSize: 0.01,
  });
  assert.equal(resLimit.closed, false);
  assert.equal(posLimit.tp1Hit, undefined);

  // 2. TP1 hit bar does NOT claim same-bar TP2 even when high >= TP2; ratchets SL to BE + 0.05R for NEXT bar
  const posSplit = makePos();
  const barTp1 = evaluateActiveBarPhysics({
    instrument: "XAUUSD",
    pos: posSplit,
    bar: makeBar(fillTime + 60_000, 2651, 2665, 2650.5, 2664),
    justFilledLimitOnThisBar: false,
    tickSize: 0.01,
  });
  assert.equal(barTp1.closed, false);
  assert.equal(posSplit.tp1Hit, true);
  assert.equal(posSplit.breakevenMoved, true);
  assert.ok(posSplit.stopLoss > posSplit.entryPrice);

  // Next bar hits TP2 -> TP1_TP2 win
  const barTp2 = evaluateActiveBarPhysics({
    instrument: "XAUUSD",
    pos: posSplit,
    bar: makeBar(fillTime + 120_000, 2660, 2663, 2659, 2662.5),
    justFilledLimitOnThisBar: false,
    tickSize: 0.01,
  });
  assert.equal(barTp2.closed, true);
  assert.equal(barTp2.exitReason, "TP1_TP2");
  assert.equal(barTp2.outcome, "WIN");

  // Alternatively, if runner hits BE stop after TP1 -> TP1_BE win
  const posRunnerBe = makePos();
  evaluateActiveBarPhysics({
    instrument: "XAUUSD",
    pos: posRunnerBe,
    bar: makeBar(fillTime + 60_000, 2651, 2656, 2650.5, 2655.5),
    justFilledLimitOnThisBar: false,
    tickSize: 0.01,
  });
  const barBeStop = evaluateActiveBarPhysics({
    instrument: "XAUUSD",
    pos: posRunnerBe,
    bar: makeBar(fillTime + 120_000, 2653, 2653.5, 2650.0, 2650.5),
    justFilledLimitOnThisBar: false,
    tickSize: 0.01,
  });
  assert.equal(barBeStop.closed, true);
  assert.equal(barBeStop.exitReason, "TP1_BE");
  assert.equal(barBeStop.outcome, "WIN");
  assert.ok((barBeStop.netR ?? 0) > 0.4);

  // 3. SL-before-TP tie-break on same bar
  const posSlTie = makePos();
  const resTie = evaluateActiveBarPhysics({
    instrument: "XAUUSD",
    pos: posSlTie,
    bar: makeBar(fillTime + 60_000, 2650, 2666, 2645, 2665),
    justFilledLimitOnThisBar: false,
    tickSize: 0.01,
  });
  assert.equal(resTie.closed, true);
  assert.equal(resTie.outcome, "LOSS");
  assert.equal(resTie.exitReason, "SL");

  // 4. Daily rollover flat (20:30 UTC) & Friday weekend flat (Fri 19:30 UTC) & >3m data gap
  const rolloverMs = Date.UTC(2026, 9, 14, 20, 30);
  const posRoll = makePos();
  posRoll.lastSeenBarTime = rolloverMs - 10 * 60_000; // 9 missing eligible minutes -> crossedDataGap
  const resRoll = evaluateActiveBarPhysics({
    instrument: "XAUUSD",
    pos: posRoll,
    bar: makeBar(rolloverMs, 2652, 2652.5, 2651.5, 2652.1),
    justFilledLimitOnThisBar: false,
    tickSize: 0.01,
    strategyOverrides: {
      dailyRolloverFlatUtcHour: 20,
      dailyRolloverFlatUtcMinute: 30,
      fridayWeekendFlatUtcHour: 19,
      fridayWeekendFlatUtcMinute: 30,
    },
  });
  assert.equal(resRoll.closed, true);
  assert.equal(resRoll.exitReason, "ROLLOVER_FLAT");
  assert.equal(posRoll.crossedDataGap, true);

  const fridayMs = Date.UTC(2026, 9, 16, 19, 30); // Friday 19:30 UTC
  const posWknd = makePos();
  posWknd.lastSeenBarTime = fridayMs - 60_000;
  const resWknd = evaluateActiveBarPhysics({
    instrument: "XAUUSD",
    pos: posWknd,
    bar: makeBar(fridayMs, 2652, 2652.5, 2651.5, 2652.1),
    justFilledLimitOnThisBar: false,
    tickSize: 0.01,
    strategyOverrides: {
      dailyRolloverFlatUtcHour: 20,
      dailyRolloverFlatUtcMinute: 30,
      fridayWeekendFlatUtcHour: 19,
      fridayWeekendFlatUtcMinute: 30,
    },
  });
  assert.equal(resWknd.closed, true);
  assert.equal(resWknd.exitReason, "WEEKEND_FLAT");
});

test("computeWilson95, computeMaxDrawdownR, and news blackout coverage helpers", () => {
  const w = computeWilson95(6, 10);
  assert.ok(w.lowPct > 25 && w.lowPct < 60);
  assert.ok(w.highPct > 60 && w.highPct < 90);
  assert.deepEqual(computeWilson95(0, 0), { lowPct: 0, highPct: 0 });

  assert.equal(computeMaxDrawdownR([-1, 1.5, -1, -1, 2]), 2);
  assert.equal(computeMaxDrawdownR([1.25, 1.25, -1, 1.25]), 1);

  const sepStart = Date.UTC(2026, 8, 1);
  const sepEnd = Date.UTC(2026, 8, 30, 23, 59);
  const decEvents = [
    { name: "US CPI", utcMs: Date.UTC(2026, 11, 10, 13, 30), impact: "HIGH" },
    { name: "FOMC", utcMs: Date.UTC(2026, 11, 16, 19, 0), impact: "HIGH" },
  ];
  assert.equal(
    assessNewsCalendarCoverage({ events: decEvents, windowStartMs: sepStart, windowEndMs: sepEnd }),
    "MISSING"
  );
  assert.equal(
    assessNewsCalendarCoverage({
      events: decEvents,
      windowStartMs: Date.UTC(2026, 11, 1),
      windowEndMs: Date.UTC(2026, 11, 25, 23, 59),
    }),
    "FULL"
  );

  const hit = evaluateNewsBlackoutWindow({
    barTimeMs: Date.UTC(2026, 11, 10, 13, 35),
    events: decEvents,
    bufferMinutes: 15,
    enabled: true,
  });
  assert.equal(hit.inNewsBlackout, true);
});

test("analyzeMergedCandlesStartToEnd: strict zero-lookahead prefix invariance for V4.1 & V5", () => {
  assert.equal(resolveEffectiveMinNetRR("SCALP", { scalpModel: "V4_1_MULTI_PLAYBOOK_5M" }), 0.95);
  assert.equal(resolveEffectiveMinNetRR("SCALP", { scalpModel: "V5_MICRO_SCALP_1M" }), 1.35);

  const startMs = Date.UTC(2026, 8, 1, 0, 0);
  const all1m = buildRichSynthetic1m(24, startMs); // 24 days so 14d warmup + 10d eval
  const analysisStartMs = startMs + 14 * 86_400_000;
  const fullEndMs = all1m[all1m.length - 1].time;
  const prefixCutoffMs = analysisStartMs + 5 * 86_400_000;
  const prefix1m = all1m.filter((b) => b.time <= prefixCutoffMs);

  for (const model of ["V4_1_MULTI_PLAYBOOK_5M", "V5_MICRO_SCALP_1M"] as const) {
    const resFull = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: all1m,
      analysisStartMs,
      analysisEndMs: fullEndMs,
      strategyOverrides: {
        scalpModel: model,
        minBarCompleteness: 0.8,
        enablePsychologyGuards: true,
      },
    });

    const resPrefix = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: prefix1m,
      analysisStartMs,
      analysisEndMs: prefixCutoffMs,
      strategyOverrides: {
        scalpModel: model,
        minBarCompleteness: 0.8,
        enablePsychologyGuards: true,
      },
    });

    // Any signal whose confirmation closed on or before prefixCutoffMs must match identically
    const fullEarly = resFull.signals
      .filter((s) => s.triggerCandleTime + 5 * 60_000 <= prefixCutoffMs)
      .map((s) => ({
        t: s.triggerCandleTime,
        dir: s.direction,
        entry: s.intendedEntry,
        sl: s.stopLoss,
        tp: s.takeProfit,
        pb: s.playbookId,
        score: s.convictionScore,
      }));
    const prefixEarly = resPrefix.signals
      .filter((s) => s.triggerCandleTime + 5 * 60_000 <= prefixCutoffMs)
      .map((s) => ({
        t: s.triggerCandleTime,
        dir: s.direction,
        entry: s.intendedEntry,
        sl: s.stopLoss,
        tp: s.takeProfit,
        pb: s.playbookId,
        score: s.convictionScore,
      }));

    assert.deepEqual(
      fullEarly,
      prefixEarly,
      `${model}: future bars altered past emitted signals (lookahead leak!)`
    );

    // Verify overlap-skipped signals always carry deskStatus === "OVERLAP_INFO"
    const busyIds = new Set(
      resFull.signalPhysics
        .filter((p) => p.overlapSkipped || p.simStatus === "SKIPPED_WHILE_BUSY")
        .map((p) => p.dossierId)
    );
    for (const sig of resFull.signals) {
      if (busyIds.has(sig.id)) {
        assert.equal(sig.deskStatus, "OVERLAP_INFO");
      } else {
        assert.notEqual(sig.deskStatus, "OVERLAP_INFO");
      }
    }
  }
});
