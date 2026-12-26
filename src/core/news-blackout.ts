import type { NewsBlackoutCoverage, NewsBlackoutEventInput } from "./types";

export interface NewsBlackoutStatus {
  inNewsBlackout: boolean;
  blockingEvent: NewsBlackoutEventInput | null;
  reason: string;
}

/**
 * Pure UTC high-impact USD news blackout evaluator (+/- bufferMinutes, default 15 min).
 * Never fabricates news dates; relies strictly on caller-supplied events from data/news-blackouts.json.
 */
export function evaluateNewsBlackoutWindow(params: {
  barTimeMs: number;
  events?: readonly NewsBlackoutEventInput[];
  bufferMinutes?: number;
  enabled?: boolean;
}): NewsBlackoutStatus {
  const { barTimeMs, events, bufferMinutes = 15, enabled = true } = params;
  if (!enabled || !events || events.length === 0) {
    return {
      inNewsBlackout: false,
      blockingEvent: null,
      reason: "News blackout inactive",
    };
  }
  const bufferMs = Math.max(0, bufferMinutes) * 60_000;
  for (const ev of events) {
    if (Math.abs(barTimeMs - ev.utcMs) <= bufferMs) {
      return {
        inNewsBlackout: true,
        blockingEvent: ev,
        reason: `NEWS_BLACKOUT_USD (${ev.name} ±${bufferMinutes}m)`,
      };
    }
  }
  return {
    inNewsBlackout: false,
    blockingEvent: null,
    reason: "No active USD news blackout",
  };
}

/**
 * Explicitly classifies whether the supplied news calendar covers the evaluated window.
 * If 0 events fall inside [windowStartMs, windowEndMs] and window spans > 10 days, reports MISSING or PARTIAL
 * honestly rather than claiming FULL coverage.
 */
export function assessNewsCalendarCoverage(params: {
  events: readonly NewsBlackoutEventInput[];
  windowStartMs: number;
  windowEndMs: number;
}): NewsBlackoutCoverage {
  const { events, windowStartMs, windowEndMs } = params;
  if (!events || events.length === 0) return "MISSING";

  const spanDays = Math.max(0, (windowEndMs - windowStartMs) / 86_400_000);
  const inWindow = events.filter(
    (e) => e.utcMs >= windowStartMs && e.utcMs <= windowEndMs
  );
  if (inWindow.length === 0) return "MISSING";

  // Major USD releases (CPI/NFP/FOMC/PPI/PCE) occur roughly >= 3x per 30 days
  if (spanDays >= 20 && inWindow.length >= 2) return "FULL";
  if (spanDays < 20 && inWindow.length >= 1) return "FULL";
  return "PARTIAL";
}
