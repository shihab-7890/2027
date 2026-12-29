import assert from "node:assert/strict";
import test from "node:test";
import { MtdDrawdownLadder } from "../src/core/portfolio-risk";
import {
  OPT_IN_PHASE1_PROFILES,
  OPT_IN_PHASE2_PROFILES,
  PRODUCTION_PROFILES,
  resolveScalpProfile,
} from "../src/core/production-profiles";
import { evaluateRegimeGate } from "../src/core/regime-gate";
import {
  computeOvernightSwapCost,
  computePearsonCorrelation,
} from "../src/core/sim-helpers";
import { runGautamSweepBacktest } from "../src/core/strategies/gautam-sweep";
import { ONE_MIN_MS } from "../src/core/strategies/sim-utils";
import { evaluateDisplacementConfirmation } from "../src/core/sweep-trigger";
import {
  MODE_PROFILES,
  resolveCostModelForPreset,
  type Candle,
  type MagnetLevel,
  type PendingSweep,
} from "../src/core/types";

function makeFlat1mSeries(startMs: number, count: number, basePrice: number): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < count; i++) {
    out.push({
      time: startMs + i * ONE_MIN_MS,
      open: basePrice,
      high: basePrice + 0.5,
      low: basePrice - 0.5,
      close: basePrice,
      volume: 10,
    });
  }
  return out;
}

test("1. MtdDrawdownLadder enforces -3R/-5R/-7R soft steps, recovery > -2R, and new UTC month reset", () => {
  const ladder = new MtdDrawdownLadder();
  const apr1 = Date.UTC(2026, 3, 1, 10, 0);
  const apr5 = Date.UTC(2026, 3, 5, 10, 0);
  const apr10 = Date.UTC(2026, 3, 10, 10, 0);
  const may1 = Date.UTC(2026, 4, 1, 10, 0);

  assert.equal(ladder.getRiskMultiplier(apr1).mult, 1.0);
  ladder.recordClosedTrade(apr1 + 1000, -3.0);
  assert.equal(ladder.getRiskMultiplier(apr5).mult, 0.75);
  assert.equal(ladder.getRiskMultiplier(apr5).tier, "SOFT_075");

  ladder.recordClosedTrade(apr5 + 1000, -2.1); // -5.1R
  assert.equal(ladder.getRiskMultiplier(apr5 + 2000).mult, 0.5);
  assert.equal(ladder.getRiskMultiplier(apr5 + 2000).tier, "SOFT_050");

  ladder.recordClosedTrade(apr5 + 3000, -2.0); // -7.1R
  assert.equal(ladder.getRiskMultiplier(apr10).mult, 0.25);
  assert.equal(ladder.getRiskMultiplier(apr10).tier, "SOFT_025");

  // Recovery to -1.5R (> -2R) resets back to 1.0x
  ladder.recordClosedTrade(apr10 + 1000, 5.6);
  assert.equal(ladder.getRiskMultiplier(apr10 + 2000).mult, 1.0);

  // Trigger again (-1.5 - 2.0 = -3.5R -> 0.75x) and confirm new UTC month resets cleanly
  ladder.recordClosedTrade(apr10 + 3000, -2.0);
  assert.equal(ladder.getRiskMultiplier(apr10 + 4000).mult, 0.75);
  assert.equal(ladder.getRiskMultiplier(may1).mult, 1.0);
});

