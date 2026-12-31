import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  ExpandingProbabilityCalibrator,
  computeCalibrationMetrics,
  type HistoricalOutcomeObservation,
} from "../src/core/probability-calibrator";
import {
  OPT_IN_PHASE5_PROFILES,
  PRODUCTION_PROFILES,
  resolveScalpProfile,
} from "../src/core/production-profiles";
import { resolveEffectiveMinNetRR } from "../src/core/scalp-v2";
import { evaluateSignalQuality } from "../src/core/signal-quality";
import { isV4MultiPlaybookModel } from "../src/core/v4-playbook-engine";

function makeObs(
  idx: number,
  overrides: Partial<HistoricalOutcomeObservation> = {}
): HistoricalOutcomeObservation {
  const baseMs = Date.UTC(2024, 0, 1) + idx * 3_600_000;
  return {
    id: `t-${idx}`,
    signalTimeMs: baseMs,
    exitTimeMs: baseMs + 1_800_000, // closes 30m later
    playbookId: "TREND_VALUE_PULLBACK",
    direction: idx % 2 === 0 ? "LONG" : "SHORT",
    convictionBand: "A_PLUS",
    liquidityTier: "HIGH",
    locationTier: "DISCOUNT_EDGE",
    wallClearanceTier: "CLEAR",
    costToRiskBand: "LOW",
    outcome: idx % 2 === 0 ? "WIN" : "LOSS",
    netR: idx % 2 === 0 ? 1.4 : -1.0,
    ...overrides,
  };
}

