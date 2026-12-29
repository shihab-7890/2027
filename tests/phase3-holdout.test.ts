import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeDeflatedSharpeRatio,
  runDonchian20Breakout1h,
  runStationaryBlockBootstrap,
} from "../src/core/phase3-stats";
import {
  OPT_IN_PHASE1_PROFILES,
  OPT_IN_PHASE2_PROFILES,
  OPT_IN_PHASE3_PROFILES,
  PRODUCTION_PROFILES,
  resolveScalpProfile,
} from "../src/core/production-profiles";
import { analyzeMergedCandlesStartToEnd } from "../src/core/range-analyzer";
import { GAUTAM_SWEEP_STATUS } from "../src/core/strategies/gautam-sweep";
import { resolveCostModelForPreset, type Candle } from "../src/core/types";

function buildSyntheticUptrendWithWallAndPullback(count = 1400): Candle[] {
  const out: Candle[] = [];
  // Start Monday 2026-01-05 00:00Z
  const startMs = Date.parse("2026-01-05T00:00:00Z");
  let px = 4000;
  for (let i = 0; i < count; i++) {
    const t = startMs + i * 60_000;
    const wave = Math.sin(i / 18) * 1.4;
    const drift = 0.04;
    const o = px;
    const c = o + drift + wave * 0.15;
    const h = Math.max(o, c) + 0.9;
    const l = Math.min(o, c) - 0.9;
    out.push({ time: t, open: o, high: h, low: l, close: c, volume: 100 });
    px = c;
  }
  return out;
}

