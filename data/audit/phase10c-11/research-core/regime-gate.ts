import { getAtrRatio } from "./indicators";
import type { Candle, Instrument, RegimeStatus, SessionTag } from "./types";

export interface NewsBlackoutEvent {
  name: string;
  utcMs: number;
}

export interface RegimeGateConfig {
  newsEvents: NewsBlackoutEvent[];
  newsBufferMinutes: number;
  minAtrRatio: number;
  maxAtrRatio: number;
  enforceSessions: boolean;
  excludeUtcHours?: number[];
  /** Opt-in UTC session window override (e.g. SWING_V5_RECOVERED: { startHour: 7, endHour: 17 }) */
  swingSessionWindowUtc?: { startHour: number; endHour: number };
}

export const DEFAULT_REGIME_CONFIG: RegimeGateConfig = {
  newsEvents: [],
  newsBufferMinutes: 30,
  minAtrRatio: 0.72,
  maxAtrRatio: 2.85,
  enforceSessions: true,
  excludeUtcHours: [],
};

export function classifySessionUtc(timestampMs: number): SessionTag {
  const d = new Date(timestampMs);
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();

  if (mins >= 0 && mins < 7 * 60) return "ASIAN";
  if (mins >= 7 * 60 && mins < 10 * 60 + 30) return "LONDON_OPEN";
  if (mins >= 10 * 60 + 30 && mins < 12 * 60 + 30) return "LONDON_MID";
  if (mins >= 12 * 60 + 30 && mins < 16 * 60 + 30) return "NY_OPEN_OVERLAP";
  if (mins >= 16 * 60 + 30 && mins < 20 * 60) return "NY_LATE";
  return "OFF_HOURS";
}

function isWeekendUtc(timestampMs: number): boolean {
  const day = new Date(timestampMs).getUTCDay();
  return day === 0 || day === 6;
}

/**
 * Standard Gold (XAUUSD) market closure check in UTC:
 * - Weekend closure: Friday >= 22:00 UTC, all Saturday, Sunday < 22:00 UTC.
 * - Optional daily maintenance rollover: 21:00-21:59 UTC when given a zero-range flat bar.
 */
export function isXauMarketClosedUtc(
  timestampMs: number,
  bar?: Pick<Candle, "open" | "high" | "low" | "close">
): boolean {
  const d = new Date(timestampMs);
  const day = d.getUTCDay();
  const hour = d.getUTCHours();
  if (day === 6) return true;
  if (day === 5 && hour >= 22) return true;
  if (day === 0 && hour < 22) return true;
  if (bar && hour === 21 && bar.high === bar.low) return true;
  return false;
}

/**
 * LAYER 1: The "Sit on Hands" Gate.
 * Filters out dead chop and off-hours spread widening using session clock and pure price ATR ratio.
 * Manual external news-calendar blocking is intentionally disabled in favor of the ATR shock guard.
 */
export function evaluateRegimeGate(
  instrument: Instrument,
  barOpenMs: number,
  contextCandles: readonly Candle[],
  config: RegimeGateConfig = DEFAULT_REGIME_CONFIG
): RegimeStatus {
  const session = classifySessionUtc(barOpenMs);
  const { atr, ratio } = getAtrRatio(contextCandles, 14, 50);

  // Manual news-calendar gating is disabled; pure price-based ATR shock guard remains active below.
  // 1. Session Clock Discipline
  if (config.enforceSessions) {
    if (instrument === "XAUUSD") {
      if (isXauMarketClosedUtc(barOpenMs)) {
        return {
          allowed: false,
          reason: "XAU_WEEKEND_CLOSED",
          session,
          atr,
          atrRatio: ratio,
          inNewsBlackout: false,
        };
      }
      if (config.swingSessionWindowUtc) {
        const hourUtc = new Date(barOpenMs).getUTCHours();
        const { startHour, endHour } = config.swingSessionWindowUtc;
        if (hourUtc < startHour || hourUtc >= endHour) {
          return {
            allowed: false,
            reason: `XAU_OUTSIDE_SWING_WINDOW (${String(hourUtc).padStart(2, "0")}:00 UTC outside ${startHour}:00–${endHour}:00Z)`,
            session,
            atr,
            atrRatio: ratio,
            inNewsBlackout: false,
          };
        }
      } else if (session !== "LONDON_OPEN" && session !== "NY_OPEN_OVERLAP") {
        return {
          allowed: false,
          reason: `XAU_OUTSIDE_KILLZONE (${session})`,
          session,
          atr,
          atrRatio: ratio,
          inNewsBlackout: false,
        };
      }
    } else {
      // BTCUSD trades 24/7, but skips thin OFF_HOURS & mid-London lull
      const btcActive =
        session === "ASIAN" ||
        session === "LONDON_OPEN" ||
        session === "NY_OPEN_OVERLAP" ||
        session === "NY_LATE";
      if (!btcActive) {
        return {
          allowed: false,
          reason: `BTC_LOW_LIQUIDITY_WINDOW (${session})`,
          session,
          atr,
          atrRatio: ratio,
          inNewsBlackout: false,
        };
      }
    }

    if (config.excludeUtcHours && config.excludeUtcHours.length > 0) {
      const hourUtc = new Date(barOpenMs).getUTCHours();
      if (config.excludeUtcHours.includes(hourUtc)) {
        return {
          allowed: false,
          reason: `EXCLUDED_UTC_HOUR (${String(hourUtc).padStart(2, "0")}:00 UTC)`,
          session,
          atr,
          atrRatio: ratio,
          inNewsBlackout: false,
        };
      }
    }
  }

  // 3. Volatility Regime Check (ATR Ratio vs 50-bar baseline)
  if (atr === null || ratio === null) {
    return {
      allowed: false,
      reason: "WARMING_UP_ATR",
      session,
      atr,
      atrRatio: ratio,
      inNewsBlackout: false,
    };
  }

  const effectiveMin =
    instrument === "BTCUSD" && isWeekendUtc(barOpenMs)
      ? Math.max(config.minAtrRatio, 1.1)
      : config.minAtrRatio;

  if (ratio < effectiveMin) {
    return {
      allowed: false,
      reason: `DEAD_CHOP (ATR ratio ${ratio.toFixed(2)} < ${effectiveMin.toFixed(2)})`,
      session,
      atr,
      atrRatio: ratio,
      inNewsBlackout: false,
    };
  }

  if (ratio > config.maxAtrRatio) {
    return {
      allowed: false,
      reason: `EXTREME_PANIC_SPIKE (ATR ratio ${ratio.toFixed(2)} > ${config.maxAtrRatio.toFixed(2)})`,
      session,
      atr,
      atrRatio: ratio,
      inNewsBlackout: false,
    };
  }

  return {
    allowed: true,
    reason: "ACTIVE_REGIME",
    session,
    atr,
    atrRatio: ratio,
    inNewsBlackout: false,
  };
}
