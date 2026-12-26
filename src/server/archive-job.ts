import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { isXauMarketClosedUtc } from "@/core/regime-gate";
import type { Candle, Instrument } from "@/core/types";
import {
  buildDynamicFinageChunks,
  buildMissingDayChunks,
  fetchFinage1mChunk,
  isValidIsoDate,
  MAX_DAYS_PER_CHUNK,
  mergeCanonical1mBars,
  shiftIsoDateDays,
} from "@/data/finage-rest";

const CHECKPOINT_EVERY_CHUNKS = 20;
const CHUNK_PACING_MS = 220;

export interface DatasetHealthAudit {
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
  fetchedChunks: number;
  skippedChunks: number;
  failedChunks: string[];
}

export interface ArchiveJobState {
  status: "IDLE" | "RUNNING" | "COMPLETED" | "FAILED";
  startedAt: number | null;
  finishedAt: number | null;
  startIso: string | null;
  endIso: string | null;
  force: boolean;
  currentInstrument: Instrument | null;
  currentChunkIndex: number;
  currentChunkTotal: number;
  currentChunkLabel: string | null;
  fetchedChunks: number;
  skippedChunks: number;
  failedChunksCount: number;
  uniqueBars: number;
  audits: DatasetHealthAudit[];
  error: string | null;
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

function loadExistingBars(
  filePath: string,
  instrument: Instrument,
  currentMinuteUtc: number
): Candle[] {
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
  maxAttempts = 4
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
      const msg = err instanceof Error ? err.message : String(err);
      const is429 = msg.includes("HTTP 429");
      const waitMs = is429 ? 2_500 * attempt : 750 * Math.pow(2, attempt - 1);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

function writeAtomicGzip(
  outPath: string,
  bars: readonly Candle[]
): { sizeMb: number; sha256: string } {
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
  fetchedChunks: number,
  skippedChunks: number,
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
    fetchedChunks,
    skippedChunks,
    failedChunks,
  };
}

export async function downloadArchiveInstrument(params: {
  instrument: Instrument;
  startIso: string;
  endIso: string;
  apiKey: string;
  force: boolean;
  shouldAbort?: () => boolean;
  onProgress?: (p: {
    chunkIndex: number;
    chunkTotal: number;
    chunkLabel: string;
    fetchedChunks: number;
    skippedChunks: number;
    failedChunksCount: number;
    uniqueBars: number;
  }) => void;
  onCheckpoint?: (barCount: number, sizeMb: number) => void;
}): Promise<DatasetHealthAudit | null> {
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

  const failedChunks: string[] = [];
  let fetchedChunks = 0;
  let sinceCheckpoint = 0;

  for (let i = 0; i < chunks.length; i++) {
    if (params.shouldAbort?.()) break;
    const c = chunks[i];
    const label = `${c.from}..${c.to}`;

    if (fetchedChunks > 0) {
      await new Promise((r) => setTimeout(r, CHUNK_PACING_MS));
    }

    try {
      const bars = await fetchChunkWithRetry(instrument, c.from, c.to, apiKey, 4);
      const clean = mergeCanonical1mBars([bars], currentMinuteUtc, instrument);
      for (const b of clean) {
        dedup.set(b.time, b);
      }
      fetchedChunks += 1;
      sinceCheckpoint += 1;

      if (sinceCheckpoint >= CHECKPOINT_EVERY_CHUNKS) {
        const snap = Array.from(dedup.values()).sort((a, b) => a.time - b.time);
        const ckpt = writeAtomicGzip(outPath, snap);
        sinceCheckpoint = 0;
        params.onCheckpoint?.(snap.length, ckpt.sizeMb);
      }
    } catch (err) {
      failedChunks.push(label);
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("HTTP 401") || msg.includes("HTTP 403")) {
        throw err;
      }
    }

    params.onProgress?.({
      chunkIndex: i + 1,
      chunkTotal: chunks.length,
      chunkLabel: label,
      fetchedChunks,
      skippedChunks,
      failedChunksCount: failedChunks.length,
      uniqueBars: dedup.size,
    });
  }

  const sorted = Array.from(dedup.values()).sort((a, b) => a.time - b.time);
  if (sorted.length === 0) {
    return null;
  }

