import assert from "node:assert/strict";
import test from "node:test";
import {
  annotateSignalsWithMarketContextStream,
  findCausalConfirmedPivots,
  MarketContextShadowTracker,
} from "../src/core/market-context";
import { TF_MS, type Candle, type TradeDossier } from "../src/core/types";

function makeSynthetic1m(startMs: number, count: number, basePrice = 2650): Candle[] {
  const out: Candle[] = [];
  let px = basePrice;
  for (let i = 0; i < count; i += 1) {
    const wave = Math.sin(i / 45) * 0.45 + Math.cos(i / 18) * 0.2;
    const trend = i * 0.004;
    const open = Number(px.toFixed(2));
    const close = Number((basePrice + trend + wave * 4).toFixed(2));
    const high = Number((Math.max(open, close) + 0.65).toFixed(2));
    const low = Number((Math.min(open, close) - 0.65).toFixed(2));
    out.push({
      time: startMs + i * 60_000,
      open,
      high,
      low,
      close,
      volume: 100,
      completeness: 1,
    });
    px = close;
  }
  return out;
}

function makeDossier(triggerCandleTime: number, direction: "LONG" | "SHORT", price: number): TradeDossier {
  return {
    id: `TEST_${direction}_${triggerCandleTime}`,
    createdAt: triggerCandleTime,
    instrument: "XAUUSD",
    mode: "SCALP",
    direction,
    setupTimeframe: "15m",
    triggerTimeframe: "5m",
    magnetSwept: direction === "LONG" ? "PDL" : "PDH",
    magnetPrice: direction === "LONG" ? price - 1.0 : price + 1.0,
    htfBias: direction === "LONG" ? "BULLISH_DRAW" : "BEARISH_DRAW",
    session: "LONDON_OPEN",
    atrRatio: 1.0,
    intendedEntry: price,
    stopLoss: direction === "LONG" ? price - 4.0 : price + 4.0,
    takeProfit: direction === "LONG" ? price + 5.0 : price - 5.0,
    targetLabel: "1.25R",
    liveSpread: 0.25,
    estimatedRoundTripCost: 0.25,
    grossRR: 1.35,
    netRR: 1.25,
    riskPct: 0.25,
    triggerCandleTime,
    notes: [],
    decision: "PENDING",
    outcome: "OPEN",
    playbookId: "RANGE_SWEEP_REVERSION",
  };
}

test("1. Pivot confirmation is strictly causal (confirmedAt = candle[i + rightBars].time + span, never backdated)", () => {
  const start = Date.UTC(2026, 0, 5, 0, 0, 0);
  const bars: Candle[] = [];
  const prices = [100, 102, 108, 103, 101, 100, 104, 99, 101];
  for (let i = 0; i < prices.length; i += 1) {
    bars.push({
      time: start + i * TF_MS["1h"],
      open: prices[i] - 0.5,
      high: prices[i] + 0.5,
      low: prices[i] - 1.0,
      close: prices[i],
      volume: 100,
    });
  }

  // With only bars [0..3], pivot at index 2 CANNOT be confirmed yet (rightBars=2 needs index 4)
  const partial = findCausalConfirmedPivots(bars.slice(0, 4), "1h", 2, 2);
  assert.equal(partial.filter((p) => p.index === 2).length, 0);

  // With bars [0..4], pivot at index 2 confirms strictly at bar[4].time + 1h
  const full = findCausalConfirmedPivots(bars.slice(0, 5), "1h", 2, 2);
  const p2 = full.find((p) => p.index === 2 && p.type === "HIGH");
  assert.ok(p2, "Expected pivot high at index 2 once bar 4 closes");
  assert.equal(p2.confirmedAt, bars[4].time + TF_MS["1h"]);
  assert.ok(p2.confirmedAt > p2.time);
});

test("2. Session levels (ASIA/LONDON) finalize strictly at 07:00 UTC and 13:00 UTC with no premature leakage", () => {
  const start = Date.UTC(2026, 0, 5, 0, 0, 0); // Monday
  const bars = makeSynthetic1m(start, 14 * 60, 2650); // 00:00..13:59 UTC
  // Place distinct session extremes in the final 45 minutes of each session so they are not yet
  // confirmed as higher-priority 2-right-bar H1 swings at the exact session close boundary.
  const setSpike = (minuteIdx: number, high: number, low: number) => {
    const b = bars[minuteIdx];
    bars[minuteIdx] = {
      ...b,
      open: Number(((high + low) / 2).toFixed(2)),
      high,
      low,
      close: Number(((high + low) / 2).toFixed(2)),
    };
  };
  setSpike(6 * 60 + 20, 2668.0, 2650.0); // Asia high at 06:20Z
  setSpike(6 * 60 + 40, 2650.0, 2632.0); // Asia low at 06:40Z
  setSpike(12 * 60 + 20, 2678.0, 2650.0); // London high at 12:20Z
  setSpike(12 * 60 + 40, 2650.0, 2622.0); // London low at 12:40Z

  const tracker = new MarketContextShadowTracker("XAUUSD");

  // Feed 00:00..06:58 UTC (before Asia closes)
  for (let i = 0; i < 6 * 60 + 59; i += 1) tracker.ingest1m(bars[i]);
  const preAsiaClose = tracker.getSnapshot();
  assert.equal(preAsiaClose.activeLevels.some((l) => l.kind === "ASIA_HIGH" || l.kind === "ASIA_LOW"), false);
  assert.equal(preAsiaClose.activeLevels.some((l) => l.kind === "LONDON_HIGH" || l.kind === "LONDON_LOW"), false);

  // Feed 06:59 UTC bar — Asia closes sharply at 07:00 UTC
  tracker.ingest1m(bars[6 * 60 + 59]);
  const postAsiaClose = tracker.getSnapshot();
  assert.equal(postAsiaClose.activeLevels.some((l) => l.kind === "ASIA_HIGH"), true);
  assert.equal(postAsiaClose.activeLevels.some((l) => l.kind === "ASIA_LOW"), true);
  assert.equal(postAsiaClose.activeLevels.some((l) => l.kind === "LONDON_HIGH"), false);

  // Feed up to 12:59 UTC bar — London closes sharply at 13:00 UTC
  for (let i = 7 * 60; i < 13 * 60; i += 1) tracker.ingest1m(bars[i]);
  const postLondonClose = tracker.getSnapshot();
  assert.equal(postLondonClose.activeLevels.some((l) => l.kind === "LONDON_HIGH"), true);
  assert.equal(postLondonClose.activeLevels.some((l) => l.kind === "LONDON_LOW"), true);
});

