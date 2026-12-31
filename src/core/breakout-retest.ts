import {
  estimateRoundTripCost,
  getCandleGeometry,
  getLatestAtr,
  getLatestEma,
  roundToTick,
} from "./indicators";
import { extractConfirmedSwings } from "./market-behaviour";
import { isXauMarketClosedUtc } from "./regime-gate";
import {
  resolveCostModelForPreset,
  TF_MS,
  type Candle,
  type CostModel,
  type CostPreset,
  type Direction,
  type Instrument,
  type Phase4SignalExplanation,
  type SessionTag,
} from "./types";

export type BoundaryKind =
  | "SWING_HIGH"
  | "SWING_LOW"
  | "CONSOL_HIGH"
  | "CONSOL_LOW"
  | "PDH"
  | "PDL"
  | "ASIA_HIGH"
  | "ASIA_LOW"
  | "LONDON_HIGH"
  | "LONDON_LOW";

export interface StructuralBoundary {
  id: string;
  kind: BoundaryKind;
  side: "HIGH" | "LOW";
  price: number;
  establishedAt: number;
}

export interface BreakoutSetupState {
  id: string;
  direction: Direction;
  boundary: StructuralBoundary;
  breakoutBarTime: number;
  breakoutCloseTime: number;
  breakoutClosePrice: number;
  breakoutHigh: number;
  breakoutLow: number;
  frozenSetupAtr: number;
  breakoutBodyRatio: number;
  breakoutDepthAtr: number;
  setupBarsElapsed: number;
  retestDetected: boolean;
  retestBarTime: number | null;
  retestExtreme: number | null;
  phase: "AWAIT_RETEST" | "AWAIT_CONFIRM";
  h1Context: string;
}

export interface BreakoutSignalCandidate {
  id: string;
  breakoutEventId: string;
  instrument: Instrument;
  direction: Direction;
  playbookId: "BREAKOUT_RETEST_CONTINUATION";
  signalTimeMs: number;
  intendedEntry: number;
  stopLoss: number;
  takeProfit: number;
  targetLabel: string;
  boundaryKind: BoundaryKind;
  boundaryPrice: number;
  frozenSetupAtr: number;
  breakoutBarTime: number;
  retestBarTime: number;
  retestExtreme: number;
  estimatedRoundTripCost: number;
  gateRoundTripCost: number;
  grossRR: number;
  netRR: number;
  session: SessionTag;
  h1Context: string;
  breakoutEvidence: string;
  retestEvidence: string;
  phase4Explanation: Phase4SignalExplanation;
}

export interface BreakoutFunnelStats {
  breakoutsDetected: number;
  validRetests: number;
  confirmedOpportunities: number;
  invalidatedBreakouts: number;
  runawayMovements: number;
  expiredSetups: number;
  rejectedInsufficientRR: number;
  rejectedStopBounds: number;
  rejectedH1Context: number;
  duplicatesSkipped: number;
}

export interface BreakoutRetestConfig {
  instrument: Instrument;
  costModel: CostModel;
  gateCostPreset?: CostPreset;
  breakoutCloseAtrMult?: number;
  breakoutMinBodyRatio?: number;
  maxRetestSetupBars?: number;
  retestTolAtrMult?: number;
  closeHoldTolAtrMult?: number;
  invalidationAtrMult?: number;
  runawayAtrMult?: number;
  stopBufferAtrMult?: number;
  maxStopAtrMult?: number;
  minStopAtrMult?: number;
  minNetRR?: number;
  fallbackTargetRR?: number;
  maxTargetRR?: number;
  minBarCompleteness?: number;
}

const DAY_MS = 86_400_000;

function tagSessionUtc(timeMs: number): SessionTag {
  const h = new Date(timeMs).getUTCHours();
  if (h >= 0 && h < 7) return "ASIAN";
  if (h >= 7 && h < 10) return "LONDON_OPEN";
  if (h >= 10 && h < 12) return "LONDON_MID";
  if (h >= 12 && h < 16) return "NY_OPEN_OVERLAP";
  if (h >= 16 && h < 21) return "NY_LATE";
  return "OFF_HOURS";
}

