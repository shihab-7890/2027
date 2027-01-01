import { BurstVisibilityFilter } from "./burst-filter";
import { StrategyEngine } from "./engine";
import { getLatestAtr } from "./indicators";
import { isXauMarketClosedUtc } from "./regime-gate";
import { resolveEffectiveMinNetRR } from "./scalp-v2";
import {
  CausalPortfolioRiskManager,
  classifyTradeRiskTier,
} from "./portfolio-risk";
import {
  checkForcedFlatExit,
  computeMaxDrawdownR,
  computeMedian,
  computeWilson95,
  evaluateActiveBarPhysics,
  getLatestConfirmedSwingStop,
  resolveV4ExitConfig,
  simulateSingleSignalOutcome,
  type MutableActivePosState,
} from "./sim-helpers";
import { estimateRoundTripCost } from "./sweep-trigger";
import { isV4MultiPlaybookModel } from "./v4-playbook-engine";
import { isV41Model } from "./v4-1-engine";
import { isV5MicroModel } from "./v5-micro-engine";
import {
  MODE_PROFILES,
  resolveCostModelForPreset,
  TF_MS,
  type Candle,
  type CandidateAuditRecord,
  type CandidateTerminalStatus,
  type CostModel,
  type Direction,
  type ExecutionRegime,
  type ExitReason,
  type Instrument,
  type MarketBias,
  type PlaybookId,
  type PsychologyBlockReason,
  type SessionTag,
  type SetupArchetype,
  type SetupGrade,
  type StrategyExperimentConfig,
  type TradeDossier,
  type TradePsychologyContext,
  type TradingMode,
  type VisibilityReason,
} from "./types";

export { computeWilson95 };

export const EMBARGO_MS = 72 * 60 * 60 * 1000;

export const WARMUP_DAYS_BY_MODE: Record<TradingMode, number> = {
  SCALP: 24,
  SWING: 10,
};

export const SAMPLE_POWER_MIN_TRADES: Record<TradingMode, number> = {
  SCALP: 150,
  SWING: 60,
};

export type SplitName = "DEV" | "VAL" | "HOLDOUT";

export interface SplitBoundary {
  name: SplitName;
  startMs: number;
  endMs: number;
  startIso: string;
  endIso: string;
}

export interface SplitBoundaries {
  datasetStartMs: number;
  datasetEndMs: number;
  embargoHours: number;
  DEV: SplitBoundary;
  VAL: SplitBoundary;
  HOLDOUT: SplitBoundary;
}

export interface AttributionBucket {
  label: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  expectancyR: number;
  totalNetR: number;
}

export interface FunnelBucket {
  status: CandidateTerminalStatus;
  count: number;
  sharePct: number;
}

export interface SplitAttribution {
  byBiasAlignment: AttributionBucket[];
  bySession: AttributionBucket[];
  byHourUtc: AttributionBucket[];
  byTargetRRBucket: AttributionBucket[];
  byBodyRatioBucket: AttributionBucket[];
  byArchetype: AttributionBucket[];
  byPlaybook: AttributionBucket[];
  candidateFunnel: FunnelBucket[];
}

export interface SplitTradeRecord {
  dossierId: string;
  direction: Direction;
  signalTime: number;
  fillTime: number;
  exitTime: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  exitReason?: ExitReason;
  netR: number;
  mfeR: number;
  maeR: number;
  holdMinutes: number;
  htfBias: MarketBias;
  session: SessionTag;
  entryHourUtc: number;
  targetLabel: string;
  plannedNetRR: number;
  bodyRatio: number;
  gappedThroughStop: boolean;
  crossedDataGap?: boolean;
  tp1Hit?: boolean;
  setupGrade?: SetupGrade;
  setupArchetype?: SetupArchetype;
  playbookId?: PlaybookId;
  executionRegime?: ExecutionRegime;
  fairValueBand?: string;
  fairValueBasis?: "VWAP" | "TWAP_NO_VOLUME";
  dealingRangeBucket?: string;
  psychologyContext?: TradePsychologyContext;
}

export interface SplitEvaluation {
  split: SplitName;
  boundary: SplitBoundary;
  costMultiplier: number;
  barsInSplit: number;
  warmupBarsUsed: number;
  tradingDays: number;
  dossiersGenerated: number;
  trades: number;
  unfilledOrders: number;
  skippedWhileBusy: number;
  limitOrdersPlaced: number;
  limitOrdersFilled: number;
  limitFillRatePct: number;
  openAtRangeEnd: boolean;
  wins: number;
  losses: number;
  breakevens: number;
  winRatePct: number;
  wilson95LowPct: number;
  wilson95HighPct: number;
  expectancyR: number;
  totalNetR: number;
  profitFactor: number;
  maxDrawdownPct: number;
  maxDrawdownR?: number;
  netReturnPct: number;
  finalEquityUsd: number;
  avgHoldMinutes: number;
  medianHoldMinutes?: number;
  medianLoserMfeR: number;
  medianWinnerMaeR: number;
  tradesPerTradingDay: number;
  totalPsychBlocked: number;
  psychBlocksByReason: Partial<Record<PsychologyBlockReason, number>>;
  attribution: SplitAttribution;
  tradesList: SplitTradeRecord[];
  burstFilterAudit?: {
    totalSignalsEvaluated: number;
    visibleSignals: number;
    hiddenSignals: number;
    overlapSignals: number;
    hiddenByReason: Partial<Record<VisibilityReason, number>>;
    hiddenClosedCount: number;
    hiddenWins: number;
    hiddenLosses: number;
    hiddenBreakevens: number;
    hiddenExpR: number;
    hiddenTotalNetR: number;
  };
}

