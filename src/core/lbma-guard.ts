import type { LbmaFixGuardMode } from "./types";

/**
 * 2026 UK bank holidays (no LBMA Gold Price auctions held).
 */
export const UK_BANK_HOLIDAYS_2026 = new Set<string>([
  "2026-01-01",
  "2026-04-03",
  "2026-04-06",
  "2026-05-04",
  "2026-05-25",
  "2026-08-31",
  "2026-12-25",
  "2026-12-28",
]);

const LONDON_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export interface LondonLocalTime {
  dateIso: string; // YYYY-MM-DD in Europe/London
  weekday: string; // Mon..Sun
  hour: number;
  minute: number;
  minutesSinceMidnight: number;
  isWeekend: boolean;
  isUkBankHoliday: boolean;
}

export function getLondonLocalTime(timestampMs: number): LondonLocalTime {
  const parts = LONDON_FORMATTER.formatToParts(new Date(timestampMs));
  let year = "";
  let month = "";
  let day = "";
  let weekday = "";
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === "year") year = p.value;
    else if (p.type === "month") month = p.value;
    else if (p.type === "day") day = p.value;
    else if (p.type === "weekday") weekday = p.value;
    else if (p.type === "hour") hour = Number(p.value) % 24;
    else if (p.type === "minute") minute = Number(p.value);
  }
  const dateIso = `${year}-${month}-${day}`;
  return {
    dateIso,
    weekday,
    hour,
    minute,
    minutesSinceMidnight: hour * 60 + minute,
    isWeekend: weekday === "Sat" || weekday === "Sun",
    isUkBankHoliday: UK_BANK_HOLIDAYS_2026.has(dateIso),
  };
}

/**
 * Pure causal LBMA Gold Price auction guard using Europe/London timezone
 * (automatically handles GMT 10:30/15:00 UTC and BST 09:30/14:00 UTC).
 * Skips weekends and 2026 UK bank holidays.
 */
export function evaluateLbmaFixGuard(
  timestampMs: number,
  mode?: LbmaFixGuardMode
): { blocked: boolean; reason: string } {
  if (!mode || mode === "OFF") {
    return { blocked: false, reason: "LBMA_GUARD_OFF" };
  }
  const loc = getLondonLocalTime(timestampMs);
  if (loc.isWeekend || loc.isUkBankHoliday) {
    return { blocked: false, reason: "LBMA_NO_AUCTION_HOLIDAY_OR_WEEKEND" };
  }
  const m = loc.minutesSinceMidnight;
  const hhmm = `${String(loc.hour).padStart(2, "0")}:${String(loc.minute).padStart(2, "0")}`;

  if (mode === "SKIP_AUCTION_10M") {
    const inAm = m >= 10 * 60 + 25 && m <= 10 * 60 + 35;
    const inPm = m >= 14 * 60 + 55 && m <= 15 * 60 + 5;
    if (inAm || inPm) {
      return {
        blocked: true,
        reason: `LBMA ${inAm ? "AM (10:30)" : "PM (15:00)"} auction window (${hhmm} London, ${loc.dateIso})`,
      };
    }
  } else if (mode === "SKIP_PM_FIX_20M") {
    if (m >= 14 * 60 + 50 && m <= 15 * 60 + 10) {
      return {
        blocked: true,
        reason: `LBMA PM fix 20m hedging window (${hhmm} London, ${loc.dateIso})`,
      };
    }
  }
  return { blocked: false, reason: "LBMA_CLEAR" };
}
