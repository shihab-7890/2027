import { createHash } from "node:crypto";
import {
  authorizeBeforeLoad,
  type PrecisionAuthorizationPolicy,
  type PrecisionDataRequest,
} from "./authorization";

/**
 * Metadata from the PM-02A source inventory. The source is a flat mixed-period
 * CSV and has no allowlisted, independently verified byte-range index.
 */
export const PM03_CURRENT_M1_SOURCE = Object.freeze({
  instrument: "XAUUSD" as const,
  provider: "Finage historical export (per existing manifests)",
  datasetId: "phase10c-11-source-data-02-raw-1m-candles",
  sourcePath: "data/audit/phase10c-11/source-data/02_RAW_1M_CANDLES.csv",
  sourceFingerprint: "321c6cf67f9069d617472ff498224846a827031f6925f0b706a3d4f8676ffe80",
  trustedPartitionIndexSha256: null as string | null,
});

export interface PrecisionM1PartitionIndex {
  readonly version: "PM03-M1-PARTITIONS-1";
  readonly instrument: "XAUUSD";
  readonly datasetId: string;
  readonly sourcePath: string;
  readonly sourceFingerprint: string;
  readonly evaluationMonths: readonly string[];
  readonly warmupMonths: readonly string[];
  readonly segmentIds: readonly string[];
  readonly warmupSegmentId: string;
  readonly evaluationSegmentId: string;
  readonly firstObservedAtMs: number;
  readonly lastObservedAtMs: number;
  readonly byteStart: number;
  readonly byteEndExclusive: number;
  readonly indexSha256: string;
}

export interface PrecisionM1ByteRangeReader<T> {
  readByteRange(sourcePath: string, byteStart: number, byteEndExclusive: number): T;
}

export type PrecisionM1LoadErrorCode =
  | "PRECISION_PARTITION_INDEX_UNAVAILABLE"
  | "PRECISION_PARTITION_INDEX_UNTRUSTED"
  | "PRECISION_PARTITION_SOURCE_IDENTITY_MISMATCH"
  | "PRECISION_PARTITION_BOUNDS_INVALID"
  | "PRECISION_PARTITION_INDEX_FINGERPRINT_MISMATCH";

export class PrecisionM1LoadError extends Error {
  constructor(readonly code: PrecisionM1LoadErrorCode) {
    super(code);
    this.name = "PrecisionM1LoadError";
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).filter((key) => key !== "indexSha256").sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function precisionM1PartitionIndexFingerprint(index: Omit<PrecisionM1PartitionIndex, "indexSha256"> | PrecisionM1PartitionIndex): string {
  return createHash("sha256").update(canonical(index)).digest("hex");
}

function requestFromIndex(index: PrecisionM1PartitionIndex): PrecisionDataRequest {
  return {
    purpose: "DEVELOPMENT",
    evaluationMonths: index.evaluationMonths,
    warmupMonths: index.warmupMonths,
    segmentIds: index.segmentIds,
    warmupSegmentId: index.warmupSegmentId,
    evaluationSegmentId: index.evaluationSegmentId,
    observationTimesMs: index.firstObservedAtMs === index.lastObservedAtMs
      ? [index.firstObservedAtMs]
      : [index.firstObservedAtMs, index.lastObservedAtMs],
  };
}

/**
 * PM-03's only market-data read boundary. Authorization is checked before the
 * range reader callback. This checks metadata and an allowlisted index; it is
 * not a filesystem sandbox and does not constrain unrelated processes.
 */
export function loadPrecisionM1Partition<T>(input: {
  readonly policy: PrecisionAuthorizationPolicy;
  readonly source: typeof PM03_CURRENT_M1_SOURCE | {
    readonly instrument: "XAUUSD";
    readonly provider: string;
    readonly datasetId: string;
    readonly sourcePath: string;
    readonly sourceFingerprint: string;
    readonly trustedPartitionIndexSha256: string | null;
  };
  readonly index: PrecisionM1PartitionIndex | null;
  readonly reader: PrecisionM1ByteRangeReader<T>;
}): T {
  const { policy, source, index, reader } = input;
  if (!index) throw new PrecisionM1LoadError("PRECISION_PARTITION_INDEX_UNAVAILABLE");

  return authorizeBeforeLoad(policy, requestFromIndex(index), () => {
    if (
      index.instrument !== source.instrument ||
      index.datasetId !== source.datasetId ||
      index.sourcePath !== source.sourcePath ||
      index.sourceFingerprint !== source.sourceFingerprint
    ) throw new PrecisionM1LoadError("PRECISION_PARTITION_SOURCE_IDENTITY_MISMATCH");

    if (
      !Number.isSafeInteger(index.byteStart) ||
      !Number.isSafeInteger(index.byteEndExclusive) ||
      index.byteStart < 0 ||
      index.byteEndExclusive <= index.byteStart ||
      !Number.isFinite(index.firstObservedAtMs) ||
      !Number.isFinite(index.lastObservedAtMs) ||
      index.lastObservedAtMs < index.firstObservedAtMs
    ) throw new PrecisionM1LoadError("PRECISION_PARTITION_BOUNDS_INVALID");

    if (!source.trustedPartitionIndexSha256) {
      throw new PrecisionM1LoadError("PRECISION_PARTITION_INDEX_UNTRUSTED");
    }
    const actualIndexHash = precisionM1PartitionIndexFingerprint(index);
    if (actualIndexHash !== source.trustedPartitionIndexSha256 || index.indexSha256 !== actualIndexHash) {
      throw new PrecisionM1LoadError("PRECISION_PARTITION_INDEX_FINGERPRINT_MISMATCH");
    }
    return reader.readByteRange(source.sourcePath, index.byteStart, index.byteEndExclusive);
  });
}

/** Uses only the PM-02A inventoried source and therefore fails closed today. */
export function loadCurrentPrecisionM1Partition<T>(input: {
  readonly policy: PrecisionAuthorizationPolicy;
  readonly index: PrecisionM1PartitionIndex | null;
  readonly reader: PrecisionM1ByteRangeReader<T>;
}): T {
  return loadPrecisionM1Partition({ ...input, source: PM03_CURRENT_M1_SOURCE });
}
