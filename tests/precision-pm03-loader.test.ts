import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import type { PrecisionAuthorizationPolicy } from "../src/core/precision/authorization";
import {
  PM03_CURRENT_M1_SOURCE,
  loadCurrentPrecisionM1Partition,
  loadPrecisionM1Partition,
  precisionM1PartitionIndexFingerprint,
  type PrecisionM1PartitionIndex,
} from "../src/core/precision/pm03-loader";

const root = process.cwd();
const policy = JSON.parse(fs.readFileSync(path.join(root, "data/audit/precision/pm02a/09_DATA_AUTHORIZATION_POLICY.json"), "utf8")) as PrecisionAuthorizationPolicy;
const devSource = {
  instrument: "XAUUSD" as const,
  provider: "synthetic metadata fixture",
  datasetId: "synthetic-index-fixture",
  sourcePath: "synthetic/metadata-only",
  sourceFingerprint: "a".repeat(64),
  trustedPartitionIndexSha256: "",
};

function index(overrides: Partial<Omit<PrecisionM1PartitionIndex, "indexSha256">> = {}): PrecisionM1PartitionIndex {
  const unsigned = {
    version: "PM03-M1-PARTITIONS-1" as const,
    instrument: "XAUUSD" as const,
    datasetId: devSource.datasetId,
    sourcePath: devSource.sourcePath,
    sourceFingerprint: devSource.sourceFingerprint,
    evaluationMonths: ["2026-01"],
    warmupMonths: [],
    segmentIds: ["segment-2026-01"],
    warmupSegmentId: "segment-2026-01",
    evaluationSegmentId: "segment-2026-01",
    firstObservedAtMs: Date.parse("2026-01-02T00:00:00Z"),
    lastObservedAtMs: Date.parse("2026-01-03T00:00:00Z"),
    byteStart: 100,
    byteEndExclusive: 200,
    ...overrides,
  };
  return { ...unsigned, indexSha256: precisionM1PartitionIndexFingerprint(unsigned) };
}

function trustedFixture() {
  const candidate = index();
  const source = { ...devSource, trustedPartitionIndexSha256: candidate.indexSha256 };
  return { source, index: candidate };
}

describe("PM-03 actual M1 loader boundary", () => {
  it("rejects the configured mixed source when no trusted partition index exists before byte access", () => {
    let readerCalls = 0;
    assert.throws(() => loadCurrentPrecisionM1Partition({
      policy,
      index: null,
      reader: { readByteRange: () => { readerCalls += 1; return "never"; } },
    }), /PRECISION_PARTITION_INDEX_UNAVAILABLE/);
    assert.equal(readerCalls, 0);
  });

  it("rejects a contaminated request in the actual loader before its byte reader", () => {
    const reservedIndex = index({
      datasetId: PM03_CURRENT_M1_SOURCE.datasetId,
      sourcePath: PM03_CURRENT_M1_SOURCE.sourcePath,
      sourceFingerprint: PM03_CURRENT_M1_SOURCE.sourceFingerprint,
      evaluationMonths: ["2026-05"],
      segmentIds: ["reserved-2026-05"],
      warmupSegmentId: "reserved-2026-05",
      evaluationSegmentId: "reserved-2026-05",
      firstObservedAtMs: Date.parse("2026-05-02T00:00:00Z"),
      lastObservedAtMs: Date.parse("2026-05-03T00:00:00Z"),
    });
    let readerCalls = 0;
    assert.throws(() => loadCurrentPrecisionM1Partition({
      policy,
      index: reservedIndex,
      reader: { readByteRange: () => { readerCalls += 1; return "never"; } },
    }), /UNAUTHORIZED_PERIOD_DENIED|CONTAMINATED_PERIOD_DENIED/);
    assert.equal(readerCalls, 0);
  });

  it("rejects an otherwise authorized partition of the configured source because no trusted index hash exists", () => {
    const partition = index({
      datasetId: PM03_CURRENT_M1_SOURCE.datasetId,
      sourcePath: PM03_CURRENT_M1_SOURCE.sourcePath,
      sourceFingerprint: PM03_CURRENT_M1_SOURCE.sourceFingerprint,
    });
    let readerCalls = 0;
    assert.throws(() => loadCurrentPrecisionM1Partition({
      policy,
      index: partition,
      reader: { readByteRange: () => { readerCalls += 1; return null; } },
    }), /PRECISION_PARTITION_INDEX_UNTRUSTED/);
    assert.equal(readerCalls, 0);
  });

  it("reads only an allowlisted byte range after verified policy and index metadata", () => {
    const { source, index: partition } = trustedFixture();
    const calls: Array<[string, number, number]> = [];
    const result = loadPrecisionM1Partition({
      policy,
      source,
      index: partition,
      reader: { readByteRange: (file, start, end) => { calls.push([file, start, end]); return "synthetic metadata-path result"; } },
    });
    assert.equal(result, "synthetic metadata-path result");
    assert.deepEqual(calls, [[source.sourcePath, partition.byteStart, partition.byteEndExclusive]]);
  });

  it("rejects an unapproved or altered partition index before reading", () => {
    const { source, index: partition } = trustedFixture();
    const calls: number[] = [];
    const changed = { ...partition, byteEndExclusive: partition.byteEndExclusive + 1 };
    assert.throws(() => loadPrecisionM1Partition({
      policy,
      source,
      index: changed,
      reader: { readByteRange: () => { calls.push(1); return null; } },
    }), /PRECISION_PARTITION_INDEX_FINGERPRINT_MISMATCH/);
    assert.equal(calls.length, 0);
  });

  it("rejects cross-segment warmup before reading", () => {
    const bad = index({
      warmupMonths: ["2025-12"],
      warmupSegmentId: "previous-segment",
    });
    const source = { ...devSource, trustedPartitionIndexSha256: bad.indexSha256 };
    let readerCalls = 0;
    assert.throws(() => loadPrecisionM1Partition({
      policy,
      source,
      index: bad,
      reader: { readByteRange: () => { readerCalls += 1; return null; } },
    }), /CROSS_BOUNDARY_WARMUP_DENIED/);
    assert.equal(readerCalls, 0);
  });
});
