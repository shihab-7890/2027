import { roundToTick } from "./indicators";
import type {
  Candle,
  DeskMentalState,
  DeskPsychologyConfig,
  DeskPsychologyTelemetry,
  Direction,
  Instrument,
  PsychologyBlockReason,
  PsychologyGateResult,
  SetupArchetype,
  TradeOutcome,
  TradePsychologyContext,
} from "./types";

export const DEFAULT_DESK_PSYCHOLOGY_CONFIG: DeskPsychologyConfig = {
  maxConsecutiveLosses: 2,
  dailyMaxLossR: 2.0,
  maxDailyTrades: 4,
  dailyProfitTargetStopR: 3.0,
  postLossCooldownMinutes: 60,
  postWinCooldownMinutes: 30,
  maxAdrConsumptionBeforeEntry: 0.75,
  maxDistanceFromEma20Atr: 1.45,
  maxTriggerBarRangeAtr: 2.6,
  fridayHardCutoffUtcHour: 17,
  dealingRangeLookbackBars: 20,
};

export interface PsychologyEvalInput {
  nowMs: number;
  instrument: Instrument;
  direction: Direction;
  entryPrice: number;
  triggerBar: Candle;
  m15Candles: readonly Candle[];
  ema20: number | null;
  atr15m: number;
  adr10: number | null;
  currentDayHigh: number | null;
  currentDayLow: number | null;
  trendStack: string;
  setupArchetype: SetupArchetype;
  reclaimedPriorBoundary?: boolean;
  enableGuards: boolean;
  fridayCutoffUtcHour?: number;
  magnetPrice?: number;
  sameZonePostLossCooldownMinutes?: number;
  maxAdrConsumptionOverride?: number;
}

function getUtcDayKey(ms: number): number {
  return Math.floor(ms / 86_400_000);
}

/**
 * Pure Causal Desk Psychology & Anti-Tilt Guardrails.
 * Zero Node, Next.js, React, SQLite, fetch, or environment dependencies.
 * Tracks UTC-day realized equity drawdown, consecutive loss tilt lock, cooldowns,
 * and evaluates anti-FOMO chasing / climax / dealing-range discipline on every candidate.
 */
export class DeskPsychologyTracker {
  private readonly config: DeskPsychologyConfig;
  private currentDayKey: number | null = null;
  private tradesToday = 0;
  private dailyPnlR = 0;
  private consecutiveLosses = 0;
  private lastClosedOutcome: TradeOutcome | null = null;
  private lastClosedTimeMs: number | null = null;
  private lastLossMagnetPrice: number | null = null;
  private lastLossDirection: Direction | null = null;
  private lastLossAtr: number | null = null;
  private totalBlocked = 0;
  private blocksByReason: Partial<Record<PsychologyBlockReason, number>> = {};

  constructor(overrides?: Partial<DeskPsychologyConfig>) {
    this.config = {
      ...DEFAULT_DESK_PSYCHOLOGY_CONFIG,
      ...overrides,
    };
  }

  getConfig(): DeskPsychologyConfig {
    return this.config;
  }

  private ensureDaySync(timeMs: number): void {
    const dayKey = getUtcDayKey(timeMs);
    if (this.currentDayKey === null || dayKey > this.currentDayKey) {
      this.currentDayKey = dayKey;
      this.tradesToday = 0;
      this.dailyPnlR = 0;
      this.consecutiveLosses = 0;
    }
  }

  onTradeOpened(fillTimeMs: number): void {
    this.ensureDaySync(fillTimeMs);
    this.tradesToday += 1;
  }