export interface ValidationSuiteResult {
  instrument: Instrument;
  mode: TradingMode;
  costMultiplier: number;
  holdoutRevealed: boolean;
  samplePowerMinTrades: number;
  devValTrades: number;
  samplePowerOk: boolean;
  boundaries: SplitBoundaries;
  splits: {
    DEV: SplitEvaluation;
    VAL: SplitEvaluation;
    HOLDOUT: SplitEvaluation | null;
  };
}

interface ActiveSplitPos extends MutableActivePosState {
  riskUsd: number;
  bodyRatio: number;
  triggerAtr: number;
}

interface PendingSplitOrder {
  dossier: TradeDossier;
  expiresAt: number;
  maxAdverseGap: number;
  bodyRatio: number;
  triggerAtr: number;
}

const FUNNEL_STATUS_ORDER: CandidateTerminalStatus[] = [
  "CONFIRMED_SIGNAL",
  "EXPIRED_NO_DISPLACEMENT",
  "INVALIDATED_SWEEP_EXTREME",
  "REJECTED_NET_RR_TOO_LOW",
  "REJECTED_BLOCKED_BY_OPPOSING_MAGNET",
  "REJECTED_STOP_TOO_TIGHT",
  "REJECTED_STOP_TOO_WIDE",
  "REJECTED_NO_OPPOSING_MAGNET",
  "BLOCKED_BY_PSYCHOLOGY_GUARD",
  "BLOCKED_BY_LAYER1_REGIME",
  "BLOCKED_BY_HTF_TIDE",
  "BLOCKED_DATA_GAP",
  "REJECTED_SETUP_QUALITY_GATE",
  "BLOCKED_LBMA_FIX",
  "BLOCKED_USD_IMPULSE",
  "BLOCKED_LEVEL_EXHAUSTED",
  "BLOCKED_MAGNET_STREAK_LOCK",
];

function scaleCosts(base: CostModel, multiplier: number): CostModel {
  return {
    ...base,
    spread: base.spread * multiplier,
    commissionPerUnit: base.commissionPerUnit * multiplier,
    slippagePerSide: base.slippagePerSide * multiplier,
    feePctPerSide: base.feePctPerSide !== undefined ? base.feePctPerSide * multiplier : undefined,
    makerFeePctPerSide:
      base.makerFeePctPerSide !== undefined ? base.makerFeePctPerSide * multiplier : undefined,
    slippagePctPerSide:
      base.slippagePctPerSide !== undefined ? base.slippagePctPerSide * multiplier : undefined,
  };
}

function median(values: readonly number[]): number {
  return computeMedian(values);
}

function countTradingDays(instrument: Instrument, candles: readonly Candle[]): number {
  const days = new Set<string>();
  for (const b of candles) {
    if (instrument === "XAUUSD" && isXauMarketClosedUtc(b.time, b)) continue;
    days.add(new Date(b.time).toISOString().slice(0, 10));
  }
  return days.size;
}

/**
 * Builds strict chronological 50% / 25% / 25% boundaries with a 72-hour embargo
 * between DEV -> VAL and VAL -> HOLDOUT.
 */
export function computeSplitBoundaries(
  firstTimestampMs: number,
  lastTimestampMs: number,
  embargoMs = EMBARGO_MS
): SplitBoundaries {
  const span = Math.max(0, lastTimestampMs - firstTimestampMs);
  const devEndMs = firstTimestampMs + Math.floor(span * 0.5);
  const valStartMs = devEndMs + embargoMs;
  const valEndMs = Math.max(valStartMs, firstTimestampMs + Math.floor(span * 0.75));
  const holdoutStartMs = valEndMs + embargoMs;
  const holdoutEndMs = Math.max(holdoutStartMs, lastTimestampMs);

  const mk = (name: SplitName, startMs: number, endMs: number): SplitBoundary => ({
    name,
    startMs,
    endMs,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
  });

  return {
    datasetStartMs: firstTimestampMs,
    datasetEndMs: lastTimestampMs,
    embargoHours: Math.round(embargoMs / 3_600_000),
    DEV: mk("DEV", firstTimestampMs, devEndMs),
    VAL: mk("VAL", valStartMs, valEndMs),
    HOLDOUT: mk("HOLDOUT", holdoutStartMs, holdoutEndMs),
  };
}