function getH1Context(h1Candles: readonly Candle[]): {
  bias: "BULL" | "BEAR" | "NEUTRAL";
  label: string;
} {
  if (h1Candles.length < 25) {
    return { bias: "NEUTRAL", label: "H1_WARMUP" };
  }
  const ema20 = getLatestEma(h1Candles, 20);
  const ema50 = h1Candles.length >= 52 ? getLatestEma(h1Candles, 50) : null;
  const close = h1Candles[h1Candles.length - 1].close;
  if (ema20 === null) return { bias: "NEUTRAL", label: "H1_NO_EMA" };

  const prevEma20 =
    h1Candles.length >= 23 ? getLatestEma(h1Candles.slice(0, -3), 20) : null;
  const slopeUp = prevEma20 !== null ? ema20 > prevEma20 : close > ema20;
  const slopeDown = prevEma20 !== null ? ema20 < prevEma20 : close < ema20;

  if (ema50 !== null) {
    if (close > ema20 && ema20 >= ema50 && slopeUp) {
      return { bias: "BULL", label: "H1_BULL_STACK" };
    }
    if (close < ema20 && ema20 <= ema50 && slopeDown) {
      return { bias: "BEAR", label: "H1_BEAR_STACK" };
    }
  } else {
    if (close > ema20 && slopeUp) return { bias: "BULL", label: "H1_BULL_EMA20" };
    if (close < ema20 && slopeDown) return { bias: "BEAR", label: "H1_BEAR_EMA20" };
  }
  return { bias: "NEUTRAL", label: "H1_NEUTRAL" };
}

/**
 * Pure causal state-machine engine for C2: BREAKOUT_RETEST_CONTINUATION.
 *
 * Strictly fixed pre-registered rules (zero future access, zero retroactive fills):
 * - Timeframes: 1H directional context, 15m setup structure, 5m closed-bar confirmation, 1m next-open exec.
 * - Boundaries (must exist strictly BEFORE breakout):
 *     confirmed 15m swing H/L (left=2,right=2), 8-bar 15m consolidation boundary,
 *     prior completed day PDH/PDL, completed ASIA (00:00–06:30Z) / LONDON (07:00–12:00Z) H/L.
 * - Breakout close >= 0.10 * setupAtr beyond boundary, body/range >= 0.45.
 * - Breakout candle CANNOT be its own retest.
 * - Retest within next 3 completed 15m setup candles, tolerance 0.20 * setupAtr.
 * - Close-hold tolerance 0.05 * setupAtr beyond boundary.
 * - Invalidate failed breakout after adverse move >= 0.25 * setupAtr beyond boundary.
 * - Invalidate runaway move >= 2.0 * setupAtr before a valid retest.
 * - Expire if confirmation does not occur within 3 completed setup bars.
 * - Entry at next eligible 1m open after 5m confirmation closes.
 * - SL behind retest extreme and broken boundary + 0.35 * frozenSetupAtr.
 * - Nearest valid structural opposing boundary target, or 1.50R fallback; reject netRR < 1.05.
 */
export class BreakoutRetestEngine {
  private readonly cfg: Required<
    Omit<BreakoutRetestConfig, "gateCostPreset">
  > & { gateCostModel: CostModel };

  private activeSetup: BreakoutSetupState | null = null;
  private readonly consumedBoundaryIds = new Set<string>();
  private readonly consumedBoundaryOrder: string[] = [];
  private readonly emittedEventIds = new Set<string>();
  private lastPdh: { dayKey: number; high: number; low: number } | null = null;
  private curDayKey = -1;
  private curDayHigh = -Infinity;
  private curDayLow = Infinity;
  private asiaBox: { dayKey: number; high: number; low: number; bars: number } | null = null;
  private londonBox: { dayKey: number; high: number; low: number; bars: number } | null = null;
  private lastSignalTimeMs: number | null = null;

  public readonly funnel: BreakoutFunnelStats = {
    breakoutsDetected: 0,
    validRetests: 0,
    confirmedOpportunities: 0,
    invalidatedBreakouts: 0,
    runawayMovements: 0,
    expiredSetups: 0,
    rejectedInsufficientRR: 0,
    rejectedStopBounds: 0,
    rejectedH1Context: 0,
    duplicatesSkipped: 0,
  };

