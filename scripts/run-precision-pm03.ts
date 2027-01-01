import fs from "node:fs";
import path from "node:path";
import {
  loadCurrentPrecisionM1Partition,
  PrecisionM1LoadError,
} from "../src/core/precision/pm03-loader";
import type { PrecisionAuthorizationPolicy } from "../src/core/precision/authorization";

const policyPath = path.join(process.cwd(), "data/audit/precision/pm02a/09_DATA_AUTHORIZATION_POLICY.json");
const policy = JSON.parse(fs.readFileSync(policyPath, "utf8")) as PrecisionAuthorizationPolicy;

try {
  loadCurrentPrecisionM1Partition({
    policy,
    index: null,
    reader: { readByteRange: () => { throw new Error("PM03_READER_MUST_NOT_BE_CALLED"); } },
  });
  throw new Error("PM03_EXPECTED_FAIL_CLOSED_DATA_GATE");
} catch (error) {
  if (!(error instanceof PrecisionM1LoadError) || error.code !== "PRECISION_PARTITION_INDEX_UNAVAILABLE") throw error;
  console.log(JSON.stringify({
    phase: "PM-03",
    status: "BLOCKED_BEFORE_MARKET_DATA_READ",
    verdict: "D_DATA_OR_EXECUTION_MODEL_INSUFFICIENT",
    reason: error.code,
    dataReaderInvocations: 0,
    reservedDataAccessed: false,
  }));
}
