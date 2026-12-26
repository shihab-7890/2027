import { StrategyEngine } from "./engine";
import { getLatestAtr, roundToTick } from "./indicators";
import { isXauMarketClosedUtc } from "./regime-gate";
import { resolveEffectiveMinNetRR } from "./scalp-v2";
import { estimateRoundTripCost } from "./sweep-trigger";
import { isV4MultiPlaybookModel } from "./v4-playbook-engine";
import {
  DEFAULT_COSTS,
  MODE_PROFILES,
  TF_MS,
  type Candle,
  type CandidateAuditRecord,
  type CandidateTerminalStatus,
  type CostModel,
  type Direction,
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
} from "./types";

export const EMBARGO_MS = 72 * 60 * 60 * 1000;

export const WARMUP_DAYS_BY_MODE: Record<TradingMode, number> = {
  SCALP: 6,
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
  setupGrade?: SetupGrade;
  setupArchetype?: SetupArchetype;
  playbookId?: PlaybookId;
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
  netReturnPct: number;
  finalEquityUsd: number;
  avgHoldMinutes: number;
  medianLoserMfeR: number;
  medianWinnerMaeR: number;
  tradesPerTradingDay: number;
  totalPsychBlocked: number;
  psychBlocksByReason: Partial<Record<PsychologyBlockReason, number>>;
  attribution: SplitAttribution;
  tradesList: SplitTradeRecord[];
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

interface ActiveSplitPos {
  dossier: TradeDossier;
  fillTime: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  riskUsd: number;
  remainingCostPerUnit: number;
  plannedRiskPerUnit: number;
  mfeR: number;
  maeR: number;
  bodyRatio: number;
  breakevenMoved?: boolean;
}

interface PendingSplitOrder {
  dossier: TradeDossier;
  expiresAt: number;
  maxAdverseGap: number;
  bodyRatio: number;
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

/**
 * Pure 95% Wilson score confidence interval for a binomial win-rate proportion.
 */
export function computeWilson95(
  wins: number,
  total: number
): { lowPct: number; highPct: number } {
  if (total <= 0) return { lowPct: 0, highPct: 0 };
  const clampedWins = Math.max(0, Math.min(total, wins));
  const z = 1.959963984540054;
  const z2 = z * z;
  const p = Math.max(0, Math.min(1, clampedWins / total));
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const halfWidth =
    (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return {
    lowPct: Number((Math.max(0, center - halfWidth) * 100).toFixed(2)),
    highPct: Number((Math.min(1, center + halfWidth) * 100).toFixed(2)),
  };
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return Number(sorted[mid].toFixed(2));
  return Number(((sorted[mid - 1] + sorted[mid]) / 2).toFixed(2));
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
  const isHighWr15m =
    mode === "SCALP" &&
    (scalpModel === "HIGH_WR_15M_PULLBACK" || scalpModel === "HIGH_WR_15M_DUAL");
  const useTrendCooldown =
    mode === "SCALP" &&
    (scalpModel === "TREND_PULLBACK_FVG" || scalpModel === "HYBRID_DUAL_SCALP");
  const breakevenAtR = params.strategyOverrides?.breakevenAtR;
  const maxHoldMinutes = params.strategyOverrides?.maxHoldMinutes;
  const scaledCosts = scaleCosts(DEFAULT_COSTS[instrument], costMultiplier);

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
      if (bar.time > pendingOrder.expiresAt) {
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
              activePos = {
                dossier: d,
                fillTime: bar.time,
                entryPrice: fillPrice,
                stopLoss: d.stopLoss,
                takeProfit: d.takeProfit,
                riskUsd: equity * (d.riskPct / 100),
                remainingCostPerUnit: remainingCost,
                plannedRiskPerUnit: plannedRisk,
                mfeR: 0,
                maeR: 0,
                bodyRatio: pendingOrder.bodyRatio,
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
            activePos = {
              dossier: d,
              fillTime: bar.time,
              entryPrice: fillPrice,
              stopLoss: d.stopLoss,
              takeProfit: d.takeProfit,
              riskUsd: equity * (d.riskPct / 100),
              remainingCostPerUnit: remainingCost,
              plannedRiskPerUnit: plannedRisk,
              mfeR: 0,
              maeR: 0,
              bodyRatio: pendingOrder.bodyRatio,
            };
            engine.notifyTradeOpened(bar.time);
            pendingOrder = null;
          }
        }
      }
    }

    // STEP 2: Evaluate active position intrabar (SL always before TP; limit fill bar cannot claim same-bar TP)
    if (activePos) {
      const {
        dossier,
        entryPrice,
        stopLoss,
        takeProfit,
        riskUsd,
        remainingCostPerUnit,
        plannedRiskPerUnit,
      } = activePos;

      const favMove =
        dossier.direction === "LONG" ? bar.high - entryPrice : entryPrice - bar.low;
      const advMove =
        dossier.direction === "LONG" ? entryPrice - bar.low : bar.high - entryPrice;
      const curMfe =
        !justFilledLimitOnThisBar && plannedRiskPerUnit > 0
          ? Math.max(0, favMove / plannedRiskPerUnit)
          : 0;
      const curMae = plannedRiskPerUnit > 0 ? Math.max(0, advMove / plannedRiskPerUnit) : 0;
      if (curMfe > activePos.mfeR) activePos.mfeR = curMfe;
      if (curMae > activePos.maeR) activePos.maeR = curMae;

      const hitSl =
        dossier.direction === "LONG" ? bar.low <= stopLoss : bar.high >= stopLoss;
      const hitTp = justFilledLimitOnThisBar
        ? false
        : dossier.direction === "LONG"
        ? bar.high >= takeProfit
        : bar.low <= takeProfit;

      if (hitSl || hitTp) {
        let gappedThroughStop = false;
        let exitPrice = hitSl ? stopLoss : takeProfit;
        if (hitSl) {
          if (dossier.direction === "LONG" && bar.open < stopLoss) {
            exitPrice = bar.open;
            gappedThroughStop = true;
          } else if (dossier.direction === "SHORT" && bar.open > stopLoss) {
            exitPrice = bar.open;
            gappedThroughStop = true;
          }
        }
        const grossMove =
          dossier.direction === "LONG" ? exitPrice - entryPrice : entryPrice - exitPrice;
        const netR =
          plannedRiskPerUnit > 0 ? (grossMove - remainingCostPerUnit) / plannedRiskPerUnit : -1;
        const outcome: "WIN" | "LOSS" | "BREAKEVEN" = hitTp
          ? "WIN"
          : activePos.breakevenMoved
          ? netR >= 0.05
            ? "WIN"
            : netR <= -0.05
            ? "LOSS"
            : "BREAKEVEN"
          : "LOSS";
        const exitReason: ExitReason = hitTp
          ? "TP"
          : activePos.breakevenMoved
          ? "BREAKEVEN_STOP"
          : "SL";

        equity += riskUsd * netR;
        if (equity > peakEquity) peakEquity = equity;
        const ddPct = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
        if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;

        tradesList.push({
          dossierId: dossier.id,
          direction: dossier.direction,
          signalTime: dossier.triggerCandleTime,
          fillTime: activePos.fillTime,
          exitTime: bar.time,
          outcome,
          exitReason,
          netR: Number(netR.toFixed(3)),
          mfeR: Number(activePos.mfeR.toFixed(2)),
          maeR: Number(activePos.maeR.toFixed(2)),
          holdMinutes: Math.max(1, Math.round((bar.time - activePos.fillTime) / 60_000)),
          htfBias: dossier.htfBias,
          session: dossier.session,
          entryHourUtc: new Date(activePos.fillTime).getUTCHours(),
          targetLabel: dossier.targetLabel,
          plannedNetRR: dossier.netRR,
          bodyRatio: activePos.bodyRatio,
          gappedThroughStop,
          setupGrade: dossier.setupGrade,
          setupArchetype: dossier.setupArchetype,
          playbookId: dossier.playbookId,
          psychologyContext: dossier.psychologyContext,
        });
        engine.notifyTradeClosed(bar.time, outcome, netR);
        lastTradeExitTime = bar.time;
        activePos = null;
      } else if (
        maxHoldMinutes !== undefined &&
        bar.time - activePos.fillTime >= maxHoldMinutes * 60_000
      ) {
        const exitPrice = bar.close;
        const grossMove =
          dossier.direction === "LONG" ? exitPrice - entryPrice : entryPrice - exitPrice;
        const netR =
          plannedRiskPerUnit > 0 ? (grossMove - remainingCostPerUnit) / plannedRiskPerUnit : -1;
        const outcome: "WIN" | "LOSS" | "BREAKEVEN" =
          netR >= 0.05 ? "WIN" : netR <= -0.05 ? "LOSS" : "BREAKEVEN";
        const exitReason: ExitReason =
          outcome === "WIN"
            ? "TIME_STOP_WIN"
            : outcome === "LOSS"
            ? "TIME_STOP_LOSS"
            : "TIME_STOP_BE";

        equity += riskUsd * netR;
        if (equity > peakEquity) peakEquity = equity;
        const ddPct = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
        if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;

        tradesList.push({
          dossierId: dossier.id,
          direction: dossier.direction,
          signalTime: dossier.triggerCandleTime,
          fillTime: activePos.fillTime,
          exitTime: bar.time,
          outcome,
          exitReason,
          netR: Number(netR.toFixed(3)),
          mfeR: Number(activePos.mfeR.toFixed(2)),
          maeR: Number(activePos.maeR.toFixed(2)),
          holdMinutes: Math.max(1, Math.round((bar.time - activePos.fillTime) / 60_000)),
          htfBias: dossier.htfBias,
          session: dossier.session,
          entryHourUtc: new Date(activePos.fillTime).getUTCHours(),
          targetLabel: dossier.targetLabel,
          plannedNetRR: dossier.netRR,
          bodyRatio: activePos.bodyRatio,
          gappedThroughStop: false,
          setupGrade: dossier.setupGrade,
          setupArchetype: dossier.setupArchetype,
          playbookId: dossier.playbookId,
          psychologyContext: dossier.psychologyContext,
        });
        engine.notifyTradeClosed(bar.time, outcome, netR);
        lastTradeExitTime = bar.time;
        activePos = null;
      } else if (
        breakevenAtR !== undefined &&
        !activePos.breakevenMoved &&
        !justFilledLimitOnThisBar &&
        plannedRiskPerUnit > 0
      ) {
        if (favMove / plannedRiskPerUnit >= breakevenAtR) {
          const beStop = roundToTick(
            dossier.direction === "LONG"
              ? entryPrice + remainingCostPerUnit
              : entryPrice - remainingCostPerUnit,
            scaledCosts.tickSize
          );
          if (
            (dossier.direction === "LONG" && beStop > activePos.stopLoss) ||
            (dossier.direction === "SHORT" && beStop < activePos.stopLoss)
          ) {
            activePos.stopLoss = beStop;
            activePos.breakevenMoved = true;
          }
        }
      }
    }

    // STEP 3: Feed bar into engine; only accept dossiers whose triggerCandleTime falls inside split
    const dossier = engine.onClosed1mCandle(bar);
    if (dossier && dossier.triggerCandleTime >= boundary.startMs && dossier.triggerCandleTime <= boundary.endMs) {
      dossiersGenerated += 1;
      const inPostCloseCooldown =
        useTrendCooldown &&
        lastTradeExitTime !== null &&
        bar.time - lastTradeExitTime < 3 * TF_MS["5m"];
      if (!activePos && !pendingOrder && !inPostCloseCooldown) {
        const effectiveTriggerTf =
          isHighWr15m || isV4 ? dossier.triggerTimeframe : profile.triggerTf;
        const triggerAtr = getLatestAtr(engine.getCandles(effectiveTriggerTf), 14) ?? 1;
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
        };
      } else {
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
    netReturnPct: Number((((equity - initialEquity) / initialEquity) * 100).toFixed(2)),
    finalEquityUsd: Number(equity.toFixed(2)),
    avgHoldMinutes: trades > 0 ? Number((totalHoldMins / trades).toFixed(1)) : 0,
    medianLoserMfeR: median(loserMfes),
    medianWinnerMaeR: median(winnerMaes),
    tradesPerTradingDay: tradingDays > 0 ? Number((trades / tradingDays).toFixed(2)) : 0,
    totalPsychBlocked,
    psychBlocksByReason,
    attribution: buildAttribution(tradesList, candidates),
    tradesList,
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
