import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { isXauMarketClosedUtc } from "../src/core/regime-gate";
import { countMissingEligibleBetween } from "../src/core/sim-helpers";
import type { Candle, Instrument } from "../src/core/types";

const DB_PATH = path.join(process.cwd(), "data", "phase02b-candles.sqlite");
const OUT_CSV = path.join(process.cwd(), "PHASE_02B_DATA_COVERAGE.csv");

interface MonthSpec {
  instrument: Instrument;
  year: number;
  month: string;
  startIso: string;
  endIso: string;
  warmupStartIso: string;
  splitNote: string;
}

function lastDayOfMonth(year: number, monthNum: number): number {
  return new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
}

function shiftIso(iso: string, deltaDays: number): string {
  const ms = Date.parse(`${iso}T00:00:00Z`) + deltaDays * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

function buildSpecs(): MonthSpec[] {
  const specs: MonthSpec[] = [];
  // XAUUSD 2024
  for (let m = 1; m <= 12; m++) {
    const mm = String(m).padStart(2, "0");
    const startIso = `2024-${mm}-01`;
    const endIso = `2024-${mm}-${String(lastDayOfMonth(2024, m)).padStart(2, "0")}`;
    specs.push({
      instrument: "XAUUSD",
      year: 2024,
      month: `2024-${mm}`,
      startIso,
      endIso,
      warmupStartIso: shiftIso(startIso, -24),
      splitNote: "OOS_HISTORICAL_2024",
    });
  }
  // XAUUSD 2025 H1
  for (let m = 1; m <= 6; m++) {
    const mm = String(m).padStart(2, "0");
    const startIso = `2025-${mm}-01`;
    const endIso = `2025-${mm}-${String(lastDayOfMonth(2025, m)).padStart(2, "0")}`;
    specs.push({
      instrument: "XAUUSD",
      year: 2025,
      month: `2025-${mm}`,
      startIso,
      endIso,
      warmupStartIso: shiftIso(startIso, -24),
      splitNote: "OOS_HISTORICAL_2025H1",
    });
  }
  // XAUUSD 2026 (through 2026-12-29 full days)
  for (let m = 1; m <= 12; m++) {
    const mm = String(m).padStart(2, "0");
    const startIso = `2026-${mm}-01`;
    const endIso = m === 12 ? "2026-12-29" : `2026-${mm}-${String(lastDayOfMonth(2026, m)).padStart(2, "0")}`;
    const splitNote =
      m >= 5 && m <= 8 ? "PREV_HOLDOUT_OPENED_IN_PHASE3" : m === 12 ? "DEV_2026_EXT_TO_1229" : "DEV_2026";
    specs.push({
      instrument: "XAUUSD",
      year: 2026,
      month: `2026-${mm}`,
      startIso,
      endIso,
      warmupStartIso: shiftIso(startIso, -24),
      splitNote,
    });
  }
  // BTCUSD 2026 (through 2026-12-29 full days)
  for (let m = 1; m <= 12; m++) {
    const mm = String(m).padStart(2, "0");
    const startIso = `2026-${mm}-01`;
    const endIso = m === 12 ? "2026-12-29" : `2026-${mm}-${String(lastDayOfMonth(2026, m)).padStart(2, "0")}`;
    specs.push({
      instrument: "BTCUSD",
      year: 2026,
      month: `2026-${mm}`,
      startIso,
      endIso,
      warmupStartIso: shiftIso(startIso, -24),
      splitNote: "BTC_REAL_2026",
    });
  }
  return specs;
}

function countExpectedOpenMinutes(instrument: Instrument, startMs: number, endMs: number): {
  expectedOpen: number;
  scheduledClosed: number;
} {
  let expectedOpen = 0;
  let scheduledClosed = 0;
  const firstMin = Math.ceil(startMs / 60_000) * 60_000;
  const lastMin = Math.floor(endMs / 60_000) * 60_000;
  for (let t = firstMin; t <= lastMin; t += 60_000) {
    if (instrument === "XAUUSD" && isXauMarketClosedUtc(t)) {
      scheduledClosed++;
    } else {
      expectedOpen++;
    }
  }
  return { expectedOpen, scheduledClosed };
}

function csvEsc(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function main(): void {
  const db = new Database(DB_PATH, { readonly: true });
  const stmtBars = db.prepare(
    `SELECT time, open, high, low, close, volume
     FROM candles_cache
     WHERE instrument = ? AND time >= ? AND time <= ?
     ORDER BY time ASC`
  );
  const stmtCount = db.prepare(
    `SELECT COUNT(*) AS c FROM candles_cache WHERE instrument = ? AND time >= ? AND time <= ?`
  );
  const stmtChunkAgg = db.prepare(
    `SELECT
       COALESCE(SUM(duplicate_rows), 0) AS dup,
       COALESCE(SUM(invalid_ohlc_dropped), 0) AS inv,
       COALESCE(SUM(open_candle_dropped), 0) AS openDrop,
       COALESCE(SUM(closed_market_dropped), 0) AS closedDrop,
       COALESCE(SUM(CASE WHEN status='ERROR' THEN 1 ELSE 0 END), 0) AS errChunks
     FROM fetch_chunks
     WHERE instrument = ? AND to_iso >= ? AND from_iso <= ?`
  );

  const header = [
    "instrument",
    "year",
    "month",
    "split_note",
    "req_start_iso",
    "req_end_iso",
    "actual_first_ts_utc",
    "actual_last_ts_utc",
    "warmup_start_iso",
    "warmup_bars_1m",
    "expected_open_minutes",
    "scheduled_closed_minutes",
    "received_open_bars",
    "missing_open_minutes",
    "coverage_pct",
    "gap_events",
    "outages_gt60m",
    "largest_gap_minutes",
    "duplicate_rows_in_fetch",
    "invalid_ohlc_dropped",
    "partial_open_dropped",
    "closed_bars_dropped_in_fetch",
    "error_chunks",
    "provider",
    "dataset_sha256",
  ];
  const lines: string[] = [header.join(",")];

  const datasetHashes: Record<string, string> = {};

  for (const s of buildSpecs()) {
    const startMs = Date.parse(`${s.startIso}T00:00:00Z`);
    const endMs = Date.parse(`${s.endIso}T23:59:59.999Z`);
    const warmupStartMs = Date.parse(`${s.warmupStartIso}T00:00:00Z`);

    const warmupBars = (stmtCount.get(s.instrument, warmupStartMs, startMs - 1) as { c: number }).c;
    const bars = stmtBars.all(s.instrument, startMs, endMs) as Candle[];
    const { expectedOpen, scheduledClosed } = countExpectedOpenMinutes(s.instrument, startMs, endMs);

    const hash = crypto.createHash("sha256");
    let prevTime = -1;
    let gapEvents = 0;
    let outagesGt60m = 0;
    let missingOpenFromGaps = 0;
    let largestGapMin = 0;
    let dupInDb = 0;
    let invalidInDb = 0;

    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      if (
        !Number.isFinite(b.open) ||
        !Number.isFinite(b.high) ||
        !Number.isFinite(b.low) ||
        !Number.isFinite(b.close) ||
        b.open <= 0 ||
        b.high < b.low ||
        b.high < Math.max(b.open, b.close) ||
        b.low > Math.min(b.open, b.close)
      ) {
        invalidInDb++;
      }
      if (prevTime === b.time) dupInDb++;
      hash.update(`${b.time},${b.open},${b.high},${b.low},${b.close},${b.volume}\n`);
      if (prevTime > 0 && b.time > prevTime) {
        const miss = countMissingEligibleBetween(s.instrument, prevTime, b.time);
        if (miss > 0) {
          gapEvents++;
          missingOpenFromGaps += miss;
          if (miss > 60) outagesGt60m++;
          if (miss > largestGapMin) largestGapMin = miss;
        }
      }
      prevTime = b.time;
    }

    // Account for leading/trailing missing minutes vs expected open minutes
    const receivedOpen = bars.length;
    const missingTotal = Math.max(0, expectedOpen - receivedOpen);
    const covPct = expectedOpen > 0 ? Number(((receivedOpen / expectedOpen) * 100).toFixed(2)) : 0;
    const sha = hash.digest("hex").slice(0, 16);
    datasetHashes[`${s.instrument}:${s.month}`] = sha;

    const cAgg = stmtChunkAgg.get(s.instrument, s.startIso, s.endIso) as {
      dup: number;
      inv: number;
      openDrop: number;
      closedDrop: number;
      errChunks: number;
    };

    const firstUtc = bars.length > 0 ? new Date(bars[0].time).toISOString() : "";
    const lastUtc = bars.length > 0 ? new Date(bars[bars.length - 1].time).toISOString() : "";

    lines.push(
      [
        s.instrument,
        s.year,
        s.month,
        s.splitNote,
        s.startIso,
        s.endIso,
        firstUtc,
        lastUtc,
        s.warmupStartIso,
        warmupBars,
        expectedOpen,
        scheduledClosed,
        receivedOpen,
        missingTotal,
        covPct.toFixed(2),
        gapEvents,
        outagesGt60m,
        largestGapMin,
        cAgg.dup + dupInDb,
        cAgg.inv + invalidInDb,
        cAgg.openDrop,
        cAgg.closedDrop,
        cAgg.errChunks,
        "FINAGE_REST_1M",
        sha,
      ]
        .map(csvEsc)
        .join(",")
    );
  }

  fs.writeFileSync(OUT_CSV, lines.join("\n") + "\n", "utf8");
  fs.writeFileSync("/tmp/phase02b-coverage-hashes.json", JSON.stringify(datasetHashes, null, 2), "utf8");

  // Print quick summary
  const summary = lines.slice(1).map((l) => l.split(","));
  const byInstYear = new Map<string, { bars: number; exp: number; miss: number; outages: number; months: number; err: number }>();
  for (const row of summary) {
    const k = `${row[0]}_${row[1]}`;
    const cur = byInstYear.get(k) ?? { bars: 0, exp: 0, miss: 0, outages: 0, months: 0, err: 0 };
    cur.months++;
    cur.exp += Number(row[10]);
    cur.bars += Number(row[12]);
    cur.miss += Number(row[13]);
    cur.outages += Number(row[16]);
    cur.err += Number(row[22]);
    byInstYear.set(k, cur);
  }
  console.log("=== PHASE 02B DATA COVERAGE SUMMARY ===");
  for (const [k, v] of byInstYear.entries()) {
    const pct = ((v.bars / v.exp) * 100).toFixed(2);
    console.log(`  ${k}: ${v.months}mo | received=${v.bars} / expected=${v.exp} (${pct}%) | missing=${v.miss} | outages>60m=${v.outages} | errChunks=${v.err}`);
  }
  console.log(`Wrote ${OUT_CSV}`);
  db.close();
}

main();
