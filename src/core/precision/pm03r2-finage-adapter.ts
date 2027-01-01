import { fetchFinage1mChunk } from "../../data/finage-rest";
import type { Candle } from "../types";
import {
  authorizeFinageChunkBeforeFetch,
  type FinageAccountPreflight,
  type FinageChunkRequest,
  type ScopedRetrievalAuthorization,
} from "./pm03r2-acquisition";
import type { PrecisionAuthorizationPolicy } from "./authorization";

export type FinageM1ChunkFetcher = (
  instrument: "XAUUSD",
  fromDate: string,
  toDateInclusive: string,
  apiKey: string,
) => Promise<readonly Candle[]>;

function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The only PM-03R2 route to the existing Finage M1 fetcher. */
export async function fetchAuthorizedFinageM1Chunk(input: {
  readonly basePolicy: PrecisionAuthorizationPolicy;
  readonly amendment: ScopedRetrievalAuthorization;
  readonly accountPreflight: FinageAccountPreflight;
  readonly request: FinageChunkRequest;
  readonly apiKey: string;
  readonly fetcher?: FinageM1ChunkFetcher;
  readonly onQuarantine?: (record: {
    readonly reason: "OUT_OF_RANGE_RESPONSE";
    readonly segmentId: string;
    readonly requestOrdinal: number;
    readonly responseRowCount: number;
    readonly outOfRangeRowCount: number;
  }) => void;
}): Promise<readonly Candle[]> {
  const startMs = Date.parse(input.request.startInclusive);
  const endMs = Date.parse(input.request.endExclusive);
  if (
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    startMs % 86_400_000 !== 0 ||
    endMs % 86_400_000 !== 0 ||
    endMs <= startMs
  ) throw new Error("FINAGE_CHUNK_MUST_USE_UTC_DAY_BOUNDARIES");
  if (!input.apiKey) throw new Error("FINAGE_API_KEY_UNAVAILABLE");

  const fromDate = utcDate(startMs);
  const toDateInclusive = utcDate(endMs - 86_400_000);
  const fetcher = input.fetcher ?? fetchFinage1mChunk;
  return authorizeFinageChunkBeforeFetch({
    basePolicy: input.basePolicy,
    amendment: input.amendment,
    accountPreflight: input.accountPreflight,
    request: input.request,
    fetch: async () => {
      const rows = await fetcher("XAUUSD", fromDate, toDateInclusive, input.apiKey);
      const outOfRangeRowCount = rows.filter((row) => !Number.isFinite(row.time) || row.time < startMs || row.time >= endMs).length;
      if (outOfRangeRowCount > 0) {
        input.onQuarantine?.({
          reason: "OUT_OF_RANGE_RESPONSE",
          segmentId: input.request.segmentId,
          requestOrdinal: input.request.requestOrdinal,
          responseRowCount: rows.length,
          outOfRangeRowCount,
        });
        throw new Error("FINAGE_RESPONSE_OUT_OF_RANGE_QUARANTINED");
      }
      return rows;
    },
  });
}
