import { isXauMarketClosedUtc } from "../core/regime-gate";
import type { Candle, Instrument } from "../core/types";

const FINAGE_BASE = "https://api.finage.co.uk";
const REST_TIMEOUT_MS = 12_000;
const QUOTE_TIMEOUT_MS = 8_000;
const CHUNK_PACING_MS = 200;
const RETRY_BASE_MS = 750;
const MAX_RETRY_ATTEMPTS = 3;

export const MAX_DAYS_PER_CHUNK = 5;

export interface DateChunk {
  from: string;
  to: string;
  days: number;
}

export interface FetchReport {
  totalChunks: number;
  chunksFetchedFromApi: number;
  chunksReusedFromCache: number;
  failedChunks: string[];
  warmupStartIso: string;
  analysisStartIso: string;
  analysisEndIso: string;
  totalMerged1mBars: number;
  fetchDurationMs: number;
  warnings?: string[];
}

export interface FetchMergedRangeParams {
  instrument: Instrument;
  warmupStartIso: string;
  analysisStartIso?: string;
  endIso: string;
  apiKey: string;
  forceRefresh?: boolean;
  maxDaysPerChunk?: number;
  /** Optional read callback for cache-aware historical chunk reuse */
  getCachedRange?: (fromMs: number, toMsInclusive: number) => Candle[];
  /** Optional lightweight daily bar count query for cache checks without loading raw Candle[] */
  getCachedDayCounts?: (fromMs: number, toMsInclusive: number) => Map<string, number>;
  /** Optional write callback to persist freshly fetched canonical bars at the end of the run */
  onNewBars?: (bars: readonly Candle[]) => void;
  /** Optional per-chunk write callback to persist each freshly fetched canonical chunk and drop RAM immediately */
  onChunkBars?: (bars: readonly Candle[]) => void;
  /** When true, avoids accumulating allSources / freshlyFetched / merged Candle[] in RAM (returns candles: []) */
  streamToStoreOnly?: boolean;
  /** Optional custom chunk fetcher (used by tests to inject mock chunks) */
  chunkFetcher?: (instrument: Instrument, from: string, to: string, apiKey: string) => Promise<Candle[]>;
  /** Override pacing delay (default 200ms) */
  pacingMs?: number;
  /** Override retry base delay (default 750ms) */
  retryBaseMs?: number;
  /** Override reference clock ms for deterministic tests */
  nowMs?: number;
}

export interface FetchMergedRangeResult {
  candles: Candle[];
  fetchReport: FetchReport;
}

interface FinageAggregateRow {
  o: number | string;
  h: number | string;
  l: number | string;
  c: number | string;
  v?: number | string;
  t: number | string;
}

interface FinageAggregateResponse {
  symbol?: string;
  totalResults?: number;
  results?: FinageAggregateRow[];
  error?: string;
}

export function isValidIsoDate(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const ms = Date.parse(`${iso}T00:00:00Z`);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString().slice(0, 10) === iso;
}