  constructor(config: BreakoutRetestConfig) {
    const gateCostModel = config.gateCostPreset
      ? resolveCostModelForPreset(config.instrument, config.gateCostPreset)
      : config.costModel;
    this.cfg = {
      instrument: config.instrument,
      costModel: config.costModel,
      gateCostModel,
      breakoutCloseAtrMult: config.breakoutCloseAtrMult ?? 0.1,
      breakoutMinBodyRatio: config.breakoutMinBodyRatio ?? 0.45,
      maxRetestSetupBars: config.maxRetestSetupBars ?? 3,
      retestTolAtrMult: config.retestTolAtrMult ?? 0.2,
      closeHoldTolAtrMult: config.closeHoldTolAtrMult ?? 0.05,
      invalidationAtrMult: config.invalidationAtrMult ?? 0.25,
      runawayAtrMult: config.runawayAtrMult ?? 2.0,
      stopBufferAtrMult: config.stopBufferAtrMult ?? 0.35,
      maxStopAtrMult: config.maxStopAtrMult ?? 2.8,
      minStopAtrMult: config.minStopAtrMult ?? 0.55,
      minNetRR: config.minNetRR ?? 1.05,
      fallbackTargetRR: config.fallbackTargetRR ?? 1.5,
      maxTargetRR: config.maxTargetRR ?? 3.0,
      minBarCompleteness: config.minBarCompleteness ?? 0.75,
    };
  }

  public getActiveSetup(): BreakoutSetupState | null {
    return this.activeSetup ? { ...this.activeSetup } : null;
  }

  private rememberConsumedBoundary(id: string): void {
    if (this.consumedBoundaryIds.has(id)) return;
    this.consumedBoundaryIds.add(id);
    this.consumedBoundaryOrder.push(id);
    if (this.consumedBoundaryOrder.length > 200) {
      const drop = this.consumedBoundaryOrder.shift();
      if (drop) this.consumedBoundaryIds.delete(drop);
    }
  }

  private updateDayAndSessionLevels(bar15m: Candle): void {
    if (this.cfg.instrument === "XAUUSD" && isXauMarketClosedUtc(bar15m.time)) {
      return;
    }
    const dayKey = Math.floor(bar15m.time / DAY_MS);
    if (dayKey !== this.curDayKey) {
      if (this.curDayKey >= 0 && Number.isFinite(this.curDayHigh) && Number.isFinite(this.curDayLow)) {
        // Skip tiny Sunday stub days when setting PDH/PDL on XAUUSD
        const prevDate = new Date(this.curDayKey * DAY_MS);
        if (this.cfg.instrument !== "XAUUSD" || prevDate.getUTCDay() !== 0) {
          this.lastPdh = {
            dayKey: this.curDayKey,
            high: this.curDayHigh,
            low: this.curDayLow,
          };
        }
      }
      this.curDayKey = dayKey;
      this.curDayHigh = bar15m.high;
      this.curDayLow = bar15m.low;
      this.asiaBox = { dayKey, high: -Infinity, low: Infinity, bars: 0 };
      this.londonBox = { dayKey, high: -Infinity, low: Infinity, bars: 0 };
    } else {
      if (bar15m.high > this.curDayHigh) this.curDayHigh = bar15m.high;
      if (bar15m.low < this.curDayLow) this.curDayLow = bar15m.low;
    }

    const d = new Date(bar15m.time);
    const utcMin = d.getUTCHours() * 60 + d.getUTCMinutes();
    if (utcMin >= 0 && utcMin < 6 * 60 + 30 && this.asiaBox) {
      if (bar15m.high > this.asiaBox.high) this.asiaBox.high = bar15m.high;
      if (bar15m.low < this.asiaBox.low) this.asiaBox.low = bar15m.low;
      this.asiaBox.bars += 1;
    }
    if (utcMin >= 7 * 60 && utcMin < 12 * 60 && this.londonBox) {
      if (bar15m.high > this.londonBox.high) this.londonBox.high = bar15m.high;
      if (bar15m.low < this.londonBox.low) this.londonBox.low = bar15m.low;
      this.londonBox.bars += 1;
    }
  }

