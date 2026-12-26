import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { Instrument } from "../core/types";

export interface LocalArchiveInfo {
  exists: boolean;
  fileName: string;
  sizeMb: number;
  barCount: number;
  firstIso: string | null;
  lastIso: string | null;
}

interface CacheEntry {
  mtimeMs: number;
  sizeBytes: number;
  info: LocalArchiveInfo;
}

const cache = new Map<Instrument, CacheEntry>();

function inspectArchive(instrument: Instrument): LocalArchiveInfo {
  const fileName = `${instrument.toLowerCase()}_1m.jsonl.gz`;
  const filePath = path.join(process.cwd(), "data", fileName);
  if (!fs.existsSync(filePath)) {
    cache.delete(instrument);
    return {
      exists: false,
      fileName,
      sizeMb: 0,
      barCount: 0,
      firstIso: null,
      lastIso: null,
    };
  }

  try {
    const stat = fs.statSync(filePath);
    const prev = cache.get(instrument);
    if (prev && prev.mtimeMs === stat.mtimeMs && prev.sizeBytes === stat.size) {
      return prev.info;
    }

    const raw = zlib.gunzipSync(fs.readFileSync(filePath)).toString("utf-8");
    const lines = raw.split("\n");
    let barCount = 0;
    let firstTime: number | null = null;
    let lastTime: number | null = null;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as { time?: number };
        if (typeof parsed.time === "number" && Number.isFinite(parsed.time)) {
          barCount += 1;
          if (firstTime === null || parsed.time < firstTime) firstTime = parsed.time;
          if (lastTime === null || parsed.time > lastTime) lastTime = parsed.time;
        }
      } catch {
        // Ignore malformed line
      }
    }

    const info: LocalArchiveInfo = {
      exists: true,
      fileName,
      sizeMb: Number((stat.size / 1024 / 1024).toFixed(2)),
      barCount,
      firstIso: firstTime !== null ? new Date(firstTime).toISOString().slice(0, 10) : null,
      lastIso: lastTime !== null ? new Date(lastTime).toISOString().slice(0, 10) : null,
    };
    cache.set(instrument, { mtimeMs: stat.mtimeMs, sizeBytes: stat.size, info });
    return info;
  } catch {
    return {
      exists: false,
      fileName,
      sizeMb: 0,
      barCount: 0,
      firstIso: null,
      lastIso: null,
    };
  }
}

export function getLocalArchivesStatus(): Record<Instrument, LocalArchiveInfo> {
  return {
    XAUUSD: inspectArchive("XAUUSD"),
    BTCUSD: inspectArchive("BTCUSD"),
  };
}
