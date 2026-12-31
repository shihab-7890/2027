import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { isXauMarketClosedUtc } from "../src/core/regime-gate";
import {
  buildDynamicFinageChunks,
  expectedOpenMinutesForDay,
  getAggEndpoint,
  shiftIsoDateDays,
} from "../src/data/finage-rest";
import type { Candle, Instrument } from "../src/core/types";

const DB_PATH = path.join(process.cwd(), "data", "phase02b-candles.sqlite");
const TIMEOUT_MS = 20_000;
const PACING_MS = 150;
const MAX_RETRIES = 3;

interface FinageRow {
  o: number | string;
  h: number | string;
  l: number | string;
  c: number | string;
  v?: number | string;
  t: number | string;
}

interface FinageResp {
  symbol?: string;
  totalResults?: number;
  results?: FinageRow[];
  error?: string;
}

interface ChunkStats {
  instrument: Instrument;
  fromIso: string;
  toIso: string;
  status: "OK" | "SPLIT" | "ERROR";
  httpStatus: number;
  attempts: number;
  rawRows: number;
  totalResults: number | null;
  outOfRangeDropped: number;
  invalidOhlcDropped: number;
  openCandleDropped: number;
  closedMarketDropped: number;
  duplicateRows: number;
  keptCanonical: number;
  firstTs: number | null;
  lastTs: number | null;
  truncatedSuspect: number;
  errorMsg: string | null;
  fetchedAt: number;
}

