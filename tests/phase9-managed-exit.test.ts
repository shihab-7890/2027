import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  evaluateManagedExitEligibility,
  simulateManagedExit1m,
} from "../src/core/managed-exit";
import { XAU_COST_PRESETS, type Candle } from "../src/core/types";

const BASE_T = Date.UTC(2025, 2, 10, 10, 0, 0);
const NO_FLAT = () => null;
const MOD = XAU_COST_PRESETS.MODERATE_LIVE; // spread 0.23 + comm 0.07 + 2*0.05 = 0.40

function bar(i: number, open: number, high: number, low: number, close: number): Candle {
  return { time: BASE_T + i * 60_000, open, high, low, close, volume: 100, completeness: 1 };
}

describe("Phase 09 — C1_MANAGED_EXIT Eligibility & Cost Physics", () => {
  it("accepts only MAPPED opposing >= 1.50R net AND original TP in [1.00R, 1.50R] net", () => {
    // fill=2600, sl=2598 (stopDist=2.00, rtCost=0.40, riskDenom=2.40)
    // 1.25R net TP = 2600 + 1.25*2.40 + 0.40 = 2603.40
    // 1.50R net opp = 2600 + 1.50*2.40 + 0.40 = 2604.00
    const ok = evaluateManagedExitEligibility({
      direction: "LONG",
      entryPrice: 2600,
      initialStopLoss: 2598,
      originalTakeProfit: 2603.4,
      roundTripCost: 0.4,
      correctedOpposingTargetPrice: 2604.0,
      correctedOpposingSpaceStatus: "MAPPED",
    });
    assert.equal(ok.eligible, true);

    const lowSpace = evaluateManagedExitEligibility({
      direction: "LONG",
      entryPrice: 2600,
      initialStopLoss: 2598,
      originalTakeProfit: 2603.4,
      roundTripCost: 0.4,
      correctedOpposingTargetPrice: 2603.5,
      correctedOpposingSpaceStatus: "MAPPED",
    });
    assert.equal(lowSpace.eligible, false);
    assert.equal(lowSpace.reason, "OPPOSING_SPACE_BELOW_1_50R");

    const unmapped = evaluateManagedExitEligibility({
      direction: "LONG",
      entryPrice: 2600,
      initialStopLoss: 2598,
      originalTakeProfit: 2603.4,
      roundTripCost: 0.4,
      correctedOpposingTargetPrice: null,
      correctedOpposingSpaceStatus: "UNMAPPED",
    });
    assert.equal(unmapped.eligible, false);
    assert.equal(unmapped.reason, "OPPOSING_UNMAPPED");

    const tpTooHigh = evaluateManagedExitEligibility({
      direction: "LONG",
      entryPrice: 2600,
      initialStopLoss: 2598,
      originalTakeProfit: 2605.0, // > 1.50R net
      roundTripCost: 0.4,
      correctedOpposingTargetPrice: 2610.0,
      correctedOpposingSpaceStatus: "MAPPED",
    });
    assert.equal(tpTooHigh.eligible, false);
    assert.equal(tpTooHigh.reason, "ORIG_TP_ABOVE_1_50R");
  });

  it("closes 50% at +1.00R net and 50% at +1.50R net for combined +1.25R with ZERO double-charging", () => {
    // riskDenom = 2.00 + 0.40 = 2.40
    // TP1 = 2600 + 2.40 + 0.40 = 2602.80 (+1.00R net)
    // TP2 = 2600 + 3.60 + 0.40 = 2604.00 (+1.50R net)
    const bars = [
      bar(0, 2600, 2602.9, 2599.5, 2602.5), // hits TP1 only
      bar(1, 2602.5, 2604.2, 2602.0, 2604.0), // hits TP2 next bar
    ];
    const res = simulateManagedExit1m({
      direction: "LONG",
      fillPrice: 2600,
      initialStopLoss: 2598,
      originalTakeProfit: 2603.4,
      fillBarIdx: 0,
      bars1m: bars,
      costModel: MOD,
      correctedOpposingTargetPrice: 2605.0,
      correctedOpposingSpaceStatus: "MAPPED",
      isForcedExit: NO_FLAT,
    });
    assert.equal(res.eligible, true);
    assert.equal(res.tp1Hit, true);
    assert.equal(res.exitReason, "TP1_TP2");
    assert.equal(res.outcome, "WIN");
    assert.ok(Math.abs(res.leg1NetR! - 1.0) < 0.005, `expected leg1=1.0R got ${res.leg1NetR}`);
    assert.ok(Math.abs(res.leg2NetR! - 1.5) < 0.005, `expected leg2=1.5R got ${res.leg2NetR}`);
    assert.ok(Math.abs(res.netR - 1.25) < 0.005, `expected combined=1.25R got ${res.netR}`);
  });

  it("moves BE stop strictly from the NEXT bar after TP1 and classifies TP1_BE as +0.50R", () => {
    // Bar 0 hits TP1 (2602.80) AND dips to 2600.10 (below future BE stop 2600.40, ABOVE initial SL 2598.00)
    // Because BE applies strictly NEXT bar, bar 0 must NOT stop out at BE!
    // Bar 1 hits BE stop (2600.40) -> combined = 0.5*1.00 + 0.5*0.00 = +0.50R
    const bars = [
      bar(0, 2600, 2603.0, 2599.8, 2601.5),
      bar(1, 2601.5, 2601.8, 2600.2, 2600.5),
    ];
    const res = simulateManagedExit1m({
      direction: "LONG",
      fillPrice: 2600,
      initialStopLoss: 2598,
      originalTakeProfit: 2603.4,
      fillBarIdx: 0,
      bars1m: bars,
      costModel: MOD,
      correctedOpposingTargetPrice: 2605.0,
      correctedOpposingSpaceStatus: "MAPPED",
      isForcedExit: NO_FLAT,
    });
    assert.equal(res.tp1Hit, true);
    assert.equal(res.exitReason, "TP1_BE");
    assert.equal(res.barsHeld, 2);
    assert.ok(Math.abs(res.netR - 0.5) < 0.005, `expected +0.50R got ${res.netR}`);
  });

  it("enforces SL-before-TP1 on same-bar conflict", () => {
    const bars = [bar(0, 2600, 2603.5, 2597.5, 2602.0)];
    const res = simulateManagedExit1m({
      direction: "LONG",
      fillPrice: 2600,
      initialStopLoss: 2598,
      originalTakeProfit: 2603.4,
      fillBarIdx: 0,
      bars1m: bars,
      costModel: MOD,
      correctedOpposingTargetPrice: 2605.0,
      correctedOpposingSpaceStatus: "MAPPED",
      isForcedExit: NO_FLAT,
    });
    assert.equal(res.tp1Hit, false);
    assert.equal(res.exitReason, "SL");
    assert.equal(res.outcome, "LOSS");
    assert.ok(Math.abs(res.netR - -1.0) < 0.005);
  });

  it("classifies TP1 hit followed by severe adverse gap as combined LOSS (never auto-win)", () => {
    const bars = [
      bar(0, 2600, 2603.0, 2599.5, 2602.5), // TP1 fills (+1.00R on 50%)
      bar(1, 2596.5, 2597.0, 2596.0, 2596.8), // gaps straight down to 2596.50 (-1.625R on 50%)
    ];
    const res = simulateManagedExit1m({
      direction: "LONG",
      fillPrice: 2600,
      initialStopLoss: 2598,
      originalTakeProfit: 2603.4,
      fillBarIdx: 0,
      bars1m: bars,
      costModel: MOD,
      correctedOpposingTargetPrice: 2605.0,
      correctedOpposingSpaceStatus: "MAPPED",
      isForcedExit: NO_FLAT,
    });
    assert.equal(res.tp1Hit, true);
    assert.equal(res.gappedThroughStop, true);
    assert.equal(res.exitReason, "TP1_GAP_SL");
    assert.equal(res.outcome, "LOSS", "combined netR is negative so TP1 must NOT force WIN");
    assert.ok(res.netR < 0, `expected negative netR got ${res.netR}`);
  });

  it("matches baseline identically when trade is not eligible (mirrors SHORT)", () => {
    // SHORT fill=2600, sl=2602 (riskDenom=2.40), origTP=2596.60 (1.25R net)
    const bars = [
      bar(0, 2600, 2600.5, 2597.0, 2597.5),
      bar(1, 2597.5, 2598.0, 2596.4, 2596.5),
    ];
    const unmanaged = simulateManagedExit1m({
      direction: "SHORT",
      fillPrice: 2600,
      initialStopLoss: 2602,
      originalTakeProfit: 2596.6,
      fillBarIdx: 0,
      bars1m: bars,
      costModel: MOD,
      correctedOpposingTargetPrice: 2597.0, // < 1.50R space -> NOT eligible
      correctedOpposingSpaceStatus: "MAPPED",
      isForcedExit: NO_FLAT,
    });
    const baseline = simulateManagedExit1m({
      direction: "SHORT",
      fillPrice: 2600,
      initialStopLoss: 2602,
      originalTakeProfit: 2596.6,
      fillBarIdx: 0,
      bars1m: bars,
      costModel: MOD,
      correctedOpposingTargetPrice: 2590.0,
      correctedOpposingSpaceStatus: "MAPPED",
      isForcedExit: NO_FLAT,
      forceBaseline: true,
    });
    assert.equal(unmanaged.eligible, false);
    assert.equal(unmanaged.netR, baseline.netR);
    assert.equal(unmanaged.exitReason, baseline.exitReason);
    assert.equal(unmanaged.exitTimeMs, baseline.exitTimeMs);
  });
});
