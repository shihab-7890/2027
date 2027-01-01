import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { StrategyEngine } from "../src/core/engine";
import {
  computeCorrectedOpposingTarget,
  type InternalLevelSnapshot,
} from "../src/core/market-context";
import {
  PRODUCTION_PROFILES,
  resolveScalpProfile,
} from "../src/core/production-profiles";
import {
  XAU_COST_PRESETS,
  type Candle,
} from "../src/core/types";
import { V7PriceActionEngine } from "../src/core/v7-price-action";

function makeLevel(overrides: Partial<InternalLevelSnapshot> = {}): InternalLevelSnapshot {
  return {
    id: overrides.id ?? "LVL_1",
    kind: overrides.kind ?? "PDH",
    originSide: overrides.originSide ?? "HIGH",
    side: overrides.side ?? "RESISTANCE",
    price: overrides.price ?? 2650,
    zoneLow: overrides.zoneLow ?? (overrides.price ?? 2650) - 0.5,
    zoneHigh: overrides.zoneHigh ?? (overrides.price ?? 2650) + 0.5,
    originTf: overrides.originTf ?? "1d",
    lifecycle: overrides.lifecycle ?? "FRESH",
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    confirmedAt: overrides.confirmedAt ?? 1_700_000_000_000,
    independentTests: overrides.independentTests ?? 0,
    lastTestBarIdx5m: overrides.lastTestBarIdx5m ?? -10,
    closesBeyond: overrides.closesBeyond ?? 0,
    consecutiveClosesBeyond: overrides.consecutiveClosesBeyond ?? 0,
    sweptAt: overrides.sweptAt ?? null,
    brokenAt: overrides.brokenAt ?? null,
    previousReactions: overrides.previousReactions ?? [],
  };
}

function generateDeterministicXauBars(
  startMs: number,
  minutes: number,
  basePrice = 2600
): Candle[] {
  const out: Candle[] = [];
  let price = basePrice;
  for (let i = 0; i < minutes; i += 1) {
    const t = startMs + i * 60_000;
    const wave =
      Math.sin(i / 45) * 1.4 +
      Math.cos(i / 13) * 0.7 +
      Math.sin(i / 180) * 4.2;
    const open = price;
    const close = Number((basePrice + wave + (i % 7 === 0 ? 0.35 : -0.1)).toFixed(2));
    const hi = Number((Math.max(open, close) + 0.4 + (i % 5) * 0.12).toFixed(2));
    const lo = Number((Math.min(open, close) - 0.4 - (i % 4) * 0.11).toFixed(2));
    out.push({
      time: t,
      open,
      high: hi,
      low: lo,
      close,
      volume: 100 + (i % 25),
      completeness: 1,
    });
    price = close;
  }
  return out;
}

describe("Phase 08 — Corrected Opposing Target Space", () => {
  it("excludes trigger level by id and dedup tolerance, invalidated, consumed, and behind-entry levels", () => {
    const levels: InternalLevelSnapshot[] = [
      makeLevel({ id: "TRIG", kind: "PDL", originSide: "LOW", side: "SUPPORT", price: 2640.0 }),
      makeLevel({ id: "DUP_TRIG", kind: "ASIA_LOW", originSide: "LOW", side: "SUPPORT", price: 2640.2 }),
      makeLevel({ id: "CONSUMED_R", kind: "LONDON_HIGH", side: "RESISTANCE", price: 2645.0, lifecycle: "CONSUMED" }),
      makeLevel({ id: "INVALID_R", kind: "H1_SWING_HIGH", side: "RESISTANCE", price: 2646.0, lifecycle: "INVALIDATED" }),
      makeLevel({ id: "LOW_NOISE", kind: "CONSOL_HIGH", side: "RESISTANCE", price: 2648.1, lifecycle: "FRESH" }),
      makeLevel({ id: "REAL_PWH", kind: "PWH", side: "RESISTANCE", price: 2648.2, lifecycle: "FRESH" }),
      makeLevel({ id: "FAR_R", kind: "H4_SWING_HIGH", side: "RESISTANCE", price: 2660.0, lifecycle: "FRESH" }),
    ];

    const res = computeCorrectedOpposingTarget({
      levels,
      direction: "LONG",
      entryPrice: 2640.3,
      riskDist: 2.0,
      atr15m: 2.0, // dedupTol = 0.40
      triggerLevelId: "TRIG",
      triggerLevelPrice: 2640.0,
    });

    assert.equal(res.status, "MAPPED");
    assert.ok(res.target);
    assert.equal(res.target.id, "REAL_PWH", "should merge duplicate zone & retain highest origin priority (PWH > CONSOL_HIGH)");
    assert.equal(res.spaceR, Number(((2648.2 - 2640.3) / 2.0).toFixed(2)));
  });

  it("returns UNMAPPED when no valid opposing structural level exists", () => {
    const levels: InternalLevelSnapshot[] = [
      makeLevel({ id: "BEHIND", kind: "PDL", originSide: "LOW", side: "SUPPORT", price: 2635.0 }),
      makeLevel({ id: "CONSUMED", kind: "PDH", side: "RESISTANCE", price: 2655.0, lifecycle: "CONSUMED" }),
    ];

    const res = computeCorrectedOpposingTarget({
      levels,
      direction: "LONG",
      entryPrice: 2640.0,
      riskDist: 2.0,
      atr15m: 2.0,
    });

    assert.equal(res.status, "UNMAPPED");
    assert.equal(res.target, null);
    assert.equal(res.spaceR, null);
  });

  it("mirrors strictly for SHORT direction", () => {
    const levels: InternalLevelSnapshot[] = [
      makeLevel({ id: "ABOVE_RES", kind: "PDH", side: "RESISTANCE", price: 2655.0 }),
      makeLevel({ id: "SUP_TARGET", kind: "PDL", originSide: "LOW", side: "SUPPORT", price: 2632.0 }),
    ];

    const res = computeCorrectedOpposingTarget({
      levels,
      direction: "SHORT",
      entryPrice: 2640.0,
      riskDist: 2.0,
      atr15m: 2.0,
    });

    assert.equal(res.status, "MAPPED");
    assert.equal(res.target?.id, "SUP_TARGET");
    assert.equal(res.spaceR, 4.0);
  });
});