test("2. computeOvernightSwapCost handles DST-exact 17:00 ET rollover and 3x Wednesday triple-swap", () => {
  // Winter EST (Jan 2026): 17:00 EST === 22:00 UTC
  // Wed Jan 14 2026 20:00Z -> Thu Jan 15 2026 02:00Z crosses Wed 17:00 EST (3x swap!)
  const wedSwap = computeOvernightSwapCost({
    entryPrice: 4000,
    plannedRiskPerUnit: 10,
    fillTimeMs: Date.UTC(2026, 0, 14, 20, 0),
    exitTimeMs: Date.UTC(2026, 0, 15, 2, 0),
    swapPctPerDay: 0.00015,
  });
  assert.equal(wedSwap.rollovers, 1);
  assert.equal(wedSwap.wedRollovers, 1);
  assert.equal(wedSwap.totalDayUnits, 3);
  assert.equal(wedSwap.swapUsd, 1.8); // 4000 * 0.00015 * 3
  assert.equal(wedSwap.swapR, 0.18);

  // Summer EDT (Sep 2026): 17:00 EDT === 21:00 UTC
  // Tue Sep 15 2026 20:00Z -> 22:00Z crosses Tue 17:00 EDT (1x swap)
  const tueEdt = computeOvernightSwapCost({
    entryPrice: 4000,
    plannedRiskPerUnit: 10,
    fillTimeMs: Date.UTC(2026, 8, 15, 20, 0),
    exitTimeMs: Date.UTC(2026, 8, 15, 22, 0),
    swapPctPerDay: 0.00015,
  });
  assert.equal(tueEdt.rollovers, 1);
  assert.equal(tueEdt.wedRollovers, 0);
  assert.equal(tueEdt.totalDayUnits, 1);
  assert.equal(tueEdt.swapUsd, 0.6);

  // Weekend Sat/Sun rollovers ignored
  const weekend = computeOvernightSwapCost({
    entryPrice: 4000,
    plannedRiskPerUnit: 10,
    fillTimeMs: Date.UTC(2026, 0, 16, 23, 0), // Fri after 17:00 EST
    exitTimeMs: Date.UTC(2026, 0, 18, 23, 0), // Sun after 17:00 EST (Sun skip)
    swapPctPerDay: 0.00015,
  });
  assert.equal(weekend.rollovers, 0);
  assert.equal(weekend.swapUsd, 0);
});

test("3. computePearsonCorrelation returns exact correlation and null on degenerate series", () => {
  assert.equal(computePearsonCorrelation([1, 2, 3, 4], [2, 4, 6, 8]), 1);
  assert.equal(computePearsonCorrelation([1, 2, 3, 4], [8, 6, 4, 2]), -1);
  assert.equal(computePearsonCorrelation([5, 5, 5], [1, 2, 3]), null);
  assert.equal(computePearsonCorrelation([1], [2]), null);
});

