import type { Candle } from "./types";

export type FairValueBasis = "VWAP" | "TWAP_NO_VOLUME";

export interface SessionVwapSnapshot {
  fairValueBasis: FairValueBasis;
  anchorUtcHour: number;
  vwap: number;
  stdDev: number;
  sd1Lower: number;
  sd1Upper: number;
  sd15Lower: number;
  sd15Upper: number;
  sd2Lower: number;
  sd2Upper: number;
  distFromFairValueSigma: number;
  fairValueBand: string;
  fairValueSlope: number;
  sessionBars: number;
  volumeCoveragePct: number;
}

function getAnchorKey(timeMs: number, anchorUtcHour: number): number {
  const shiftMs = anchorUtcHour * 3_600_000;
  return Math.floor((timeMs - shiftMs) / 86_400_000);
}

export function classifyFairValueBand(sigma: number): string {
  if (!Number.isFinite(sigma)) return "0.0σ..+0.5σ";
  if (sigma <= -2.0) return "<=-2.0σ";
  if (sigma <= -1.5) return "-2.0σ..-1.5σ";
  if (sigma <= -1.0) return "-1.5σ..-1.0σ";
  if (sigma <= -0.5) return "-1.0σ..-0.5σ";
  if (sigma < 0) return "-0.5σ..0.0σ";
  if (sigma < 0.5) return "0.0σ..+0.5σ";
  if (sigma < 1.0) return "+0.5σ..+1.0σ";
  if (sigma < 1.5) return "+1.0σ..+1.5σ";
  if (sigma < 2.0) return "+1.5σ..+2.0σ";
  return ">=+2.0σ";
}

/**
 * Pure Causal Session Fair-Value Tracker (VWAP / equal-weighted TWAP fallback).
 * Resets at anchorUtcHour (default 00:00 UTC).
 * Maintains weighted and equal-weighted running moments in O(1) per 1m bar;
 * selects "VWAP" iff >= 80% of session 1m bars carry positive finite volume,
 * otherwise "TWAP_NO_VOLUME". Zero Node/React/network dependencies.
 */
export class SessionVwapTracker {
  private readonly anchorUtcHour: number;
  private currentAnchorKey: number | null = null;
  private sessionBars = 0;
  private positiveVolBars = 0;
  private sumVol = 0;
  private sumVolTp = 0;
  private sumVolTp2 = 0;
  private sumEqTp = 0;
  private sumEqTp2 = 0;
  private vwapHistory: number[] = [];

  constructor(anchorUtcHour = 0) {
    this.anchorUtcHour = anchorUtcHour;
  }

  private resetForAnchor(anchorKey: number): void {
    this.currentAnchorKey = anchorKey;
    this.sessionBars = 0;
    this.positiveVolBars = 0;
    this.sumVol = 0;
    this.sumVolTp = 0;
    this.sumVolTp2 = 0;
    this.sumEqTp = 0;
    this.sumEqTp2 = 0;
    this.vwapHistory = [];
  }

  ingest1m(bar: Candle): SessionVwapSnapshot {
    const anchorKey = getAnchorKey(bar.time, this.anchorUtcHour);
    if (this.currentAnchorKey === null || anchorKey > this.currentAnchorKey) {
      this.resetForAnchor(anchorKey);
    }

    const tp = (bar.high + bar.low + bar.close) / 3;
    const vol = Number.isFinite(bar.volume) && bar.volume > 0 ? bar.volume : 0;

    this.sessionBars += 1;
    if (vol > 0) {
      this.positiveVolBars += 1;
      this.sumVol += vol;
      this.sumVolTp += vol * tp;
      this.sumVolTp2 += vol * tp * tp;
    }
    this.sumEqTp += tp;
    this.sumEqTp2 += tp * tp;

    const volumeCoverage =
      this.sessionBars > 0 ? this.positiveVolBars / this.sessionBars : 0;
    const useVwap = volumeCoverage >= 0.8 && this.sumVol > 0;
    const fairValueBasis: FairValueBasis = useVwap ? "VWAP" : "TWAP_NO_VOLUME";

    const vwap = useVwap
      ? this.sumVolTp / this.sumVol
      : this.sumEqTp / Math.max(1, this.sessionBars);

    const meanSq = useVwap
      ? this.sumVolTp2 / this.sumVol
      : this.sumEqTp2 / Math.max(1, this.sessionBars);

    const variance = Math.max(0, meanSq - vwap * vwap);
    const stdDev = Math.sqrt(variance);

    this.vwapHistory.push(vwap);
    if (this.vwapHistory.length > 30) {
      this.vwapHistory.shift();
    }
    const lookbackVwap =
      this.vwapHistory.length >= 15
        ? this.vwapHistory[this.vwapHistory.length - 15]
        : this.vwapHistory[0];
    const fairValueSlope = vwap - lookbackVwap;

    const distFromFairValueSigma =
      stdDev > 1e-6 ? (bar.close - vwap) / stdDev : 0;

    return {
      fairValueBasis,
      anchorUtcHour: this.anchorUtcHour,
      vwap,
      stdDev,
      sd1Lower: vwap - stdDev,
      sd1Upper: vwap + stdDev,
      sd15Lower: vwap - 1.5 * stdDev,
      sd15Upper: vwap + 1.5 * stdDev,
      sd2Lower: vwap - 2.0 * stdDev,
      sd2Upper: vwap + 2.0 * stdDev,
      distFromFairValueSigma: Number(distFromFairValueSigma.toFixed(3)),
      fairValueBand: classifyFairValueBand(distFromFairValueSigma),
      fairValueSlope: Number(fairValueSlope.toFixed(5)),
      sessionBars: this.sessionBars,
      volumeCoveragePct: Number((volumeCoverage * 100).toFixed(1)),
    };
  }
}

/**
 * Pure stateless helper to evaluate session VWAP/TWAP up to the final bar in `session1mBars`.
 */
export function computeSessionVwapFrom1m(
  candles1m: readonly Candle[],
  anchorUtcHour = 0
): SessionVwapSnapshot | null {
  if (candles1m.length === 0) return null;
  const tracker = new SessionVwapTracker(anchorUtcHour);
  let snap: SessionVwapSnapshot | null = null;
  for (const bar of candles1m) {
    snap = tracker.ingest1m(bar);
  }
  return snap;
}
