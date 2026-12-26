import { StrategyEngine } from "./engine";
import { getLatestAtr, roundToTick } from "./indicators";
import type { RegimeGateConfig } from "./regime-gate";
import { resolveEffectiveMinNetRR } from "./scalp-v2";
import { estimateRoundTripCost } from "./sweep-trigger";
import { isV4MultiPlaybookModel } from "./v4-playbook-engine";
import {
  DEFAULT_COSTS,
  MODE_PROFILES,
  TF_MS,
  type BacktestResult,
  type Candle,
  type CostModel,
  type ExitReason,
  type HourlyBucket,
  type Instrument,
  type SimulatedTrade,
  type SplitMetrics,
  type StrategyExperimentConfig,
  type TradeDossier,
  type TradingMode,
} from "./types";

interface ActivePosition {
  dossier: TradeDossier;
  fillTime: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  riskUsd: number;
  /** Exact unembedded cost still owed on exit (exit half-spread + exit slippage + round-trip commission) */
  remainingCostPerUnit: number;
  /** Exact planned loss per unit if stopped at stopLoss without gap */
  plannedRiskPerUnit: number;
  breakevenMoved?: boolean;
}

interface PendingOrder {
  dossier: TradeDossier;
  expiresAt: number;
  maxAdverseGap: number;
}

/**
 * Computes compounded equity & drawdown independently for any trade slice starting from `initialEquity`,
 * avoiding split-boundary distortion where Out-of-Sample inherits In-Sample dollar sizing.
 */
function computeSplitMetrics(
  label: string,
  trades: readonly SimulatedTrade[],
  initialEquity: number
): SplitMetrics {
  let equity = initialEquity;
  let peak = initialEquity;
  let maxDdPct = 0;
  let wins = 0;
  let losses = 0;
  let grossWinR = 0;
  let grossLossR = 0;

  for (const t of trades) {
    const riskUsd = equity * (t.riskPct / 100);
    const pnl = riskUsd * t.netR;
    equity += pnl;
    if (equity > peak) peak = equity;
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd > maxDdPct) maxDdPct = dd;

    if (t.outcome === "WIN") {
      wins += 1;
      grossWinR += t.netR;
    } else if (t.outcome === "LOSS") {
      losses += 1;
      grossLossR += Math.abs(t.netR);
    } else {
      if (t.netR >= 0) grossWinR += t.netR;
      else grossLossR += Math.abs(t.netR);
    }
  }

  const total = trades.length;
  const winRatePct = total > 0 ? (wins / total) * 100 : 0;
  const expectancyR = total > 0 ? (grossWinR - grossLossR) / total : 0;
  const profitFactor = grossLossR > 0 ? grossWinR / grossLossR : grossWinR > 0 ? 99 : 0;
  const netReturnPct = ((equity - initialEquity) / initialEquity) * 100;

  return {
    label,
    trades: total,
    wins,
    losses,
    winRatePct: Number(winRatePct.toFixed(2)),
    expectancyR: Number(expectancyR.toFixed(3)),
    profitFactor: Number(profitFactor.toFixed(2)),
    maxDrawdownPct: Number(maxDdPct.toFixed(2)),
    netReturnPct: Number(netReturnPct.toFixed(2)),
    finalEquityUsd: Number(equity.toFixed(2)),
  };
}