  onTradeClosed(
    exitTimeMs: number,
    outcome: "WIN" | "LOSS" | "BREAKEVEN",
    netR: number,
    context?: {
      magnetPrice?: number;
      direction?: Direction;
      atr?: number;
      entryTimeMs?: number;
      useEntryDayKeyRisk?: boolean;
    }
  ): void {
    const useEntryDay =
      Boolean(context?.useEntryDayKeyRisk) &&
      context?.entryTimeMs !== undefined &&
      Number.isFinite(context.entryTimeMs);
    if (useEntryDay) {
      const entryDayKey = getUtcDayKey(context!.entryTimeMs!);
      const exitDayKey = getUtcDayKey(exitTimeMs);
      this.ensureDaySync(exitTimeMs);
      // Cooldown timer still runs from real exitTimeMs
      this.lastClosedOutcome = outcome;
      this.lastClosedTimeMs = exitTimeMs;
      // Realized PnL & consecutive loss streak only charge the trade's ENTRY day
      if (entryDayKey === this.currentDayKey) {
        this.dailyPnlR = Number((this.dailyPnlR + netR).toFixed(4));
        if (outcome === "LOSS") {
          this.consecutiveLosses += 1;
        } else if (outcome === "WIN") {
          this.consecutiveLosses = 0;
        }
      } else if (exitDayKey > entryDayKey) {
        // Overnight close: do NOT charge next morning's dailyPnlR or tilt streak
      }
      if (outcome === "LOSS" && context?.magnetPrice !== undefined) {
        this.lastLossMagnetPrice = context.magnetPrice;
        this.lastLossDirection = context.direction ?? null;
        this.lastLossAtr = context.atr ?? null;
      }
      return;
    }

    this.ensureDaySync(exitTimeMs);
    this.dailyPnlR = Number((this.dailyPnlR + netR).toFixed(4));
    this.lastClosedOutcome = outcome;
    this.lastClosedTimeMs = exitTimeMs;
    if (outcome === "LOSS") {
      this.consecutiveLosses += 1;
      if (context?.magnetPrice !== undefined) {
        this.lastLossMagnetPrice = context.magnetPrice;
        this.lastLossDirection = context.direction ?? null;
        this.lastLossAtr = context.atr ?? null;
      }
    } else if (outcome === "WIN") {
      this.consecutiveLosses = 0;
    }
  }

  getMentalState(
    nowMs: number,
    instrument: Instrument,
    fridayCutoffOverride?: number
  ): DeskMentalState {
    this.ensureDaySync(nowMs);
    const cutoffHour = fridayCutoffOverride ?? this.config.fridayHardCutoffUtcHour;
    if (instrument === "XAUUSD" && isFridayCutoffActive(nowMs, cutoffHour)) {
      return "FRIDAY_CUTOFF";
    }
    if (this.consecutiveLosses >= this.config.maxConsecutiveLosses) {
      return "TILT_LOCKED";
    }
    if (this.dailyPnlR <= -Math.abs(this.config.dailyMaxLossR)) {
      return "DAILY_DD_LOCKED";
    }
    if (this.dailyPnlR >= this.config.dailyProfitTargetStopR) {
      return "PROFIT_PROTECTED";
    }
    if (this.lastClosedTimeMs !== null) {
      const elapsedMs = nowMs - this.lastClosedTimeMs;
      if (
        this.lastClosedOutcome === "LOSS" &&
        elapsedMs >= 0 &&
        elapsedMs < this.config.postLossCooldownMinutes * 60_000
      ) {
        return "POST_LOSS_COOLDOWN";
      }
      if (
        this.lastClosedOutcome === "WIN" &&
        elapsedMs >= 0 &&
        elapsedMs < this.config.postWinCooldownMinutes * 60_000
      ) {
        return "POST_WIN_COOLDOWN";
      }
    }
    return "CALM";
  }

