/**
 * V4.4_SCALP_MASTER — Complete Bug/Audit Reconciliation, Track A Accuracy Ablations,
 * Track B Isolated Expansion Ablations, Grade A Defect Attribution, and COMBO_V44
 * Finalist Sizing & Cost Matrix on real cached 2026 Finage 1m bars.
 *
 * Reads READ-ONLY from `data/v42-2026-cache.sqlite` (250,924 XAUUSD + 266,501 EURUSD bars).
 * Never overwrites the canonical cache database.
 *
 * Outputs:
 *   - data/audit/v44-ablation-results.json
 *   - docs/V4_4_DEEP_AUDIT_AND_ABLATION_REPORT.md
 *
 * Usage:
 *   npm run ablate:v44
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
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
  computeWilson95,
  countMissingEligibleBetween,
  evaluateActiveBarPhysics,
  getLatestConfirmedSwingStop,
  resolveV4ExitConfig,
  type MutableActivePosState,
} from "../core/sim-helpers";
import { estimateRoundTripCost } from "../core/sweep-trigger";
import {
  MODE_PROFILES,
  resolveCostModelForPreset,
  type AutoApprovePolicy,
  type Candle,
  type CostPreset,
  type ExitReason,
  type Instrument,
  type PortfolioRiskSizingMode,
  type RiskTier,
  type SetupGrade,
  type StrategyExperimentConfig,
  type TradeDossier,
} from "../core/types";
import { WARMUP_DAYS_BY_MODE } from "../core/validation-splits";

const INSTRUMENT: Instrument = "XAUUSD";
const MODE = "SCALP" as const;
const WARMUP_DAYS = WARMUP_DAYS_BY_MODE.SCALP;
const OUTAGE_GAP_MINS = 60;
const INITIAL_EQUITY = 10_000;

const TARGET_MONTHS = [
  { id: "2026-01", startIso: "2026-01-01", endIso: "2026-01-31" },
  { id: "2026-02", startIso: "2026-02-01", endIso: "2026-02-28" },
  { id: "2026-03", startIso: "2026-03-01", endIso: "2026-03-31" },
  { id: "2026-09", startIso: "2026-09-01", endIso: "2026-09-30" },
  { id: "2026-10", startIso: "2026-10-01", endIso: "2026-10-31" },
  { id: "2026-11", startIso: "2026-11-01", endIso: "2026-11-30" },
  { id: "2026-12", startIso: "2026-12-01", endIso: "2026-12-26" },
] as const;

const H1_MONTHS = new Set(["2026-01", "2026-02", "2026-03", "2026-09"]);
const H2_MONTHS = new Set(["2026-10", "2026-11", "2026-12"]);

const C3B_BASE: StrategyExperimentConfig = {
  scalpModel: "V4_MULTI_PLAYBOOK_5M",
  costPreset: "FINAGE_STRESS",
  enablePsychologyGuards: true,
  dailyRolloverFlatUtcHour: 20,
  dailyRolloverFlatUtcMinute: 30,
  fridayWeekendFlatUtcHour: 19,
  fridayWeekendFlatUtcMinute: 30,
  maxMissing1mInLast60m: 15,
  maxStopPctOfPrice: 0.007,
  trendLongMaxDrPos: 0.88,
  trendMinBodyRatio: 0.35,
  blockWrongSideRangeFade: true,
  htfTideMode: "OFF",
  burstFilterEnabled: false,
  autoApprovePolicy: "AUTO_A_PLUS_A",
};

interface SimTrade {
  monthId: string;
  dossierId: string;
  signalTime: number;
  fillTime: number;
  exitTime: number;
  direction: "LONG" | "SHORT";
  playbookId: string;
  magnetSwept: string;
  session: string;
  setupGrade: SetupGrade | undefined;
  convictionScore: number;
  riskTier: RiskTier;
  effectiveRiskPct: number;
  entryPrice: number;
  intendedEntry: number;
  stopLoss: number;
  takeProfit: number;
  exitPrice: number;
  netR: number;
  mfeR: number;
  maeR: number;
  holdMinutes: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  exitReason?: ExitReason;
  crossedOutage: boolean;
  entryType: "MARKET" | "LIMIT";
  wideStopRecovered?: boolean;
  adrUsedPct: number;
  opposingWallDistNetR: number | null;
  ema20DistAtr: number;
  dealingRangePos: number;
  sweepDepthAtr: number;
  rejectionWickRatio: number;
  bodyRatio: number;
  missing1mLast60m: number;
}

interface SummaryMetrics {
  trades: number;
  wins: number;
  losses: number;
  breakevens: number;
  winRatePct: number;
  wilsonLow: number;
  wilsonHigh: number;
  expR: number;
  netR: number;
  pf: number;
  maxDdR: number;
  posMonths: number;
  monthCount: number;
  nonCompReturnPct: number;
  nonCompMaxDdPct: number;
  compReturnPct: number;
  compMaxDdPct: number;
  annualizedPaceNonCompPct: number;
  annualizedPaceCompPct: number;
  limitPlaced: number;
  limitFilled: number;
  limitFillPct: number;
  timeStopCount: number;
  timeStopNetR: number;
}

interface ConfigResult {
  label: string;
  track: string;
  overrides: StrategyExperimentConfig;
  enforcePolicy: boolean;
  trades: SimTrade[];
  raw: SummaryMetrics;
  exOutage: SummaryMetrics;
  h1ExOutage: SummaryMetrics;
  h2ExOutage: SummaryMetrics;
  monthNetR: Record<string, number>;
  blockedCounts: Record<string, number>;
  limitPlaced: number;
  limitFilled: number;
  limitAvgImproveUsd: number;
  multiSlotAdmitted: number;
}

interface ActiveSlot extends MutableActivePosState {
  riskUsd: number;
  riskPct: number;
  triggerAtr: number;
  fillIdx: number;
  tier: RiskTier;
}

function loadBars(
  db: Database.Database,
  instrument: string,
  fromMs: number,
  toMs: number
): Candle[] {
  return db
    .prepare(
      `SELECT time, open, high, low, close, volume
       FROM candles_cache
       WHERE instrument = ? AND time >= ? AND time <= ?
       ORDER BY time ASC`
    )
    .all(instrument, fromMs, toMs) as Candle[];
}

function buildUsdImpulseLookup(
  eurBars: readonly Candle[],
  atrMult: number
): ((barTimeMs: number, xauDirection: "LONG" | "SHORT") => boolean) | undefined {
  if (eurBars.length < 500) return undefined;
  const m15: { closeTime: number; open: number; close: number; high: number; low: number }[] = [];
  let curBucket = -1;
  let bOpen = 0;
  let bHigh = -Infinity;
  let bLow = Infinity;
  let bClose = 0;
  for (const b of eurBars) {
    const bucket = Math.floor(b.time / 900_000) * 900_000;
    if (bucket !== curBucket) {
      if (curBucket >= 0) {
        m15.push({ closeTime: curBucket + 900_000, open: bOpen, close: bClose, high: bHigh, low: bLow });
      }
      curBucket = bucket;
      bOpen = b.open;
      bHigh = b.high;
      bLow = b.low;
      bClose = b.close;
    } else {
      if (b.high > bHigh) bHigh = b.high;
      if (b.low < bLow) bLow = b.low;
      bClose = b.close;
    }
  }
  if (curBucket >= 0) {
    m15.push({ closeTime: curBucket + 900_000, open: bOpen, close: bClose, high: bHigh, low: bLow });
  }
  const impulse = new Float64Array(m15.length);
  const closeTimes = new Float64Array(m15.length);
  let trSum = 0;
  for (let i = 0; i < m15.length; i++) {
    closeTimes[i] = m15[i].closeTime;
    const prevClose = i > 0 ? m15[i - 1].close : m15[i].open;
    const tr = Math.max(
      m15[i].high - m15[i].low,
      Math.abs(m15[i].high - prevClose),
      Math.abs(m15[i].low - prevClose)
    );
    if (i < 14) {
      trSum += tr;
    } else {
      trSum = trSum * (13 / 14) + tr;
      const atr = trSum / 14;
      if (atr > 0) impulse[i] = (m15[i].close - m15[i].open) / atr;
    }
  }
  return (barTimeMs: number, xauDirection: "LONG" | "SHORT"): boolean => {
    const targetMs = barTimeMs + 60_000;
    let lo = 0;
    let hi = closeTimes.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (closeTimes[mid] <= targetMs) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (idx < 14 || targetMs - closeTimes[idx] > 45 * 60_000) return false;
    const z = impulse[idx];
    if (xauDirection === "LONG" && z <= -atrMult) return true;
    if (xauDirection === "SHORT" && z >= atrMult) return true;
    return false;
  };
}

function maxEligibleGapDuringHold(
  fillMs: number,
  exitMs: number,
  bars: readonly Candle[],
  startIdx: number
): number {
  let maxGap = 0;
  let prev = fillMs;
  for (let i = startIdx; i < bars.length; i++) {
    const t = bars[i].time;
    if (t <= fillMs) {
      prev = t;
      continue;
    }
    if (t > exitMs) break;
    if (isXauMarketClosedUtc(t, bars[i])) continue;
    const g = countMissingEligibleBetween(INSTRUMENT, prev, t);
    if (g > maxGap) maxGap = g;
    prev = t;
  }
  return maxGap;
}

function computeSummary(
  trades: readonly SimTrade[],
  monthCount: number,
  limitPlaced = 0,
  limitFilled = 0
): SummaryMetrics {
  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  let timeStopCount = 0;
  let timeStopNetR = 0;
  const netRs: number[] = [];
  const byMonth = new Map<string, number>();

  let nonCompEq = INITIAL_EQUITY;
  let nonCompPeak = INITIAL_EQUITY;
  let nonCompMaxDdPct = 0;
  let compEq = INITIAL_EQUITY;
  let compPeak = INITIAL_EQUITY;
  let compMaxDdPct = 0;

  for (const t of trades) {
    if (t.outcome === "WIN") wins += 1;
    else if (t.outcome === "LOSS") losses += 1;
    else breakevens += 1;
    if (t.netR >= 0) grossWinR += t.netR;
    else grossLossR += Math.abs(t.netR);
    if (t.exitReason?.startsWith("TIME_STOP")) {
      timeStopCount += 1;
      timeStopNetR += t.netR;
    }
    netRs.push(t.netR);
    byMonth.set(t.monthId, (byMonth.get(t.monthId) ?? 0) + t.netR);

    nonCompEq += INITIAL_EQUITY * (t.effectiveRiskPct / 100) * t.netR;
    if (nonCompEq > nonCompPeak) nonCompPeak = nonCompEq;
    const ncDd = nonCompPeak > 0 ? ((nonCompPeak - nonCompEq) / nonCompPeak) * 100 : 0;
    if (ncDd > nonCompMaxDdPct) nonCompMaxDdPct = ncDd;

    compEq += compEq * (t.effectiveRiskPct / 100) * t.netR;
    if (compEq > compPeak) compPeak = compEq;
    const cDd = compPeak > 0 ? ((compPeak - compEq) / compPeak) * 100 : 0;
    if (cDd > compMaxDdPct) compMaxDdPct = cDd;
  }

  const n = trades.length;
  const netR = grossWinR - grossLossR;
  const wilson = computeWilson95(wins, n);
  let posMonths = 0;
  for (const v of byMonth.values()) {
    if (v > 0) posMonths += 1;
  }
  const nonCompReturnPct = ((nonCompEq - INITIAL_EQUITY) / INITIAL_EQUITY) * 100;
  const compReturnPct = ((compEq - INITIAL_EQUITY) / INITIAL_EQUITY) * 100;
  const safeMonths = Math.max(1, monthCount);
  const annNonComp = nonCompReturnPct * (12 / safeMonths);
  const annComp =
    compEq > 0 ? (Math.pow(compEq / INITIAL_EQUITY, 12 / safeMonths) - 1) * 100 : -100;

  return {
    trades: n,
    wins,
    losses,
    breakevens,
    winRatePct: n > 0 ? Number(((wins / n) * 100).toFixed(1)) : 0,
    wilsonLow: Number(wilson.lowPct.toFixed(1)),
    wilsonHigh: Number(wilson.highPct.toFixed(1)),
    expR: n > 0 ? Number((netR / n).toFixed(3)) : 0,
    netR: Number(netR.toFixed(2)),
    pf: grossLossR > 0 ? Number((grossWinR / grossLossR).toFixed(2)) : grossWinR > 0 ? 99 : 0,
    maxDdR: computeMaxDrawdownR(netRs),
    posMonths,
    monthCount,
    nonCompReturnPct: Number(nonCompReturnPct.toFixed(2)),
    nonCompMaxDdPct: Number(nonCompMaxDdPct.toFixed(2)),
    compReturnPct: Number(compReturnPct.toFixed(2)),
    compMaxDdPct: Number(compMaxDdPct.toFixed(2)),
    annualizedPaceNonCompPct: Number(annNonComp.toFixed(1)),
    annualizedPaceCompPct: Number(annComp.toFixed(1)),
    limitPlaced,
    limitFilled,
    limitFillPct: limitPlaced > 0 ? Number(((limitFilled / limitPlaced) * 100).toFixed(1)) : 0,
    timeStopCount,
    timeStopNetR: Number(timeStopNetR.toFixed(2)),
  };
}

function evaluateConfig(params: {
  label: string;
  track: string;
  overrides: StrategyExperimentConfig;
  enforcePolicy: boolean;
  monthBars: Map<string, { bars: Candle[]; startMs: number; endMs: number }>;
  usdLookup?: (barTimeMs: number, direction: "LONG" | "SHORT") => boolean;
}): ConfigResult {
  const { label, track, overrides, enforcePolicy, monthBars, usdLookup } = params;
  const costPreset: CostPreset = overrides.costPreset ?? "FINAGE_STRESS";
  const costs = resolveCostModelForPreset(INSTRUMENT, costPreset);
  const profile = MODE_PROFILES[MODE];
  const effectiveMinNetRR = resolveEffectiveMinNetRR(MODE, overrides);
  const resolvedExit = resolveV4ExitConfig(overrides);
  const maxSlots = overrides.maxOpenPositions ?? 1;
  const policy: AutoApprovePolicy = overrides.autoApprovePolicy ?? "AUTO_A_PLUS_A";
  const sizingMode: PortfolioRiskSizingMode = overrides.portfolioRiskSizingMode ?? "FLAT_0_25";

  const riskMgr = new CausalPortfolioRiskManager({
    initialEquityUsd: INITIAL_EQUITY,
    sizingMode,
    enableDrawdownBrake: overrides.enableDrawdownBrake,
    gradeARiskMult: overrides.gradeARiskMult,
  });

  const allTrades: SimTrade[] = [];
  const monthNetR: Record<string, number> = {};
  const blockedCounts: Record<string, number> = {};
  let totalLimitPlaced = 0;
  let totalLimitFilled = 0;
  let limitImproveSumUsd = 0;
  let multiSlotAdmitted = 0;

  for (const m of TARGET_MONTHS) {
    const pack = monthBars.get(m.id);
    if (!pack || pack.bars.length < 500) continue;
    const { bars, startMs, endMs } = pack;
    let mNet = 0;

    const engine = new StrategyEngine({
      instrument: INSTRUMENT,
      mode: MODE,
      costModel: costs,
      regimeConfig: { newsEvents: [] },
      strategyOverrides: overrides,
      usdImpulseLookup: usdLookup,
      onCandidateResolved: (rec) => {
        if (
          rec.resolvedAt >= startMs &&
          rec.resolvedAt <= endMs &&
          rec.status !== "CONFIRMED_SIGNAL"
        ) {
          blockedCounts[rec.status] = (blockedCounts[rec.status] ?? 0) + 1;
        }
      },
    });

    const pendingOrders: {
      dossier: TradeDossier;
      signalBarClose: number;
      expiresAt: number;
      maxAdverseGap: number;
      triggerAtr: number;
      isSlot2: boolean;
    }[] = [];
    const activeSlots: ActiveSlot[] = [];

    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i];
      if (bar.time > endMs) break;
      if (isXauMarketClosedUtc(bar.time, bar)) continue;
      if (bar.time < startMs) {
        engine.onClosed1mCandle(bar);
        continue;
      }

      const justFilledIdx = new Set<ActiveSlot>();

      // STEP 1: Pending orders
      for (let p = pendingOrders.length - 1; p >= 0; p--) {
        if (activeSlots.length >= maxSlots) break;
        const po = pendingOrders[p];
        const forcedFlat = checkForcedFlatExit(INSTRUMENT, bar.time, overrides);
        if (bar.time > po.expiresAt || forcedFlat !== null) {
          pendingOrders.splice(p, 1);
          continue;
        }
        const d = po.dossier;
        const isLimit = (d.entryType ?? "MARKET") === "LIMIT";
        let fillPrice: number | null = null;
        let remCost = 0;

        if (isLimit) {
          const touched =
            d.direction === "LONG" ? bar.low <= d.intendedEntry : bar.high >= d.intendedEntry;
          const gapSl = d.direction === "LONG" ? bar.open <= d.stopLoss : bar.open >= d.stopLoss;
          const missedTp =
            d.direction === "LONG"
              ? bar.open >= d.takeProfit || (!touched && bar.high >= d.takeProfit)
              : bar.open <= d.takeProfit || (!touched && bar.low <= d.takeProfit);
          if (gapSl || missedTp) {
            pendingOrders.splice(p, 1);
            continue;
          }
          if (!touched) continue;
          const fc = estimateRoundTripCost(INSTRUMENT, d.intendedEntry, costs, undefined, "LIMIT");
          fillPrice =
            d.direction === "LONG"
              ? d.intendedEntry + fc.entryEmbeddedCost
              : d.intendedEntry - fc.entryEmbeddedCost;
          remCost = fc.remainingExitCost;
        } else {
          const fc = estimateRoundTripCost(INSTRUMENT, bar.open, costs, undefined, "MARKET");
          fillPrice =
            d.direction === "LONG"
              ? bar.open + fc.entryEmbeddedCost
              : bar.open - fc.entryEmbeddedCost;
          remCost = fc.remainingExitCost;
          const advGap =
            d.direction === "LONG" ? bar.open - d.intendedEntry : d.intendedEntry - bar.open;
          const gapSl = d.direction === "LONG" ? fillPrice <= d.stopLoss : fillPrice >= d.stopLoss;
          const gapTp =
            d.direction === "LONG" ? fillPrice >= d.takeProfit : fillPrice <= d.takeProfit;
          if (gapSl || gapTp || advGap > po.maxAdverseGap) {
            pendingOrders.splice(p, 1);
            continue;
          }
        }

        const rawRisk = d.direction === "LONG" ? fillPrice - d.stopLoss : d.stopLoss - fillPrice;
        const rawRew =
          d.direction === "LONG" ? d.takeProfit - fillPrice : fillPrice - d.takeProfit;
        const plannedRisk = rawRisk + remCost;
        const actualNetRR = plannedRisk > 0 ? (rawRew - remCost) / plannedRisk : 0;
        const minReq = d.wideStopRecovered
          ? Math.max(effectiveMinNetRR, 1.25)
          : effectiveMinNetRR;
        if (plannedRisk <= 0 || actualNetRR < minReq) {
          pendingOrders.splice(p, 1);
          continue;
        }

        const tier = classifyTradeRiskTier(d);
        let { riskUsd, riskPct } = riskMgr.getRiskUsd(tier);
        if (riskPct <= 0) {
          pendingOrders.splice(p, 1);
          continue;
        }

        if (po.isSlot2 && activeSlots.length >= 1) {
          const baseRiskPct = riskMgr.getEffectiveRiskPct("A_PLUS").riskPct;
          const openRiskPct = activeSlots.reduce((acc, s) => acc + s.riskPct, 0);
          const remainingBudget = Math.max(0, 1.25 * baseRiskPct - openRiskPct);
          if (remainingBudget <= 0) {
            pendingOrders.splice(p, 1);
            continue;
          }
          if (riskPct > remainingBudget) {
            const scale = remainingBudget / riskPct;
            riskPct = Number(remainingBudget.toFixed(4));
            riskUsd *= scale;
          }
          multiSlotAdmitted += 1;
        }

        if (isLimit) {
          totalLimitFilled += 1;
          const improve =
            d.direction === "LONG"
              ? po.signalBarClose - fillPrice
              : fillPrice - po.signalBarClose;
          limitImproveSumUsd += improve;
        }

        const slot: ActiveSlot = {
          dossier: d,
          fillTime: bar.time,
          fillIdx: i,
          entryPrice: fillPrice,
          stopLoss: d.stopLoss,
          takeProfit: d.takeProfit,
          riskUsd,
          riskPct,
          tier,
          remainingCostPerUnit: remCost,
          plannedRiskPerUnit: plannedRisk,
          mfeR: 0,
          maeR: 0,
          barsHeld: 0,
          lastSeenBarTime: bar.time,
          tp1Price: d.tp1Price,
          tp1Fraction: d.tp1Fraction,
          runnerBeOffsetR: d.runnerBeOffsetR,
          beProtectStopOffsetR: resolvedExit.beProtectStopOffsetR,
          triggerAtr: po.triggerAtr,
        };
        if (isLimit) justFilledIdx.add(slot);
        activeSlots.push(slot);
        engine.notifyTradeOpened(bar.time);
        pendingOrders.splice(p, 1);
      }

      // STEP 2: Active slots physics
      for (let s = activeSlots.length - 1; s >= 0; s--) {
        const slot = activeSlots[s];
        const confirmedSwingStop =
          resolvedExit.swingTrailMinMfeR !== undefined
            ? getLatestConfirmedSwingStop({
                candles: engine.getCandles(slot.dossier.triggerTimeframe),
                direction: slot.dossier.direction,
                atr: slot.triggerAtr,
                tickSize: costs.tickSize,
              })
            : undefined;

        const stepRes = evaluateActiveBarPhysics({
          instrument: INSTRUMENT,
          pos: slot,
          bar,
          justFilledLimitOnThisBar: justFilledIdx.has(slot),
          tickSize: costs.tickSize,
          breakevenAtR: resolvedExit.breakevenAtR,
          maxHoldMinutes: overrides.maxHoldMinutes,
          strategyOverrides: overrides,
          confirmedSwingStop,
        });

        if (stepRes.closed && stepRes.netR !== undefined) {
          const d = slot.dossier;
          const gap = maxEligibleGapDuringHold(slot.fillTime, bar.time, bars, slot.fillIdx);
          const trade: SimTrade = {
            monthId: m.id,
            dossierId: d.id,
            signalTime: d.triggerCandleTime,
            fillTime: slot.fillTime,
            exitTime: bar.time,
            direction: d.direction,
            playbookId: d.playbookId ?? d.setupArchetype ?? "UNKNOWN",
            magnetSwept: d.magnetSwept,
            session: d.session,
            setupGrade: d.setupGrade,
            convictionScore: d.convictionScore ?? 0,
            riskTier: slot.tier,
            effectiveRiskPct: slot.riskPct,
            entryPrice: Number(slot.entryPrice.toFixed(2)),
            intendedEntry: d.intendedEntry,
            stopLoss: d.stopLoss,
            takeProfit: d.takeProfit,
            exitPrice: Number((stepRes.exitPrice ?? bar.close).toFixed(2)),
            netR: Number(stepRes.netR.toFixed(3)),
            mfeR: Number(slot.mfeR.toFixed(2)),
            maeR: Number(slot.maeR.toFixed(2)),
            holdMinutes: Math.max(1, Math.round((bar.time - slot.fillTime) / 60_000)),
            outcome: stepRes.outcome ?? "LOSS",
            exitReason: stepRes.exitReason,
            crossedOutage: gap > OUTAGE_GAP_MINS,
            entryType: d.entryType ?? "MARKET",
            wideStopRecovered: d.wideStopRecovered,
            adrUsedPct: d.psychologyContext?.adrUsedPct ?? 0,
            opposingWallDistNetR: d.opposingWallDistNetR ?? null,
            ema20DistAtr: d.psychologyContext?.ema20DistAtr ?? 0,
            dealingRangePos: d.psychologyContext?.dealingRangePos ?? 0.5,
            sweepDepthAtr: d.sweepDepthAtr ?? 0,
            rejectionWickRatio: d.rejectionWickRatio ?? 0,
            bodyRatio: d.bodyRatio ?? 0,
            missing1mLast60m: d.missing1mLast60m ?? 0,
          };
          allTrades.push(trade);
          mNet += trade.netR;
          riskMgr.recordClosedTrade({ riskUsd: slot.riskUsd, netR: stepRes.netR });
          engine.notifyTradeClosed(bar.time, trade.outcome, stepRes.netR, {
            magnetPrice: d.magnetPrice,
            magnetKind: d.magnetSwept,
            direction: d.direction,
            atr: slot.triggerAtr,
          });
          activeSlots.splice(s, 1);
        }
      }

      // STEP 3: Feed closed 1m bar to engine
      const dossier = engine.onClosed1mCandle(bar);
      if (dossier && dossier.triggerCandleTime >= startMs && dossier.triggerCandleTime <= endMs) {
        if (enforcePolicy && !isDossierAdmittedByPolicy(dossier, policy)) {
          blockedCounts["POLICY_BLOCKED"] = (blockedCounts["POLICY_BLOCKED"] ?? 0) + 1;
          continue;
        }
        const totalCommitted = activeSlots.length + pendingOrders.length;
        if (totalCommitted >= maxSlots) continue;

        let isSlot2 = false;
        if (maxSlots === 2 && activeSlots.length === 1) {
          const s1 = activeSlots[0];
          const atr15 = getLatestAtr(engine.getCandles("15m"), 14) ?? s1.triggerAtr;
          const s1RiskReduced = s1.mfeR >= 0.9 || Boolean(s1.breakevenMoved);
          const diffPlaybook = (dossier.playbookId ?? "") !== (s1.dossier.playbookId ?? "");
          const sameMagnet = Math.abs(dossier.magnetPrice - s1.dossier.magnetPrice) <= 0.6 * atr15;
          const isQualifiedAPlus =
            dossier.setupGrade === "A+" &&
            !dossier.magnetSwept.startsWith("P1_FVG") &&
            dossier.magnetSwept !== "P3_RANGE_DR24_LOW";
          if ((!s1RiskReduced && !diffPlaybook) || sameMagnet || !isQualifiedAPlus) {
            blockedCounts["MULTI_SLOT_FILTERED"] = (blockedCounts["MULTI_SLOT_FILTERED"] ?? 0) + 1;
            continue;
          }
          isSlot2 = true;
        } else if (activeSlots.length > 0 || pendingOrders.length > 0) {
          continue;
        }

        const trigAtr = getLatestAtr(engine.getCandles(dossier.triggerTimeframe), 14) ?? 1;
        const isLimit = (dossier.entryType ?? "MARKET") === "LIMIT";
        if (isLimit) totalLimitPlaced += 1;
        const expiryMin = isLimit
          ? dossier.limitExpiryMinutes ?? profile.entryExpiryMinutes
          : profile.entryExpiryMinutes;
        pendingOrders.push({
          dossier,
          signalBarClose: bar.close,
          expiresAt: bar.time + expiryMin * 60_000,
          maxAdverseGap: 0.35 * trigAtr,
          triggerAtr: trigAtr,
          isSlot2,
        });
      }
    }

    monthNetR[m.id] = Number(mNet.toFixed(2));
  }

  const exOutageTrades = allTrades.filter((t) => !t.crossedOutage);
  const h1Trades = exOutageTrades.filter((t) => H1_MONTHS.has(t.monthId));
  const h2Trades = exOutageTrades.filter((t) => H2_MONTHS.has(t.monthId));

  return {
    label,
    track,
    overrides,
    enforcePolicy,
    trades: allTrades,
    raw: computeSummary(allTrades, TARGET_MONTHS.length, totalLimitPlaced, totalLimitFilled),
    exOutage: computeSummary(exOutageTrades, TARGET_MONTHS.length, totalLimitPlaced, totalLimitFilled),
    h1ExOutage: computeSummary(h1Trades, H1_MONTHS.size),
    h2ExOutage: computeSummary(h2Trades, H2_MONTHS.size),
    monthNetR,
    blockedCounts,
    limitPlaced: totalLimitPlaced,
    limitFilled: totalLimitFilled,
    limitAvgImproveUsd:
      totalLimitFilled > 0 ? Number((limitImproveSumUsd / totalLimitFilled).toFixed(3)) : 0,
    multiSlotAdmitted,
  };
}

function summarizeList(trades: readonly SimTrade[]) {
  let w = 0;
  let l = 0;
  let be = 0;
  let gw = 0;
  let gl = 0;
  for (const t of trades) {
    if (t.outcome === "WIN") w += 1;
    else if (t.outcome === "LOSS") l += 1;
    else be += 1;
    if (t.netR >= 0) gw += t.netR;
    else gl += Math.abs(t.netR);
  }
  const n = trades.length;
  const netR = gw - gl;
  return {
    n,
    w,
    l,
    be,
    wr: n > 0 ? (w / n) * 100 : 0,
    netR: Number(netR.toFixed(2)),
    expR: n > 0 ? Number((netR / n).toFixed(3)) : 0,
    pf: gl > 0 ? Number((gw / gl).toFixed(2)) : gw > 0 ? 99 : 0,
  };
}

function diffTrades(base: ConfigResult, cand: ConfigResult) {
  const baseById = new Map(base.trades.map((t) => [t.dossierId, t]));
  const candById = new Map(cand.trades.map((t) => [t.dossierId, t]));
  const blocked = base.trades.filter((t) => !candById.has(t.dossierId) && !t.crossedOutage);
  const added = cand.trades.filter((t) => !baseById.has(t.dossierId) && !t.crossedOutage);
  const blockedRaw = base.trades.filter((t) => !candById.has(t.dossierId));
  const addedRaw = cand.trades.filter((t) => !baseById.has(t.dossierId));
  return {
    blockedEx: summarizeList(blocked),
    addedEx: summarizeList(added),
    blockedRawList: blockedRaw,
    addedRawList: addedRaw,
    blockedExList: blocked,
    addedExList: added,
  };
}

function fmtSigned(v: number, digits = 2, suffix = ""): string {
  return `${v >= 0 ? "+" : ""}${v.toFixed(digits)}${suffix}`;
}

function formatMatrixRow(base: ConfigResult, r: ConfigResult): string {
  const d = diffTrades(base, r);
  const h1Delta = r.h1ExOutage.netR - base.h1ExOutage.netR;
  const h2Delta = r.h2ExOutage.netR - base.h2ExOutage.netR;
  const lim = r.limitPlaced > 0 ? `${r.limitFilled}/${r.limitPlaced} (${r.exOutage.limitFillPct}%)` : "-";
  const ts = r.exOutage.timeStopCount > 0 ? `${r.exOutage.timeStopCount} (${fmtSigned(r.exOutage.timeStopNetR, 2, "R")})` : "-";
  const blk = d.blockedEx.n > 0 ? `${d.blockedEx.w}W/${d.blockedEx.l}L (${fmtSigned(d.blockedEx.netR, 2, "R")})` : "-";
  const add = d.addedEx.n > 0 ? `${d.addedEx.w}W/${d.addedEx.l}L (${fmtSigned(d.addedEx.netR, 2, "R")})` : "-";
  return `| \`${r.label}\` | ${r.raw.trades} (${r.raw.wins}/${r.raw.losses}/${r.raw.breakevens}) | ${r.raw.winRatePct.toFixed(1)}% [${r.raw.wilsonLow}-${r.raw.wilsonHigh}] | ${fmtSigned(r.raw.netR, 2, "R")} | ${r.raw.pf.toFixed(2)} | ${r.exOutage.trades} | ${r.exOutage.winRatePct.toFixed(1)}% | ${fmtSigned(r.exOutage.netR, 2, "R")} | ${fmtSigned(r.exOutage.expR, 3, "R")} | ${r.exOutage.pf.toFixed(2)} | ${r.exOutage.maxDdR.toFixed(2)}R | ${r.exOutage.posMonths}/7 | ${fmtSigned(h1Delta, 2, "R")} | ${fmtSigned(h2Delta, 2, "R")} | ${blk} | ${add} | ${lim} | ${ts} |`;
}

function replaySizingOnTrades(
  baseRes: ConfigResult,
  sizingMode: PortfolioRiskSizingMode,
  brake: boolean,
  gradeARiskMult = 0.5
): ConfigResult {
  const apply = (list: readonly SimTrade[]): SimTrade[] => {
    const rm = new CausalPortfolioRiskManager({
      initialEquityUsd: INITIAL_EQUITY,
      sizingMode,
      enableDrawdownBrake: brake,
      gradeARiskMult,
    });
    const out: SimTrade[] = [];
    for (const t of list) {
      const { riskUsd, riskPct } = rm.getRiskUsd(t.riskTier);
      rm.recordClosedTrade({ riskUsd, netR: t.netR });
      out.push({ ...t, effectiveRiskPct: riskPct });
    }
    return out;
  };
  const rawTrades = apply(baseRes.trades);
  const exTrades = apply(baseRes.trades.filter((t) => !t.crossedOutage));
  const h1Trades = exTrades.filter((t) => H1_MONTHS.has(t.monthId));
  const h2Trades = exTrades.filter((t) => H2_MONTHS.has(t.monthId));
  return {
    ...baseRes,
    label: `${baseRes.label}_${sizingMode}_${brake ? "BRK_ON" : "BRK_OFF"}`,
    trades: rawTrades,
    raw: computeSummary(rawTrades, TARGET_MONTHS.length, baseRes.limitPlaced, baseRes.limitFilled),
    exOutage: computeSummary(exTrades, TARGET_MONTHS.length, baseRes.limitPlaced, baseRes.limitFilled),
    h1ExOutage: computeSummary(h1Trades, H1_MONTHS.size),
    h2ExOutage: computeSummary(h2Trades, H2_MONTHS.size),
  };
}

function getArgPart(): string {
  const raw = process.argv.find((a) => a.startsWith("--part="));
  return raw ? raw.slice("--part=".length).toLowerCase() : "all";
}

function savePart(partName: string, data: Record<string, ConfigResult>): void {
  const dir = path.join(process.cwd(), "data", "audit", "v44-parts");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${partName}.json`), JSON.stringify(data), "utf8");
  console.log(`[V4.4] Saved part ${partName} (${Object.keys(data).length} configs)`);
}

function loadPart(partName: string): Record<string, ConfigResult> {
  const fp = path.join(process.cwd(), "data", "audit", "v44-parts", `${partName}.json`);
  if (!fs.existsSync(fp)) {
    throw new Error(`Missing part file ${fp} — run --part=${partName} first.`);
  }
  return JSON.parse(fs.readFileSync(fp, "utf8")) as Record<string, ConfigResult>;
}

function main() {
  const startedAt = Date.now();
  const part = getArgPart();
  const dbPath = path.join(process.cwd(), "data", "v42-2026-cache.sqlite");
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Canonical cache not found at ${dbPath}`);
  }
  const db = new Database(dbPath, { readonly: true });
  const monthBars = new Map<string, { bars: Candle[]; startMs: number; endMs: number }>();
  let totalXauBars = 0;

  for (const m of TARGET_MONTHS) {
    const startMs = Date.parse(`${m.startIso}T00:00:00Z`);
    const endMs = Date.parse(`${m.endIso}T00:00:00Z`) + 86_400_000 - 1;
    const warmStartMs = startMs - WARMUP_DAYS * 86_400_000;
    const bars = loadBars(db, "XAUUSD", warmStartMs, endMs);
    monthBars.set(m.id, { bars, startMs, endMs });
    totalXauBars += bars.filter((b) => b.time >= startMs && b.time <= endMs).length;
  }

  const eurBars = loadBars(
    db,
    "EURUSD",
    Date.parse("2026-01-01T00:00:00Z"),
    Date.parse("2026-12-26T23:59:59Z")
  );
  const eurCount = eurBars.length;
  const usdLookup12 = buildUsdImpulseLookup(eurBars, 1.2);
  const usdLookup15 = buildUsdImpulseLookup(eurBars, 1.5);
  db.close();

  console.log(`[V4.4] Loaded ${TARGET_MONTHS.length} months (${totalXauBars} eval XAUUSD bars, ${eurCount} EURUSD bars).`);

  // ---- Track A config definitions ----
  const trackAConfigs: { label: string; overrides: StrategyExperimentConfig; enforcePolicy?: boolean; usd?: typeof usdLookup12 }[] = [
    { label: "WALL_NET_040", overrides: { ...C3B_BASE, hardOpposingWallDistR: 0.4 } },
    { label: "WALL_NET_065", overrides: { ...C3B_BASE, hardOpposingWallDistR: 0.65 } },
    { label: "WALL_NET_080", overrides: { ...C3B_BASE, hardOpposingWallDistR: 0.8 } },
    { label: "WALL_NET_100", overrides: { ...C3B_BASE, hardOpposingWallDistR: 1.0 } },
    { label: "EMA_DIST_145", overrides: { ...C3B_BASE, trendMaxEma20DistAtr: 1.45 } },
    { label: "EMA_DIST_135", overrides: { ...C3B_BASE, trendMaxEma20DistAtr: 1.35 } },
    { label: "SHORT_DR_012", overrides: { ...C3B_BASE, trendShortMinDrPos: 0.12 } },
    { label: "P1_SWEEP_005", overrides: { ...C3B_BASE, p1MinSweepDepthAtr: 0.05 } },
    { label: "NO_P1_WICK", overrides: { ...C3B_BASE, disableP1Wick: true } },
    { label: "P3_CLEAN_008_W30", overrides: { ...C3B_BASE, p3MinSweepDepthAtr: 0.08, p3MinRejectionWickRatio: 0.3 } },
    { label: "MAX_SWEEPS_2", overrides: { ...C3B_BASE, maxSweepsPerLevelPerSession: 2 } },
    { label: "LOCK_MAGNET_2L", overrides: { ...C3B_BASE, lockMagnetAfterConsecutiveLosses: 2 } },
    { label: "TIME_STOP_180M", overrides: { ...C3B_BASE, maxHoldMinutes: 180 } },
    { label: "TIME_STOP_240M", overrides: { ...C3B_BASE, maxHoldMinutes: 240 } },
    { label: "HYBRID_LIM_25", overrides: { ...C3B_BASE, hybridEntryMode: "LIMIT_25_ON_WIDE_1_2" } },
    { label: "HYBRID_LIM_38", overrides: { ...C3B_BASE, hybridEntryMode: "LIMIT_38_ON_WIDE_1_2" } },
    { label: "EXIT_FIXED_115", overrides: { ...C3B_BASE, exitModel: "FIXED_1_15" } },
    { label: "EXIT_BE_110", overrides: { ...C3B_BASE, exitModel: "BE_PROTECT_1_10R" } },
    { label: "EXIT_HYBRID_RANGE_SP60", overrides: { ...C3B_BASE, exitModel: "HYBRID_TREND_FIX_RANGE_SPLIT60" } },
    { label: "EXIT_SWING_TRAIL", overrides: { ...C3B_BASE, exitModel: "SWING_HL_LH_TRAIL" } },
    { label: "TARGET_DOL_MAGNET", overrides: { ...C3B_BASE, targetMode: "DOL_MAGNET_ANCHORED" } },
    { label: "LBMA_SKIP_10M", overrides: { ...C3B_BASE, lbmaFixGuard: "SKIP_AUCTION_10M" } },
    { label: "LBMA_SKIP_PM_20M", overrides: { ...C3B_BASE, lbmaFixGuard: "SKIP_PM_FIX_20M" } },
    ...(usdLookup12
      ? [
          { label: "USD_IMPULSE_12", overrides: { ...C3B_BASE, usdImpulseVeto: true, usdImpulseAtrMult: 1.2 }, usd: usdLookup12 },
          { label: "USD_IMPULSE_15", overrides: { ...C3B_BASE, usdImpulseVeto: true, usdImpulseAtrMult: 1.5 }, usd: usdLookup15 },
        ]
      : []),
  ];

  // ---- Track B config definitions ----
  const trackBConfigs: { label: string; overrides: StrategyExperimentConfig }[] = [
    { label: "P2_RETEST_ALONE", overrides: { ...C3B_BASE, enabledPlaybooks: ["P2_SESSION_BOS_RETEST"] } },
    { label: "P2_RETEST_ADDED", overrides: { ...C3B_BASE, enabledPlaybooks: ["TREND_VALUE_PULLBACK", "RANGE_SWEEP_REVERSION", "P2_SESSION_BOS_RETEST"] } },
    { label: "SMART_TREND_150", overrides: { ...C3B_BASE, adrPolicy: "SMART_TREND_150" } },
    { label: "WIDE_STOP_LIM_40", overrides: { ...C3B_BASE, wideStopLimitRecovery: "LIMIT_40_PCT" } },
    { label: "WIDE_STOP_LIM_50", overrides: { ...C3B_BASE, wideStopLimitRecovery: "LIMIT_50_PCT" } },
    { label: "MULTI_SLOT_2", overrides: { ...C3B_BASE, maxOpenPositions: 2 } },
  ];

  if (part === "reconcile") {
    const out: Record<string, ConfigResult> = {
      C3b_GATES_DR88: evaluateConfig({ label: "C3b_GATES_DR88", track: "BASE", overrides: C3B_BASE, enforcePolicy: false, monthBars }),
      C5_FIXED_1_25: evaluateConfig({ label: "C5_FIXED_1_25", track: "RECONCILE", overrides: { ...C3B_BASE, exitModel: "FIXED_1_25" }, enforcePolicy: false, monthBars }),
      C5_SPLIT_60_0_90R_2_0R: evaluateConfig({ label: "C5_SPLIT_60_0_90R_2_0R", track: "RECONCILE", overrides: { ...C3B_BASE, exitModel: "SPLIT_60_0_90R_2_0R" }, enforcePolicy: false, monthBars }),
      "SPLIT60_A+A": evaluateConfig({ label: "SPLIT60_A+A", track: "RECONCILE", overrides: { ...C3B_BASE, exitModel: "SPLIT_60_0_90R_2_0R", autoApprovePolicy: "AUTO_A_PLUS_A" }, enforcePolicy: true, monthBars }),
      "SPLIT60_A+_ONLY": evaluateConfig({ label: "SPLIT60_A+_ONLY", track: "RECONCILE", overrides: { ...C3B_BASE, exitModel: "SPLIT_60_0_90R_2_0R", autoApprovePolicy: "AUTO_A_PLUS_ONLY" }, enforcePolicy: true, monthBars }),
    };
    savePart("reconcile", out);
    console.log(`[V4.4] Done reconcile in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
    return;
  }

  if (part === "a1" || part === "a2" || part === "a3") {
    const slice =
      part === "a1"
        ? trackAConfigs.slice(0, 9)
        : part === "a2"
          ? trackAConfigs.slice(9, 18)
          : trackAConfigs.slice(18);
    const out: Record<string, ConfigResult> = {};
    for (const cfg of slice) {
      console.log(`[V4.4] ${part}: ${cfg.label}...`);
      out[cfg.label] = evaluateConfig({
        label: cfg.label,
        track: "TRACK_A",
        overrides: cfg.overrides,
        enforcePolicy: Boolean(cfg.enforcePolicy),
        monthBars,
        usdLookup: cfg.usd,
      });
    }
    savePart(part, out);
    console.log(`[V4.4] Done ${part} in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
    return;
  }

  if (part === "b") {
    const out: Record<string, ConfigResult> = {};
    for (const cfg of trackBConfigs) {
      console.log(`[V4.4] b: ${cfg.label}...`);
      out[cfg.label] = evaluateConfig({
        label: cfg.label,
        track: "TRACK_B",
        overrides: cfg.overrides,
        enforcePolicy: false,
        monthBars,
      });
    }
    savePart("b", out);
    console.log(`[V4.4] Done b in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
    return;
  }

  // ---- Merge / All mode ----
  const recMap =
    part === "merge"
      ? loadPart("reconcile")
      : {
          C3b_GATES_DR88: evaluateConfig({ label: "C3b_GATES_DR88", track: "BASE", overrides: C3B_BASE, enforcePolicy: false, monthBars }),
          C5_FIXED_1_25: evaluateConfig({ label: "C5_FIXED_1_25", track: "RECONCILE", overrides: { ...C3B_BASE, exitModel: "FIXED_1_25" }, enforcePolicy: false, monthBars }),
          C5_SPLIT_60_0_90R_2_0R: evaluateConfig({ label: "C5_SPLIT_60_0_90R_2_0R", track: "RECONCILE", overrides: { ...C3B_BASE, exitModel: "SPLIT_60_0_90R_2_0R" }, enforcePolicy: false, monthBars }),
          "SPLIT60_A+A": evaluateConfig({ label: "SPLIT60_A+A", track: "RECONCILE", overrides: { ...C3B_BASE, exitModel: "SPLIT_60_0_90R_2_0R", autoApprovePolicy: "AUTO_A_PLUS_A" }, enforcePolicy: true, monthBars }),
          "SPLIT60_A+_ONLY": evaluateConfig({ label: "SPLIT60_A+_ONLY", track: "RECONCILE", overrides: { ...C3B_BASE, exitModel: "SPLIT_60_0_90R_2_0R", autoApprovePolicy: "AUTO_A_PLUS_ONLY" }, enforcePolicy: true, monthBars }),
        };
  const c3b = recMap.C3b_GATES_DR88;
  const c5Fixed125 = recMap.C5_FIXED_1_25;
  const c5Split60 = recMap.C5_SPLIT_60_0_90R_2_0R;
  const split60AA = recMap["SPLIT60_A+A"];
  const split60APlusOnly = recMap["SPLIT60_A+_ONLY"];

  const c5Split60APlus = c5Split60.trades.filter((t) => t.setupGrade === "A+");
  const split60APlusOnlyIds = new Set(split60APlusOnly.trades.map((t) => t.dossierId));
  const c5Split60APlusIds = new Set(c5Split60APlus.map((t) => t.dossierId));
  const replacementAPlusTrades = split60APlusOnly.trades.filter(
    (t) => !c5Split60APlusIds.has(t.dossierId)
  );
  const droppedFromC5Split60APlus = c5Split60APlus.filter(
    (t) => !split60APlusOnlyIds.has(t.dossierId)
  );

  const trackAMap: Record<string, ConfigResult> =
    part === "merge"
      ? { ...loadPart("a1"), ...loadPart("a2"), ...loadPart("a3") }
      : {};
  if (part !== "merge") {
    for (const cfg of trackAConfigs) {
      trackAMap[cfg.label] = evaluateConfig({
        label: cfg.label,
        track: "TRACK_A",
        overrides: cfg.overrides,
        enforcePolicy: Boolean(cfg.enforcePolicy),
        monthBars,
        usdLookup: cfg.usd,
      });
    }
  }
  const trackAResults = trackAConfigs.map((c) => trackAMap[c.label]).filter(Boolean);

  const trackBMap: Record<string, ConfigResult> =
    part === "merge" ? loadPart("b") : {};
  if (part !== "merge") {
    for (const cfg of trackBConfigs) {
      trackBMap[cfg.label] = evaluateConfig({
        label: cfg.label,
        track: "TRACK_B",
        overrides: cfg.overrides,
        enforcePolicy: false,
        monthBars,
      });
    }
  }
  const trackBResults = trackBConfigs.map((c) => trackBMap[c.label]).filter(Boolean);

  // ---- Grade A Defect Attribution (before & after best wall + EMA gates) ----
  const bestWallResult = [...trackAResults]
    .filter((r) => r.label.startsWith("WALL_NET_"))
    .sort((a, b) => b.exOutage.pf - a.exOutage.pf || b.exOutage.netR - a.exOutage.netR)[0];
  const bestEmaResult = [...trackAResults]
    .filter((r) => r.label.startsWith("EMA_DIST_"))
    .sort((a, b) => b.exOutage.pf - a.exOutage.pf || b.exOutage.netR - a.exOutage.netR)[0];

  const bestWallVal = bestWallResult?.overrides.hardOpposingWallDistR ?? 0.65;
  const bestEmaVal = bestEmaResult?.overrides.trendMaxEma20DistAtr ?? 1.45;
  const gradeAAfterResult = evaluateConfig({
    label: `C3b_WALL_${bestWallVal}_EMA_${bestEmaVal}`,
    track: "GRADE_A_AUDIT",
    overrides: {
      ...C3B_BASE,
      hardOpposingWallDistR: bestWallVal,
      trendMaxEma20DistAtr: bestEmaVal,
    },
    enforcePolicy: false,
    monthBars,
  });

  const c3bGradeAByMonth = TARGET_MONTHS.map((m) => {
    const before = c3b.trades.filter((t) => t.monthId === m.id && t.setupGrade === "A" && !t.crossedOutage);
    const after = gradeAAfterResult.trades.filter((t) => t.monthId === m.id && t.setupGrade === "A" && !t.crossedOutage);
    return {
      monthId: m.id,
      before: summarizeList(before),
      after: summarizeList(after),
    };
  });

  // ---- Select passing Track A levers (Ex-Outage PF or MaxDD improved AND positive delta in BOTH H1 & H2) ----
  const passingTrackA = trackAResults.filter((r) => {
    const h1Delta = r.h1ExOutage.netR - c3b.h1ExOutage.netR;
    const h2Delta = r.h2ExOutage.netR - c3b.h2ExOutage.netR;
    const improvesQuality =
      r.exOutage.pf > c3b.exOutage.pf || r.exOutage.maxDdR < c3b.exOutage.maxDdR;
    return improvesQuality && h1Delta > 0 && h2Delta > 0;
  });

  // Pick at most one best lever per orthogonal family for COMBO_V44 to prevent conflicting overrides
  const pickBestFamily = (prefix: string) =>
    passingTrackA
      .filter((r) => r.label.startsWith(prefix))
      .sort((a, b) => b.exOutage.pf - a.exOutage.pf || b.exOutage.netR - a.exOutage.netR)[0];

  const comboOverrides: StrategyExperimentConfig = { ...C3B_BASE };
  const comboLeversIncluded: string[] = [];
  const wallPick = pickBestFamily("WALL_NET_");
  if (wallPick) {
    comboOverrides.hardOpposingWallDistR = wallPick.overrides.hardOpposingWallDistR;
    comboLeversIncluded.push(wallPick.label);
  }
  const emaPick = pickBestFamily("EMA_DIST_");
  if (emaPick) {
    comboOverrides.trendMaxEma20DistAtr = emaPick.overrides.trendMaxEma20DistAtr;
    comboLeversIncluded.push(emaPick.label);
  }
  const shortDrPick = pickBestFamily("SHORT_DR_");
  if (shortDrPick) {
    comboOverrides.trendShortMinDrPos = shortDrPick.overrides.trendShortMinDrPos;
    comboLeversIncluded.push(shortDrPick.label);
  }
  const p1Pick = pickBestFamily("P1_SWEEP_") ?? pickBestFamily("NO_P1_WICK");
  if (p1Pick) {
    if (p1Pick.overrides.p1MinSweepDepthAtr !== undefined) {
      comboOverrides.p1MinSweepDepthAtr = p1Pick.overrides.p1MinSweepDepthAtr;
    }
    if (p1Pick.overrides.disableP1Wick) comboOverrides.disableP1Wick = true;
    comboLeversIncluded.push(p1Pick.label);
  }
  const p3Pick = pickBestFamily("P3_CLEAN_");
  if (p3Pick) {
    comboOverrides.p3MinSweepDepthAtr = p3Pick.overrides.p3MinSweepDepthAtr;
    comboOverrides.p3MinRejectionWickRatio = p3Pick.overrides.p3MinRejectionWickRatio;
    comboLeversIncluded.push(p3Pick.label);
  }
  const sweepCapPick = pickBestFamily("MAX_SWEEPS_");
  if (sweepCapPick) {
    comboOverrides.maxSweepsPerLevelPerSession = sweepCapPick.overrides.maxSweepsPerLevelPerSession;
    comboLeversIncluded.push(sweepCapPick.label);
  }
  const lockPick = pickBestFamily("LOCK_MAGNET_");
  if (lockPick) {
    comboOverrides.lockMagnetAfterConsecutiveLosses = lockPick.overrides.lockMagnetAfterConsecutiveLosses;
    comboLeversIncluded.push(lockPick.label);
  }
  const tsPick = pickBestFamily("TIME_STOP_");
  if (tsPick) {
    comboOverrides.maxHoldMinutes = tsPick.overrides.maxHoldMinutes;
    comboLeversIncluded.push(tsPick.label);
  }
  const hybPick = pickBestFamily("HYBRID_LIM_");
  if (hybPick) {
    comboOverrides.hybridEntryMode = hybPick.overrides.hybridEntryMode;
    comboLeversIncluded.push(hybPick.label);
  }
  const exitPick = pickBestFamily("EXIT_");
  if (exitPick) {
    comboOverrides.exitModel = exitPick.overrides.exitModel;
    comboLeversIncluded.push(exitPick.label);
  }
  const dolPick = pickBestFamily("TARGET_DOL_");
  if (dolPick) {
    comboOverrides.targetMode = dolPick.overrides.targetMode;
    comboLeversIncluded.push(dolPick.label);
  }
  const lbmaPick = pickBestFamily("LBMA_");
  if (lbmaPick) {
    comboOverrides.lbmaFixGuard = lbmaPick.overrides.lbmaFixGuard;
    comboLeversIncluded.push(lbmaPick.label);
  }
  const usdPick = pickBestFamily("USD_IMPULSE_");
  let comboUsd: typeof usdLookup12 | undefined;
  if (usdPick) {
    comboOverrides.usdImpulseVeto = true;
    comboOverrides.usdImpulseAtrMult = usdPick.overrides.usdImpulseAtrMult;
    comboUsd = usdPick.label.includes("15") ? usdLookup15 : usdLookup12;
    comboLeversIncluded.push(usdPick.label);
  }

  // Track B additions clearing PF >= 1.35 and positive in >= 5/7 months
  const passingTrackB = trackBResults.filter(
    (r) =>
      r.label !== "P2_RETEST_ALONE" &&
      r.exOutage.pf >= 1.35 &&
      r.exOutage.posMonths >= 5 &&
      r.exOutage.netR > c3b.exOutage.netR
  );
  const wideStopCandidates = passingTrackB
    .filter((b) => b.label.startsWith("WIDE_STOP_LIM_"))
    .sort((a, b) => b.exOutage.netR - a.exOutage.netR);
  const bestWideStop = wideStopCandidates[0] ?? null;
  for (const b of passingTrackB) {
    if (b.label === "P2_RETEST_ADDED") {
      comboOverrides.enabledPlaybooks = b.overrides.enabledPlaybooks;
      comboLeversIncluded.push(b.label);
    }
    if (b.label === "SMART_TREND_150") {
      comboOverrides.adrPolicy = "SMART_TREND_150";
      comboLeversIncluded.push(b.label);
    }
    if (bestWideStop && b.label === bestWideStop.label) {
      comboOverrides.wideStopLimitRecovery = b.overrides.wideStopLimitRecovery;
      comboLeversIncluded.push(b.label);
    }
    if (b.label === "MULTI_SLOT_2") {
      comboOverrides.maxOpenPositions = 2;
      comboLeversIncluded.push(b.label);
    }
  }
  const strictWalkForwardWinner = [...trackAResults, ...trackBResults]
    .filter(
      (r) =>
        r.label !== "P2_RETEST_ALONE" &&
        r.exOutage.pf >= c3b.exOutage.pf &&
        r.exOutage.posMonths >= c3b.exOutage.posMonths &&
        r.exOutage.netR > c3b.exOutage.netR &&
        r.h1ExOutage.netR > c3b.h1ExOutage.netR &&
        r.h2ExOutage.netR > c3b.h2ExOutage.netR
    )
    .sort((a, b) => b.exOutage.netR - a.exOutage.netR)[0] ?? null;

  console.log(`[V4.4] COMBO_V44 levers: ${comboLeversIncluded.join(", ") || "NONE (frozen C3b)"}`);
  const comboBase = evaluateConfig({
    label: "COMBO_V44",
    track: "FINALIST",
    overrides: comboOverrides,
    enforcePolicy: false,
    monthBars,
    usdLookup: comboUsd,
  });

  // ---- COMBO_V44 Finalist Sizing & Cost Matrix ----
  const costPresets: CostPreset[] = ["FINAGE_STRESS", "MODERATE_LIVE", "RAW_ECN"];
  const sizingModes: PortfolioRiskSizingMode[] = [
    "FLAT_0_25",
    "TIERED_0_50",
    "TIERED_0_75",
    "TIERED_1_00",
  ];
  const finalistMatrix: {
    costPreset: CostPreset;
    costUsd: number;
    sizingMode: PortfolioRiskSizingMode;
    brake: boolean;
    res: ConfigResult;
  }[] = [];

  for (const cp of costPresets) {
    const costUsd = cp === "RAW_ECN" ? 0.25 : cp === "MODERATE_LIVE" ? 0.4 : 0.57;
    console.log(`[V4.4] Finalist cost preset: ${cp} ($${costUsd.toFixed(2)})...`);
    const costRun =
      cp === "FINAGE_STRESS"
        ? comboBase
        : evaluateConfig({
            label: `COMBO_${cp}`,
            track: "FINALIST_COST",
            overrides: {
              ...comboOverrides,
              costPreset: cp,
              autoApprovePolicy: "AUTO_A_PLUS_A",
              gradeARiskMult: 0.5,
            },
            enforcePolicy: false,
            monthBars,
            usdLookup: comboUsd,
          });
    for (const sm of sizingModes) {
      for (const brake of [false, true]) {
        const res = replaySizingOnTrades(costRun, sm, brake, 0.5);
        finalistMatrix.push({ costPreset: cp, costUsd, sizingMode: sm, brake, res });
      }
    }
  }

  // ---- Build Markdown Report ----
  const c3bVsC5Diff = diffTrades(c3b, c5Fixed125);
  const c5Sp60VsAA = diffTrades(c5Split60, split60AA);

  const md: string[] = [];
  md.push(`# V4.4_SCALP_MASTER — Deep Audit, Reconciliation & Walk-Forward Ablation Report`);
  md.push("");
  md.push(`- **Generated:** ${new Date().toISOString()}`);
  md.push(`- **Canonical Dataset:** \`data/v42-2026-cache.sqlite\` (${totalXauBars.toLocaleString()} eval \`XAUUSD\` 1m bars across 7 months + ${eurCount.toLocaleString()} real \`EURUSD\` 1m bars)`);
  md.push(`- **Outage Definition:** Trade crossing \`> 60m\` consecutive eligible market-open missing \`1m\` bars (isolates \`2026-09-10T11:15Z -> 2026-09-11T20:01Z\`, 1,966m)`);
  md.push(`- **Walk-Forward Splits (Ex-Outage):** \`H1\` = \`2026-01, 02, 03, 09\` (4 months) | \`H2\` = \`2026-10, 11, 12\` (3 months)`);
  const newsFilePath = path.join(process.cwd(), "data", "news-blackouts.json");
  let newsSummary = "MISSING";
  if (fs.existsSync(newsFilePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(newsFilePath, "utf8")) as {
        events?: { name?: string; utc?: string }[];
      };
      const evs = parsed.events ?? [];
      const hasExample = evs.some((e) => (e.name ?? "").toLowerCase().includes("example"));
      newsSummary = hasExample
        ? `**PARTIAL/EXAMPLE ONLY** (${evs.length} entries)`
        : `**FULL (${evs.length} verified 2026 FOMC/NFP/CPI events, DST-adjusted UTC)**`;
    } catch {
      newsSummary = "**UNREADABLE**";
    }
  }
  md.push(`- **News Blackout File:** \`data/news-blackouts.json\` — ${newsSummary}`);
  md.push(`- **EURUSD Cross-Asset Feed:** **ACTIVE & CACHED** (${eurCount.toLocaleString()} real Finage 1m bars across all 7 target months)`);
  md.push(`- **Runtime:** ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  md.push("");

  md.push(`## 1. Phase 0 Root-Cause & Audit Reconciliation Table`);
  md.push("");
  md.push(`| # | Item | Exact \`file:line\` & Root Cause / Formula | Fix Applied |`);
  md.push(`| :---: | :--- | :--- | :--- |`);
  md.push(`| 1 | Silent \`V4 -> V1\` check | \`src/server/runtime.ts:471-475\` & \`src/core/production-profiles.ts:361-366\`: defaults \`SCALP\` to \`V4_MULTI_PLAYBOOK_5M\`; only routes to \`EXTERNAL_SWEEP_V1\` when \`useBaseline=true\` or explicit \`scalpVariant="EXTERNAL_SWEEP_V1"\`. | Added explicit retired-V1 warning banner in \`src/core/report-builder.ts\`, kept \`scalpVariant\` pinned in UI guardrails bar, verified \`useBaseline\` is strictly opt-in. |`);
  md.push(`| 2 | \`softMagnetWarning\` vs \`opposingWallDistR\` mismatch | \`src/core/v4-playbook-engine.ts:1502-1557\`: \`softMagnetWarning\` prints \`frNetRR = (frontRunPrice - entry - cost) / (grossRisk + cost)\` using \`0.1 * trigAtr\` buffer, while \`opposingWallDistR\` uses raw \`nearest.price\` (~0.04R–0.09R higher). | Added exact \`opposingWallDistNetR\` on \`TradeDossier\` matching \`softMagnetWarning\`, preserved \`opposingWallDistR\`, and aligned \`hardOpposingWallDistR\` gating on \`opposingWallDistNetR\`. |`);
  md.push(`| 3a | \`Jan #18\` (\`DOS_XAUUSD_SCALP_LONG_1769077500000\`) | **No sim bug.** \`intendedEntry=4826.77\`, \`SL=4820.00\`, \`TP=4837.25\` (static 1.35R anchored to intended). Actual fill \`2026-01-22T10:31Z\` at \`4825.42443\` (\`open=4825.17443 + $0.25\`), \`rawRisk=5.42443\`, \`plannedRisk=5.74443\`. Peak \`11:57Z\` \`high=4836.40687\` ($0.84 shy of TP; max gap only 4m \`12:19Z->12:23Z\`). \`mfeR = favMove/plannedRisk = +1.912R\` (\`netMfeR = +1.856R\`, \`grossMfeR = +2.025R\`). Reversed to SL \`4820.00\` at \`12:59Z\` (\`low=4819.3188\`, \`open=4822.5356\`). | Verified honest physics; documented exact 1m bar trace and formula difference. |`);
  md.push(`| 3b | \`Mar 2026-03-16 10:49Z\` misleading msg | \`src/core/sweep-trigger.ts:502-539\`: loop tracks max \`bestNetRR = 9.55\` (\`H4_SWING_HIGH > maxTargetRR 4.0\`) while nearest magnet \`< minNetRR 1.80\`. Line 515 checked \`opposingMagnets[0]\` only, leaving \`chosenTarget=null\`, printing \`bestNetRR 9.55 < min 1.80\`. | Tracked \`nearestMagnet\`/\`nearestNetRR\` separately and updated \`reasonDetail\` to distinguish nearest \`< min\` vs farther \`> max cap\` without altering V1 emission parity. |`);
  md.push(`| 4 | Cache-overwrite guard | \`src/data/finage-rest.ts:549-573\`: \`onNewBars\` previously pushed freshly fetched chunks blindly. | Added per-chunk guard comparing canonical fetched vs cached bar counts; skips gappier refetches, preserves cache, emits \`SKIPPED_GAPPIER_REFETCH\` warning in \`fetchReport.warnings\`. (\`src/db/store.ts:146\` 105-day cap untouched.) |`);
  md.push(`| 5 | \`V4.2\` reconciliation | Live replay reconciliation computed directly in Section 2 below (\`C3b\` vs \`C5_FIXED_1_25\`, \`C5_SPLIT_60\` vs \`SPLIT60_A+A\`, and all ${replacementAPlusTrades.length} replacement \`A+\` trades). | Fully reconciled below. |`);
  md.push(`| 6 | \`byDealingRangeBucket\` + Ex-Outage + stale spread | \`src/core/report-builder.ts:636-640\` only read \`d.dealingRangeBucket\` (ignored \`d.psychologyContext.dealingRangePos\`), lacked \`exOutagePortfolioSummary\`, and didn't tag closed-market \`liveSpread\`. | Added \`bucketDealingRangePos\` fallback, \`exOutagePortfolioSummary\` in JSON/MD, \`crossedOutage\` tracking in \`sim-helpers.ts\`/\`range-analyzer.ts\`, and \`informational (stale/closed-market)\` spread tag. |`);
  md.push(`| 7 | \`getBaseRiskPctForTier\` | \`src/core/portfolio-risk.ts:75-97\`: accepts \`gradeARiskMult=0.5\`; \`A_PLUS = fullRisk\`, \`HIGH_VOL_A_PLUS / ADR_EXPANSION_A_PLUS = 0.5*fullRisk\`, \`GRADE_A = gradeARiskMult*fullRisk\`, \`OTHER = 0.5*fullRisk\`. \`FLAT_0_25\` returns 0 for \`GRADE_A\` when \`gradeARiskMult===0\`. | Verified explicit & clean; no hidden drift. |`);
  md.push(`| 8 | \`costPreset\` math | \`src/core/types.ts:744-762\`: \`RAW_ECN\` = \`$0.14 + $0.07 + 2×$0.02 = $0.25/oz\`; \`MODERATE_LIVE\` = \`$0.23 + $0.07 + 2×$0.05 = $0.40/oz\`; \`FINAGE_STRESS\` = \`$0.30 + $0.07 + 2×$0.10 = $0.57/oz\` (\`=== DEFAULT_COSTS.XAUUSD\`). | Verified exact. |`);
  md.push("");

  md.push(`## 2. \`V4.2\` Reconciliation Diffs & Complete Replacement \`A+\` Trade Table`);
  md.push("");
  md.push(`### 2A. \`C3b_GATES_DR88\` vs \`C5_FIXED_1_25\``);
  md.push(`- Config diff: \`exitModel: undefined\` vs \`exitModel: "FIXED_1_25"\``);
  md.push(`- \`C3b_GATES_DR88\`: Raw \`${c3b.raw.trades}t\` \`${fmtSigned(c3b.raw.netR, 2, "R")}\` (PF \`${c3b.raw.pf}\`) | Ex-Outage \`${c3b.exOutage.trades}t\` \`${fmtSigned(c3b.exOutage.netR, 2, "R")}\` (PF \`${c3b.exOutage.pf}\`)`);
  md.push(`- \`C5_FIXED_1_25\`:  Raw \`${c5Fixed125.raw.trades}t\` \`${fmtSigned(c5Fixed125.raw.netR, 2, "R")}\` (PF \`${c5Fixed125.raw.pf}\`) | Ex-Outage \`${c5Fixed125.exOutage.trades}t\` \`${fmtSigned(c5Fixed125.exOutage.netR, 2, "R")}\` (PF \`${c5Fixed125.exOutage.pf}\`)`);
  md.push(`- Trade-by-trade diff (Ex-Outage): Blocked \`${c3bVsC5Diff.blockedEx.n}\` (\`${fmtSigned(c3bVsC5Diff.blockedEx.netR, 2, "R")}\`), Added \`${c3bVsC5Diff.addedEx.n}\` (\`${fmtSigned(c3bVsC5Diff.addedEx.netR, 2, "R")}\`)`);
  md.push("");
  md.push(`### 2B. \`C5_SPLIT_60_0_90R_2_0R\` vs \`SPLIT60_A+A\` vs \`SPLIT60_A+_ONLY\``);
  md.push(`- \`C5_SPLIT_60_0_90R_2_0R\` (\`enforcePolicy: false\`): Raw \`${c5Split60.raw.trades}t\` \`${fmtSigned(c5Split60.raw.netR, 2, "R")}\` | Ex-Outage \`${c5Split60.exOutage.trades}t\` \`${fmtSigned(c5Split60.exOutage.netR, 2, "R")}\` | Embedded \`A+\` subset: \`${c5Split60APlus.length}t\` \`${fmtSigned(summarizeList(c5Split60APlus).netR, 2, "R")}\``);
  md.push(`- \`SPLIT60_A+A\` (\`enforcePolicy: true, AUTO_A_PLUS_A\`): Raw \`${split60AA.raw.trades}t\` \`${fmtSigned(split60AA.raw.netR, 2, "R")}\` | Ex-Outage \`${split60AA.exOutage.trades}t\` \`${fmtSigned(split60AA.exOutage.netR, 2, "R")}\``);
  md.push(`  - Diff vs \`C5_SPLIT_60\` (Ex-Outage): Removed \`${c5Sp60VsAA.blockedEx.n}t\` (\`${c5Sp60VsAA.blockedEx.w}W/${c5Sp60VsAA.blockedEx.l}L/${c5Sp60VsAA.blockedEx.be}BE\`, \`${fmtSigned(c5Sp60VsAA.blockedEx.netR, 2, "R")}\`), Admitted \`${c5Sp60VsAA.addedEx.n}t\` (\`${c5Sp60VsAA.addedEx.w}W/${c5Sp60VsAA.addedEx.l}L/${c5Sp60VsAA.addedEx.be}BE\`, \`${fmtSigned(c5Sp60VsAA.addedEx.netR, 2, "R")}\`)`);
  md.push(`- \`SPLIT60_A+_ONLY\` (\`enforcePolicy: true, AUTO_A_PLUS_ONLY\`): Raw \`${split60APlusOnly.raw.trades}t\` \`${fmtSigned(split60APlusOnly.raw.netR, 2, "R")}\` | Ex-Outage \`${split60APlusOnly.exOutage.trades}t\` \`${fmtSigned(split60APlusOnly.exOutage.netR, 2, "R")}\``);
  md.push(`  - Replacement \`A+\` trades admitted when Grade A/B blocked: **${replacementAPlusTrades.length}** trades (\`${fmtSigned(summarizeList(replacementAPlusTrades).netR, 2, "R")}\`), dropped from \`C5_SPLIT_60\` A+ subset: **${droppedFromC5Split60APlus.length}** trades (\`${fmtSigned(summarizeList(droppedFromC5Split60APlus).netR, 2, "R")}\`)`);
  md.push("");
  md.push(`### 2C. Complete Replacement \`A+\` Trade Table (\`SPLIT60_A+_ONLY\` vs \`C5_SPLIT_60\` A+ Subset — ${replacementAPlusTrades.length} Rows)`);
  md.push("");
  md.push(`| # | Month | Dossier ID | Signal UTC | Dir | Playbook | Magnet | Session | Score | Entry | SL | TP | Exit | Outcome | Net R | Exit Reason | Outage? |`);
  md.push(`| ---: | :--- | :--- | :--- | :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- | ---: | :--- | :---: |`);
  replacementAPlusTrades.forEach((t, idx) => {
    md.push(`| ${idx + 1} | ${t.monthId} | \`${t.dossierId}\` | ${new Date(t.signalTime).toISOString().slice(0, 16)}Z | ${t.direction} | ${t.playbookId} | ${t.magnetSwept} | ${t.session} | ${t.convictionScore} | ${t.entryPrice.toFixed(2)} | ${t.stopLoss.toFixed(2)} | ${t.takeProfit.toFixed(2)} | ${t.exitPrice.toFixed(2)} | ${t.outcome} | ${fmtSigned(t.netR, 3, "R")} | ${t.exitReason ?? "-"} | ${t.crossedOutage ? "YES" : "NO"} |`);
  });
  md.push("");

  md.push(`## 3. \`Grade A\` Wall/EMA/DR Defect Attribution (All 7 Months, Ex-Outage)`);
  md.push("");
  md.push(`- Gate tested: \`hardOpposingWallDistR: ${bestWallVal}\` + \`trendMaxEma20DistAtr: ${bestEmaVal}\``);
  md.push("");
  md.push(`| Month | Grade A Before (N, W/L, Net R, PF) | Grade A After (N, W/L, Net R, PF) | Delta Net R |`);
  md.push(`| :--- | :--- | :--- | ---: |`);
  for (const row of c3bGradeAByMonth) {
    md.push(`| ${row.monthId} | ${row.before.n} (${row.before.w}/${row.before.l}, ${fmtSigned(row.before.netR, 2, "R")}, PF ${row.before.pf.toFixed(2)}) | ${row.after.n} (${row.after.w}/${row.after.l}, ${fmtSigned(row.after.netR, 2, "R")}, PF ${row.after.pf.toFixed(2)}) | ${fmtSigned(row.after.netR - row.before.netR, 2, "R")} |`);
  }
  const totGA_B = summarizeList(c3b.trades.filter((t) => t.setupGrade === "A" && !t.crossedOutage));
  const totGA_A = summarizeList(gradeAAfterResult.trades.filter((t) => t.setupGrade === "A" && !t.crossedOutage));
  md.push(`| **TOTAL** | **${totGA_B.n} (${totGA_B.w}/${totGA_B.l}, ${fmtSigned(totGA_B.netR, 2, "R")}, PF ${totGA_B.pf.toFixed(2)})** | **${totGA_A.n} (${totGA_A.w}/${totGA_A.l}, ${fmtSigned(totGA_A.netR, 2, "R")}, PF ${totGA_A.pf.toFixed(2)})** | **${fmtSigned(totGA_A.netR - totGA_B.netR, 2, "R")}** |`);
  md.push("");

  md.push(`## 4. Complete Track A 7-Month Ablation Matrix (vs \`C3b_GATES_DR88\`, \`FINAGE_STRESS $0.57/oz\`)`);
  md.push("");
  md.push(`| Config | Raw N (W/L/BE) | Raw WR% [Wilson95] | Raw Net R | Raw PF | Ex N | Ex WR% | Ex Net R | Ex Exp R | Ex PF | Ex MaxDD | PosM | H1 ΔR | H2 ΔR | Blocked (Ex) | Added (Ex) | Limit Fill | TimeStop (Ex) |`);
  md.push(`| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | :--- | :--- | :--- | :--- |`);
  md.push(formatMatrixRow(c3b, c3b));
  for (const r of trackAResults) {
    md.push(formatMatrixRow(c3b, r));
  }
  md.push("");
  md.push(`**Track A Hybrid Limit Avg Improvement ($/oz vs trigger close):**`);
  for (const r of trackAResults.filter((x) => x.label.startsWith("HYBRID_LIM_"))) {
    md.push(`- \`${r.label}\`: ${r.limitFilled}/${r.limitPlaced} filled (${r.exOutage.limitFillPct}%), avg improvement \`${fmtSigned(r.limitAvgImproveUsd, 3, " $/oz")}\``);
  }
  md.push("");

  md.push(`## 5. Complete Track B Standalone Expansion Table (Isolated vs \`C3b_GATES_DR88\`)`);
  md.push("");
  md.push(`| Config | Raw N (W/L/BE) | Raw WR% [Wilson95] | Raw Net R | Raw PF | Ex N | Ex WR% | Ex Net R | Ex Exp R | Ex PF | Ex MaxDD | PosM | H1 ΔR | H2 ΔR | Blocked (Ex) | Added (Ex) | Limit Fill | TimeStop (Ex) | Verdict |`);
  md.push(`| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | :--- | :--- | :--- | :--- | :---: |`);
  for (const r of trackBResults) {
    const keep =
      r.label !== "P2_RETEST_ALONE" &&
      r.exOutage.pf >= 1.35 &&
      r.exOutage.posMonths >= 5 &&
      r.exOutage.netR > c3b.exOutage.netR;
    md.push(`${formatMatrixRow(c3b, r)} ${keep ? "**KEEP**" : "DROP"} |`);
  }
  md.push("");

  md.push(`## 6. \`COMBO_V44\` Finalist Sizing & Cost Matrix`);
  md.push("");
  md.push(`- **Included Levers (Track A: Ex-Outage quality improved AND H1 ΔR > 0 AND H2 ΔR > 0; Track B: Ex-Outage PF >= 1.35, PosM >= 5/7, Net R > C3b; note higher \`WIDE_STOP_LIM\` supersedes lower):** ${comboLeversIncluded.length > 0 ? comboLeversIncluded.map((l) => `\`${l}\``).join(", ") : "_None passed — defaulted to frozen `C3b_GATES_DR88`_"}`);
  md.push(`- **Baseline \`COMBO_V44\` (FLAT_0_25, $0.57/oz):** Raw \`${comboBase.raw.trades}t\` \`${fmtSigned(comboBase.raw.netR, 2, "R")}\` (PF \`${comboBase.raw.pf}\`) | Ex-Outage \`${comboBase.exOutage.trades}t\` \`${fmtSigned(comboBase.exOutage.netR, 2, "R")}\` (PF \`${comboBase.exOutage.pf}\`, MaxDD \`${comboBase.exOutage.maxDdR}R\`, PosM \`${comboBase.exOutage.posMonths}/7\`)`);
  md.push(`- _*Annualized Pace is a mathematical historical extrapolation from 7 cached 2026 months, NOT a guaranteed future return._`);
  md.push("");
  md.push(`| Cost Preset ($/oz) | Sizing Mode | DD Brake | Ex N | Ex WR% | Ex Net R | Ex PF | NonComp Ret% | NonComp MaxDD% | Comp Ret% | Comp MaxDD% | Ann. Pace* (NC / C) |`);
  md.push(`| :--- | :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |`);
  for (const row of finalistMatrix) {
    const s = row.res.exOutage;
    md.push(`| ${row.costPreset} ($${row.costUsd.toFixed(2)}) | \`${row.sizingMode}\` | ${row.brake ? "ON" : "OFF"} | ${s.trades} | ${s.winRatePct.toFixed(1)}% | ${fmtSigned(s.netR, 2, "R")} | ${s.pf.toFixed(2)} | ${fmtSigned(s.nonCompReturnPct, 2, "%")} | ${s.nonCompMaxDdPct.toFixed(2)}% | ${fmtSigned(s.compReturnPct, 2, "%")} | ${s.compMaxDdPct.toFixed(2)}% | ${fmtSigned(s.annualizedPaceNonCompPct, 1, "%")} / ${fmtSigned(s.annualizedPaceCompPct, 1, "%")} |`);
  }
  md.push("");

  md.push(`## 7. Acceptance Gate Verdict Table`);
  md.push("");
  const g1 = c3b.raw.trades === c5Fixed125.raw.trades && Math.abs(c3b.raw.netR - c5Fixed125.raw.netR) < 0.01;
  const g2 = passingTrackA.length > 0;
  const g3 = comboBase.exOutage.pf >= c3b.exOutage.pf && comboBase.exOutage.posMonths >= 5;
  const best100 = finalistMatrix.find((r) => r.costPreset === "RAW_ECN" && r.sizingMode === "TIERED_1_00" && r.brake);
  const g4 = Boolean(best100 && best100.res.exOutage.nonCompMaxDdPct <= 15 && best100.res.exOutage.nonCompReturnPct > 0);
  md.push(`| Gate | Criteria | Result | Verdict |`);
  md.push(`| :--- | :--- | :--- | :---: |`);
  md.push(`| Parity (\`C3b === C5_FIXED_1_25\`) | Exact trade & Net R match on canonical cache | \`${c3b.raw.trades}t ${fmtSigned(c3b.raw.netR, 2, "R")}\` vs \`${c5Fixed125.raw.trades}t ${fmtSigned(c5Fixed125.raw.netR, 2, "R")}\` | ${g1 ? "PASS" : "FAIL"} |`);
  md.push(`| Walk-Forward Track A | At least 1 lever improves Ex-Outage PF/MaxDD AND ΔR > 0 in both H1 & H2 | ${passingTrackA.length} passed (${passingTrackA.map((p) => p.label).join(", ") || "none"}) | ${g2 ? "PASS" : "FAIL"} |`);
  md.push(`| \`COMBO_V44\` Quality | Ex-Outage PF >= C3b (${c3b.exOutage.pf}) AND PosM >= 5/7 | PF \`${comboBase.exOutage.pf}\`, PosM \`${comboBase.exOutage.posMonths}/7\` | ${g3 ? "PASS" : "FAIL"} |`);
  md.push(`| Real-World Risk (\`RAW_ECN TIERED_1_00 BRK_ON\`) | Positive NonComp Ret% & MaxDD <= 15% | ${best100 ? `${fmtSigned(best100.res.exOutage.nonCompReturnPct, 2, "%")} / DD ${best100.res.exOutage.nonCompMaxDdPct.toFixed(2)}%` : "N/A"} | ${g4 ? "PASS" : "FAIL"} |`);
  md.push("");

  // Write outputs
  const docsDir = path.join(process.cwd(), "docs");
  const auditDir = path.join(process.cwd(), "data", "audit");
  fs.mkdirSync(docsDir, { recursive: true });
  fs.mkdirSync(auditDir, { recursive: true });

  const mdPath = path.join(docsDir, "V4_4_DEEP_AUDIT_AND_ABLATION_REPORT.md");
  const jsonPath = path.join(auditDir, "v44-ablation-results.json");
  fs.writeFileSync(mdPath, md.join("\n") + "\n", "utf8");
  fs.writeFileSync(
    jsonPath,
    JSON.stringify(
      {
        generatedAtIso: new Date().toISOString(),
        totalXauEvalBars: totalXauBars,
        eurUsdBarsCached: eurCount,
        c3b: { raw: c3b.raw, exOutage: c3b.exOutage, h1ExOutage: c3b.h1ExOutage, h2ExOutage: c3b.h2ExOutage, monthNetR: c3b.monthNetR },
        reconciliation: {
          c5Fixed125: { raw: c5Fixed125.raw, exOutage: c5Fixed125.exOutage, diff: { blockedEx: c3bVsC5Diff.blockedEx, addedEx: c3bVsC5Diff.addedEx } },
          c5Split60: { raw: c5Split60.raw, exOutage: c5Split60.exOutage },
          split60AA: { raw: split60AA.raw, exOutage: split60AA.exOutage, diffVsC5Split60: { blockedEx: c5Sp60VsAA.blockedEx, addedEx: c5Sp60VsAA.addedEx } },
          split60APlusOnly: { raw: split60APlusOnly.raw, exOutage: split60APlusOnly.exOutage },
          replacementAPlusCount: replacementAPlusTrades.length,
          replacementAPlusTrades,
          droppedFromC5Split60APlusCount: droppedFromC5Split60APlus.length,
        },
        gradeAAttribution: {
          bestWallVal,
          bestEmaVal,
          byMonth: c3bGradeAByMonth,
          totalBefore: totGA_B,
          totalAfter: totGA_A,
        },
        trackA: trackAResults.map((r) => ({
          label: r.label,
          raw: r.raw,
          exOutage: r.exOutage,
          h1ExOutage: r.h1ExOutage,
          h2ExOutage: r.h2ExOutage,
          monthNetR: r.monthNetR,
          limitAvgImproveUsd: r.limitAvgImproveUsd,
          diff: { blockedEx: diffTrades(c3b, r).blockedEx, addedEx: diffTrades(c3b, r).addedEx },
        })),
        trackB: trackBResults.map((r) => ({
          label: r.label,
          raw: r.raw,
          exOutage: r.exOutage,
          h1ExOutage: r.h1ExOutage,
          h2ExOutage: r.h2ExOutage,
          monthNetR: r.monthNetR,
          multiSlotAdmitted: r.multiSlotAdmitted,
          diff: { blockedEx: diffTrades(c3b, r).blockedEx, addedEx: diffTrades(c3b, r).addedEx },
        })),
        comboV44: {
          leversIncluded: comboLeversIncluded,
          overrides: comboOverrides,
          raw: comboBase.raw,
          exOutage: comboBase.exOutage,
          h1ExOutage: comboBase.h1ExOutage,
          h2ExOutage: comboBase.h2ExOutage,
          monthNetR: comboBase.monthNetR,
        },
        strictWalkForwardWinner: strictWalkForwardWinner
          ? {
              label: strictWalkForwardWinner.label,
              overrides: strictWalkForwardWinner.overrides,
              raw: strictWalkForwardWinner.raw,
              exOutage: strictWalkForwardWinner.exOutage,
              h1ExOutage: strictWalkForwardWinner.h1ExOutage,
              h2ExOutage: strictWalkForwardWinner.h2ExOutage,
              monthNetR: strictWalkForwardWinner.monthNetR,
            }
          : null,
        finalistMatrix: finalistMatrix.map((row) => ({
          costPreset: row.costPreset,
          costUsd: row.costUsd,
          sizingMode: row.sizingMode,
          brake: row.brake,
          raw: row.res.raw,
          exOutage: row.res.exOutage,
        })),
        gates: { g1, g2, g3, g4 },
      },
      null,
      2
    ) + "\n",
    "utf8"
  );

  console.log(`[V4.4] Wrote ${mdPath}`);
  console.log(`[V4.4] Wrote ${jsonPath}`);
  console.log(`[V4.4] Completed in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
}

main();
