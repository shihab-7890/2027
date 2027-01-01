import { createHash } from "node:crypto";
import {
  assertPrecisionDataRequest,
  authorizationPolicyFingerprint,
  verifyAuthorizationPolicy,
  type PrecisionAuthorizationPolicy,
} from "./authorization";

export interface ScopedRetrievalSegment {
  readonly segmentId: string;
  readonly startInclusive: string;
  readonly endExclusive: string;
}

export interface ScopedRetrievalAuthorization {
  readonly version: "PM03R2-SCOPED-FINAGE-1";
  readonly parentPolicyVersion: string;
  readonly parentPolicyFingerprint: string;
  readonly provider: "FINAGE";
  readonly instrument: "XAUUSD";
  readonly resolution: "M1";
  readonly purpose: "DEVELOPMENT_ONLY_NOT_INDEPENDENTLY_VALIDATED";
  readonly cutoffExclusive: string;
  readonly permittedSegments: readonly ScopedRetrievalSegment[];
  readonly maximumAdditionalChargeUsd: 0;
  readonly maximumApiRequests: number;
  readonly maxRequestDays: number;
  readonly maxRetries: number;
  readonly storageRoot: string;
  readonly acquisitionImplementation: string;
  readonly ownerApprovalReference: string;
  readonly activationStatus: "PENDING_INDEPENDENT_REVIEW" | "ACTIVE";
  readonly active: boolean;
  readonly reviewer: {
    readonly status: "PENDING" | "APPROVED";
    readonly reviewerRole: "INDEPENDENT_TRUSTED_REVIEWER" | null;
    readonly reviewerId: string | null;
    readonly reviewedAt: string | null;
    readonly decisionSha256: string | null;
  };
  readonly accountPreflightStatus: "NOT_VERIFIED" | "VERIFIED_NO_ADDITIONAL_CHARGE";
  readonly integritySha256: string;
}

export interface FinageChunkRequest {
  readonly provider: string;
  readonly instrument: string;
  readonly resolution: string;
  readonly segmentId: string;
  readonly startInclusive: string;
  readonly endExclusive: string;
  readonly requestedAdditionalChargeUsd: number;
  readonly requestOrdinal: number;
  readonly retryNumber: number;
}

export interface FinageAccountPreflight {
  readonly accountAvailable: boolean;
  readonly historicalXauM1Entitlement: "VERIFIED" | "UNKNOWN" | "DENIED";
  readonly additionalCharges: "VERIFIED_NONE" | "UNKNOWN" | "CHARGED";
  readonly quota: "SUFFICIENT" | "UNKNOWN" | "INSUFFICIENT";
  readonly remainingRequestQuota: number;
  readonly dateBoundarySemantics: "VERIFIED" | "UNKNOWN";
}

export type ScopedRetrievalErrorCode =
  | "BASE_POLICY_INTEGRITY_FAILURE"
  | "BASE_POLICY_FINGERPRINT_MISMATCH"
  | "SCOPED_AMENDMENT_INTEGRITY_FAILURE"
  | "SCOPED_AMENDMENT_NOT_ACTIVE"
  | "INDEPENDENT_REVIEW_REQUIRED"
  | "ACCOUNT_PREFLIGHT_REQUIRED"
  | "PROVIDER_NOT_AUTHORIZED"
  | "INSTRUMENT_NOT_AUTHORIZED"
  | "RESOLUTION_NOT_AUTHORIZED"
  | "SEGMENT_NOT_AUTHORIZED"
  | "REQUEST_BOUNDARY_INVALID"
  | "REQUEST_CHUNK_TOO_LARGE"
  | "REQUEST_BUDGET_EXHAUSTED"
  | "ADDITIONAL_CHARGE_NOT_ALLOWED"
  | "SCOPED_REQUEST_POLICY_DENIED";

export class ScopedRetrievalError extends Error {
  constructor(readonly code: ScopedRetrievalErrorCode) {
    super(code);
    this.name = "ScopedRetrievalError";
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return "{" + Object.keys(object)
      .filter((key) => key !== "integritySha256")
      .sort()
      .map((key) => JSON.stringify(key) + ":" + canonical(object[key]))
      .join(",") + "}";
  }
  return JSON.stringify(value);
}

export function scopedRetrievalFingerprint(amendment: Omit<ScopedRetrievalAuthorization, "integritySha256"> | ScopedRetrievalAuthorization): string {
  return createHash("sha256").update(canonical(amendment)).digest("hex");
}

function requestMonth(start: number): string {
  return new Date(start).toISOString().slice(0, 7);
}

function isCanonicalUtc(value: string, milliseconds: number): boolean {
  const canonicalValue = new Date(milliseconds).toISOString();
  return value === canonicalValue || value === canonicalValue.replace(".000Z", "Z");
}

