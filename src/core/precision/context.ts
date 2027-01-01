import type { PrecisionMarketContext } from "./types";

export function validatePrecisionContext(context: PrecisionMarketContext): string | null {
  if (context.instrument !== "XAUUSD") return "PRECISION_XAUUSD_ONLY";
  if (!Number.isFinite(context.observedAtMs) || context.observedAtMs < 0) return "PRECISION_INVALID_TIMESTAMP";
  if (!Number.isInteger(context.availableClosedBars) || context.availableClosedBars < 0) return "PRECISION_INVALID_BAR_COUNT";
  return null;
}
