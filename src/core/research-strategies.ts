/**
 * Isolated Headless Research Strategy & Canonical Chronological Replay Module.
 *
 * SAFETY LOCKS:
 * - Strictly isolated from production B0 (V4_5_COMPOUNDER) and live execution code.
 * - Never reads or processes candles at or after 2026-12-30T00:00:00Z.
 * - Enforces 1m streamed chronological replay, MARKET_NEXT_OPEN execution,
 *   SL-first intrabar tie-breaking, real gap-through-stop fills, single open position
 *   (unless explicitly configured otherwise), daily loss breaker, DST-aware forced exits,
 *   and max 4 fills/day cap.
 */

import { roundToTick } from "./indicators";
import { isXauMarketClosedUtc } from "./regime-gate";
import {
  checkForcedFlatExit,
  evaluateActiveBarPhysics,
  getNewYorkLocalTime,
  type MutableActivePosState,
} from "./sim-helpers";
import { estimateRoundTripCost } from "./sweep-trigger";
import {
  XAU_COST_PRESETS,
  type Candle,
  type CostModel,
  type Direction,
  type ExitReason,
  type StrategyExperimentConfig,
  type TradeDossier,
} from "./types";

export const SEALED_CUTOFF_MS = Date.parse("2026-12-30T00:00:00Z");

export const RESEARCH_MONTHS = [
  "2025-01",
  "2025-02",
  "2026-01",
  "2026-02",
  "2026-03",
  "2026-04",
  "2026-08",
  "2026-12",
] as const;

export const DEV_TRAIN_MONTHS = new Set([
  "2025-01",
  "2025-02",
  "2026-01",
  "2026-02",
  "2026-03",
]);

export const DEV_OOS_MONTHS = new Set(["2026-04", "2026-08", "2026-12"]);
export const DEV_OOS_EX_DEC_MONTHS = new Set(["2026-04", "2026-08"]);

export const RESEARCH_SEGMENTS = [
  {
    id: "SEG_2025_JAN_FEB",
    warmupStartMs: Date.parse("2024-12-08T00:00:00Z"),
    startMs: Date.parse("2025-01-01T00:00:00Z"),
    endMs: Date.parse("2025-02-28T23:59:59.999Z"),
  },
  {
    id: "SEG_2026_JAN_APR",
    warmupStartMs: Date.parse("2025-12-08T00:00:00Z"),
    startMs: Date.parse("2026-01-01T00:00:00Z"),
    endMs: Date.parse("2026-04-30T23:59:59.999Z"),
  },
  {
    id: "SEG_2026_AUG",
    warmupStartMs: Date.parse("2026-07-08T00:00:00Z"),
    startMs: Date.parse("2026-08-01T00:00:00Z"),
    endMs: Date.parse("2026-08-31T23:59:59.999Z"),
  },
  {
    id: "SEG_2026_DEC",
    warmupStartMs: Date.parse("2026-11-07T00:00:00Z"),
    startMs: Date.parse("2026-12-01T00:00:00Z"),
    endMs: Date.parse("2026-12-29T23:59:59.999Z"),
  },
] as const;

export type CostMode = "ZERO_COST" | "RAW_ECN" | "STRESS_COST";

export const RESEARCH_COST_MODELS: Record<CostMode, CostModel> = {
  ZERO_COST: {
    spread: 0,
    commissionPerUnit: 0,
    slippagePerSide: 0,
    feePctPerSide: 0,
    makerFeePctPerSide: 0,
    slippagePctPerSide: 0,
    tickSize: 0.01,
    minStep: 0.01,
  },
  RAW_ECN: {
    ...XAU_COST_PRESETS.RAW_ECN, // $0.25/oz round trip (0.14 + 0.07 + 2*0.02)
  },
  STRESS_COST: {
    ...XAU_COST_PRESETS.FINAGE_STRESS, // $0.57/oz round trip (0.30 + 0.07 + 2*0.10)
  },
};

export interface ResearchSignal {
  id: string;
  sleeveId: string;
  segmentId: string;
  decisionTimeMs: number;
  eligibleFromMs: number;
  expiresAtMs: number;
  direction: Direction;
  session: string;
  intendedEntry: number;
  stopLoss: number;
  takeProfit: number;
  triggerAtr: number;
  maxHoldMinutes?: number;
  tp1Price?: number;
  tp1Fraction?: number;
  runnerBeOffsetR?: number;
  priority?: number;
  maxAdverseGapAtr?: number;
  minNetRR?: number;
  meta?: Record<string, string | number | boolean>;
}

export interface ResearchTrade {
  id: string;
  sleeveId: string;
  segmentId: string;
  decisionTimeIso: string;
  fillTimeMs: number;
  fillTimeIso: string;
  exitTimeMs: number;
  exitTimeIso: string;
  month: string;
  day: string;
  direction: Direction;
  session: string;
  fillPrice: number;
  exitPrice: number;
  stopLoss: number;
  takeProfit: number;
  slDistUsd: number;
  plannedRiskUsd: number;
  costRoundTripUsd: number;
  costToRiskPct: number;
  fillNetRR: number;
  mfeR: number;
  maeR: number;
  hitHalfRBeforeSl: boolean;
  barsHeld: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  exitReason: ExitReason;
  gappedThroughStop: boolean;
  netR: number;
}