/** Calls fetch only after policy, scoped amendment, review and account gates pass. */
export function authorizeFinageChunkBeforeFetch<T>(input: {
  readonly basePolicy: PrecisionAuthorizationPolicy;
  readonly amendment: ScopedRetrievalAuthorization;
  readonly accountPreflight: FinageAccountPreflight;
  readonly request: FinageChunkRequest;
  readonly fetch: () => T;
}): T {
  const { basePolicy, amendment, accountPreflight, request, fetch } = input;
  if (!verifyAuthorizationPolicy(basePolicy)) throw new ScopedRetrievalError("BASE_POLICY_INTEGRITY_FAILURE");
  if (authorizationPolicyFingerprint(basePolicy) !== amendment.parentPolicyFingerprint || basePolicy.version !== amendment.parentPolicyVersion) {
    throw new ScopedRetrievalError("BASE_POLICY_FINGERPRINT_MISMATCH");
  }
  if (!/^[a-f0-9]{64}$/.test(amendment.integritySha256) || scopedRetrievalFingerprint(amendment) !== amendment.integritySha256) {
    throw new ScopedRetrievalError("SCOPED_AMENDMENT_INTEGRITY_FAILURE");
  }
  if (amendment.activationStatus !== "ACTIVE" || amendment.active !== true) {
    throw new ScopedRetrievalError("SCOPED_AMENDMENT_NOT_ACTIVE");
  }
  if (
    amendment.reviewer.status !== "APPROVED" ||
    amendment.reviewer.reviewerRole !== "INDEPENDENT_TRUSTED_REVIEWER" ||
    !amendment.reviewer.reviewerId?.trim() ||
    !amendment.reviewer.reviewedAt ||
    !/^[a-f0-9]{64}$/.test(amendment.reviewer.decisionSha256 ?? "")
  ) throw new ScopedRetrievalError("INDEPENDENT_REVIEW_REQUIRED");
  if (
    amendment.accountPreflightStatus !== "VERIFIED_NO_ADDITIONAL_CHARGE" ||
    !accountPreflight.accountAvailable ||
    accountPreflight.historicalXauM1Entitlement !== "VERIFIED" ||
    accountPreflight.additionalCharges !== "VERIFIED_NONE" ||
    accountPreflight.quota !== "SUFFICIENT" ||
    !Number.isSafeInteger(accountPreflight.remainingRequestQuota) ||
    accountPreflight.dateBoundarySemantics !== "VERIFIED"
  ) throw new ScopedRetrievalError("ACCOUNT_PREFLIGHT_REQUIRED");
  if (request.provider !== amendment.provider) throw new ScopedRetrievalError("PROVIDER_NOT_AUTHORIZED");
  if (request.instrument !== amendment.instrument) throw new ScopedRetrievalError("INSTRUMENT_NOT_AUTHORIZED");
  if (request.resolution !== amendment.resolution) throw new ScopedRetrievalError("RESOLUTION_NOT_AUTHORIZED");
  if (request.requestedAdditionalChargeUsd !== 0 || amendment.maximumAdditionalChargeUsd !== 0) {
    throw new ScopedRetrievalError("ADDITIONAL_CHARGE_NOT_ALLOWED");
  }
  if (!Number.isSafeInteger(request.requestOrdinal) || request.requestOrdinal < 1 || request.requestOrdinal > amendment.maximumApiRequests) {
    throw new ScopedRetrievalError("REQUEST_BUDGET_EXHAUSTED");
  }
  if (
    !Number.isSafeInteger(accountPreflight.remainingRequestQuota) ||
    accountPreflight.remainingRequestQuota < amendment.maximumApiRequests - request.requestOrdinal + 1
  ) throw new ScopedRetrievalError("REQUEST_BUDGET_EXHAUSTED");
  if (!Number.isSafeInteger(request.retryNumber) || request.retryNumber < 0 || request.retryNumber > amendment.maxRetries) {
    throw new ScopedRetrievalError("REQUEST_BUDGET_EXHAUSTED");
  }

  const segment = amendment.permittedSegments.find((item) => item.segmentId === request.segmentId);
  if (!segment) throw new ScopedRetrievalError("SEGMENT_NOT_AUTHORIZED");
  const segmentStart = Date.parse(segment.startInclusive);
  const segmentEnd = Date.parse(segment.endExclusive);
  const start = Date.parse(request.startInclusive);
  const end = Date.parse(request.endExclusive);
  if (
    !Number.isFinite(segmentStart) || !Number.isFinite(segmentEnd) || segmentEnd <= segmentStart ||
    !Number.isFinite(start) || !Number.isFinite(end) || end <= start ||
    start < segmentStart || end > segmentEnd ||
    !isCanonicalUtc(request.startInclusive, start) ||
    !isCanonicalUtc(request.endExclusive, end) ||
    end > Date.parse(amendment.cutoffExclusive)
  ) throw new ScopedRetrievalError("REQUEST_BOUNDARY_INVALID");
  if ((end - start) / 86_400_000 > amendment.maxRequestDays) throw new ScopedRetrievalError("REQUEST_CHUNK_TOO_LARGE");

  const segmentMonth = requestMonth(segmentStart);
  const evaluationRange = basePolicy.approvedDevelopmentRanges.some((range) =>
    segmentStart >= Date.parse(range.startInclusive) &&
    segmentEnd <= Date.parse(range.endExclusive) &&
    range.startInclusive <= segment.startInclusive &&
    range.endExclusive >= segment.endExclusive
  );
  if (!evaluationRange || !basePolicy.approvedDevelopmentMonths.includes(segmentMonth)) {
    throw new ScopedRetrievalError("SCOPED_REQUEST_POLICY_DENIED");
  }

  try {
    assertPrecisionDataRequest(basePolicy, {
      purpose: "DEVELOPMENT",
      evaluationMonths: [requestMonth(start)],
      warmupMonths: [],
      segmentIds: [request.segmentId],
      warmupSegmentId: request.segmentId,
      evaluationSegmentId: request.segmentId,
      observationTimesMs: [start, end - 1],
    });
  } catch {
    throw new ScopedRetrievalError("SCOPED_REQUEST_POLICY_DENIED");
  }
  return fetch();
}
