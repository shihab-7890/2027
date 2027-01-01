import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  assertFeatureTimesCausal,
  assertPrecisionDataRequest,
  assertPrefixInvariant,
  authorizationPolicyFingerprint,
  authorizeBeforeLoad,
  runCausalFeatureAt,
  verifyAuthorizationPolicy,
  type PrecisionAuthorizationPolicy,
  type PrecisionDataRequest,
  type PrecisionProvenanceClass,
} from "../src/core/precision/authorization";
import { createPrecisionResearchEngine } from "../src/core/precision/engine";
import { recordPrecisionResearchTrade } from "../src/core/precision/state";

const root = process.cwd();
const cutoff = Date.parse("2026-12-30T00:00:00Z");
const devMonths = ["2025-01", "2025-02", "2026-01", "2026-02", "2026-03", "2026-04", "2026-08", "2026-12"];

function syntheticPolicy(classification: PrecisionProvenanceClass = "ELIGIBLE_UNSEEN"): PrecisionAuthorizationPolicy {
  const unsigned = {
    version: "SYNTHETIC_TEST_ONLY",
    cutoffExclusive: "2026-12-30T00:00:00Z",
    approvedDevelopmentMonths: devMonths,
    approvedDevelopmentRanges: [
      { startInclusive: "2025-01-01T00:00:00Z", endExclusive: "2025-03-01T00:00:00Z" },
      { startInclusive: "2026-01-01T00:00:00Z", endExclusive: "2026-05-01T00:00:00Z" },
      { startInclusive: "2026-08-01T00:00:00Z", endExclusive: "2026-09-01T00:00:00Z" },
      { startInclusive: "2026-12-01T00:00:00Z", endExclusive: "2026-12-30T00:00:00Z" },
    ],
    reservedCandidates: {
      "2026-05": { classification, secondaryAvailability: "TEST_FIXTURE", evidenceStatus: "synthetic fixture" },
    },
  };
  return { ...unsigned, integritySha256: authorizationPolicyFingerprint(unsigned) };
}

function request(overrides: Partial<PrecisionDataRequest> = {}): PrecisionDataRequest {
  return {
    purpose: "INDEPENDENT_VALIDATION",
    evaluationMonths: ["2026-05"],
    warmupMonths: [],
    segmentIds: ["synthetic-A"],
    warmupSegmentId: "synthetic-A",
    evaluationSegmentId: "synthetic-A",
    observationTimesMs: [Date.parse("2026-05-04T12:00:00Z")],
    ...overrides,
  };
}