export interface PortfolioSimConfig {
  maxDailyTrades: number;
  dailyMaxLossR: number;
  maxConsecutiveLosses: number;
  postLossCooldownMinutes: number;
  postWinCooldownMinutes: number;
  dstRolloverFlatEt: boolean;
  fridayCutoffUtcHour: number;
  maxAdverseGapAtr: number;
  minNetRR: number;
  useEntryDayKeyRisk: boolean;
  riskPctPerTrade: number;
  allowIndependentSleeveConcurrency?: boolean;
  respectPsychologyGuards?: boolean;
  /** Optional: cap TP multiplier in R relative to actual fill-time risk. */
  overrideTargetR?: number;
  /** Optional: partial TP1 in R (requires tp1Fraction). */
  tp1AtR?: number;
  tp1Fraction?: number;
  runnerBeOffsetR?: number;
  /** Optional: move SL to BE after +breakevenAtR at end of bar. */
  breakevenAtR?: number;
  /** Optional: default maxHoldMinutes if signal doesn't specify one. */
  defaultMaxHoldMinutes?: number;
  /** Optional: skip entries whose stop distance is smaller than this USD/oz. */
  minStopUsd?: number;
  /** Optional: widen stop to at least this USD/oz (preserving direction). */
  stopFloorUsd?: number;
}

export const DEFAULT_PORTFOLIO_CONFIG: PortfolioSimConfig = {
  maxDailyTrades: 4,
  dailyMaxLossR: 2.0,
  maxConsecutiveLosses: 2,
  postLossCooldownMinutes: 60,
  postWinCooldownMinutes: 30,
  dstRolloverFlatEt: true,
  fridayCutoffUtcHour: 17,
  maxAdverseGapAtr: 0.35,
  minNetRR: 0.5,
  useEntryDayKeyRisk: true,
  riskPctPerTrade: 0.25,
  respectPsychologyGuards: true,
};