function scaleCostModel(base: CostModel, multiplier: number): CostModel {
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
 * Fast In-Memory Next-Minute-Open Backtester.
 * - Shares the exact StrategyEngine as live mode.
 * - Scales both fixed (XAUUSD) and percentage (BTCUSD) fees/slippage under cost stress.
 * - Zero double-charging: entry embeds (halfSpread + entrySlip); exit deducts the exact remainder.
 * - Revalidates Net R:R at actual fill open (without peeking at bar H/L/C).
 * - Worst-case intrabar tie-breaking: SL evaluated before TP; gap-through-stop fills at adverse open.
 * - Supports optional end-of-bar breakevenAtR ratchet and maxHoldMinutes time-stop (zero lookahead).
 * - Exact ledger reconciliation: dossiersGenerated = closed + unfilled + skippedWhileBusy + openAtRangeEnd.
 */
export function runFastBacktest(params: {
  instrument: Instrument;
  mode: TradingMode;
  candles1m: readonly Candle[];
  initialEquityUsd?: number;
  riskPctOverride?: number;
  costMultiplier?: number;
  regimeConfig?: Partial<RegimeGateConfig>;
  strategyOverrides?: StrategyExperimentConfig;
}): BacktestResult {
  const startClock = Date.now();
  const { instrument, mode, candles1m } = params;
  const initialEquity = params.initialEquityUsd ?? 10_000;
  const costMultiplier = params.costMultiplier ?? 1.0;

  const scaledCosts = scaleCostModel(DEFAULT_COSTS[instrument], costMultiplier);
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

  const engine = new StrategyEngine({
    instrument,
    mode,
    costModel: scaledCosts,
    regimeConfig: params.regimeConfig,
    riskPctOverride: params.riskPctOverride,
    strategyOverrides: params.strategyOverrides,
  });

  let equity = initialEquity;
  let pendingOrder: PendingOrder | null = null;
  let activePos: ActivePosition | null = null;
  let lastTradeExitTime: number | null = null;
  let dossiersGenerated = 0;
  let unfilledOrders = 0;
  let skippedWhileBusy = 0;
  let limitOrdersPlaced = 0;
  let limitOrdersFilled = 0;

  const closedTrades: SimulatedTrade[] = [];
  const equityCurve: { time: number; equity: number }[] = [];

  for (let i = 0; i < candles1m.length; i++) {
    const bar = candles1m[i];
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
            const entryEmbeddedCost = fillCosts.entryEmbeddedCost;
            const remainingCostPerUnit = fillCosts.remainingExitCost;
            const fillPrice =
              d.direction === "LONG"
                ? limitAnchor + entryEmbeddedCost
                : limitAnchor - entryEmbeddedCost;

            const rawRiskAtFill =
              d.direction === "LONG" ? fillPrice - d.stopLoss : d.stopLoss - fillPrice;
            const rawRewardAtFill =
              d.direction === "LONG" ? d.takeProfit - fillPrice : fillPrice - d.takeProfit;
            const plannedRiskPerUnit = rawRiskAtFill + remainingCostPerUnit;
            const plannedRewardPerUnit = rawRewardAtFill - remainingCostPerUnit;
            const actualNetRR =
              plannedRiskPerUnit > 0 ? plannedRewardPerUnit / plannedRiskPerUnit : 0;

            if (plannedRiskPerUnit <= 0 || actualNetRR < effectiveMinNetRR) {
              unfilledOrders += 1;
              pendingOrder = null;
            } else {
              limitOrdersFilled += 1;
              justFilledLimitOnThisBar = true;
              const riskUsd = equity * (d.riskPct / 100);
              activePos = {
                dossier: d,
                fillTime: bar.time,
                entryPrice: fillPrice,
                stopLoss: d.stopLoss,
                takeProfit: d.takeProfit,
                riskUsd,
                remainingCostPerUnit,
                plannedRiskPerUnit,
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
          const entryEmbeddedCost = fillCosts.entryEmbeddedCost;
          const remainingCostPerUnit = fillCosts.remainingExitCost;

          const fillPrice =
            d.direction === "LONG"
              ? bar.open + entryEmbeddedCost
              : bar.open - entryEmbeddedCost;

          const adverseGap =
            d.direction === "LONG"
              ? bar.open - d.intendedEntry
              : d.intendedEntry - bar.open;

          const gappedPastStop =
            d.direction === "LONG" ? fillPrice <= d.stopLoss : fillPrice >= d.stopLoss;
          const gappedPastTarget =
            d.direction === "LONG" ? fillPrice >= d.takeProfit : fillPrice <= d.takeProfit;

          const rawRiskAtFill =
            d.direction === "LONG" ? fillPrice - d.stopLoss : d.stopLoss - fillPrice;
          const rawRewardAtFill =
            d.direction === "LONG" ? d.takeProfit - fillPrice : fillPrice - d.takeProfit;

          // Exact planned loss & profit per unit from fillPrice after remaining exit cost
          const plannedRiskPerUnit = rawRiskAtFill + remainingCostPerUnit;
          const plannedRewardPerUnit = rawRewardAtFill - remainingCostPerUnit;
          const actualNetRR =
            plannedRiskPerUnit > 0 ? plannedRewardPerUnit / plannedRiskPerUnit : 0;

          if (
            gappedPastStop ||
            gappedPastTarget ||
            adverseGap > pendingOrder.maxAdverseGap ||
            plannedRiskPerUnit <= 0 ||
            actualNetRR < effectiveMinNetRR
          ) {
            unfilledOrders += 1;
            pendingOrder = null;
          } else {
            const riskUsd = equity * (d.riskPct / 100);
            activePos = {
              dossier: d,
              fillTime: bar.time,
              entryPrice: fillPrice,
              stopLoss: d.stopLoss,
              takeProfit: d.takeProfit,
              riskUsd,
              remainingCostPerUnit,
              plannedRiskPerUnit,
            };
            engine.notifyTradeOpened(bar.time);
            pendingOrder = null;
          }
        }
      }
    }

    // STEP 2: Evaluate active position intrabar (SL ALWAYS evaluated before TP)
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

      const hitSl =
        dossier.direction === "LONG" ? bar.low <= stopLoss : bar.high >= stopLoss;
      const hitTp = justFilledLimitOnThisBar
        ? false
        : dossier.direction === "LONG"
        ? bar.high >= takeProfit
        : bar.low <= takeProfit;

      if (hitSl || hitTp) {
        let gappedThroughStop = false;
        let exitPrice: number;

        if (hitSl) {
          // Honest gap-through-stop: if bar opens beyond stop, exit fills at adverse bar.open
          if (dossier.direction === "LONG" && bar.open < stopLoss) {
            exitPrice = bar.open;
            gappedThroughStop = true;
          } else if (dossier.direction === "SHORT" && bar.open > stopLoss) {
            exitPrice = bar.open;
            gappedThroughStop = true;
          } else {
            exitPrice = stopLoss;
          }
        } else {
          // Conservative TP: fills strictly at takeProfit (no fictional favorable gap bonus)
          exitPrice = takeProfit;
        }

        const grossMove =
          dossier.direction === "LONG"
            ? exitPrice - entryPrice
            : entryPrice - exitPrice;
        const netMove = grossMove - remainingCostPerUnit;
        const netR = plannedRiskPerUnit > 0 ? netMove / plannedRiskPerUnit : -1;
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
        const pnlUsd = riskUsd * netR;

        equity += pnlUsd;
        closedTrades.push({
          dossierId: dossier.id,
          instrument,
          mode,
          direction: dossier.direction,
          signalTime: dossier.createdAt,
          fillTime: activePos.fillTime,
          exitTime: bar.time,
          entryPrice: Number(entryPrice.toFixed(2)),
          stopLoss,
          takeProfit,
          exitPrice: Number(exitPrice.toFixed(2)),
          outcome,
          exitReason,
          riskPct: dossier.riskPct,
          netR: Number(netR.toFixed(3)),
          pnlUsd: Number(pnlUsd.toFixed(2)),
          session: dossier.session,
          entryHourUtc: new Date(activePos.fillTime).getUTCHours(),
          magnetSwept: dossier.magnetSwept,
          setupGrade: dossier.setupGrade,
          setupArchetype: dossier.setupArchetype,
          playbookId: dossier.playbookId,
          psychologyContext: dossier.psychologyContext,
          gappedThroughStop: gappedThroughStop || undefined,
        });
        equityCurve.push({ time: bar.time, equity: Number(equity.toFixed(2)) });
        engine.notifyTradeClosed(bar.time, outcome, netR);
        lastTradeExitTime = bar.time;
        activePos = null;
      } else if (
        maxHoldMinutes !== undefined &&
        bar.time - activePos.fillTime >= maxHoldMinutes * 60_000
      ) {
        const exitPrice = bar.close;
        const grossMove =
          dossier.direction === "LONG"
            ? exitPrice - entryPrice
            : entryPrice - exitPrice;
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
        const pnlUsd = riskUsd * netR;

        equity += pnlUsd;
        closedTrades.push({
          dossierId: dossier.id,
          instrument,
          mode,
          direction: dossier.direction,
          signalTime: dossier.createdAt,
          fillTime: activePos.fillTime,
          exitTime: bar.time,
          entryPrice: Number(entryPrice.toFixed(2)),
          stopLoss,
          takeProfit,
          exitPrice: Number(exitPrice.toFixed(2)),
          outcome,
          exitReason,
          riskPct: dossier.riskPct,
          netR: Number(netR.toFixed(3)),
          pnlUsd: Number(pnlUsd.toFixed(2)),
          session: dossier.session,
          entryHourUtc: new Date(activePos.fillTime).getUTCHours(),
          magnetSwept: dossier.magnetSwept,
          setupGrade: dossier.setupGrade,
          setupArchetype: dossier.setupArchetype,
          playbookId: dossier.playbookId,
          psychologyContext: dossier.psychologyContext,
        });
        equityCurve.push({ time: bar.time, equity: Number(equity.toFixed(2)) });
        engine.notifyTradeClosed(bar.time, outcome, netR);
        lastTradeExitTime = bar.time;
        activePos = null;
      } else if (
        breakevenAtR !== undefined &&
        !activePos.breakevenMoved &&
        !justFilledLimitOnThisBar &&
        plannedRiskPerUnit > 0
      ) {
        // End-of-bar breakeven ratchet (applies strictly on subsequent 1m bars, zero same-bar lookahead)
        const favMove =
          dossier.direction === "LONG"
            ? bar.high - entryPrice
            : entryPrice - bar.low;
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

    // STEP 3: Feed closed 1m candle into pure StrategyEngine
    const dossier = engine.onClosed1mCandle(bar);
    if (dossier) {
      dossiersGenerated += 1;
      const inPostCloseCooldown =
        useTrendCooldown &&
        lastTradeExitTime !== null &&
        bar.time - lastTradeExitTime < 3 * TF_MS["5m"];
      if (!activePos && !pendingOrder && !inPostCloseCooldown) {
        const effectiveTriggerTf =
          isHighWr15m || isV4 ? dossier.triggerTimeframe : profile.triggerTf;
        const triggerAtr = getLatestAtr(engine.getCandles(effectiveTriggerTf), 14) ?? 1;
        const expiryMinutes =
          (dossier.entryType ?? "MARKET") === "LIMIT"
            ? dossier.limitExpiryMinutes ?? profile.entryExpiryMinutes
            : profile.entryExpiryMinutes;
        if ((dossier.entryType ?? "MARKET") === "LIMIT") {
          limitOrdersPlaced += 1;
        }
        pendingOrder = {
          dossier,
          expiresAt: bar.time + expiryMinutes * 60_000,
          maxAdverseGap: 0.35 * triggerAtr,
        };
      } else {
        skippedWhileBusy += 1;
      }
    }
  }

  // Finalize any still-pending order at range end cleanly (no future fill)
  if (pendingOrder) {
    unfilledOrders += 1;
    pendingOrder = null;
  }

  // Split 67% In-Sample / 33% Out-of-Sample by candle timeline
  const splitIdx = Math.floor(candles1m.length * 0.67);
  const splitTime = candles1m[splitIdx]?.time ?? Number.MAX_SAFE_INTEGER;
  const isTrades = closedTrades.filter((t) => t.signalTime < splitTime);
  const oosTrades = closedTrades.filter((t) => t.signalTime >= splitTime);

  // Hourly Loss Autopsy
  const hourMap = new Map<number, { trades: number; wins: number; netR: number }>();
  for (const t of closedTrades) {
    const cur = hourMap.get(t.entryHourUtc) ?? { trades: 0, wins: 0, netR: 0 };
    cur.trades += 1;
    if (t.outcome === "WIN") cur.wins += 1;
    cur.netR += t.netR;
    hourMap.set(t.entryHourUtc, cur);
  }
  const hourlyBreakdown: HourlyBucket[] = Array.from(hourMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([hourUtc, v]) => ({
      hourUtc,
      trades: v.trades,
      wins: v.wins,
      winRatePct: Number(((v.wins / v.trades) * 100).toFixed(1)),
      netR: Number(v.netR.toFixed(2)),
    }));

  return {
    instrument,
    mode,
    barsProcessed: candles1m.length,
    durationMs: Date.now() - startClock,
    dossiersGenerated,
    unfilledOrders,
    skippedWhileBusy,
    limitOrdersPlaced,
    limitOrdersFilled,
    openAtRangeEnd: activePos !== null,
    overall: computeSplitMetrics("Full Sample", closedTrades, initialEquity),
    inSample: computeSplitMetrics("In-Sample (First 67%)", isTrades, initialEquity),
    outOfSample: computeSplitMetrics("Out-of-Sample (Last 33%)", oosTrades, initialEquity),
    hourlyBreakdown,
    equityCurve,
    recentTrades: closedTrades.slice(-50).reverse(),
  };
}
