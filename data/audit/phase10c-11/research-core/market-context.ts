import {
  extractAlternatingSwings,
  findConfirmedPivots,
  getCandleGeometry,
  getLatestAtr,
  getLatestEma,
} from "./indicators";
import { evaluateLiquidityTrap } from "./liquidity-trap";
import { classifyMarketBehaviour } from "./market-behaviour";
import { isXauMarketClosedUtc } from "./regime-gate";
import { MtfRingAggregator } from "./ring-buffer";
import {
  TF_MS,
  type Candle,
  type Direction,
  type Instrument,
  type MarketContextCondition,
  type MarketContextHtfDirection,
  type MarketContextLevelKind,
  type MarketContextLevelLifecycle,
  type MarketContextLiquidityState,
  type MarketContextLocationTag,
  type MarketContextSnapshot,
  type MarketContextWarningCode,
  type StructuralLevelSummary,
  type Timeframe,
  type TradeDossier,
  type TradeMarketContextAssessment,
} from "./types";

const LEVEL_PRIORITY: Record<MarketContextLevelKind, number> = {
  PWH: 9,
  PWL: 9,
  PDH: 8,
  PDL: 8,
  H4_SWING_HIGH: 7,
  H4_SWING_LOW: 7,
  H1_SWING_HIGH: 6,
  H1_SWING_LOW: 6,
  LONDON_HIGH: 5,
  LONDON_LOW: 5,
  ASIA_HIGH: 4,
  ASIA_LOW: 4,
  EQH: 3,
  EQL: 3,
  CONSOL_HIGH: 2,
  CONSOL_LOW: 2,
  BROKEN_RES_AS_SUP: 1,
  BROKEN_SUP_AS_RES: 1,
};

interface InternalLevel {
  id: string;
  kind: MarketContextLevelKind;
  originSide: "HIGH" | "LOW";
  side: "SUPPORT" | "RESISTANCE";
  price: number;
  zoneLow: number;
  zoneHigh: number;
  originTf: Timeframe | "1w";
  lifecycle: MarketContextLevelLifecycle;
  createdAt: number;
  confirmedAt: number;
  independentTests: number;
  lastTestBarIdx5m: number;
  closesBeyond: number;
  consecutiveClosesBeyond: number;
  sweptAt: number | null;
  brokenAt: number | null;
  previousReactions: ("REJECTED" | "PENETRATED" | "CLOSED_BEYOND")[];
}

export interface InternalLevelSnapshot {
  id: string;
  kind: MarketContextLevelKind;
  originSide: "HIGH" | "LOW";
  side: "SUPPORT" | "RESISTANCE";
  price: number;
  zoneLow: number;
  zoneHigh: number;
  originTf: Timeframe | "1w";
  lifecycle: MarketContextLevelLifecycle;
  createdAt: number;
  confirmedAt: number;
  independentTests: number;
  lastTestBarIdx5m: number;
  closesBeyond: number;
  consecutiveClosesBeyond: number;
  sweptAt: number | null;
  brokenAt: number | null;
  previousReactions: ("REJECTED" | "PENETRATED" | "CLOSED_BEYOND")[];
}

const LONG_OPPOSING_KINDS = new Set<MarketContextLevelKind>([
  "PWH",
  "PDH",
  "H4_SWING_HIGH",
  "H1_SWING_HIGH",
  "LONDON_HIGH",
  "ASIA_HIGH",
  "EQH",
  "CONSOL_HIGH",
  "BROKEN_SUP_AS_RES",
]);

const SHORT_OPPOSING_KINDS = new Set<MarketContextLevelKind>([
  "PWL",
  "PDL",
  "H4_SWING_LOW",
  "H1_SWING_LOW",
  "LONDON_LOW",
  "ASIA_LOW",
  "EQL",
  "CONSOL_LOW",
  "BROKEN_RES_AS_SUP",
]);

/**
 * Phase 08 corrected opposing structural target space calculator.
 * Pure, causal, deterministic:
 * - Excludes trigger level by id OR price within dedupTol (0.20 * atr15m)
 * - Excludes INVALIDATED and CONSUMED levels
 * - Deduplicates same-side overlapping zone representations (retains highest origin priority)
 * - Enforces directional role matching (LONG targets RESISTANCE/HIGH ahead of entry; SHORT targets SUPPORT/LOW ahead of entry)
 * - Returns UNMAPPED (null) when no valid opposing structural level exists (no fallback to legacy magnets)
 */
export function computeCorrectedOpposingTarget(params: {
  levels: readonly (StructuralLevelSummary | InternalLevelSnapshot)[];
  direction: Direction;
  entryPrice: number;
  riskDist: number;
  atr15m: number;
  triggerLevelId?: string | null;
  triggerLevelPrice?: number | null;
  dedupTolAtrMult?: number;
}): {
  target: StructuralLevelSummary | null;
  spaceR: number | null;
  status: "MAPPED" | "UNMAPPED";
} {
  const {
    levels,
    direction,
    entryPrice,
    riskDist,
    atr15m,
    triggerLevelId = null,
    triggerLevelPrice = null,
    dedupTolAtrMult = 0.2,
  } = params;
  const safeAtr = Math.max(atr15m, 0.25);
  const safeRisk = Math.max(riskDist, 1e-6);
  const dedupTol = dedupTolAtrMult * safeAtr;
  const isLong = direction === "LONG";

  const eligible = levels.filter((lvl) => {
    if (lvl.lifecycle === "INVALIDATED" || lvl.lifecycle === "CONSUMED") return false;
    if (triggerLevelId && lvl.id === triggerLevelId) return false;
    if (triggerLevelPrice !== null && Math.abs(lvl.price - triggerLevelPrice) <= dedupTol) {
      return false;
    }
    if (isLong) {
      if (lvl.side !== "RESISTANCE" && !LONG_OPPOSING_KINDS.has(lvl.kind)) return false;
      if (lvl.price <= entryPrice + dedupTol) return false;
    } else {
      if (lvl.side !== "SUPPORT" && !SHORT_OPPOSING_KINDS.has(lvl.kind)) return false;
      if (lvl.price >= entryPrice - dedupTol) return false;
    }
    return true;
  });

  if (eligible.length === 0) {
    return { target: null, spaceR: null, status: "UNMAPPED" };
  }

  // Deduplicate overlapping representations (prefer higher origin priority)
  const sortedByPriority = [...eligible].sort((a, b) => {
    const pDiff = (LEVEL_PRIORITY[b.kind] ?? 0) - (LEVEL_PRIORITY[a.kind] ?? 0);
    if (pDiff !== 0) return pDiff;
    return isLong ? a.price - b.price : b.price - a.price;
  });
  const deduped: (StructuralLevelSummary | InternalLevelSnapshot)[] = [];
  for (const cand of sortedByPriority) {
    const overlaps = deduped.some((existing) => Math.abs(existing.price - cand.price) <= dedupTol);
    if (!overlaps) deduped.push(cand);
  }

  // Pick nearest valid opposing level ahead of entry
  deduped.sort((a, b) =>
    isLong ? a.price - b.price : b.price - a.price
  );
  const chosen = deduped[0];
  if (!chosen) {
    return { target: null, spaceR: null, status: "UNMAPPED" };
  }
  const distPrice = Math.abs(chosen.price - entryPrice);
  const distR = Number((distPrice / safeRisk).toFixed(2));
  const summary: StructuralLevelSummary = {
    id: chosen.id,
    kind: chosen.kind,
    side: chosen.side,
    price: Number(chosen.price.toFixed(2)),
    zoneLow: Number(chosen.zoneLow.toFixed(2)),
    zoneHigh: Number(chosen.zoneHigh.toFixed(2)),
    originTf: chosen.originTf,
    lifecycle: chosen.lifecycle,
    createdAt: chosen.createdAt,
    confirmedAt: chosen.confirmedAt,
    independentTests: chosen.independentTests,
    previousReactions: [...chosen.previousReactions],
    distancePrice: Number(distPrice.toFixed(2)),
    distanceAtr: Number((distPrice / safeAtr).toFixed(2)),
    distanceR: distR,
    actionable: true,
  };
  return { target: summary, spaceR: distR, status: "MAPPED" };
}

interface SessionAcc {
  dayKey: string;
  high: number;
  low: number;
  finalized: boolean;
}

interface WeekAcc {
  weekKey: string;
  high: number;
  low: number;
  closedDays: number;
}

/**
 * Pure UTC ISO-week key (YYYY-Www) so week rollovers are deterministic & timezone-safe.
 */
