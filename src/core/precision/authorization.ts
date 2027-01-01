import { createHash } from "node:crypto";

export type PrecisionProvenanceClass = "ELIGIBLE_UNSEEN" | "CONTAMINATED" | "UNKNOWN_PROVENANCE" | "UNAVAILABLE" | "PROHIBITED";
export type PrecisionDataPurpose = "DEVELOPMENT" | "INDEPENDENT_VALIDATION";

export interface PrecisionAuthorizationPolicy {
  readonly version: string;
  readonly cutoffExclusive: string;
  readonly approvedDevelopmentMonths: readonly string[];
  readonly approvedDevelopmentRanges: readonly { readonly startInclusive: string; readonly endExclusive: string }[];
  readonly reservedCandidates: Readonly<Record<string, {
    readonly classification: PrecisionProvenanceClass;
    readonly secondaryAvailability: string;
    readonly evidenceStatus: string;
  }>>;
  readonly integritySha256: string;
}

export interface PrecisionDataRequest {
  readonly purpose: PrecisionDataPurpose;
  readonly evaluationMonths: readonly string[];
  readonly warmupMonths: readonly string[];
  readonly segmentIds: readonly string[];
  readonly warmupSegmentId: string;
  readonly evaluationSegmentId: string;
  readonly observationTimesMs: readonly number[];
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).filter((key) => key !== "integritySha256").sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function authorizationPolicyFingerprint(policy: Omit<PrecisionAuthorizationPolicy, "integritySha256"> | PrecisionAuthorizationPolicy): string {
  return createHash("sha256").update(canonical(policy)).digest("hex");
}

export function verifyAuthorizationPolicy(policy: PrecisionAuthorizationPolicy): boolean {
  return /^[a-f0-9]{64}$/.test(policy.integritySha256) && authorizationPolicyFingerprint(policy) === policy.integritySha256;
}

export function assertPrecisionDataRequest(policy: PrecisionAuthorizationPolicy, request: PrecisionDataRequest): void {
  if (!verifyAuthorizationPolicy(policy)) throw new Error("AUTHORIZATION_POLICY_INTEGRITY_FAILURE");
  const cutoff = Date.parse(policy.cutoffExclusive);
  if (!Number.isFinite(cutoff)) throw new Error("AUTHORIZATION_POLICY_CUTOFF_INVALID");
  if (request.observationTimesMs.some((time) => !Number.isFinite(time) || time >= cutoff)) {
    throw new Error("SEALED_CUTOFF_VIOLATION");
  }
  if (request.segmentIds.length !== 1) throw new Error("SEGMENT_BRIDGING_DENIED");
  if (request.warmupSegmentId !== request.evaluationSegmentId) throw new Error("CROSS_BOUNDARY_WARMUP_DENIED");
  if (request.evaluationMonths.length === 0 || new Set(request.evaluationMonths).size !== request.evaluationMonths.length) {
    throw new Error("INVALID_EVALUATION_MONTHS");
  }
  const evalAuthFlags = request.evaluationMonths.map((month) => policy.approvedDevelopmentMonths.includes(month));
  const allMonths = [...request.evaluationMonths, ...request.warmupMonths];
  const authFlags = allMonths.map((month) => policy.approvedDevelopmentMonths.includes(month));
  if (evalAuthFlags.some(Boolean) && evalAuthFlags.some((flag) => !flag)) throw new Error("MIXED_AUTHORIZATION_INPUTS");
  if (authFlags.some(Boolean) && authFlags.some((flag) => !flag)) throw new Error("MIXED_AUTHORIZATION_INPUTS");

  if (request.purpose === "DEVELOPMENT") {
    if (allMonths.some((month) => !policy.approvedDevelopmentMonths.includes(month))) throw new Error("UNAUTHORIZED_PERIOD_DENIED");
    const ranges = policy.approvedDevelopmentRanges.map((range) => [Date.parse(range.startInclusive), Date.parse(range.endExclusive)] as const);
    if (ranges.some(([start, end]) => !Number.isFinite(start) || !Number.isFinite(end) || end <= start)) throw new Error("AUTHORIZATION_POLICY_RANGE_INVALID");
    if (request.observationTimesMs.some((time) => !ranges.some(([start, end]) => time >= start && time < end))) {
      throw new Error("UNAUTHORIZED_PERIOD_DENIED");
    }
    return;
  }

  if (evalAuthFlags.some(Boolean)) throw new Error("MIXED_AUTHORIZATION_INPUTS");
  const candidates = request.evaluationMonths.map((month) => policy.reservedCandidates[month]);
  if (candidates.some((candidate) => !candidate)) throw new Error("MISSING_PROVENANCE_DENIED");
  const classifications = candidates.map((candidate) => candidate!.classification);
  if (classifications.includes("PROHIBITED")) throw new Error("PROHIBITED_PERIOD_DENIED");
  if (classifications.includes("CONTAMINATED")) throw new Error("CONTAMINATED_PERIOD_DENIED");
  if (classifications.includes("UNAVAILABLE")) throw new Error("UNAVAILABLE_PERIOD_DENIED");
  if (classifications.includes("UNKNOWN_PROVENANCE")) throw new Error("UNKNOWN_PROVENANCE_DENIED");
  if (classifications.some((classification) => classification !== "ELIGIBLE_UNSEEN")) throw new Error("UNAUTHORIZED_PERIOD_DENIED");
  if (request.warmupMonths.some((month) => !policy.approvedDevelopmentMonths.includes(month))) {
    throw new Error("UNAUTHORIZED_WARMUP_DENIED");
  }
  if (request.observationTimesMs.some((time) => !request.evaluationMonths.includes(new Date(time).toISOString().slice(0, 7)))) {
    throw new Error("UNAUTHORIZED_WARMUP_DENIED");
  }
}

