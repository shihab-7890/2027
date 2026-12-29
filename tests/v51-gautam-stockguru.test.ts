import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { OPT_IN_V44_PROFILES, resolveActiveProfile } from "../src/core/production-profiles";
import { runGautamSweepBacktest } from "../src/core/strategies/gautam-sweep";
import { runGautamTurningPointBacktest } from "../src/core/strategies/gautam-turning-point";
import { runStockGuruBacktest } from "../src/core/strategies/research/stockguru-bb-rsi";
import {
  combineTradeStreams,
  isInGautamSessionUtc,
  isUsMacro0830EtWindow,
  ONE_MIN_MS,
  simulateResearchTrade,
  type CombinableTrade,
} from "../src/core/strategies/sim-utils";
import { resolveCostModelForPreset, type Candle } from "../src/core/types";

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

test("1a. Gautam session window: 12:30–21:30 IST === 07:00–16:00 UTC + US 08:30 ET DST guard", () => {
  assert.equal(isInGautamSessionUtc(Date.UTC(2026, 0, 15, 6, 59)), false);
  assert.equal(isInGautamSessionUtc(Date.UTC(2026, 0, 15, 7, 0)), true);
  assert.equal(isInGautamSessionUtc(Date.UTC(2026, 0, 15, 15, 59)), true);
  assert.equal(isInGautamSessionUtc(Date.UTC(2026, 0, 15, 16, 0)), false);

  // EST (January): 08:30 ET === 13:30 UTC
  assert.equal(isUsMacro0830EtWindow(Date.UTC(2026, 0, 15, 13, 30)), true);
  assert.equal(isUsMacro0830EtWindow(Date.UTC(2026, 0, 15, 12, 30)), false);
  // EDT (June): 08:30 ET === 12:30 UTC
  assert.equal(isUsMacro0830EtWindow(Date.UTC(2026, 5, 15, 12, 30)), true);
  assert.equal(isUsMacro0830EtWindow(Date.UTC(2026, 5, 15, 13, 30)), false);
});

test("1b. Causal STOP_BREAK fill uses max(open, trigger) & SPLIT_50_25_25_TRAIL moves SL to BE strictly next bar after TP1", () => {
  const start = Date.UTC(2026, 1, 10, 8, 0);
  const costs = resolveCostModelForPreset("XAUUSD", "RAW_ECN"); // ~$0.25/oz RT
  const bars: Candle[] = [
    // Fill bar gaps ABOVE triggerPrice (4000 -> opens at 4001.50), must fill at max(open, trigger) = 4001.50
    { time: start, open: 4001.5, high: 4002.0, low: 4001.0, close: 4001.8, volume: 10 },
    // Bar 1 hits TP1 (+1.25R) AND immediately drops low below entry -> MUST NOT trigger BE on same bar (BE activates next bar!)
    { time: start + ONE_MIN_MS, open: 4001.8, high: 4020.0, low: 3999.0, close: 4010.0, volume: 10 },
    // Bar 2: BE is now active above entry -> drops to entry+offset, closes remaining 0.50 as TP1_BE
    { time: start + 2 * ONE_MIN_MS, open: 4005.0, high: 4006.0, low: 4000.0, close: 4001.0, volume: 10 },
  ];

  const t = simulateResearchTrade({
    moduleId: "TEST_SPLIT",
    instrument: "XAUUSD",
    bars1m: bars,
    fillStartIdx: 0,
    maxFillTimeMs: start + 5 * ONE_MIN_MS,
    direction: "LONG",
    levelKind: "PDL",
    levelPrice: 3998,
    signalTime: start - ONE_MIN_MS,
    entryMode: "STOP_BREAK",
    triggerPrice: 4000.0,
    stopLoss: 3992.0,
    costs,
    exitMode: "SPLIT_50_25_25_TRAIL",
  });

  assert.ok(t, "expected trade to fill and close");
  // Raw fill must be >= 4001.5 (gap-open above 4000 trigger), plus embedded entry cost
  assert.ok(t.entryPrice >= 4001.5, `expected entry >= 4001.5, got ${t.entryPrice}`);
  assert.equal(t.exitReason, "TP1_BE");
  assert.equal(t.exitTime, start + 2 * ONE_MIN_MS, "BE stop must activate strictly on bar 2 (after TP1 bar 1)");
  assert.ok(t.netR > 0.55 && t.netR < 0.75, `expected ~0.65R from 50% TP1 + 50% BE, got ${t.netR}`);
});