  /**
   * Collects strictly pre-existing structural boundaries BEFORE evaluating current bar `barIdx`.
   */
  public collectPreExistingBoundaries(
    m15Candles: readonly Candle[],
    currentBarTimeMs: number
  ): StructuralBoundary[] {
    const out: StructuralBoundary[] = [];
    const n = m15Candles.length;
    if (n < 12) return out;
    const prior = m15Candles.slice(0, n - 1);

    // 1. Prior completed day PDH / PDL
    if (this.lastPdh && this.lastPdh.dayKey < this.curDayKey) {
      out.push({
        id: `PDH_${this.lastPdh.dayKey}`,
        kind: "PDH",
        side: "HIGH",
        price: this.lastPdh.high,
        establishedAt: (this.lastPdh.dayKey + 1) * DAY_MS,
      });
      out.push({
        id: `PDL_${this.lastPdh.dayKey}`,
        kind: "PDL",
        side: "LOW",
        price: this.lastPdh.low,
        establishedAt: (this.lastPdh.dayKey + 1) * DAY_MS,
      });
    }

    // 2. Completed session highs/lows (only AFTER session close time!)
    const d = new Date(currentBarTimeMs);
    const utcMin = d.getUTCHours() * 60 + d.getUTCMinutes();
    if (
      this.asiaBox &&
      this.asiaBox.dayKey === this.curDayKey &&
      this.asiaBox.bars >= 8 &&
      utcMin >= 6 * 60 + 30 &&
      Number.isFinite(this.asiaBox.high) &&
      Number.isFinite(this.asiaBox.low)
    ) {
      out.push({
        id: `ASIA_H_${this.curDayKey}`,
        kind: "ASIA_HIGH",
        side: "HIGH",
        price: this.asiaBox.high,
        establishedAt: this.curDayKey * DAY_MS + (6 * 60 + 30) * 60_000,
      });
      out.push({
        id: `ASIA_L_${this.curDayKey}`,
        kind: "ASIA_LOW",
        side: "LOW",
        price: this.asiaBox.low,
        establishedAt: this.curDayKey * DAY_MS + (6 * 60 + 30) * 60_000,
      });
    }
    if (
      this.londonBox &&
      this.londonBox.dayKey === this.curDayKey &&
      this.londonBox.bars >= 8 &&
      utcMin >= 12 * 60 &&
      Number.isFinite(this.londonBox.high) &&
      Number.isFinite(this.londonBox.low)
    ) {
      out.push({
        id: `LON_H_${this.curDayKey}`,
        kind: "LONDON_HIGH",
        side: "HIGH",
        price: this.londonBox.high,
        establishedAt: this.curDayKey * DAY_MS + 12 * 60 * 60_000,
      });
      out.push({
        id: `LON_L_${this.curDayKey}`,
        kind: "LONDON_LOW",
        side: "LOW",
        price: this.londonBox.low,
        establishedAt: this.curDayKey * DAY_MS + 12 * 60 * 60_000,
      });
    }

    // 3. Confirmed 15m swing highs & lows (left=2, right=2 strictly inside prior bars)
    const swings = extractConfirmedSwings(prior, 2, 2, 32);
    const lastHigh = [...swings].reverse().find((s) => s.kind === "HIGH");
    const lastLow = [...swings].reverse().find((s) => s.kind === "LOW");
    if (lastHigh && lastHigh.time < currentBarTimeMs) {
      out.push({
        id: `SW_H_${lastHigh.time}`,
        kind: "SWING_HIGH",
        side: "HIGH",
        price: lastHigh.price,
        establishedAt: lastHigh.time,
      });
    }
    if (lastLow && lastLow.time < currentBarTimeMs) {
      out.push({
        id: `SW_L_${lastLow.time}`,
        kind: "SWING_LOW",
        side: "LOW",
        price: lastLow.price,
        establishedAt: lastLow.time,
      });
    }

    // 4. Prior 8-bar consolidation boundary (strictly prior to current breakout candle, bounded <= 2.6 * ATR)
    if (prior.length >= 8) {
      const setupAtr = getLatestAtr(prior, 14);
      let boxH = -Infinity;
      let boxL = Infinity;
      for (let i = prior.length - 8; i < prior.length; i++) {
        if (prior[i].high > boxH) boxH = prior[i].high;
        if (prior[i].low < boxL) boxL = prior[i].low;
      }
      const boxStartTs = prior[prior.length - 8].time;
      const boxHValid =
        setupAtr !== null &&
        setupAtr > 0 &&
        Number.isFinite(boxH) &&
        Number.isFinite(boxL) &&
        boxH > boxL &&
        boxH - boxL <= 2.6 * setupAtr;
      if (boxHValid) {
        out.push({
          id: `BOX_H_${boxStartTs}_${Math.round(boxH / (this.cfg.costModel.tickSize || 0.01))}`,
          kind: "CONSOL_HIGH",
          side: "HIGH",
          price: boxH,
          establishedAt: prior[prior.length - 1].time,
        });
        out.push({
          id: `BOX_L_${boxStartTs}_${Math.round(boxL / (this.cfg.costModel.tickSize || 0.01))}`,
          kind: "CONSOL_LOW",
          side: "LOW",
          price: boxL,
          establishedAt: prior[prior.length - 1].time,
        });
      }
    }

    return out;
  }

