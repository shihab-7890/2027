import { getNewYorkLocalTime } from "./sim-helpers";
import type { NewsBlackoutCoverage, NewsBlackoutEventInput } from "./types";

export type MacroEventCategory = "NFP" | "CPI" | "FOMC" | "GDP_PCE" | "CME_EARLY_HALT";

export interface MacroCalendarEvent {
  id: string;
  label: string;
  shortLabel: string;
  category: MacroEventCategory;
  year: 2026 | 2027;
  /** Event release / halt time in exact UTC epoch ms (DST-resolved from America/New_York) */
  utcMs: number;
  utcIso: string;
  /** Exact blackout start UTC epoch ms (inclusive) */
  blackoutStartMs: number;
  /** Exact blackout end UTC epoch ms (inclusive) */
  blackoutEndMs: number;
  /** Optional force-flat UTC epoch ms (e.g., MLK Jr. Day 14:00 ET ahead of 14:30 ET CME halt) */
  forceFlatUtcMs?: number;
  preMinutes: number;
  postMinutes: number;
}

/**
 * Pure DST-exact conversion from America/New_York local wall-clock time to UTC epoch ms.
 * Zero Node, Next.js, React, SQLite, network, or environment dependencies.
 */
export function easternWallTimeToUtcMs(
  year: number,
  month1: number,
  day: number,
  hour24: number,
  minute: number
): number {
  // Start with UTC assumption, then iteratively align America/New_York wall clock
  const targetMinutes = hour24 * 60 + minute;
  const targetDateIso = `${String(year).padStart(4, "0")}-${String(month1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  // First guess: EST (UTC-5)
  let guessMs = Date.UTC(year, month1 - 1, day, hour24 + 5, minute, 0, 0);
  for (let i = 0; i < 3; i++) {
    const ny = getNewYorkLocalTime(guessMs);
    if (ny.dateIso === targetDateIso && ny.minutesSinceMidnight === targetMinutes) {
      return guessMs;
    }
    const nyYear = Number(ny.dateIso.slice(0, 4));
    const nyMonth = Number(ny.dateIso.slice(5, 7));
    const nyDay = Number(ny.dateIso.slice(8, 10));
    const nyAsUtcMs = Date.UTC(nyYear, nyMonth - 1, nyDay, ny.hour, ny.minute, 0, 0);
    const targetAsUtcMs = Date.UTC(year, month1 - 1, day, hour24, minute, 0, 0);
    guessMs += targetAsUtcMs - nyAsUtcMs;
  }
  return guessMs;
}

function makeEtEvent(params: {
  id: string;
  label: string;
  shortLabel: string;
  category: MacroEventCategory;
  year: 2026 | 2027;
  date: `${number}-${number}-${number}`;
  hourEt: number;
  minuteEt: number;
  preMinutes?: number;
  postMinutes?: number;
  forceFlatEt?: { hourEt: number; minuteEt: number };
}): MacroCalendarEvent {
  const [y, m, d] = params.date.split("-").map(Number);
  const utcMs = easternWallTimeToUtcMs(y, m, d, params.hourEt, params.minuteEt);
  const preMinutes =
    params.preMinutes ?? (params.category === "FOMC" ? 20 : 20);
  const postMinutes =
    params.postMinutes ?? (params.category === "FOMC" ? 60 : 20);
  const forceFlatUtcMs = params.forceFlatEt
    ? easternWallTimeToUtcMs(y, m, d, params.forceFlatEt.hourEt, params.forceFlatEt.minuteEt)
    : undefined;
  return {
    id: params.id,
    label: params.label,
    shortLabel: params.shortLabel,
    category: params.category,
    year: params.year,
    utcMs,
    utcIso: new Date(utcMs).toISOString(),
    blackoutStartMs: utcMs - preMinutes * 60_000,
    blackoutEndMs: utcMs + postMinutes * 60_000,
    ...(forceFlatUtcMs !== undefined ? { forceFlatUtcMs } : {}),
    preMinutes,
    postMinutes,
  };
}

/**
 * Deterministic high-impact US macro Gold catalysts & CME early-close halts.
 * - Full 2026 schedule (32 official Federal Reserve FOMC + BLS NFP + BLS CPI events matching data/news-blackouts.json, DST-safe ET->UTC).
 *   Standard window: -20m / +20m around NFP & CPI; -20m / +60m around FOMC (covers press conference).
 * - Mandatory January 2027 live schedule (5 events including MLK Jr. Day CME Metals early halt & GDP/PCE).
 */
export const MACRO_CALENDAR_EVENTS: readonly MacroCalendarEvent[] = [
  // --- 2026 Official BLS NFP / BLS CPI / FOMC (32 events) ---
  makeEtEvent({ id: "2026-01-09-NFP", label: "US Non-Farm Payrolls (Dec 2025)", shortLabel: "NFP", category: "NFP", year: 2026, date: "2026-01-09", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-01-13-CPI", label: "US CPI Release (Dec 2025)", shortLabel: "CPI", category: "CPI", year: 2026, date: "2026-01-13", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-01-28-FOMC", label: "FOMC Rate Decision", shortLabel: "FOMC", category: "FOMC", year: 2026, date: "2026-01-28", hourEt: 14, minuteEt: 0 }),
  makeEtEvent({ id: "2026-02-11-NFP", label: "US Non-Farm Payrolls (Jan 2026, rescheduled)", shortLabel: "NFP", category: "NFP", year: 2026, date: "2026-02-11", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-02-13-CPI", label: "US CPI Release (Jan 2026, rescheduled)", shortLabel: "CPI", category: "CPI", year: 2026, date: "2026-02-13", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-03-06-NFP", label: "US Non-Farm Payrolls (Feb 2026)", shortLabel: "NFP", category: "NFP", year: 2026, date: "2026-03-06", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-03-11-CPI", label: "US CPI Release (Feb 2026)", shortLabel: "CPI", category: "CPI", year: 2026, date: "2026-03-11", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-03-18-FOMC", label: "FOMC Rate Decision & SEP", shortLabel: "FOMC", category: "FOMC", year: 2026, date: "2026-03-18", hourEt: 14, minuteEt: 0 }),
  makeEtEvent({ id: "2026-04-03-NFP", label: "US Non-Farm Payrolls (Mar 2026)", shortLabel: "NFP", category: "NFP", year: 2026, date: "2026-04-03", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-04-10-CPI", label: "US CPI Release (Mar 2026)", shortLabel: "CPI", category: "CPI", year: 2026, date: "2026-04-10", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-04-29-FOMC", label: "FOMC Rate Decision", shortLabel: "FOMC", category: "FOMC", year: 2026, date: "2026-04-29", hourEt: 14, minuteEt: 0 }),
  makeEtEvent({ id: "2026-05-08-NFP", label: "US Non-Farm Payrolls (Apr 2026)", shortLabel: "NFP", category: "NFP", year: 2026, date: "2026-05-08", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-05-12-CPI", label: "US CPI Release (Apr 2026)", shortLabel: "CPI", category: "CPI", year: 2026, date: "2026-05-12", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-06-05-NFP", label: "US Non-Farm Payrolls (May 2026)", shortLabel: "NFP", category: "NFP", year: 2026, date: "2026-06-05", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-06-10-CPI", label: "US CPI Release (May 2026)", shortLabel: "CPI", category: "CPI", year: 2026, date: "2026-06-10", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-06-17-FOMC", label: "FOMC Rate Decision & SEP", shortLabel: "FOMC", category: "FOMC", year: 2026, date: "2026-06-17", hourEt: 14, minuteEt: 0 }),
  makeEtEvent({ id: "2026-07-02-NFP", label: "US Non-Farm Payrolls (Jun 2026, holiday-shifted)", shortLabel: "NFP", category: "NFP", year: 2026, date: "2026-07-02", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-07-14-CPI", label: "US CPI Release (Jun 2026)", shortLabel: "CPI", category: "CPI", year: 2026, date: "2026-07-14", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-07-29-FOMC", label: "FOMC Rate Decision", shortLabel: "FOMC", category: "FOMC", year: 2026, date: "2026-07-29", hourEt: 14, minuteEt: 0 }),
  makeEtEvent({ id: "2026-08-07-NFP", label: "US Non-Farm Payrolls (Jul 2026)", shortLabel: "NFP", category: "NFP", year: 2026, date: "2026-08-07", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-08-12-CPI", label: "US CPI Release (Jul 2026)", shortLabel: "CPI", category: "CPI", year: 2026, date: "2026-08-12", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-09-04-NFP", label: "US Non-Farm Payrolls (Aug 2026)", shortLabel: "NFP", category: "NFP", year: 2026, date: "2026-09-04", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-09-11-CPI", label: "US CPI Release (Aug 2026)", shortLabel: "CPI", category: "CPI", year: 2026, date: "2026-09-11", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-09-16-FOMC", label: "FOMC Rate Decision & SEP", shortLabel: "FOMC", category: "FOMC", year: 2026, date: "2026-09-16", hourEt: 14, minuteEt: 0 }),
  makeEtEvent({ id: "2026-10-02-NFP", label: "US Non-Farm Payrolls (Sep 2026)", shortLabel: "NFP", category: "NFP", year: 2026, date: "2026-10-02", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-10-14-CPI", label: "US CPI Release (Sep 2026)", shortLabel: "CPI", category: "CPI", year: 2026, date: "2026-10-14", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-10-28-FOMC", label: "FOMC Rate Decision", shortLabel: "FOMC", category: "FOMC", year: 2026, date: "2026-10-28", hourEt: 14, minuteEt: 0 }),
  makeEtEvent({ id: "2026-11-06-NFP", label: "US Non-Farm Payrolls (Oct 2026)", shortLabel: "NFP", category: "NFP", year: 2026, date: "2026-11-06", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-11-10-CPI", label: "US CPI Release (Oct 2026)", shortLabel: "CPI", category: "CPI", year: 2026, date: "2026-11-10", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-12-04-NFP", label: "US Non-Farm Payrolls (Nov 2026)", shortLabel: "NFP", category: "NFP", year: 2026, date: "2026-12-04", hourEt: 8, minuteEt: 30 }),
  makeEtEvent({ id: "2026-12-09-FOMC", label: "FOMC Rate Decision & SEP", shortLabel: "FOMC", category: "FOMC", year: 2026, date: "2026-12-09", hourEt: 14, minuteEt: 0 }),
  makeEtEvent({ id: "2026-12-10-CPI", label: "US CPI Release (Nov 2026)", shortLabel: "CPI", category: "CPI", year: 2026, date: "2026-12-10", hourEt: 8, minuteEt: 30 }),

  // --- January 2027 Mandatory Live Schedule (5 events) ---
  makeEtEvent({ id: "2027-01-08-NFP", label: "US Payrolls (NFP)", shortLabel: "NFP", category: "NFP", year: 2027, date: "2027-01-08", hourEt: 8, minuteEt: 30, preMinutes: 20, postMinutes: 20 }),
  makeEtEvent({ id: "2027-01-13-CPI", label: "US CPI", shortLabel: "CPI", category: "CPI", year: 2027, date: "2027-01-13", hourEt: 8, minuteEt: 30, preMinutes: 20, postMinutes: 20 }),
  makeEtEvent({
    id: "2027-01-18-MLK",
    label: "MLK Jr. Day (CME Metals early halt 14:30 ET)",
    shortLabel: "MLK Halt",
    category: "CME_EARLY_HALT",
    year: 2027,
    date: "2027-01-18",
    hourEt: 14,
    minuteEt: 30,
    preMinutes: 60, // 13:30 ET entry block
    postMinutes: 150, // 17:00 ET end of block
    forceFlatEt: { hourEt: 14, minuteEt: 0 },
  }),
  makeEtEvent({ id: "2027-01-27-FOMC", label: "FOMC Rate Decision", shortLabel: "FOMC", category: "FOMC", year: 2027, date: "2027-01-27", hourEt: 14, minuteEt: 0, preMinutes: 20, postMinutes: 60 }),
  makeEtEvent({ id: "2027-01-28-GDP-PCE", label: "US GDP / PCE", shortLabel: "GDP/PCE", category: "GDP_PCE", year: 2027, date: "2027-01-28", hourEt: 8, minuteEt: 30, preMinutes: 20, postMinutes: 20 }),
];

export const MACRO_CALENDAR_COUNT_2026 = MACRO_CALENDAR_EVENTS.filter((e) => e.year === 2026).length;
export const MACRO_CALENDAR_COUNT_2027 = MACRO_CALENDAR_EVENTS.filter((e) => e.year === 2027).length;

export interface MacroNewsBlackoutResult {
  blocked: boolean;
  forceFlat: boolean;
  event: MacroCalendarEvent | null;
  reason: string;
}

/**
 * Evaluates whether `barTimeMs` falls inside any high-impact US macro blackout window
 * (`±20m` standard, `-20m / +60m` FOMC, `13:30–17:00 ET` MLK Jr. Day early halt).
 */
export function evaluateMacroNewsBlackout(
  barTimeMs: number,
  enabled = true
): MacroNewsBlackoutResult {
  if (!enabled) {
    return { blocked: false, forceFlat: false, event: null, reason: "Macro news guard disabled" };
  }
  for (const ev of MACRO_CALENDAR_EVENTS) {
    if (barTimeMs >= ev.blackoutStartMs && barTimeMs <= ev.blackoutEndMs) {
      const forceFlat =
        ev.forceFlatUtcMs !== undefined &&
        barTimeMs >= ev.forceFlatUtcMs &&
        barTimeMs <= ev.blackoutEndMs;
      const winLabel =
        ev.category === "CME_EARLY_HALT"
          ? "13:30-17:00 ET"
          : `-${ev.preMinutes}m/+${ev.postMinutes}m`;
      return {
        blocked: true,
        forceFlat,
        event: ev,
        reason: `MACRO_NEWS_BLACKOUT (${ev.label} ${winLabel})`,
      };
    }
  }
  return { blocked: false, forceFlat: false, event: null, reason: "Clear of scheduled US macro events" };
}

export function getMacroEventsInWindow(
  startMs: number,
  endMs: number
): MacroCalendarEvent[] {
  return MACRO_CALENDAR_EVENTS.filter(
    (ev) => ev.utcMs >= startMs && ev.utcMs <= endMs
  );
}

export function assessMacroCalendarCoverage(
  windowStartMs: number,
  windowEndMs: number
): NewsBlackoutCoverage {
  const inWindow = getMacroEventsInWindow(windowStartMs, windowEndMs);
  if (inWindow.length === 0) return "MISSING";
  const spanDays = Math.max(0, (windowEndMs - windowStartMs) / 86_400_000);
  if (spanDays >= 20 && inWindow.length >= 2) return "FULL";
  if (spanDays < 20 && inWindow.length >= 1) return "FULL";
  return "PARTIAL";
}

export function toNewsBlackoutEventInputs(): NewsBlackoutEventInput[] {
  return MACRO_CALENDAR_EVENTS.map((e) => ({
    name: e.label,
    utcMs: e.utcMs,
    impact: "HIGH",
  }));
}

export function getNextMacroEvent(nowMs: number): MacroCalendarEvent | null {
  for (const ev of MACRO_CALENDAR_EVENTS) {
    if (ev.blackoutEndMs >= nowMs) {
      return ev;
    }
  }
  return null;
}

export function formatMacroCountdown(diffMs: number): string {
  if (diffMs <= 0) return "NOW";
  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const mins = totalMinutes % 60;
  if (days > 0) return `${days}d${hours}h`;
  if (hours > 0) return `${hours}h${String(mins).padStart(2, "0")}m`;
  return `${mins}m`;
}

export interface MacroGuardUiStatus {
  state: "ARMED" | "BLACKOUT" | "DISABLED";
  label: string;
  shortLabel: string;
  activeEvent: MacroCalendarEvent | null;
  nextEvent: MacroCalendarEvent | null;
}

export function formatMacroGuardStatus(
  nowMs: number,
  enabled: boolean
): MacroGuardUiStatus {
  if (!enabled) {
    return {
      state: "DISABLED",
      label: "News Guard: DISABLED",
      shortLabel: "News Guard: OFF",
      activeEvent: null,
      nextEvent: getNextMacroEvent(nowMs),
    };
  }
  const active = evaluateMacroNewsBlackout(nowMs, true);
  if (active.blocked && active.event) {
    return {
      state: "BLACKOUT",
      label: `BLACKOUT ACTIVE (${active.event.label})`,
      shortLabel: `BLACKOUT (${active.event.shortLabel})`,
      activeEvent: active.event,
      nextEvent: active.event,
    };
  }
  const next = getNextMacroEvent(nowMs);
  if (!next) {
    return {
      state: "ARMED",
      label: "News Guard: ARMED (Calendar End)",
      shortLabel: "News Guard: ARMED",
      activeEvent: null,
      nextEvent: null,
    };
  }
  const countdown = formatMacroCountdown(next.utcMs - nowMs);
  return {
    state: "ARMED",
    label: `News Guard: ARMED (Next: ${next.label} in ${countdown})`,
    shortLabel: `News Guard: ARMED · ${next.shortLabel} ${countdown}`,
    activeEvent: null,
    nextEvent: next,
  };
}