test("1c. Gautam PDH/PDL excludes weekend bars when computing Monday PDH/PDL", () => {
  // Friday Jan 9 2026: high 4010, low 3990; Saturday outlier bar (market closed) MUST be ignored!
  const friStart = Date.UTC(2026, 0, 9, 7, 0);
  const satTime = Date.UTC(2026, 0, 10, 12, 0);
  const monStart = Date.UTC(2026, 0, 12, 7, 0);
  const bars: Candle[] = [
    ...makeFlat1mSeries(friStart, 60, 4000),
    { time: friStart + 30 * ONE_MIN_MS, open: 4000, high: 4010, low: 3990, close: 4002, volume: 10 },
    // Corrupted Saturday outlier spike — must NOT become Monday PDH/PDL
    { time: satTime, open: 4200, high: 4500, low: 3500, close: 4200, volume: 10 },
    ...makeFlat1mSeries(monStart, 300, 3995),
  ];
  // On Monday 09:00Z create a clean 5m sweep below Friday PDL=3990 (not Saturday 3500!) and strong green reclaim
  const swTime = Date.UTC(2026, 0, 12, 9, 0);
  const barsWithSweep = bars.filter((b) => b.time < swTime || b.time >= swTime + 15 * ONE_MIN_MS);
  // 5m bar 09:00..09:04 sweeps 3988.0 (< 3990), closes 3993.0 (strong green reclaim)
  barsWithSweep.push(
    { time: swTime, open: 3990.5, high: 3991.0, low: 3988.0, close: 3991.0, volume: 10 },
    { time: swTime + ONE_MIN_MS, open: 3991.0, high: 3992.0, low: 3990.5, close: 3991.8, volume: 10 },
    { time: swTime + 2 * ONE_MIN_MS, open: 3991.8, high: 3992.5, low: 3991.5, close: 3992.2, volume: 10 },
    { time: swTime + 3 * ONE_MIN_MS, open: 3992.2, high: 3993.0, low: 3992.0, close: 3992.8, volume: 10 },
    { time: swTime + 4 * ONE_MIN_MS, open: 3992.8, high: 3993.5, low: 3992.5, close: 3993.2, volume: 10 },
    // Trigger break above 3993.5 next bar 09:05
    { time: swTime + 5 * ONE_MIN_MS, open: 3993.6, high: 3994.5, low: 3993.4, close: 3994.2, volume: 10 },
    { time: swTime + 6 * ONE_MIN_MS, open: 3994.2, high: 4005.0, low: 3994.0, close: 4004.5, volume: 10 },
    ...makeFlat1mSeries(swTime + 7 * ONE_MIN_MS, 8, 4004.5)
  );
  barsWithSweep.sort((a, b) => a.time - b.time);

  // Also ensure Friday has enough 5m bars for ATR14 warmup
  const trades = runGautamSweepBacktest(barsWithSweep, {
    id: "TEST_MON_PDL",
    instrument: "XAUUSD",
    tf: "5m",
    levelSet: "PDH_PDL_ONLY",
    exitMode: "FIXED_1_25",
    costs: resolveCostModelForPreset("XAUUSD", "RAW_ECN"),
    evalStartMs: Date.UTC(2026, 0, 12, 0, 0),
    evalEndMs: Date.UTC(2026, 0, 12, 23, 59),
  });
  assert.ok(trades.length >= 1, "expected Monday sweep against Friday PDL (3990), ignoring Saturday outlier");
  assert.equal(trades[0].levelKind, "PDL");
  assert.equal(trades[0].levelPrice, 3990, "PDL must match Friday's 3990 low, never Saturday's 3500");
});

