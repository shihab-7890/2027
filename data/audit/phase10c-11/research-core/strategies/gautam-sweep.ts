import { computeWilderAtrSeries, estimateRoundTripCost, getCandleGeometry } from "../indicators";
import { isXauMarketClosedUtc } from "../regime-gate";
import type { Candle, CostModel, Direction, Instrument } from "../types";
import {
  buildConfirmedPivots,
  findFirstBarIdxAtOrAfter,
  getAtrAt,
  getCausalH1Bias,
  isInGautamSessionUtc,
  isUsMacro0830EtWindow,
  ONE_HOUR_MS,
  resampleClosedBars,
  simulateResearchTrade,
  tfToMs,
  utcDayKey,
  type ResearchTf,
  type ResearchTrade,
} from "./sim-utils";

export type GautamLevelSet = "PDH_PDL_ONLY" | "PDH_PDL_PLUS_SESSIONS";
export type GautamEntryMode = "TWO_BAR_CONFIRM" | "SINGLE_BAR_RECLAIM";
export type GautamFillMode = "STOP_BREAK" | "MARKET_NEXT_OPEN";
export type GautamH1BiasFilter = "OFF" | "NON_OPPOSING" | "STRICT_ALIGNED";
export type GautamExitMode =
  | "FIXED_1_25"
  | "FIXED_1_50"
  | "FIXED_2_00"
  | "FIXED_3_00"
  | "OPPOSITE_PDH_PDL"
  | "SCALED_50_25_25"
  | "SPLIT_50_25_25_TRAIL"
  | "SPLIT_50_TP1_SWING_BE_TP2";

export interface GautamSweepConfig {
  id: string;
  instrument: Instrument;
  tf: ResearchTf;
  levelSet: GautamLevelSet;
  entryMode?: GautamEntryMode;
  fillMode?: GautamFillMode;
  exitMode: GautamExitMode;
  h1BiasFilter?: GautamH1BiasFilter;
  minStopPctOfPrice?: number | null;
  maxStopPctOfPrice?: number | null;
  hardOpposingWallDistNetR?: number | null;
  maxBarsToTriggerCandle?: number;
  fixSundayStubPdhPdl?: boolean;
  usMacro0830Guard?: boolean;
  reclaimClose?: boolean;
  stopBufferAtrMult?: number;
  costs: CostModel;
  evalStartMs: number;
  evalEndMs: number;
}

interface DailyLevelSnapshot {
  pdh: number;
  pdl: number;
}

interface ActiveLevel {
  kind: string;
  side: "HIGH" | "LOW";
  price: number;
  oppositePrice: number | null;
  dayKey: string;
}

/**
 * Research status metadata: retired from production consideration after Phase 2 audit
 * (0/96 configs passed promotion gates across 8 real 2026 months). Preserved for research only.
 */
export const GAUTAM_SWEEP_STATUS = "RESEARCH_EXPERIMENTAL" as const;

/**
 * Pure causal Gautam Jha PDH/PDL (+ optional ASIA/LONDON) Liquidity Sweep Reclaim engine.
 * Status: RESEARCH_EXPERIMENTAL (not promoted into core V4.5 portfolio).
 * - Zero Node/React/SQLite/fetch/env dependencies.
 * - Prior UTC trading day PDH/PDL strictly excludes weekend gaps.
 * - Session window: 07:00–16:00 UTC (12:30–21:30 IST).
 */
