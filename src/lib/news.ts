import fs from "node:fs";
import path from "node:path";
import type { NewsBlackoutEvent } from "../core/regime-gate";

export interface LoadedNewsBlackouts {
  bufferMinutes: number;
  events: NewsBlackoutEvent[];
}

export function loadNewsBlackouts(cwd = process.cwd()): LoadedNewsBlackouts {
  try {
    const file = path.join(cwd, "data", "news-blackouts.json");
    if (!fs.existsSync(file)) return { bufferMinutes: 30, events: [] };
    const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as {
      bufferMinutes?: number;
      events?: { name: string; utc: string }[];
    };
    const bufferMinutes =
      typeof raw.bufferMinutes === "number" && Number.isFinite(raw.bufferMinutes) && raw.bufferMinutes >= 0
        ? raw.bufferMinutes
        : 30;
    const events: NewsBlackoutEvent[] = (raw.events ?? [])
      .map((e) => ({
        name: String(e.name ?? "Macro Event"),
        utcMs: new Date(e.utc).getTime(),
      }))
      .filter((e) => Number.isFinite(e.utcMs));
    return { bufferMinutes, events };
  } catch {
    return { bufferMinutes: 30, events: [] };
  }
}