test("2. Gautam Turning Point 15m strictly uses prior completed week (zero lookahead)", () => {
  // Week 1 (Jan 5-9 2026): low 4000, high 4020
  const wk1 = Date.UTC(2026, 0, 5, 7, 0);
  const wk2 = Date.UTC(2026, 0, 12, 7, 0);
  const bars: Candle[] = [
    ...makeFlat1mSeries(wk1, 480, 4010),
    { time: wk1 + 60 * ONE_MIN_MS, open: 4010, high: 4020, low: 4000, close: 4010, volume: 10 },
    // Week 2 flat warmup + huge 15m bullish bar tapping wk1 low 4000 and closing above EMA9
    ...makeFlat1mSeries(wk2, 180, 4004),
  ];
  const bigStart = Date.UTC(2026, 0, 12, 10, 0);
  const cleaned = bars.filter((b) => b.time < bigStart || b.time >= bigStart + 30 * ONE_MIN_MS);
  cleaned.push(
    // 15m bar 10:00..10:14: opens 4002, wicks 3999 (wk1 low 4000), closes 4012 (range 13 >> 1.3*ATR, body 10/13 = 0.77 > 0.55)
    { time: bigStart, open: 4002, high: 4003, low: 3999, close: 4002, volume: 10 },
    ...makeFlat1mSeries(bigStart + ONE_MIN_MS, 13, 4006),
    { time: bigStart + 14 * ONE_MIN_MS, open: 4006, high: 4012, low: 4006, close: 4012, volume: 10 },
    // Next bar triggers break above 4012
    { time: bigStart + 15 * ONE_MIN_MS, open: 4012.5, high: 4014, low: 4012, close: 4013, volume: 10 },
    { time: bigStart + 16 * ONE_MIN_MS, open: 4013, high: 4045, low: 4012.8, close: 4044, volume: 10 }
  );
  cleaned.sort((a, b) => a.time - b.time);

  // Confirm no trade can fire during Week 1 (no prior completed week!)
  const wk1Trades = runGautamTurningPointBacktest(cleaned, {
    id: "TP_WK1",
    instrument: "XAUUSD",
    zonePct: 0.01,
    exitMode: "FIXED_2_00",
    costs: resolveCostModelForPreset("XAUUSD", "FINAGE_STRESS"),
    evalStartMs: Date.UTC(2026, 0, 5, 0, 0),
    evalEndMs: Date.UTC(2026, 0, 10, 0, 0),
  });
  assert.equal(wk1Trades.length, 0, "Week 1 must produce 0 trades (no prior completed week)");

  const wk2Trades = runGautamTurningPointBacktest(cleaned, {
    id: "TP_WK2",
    instrument: "XAUUSD",
    zonePct: 0.01,
    exitMode: "FIXED_2_00",
    costs: resolveCostModelForPreset("XAUUSD", "FINAGE_STRESS"),
    evalStartMs: Date.UTC(2026, 0, 12, 0, 0),
    evalEndMs: Date.UTC(2026, 0, 12, 23, 59),
  });
  assert.ok(wk2Trades.length >= 1, "Week 2 should trigger turning point off Week 1 low");
  assert.equal(wk2Trades[0].levelPrice, 4000, "Must reference Week 1 completed low 4000");
});

