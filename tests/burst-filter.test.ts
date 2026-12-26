import assert from "node:assert/strict";
import test from "node:test";
import {
  applyAdaptiveBurstFilter,
  BurstVisibilityFilter,
} from "../src/core/burst-filter";
import { DeskPsychologyTracker } from "../src/core/psychology-guard";
import { analyzeMergedCandlesStartToEnd } from "../src/core/range-analyzer";
import { resolveCostModelForPreset, type Candle, type TradeDossier } from "../src/core/types";
import { V4_1_SCALP_PSYCHOLOGY_CONFIG } from "../src/core/v4-1-engine";

function makeBar(
  timeMs: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 120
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

function makeDossier(overrides: Partial<TradeDossier> = {}): TradeDossier {
  return {
    id: `sig-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: Date.UTC(2026, 10, 10, 11, 0),
    instrument: "XAUUSD",
    mode: "SCALP",
    direction: "SHORT",
    setupTimeframe: "15m",
    triggerTimeframe: "5m",
    magnetSwept: "P1_SWEEP_EMA20_PULLBACK",
    magnetPrice: 2660,
    htfBias: "BEARISH_DRAW",
    session: "LONDON_MID",
    atrRatio: 1.0,
    intendedEntry: 2658,
    stopLoss: 2663,
    takeProfit: 2651.75,
    targetLabel: "1.25R",
    liveSpread: 0.25,
    estimatedRoundTripCost: 0.45,
    grossRR: 1.35,
    netRR: 1.25,
    riskPct: 0.25,
    triggerCandleTime: Date.UTC(2026, 10, 10, 11, 10),
    notes: [],
    decision: "APPROVED",
    outcome: "OPEN",
    playbookId: "TREND_VALUE_PULLBACK",
    setupArchetype: "TREND_VALUE_PULLBACK",
    setupGrade: "A+",
    convictionScore: 91,
    ...overrides,
  };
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
    if (
      (day === 5 && hour >= 21) ||
      day === 6 ||
      (day === 0 && hour < 22) ||
      hour === 21
    ) {
      continue;
    }

    const cycle = m % 360;
    let delta = 0;
    if (cycle < 120) delta = 0.08 + Math.sin(m * 0.35) * 0.28;
    else if (cycle < 160) delta = -0.22 + Math.sin(m * 0.7) * 0.35;
    else if (cycle < 220) delta = 0.26 + Math.cos(m * 0.4) * 0.3;
    else if (cycle < 300) delta = -0.05 + Math.sin(m * 0.6) * 0.45;
    else delta = -0.14 + Math.cos(m * 0.5) * 0.3;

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

test("BurstVisibilityFilter: keeps two clean A+ setups 25m apart in distinct zones", () => {
  const filter = new BurstVisibilityFilter({
    burstFilterEnabled: true,
    maxVisiblePerHour: 2,
    burstWindowMinutes: 60,
    sameZoneAtrMult: 0.5,
  });

  const s1 = makeDossier({
    id: "oct-2",
    triggerCandleTime: Date.UTC(2026, 9, 15, 11, 10),
    magnetPrice: 2668.0,
    setupGrade: "A+",
    convictionScore: 88,
  });
  const s2 = makeDossier({
    id: "oct-1",
    triggerCandleTime: Date.UTC(2026, 9, 15, 11, 35), // 25m later, distinct zone (> 0.5 * 5.0 = 2.5)
    magnetPrice: 2660.0,
    setupGrade: "A+",
    convictionScore: 91,
  });

  const d1 = filter.evaluate(s1, 5.0);
  const d2 = filter.evaluate(s2, 5.0);

  assert.equal(d1.visibleOnChart, true);
  assert.equal(d1.alertSuppressed, false);
  assert.equal(d1.visibilityReason, "VISIBLE_EXECUTABLE");

  assert.equal(d2.visibleOnChart, true);
  assert.equal(d2.alertSuppressed, false);
  assert.equal(d2.visibilityReason, "VISIBLE_EXECUTABLE");
});

test("BurstVisibilityFilter: suppresses same-zone repeats, weak Grade B cluster bursts, and >2/hr cap", () => {
  const t0 = Date.UTC(2026, 10, 10, 12, 0);
  const dossiers: TradeDossier[] = [
    makeDossier({
      id: "first-aplus",
      triggerCandleTime: t0,
      magnetPrice: 2660.0,
      setupGrade: "A+",
      convictionScore: 88,
    }),
    // Same zone within 15m and not A+ >=80 -> HIDDEN_SAME_ZONE_REPEAT
    makeDossier({
      id: "same-zone-repeat",
      triggerCandleTime: t0 + 15 * 60_000,
      magnetPrice: 2661.0, // within 0.5 * 5 = 2.5
      setupGrade: "A",
      convictionScore: 74,
    }),
    // Distinct zone within 25m but weak Grade B P1_FVG -> HIDDEN_LOW_QUALITY_BURST
    makeDossier({
      id: "weak-b-cluster",
      triggerCandleTime: t0 + 25 * 60_000,
      magnetPrice: 2652.0,
      magnetSwept: "P1_FVG_EMA20_PULLBACK",
      setupGrade: "B",
      convictionScore: 60,
    }),
    // Second clean A+ in distinct zone within 35m -> VISIBLE
    makeDossier({
      id: "second-clean-aplus",
      triggerCandleTime: t0 + 35 * 60_000,
      magnetPrice: 2648.0,
      setupGrade: "A+",
      convictionScore: 85,
    }),
    // Third clean A+ in same 60m window -> HIDDEN_BURST_CAP
    makeDossier({
      id: "third-over-cap",
      triggerCandleTime: t0 + 45 * 60_000,
      magnetPrice: 2640.0,
      setupGrade: "A+",
      convictionScore: 90,
    }),
  ];

  const { decisionsById } = applyAdaptiveBurstFilter({
    dossiers,
    defaultAtr: 5.0,
    overrides: {
      burstFilterEnabled: true,
      maxVisiblePerHour: 2,
      burstWindowMinutes: 60,
      sameZoneAtrMult: 0.5,
    },
  });

  assert.equal(decisionsById.get("first-aplus")?.visibleOnChart, true);
  assert.equal(decisionsById.get("same-zone-repeat")?.alertSuppressed, true);
  assert.equal(decisionsById.get("same-zone-repeat")?.visibilityReason, "HIDDEN_SAME_ZONE_REPEAT");
  assert.equal(decisionsById.get("weak-b-cluster")?.alertSuppressed, true);
  assert.equal(decisionsById.get("weak-b-cluster")?.visibilityReason, "HIDDEN_LOW_QUALITY_BURST");
  assert.equal(decisionsById.get("second-clean-aplus")?.visibleOnChart, true);
  assert.equal(decisionsById.get("third-over-cap")?.alertSuppressed, true);
  assert.equal(decisionsById.get("third-over-cap")?.visibilityReason, "HIDDEN_BURST_CAP");
});

test("BurstVisibilityFilter: NY_LATE (>= 16:00 UTC) A_PLUS_P1_SWEEP_ONLY keeps A+ P1_SWEEP and hides P3 Range/P1_FVG", () => {
  const filter = new BurstVisibilityFilter({
    burstFilterEnabled: true,
    nyLateMode: "A_PLUS_P1_SWEEP_ONLY",
  });

  const lateP3 = makeDossier({
    id: "late-p3",
    triggerCandleTime: Date.UTC(2026, 10, 12, 16, 15),
    playbookId: "RANGE_SWEEP_REVERSION",
    magnetSwept: "P3_RANGE_HIGH_SWEEP",
    setupGrade: "A+",
    convictionScore: 92,
  });
  const lateP1Fvg = makeDossier({
    id: "late-p1-fvg",
    triggerCandleTime: Date.UTC(2026, 10, 12, 16, 20),
    playbookId: "TREND_VALUE_PULLBACK",
    magnetSwept: "P1_FVG_EMA20_PULLBACK",
    setupGrade: "A+",
    convictionScore: 86,
  });
  const lateP1SweepAPlus = makeDossier({
    id: "late-p1-sweep",
    triggerCandleTime: Date.UTC(2026, 10, 12, 16, 25),
    playbookId: "TREND_VALUE_PULLBACK",
    magnetSwept: "P1_SWEEP_EMA20_PULLBACK",
    setupGrade: "A+",
    convictionScore: 89,
  });

  assert.equal(filter.evaluate(lateP3, 5.0).visibilityReason, "HIDDEN_NY_LATE_QUALITY");
  assert.equal(filter.evaluate(lateP1Fvg, 5.0).visibilityReason, "HIDDEN_NY_LATE_QUALITY");
  const keepDec = filter.evaluate(lateP1SweepAPlus, 5.0);
  assert.equal(keepDec.visibleOnChart, true);
  assert.equal(keepDec.alertSuppressed, false);
});

test("DeskPsychologyTracker: V4.1 cooldown enforces <=15m post-win, 45m distinct post-loss, and 60m same-zone post-loss", () => {
  assert.ok(
    V4_1_SCALP_PSYCHOLOGY_CONFIG.postWinCooldownMinutes <= 15,
    "V4.1 postWinCooldownMinutes must never exceed 15m"
  );
  assert.equal(V4_1_SCALP_PSYCHOLOGY_CONFIG.postLossCooldownMinutes, 45);

  const tracker = new DeskPsychologyTracker(V4_1_SCALP_PSYCHOLOGY_CONFIG);
  const startMs = Date.UTC(2026, 10, 10, 10, 0);
  const m15Bars: Candle[] = [];
  for (let i = 0; i < 25; i++) {
    m15Bars.push(makeBar(startMs + i * 15 * 60_000, 2650, 2662, 2642, 2654, 150));
  }

  // Record a WIN closing at 12:00Z -> blocked at 12:10Z (<15m), allowed at 12:15Z
  const winCloseMs = Date.UTC(2026, 10, 10, 12, 0);
  tracker.onTradeOpened(winCloseMs - 20 * 60_000);
  tracker.onTradeClosed(winCloseMs, "WIN", 1.25, {
    magnetPrice: 2655,
    direction: "LONG",
    atr: 5.0,
  });

  const bar = makeBar(winCloseMs, 2653, 2656, 2652, 2655, 150);
  const gate10m = tracker.evaluateGate({
    nowMs: winCloseMs + 10 * 60_000,
    instrument: "XAUUSD",
    direction: "LONG",
    entryPrice: 2655,
    triggerBar: bar,
    m15Candles: m15Bars,
    ema20: 2654,
    atr15m: 5.0,
    adr10: 40,
    currentDayHigh: 2665,
    currentDayLow: 2642,
    trendStack: "1H_BULL+15M_BULL",
    setupArchetype: "TREND_VALUE_PULLBACK",
    enableGuards: true,
    magnetPrice: 2658,
    sameZonePostLossCooldownMinutes: 60,
  });
  assert.equal(gate10m.allowed, false);
  assert.equal(gate10m.reason, "PSYCH_POST_WIN_COOLDOWN");

  const gate15m = tracker.evaluateGate({
    nowMs: winCloseMs + 15 * 60_000,
    instrument: "XAUUSD",
    direction: "LONG",
    entryPrice: 2655,
    triggerBar: bar,
    m15Candles: m15Bars,
    ema20: 2654,
    atr15m: 5.0,
    adr10: 40,
    currentDayHigh: 2665,
    currentDayLow: 2642,
    trendStack: "1H_BULL+15M_BULL",
    setupArchetype: "TREND_VALUE_PULLBACK",
    enableGuards: true,
    magnetPrice: 2658,
    sameZonePostLossCooldownMinutes: 60,
  });
  assert.equal(gate15m.allowed, true);

  // Record a LOSS closing at 13:00Z on magnet 2660 SHORT -> distinct magnet clears at 50m, same-zone blocked until 60m
  const lossCloseMs = Date.UTC(2026, 10, 10, 13, 0);
  tracker.onTradeOpened(lossCloseMs - 15 * 60_000);
  tracker.onTradeClosed(lossCloseMs, "LOSS", -1.0, {
    magnetPrice: 2660,
    direction: "SHORT",
    atr: 5.0,
  });

  const sameZone50m = tracker.evaluateGate({
    nowMs: lossCloseMs + 50 * 60_000,
    instrument: "XAUUSD",
    direction: "SHORT",
    entryPrice: 2658,
    triggerBar: bar,
    m15Candles: m15Bars,
    ema20: 2654,
    atr15m: 5.0,
    adr10: 40,
    currentDayHigh: 2665,
    currentDayLow: 2642,
    trendStack: "1H_BEAR+15M_BEAR",
    setupArchetype: "TREND_VALUE_PULLBACK",
    enableGuards: true,
    magnetPrice: 2661, // same magnet zone within 0.5*5 = 2.5
    sameZonePostLossCooldownMinutes: 60,
  });
  assert.equal(sameZone50m.allowed, false);
  assert.equal(sameZone50m.reason, "PSYCH_POST_LOSS_COOLDOWN");

  const distinctZone50m = tracker.evaluateGate({
    nowMs: lossCloseMs + 50 * 60_000,
    instrument: "XAUUSD",
    direction: "SHORT",
    entryPrice: 2658,
    triggerBar: bar,
    m15Candles: m15Bars,
    ema20: 2654,
    atr15m: 5.0,
    adr10: 40,
    currentDayHigh: 2665,
    currentDayLow: 2642,
    trendStack: "1H_BEAR+15M_BEAR",
    setupArchetype: "TREND_VALUE_PULLBACK",
    enableGuards: true,
    magnetPrice: 2648, // distinct magnet > 2.5 away
    sameZonePostLossCooldownMinutes: 60,
  });
  assert.equal(distinctZone50m.allowed, true);
});

test("analyzeMergedCandlesStartToEnd: V4.1 with burstFilterEnabled + nyLateMode maintains strict prefix invariance & counterfactual tracking", () => {
  const startMs = Date.UTC(2026, 9, 1, 0, 0);
  const full1m = buildRichSynthetic1m(24, startMs);
  const evalStart = startMs + 14 * 86_400_000;
  const evalEnd = full1m[full1m.length - 1].time;
  const midCutoff = evalStart + Math.floor((evalEnd - evalStart) * 0.6);

  const overrides = {
    scalpModel: "V4_1_MULTI_PLAYBOOK_5M" as const,
    enabledPlaybooks: ["TREND_VALUE_PULLBACK" as const, "RANGE_SWEEP_REVERSION" as const],
    entryModel: "MARKET_NEXT_OPEN" as const,
    targetMode: "FIXED_1_25" as const,
    targetNetRR: 1.25,
    minBarCompleteness: 0.8,
    softOpposingMagnetHandling: true,
    hardBlockOpposingWallR: 0.25,
    requireRegimePlaybookMatch: true,
    trendLongMaxDrPos: 0.72,
    trendShortMinDrPos: 0.28,
    trendMinBodyRatio: 0.35,
    blockWrongSideRangeFade: true,
    nyLateMode: "A_PLUS_P1_SWEEP_ONLY" as const,
    burstFilterEnabled: true,
    maxVisiblePerHour: 2,
    burstWindowMinutes: 60,
    sameZoneAtrMult: 0.5,
    sameZonePostLossCooldownMinutes: 60,
    disableP1Wick: true,
    adrFomoLimitPct: 0.85,
    enablePsychologyGuards: true,
    fridayCutoffUtcHour: 17,
  };

  const resFull = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: full1m,
    analysisStartMs: evalStart,
    analysisEndMs: evalEnd,
    costModel: resolveCostModelForPreset("XAUUSD", "MODERATE_LIVE"),
    strategyOverrides: overrides,
  });

  const prefix1m = full1m.filter((b) => b.time <= midCutoff);
  const resPrefix = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: prefix1m,
    analysisStartMs: evalStart,
    analysisEndMs: midCutoff,
    costModel: resolveCostModelForPreset("XAUUSD", "MODERATE_LIVE"),
    strategyOverrides: overrides,
  });

  const fullBeforeMid = resFull.signals.filter((s) => s.triggerCandleTime <= midCutoff);
  assert.equal(
    resPrefix.signals.length,
    fullBeforeMid.length,
    "V4.1 + burst filter signals up to midCutoff must be strictly identical regardless of future bars"
  );

  for (let i = 0; i < resPrefix.signals.length; i++) {
    const a = resPrefix.signals[i];
    const b = fullBeforeMid[i];
    assert.equal(a.id, b.id);
    assert.equal(a.visibilityReason, b.visibilityReason);
    assert.equal(a.alertSuppressed, b.alertSuppressed);
    assert.equal(a.visibleOnChart, b.visibleOnChart);
  }

  // Every OVERLAP_INFO signal retains 1-to-1 invariant from v5-upgrade.test.ts
  const overlapPhysicsIds = new Set(
    resFull.signalPhysics
      .filter((p) => p.overlapSkipped || p.simStatus === "SKIPPED_WHILE_BUSY")
      .map((p) => p.dossierId)
  );
  for (const sig of resFull.signals) {
    if (sig.deskStatus === "OVERLAP_INFO") {
      assert.equal(overlapPhysicsIds.has(sig.id), true);
      assert.equal(sig.visibleOnChart, false);
      assert.equal(sig.alertSuppressed, true);
      assert.equal(sig.visibilityReason, "OVERLAP_INFO");
    } else {
      assert.equal(overlapPhysicsIds.has(sig.id), false);
    }
  }
});