test("3. Incomplete HTF candles cannot leak into snapshot (no partial 4H/1D bar exposed)", () => {
  const start = Date.UTC(2026, 0, 5, 0, 0, 0); // Monday 00:00Z
  const bars = makeSynthetic1m(start, 2 * 60, 2650); // Only 2 hours of data
  const tracker = new MarketContextShadowTracker("XAUUSD");
  for (const b of bars) tracker.ingest1m(b);
  const snap = tracker.getSnapshot();
  assert.equal(snap.d1Context.previousDayHigh, null);
  assert.equal(snap.d1Context.previousWeekHigh, null);
  assert.equal(snap.h4Structure.pattern, "INSUFFICIENT");
});

test("4. Future candles cannot change earlier signal context classification (strict prefix invariance)", () => {
  const start = Date.UTC(2026, 0, 5, 0, 0, 0); // Monday
  const bars = makeSynthetic1m(start, 3 * 24 * 60, 2650); // 3 full days
  const decisionBarIdx = 2 * 24 * 60 + 8 * 60; // Day 3 08:00Z (multiple of 5m)
  const triggerOpen = bars[decisionBarIdx - 5].time;
  const dossier = makeDossier(triggerOpen, "LONG", bars[decisionBarIdx - 1].close);

  const prefixRun = annotateSignalsWithMarketContextStream({
    instrument: "XAUUSD",
    candles1m: bars.slice(0, decisionBarIdx),
    dossiers: [dossier],
  });
  const fullRun = annotateSignalsWithMarketContextStream({
    instrument: "XAUUSD",
    candles1m: bars,
    dossiers: [dossier],
  });

  const a = prefixRun.assessmentsById.get(dossier.id);
  const b = fullRun.assessmentsById.get(dossier.id);
  assert.ok(a && b);
  assert.deepEqual(a, b);
});

test("5. Shadow analysis never mutates dossier trading fields and omits fabricated order-flow claims", () => {
  const start = Date.UTC(2026, 0, 5, 0, 0, 0);
  const bars = makeSynthetic1m(start, 2 * 24 * 60, 2650);
  const triggerOpen = bars[28 * 60].time;
  const dossier = makeDossier(triggerOpen, "SHORT", bars[28 * 60 + 4].close);
  const frozenBefore = JSON.stringify(dossier);

  const run = annotateSignalsWithMarketContextStream({
    instrument: "XAUUSD",
    candles1m: bars,
    dossiers: [dossier],
  });
  assert.equal(JSON.stringify(dossier), frozenBefore);

  const ctx = run.assessmentsById.get(dossier.id);
  assert.ok(ctx);
  assert.equal(ctx.experimentalLabel, "SHADOW_EXPERIMENTAL_ONLY");
  assert.doesNotMatch(
    ctx.explanation,
    /institutional|order flow|buyer volume|seller volume|smart money|whale/i
  );
});

test("6. Identical inputs reproduce byte-identical assessments and bounded level counts", () => {
  const start = Date.UTC(2026, 0, 5, 0, 0, 0);
  const bars = makeSynthetic1m(start, 4 * 24 * 60, 2650);
  const triggerOpen = bars[3 * 24 * 60 + 9 * 60].time;
  const dossier = makeDossier(triggerOpen, "LONG", bars[3 * 24 * 60 + 9 * 60 + 4].close);

  const run1 = annotateSignalsWithMarketContextStream({
    instrument: "XAUUSD",
    candles1m: bars,
    dossiers: [dossier],
  });
  const run2 = annotateSignalsWithMarketContextStream({
    instrument: "XAUUSD",
    candles1m: bars,
    dossiers: [dossier],
  });

  assert.equal(
    JSON.stringify(run1.assessmentsById.get(dossier.id)),
    JSON.stringify(run2.assessmentsById.get(dossier.id))
  );
  assert.ok(run1.finalSnapshot.activeLevels.length <= 8);
});