function loadApiKey(): string {
  let key = (process.env.FINAGE_API_KEY || "").trim();
  if (!key && fs.existsSync(".env.local")) {
    const m = fs.readFileSync(".env.local", "utf8").match(/^FINAGE_API_KEY=(.+)$/m);
    if (m) key = m[1].trim().replace(/^['"]|['"]$/g, "");
  }
  if (!key && fs.existsSync(".env")) {
    const m = fs.readFileSync(".env", "utf8").match(/^FINAGE_API_KEY=(.+)$/m);
    if (m) key = m[1].trim().replace(/^['"]|['"]$/g, "");
  }
  if (!key) {
    throw new Error("FINAGE_API_KEY is not set in environment or .env.local");
  }
  return key;
}

function initDb(): Database.Database {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new Database(DB_PATH);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("busy_timeout = 10000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS candles_cache (
      instrument TEXT NOT NULL,
      time INTEGER NOT NULL,
      open REAL NOT NULL,
      high REAL NOT NULL,
      low REAL NOT NULL,
      close REAL NOT NULL,
      volume REAL NOT NULL,
      PRIMARY KEY (instrument, time)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS fetch_chunks (
      instrument TEXT NOT NULL,
      from_iso TEXT NOT NULL,
      to_iso TEXT NOT NULL,
      status TEXT NOT NULL,
      http_status INTEGER NOT NULL,
      attempts INTEGER NOT NULL,
      raw_rows INTEGER NOT NULL,
      total_results INTEGER,
      out_of_range_dropped INTEGER NOT NULL,
      invalid_ohlc_dropped INTEGER NOT NULL,
      open_candle_dropped INTEGER NOT NULL,
      closed_market_dropped INTEGER NOT NULL,
      duplicate_rows INTEGER NOT NULL,
      kept_canonical INTEGER NOT NULL,
      first_ts INTEGER,
      last_ts INTEGER,
      truncated_suspect INTEGER NOT NULL,
      error_msg TEXT,
      fetched_at INTEGER NOT NULL,
      PRIMARY KEY (instrument, from_iso, to_iso)
    ) WITHOUT ROWID;
  `);
  return db;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function sanitizeError(msg: string, apiKey: string): string {
  const safe = msg.split(apiKey).join("[REDACTED]").split(encodeURIComponent(apiKey)).join("[REDACTED]");
  return safe.slice(0, 240);
}

function normalizeAndCount(
  instrument: Instrument,
  fromIso: string,
  toIso: string,
  rows: FinageRow[],
  cutoffMinuteUtc: number
): {
  bars: Candle[];
  outOfRangeDropped: number;
  invalidOhlcDropped: number;
  openCandleDropped: number;
  closedMarketDropped: number;
  duplicateRows: number;
  firstTs: number | null;
  lastTs: number | null;
} {
  const fromMs = Date.parse(`${fromIso}T00:00:00Z`);
  const toMsInclusive = Date.parse(`${toIso}T00:00:00Z`) + 86_400_000 - 1;
  const map = new Map<number, Candle>();

  let outOfRangeDropped = 0;
  let invalidOhlcDropped = 0;
  let openCandleDropped = 0;
  let closedMarketDropped = 0;
  let duplicateRows = 0;

  for (const r of rows) {
    const rawTime = Number(r.t);
    const time = rawTime > 0 && rawTime < 1e12 ? rawTime * 1000 : rawTime;
    if (!Number.isFinite(time) || time <= 0) {
      invalidOhlcDropped++;
      continue;
    }
    if (time < fromMs || time > toMsInclusive) {
      outOfRangeDropped++;
      continue;
    }
    if (time >= cutoffMinuteUtc) {
      openCandleDropped++;
      continue;
    }
    const open = Number(r.o);
    const high = Number(r.h);
    const low = Number(r.l);
    const close = Number(r.c);
    const volume = r.v !== undefined ? Number(r.v) : 0;

    if (
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close) ||
      open <= 0 ||
      high < low ||
      high < Math.max(open, close) ||
      low > Math.min(open, close)
    ) {
      invalidOhlcDropped++;
      continue;
    }

    if (instrument === "XAUUSD" && isXauMarketClosedUtc(time, { open, high, low, close })) {
      closedMarketDropped++;
      continue;
    }

    if (map.has(time)) {
      duplicateRows++;
    }
    map.set(time, {
      time,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volume) && volume >= 0 ? volume : 0,
    });
  }

  const bars = Array.from(map.values()).sort((a, b) => a.time - b.time);
  return {
    bars,
    outOfRangeDropped,
    invalidOhlcDropped,
    openCandleDropped,
    closedMarketDropped,
    duplicateRows,
    firstTs: bars.length > 0 ? bars[0].time : null,
    lastTs: bars.length > 0 ? bars[bars.length - 1].time : null,
  };
}

function detectTruncation(
  instrument: Instrument,
  fromIso: string,
  toIso: string,
  rawCount: number,
  totalResults: number | null,
  bars: Candle[]
): boolean {
  if (totalResults !== null && totalResults > rawCount) return true;
  // Verify the last expected open day in [fromIso, toIso] has data
  const counts = new Map<string, number>();
  for (const b of bars) {
    const d = new Date(b.time).toISOString().slice(0, 10);
    counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  const endMs = Date.parse(`${toIso}T00:00:00Z`);
  const startMs = Date.parse(`${fromIso}T00:00:00Z`);
  for (let ms = endMs; ms >= startMs; ms -= 86_400_000) {
    const dayIso = new Date(ms).toISOString().slice(0, 10);
    const exp = expectedOpenMinutesForDay(instrument, dayIso);
    if (exp === 0) continue;
    // Skip checking New Year's / Christmas holidays for XAUUSD truncation splitting
    if (
      instrument === "XAUUSD" &&
      (dayIso.endsWith("-12-25") || dayIso.endsWith("-01-01"))
    ) {
      continue;
    }
    const got = counts.get(dayIso) ?? 0;
    if (got === 0 && fromIso !== toIso) {
      return true;
    }
    break;
  }
  return false;
}

function splitDateRange(fromIso: string, toIso: string): Array<{ from: string; to: string }> {
  const startMs = Date.parse(`${fromIso}T00:00:00Z`);
  const endMs = Date.parse(`${toIso}T00:00:00Z`);
  const totalDays = Math.round((endMs - startMs) / 86_400_000) + 1;
  if (totalDays <= 1) return [{ from: fromIso, to: toIso }];
  const leftDays = Math.floor(totalDays / 2);
  const midEnd = shiftIsoDateDays(fromIso, leftDays - 1);
  const rightStart = shiftIsoDateDays(midEnd, 1);
  return [
    { from: fromIso, to: midEnd },
    { from: rightStart, to: toIso },
  ];
}

async function fetchOneRange(
  db: Database.Database,
  stmts: {
    getChunk: Database.Statement;
    saveChunk: Database.Statement;
    upsertCandle: Database.Statement;
  },
  instrument: Instrument,
  fromIso: string,
  toIso: string,
  apiKey: string,
  cutoffMinuteUtc: number,
  forceRefresh: boolean
): Promise<{ fetched: number; skipped: number; errors: number; barsAdded: number }> {
  if (!forceRefresh) {
    const existing = stmts.getChunk.get(instrument, fromIso, toIso) as { status: string; kept_canonical: number } | undefined;
    if (existing && (existing.status === "OK" || existing.status === "SPLIT")) {
      return { fetched: 0, skipped: 1, errors: 0, barsAdded: 0 };
    }
  }

  const url = getAggEndpoint(instrument, fromIso, toIso, apiKey).replace(
    // Use 10000 for BTCUSD <= 4d chunks (well above 5760 bars) or keep 30000 (verified 200 OK!)
    "limit=30000",
    "limit=10000"
  );

  let lastStatus = 0;
  let lastErr = "";
  let attempts = 0;
  let payload: FinageResp | null = null;

  for (let a = 1; a <= MAX_RETRIES; a++) {
    attempts = a;
    try {
      const res = await fetch(url, {
        cache: "no-store",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      lastStatus = res.status;
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        lastErr = sanitizeError(`HTTP ${res.status}: ${body.slice(0, 120)}`, apiKey);
        if (res.status === 401 || res.status === 403) {
          throw new Error(`FATAL_AUTH_${res.status}`);
        }
        if (res.status === 502 || res.status === 504 || res.status === 500) {
          if (fromIso !== toIso && a >= 2) {
            break; // split instead of wasting retries
          }
        }
        if (a < MAX_RETRIES) {
          await sleep(600 * Math.pow(2, a - 1));
          continue;
        }
        break;
      }
      const data = (await res.json()) as FinageResp;
      if (data.error) {
        lastErr = sanitizeError(`API_ERROR: ${data.error}`, apiKey);
        if (a < MAX_RETRIES) {
          await sleep(600 * Math.pow(2, a - 1));
          continue;
        }
        break;
      }
      payload = data;
      break;
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      if (m.startsWith("FATAL_AUTH_")) throw err;
      lastErr = sanitizeError(m, apiKey);
      if (a < MAX_RETRIES) {
        await sleep(600 * Math.pow(2, a - 1));
      }
    }
  }

  if (!payload) {
    if (fromIso !== toIso) {
      const halves = splitDateRange(fromIso, toIso);
      stmts.saveChunk.run({
        instrument,
        fromIso,
        toIso,
        status: "SPLIT",
        httpStatus: lastStatus,
        attempts,
        rawRows: 0,
        totalResults: null,
        outOfRangeDropped: 0,
        invalidOhlcDropped: 0,
        openCandleDropped: 0,
        closedMarketDropped: 0,
        duplicateRows: 0,
        keptCanonical: 0,
        firstTs: null,
        lastTs: null,
        truncatedSuspect: 0,
        errorMsg: lastErr || "SPLIT_ON_ERROR",
        fetchedAt: Date.now(),
      } satisfies ChunkStats);
      let fetched = 0;
      let skipped = 0;
      let errors = 0;
      let barsAdded = 0;
      for (const h of halves) {
        await sleep(PACING_MS);
        const sub = await fetchOneRange(db, stmts, instrument, h.from, h.to, apiKey, cutoffMinuteUtc, forceRefresh);
        fetched += sub.fetched;
        skipped += sub.skipped;
        errors += sub.errors;
        barsAdded += sub.barsAdded;
      }
      return { fetched, skipped, errors, barsAdded };
    }
    stmts.saveChunk.run({
      instrument,
      fromIso,
      toIso,
      status: "ERROR",
      httpStatus: lastStatus,
      attempts,
      rawRows: 0,
      totalResults: null,
      outOfRangeDropped: 0,
      invalidOhlcDropped: 0,
      openCandleDropped: 0,
      closedMarketDropped: 0,
      duplicateRows: 0,
      keptCanonical: 0,
      firstTs: null,
      lastTs: null,
      truncatedSuspect: 0,
      errorMsg: lastErr || "UNKNOWN_ERROR",
      fetchedAt: Date.now(),
    } satisfies ChunkStats);
    console.error(`[ERROR] ${instrument} ${fromIso}..${toIso}: ${lastErr}`);
    return { fetched: 1, skipped: 0, errors: 1, barsAdded: 0 };
  }

  const rawRows = payload.results ?? [];
  const totalResults = typeof payload.totalResults === "number" ? payload.totalResults : null;
  const norm = normalizeAndCount(instrument, fromIso, toIso, rawRows, cutoffMinuteUtc);
  const truncated = detectTruncation(instrument, fromIso, toIso, rawRows.length, totalResults, norm.bars);

  if (truncated && totalResults !== null && totalResults > rawRows.length && fromIso !== toIso) {
    const halves = splitDateRange(fromIso, toIso);
    stmts.saveChunk.run({
      instrument,
      fromIso,
      toIso,
      status: "SPLIT",
      httpStatus: lastStatus,
      attempts,
      rawRows: rawRows.length,
      totalResults,
      outOfRangeDropped: norm.outOfRangeDropped,
      invalidOhlcDropped: norm.invalidOhlcDropped,
      openCandleDropped: norm.openCandleDropped,
      closedMarketDropped: norm.closedMarketDropped,
      duplicateRows: norm.duplicateRows,
      keptCanonical: 0,
      firstTs: norm.firstTs,
      lastTs: norm.lastTs,
      truncatedSuspect: 1,
      errorMsg: `SPLIT_ON_TOTAL_RESULTS_${totalResults}_GT_${rawRows.length}`,
      fetchedAt: Date.now(),
    } satisfies ChunkStats);
    let fetched = 0;
    let skipped = 0;
    let errors = 0;
    let barsAdded = 0;
    for (const h of halves) {
      await sleep(PACING_MS);
      const sub = await fetchOneRange(db, stmts, instrument, h.from, h.to, apiKey, cutoffMinuteUtc, forceRefresh);
      fetched += sub.fetched;
      skipped += sub.skipped;
      errors += sub.errors;
      barsAdded += sub.barsAdded;
    }
    return { fetched, skipped, errors, barsAdded };
  }

  const writeTx = db.transaction((bars: Candle[], stats: ChunkStats) => {
    for (const b of bars) {
      stmts.upsertCandle.run({ instrument, ...b });
    }
    stmts.saveChunk.run(stats);
  });

  writeTx(norm.bars, {
    instrument,
    fromIso,
    toIso,
    status: "OK",
    httpStatus: lastStatus,
    attempts,
    rawRows: rawRows.length,
    totalResults,
    outOfRangeDropped: norm.outOfRangeDropped,
    invalidOhlcDropped: norm.invalidOhlcDropped,
    openCandleDropped: norm.openCandleDropped,
    closedMarketDropped: norm.closedMarketDropped,
    duplicateRows: norm.duplicateRows,
    keptCanonical: norm.bars.length,
    firstTs: norm.firstTs,
    lastTs: norm.lastTs,
    truncatedSuspect: truncated ? 1 : 0,
    errorMsg: truncated ? "MISSING_OPEN_DAY_IN_CHUNK" : null,
    fetchedAt: Date.now(),
  });

  return { fetched: 1, skipped: 0, errors: 0, barsAdded: norm.bars.length };
}

interface TargetGroup {
  name: string;
  instrument: Instrument;
  fromIso: string;
  toIso: string;
  maxDays: number;
}

const GROUPS: Record<string, TargetGroup> = {
  xau2026: { name: "xau2026", instrument: "XAUUSD", fromIso: "2025-12-07", toIso: "2026-12-29", maxDays: 5 },
  btc2026: { name: "btc2026", instrument: "BTCUSD", fromIso: "2025-12-07", toIso: "2026-12-29", maxDays: 4 },
  xau2025h1: { name: "xau2025h1", instrument: "XAUUSD", fromIso: "2024-12-07", toIso: "2025-06-30", maxDays: 5 },
  xau2024: { name: "xau2024", instrument: "XAUUSD", fromIso: "2023-12-07", toIso: "2024-12-31", maxDays: 5 },
};

async function runGroup(group: TargetGroup, forceRefresh: boolean): Promise<void> {
  const apiKey = loadApiKey();
  const db = initDb();
  const stmts = {
    getChunk: db.prepare(
      `SELECT status, kept_canonical FROM fetch_chunks WHERE instrument = ? AND from_iso = ? AND to_iso = ?`
    ),
    saveChunk: db.prepare(`
      INSERT OR REPLACE INTO fetch_chunks (
        instrument, from_iso, to_iso, status, http_status, attempts,
        raw_rows, total_results, out_of_range_dropped, invalid_ohlc_dropped,
        open_candle_dropped, closed_market_dropped, duplicate_rows, kept_canonical,
        first_ts, last_ts, truncated_suspect, error_msg, fetched_at
      ) VALUES (
        @instrument, @fromIso, @toIso, @status, @httpStatus, @attempts,
        @rawRows, @totalResults, @outOfRangeDropped, @invalidOhlcDropped,
        @openCandleDropped, @closedMarketDropped, @duplicateRows, @keptCanonical,
        @firstTs, @lastTs, @truncatedSuspect, @errorMsg, @fetchedAt
      )
    `),
    upsertCandle: db.prepare(`
      INSERT OR REPLACE INTO candles_cache (instrument, time, open, high, low, close, volume)
      VALUES (@instrument, @time, @open, @high, @low, @close, @volume)
    `),
  };

  // Pin cutoff to 2026-12-30T00:00:00Z so we only persist complete historical days through 2026-12-29
  const cutoffMinuteUtc = Date.parse("2026-12-30T00:00:00Z");
  const chunks = buildDynamicFinageChunks(group.fromIso, group.toIso, group.maxDays);
  const t0 = Date.now();
  let fetched = 0;
  let skipped = 0;
  let errors = 0;
  let barsAdded = 0;

  console.log(
    `[START] group=${group.name} instrument=${group.instrument} range=${group.fromIso}..${group.toIso} chunks=${chunks.length} maxDays=${group.maxDays}`
  );

  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    if (fetched > 0) await sleep(PACING_MS);
    const res = await fetchOneRange(db, stmts, group.instrument, c.from, c.to, apiKey, cutoffMinuteUtc, forceRefresh);
    fetched += res.fetched;
    skipped += res.skipped;
    errors += res.errors;
    barsAdded += res.barsAdded;
    if ((i + 1) % 10 === 0 || i === chunks.length - 1 || res.errors > 0) {
      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(
        `[PROG] ${group.name} ${i + 1}/${chunks.length} fetched=${fetched} skipped=${skipped} errors=${errors} bars=${barsAdded} elapsed=${elapsed}s`
      );
    }
  }

  const totalDb = db
    .prepare("SELECT COUNT(*) as c, MIN(time) as mn, MAX(time) as mx FROM candles_cache WHERE instrument = ?")
    .get(group.instrument) as { c: number; mn: number | null; mx: number | null };
  console.log(
    `[DONE] ${group.name} totalInDb(${group.instrument})=${totalDb.c} first=${totalDb.mn ? new Date(totalDb.mn).toISOString() : "none"} last=${totalDb.mx ? new Date(totalDb.mx).toISOString() : "none"}`
  );
  db.close();
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const groupArg = args.find((a) => a.startsWith("--group="))?.split("=")[1] ?? "all";
  const forceRefresh = args.includes("--force");

  const order = groupArg === "all" ? ["xau2026", "btc2026", "xau2025h1", "xau2024"] : groupArg.split(",");
  for (const name of order) {
    const g = GROUPS[name];
    if (!g) throw new Error(`Unknown group: ${name}`);
    await runGroup(g, forceRefresh);
  }
}

main().catch((err) => {
  console.error("FATAL:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