  evaluateGate(input: PsychologyEvalInput): PsychologyGateResult {
    this.ensureDaySync(input.nowMs);
    const cfg = this.config;
    const cutoffHour = input.fridayCutoffUtcHour ?? cfg.fridayHardCutoffUtcHour;
    const mentalState = this.getMentalState(
      input.nowMs,
      input.instrument,
      input.fridayCutoffUtcHour
    );

    const adrUsedPct =
      input.adr10 !== null &&
      input.adr10 > 0 &&
      input.currentDayHigh !== null &&
      input.currentDayLow !== null
        ? Math.max(
            0,
            (input.direction === "LONG"
              ? input.entryPrice - input.currentDayLow
              : input.currentDayHigh - input.entryPrice) / input.adr10
          )
        : 0;

    const ema20DistAtr =
      input.ema20 !== null && input.atr15m > 0
        ? (input.direction === "LONG"
            ? input.entryPrice - input.ema20
            : input.ema20 - input.entryPrice) / input.atr15m
        : 0;

    const triggerBarRangeAtr =
      input.atr15m > 0
        ? (input.triggerBar.high - input.triggerBar.low) / input.atr15m
        : 0;

    const dealingRangePos = computeDealingRangePosition(
      input.m15Candles,
      input.entryPrice,
      cfg.dealingRangeLookbackBars
    );

    const checksPassed: string[] = [];
    let blockedReason: PsychologyBlockReason = "PSYCH_NONE";
    let detail = "All desk psychology & anti-FOMO checks passed";

    const fail = (reason: PsychologyBlockReason, msg: string) => {
      if (blockedReason === "PSYCH_NONE") {
        blockedReason = reason;
        detail = msg;
      }
    };

    if (input.enableGuards) {
      // 1. Friday rollover cutoff (XAUUSD)
      if (input.instrument === "XAUUSD" && isFridayCutoffActive(input.nowMs, cutoffHour)) {
        fail(
          "PSYCH_FRIDAY_ROLLOVER_CUTOFF",
          `Friday >= ${cutoffHour}:00 UTC XAUUSD rollover protection active`
        );
      } else {
        checksPassed.push("SESSION_ROLLOVER_SAFE");
      }

      // 2. Tilt consecutive loss lock
      if (this.consecutiveLosses >= cfg.maxConsecutiveLosses) {
        fail(
          "PSYCH_TILT_CONSECUTIVE_LOSS_LOCK",
          `${this.consecutiveLosses} consecutive losses reached tilt lock (${cfg.maxConsecutiveLosses})`
        );
      } else {
        checksPassed.push("NO_TILT_STREAK");
      }

      // 3. Daily drawdown cap
      if (this.dailyPnlR <= -Math.abs(cfg.dailyMaxLossR)) {
        fail(
          "PSYCH_DAILY_DRAWDOWN_LOCK",
          `Daily PnL ${this.dailyPnlR.toFixed(2)}R <= -${cfg.dailyMaxLossR.toFixed(2)}R cap`
        );
      } else {
        checksPassed.push("DAILY_DD_SAFE");
      }

      // 4. Max daily trades
      if (this.tradesToday >= cfg.maxDailyTrades) {
        fail(
          "PSYCH_MAX_DAILY_TRADES",
          `${this.tradesToday} trades taken today >= cap ${cfg.maxDailyTrades}`
        );
      } else {
        checksPassed.push("DAILY_COUNT_OK");
      }

      // 5. Daily profit protection
      if (this.dailyPnlR >= cfg.dailyProfitTargetStopR) {
        fail(
          "PSYCH_DAILY_PROFIT_PROTECT",
          `Daily PnL +${this.dailyPnlR.toFixed(2)}R hit profit protection (+${cfg.dailyProfitTargetStopR.toFixed(1)}R)`
        );
      } else {
        checksPassed.push("PROFIT_PROTECT_OK");
      }

      // 6 & 7. Post-loss & post-win cooldowns (with smart same-zone repeat post-loss check)
      if (this.lastClosedTimeMs !== null) {
        const elapsedMin = (input.nowMs - this.lastClosedTimeMs) / 60_000;
        const zoneAtrTol = 0.5 * Math.max(input.atr15m, this.lastLossAtr ?? 0);
        const isSameLossZone =
          this.lastClosedOutcome === "LOSS" &&
          input.magnetPrice !== undefined &&
          this.lastLossMagnetPrice !== null &&
          (this.lastLossDirection === null || this.lastLossDirection === input.direction) &&
          zoneAtrTol > 0 &&
          Math.abs(input.magnetPrice - this.lastLossMagnetPrice) <= zoneAtrTol;
        const effectivePostLossCooldown =
          isSameLossZone && input.sameZonePostLossCooldownMinutes !== undefined
            ? Math.max(cfg.postLossCooldownMinutes, input.sameZonePostLossCooldownMinutes)
            : cfg.postLossCooldownMinutes;

        if (
          this.lastClosedOutcome === "LOSS" &&
          elapsedMin < effectivePostLossCooldown
        ) {
          fail(
            "PSYCH_POST_LOSS_COOLDOWN",
            isSameLossZone && elapsedMin >= cfg.postLossCooldownMinutes
              ? `Same-zone post-loss cooldown ${elapsedMin.toFixed(0)}m < ${effectivePostLossCooldown}m`
              : `Post-loss cooldown ${elapsedMin.toFixed(0)}m < ${effectivePostLossCooldown}m`
          );
        } else if (
          this.lastClosedOutcome === "WIN" &&
          elapsedMin < cfg.postWinCooldownMinutes
        ) {
          fail(
            "PSYCH_POST_WIN_COOLDOWN",
            `Post-win euphoria cooldown ${elapsedMin.toFixed(0)}m < ${cfg.postWinCooldownMinutes}m`
          );
        } else {
          checksPassed.push("COOLDOWN_CLEAR");
        }
      } else {
        checksPassed.push("COOLDOWN_CLEAR");
      }

      // 8. ADR(10) exhaustion anti-FOMO
      const effectiveMaxAdr =
        input.maxAdrConsumptionOverride ?? cfg.maxAdrConsumptionBeforeEntry;
      if (adrUsedPct > effectiveMaxAdr) {
        fail(
          "PSYCH_ADR_EXHAUSTED_FOMO",
          `Intraday move ${(adrUsedPct * 100).toFixed(0)}% of ADR(10) > ${(effectiveMaxAdr * 100).toFixed(0)}% limit`
        );
      } else {
        checksPassed.push("ADR_HEADROOM_OK");
      }

      // 9. EMA(20) overextended chase guard
      if (ema20DistAtr > cfg.maxDistanceFromEma20Atr) {
        fail(
          "PSYCH_OVEREXTENDED_CHASE",
          `Entry +${ema20DistAtr.toFixed(2)} ATR past 15m EMA20 > ${cfg.maxDistanceFromEma20Atr.toFixed(2)} ATR chase cap`
        );
      } else {
        checksPassed.push("NO_EMA_CHASE");
      }

      // 10. Climax candle trap filter
      if (triggerBarRangeAtr > cfg.maxTriggerBarRangeAtr) {
        fail(
          "PSYCH_CLIMAX_CANDLE_TRAP",
          `Trigger bar range ${triggerBarRangeAtr.toFixed(2)} ATR > ${cfg.maxTriggerBarRangeAtr.toFixed(2)} ATR climax threshold`
        );
      } else {
        checksPassed.push("NO_CLIMAX_BAR");
      }

      // 11. Premium/discount dealing-range discipline
      const rangeViolation =
        !input.reclaimedPriorBoundary &&
        ((input.direction === "LONG" && dealingRangePos > 0.8) ||
          (input.direction === "SHORT" && dealingRangePos < 0.2));
      if (rangeViolation) {
        fail(
          "PSYCH_PREMIUM_DISCOUNT_VIOLATION",
          `${input.direction} at ${(dealingRangePos * 100).toFixed(0)}% of 20-bar dealing range without sweep reclaim`
        );
      } else {
        checksPassed.push("DEALING_RANGE_VALUE");
      }
    } else {
      checksPassed.push("PSYCHOLOGY_GUARDS_DISABLED");
    }

    const context: TradePsychologyContext = {
      trendStack: input.trendStack,
      setupArchetype: input.setupArchetype,
      adrUsedPct: Number(adrUsedPct.toFixed(3)),
      ema20DistAtr: Number(ema20DistAtr.toFixed(2)),
      dealingRangePos: Number(dealingRangePos.toFixed(3)),
      triggerBarRangeAtr: Number(triggerBarRangeAtr.toFixed(2)),
      tradesTodayAtEntry: this.tradesToday,
      dailyPnlRAtEntry: Number(this.dailyPnlR.toFixed(2)),
      consecutiveLossesAtEntry: this.consecutiveLosses,
      mentalState,
      guardrailChecksPassed: checksPassed,
    };

    const allowed = !input.enableGuards || blockedReason === "PSYCH_NONE";
    if (!allowed) {
      this.totalBlocked += 1;
      this.blocksByReason[blockedReason] = (this.blocksByReason[blockedReason] ?? 0) + 1;
    }

    return {
      allowed,
      reason: allowed ? "PSYCH_NONE" : blockedReason,
      detail,
      mentalState,
      context,
    };
  }