describe("Phase 3: Cost-Decoupling, Frozen Finalists, Retirement Metadata & Statistical Helpers", () => {
  it("1. OPT_IN_PHASE3_PROFILES preserve frozen baselines and carry retirement tags on SWING_V5 & Gautam", () => {
    assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");
    assert.equal(
      PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.signalGateReferenceCostPreset,
      undefined
    );
    assert.equal(OPT_IN_PHASE2_PROFILES.SWING_V5_RECOVERED.status, "RETIRED_RESEARCH_ONLY");
    assert.equal(GAUTAM_SWEEP_STATUS, "RESEARCH_EXPERIMENTAL");

    const comp = resolveScalpProfile("XAUUSD", "V4_5_COMPOUNDER");
    const aw = resolveScalpProfile("XAUUSD", "V4_5_ALL_WEATHER");
    assert.equal(comp.overrides.signalGateReferenceCostPreset, "FINAGE_STRESS");
    assert.equal(comp.overrides.hardOpposingWallDistNetR, 0.25);
    assert.equal(comp.overrides.dstRolloverFlatEt, true);
    assert.equal(comp.overrides.useEntryDayKeyRisk, true);
    assert.equal(comp.overrides.mtdSoftLadder, true);
    assert.equal(comp.overrides.allowHighAtrExpansion, true);
    assert.equal(comp.overrides.highVolAtrRiskMult, 0.75);

    assert.equal(aw.overrides.signalGateReferenceCostPreset, "FINAGE_STRESS");
    assert.equal(aw.overrides.highVolMinStopPctOfPrice, 0.0018);
    assert.equal(aw.overrides.highVolMinStopCostRThreshold, 0.1);
    assert.equal(aw.overrides.highVolMinStopAtrPctThreshold, 0.014);

    assert.equal(
      OPT_IN_PHASE1_PROFILES.V4_5_PHASE1_A_PLUS_ONLY.overrides.signalGateReferenceCostPreset,
      "FINAGE_STRESS"
    );
    assert.equal(
      OPT_IN_PHASE1_PROFILES.V4_5_PHASE1_ACCURACY.overrides.signalGateReferenceCostPreset,
      "FINAGE_STRESS"
    );
    assert.equal(OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.status, "V4_VALIDATED");
    assert.equal(OPT_IN_PHASE3_PROFILES.V4_5_ALL_WEATHER.status, "RETIRED_OVERFIT_HOLDOUT");
  });

  it("2. signalGateReferenceCostPreset keeps emitted signals, stops, and targets identical across $0.57 vs $0.25", () => {
    const bars = buildSyntheticUptrendWithWallAndPullback(1400);
    const startMs = bars[600].time;
    const endMs = bars[bars.length - 1].time;

    const overridesStress = {
      ...OPT_IN_PHASE1_PROFILES.V4_5_PHASE1_A_PLUS_ONLY.overrides,
      costPreset: "FINAGE_STRESS" as const,
      signalGateReferenceCostPreset: "FINAGE_STRESS" as const,
    };
    const overridesEcn = {
      ...OPT_IN_PHASE1_PROFILES.V4_5_PHASE1_A_PLUS_ONLY.overrides,
      costPreset: "RAW_ECN" as const,
      signalGateReferenceCostPreset: "FINAGE_STRESS" as const,
    };

    const resStress = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: bars,
      analysisStartMs: startMs,
      analysisEndMs: endMs,
      costModel: resolveCostModelForPreset("XAUUSD", "FINAGE_STRESS"),
      strategyOverrides: overridesStress,
    });
    const resEcn = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: bars,
      analysisStartMs: startMs,
      analysisEndMs: endMs,
      costModel: resolveCostModelForPreset("XAUUSD", "RAW_ECN"),
      strategyOverrides: overridesEcn,
    });

    assert.equal(resStress.signals.length, resEcn.signals.length);
    for (let i = 0; i < resStress.signals.length; i++) {
      assert.equal(resStress.signals[i].id, resEcn.signals[i].id);
      assert.equal(resStress.signals[i].stopLoss, resEcn.signals[i].stopLoss);
      assert.equal(resStress.signals[i].takeProfit, resEcn.signals[i].takeProfit);
      assert.equal(
        resStress.signals[i].opposingWallDistNetR,
        resEcn.signals[i].opposingWallDistNetR
      );
      assert.equal(resStress.signals[i].netRR, resEcn.signals[i].netRR);
    }
  });

  it("3. Stationary Block Bootstrap & Deflated Sharpe Ratio behave deterministically and monotonically", () => {
    const pos = Array.from({ length: 120 }, (_, i) => (i % 3 === 0 ? -1.0 : 1.25));
    const neg = Array.from({ length: 120 }, (_, i) => (i % 3 === 0 ? 1.25 : -1.0));

    const bPos1 = runStationaryBlockBootstrap(pos, 2000, 5, 42);
    const bPos2 = runStationaryBlockBootstrap(pos, 2000, 5, 42);
    assert.deepEqual(bPos1, bPos2);
    assert.ok(bPos1.pExpLeZero < 0.01);
    assert.ok(bPos1.expCi95Low > 0);

    const bNeg = runStationaryBlockBootstrap(neg, 2000, 5, 42);
    assert.ok(bNeg.pExpLeZero > 0.95);

    const dsr = computeDeflatedSharpeRatio(pos, [1, 25, 100]);
    assert.ok(dsr.dsrByM[1] >= dsr.dsrByM[25]);
    assert.ok(dsr.dsrByM[25] >= dsr.dsrByM[100]);
    assert.ok(dsr.dsrByM[1] > 0.99);
  });

  it("4. 1H Donchian(20) baseline emits causal trades with strict SL/TP accounting", () => {
    const startMs = Date.parse("2026-01-05T00:00:00Z");
    const bars: Candle[] = [];
    let px = 4000;
    // 30h quiet consolidation then strong rally then pullback to TP
    for (let i = 0; i < 60 * 80; i++) {
      const hour = i / 60;
      const step = hour < 30 ? (i % 2 === 0 ? 0.1 : -0.1) : hour < 55 ? 0.35 : -0.25;
      const o = px;
      const c = o + step;
      bars.push({
        time: startMs + i * 60_000,
        open: o,
        high: Math.max(o, c) + 0.5,
        low: Math.min(o, c) - 0.5,
        close: c,
        volume: 100,
      });
      px = c;
    }
    const trades = runDonchian20Breakout1h({
      instrument: "XAUUSD",
      bars1m: bars,
      costs: resolveCostModelForPreset("XAUUSD", "FINAGE_STRESS"),
      evalStartMs: startMs + 25 * 3_600_000,
      evalEndMs: startMs + 79 * 3_600_000,
    });
    assert.ok(trades.length >= 1, `Expected >= 1 Donchian trade, got ${trades.length}`);
    for (const t of trades) {
      assert.ok(t.fillTime >= t.signalTime);
      assert.ok(t.exitTime >= t.fillTime);
      assert.ok(t.costR > 0 && t.costR < 0.5);
    }
  });
});