export function runGautamSweepBacktest(
  bars1m: readonly Candle[],
  cfg: GautamSweepConfig
): ResearchTrade[] {
  const {
    id,
    instrument,
    tf,
    levelSet,
    fillMode = "STOP_BREAK",
    exitMode,
    h1BiasFilter = "OFF",
    minStopPctOfPrice = null,
    maxStopPctOfPrice = 0.012,
    hardOpposingWallDistNetR = null,
    maxBarsToTriggerCandle,
    fixSundayStubPdhPdl = true,
    usMacro0830Guard = false,
    reclaimClose = tf !== "1m",
    stopBufferAtrMult = 0.15,
    costs,
    evalStartMs,
    evalEndMs,
  } = cfg;
  const effectiveMaxBars = maxBarsToTriggerCandle ?? (tf === "1m" ? 4 : 2);
  const entryMode: GautamEntryMode =
    cfg.entryMode ?? (tf === "1m" ? "TWO_BAR_CONFIRM" : "TWO_BAR_CONFIRM");

  const tfMs = tfToMs(tf);
  const barsTf = resampleClosedBars(bars1m, tf);
  const bars1h = tf === "1h" ? barsTf : resampleClosedBars(bars1m, "1h");
  const atrSeries = computeWilderAtrSeries(barsTf, 14);
  const pivots =
    exitMode === "SCALED_50_25_25" ||
    exitMode === "SPLIT_50_25_25_TRAIL" ||
    exitMode === "SPLIT_50_TP1_SWING_BE_TP2"
      ? buildConfirmedPivots(barsTf, tfMs, 2, 2)
      : undefined;

  // Precompute causal prior-day PDH/PDL and completed session highs/lows by UTC day
  const dayHighLow = new Map<string, { h: number; l: number; count: number; firstMs: number; lastMs: number }>();
  const asiaHighLow = new Map<string, { h: number; l: number }>();
  const londonHighLow = new Map<string, { h: number; l: number }>();
  const orderedDays: string[] = [];

  for (let i = 0; i < bars1m.length; i++) {
    const b = bars1m[i];
    if (instrument === "XAUUSD" && isXauMarketClosedUtc(b.time, b)) continue;
    const dk = utcDayKey(b.time);
    let hl = dayHighLow.get(dk);
    if (!hl) {
      hl = { h: b.high, l: b.low, count: 1, firstMs: b.time, lastMs: b.time };
      dayHighLow.set(dk, hl);
      orderedDays.push(dk);
    } else {
      if (b.high > hl.h) hl.h = b.high;
      if (b.low < hl.l) hl.l = b.low;
      hl.count += 1;
      hl.lastMs = b.time;
    }

    const d = new Date(b.time);
    const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
    if (mins < 6 * 60 + 30) {
      const a = asiaHighLow.get(dk);
      if (!a) asiaHighLow.set(dk, { h: b.high, l: b.low });
      else {
        if (b.high > a.h) a.h = b.high;
        if (b.low < a.l) a.l = b.low;
      }
    } else if (mins >= 7 * 60 && mins < 12 * 60) {
      const l = londonHighLow.get(dk);
      if (!l) londonHighLow.set(dk, { h: b.high, l: b.low });
      else {
        if (b.high > l.h) l.h = b.high;
        if (b.low < l.l) l.l = b.low;
      }
    }
  }

  // Build map dayKey -> prior valid completed trading day PDH/PDL.
  // For XAUUSD when fixSundayStubPdhPdl is true, skip <6h Sunday reopen stub sessions so Monday keeps Friday's PDH/PDL.
  const priorDayMap = new Map<string, DailyLevelSnapshot>();
  let lastValidDay: DailyLevelSnapshot | null = null;
  for (let i = 0; i < orderedDays.length; i++) {
    const dk = orderedDays[i];
    if (lastValidDay) {
      priorDayMap.set(dk, lastValidDay);
    }
    const cur = dayHighLow.get(dk);
    if (!cur) continue;
    const isSundayUtc = new Date(cur.firstMs).getUTCDay() === 0;
    const spanMs = cur.lastMs - cur.firstMs + 60_000;
    const isShortSundayStub =
      fixSundayStubPdhPdl &&
      instrument === "XAUUSD" &&
      isSundayUtc &&
      (spanMs < 6 * ONE_HOUR_MS || cur.count < 360);
    if (!isShortSundayStub) {
      lastValidDay = { pdh: cur.h, pdl: cur.l };
    }
  }

  const getActiveLevels = (barCloseMs: number, dk: string): ActiveLevel[] => {
    const levels: ActiveLevel[] = [];
    const pd = priorDayMap.get(dk);
    if (pd) {
      levels.push({ kind: "PDH", side: "HIGH", price: pd.pdh, oppositePrice: pd.pdl, dayKey: dk });
      levels.push({ kind: "PDL", side: "LOW", price: pd.pdl, oppositePrice: pd.pdh, dayKey: dk });
    }
    if (levelSet === "PDH_PDL_PLUS_SESSIONS") {
      const d = new Date(barCloseMs);
      const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
      // ASIA completed strictly after 06:30 UTC
      if (mins >= 6 * 60 + 30) {
        const a = asiaHighLow.get(dk);
        if (a) {
          levels.push({ kind: "ASIA_H", side: "HIGH", price: a.h, oppositePrice: a.l, dayKey: dk });
          levels.push({ kind: "ASIA_L", side: "LOW", price: a.l, oppositePrice: a.h, dayKey: dk });
        }
      }
      // LONDON completed strictly after 12:00 UTC
      if (mins >= 12 * 60) {
        const l = londonHighLow.get(dk);
        if (l) {
          levels.push({ kind: "LONDON_H", side: "HIGH", price: l.h, oppositePrice: l.l, dayKey: dk });
          levels.push({ kind: "LONDON_L", side: "LOW", price: l.l, oppositePrice: l.h, dayKey: dk });
        }
      }
    }
    return levels;
  };

  interface PendingSweep {
    direction: Direction;
    level: ActiveLevel;
    sweepExtreme: number;
    sweepBarIdx: number;
    armedAtCloseMs: number;
    expiresAfterIdx: number;
  }

  const trades: ResearchTrade[] = [];
  const usedLevelKeys = new Set<string>();
  let pending: PendingSweep | null = null;
  let busyUntilMs = 0;

  for (let i = 15; i < barsTf.length; i++) {
    const bar = barsTf[i];
    const barCloseMs = bar.time + tfMs;
    if (barCloseMs > evalEndMs) break;
    if (barCloseMs < evalStartMs) continue;
    if (instrument === "XAUUSD" && isXauMarketClosedUtc(bar.time, bar)) continue;

    // Expire pending sweep (index-based OR gap-safe elapsed wall-time dwell)
    if (
      pending &&
      (i > pending.expiresAfterIdx || barCloseMs - pending.armedAtCloseMs > effectiveMaxBars * tfMs)
    ) {
      pending = null;
    }

    if (!isInGautamSessionUtc(bar.time)) {
      pending = null;
      continue;
    }
    if (usMacro0830Guard && isUsMacro0830EtWindow(barCloseMs)) continue;
    if (barCloseMs <= busyUntilMs) continue;

    const atr = getAtrAt(atrSeries, i);
    if (!atr) continue;

    const dk = utcDayKey(bar.time);
    const levels = getActiveLevels(barCloseMs, dk);
    const geom = getCandleGeometry(bar);

    let signalDir: Direction | null = null;
    let signalLevel: ActiveLevel | null = null;
    let sweepExtreme = 0;

    // Check confirmation of pending 2-bar sweep FIRST
    if (pending && i > pending.sweepBarIdx) {
      const isConfirm =
        pending.direction === "LONG"
          ? geom.isBullish && geom.bodyRatio >= 0.35
          : geom.isBearish && geom.bodyRatio >= 0.35;
      if (isConfirm) {
        signalDir = pending.direction;
        signalLevel = pending.level;
        sweepExtreme =
          pending.direction === "LONG"
            ? Math.min(pending.sweepExtreme, bar.low)
            : Math.max(pending.sweepExtreme, bar.high);
        pending = null;
      }
    }

    // Detect fresh sweep on closed candle `bar`
    if (!signalDir && !pending) {
      for (const lv of levels) {
        const uk = `${dk}:${lv.kind}:${lv.side}`;
        if (usedLevelKeys.has(uk)) continue;

        if (lv.side === "LOW" && bar.low < lv.price) {
          const reclaimed = bar.close > lv.price;
          const strongGreen = geom.isBullish && geom.bodyRatio >= 0.35;
          if (entryMode === "SINGLE_BAR_RECLAIM") {
            if (reclaimed && strongGreen) {
              signalDir = "LONG";
              signalLevel = lv;
              sweepExtreme = bar.low;
              break;
            }
          } else {
            // TWO_BAR_CONFIRM: 1m control allows sweep-then-first-green; higher TFs enforce reclaimClose when enabled
            if ((!reclaimClose || reclaimed) && strongGreen) {
              // Sweep bar itself already printed strong green reclaim -> trigger on next bar break of bar.high
              signalDir = "LONG";
              signalLevel = lv;
              sweepExtreme = bar.low;
              break;
            } else if (!reclaimClose || reclaimed) {
              pending = {
                direction: "LONG",
                level: lv,
                sweepExtreme: bar.low,
                sweepBarIdx: i,
                armedAtCloseMs: barCloseMs,
                expiresAfterIdx: i + effectiveMaxBars,
              };
              break;
            }
          }
        } else if (lv.side === "HIGH" && bar.high > lv.price) {
          const reclaimed = bar.close < lv.price;
          const strongRed = geom.isBearish && geom.bodyRatio >= 0.35;
          if (entryMode === "SINGLE_BAR_RECLAIM") {
            if (reclaimed && strongRed) {
              signalDir = "SHORT";
              signalLevel = lv;
              sweepExtreme = bar.high;
              break;
            }
          } else {
            if ((!reclaimClose || reclaimed) && strongRed) {
              signalDir = "SHORT";
              signalLevel = lv;
              sweepExtreme = bar.high;
              break;
            } else if (!reclaimClose || reclaimed) {
              pending = {
                direction: "SHORT",
                level: lv,
                sweepExtreme: bar.high,
                sweepBarIdx: i,
                armedAtCloseMs: barCloseMs,
                expiresAfterIdx: i + effectiveMaxBars,
              };
              break;
            }
          }
        }
      }
    }

    if (!signalDir || !signalLevel) continue;

    // Optional Sidhant 1H bias filter
    if (h1BiasFilter !== "OFF") {
      const bias = getCausalH1Bias(bars1h, barCloseMs);
      if (h1BiasFilter === "NON_OPPOSING") {
        if ((signalDir === "LONG" && bias === "BEAR") || (signalDir === "SHORT" && bias === "BULL")) {
          continue;
        }
      } else if (h1BiasFilter === "STRICT_ALIGNED") {
        if ((signalDir === "LONG" && bias !== "BULL") || (signalDir === "SHORT" && bias !== "BEAR")) {
          continue;
        }
      }
    }

    const triggerPrice = signalDir === "LONG" ? bar.high : bar.low;
    const stopLoss =
      signalDir === "LONG"
        ? sweepExtreme - stopBufferAtrMult * atr
        : sweepExtreme + stopBufferAtrMult * atr;

    // Optional opposing ERL wall net R check
    if (hardOpposingWallDistNetR !== null && hardOpposingWallDistNetR > 0) {
      const opp = levels
        .filter((l) =>
          signalDir === "LONG" ? l.price > triggerPrice : l.price < triggerPrice
        )
        .sort((a, b) =>
          signalDir === "LONG" ? a.price - b.price : b.price - a.price
        )[0];
      if (opp) {
        const estCost = estimateRoundTripCost(
          instrument,
          triggerPrice,
          costs,
          undefined,
          fillMode === "MARKET_NEXT_OPEN" ? "MARKET" : "MARKET"
        ).roundTripCost;
        const riskEst = Math.abs(triggerPrice - stopLoss) + estCost;
        const distEst = Math.abs(opp.price - triggerPrice) - estCost;
        if (riskEst > 0 && distEst / riskEst < hardOpposingWallDistNetR) {
          continue;
        }
      }
    }

    const fillStartIdx = findFirstBarIdxAtOrAfter(bars1m, barCloseMs);
    const maxFillTimeMs = barCloseMs + 2 * tfMs;

    // Find nearest opposing swing prices for SPLIT_50_TP1_SWING_BE_TP2
    let swingTp1Price: number | null = null;
    let swingTp2Price: number | null = null;
    if (exitMode === "SPLIT_50_TP1_SWING_BE_TP2" && pivots) {
      const opps = pivots
        .filter(
          (p) =>
            p.confirmedAtMs <= barCloseMs &&
            (signalDir === "LONG"
              ? p.side === "HIGH" && p.price > triggerPrice
              : p.side === "LOW" && p.price < triggerPrice)
        )
        .sort((a, b) =>
          signalDir === "LONG" ? a.price - b.price : b.price - a.price
        );
      if (opps[0]) swingTp1Price = opps[0].price;
      if (opps[1]) swingTp2Price = opps[1].price;
    }

    const mappedExitMode =
      exitMode === "OPPOSITE_PDH_PDL"
        ? "OPPOSITE_LEVEL"
        : exitMode === "SCALED_50_25_25"
          ? "SPLIT_50_25_25_TRAIL"
          : exitMode;

    const trade = simulateResearchTrade({
      moduleId: id,
      instrument,
      bars1m,
      fillStartIdx,
      maxFillTimeMs,
      direction: signalDir,
      levelKind: signalLevel.kind,
      levelPrice: signalLevel.price,
      signalTime: barCloseMs,
      entryMode: fillMode,
      triggerPrice,
      stopLoss,
      costs,
      exitMode: mappedExitMode,
      oppositeTargetPrice: signalLevel.oppositePrice,
      swingTp1Price,
      swingTp2Price,
      confirmedPivots: pivots,
      trailBuffer: 0.1 * atr,
      minStopPctOfPrice,
      maxStopPctOfPrice,
    });

    if (trade) {
      usedLevelKeys.add(`${dk}:${signalLevel.kind}:${signalLevel.side}`);
      busyUntilMs = trade.exitTime;
      trades.push(trade);
    }
  }

  return trades;
}

export { ONE_HOUR_MS };
