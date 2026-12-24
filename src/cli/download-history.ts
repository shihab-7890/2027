/**
 * Run ONCE to download 2 years of canonical 1-minute XAUUSD & BTCUSD candles from Finage
 * into permanent compressed local files (data/xauusd_1m.jsonl.gz, data/btcusd_1m.jsonl.gz).
 * Safe to re-run: merges with existing local bars, retries transient errors, and writes atomically.
 *
 * Usage:
 *   npm run download:history
 *   npx tsx src/cli/download-history.ts --days=730 --instrument=XAUUSD
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  buildDynamicFinageChunks,
  fetchFinage1mChunk,
  MAX_DAYS_PER_CHUNK,
} from "../data/finage-rest";
import type { Candle, Instrument } from "../core/types";
import { loadLocalEnv } from "../lib/env";

function parseArg(prefix: string, fallback: string): string {
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

function loadExistingBars(filePath: string): Candle[] {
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
        // Skip corrupt line
      }
    }
    return bars;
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
      if (attempt < maxAttempts) {
        const waitMs = 750 * Math.pow(2, attempt - 1);
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }
  throw lastErr;
}

async function downloadInstrument(instrument: Instrument, days: number, apiKey: string): Promise<void> {
  const outDir = path.join(process.cwd(), "data");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `${instrument.toLowerCase()}_1m.jsonl.gz`);

  // Preserve & merge any existing permanent local candles
  const existing = loadExistingBars(outPath);
  const dedup = new Map<number, Candle>();
  for (const b of existing) dedup.set(b.time, b);

  const end = new Date();
  const start = new Date(end.getTime() - days * 86_400_000);
  const startIso = start.toISOString().slice(0, 10);
  const endIso = end.toISOString().slice(0, 10);
  const chunks = buildDynamicFinageChunks(startIso, endIso, MAX_DAYS_PER_CHUNK);
  const currentMinuteUtc = Math.floor(Date.now() / 60_000) * 60_000;

  console.log(
    `\n[${instrument}] Downloading ${days} days (${startIso} -> ${endIso}) in ${chunks.length} chunks (existing local bars: ${existing.length.toLocaleString()})...`
  );

  const failedChunks: string[] = [];

  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    try {
      const bars = await fetchChunkWithRetry(instrument, c.from, c.to, apiKey, 3);
      for (const b of bars) {
        // Store strictly closed canonical 1m bars only
        if (b.time < currentMinuteUtc) {
          dedup.set(b.time, b);
        }
      }
      process.stdout.write(
        `\r  Chunk ${i + 1}/${chunks.length} (${c.from}..${c.to}) | Unique bars: ${dedup.size.toLocaleString()}`
      );
      await new Promise((r) => setTimeout(r, 250));
    } catch (err) {
      failedChunks.push(`${c.from}..${c.to}`);
      console.error(
        `\n  Chunk ${c.from}..${c.to} failed after 3 attempts:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  const sorted = Array.from(dedup.values()).sort((a, b) => a.time - b.time);
  if (sorted.length === 0) {
    console.error(`\n[${instrument}] No candles downloaded; skipping file write.`);
    return;
  }

  const jsonl = sorted.map((b) => JSON.stringify(b)).join("\n") + "\n";
  const gz = zlib.gzipSync(Buffer.from(jsonl, "utf-8"));
  const sha256 = crypto.createHash("sha256").update(gz).digest("hex").slice(0, 16);

  // Atomic file replacement so crashes never corrupt permanent local history
  const tmpPath = `${outPath}.tmp`;
  fs.writeFileSync(tmpPath, gz);
  fs.renameSync(tmpPath, outPath);

  console.log(
    `\n[${instrument}] Saved ${sorted.length.toLocaleString()} closed 1m candles -> ${outPath} (${(
      gz.byteLength /
      1024 /
      1024
    ).toFixed(2)} MB, sha256:${sha256}...)`
  );
  if (failedChunks.length > 0) {
    console.warn(
      `[${instrument}] WARNING: ${failedChunks.length} chunk(s) failed (${failedChunks.join(
        ", "
      )}). Re-run to fill gaps safely.`
    );
  }
}

async function main() {
  loadLocalEnv();
  const apiKey = (process.env.FINAGE_API_KEY || "").trim();
  if (!apiKey) {
    console.error("ERROR: Set FINAGE_API_KEY in .env.local or environment before downloading history.");
    process.exit(1);
  }

  const rawDays = Number(parseArg("--days=", "730"));
  const days = Number.isFinite(rawDays) ? Math.max(1, Math.min(1825, Math.floor(rawDays))) : 730;
  const target = parseArg("--instrument=", "ALL").toUpperCase();
  if (target !== "ALL" && target !== "XAUUSD" && target !== "BTCUSD") {
    console.error(`ERROR: Invalid --instrument=${target}. Expected XAUUSD, BTCUSD, or ALL.`);
    process.exit(1);
  }

  const list: Instrument[] = target === "ALL" ? ["XAUUSD", "BTCUSD"] : [target];
  for (const inst of list) {
    await downloadInstrument(inst, days, apiKey);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