test("4. Gautam sweep skips <6h Sunday reopen stub for XAUUSD Monday PDH/PDL", () => {
  // Friday Jan 9 2026: 4010 high / 3990 low (60 bars, full non-Sunday day)
  const friStart = Date.UTC(2026, 0, 9, 7, 0);
  // Sunday Jan 11 2026 22:00..23:59 UTC (2h reopen stub!): crazy range 4005..3999 (must NOT replace Friday PDH/PDL!)
  const sunStart = Date.UTC(2026, 0, 11, 22, 0);
  const monStart = Date.UTC(2026, 0, 12, 7, 0);
  const bars: Candle[] = [
    ...makeFlat1mSeries(friStart, 60, 4000),
    { time: friStart + 30 * ONE_MIN_MS, open: 4000, high: 4010, low: 3990, close: 4002, volume: 10 },
    ...makeFlat1mSeries(sunStart, 120, 4002),
    { time: sunStart + 30 * ONE_MIN_MS, open: 4002, high: 4005, low: 3999, close: 4002, volume: 10 },
    ...makeFlat1mSeries(monStart, 300, 3995),
  ];

  // Monday 09:00Z sweeps Friday PDL=3990 (not Sunday stub 3999!)
  const swTime = Date.UTC(2026, 0, 12, 9, 0);
  const cleaned = bars.filter((b) => b.time < swTime || b.time >= swTime + 15 * ONE_MIN_MS);
  cleaned.push(
    { time: swTime, open: 3990.5, high: 3991.0, low: 3988.0, close: 3991.0, volume: 10 },
    { time: swTime + ONE_MIN_MS, open: 3991.0, high: 3992.0, low: 3990.5, close: 3991.8, volume: 10 },
    { time: swTime + 2 * ONE_MIN_MS, open: 3991.8, high: 3992.5, low: 3991.5, close: 3992.2, volume: 10 },
    { time: swTime + 3 * ONE_MIN_MS, open: 3992.2, high: 3993.0, low: 3992.0, close: 3992.8, volume: 10 },
    { time: swTime + 4 * ONE_MIN_MS, open: 3992.8, high: 3993.5, low: 3992.5, close: 3993.2, volume: 10 },
    { time: swTime + 5 * ONE_MIN_MS, open: 3993.6, high: 3994.5, low: 3993.4, close: 3994.2, volume: 10 },
    { time: swTime + 6 * ONE_MIN_MS, open: 3994.2, high: 4005.0, low: 3994.0, close: 4004.5, volume: 10 },
    ...makeFlat1mSeries(swTime + 7 * ONE_MIN_MS, 8, 4004.5)
  );
  cleaned.sort((a, b) => a.time - b.time);

  const trades = runGautamSweepBacktest(cleaned, {
    id: "TEST_SUN_STUB",
    instrument: "XAUUSD",
    tf: "5m",
    levelSet: "PDH_PDL_ONLY",
    exitMode: "SCALED_50_25_25",
    maxBarsToTriggerCandle: 8,
    fixSundayStubPdhPdl: true,
    costs: resolveCostModelForPreset("XAUUSD", "RAW_ECN"),
    evalStartMs: Date.UTC(2026, 0, 12, 0, 0),
    evalEndMs: Date.UTC(2026, 0, 12, 23, 59),
  });

  assert.ok(trades.length >= 1, "expected Monday sweep off Friday PDL=3990");
  assert.equal(trades[0].levelKind, "PDL");
  assert.equal(trades[0].levelPrice, 3990, "must skip <6h Sunday stub low=3999 and use Friday PDL=3990");
});

test("5. Frozen defaults preserved & Phase 2 UI/SWING opt-in presets resolve cleanly", () => {
  assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");
  assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.hardOpposingWallDistNetR, undefined);
  assert.equal(PRODUCTION_PROFILES["XAUUSD:SWING"].overrides.scalpModel, "V4_MULTI_PLAYBOOK_15M");

  const aPlus = resolveScalpProfile("XAUUSD", "V4_5_PHASE1_A_PLUS_ONLY");
  assert.equal(aPlus.overrides.hardOpposingWallDistNetR, 0.25);
  assert.equal(aPlus.overrides.autoApprovePolicy, "AUTO_A_PLUS_ONLY");

  const v45 = resolveScalpProfile("XAUUSD", "V4_5_PHASE1_ACCURACY");
  assert.equal(v45.overrides.hardOpposingWallDistNetR, 0.25);

  const swingV5 = OPT_IN_PHASE2_PROFILES.SWING_V5_RECOVERED;
  assert.equal(swingV5.overrides.allowTwoBarShift, true);
  assert.equal(swingV5.overrides.tightShiftAnchor, true);
  assert.equal(swingV5.overrides.hardOpposingWallDistNetR, 0.25);
  assert.equal(swingV5.overrides.minNetRROverride, 2.0);
  assert.equal(swingV5.overrides.overnightSwapPctPerDay, 0.00015);
  assert.equal(OPT_IN_PHASE1_PROFILES.V4_5_PHASE1_A_PLUS_ONLY.promotionCriteriaPassed, true);
});