describe("Phase 08 — Profile Isolation & Non-Regression", () => {
  it("keeps production XAUUSD:SCALP default unchanged and registers V7 as EXPERIMENTAL_PAPER", () => {
    assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");

    const v7 = resolveScalpProfile("XAUUSD", "V7_PRICE_ACTION_PRECISION");
    assert.equal(v7.status, "EXPERIMENTAL_PAPER");
    assert.equal(v7.overrides.scalpModel, "V7_PRICE_ACTION_PRECISION");
    assert.equal(v7.holdoutVerified, false);

    assert.throws(() => resolveScalpProfile("BTCUSD", "V7_PRICE_ACTION_PRECISION"));
    assert.throws(
      () =>
        new StrategyEngine({
          instrument: "BTCUSD",
          mode: "SCALP",
          strategyOverrides: { scalpModel: "V7_PRICE_ACTION_PRECISION" },
        })
    );
  });
});

describe("Phase 08 — V7 Causal Engine & Determinism", () => {
  it("maintains strict prefix invariance and deterministic replays across identical streams", () => {
    const startMs = Date.UTC(2024, 5, 3, 0, 0, 0); // Monday UTC
    const fullBars = generateDeterministicXauBars(startMs, 4 * 24 * 60, 2340);
    const splitIdx = Math.floor(fullBars.length * 0.7);

    const runA = new V7PriceActionEngine({ costModel: XAU_COST_PRESETS.MODERATE_LIVE });
    const runB = new V7PriceActionEngine({ costModel: XAU_COST_PRESETS.MODERATE_LIVE });
    const runPrefix = new V7PriceActionEngine({ costModel: XAU_COST_PRESETS.MODERATE_LIVE });

    const outA: string[] = [];
    const outB: string[] = [];
    const outPrefix: string[] = [];

    for (let i = 0; i < fullBars.length; i += 1) {
      const a = runA.ingest1m(fullBars[i]);
      const b = runB.ingest1m(fullBars[i]);
      if (a.v7) outA.push(`${a.v7.id}@${a.v7.signalTimeMs}`);
      if (b.v7) outB.push(`${b.v7.id}@${b.v7.signalTimeMs}`);
      if (a.s3) {
        assert.ok(
          a.s3.sweepOrBreakoutBarTimeMs !== null &&
            a.s3.retestOrReclaimBarTimeMs !== null &&
            a.s3.retestOrReclaimBarTimeMs > a.s3.sweepOrBreakoutBarTimeMs,
          "S3 breakout candle must NEVER retest itself"
        );
      }
      if (i < splitIdx) {
        const p = runPrefix.ingest1m(fullBars[i]);
        if (p.v7) outPrefix.push(`${p.v7.id}@${p.v7.signalTimeMs}`);
      }
    }

    assert.deepEqual(outA, outB, "identical streams must produce identical signals");
    assert.deepEqual(runA.funnels, runB.funnels, "identical streams must produce identical funnels");

    const splitTime = fullBars[splitIdx - 1].time + 60_000;
    const outAUpToSplit = outA.filter((entry) => Number(entry.split("@")[1]) <= splitTime);
    assert.deepEqual(outPrefix, outAUpToSplit, "prefix replay must match full replay strictly (zero lookahead)");
  });

  it("snapshots pre-5m levels before ingesting bars inside the active 5m bucket", () => {
    const startMs = Date.UTC(2024, 5, 3, 7, 0, 0);
    const bars = generateDeterministicXauBars(startMs, 200, 2350);
    const engine = new V7PriceActionEngine({ costModel: XAU_COST_PRESETS.MODERATE_LIVE });

    for (let i = 0; i < bars.length; i += 1) {
      engine.ingest1m(bars[i]);
      const bucket5m = Math.floor(bars[i].time / 300_000) * 300_000;
      const pre = engine.getPre5mLevelsForAudit();
      for (const lvl of pre) {
        assert.ok(
          lvl.confirmedAt <= bucket5m,
          `pre-5m level ${lvl.id} confirmedAt (${lvl.confirmedAt}) must be <= bucket open (${bucket5m})`
        );
      }
    }
  });
});
