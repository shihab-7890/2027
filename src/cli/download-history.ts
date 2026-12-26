/**
 * Permanent 2-Year Canonical 1-Minute History Downloader (XAUUSD & BTCUSD).
 * Safe to interrupt & re-run:
 * - Uses 5-day dynamic chunks against Finage REST endpoints
 * - Smart resume skips already-covered past chunks unless --force is passed
 * - Strips XAUUSD closed-market/flat rollover bars and malformed/open candles
 * - Writes atomically (.tmp -> rename) every 20 newly fetched chunks and on SIGINT
 * - Prints a Dataset Health Audit (coverage %, gaps, checksum) after saving
 *
 * Usage:
 *   npm run download:history
 *   npx tsx src/cli/download-history.ts --days=730 --instrument=ALL
 *   npx tsx src/cli/download-history.ts --from=2025-01-01 --to=2026-12-23 --instrument=XAUUSD --force
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { isXauMarketClosedUtc } from "../core/regime-gate";
import type { Candle, Instrument } from "../core/types";
import {
  buildDynamicFinageChunks,
  buildMissingDayChunks,
  fetchFinage1mChunk,
  isValidIsoDate,
  MAX_DAYS_PER_CHUNK,
  mergeCanonical1mBars,
  shiftIsoDateDays,
} from "../data/finage-rest";
import { loadLocalEnv } from "../lib/env";

const CHECKPOINT_EVERY_CHUNKS = 20;
const CHUNK_PACING_MS = 220;

interface DatasetHealthAudit {
  instrument: Instrument;
  filePath: string;
  barCount: number;
  firstUtc: string;
  lastUtc: string;
  sizeMb: number;
  sha256: string;
  eligibleMinutes: number;
  coveragePct: number;
  gapEvents: number;
  missingMinutes: number;
  largestGapMinutes: number;
  failedChunks: string[];
}

function parseArg(prefix: string, fallback: string): string {
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

function isRetryableError(err: unknown): boolean {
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

function loadExistingBars(filePath: string, instrument: Instrument, currentMinuteUtc: number): Candle[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const text = zlib.gunzipSync(fs.readFileSync(filePath)).toString("utf-8");
    const bars: Candle[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as Candle;
        if (Number.isFinite(parsed.time) && Number.isFinite(parsed.close)) {
          bars.push(parsed);
        }
      } catch {
        // Skip corrupt line safely
      }
    }
    return mergeCanonical1mBars([bars], currentMinuteUtc, instrument);
  } catch {
    return [];
  }
}

async function fetchChunkWithRetry(
  instrument: Instrument,
  from: string,
  to: string,
  apiKey: string,
  maxAttempts = 3
): Promise<Candle[]> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fetchFinage1mChunk(instrument, from, to, apiKey);
    } catch (err) {
      lastErr = err;
      if (!isRetryableError(err) || attempt === maxAttempts) {
        throw err;
      }
      const waitMs = 750 * Math.pow(2, attempt - 1);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

function writeAtomicGzip(outPath: string, bars: readonly Candle[]): { sizeMb: number; sha256: string } {
  const jsonl = bars.map((b) => JSON.stringify(b)).join("\n") + "\n";
  const gz = zlib.gzipSync(Buffer.from(jsonl, "utf-8"));
  const sha256 = crypto.createHash("sha256").update(gz).digest("hex");
  const tmpPath = `${outPath}.tmp`;
  fs.writeFileSync(tmpPath, gz);
  fs.renameSync(tmpPath, outPath);
  return {
    sizeMb: Number((gz.byteLength / 1024 / 1024).toFixed(2)),
    sha256,
  };
}

function computeDatasetHealth(
  instrument: Instrument,
  filePath: string,
  sorted: readonly Candle[],
  sizeMb: number,
  sha256: string,
  failedChunks: string[]
): DatasetHealthAudit {
  const firstMs = sorted[0].time;
  const lastMs = sorted[sorted.length - 1].time;

  let eligibleMinutes = 0;
  if (instrument === "XAUUSD") {
    for (let t = firstMs; t <= lastMs; t += 60_000) {
      if (!isXauMarketClosedUtc(t)) eligibleMinutes += 1;
    }
  } else {
    eligibleMinutes = Math.floor((lastMs - firstMs) / 60_000) + 1;
  }

  let gapEvents = 0;
  let missingMinutes = 0;
  let largestGapMinutes = 0;
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1].time;
    const cur = sorted[i].time;
    if (cur <= prev + 60_000) continue;

    let missing = 0;
    if (instrument === "XAUUSD") {
      for (let t = prev + 60_000; t < cur; t += 60_000) {
        if (!isXauMarketClosedUtc(t)) missing += 1;
      }
    } else {
      missing = Math.round((cur - prev) / 60_000) - 1;
    }
    if (missing > 0) {
      gapEvents += 1;
      missingMinutes += missing;
      if (missing > largestGapMinutes) largestGapMinutes = missing;
    }
  }

  const coveragePct =
    eligibleMinutes > 0 ? Number(((sorted.length / eligibleMinutes) * 100).toFixed(2)) : 0;

  return {
    instrument,
    filePath,
    barCount: sorted.length,
    firstUtc: new Date(firstMs).toISOString(),
    lastUtc: new Date(lastMs).toISOString(),
    sizeMb,
    sha256,
    eligibleMinutes,
    coveragePct,
    gapEvents,
    missingMinutes,
    largestGapMinutes,
    failedChunks,
  };
}

let interrupted = false;
process.on("SIGINT", () => {
  interrupted = true;
  console.warn("\nSIGINT received — finishing current step and writing atomic checkpoint...");
});

async function downloadInstrument(params: {
  instrument: Instrument;
  startIso: string;
  endIso: string;
  apiKey: string;
  force: boolean;
}): Promise<void> {
  const { instrument, startIso, endIso, apiKey, force } = params;
  const outDir = path.join(process.cwd(), "data");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `${instrument.toLowerCase()}_1m.jsonl.gz`);
  const currentMinuteUtc = Math.floor(Date.now() / 60_000) * 60_000;
  const todayUtcIso = new Date(currentMinuteUtc).toISOString().slice(0, 10);

  const existing = loadExistingBars(outPath, instrument, currentMinuteUtc);
  const dedup = new Map<number, Candle>();
  for (const b of existing) dedup.set(b.time, b);

  let chunks = buildDynamicFinageChunks(startIso, endIso, MAX_DAYS_PER_CHUNK);
  let skippedChunks = 0;
  if (!force && existing.length > 0) {
    const plan = buildMissingDayChunks({
      instrument,
      startIso,
      endIso,
      existingBars: existing,
      todayUtcIso,
      maxDaysPerChunk: MAX_DAYS_PER_CHUNK,
    });
    chunks = plan.chunks;
    skippedChunks = plan.skippedDays;
  }

  console.log(
    `\n[${instrument}] Syncing ${startIso} -> ${endIso} in ${chunks.length} gap/target chunk(s) (existing clean bars: ${existing.length.toLocaleString()}, skipped complete days: ${skippedChunks}, force=${force})...`
  );

  const failedChunks: string[] = [];
  let fetchedChunks = 0;
  let sinceCheckpoint = 0;

  for (let i = 0; i < chunks.length; i++) {
    if (interrupted) break;
    const c = chunks[i];

    if (fetchedChunks > 0) {
      await new Promise((r) => setTimeout(r, CHUNK_PACING_MS));
    }

    try {
      const bars = await fetchChunkWithRetry(instrument, c.from, c.to, apiKey, 3);
      const clean = mergeCanonical1mBars([bars], currentMinuteUtc, instrument);
      for (const b of clean) {
        dedup.set(b.time, b);
      }
      fetchedChunks += 1;
      sinceCheckpoint += 1;
      process.stdout.write(
        `\r  Chunk ${i + 1}/${chunks.length} (${c.from}..${c.to}) | +${clean.length} bars | Fetched: ${fetchedChunks}, Skipped: ${skippedChunks}, Unique: ${dedup.size.toLocaleString()}`
      );

      if (sinceCheckpoint >= CHECKPOINT_EVERY_CHUNKS) {
        const snap = Array.from(dedup.values()).sort((a, b) => a.time - b.time);
        const ckpt = writeAtomicGzip(outPath, snap);
        sinceCheckpoint = 0;
        console.log(
          `\n  [checkpoint] Saved ${snap.length.toLocaleString()} bars (${ckpt.sizeMb.toFixed(2)} MB)`
        );
      }
    } catch (err) {
      failedChunks.push(`${c.from}..${c.to}`);
      console.error(
        `\n  Chunk ${c.from}..${c.to} failed:`,
        err instanceof Error ? err.message : err
      );
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("HTTP 401") || msg.includes("HTTP 403")) {
        console.error(`  Aborting ${instrument} due to auth error.`);
        break;
      }
    }
  }

  const sorted = Array.from(dedup.values()).sort((a, b) => a.time - b.time);
  if (sorted.length === 0) {
    console.error(`\n[${instrument}] No clean candles available; skipping file write.`);
    return;
  }

  const saved = writeAtomicGzip(outPath, sorted);
  const audit = computeDatasetHealth(
    instrument,
    outPath,
    sorted,
    saved.sizeMb,
    saved.sha256,
    failedChunks
  );

  console.log(`\n\n=== Dataset Health Audit: ${audit.instrument} ===`);
  console.log(`File          : ${audit.filePath}`);
  console.log(`Bars (1m)     : ${audit.barCount.toLocaleString()} closed canonical bars`);
  console.log(`Span (UTC)    : ${audit.firstUtc} -> ${audit.lastUtc}`);
  console.log(`Size / SHA256 : ${audit.sizeMb.toFixed(2)} MB | ${audit.sha256}`);
  console.log(`Chunks        : ${fetchedChunks} fetched, ${skippedChunks} skipped, ${audit.failedChunks.length} failed`);
  console.log(
    `Coverage      : ${audit.coveragePct.toFixed(2)}% (${audit.barCount.toLocaleString()} / ${audit.eligibleMinutes.toLocaleString()} eligible min)`
  );
  console.log(
    `Gap Hygiene   : ${audit.gapEvents} gap event(s), ${audit.missingMinutes.toLocaleString()} missing eligible min, largest gap ${audit.largestGapMinutes.toLocaleString()} min`
  );
  if (audit.failedChunks.length > 0) {
    console.warn(`Failed Chunks : ${audit.failedChunks.join(", ")} (re-run to resume)`);
  }
}

async function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: npx tsx src/cli/download-history.ts [--instrument=ALL|XAUUSD|BTCUSD] [--days=730] [--from=YYYY-MM-DD --to=YYYY-MM-DD] [--force]"
    );
    return;
  }

  loadLocalEnv();
  const apiKey = (process.env.FINAGE_API_KEY || "").trim();
  if (!apiKey) {
    console.error("ERROR: Set FINAGE_API_KEY in .env.local or environment before downloading history.");
    process.exit(1);
  }

  const todayUtcIso = new Date().toISOString().slice(0, 10);
  const rawFrom = parseArg("--from=", "").trim();
  const rawTo = parseArg("--to=", "").trim();
  const force = process.argv.includes("--force");

  let startIso: string;
  let endIso: string;
  if (rawFrom || rawTo) {
    if (!rawFrom || !rawTo) {
      console.error("ERROR: Both --from=YYYY-MM-DD and --to=YYYY-MM-DD are required when specifying dates.");
      process.exit(1);
    }
    if (!isValidIsoDate(rawFrom) || !isValidIsoDate(rawTo)) {
      console.error("ERROR: --from and --to must be valid YYYY-MM-DD UTC dates.");
      process.exit(1);
    }
    if (rawFrom > rawTo) {
      console.error("ERROR: --from must be on or before --to.");
      process.exit(1);
    }
    if (rawTo > todayUtcIso) {
      console.error("ERROR: --to cannot be in the future (UTC).");
      process.exit(1);
    }
    startIso = rawFrom;
    endIso = rawTo;
  } else {
    const rawDays = Number(parseArg("--days=", "730"));
    const days = Number.isFinite(rawDays) ? Math.max(1, Math.min(1825, Math.floor(rawDays))) : 730;
    endIso = todayUtcIso;
    startIso = shiftIsoDateDays(endIso, -(days - 1));
  }

  const target = parseArg("--instrument=", "ALL").toUpperCase();
  if (target !== "ALL" && target !== "XAUUSD" && target !== "BTCUSD") {
    console.error(`ERROR: Invalid --instrument=${target}. Expected XAUUSD, BTCUSD, or ALL.`);
    process.exit(1);
  }

  const list: Instrument[] = target === "ALL" ? ["XAUUSD", "BTCUSD"] : [target];
  for (const inst of list) {
    if (interrupted) break;
    await downloadInstrument({ instrument: inst, startIso, endIso, apiKey, force });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