test("6. RegimeGate honors opt-in swingSessionWindowUtc (07:00–17:00Z) & sweep-trigger enforces hardOpposingWallDistNetR", () => {
  const baseMs = Date.UTC(2026, 0, 14, 0, 0);
  const h1Candles: Candle[] = [];
  for (let i = 0; i < 80; i++) {
    const p = 4000 + Math.sin(i / 4) * 5;
    h1Candles.push({ time: baseMs - (80 - i) * 3_600_000, open: p, high: p + 8, low: p - 8, close: p + 1, volume: 100 });
  }
  const at11Z = Date.UTC(2026, 0, 14, 11, 0); // Normally LONDON_MID (blocked by default killzone)
  const at18Z = Date.UTC(2026, 0, 14, 18, 0); // Outside 07:00–17:00Z

  const def11 = evaluateRegimeGate("XAUUSD", at11Z, h1Candles);
  assert.equal(def11.allowed, false, "default killzone blocks 11:00Z LONDON_MID");

  const sw11 = evaluateRegimeGate("XAUUSD", at11Z, h1Candles, {
    newsEvents: [],
    newsBufferMinutes: 30,
    minAtrRatio: 0.5,
    maxAtrRatio: 3.0,
    enforceSessions: true,
    swingSessionWindowUtc: { startHour: 7, endHour: 17 },
  });
  assert.equal(sw11.allowed, true, "swingSessionWindowUtc allows 11:00Z");

  const sw18 = evaluateRegimeGate("XAUUSD", at18Z, h1Candles, {
    newsEvents: [],
    newsBufferMinutes: 30,
    minAtrRatio: 0.5,
    maxAtrRatio: 3.0,
    enforceSessions: true,
    swingSessionWindowUtc: { startHour: 7, endHour: 17 },
  });
  assert.equal(sw18.allowed, false, "swingSessionWindowUtc blocks 18:00Z");

  // Hard opposing wall veto in sweep-trigger
  const trigCandles: Candle[] = [];
  const t0 = Date.UTC(2026, 0, 14, 8, 0);
  for (let i = 0; i < 20; i++) {
    trigCandles.push({ time: t0 + i * 15 * ONE_MIN_MS, open: 4000, high: 4006, low: 3994, close: 4000, volume: 100 });
  }
  // Last bar is a strong bullish displacement closing at 4005 (shiftLevel 4001)
  const lastTime = t0 + 20 * 15 * ONE_MIN_MS;
  trigCandles.push({ time: lastTime, open: 3996, high: 4005.5, low: 3995.5, close: 4005, volume: 200 });
  const pending: PendingSweep = {
    id: "P1",
    instrument: "XAUUSD",
    mode: "SWING",
    direction: "LONG",
    magnet: { id: "M_LOW", instrument: "XAUUSD", kind: "PDL", side: "LOW", price: 3995, createdAt: t0, mitigated: false },
    sweepExtreme: 3994,
    shiftLevel: 4001,
    armedAt: lastTime - 3_600_000,
    armedCloseTime: lastTime,
    expiresAfterTriggerBars: 4,
    triggerBarsElapsed: 0,
    lastEvaluatedTriggerTime: -1,
    setupAtr: 10,
  };
  const wallClose: MagnetLevel[] = [
    pending.magnet,
    { id: "M_WALL", instrument: "XAUUSD", kind: "ASIA_HIGH", side: "HIGH", price: 4007, createdAt: t0, mitigated: false },
    { id: "M_FAR", instrument: "XAUUSD", kind: "PDH", side: "HIGH", price: 4050, createdAt: t0, mitigated: false },
  ];
  const res = evaluateDisplacementConfirmation({
    pending,
    profile: MODE_PROFILES.SWING,
    triggerCandles: trigCandles,
    activeMagnets: wallClose,
    bias: "BULLISH_DRAW",
    regime: { allowed: true, reason: "ACTIVE_REGIME", session: "LONDON_OPEN", atr: 10, atrRatio: 1.0, inNewsBlackout: false },
    costs: resolveCostModelForPreset("XAUUSD", "FINAGE_STRESS"),
    strategyOverrides: { hardOpposingWallDistNetR: 0.25 },
  });
  assert.equal(res.status, "REJECTED_RR");
  assert.equal(res.terminalStatus, "REJECTED_BLOCKED_BY_OPPOSING_MAGNET");
});