test("3. StockGuru BB+RSI is strictly quarantined under research/ with zero leakage into core engines", () => {
  const coreFilesToCheck = [
    "src/core/v4-playbook-engine.ts",
    "src/core/v5-micro-engine.ts",
    "src/core/production-profiles.ts",
    "src/core/strategies/gautam-sweep.ts",
    "src/core/strategies/gautam-turning-point.ts",
  ];
  for (const rel of coreFilesToCheck) {
    const content = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
    assert.equal(
      /stockguru|bollinger/i.test(content),
      false,
      `Quarantine breach: ${rel} references StockGuru or Bollinger`
    );
  }
  const sgSrc = fs.readFileSync(
    path.join(process.cwd(), "src/core/strategies/research/stockguru-bb-rsi.ts"),
    "utf8"
  );
  assert.equal(/v4-playbook-engine|v5-micro-engine|production-profiles/i.test(sgSrc), false);

  // Quick smoke test on StockGuru causal execution returning array safely
  const bars = makeFlat1mSeries(Date.UTC(2026, 0, 12, 7, 0), 240, 4000);
  const res = runStockGuruBacktest(bars, {
    id: "SG_SMOKE",
    instrument: "XAUUSD",
    tf: "5m",
    mode: "BAND_BREAK_MOMENTUM",
    exitMode: "FIXED_1_25",
    h1TrendFilter: false,
    costs: resolveCostModelForPreset("XAUUSD", "FINAGE_STRESS"),
    evalStartMs: Date.UTC(2026, 0, 12, 7, 0),
    evalEndMs: Date.UTC(2026, 0, 12, 16, 0),
  });
  assert.equal(Array.isArray(res), true);
  assert.equal(res.length, 0, "Flat series must produce 0 BB breakout trades");
});

test("4. V5.1_COMBINED combiner enforces <= 1.25x risk cap, maxOpenPositions, and same-level dedup", () => {
  const t0 = Date.UTC(2026, 0, 12, 10, 0);
  const base: CombinableTrade[] = [
    {
      id: "B1",
      source: "C3b",
      direction: "LONG",
      levelKind: "PDL",
      levelPrice: 4000,
      signalTime: t0,
      fillTime: t0 + ONE_MIN_MS,
      exitTime: t0 + 40 * ONE_MIN_MS,
      stopUsd: 8,
      stopPct: 0.002,
      costR: 0.07,
      netR: 1.25,
      outcome: "WIN",
      crossedOutage: false,
      monthId: "2026-01",
      riskWeight: 1.0,
    },
  ];
  const cands: CombinableTrade[] = [
    // Duplicate same direction + same level within 30m/0.25 ATR -> MUST be blocked
    {
      ...base[0],
      id: "C_DUP",
      source: "GAUTAM",
      signalTime: t0 + 10 * ONE_MIN_MS,
      fillTime: t0 + 11 * ONE_MIN_MS,
      exitTime: t0 + 30 * ONE_MIN_MS,
      levelPrice: 4001.0, // within 0.25 * 8 = 2.0
      riskWeight: 0.25,
    },
    // Different level, overlapping time, 0.25R -> fits 1.0 + 0.25 <= 1.25x in 2-slot mode
    {
      ...base[0],
      id: "C_OK_OVERLAP",
      source: "GAUTAM",
      direction: "SHORT",
      levelPrice: 4020.0,
      signalTime: t0 + 5 * ONE_MIN_MS,
      fillTime: t0 + 6 * ONE_MIN_MS,
      exitTime: t0 + 50 * ONE_MIN_MS,
      riskWeight: 0.25,
    },
    // Different level, overlapping time, 0.50R -> exceeds 1.25x cap -> MUST be blocked!
    {
      ...base[0],
      id: "C_OVER_CAP",
      source: "TP",
      direction: "SHORT",
      levelPrice: 4040.0,
      signalTime: t0 + 8 * ONE_MIN_MS,
      fillTime: t0 + 9 * ONE_MIN_MS,
      exitTime: t0 + 30 * ONE_MIN_MS,
      riskWeight: 0.5,
    },
    // Non-overlapping brand-new trade after B1 exits
    {
      ...base[0],
      id: "C_BRAND_NEW",
      source: "GAUTAM",
      levelPrice: 4030.0,
      signalTime: t0 + 120 * ONE_MIN_MS,
      fillTime: t0 + 121 * ONE_MIN_MS,
      exitTime: t0 + 180 * ONE_MIN_MS,
      riskWeight: 0.25,
    },
  ];

  const r2 = combineTradeStreams(base, cands, { maxOpenPositions: 2, maxCombinedRiskMult: 1.25 });
  assert.equal(r2.blockedDuplicateCount, 1);
  assert.equal(r2.blockedMaxOpenCount, 1, "3rd concurrent trade should hit maxOpenPositions=2");
  assert.equal(r2.addedAccepted.length, 2);
  assert.equal(r2.brandNewAccepted.length, 1);
  assert.equal(r2.brandNewAccepted[0].id, "C_BRAND_NEW");
  assert.ok(r2.maxConcurrentObserved <= 2);
  assert.ok(r2.peakRiskObserved <= 1.25 + 1e-9);

  // Risk cap check with single overlapping 0.50R candidate (active=1, risk=1.0+0.5=1.5 > 1.25)
  const rCap = combineTradeStreams(base, [cands[2]], { maxOpenPositions: 2, maxCombinedRiskMult: 1.25 });
  assert.equal(rCap.blockedRiskCapCount, 1);
  assert.equal(rCap.addedAccepted.length, 0);

  // 1-slot check blocks overlapping non-dup trade
  const r1 = combineTradeStreams(base, [cands[1], cands[3]], { maxOpenPositions: 1, maxCombinedRiskMult: 1.25 });
  assert.equal(r1.blockedMaxOpenCount, 1);
  assert.equal(r1.brandNewAccepted.length, 1);
  assert.equal(r1.maxConcurrentObserved, 1);

  // Regression: candidate fills BEFORE base trade B1 but exits AFTER B1 opens -> MUST be blocked in 1-slot mode!
  const earlyCand: CombinableTrade = {
    ...base[0],
    id: "C_EARLY_OVERLAP",
    source: "GAUTAM",
    direction: "SHORT",
    levelPrice: 4050.0,
    signalTime: t0 - 20 * ONE_MIN_MS,
    fillTime: t0 - 15 * ONE_MIN_MS,
    exitTime: t0 + 10 * ONE_MIN_MS, // overlaps B1 [t0+1, t0+40]
    riskWeight: 0.25,
  };
  const rEarly = combineTradeStreams(base, [earlyCand], { maxOpenPositions: 1, maxCombinedRiskMult: 1.25 });
  assert.equal(rEarly.blockedMaxOpenCount, 1, "early-opening overlapping candidate must be blocked in 1-slot mode");
  assert.equal(rEarly.addedAccepted.length, 0);
  assert.equal(rEarly.maxConcurrentObserved, 1);
  assert.equal(rEarly.peakRiskObserved, 1.0);
});

