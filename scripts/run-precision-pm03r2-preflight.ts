import fs from "node:fs";
import path from "node:path";
import type { PrecisionAuthorizationPolicy } from "../src/core/precision/authorization";
import {
  authorizeFinageChunkBeforeFetch,
  ScopedRetrievalError,
  type FinageAccountPreflight,
  type FinageChunkRequest,
  type ScopedRetrievalAuthorization,
} from "../src/core/precision/pm03r2-acquisition";

const root = process.cwd();
const policy = JSON.parse(fs.readFileSync(path.join(root, "data/audit/precision/pm02a/09_DATA_AUTHORIZATION_POLICY.json"), "utf8")) as PrecisionAuthorizationPolicy;
const amendment = JSON.parse(fs.readFileSync(path.join(root, "data/audit/precision/pm03r2/SCOPED_RETRIEVAL_AUTHORIZATION.json"), "utf8")) as ScopedRetrievalAuthorization;
const accountPreflight: FinageAccountPreflight = {
  accountAvailable: false,
  historicalXauM1Entitlement: "UNKNOWN",
  additionalCharges: "UNKNOWN",
  quota: "UNKNOWN",
  remainingRequestQuota: 0,
  dateBoundarySemantics: "UNKNOWN",
};
const request: FinageChunkRequest = {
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

try {
  authorizeFinageChunkBeforeFetch({
    basePolicy: policy,
    amendment,
    accountPreflight,
    request,
    fetch: () => { throw new Error("PM03R2_PREFLIGHT_MUST_NOT_FETCH"); },
  });
  throw new Error("PM03R2_EXPECTED_GATE_BLOCK");
} catch (error) {
  if (!(error instanceof ScopedRetrievalError)) throw error;
  console.log(JSON.stringify({
    phase: "PM-03R2",
    acquisitionStatus: "BLOCKED_BEFORE_PROVIDER_REQUEST",
    reason: error.code,
    providerRequests: 0,
    amendmentActive: false,
    accountPreflight: "NOT_VERIFIED",
  }));
}