  const saved = writeAtomicGzip(outPath, sorted);
  return computeDatasetHealth(
    instrument,
    outPath,
    sorted,
    saved.sizeMb,
    saved.sha256,
    fetchedChunks,
    skippedChunks,
    failedChunks
  );
}

class ArchiveJobManager {
  private state: ArchiveJobState = {
    status: "IDLE",
    startedAt: null,
    finishedAt: null,
    startIso: null,
    endIso: null,
    force: false,
    currentInstrument: null,
    currentChunkIndex: 0,
    currentChunkTotal: 0,
    currentChunkLabel: null,
    fetchedChunks: 0,
    skippedChunks: 0,
    failedChunksCount: 0,
    uniqueBars: 0,
    audits: [],
    error: null,
  };

  getState(): ArchiveJobState {
    return { ...this.state, audits: [...this.state.audits] };
  }

  start(params: {
    instruments: Instrument[];
    days?: number;
    startDate?: string;
    endDate?: string;
    force?: boolean;
  }): ArchiveJobState {
    if (this.state.status === "RUNNING") {
      return this.getState();
    }

    const apiKey = (process.env.FINAGE_API_KEY || "").trim();
    if (!apiKey) {
      throw new Error("FINAGE_API_KEY is not configured on the server.");
    }

    const todayUtcIso = new Date().toISOString().slice(0, 10);
    let startIso: string;
    let endIso: string;
    if (params.startDate && params.endDate) {
      if (!isValidIsoDate(params.startDate) || !isValidIsoDate(params.endDate)) {
        throw new Error("startDate and endDate must be valid YYYY-MM-DD UTC dates.");
      }
      if (params.startDate > params.endDate || params.endDate > todayUtcIso) {
        throw new Error("Invalid date range.");
      }
      startIso = params.startDate;
      endIso = params.endDate;
    } else {
      const rawDays = Number(params.days ?? 730);
      const days = Number.isFinite(rawDays) ? Math.max(1, Math.min(1825, Math.floor(rawDays))) : 730;
      endIso = todayUtcIso;
      startIso = shiftIsoDateDays(endIso, -(days - 1));
    }

    this.state = {
      status: "RUNNING",
      startedAt: Date.now(),
      finishedAt: null,
      startIso,
      endIso,
      force: Boolean(params.force),
      currentInstrument: params.instruments[0] ?? null,
      currentChunkIndex: 0,
      currentChunkTotal: 0,
      currentChunkLabel: null,
      fetchedChunks: 0,
      skippedChunks: 0,
      failedChunksCount: 0,
      uniqueBars: 0,
      audits: [],
      error: null,
    };

    void (async () => {
      try {
        for (const inst of params.instruments) {
          this.state.currentInstrument = inst;
          this.state.currentChunkIndex = 0;
          this.state.currentChunkTotal = 0;
          const audit = await downloadArchiveInstrument({
            instrument: inst,
            startIso,
            endIso,
            apiKey,
            force: Boolean(params.force),
            onProgress: (p) => {
              this.state.currentChunkIndex = p.chunkIndex;
              this.state.currentChunkTotal = p.chunkTotal;
              this.state.currentChunkLabel = p.chunkLabel;
              this.state.fetchedChunks = p.fetchedChunks;
              this.state.skippedChunks = p.skippedChunks;
              this.state.failedChunksCount = p.failedChunksCount;
              this.state.uniqueBars = p.uniqueBars;
            },
          });
          if (audit) {
            this.state.audits.push(audit);
          }
        }
        this.state.status = "COMPLETED";
        this.state.finishedAt = Date.now();
        this.state.currentInstrument = null;
      } catch (err) {
        this.state.status = "FAILED";
        this.state.finishedAt = Date.now();
        this.state.error = err instanceof Error ? err.message : String(err);
      }
    })();

    return this.getState();
  }
}

const globalForArchiveJob = globalThis as unknown as { __finageArchiveJob?: ArchiveJobManager };

export function getArchiveJobManager(): ArchiveJobManager {
  if (!globalForArchiveJob.__finageArchiveJob) {
    globalForArchiveJob.__finageArchiveJob = new ArchiveJobManager();
  }
  return globalForArchiveJob.__finageArchiveJob;
}
