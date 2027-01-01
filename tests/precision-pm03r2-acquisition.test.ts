import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  authorizeFinageChunkBeforeFetch,
  scopedRetrievalFingerprint,
  type FinageAccountPreflight,
  type FinageChunkRequest,
  type ScopedRetrievalAuthorization,
} from "../src/core/precision/pm03r2-acquisition";
import { fetchAuthorizedFinageM1Chunk } from "../src/core/precision/pm03r2-finage-adapter";
import {
  verifyAuthorizationPolicy,
  type PrecisionAuthorizationPolicy,
} from "../src/core/precision/authorization";

const root = process.cwd();
const policy = JSON.parse(fs.readFileSync(path.join(root, "data/audit/precision/pm02a/09_DATA_AUTHORIZATION_POLICY.json"), "utf8")) as PrecisionAuthorizationPolicy;
const amendment = JSON.parse(fs.readFileSync(path.join(root, "data/audit/precision/pm03r2/SCOPED_RETRIEVAL_AUTHORIZATION.json"), "utf8")) as ScopedRetrievalAuthorization;

const baseRequest: FinageChunkRequest = {
  provider: "FINAGE",
  instrument: "XAUUSD",
  resolution: "M1",
  segmentId: "2025-01",
  startInclusive: "2025-01-01T00:00:00Z",
  endExclusive: "2025-01-06T00:00:00Z",
  requestedAdditionalChargeUsd: 0,
  requestOrdinal: 1,
  retryNumber: 0,
};

const verifiedAccount: FinageAccountPreflight = {
  accountAvailable: true,
  historicalXauM1Entitlement: "VERIFIED",
  additionalCharges: "VERIFIED_NONE",
  quota: "SUFFICIENT",
  remainingRequestQuota: 60,
  dateBoundarySemantics: "VERIFIED",
};

function approvedSyntheticAmendment(): ScopedRetrievalAuthorization {
  const draft = {
    ...amendment,
    activationStatus: "ACTIVE" as const,
    active: true,
    reviewer: {
      status: "APPROVED" as const,
      reviewerRole: "INDEPENDENT_TRUSTED_REVIEWER" as const,
      reviewerId: "synthetic-review-fixture",
      reviewedAt: "2027-01-01T00:00:00Z",
      decisionSha256: "b".repeat(64),
    },
    accountPreflightStatus: "VERIFIED_NO_ADDITIONAL_CHARGE" as const,
  };
  return { ...draft, integritySha256: scopedRetrievalFingerprint(draft) };
}

