import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { Candle, Instrument } from "../core/types";
import { getDeskStore } from "../db/store";
import { loadLocalEnv } from "../lib/env";
import {
  fetchMergedFinageRange,
  MAX_DAYS_PER_CHUNK,
  mergeCanonical1mBars,
  shiftIsoDateDays,
} from "./finage-rest";

export const PILOT_MIN_BARS = 10_000;
export const PILOT_WARMUP_DAYS = 14;

export interface PilotLoadResult {
  candles: Candle[];
  source: string;
  shaShort: string;
  chunksFetchedFromApi: number;
  chunksReusedFromCache: number;
  failedChunks: string[];
}

export class MissingFinageKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MissingFinageKeyError";
  }
}

/**
 * Fast 90-day real-data loader (outside src/core/).
 * 1. If local archive `data/{instrument}_1m.jsonl.gz` exists, loads it directly.
 * 2. Otherwise checks SQLite `candles_cache` and calls cache-aware `fetchMergedFinageRange`
 *    (only fetching missing 5-day Finage chunks when FINAGE_API_KEY is configured).
 * 3. If FINAGE_API_KEY is unset AND SQLite has < 10,000 bars, throws MissingFinageKeyError
 *    with a clean 1-line message (never silently substitutes demo data).
 */
export async function loadPilotCandles1m(
  instrument: Instrument,
  days = 90
): Promise<PilotLoadResult> {
  loadLocalEnv();
  const safeDays = Math.max(14, Math.min(730, Math.floor(days)));
  const currentMinuteUtc = Math.floor(Date.now() / 60_000) * 60_000;

  // Path 1: Existing local gzipped JSONL archive (2-year or custom download)
  const filePath = path.join(process.cwd(), "data", `${instrument.toLowerCase()}_1m.jsonl.gz`);
  if (fs.existsSync(filePath)) {
    const gz = fs.readFileSync(filePath);
    const shaShort = crypto.createHash("sha256").update(gz).digest("hex").slice(0, 16);
    const text = zlib.gunzipSync(gz).toString("utf-8");
    const raw: Candle[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as Candle;
        if (Number.isFinite(parsed.time) && Number.isFinite(parsed.close)) {
          raw.push(parsed);
        }
      } catch {
        // skip malformed line
      }
    }
    const merged = mergeCanonical1mBars([raw], currentMinuteUtc, instrument);
    return {
      candles: merged,
      source: `LOCAL_FINAGE_FILE (${path.basename(filePath)})`,
      shaShort,
      chunksFetchedFromApi: 0,
      chunksReusedFromCache: 0,
      failedChunks: [],
    };
  }

  // Path 2: Fast SQLite cache + missing 5-day Finage REST chunks (no 2-year download required)
  const endIso = new Date(currentMinuteUtc).toISOString().slice(0, 10);
  const analysisStartIso = shiftIsoDateDays(endIso, -(safeDays - 1));
  const warmupStartIso = shiftIsoDateDays(endIso, -(safeDays + PILOT_WARMUP_DAYS));
  const warmupStartMs = Date.parse(`${warmupStartIso}T00:00:00Z`);
  const endMsInclusive = Math.min(
    currentMinuteUtc - 60_000,
    Date.parse(`${endIso}T23:59:59.999Z`)
  );

  const store = getDeskStore();
  const cached = store.getCachedCandlesInRange(instrument, warmupStartMs, endMsInclusive);
  const apiKey = (process.env.FINAGE_API_KEY || "").trim();

  if (!apiKey) {
    if (cached.length >= PILOT_MIN_BARS) {
      const merged = mergeCanonical1mBars([cached], currentMinuteUtc, instrument);
      return {
        candles: merged,
        source: `SQLITE_CACHE_ONLY (${safeDays}d)`,
        shaShort: "sqlite-cache",
        chunksFetchedFromApi: 0,
        chunksReusedFromCache: 1,
        failedChunks: [],
      };
    }
    throw new MissingFinageKeyError(
      `FINAGE_API_KEY is not set and SQLite cache only has ${cached.length} ${instrument} bars (< ${PILOT_MIN_BARS}). Set FINAGE_API_KEY in .env.local or Settings → Secrets, then re-run 'npm run ablate:scalp-v2 -- --days=${safeDays}'.`
    );
  }

  const rangeResult = await fetchMergedFinageRange({
    instrument,
    warmupStartIso,
    analysisStartIso,
    endIso,
    apiKey,
    forceRefresh: false,
    maxDaysPerChunk: MAX_DAYS_PER_CHUNK,
    getCachedRange: (fromMs, toMsInclusive) =>
      store.getCachedCandlesInRange(instrument, fromMs, toMsInclusive),
    onNewBars: (newBars) => store.upsertCandles(instrument, newBars),
  });

  if (rangeResult.candles.length < PILOT_MIN_BARS) {
    throw new MissingFinageKeyError(
      `Finage returned only ${rangeResult.candles.length} ${instrument} bars for ${warmupStartIso}..${endIso} (< ${PILOT_MIN_BARS}). Verify your Finage plan includes ${instrument} 1m aggregates.`
    );
  }

  return {
    candles: rangeResult.candles,
    source: `FINAGE_REST_SQLITE (${safeDays}d pilot)`,
    shaShort: "finage-pilot",
    chunksFetchedFromApi: rangeResult.fetchReport.chunksFetchedFromApi,
    chunksReusedFromCache: rangeResult.fetchReport.chunksReusedFromCache,
    failedChunks: rangeResult.fetchReport.failedChunks,
  };
}