test("5. Frozen V4_MULTI_PLAYBOOK_5M and C3b_GATES_DR88 parity untouched by V5.1", () => {
  const v4 = resolveActiveProfile("XAUUSD", "SCALP", "V4_MULTI_PLAYBOOK_5M").overrides;
  assert.equal(v4.scalpModel, "V4_MULTI_PLAYBOOK_5M");
  assert.deepEqual(v4.enabledPlaybooks, ["TREND_VALUE_PULLBACK", "RANGE_SWEEP_REVERSION"]);
  assert.equal(v4.entryModel, "MARKET_NEXT_OPEN");
  assert.equal(v4.targetNetRR, 1.25);
  assert.equal(v4.htfTideMode, undefined);
  assert.equal(v4.burstFilterEnabled, undefined);

  const c3b = OPT_IN_V44_PROFILES.C3B_GATES_DR88.overrides;
  assert.equal(c3b.scalpModel, "V4_MULTI_PLAYBOOK_5M");
  assert.equal(c3b.trendLongMaxDrPos, 0.88);
  assert.equal(c3b.htfTideMode, "OFF");
  assert.equal(c3b.burstFilterEnabled, false);
  assert.equal(c3b.maxMissing1mInLast60m, 15);
  assert.equal(c3b.dailyRolloverFlatUtcHour, 20);
  assert.equal(c3b.dailyRolloverFlatUtcMinute, 30);
});
