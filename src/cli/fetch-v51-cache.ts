/**
 * Builds/updates `data/v42-2026-cache.sqlite` with real Finage XAUUSD 1m bars
 * covering 8 clean evaluation months (Jan–Apr 2026 + Sep–Dec 2026) plus warmup
 * (2025-12-08..2025-12-31 and 2026-08-08..2026-08-31).
 *
 * Strictly zero fabricated bars: seeds existing verified real rows from
 * `data/finage-desk.sqlite` and fetches only missing chunks via Finage REST.
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { Candle } from "../core/types";
import {
  buildDynamicFinageChunks,
  fetchFinage1mChunk,
  mergeCanonical1mBars,
} from "../data/finage-rest";
import { loadLocalEnv } from "../lib/env";

const INSTRUMENT = "XAUUSD" as const;
const SOURCE_DB = path.join(process.cwd(), "data", "finage-desk.sqlite");
const TARGET_DB = path.join(process.cwd(), "data", "v42-2026-cache.sqlite");

const RANGES: readonly { label: string; from: string; to: string }[] = [
  { label: "H1_WARMUP_AND_JAN_PRE", from: "2025-12-08", to: "2026-01-15" },
  { label: "H2_WARMUP_AND_SEP_DEC", from: "2026-08-08", to: "2026-12-26" },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchWithRetry(
  from: string,
  to: string,
  apiKey: string,
  maxAttempts = 4
): Promise<Candle[]> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fetchFinage1mChunk(INSTRUMENT, from, to, apiKey);
    } catch (err) {
      lastErr = err;
      const waitMs = 1200 * attempt;
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`  [retry ${attempt}/${maxAttempts}] ${from}..${to}: ${msg} (waiting ${waitMs}ms)`);
      await sleep(waitMs);
    }
  }
  throw lastErr;
}

async function main() {
  loadLocalEnv();
  const apiKey = process.env.FINAGE_API_KEY?.trim() ?? "";
  if (!apiKey) {
    throw new Error("FINAGE_API_KEY is missing in environment (.env.local).");
  }

  fs.mkdirSync(path.dirname(TARGET_DB), { recursive: true });
  const dst = new Database(TARGET_DB);
  dst.pragma("journal_mode = WAL");
  dst.exec(`
    CREATE TABLE IF NOT EXISTS candles_cache (
      instrument TEXT NOT NULL,
      time INTEGER NOT NULL,
      open REAL NOT NULL,
      high REAL NOT NULL,
      low REAL NOT NULL,
      close REAL NOT NULL,
      volume REAL NOT NULL,
      PRIMARY KEY (instrument, time)
    ) WITHOUT ROWID
  `);

  const upsert = dst.prepare(`
    INSERT INTO candles_cache (instrument, time, open, high, low, close, volume)
    VALUES (@instrument, @time, @open, @high, @low, @close, @volume)
    ON CONFLICT(instrument, time) DO UPDATE SET
      open = excluded.open,
      high = excluded.high,
      low = excluded.low,
      close = excluded.close,
      volume = excluded.volume
  `);

  const insertBatch = dst.transaction((rows: readonly Candle[]) => {
    for (const r of rows) {
      upsert.run({
        instrument: INSTRUMENT,
        time: r.time,
        open: r.open,
        high: r.high,
        low: r.low,
        close: r.close,
        volume: Number.isFinite(r.volume) ? r.volume : 0,
      });
    }
  });

  // 1. Seed existing verified bars from data/finage-desk.sqlite
  if (fs.existsSync(SOURCE_DB)) {
    const src = new Database(SOURCE_DB, { readonly: true });
    const rows = src
      .prepare(
        "SELECT time, open, high, low, close, volume FROM candles_cache WHERE instrument = ? ORDER BY time ASC"
      )
      .all(INSTRUMENT) as Candle[];
    src.close();
    if (rows.length > 0) {
      insertBatch(rows);
      console.log(
        `Seeded ${rows.length.toLocaleString()} real XAUUSD 1m bars from data/finage-desk.sqlite (${new Date(rows[0].time).toISOString().slice(0, 16)}Z -> ${new Date(rows[rows.length - 1].time).toISOString().slice(0, 16)}Z)`
      );
    }
  }

  // Helper to check if a 5-day chunk already has dense coverage in target DB
  const countInChunkStmt = dst.prepare(
    "SELECT COUNT(*) as cnt FROM candles_cache WHERE instrument = ? AND time >= ? AND time <= ?"
  );

  // 2. Fetch missing chunks with 220ms pacing
  const currentMinuteUtc = Math.floor(Date.now() / 60_000) * 60_000;
  let totalFetchedBars = 0;
  let chunksFetched = 0;
  let chunksSkipped = 0;

  for (const r of RANGES) {
    const chunks = buildDynamicFinageChunks(r.from, r.to, 5);
    console.log(`\nRange ${r.label} (${r.from}..${r.to}): ${chunks.length} chunks`);
    for (const ch of chunks) {
      const fromMs = Date.parse(`${ch.from}T00:00:00Z`);
      const toMs = Date.parse(`${ch.to}T23:59:59Z`);
      const existing = (countInChunkStmt.get(INSTRUMENT, fromMs, toMs) as { cnt: number }).cnt;
      // Only skip if chunk already has >= 2000 bars (roughly >= ~1.5+ active trading days cached)
      // Wait — check carefully: a 5-day chunk spanning Fri–Tue has ~3000+ bars; Sat–Sun partial could be smaller.
      if (existing >= 3200) {
        chunksSkipped += 1;
        console.log(`  [skip cached] ${ch.from}..${ch.to} (${existing.toLocaleString()} bars)`);
        continue;
      }

      const raw = await fetchWithRetry(ch.from, ch.to, apiKey);
      const clean = mergeCanonical1mBars([raw], currentMinuteUtc, INSTRUMENT);
      if (clean.length > 0) {
        insertBatch(clean);
        totalFetchedBars += clean.length;
      }
      chunksFetched += 1;
      console.log(`  [fetched] ${ch.from}..${ch.to} -> ${clean.length.toLocaleString()} clean bars`);
      await sleep(220);
    }
  }

  // 3. Report monthly breakdown across the built cache
  const allRows = dst
    .prepare(
      "SELECT time, open, high, low, close, volume FROM candles_cache WHERE instrument = ? ORDER BY time ASC"
    )
    .all(INSTRUMENT) as Candle[];
  dst.close();

  const byMonth = new Map<string, { count: number; minT: number; maxT: number; days: Set<string> }>();
  for (const b of allRows) {
    const iso = new Date(b.time).toISOString();
    const mk = iso.slice(0, 7);
    const dk = iso.slice(0, 10);
    let m = byMonth.get(mk);
    if (!m) {
      m = { count: 0, minT: b.time, maxT: b.time, days: new Set<string>() };
      byMonth.set(mk, m);
    }
    m.count += 1;
    if (b.time < m.minT) m.minT = b.time;
    if (b.time > m.maxT) m.maxT = b.time;
    m.days.add(dk);
  }

  console.log(`\n=== V5.1 Cache Build Summary (${TARGET_DB}) ===`);
  console.log(`Chunks fetched: ${chunksFetched} | skipped: ${chunksSkipped} | new bars written: ${totalFetchedBars.toLocaleString()}`);
  console.log(`Total unique XAUUSD 1m bars: ${allRows.length.toLocaleString()}`);
  console.log("Month   | Bars     | Days | Span");
  console.log("--------+----------+------+----------------------------------------");
  for (const mk of Array.from(byMonth.keys()).sort()) {
    const m = byMonth.get(mk)!;
    const minIso = new Date(m.minT).toISOString().slice(0, 16) + "Z";
    const maxIso = new Date(m.maxT).toISOString().slice(0, 16) + "Z";
    console.log(
      `${mk} | ${String(m.count).padStart(8)} | ${String(m.days.size).padStart(4)} | ${minIso} .. ${maxIso}`
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