describe("PM-03R2 scoped acquisition gate (synthetic metadata only)", () => {
  it("preserves the original policy and keeps the new amendment inactive", () => {
    assert.equal(verifyAuthorizationPolicy(policy), true);
    assert.equal((policy as PrecisionAuthorizationPolicy & { externalRetrievalAuthorized: boolean }).externalRetrievalAuthorized, false);
    assert.equal(amendment.active, false);
    assert.equal(amendment.activationStatus, "PENDING_INDEPENDENT_REVIEW");
    assert.equal(amendment.maximumAdditionalChargeUsd, 0);
    assert.equal(scopedRetrievalFingerprint(amendment), amendment.integritySha256);
  });

  it("blocks the real pending amendment before the fetch callback", () => {
    let fetchCalls = 0;
    assert.throws(() => authorizeFinageChunkBeforeFetch({
      basePolicy: policy,
      amendment,
      accountPreflight: verifiedAccount,
      request: baseRequest,
      fetch: () => { fetchCalls += 1; return "never"; },
    }), /SCOPED_AMENDMENT_NOT_ACTIVE/);
    assert.equal(fetchCalls, 0);
  });

  it("requires verified no-charge entitlement and quota before fetch", () => {
    let fetchCalls = 0;
    assert.throws(() => authorizeFinageChunkBeforeFetch({
      basePolicy: policy,
      amendment: approvedSyntheticAmendment(),
      accountPreflight: { ...verifiedAccount, additionalCharges: "UNKNOWN" },
      request: baseRequest,
      fetch: () => { fetchCalls += 1; return "never"; },
    }), /ACCOUNT_PREFLIGHT_REQUIRED/);
    assert.equal(fetchCalls, 0);
  });

  it("requires the exact provider, instrument and resolution", () => {
    const active = approvedSyntheticAmendment();
    for (const [request, error] of [
      [{ ...baseRequest, provider: "OTHER" }, /PROVIDER_NOT_AUTHORIZED/],
      [{ ...baseRequest, instrument: "BTCUSD" }, /INSTRUMENT_NOT_AUTHORIZED/],
      [{ ...baseRequest, resolution: "M5" }, /RESOLUTION_NOT_AUTHORIZED/],
    ] as const) {
      let fetchCalls = 0;
      assert.throws(() => authorizeFinageChunkBeforeFetch({
        basePolicy: policy, amendment: active, accountPreflight: verifiedAccount, request,
        fetch: () => { fetchCalls += 1; return null; },
      }), error);
      assert.equal(fetchCalls, 0);
    }
  });

  it("rejects contaminated or unlisted intervals and enforces cutoff", () => {
    const active = approvedSyntheticAmendment();
    const badRequests = [
      [{ ...baseRequest, segmentId: "2026-05", startInclusive: "2026-05-01T00:00:00Z", endExclusive: "2026-05-06T00:00:00Z" }, /SEGMENT_NOT_AUTHORIZED/],
      [{ ...baseRequest, startInclusive: "2025-01-30T00:00:00Z", endExclusive: "2025-02-04T00:00:00Z" }, /REQUEST_BOUNDARY_INVALID/],
      [{ ...baseRequest, segmentId: "2026-12", startInclusive: "2026-12-25T00:00:00Z", endExclusive: "2026-12-31T00:00:00Z" }, /REQUEST_BOUNDARY_INVALID/],
    ] as const;
    for (const [request, error] of badRequests) {
      let fetchCalls = 0;
      assert.throws(() => authorizeFinageChunkBeforeFetch({
        basePolicy: policy, amendment: active, accountPreflight: verifiedAccount, request,
        fetch: () => { fetchCalls += 1; return null; },
      }), error);
      assert.equal(fetchCalls, 0);
    }
  });

  it("enforces the per-request range and total API-call budget", () => {
    const active = approvedSyntheticAmendment();
    const cases = [
      [{ ...baseRequest, endExclusive: "2025-01-07T00:00:00Z" }, /REQUEST_CHUNK_TOO_LARGE/],
      [{ ...baseRequest, requestOrdinal: active.maximumApiRequests + 1 }, /REQUEST_BUDGET_EXHAUSTED/],
      [{ ...baseRequest, retryNumber: active.maxRetries + 1 }, /REQUEST_BUDGET_EXHAUSTED/],
      [baseRequest, /REQUEST_BUDGET_EXHAUSTED/],
    ] as const;
    for (const [request, error] of cases) {
      let fetchCalls = 0;
      const account = request === baseRequest ? { ...verifiedAccount, remainingRequestQuota: 0 } : verifiedAccount;
      assert.throws(() => authorizeFinageChunkBeforeFetch({
        basePolicy: policy, amendment: active, accountPreflight: account, request,
        fetch: () => { fetchCalls += 1; return null; },
      }), error);
      assert.equal(fetchCalls, 0);
    }
  });

  it("rejects an altered amendment fingerprint", () => {
    const active = approvedSyntheticAmendment();
    const altered = { ...active, maximumApiRequests: active.maximumApiRequests + 1 };
    let fetchCalls = 0;
    assert.throws(() => authorizeFinageChunkBeforeFetch({
      basePolicy: policy, amendment: altered, accountPreflight: verifiedAccount, request: baseRequest,
      fetch: () => { fetchCalls += 1; return null; },
    }), /SCOPED_AMENDMENT_INTEGRITY_FAILURE/);
    assert.equal(fetchCalls, 0);
  });

  it("allows only an exact bounded synthetic request after all hypothetical gates pass", () => {
    const active = approvedSyntheticAmendment();
    const result = authorizeFinageChunkBeforeFetch({
      basePolicy: policy,
      amendment: active,
      accountPreflight: verifiedAccount,
      request: baseRequest,
      fetch: () => "synthetic-fetch-sentinel",
    });
    assert.equal(result, "synthetic-fetch-sentinel");
  });

  it("wires the current pending amendment in front of the existing Finage fetch adapter", async () => {
    let providerCalls = 0;
    await assert.rejects(() => fetchAuthorizedFinageM1Chunk({
      basePolicy: policy,
      amendment,
      accountPreflight: verifiedAccount,
      request: baseRequest,
      apiKey: "fixture-only-not-a-credential",
      fetcher: async () => { providerCalls += 1; return []; },
    }), /SCOPED_AMENDMENT_NOT_ACTIVE/);
    assert.equal(providerCalls, 0);
  });

  it("maps an exact exclusive UTC end to the prior inclusive calendar day", async () => {
    const active = approvedSyntheticAmendment();
    const calls: Array<[string, string, string]> = [];
    await fetchAuthorizedFinageM1Chunk({
      basePolicy: policy,
      amendment: active,
      accountPreflight: verifiedAccount,
      request: baseRequest,
      apiKey: "fixture-only-not-a-credential",
      fetcher: async (instrument, from, to) => {
        calls.push([instrument, from, to]);
        return [];
      },
    });
    assert.deepEqual(calls, [["XAUUSD", "2025-01-01", "2025-01-05"]]);
  });

  it("quarantines synthetic out-of-range response metadata without releasing rows", async () => {
    const active = approvedSyntheticAmendment();
    const quarantines: unknown[] = [];
    await assert.rejects(() => fetchAuthorizedFinageM1Chunk({
      basePolicy: policy,
      amendment: active,
      accountPreflight: verifiedAccount,
      request: baseRequest,
      apiKey: "fixture-only-not-a-credential",
      fetcher: async () => [{
        time: Date.parse("2025-01-06T00:00:00Z"),
        open: 1, high: 1, low: 1, close: 1, volume: 0,
      }],
      onQuarantine: (record) => quarantines.push(record),
    }), /FINAGE_RESPONSE_OUT_OF_RANGE_QUARANTINED/);
    assert.equal(quarantines.length, 1);
    assert.deepEqual(quarantines[0], {
      reason: "OUT_OF_RANGE_RESPONSE",
      segmentId: "2025-01",
      requestOrdinal: 1,
      responseRowCount: 1,
      outOfRangeRowCount: 1,
    });
  });
});