  /**
   * Call once on each completed 15m setup candle (closed-bar only).
   * Manages boundary updates, active setup progression/invalidation/runaway/expiry,
   * and arms new breakout events strictly AFTER the breakout candle closes.
   */
  public onClosed15m(
    m15Candles: readonly Candle[],
    h1Candles: readonly Candle[]
  ): void {
    const n = m15Candles.length;
    if (n < 16) return;
    const bar = m15Candles[n - 1];
    if (this.cfg.instrument === "XAUUSD" && isXauMarketClosedUtc(bar.time)) {
      return;
    }

    // Collect pre-existing boundaries BEFORE folding `bar` into day/session levels!
    const preBoundaries = this.collectPreExistingBoundaries(m15Candles, bar.time);
    this.updateDayAndSessionLevels(bar);

    if (bar.completeness !== undefined && bar.completeness < this.cfg.minBarCompleteness) {
      return;
    }

    // Progress any active breakout setup strictly on SUBSEQUENT completed setup candles
    if (this.activeSetup && bar.time > this.activeSetup.breakoutBarTime) {
      const s = this.activeSetup;
      const atr = s.frozenSetupAtr;
      const level = s.boundary.price;
      const isLong = s.direction === "LONG";

      // Check failed-breakout invalidation (>= 0.25 * frozenSetupAtr adverse beyond level)
      const invalidBreached = isLong
        ? bar.low <= level - this.cfg.invalidationAtrMult * atr ||
          bar.close < level - this.cfg.closeHoldTolAtrMult * atr
        : bar.high >= level + this.cfg.invalidationAtrMult * atr ||
          bar.close > level + this.cfg.closeHoldTolAtrMult * atr;
      if (invalidBreached) {
        this.funnel.invalidatedBreakouts += 1;
        this.activeSetup = null;
        return;
      }

      // Check runaway invalidation BEFORE valid retest (>= 2.0 * frozenSetupAtr beyond level)
      if (!s.retestDetected) {
        const runaway = isLong
          ? bar.high >= level + this.cfg.runawayAtrMult * atr
          : bar.low <= level - this.cfg.runawayAtrMult * atr;
        if (runaway) {
          this.funnel.runawayMovements += 1;
          this.activeSetup = null;
          return;
        }
      }

      s.setupBarsElapsed += 1;

      // Check retest on this subsequent closed setup candle (NEVER breakout candle itself)
      if (!s.retestDetected) {
        const retestTol = this.cfg.retestTolAtrMult * atr;
        const closeHoldTol = this.cfg.closeHoldTolAtrMult * atr;
        const touched = isLong
          ? bar.low <= level + retestTol && bar.low >= level - this.cfg.invalidationAtrMult * atr
          : bar.high >= level - retestTol && bar.high <= level + this.cfg.invalidationAtrMult * atr;
        const heldBeyond = isLong
          ? bar.close >= level - closeHoldTol
          : bar.close <= level + closeHoldTol;
        if (touched && heldBeyond) {
          s.retestDetected = true;
          s.retestBarTime = bar.time;
          s.retestExtreme = isLong ? bar.low : bar.high;
          s.phase = "AWAIT_CONFIRM";
          this.funnel.validRetests += 1;
        }
      } else {
        // Update retest extreme conservatively while awaiting 5m confirmation
        if (s.retestExtreme !== null) {
          s.retestExtreme = isLong
            ? Math.min(s.retestExtreme, bar.low)
            : Math.max(s.retestExtreme, bar.high);
        }
      }

      // Expire setup after maxRetestSetupBars completed setup candles without confirmation
      if (s.setupBarsElapsed > this.cfg.maxRetestSetupBars) {
        this.funnel.expiredSetups += 1;
        this.activeSetup = null;
      }
      return;
    }

    // If no active setup, detect a fresh breakout event on this completed 15m candle
    if (this.activeSetup) return;

    const setupAtr = getLatestAtr(m15Candles, 14);
    if (!setupAtr || setupAtr <= 0) return;

    const geom = getCandleGeometry(bar);
    if (geom.range <= 0 || geom.bodyRatio < this.cfg.breakoutMinBodyRatio) {
      return;
    }

    const h1Ctx = getH1Context(h1Candles);
    const priorityRank = (k: BoundaryKind): number => {
      if (k === "PDH" || k === "PDL") return 4;
      if (k === "LONDON_HIGH" || k === "LONDON_LOW" || k === "ASIA_HIGH" || k === "ASIA_LOW") return 3;
      if (k === "SWING_HIGH" || k === "SWING_LOW") return 2;
      return 1;
    };

    const prevBar = m15Candles[n - 2];
    const minBreakDist = this.cfg.breakoutCloseAtrMult * setupAtr;
    let bestBreak: { direction: Direction; boundary: StructuralBoundary; depthAtr: number } | null = null;

    for (const b of preBoundaries) {
      if (this.consumedBoundaryIds.has(b.id)) continue;
      if (b.establishedAt >= bar.time) continue;

      if (b.side === "HIGH" && bar.close > bar.open) {
        const wasBelowOrAt = prevBar.close <= b.price + minBreakDist;
        const brokeAbove = bar.close >= b.price + minBreakDist;
        if (wasBelowOrAt && brokeAbove) {
          const depthAtr = (bar.close - b.price) / setupAtr;
          if (
            !bestBreak ||
            priorityRank(b.kind) > priorityRank(bestBreak.boundary.kind) ||
            (priorityRank(b.kind) === priorityRank(bestBreak.boundary.kind) &&
              depthAtr < bestBreak.depthAtr)
          ) {
            bestBreak = { direction: "LONG", boundary: b, depthAtr };
          }
        }
      } else if (b.side === "LOW" && bar.close < bar.open) {
        const wasAboveOrAt = prevBar.close >= b.price - minBreakDist;
        const brokeBelow = bar.close <= b.price - minBreakDist;
        if (wasAboveOrAt && brokeBelow) {
          const depthAtr = (b.price - bar.close) / setupAtr;
          if (
            !bestBreak ||
            priorityRank(b.kind) > priorityRank(bestBreak.boundary.kind) ||
            (priorityRank(b.kind) === priorityRank(bestBreak.boundary.kind) &&
              depthAtr < bestBreak.depthAtr)
          ) {
            bestBreak = { direction: "SHORT", boundary: b, depthAtr };
          }
        }
      }
    }

    if (!bestBreak) return;

    // Require 1H directional context not directly opposing the breakout direction
    if (
      (bestBreak.direction === "LONG" && h1Ctx.bias === "BEAR") ||
      (bestBreak.direction === "SHORT" && h1Ctx.bias === "BULL")
    ) {
      this.funnel.rejectedH1Context += 1;
      return;
    }

    const setupId = `BRK_${this.cfg.instrument}_${bestBreak.direction}_${bestBreak.boundary.id}_${bar.time}`;
    this.rememberConsumedBoundary(bestBreak.boundary.id);
    this.funnel.breakoutsDetected += 1;

    this.activeSetup = {
      id: setupId,
      direction: bestBreak.direction,
      boundary: bestBreak.boundary,
      breakoutBarTime: bar.time,
      breakoutCloseTime: bar.time + TF_MS["15m"],
      breakoutClosePrice: bar.close,
      breakoutHigh: bar.high,
      breakoutLow: bar.low,
      frozenSetupAtr: setupAtr,
      breakoutBodyRatio: geom.bodyRatio,
      breakoutDepthAtr: bestBreak.depthAtr,
      setupBarsElapsed: 0,
      retestDetected: false,
      retestBarTime: null,
      retestExtreme: null,
      phase: "AWAIT_RETEST",
      h1Context: h1Ctx.label,
    };
  }