function classifyBiasAlignment(direction: Direction, bias: MarketBias): string {
  if (bias === "NEUTRAL_RANGE") return "NEUTRAL_RANGE";
  const aligned =
    (direction === "LONG" && bias === "BULLISH_DRAW") ||
    (direction === "SHORT" && bias === "BEARISH_DRAW");
  return aligned ? "HTF_ALIGNED" : "COUNTER_HTF";
}

function classifyTargetRRBucket(t: SplitTradeRecord): string {
  if (t.targetLabel.startsWith("Capped 2.5R")) return "Capped 2.5R";
  if (t.targetLabel.startsWith("Capped ")) return t.targetLabel.split(" en route")[0];
  if (t.targetLabel.startsWith("Front-Run ")) return "Front-Run (<1.5R)";
  if (t.plannedNetRR < 1.8) return "1.2–1.79R";
  if (t.plannedNetRR <= 2.3) return "1.8–2.3R";
  if (t.plannedNetRR <= 3.0) return "2.31–3.0R";
  return "3.01R+";
}

function classifyBodyRatioBucket(ratio: number): string {
  const pct = ratio * 100;
  if (pct < 70) return "55–69%";
  if (pct <= 85) return "70–85%";
  return "86–100%";
}

function buildAttributionBuckets(
  trades: readonly SplitTradeRecord[],
  keyFn: (t: SplitTradeRecord) => string,
  order?: readonly string[]
): AttributionBucket[] {
  const map = new Map<string, { trades: number; wins: number; losses: number; totalNetR: number }>();
  for (const t of trades) {
    const key = keyFn(t);
    const cur = map.get(key) ?? { trades: 0, wins: 0, losses: 0, totalNetR: 0 };
    cur.trades += 1;
    if (t.outcome === "WIN") cur.wins += 1;
    else if (t.outcome === "LOSS") cur.losses += 1;
    cur.totalNetR += t.netR;
    map.set(key, cur);
  }

  const keys = order
    ? [...order.filter((k) => map.has(k)), ...Array.from(map.keys()).filter((k) => !order.includes(k))]
    : Array.from(map.keys()).sort();

  return keys.map((label) => {
    const v = map.get(label)!;
    return {
      label,
      trades: v.trades,
      wins: v.wins,
      losses: v.losses,
      winRatePct: v.trades > 0 ? Number(((v.wins / v.trades) * 100).toFixed(2)) : 0,
      expectancyR: v.trades > 0 ? Number((v.totalNetR / v.trades).toFixed(3)) : 0,
      totalNetR: Number(v.totalNetR.toFixed(2)),
    };
  });
}

function buildAttribution(
  trades: readonly SplitTradeRecord[],
  candidates: readonly CandidateAuditRecord[]
): SplitAttribution {
  const counts = new Map<CandidateTerminalStatus, number>();
  for (const s of FUNNEL_STATUS_ORDER) counts.set(s, 0);
  for (const c of candidates) {
    counts.set(c.status, (counts.get(c.status) ?? 0) + 1);
  }
  const totalCandidates = candidates.length;
  const candidateFunnel: FunnelBucket[] = FUNNEL_STATUS_ORDER.map((status) => {
    const count = counts.get(status) ?? 0;
    return {
      status,
      count,
      sharePct: totalCandidates > 0 ? Number(((count / totalCandidates) * 100).toFixed(1)) : 0,
    };
  });

  return {
    byBiasAlignment: buildAttributionBuckets(
      trades,
      (t) => classifyBiasAlignment(t.direction, t.htfBias),
      ["HTF_ALIGNED", "COUNTER_HTF", "NEUTRAL_RANGE"]
    ),
    bySession: buildAttributionBuckets(
      trades,
      (t) => t.session,
      ["LONDON_OPEN", "NY_OPEN_OVERLAP", "ASIAN", "NY_LATE", "LONDON_MID", "OFF_HOURS"]
    ),
    byHourUtc: buildAttributionBuckets(
      trades,
      (t) => `${String(t.entryHourUtc).padStart(2, "0")}:00`
    ),
    byTargetRRBucket: buildAttributionBuckets(
      trades,
      classifyTargetRRBucket,
      ["Front-Run (<1.5R)", "1.2–1.79R", "1.8–2.3R", "2.31–3.0R", "3.01R+", "Capped 2.5R"]
    ),
    byBodyRatioBucket: buildAttributionBuckets(
      trades,
      (t) => classifyBodyRatioBucket(t.bodyRatio),
      ["55–69%", "70–85%", "86–100%"]
    ),
    byArchetype: buildAttributionBuckets(
      trades,
      (t) => t.setupArchetype ?? "EXTERNAL_SWEEP",
      ["VALUE_SWEEP_RECLAIM", "FVG_TREND_CONTINUATION", "EXTERNAL_SWEEP"]
    ),
    byPlaybook: buildAttributionBuckets(
      trades,
      (t) => t.playbookId ?? t.setupArchetype ?? "EXTERNAL_SWEEP",
      ["TREND_VALUE_PULLBACK", "SESSION_BOS_CONTINUATION", "RANGE_SWEEP_REVERSION"]
    ),
    candidateFunnel,
  };
}

