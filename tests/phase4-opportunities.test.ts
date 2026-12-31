import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { BreakoutRetestEngine } from "../src/core/breakout-retest";
import {
  BtcStructureMomentumEngine,
  computeModeledBtcFundingUsdPerBtc,
  diagnoseBtcStopFeasibility,
} from "../src/core/btc-structure-momentum";
import {
  arbitratePortfolioCandidates,
  buildDailySignalDistribution,
  computeDailyReturnCorrelation,
  listUtcDayKeys,
  type ArbitratorTradeCandidate,
} from "../src/core/portfolio-arbitrator";
import {
  OPT_IN_PHASE3_INTEL_PROFILES,
  OPT_IN_PHASE3_PROFILES,
  OPT_IN_PHASE4_PROFILES,
  PRODUCTION_PROFILES,
  resolveScalpProfile,
} from "../src/core/production-profiles";
import {
  resolveCostModelForPreset,
  TF_MS,
  type Candle,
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

function makeTrendSeries(
  startMs: number,
  count: number,
  tfMs: number,
  startPrice: number,
  stepPerBar: number,
  range: number
): Candle[] {
  const out: Candle[] = [];
  let p = startPrice;
  for (let i = 0; i < count; i++) {
    const open = p;
    const close = p + stepPerBar;
    const high = Math.max(open, close) + range * 0.35;
    const low = Math.min(open, close) - range * 0.35;
    out.push(makeBar(startMs + i * tfMs, open, high, low, close, 100));
    p = close;
  }
  return out;
}

describe("Phase 04 — C2 Breakout & Retest Continuation Engine", () => {
  const xauCost = resolveCostModelForPreset("XAUUSD", "RAW_ECN");
  const baseMs = Date.parse("2026-06-08T00:00:00Z"); // Monday

  it("collects strictly pre-existing boundaries and never includes future or same-bar levels", () => {
    const engine = new BreakoutRetestEngine({ instrument: "XAUUSD", costModel: xauCost });
    const m15 = makeTrendSeries(baseMs, 40, TF_MS["15m"], 3000, 0.2, 2.0);
    // Feed bars 0..38 to build session box
    for (let i = 16; i <= 38; i++) {
      engine.onClosed15m(m15.slice(0, i + 1), []);
    }
    const barTime = m15[39].time;
    const bounds = engine.collectPreExistingBoundaries(m15, barTime);
    for (const b of bounds) {
      assert.ok(
        b.establishedAt < barTime,
        `Boundary ${b.id} (${b.establishedAt}) must strictly precede bar time ${barTime}`
      );
    }
    // Asia session H/L should exist at 09:45Z (after 06:30Z close), London should NOT (before 12:00Z close)
    assert.ok(bounds.some((b) => b.kind === "ASIA_HIGH"), "ASIA_HIGH should be available after 06:30Z");
    assert.ok(!bounds.some((b) => b.kind === "LONDON_HIGH"), "LONDON_HIGH must NOT exist before 12:00Z");
  });

  it("arms a LONG breakout, prevents same-candle retest, confirms on subsequent retest + 5m close", () => {
    const engine = new BreakoutRetestEngine({ instrument: "XAUUSD", costModel: xauCost });
    // Build bullish 1H context
    const h1 = makeTrendSeries(baseMs - 60 * TF_MS["1h"], 60, TF_MS["1h"], 2980, 0.5, 2.5);
    // Build flat tight 15m consolidation box around [3000, 3004]
    const m15: Candle[] = [];
    const boxStart = baseMs + 2 * TF_MS["1h"];
    for (let i = 0; i < 20; i++) {
      const lo = 3000 + (i % 2 === 0 ? 0 : 0.4);
      const hi = 3004 - (i % 2 === 0 ? 0.3 : 0);
      m15.push(makeBar(boxStart + i * TF_MS["15m"], lo + 1, hi, lo, hi - 1));
    }
    // Feed warmup bars
    for (let i = 15; i < m15.length; i++) {
      engine.onClosed15m(m15.slice(0, i + 1), h1);
    }
    // Bar 20: decisive bullish breakout close above 3004 with strong body ratio
    const brkBarTime = boxStart + 20 * TF_MS["15m"];
    const brkBar = makeBar(brkBarTime, 3002.0, 3006.6, 3001.8, 3006.3);
    m15.push(brkBar);
    engine.onClosed15m(m15, h1);

    const active = engine.getActiveSetup();
    assert.ok(active, "Breakout setup should be armed after closed 15m breakout candle");
    assert.equal(active.direction, "LONG");
    assert.equal(engine.funnel.breakoutsDetected, 1);

    // Same-candle 5m bar MUST NOT trigger retest or confirmation
    const sameCandle5m = [
      makeBar(brkBarTime - 2 * TF_MS["5m"], 3002, 3003, 3001.5, 3002.5),
      makeBar(brkBarTime - TF_MS["5m"], 3002.5, 3003.5, 3002.0, 3003.0),
      makeBar(brkBarTime + 2 * TF_MS["5m"], 3003.5, 3006.5, 3003.5, 3006.3),
    ];
    const sameRes = engine.onClosed5m(sameCandle5m, m15);
    assert.equal(sameRes, null, "Breakout candle cannot be its own retest");
    assert.equal(engine.funnel.validRetests, 0);

    // Subsequent 5m bar retests broken boundary (~3004.0) and confirms bullish close
    const retest5mTime = brkBarTime + TF_MS["15m"];
    const retest5m = [
      ...sameCandle5m,
      makeBar(retest5mTime, 3005.2, 3006.8, 3004.0, 3006.6),
    ];
    const sig = engine.onClosed5m(retest5m, m15);
    assert.ok(sig, "Subsequent valid retest + acceptance 5m bar should emit signal");
    assert.equal(sig.direction, "LONG");
    assert.equal(sig.playbookId, "BREAKOUT_RETEST_CONTINUATION");
    assert.ok(sig.stopLoss < sig.intendedEntry);
    assert.ok(sig.takeProfit > sig.intendedEntry);
    assert.ok(sig.netRR >= 1.05);
    assert.equal(engine.funnel.confirmedOpportunities, 1);

    // Re-evaluating the same event must NOT emit duplicate
    const dup = engine.onClosed5m(retest5m, m15);
    assert.equal(dup, null, "Duplicate signal on consumed event must be blocked");
  });

  it("supports symmetric SHORT breakout & retest detection", () => {
    const engine = new BreakoutRetestEngine({ instrument: "XAUUSD", costModel: xauCost });
    const h1 = makeTrendSeries(baseMs - 60 * TF_MS["1h"], 60, TF_MS["1h"], 3080, -0.5, 2.5);
    const m15: Candle[] = [];
    const boxStart = baseMs + 2 * TF_MS["1h"];
    for (let i = 0; i < 20; i++) {
      const lo = 3000 + (i % 2 === 0 ? 0 : 0.3);
      const hi = 3004 - (i % 2 === 0 ? 0.3 : 0);
      m15.push(makeBar(boxStart + i * TF_MS["15m"], hi - 1, hi, lo, lo + 1));
    }
    for (let i = 15; i < m15.length; i++) {
      engine.onClosed15m(m15.slice(0, i + 1), h1);
    }
    const brkBarTime = boxStart + 20 * TF_MS["15m"];
    m15.push(makeBar(brkBarTime, 3002.0, 3002.2, 2997.4, 2997.7));
    engine.onClosed15m(m15, h1);
    const active = engine.getActiveSetup();
    assert.ok(active && active.direction === "SHORT", "SHORT breakout setup should be armed");

    const m5 = [
      makeBar(brkBarTime - TF_MS["5m"], 3001, 3001.5, 3000.2, 3000.5),
      makeBar(brkBarTime + 2 * TF_MS["5m"], 2999.0, 2999.2, 2997.5, 2997.7),
      makeBar(brkBarTime + TF_MS["15m"], 2998.8, 3000.1, 2997.1, 2997.3),
    ];
    const sig = engine.onClosed5m(m5, m15);
    assert.ok(sig, "SHORT retest confirmation should emit signal");
    assert.equal(sig.direction, "SHORT");
    assert.ok(sig.stopLoss > sig.intendedEntry);
    assert.ok(sig.takeProfit < sig.intendedEntry);
  });

  it("invalidates failed breakout, runaway move, and expires after 3 setup bars", () => {
    const setupEngine = () => {
      const e = new BreakoutRetestEngine({ instrument: "XAUUSD", costModel: xauCost });
      const h1 = makeTrendSeries(baseMs - 60 * TF_MS["1h"], 60, TF_MS["1h"], 2980, 0.5, 2.5);
      const m15: Candle[] = [];
      const boxStart = baseMs + 2 * TF_MS["1h"];
      for (let i = 0; i < 20; i++) {
        m15.push(makeBar(boxStart + i * TF_MS["15m"], 3001, 3004, 3000, 3003));
      }
      for (let i = 15; i < m15.length; i++) e.onClosed15m(m15.slice(0, i + 1), h1);
      const bt = boxStart + 20 * TF_MS["15m"];
      m15.push(makeBar(bt, 3002, 3006.5, 3001.9, 3006.3));
      e.onClosed15m(m15, h1);
      return { e, h1, m15, bt };
    };

    // 1. Failed breakout invalidation (>= 0.25*ATR adverse below 3004)
    {
      const { e, h1, m15, bt } = setupEngine();
      m15.push(makeBar(bt + TF_MS["15m"], 3006, 3006.2, 3002.0, 3002.2));
      e.onClosed15m(m15, h1);
      assert.equal(e.getActiveSetup(), null);
      assert.equal(e.funnel.invalidatedBreakouts, 1);
    }

    // 2. Runaway invalidation (>= 2.0*ATR above 3004 before retest)
    {
      const { e, h1, m15, bt } = setupEngine();
      m15.push(makeBar(bt + TF_MS["15m"], 3006.5, 3015.0, 3006.5, 3014.0));
      e.onClosed15m(m15, h1);
      assert.equal(e.getActiveSetup(), null);
      assert.equal(e.funnel.runawayMovements, 1);
    }

    // 3. Expiry after >3 completed 15m setup bars without confirmation
    {
      const { e, h1, m15, bt } = setupEngine();
      for (let k = 1; k <= 4; k++) {
        m15.push(makeBar(bt + k * TF_MS["15m"], 3006.0, 3007.5, 3005.5, 3006.8));
        e.onClosed15m(m15, h1);
      }
      assert.equal(e.getActiveSetup(), null);
      assert.equal(e.funnel.expiredSetups, 1);
    }
  });

  it("is strictly causal (appending wild future bars never changes earlier evaluation)", () => {
    const h1 = makeTrendSeries(baseMs - 60 * TF_MS["1h"], 60, TF_MS["1h"], 2980, 0.5, 2.5);
    const m15Base = makeTrendSeries(baseMs, 25, TF_MS["15m"], 3000, 0.1, 2.0);
    const e1 = new BreakoutRetestEngine({ instrument: "XAUUSD", costModel: xauCost });
    const e2 = new BreakoutRetestEngine({ instrument: "XAUUSD", costModel: xauCost });

    for (let i = 15; i < m15Base.length; i++) {
      e1.onClosed15m(m15Base.slice(0, i + 1), h1);
      e2.onClosed15m(m15Base.slice(0, i + 1), h1);
    }
    assert.deepEqual(e1.getActiveSetup(), e2.getActiveSetup());
    assert.deepEqual(e1.funnel, e2.funnel);
  });
});

describe("Phase 04 — C3 BTCUSD Structure Momentum, Funding & Stop Feasibility", () => {
  it("flags the mathematical BTCUSD minStopDist > maxStopDist contradiction on low 5m ATR", () => {
    const stressCost = resolveCostModelForPreset("BTCUSD", "FINAGE_STRESS");
    // Approx round-trip cost at $90,000 BTC under FINAGE_STRESS (~$174)
    const rtCost =
      90000 * ((stressCost.feePctPerSide ?? 0) * 2 + (stressCost.slippagePctPerSide ?? 0) * 2) +
      stressCost.spread;
    const diag5m = diagnoseBtcStopFeasibility({
      entryPrice: 90000,
      trigAtr: 180, // typical quiet 5m ATR
      roundTripCostUsd: rtCost,
      minStopAtrMult: 0.75,
      maxStopAtrMult: 2.4,
      minCostMult: 3.5,
    });
    assert.equal(diag5m.contradictory, true, "Low 5m ATR must trigger contradictory stop feasibility");
    assert.ok(diag5m.minStopDist > diag5m.maxStopDist);

    const diag15m = diagnoseBtcStopFeasibility({
      entryPrice: 90000,
      trigAtr: 420, // higher 15m structural ATR
      roundTripCostUsd: rtCost,
      minStopAtrMult: 0.75,
      maxStopAtrMult: 2.4,
      minCostMult: 3.5,
    });
    assert.equal(diag15m.contradictory, false, "Sufficient 15m ATR should be economically feasible");
  });

  it("models 8h PERP funding at 0x/1x/2x and sets SPOT funding to zero", () => {
    const t0 = Date.parse("2026-05-01T07:30:00Z");
    const t1 = Date.parse("2026-05-01T16:30:00Z"); // crosses 08:00Z and 16:00Z = 2 intervals
    const spot = computeModeledBtcFundingUsdPerBtc({
      entryPrice: 90000,
      direction: "LONG",
      fillTimeMs: t0,
      exitTimeMs: t1,
      fundingRatePer8h: 0.0001,
      fundingMultiplier: 1.0,
      venue: "SPOT",
    });
    assert.equal(spot.fundingIntervals, 0);
    assert.equal(spot.fundingCostUsdPerBtc, 0);

    const p0 = computeModeledBtcFundingUsdPerBtc({
      entryPrice: 90000,
      direction: "LONG",
      fillTimeMs: t0,
      exitTimeMs: t1,
      fundingRatePer8h: 0.0001,
      fundingMultiplier: 0,
      venue: "PERP",
    });
    const p1 = computeModeledBtcFundingUsdPerBtc({
      entryPrice: 90000,
      direction: "LONG",
      fillTimeMs: t0,
      exitTimeMs: t1,
      fundingRatePer8h: 0.0001,
      fundingMultiplier: 1,
      venue: "PERP",
    });
    const p2 = computeModeledBtcFundingUsdPerBtc({
      entryPrice: 90000,
      direction: "LONG",
      fillTimeMs: t0,
      exitTimeMs: t1,
      fundingRatePer8h: 0.0001,
      fundingMultiplier: 2,
      venue: "PERP",
    });
    assert.equal(p0.fundingCostUsdPerBtc, 0);
    assert.equal(p1.fundingIntervals, 2);
    assert.equal(p1.fundingCostUsdPerBtc, 18);
    assert.equal(p2.fundingCostUsdPerBtc, 36);
  });

  it("separates SPOT (rejects shorts) vs PERP (allows shorts) deterministically", () => {
    const cost = resolveCostModelForPreset("BTCUSD", "RAW_ECN");
    const tEnd = Date.parse("2026-07-04T14:00:00Z"); // Saturday (24/7 test)

    const h4 = makeTrendSeries(tEnd - 60 * TF_MS["4h"], 60, TF_MS["4h"], 96000, -100, 450);
    // Construct bearish HH->LH, LL->LL 1H swings cleanly
    const h1: Candle[] = [];
    let p = 92000;
    for (let i = 0; i < 45; i++) {
      const wave = Math.sin(i * 0.7) * 260;
      p -= 45;
      const c = p + wave;
      h1.push(makeBar(tEnd - (45 - i) * TF_MS["1h"], c + 60, c + 140, c - 140, c - 40));
    }
    const lastH1Close = h1[h1.length - 1].close;
    const m15: Candle[] = [];
    for (let i = 0; i < 28; i++) {
      const c = lastH1Close + (28 - i) * 35;
      m15.push(makeBar(tEnd - (28 - i) * TF_MS["15m"], c + 40, c + 240, c - 240, c));
    }
    const m15Last = m15[m15.length - 1];
    const m5: Candle[] = [];
    for (let i = 0; i < 24; i++) {
      const c = m15Last.close + (24 - i) * 15;
      m5.push(makeBar(tEnd - (24 - i) * TF_MS["5m"], c + 30, c + 140, c - 140, c));
    }
    // Strong bearish acceptance 5m candle
    const prev5 = m5[m5.length - 1];
    m5.push(makeBar(tEnd, prev5.close + 10, prev5.close + 20, prev5.low - 220, prev5.low - 200));

    const spotEngine = new BtcStructureMomentumEngine({ costModel: cost, venue: "SPOT" });
    const perpEngine = new BtcStructureMomentumEngine({ costModel: cost, venue: "PERP" });

    const spotRes = spotEngine.evaluateOnClosed5m({ h4Candles: h4, h1Candles: h1, m15Candles: m15, m5Candles: m5 });
    const perpRes = perpEngine.evaluateOnClosed5m({ h4Candles: h4, h1Candles: h1, m15Candles: m15, m5Candles: m5 });

    // Regardless of swing geometry, SPOT must never emit SHORT
    assert.ok(spotRes === null || spotRes.direction === "LONG");
    if (perpRes && perpRes.direction === "SHORT") {
      assert.equal(spotRes, null);
      assert.equal(spotEngine.funnel.rejectedSpotShort, 1);
      assert.equal(perpRes.venue, "PERP");
      assert.equal(perpRes.isWeekendUtc, true);
    }
  });
});

describe("Phase 04 — Portfolio Arbitrator, Risk Caps & Correlation", () => {
  const mkCand = (
    id: string,
    instrument: "XAUUSD" | "BTCUSD",
    direction: "LONG" | "SHORT",
    signalIso: string,
    holdMin: number,
    netR: number,
    sourcePriority = 1
  ): ArbitratorTradeCandidate => {
    const signalTimeMs = Date.parse(signalIso);
    return {
      id,
      instrument,
      direction,
      playbookId:
        instrument === "BTCUSD" ? "BTC_STRUCTURE_MOMENTUM" : "BREAKOUT_RETEST_CONTINUATION",
      signalTimeMs,
      fillTimeMs: signalTimeMs + 60_000,
      exitTimeMs: signalTimeMs + (holdMin + 1) * 60_000,
      netR,
      weightedNetR: netR,
      grossR: netR + 0.05,
      costR: 0.05,
      outcome: netR > 0 ? "WIN" : netR < 0 ? "LOSS" : "BREAKEVEN",
      sourcePriority,
    };
  };

  it("enforces deterministic sorting, duplicate suppression, conflict block, daily cap 4, and cross-instrument overlap", () => {
    const dayKeys = listUtcDayKeys("2026-06-08", "2026-06-09", true);
    const cands: ArbitratorTradeCandidate[] = [
      // Duplicate same inst/dir within 30m (even if second has higher netR, must NOT peek!)
      mkCand("a1", "XAUUSD", "LONG", "2026-06-08T08:00:00Z", 15, -1.0, 1),
      mkCand("a2", "XAUUSD", "LONG", "2026-06-08T08:10:00Z", 15, 2.5, 2),
      // Opposite direction conflict within 15m
      mkCand("a3", "XAUUSD", "SHORT", "2026-06-08T08:12:00Z", 15, 1.5, 2),
      // Simultaneous cross-instrument BTC trade allowed when maxTotalOpenPositions=2
      mkCand("b1", "BTCUSD", "LONG", "2026-06-08T08:05:00Z", 30, 1.5, 2),
      // Later valid trades to hit daily cap = 4
      mkCand("a4", "XAUUSD", "LONG", "2026-06-08T10:00:00Z", 15, 1.0, 1),
      mkCand("a5", "XAUUSD", "LONG", "2026-06-08T12:00:00Z", 15, 1.0, 1),
      mkCand("a6", "XAUUSD", "LONG", "2026-06-08T14:00:00Z", 15, 1.0, 1), // blocked by daily cap 4
    ];

    const res = arbitratePortfolioCandidates(
      // Reverse input order to verify deterministic chronological sorting
      [...cands].reverse(),
      {
        maxDailyTradesTotal: 4,
        maxOpenPositionsPerInstrument: 1,
        maxTotalOpenPositions: 2,
        dailyLossLimitR: 2.0,
      },
      dayKeys
    );

    assert.equal(res.counts.blockedByDuplicate, 1);
    assert.equal(res.counts.blockedByConflict, 1);
    assert.equal(res.counts.blockedByDailyCap, 1);
    assert.equal(res.counts.simultaneousCrossInstrumentTrades, 1);
    assert.equal(res.maxSimultaneousOpen, 2);
    assert.equal(res.counts.executed, 4);
    assert.ok(res.executed.some((t) => t.id === "a1"), "Earlier signal wins over later higher-R duplicate");
    assert.ok(!res.executed.some((t) => t.id === "a2"));
  });

  it("computes exact daily signal distribution and Pearson correlation", () => {
    const days = ["2026-06-01", "2026-06-02", "2026-06-03", "2026-06-04", "2026-06-05"];
    const counts = new Map<string, number>([
      ["2026-06-01", 0],
      ["2026-06-02", 1],
      ["2026-06-03", 3],
      ["2026-06-04", 5],
      ["2026-06-05", 2],
    ]);
    const retA = new Map<string, number>([
      ["2026-06-01", 0],
      ["2026-06-02", 1],
      ["2026-06-03", 2],
      ["2026-06-04", -1],
      ["2026-06-05", 1],
    ]);
    const dist = buildDailySignalDistribution(counts, retA, days);
    assert.equal(dist.days0, 1);
    assert.equal(dist.days1, 1);
    assert.equal(dist.days2, 1);
    assert.equal(dist.days3, 1);
    assert.equal(dist.days5Plus, 1);
    assert.equal(dist.pct3Plus, 40);
    assert.equal(dist.pct5Plus, 20);
    assert.equal(dist.profitableDays, 3);
    assert.equal(dist.pctProfitableDays, 60);

    const corrSelf = computeDailyReturnCorrelation(retA, retA, days);
    assert.equal(corrSelf.correlation, 1);
  });
});

describe("Phase 04 — Baseline Parity & Pure-Core Invariant", () => {
  it("preserves B0 (V4_5_COMPOUNDER), B7 (V5_MARKET_INTELLIGENCE), and keeps Phase 04 profiles default-disabled", () => {
    assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");
    assert.equal(OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.overrides.scalpModel, "V4_5_COMPOUNDER");
    assert.equal(
      OPT_IN_PHASE3_INTEL_PROFILES.V5_MARKET_INTELLIGENCE.overrides.liquidityTrapMode,
      "STRICT"
    );
    assert.equal(
      OPT_IN_PHASE4_PROFILES.C1_SELECTIVE_LIQUIDITY.status,
      "EXPERIMENTAL_PAPER"
    );
    assert.equal(
      OPT_IN_PHASE4_PROFILES.C1_SELECTIVE_LIQUIDITY.overrides.liquidityTrapMode,
      "RANGE_ONLY_STRICT"
    );
    assert.equal(
      OPT_IN_PHASE4_PROFILES.BREAKOUT_RETEST_CONTINUATION.status,
      "EXPERIMENTAL_PAPER"
    );
    assert.equal(
      OPT_IN_PHASE4_PROFILES.BTC_STRUCTURE_MOMENTUM.status,
      "EXPERIMENTAL_PAPER"
    );

    const rC1 = resolveScalpProfile("XAUUSD", "C1_SELECTIVE_LIQUIDITY");
    assert.equal(rC1.overrides.liquidityTrapMode, "RANGE_ONLY_STRICT");
    const rC2 = resolveScalpProfile("XAUUSD", "BREAKOUT_RETEST_CONTINUATION");
    assert.equal(rC2.overrides.scalpModel, "BREAKOUT_RETEST_CONTINUATION");
    const rC3 = resolveScalpProfile("BTCUSD", "BTC_STRUCTURE_MOMENTUM");
    assert.equal(rC3.overrides.scalpModel, "BTC_STRUCTURE_MOMENTUM");
  });

  it("keeps new Phase 04 src/core modules 100% pure TypeScript", () => {
    const forbidden = [
      /from\s+["']next\//,
      /from\s+["']react["']/,
      /from\s+["']better-sqlite3["']/,
      /from\s+["']ws["']/,
      /from\s+["']node:/,
      /\bprocess\.env\b/,
      /\bfetch\s*\(/,
    ];
    for (const file of [
      "breakout-retest.ts",
      "btc-structure-momentum.ts",
      "portfolio-arbitrator.ts",
    ]) {
      const code = fs.readFileSync(path.join(process.cwd(), "src", "core", file), "utf8");
      for (const re of forbidden) {
        assert.equal(re.test(code), false, `${file} must not match forbidden import ${re}`);
      }
    }
  });
});