export function shiftIsoDateDays(iso: string, deltaDays: number): string {
  const ms = Date.parse(`${iso}T00:00:00Z`);
  return new Date(ms + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

export function getAggEndpoint(instrument: Instrument, fromDate: string, toDate: string, apiKey: string): string {
  const isForex = instrument === "XAUUSD";
  // Finage /agg/.../{from}/{to} treats {to} as YYYY-MM-DDT00:00:00Z (dropping 00:01–23:59Z of the final day).
  // Advance the API end date by +1 calendar day and clamp returned bars to [from 00:00Z, to 23:59:59Z].
  const apiEndDate = shiftIsoDateDays(toDate, 1);
  const path = isForex
    ? `/agg/forex/XAUUSD/1/minute/${fromDate}/${apiEndDate}`
    : `/agg/crypto/BTCUSD/1/minute/${fromDate}/${apiEndDate}`;
  // Finage Crypto aggregates cap `limit` at 30,000; Forex allows up to 50,000.
  const limit = isForex ? 50000 : 30000;
  return `${FINAGE_BASE}${path}?apikey=${encodeURIComponent(apiKey)}&limit=${limit}&sort=asc`;
}

/**
 * Normalizes raw OHLC rows (seconds or ms epoch) and discards malformed or open candles.
 * Merges into a unique ascending array without fabricating or forward-filling missing minutes.
 */
export function mergeCanonical1mBars(
  sources: readonly (readonly Candle[])[],
  currentMinuteUtc = Math.floor(Date.now() / 60_000) * 60_000,
  instrument?: Instrument
): Candle[] {
  const merged = new Map<number, Candle>();

  for (const list of sources) {
    for (const r of list) {
      const rawTime = Number(r.time);
      const time = rawTime > 0 && rawTime < 1e12 ? rawTime * 1000 : rawTime;
      const open = Number(r.open);
      const high = Number(r.high);
      const low = Number(r.low);
      const close = Number(r.close);
      const volume = r.volume !== undefined ? Number(r.volume) : 0;

      if (
        !Number.isFinite(time) ||
        time <= 0 ||
        time >= currentMinuteUtc ||
        !Number.isFinite(open) ||
        !Number.isFinite(high) ||
        !Number.isFinite(low) ||
        !Number.isFinite(close) ||
        open <= 0 ||
        high < low ||
        high < Math.max(open, close) ||
        low > Math.min(open, close)
      ) {
        continue;
      }

      if (instrument === "XAUUSD" && isXauMarketClosedUtc(time, { open, high, low, close })) {
        continue;
      }

      merged.set(time, {
        time,
        open,
        high,
        low,
        close,
        volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
      });
    }
  }

  return Array.from(merged.values()).sort((a, b) => a.time - b.time);
}

export async function fetchFinage1mChunk(
  instrument: Instrument,
  fromDate: string,
  toDate: string,
  apiKey: string
): Promise<Candle[]> {
  const url = getAggEndpoint(instrument, fromDate, toDate, apiKey);
  const res = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(REST_TIMEOUT_MS),
  });
  if (!res.ok) {
    let detail = "";
    try {
      const bodyText = await res.text();
      if (bodyText) {
        try {
          const parsed = JSON.parse(bodyText) as { error?: string; message?: string };
          detail = parsed.error || parsed.message || bodyText.slice(0, 160);
        } catch {
          detail = bodyText.slice(0, 160);
        }
      }
    } catch {
      // Ignore body read error
    }
    const suffix = detail ? ` — ${detail}` : "";
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `Finage rejected FINAGE_API_KEY (HTTP ${res.status})${suffix}. Verify the key in Settings → Secrets.`
      );
    }
    if (res.status === 429) {
      throw new Error(
        `Finage API rate limit reached (HTTP 429) for ${instrument}${suffix}. Wait a moment and retry.`
      );
    }
    throw new Error(
      `Finage REST ${instrument} ${fromDate}..${toDate} failed: HTTP ${res.status}${suffix}`
    );
  }
  const data = (await res.json()) as FinageAggregateResponse;
  if (data.error) {
    throw new Error(`Finage API error: ${data.error}`);
  }

  const fromMs = Date.parse(`${fromDate}T00:00:00Z`);
  const toMsInclusive = Date.parse(`${toDate}T00:00:00Z`) + 86_400_000 - 1;
  const rows = data.results ?? [];
  const normalized: Candle[] = rows
    .map((r) => {
      const rawTime = Number(r.t);
      const time = rawTime > 0 && rawTime < 1e12 ? rawTime * 1000 : rawTime;
      return {
        time,
        open: Number(r.o),
        high: Number(r.h),
        low: Number(r.l),
        close: Number(r.c),
        volume: r.v !== undefined ? Number(r.v) : 0,
      };
    })
    .filter((b) => Number.isFinite(b.time) && b.time >= fromMs && b.time <= toMsInclusive);

  return mergeCanonical1mBars([normalized], undefined, instrument);
}

/**
 * Fetches live bid/ask quote from Finage:
 * - XAUUSD: /last/forex/XAUUSD
 * - BTCUSD: /last/quote/crypto/BTCUSD (returns real bid/ask spread)
 */