describe("PM-02A fail-closed authorization and causal-feature protections", () => {
  it("denies reserved data before the loader callback can access it", () => {
    const policy = JSON.parse(fs.readFileSync(path.join(root, "data/audit/precision/pm02a/09_DATA_AUTHORIZATION_POLICY.json"), "utf8")) as PrecisionAuthorizationPolicy;
    let loaderReached = false;
    assert.throws(() => authorizeBeforeLoad(policy, request(), () => { loaderReached = true; }), /CONTAMINATED_PERIOD_DENIED/);
    assert.equal(loaderReached, false);
  });

  it("rejects unknown-provenance periods", () => {
    assert.throws(() => assertPrecisionDataRequest(syntheticPolicy("UNKNOWN_PROVENANCE"), request()), /UNKNOWN_PROVENANCE_DENIED/);
  });

  it("rejects contaminated periods", () => {
    assert.throws(() => assertPrecisionDataRequest(syntheticPolicy("CONTAMINATED"), request()), /CONTAMINATED_PERIOD_DENIED/);
  });

  it("rejects unavailable periods even when other test evidence is present", () => {
    assert.throws(() => assertPrecisionDataRequest(syntheticPolicy("UNAVAILABLE"), request()), /UNAVAILABLE_PERIOD_DENIED/);
  });

  it("rejects unauthorized periods", () => {
    assert.throws(() => assertPrecisionDataRequest(syntheticPolicy("ELIGIBLE_UNSEEN"), request({ evaluationMonths: ["2026-07"] })), /MISSING_PROVENANCE_DENIED/);
  });

  it("enforces the exclusive sealed cutoff", () => {
    assert.throws(() => assertPrecisionDataRequest(syntheticPolicy(), request({ observationTimesMs: [cutoff] })), /SEALED_CUTOFF_VIOLATION/);
    assert.doesNotThrow(() => assertPrecisionDataRequest(syntheticPolicy(), request({ observationTimesMs: [Date.parse("2026-05-04T12:00:00Z")] })));
  });

  it("rejects mixed development and candidate evaluation inputs", () => {
    assert.throws(() => assertPrecisionDataRequest(syntheticPolicy(), request({ evaluationMonths: ["2026-04", "2026-05"] })), /MIXED_AUTHORIZATION_INPUTS/);
  });

  it("prevents warmup from crossing a declared segment boundary", () => {
    assert.throws(() => assertPrecisionDataRequest(syntheticPolicy(), request({ warmupMonths: ["2026-04"], warmupSegmentId: "segment-before" })), /CROSS_BOUNDARY_WARMUP_DENIED/);
  });

  it("prevents one request from bridging separate segments", () => {
    assert.throws(() => assertPrecisionDataRequest(syntheticPolicy(), request({ segmentIds: ["segment-A", "segment-B"] })), /SEGMENT_BRIDGING_DENIED/);
  });

  it("rejects feature timestamps after the decision time", () => {
    assert.throws(() => assertFeatureTimesCausal([1000, 1001], 1000), /FUTURE_FEATURE_TIMESTAMP_DENIED/);
    assert.doesNotThrow(() => assertFeatureTimesCausal([999, 1000], 1000));
  });

  it("keeps retrospective outcome columns out of feature callbacks", () => {
    const seen: Record<string, unknown>[] = [];
    const row = { observedAtMs: 1000, priorRange: 7, outcomeNetR: 3.5, futureExcursion: 9 };
    const result = runCausalFeatureAt([row], 1000, (rows) => {
      for (const item of rows) seen.push(item as unknown as Record<string, unknown>);
      return Object.keys(rows[0] ?? {});
    }, new Set(["outcomeNetR", "futureExcursion"]));
    assert.deepEqual(result.sort(), ["observedAtMs", "priorRange"]);
    assert.equal("outcomeNetR" in seen[0], false);
    assert.equal("futureExcursion" in seen[0], false);
  });

  it("checks prefix invariance with synthetic non-market fixtures", () => {
    const rows = [{ observedAtMs: 1, value: 2 }, { observedAtMs: 2, value: 4 }, { observedAtMs: 3, value: 99 }];
    assert.doesNotThrow(() => assertPrefixInvariant(rows, 2, (prefix) => prefix.reduce((sum, row) => sum + Number(row.value), 0), new Set()));
  });

  it("keeps the causal feature unchanged when a synthetic future row is mutated", () => {
    const first = [{ observedAtMs: 1, value: 2 }, { observedAtMs: 3, value: 100 }];
    const mutated = [{ observedAtMs: 1, value: 2 }, { observedAtMs: 3, value: -100000 }];
    const build = (prefix: readonly { observedAtMs: number; value: number }[]) => prefix.reduce((sum, row) => sum + row.value, 0);
    assert.equal(runCausalFeatureAt(first, 2, build, new Set()), runCausalFeatureAt(mutated, 2, build, new Set()));
  });

  it("fails closed when provenance is missing", () => {
    assert.throws(() => assertPrecisionDataRequest(syntheticPolicy(), request({ evaluationMonths: ["2026-06"] })), /MISSING_PROVENANCE_DENIED/);
  });

  it("detects a modified authorization manifest", () => {
    const policy = syntheticPolicy();
    assert.equal(verifyAuthorizationPolicy(policy), true);
    const tampered = { ...policy, cutoffExclusive: "2027-01-01T00:00:00Z" };
    assert.equal(verifyAuthorizationPolicy(tampered), false);
    assert.throws(() => assertPrecisionDataRequest(tampered, request()), /AUTHORIZATION_POLICY_INTEGRITY_FAILURE/);
  });

  it("keeps Precision state separate from Classic-like state", () => {
    const classicState = Object.freeze({ dailyTradeCount: 1, dailyLossR: -1, positions: Object.freeze({ classic: "open" }) });
    const precision = createPrecisionResearchEngine().initialize("pm02a");
    const next = recordPrecisionResearchTrade(precision, { openedAtMs: 1000, closedAtMs: 2000, direction: "LONG", initialRiskR: 1, netR: -1 });
    assert.equal(precision.metrics.trades, 0);
    assert.equal(next.metrics.trades, 1);
    assert.equal(classicState.dailyTradeCount, 1);
    assert.equal(Object.keys(classicState.positions).length, 1);
    assert.notEqual(next.positions, classicState.positions);
  });

  it("keeps Precision at zero signals and zero execution requests", () => {
    const engine = createPrecisionResearchEngine();
    const result = engine.evaluate({ instrument: "XAUUSD", observedAtMs: 1000, availableClosedBars: 0 }, engine.initialize("pm02a-no-trade"));
    assert.equal(result.decision.action, "NO_TRADE");
    assert.equal(result.decision.reason, "PRECISION_STRATEGY_NOT_CONFIGURED");
    assert.equal(result.decision.signalId, null);
    assert.equal(result.executionRequest, null);
    assert.equal(result.state.metrics.signals, 0);
  });
});