  getTelemetry(params: {
    nowMs: number | null;
    instrument: Instrument;
    currentPrice: number | null;
    adr10: number | null;
    currentDayHigh: number | null;
    currentDayLow: number | null;
    ema20: number | null;
    atr15m: number | null;
    trendStack: string;
    fridayCutoffUtcHour?: number;
  }): DeskPsychologyTelemetry {
    const nowMs = params.nowMs ?? 0;
    if (params.nowMs !== null) {
      this.ensureDaySync(params.nowMs);
    }
    const mentalState =
      params.nowMs !== null
        ? this.getMentalState(nowMs, params.instrument, params.fridayCutoffUtcHour)
        : "CALM";

    let adrUsedPct = 0;
    if (
      params.adr10 !== null &&
      params.adr10 > 0 &&
      params.currentDayHigh !== null &&
      params.currentDayLow !== null
    ) {
      adrUsedPct = Number(
        ((params.currentDayHigh - params.currentDayLow) / params.adr10).toFixed(3)
      );
    }

    let ema20DistAtr: number | null = null;
    if (
      params.currentPrice !== null &&
      params.ema20 !== null &&
      params.atr15m !== null &&
      params.atr15m > 0
    ) {
      ema20DistAtr = Number(
        ((params.currentPrice - params.ema20) / params.atr15m).toFixed(2)
      );
    }

    return {
      mentalState,
      tradesToday: this.tradesToday,
      dailyPnlR: Number(this.dailyPnlR.toFixed(2)),
      consecutiveLosses: this.consecutiveLosses,
      adrUsedPct,
      ema20DistAtr,
      trendStack: params.trendStack,
      totalBlocked: this.totalBlocked,
      blocksByReason: { ...this.blocksByReason },
    };
  }
}

export function isFridayCutoffActive(nowMs: number, cutoffUtcHour: number): boolean {
  const d = new Date(nowMs);
  if (d.getUTCDay() === 5 && d.getUTCHours() >= cutoffUtcHour) {
    return true;
  }
  // If evaluation runs on the final minute of a bar whose next-minute fill occurs at >= cutoffHour on Friday:
  const fillDate = new Date(nowMs + 60_000);
  return fillDate.getUTCDay() === 5 && fillDate.getUTCHours() >= cutoffUtcHour;
}

export function computeDealingRangePosition(
  candles: readonly Candle[],
  price: number,
  lookbackBars = 20
): number {
  if (candles.length === 0) return 0.5;
  const start = Math.max(0, candles.length - lookbackBars);
  let high = -Infinity;
  let low = Infinity;
  for (let i = start; i < candles.length; i++) {
    if (candles[i].high > high) high = candles[i].high;
    if (candles[i].low < low) low = candles[i].low;
  }
  if (!Number.isFinite(high) || !Number.isFinite(low) || high <= low) {
    return 0.5;
  }
  return Math.max(0, Math.min(1, (price - low) / (high - low)));
}

export function roundCostAwareTarget(price: number, tickSize: number): number {
  return roundToTick(price, tickSize);
}