export async function fetchLiveSpread(
  instrument: Instrument,
  apiKey: string
): Promise<{ bid: number; ask: number; spread: number; timestamp: number } | null> {
  if (!apiKey) return null;
  try {
    const path =
      instrument === "XAUUSD"
        ? `/last/forex/XAUUSD`
        : `/last/quote/crypto/BTCUSD`;
    const res = await fetch(`${FINAGE_BASE}${path}?apikey=${encodeURIComponent(apiKey)}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(QUOTE_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      bid?: number | string;
      ask?: number | string;
      price?: number | string;
      timestamp?: number | string;
    };
    const bid = Number(json.bid);
    const ask = Number(json.ask);
    const tsRaw = Number(json.timestamp);
    const timestamp =
      Number.isFinite(tsRaw) && tsRaw > 0
        ? tsRaw < 1e12
          ? tsRaw * 1000
          : tsRaw
        : Date.now();

    if (Number.isFinite(bid) && Number.isFinite(ask) && ask >= bid && bid > 0) {
      return {
        bid,
        ask,
        spread: Number((ask - bid).toFixed(4)),
        timestamp,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Deterministic dynamic chunk planner (default max 5 calendar days per Finage call).
 * - <= 5 calendar days -> 1 chunk
 * - > 5 calendar days  -> sequential non-overlapping chunks of <= 5 calendar days each
 */
export function buildDynamicFinageChunks(
  startIso: string,
  endIso: string,
  maxDaysPerChunk = MAX_DAYS_PER_CHUNK
): DateChunk[] {
  if (!isValidIsoDate(startIso) || !isValidIsoDate(endIso)) {
    return [];
  }
  const safeDays = Math.max(1, Math.min(14, Math.floor(maxDaysPerChunk)));
  let cursor = Date.parse(`${startIso}T00:00:00Z`);
  const endMs = Date.parse(`${endIso}T00:00:00Z`);
  if (!Number.isFinite(cursor) || !Number.isFinite(endMs) || cursor > endMs) {
    return [];
  }

  const chunks: DateChunk[] = [];
  while (cursor <= endMs) {
    const nextEnd = Math.min(endMs, cursor + (safeDays - 1) * 86_400_000);
    const days = Math.round((nextEnd - cursor) / 86_400_000) + 1;
    chunks.push({
      from: new Date(cursor).toISOString().slice(0, 10),
      to: new Date(nextEnd).toISOString().slice(0, 10),
      days,
    });
    cursor = nextEnd + 86_400_000;
  }
  return chunks;
}

/** Backwards-compatible alias for CLI callers */
export function buildDateChunks(
  startIso: string,
  endIso: string,
  chunkDays = MAX_DAYS_PER_CHUNK
): { from: string; to: string }[] {
  return buildDynamicFinageChunks(startIso, endIso, chunkDays).map(({ from, to }) => ({ from, to }));
}

function isRetryableFinageError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (
    msg.includes("HTTP 400") ||
    msg.includes("HTTP 401") ||
    msg.includes("HTTP 403") ||
    msg.includes("HTTP 404")
  ) {
    return false;
  }
  return true;
}

function estimateExpectedChunkBars(instrument: Instrument, chunk: DateChunk): number {
  if (instrument === "BTCUSD") {
    return chunk.days * 1440;
  }
  let openMinutes = 0;
  const startMs = Date.parse(`${chunk.from}T00:00:00Z`);
  for (let i = 0; i < chunk.days; i++) {
    const day = new Date(startMs + i * 86_400_000).getUTCDay();
    if (day === 6) continue; // Saturday closed
    if (day === 0) {
      openMinutes += 120; // Sunday opens ~22:00 UTC
    } else if (day === 5) {
      openMinutes += 1320; // Friday closes ~22:00 UTC
    } else {
      openMinutes += 1440;
    }
  }
  return openMinutes;
}

export function expectedOpenMinutesForDay(instrument: Instrument, dayIso: string): number {
  if (instrument === "BTCUSD") return 1440;
  const dow = new Date(Date.parse(`${dayIso}T00:00:00Z`)).getUTCDay();
  if (dow === 6) return 0; // Saturday closed
  if (dow === 0) return 120; // Sunday opens ~22:00 UTC
  if (dow === 5) return 1320; // Friday closes ~22:00 UTC
  return 1440;
}

function hasAdequateDailyCoverageFromCounts(
  instrument: Instrument,
  counts: ReadonlyMap<string, number>,
  chunk: DateChunk
): boolean {
  const startMs = Date.parse(`${chunk.from}T00:00:00Z`);
  for (let i = 0; i < chunk.days; i++) {
    const dayIso = new Date(startMs + i * 86_400_000).toISOString().slice(0, 10);
    const expectedDay = expectedOpenMinutesForDay(instrument, dayIso);
    if (expectedDay === 0) continue;
    const minDayBars = expectedDay <= 120 ? 30 : Math.floor(expectedDay * 0.5);
    if ((counts.get(dayIso) ?? 0) < minDayBars) {
      return false;
    }
  }
  return true;
}

function hasAdequateDailyCoverage(instrument: Instrument, bars: readonly Candle[], chunk: DateChunk): boolean {
  const counts = new Map<string, number>();
  for (const b of bars) {
    const day = new Date(b.time).toISOString().slice(0, 10);
    counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  return hasAdequateDailyCoverageFromCounts(instrument, counts, chunk);
}

/**
 * Builds minimal contiguous <=maxDaysPerChunk chunks covering ONLY missing/sparse UTC days
 * (plus todayUtcIso when included). Complete past days are skipped without redundant API calls.
 */
export function buildMissingDayChunks(params: {
  instrument: Instrument;
  startIso: string;
  endIso: string;
  existingBars: readonly Candle[];
  todayUtcIso: string;
  maxDaysPerChunk?: number;
}): { chunks: DateChunk[]; skippedDays: number } {
  const { instrument, startIso, endIso, existingBars, todayUtcIso } = params;
  const maxDays = Math.max(1, Math.min(14, Math.floor(params.maxDaysPerChunk ?? MAX_DAYS_PER_CHUNK)));
  if (!isValidIsoDate(startIso) || !isValidIsoDate(endIso) || startIso > endIso) {
    return { chunks: [], skippedDays: 0 };
  }

  const dayCounts = new Map<string, number>();
  for (const b of existingBars) {
    const dayIso = new Date(b.time).toISOString().slice(0, 10);
    dayCounts.set(dayIso, (dayCounts.get(dayIso) ?? 0) + 1);
  }

  const startMs = Date.parse(`${startIso}T00:00:00Z`);
  const endMs = Date.parse(`${endIso}T00:00:00Z`);
  const neededDays: string[] = [];
  let skippedDays = 0;

  for (let ms = startMs; ms <= endMs; ms += 86_400_000) {
    const dayIso = new Date(ms).toISOString().slice(0, 10);
    const expectedDay = expectedOpenMinutesForDay(instrument, dayIso);
    if (expectedDay === 0) {
      skippedDays += 1;
      continue;
    }
    if (dayIso >= todayUtcIso) {
      neededDays.push(dayIso);
      continue;
    }
    const minDayBars = expectedDay <= 120 ? 30 : Math.floor(expectedDay * 0.5);
    if ((dayCounts.get(dayIso) ?? 0) >= minDayBars) {
      skippedDays += 1;
    } else {
      neededDays.push(dayIso);
    }
  }

  const chunks: DateChunk[] = [];
  let runStart = "";
  let runEnd = "";
  let runDays = 0;

  for (const dayIso of neededDays) {
    if (!runStart) {
      runStart = dayIso;
      runEnd = dayIso;
      runDays = 1;
      continue;
    }
    const isAdjacent = shiftIsoDateDays(runEnd, 1) === dayIso;
    if (isAdjacent && runDays < maxDays) {
      runEnd = dayIso;
      runDays += 1;
    } else {
      chunks.push({ from: runStart, to: runEnd, days: runDays });
      runStart = dayIso;
      runEnd = dayIso;
      runDays = 1;
    }
  }
  if (runStart) {
    chunks.push({ from: runStart, to: runEnd, days: runDays });
  }

  return { chunks, skippedDays };
}

async function fetchChunkWithBackoff(
  fetcher: (instrument: Instrument, from: string, to: string, apiKey: string) => Promise<Candle[]>,
  instrument: Instrument,
  from: string,
  to: string,
  apiKey: string,
  retryBaseMs: number
): Promise<Candle[]> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
    try {
      return await fetcher(instrument, from, to, apiKey);
    } catch (err) {
      lastErr = err;
      if (!isRetryableFinageError(err) || attempt === MAX_RETRY_ATTEMPTS) {
        throw err;
      }
      const delayMs = retryBaseMs * Math.pow(2, attempt - 1);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

/**
 * Dynamic multi-chunk Finage range fetcher with:
 * - <= 5-day sequential paced chunks
 * - Cache-aware reuse of completed historical chunks (unless forceRefresh=true)
 * - 3x exponential backoff retry (750ms, 1500ms)
 * - Canonical epoch deduplication & hygiene (never forward-fills missing minutes)
 */
export async function fetchMergedFinageRange(
  params: FetchMergedRangeParams
): Promise<FetchMergedRangeResult> {
  const startedAt = Date.now();
  const nowMs = params.nowMs ?? Date.now();
  const currentMinuteUtc = Math.floor(nowMs / 60_000) * 60_000;
  const todayUtcIso = new Date(nowMs).toISOString().slice(0, 10);
  const maxDaysPerChunk = params.maxDaysPerChunk ?? MAX_DAYS_PER_CHUNK;
  const pacingMs = params.pacingMs ?? CHUNK_PACING_MS;
  const retryBaseMs = params.retryBaseMs ?? RETRY_BASE_MS;
  const fetcher = params.chunkFetcher ?? fetchFinage1mChunk;

  const streamOnly = Boolean(params.streamToStoreOnly);
  const chunks = buildDynamicFinageChunks(params.warmupStartIso, params.endIso, maxDaysPerChunk);
  const failedChunks: string[] = [];
  const warnings: string[] = [];
  const allSources: Candle[][] = [];
  const freshlyFetched: Candle[] = [];
  let streamedTotalBars = 0;
  let chunksFetchedFromApi = 0;
  let chunksReusedFromCache = 0;
  let firstApiError: Error | null = null;
  let authFailed = false;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const fromMs = Date.parse(`${chunk.from}T00:00:00Z`);
    const toMsInclusive = Date.parse(`${chunk.to}T00:00:00Z`) + 86_400_000 - 1;
    const yesterdayUtcIso = shiftIsoDateDays(todayUtcIso, -1);
    const isCompletedHistorical = chunk.to < yesterdayUtcIso;

    if (!params.forceRefresh && isCompletedHistorical) {
      const expected = estimateExpectedChunkBars(params.instrument, chunk);
      const minRequired = expected === 0 ? 0 : Math.floor(expected * 0.85);
      if (expected === 0 && params.instrument === "XAUUSD") {
        // Pure Saturday closed window — skip unnecessary API call
        chunksReusedFromCache += 1;
        continue;
      }
      if (streamOnly && params.getCachedDayCounts) {
        const dayCounts = params.getCachedDayCounts(fromMs, toMsInclusive);
        let cachedCount = 0;
        for (const c of dayCounts.values()) cachedCount += c;
        if (
          expected > 0 &&
          cachedCount >= minRequired &&
          hasAdequateDailyCoverageFromCounts(params.instrument, dayCounts, chunk)
        ) {
          streamedTotalBars += cachedCount;
          chunksReusedFromCache += 1;
          continue;
        }
      } else if (params.getCachedRange) {
        const cached = params.getCachedRange(fromMs, toMsInclusive);
        if (
          expected > 0 &&
          cached.length >= minRequired &&
          hasAdequateDailyCoverage(params.instrument, cached, chunk)
        ) {
          if (streamOnly) {
            streamedTotalBars += cached.length;
          } else {
            allSources.push(cached);
          }
          chunksReusedFromCache += 1;
          continue;
        }
      }
    }

    if (authFailed) {
      failedChunks.push(`${chunk.from}..${chunk.to}`);
      if (streamOnly && params.getCachedDayCounts) {
        const dayCounts = params.getCachedDayCounts(fromMs, toMsInclusive);
        let cachedCount = 0;
        for (const c of dayCounts.values()) cachedCount += c;
        if (cachedCount > 0) {
          streamedTotalBars += cachedCount;
          chunksReusedFromCache += 1;
        }
      } else if (params.getCachedRange) {
        const fallback = params.getCachedRange(fromMs, toMsInclusive);
        if (fallback.length > 0) {
          if (streamOnly) streamedTotalBars += fallback.length;
          else allSources.push(fallback);
          chunksReusedFromCache += 1;
        }
      }
      continue;
    }

    if (chunksFetchedFromApi > 0 && pacingMs > 0) {
      await new Promise((r) => setTimeout(r, pacingMs));
    }

    try {
      const bars = await fetchChunkWithBackoff(
        fetcher,
        params.instrument,
        chunk.from,
        chunk.to,
        params.apiKey,
        retryBaseMs
      );
      chunksFetchedFromApi += 1;
      const cleanFetchedChunk = mergeCanonical1mBars([bars], currentMinuteUtc, params.instrument);
      let existingCount = 0;
      let cleanExistingChunk: Candle[] | null = null;
      if (streamOnly && params.getCachedDayCounts) {
        const dayCounts = params.getCachedDayCounts(fromMs, toMsInclusive);
        for (const c of dayCounts.values()) existingCount += c;
      } else if (params.getCachedRange) {
        const existingForGuard = params.getCachedRange(fromMs, toMsInclusive);
        if (existingForGuard.length > 0) {
          cleanExistingChunk = mergeCanonical1mBars(
            [existingForGuard],
            currentMinuteUtc,
            params.instrument
          );
          existingCount = cleanExistingChunk.length;
        }
      }

      if (existingCount > 0 && cleanFetchedChunk.length < existingCount) {
        warnings.push(
          `SKIPPED_GAPPIER_REFETCH: ${chunk.from}..${chunk.to} (kept ${existingCount} cached bars over ${cleanFetchedChunk.length} fetched)`
        );
        if (streamOnly) {
          streamedTotalBars += existingCount;
        } else if (cleanExistingChunk) {
          allSources.push(cleanExistingChunk);
        }
        chunksReusedFromCache += 1;
      } else {
        if (cleanFetchedChunk.length > 0 && params.onChunkBars) {
          params.onChunkBars(cleanFetchedChunk);
        }
        if (streamOnly) {
          if (!params.onChunkBars && params.onNewBars && cleanFetchedChunk.length > 0) {
            params.onNewBars(cleanFetchedChunk);
          }
          streamedTotalBars += cleanFetchedChunk.length;
        } else {
          allSources.push(bars);
          if (!params.onChunkBars) {
            freshlyFetched.push(...bars);
          }
        }
      }
    } catch (err) {
      const label = `${chunk.from}..${chunk.to}`;
      failedChunks.push(label);
      if (!firstApiError && err instanceof Error) {
        firstApiError = err;
      }
      // If we have cached bars for this chunk, salvage them while still recording the failure
      if (streamOnly && params.getCachedDayCounts) {
        const dayCounts = params.getCachedDayCounts(fromMs, toMsInclusive);
        let cachedCount = 0;
        for (const c of dayCounts.values()) cachedCount += c;
        if (cachedCount > 0) streamedTotalBars += cachedCount;
      } else if (params.getCachedRange) {
        const fallback = params.getCachedRange(fromMs, toMsInclusive);
        if (fallback.length > 0) {
          if (streamOnly) streamedTotalBars += fallback.length;
          else allSources.push(fallback);
        }
      }
      // Stop issuing further API calls on auth failures (401/403), while still draining cached chunks
      if (err instanceof Error && (err.message.includes("HTTP 401") || err.message.includes("HTTP 403"))) {
        authFailed = true;
      }
    }
  }

  if (streamOnly) {
    if (streamedTotalBars === 0 && firstApiError) {
      throw firstApiError;
    }
    return {
      candles: [],
      fetchReport: {
        totalChunks: chunks.length,
        chunksFetchedFromApi,
        chunksReusedFromCache,
        failedChunks,
        warmupStartIso: params.warmupStartIso,
        analysisStartIso: params.analysisStartIso ?? params.warmupStartIso,
        analysisEndIso: params.endIso,
        totalMerged1mBars: streamedTotalBars,
        fetchDurationMs: Date.now() - startedAt,
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    };
  }

  const merged = mergeCanonical1mBars(allSources, currentMinuteUtc, params.instrument);
  if (freshlyFetched.length > 0 && params.onNewBars && !params.onChunkBars) {
    const cleanFresh = mergeCanonical1mBars([freshlyFetched], currentMinuteUtc, params.instrument);
    if (cleanFresh.length > 0) {
      params.onNewBars(cleanFresh);
    }
  }

  if (merged.length === 0 && firstApiError) {
    throw firstApiError;
  }

  return {
    candles: merged,
    fetchReport: {
      totalChunks: chunks.length,
      chunksFetchedFromApi,
      chunksReusedFromCache,
      failedChunks,
      warmupStartIso: params.warmupStartIso,
      analysisStartIso: params.analysisStartIso ?? params.warmupStartIso,
      analysisEndIso: params.endIso,
      totalMerged1mBars: merged.length,
      fetchDurationMs: Date.now() - startedAt,
      ...(warnings.length > 0 ? { warnings } : {}),
    },
  };
}