  /**
   * Call on each completed 5m confirmation candle AFTER breakout candle closes.
   * Performs causal retest detection/invalidation and emits at most ONE confirmed
   * signal per unique breakout event. Next eligible 1m open handles execution.
   */
  public onClosed5m(
    m5Candles: readonly Candle[],
    m15Candles: readonly Candle[]
  ): BreakoutSignalCandidate | null {
    const s = this.activeSetup;
    if (!s) return null;
    const n = m5Candles.length;
    if (n < 3) return null;
    const bar = m5Candles[n - 1];
    // Strictly AFTER breakout candle closed (breakout candle cannot be its own retest!)
    if (bar.time < s.breakoutCloseTime) return null;
    if (this.cfg.instrument === "XAUUSD" && isXauMarketClosedUtc(bar.time)) {
      return null;
    }
    if (bar.completeness !== undefined && bar.completeness < this.cfg.minBarCompleteness) {
      return null;
    }

    const atr = s.frozenSetupAtr;
    const level = s.boundary.price;
    const isLong = s.direction === "LONG";
    const tol = this.cfg.retestTolAtrMult * atr;
    const holdTol = this.cfg.closeHoldTolAtrMult * atr;
    const invalidDist = this.cfg.invalidationAtrMult * atr;

    // 1. Causal failed-breakout invalidation
    const invalidated = isLong
      ? bar.low <= level - invalidDist || bar.close < level - holdTol
      : bar.high >= level + invalidDist || bar.close > level + holdTol;
    if (invalidated) {
      this.funnel.invalidatedBreakouts += 1;
      this.activeSetup = null;
      return null;
    }

    // 2. Causal runaway invalidation BEFORE valid retest
    if (!s.retestDetected) {
      const runaway = isLong
        ? bar.high >= level + this.cfg.runawayAtrMult * atr
        : bar.low <= level - this.cfg.runawayAtrMult * atr;
      if (runaway) {
        this.funnel.runawayMovements += 1;
        this.activeSetup = null;
        return null;
      }

      const touched = isLong
        ? bar.low <= level + tol && bar.low >= level - invalidDist
        : bar.high >= level - tol && bar.high <= level + invalidDist;
      const held = isLong ? bar.close >= level - holdTol : bar.close <= level + holdTol;
      if (touched && held) {
        s.retestDetected = true;
        s.retestBarTime = bar.time;
        s.retestExtreme = isLong ? bar.low : bar.high;
        s.phase = "AWAIT_CONFIRM";
        this.funnel.validRetests += 1;
      } else {
        return null;
      }
    } else if (s.retestExtreme !== null) {
      s.retestExtreme = isLong
        ? Math.min(s.retestExtreme, bar.low)
        : Math.max(s.retestExtreme, bar.high);
    }

    // 3. Directional acceptance confirmation on completed 5m candle
    const geom = getCandleGeometry(bar);
    if (geom.range <= 0) return null;
    const closePos = (bar.close - bar.low) / geom.range;
    const accepts = isLong
      ? bar.close > bar.open && bar.close > level && geom.bodyRatio >= 0.4 && closePos >= 0.6
      : bar.close < bar.open && bar.close < level && geom.bodyRatio >= 0.4 && closePos <= 0.4;
    if (!accepts) return null;

    // 4. Unique breakout event guard
    if (this.emittedEventIds.has(s.id)) {
      this.funnel.duplicatesSkipped += 1;
      this.activeSetup = null;
      return null;
    }

    // Cooldown: at least 2x 5m bars between Breakout-Retest signals
    if (this.lastSignalTimeMs !== null && bar.time - this.lastSignalTimeMs < 2 * TF_MS["5m"]) {
      this.funnel.duplicatesSkipped += 1;
      this.activeSetup = null;
      return null;
    }

    const tickSize = this.cfg.costModel.tickSize || 0.01;
    const entry = roundToTick(bar.close, tickSize);
    const retestExt = s.retestExtreme ?? (isLong ? bar.low : bar.high);
    const anchor = isLong ? Math.min(retestExt, level) : Math.max(retestExt, level);
    const stopLoss = roundToTick(
      isLong
        ? anchor - this.cfg.stopBufferAtrMult * atr
        : anchor + this.cfg.stopBufferAtrMult * atr,
      tickSize
    );
    const grossRisk = isLong ? entry - stopLoss : stopLoss - entry;

    const minStopDist = Math.max(
      this.cfg.minStopAtrMult * atr,
      3.5 *
        estimateRoundTripCost(
          this.cfg.instrument,
          entry,
          this.cfg.gateCostModel,
          undefined,
          "MARKET"
        ).roundTripCost
    );
    const maxStopDist = this.cfg.maxStopAtrMult * atr;
    if (grossRisk <= 0 || grossRisk < minStopDist || grossRisk > maxStopDist) {
      this.funnel.rejectedStopBounds += 1;
      this.activeSetup = null;
      return null;
    }

    const execCost = estimateRoundTripCost(
      this.cfg.instrument,
      entry,
      this.cfg.costModel,
      undefined,
      "MARKET"
    ).roundTripCost;
    const gateCost = estimateRoundTripCost(
      this.cfg.instrument,
      entry,
      this.cfg.gateCostModel,
      undefined,
      "MARKET"
    ).roundTripCost;

    // Nearest valid structural opposing boundary target, or 1.50R fallback
    const allBounds = this.collectPreExistingBoundaries(m15Candles, bar.time);
    const opposing = allBounds
      .filter((b) => (isLong ? b.price > entry + 0.3 * atr : b.price < entry - 0.3 * atr))
      .sort((a, b) => (isLong ? a.price - b.price : b.price - a.price));

    const fallbackReward = (grossRisk + gateCost) * this.cfg.fallbackTargetRR + gateCost;
    let takeProfit = roundToTick(
      isLong ? entry + fallbackReward : entry - fallbackReward,
      tickSize
    );
    let targetLabel = `BRK_RETEST_${this.cfg.fallbackTargetRR.toFixed(2)}R`;

    if (opposing.length > 0) {
      const nearest = opposing[0];
      const frontRun = roundToTick(
        isLong ? nearest.price - 0.1 * atr : nearest.price + 0.1 * atr,
        tickSize
      );
      const frRew = isLong ? frontRun - entry : entry - frontRun;
      const frNetRR = (frRew - gateCost) / (grossRisk + gateCost);
      const isCloserThanFallback = isLong ? frontRun < takeProfit : frontRun > takeProfit;
      if (isCloserThanFallback) {
        if (frNetRR >= this.cfg.minNetRR) {
          takeProfit = frontRun;
          targetLabel = `Front-Run ${nearest.kind} (${frNetRR.toFixed(2)}R)`;
        } else {
          this.funnel.rejectedInsufficientRR += 1;
          this.activeSetup = null;
          return null;
        }
      }
    }

    const grossReward = isLong ? takeProfit - entry : entry - takeProfit;
    const grossRR = grossReward / grossRisk;
    const netRR = (grossReward - gateCost) / (grossRisk + gateCost);
    if (netRR < this.cfg.minNetRR) {
      this.funnel.rejectedInsufficientRR += 1;
      this.activeSetup = null;
      return null;
    }

    // Consume event & emit
    this.emittedEventIds.add(s.id);
    if (this.emittedEventIds.size > 500) {
      const first = this.emittedEventIds.values().next().value;
      if (first) this.emittedEventIds.delete(first);
    }
    this.lastSignalTimeMs = bar.time;
    this.funnel.confirmedOpportunities += 1;
    this.activeSetup = null;

    const breakoutEvidence = `${s.boundary.kind} @ ${s.boundary.price.toFixed(2)} broken by ${s.breakoutDepthAtr.toFixed(2)} ATR (body ${(s.breakoutBodyRatio * 100).toFixed(0)}%, frozen ATR ${atr.toFixed(2)})`;
    const retestEvidence = `Retest held @ ${retestExt.toFixed(2)} (+${s.setupBarsElapsed}x15m) + 5m confirm body ${(geom.bodyRatio * 100).toFixed(0)}% closePos ${(closePos * 100).toFixed(0)}%`;

    return {
      id: `DOS_BRK_${this.cfg.instrument}_${s.direction}_${bar.time}`,
      breakoutEventId: s.id,
      instrument: this.cfg.instrument,
      direction: s.direction,
      playbookId: "BREAKOUT_RETEST_CONTINUATION",
      signalTimeMs: bar.time,
      intendedEntry: entry,
      stopLoss,
      takeProfit,
      targetLabel,
      boundaryKind: s.boundary.kind,
      boundaryPrice: roundToTick(s.boundary.price, tickSize),
      frozenSetupAtr: Number(atr.toFixed(4)),
      breakoutBarTime: s.breakoutBarTime,
      retestBarTime: s.retestBarTime ?? bar.time,
      retestExtreme: roundToTick(retestExt, tickSize),
      estimatedRoundTripCost: Number(execCost.toFixed(4)),
      gateRoundTripCost: Number(gateCost.toFixed(4)),
      grossRR: Number(grossRR.toFixed(2)),
      netRR: Number(netRR.toFixed(2)),
      session: tagSessionUtc(bar.time),
      h1Context: s.h1Context,
      breakoutEvidence,
      retestEvidence,
      phase4Explanation: {
        instrument: this.cfg.instrument,
        direction: s.direction,
        playbook: "BREAKOUT_RETEST_CONTINUATION",
        structuralContext: s.h1Context,
        keyLevelLabel: s.boundary.kind,
        keyLevelPrice: roundToTick(s.boundary.price, tickSize),
        breakoutOrMomentumEvidence: breakoutEvidence,
        retestEvidence,
        entryPrice: entry,
        stopLoss,
        takeProfit,
        netRR: Number(netRR.toFixed(2)),
        estimatedCostUsd: Number(execCost.toFixed(4)),
        executionMode: this.cfg.instrument === "XAUUSD" ? "CFD_FX" : "PERP",
        invalidationReason: null,
        approvalStatus: "APPROVED",
      },
    };
  }
}