test("Phase 05 pure-core invariant: zero forbidden imports in new core modules", () => {
  const forbidden = /(?:from\s+["'](?:next\/|react|better-sqlite3|ws|node:))|process\.env|\bfetch\(/;
  for (const rel of ["src/core/signal-quality.ts", "src/core/probability-calibrator.ts"]) {
    const content = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
    assert.equal(forbidden.test(content), false, `${rel} contains forbidden import/runtime dependency`);
  }
});

test("evaluateSignalQuality computes 5 independent pre-entry dimensions with single-counted cost", () => {
  const strong = evaluateSignalQuality({
    playbookId: "TREND_VALUE_PULLBACK",
    direction: "LONG",
    setupGrade: "A+",
    convictionScore: 86,
    intendedEntry: 2400,
    stopLoss: 2394,
    takeProfit: 2410,
    estimatedRoundTripCost: 0.25,
    grossRR: 1.67,
    netRR: 1.56,
    atrRatio: 1.15,
    opposingWallDistR: 1.8,
    dealingRangePos: 0.25,
    htfBias: "BULLISH",
    htfTideAligned: true,
    emaSlopeAligned: true,
    liquidityState: "VALID_SWEEP",
    rejectionQuality: "CLEAN_RECLAIM",
    magnetSwept: "PDL",
    marketBehaviour: "TREND_EXPANSION",
    distFromEma20Atr: 0.4,
    opposingWickRatio: 0.15,
    stopFeasible: true,
    spreadSensitive: false,
  });

  assert.equal(strong.dimensions.length, 5);
  assert.ok(strong.compositeIndex >= 0 && strong.compositeIndex <= 100);
  assert.equal(strong.directionalTier, "STRONG");
  assert.equal(strong.locationTier, "DISCOUNT_EDGE");
  assert.equal(strong.wallClearanceTier, "CLEAR");
  assert.equal(strong.costToRiskBand, "LOW");
  assert.equal(strong.convictionBand, "A_PLUS");
  // Cost-to-risk is 0.25 / (6.00 + 0.25) = 0.04 (single-counted)
  assert.ok(Math.abs(strong.costToRiskRatio - 0.04) < 1e-4);

  const weak = evaluateSignalQuality({
    playbookId: "TREND_VALUE_PULLBACK",
    direction: "LONG",
    setupGrade: "B",
    convictionScore: 55,
    intendedEntry: 2400,
    stopLoss: 2398,
    takeProfit: 2402,
    estimatedRoundTripCost: 0.57,
    grossRR: 1.0,
    netRR: 0.56,
    atrRatio: 2.5,
    opposingWallDistR: 0.3,
    dealingRangePos: 0.92,
    htfBias: "BEARISH",
    liquidityState: "TRAP_REJECTED",
    stopFeasible: false,
    spreadSensitive: true,
  });
  assert.equal(weak.costToRiskBand, "HIGH");
  assert.equal(weak.wallClearanceTier, "TIGHT");
  assert.equal(weak.locationTier, "EXTENDED");
  assert.ok(weak.compositeIndex < strong.compositeIndex);
});

test("ExpandingProbabilityCalibrator enforces strict exitTimeMs <= decisionTimeMs (no leakage)", () => {
  const cal = new ExpandingProbabilityCalibrator({
    minGlobalHistory: 30,
    minBucketHistory: 15,
  });

  // Enqueue 40 future trades whose exitTimeMs is far in the future
  const t0 = Date.UTC(2024, 0, 1);
  for (let i = 0; i < 40; i++) {
    cal.enqueueOutcome(
      makeObs(i, {
        signalTimeMs: t0 + i * 60_000,
        exitTimeMs: t0 + 100 * 86_400_000, // NOT closed yet!
      })
    );
  }

  const estBeforeClose = cal.evaluate({
    signalTimeMs: t0 + 2 * 86_400_000,
    playbookId: "TREND_VALUE_PULLBACK",
    direction: "LONG",
    convictionBand: "A_PLUS",
    liquidityTier: "HIGH",
    locationTier: "DISCOUNT_EDGE",
    wallClearanceTier: "CLEAR",
    costToRiskBand: "LOW",
  });

  assert.equal(cal.getGlobalSampleSize(), 0);
  assert.equal(cal.getPendingCount(), 40);
  assert.equal(estBeforeClose.reliability, "INSUFFICIENT_HISTORY");
  assert.equal(estBeforeClose.calibratedProbability, null);
  assert.equal(estBeforeClose.admitDecision, true); // cold-start passthrough

  // Once decision time advances past exitTimeMs, all 40 become visible
  const estAfterClose = cal.evaluate({
    signalTimeMs: t0 + 101 * 86_400_000,
    playbookId: "TREND_VALUE_PULLBACK",
    direction: "LONG",
    convictionBand: "A_PLUS",
    liquidityTier: "HIGH",
    locationTier: "DISCOUNT_EDGE",
    wallClearanceTier: "CLEAR",
    costToRiskBand: "LOW",
  });

  assert.equal(cal.getGlobalSampleSize(), 40);
  assert.equal(estAfterClose.reliability, "RELIABLE");
  assert.ok(estAfterClose.calibratedProbability !== null);
  assert.ok(
    estAfterClose.calibratedProbability >= 0.15 && estAfterClose.calibratedProbability <= 0.85
  );
});

test("D1 parity (enforceAdmissionRule=false) admits every signal; D2/D3 filter weak reliable buckets", () => {
  const d1 = new ExpandingProbabilityCalibrator({ minGlobalHistory: 30, minBucketHistory: 15 });
  const d2 = new ExpandingProbabilityCalibrator({ minGlobalHistory: 30, minBucketHistory: 15 });
  const d3 = new ExpandingProbabilityCalibrator({
    minGlobalHistory: 30,
    minBucketHistory: 15,
    useDirectionalCalibration: true,
  });

  // Seed 20 strong winning P1 LONG trades and 20 weak losing P1 SHORT trades
  for (let i = 0; i < 20; i++) {
    const w = makeObs(i, {
      id: `long-${i}`,
      direction: "LONG",
      playbookId: "TREND_VALUE_PULLBACK",
      outcome: "WIN",
      netR: 1.35,
    });
    const l = makeObs(100 + i, {
      id: `short-${i}`,
      direction: "SHORT",
      playbookId: "TREND_VALUE_PULLBACK",
      outcome: "LOSS",
      netR: -1.0,
    });
    d1.enqueueOutcome(w);
    d1.enqueueOutcome(l);
    d2.enqueueOutcome(w);
    d2.enqueueOutcome(l);
    d3.enqueueOutcome(w);
    d3.enqueueOutcome(l);
  }

  const probeTime = Date.UTC(2024, 2, 1);
  const shortFeatures = {
    signalTimeMs: probeTime,
    playbookId: "TREND_VALUE_PULLBACK",
    direction: "SHORT" as const,
    convictionBand: "A_PLUS" as const,
    liquidityTier: "HIGH" as const,
    locationTier: "DISCOUNT_EDGE" as const,
    wallClearanceTier: "CLEAR" as const,
    costToRiskBand: "LOW" as const,
  };
  const longFeatures = { ...shortFeatures, direction: "LONG" as const };

  // D1 never blocks admission
  assert.equal(d1.evaluate(shortFeatures, false).admitDecision, true);
  assert.equal(d1.evaluate(longFeatures, false).admitDecision, true);

  // D3 separates BUY vs SELL via playbook:direction shrinkage
  const d3Short = d3.evaluate(shortFeatures, true);
  const d3Long = d3.evaluate(longFeatures, true);
  assert.equal(d3Short.reliability, "RELIABLE");
  assert.equal(d3Long.reliability, "RELIABLE");
  assert.ok((d3Long.calibratedProbability ?? 0) > (d3Short.calibratedProbability ?? 1));
  assert.equal(d3Long.admitDecision, true);
  assert.equal(d3Short.admitDecision, false);

  // Verify single-counted expectedNetValueR formula
  const expCheck =
    (d3Long.calibratedProbability ?? 0) * (d3Long.historicalAvgWinR ?? 0) -
    (1 - (d3Long.calibratedProbability ?? 0)) * Math.abs(d3Long.historicalAvgLossR ?? 0);
  assert.ok(Math.abs((d3Long.expectedNetValueR ?? 0) - expCheck) < 0.005);
  assert.equal(d2.evaluate(longFeatures, true).reliability, "RELIABLE");
});

test("computeCalibrationMetrics produces accurate Brier score, base-rate Brier, ECE, and coverage", () => {
  const metrics = computeCalibrationMetrics([
    { calibratedProbability: 0.7, baseRate: 0.5, reliability: "RELIABLE", outcome: "WIN", netR: 1.4 },
    { calibratedProbability: 0.3, baseRate: 0.5, reliability: "RELIABLE", outcome: "LOSS", netR: -1.0 },
    { calibratedProbability: null, baseRate: 0.5, reliability: "INSUFFICIENT_HISTORY", outcome: "WIN", netR: 1.2 },
  ]);

  assert.equal(metrics.evaluatedCount, 3);
  assert.equal(metrics.reliableCount, 2);
  assert.equal(metrics.insufficientCount, 1);
  assert.ok(Math.abs(metrics.coveragePct - 66.7) < 0.2);
  // Brier = ((0.7-1)^2 + (0.3-0)^2)/2 = 0.09
  assert.ok(Math.abs((metrics.brierScore ?? 9) - 0.09) < 1e-4);
  // Base-rate Brier = ((0.5-1)^2 + (0.5-0)^2)/2 = 0.25
  assert.ok(Math.abs((metrics.baseRateBrierScore ?? 9) - 0.25) < 1e-4);
  assert.ok((metrics.brierImprovement ?? 0) > 0.15);
  assert.ok(metrics.ece !== null && Math.abs(metrics.ece - 0.3) < 1e-4);
  assert.equal(metrics.bands.length, 6);
});

test("V6_ACCURACY_FIRST is opt-in and preserves frozen PRODUCTION_PROFILES default", () => {
  assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");
  assert.equal(OPT_IN_PHASE5_PROFILES.V6_ACCURACY_FIRST.status, "EXPERIMENTAL_PAPER");
  assert.equal(OPT_IN_PHASE5_PROFILES.V6_ACCURACY_FIRST.overrides.scalpModel, "V6_ACCURACY_FIRST");
  assert.equal(isV4MultiPlaybookModel("V6_ACCURACY_FIRST"), true);
  assert.equal(resolveEffectiveMinNetRR("SCALP", { scalpModel: "V6_ACCURACY_FIRST" }), 0.95);
  assert.equal(resolveScalpProfile("XAUUSD", "V6_ACCURACY_FIRST").overrides.scalpModel, "V6_ACCURACY_FIRST");
});

test("UI simplification removes broker reconciliation, demo dropdown, and 30s polling", () => {
  const dash = fs.readFileSync(
    path.join(process.cwd(), "src/components/DeskDashboard.tsx"),
    "utf8"
  );
  assert.equal(dash.includes("ShadowReconcilePanel"), false);
  assert.equal(dash.includes("BacktestPanel"), false);
  assert.equal(dash.includes("window.setInterval(syncNow, 30_000)"), false);
  assert.equal(dash.includes('<option value="DEMO">Demo</option>'), false);
  assert.equal(dash.includes("SignalHistoryView"), true);
  assert.equal(dash.includes("V6_ACCURACY_FIRST"), true);
  assert.equal(dash.includes("BUY:"), true);
  assert.equal(dash.includes("SELL:"), true);
  assert.equal(dash.includes('"N/A"'), true);

  const runtime = fs.readFileSync(path.join(process.cwd(), "src/server/runtime.ts"), "utf8");
  assert.equal(runtime.includes("V6_ACCURACY_FIRST"), true);
  assert.equal(runtime.includes("ExpandingProbabilityCalibrator"), true);
});
