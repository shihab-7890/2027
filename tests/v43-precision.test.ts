import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateLbmaFixGuard } from "../src/core/lbma-guard";
import {
  CausalPortfolioRiskManager,
  getBaseRiskPctForTier,
} from "../src/core/portfolio-risk";
import { PRODUCTION_PROFILES } from "../src/core/production-profiles";
import {
  evaluateActiveBarPhysics,
  getLatestConfirmedSwingStop,
  resolveV4ExitConfig,
  type MutableActivePosState,
} from "../src/core/sim-helpers";
import type { Candle, TradeDossier } from "../src/core/types";

function makeBar(time: number, open: number, high: number, low: number, close: number): Candle {
  return { time, open, high, low, close, volume: 100 };
}

function makeDossier(overrides?: Partial<TradeDossier>): TradeDossier {
  return {
    id: "TEST_DOS_1",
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

describe("V4.3_PRECISION Suite", () => {
  it("1. LBMA fix guard handles GMT winter, BST summer, weekends, and 2026 UK bank holidays", () => {
    // Winter GMT AM fix (10:30 UTC) — inside 10m window
    assert.equal(
      evaluateLbmaFixGuard(Date.parse("2026-01-15T10:25:00Z"), "SKIP_AUCTION_10M").blocked,
      true
    );
    // Winter GMT AM fix — outside 10m window
    assert.equal(
      evaluateLbmaFixGuard(Date.parse("2026-01-15T10:45:00Z"), "SKIP_AUCTION_10M").blocked,
      false
    );
    // Summer BST PM fix (15:00 London = 14:00 UTC) — inside 20m window
    assert.equal(
      evaluateLbmaFixGuard(Date.parse("2026-07-15T13:55:00Z"), "SKIP_PM_FIX_20M").blocked,
      true
    );
    // Summer BST — 15:00 UTC is 16:00 London (NOT the PM fix!)
    assert.equal(
      evaluateLbmaFixGuard(Date.parse("2026-07-15T15:00:00Z"), "SKIP_PM_FIX_20M").blocked,
      false
    );
    // 2026 UK Spring Bank Holiday (2026-05-25) — no LBMA auction
    assert.equal(
      evaluateLbmaFixGuard(Date.parse("2026-05-25T14:00:00Z"), "SKIP_PM_FIX_20M").blocked,
      false
    );
    // OFF mode never blocks
    assert.equal(
      evaluateLbmaFixGuard(Date.parse("2026-01-15T10:30:00Z"), "OFF").blocked,
      false
    );
  });

  it("2. Exit config resolves BE_PROTECT_1_10R and SWING_HL_LH_TRAIL accurately", () => {
    const beCfg = resolveV4ExitConfig({ exitModel: "BE_PROTECT_1_10R" });
    assert.equal(beCfg.breakevenAtR, 1.1);
    assert.equal(beCfg.beProtectStopOffsetR, 0.05);

    const trailCfg = resolveV4ExitConfig({ exitModel: "SWING_HL_LH_TRAIL" });
    assert.equal(trailCfg.swingTrailMinMfeR, 0.85);
  });

  it("3. Causal confirmed swing stop finder strictly excludes unclosed right bars and ratchets without widening", () => {
    const t0 = Date.parse("2026-02-10T10:00:00Z");
    // Pivot low at index 2 (low = 2895) with left=2, right=2 confirmed by index 4
    const bars: Candle[] = [
      makeBar(t0 + 0 * 300_000, 2900, 2902, 2899, 2901),
      makeBar(t0 + 1 * 300_000, 2901, 2901, 2897, 2898),
      makeBar(t0 + 2 * 300_000, 2898, 2899, 2895, 2897), // pivot low
      makeBar(t0 + 3 * 300_000, 2897, 2903, 2896.5, 2902),
      makeBar(t0 + 4 * 300_000, 2902, 2912, 2901, 2911),
    ];
    const swingStop = getLatestConfirmedSwingStop({
      candles: bars,
      direction: "LONG",
      atr: 4.0,
      tickSize: 0.01,
    });
    assert.equal(swingStop, 2894.6); // 2895 - 0.1 * 4.0

    // Ratchet applies only after MFE >= 0.85R and never widens SL
    const pos: MutableActivePosState = {
      dossier: makeDossier({ stopLoss: 2890, takeProfit: 2925 }),
      fillTime: t0,
      entryPrice: 2900,
      stopLoss: 2890,
      takeProfit: 2925,
      remainingCostPerUnit: 0.5,
      plannedRiskPerUnit: 10.5,
      mfeR: 0,
      maeR: 0,
      barsHeld: 0,
      lastSeenBarTime: t0,
    };
    const r1 = evaluateActiveBarPhysics({
      instrument: "XAUUSD",
      pos,
      bar: makeBar(t0 + 60_000, 2901, 2911, 2900, 2910), // MFE = 11/10.5 = 1.05R >= 0.85R
      justFilledLimitOnThisBar: false,
      tickSize: 0.01,
      strategyOverrides: { exitModel: "SWING_HL_LH_TRAIL" },
      confirmedSwingStop: 2894.6,
    });
    assert.equal(r1.closed, false);
    assert.equal(pos.stopLoss, 2894.6);

    // Lower swing stop must NEVER widen SL back down
    evaluateActiveBarPhysics({
      instrument: "XAUUSD",
      pos,
      bar: makeBar(t0 + 120_000, 2910, 2912, 2909, 2911),
      justFilledLimitOnThisBar: false,
      tickSize: 0.01,
      strategyOverrides: { exitModel: "SWING_HL_LH_TRAIL" },
      confirmedSwingStop: 2891.0,
    });
    assert.equal(pos.stopLoss, 2894.6);
  });

  it("4. Risk sizing supports gradeARiskMult=0 and ADR_EXPANSION_A_PLUS half-risk tier", () => {
    assert.equal(getBaseRiskPctForTier("GRADE_A", "TIERED_1_00", 0.5), 0.5);
    assert.equal(getBaseRiskPctForTier("GRADE_A", "TIERED_1_00", 0.25), 0.25);
    assert.equal(getBaseRiskPctForTier("GRADE_A", "TIERED_1_00", 0), 0);
    assert.equal(getBaseRiskPctForTier("GRADE_A", "FLAT_0_25", 0), 0);
    assert.equal(getBaseRiskPctForTier("ADR_EXPANSION_A_PLUS", "TIERED_1_00", 0.5), 0.5);

    const mgr = new CausalPortfolioRiskManager({
      initialEquityUsd: 10_000,
      sizingMode: "TIERED_1_00",
      gradeARiskMult: 0,
    });
    assert.equal(mgr.getRiskUsd("GRADE_A").riskUsd, 0);
    assert.equal(mgr.getRiskUsd("ADR_EXPANSION_A_PLUS").riskUsd, 50);
    assert.equal(mgr.getRiskUsd("A_PLUS").riskUsd, 100);
  });

  it("5. Legacy V4_MULTI_PLAYBOOK_5M production profile remains completely untouched", () => {
    const prod = PRODUCTION_PROFILES["XAUUSD:SCALP"];
    assert.equal(prod.overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");
    assert.equal(prod.overrides.htfTideMode, undefined);
    assert.equal(prod.overrides.burstFilterEnabled, undefined);
    assert.equal(prod.overrides.lbmaFixGuard, undefined);
    assert.equal(prod.overrides.exitModel, undefined);
    assert.equal(prod.overrides.adrPolicy, undefined);
    assert.equal(prod.overrides.maxOpenPositions, undefined);
    assert.equal(prod.overrides.maxSweepsPerLevelPerSession, undefined);
    assert.equal(prod.overrides.usdImpulseVeto, undefined);
    assert.equal(prod.overrides.wideStopLimitRecovery, undefined);
  });

  it("6. SL-first conflict resolution preserved on BE_PROTECT_1_10R bar", () => {
    const t0 = Date.parse("2026-02-10T10:00:00Z");
    const pos: MutableActivePosState = {
      dossier: makeDossier({ stopLoss: 2890, takeProfit: 2925, exitModel: "BE_PROTECT_1_10R" }),
      fillTime: t0,
      entryPrice: 2900,
      stopLoss: 2890,
      takeProfit: 2925,
      remainingCostPerUnit: 0.5,
      plannedRiskPerUnit: 10.5,
      mfeR: 0,
      maeR: 0,
      barsHeld: 0,
      lastSeenBarTime: t0,
      beProtectStopOffsetR: 0.05,
    };
    // Both SL and TP touched on same 1m bar -> MUST resolve as SL first
    const res = evaluateActiveBarPhysics({
      instrument: "XAUUSD",
      pos,
      bar: makeBar(t0 + 60_000, 2900, 2926, 2889, 2915),
      justFilledLimitOnThisBar: false,
      tickSize: 0.01,
      breakevenAtR: 1.1,
      strategyOverrides: { exitModel: "BE_PROTECT_1_10R" },
    });
    assert.equal(res.closed, true);
    assert.equal(res.outcome, "LOSS");
    assert.equal(res.exitReason, "SL");
  });
});