function isoWeekKey(ts: number): string {
  const d = new Date(ts);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNr = (target.getUTCDay() + 6) % 7;
  target.setUTCDate(target.getUTCDate() - dayNr + 3);
  const firstThu = new Date(Date.UTC(target.getUTCFullYear(), 0, 4));
  const weekNo =
    1 +
    Math.round(
      ((target.getTime() - firstThu.getTime()) / 86_400_000 -
        3 +
        ((firstThu.getUTCDay() + 6) % 7)) /
        7
    );
  return `${target.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

function utcDayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/**
 * Strictly causal confirmed pivot extractor that computes `confirmedAt`
 * as the close timestamp of candle `[i + rightBars]`. NEVER backdates confirmation.
 */
export function findCausalConfirmedPivots(
  candles: readonly Candle[],
  tf: Timeframe,
  leftBars = 2,
  rightBars = 2
): { index: number; time: number; confirmedAt: number; price: number; type: "HIGH" | "LOW" }[] {
  const span = TF_MS[tf];
  if (leftBars === 2 && rightBars === 2) {
    const raw = findConfirmedPivots(candles);
    return raw.map((p) => {
      const confirmIdx = p.index + 2;
      const confirmedAt = (candles[confirmIdx]?.time ?? p.time) + span;
      return {
        index: p.index,
        time: p.time,
        confirmedAt,
        price: p.price,
        type: p.type,
      };
    });
  }
  const out: { index: number; time: number; confirmedAt: number; price: number; type: "HIGH" | "LOW" }[] = [];
  if (candles.length < leftBars + rightBars + 1) return out;
  for (let p = leftBars; p <= candles.length - 1 - rightBars; p += 1) {
    const c = candles[p];
    let isHigh = true;
    let isLow = true;
    for (let k = p - leftBars; k <= p + rightBars; k += 1) {
      if (k === p) continue;
      if (c.high < candles[k].high) isHigh = false;
      if (c.low > candles[k].low) isLow = false;
    }
    const confirmedAt = candles[p + rightBars].time + span;
    if (isHigh) out.push({ index: p, time: c.time, confirmedAt, price: c.high, type: "HIGH" });
    if (isLow) out.push({ index: p, time: c.time, confirmedAt, price: c.low, type: "LOW" });
  }
  return out;
}

function classifySwingStructure(candles: readonly Candle[], tf: Timeframe): {
  direction: MarketContextHtfDirection;
  pattern: "HH_HL" | "LH_LL" | "MIXED" | "FLAT" | "INSUFFICIENT";
  lastHigh: number | null;
  lastLow: number | null;
  protectedLevel: number | null;
  invalidationLevel: number | null;
} {
  if (candles.length < 7) {
    return {
      direction: "UNCLEAR",
      pattern: "INSUFFICIENT",
      lastHigh: null,
      lastLow: null,
      protectedLevel: null,
      invalidationLevel: null,
    };
  }
  const swings = extractAlternatingSwings(findCausalConfirmedPivots(candles, tf, 2, 2));
  const highs = swings.filter((s) => s.type === "HIGH");
  const lows = swings.filter((s) => s.type === "LOW");
  const lastHigh = highs.length > 0 ? highs[highs.length - 1].price : null;
  const lastLow = lows.length > 0 ? lows[lows.length - 1].price : null;

  if (highs.length < 2 || lows.length < 2) {
    return {
      direction: "UNCLEAR",
      pattern: "INSUFFICIENT",
      lastHigh,
      lastLow,
      protectedLevel: null,
      invalidationLevel: null,
    };
  }

  const h1 = highs[highs.length - 1].price;
  const h0 = highs[highs.length - 2].price;
  const l1 = lows[lows.length - 1].price;
  const l0 = lows[lows.length - 2].price;
  const lastClose = candles[candles.length - 1].close;

  const hh = h1 > h0;
  const hl = l1 > l0;
  const lh = h1 < h0;
  const ll = l1 < l0;

  if (hh && hl) {
    return {
      direction: "BULLISH",
      pattern: "HH_HL",
      lastHigh: h1,
      lastLow: l1,
      protectedLevel: l1,
      invalidationLevel: l1,
    };
  }
  if (lh && ll) {
    return {
      direction: "BEARISH",
      pattern: "LH_LL",
      lastHigh: h1,
      lastLow: l1,
      protectedLevel: h1,
      invalidationLevel: h1,
    };
  }
  // Range vs unclear: check if close sits inside recent structural envelope
  if (h1 > l1 && lastClose >= l1 && lastClose <= h1) {
    return {
      direction: "RANGE",
      pattern: "MIXED",
      lastHigh: h1,
      lastLow: l1,
      protectedLevel: null,
      invalidationLevel: null,
    };
  }
  return {
    direction: "UNCLEAR",
    pattern: hh || hl || lh || ll ? "MIXED" : "FLAT",
    lastHigh: h1,
    lastLow: l1,
    protectedLevel: null,
    invalidationLevel: null,
  };
}

function mapHtfAlignment(
  direction: Direction,
  h4Dir: MarketContextHtfDirection,
  h1Dir: MarketContextHtfDirection
): "ALIGNED" | "CONFLICTING" | "NEUTRAL" | "INSUFFICIENT_DATA" {
  if (h4Dir === "UNCLEAR" && h1Dir === "UNCLEAR") return "INSUFFICIENT_DATA";
  const want: MarketContextHtfDirection = direction === "LONG" ? "BULLISH" : "BEARISH";
  const opp: MarketContextHtfDirection = direction === "LONG" ? "BEARISH" : "BULLISH";
  if (h4Dir === want && h1Dir === want) return "ALIGNED";
  if (h4Dir === opp || h1Dir === opp) return "CONFLICTING";
  if (h4Dir === want || h1Dir === want) return "ALIGNED";
  return "NEUTRAL";
}

function computeBarOverlapRatio(bars: readonly Candle[]): number {
  if (bars.length < 2) return 0.5;
  let sum = 0;
  let pairs = 0;
  for (let i = 1; i < bars.length; i += 1) {
    const a = bars[i - 1];
    const b = bars[i];
    const ovLow = Math.max(a.low, b.low);
    const ovHigh = Math.min(a.high, b.high);
    const union = Math.max(a.high, b.high) - Math.min(a.low, b.low);
    if (union > 0) {
      sum += Math.max(0, ovHigh - ovLow) / union;
      pairs += 1;
    }
  }
  return pairs > 0 ? sum / pairs : 0.5;
}

function medianValue(vals: readonly number[]): number {
  if (vals.length === 0) return 1;
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function computeAtrMedianRatio(candles: readonly Candle[]): number | null {
  if (candles.length < 45) return null;
  const window = candles.slice(-45);
  const latestAtr = getLatestAtr(window, 14);
  if (latestAtr === null || latestAtr <= 0) return null;
  const atrs: number[] = [];
  for (let end = 15; end <= window.length; end += 1) {
    const v = getLatestAtr(window.slice(0, end), 14);
    if (v !== null && v > 0) atrs.push(v);
  }
  if (atrs.length < 10) return null;
  const med = medianValue(atrs.slice(-30));
  return med > 0 ? latestAtr / med : null;
}

/**
 * Pure, strictly causal SHADOW market-context & trading-location tracker for XAUUSD SCALP.
 * Runs completely independently alongside production strategies — ZERO mutation of trading state.
 * Bounded memory via MtfRingAggregator(500) and capped deduplicated structural levels.
 */
export class MarketContextShadowTracker {
  private readonly aggregator: MtfRingAggregator;
  private readonly levels: InternalLevel[] = [];
  private readonly maxLevels = 12;
  private asiaAcc: SessionAcc | null = null;
  private londonAcc: SessionAcc | null = null;
  private weekAcc: WeekAcc | null = null;
  private prevDayHigh: number | null = null;
  private prevDayLow: number | null = null;
  private prevDayRange: number | null = null;
  private prevWeekHigh: number | null = null;
  private prevWeekLow: number | null = null;
  private closed5mCount = 0;
  private lastPrice: number | null = null;
  private lastCandleTime: number | null = null;
  private lastAtr15m = 2.0;

  constructor(
    private readonly instrument: Instrument = "XAUUSD",
    maxBarsPerTf = 500
  ) {
    this.aggregator = new MtfRingAggregator(maxBarsPerTf);
  }

  private zoneHalfWidth(): number {
    return 0.15 * Math.max(this.lastAtr15m, 0.25);
  }

  private upsertLevel(params: {
    kind: MarketContextLevelKind;
    originSide: "HIGH" | "LOW";
    side: "SUPPORT" | "RESISTANCE";
    price: number;
    originTf: Timeframe | "1w";
    createdAt: number;
    confirmedAt: number;
    replaceKind?: boolean;
  }): void {
    if (!Number.isFinite(params.price) || params.price <= 0) return;
    const hw = this.zoneHalfWidth();
    const dedupTol = 0.2 * Math.max(this.lastAtr15m, 0.25);

    if (params.replaceKind) {
      for (let i = this.levels.length - 1; i >= 0; i -= 1) {
        if (this.levels[i].kind === params.kind) {
          this.levels.splice(i, 1);
        }
      }
    }

    // Deduplicate against same-side level within 0.20 * ATR15m
    const existingIdx = this.levels.findIndex(
      (l) =>
        l.lifecycle !== "INVALIDATED" &&
        l.side === params.side &&
        Math.abs(l.price - params.price) <= dedupTol
    );
    if (existingIdx >= 0) {
      const existing = this.levels[existingIdx];
      if (LEVEL_PRIORITY[params.kind] > LEVEL_PRIORITY[existing.kind]) {
        this.levels[existingIdx] = {
          id: `${this.instrument}_${params.kind}_${params.confirmedAt}`,
          kind: params.kind,
          originSide: params.originSide,
          side: params.side,
          price: params.price,
          zoneLow: params.price - hw,
          zoneHigh: params.price + hw,
          originTf: params.originTf,
          lifecycle: "FRESH",
          createdAt: params.createdAt,
          confirmedAt: params.confirmedAt,
          independentTests: 0,
          lastTestBarIdx5m: -999,
          closesBeyond: 0,
          consecutiveClosesBeyond: 0,
          sweptAt: null,
          brokenAt: null,
          previousReactions: [],
        };
      }
      return;
    }

    this.levels.push({
      id: `${this.instrument}_${params.kind}_${params.confirmedAt}`,
      kind: params.kind,
      originSide: params.originSide,
      side: params.side,
      price: params.price,
      zoneLow: params.price - hw,
      zoneHigh: params.price + hw,
      originTf: params.originTf,
      lifecycle: "FRESH",
      createdAt: params.createdAt,
      confirmedAt: params.confirmedAt,
      independentTests: 0,
      lastTestBarIdx5m: -999,
      closesBeyond: 0,
      consecutiveClosesBeyond: 0,
      sweptAt: null,
      brokenAt: null,
      previousReactions: [],
    });

    // Keep bounded set of active levels (prioritize freshness/importance + proximity)
    if (this.levels.length > this.maxLevels * 2) {
      const refPx = this.lastPrice ?? params.price;
      this.levels.sort((a, b) => {
        const invA = a.lifecycle === "INVALIDATED" || a.lifecycle === "CONSUMED" ? 1 : 0;
        const invB = b.lifecycle === "INVALIDATED" || b.lifecycle === "CONSUMED" ? 1 : 0;
        if (invA !== invB) return invA - invB;
        const pDiff = LEVEL_PRIORITY[b.kind] - LEVEL_PRIORITY[a.kind];
        if (pDiff !== 0) return pDiff;
        return Math.abs(a.price - refPx) - Math.abs(b.price - refPx);
      });
      this.levels.length = this.maxLevels;
    }
  }

  /**
   * Ingest one canonical closed 1m candle strictly in chronological order.
   */
  ingest1m(bar: Candle): void {
    if (this.instrument === "XAUUSD" && isXauMarketClosedUtc(bar.time, bar)) {
      return;
    }
    if (this.lastCandleTime !== null && bar.time <= this.lastCandleTime) {
      return;
    }
    const { closed } = this.aggregator.ingest1m(bar);
    this.lastPrice = bar.close;
    this.lastCandleTime = bar.time;

    if (closed["1d"]) {
      this.onDailyClose(closed["1d"]);
    }
    if (closed["4h"]) {
      this.onHtfSwingUpdate("4h");
    }
    if (closed["1h"]) {
      this.onHtfSwingUpdate("1h");
    }
    if (closed["15m"]) {
      this.on15mClose(closed["15m"]);
    }
    if (closed["5m"]) {
      this.on5mClose(closed["5m"]);
    }
  }

  private onDailyClose(bar: Candle): void {
    const closeTime = bar.time + TF_MS["1d"];
    this.prevDayHigh = bar.high;
    this.prevDayLow = bar.low;
    this.prevDayRange = Math.max(0, bar.high - bar.low);

    this.upsertLevel({
      kind: "PDH",
      originSide: "HIGH",
      side: "RESISTANCE",
      price: bar.high,
      originTf: "1d",
      createdAt: bar.time,
      confirmedAt: closeTime,
      replaceKind: true,
    });
    this.upsertLevel({
      kind: "PDL",
      originSide: "LOW",
      side: "SUPPORT",
      price: bar.low,
      originTf: "1d",
      createdAt: bar.time,
      confirmedAt: closeTime,
      replaceKind: true,
    });

    // Previous completed UTC ISO week (Mon-Fri bars only for XAUUSD)
    const dow = new Date(bar.time).getUTCDay();
    if (this.instrument !== "XAUUSD" || (dow >= 1 && dow <= 5)) {
      const wk = isoWeekKey(bar.time);
      if (!this.weekAcc) {
        this.weekAcc = { weekKey: wk, high: bar.high, low: bar.low, closedDays: 1 };
      } else if (wk !== this.weekAcc.weekKey) {
        // Finalize prior completed week strictly at the close of its final bar / open of new week
        this.prevWeekHigh = this.weekAcc.high;
        this.prevWeekLow = this.weekAcc.low;
        this.upsertLevel({
          kind: "PWH",
          originSide: "HIGH",
          side: "RESISTANCE",
          price: this.prevWeekHigh,
          originTf: "1w",
          createdAt: bar.time,
          confirmedAt: closeTime,
          replaceKind: true,
        });
        this.upsertLevel({
          kind: "PWL",
          originSide: "LOW",
          side: "SUPPORT",
          price: this.prevWeekLow,
          originTf: "1w",
          createdAt: bar.time,
          confirmedAt: closeTime,
          replaceKind: true,
        });
        this.weekAcc = { weekKey: wk, high: bar.high, low: bar.low, closedDays: 1 };
      } else {
        this.weekAcc.high = Math.max(this.weekAcc.high, bar.high);
        this.weekAcc.low = Math.min(this.weekAcc.low, bar.low);
        this.weekAcc.closedDays += 1;
      }
    }
  }

  private onHtfSwingUpdate(tf: "4h" | "1h"): void {
    const candles = this.aggregator.getCandles(tf);
    if (candles.length < 5) return;
    const pivots = findCausalConfirmedPivots(candles, tf, 2, 2);
    const lastHigh = [...pivots].reverse().find((p) => p.type === "HIGH");
    const lastLow = [...pivots].reverse().find((p) => p.type === "LOW");

    if (lastHigh) {
      this.upsertLevel({
        kind: tf === "4h" ? "H4_SWING_HIGH" : "H1_SWING_HIGH",
        originSide: "HIGH",
        side: "RESISTANCE",
        price: lastHigh.price,
        originTf: tf,
        createdAt: lastHigh.time,
        confirmedAt: lastHigh.confirmedAt,
        replaceKind: true,
      });
    }
    if (lastLow) {
      this.upsertLevel({
        kind: tf === "4h" ? "H4_SWING_LOW" : "H1_SWING_LOW",
        originSide: "LOW",
        side: "SUPPORT",
        price: lastLow.price,
        originTf: tf,
        createdAt: lastLow.time,
        confirmedAt: lastLow.confirmedAt,
        replaceKind: true,
      });
    }

    // Equal Highs / Equal Lows on 1H confirmed swings
    if (tf === "1h" && pivots.length >= 4) {
      const tol = 0.25 * Math.max(this.lastAtr15m, 0.25);
      const highs = pivots.filter((p) => p.type === "HIGH");
      const lows = pivots.filter((p) => p.type === "LOW");
      if (highs.length >= 2) {
        const a = highs[highs.length - 2];
        const b = highs[highs.length - 1];
        if (b.index - a.index >= 3 && Math.abs(b.price - a.price) <= tol) {
          this.upsertLevel({
            kind: "EQH",
            originSide: "HIGH",
            side: "RESISTANCE",
            price: (a.price + b.price) / 2,
            originTf: "1h",
            createdAt: b.time,
            confirmedAt: b.confirmedAt,
            replaceKind: true,
          });
        }
      }
      if (lows.length >= 2) {
        const a = lows[lows.length - 2];
        const b = lows[lows.length - 1];
        if (b.index - a.index >= 3 && Math.abs(b.price - a.price) <= tol) {
          this.upsertLevel({
            kind: "EQL",
            originSide: "LOW",
            side: "SUPPORT",
            price: (a.price + b.price) / 2,
            originTf: "1h",
            createdAt: b.time,
            confirmedAt: b.confirmedAt,
            replaceKind: true,
          });
        }
      }
    }
  }

  private on15mClose(bar: Candle): void {
    const m15 = this.aggregator.getCandles("15m");
    const atr = getLatestAtr(m15, 14);
    if (atr !== null && atr > 0) this.lastAtr15m = atr;

    const d = new Date(bar.time);
    const hour = d.getUTCHours();
    const minute = d.getUTCMinutes();
    const dayKey = utcDayKey(bar.time);
    const closeTime = bar.time + TF_MS["15m"];

    // Asian session 00:00–06:59 UTC finalized strictly at 07:00 UTC
    if (hour >= 0 && hour < 7) {
      if (!this.asiaAcc || this.asiaAcc.dayKey !== dayKey) {
        this.asiaAcc = { dayKey, high: bar.high, low: bar.low, finalized: false };
      } else {
        this.asiaAcc.high = Math.max(this.asiaAcc.high, bar.high);
        this.asiaAcc.low = Math.min(this.asiaAcc.low, bar.low);
      }
      if (hour === 6 && minute === 45 && !this.asiaAcc.finalized) {
        this.asiaAcc.finalized = true;
        this.upsertLevel({
          kind: "ASIA_HIGH",
          originSide: "HIGH",
          side: "RESISTANCE",
          price: this.asiaAcc.high,
          originTf: "15m",
          createdAt: bar.time,
          confirmedAt: closeTime,
          replaceKind: true,
        });
        this.upsertLevel({
          kind: "ASIA_LOW",
          originSide: "LOW",
          side: "SUPPORT",
          price: this.asiaAcc.low,
          originTf: "15m",
          createdAt: bar.time,
          confirmedAt: closeTime,
          replaceKind: true,
        });
      }
    } else if (this.asiaAcc && !this.asiaAcc.finalized) {
      this.asiaAcc.finalized = true;
      this.upsertLevel({
        kind: "ASIA_HIGH",
        originSide: "HIGH",
        side: "RESISTANCE",
        price: this.asiaAcc.high,
        originTf: "15m",
        createdAt: bar.time,
        confirmedAt: bar.time,
        replaceKind: true,
      });
      this.upsertLevel({
        kind: "ASIA_LOW",
        originSide: "LOW",
        side: "SUPPORT",
        price: this.asiaAcc.low,
        originTf: "15m",
        createdAt: bar.time,
        confirmedAt: bar.time,
        replaceKind: true,
      });
    }

    // London session 07:00–12:59 UTC finalized strictly at 13:00 UTC
    if (hour >= 7 && hour < 13) {
      if (!this.londonAcc || this.londonAcc.dayKey !== dayKey) {
        this.londonAcc = { dayKey, high: bar.high, low: bar.low, finalized: false };
      } else {
        this.londonAcc.high = Math.max(this.londonAcc.high, bar.high);
        this.londonAcc.low = Math.min(this.londonAcc.low, bar.low);
      }
      if (hour === 12 && minute === 45 && !this.londonAcc.finalized) {
        this.londonAcc.finalized = true;
        this.upsertLevel({
          kind: "LONDON_HIGH",
          originSide: "HIGH",
          side: "RESISTANCE",
          price: this.londonAcc.high,
          originTf: "15m",
          createdAt: bar.time,
          confirmedAt: closeTime,
          replaceKind: true,
        });
        this.upsertLevel({
          kind: "LONDON_LOW",
          originSide: "LOW",
          side: "SUPPORT",
          price: this.londonAcc.low,
          originTf: "15m",
          createdAt: bar.time,
          confirmedAt: closeTime,
          replaceKind: true,
        });
      }
    } else if (this.londonAcc && !this.londonAcc.finalized) {
      this.londonAcc.finalized = true;
      this.upsertLevel({
        kind: "LONDON_HIGH",
        originSide: "HIGH",
        side: "RESISTANCE",
        price: this.londonAcc.high,
        originTf: "15m",
        createdAt: bar.time,
        confirmedAt: bar.time,
        replaceKind: true,
      });
      this.upsertLevel({
        kind: "LONDON_LOW",
        originSide: "LOW",
        side: "SUPPORT",
        price: this.londonAcc.low,
        originTf: "15m",
        createdAt: bar.time,
        confirmedAt: bar.time,
        replaceKind: true,
      });
    }

    // Confirmed 15m consolidation boundaries (16-bar tight overlapping box)
    if (m15.length >= 16) {
      const box = m15.slice(-16);
      const boxHi = Math.max(...box.map((c) => c.high));
      const boxLo = Math.min(...box.map((c) => c.low));
      const overlap = computeBarOverlapRatio(box);
      if (boxHi - boxLo <= 2.5 * this.lastAtr15m && overlap >= 0.42) {
        this.upsertLevel({
          kind: "CONSOL_HIGH",
          originSide: "HIGH",
          side: "RESISTANCE",
          price: boxHi,
          originTf: "15m",
          createdAt: box[0].time,
          confirmedAt: closeTime,
          replaceKind: true,
        });
        this.upsertLevel({
          kind: "CONSOL_LOW",
          originSide: "LOW",
          side: "SUPPORT",
          price: boxLo,
          originTf: "15m",
          createdAt: box[0].time,
          confirmedAt: closeTime,
          replaceKind: true,
        });
      }
    }
  }

  private on5mClose(bar: Candle): void {
    this.closed5mCount += 1;
    const m5 = this.aggregator.getCandles("5m");
    const atr5m = getLatestAtr(m5, 14) ?? this.lastAtr15m * 0.55;
    const safeAtr = Math.max(atr5m, 0.25);
    const breakMargin = 0.1 * safeAtr;
    const sweepMin = 0.05 * safeAtr;
    const retestTol = 0.25 * safeAtr;
    const closeTime = bar.time + TF_MS["5m"];

    const newFlips: Parameters<MarketContextShadowTracker["upsertLevel"]>[0][] = [];

    for (const lvl of this.levels) {
      if (lvl.lifecycle === "INVALIDATED") continue;
      if (closeTime <= lvl.confirmedAt) continue;

      const isRes = lvl.side === "RESISTANCE";
      const touched = isRes
        ? bar.high >= lvl.zoneLow && bar.low <= lvl.zoneHigh + sweepMin
        : bar.low <= lvl.zoneHigh && bar.high >= lvl.zoneLow - sweepMin;
      const wickBeyond = isRes
        ? bar.high > lvl.price + sweepMin
        : bar.low < lvl.price - sweepMin;
      const closedBeyond = isRes
        ? bar.close > lvl.price + breakMargin
        : bar.close < lvl.price - breakMargin;
      const closedInside = isRes ? bar.close <= lvl.price : bar.close >= lvl.price;

      if (closedBeyond) {
        lvl.closesBeyond += 1;
        lvl.consecutiveClosesBeyond += 1;
        lvl.previousReactions.push("CLOSED_BEYOND");
        if (lvl.previousReactions.length > 6) lvl.previousReactions.shift();
        if (lvl.consecutiveClosesBeyond >= 3 || lvl.closesBeyond >= 5) {
          lvl.lifecycle = "CONSUMED";
        } else if (lvl.lifecycle !== "BROKEN" && lvl.lifecycle !== "RETESTED") {
          lvl.lifecycle = "BROKEN";
          lvl.brokenAt = closeTime;
          // Track broken S/R flip level (only from meaningful origin levels)
          if (LEVEL_PRIORITY[lvl.kind] >= 4) {
            newFlips.push({
              kind: isRes ? "BROKEN_RES_AS_SUP" : "BROKEN_SUP_AS_RES",
              originSide: lvl.originSide,
              side: isRes ? "SUPPORT" : "RESISTANCE",
              price: lvl.price,
              originTf: lvl.originTf,
              createdAt: lvl.createdAt,
              confirmedAt: closeTime,
              replaceKind: true,
            });
          }
        }
        continue;
      }

      lvl.consecutiveClosesBeyond = 0;

      // Retest check on previously broken level
      if (lvl.lifecycle === "BROKEN" && Math.abs((isRes ? bar.high : bar.low) - lvl.price) <= retestTol) {
        lvl.lifecycle = "RETESTED";
        lvl.previousReactions.push("REJECTED");
        if (lvl.previousReactions.length > 6) lvl.previousReactions.shift();
        continue;
      }

      if (wickBeyond && closedInside) {
        if (lvl.lifecycle === "SWEPT") {
          lvl.lifecycle = "RECLAIMED";
        } else if (lvl.lifecycle !== "CONSUMED") {
          lvl.lifecycle = "RECLAIMED";
          lvl.sweptAt = closeTime;
        }
        if (this.closed5mCount - lvl.lastTestBarIdx5m >= 3) {
          lvl.independentTests += 1;
          lvl.lastTestBarIdx5m = this.closed5mCount;
        }
        lvl.previousReactions.push("PENETRATED");
        if (lvl.previousReactions.length > 6) lvl.previousReactions.shift();
      } else if (touched && lvl.lifecycle !== "CONSUMED") {
        if (this.closed5mCount - lvl.lastTestBarIdx5m >= 3) {
          lvl.independentTests += 1;
          lvl.lastTestBarIdx5m = this.closed5mCount;
          lvl.previousReactions.push("REJECTED");
          if (lvl.previousReactions.length > 6) lvl.previousReactions.shift();
        }
        if (lvl.lifecycle === "FRESH") {
          lvl.lifecycle = "TESTED";
        }
      }
    }

    for (const flip of newFlips) {
      this.upsertLevel(flip);
    }

    // Re-center zoneHalfWidth softly for newly confirmed checks via summary projection
  }

  private projectLevel(lvl: InternalLevel, refPrice: number, riskDist: number | null): StructuralLevelSummary {
    const dist = refPrice - lvl.price;
    const absDist = Math.abs(dist);
    const atr = Math.max(this.lastAtr15m, 0.25);
    const actionable =
      lvl.lifecycle !== "INVALIDATED" && lvl.lifecycle !== "CONSUMED";
    return {
      id: lvl.id,
      kind: lvl.kind,
      side: lvl.side,
      price: Number(lvl.price.toFixed(2)),
      zoneLow: Number(lvl.zoneLow.toFixed(2)),
      zoneHigh: Number(lvl.zoneHigh.toFixed(2)),
      originTf: lvl.originTf,
      lifecycle: lvl.lifecycle,
      createdAt: lvl.createdAt,
      confirmedAt: lvl.confirmedAt,
      independentTests: lvl.independentTests,
      previousReactions: [...lvl.previousReactions],
      distancePrice: Number(absDist.toFixed(2)),
      distanceAtr: Number((absDist / atr).toFixed(2)),
      distanceR: riskDist && riskDist > 0 ? Number((absDist / riskDist).toFixed(2)) : null,
      actionable,
    };
  }

  private mapMarketCondition(
    m15: readonly Candle[],
    h1Direction: MarketContextHtfDirection
  ): {
    condition: MarketContextCondition;
    pullbackDepthRatio: number | null;
    consolidationHigh: number | null;
    consolidationLow: number | null;
    breakoutState: MarketContextSnapshot["m15Context"]["breakoutState"];
  } {
    if (m15.length < 20) {
      return {
        condition: "INSUFFICIENT_DATA",
        pullbackDepthRatio: null,
        consolidationHigh: null,
        consolidationLow: null,
        breakoutState: "NONE",
      };
    }

    const atrRatio = computeAtrMedianRatio(m15);
    const mb = classifyMarketBehaviour({
      contextCandles: m15,
      atrRatio,
    });
    const ev = mb.evidence;
    const ema20 = getLatestEma(m15, 20);
    const ema50 = getLatestEma(m15, 50);
    const lastBar = m15[m15.length - 1];
    const atr = Math.max(getLatestAtr(m15, 14) ?? this.lastAtr15m, 0.25);

    // Check consolidation envelope over prior 16 closed bars
    const box = m15.slice(-17, -1);
    const boxHi = box.length >= 12 ? Math.max(...box.map((b) => b.high)) : null;
    const boxLo = box.length >= 12 ? Math.min(...box.map((b) => b.low)) : null;
    const isTightBox =
      boxHi !== null &&
      boxLo !== null &&
      boxHi - boxLo <= 2.5 * atr &&
      computeBarOverlapRatio(box) >= 0.42;

    let breakoutState: MarketContextSnapshot["m15Context"]["breakoutState"] = "NONE";
    if (boxHi !== null && boxLo !== null) {
      const prevBar = m15[m15.length - 2];
      const closedAbove = lastBar.close > boxHi + 0.1 * atr;
      const closedBelow = lastBar.close < boxLo - 0.1 * atr;
      const prevAbove = prevBar.close > boxHi + 0.1 * atr;
      const prevBelow = prevBar.close < boxLo - 0.1 * atr;
      const pokedAbove = lastBar.high > boxHi + 0.05 * atr && lastBar.close <= boxHi;
      const pokedBelow = lastBar.low < boxLo - 0.05 * atr && lastBar.close >= boxLo;

      if (pokedAbove || pokedBelow) {
        breakoutState = "FAILED_BREAKOUT";
      } else if ((closedAbove && prevAbove) || (closedBelow && prevBelow)) {
        breakoutState = "ACCEPTED_BREAKOUT";
      } else if (closedAbove || closedBelow) {
        breakoutState = "UNCONFIRMED";
      } else if (prevAbove && Math.abs(lastBar.low - boxHi) <= 0.25 * atr && lastBar.close >= boxHi) {
        breakoutState = "BREAKOUT_RETEST";
      } else if (prevBelow && Math.abs(lastBar.high - boxLo) <= 0.25 * atr && lastBar.close <= boxLo) {
        breakoutState = "BREAKOUT_RETEST";
      } else if (prevAbove && lastBar.close < boxHi - 0.05 * atr) {
        breakoutState = "FAILED_RETEST";
      } else if (prevBelow && lastBar.close > boxLo + 0.05 * atr) {
        breakoutState = "FAILED_RETEST";
      }
    }

    let condition: MarketContextCondition;
    if (mb.state === "VOLATILITY_COMPRESSION") {
      condition = "VOLATILITY_COMPRESSION";
    } else if (mb.state === "DIRECTIONAL_EXPANSION") {
      condition = "DIRECTIONAL_EXPANSION";
    } else if (mb.state === "FAILED_BREAKOUT" || ev.chochDirection !== null) {
      condition = "POTENTIAL_REVERSAL";
    } else if (mb.state === "WEAKENING_TREND" || mb.state === "MATURE_EXTENDED") {
      condition = "WEAKENING_TREND";
    } else if (mb.state === "BALANCED_RANGE") {
      condition = "CLEAN_RANGE";
    } else if (
      ev.swingStructure === "HH_HL" &&
      (ema20 !== null && ema50 !== null ? ema20 >= ema50 : true) &&
      h1Direction !== "BEARISH"
    ) {
      condition =
        ev.pullbackDepthRatio >= 0.2 && ev.pullbackDepthRatio <= 0.65
          ? "HEALTHY_PULLBACK"
          : "STRONG_BULLISH_TREND";
    } else if (
      ev.swingStructure === "LH_LL" &&
      (ema20 !== null && ema50 !== null ? ema20 <= ema50 : true) &&
      h1Direction !== "BULLISH"
    ) {
      condition =
        ev.pullbackDepthRatio >= 0.2 && ev.pullbackDepthRatio <= 0.65
          ? "HEALTHY_PULLBACK"
          : "STRONG_BEARISH_TREND";
    } else {
      condition = "TRANSITIONAL_CONFLICT";
    }

    return {
      condition,
      pullbackDepthRatio: ev.pullbackDepthRatio,
      consolidationHigh: isTightBox && boxHi !== null ? Number(boxHi.toFixed(2)) : null,
      consolidationLow: isTightBox && boxLo !== null ? Number(boxLo.toFixed(2)) : null,
      breakoutState,
    };
  }

  /**
   * Read-only Phase 08 decision-time accessors (strictly non-mutating).
   */
  getActiveInternalLevelsSnapshot(): InternalLevelSnapshot[] {
    return this.levels
      .filter((l) => l.lifecycle !== "INVALIDATED")
      .map((l) => ({
        ...l,
        previousReactions: [...l.previousReactions],
      }));
  }

  getClosedCandles(tf: Timeframe): readonly Candle[] {
    return this.aggregator.getCandles(tf);
  }

  getCurrentAtr15m(): number {
    return Math.max(this.lastAtr15m, 0.25);
  }

  getClosed5mCount(): number {
    return this.closed5mCount;
  }

  /**
   * Snapshot the current causal market context strictly from closed candles processed so far.
   */
  getSnapshot(refPriceOverride?: number, riskDist: number | null = null): MarketContextSnapshot {
    const d1 = this.aggregator.getCandles("1d");
    const h4 = this.aggregator.getCandles("4h");
    const h1 = this.aggregator.getCandles("1h");
    const m15 = this.aggregator.getCandles("15m");
    const m5 = this.aggregator.getCandles("5m");

    const refPrice = refPriceOverride ?? this.lastPrice ?? 0;

    // 1D context (closed daily bars only)
    let d1Dir: MarketContextHtfDirection = "UNCLEAR";
    if (d1.length >= 2) {
      const prev = d1[d1.length - 1];
      const prev2 = d1[d1.length - 2];
      if (prev.close > prev2.high) d1Dir = "BULLISH";
      else if (prev.close < prev2.low) d1Dir = "BEARISH";
      else d1Dir = "RANGE";
    }

    const h4S = classifySwingStructure(h4, "4h");
    const h1S = classifySwingStructure(h1, "1h");

    // 1H BOS/CHoCH & impulse vs correction
    let h1Event: MarketContextSnapshot["h1Structure"]["event"] = "NONE";
    let impulseOrCorrection: MarketContextSnapshot["h1Structure"]["impulseOrCorrection"] = "UNCLEAR";
    if (h1.length >= 12) {
      const mb1h = classifyMarketBehaviour({ contextCandles: h1, atrRatio: computeAtrMedianRatio(h1) });
      if (mb1h.evidence.bosDirection === "LONG") h1Event = "BOS_BULL";
      else if (mb1h.evidence.bosDirection === "SHORT") h1Event = "BOS_BEAR";
      else if (mb1h.evidence.chochDirection === "LONG") h1Event = "CHOCH_BULL";
      else if (mb1h.evidence.chochDirection === "SHORT") h1Event = "CHOCH_BEAR";

      if (h1S.direction === "RANGE") impulseOrCorrection = "RANGE";
      else if (mb1h.evidence.directionalEfficiency >= 0.45 && mb1h.evidence.displacementAtr >= 0.8) {
        impulseOrCorrection = "IMPULSE";
      } else if (mb1h.evidence.pullbackDepthRatio >= 0.2 && mb1h.evidence.pullbackDepthRatio <= 0.75) {
        impulseOrCorrection = "CORRECTION";
      }
    }

    const m15Ctx = this.mapMarketCondition(m15, h1S.direction);

    // 5M reaction summary (closed bars only)
    let m5Reaction: MarketContextSnapshot["m5Reaction"] = {
      reactionStrength: "NO_DATA",
      displacementAtr: null,
      sweepAndReclaim: false,
      closingLocation: null,
      summary: "Insufficient closed 5m bars",
    };
    if (m5.length >= 6) {
      const last = m5[m5.length - 1];
      const prev = m5[m5.length - 2];
      const geom = getCandleGeometry(last);
      const atr5 = Math.max(getLatestAtr(m5, 14) ?? this.lastAtr15m * 0.55, 0.25);
      const disp = geom.body / atr5;
      const closeLoc = geom.range > 0 ? (last.close - last.low) / geom.range : 0.5;
      const upperWick = (last.high - Math.max(last.open, last.close)) / (geom.range || 1);
      const lowerWick = (Math.min(last.open, last.close) - last.low) / (geom.range || 1);
      const maxWick = Math.max(upperWick, lowerWick);
      const strong = (maxWick >= 0.35 && (closeLoc >= 0.55 || closeLoc <= 0.45)) || geom.bodyRatio >= 0.5;
      const weak = maxWick < 0.22 && geom.bodyRatio < 0.4;
      const sweepRec =
        (prev.low < last.low && last.close > prev.open && lowerWick >= 0.3) ||
        (prev.high > last.high && last.close < prev.open && upperWick >= 0.3);
      m5Reaction = {
        reactionStrength: strong ? "STRONG_REJECTION" : weak ? "WEAK_REJECTION" : "NEUTRAL",
        displacementAtr: Number(disp.toFixed(2)),
        sweepAndReclaim: sweepRec,
        closingLocation: Number(closeLoc.toFixed(2)),
        summary: `5M ${strong ? "strong rejection" : weak ? "weak rejection" : "neutral"} (body ${(geom.bodyRatio * 100).toFixed(0)}%, disp ${disp.toFixed(2)} ATR, close ${(closeLoc * 100).toFixed(0)}% of range)`,
      };
    }

    const projected = this.levels
      .filter((l) => l.lifecycle !== "INVALIDATED")
      .map((l) => this.projectLevel(l, refPrice, riskDist));

    const actionable = projected.filter((l) => l.actionable);
    const supports = actionable
      .filter((l) => l.price <= refPrice)
      .sort((a, b) => b.price - a.price);
    const resistances = actionable
      .filter((l) => l.price >= refPrice)
      .sort((a, b) => a.price - b.price);

    // Return up to 8 closest actionable levels for clean UI / chart overlays
    const closest = [...actionable]
      .sort((a, b) => a.distancePrice - b.distancePrice)
      .slice(0, 8)
      .sort((a, b) => b.price - a.price);

    return {
      experimentalLabel: "SHADOW_EXPERIMENTAL_ONLY",
      asOfTimeMs: this.lastCandleTime ?? 0,
      currentPrice: this.lastPrice,
      d1Context: {
        previousDayHigh: this.prevDayHigh !== null ? Number(this.prevDayHigh.toFixed(2)) : null,
        previousDayLow: this.prevDayLow !== null ? Number(this.prevDayLow.toFixed(2)) : null,
        previousDayRange: this.prevDayRange !== null ? Number(this.prevDayRange.toFixed(2)) : null,
        previousWeekHigh: this.prevWeekHigh !== null ? Number(this.prevWeekHigh.toFixed(2)) : null,
        previousWeekLow: this.prevWeekLow !== null ? Number(this.prevWeekLow.toFixed(2)) : null,
        direction: d1Dir,
        confirmedLevelsCount: projected.filter((l) => l.originTf === "1d" || l.originTf === "1w").length,
      },
      h4Structure: {
        direction: h4S.direction,
        pattern: h4S.pattern,
        lastConfirmedHigh: h4S.lastHigh !== null ? Number(h4S.lastHigh.toFixed(2)) : null,
        lastConfirmedLow: h4S.lastLow !== null ? Number(h4S.lastLow.toFixed(2)) : null,
        protectedLevel: h4S.protectedLevel !== null ? Number(h4S.protectedLevel.toFixed(2)) : null,
        invalidationLevel: h4S.invalidationLevel !== null ? Number(h4S.invalidationLevel.toFixed(2)) : null,
      },
      h1Structure: {
        direction: h1S.direction,
        pattern: h1S.pattern,
        event: h1Event,
        impulseOrCorrection,
        lastConfirmedHigh: h1S.lastHigh !== null ? Number(h1S.lastHigh.toFixed(2)) : null,
        lastConfirmedLow: h1S.lastLow !== null ? Number(h1S.lastLow.toFixed(2)) : null,
      },
      m15Context: m15Ctx,
      m5Reaction,
      activeLevels: closest,
      nearestSupport: supports[0] ?? null,
      nearestResistance: resistances[0] ?? null,
    };
  }

  /**
   * Independently evaluate an existing TradeDossier strictly from closed candles
   * available at its decision time. NEVER modifies the dossier or strategy state.
   */
  assessSignal(dossier: TradeDossier): TradeMarketContextAssessment {
    const isLong = dossier.direction === "LONG";
    const entry = dossier.intendedEntry;
    const stopDist = Math.abs(entry - dossier.stopLoss);
    const totalRisk = Math.max(stopDist, 1e-6);
    const costToRiskRatio =
      totalRisk > 0 ? Number((dossier.estimatedRoundTripCost / totalRisk).toFixed(4)) : 0;

    const snap = this.getSnapshot(entry, totalRisk);
    const m15 = this.aggregator.getCandles("15m");
    const m5 = this.aggregator.getCandles("5m");
    const atr15 = Math.max(getLatestAtr(m15, 14) ?? this.lastAtr15m, 0.25);
    const atr5 = Math.max(getLatestAtr(m5, 14) ?? atr15 * 0.55, 0.25);

    const htfAlignment = mapHtfAlignment(
      dossier.direction,
      snap.h4Structure.direction,
      snap.h1Structure.direction
    );

    // Evaluate liquidity & rejection at the dossier's magnet price strictly using closed 5m bars
    const trap = evaluateLiquidityTrap({
      playbookId: dossier.playbookId ?? "RANGE_SWEEP_REVERSION",
      direction: dossier.direction,
      levelLabel: dossier.magnetSwept,
      levelPrice: dossier.magnetPrice,
      triggerCandles: m5,
      trigAtr: atr5,
      opposingWallDistNetR: dossier.opposingWallDistNetR ?? null,
    });

    const lastM5 = m5[m5.length - 1];
    const g5 = lastM5 ? getCandleGeometry(lastM5) : null;
    const closingLocation =
      lastM5 && g5 && g5.range > 0
        ? Number(((lastM5.close - lastM5.low) / g5.range).toFixed(2))
        : null;
    const favClosePos =
      closingLocation !== null ? (isLong ? closingLocation : 1 - closingLocation) : null;

    // Map liquidity status cleanly (allowing UNCONFIRMED!)
    let liquidityStatus: MarketContextLiquidityState = "UNCONFIRMED";
    if (m5.length < 6) {
      liquidityStatus = "UNCONFIRMED";
    } else if (trap.levelState === "CONSUMED") {
      liquidityStatus = "CONSUMED_LIQUIDITY";
    } else if (trap.levelState === "ACCEPTED_BREAKOUT") {
      liquidityStatus = "ACCEPTED_BREAKOUT";
    } else if (trap.levelState === "FAILED_BREAKOUT") {
      liquidityStatus = "FAILED_BREAKOUT";
    } else if (trap.levelState === "RECLAIMED_SWEEP") {
      liquidityStatus = "SWEEP_RECLAIMED";
    } else if (trap.levelState === "PENETRATED") {
      liquidityStatus = "LIQUIDITY_SWEEP";
    } else if (snap.m15Context.breakoutState === "BREAKOUT_RETEST") {
      liquidityStatus = "BREAKOUT_RETEST";
    } else if (snap.m15Context.breakoutState === "FAILED_RETEST") {
      liquidityStatus = "FAILED_RETEST";
    } else if (trap.levelState === "FRESH_LEVEL") {
      liquidityStatus = "FRESH_LIQUIDITY";
    } else {
      liquidityStatus = isLong ? "SELL_SIDE_LIQUIDITY" : "BUY_SIDE_LIQUIDITY";
    }

    const reclaimStrength: TradeMarketContextAssessment["reclaimStrength"] = !trap.reclaimedInside
      ? "NONE"
      : trap.rejectionQuality === "STRONG_REJECTION"
        ? "STRONG"
        : trap.rejectionQuality === "NEUTRAL"
          ? "MODERATE"
          : "WEAK";

    // Follow-through available strictly from closed trigger bar relative to prior bar close
    let followThroughAvailable: TradeMarketContextAssessment["followThroughAvailable"] = "UNCONFIRMED";
    if (m5.length >= 2) {
      const prev5 = m5[m5.length - 2];
      const delta = lastM5.close - prev5.close;
      if ((isLong && delta > 0.1 * atr5) || (!isLong && delta < -0.1 * atr5)) {
        followThroughAvailable = "AVAILABLE_FAVORABLE";
      } else if ((isLong && delta < -0.1 * atr5) || (!isLong && delta > 0.1 * atr5)) {
        followThroughAvailable = "AVAILABLE_ADVERSE";
      }
    }

    // Dealing range & EMA20 extension (causal closed 15m bars)
    const ema20m15 = getLatestEma(m15, 20);
    const emaDistAtr = ema20m15 !== null ? Math.abs(entry - ema20m15) / atr15 : null;
    const drPos =
      dossier.psychologyContext?.dealingRangePos ?? dossier.dealingRangePos ?? null;
    const chasingMove =
      (emaDistAtr !== null && emaDistAtr > 1.55) ||
      (drPos !== null && ((isLong && drPos > 0.8) || (!isLong && drPos < 0.2)));

    // Key trading level (nearest structural level to magnet price, else nearest S/R)
    const keyLevel =
      [...snap.activeLevels].sort(
        (a, b) => Math.abs(a.price - dossier.magnetPrice) - Math.abs(b.price - dossier.magnetPrice)
      )[0] ?? null;

    // Nearest realistic opposing target & available space in R (original Phase 07 field preserved untouched)
    const opposingTarget = isLong ? snap.nearestResistance : snap.nearestSupport;
    const availableTradingSpaceR =
      opposingTarget && opposingTarget.distanceR !== null
        ? opposingTarget.distanceR
        : dossier.opposingWallDistNetR ?? dossier.opposingWallDistR ?? null;
    const availableRewardToRiskNet =
      availableTradingSpaceR !== null
        ? Number(Math.max(0, availableTradingSpaceR - costToRiskRatio).toFixed(2))
        : null;

    // Phase 08 corrected opposing structural target space (strictly additive; no rejection enforced)
    const correctedOpp = computeCorrectedOpposingTarget({
      levels: this.levels,
      direction: dossier.direction,
      entryPrice: entry,
      riskDist: totalRisk,
      atr15m: atr15,
      triggerLevelPrice: dossier.magnetPrice,
    });

    // Determine primary & secondary entry location tags
    const tags: MarketContextLocationTag[] = [];
    if (m15.length < 20) {
      tags.push("INSUFFICIENT_CONTEXT");
    } else {
      if (snap.nearestSupport && snap.nearestSupport.distanceAtr !== null && snap.nearestSupport.distanceAtr <= 0.45) {
        tags.push("NEAR_MAJOR_SUPPORT");
      }
      if (snap.nearestResistance && snap.nearestResistance.distanceAtr !== null && snap.nearestResistance.distanceAtr <= 0.45) {
        tags.push("NEAR_MAJOR_RESISTANCE");
      }
      if (liquidityStatus === "SWEEP_RECLAIMED" || liquidityStatus === "LIQUIDITY_SWEEP") {
        tags.push("LIQUIDITY_SWEEP_ZONE");
      }
      if (snap.m15Context.breakoutState === "BREAKOUT_RETEST") {
        tags.push("BREAKOUT_RETEST");
      }
      if (chasingMove) {
        tags.push("OVEREXTENDED");
      }
      if (dossier.playbookId === "TREND_VALUE_PULLBACK" && emaDistAtr !== null && emaDistAtr <= 1.25) {
        tags.push("TREND_PULLBACK");
      }
      if (drPos !== null) {
        if (drPos >= 0.72) tags.push("PREMIUM");
        else if (drPos <= 0.28) tags.push("DISCOUNT");
        else if (drPos >= 0.35 && drPos <= 0.65) {
          tags.push("EQUILIBRIUM");
          tags.push("MIDDLE_OF_RANGE");
        }
        if (drPos <= 0.2 || drPos >= 0.8) {
          tags.push("RANGE_BOUNDARY");
        }
      }
    }
    const uniqueTags = [...new Set(tags)];
    const entryLocation: MarketContextLocationTag = uniqueTags[0] ?? "EQUILIBRIUM";

    // Structural invalidation (prefer HTF protected swing if compatible, else trade stop)
    const structuralInvalidation =
      snap.h4Structure.invalidationLevel ??
      (isLong ? snap.nearestSupport?.price ?? dossier.stopLoss : snap.nearestResistance?.price ?? dossier.stopLoss);
    const distanceToInvalidationAtr = Number((Math.abs(entry - structuralInvalidation) / atr15).toFixed(2));

    // Shadow NO-TRADE Warnings (strictly informational — NEVER blocks or mutates!)
    const warnings: MarketContextWarningCode[] = [];
    if (htfAlignment === "CONFLICTING") warnings.push("CONFLICTING_HTF_STRUCTURE");
    if (snap.h4Structure.direction === "UNCLEAR" && snap.h1Structure.direction === "UNCLEAR") {
      warnings.push("UNCLEAR_DIRECTION");
    }
    if (uniqueTags.includes("MIDDLE_OF_RANGE")) warnings.push("MIDDLE_OF_RANGE_ENTRY");
    if (chasingMove) warnings.push("LATE_OVEREXTENDED_ENTRY");
    if (availableTradingSpaceR !== null && availableTradingSpaceR < 0.5) {
      warnings.push("INSUFFICIENT_ROOM_TO_OPPOSING");
    }
    if (trap.rejectionQuality === "WEAK_REJECTION" || snap.m5Reaction.reactionStrength === "WEAK_REJECTION") {
      warnings.push("WEAK_REJECTION");
    }
    if (snap.m15Context.breakoutState === "UNCONFIRMED" || liquidityStatus === "UNCONFIRMED") {
      warnings.push("UNCONFIRMED_BREAKOUT");
    }
    if (liquidityStatus === "CONSUMED_LIQUIDITY") {
      warnings.push("CONSUMED_LIQUIDITY");
    }
    if (costToRiskRatio > 0.11) {
      warnings.push("EXCESSIVE_COST_TO_RISK");
    }
    if (m15.length < 20 || snap.h4Structure.pattern === "INSUFFICIENT") {
      warnings.push("INSUFFICIENT_HISTORY");
    }

    // Factual Supporting / Contradicting / Missing evidence (zero fabricated order flow/volume)
    const supportingEvidence: string[] = [];
    const contradictingEvidence: string[] = [];
    const missingInformation: string[] = [];

    if (htfAlignment === "ALIGNED") {
      supportingEvidence.push(
        `HTF structure aligned (${snap.h4Structure.direction} 4H / ${snap.h1Structure.direction} 1H)`
      );
    } else if (htfAlignment === "CONFLICTING") {
      contradictingEvidence.push(
        `HTF structure conflicts with ${dossier.direction} (${snap.h4Structure.direction} 4H / ${snap.h1Structure.direction} 1H)`
      );
    }
    if (liquidityStatus === "SWEEP_RECLAIMED" || liquidityStatus === "FAILED_BREAKOUT") {
      supportingEvidence.push(`Closed 5M shows ${liquidityStatus} (${trap.penetrationDepthAtr.toFixed(2)} ATR sweep)`);
    } else if (liquidityStatus === "CONSUMED_LIQUIDITY") {
      contradictingEvidence.push(`Level shows ${trap.closesBeyondCount} prior closes beyond (CONSUMED_LIQUIDITY)`);
    }
    if (snap.m5Reaction.reactionStrength === "STRONG_REJECTION") {
      supportingEvidence.push("Strong closed 5M rejection geometry");
    } else if (snap.m5Reaction.reactionStrength === "WEAK_REJECTION") {
      contradictingEvidence.push("Weak closed 5M rejection geometry");
    }
    if (availableTradingSpaceR !== null) {
      if (availableTradingSpaceR >= 1.25) {
        supportingEvidence.push(`Opposing level ${availableTradingSpaceR.toFixed(2)}R away`);
      } else if (availableTradingSpaceR < 0.75) {
        contradictingEvidence.push(`Limited room: opposing level only ${availableTradingSpaceR.toFixed(2)}R away`);
      }
    }
    if (chasingMove) {
      contradictingEvidence.push(
        `Price appears extended (${emaDistAtr !== null ? `${emaDistAtr.toFixed(2)} ATR from 15M EMA20` : "range extreme"})`
      );
    }
    if (costToRiskRatio > 0.11) {
      contradictingEvidence.push(`Modeled cost-to-risk is ${(costToRiskRatio * 100).toFixed(1)}% (>11% warning threshold)`);
    } else {
      supportingEvidence.push(`Modeled cost-to-risk is ${(costToRiskRatio * 100).toFixed(1)}%`);
    }

    if (snap.d1Context.previousDayHigh === null) missingInformation.push("No completed prior 1D bar yet");
    if (snap.d1Context.previousWeekHigh === null) missingInformation.push("No completed prior ISO week bar yet");
    if (snap.h4Structure.pattern === "INSUFFICIENT") missingInformation.push("Insufficient confirmed 4H swings (<2 H/L pairs)");
    if (snap.h1Structure.pattern === "INSUFFICIENT") missingInformation.push("Insufficient confirmed 1H swings (<2 H/L pairs)");
    if (availableTradingSpaceR === null) missingInformation.push("No active opposing structural level mapped");
    if (favClosePos === null) missingInformation.push("Closed 5M trigger bar range unavailable");

    // Concise deterministic trader-style explanation built strictly from calculated facts
    const parts: string[] = [];
    parts.push(
      `1H structure is ${snap.h1Structure.direction.toLowerCase()} (4H ${snap.h4Structure.direction.toLowerCase()}).`
    );
    parts.push(
      `15M condition is ${snap.m15Context.condition.toLowerCase().replace(/_/g, " ")}; entry location: ${entryLocation.toLowerCase().replace(/_/g, " ")}.`
    );
    if (keyLevel) {
      parts.push(
        `Nearest level is ${keyLevel.kind} (${keyLevel.lifecycle}) at ${keyLevel.price.toFixed(2)}.`
      );
    }
    parts.push(
      `Liquidity state: ${liquidityStatus.toLowerCase().replace(/_/g, " ")} with ${snap.m5Reaction.reactionStrength.toLowerCase().replace(/_/g, " ")} on 5M.`
    );
    if (opposingTarget && availableTradingSpaceR !== null) {
      parts.push(
        `Nearest opposing ${opposingTarget.side.toLowerCase()} (${opposingTarget.kind}) is ${availableTradingSpaceR.toFixed(2)}R away.`
      );
    } else {
      parts.push("No opposing mapped structural level ahead of entry.");
    }
    if (htfAlignment === "ALIGNED") parts.push("Higher-timeframe structure aligns with entry.");
    else if (htfAlignment === "CONFLICTING") parts.push("Higher-timeframe structure conflicts with entry.");

    return {
      experimentalLabel: "SHADOW_EXPERIMENTAL_ONLY",
      asOfTimeMs: this.lastCandleTime ?? dossier.triggerCandleTime,
      marketDirection: snap.h1Structure.direction !== "UNCLEAR" ? snap.h1Structure.direction : snap.h4Structure.direction,
      htfAlignment,
      htfStructure: snap.h4Structure,
      h1Structure: snap.h1Structure,
      d1Context: snap.d1Context,
      marketCondition: snap.m15Context.condition,
      m15Context: snap.m15Context,
      m5Reaction: {
        ...snap.m5Reaction,
        reactionStrength:
          trap.rejectionQuality === "STRONG_REJECTION"
            ? "STRONG_REJECTION"
            : trap.rejectionQuality === "WEAK_REJECTION"
              ? "WEAK_REJECTION"
              : snap.m5Reaction.reactionStrength,
      },
      keyTradingLevel: keyLevel,
      nearestSupport: snap.nearestSupport,
      nearestResistance: snap.nearestResistance,
      liquidityStatus,
      penetrationDepthAtr: trap.penetrationDepthAtr,
      closingLocation,
      reclaimStrength,
      followThroughAvailable,
      entryLocation,
      secondaryLocationTags: uniqueTags.slice(1),
      structuralInvalidation: Number(structuralInvalidation.toFixed(2)),
      distanceToInvalidationAtr,
      nearestRealisticTarget: opposingTarget,
      availableTradingSpaceR,
      availableRewardToRiskNet,
      correctedNearestTarget: correctedOpp.target,
      correctedAvailableSpaceR: correctedOpp.spaceR,
      correctedSpaceStatus: correctedOpp.status,
      costToRiskRatio,
      chasingMove,
      warnings,
      supportingEvidence,
      contradictingEvidence,
      missingInformation,
      explanation: parts.join(" "),
    };
  }
}

/**
 * Single-pass streaming shadow annotator.
 * Feeds canonical 1m candles chronologically into an isolated MarketContextShadowTracker,
 * matching each dossier strictly at its closed trigger-bar decision timestamp (ZERO lookahead).
 * NEVER mutates any existing trading field on the dossier.
 */
export function annotateSignalsWithMarketContextStream(params: {
  instrument: Instrument;
  candles1m: Iterable<Candle>;
  dossiers: readonly TradeDossier[];
}): {
  assessmentsById: Map<string, TradeMarketContextAssessment>;
  finalSnapshot: MarketContextSnapshot;
} {
  const { instrument, candles1m, dossiers } = params;
  const tracker = new MarketContextShadowTracker(instrument);
  const assessmentsById = new Map<string, TradeMarketContextAssessment>();

  // Sort strictly by decision close timestamp (triggerCandleTime + TF_MS[triggerTimeframe])
  const pending = dossiers
    .map((d) => ({
      dossier: d,
      decisionCloseMs: d.triggerCandleTime + TF_MS[d.triggerTimeframe],
    }))
    .sort((a, b) => a.decisionCloseMs - b.decisionCloseMs);

  let cursor = 0;
  for (const bar of candles1m) {
    // Evaluate any signal whose decision close occurred strictly BEFORE this bar opened
    while (cursor < pending.length && pending[cursor].decisionCloseMs <= bar.time) {
      const item = pending[cursor];
      assessmentsById.set(item.dossier.id, tracker.assessSignal(item.dossier));
      cursor += 1;
    }
    tracker.ingest1m(bar);
    // Evaluate any signal whose trigger bar finalized exactly at the close of this 1m bar
    const barCloseMs = bar.time + 60_000;
    while (cursor < pending.length && pending[cursor].decisionCloseMs <= barCloseMs) {
      const item = pending[cursor];
      assessmentsById.set(item.dossier.id, tracker.assessSignal(item.dossier));
      cursor += 1;
    }
  }

  // Drain any trailing dossiers at final available candle state
  while (cursor < pending.length) {
    const item = pending[cursor];
    assessmentsById.set(item.dossier.id, tracker.assessSignal(item.dossier));
    cursor += 1;
  }

  return {
    assessmentsById,
    finalSnapshot: tracker.getSnapshot(),
  };
}
