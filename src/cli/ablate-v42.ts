/**
 * V4.2_PRO_DESK Multi-Month Causal Ablation & Acceptance-Gate Verifier.
 *
 * Fetches & caches real Finage 1m XAUUSD data for all 2026 target months
 * (2026-01, 2026-02, 2026-03, 2026-09, 2026-10, 2026-11, 2026-12) with 24-day
 * preceding warmup into SQLite, then runs the 8 sequential ablation clusters:
 *   C1. Baseline V4_MULTI_PLAYBOOK_5M (FINAGE_STRESS)
 *   C2. + Hard Intraday Safety (ROLLOVER_FLAT 20:30Z, WEEKEND_FLAT Fri 19:30Z, data-gap shield)
 *       & optional maxStopPctOfPrice: 0.007
 *   C3. + 3 Surgical Setup-Quality Gates (trendLongMaxDrPos, trendMinBodyRatio, blockWrongSideRangeFade)
 *   C4. + Top-Down 4H Macro Tide (OFF / ASYMMETRIC_BEAR_ONLY / SYMMETRIC +/- blockTrendAgainst4HTide)
 *   C5. + Pay-Yourself-First Exits (FIXED_1_25, BE_PROTECT_0_95R, BE_PROTECT_0_90R, SPLIT_50_1_0R_2_25R, SPLIT_60_0_90R_2_0R)
 *   C6. + Adaptive Burst Filter (v42BurstMode + Precision Audit)
 *   C7. + Conviction Triage & Real-World Tiered Sizing + DD Brake
 *   C8. Cost sensitivity on best candidate (FINAGE_STRESS, MODERATE_LIVE, RAW_ECN)
 *
 * Strictly zero synthetic data fallbacks. Keeps V4_MULTI_PLAYBOOK_5M untouched.
 *
 * Usage:
 *   npm run ablate:v42
 *   npm run ablate:v42 -- --skip-fetch
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { BurstVisibilityFilter } from "../core/burst-filter";
import { StrategyEngine } from "../core/engine";
import { getLatestAtr } from "../core/indicators";
import {
  CausalPortfolioRiskManager,
  classifyTradeRiskTier,
  isDossierAdmittedByPolicy,
} from "../core/portfolio-risk";
import { isXauMarketClosedUtc } from "../core/regime-gate";
import { resolveEffectiveMinNetRR } from "../core/scalp-v2";
import {
  checkForcedFlatExit,
  computeMaxDrawdownR,
  evaluateActiveBarPhysics,
  resolveV4ExitConfig,
  simulateSingleSignalOutcome,
  type MutableActivePosState,
} from "../core/sim-helpers";
import { estimateRoundTripCost } from "../core/sweep-trigger";
import {
  MODE_PROFILES,
  resolveCostModelForPreset,
  TF_MS,
  type AutoApprovePolicy,
  type Candle,
  type CostPreset,
  type ExitReason,
  type HtfTideMode,
  type Instrument,
  type PortfolioRiskSizingMode,
  type RiskTier,
  type SetupGrade,
  type StrategyExperimentConfig,
  type TradeDossier,
  type V4ExitModel,
  type VisibilityReason,
} from "../core/types";
import { WARMUP_DAYS_BY_MODE } from "../core/validation-splits";
import { fetchMergedFinageRange, mergeCanonical1mBars } from "../data/finage-rest";
import { getDeskStore } from "../db/store";
import { loadLocalEnv } from "../lib/env";

const INSTRUMENT: Instrument = "XAUUSD";
const MODE = "SCALP" as const;
const WARMUP_DAYS = WARMUP_DAYS_BY_MODE.SCALP; // 24 calendar days
const TARGET_MONTHS = [
  { id: "2026-01", startIso: "2026-01-01", endIso: "2026-01-31" },
  { id: "2026-02", startIso: "2026-02-01", endIso: "2026-02-28" },
  { id: "2026-03", startIso: "2026-03-01", endIso: "2026-03-31" },
  { id: "2026-09", startIso: "2026-09-01", endIso: "2026-09-30" },
  { id: "2026-10", startIso: "2026-10-01", endIso: "2026-10-31" },
  { id: "2026-11", startIso: "2026-11-01", endIso: "2026-11-30" },
  { id: "2026-12", startIso: "2026-12-01", endIso: "2026-12-26" },
] as const;

const FETCH_BLOCKS = [
  { label: "2025-12-08..2026-03-31", warmupStartIso: "2025-12-08", endIso: "2026-03-31" },
  { label: "2026-08-08..2026-12-26", warmupStartIso: "2026-08-08", endIso: "2026-12-26" },
] as const;

interface SimTrade {
  monthId: string;
  dossierId: string;
  direction: "LONG" | "SHORT";
  signalTime: number;
  fillTime: number;
  exitTime: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  exitReason?: ExitReason;
  netR: number;
  mfeR: number;
  maeR: number;
  holdMinutes: number;
  crossedOvernight: boolean;
  setupGrade?: SetupGrade;
  riskTier: RiskTier;
  effectiveRiskPct: number;
  drawdownBrakeActive: boolean;
  playbookId?: string;
  magnetSwept: string;
  atrRatio: number;
  htfTideDirection?: string;
}

interface BurstAuditSummary {
  totalSignals: number;
  visibleSignals: number;
  hiddenSignals: number;
  hiddenByReason: Partial<Record<VisibilityReason, number>>;
  hiddenClosed: number;
  hiddenWins: number;
  hiddenLosses: number;
  hiddenBreakevens: number;
  hiddenTotalNetR: number;
  hiddenExpR: number;
}

interface MonthEval {
  monthId: string;
  trades: SimTrade[];
  netR: number;
  wins: number;
  losses: number;
  breakevens: number;
  fullWins: number;
  positiveOutcomes: number;
  profitFactor: number;
  maxDdR: number;
  overnightCount: number;
  dossiersGenerated: number;
  blockedByHtfTide: number;
  blockedDataGap: number;
  rejectedQualityGate: number;
  blockedByPolicy: number;
  burstAudit: BurstAuditSummary;
}

interface ConfigEvalResult {
  label: string;
  overrides: StrategyExperimentConfig;
  enforcePolicy: boolean;
  months: MonthEval[];
  combinedTrades: SimTrade[];
  totalNetR: number;
  wins: number;
  losses: number;
  breakevens: number;
  fullWinPct: number;
  positivePct: number;
  profitFactor: number;
  maxDdR: number;
  maxDdPct: number;
  finalEquityUsd: number;
  netReturnPct: number;
  brakeActivations: number;
  positiveMonths: number;
  monthCount: number;
  febNetR: number;
  marNetR: number;
  overnightHolds: number;
  blockedHtfTide: number;
  blockedDataGap: number;
  rejectedQualityGate: number;
  blockedByPolicy: number;
  burstAudit: BurstAuditSummary;
}

function didHoldCrossOvernightOrWeekend(fillMs: number, exitMs: number): boolean {
  // Check if position crossed a daily UTC 21:00 rollover boundary or stayed past Fri 20:00Z
  const fillDate = new Date(fillMs);
  const exitDate = new Date(exitMs);
  const fillDayUtc = Date.UTC(
    fillDate.getUTCFullYear(),
    fillDate.getUTCMonth(),
    fillDate.getUTCDate()
  );
  const exitDayUtc = Date.UTC(
    exitDate.getUTCFullYear(),
    exitDate.getUTCMonth(),
    exitDate.getUTCDate()
  );
  if (exitDayUtc > fillDayUtc) {
    // Any position entering before 21:00Z that exits on a later UTC date crossed rollover
    const fillMins = fillDate.getUTCHours() * 60 + fillDate.getUTCMinutes();
    if (fillMins < 21 * 60) return true;
  }
  const fillRolloverBucket = Math.floor((fillMs - 21 * 3_600_000) / 86_400_000);
  const exitRolloverBucket = Math.floor((exitMs - 21 * 3_600_000) / 86_400_000);
  if (exitRolloverBucket > fillRolloverBucket) return true;
  // Weekend check: Friday >= 20:00Z
  if (exitDate.getUTCDay() === 5 && exitDate.getUTCHours() >= 20) return true;
  if (exitDate.getUTCDay() === 6 || exitDate.getUTCDay() === 0) {
    // Normal Sunday open is 22:00Z; entering before Sunday 22:00Z shouldn't happen
    if (fillDate.getUTCDay() !== 0 || fillDate.getUTCHours() < 22) return true;
  }
  return false;
}

function computeStatsFromTrades(trades: readonly SimTrade[]) {
  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let fullWins = 0;
  let positiveOutcomes = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  let overnightCount = 0;
  for (const t of trades) {
    if (t.crossedOvernight) overnightCount += 1;
    if (t.netR > 0) positiveOutcomes += 1;
    if (t.exitReason === "TP" || t.exitReason === "TP1_TP2") fullWins += 1;
    if (t.outcome === "WIN") {
      wins += 1;
      grossWinR += t.netR;
    } else if (t.outcome === "LOSS") {
      losses += 1;
      grossLossR += Math.abs(t.netR);
    } else {
      breakevens += 1;
      if (t.netR >= 0) grossWinR += t.netR;
      else grossLossR += Math.abs(t.netR);
    }
  }
  const n = trades.length;
  const totalNetR = grossWinR - grossLossR;
  return {
    wins,
    losses,
    breakevens,
    fullWins,
    positiveOutcomes,
    fullWinPct: n > 0 ? Number(((fullWins / n) * 100).toFixed(1)) : 0,
    positivePct: n > 0 ? Number(((positiveOutcomes / n) * 100).toFixed(1)) : 0,
    totalNetR: Number(totalNetR.toFixed(2)),
    profitFactor:
      grossLossR > 0 ? Number((grossWinR / grossLossR).toFixed(2)) : grossWinR > 0 ? 99 : 0,
    maxDdR: computeMaxDrawdownR(trades.map((t) => t.netR)),
    overnightCount,
  };
}

function simulateMonth(params: {
  monthId: string;
  startMs: number;
  endMs: number;
  candles1m: readonly Candle[];
  overrides: StrategyExperimentConfig;
  enforcePolicy: boolean;
}): MonthEval {
  const { monthId, startMs, endMs, candles1m, overrides, enforcePolicy } = params;
  const warmupStartMs = startMs - WARMUP_DAYS * 86_400_000;
  const profile = MODE_PROFILES[MODE];
  const costPreset: CostPreset = overrides.costPreset ?? "FINAGE_STRESS";
  const scaledCosts = resolveCostModelForPreset(INSTRUMENT, costPreset);
  const effectiveMinNetRR = resolveEffectiveMinNetRR(MODE, overrides);
  const resolvedExit = resolveV4ExitConfig(overrides);
  const breakevenAtR = resolvedExit.breakevenAtR;
  const beProtectStopOffsetR = resolvedExit.beProtectStopOffsetR;
  const maxHoldMinutes = overrides.maxHoldMinutes;
  const policy: AutoApprovePolicy = overrides.autoApprovePolicy ?? "AUTO_A_PLUS_A";

  let dossiersGenerated = 0;
  let blockedByHtfTide = 0;
  let blockedDataGap = 0;
  let rejectedQualityGate = 0;
  let blockedByPolicy = 0;

  const engine = new StrategyEngine({
    instrument: INSTRUMENT,
    mode: MODE,
    costModel: scaledCosts,
    regimeConfig: { newsEvents: [] },
    strategyOverrides: overrides,
    onCandidateResolved: (rec) => {
      if (rec.resolvedAt < startMs || rec.resolvedAt > endMs) return;
      if (rec.status === "BLOCKED_BY_HTF_TIDE") blockedByHtfTide += 1;
      else if (rec.status === "BLOCKED_DATA_GAP") blockedDataGap += 1;
      else if (rec.status === "REJECTED_SETUP_QUALITY_GATE") rejectedQualityGate += 1;
    },
  });

  const burstFilter = new BurstVisibilityFilter(overrides);
  const hiddenAuditCandidates: {
    dossier: TradeDossier;
    reason: VisibilityReason;
    triggerAtr: number;
  }[] = [];
  let visibleSignals = 0;

  interface ActivePos extends MutableActivePosState {
    triggerAtr: number;
    riskTier: RiskTier;
  }
  interface PendingOrder {
    dossier: TradeDossier;
    expiresAt: number;
    maxAdverseGap: number;
    triggerAtr: number;
  }

  let activePos: ActivePos | null = null;
  let pendingOrder: PendingOrder | null = null;
  const trades: SimTrade[] = [];

  for (let i = 0; i < candles1m.length; i++) {
    const bar = candles1m[i];
    if (bar.time < warmupStartMs) continue;
    if (bar.time > endMs) break;
    if (isXauMarketClosedUtc(bar.time, bar)) continue;

    if (bar.time < startMs) {
      engine.onClosed1mCandle(bar);
      continue;
    }

    let justFilledLimitOnThisBar = false;

    // 1. Pending fills
    if (pendingOrder && !activePos) {
      const forcedFlatPending = checkForcedFlatExit(INSTRUMENT, bar.time, overrides);
      if (bar.time > pendingOrder.expiresAt || forcedFlatPending !== null) {
        pendingOrder = null;
      } else {
        const d = pendingOrder.dossier;
        const isLimit = (d.entryType ?? "MARKET") === "LIMIT";
        if (isLimit) {
          const touched =
            d.direction === "LONG" ? bar.low <= d.intendedEntry : bar.high >= d.intendedEntry;
          const gappedPastSl =
            d.direction === "LONG" ? bar.open <= d.stopLoss : bar.open >= d.stopLoss;
          const missedRunaway =
            d.direction === "LONG"
              ? bar.open >= d.takeProfit || (!touched && bar.high >= d.takeProfit)
              : bar.open <= d.takeProfit || (!touched && bar.low <= d.takeProfit);
          if (gappedPastSl || missedRunaway) {
            pendingOrder = null;
          } else if (touched) {
            const fc = estimateRoundTripCost(
              INSTRUMENT,
              d.intendedEntry,
              scaledCosts,
              undefined,
              "LIMIT"
            );
            const fillPrice =
              d.direction === "LONG"
                ? d.intendedEntry + fc.entryEmbeddedCost
                : d.intendedEntry - fc.entryEmbeddedCost;
            const rawRisk =
              d.direction === "LONG" ? fillPrice - d.stopLoss : d.stopLoss - fillPrice;
            const rawReward =
              d.direction === "LONG" ? d.takeProfit - fillPrice : fillPrice - d.takeProfit;
            const plannedRisk = rawRisk + fc.remainingExitCost;
            const plannedReward = rawReward - fc.remainingExitCost;
            const actualNetRR = plannedRisk > 0 ? plannedReward / plannedRisk : 0;
            if (plannedRisk <= 0 || actualNetRR < effectiveMinNetRR) {
              pendingOrder = null;
            } else {
              justFilledLimitOnThisBar = true;
              activePos = {
                dossier: d,
                fillTime: bar.time,
                entryPrice: fillPrice,
                stopLoss: d.stopLoss,
                takeProfit: d.takeProfit,
                remainingCostPerUnit: fc.remainingExitCost,
                plannedRiskPerUnit: plannedRisk,
                mfeR: 0,
                maeR: 0,
                barsHeld: 0,
                lastSeenBarTime: bar.time,
                tp1Price: d.tp1Price,
                tp1Fraction: d.tp1Fraction,
                runnerBeOffsetR: d.runnerBeOffsetR,
                beProtectStopOffsetR,
                triggerAtr: pendingOrder.triggerAtr,
                riskTier: classifyTradeRiskTier(d),
              };
              engine.notifyTradeOpened(bar.time);
              pendingOrder = null;
            }
          }
        } else {
          const fc = estimateRoundTripCost(
            INSTRUMENT,
            bar.open,
            scaledCosts,
            undefined,
            "MARKET"
          );
          const fillPrice =
            d.direction === "LONG"
              ? bar.open + fc.entryEmbeddedCost
              : bar.open - fc.entryEmbeddedCost;
          const adverseGap =
            d.direction === "LONG"
              ? bar.open - d.intendedEntry
              : d.intendedEntry - bar.open;
          const gappedPastSl =
            d.direction === "LONG" ? fillPrice <= d.stopLoss : fillPrice >= d.stopLoss;
          const gappedPastTp =
            d.direction === "LONG" ? fillPrice >= d.takeProfit : fillPrice <= d.takeProfit;
          const rawRisk =
            d.direction === "LONG" ? fillPrice - d.stopLoss : d.stopLoss - fillPrice;
          const rawReward =
            d.direction === "LONG" ? d.takeProfit - fillPrice : fillPrice - d.takeProfit;
          const plannedRisk = rawRisk + fc.remainingExitCost;
          const plannedReward = rawReward - fc.remainingExitCost;
          const actualNetRR = plannedRisk > 0 ? plannedReward / plannedRisk : 0;
          if (
            gappedPastSl ||
            gappedPastTp ||
            adverseGap > pendingOrder.maxAdverseGap ||
            plannedRisk <= 0 ||
            actualNetRR < effectiveMinNetRR
          ) {
            pendingOrder = null;
          } else {
            activePos = {
              dossier: d,
              fillTime: bar.time,
              entryPrice: fillPrice,
              stopLoss: d.stopLoss,
              takeProfit: d.takeProfit,
              remainingCostPerUnit: fc.remainingExitCost,
              plannedRiskPerUnit: plannedRisk,
              mfeR: 0,
              maeR: 0,
              barsHeld: 0,
              lastSeenBarTime: bar.time,
              tp1Price: d.tp1Price,
              tp1Fraction: d.tp1Fraction,
              runnerBeOffsetR: d.runnerBeOffsetR,
              beProtectStopOffsetR,
              triggerAtr: pendingOrder.triggerAtr,
              riskTier: classifyTradeRiskTier(d),
            };
            engine.notifyTradeOpened(bar.time);
            pendingOrder = null;
          }
        }
      }
    }

    // 2. Active position intrabar physics
    if (activePos) {
      const stepRes = evaluateActiveBarPhysics({
        instrument: INSTRUMENT,
        pos: activePos,
        bar,
        justFilledLimitOnThisBar,
        tickSize: scaledCosts.tickSize,
        breakevenAtR,
        maxHoldMinutes,
        strategyOverrides: overrides,
      });
      if (stepRes.closed && stepRes.exitPrice !== undefined && stepRes.netR !== undefined) {
        const d = activePos.dossier;
        const outcome = stepRes.outcome ?? "LOSS";
        trades.push({
          monthId,
          dossierId: d.id,
          direction: d.direction,
          signalTime: d.triggerCandleTime,
          fillTime: activePos.fillTime,
          exitTime: bar.time,
          outcome,
          exitReason: stepRes.exitReason,
          netR: Number(stepRes.netR.toFixed(3)),
          mfeR: Number(activePos.mfeR.toFixed(2)),
          maeR: Number(activePos.maeR.toFixed(2)),
          holdMinutes: Math.max(1, Math.round((bar.time - activePos.fillTime) / 60_000)),
          crossedOvernight: didHoldCrossOvernightOrWeekend(activePos.fillTime, bar.time),
          setupGrade: d.setupGrade,
          riskTier: activePos.riskTier,
          effectiveRiskPct: d.riskPct,
          drawdownBrakeActive: false,
          playbookId: d.playbookId,
          magnetSwept: d.magnetSwept,
          atrRatio: d.atrRatio,
          htfTideDirection: d.htfTideDirection,
        });
        engine.notifyTradeClosed(bar.time, outcome, stepRes.netR, {
          magnetPrice: d.magnetPrice,
          direction: d.direction,
          atr: activePos.triggerAtr,
        });
        burstFilter.recordClosedOutcome({
          exitTimeMs: bar.time,
          outcome,
          direction: d.direction,
          magnetKind: d.magnetSwept,
          magnetPrice: d.magnetPrice,
          entryPrice: d.intendedEntry,
          atr: activePos.triggerAtr,
        });
        activePos = null;
      }
    }

    // 3. Engine signal emission
    const dossier = engine.onClosed1mCandle(bar);
    if (dossier && dossier.triggerCandleTime >= startMs && dossier.triggerCandleTime <= endMs) {
      dossiersGenerated += 1;
      if (enforcePolicy && !isDossierAdmittedByPolicy(dossier, policy)) {
        blockedByPolicy += 1;
        continue;
      }
      const triggerAtr = getLatestAtr(engine.getCandles(dossier.triggerTimeframe), 14) ?? 1;
      if (!activePos && !pendingOrder) {
        const burstDec = burstFilter.evaluate(dossier, triggerAtr);
        if (burstDec.alertSuppressed) {
          hiddenAuditCandidates.push({
            dossier,
            reason: burstDec.visibilityReason,
            triggerAtr,
          });
        } else {
          visibleSignals += 1;
          const isLimit = (dossier.entryType ?? "MARKET") === "LIMIT";
          const expiryMinutes = isLimit
            ? dossier.limitExpiryMinutes ?? profile.entryExpiryMinutes
            : profile.entryExpiryMinutes;
          pendingOrder = {
            dossier,
            expiresAt: bar.time + expiryMinutes * 60_000,
            maxAdverseGap: 0.35 * triggerAtr,
            triggerAtr,
          };
        }
      }
    }
  }

  // Burst Filter Precision Audit (standalone counterfactuals)
  const hiddenByReason: Partial<Record<VisibilityReason, number>> = {};
  let hiddenWins = 0;
  let hiddenLosses = 0;
  let hiddenBreakevens = 0;
  let hiddenTotalNetR = 0;
  for (const hc of hiddenAuditCandidates) {
    hiddenByReason[hc.reason] = (hiddenByReason[hc.reason] ?? 0) + 1;
    const sim = simulateSingleSignalOutcome({
      dossier: hc.dossier,
      candles1m,
      analysisEndMs: endMs,
      costs: scaledCosts,
      triggerAtr: hc.triggerAtr,
      minNetRR: effectiveMinNetRR,
      breakevenAtR,
      maxHoldMinutes,
      strategyOverrides: overrides,
    });
    if (sim.simStatus === "WIN" && sim.netR !== null) {
      hiddenWins += 1;
      hiddenTotalNetR += sim.netR;
    } else if (sim.simStatus === "LOSS" && sim.netR !== null) {
      hiddenLosses += 1;
      hiddenTotalNetR += sim.netR;
    } else if (sim.simStatus === "BREAKEVEN") {
      hiddenBreakevens += 1;
      hiddenTotalNetR += sim.netR ?? 0;
    }
  }
  const hiddenClosed = hiddenWins + hiddenLosses + hiddenBreakevens;
  const stats = computeStatsFromTrades(trades);

  return {
    monthId,
    trades,
    netR: stats.totalNetR,
    wins: stats.wins,
    losses: stats.losses,
    breakevens: stats.breakevens,
    fullWins: stats.fullWins,
    positiveOutcomes: stats.positiveOutcomes,
    profitFactor: stats.profitFactor,
    maxDdR: stats.maxDdR,
    overnightCount: stats.overnightCount,
    dossiersGenerated,
    blockedByHtfTide,
    blockedDataGap,
    rejectedQualityGate,
    blockedByPolicy,
    burstAudit: {
      totalSignals: visibleSignals + hiddenAuditCandidates.length,
      visibleSignals,
      hiddenSignals: hiddenAuditCandidates.length,
      hiddenByReason,
      hiddenClosed,
      hiddenWins,
      hiddenLosses,
      hiddenBreakevens,
      hiddenTotalNetR: Number(hiddenTotalNetR.toFixed(2)),
      hiddenExpR: hiddenClosed > 0 ? Number((hiddenTotalNetR / hiddenClosed).toFixed(3)) : 0,
    },
  };
}

function evaluateConfig(params: {
  label: string;
  overrides: StrategyExperimentConfig;
  enforcePolicy?: boolean;
  monthData: { monthId: string; startMs: number; endMs: number; candles1m: readonly Candle[] }[];
}): ConfigEvalResult {
  const enforcePolicy = params.enforcePolicy ?? false;
  const months: MonthEval[] = [];
  const seen = new Set<string>();
  const combinedTrades: SimTrade[] = [];

  let blockedHtfTide = 0;
  let blockedDataGap = 0;
  let rejectedQualityGate = 0;
  let blockedByPolicy = 0;

  const burstTotals: BurstAuditSummary = {
    totalSignals: 0,
    visibleSignals: 0,
    hiddenSignals: 0,
    hiddenByReason: {},
    hiddenClosed: 0,
    hiddenWins: 0,
    hiddenLosses: 0,
    hiddenBreakevens: 0,
    hiddenTotalNetR: 0,
    hiddenExpR: 0,
  };

  for (const md of params.monthData) {
    const me = simulateMonth({
      monthId: md.monthId,
      startMs: md.startMs,
      endMs: md.endMs,
      candles1m: md.candles1m,
      overrides: params.overrides,
      enforcePolicy,
    });
    months.push(me);
    blockedHtfTide += me.blockedByHtfTide;
    blockedDataGap += me.blockedDataGap;
    rejectedQualityGate += me.rejectedQualityGate;
    blockedByPolicy += me.blockedByPolicy;

    burstTotals.totalSignals += me.burstAudit.totalSignals;
    burstTotals.visibleSignals += me.burstAudit.visibleSignals;
    burstTotals.hiddenSignals += me.burstAudit.hiddenSignals;
    burstTotals.hiddenClosed += me.burstAudit.hiddenClosed;
    burstTotals.hiddenWins += me.burstAudit.hiddenWins;
    burstTotals.hiddenLosses += me.burstAudit.hiddenLosses;
    burstTotals.hiddenBreakevens += me.burstAudit.hiddenBreakevens;
    burstTotals.hiddenTotalNetR += me.burstAudit.hiddenTotalNetR;
    for (const [k, v] of Object.entries(me.burstAudit.hiddenByReason)) {
      const key = k as VisibilityReason;
      burstTotals.hiddenByReason[key] = (burstTotals.hiddenByReason[key] ?? 0) + (v ?? 0);
    }

    for (const t of me.trades) {
      if (!seen.has(t.dossierId)) {
        seen.add(t.dossierId);
        combinedTrades.push(t);
      }
    }
  }
  burstTotals.hiddenTotalNetR = Number(burstTotals.hiddenTotalNetR.toFixed(2));
  burstTotals.hiddenExpR =
    burstTotals.hiddenClosed > 0
      ? Number((burstTotals.hiddenTotalNetR / burstTotals.hiddenClosed).toFixed(3))
      : 0;

  combinedTrades.sort((a, b) => a.exitTime - b.exitTime);

  // Continuous causal portfolio sizing & Drawdown Brake across deduplicated 2026 stream
  const sizingMode: PortfolioRiskSizingMode =
    params.overrides.portfolioRiskSizingMode ?? "FLAT_0_25";
  const riskMgr = new CausalPortfolioRiskManager({
    initialEquityUsd: 10_000,
    sizingMode,
    enableDrawdownBrake: params.overrides.enableDrawdownBrake,
  });
  for (const t of combinedTrades) {
    const { riskUsd, riskPct, brakeActive } = riskMgr.getRiskUsd(t.riskTier);
    t.effectiveRiskPct = riskPct;
    t.drawdownBrakeActive = brakeActive;
    riskMgr.recordClosedTrade({ riskUsd, netR: t.netR });
  }
  const snap = riskMgr.getSnapshot();
  const stats = computeStatsFromTrades(combinedTrades);
  const positiveMonths = months.filter((m) => m.netR > 0).length;
  const febNetR = months.find((m) => m.monthId === "2026-02")?.netR ?? 0;
  const marNetR = months.find((m) => m.monthId === "2026-03")?.netR ?? 0;

  return {
    label: params.label,
    overrides: params.overrides,
    enforcePolicy,
    months,
    combinedTrades,
    totalNetR: stats.totalNetR,
    wins: stats.wins,
    losses: stats.losses,
    breakevens: stats.breakevens,
    fullWinPct: stats.fullWinPct,
    positivePct: stats.positivePct,
    profitFactor: stats.profitFactor,
    maxDdR: stats.maxDdR,
    maxDdPct: snap.maxDrawdownPct,
    finalEquityUsd: snap.equityUsd,
    netReturnPct: Number((((snap.equityUsd - 10_000) / 10_000) * 100).toFixed(2)),
    brakeActivations: snap.brakeActivations,
    positiveMonths,
    monthCount: months.length,
    febNetR,
    marNetR,
    overnightHolds: stats.overnightCount,
    blockedHtfTide,
    blockedDataGap,
    rejectedQualityGate,
    blockedByPolicy,
    burstAudit: burstTotals,
  };
}

function fmtR(v: number): string {
  return `${v >= 0 ? "+" : ""}${v.toFixed(2)}R`;
}

function formatTableRow(r: ConfigEvalResult): string {
  const mCols = r.months.map((m) => fmtR(m.netR)).join(" | ");
  const wlb = `${r.wins}/${r.losses}/${r.breakevens}`;
  return `| ${r.label} | ${mCols} | ${r.combinedTrades.length} (${wlb}) | ${r.fullWinPct.toFixed(1)}% / ${r.positivePct.toFixed(1)}% | **${fmtR(r.totalNetR)}** | ${r.profitFactor.toFixed(2)} | ${r.maxDdR.toFixed(2)}R / ${r.maxDdPct.toFixed(2)}% | ${r.netReturnPct >= 0 ? "+" : ""}${r.netReturnPct.toFixed(1)}% | ${r.overnightHolds} |`;
}

const TABLE_HEADER = `| Config | Jan | Feb | Mar | Sep | Oct | Nov | Dec | Trades (W/L/BE) | FullW% / Pos% | Net R | PF | MaxDD R/% | Ret% | Ovrnt |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`;

function checkAcceptanceGates(r: ConfigEvalResult, tiered075DdPct: number) {
  const posMonthPct = (r.positiveMonths / r.monthCount) * 100;
  const gates = [
    {
      name: "Positive months >= 85% (6/7)",
      pass: posMonthPct >= 85,
      actual: `${r.positiveMonths}/${r.monthCount} (${posMonthPct.toFixed(1)}%)`,
    },
    {
      name: "Feb >= -1.50R",
      pass: r.febNetR >= -1.5,
      actual: fmtR(r.febNetR),
    },
    {
      name: "Mar >= -1.50R",
      pass: r.marNetR >= -1.5,
      actual: fmtR(r.marNetR),
    },
    {
      name: "Profit Factor >= 1.75",
      pass: r.profitFactor >= 1.75,
      actual: r.profitFactor.toFixed(2),
    },
    {
      name: "Max DD <= 6.50R",
      pass: r.maxDdR <= 6.5,
      actual: `${r.maxDdR.toFixed(2)}R`,
    },
    {
      name: "Max DD <= 7.0% @ TIERED_0_75",
      pass: tiered075DdPct <= 7.0,
      actual: `${tiered075DdPct.toFixed(2)}%`,
    },
    {
      name: "Overnight/Weekend holds == 0",
      pass: r.overnightHolds === 0,
      actual: `${r.overnightHolds}`,
    },
    {
      name: "Burst Filter Hidden Exp R <= +0.15R",
      pass: r.burstAudit.hiddenSignals === 0 || r.burstAudit.hiddenExpR <= 0.15,
      actual: `${r.burstAudit.hiddenSignals > 0 ? fmtR(r.burstAudit.hiddenExpR) : "n/a (0 hidden)"}`,
    },
  ];
  return {
    allPass: gates.every((g) => g.pass),
    gates,
  };
}

function openAblationCache() {
  const dbPath = path.join(process.cwd(), "data", "v42-2026-cache.sqlite");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS candles_cache (
      instrument TEXT NOT NULL,
      time INTEGER NOT NULL,
      open REAL NOT NULL,
      high REAL NOT NULL,
      low REAL NOT NULL,
      close REAL NOT NULL,
      volume REAL NOT NULL,
      PRIMARY KEY (instrument, time)
    );
  `);
  const insertStmt = db.prepare(`
    INSERT OR REPLACE INTO candles_cache (instrument, time, open, high, low, close, volume)
    VALUES (@instrument, @time, @open, @high, @low, @close, @volume)
  `);
  const rangeStmt = db.prepare(`
    SELECT time, open, high, low, close, volume
    FROM candles_cache
    WHERE instrument = ? AND time >= ? AND time <= ?
    ORDER BY time ASC
  `);
  const upsert = db.transaction((inst: Instrument, bars: readonly Candle[]) => {
    for (const c of bars) {
      insertStmt.run({ instrument: inst, ...c });
    }
  });
  return {
    getRange: (inst: Instrument, fromMs: number, toMsInclusive: number): Candle[] =>
      rangeStmt.all(inst, fromMs, toMsInclusive) as Candle[],
    upsert: (inst: Instrument, bars: readonly Candle[]) => {
      if (bars.length > 0) upsert(inst, bars);
    },
    close: () => db.close(),
  };
}

async function main() {
  loadLocalEnv();
  const skipFetch = process.argv.includes("--skip-fetch");
  const apiKey = process.env.FINAGE_API_KEY?.trim() ?? "";
  const cache = openAblationCache();
  // Seed any already-downloaded bars from the main Desk SQLite DB (zero wasted API calls)
  const mainStore = getDeskStore();
  for (const block of FETCH_BLOCKS) {
    const f = Date.parse(`${block.warmupStartIso}T00:00:00Z`);
    const t = Date.parse(`${block.endIso}T00:00:00Z`) + 86_400_000 - 1;
    const seeded = mainStore.getCachedCandlesInRange(INSTRUMENT, f, t);
    if (seeded.length > 0) {
      cache.upsert(INSTRUMENT, seeded);
    }
  }

  console.log("=== V4.2_PRO_DESK Multi-Month Causal Ablation (2026 Real Finage XAUUSD 1m) ===");
  console.log(`Warmup window: ${WARMUP_DAYS} calendar days | Skip fetch: ${skipFetch}`);

  const blockSources: Candle[][] = [];
  for (const block of FETCH_BLOCKS) {
    const fromMs = Date.parse(`${block.warmupStartIso}T00:00:00Z`);
    const toMsInclusive = Date.parse(`${block.endIso}T00:00:00Z`) + 86_400_000 - 1;
    if (skipFetch) {
      const cached = cache.getRange(INSTRUMENT, fromMs, toMsInclusive);
      console.log(`  [CACHE] ${block.label}: ${cached.length.toLocaleString()} bars`);
      blockSources.push(cached);
    } else {
      if (!apiKey) {
        const cached = cache.getRange(INSTRUMENT, fromMs, toMsInclusive);
        if (cached.length === 0) {
          throw new Error("FINAGE_API_KEY missing and local SQLite cache is empty.");
        }
        console.log(`  [CACHE ONLY - no key] ${block.label}: ${cached.length.toLocaleString()} bars`);
        blockSources.push(cached);
      } else {
        console.log(`  [FETCH] ${block.label} ...`);
        const res = await fetchMergedFinageRange({
          instrument: INSTRUMENT,
          warmupStartIso: block.warmupStartIso,
          analysisStartIso: block.warmupStartIso,
          endIso: block.endIso,
          apiKey,
          maxDaysPerChunk: 5,
          pacingMs: 150,
          getCachedRange: (f, t) => cache.getRange(INSTRUMENT, f, t),
          onNewBars: (bars) => cache.upsert(INSTRUMENT, bars),
        });
        console.log(
          `    -> ${res.fetchReport.totalMerged1mBars.toLocaleString()} bars ` +
            `(apiChunks=${res.fetchReport.chunksFetchedFromApi}, cachedChunks=${res.fetchReport.chunksReusedFromCache}, ` +
            `failed=${res.fetchReport.failedChunks.length}, ${(res.fetchReport.fetchDurationMs / 1000).toFixed(1)}s)`
        );
        if (res.fetchReport.failedChunks.length > 0) {
          console.log(`    -> failed chunks: ${res.fetchReport.failedChunks.join(", ")}`);
        }
        blockSources.push(res.candles);
      }
    }
  }
  cache.close();

  const allCandles1m = mergeCanonical1mBars(blockSources, undefined, INSTRUMENT);
  console.log(`\nTotal merged canonical 1m bars: ${allCandles1m.length.toLocaleString()}`);

  const monthData = TARGET_MONTHS.map((m) => {
    const startMs = Date.parse(`${m.startIso}T00:00:00Z`);
    const endMs = Date.parse(`${m.endIso}T23:59:59.999Z`);
    const warmMs = startMs - WARMUP_DAYS * 86_400_000;
    const slice = allCandles1m.filter((c) => c.time >= warmMs && c.time <= endMs);
    const inMonth = slice.filter((c) => c.time >= startMs).length;
    console.log(
      `  Month ${m.id}: ${inMonth.toLocaleString()} in-month bars (${(slice.length - inMonth).toLocaleString()} warmup bars)`
    );
    return { monthId: m.id, startMs, endMs, candles1m: slice };
  }).filter((m) => m.candles1m.some((c) => c.time >= m.startMs));

  if (monthData.length === 0) {
    throw new Error("No real 2026 XAUUSD 1m bars available to evaluate.");
  }

  const mdLines: string[] = [
    "# V4.2_PRO_DESK Multi-Month Causal Ablation Report",
    "",
    `Generated: ${new Date().toISOString()} | Instrument: \`XAUUSD:SCALP\` | Warmup: \`${WARMUP_DAYS}d\` | Real Finage 1m bars: \`${allCandles1m.length.toLocaleString()}\``,
    "",
  ];

  const logSection = (title: string, rows: ConfigEvalResult[]) => {
    console.log(`\n## ${title}`);
    console.log(TABLE_HEADER);
    mdLines.push(`## ${title}`, "", TABLE_HEADER);
    for (const r of rows) {
      const line = formatTableRow(r);
      console.log(line);
      mdLines.push(line);
    }
    mdLines.push("");
  };

  const fromC5 = process.argv.includes("--from-c5");

  // --- C1: Baseline V4_MULTI_PLAYBOOK_5M ---
  const baseV4: StrategyExperimentConfig = {
    scalpModel: "V4_MULTI_PLAYBOOK_5M",
    costPreset: "FINAGE_STRESS",
    autoApprovePolicy: "AUTO_A_PLUS_A",
  };

  let bestC4: StrategyExperimentConfig;
  let c1: ConfigEvalResult | null = null;
  if (fromC5) {
    bestC4 = {
      ...baseV4,
      scalpModel: "V4_2_PRO_DESK",
      dailyRolloverFlatUtcHour: 20,
      dailyRolloverFlatUtcMinute: 30,
      fridayWeekendFlatUtcHour: 19,
      fridayWeekendFlatUtcMinute: 30,
      maxMissing1mInLast60m: 10,
      maxStopPctOfPrice: 0.007,
      trendLongMaxDrPos: 0.88,
      trendMinBodyRatio: 0.35,
      blockWrongSideRangeFade: true,
      htfTideMode: "OFF",
      blockTrendAgainst4HTide: false,
    };
    console.log("\n[--from-c5] Starting directly from C4 winner (C3b_GATES_DR88 + C2b_SAFETY_MAXSTOP_0.7%, Tide OFF)");
  } else {
    c1 = evaluateConfig({ label: "C1_BASE_V4", overrides: baseV4, monthData });
    logSection("Cluster 1: Baseline V4_MULTI_PLAYBOOK_5M (FINAGE_STRESS)", [c1]);

    // --- C2: Hard Intraday Safety + Data-Gap Shield + optional maxStopPctOfPrice ---
    const safetyBase: StrategyExperimentConfig = {
      ...baseV4,
      scalpModel: "V4_2_PRO_DESK",
      dailyRolloverFlatUtcHour: 20,
      dailyRolloverFlatUtcMinute: 30,
      fridayWeekendFlatUtcHour: 19,
      fridayWeekendFlatUtcMinute: 30,
      maxMissing1mInLast60m: 10,
    };
    const c2a = evaluateConfig({ label: "C2a_SAFETY", overrides: safetyBase, monthData });
    const c2b = evaluateConfig({
      label: "C2b_SAFETY_MAXSTOP_0.7%",
      overrides: { ...safetyBase, maxStopPctOfPrice: 0.007 },
      monthData,
    });
    logSection("Cluster 2: Hard Intraday Safety & Data-Gap Shield", [c2a, c2b]);
    const bestC2 = c2b.totalNetR > c2a.totalNetR + 0.5 ? c2b.overrides : c2a.overrides;
    console.log(
      `  [C2 diagnostics] dataGapBlocks=${c2a.blockedDataGap}, overnight=${c2a.overnightHolds} (was ${c1.overnightHolds})`
    );

    // --- C3: 3 Surgical Setup-Quality Gates ---
    const c3a = evaluateConfig({
      label: "C3a_GATES_DR85",
      overrides: {
        ...bestC2,
        trendLongMaxDrPos: 0.85,
        trendMinBodyRatio: 0.35,
        blockWrongSideRangeFade: true,
      },
      monthData,
    });
    const c3b = evaluateConfig({
      label: "C3b_GATES_DR88",
      overrides: {
        ...bestC2,
        trendLongMaxDrPos: 0.88,
        trendMinBodyRatio: 0.35,
        blockWrongSideRangeFade: true,
      },
      monthData,
    });
    logSection("Cluster 3: 3 Surgical Setup-Quality Gates", [c3a, c3b]);
    const bestC3 =
      c3a.totalNetR >= c3b.totalNetR && c3a.profitFactor >= c3b.profitFactor - 0.05
        ? c3a.overrides
        : c3b.overrides;

    // --- C4: Top-Down 4H Macro Tide ---
    const tideModes: { label: string; mode: HtfTideMode; blockTrend: boolean }[] = [
      { label: "C4a_TIDE_OFF", mode: "OFF", blockTrend: false },
      { label: "C4b_TIDE_ASYM_BEAR", mode: "ASYMMETRIC_BEAR_ONLY", blockTrend: false },
      { label: "C4c_TIDE_SYMMETRIC", mode: "SYMMETRIC", blockTrend: false },
      { label: "C4d_TIDE_ASYM+TREND", mode: "ASYMMETRIC_BEAR_ONLY", blockTrend: true },
      { label: "C4e_TIDE_SYM+TREND", mode: "SYMMETRIC", blockTrend: true },
    ];
    const c4Rows = tideModes.map((tm) =>
      evaluateConfig({
        label: tm.label,
        overrides: {
          ...bestC3,
          htfTideMode: tm.mode,
          blockTrendAgainst4HTide: tm.blockTrend,
        },
        monthData,
      })
    );
    logSection("Cluster 4: Top-Down 4H Macro Tide Filter", c4Rows);
    for (const r of c4Rows) {
      console.log(`  [${r.label}] blockedByHtfTide=${r.blockedHtfTide}`);
    }
    const bestC4Obj = [...c4Rows].sort(
      (a, b) =>
        b.positiveMonths - a.positiveMonths ||
        b.profitFactor - a.profitFactor ||
        b.totalNetR - a.totalNetR
    )[0];
    bestC4 = bestC4Obj.overrides;
  }

  // --- C5: Pay-Yourself-First Exits ---
  const exitModels: V4ExitModel[] = [
    "FIXED_1_25",
    "BE_PROTECT_0_95R",
    "BE_PROTECT_0_90R",
    "SPLIT_50_1_0R_2_25R",
    "SPLIT_60_0_90R_2_0R",
  ];
  const c5Rows = exitModels.map((em) =>
    evaluateConfig({
      label: `C5_${em}`,
      overrides: { ...bestC4, exitModel: em },
      monthData,
    })
  );
  logSection("Cluster 5: Pay-Yourself-First Exits", c5Rows);
  const bestC5Obj = [...c5Rows].sort(
    (a, b) =>
      b.totalNetR / Math.max(1, b.maxDdR) - a.totalNetR / Math.max(1, a.maxDdR) ||
      b.profitFactor - a.profitFactor
  )[0];
  const bestC5 = bestC5Obj.overrides;

  // --- C6: Adaptive Burst Filter + Precision Audit ---
  const c6Off = evaluateConfig({
    label: "C6a_BURST_OFF",
    overrides: { ...bestC5, burstFilterEnabled: false },
    monthData,
  });
  const c6On = evaluateConfig({
    label: "C6b_BURST_V42_ON",
    overrides: {
      ...bestC5,
      burstFilterEnabled: true,
      v42BurstMode: true,
      postWinCooldownMinOverride: 15,
      postLossCooldownMinOverride: 60,
    },
    monthData,
  });
  logSection("Cluster 6: Adaptive Burst Filter (v42BurstMode)", [c6Off, c6On]);

  const ba = c6On.burstAudit;
  const burstAuditLines = [
    "### Burst Filter Precision Audit (C6b_BURST_V42_ON)",
    `- Total signals evaluated: ${ba.totalSignals} | Visible: ${ba.visibleSignals} | Hidden: ${ba.hiddenSignals}`,
    `- Hidden closed: ${ba.hiddenClosed} | Wins (Missed Winners): ${ba.hiddenWins} | Losses (Avoided Losers): ${ba.hiddenLosses} | BE: ${ba.hiddenBreakevens}`,
    `- Hidden Total Net R: ${fmtR(ba.hiddenTotalNetR)} | Hidden Expectancy R: ${fmtR(ba.hiddenExpR)}`,
    `- Breakdown by reason: ${JSON.stringify(ba.hiddenByReason)}`,
    "",
  ];
  console.log("\n" + burstAuditLines.join("\n"));
  mdLines.push(...burstAuditLines);

  const bestC6 =
    c6On.burstAudit.hiddenExpR <= 0.15 && c6On.profitFactor >= c6Off.profitFactor - 0.05
      ? c6On.overrides
      : c6Off.overrides;

  // --- C7: Conviction Triage + Tiered Sizing + DD Brake ---
  const policies: { label: string; policy: AutoApprovePolicy }[] = [
    { label: "A+A", policy: "AUTO_A_PLUS_A" },
    { label: "A+_ONLY", policy: "AUTO_A_PLUS_ONLY" },
    { label: "A++HIATR", policy: "AUTO_A_PLUS_PLUS_HIGH_ATR" },
  ];
  const sizingModes: PortfolioRiskSizingMode[] = [
    "FLAT_0_25",
    "TIERED_0_50",
    "TIERED_0_75",
    "TIERED_1_00",
  ];
  const c7Rows: ConfigEvalResult[] = [];
  for (const pol of policies) {
    for (const sm of sizingModes) {
      c7Rows.push(
        evaluateConfig({
          label: `C7_${pol.label}_${sm}`,
          overrides: {
            ...bestC6,
            autoApprovePolicy: pol.policy,
            portfolioRiskSizingMode: sm,
            enableDrawdownBrake: true,
          },
          enforcePolicy: true,
          monthData,
        })
      );
    }
  }
  logSection("Cluster 7: Conviction Triage × Tiered Sizing + DD Brake", c7Rows);

  // Pick best candidate among C7 policies evaluated at TIERED_0_75
  const c7Tiered075 = c7Rows.filter(
    (r) => r.overrides.portfolioRiskSizingMode === "TIERED_0_75"
  );
  const bestCandidate = [...c7Tiered075].sort((a, b) => {
    const scoreA =
      a.positiveMonths * 10 + (a.profitFactor >= 1.75 ? 10 : 0) - Math.max(0, a.maxDdPct - 7) * 5;
    const scoreB =
      b.positiveMonths * 10 + (b.profitFactor >= 1.75 ? 10 : 0) - Math.max(0, b.maxDdPct - 7) * 5;
    return scoreB - scoreA || b.profitFactor - a.profitFactor || b.totalNetR - a.totalNetR;
  })[0];

  // --- C8: Cost Sensitivity on Best Candidate ---
  const costPresets: CostPreset[] = ["FINAGE_STRESS", "MODERATE_LIVE", "RAW_ECN"];
  const c8Rows = costPresets.map((cp) =>
    evaluateConfig({
      label: `C8_${cp}`,
      overrides: { ...bestCandidate.overrides, costPreset: cp },
      enforcePolicy: true,
      monthData,
    })
  );
  logSection(`Cluster 8: Cost Sensitivity (${bestCandidate.label})`, c8Rows);

  // --- Acceptance Gate Check ---
  const gateCheck = checkAcceptanceGates(bestCandidate, bestCandidate.maxDdPct);
  const gateLines = [
    `## Acceptance Gate Check: \`${bestCandidate.label}\``,
    "",
    `Overall Result: **${gateCheck.allPass ? "PASS — ELIGIBLE FOR PROMOTION" : "FAIL — NOT PROMOTED"}**`,
    "",
    ...gateCheck.gates.map(
      (g) => `- [${g.pass ? "PASS" : "FAIL"}] ${g.name}: \`${g.actual}\``
    ),
    "",
    "### Best Candidate Config Overrides",
    "```json",
    JSON.stringify(bestCandidate.overrides, null, 2),
    "```",
    "",
    "### Best Candidate Per-Month Diagnostics",
    ...bestCandidate.months.map(
      (m) =>
        `- ${m.monthId}: ${fmtR(m.netR)} | ${m.wins}W/${m.losses}L/${m.breakevens}BE | PF ${m.profitFactor.toFixed(2)} | DD ${m.maxDdR.toFixed(2)}R | Ovrnt ${m.overnightCount} | TideBlk ${m.blockedByHtfTide} | GapBlk ${m.blockedDataGap} | GateBlk ${m.rejectedQualityGate} | PolBlk ${m.blockedByPolicy}`
    ),
    "",
  ];
  console.log("\n" + gateLines.join("\n"));
  mdLines.push(...gateLines);

  // Breakdown of trades by playbook & riskTier for best candidate
  const byPlaybook = new Map<string, { n: number; w: number; l: number; be: number; r: number }>();
  const byTier = new Map<string, { n: number; w: number; l: number; be: number; r: number }>();
  for (const t of bestCandidate.combinedTrades) {
    const pk = t.playbookId ?? "UNKNOWN";
    const pm = byPlaybook.get(pk) ?? { n: 0, w: 0, l: 0, be: 0, r: 0 };
    pm.n += 1;
    if (t.outcome === "WIN") pm.w += 1;
    else if (t.outcome === "LOSS") pm.l += 1;
    else pm.be += 1;
    pm.r += t.netR;
    byPlaybook.set(pk, pm);

    const tk = `${t.riskTier}:${t.setupGrade ?? "?"}`;
    const tm = byTier.get(tk) ?? { n: 0, w: 0, l: 0, be: 0, r: 0 };
    tm.n += 1;
    if (t.outcome === "WIN") tm.w += 1;
    else if (t.outcome === "LOSS") tm.l += 1;
    else tm.be += 1;
    tm.r += t.netR;
    byTier.set(tk, tm);
  }
  console.log("### Best Candidate By Playbook");
  for (const [k, v] of byPlaybook.entries()) {
    console.log(`  ${k}: ${v.n} trades (${v.w}W/${v.l}L/${v.be}BE) ${fmtR(v.r)}`);
  }
  console.log("### Best Candidate By RiskTier:Grade");
  for (const [k, v] of byTier.entries()) {
    console.log(`  ${k}: ${v.n} trades (${v.w}W/${v.l}L/${v.be}BE) ${fmtR(v.r)}`);
  }

  const outPath = path.join(process.cwd(), "docs", "V4_2_ABLATION_REPORT.md");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, mdLines.join("\n"), "utf8");
  console.log(`\nSaved report to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