export function authorizeBeforeLoad<T>(policy: PrecisionAuthorizationPolicy, request: PrecisionDataRequest, load: () => T): T {
  assertPrecisionDataRequest(policy, request);
  return load();
}

export interface TimestampedFeatureRow {
  readonly observedAtMs: number;
  readonly [key: string]: unknown;
}

export function runCausalFeatureAt<T extends TimestampedFeatureRow, R>(
  rows: readonly T[],
  decisionAtMs: number,
  featureBuilder: (causalRows: readonly Omit<T, never>[]) => R,
  outcomeKeys: ReadonlySet<string>,
): R {
  if (!Number.isFinite(decisionAtMs)) throw new Error("INVALID_DECISION_TIMESTAMP");
  const prefix = rows.filter((row) => row.observedAtMs <= decisionAtMs).map((row) => {
    const safe: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      if (outcomeKeys.has(key)) continue;
      safe[key] = value;
    }
    return Object.freeze(safe) as Omit<T, never>;
  });
  return featureBuilder(Object.freeze(prefix));
}

export function assertFeatureTimesCausal(featureTimesMs: readonly number[], decisionAtMs: number): void {
  if (!Number.isFinite(decisionAtMs) || featureTimesMs.some((time) => !Number.isFinite(time) || time > decisionAtMs)) {
    throw new Error("FUTURE_FEATURE_TIMESTAMP_DENIED");
  }
}

export function assertPrefixInvariant<T extends TimestampedFeatureRow, R>(
  rows: readonly T[],
  decisionAtMs: number,
  featureBuilder: (causalRows: readonly Omit<T, never>[]) => R,
  outcomeKeys: ReadonlySet<string>,
): void {
  const prefixOnly = runCausalFeatureAt(rows.filter((row) => row.observedAtMs <= decisionAtMs), decisionAtMs, featureBuilder, outcomeKeys);
  const fullInput = runCausalFeatureAt(rows, decisionAtMs, featureBuilder, outcomeKeys);
  if (JSON.stringify(prefixOnly) !== JSON.stringify(fullInput)) throw new Error("PREFIX_INVARIANCE_FAILURE");
}