function utcDayStr(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function utcDayKey(ms: number): number {
  return Math.floor(ms / 86_400_000);
}

export function roundNum(v: number, digits = 4): number {
  const p = 10 ** digits;
  return Math.round(v * p) / p;
}

/**
 * Exact DST-aware local time conversion for any IANA timezone.
 */
const TIME_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

export function getLocalTimeParts(
  timestampMs: number,
  timeZone: string
): { year: number; month: number; day: number; hour: number; minute: number; weekday: string } {
  let fmt = TIME_FORMATTERS.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    TIME_FORMATTERS.set(timeZone, fmt);
  }
  const parts = fmt.formatToParts(new Date(timestampMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let weekday = "";
  for (const p of parts) {
    if (p.type === "year") year = Number(p.value);
    else if (p.type === "month") month = Number(p.value);
    else if (p.type === "day") day = Number(p.value);
    else if (p.type === "hour") hour = Number(p.value) % 24;
    else if (p.type === "minute") minute = Number(p.value);
    else if (p.type === "weekday") weekday = p.value;
  }
  return { year, month, day, hour, minute, weekday };
}

/**
 * Resolves the exact UTC timestamp (ms) for a local calendar date + HH:MM in an IANA timezone.
 * Binary-free exact two-pass DST offset resolution.
 */
export function localDateTimeToUtcMs(
  dayIso: string,
  timeZone: string,
  hour: number,
  minute: number
): number {
  const [y, m, d] = dayIso.split("-").map(Number);
  const guessUtc = Date.UTC(y, m - 1, d, hour, minute, 0, 0);
  const pass1 = getLocalTimeParts(guessUtc, timeZone);
  const asUtc1 = Date.UTC(pass1.year, pass1.month - 1, pass1.day, pass1.hour, pass1.minute, 0, 0);
  const offset1 = asUtc1 - guessUtc;
  const refined = guessUtc - offset1;
  const pass2 = getLocalTimeParts(refined, timeZone);
  const asUtc2 = Date.UTC(pass2.year, pass2.month - 1, pass2.day, pass2.hour, pass2.minute, 0, 0);
  const offset2 = asUtc2 - refined;
  return guessUtc - offset2;
}

function makeDummyDossier(sig: ResearchSignal): TradeDossier {
  return {
    id: sig.id,
    instrument: "XAUUSD",
    mode: "SCALP",
    setupTf: "15m",
    triggerTimeframe: "5m",
    triggerCandleTime: sig.decisionTimeMs - 60_000,
    direction: sig.direction,
    session: sig.session,
    intendedEntry: sig.intendedEntry,
    stopLoss: sig.stopLoss,
    takeProfit: sig.takeProfit,
    netRR: 1.25,
    entryType: "MARKET",
    tp1Price: sig.tp1Price,
    tp1Fraction: sig.tp1Fraction,
    runnerBeOffsetR: sig.runnerBeOffsetR,
    playbookId: sig.sleeveId as TradeDossier["playbookId"],
  } as unknown as TradeDossier;
}

export interface PortfolioSimResult {
  trades: ResearchTrade[];
  totalSignals: number;
  skippedOverlap: number;
  skippedGuard: number;
  skippedGapOrRR: number;
  skippedExpired: number;
  skippedMinStop: number;
}

/**
 * Canonical chronological 1m replay simulator for one or more research sleeves.
 * Matches src/core/range-analyzer.ts + src/core/sim-helpers.ts execution physics.
 */
export function simulatePortfolioSignals(params: {
  signals: readonly ResearchSignal[];
  bars1m: readonly Candle[];
  segmentId: string;
  startMs: number;
  endMs: number;
  costMode: CostMode;
  config?: Partial<PortfolioSimConfig>;
}): PortfolioSimResult {
  const cfg: PortfolioSimConfig = { ...DEFAULT_PORTFOLIO_CONFIG, ...params.config };
  const costModel = RESEARCH_COST_MODELS[params.costMode];
  const tickSize = costModel.tickSize;
  const strategyOverrides: StrategyExperimentConfig = {
    dstRolloverFlatEt: cfg.dstRolloverFlatEt,
    fridayCutoffUtcHour: cfg.fridayCutoffUtcHour,
  };

  // Group signals by decisionTimeMs, sorted deterministically by time then priority then id
  const sortedSignals = [...params.signals]
    .filter((s) => s.decisionTimeMs >= params.startMs && s.decisionTimeMs <= params.endMs)
    .sort(
      (a, b) =>
        a.decisionTimeMs - b.decisionTimeMs ||
        (b.priority ?? 0) - (a.priority ?? 0) ||
        a.id.localeCompare(b.id)
    );

  let sigIdx = 0;
  let pending: ResearchSignal | null = null;
  let active: (MutableActivePosState & {
    signal: ResearchSignal;
    slDistUsd: number;
    costRoundTripUsd: number;
    fillNetRR: number;
    hitHalfRBeforeSl: boolean;
  }) | null = null;

  // Daily risk & anti-tilt guard state
  let curDayKey: number | null = null;
  let tradesToday = 0;
  let dailyPnlR = 0;
  let consecutiveLosses = 0;
  let lastClosedOutcome: "WIN" | "LOSS" | "BREAKEVEN" | null = null;
  let lastClosedTimeMs: number | null = null;

  // Support explicit independent per-sleeve concurrency when requested
  const sleeveGroup = (sleeveId: string) =>
    sleeveId === "OPENING_MOMENTUM" ? "OM" : "CORE";

  const ensureDay = (ms: number) => {
    const dk = utcDayKey(ms);
    if (curDayKey === null || dk > curDayKey) {
      curDayKey = dk;
      tradesToday = 0;
      dailyPnlR = 0;
      consecutiveLosses = 0;
    }
  };

  const isGuardBlocked = (ms: number): boolean => {
    ensureDay(ms);
    if (tradesToday >= cfg.maxDailyTrades) return true;
    if (!cfg.respectPsychologyGuards) return false;
    const ny = getNewYorkLocalTime(ms);
    if (ny.weekday === "Fri" && new Date(ms).getUTCHours() >= cfg.fridayCutoffUtcHour) return true;
    if (consecutiveLosses >= cfg.maxConsecutiveLosses) return true;
    if (dailyPnlR <= -Math.abs(cfg.dailyMaxLossR)) return true;
    if (!cfg.allowIndependentSleeveConcurrency && lastClosedTimeMs !== null) {
      const elapsed = ms - lastClosedTimeMs;
      if (lastClosedOutcome === "LOSS" && elapsed >= 0 && elapsed < cfg.postLossCooldownMinutes * 60_000) {
        return true;
      }
      if (lastClosedOutcome === "WIN" && elapsed >= 0 && elapsed < cfg.postWinCooldownMinutes * 60_000) {
        return true;
      }
    }
    return false;
  };

  const trades: ResearchTrade[] = [];
  let skippedOverlap = 0;
  let skippedGuard = 0;
  let skippedGapOrRR = 0;
  let skippedExpired = 0;
  let skippedMinStop = 0;

  const monthSet = new Set<string>(RESEARCH_MONTHS);

  // If allowIndependentSleeveConcurrency is enabled, run each sleeve group with its own
  // position slot & cooldown while sharing the global maxDailyTrades / dailyMaxLossR / consecLoss breaker!
  if (cfg.allowIndependentSleeveConcurrency) {
    type PosType = MutableActivePosState & {
      signal: ResearchSignal;
      slDistUsd: number;
      costRoundTripUsd: number;
      fillNetRR: number;
      hitHalfRBeforeSl: boolean;
    };
    const pendingByGroup = new Map<string, ResearchSignal>();
    const activeByGroup = new Map<string, PosType>();
    const lastExitByGroup = new Map<string, { outcome: "WIN" | "LOSS" | "BREAKEVEN"; timeMs: number }>();

    const isGroupCooldown = (g: string, ms: number): boolean => {
      if (!cfg.respectPsychologyGuards) return false;
      const le = lastExitByGroup.get(g);
      if (!le) return false;
      const elapsed = ms - le.timeMs;
      if (le.outcome === "LOSS" && elapsed >= 0 && elapsed < cfg.postLossCooldownMinutes * 60_000) return true;
      if (le.outcome === "WIN" && elapsed >= 0 && elapsed < cfg.postWinCooldownMinutes * 60_000) return true;
      return false;
    };

    for (let i = 0; i < params.bars1m.length; i++) {
      const bar = params.bars1m[i];
      if (bar.time < params.startMs) continue;
      if (bar.time > params.endMs || bar.time >= SEALED_CUTOFF_MS) break;
      if (isXauMarketClosedUtc(bar.time, bar)) continue;

      while (sigIdx < sortedSignals.length && sortedSignals[sigIdx].decisionTimeMs <= bar.time) {
        const s = sortedSignals[sigIdx++];
        const g = sleeveGroup(s.sleeveId);
        ensureDay(s.decisionTimeMs);
        if (activeByGroup.has(g) || pendingByGroup.has(g)) {
          skippedOverlap += 1;
          continue;
        }
        if (isGuardBlocked(s.decisionTimeMs) || isGroupCooldown(g, s.decisionTimeMs)) {
          skippedGuard += 1;
          continue;
        }
        pendingByGroup.set(g, s);
      }

      for (const [g, s] of [...pendingByGroup.entries()]) {
        if (activeByGroup.has(g) || bar.time < s.eligibleFromMs) continue;
        const forcedFlat = checkForcedFlatExit("XAUUSD", bar.time, strategyOverrides);
        if (bar.time > s.expiresAtMs || forcedFlat !== null) {
          skippedExpired += 1;
          pendingByGroup.delete(g);
          continue;
        }
        if (isGuardBlocked(bar.time) || isGroupCooldown(g, bar.time)) {
          skippedGuard += 1;
          pendingByGroup.delete(g);
          continue;
        }
        const fillCosts = estimateRoundTripCost("XAUUSD", bar.open, costModel, undefined, "MARKET");
        const entryEmbedded = fillCosts.entryEmbeddedCost;
        const remainingCost = fillCosts.remainingExitCost;
        const fillPrice = s.direction === "LONG" ? bar.open + entryEmbedded : bar.open - entryEmbedded;
        const stopLoss = s.stopLoss;
        const rawRisk = s.direction === "LONG" ? fillPrice - stopLoss : stopLoss - fillPrice;
        // Apply $1.50 minStopUsd strictly to OM sleeve for cost survivability
        if (g === "OM" && rawRisk < 1.5) {
          skippedMinStop += 1;
          pendingByGroup.delete(g);
          continue;
        }
        const plannedRisk = rawRisk + remainingCost;
        let takeProfit = s.takeProfit;
        if (g === "OM" && plannedRisk > 0) {
          const grossTpDist = 1.25 * plannedRisk + remainingCost;
          takeProfit = roundToTick(
            s.direction === "LONG" ? fillPrice + grossTpDist : fillPrice - grossTpDist,
            tickSize
          );
        }
        const rawReward = s.direction === "LONG" ? takeProfit - fillPrice : fillPrice - takeProfit;
        const plannedReward = rawReward - remainingCost;
        const fillNetRR = plannedRisk > 0 ? plannedReward / plannedRisk : 0;
        const adverseGap = s.direction === "LONG" ? bar.open - s.intendedEntry : s.intendedEntry - bar.open;
        const maxGap = (s.maxAdverseGapAtr ?? cfg.maxAdverseGapAtr) * Math.max(0.01, s.triggerAtr);
        const minRR = g === "OM" ? 0.05 : cfg.minNetRR;
        const gappedPastStop = s.direction === "LONG" ? fillPrice <= stopLoss : fillPrice >= stopLoss;
        const gappedPastTarget = s.direction === "LONG" ? fillPrice >= takeProfit : fillPrice <= takeProfit;

        if (
          rawRisk <= 0 ||
          plannedRisk <= 0 ||
          gappedPastStop ||
          gappedPastTarget ||
          (g !== "OM" && s.triggerAtr > 0 && adverseGap > maxGap) ||
          fillNetRR < minRR
        ) {
          skippedGapOrRR += 1;
          pendingByGroup.delete(g);
          continue;
        }
        ensureDay(bar.time);
        tradesToday += 1;
        activeByGroup.set(g, {
          signal: s,
          dossier: makeDummyDossier({ ...s, stopLoss, takeProfit }),
          fillTime: bar.time,
          entryPrice: fillPrice,
          stopLoss,
          takeProfit,
          remainingCostPerUnit: remainingCost,
          plannedRiskPerUnit: plannedRisk,
          slDistUsd: rawRisk,
          costRoundTripUsd: entryEmbedded + remainingCost,
          fillNetRR,
          hitHalfRBeforeSl: false,
          mfeR: 0,
          maeR: 0,
          barsHeld: 0,
          lastSeenBarTime: bar.time,
          beProtectStopOffsetR: cfg.runnerBeOffsetR ?? 0.05,
        });
        pendingByGroup.delete(g);
      }

      for (const [g, act] of [...activeByGroup.entries()]) {
        const prevMfe = act.mfeR;
        const stepRes = evaluateActiveBarPhysics({
          instrument: "XAUUSD",
          pos: act,
          bar,
          justFilledLimitOnThisBar: false,
          tickSize,
          breakevenAtR: cfg.breakevenAtR,
          maxHoldMinutes: act.signal.maxHoldMinutes ?? cfg.defaultMaxHoldMinutes,
          strategyOverrides,
        });
        if (!stepRes.closed && act.mfeR >= 0.5 && prevMfe >= 0) {
          act.hitHalfRBeforeSl = true;
        }
        if (stepRes.closed && stepRes.exitPrice !== undefined && stepRes.netR !== undefined) {
          const outcome = stepRes.outcome ?? "LOSS";
          const netR = roundNum(stepRes.netR, 4);
          const fillMonth = utcDayStr(act.fillTime).slice(0, 7);
          if (monthSet.has(fillMonth)) {
            trades.push({
              id: act.signal.id,
              sleeveId: act.signal.sleeveId,
              segmentId: params.segmentId,
              decisionTimeIso: new Date(act.signal.decisionTimeMs).toISOString(),
              fillTimeMs: act.fillTime,
              fillTimeIso: new Date(act.fillTime).toISOString(),
              exitTimeMs: bar.time,
              exitTimeIso: new Date(bar.time).toISOString(),
              month: fillMonth,
              day: utcDayStr(act.fillTime),
              direction: act.signal.direction,
              session: act.signal.session,
              fillPrice: roundNum(act.entryPrice, 4),
              exitPrice: roundNum(stepRes.exitPrice, 4),
              stopLoss: roundNum(act.stopLoss, 4),
              takeProfit: roundNum(act.takeProfit, 4),
              slDistUsd: roundNum(act.slDistUsd, 4),
              plannedRiskUsd: roundNum(act.plannedRiskPerUnit, 4),
              costRoundTripUsd: roundNum(act.costRoundTripUsd, 4),
              costToRiskPct: act.plannedRiskPerUnit > 0 ? roundNum((act.costRoundTripUsd / act.plannedRiskPerUnit) * 100, 2) : 0,
              fillNetRR: roundNum(act.fillNetRR, 3),
              mfeR: roundNum(act.mfeR, 3),
              maeR: roundNum(act.maeR, 3),
              hitHalfRBeforeSl: act.hitHalfRBeforeSl,
              barsHeld: act.barsHeld,
              outcome,
              exitReason: stepRes.exitReason ?? "SL",
              gappedThroughStop: Boolean(stepRes.gappedThroughStop),
              netR,
            });
          }
          const entryDay = utcDayKey(act.fillTime);
          ensureDay(bar.time);
          lastExitByGroup.set(g, { outcome, timeMs: bar.time });
          if (cfg.useEntryDayKeyRisk) {
            if (entryDay === curDayKey) {
              dailyPnlR = roundNum(dailyPnlR + netR, 4);
              if (outcome === "LOSS") consecutiveLosses += 1;
              else if (outcome === "WIN") consecutiveLosses = 0;
            }
          } else {
            dailyPnlR = roundNum(dailyPnlR + netR, 4);
            if (outcome === "LOSS") consecutiveLosses += 1;
            else if (outcome === "WIN") consecutiveLosses = 0;
          }
          activeByGroup.delete(g);
        }
      }
    }

    return {
      trades,
      totalSignals: sortedSignals.length,
      skippedOverlap,
      skippedGuard,
      skippedGapOrRR,
      skippedExpired,
      skippedMinStop,
    };
  }

  for (let i = 0; i < params.bars1m.length; i++) {
    const bar = params.bars1m[i];
    if (bar.time < params.startMs) continue;
    if (bar.time > params.endMs || bar.time >= SEALED_CUTOFF_MS) break;
    if (isXauMarketClosedUtc(bar.time, bar)) continue;

    // 1. Admit any signals whose decisionTimeMs <= bar.time (causally before reading bar OHLC)
    while (sigIdx < sortedSignals.length && sortedSignals[sigIdx].decisionTimeMs <= bar.time) {
      const s = sortedSignals[sigIdx++];
      ensureDay(s.decisionTimeMs);
      if (active || pending) {
        skippedOverlap += 1;
        continue;
      }
      if (isGuardBlocked(s.decisionTimeMs)) {
        skippedGuard += 1;
        continue;
      }
      pending = s;
    }

    // 2. Attempt MARKET_NEXT_OPEN fill for pending order at bar.open
    if (pending && !active && bar.time >= pending.eligibleFromMs) {
      const forcedFlat = checkForcedFlatExit("XAUUSD", bar.time, strategyOverrides);
      if (bar.time > pending.expiresAtMs || forcedFlat !== null) {
        skippedExpired += 1;
        pending = null;
      } else if (isGuardBlocked(bar.time)) {
        skippedGuard += 1;
        pending = null;
      } else {
        const s = pending;
        const fillCosts = estimateRoundTripCost("XAUUSD", bar.open, costModel, undefined, "MARKET");
        const entryEmbedded = fillCosts.entryEmbeddedCost;
        const remainingCost = fillCosts.remainingExitCost;
        const fillPrice =
          s.direction === "LONG" ? bar.open + entryEmbedded : bar.open - entryEmbedded;

        let stopLoss = s.stopLoss;
        const rawRiskOrig = s.direction === "LONG" ? fillPrice - stopLoss : stopLoss - fillPrice;
        if (cfg.minStopUsd !== undefined && rawRiskOrig < cfg.minStopUsd) {
          skippedMinStop += 1;
          pending = null;
          continue;
        }
        if (cfg.stopFloorUsd !== undefined && rawRiskOrig > 0 && rawRiskOrig < cfg.stopFloorUsd) {
          stopLoss =
            s.direction === "LONG"
              ? roundToTick(fillPrice - cfg.stopFloorUsd, tickSize)
              : roundToTick(fillPrice + cfg.stopFloorUsd, tickSize);
        }

        const rawRisk = s.direction === "LONG" ? fillPrice - stopLoss : stopLoss - fillPrice;
        const plannedRisk = rawRisk + remainingCost;

        let takeProfit = s.takeProfit;
        if (cfg.overrideTargetR !== undefined && plannedRisk > 0) {
          // Target distance so net R at TP (after remainingCost) equals overrideTargetR
          const grossTpDist = cfg.overrideTargetR * plannedRisk + remainingCost;
          takeProfit = roundToTick(
            s.direction === "LONG" ? fillPrice + grossTpDist : fillPrice - grossTpDist,
            tickSize
          );
        }

        let tp1Price = s.tp1Price;
        let tp1Fraction = s.tp1Fraction;
        let runnerBeOffsetR = s.runnerBeOffsetR;
        if (cfg.tp1AtR !== undefined && cfg.tp1Fraction !== undefined && plannedRisk > 0) {
          const grossTp1Dist = cfg.tp1AtR * plannedRisk + remainingCost;
          tp1Price = roundToTick(
            s.direction === "LONG" ? fillPrice + grossTp1Dist : fillPrice - grossTp1Dist,
            tickSize
          );
          tp1Fraction = cfg.tp1Fraction;
          runnerBeOffsetR = cfg.runnerBeOffsetR ?? 0.05;
        }

        const rawReward = s.direction === "LONG" ? takeProfit - fillPrice : fillPrice - takeProfit;
        const plannedReward = rawReward - remainingCost;
        const fillNetRR = plannedRisk > 0 ? plannedReward / plannedRisk : 0;

        const adverseGap =
          s.direction === "LONG" ? bar.open - s.intendedEntry : s.intendedEntry - bar.open;
        const maxGap = (s.maxAdverseGapAtr ?? cfg.maxAdverseGapAtr) * Math.max(0.01, s.triggerAtr);
        const minRR = cfg.overrideTargetR !== undefined ? cfg.minNetRR : (s.minNetRR ?? cfg.minNetRR);
        const gappedPastStop = s.direction === "LONG" ? fillPrice <= stopLoss : fillPrice >= stopLoss;
        const gappedPastTarget =
          s.direction === "LONG" ? fillPrice >= takeProfit : fillPrice <= takeProfit;

        if (
          rawRisk <= 0 ||
          plannedRisk <= 0 ||
          gappedPastStop ||
          gappedPastTarget ||
          (s.maxAdverseGapAtr !== undefined && adverseGap > maxGap) ||
          (cfg.maxAdverseGapAtr > 0 && s.maxAdverseGapAtr === undefined && s.triggerAtr > 0 && adverseGap > maxGap) ||
          fillNetRR < minRR
        ) {
          skippedGapOrRR += 1;
          pending = null;
        } else {
          ensureDay(bar.time);
          tradesToday += 1;
          active = {
            signal: s,
            dossier: makeDummyDossier({ ...s, stopLoss, takeProfit, tp1Price, tp1Fraction, runnerBeOffsetR }),
            fillTime: bar.time,
            entryPrice: fillPrice,
            stopLoss,
            takeProfit,
            remainingCostPerUnit: remainingCost,
            plannedRiskPerUnit: plannedRisk,
            slDistUsd: rawRisk,
            costRoundTripUsd: entryEmbedded + remainingCost,
            fillNetRR,
            hitHalfRBeforeSl: false,
            mfeR: 0,
            maeR: 0,
            barsHeld: 0,
            lastSeenBarTime: bar.time,
            tp1Price,
            tp1Fraction,
            runnerBeOffsetR,
            beProtectStopOffsetR: cfg.runnerBeOffsetR ?? 0.05,
          };
          pending = null;
        }
      }
    }

    // 3. Evaluate active position bar-by-bar with canonical SL-first physics
    if (active) {
      const prevMfe = active.mfeR;
      const stepRes = evaluateActiveBarPhysics({
        instrument: "XAUUSD",
        pos: active,
        bar,
        justFilledLimitOnThisBar: false,
        tickSize,
        breakevenAtR: cfg.breakevenAtR,
        maxHoldMinutes: active.signal.maxHoldMinutes ?? cfg.defaultMaxHoldMinutes,
        strategyOverrides,
      });

      if (!stepRes.closed && active.mfeR >= 0.5 && prevMfe >= 0) {
        active.hitHalfRBeforeSl = true;
      }

      if (stepRes.closed && stepRes.exitPrice !== undefined && stepRes.netR !== undefined) {
        // If exit is SL on this bar, check strictly whether previous completed bar had already reached +0.5R
        // (conservative: same-bar SL assumes SL fired first before +0.5R!).
        const outcome = stepRes.outcome ?? "LOSS";
        const netR = roundNum(stepRes.netR, 4);
        const fillMonth = utcDayStr(active.fillTime).slice(0, 7);

        if (monthSet.has(fillMonth)) {
          trades.push({
            id: active.signal.id,
            sleeveId: active.signal.sleeveId,
            segmentId: params.segmentId,
            decisionTimeIso: new Date(active.signal.decisionTimeMs).toISOString(),
            fillTimeMs: active.fillTime,
            fillTimeIso: new Date(active.fillTime).toISOString(),
            exitTimeMs: bar.time,
            exitTimeIso: new Date(bar.time).toISOString(),
            month: fillMonth,
            day: utcDayStr(active.fillTime),
            direction: active.signal.direction,
            session: active.signal.session,
            fillPrice: roundNum(active.entryPrice, 4),
            exitPrice: roundNum(stepRes.exitPrice, 4),
            stopLoss: roundNum(active.stopLoss, 4),
            takeProfit: roundNum(active.takeProfit, 4),
            slDistUsd: roundNum(active.slDistUsd, 4),
            plannedRiskUsd: roundNum(active.plannedRiskPerUnit, 4),
            costRoundTripUsd: roundNum(active.costRoundTripUsd, 4),
            costToRiskPct: active.plannedRiskPerUnit > 0 ? roundNum((active.costRoundTripUsd / active.plannedRiskPerUnit) * 100, 2) : 0,
            fillNetRR: roundNum(active.fillNetRR, 3),
            mfeR: roundNum(active.mfeR, 3),
            maeR: roundNum(active.maeR, 3),
            hitHalfRBeforeSl: active.hitHalfRBeforeSl,
            barsHeld: active.barsHeld,
            outcome,
            exitReason: stepRes.exitReason ?? "SL",
            gappedThroughStop: Boolean(stepRes.gappedThroughStop),
            netR,
          });
        }

        // Update daily risk / tilt state
        const entryDay = utcDayKey(active.fillTime);
        ensureDay(bar.time);
        lastClosedOutcome = outcome;
        lastClosedTimeMs = bar.time;
        if (cfg.useEntryDayKeyRisk) {
          if (entryDay === curDayKey) {
            dailyPnlR = roundNum(dailyPnlR + netR, 4);
            if (outcome === "LOSS") consecutiveLosses += 1;
            else if (outcome === "WIN") consecutiveLosses = 0;
          }
        } else {
          dailyPnlR = roundNum(dailyPnlR + netR, 4);
          if (outcome === "LOSS") consecutiveLosses += 1;
          else if (outcome === "WIN") consecutiveLosses = 0;
        }
        active = null;
      }
    }
  }

  return {
    trades,
    totalSignals: sortedSignals.length,
    skippedOverlap,
    skippedGuard,
    skippedGapOrRR,
    skippedExpired,
    skippedMinStop,
  };
}

/**
 * Simple causal ATR(14) helper over completed bars.
 */
export function computeAtr(bars: readonly Candle[], period = 14): number {
  if (bars.length < 2) return 0;
  const start = Math.max(1, bars.length - period);
  let sum = 0;
  let count = 0;
  for (let i = start; i < bars.length; i++) {
    const cur = bars[i];
    const prev = bars[i - 1];
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
    sum += tr;
    count += 1;
  }
  return count > 0 ? sum / count : 0;
}

/**
 * Strictly causal 1m -> N-minute completed bar builder (UTC-aligned).
 * Only emits a bar once a strictly later bucket begins or its final minute closes.
 */
export function buildCompletedBars(bars1m: readonly Candle[], tfMinutes: number): (Candle & { availableAtMs: number })[] {
  const tfMs = tfMinutes * 60_000;
  const out: (Candle & { availableAtMs: number })[] = [];
  let bucketStart = -1;
  let cur: Candle | null = null;

  for (const b of bars1m) {
    if (isXauMarketClosedUtc(b.time, b)) continue;
    const bs = Math.floor(b.time / tfMs) * tfMs;
    if (cur && bs > bucketStart) {
      const expectedBucketClose = bucketStart + tfMs;
      const lastConstituentClose = cur.time + 60_000;
      // If the final expected 1m bar is missing, the gap is only observable
      // once the first later bar itself closes. Do not timestamp the incomplete
      // aggregate as available at its nominal boundary using future knowledge.
      const availableAtMs =
        lastConstituentClose >= expectedBucketClose ? expectedBucketClose : b.time + 60_000;
      out.push({ ...cur, availableAtMs });
      cur = null;
    }
    if (!cur) {
      bucketStart = bs;
      cur = {
        time: bs,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
        completeness: 1,
      };
    } else {
      if (b.high > cur.high) cur.high = b.high;
      if (b.low < cur.low) cur.low = b.low;
      cur.close = b.close;
      cur.volume += b.volume;
    }
  }
  if (cur && bars1m.length > 0) {
    const lastBarCloseMs = bars1m[bars1m.length - 1].time + 60_000;
    if (lastBarCloseMs >= bucketStart + tfMs) {
      out.push({ ...cur, availableAtMs: Math.max(bucketStart + tfMs, lastBarCloseMs) });
    }
  }
  return out;
}

/**
 * Builds prior-day levels from the most recent fully observed UTC day. A signal
 * generator may run on a prefix ending mid-session, so the current day must be
 * allowed as a target key even though it has not yet accumulated a full day of
 * candles. The level itself always comes from a prior day with >=600 real bars.
 */
function buildCausalPriorDayRanges(
  bars1m: readonly Candle[]
): Map<string, { pdh: number; pdl: number }> {
  const dayStats = new Map<string, { high: number; low: number; count: number }>();
  for (const b of bars1m) {
    if (b.time >= SEALED_CUTOFF_MS || isXauMarketClosedUtc(b.time, b)) continue;
    const day = utcDayStr(b.time);
    const cur = dayStats.get(day);
    if (!cur) dayStats.set(day, { high: b.high, low: b.low, count: 1 });
    else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.count += 1;
    }
  }

  const observedDays = [...dayStats.keys()].sort();
  const completedDays = observedDays.filter((day) => (dayStats.get(day)?.count ?? 0) >= 600);
  const priorRange = new Map<string, { pdh: number; pdl: number }>();
  let completedIdx = 0;
  for (const targetDay of observedDays) {
    while (completedIdx < completedDays.length && completedDays[completedIdx] < targetDay) {
      completedIdx += 1;
    }
    const priorDay = completedDays[completedIdx - 1];
    if (!priorDay) continue;
    const stats = dayStats.get(priorDay)!;
    priorRange.set(targetDay, { pdh: stats.high, pdl: stats.low });
  }
  return priorRange;
}

/**
 * Automated zero-lookahead causality truncation test.
 * Picks up to `sampleCount` emitted signals, truncates all 1m candles whose close > decisionTimeMs
 * (i.e. keeps only `bar.time + 60_000 <= decisionTimeMs`), re-runs the generator, and verifies
 * that the signal at `decisionTimeMs` is bitwise identical.
 */
export function verifyCausalityTruncation(params: {
  label: string;
  bars1m: readonly Candle[];
  segmentId: string;
  startMs: number;
  endMs: number;
  eligibleDays: readonly string[];
  generateSignals: (
    bars1m: readonly Candle[],
    segmentId: string,
    startMs: number,
    endMs: number,
    eligibleDays: readonly string[]
  ) => ResearchSignal[];
  sampleCount?: number;
}): { passed: boolean; tested: number; failures: string[] } {
  const full = params.generateSignals(
    params.bars1m,
    params.segmentId,
    params.startMs,
    params.endMs,
    params.eligibleDays
  );
  if (full.length === 0) {
    return { passed: true, tested: 0, failures: [] };
  }
  const sampleCount = Math.min(params.sampleCount ?? 10, full.length);
  const stableHash = (value: string): number => {
    let hash = 0x811c9dc5;
    for (let i = 0; i < value.length; i += 1) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
  };
  const picked = [...full]
    .sort((a, b) => stableHash(a.id) - stableHash(b.id) || a.id.localeCompare(b.id))
    .slice(0, sampleCount);
  const failures: string[] = [];
  for (const sig of picked) {
    // Keep strictly bars whose close <= decisionTimeMs (i.e. bar.time < decisionTimeMs)
    const trunc = params.bars1m.filter((b) => b.time + 60_000 <= sig.decisionTimeMs);
    const reRun = params.generateSignals(
      trunc,
      params.segmentId,
      params.startMs,
      Math.min(params.endMs, sig.decisionTimeMs),
      params.eligibleDays
    );
    const match = reRun.find((x) => x.id === sig.id);
    if (!match) {
      failures.push(`${params.label}: missing signal ${sig.id} at ${new Date(sig.decisionTimeMs).toISOString()}`);
      continue;
    }
    const a = JSON.stringify(sig);
    const b = JSON.stringify(match);
    if (a !== b) {
      failures.push(`${params.label}: mismatch for ${sig.id}\n  full=${a}\n  trunc=${b}`);
    }
  }
  return { passed: failures.length === 0, tested: picked.length, failures };
}

/**
 * Compute aggregate metrics across a list of trades and eligible UTC days.
 */
export interface MetricsSummary {
  fills: number;
  fillsPerDay: number;
  wins: number;
  losses: number;
  flats: number;
  wrPct: number;
  pf: number;
  totalR: number;
  avgR: number;
  maxDdR: number;
  maxDdPct: number;
  maxConsecLoss: number;
  positiveMonths: number;
  lossesBeforeHalfR: number;
  lossesBeforeHalfRPct: number;
  avgCostToRiskPct: number;
  medianSlUsd: number;
}

export function computeMetrics(
  trades: readonly ResearchTrade[],
  eligibleDays: readonly string[],
  riskPctPerTrade = 0.25
): MetricsSummary {
  const ordered = [...trades].sort((a, b) => a.fillTimeMs - b.fillTimeMs || a.id.localeCompare(b.id));
  const wins = ordered.filter((t) => t.netR > 0).length;
  const losses = ordered.filter((t) => t.netR < 0).length;
  const flats = ordered.length - wins - losses;
  const gain = ordered.reduce((s, t) => s + Math.max(0, t.netR), 0);
  const loss = ordered.reduce((s, t) => s + Math.max(0, -t.netR), 0);

  let cumR = 0;
  let peakR = 0;
  let maxDdR = 0;
  let eq = 100;
  let peakEq = 100;
  let maxDdPct = 0;
  let streak = 0;
  let maxStreak = 0;

  for (const t of ordered) {
    cumR += t.netR;
    if (cumR > peakR) peakR = cumR;
    maxDdR = Math.max(maxDdR, peakR - cumR);
    eq *= 1 + t.netR * (riskPctPerTrade / 100);
    if (eq > peakEq) peakEq = eq;
    maxDdPct = Math.max(maxDdPct, ((peakEq - eq) / peakEq) * 100);
    streak = t.netR < 0 ? streak + 1 : 0;
    maxStreak = Math.max(maxStreak, streak);
  }

  const lossTrades = ordered.filter((t) => t.outcome === "LOSS");
  const lossesBeforeHalfR = lossTrades.filter((t) => !t.hitHalfRBeforeSl).length;
  const monthsPresent = new Set(eligibleDays.map((d) => d.slice(0, 7)));
  const positiveMonths = [...monthsPresent].filter(
    (m) => ordered.filter((t) => t.month === m).reduce((s, t) => s + t.netR, 0) > 0
  ).length;

  const sls = ordered.map((t) => t.slDistUsd).sort((a, b) => a - b);
  const medSl = sls.length ? sls[Math.floor(sls.length / 2)] : 0;
  const avgC2R = ordered.length
    ? ordered.reduce((s, t) => s + t.costToRiskPct, 0) / ordered.length
    : 0;

  return {
    fills: ordered.length,
    fillsPerDay: eligibleDays.length ? roundNum(ordered.length / eligibleDays.length, 2) : 0,
    wins,
    losses,
    flats,
    wrPct: ordered.length ? roundNum((wins / ordered.length) * 100, 2) : 0,
    pf: loss > 0 ? roundNum(gain / loss, 2) : wins > 0 ? 99.99 : 0,
    totalR: roundNum(cumR, 2),
    avgR: ordered.length ? roundNum(cumR / ordered.length, 4) : 0,
    maxDdR: roundNum(maxDdR, 2),
    maxDdPct: roundNum(maxDdPct, 2),
    maxConsecLoss: maxStreak,
    positiveMonths,
    lossesBeforeHalfR,
    lossesBeforeHalfRPct: lossTrades.length
      ? roundNum((lossesBeforeHalfR / lossTrades.length) * 100, 2)
      : 0,
    avgCostToRiskPct: roundNum(avgC2R, 2),
    medianSlUsd: roundNum(medSl, 2),
  };
}

// Failed EXP-001..EXP-015 generators were reverted after the ledger gates.