/**
 * Evaluates one isolated split with preceding causal indicator warmup,
 * zero news-calendar gating, exact next-open fill physics, and 1 active concurrent position.
 */
export function evaluateSplitPartition(params: {
  instrument: Instrument;
  mode: TradingMode;
  allCandles1m: readonly Candle[];
  boundary: SplitBoundary;
  costMultiplier: number;
  initialEquityUsd?: number;
  riskPctOverride?: number;
  strategyOverrides?: StrategyExperimentConfig;
}): SplitEvaluation {
  const { instrument, mode, allCandles1m, boundary, costMultiplier } = params;
  const initialEquity = params.initialEquityUsd ?? 10_000;
  const warmupMs = WARMUP_DAYS_BY_MODE[mode] * 86_400_000;
  const warmupStartMs = boundary.startMs - warmupMs;

  const baseProfile = MODE_PROFILES[mode];
  const profile =
    params.riskPctOverride !== undefined
      ? { ...baseProfile, riskPct: params.riskPctOverride }
      : baseProfile;
  const effectiveMinNetRR = resolveEffectiveMinNetRR(mode, params.strategyOverrides);
  const scalpModel = params.strategyOverrides?.scalpModel;
  const isV4 = isV4MultiPlaybookModel(scalpModel);
  const isV41 = isV41Model(scalpModel);
  const isV5 = isV5MicroModel(scalpModel);
  const isHighWr15m =
    mode === "SCALP" &&
    (scalpModel === "HIGH_WR_15M_PULLBACK" || scalpModel === "HIGH_WR_15M_DUAL");
  const useTrendCooldown =
    mode === "SCALP" &&
    (scalpModel === "TREND_PULLBACK_FVG" || scalpModel === "HYBRID_DUAL_SCALP");
  const resolvedExit = resolveV4ExitConfig(params.strategyOverrides);
  const breakevenAtR = resolvedExit.breakevenAtR;
  const beProtectStopOffsetR = resolvedExit.beProtectStopOffsetR;
  const maxHoldMinutes =
    params.strategyOverrides?.maxHoldMinutes ??
    (isV5 ? params.strategyOverrides?.v5TimeStopMinutes ?? 30 : undefined);
  const useRiskManager = Boolean(
    params.strategyOverrides?.portfolioRiskSizingMode ||
      params.strategyOverrides?.enableDrawdownBrake
  );
  const riskManager = new CausalPortfolioRiskManager({
    initialEquityUsd: initialEquity,
    sizingMode: params.strategyOverrides?.portfolioRiskSizingMode ?? "FLAT_0_25",
    enableDrawdownBrake: params.strategyOverrides?.enableDrawdownBrake,
    gradeARiskMult: params.strategyOverrides?.gradeARiskMult,
    highVolRiskMult: params.strategyOverrides?.allowHighAtrExpansion ? 0.75 : 0.5,
  });
  const basePresetCost = resolveCostModelForPreset(
    instrument,
    params.strategyOverrides?.costPreset ?? "FINAGE_STRESS"
  );
  const scaledCosts = scaleCosts(basePresetCost, costMultiplier);

  const candidates: CandidateAuditRecord[] = [];
  const psychBlocksByReason: Partial<Record<PsychologyBlockReason, number>> = {};
  let totalPsychBlocked = 0;
  const bodyRatioByDossierId = new Map<string, number>();

  const engine = new StrategyEngine({
    instrument,
    mode,
    costModel: scaledCosts,
    riskPctOverride: params.riskPctOverride,
    regimeConfig: { newsEvents: [] },
    strategyOverrides: params.strategyOverrides,
    onCandidateResolved: (record) => {
      if (record.resolvedAt >= boundary.startMs && record.resolvedAt <= boundary.endMs) {
        candidates.push(record);
        if (record.status === "BLOCKED_BY_PSYCHOLOGY_GUARD") {
          totalPsychBlocked += 1;
          const r = record.metrics?.psychBlockReason;
          if (r) {
            psychBlocksByReason[r] = (psychBlocksByReason[r] ?? 0) + 1;
          }
        }
        if (record.dossierId && record.metrics?.bodyRatio !== undefined) {
          bodyRatioByDossierId.set(record.dossierId, record.metrics.bodyRatio);
        }
      }
    },
  });

  let equity = initialEquity;
  let peakEquity = initialEquity;
  let maxDrawdownPct = 0;
  let warmupBarsUsed = 0;
  let barsInSplit = 0;
  const evalBarsForDays: Candle[] = [];

  let pendingOrder: PendingSplitOrder | null = null;
  let activePos: ActiveSplitPos | null = null;
  let lastTradeExitTime: number | null = null;
  let dossiersGenerated = 0;
  let unfilledOrders = 0;
  let skippedWhileBusy = 0;
  let limitOrdersPlaced = 0;
  let limitOrdersFilled = 0;
  const tradesList: SplitTradeRecord[] = [];
  const burstFilter = new BurstVisibilityFilter(params.strategyOverrides);
  const hiddenAuditCandidates: { dossier: TradeDossier; reason: VisibilityReason; triggerAtr: number }[] = [];
  let visibleSignalsCount = 0;
  let overlapSignalsCount = 0;

  for (let i = 0; i < allCandles1m.length; i++) {
    const bar = allCandles1m[i];
    if (bar.time < warmupStartMs) continue;
    if (bar.time > boundary.endMs) break;
    if (instrument === "XAUUSD" && isXauMarketClosedUtc(bar.time, bar)) continue;

    if (bar.time < boundary.startMs) {
      engine.onClosed1mCandle(bar);
      warmupBarsUsed += 1;
      continue;
    }

    barsInSplit += 1;
    evalBarsForDays.push(bar);
    let justFilledLimitOnThisBar = false;

    // STEP 1: Process pending MARKET_NEXT_OPEN or LIMIT fill (zero lookahead)
    if (pendingOrder && !activePos) {
      const forcedFlatPending = checkForcedFlatExit(
        instrument,
        bar.time,
        params.strategyOverrides
      );
      if (bar.time > pendingOrder.expiresAt || forcedFlatPending !== null) {
        unfilledOrders += 1;
        pendingOrder = null;
      } else {
        const d = pendingOrder.dossier;
        const isLimit = (d.entryType ?? "MARKET") === "LIMIT";

        if (isLimit) {
          const touchedLimit =
            d.direction === "LONG"
              ? bar.low <= d.intendedEntry
              : bar.high >= d.intendedEntry;
          const gappedPastStopOnOpen =
            d.direction === "LONG"
              ? bar.open <= d.stopLoss
              : bar.open >= d.stopLoss;
          const missedRunaway =
            d.direction === "LONG"
              ? bar.open >= d.takeProfit || (!touchedLimit && bar.high >= d.takeProfit)
              : bar.open <= d.takeProfit || (!touchedLimit && bar.low <= d.takeProfit);

          if (gappedPastStopOnOpen || missedRunaway) {
            unfilledOrders += 1;
            pendingOrder = null;
          } else if (touchedLimit) {
            const limitAnchor = d.intendedEntry;
            const fillCosts = estimateRoundTripCost(
              instrument,
              limitAnchor,
              scaledCosts,
              undefined,
              "LIMIT"
            );
            const entryEmbedded = fillCosts.entryEmbeddedCost;
            const remainingCost = fillCosts.remainingExitCost;
            const fillPrice =
              d.direction === "LONG"
                ? limitAnchor + entryEmbedded
                : limitAnchor - entryEmbedded;

            const rawRisk =
              d.direction === "LONG" ? fillPrice - d.stopLoss : d.stopLoss - fillPrice;
            const rawReward =
              d.direction === "LONG" ? d.takeProfit - fillPrice : fillPrice - d.takeProfit;
            const plannedRisk = rawRisk + remainingCost;
            const plannedReward = rawReward - remainingCost;
            const actualNetRR = plannedRisk > 0 ? plannedReward / plannedRisk : 0;

            if (plannedRisk <= 0 || actualNetRR < effectiveMinNetRR) {
              unfilledOrders += 1;
              pendingOrder = null;
            } else {
              limitOrdersFilled += 1;
              justFilledLimitOnThisBar = true;
              const tier = classifyTradeRiskTier(d);
              const riskUsd = useRiskManager
                ? riskManager.getRiskUsd(tier).riskUsd
                : equity * (d.riskPct / 100);
              activePos = {
                dossier: d,
                fillTime: bar.time,
                entryPrice: fillPrice,
                stopLoss: d.stopLoss,
                takeProfit: d.takeProfit,
                riskUsd,
                remainingCostPerUnit: remainingCost,
                plannedRiskPerUnit: plannedRisk,
                mfeR: 0,
                maeR: 0,
                barsHeld: 0,
                lastSeenBarTime: bar.time,
                tp1Price: d.tp1Price,
                tp1Fraction: d.tp1Fraction,
                runnerBeOffsetR: d.runnerBeOffsetR,
                beProtectStopOffsetR,
                bodyRatio: pendingOrder.bodyRatio,
                triggerAtr: pendingOrder.triggerAtr,
              };
              engine.notifyTradeOpened(bar.time);
              pendingOrder = null;
            }
          }
        } else {
          const fillCosts = estimateRoundTripCost(
            instrument,
            bar.open,
            scaledCosts,
            undefined,
            "MARKET"
          );
          const entryEmbedded = fillCosts.entryEmbeddedCost;
          const remainingCost = fillCosts.remainingExitCost;
          const fillPrice =
            d.direction === "LONG"
              ? bar.open + entryEmbedded
              : bar.open - entryEmbedded;

          const adverseGap =
            d.direction === "LONG"
              ? bar.open - d.intendedEntry
              : d.intendedEntry - bar.open;
          const gappedPastStop =
            d.direction === "LONG" ? fillPrice <= d.stopLoss : fillPrice >= d.stopLoss;
          const gappedPastTarget =
            d.direction === "LONG" ? fillPrice >= d.takeProfit : fillPrice <= d.takeProfit;

          const rawRisk =
            d.direction === "LONG" ? fillPrice - d.stopLoss : d.stopLoss - fillPrice;
          const rawReward =
            d.direction === "LONG" ? d.takeProfit - fillPrice : fillPrice - d.takeProfit;
          const plannedRisk = rawRisk + remainingCost;
          const plannedReward = rawReward - remainingCost;
          const actualNetRR = plannedRisk > 0 ? plannedReward / plannedRisk : 0;

          if (
            gappedPastStop ||
            gappedPastTarget ||
            adverseGap > pendingOrder.maxAdverseGap ||
            plannedRisk <= 0 ||
            actualNetRR < effectiveMinNetRR
          ) {
            unfilledOrders += 1;
            pendingOrder = null;
          } else {
            const tier = classifyTradeRiskTier(d);
            const riskUsd = useRiskManager
              ? riskManager.getRiskUsd(tier).riskUsd
              : equity * (d.riskPct / 100);
            activePos = {
              dossier: d,
              fillTime: bar.time,
              entryPrice: fillPrice,
              stopLoss: d.stopLoss,
              takeProfit: d.takeProfit,
              riskUsd,
              remainingCostPerUnit: remainingCost,
              plannedRiskPerUnit: plannedRisk,
              mfeR: 0,
              maeR: 0,
              barsHeld: 0,
              lastSeenBarTime: bar.time,
              tp1Price: d.tp1Price,
              tp1Fraction: d.tp1Fraction,
              runnerBeOffsetR: d.runnerBeOffsetR,
              beProtectStopOffsetR,
              bodyRatio: pendingOrder.bodyRatio,
              triggerAtr: pendingOrder.triggerAtr,
            };
            engine.notifyTradeOpened(bar.time);
            pendingOrder = null;
          }
        }
      }
    }

    // STEP 2: Evaluate active position intrabar via shared conservative physics
    if (activePos) {
      const confirmedSwingStop =
        resolvedExit.swingTrailMinMfeR !== undefined
          ? getLatestConfirmedSwingStop({
              candles: engine.getCandles(activePos.dossier.triggerTimeframe),
              direction: activePos.dossier.direction,
              atr: activePos.triggerAtr,
              tickSize: scaledCosts.tickSize,
            })
          : undefined;
      const stepRes = evaluateActiveBarPhysics({
        instrument,
        pos: activePos,
        bar,
        justFilledLimitOnThisBar,
        tickSize: scaledCosts.tickSize,
        breakevenAtR,
        maxHoldMinutes,
        strategyOverrides: params.strategyOverrides,
        confirmedSwingStop,
      });

      if (stepRes.closed && stepRes.exitPrice !== undefined && stepRes.netR !== undefined) {
        const { dossier } = activePos;
        const outcome = stepRes.outcome ?? "LOSS";
        if (useRiskManager) {
          const snap = riskManager.recordClosedTrade({
            riskUsd: activePos.riskUsd,
            netR: stepRes.netR,
          });
          equity = snap.equityUsd;
          peakEquity = snap.peakEquityUsd;
          maxDrawdownPct = snap.maxDrawdownPct;
        } else {
          equity += activePos.riskUsd * stepRes.netR;
          if (equity > peakEquity) peakEquity = equity;
          const ddPct = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
          if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;
        }

        tradesList.push({
          dossierId: dossier.id,
          direction: dossier.direction,
          signalTime: dossier.triggerCandleTime,
          fillTime: activePos.fillTime,
          exitTime: bar.time,
          outcome,
          exitReason: stepRes.exitReason,
          netR: Number(stepRes.netR.toFixed(3)),
          mfeR: Number(activePos.mfeR.toFixed(2)),
          maeR: Number(activePos.maeR.toFixed(2)),
          holdMinutes: Math.max(1, Math.round((bar.time - activePos.fillTime) / 60_000)),
          htfBias: dossier.htfBias,
          session: dossier.session,
          entryHourUtc: new Date(activePos.fillTime).getUTCHours(),
          targetLabel: dossier.targetLabel,
          plannedNetRR: dossier.netRR,
          bodyRatio: activePos.bodyRatio,
          gappedThroughStop: Boolean(stepRes.gappedThroughStop),
          crossedDataGap: activePos.crossedDataGap || undefined,
          tp1Hit: activePos.tp1Hit || undefined,
          setupGrade: dossier.setupGrade,
          setupArchetype: dossier.setupArchetype,
          playbookId: dossier.playbookId,
          executionRegime: dossier.executionRegime,
          fairValueBand: dossier.fairValueBand,
          fairValueBasis: dossier.fairValueBasis,
          dealingRangeBucket: dossier.dealingRangeBucket,
          psychologyContext: dossier.psychologyContext,
        });
        engine.notifyTradeClosed(bar.time, outcome, stepRes.netR, {
          magnetPrice: dossier.magnetPrice,
          magnetKind: dossier.magnetSwept,
          direction: dossier.direction,
          atr: activePos.triggerAtr,
          entryTimeMs: activePos.fillTime,
        });
        burstFilter.recordClosedOutcome({
          exitTimeMs: bar.time,
          outcome,
          direction: dossier.direction,
          magnetKind: dossier.magnetSwept,
          magnetPrice: dossier.magnetPrice,
          entryPrice: dossier.intendedEntry,
          atr: activePos.triggerAtr,
        });
        lastTradeExitTime = bar.time;
        activePos = null;
      }
    }

    // STEP 3: Feed bar into engine; only accept dossiers whose triggerCandleTime falls inside split
    const dossier = engine.onClosed1mCandle(bar);
    if (dossier && dossier.triggerCandleTime >= boundary.startMs && dossier.triggerCandleTime <= boundary.endMs) {
      dossiersGenerated += 1;
      const effectiveTriggerTf =
        isHighWr15m || isV4 || isV41 || isV5
          ? dossier.triggerTimeframe
          : profile.triggerTf;
      const triggerAtr = getLatestAtr(engine.getCandles(effectiveTriggerTf), 14) ?? 1;
      const inPostCloseCooldown =
        useTrendCooldown &&
        lastTradeExitTime !== null &&
        bar.time - lastTradeExitTime < 3 * TF_MS["5m"];
      if (!activePos && !pendingOrder && !inPostCloseCooldown) {
        const burstDec = burstFilter.evaluate(dossier, triggerAtr);
        if (burstDec.alertSuppressed) {
          hiddenAuditCandidates.push({
            dossier,
            reason: burstDec.visibilityReason,
            triggerAtr,
          });
        } else {
          visibleSignalsCount += 1;
          const isLimit = (dossier.entryType ?? "MARKET") === "LIMIT";
          const expiryMinutes = isLimit
            ? dossier.limitExpiryMinutes ?? profile.entryExpiryMinutes
            : profile.entryExpiryMinutes;
          if (isLimit) {
            limitOrdersPlaced += 1;
          }
          pendingOrder = {
            dossier,
            expiresAt: bar.time + expiryMinutes * 60_000,
            maxAdverseGap: 0.35 * triggerAtr,
            bodyRatio: bodyRatioByDossierId.get(dossier.id) ?? 0.65,
            triggerAtr,
          };
        }
      } else {
        overlapSignalsCount += 1;
        skippedWhileBusy += 1;
      }
    }
  }

  if (pendingOrder) {
    unfilledOrders += 1;
    pendingOrder = null;
  }

  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  let totalHoldMins = 0;
  const loserMfes: number[] = [];
  const winnerMaes: number[] = [];

  for (const t of tradesList) {
    totalHoldMins += t.holdMinutes;
    if (t.outcome === "WIN") {
      wins += 1;
      grossWinR += t.netR;
      winnerMaes.push(t.maeR);
    } else if (t.outcome === "LOSS") {
      losses += 1;
      grossLossR += Math.abs(t.netR);
      loserMfes.push(t.mfeR);
    } else {
      breakevens += 1;
      if (t.netR >= 0) grossWinR += t.netR;
      else grossLossR += Math.abs(t.netR);
    }
  }

  const trades = tradesList.length;
  const totalNetR = grossWinR - grossLossR;
  const winRatePct = trades > 0 ? Number(((wins / trades) * 100).toFixed(2)) : 0;
  const wilson = computeWilson95(wins, trades);
  const tradingDays = countTradingDays(instrument, evalBarsForDays);

  const hiddenByReason: Partial<Record<VisibilityReason, number>> = {};
  let hiddenWins = 0;
  let hiddenLosses = 0;
  let hiddenBreakevens = 0;
  let hiddenTotalNetR = 0;
  for (const hc of hiddenAuditCandidates) {
    hiddenByReason[hc.reason] = (hiddenByReason[hc.reason] ?? 0) + 1;
    const sim = simulateSingleSignalOutcome({
      dossier: hc.dossier,
      candles1m: allCandles1m,
      analysisEndMs: boundary.endMs,
      costs: scaledCosts,
      triggerAtr: hc.triggerAtr,
      minNetRR: effectiveMinNetRR,
      breakevenAtR,
      maxHoldMinutes,
      strategyOverrides: params.strategyOverrides,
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
  const hiddenClosedCount = hiddenWins + hiddenLosses + hiddenBreakevens;

  return {
    split: boundary.name,
    boundary,
    costMultiplier,
    barsInSplit,
    warmupBarsUsed,
    tradingDays,
    dossiersGenerated,
    trades,
    unfilledOrders,
    skippedWhileBusy,
    limitOrdersPlaced,
    limitOrdersFilled,
    limitFillRatePct:
      limitOrdersPlaced > 0
        ? Number(((limitOrdersFilled / limitOrdersPlaced) * 100).toFixed(1))
        : 100,
    openAtRangeEnd: activePos !== null,
    wins,
    losses,
    breakevens,
    winRatePct,
    wilson95LowPct: wilson.lowPct,
    wilson95HighPct: wilson.highPct,
    expectancyR: trades > 0 ? Number((totalNetR / trades).toFixed(3)) : 0,
    totalNetR: Number(totalNetR.toFixed(2)),
    profitFactor:
      grossLossR > 0 ? Number((grossWinR / grossLossR).toFixed(2)) : grossWinR > 0 ? 99 : 0,
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    maxDrawdownR: computeMaxDrawdownR(tradesList.map((t) => t.netR)),
    netReturnPct: Number((((equity - initialEquity) / initialEquity) * 100).toFixed(2)),
    finalEquityUsd: Number(equity.toFixed(2)),
    avgHoldMinutes: trades > 0 ? Number((totalHoldMins / trades).toFixed(1)) : 0,
    medianHoldMinutes: computeMedian(tradesList.map((t) => t.holdMinutes)),
    medianLoserMfeR: median(loserMfes),
    medianWinnerMaeR: median(winnerMaes),
    tradesPerTradingDay: tradingDays > 0 ? Number((trades / tradingDays).toFixed(2)) : 0,
    totalPsychBlocked,
    psychBlocksByReason,
    attribution: buildAttribution(tradesList, candidates),
    tradesList,
    burstFilterAudit: {
      totalSignalsEvaluated: dossiersGenerated,
      visibleSignals: visibleSignalsCount,
      hiddenSignals: hiddenAuditCandidates.length,
      overlapSignals: overlapSignalsCount,
      hiddenByReason,
      hiddenClosedCount,
      hiddenWins,
      hiddenLosses,
      hiddenBreakevens,
      hiddenExpR:
        hiddenClosedCount > 0
          ? Number((hiddenTotalNetR / hiddenClosedCount).toFixed(3))
          : 0,
      hiddenTotalNetR: Number(hiddenTotalNetR.toFixed(2)),
    },
  };
}

/**
 * Runs the 3-way 50% / 25% / 25% embargoed chronological validation suite.
 * Keeps HOLDOUT sealed (null) unless includeHoldout=true.
 */
export function runEmbargoedValidationSuite(params: {
  instrument: Instrument;
  mode: TradingMode;
  candles1m: readonly Candle[];
  costMultiplier?: number;
  includeHoldout?: boolean;
  initialEquityUsd?: number;
  riskPctOverride?: number;
  strategyOverrides?: StrategyExperimentConfig;
}): ValidationSuiteResult {
  const { instrument, mode, candles1m } = params;
  const costMultiplier = params.costMultiplier ?? 1.0;
  const includeHoldout = Boolean(params.includeHoldout);

  const firstMs = candles1m[0]?.time ?? 0;
  const lastMs = candles1m[candles1m.length - 1]?.time ?? 0;
  const boundaries = computeSplitBoundaries(firstMs, lastMs, EMBARGO_MS);

  const DEV = evaluateSplitPartition({
    instrument,
    mode,
    allCandles1m: candles1m,
    boundary: boundaries.DEV,
    costMultiplier,
    initialEquityUsd: params.initialEquityUsd,
    riskPctOverride: params.riskPctOverride,
    strategyOverrides: params.strategyOverrides,
  });

  const VAL = evaluateSplitPartition({
    instrument,
    mode,
    allCandles1m: candles1m,
    boundary: boundaries.VAL,
    costMultiplier,
    initialEquityUsd: params.initialEquityUsd,
    riskPctOverride: params.riskPctOverride,
    strategyOverrides: params.strategyOverrides,
  });

  const HOLDOUT = includeHoldout
    ? evaluateSplitPartition({
        instrument,
        mode,
        allCandles1m: candles1m,
        boundary: boundaries.HOLDOUT,
        costMultiplier,
        initialEquityUsd: params.initialEquityUsd,
        riskPctOverride: params.riskPctOverride,
        strategyOverrides: params.strategyOverrides,
      })
    : null;

  const devValTrades = DEV.trades + VAL.trades;
  const samplePowerMinTrades = SAMPLE_POWER_MIN_TRADES[mode];

  return {
    instrument,
    mode,
    costMultiplier,
    holdoutRevealed: includeHoldout,
    samplePowerMinTrades,
    devValTrades,
    samplePowerOk: devValTrades >= samplePowerMinTrades,
    boundaries,
    splits: { DEV, VAL, HOLDOUT },
  };
}
