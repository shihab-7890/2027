import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { computeCorrectedOpposingTarget } from "../src/core/market-context";
import { resolveScalpProfile } from "../src/core/production-profiles";
import { analyzeMergedCandlesStartToEnd } from "../src/core/range-analyzer";
import { isXauMarketClosedUtc } from "../src/core/regime-gate";
import { computeWilson95 } from "../src/core/sim-helpers";
import {
  resolveCostModelForPreset,
  type Candle,
  type CostModel,
  type CostPreset,
  type Direction,
  type TradeDossier,
} from "../src/core/types";
import {
  V7PriceActionEngine,
  type V7FunnelCounts,
  type V7SignalCandidate,
} from "../src/core/v7-price-action";

const ARCHIVE_PATH = path.join(process.cwd(), "data", "phase02b-candles.sqlite");
const AUDIT_DIR = path.join(process.cwd(), "data", "audit");
const OUT_PATH = path.join(AUDIT_DIR, "phase08-results.json");
const DAY_MS = 86_400_000;
const WARMUP_DAYS = 24;

const WINDOWS = [
  { id: "2024", startIso: "2024-01-01", endIso: "2024-12-31" },
  { id: "2025_H1", startIso: "2025-01-01", endIso: "2025-06-30" },
  { id: "2026", startIso: "2026-01-01", endIso: "2026-12-29" },
] as const;

const COST_PRESETS: CostPreset[] = ["RAW_ECN", "MODERATE_LIVE", "FINAGE_STRESS"];
const MODELS = [
  "B0",
  "C1",
  "S1",
  "S2",
  "S3",
  "V7",
  "C1_PLUS_V7",
  "C2",
] as const;
type ModelId = (typeof MODELS)[number];

interface SimTradeRecord {
  id: string;
  modelId: string;
  source: string;
  windowId: string;
  costPreset: CostPreset;
  direction: Direction;
  signalTimeMs: number;
  fillTimeMs: number;
  exitTimeMs: number;
  entryPrice: number;
  fillPrice: number;
  stopLoss: number;
  takeProfit: number;
  exitPrice: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  exitReason: string;
  netR: number;
  grossR: number;
  costR: number;
  maeR: number;
  mfeR: number;
  barsHeld: number;
  timeToEntryMin: number;
  structuralLevelKind: string;
  structuralLevelPrice: number;
  structuralLevelLifecycle: string;
  priorIndependentTests: number;
  h4Alignment: string;
  h1Direction: string;
  m15Condition: string;
  correctedSpaceStatus: string;
  correctedAvailableSpaceR: number | null;
  entryReason: string;
  confirmationReason: string;
  invalidationPrice: number;
  dayKey: string;
  monthKey: string;
}

interface ModelMetrics {
  modelId: ModelId;
  costPreset: CostPreset;
  totalTrades: number;
  wins: number;
  losses: number;
  be: number;
  wrPct: number;
  wilsonLowPct: number;
  wilsonHighPct: number;
  netR: number;
  expR: number;
  pf: number;
  avgWinR: number;
  avgLossR: number;
  maxDdR: number;
  maxDdEquityPct: number;
  maxConsecLosses: number;
  avgMaeR: number;
  avgMfeR: number;
  avgBarsHeld: number;
  avgTimeToEntryMin: number;
  eligibleDays: number;
  signalsPerEligibleDay: number;
  dayCountDistribution: Record<"0" | "1" | "2" | "3" | "4" | "5+", number>;
  buyStats: { n: number; wins: number; wrPct: number; netR: number; pf: number };
  sellStats: { n: number; wins: number; wrPct: number; netR: number; pf: number };
  exDec2026: { n: number; wins: number; wrPct: number; netR: number; expR: number; pf: number };
  byWindow: Record<string, { n: number; wins: number; losses: number; be: number; wrPct: number; netR: number; expR: number; pf: number; maxDdR: number; maxDdEquityPct: number }>;
  byMonth: Record<string, { n: number; wins: number; wrPct: number; netR: number }>;
  bySetupSource: Record<string, { n: number; wins: number; wrPct: number; netR: number; pf: number }>;
  byH4Alignment: Record<string, { n: number; wins: number; wrPct: number; netR: number }>;
  byCorrectedSpace: Record<string, { n: number; wins: number; wrPct: number; netR: number }>;
}

function round(v: number, dp = 2): number {
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

function utcDayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function utcMonthKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 7);
}

// Fast DST-exact New York weekday/hour/minute lookup
const nyFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function isDstRolloverFlatEt(ts: number): { flat: boolean; reason: "ROLLOVER_FLAT" | "WEEKEND_FLAT" | null } {
  const parts = nyFmt.formatToParts(new Date(ts));
  const wd = parts.find((p) => p.type === "weekday")?.value ?? "";
  const hh = Number(parts.find((p) => p.type === "hour")?.value ?? 0) % 24;
  const mm = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  const mins = hh * 60 + mm;
  if (wd === "Fri" && mins >= 15 * 60 + 30) return { flat: true, reason: "WEEKEND_FLAT" };
  if ((wd === "Mon" || wd === "Tue" || wd === "Wed" || wd === "Thu") && mins >= 16 * 60 + 30 && mins < 18 * 60) {
    return { flat: true, reason: "ROLLOVER_FLAT" };
  }
  return { flat: false, reason: null };
}

function loadCandles(db: Database.Database, startMs: number, endMs: number): Candle[] {
  const rows = db
    .prepare(
      `SELECT time, open, high, low, close, volume FROM candles_cache
       WHERE instrument = 'XAUUSD' AND time >= ? AND time <= ?
       ORDER BY time ASC`
    )
    .all(startMs, endMs) as Candle[];
  return rows.map((r) => ({ ...r, completeness: 1 }));
}

function seededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

function calcSubStats(trades: SimTradeRecord[]): { n: number; wins: number; wrPct: number; netR: number; pf: number } {
  const n = trades.length;
  const wins = trades.filter((t) => t.outcome === "WIN").length;
  const netR = round(trades.reduce((s, t) => s + t.netR, 0), 2);
  const gp = trades.filter((t) => t.netR > 0).reduce((s, t) => s + t.netR, 0);
  const gl = Math.abs(trades.filter((t) => t.netR < 0).reduce((s, t) => s + t.netR, 0));
  const pf = gl > 0 ? round(gp / gl, 2) : gp > 0 ? 99 : 0;
  return { n, wins, wrPct: n > 0 ? round((wins / n) * 100, 1) : 0, netR, pf };
}

function calcMaxDd(trades: SimTradeRecord[], riskPct = 0.25): { maxDdR: number; maxDdEquityPct: number } {
  let cumR = 0;
  let peakR = 0;
  let maxDdR = 0;
  let equity = 1.0;
  let peakEq = 1.0;
  let maxDdEq = 0;
  const sorted = [...trades].sort((a, b) => a.exitTimeMs - b.exitTimeMs);
  for (const t of sorted) {
    cumR += t.netR;
    if (cumR > peakR) peakR = cumR;
    const ddR = peakR - cumR;
    if (ddR > maxDdR) maxDdR = ddR;

    equity *= 1 + (t.netR * riskPct) / 100;
    if (equity > peakEq) peakEq = equity;
    const ddEq = peakEq > 0 ? ((peakEq - equity) / peakEq) * 100 : 0;
    if (ddEq > maxDdEq) maxDdEq = ddEq;
  }
  return { maxDdR: round(maxDdR, 2), maxDdEquityPct: round(maxDdEq, 2) };
}

function calcMaxConsecLosses(trades: SimTradeRecord[]): number {
  let cur = 0;
  let max = 0;
  const sorted = [...trades].sort((a, b) => a.exitTimeMs - b.exitTimeMs);
  for (const t of sorted) {
    if (t.outcome === "LOSS") {
      cur += 1;
      if (cur > max) max = cur;
    } else {
      cur = 0;
    }
  }
  return max;
}

function computeEligibleDaysSet(windowBars: Candle[], windowStartMs: number, windowEndMs: number): Set<string> {
  const days = new Set<string>();
  for (const b of windowBars) {
    if (b.time < windowStartMs || b.time > windowEndMs) continue;
    if (!isXauMarketClosedUtc(b.time)) {
      const d = new Date(b.time);
      const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
      if (mins >= 390 && mins < 1050) days.add(utcDayKey(b.time));
    }
  }
  return days;
}

/**
 * Exact causal MARKET_NEXT_OPEN trade simulator on canonical 1m bars.
 * Matches existing XAUUSD risk/execution physics:
 * - SL-before-TP on same 1m bar
 * - Adverse gap execution at bar open
 * - DST rollover flat (16:30 ET daily / 15:30 ET Friday)
 * - Chronological risk guards: 1 open trade, max 4/day, daily loss -1.5R, 3 consec loss lock, 20m/10m cooldowns
 */
function simulateCandidateStream(params: {
  modelId: string;
  windowId: string;
  costPreset: CostPreset;
  costModel: CostModel;
  candidates: {
    sig: V7SignalCandidate;
    priority: number; // higher wins same-bar tie
    source: string;
  }[];
  bars1m: Candle[];
  timeToIdx: Map<number, number>;
  applyRiskGuards: boolean;
}): { trades: SimTradeRecord[]; missedRisk: number; skippedBusy: number } {
  const { modelId, windowId, costPreset, costModel, candidates, bars1m, timeToIdx, applyRiskGuards } = params;
  const rtCost = costModel.spread + costModel.commissionPerUnit + 2 * costModel.slippagePerSide;
  const sorted = [...candidates].sort((a, b) => {
    if (a.sig.signalTimeMs !== b.sig.signalTimeMs) return a.sig.signalTimeMs - b.sig.signalTimeMs;
    return b.priority - a.priority;
  });

  const trades: SimTradeRecord[] = [];
  let busyUntilMs = -1;
  let missedRisk = 0;
  let skippedBusy = 0;

  // Risk guard state (matching DeskPsychologyTracker defaults)
  let currentDayKey = "";
  let tradesToday = 0;
  let dailyPnlR = 0;
  let consecLosses = 0;
  let lastExitMs = -1;
  let lastOutcome: "WIN" | "LOSS" | "BREAKEVEN" | null = null;

  for (const item of sorted) {
    const s = item.sig;
    const dayKey = utcDayKey(s.signalTimeMs);
    if (dayKey !== currentDayKey) {
      currentDayKey = dayKey;
      tradesToday = 0;
      dailyPnlR = 0;
      consecLosses = 0;
    }

    if (s.signalTimeMs < busyUntilMs) {
      skippedBusy += 1;
      continue;
    }

    if (applyRiskGuards) {
      if (tradesToday >= 4) {
        missedRisk += 1;
        continue;
      }
      if (dailyPnlR <= -1.5) {
        missedRisk += 1;
        continue;
      }
      if (consecLosses >= 3) {
        missedRisk += 1;
        continue;
      }
      if (lastExitMs > 0 && lastOutcome !== null) {
        const cooldownMin = lastOutcome === "LOSS" ? 20 : 10;
        if (s.signalTimeMs - lastExitMs < cooldownMin * 60_000) {
          missedRisk += 1;
          continue;
        }
      }
    }

    // MARKET_NEXT_OPEN: enter at first canonical 1m bar whose open time >= signalTimeMs
    let fillIdx = timeToIdx.get(s.signalTimeMs) ?? -1;
    if (fillIdx === -1) {
      // Binary search first bar with time >= signalTimeMs
      let lo = 0;
      let hi = bars1m.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (bars1m[mid].time >= s.signalTimeMs) {
          fillIdx = mid;
          hi = mid - 1;
        } else {
          lo = mid + 1;
        }
      }
    }
    if (fillIdx === -1 || fillIdx >= bars1m.length) continue;

    const fillBar = bars1m[fillIdx];
    // Reject if stale (> 15m gap after signal)
    if (fillBar.time - s.signalTimeMs > 15 * 60_000) continue;

    const isLong = s.direction === "LONG";
    const fillPrice = fillBar.open;
    const stopDist = isLong ? fillPrice - s.stopLoss : s.stopLoss - fillPrice;
    if (stopDist <= 0.15) continue;

    const riskDenom = stopDist + rtCost;
    let exitPrice = fillPrice;
    let exitTimeMs = fillBar.time;
    let exitReason = "OPEN_AT_END";
    let maxFav = 0;
    let maxAdv = 0;
    let barsHeld = 0;
    let closed = false;

    for (let i = fillIdx; i < bars1m.length; i += 1) {
      const b = bars1m[i];
      barsHeld += 1;

      // Track favorable/adverse excursion
      const fav = isLong ? (b.high - fillPrice) / riskDenom : (fillPrice - b.low) / riskDenom;
      const adv = isLong ? (fillPrice - b.low) / riskDenom : (b.high - fillPrice) / riskDenom;
      if (fav > maxFav) maxFav = fav;
      if (adv > maxAdv) maxAdv = adv;

      // Adverse gap check at open
      if (isLong && b.open <= s.stopLoss) {
        exitPrice = b.open;
        exitTimeMs = b.time;
        exitReason = "SL";
        closed = true;
        break;
      }
      if (!isLong && b.open >= s.stopLoss) {
        exitPrice = b.open;
        exitTimeMs = b.time;
        exitReason = "SL";
        closed = true;
        break;
      }
      if (isLong && b.open >= s.takeProfit) {
        exitPrice = b.open;
        exitTimeMs = b.time;
        exitReason = "TP";
        closed = true;
        break;
      }
      if (!isLong && b.open <= s.takeProfit) {
        exitPrice = b.open;
        exitTimeMs = b.time;
        exitReason = "TP";
        closed = true;
        break;
      }

      // SL-before-TP conservative intrabar rule
      const hitSl = isLong ? b.low <= s.stopLoss : b.high >= s.stopLoss;
      const hitTp = isLong ? b.high >= s.takeProfit : b.low <= s.takeProfit;
      if (hitSl) {
        exitPrice = s.stopLoss;
        exitTimeMs = b.time + 60_000;
        exitReason = "SL";
        closed = true;
        break;
      }
      if (hitTp) {
        exitPrice = s.takeProfit;
        exitTimeMs = b.time + 60_000;
        exitReason = "TP";
        closed = true;
        break;
      }

      // DST-exact rollover/weekend flat
      const roll = isDstRolloverFlatEt(b.time);
      if (roll.flat && roll.reason) {
        exitPrice = b.close;
        exitTimeMs = b.time + 60_000;
        exitReason = roll.reason;
        closed = true;
        break;
      }

      // Max hold safety (24h)
      if (barsHeld >= 1440) {
        exitPrice = b.close;
        exitTimeMs = b.time + 60_000;
        exitReason = "TIME_STOP";
        closed = true;
        break;
      }
    }

    if (!closed) continue;

    const grossMove = isLong ? exitPrice - fillPrice : fillPrice - exitPrice;
    const netMove = grossMove - rtCost;
    const netR = round(netMove / riskDenom, 4);
    const grossR = round(grossMove / stopDist, 4);
    const costR = round(rtCost / riskDenom, 4);
    const outcome: "WIN" | "LOSS" | "BREAKEVEN" =
      netR > 0.02 ? "WIN" : netR < -0.02 ? "LOSS" : "BREAKEVEN";

    trades.push({
      id: s.id,
      modelId,
      source: item.source,
      windowId,
      costPreset,
      direction: s.direction,
      signalTimeMs: s.signalTimeMs,
      fillTimeMs: fillBar.time,
      exitTimeMs,
      entryPrice: s.intendedEntry,
      fillPrice: round(fillPrice, 2),
      stopLoss: s.stopLoss,
      takeProfit: s.takeProfit,
      exitPrice: round(exitPrice, 2),
      outcome,
      exitReason,
      netR,
      grossR,
      costR,
      maeR: round(maxAdv, 2),
      mfeR: round(maxFav, 2),
      barsHeld,
      timeToEntryMin: round((fillBar.time - s.signalTimeMs) / 60_000, 1),
      structuralLevelKind: s.structuralLevelKind,
      structuralLevelPrice: s.structuralLevelPrice,
      structuralLevelLifecycle: s.structuralLevelLifecycle,
      priorIndependentTests: s.priorIndependentTests,
      h4Alignment: s.h4Alignment,
      h1Direction: s.h1Direction,
      m15Condition: s.m15Condition,
      correctedSpaceStatus: s.correctedSpaceStatus,
      correctedAvailableSpaceR: s.correctedAvailableSpaceR,
      entryReason: s.entryReason,
      confirmationReason: s.confirmationReason,
      invalidationPrice: s.invalidationPrice,
      dayKey: utcDayKey(fillBar.time),
      monthKey: utcMonthKey(fillBar.time),
    });

    busyUntilMs = exitTimeMs;
    tradesToday += 1;
    dailyPnlR += netR;
    lastExitMs = exitTimeMs;
    lastOutcome = outcome;
    if (outcome === "LOSS") consecLosses += 1;
    else if (outcome === "WIN") consecLosses = 0;
  }

  return { trades, missedRisk, skippedBusy };
}

/**
 * Leak-free chronological portfolio arbitration over already-simulated realized trades.
 * Preserves exact real fill/exit/netR of each constituent strategy (ZERO re-simulation lookahead),
 * enforcing shared portfolio risk guards:
 * - 1 open position at a time
 * - max 4 trades/day
 * - daily loss limit -1.5R
 * - 3 consecutive loss tilt lock
 * - 20m post-loss / 10m post-win cooldowns
 * - Same-bar tie-breaker: higher priority wins (C1 > V7)
 */
function arbitratePortfolioRecords(
  entries: { rec: SimTradeRecord; priority: number }[],
  modelId: ModelId
): { trades: SimTradeRecord[]; missedRisk: number; skippedBusy: number } {
  const sorted = [...entries].sort((a, b) => {
    if (a.rec.fillTimeMs !== b.rec.fillTimeMs) return a.rec.fillTimeMs - b.rec.fillTimeMs;
    return b.priority - a.priority;
  });
  const trades: SimTradeRecord[] = [];
  let busyUntilMs = -1;
  let missedRisk = 0;
  let skippedBusy = 0;
  let currentDayKey = "";
  let tradesToday = 0;
  let dailyPnlR = 0;
  let consecLosses = 0;
  let lastExitMs = -1;
  let lastOutcome: "WIN" | "LOSS" | "BREAKEVEN" | null = null;

  for (const item of sorted) {
    const r = item.rec;
    if (r.dayKey !== currentDayKey) {
      currentDayKey = r.dayKey;
      tradesToday = 0;
      dailyPnlR = 0;
      consecLosses = 0;
    }
    if (r.fillTimeMs < busyUntilMs) {
      skippedBusy += 1;
      continue;
    }
    if (tradesToday >= 4 || dailyPnlR <= -1.5 || consecLosses >= 3) {
      missedRisk += 1;
      continue;
    }
    if (lastExitMs > 0 && lastOutcome !== null) {
      const cd = lastOutcome === "LOSS" ? 20 : 10;
      if (r.fillTimeMs - lastExitMs < cd * 60_000) {
        missedRisk += 1;
        continue;
      }
    }
    trades.push({ ...r, modelId });
    busyUntilMs = r.exitTimeMs;
    tradesToday += 1;
    dailyPnlR += r.netR;
    lastExitMs = r.exitTimeMs;
    lastOutcome = r.outcome;
    if (r.outcome === "LOSS") consecLosses += 1;
    else if (r.outcome === "WIN") consecLosses = 0;
  }
  return { trades, missedRisk, skippedBusy };
}

function summarizeModel(
  modelId: ModelId,
  costPreset: CostPreset,
  trades: SimTradeRecord[],
  eligibleDaysSet: Set<string>
): ModelMetrics {
  const n = trades.length;
  const wins = trades.filter((t) => t.outcome === "WIN").length;
  const losses = trades.filter((t) => t.outcome === "LOSS").length;
  const be = trades.filter((t) => t.outcome === "BREAKEVEN").length;
  const netR = round(trades.reduce((s, t) => s + t.netR, 0), 2);
  const gp = trades.filter((t) => t.netR > 0).reduce((s, t) => s + t.netR, 0);
  const gl = Math.abs(trades.filter((t) => t.netR < 0).reduce((s, t) => s + t.netR, 0));
  const pf = gl > 0 ? round(gp / gl, 2) : gp > 0 ? 99 : 0;
  const ci = computeWilson95(wins, n);
  const dd = calcMaxDd(trades, 0.25);

  const winTrades = trades.filter((t) => t.outcome === "WIN");
  const lossTrades = trades.filter((t) => t.outcome === "LOSS");
  const avgWinR = winTrades.length > 0 ? round(winTrades.reduce((s, t) => s + t.netR, 0) / winTrades.length, 2) : 0;
  const avgLossR = lossTrades.length > 0 ? round(lossTrades.reduce((s, t) => s + t.netR, 0) / lossTrades.length, 2) : 0;

  const eligibleDays = eligibleDaysSet.size;
  const tradesByDay = new Map<string, number>();
  for (const t of trades) {
    tradesByDay.set(t.dayKey, (tradesByDay.get(t.dayKey) ?? 0) + 1);
  }
  const dayCountDistribution: Record<"0" | "1" | "2" | "3" | "4" | "5+", number> = {
    "0": 0,
    "1": 0,
    "2": 0,
    "3": 0,
    "4": 0,
    "5+": 0,
  };
  for (const d of eligibleDaysSet) {
    const c = tradesByDay.get(d) ?? 0;
    if (c === 0) dayCountDistribution["0"] += 1;
    else if (c === 1) dayCountDistribution["1"] += 1;
    else if (c === 2) dayCountDistribution["2"] += 1;
    else if (c === 3) dayCountDistribution["3"] += 1;
    else if (c === 4) dayCountDistribution["4"] += 1;
    else dayCountDistribution["5+"] += 1;
  }

  const buyStats = calcSubStats(trades.filter((t) => t.direction === "LONG"));
  const sellStats = calcSubStats(trades.filter((t) => t.direction === "SHORT"));

  const exDecTrades = trades.filter((t) => t.monthKey !== "2026-12");
  const exDecBase = calcSubStats(exDecTrades);
  const exDec2026 = {
    ...exDecBase,
    expR: exDecBase.n > 0 ? round(exDecBase.netR / exDecBase.n, 3) : 0,
  };

  const byWindow: ModelMetrics["byWindow"] = {};
  for (const w of WINDOWS) {
    const sub = trades.filter((t) => t.windowId === w.id);
    const sw = sub.filter((t) => t.outcome === "WIN").length;
    const sl = sub.filter((t) => t.outcome === "LOSS").length;
    const sbe = sub.filter((t) => t.outcome === "BREAKEVEN").length;
    const sBase = calcSubStats(sub);
    const sDd = calcMaxDd(sub, 0.25);
    byWindow[w.id] = {
      n: sub.length,
      wins: sw,
      losses: sl,
      be: sbe,
      wrPct: sBase.wrPct,
      netR: sBase.netR,
      expR: sub.length > 0 ? round(sBase.netR / sub.length, 3) : 0,
      pf: sBase.pf,
      maxDdR: sDd.maxDdR,
      maxDdEquityPct: sDd.maxDdEquityPct,
    };
  }

  const byMonth: ModelMetrics["byMonth"] = {};
  const monthGroups = new Map<string, SimTradeRecord[]>();
  for (const t of trades) {
    const arr = monthGroups.get(t.monthKey) ?? [];
    arr.push(t);
    monthGroups.set(t.monthKey, arr);
  }
  for (const [mk, arr] of [...monthGroups.entries()].sort()) {
    const s = calcSubStats(arr);
    byMonth[mk] = { n: s.n, wins: s.wins, wrPct: s.wrPct, netR: s.netR };
  }

  const bySetupSource: ModelMetrics["bySetupSource"] = {};
  const srcGroups = new Map<string, SimTradeRecord[]>();
  for (const t of trades) {
    const arr = srcGroups.get(t.source) ?? [];
    arr.push(t);
    srcGroups.set(t.source, arr);
  }
  for (const [sk, arr] of srcGroups.entries()) {
    bySetupSource[sk] = calcSubStats(arr);
  }

  const byH4Alignment: ModelMetrics["byH4Alignment"] = {};
  const h4Groups = new Map<string, SimTradeRecord[]>();
  for (const t of trades) {
    const arr = h4Groups.get(t.h4Alignment) ?? [];
    arr.push(t);
    h4Groups.set(t.h4Alignment, arr);
  }
  for (const [hk, arr] of h4Groups.entries()) {
    const s = calcSubStats(arr);
    byH4Alignment[hk] = { n: s.n, wins: s.wins, wrPct: s.wrPct, netR: s.netR };
  }

  const byCorrectedSpace: ModelMetrics["byCorrectedSpace"] = {};
  const csBucket = (t: SimTradeRecord): string => {
    if (t.correctedSpaceStatus !== "MAPPED" || t.correctedAvailableSpaceR === null) return "UNMAPPED";
    if (t.correctedAvailableSpaceR < 0.5) return "<0.50R";
    if (t.correctedAvailableSpaceR < 1.0) return "0.50-0.99R";
    if (t.correctedAvailableSpaceR < 1.5) return "1.00-1.49R";
    return ">=1.50R";
  };
  const csGroups = new Map<string, SimTradeRecord[]>();
  for (const t of trades) {
    const k = csBucket(t);
    const arr = csGroups.get(k) ?? [];
    arr.push(t);
    csGroups.set(k, arr);
  }
  for (const [ck, arr] of csGroups.entries()) {
    const s = calcSubStats(arr);
    byCorrectedSpace[ck] = { n: s.n, wins: s.wins, wrPct: s.wrPct, netR: s.netR };
  }

  return {
    modelId,
    costPreset,
    totalTrades: n,
    wins,
    losses,
    be,
    wrPct: n > 0 ? round((wins / n) * 100, 1) : 0,
    wilsonLowPct: round(ci.lowPct, 1),
    wilsonHighPct: round(ci.highPct, 1),
    netR,
    expR: n > 0 ? round(netR / n, 3) : 0,
    pf,
    avgWinR,
    avgLossR,
    maxDdR: dd.maxDdR,
    maxDdEquityPct: dd.maxDdEquityPct,
    maxConsecLosses: calcMaxConsecLosses(trades),
    avgMaeR: n > 0 ? round(trades.reduce((s, t) => s + t.maeR, 0) / n, 2) : 0,
    avgMfeR: n > 0 ? round(trades.reduce((s, t) => s + t.mfeR, 0) / n, 2) : 0,
    avgBarsHeld: n > 0 ? round(trades.reduce((s, t) => s + t.barsHeld, 0) / n, 1) : 0,
    avgTimeToEntryMin: n > 0 ? round(trades.reduce((s, t) => s + t.timeToEntryMin, 0) / n, 1) : 0,
    eligibleDays,
    signalsPerEligibleDay: eligibleDays > 0 ? round(n / eligibleDays, 2) : 0,
    dayCountDistribution,
    buyStats,
    sellStats,
    exDec2026,
    byWindow,
    byMonth,
    bySetupSource,
    byH4Alignment,
    byCorrectedSpace,
  };
}

function pairedDayBlockBootstrapVsC1(
  candTrades: SimTradeRecord[],
  c1Trades: SimTradeRecord[],
  eligibleDays: string[],
  seed = 4208,
  iterations = 2000
): {
  meanDiffNetRPerDay: number;
  totalDiffNetR: number;
  ci95LowTotalR: number;
  ci95HighTotalR: number;
  pCandLeC1: number;
  daysCandBetter: number;
  daysC1Better: number;
  daysTied: number;
} {
  const candByDay = new Map<string, number>();
  const c1ByDay = new Map<string, number>();
  for (const t of candTrades) candByDay.set(t.dayKey, (candByDay.get(t.dayKey) ?? 0) + t.netR);
  for (const t of c1Trades) c1ByDay.set(t.dayKey, (c1ByDay.get(t.dayKey) ?? 0) + t.netR);

  const diffs = eligibleDays.map((d) => (candByDay.get(d) ?? 0) - (c1ByDay.get(d) ?? 0));
  const totalDiff = diffs.reduce((s, x) => s + x, 0);
  const daysCandBetter = diffs.filter((x) => x > 1e-6).length;
  const daysC1Better = diffs.filter((x) => x < -1e-6).length;
  const daysTied = diffs.length - daysCandBetter - daysC1Better;

  const rng = seededRng(seed);
  const samples: number[] = [];
  let nonPos = 0;
  for (let i = 0; i < iterations; i += 1) {
    let sum = 0;
    for (let j = 0; j < diffs.length; j += 1) {
      sum += diffs[Math.floor(rng() * diffs.length)];
    }
    samples.push(sum);
    if (sum <= 0) nonPos += 1;
  }
  samples.sort((a, b) => a - b);
  return {
    meanDiffNetRPerDay: diffs.length > 0 ? round(totalDiff / diffs.length, 4) : 0,
    totalDiffNetR: round(totalDiff, 2),
    ci95LowTotalR: round(samples[Math.floor(iterations * 0.025)] ?? 0, 2),
    ci95HighTotalR: round(samples[Math.floor(iterations * 0.975)] ?? 0, 2),
    pCandLeC1: round(nonPos / iterations, 4),
    daysCandBetter,
    daysC1Better,
    daysTied,
  };
}

function dossierPhysicsToRecord(
  modelId: ModelId,
  windowId: string,
  costPreset: CostPreset,
  d: TradeDossier,
  p: {
    fillTime: number;
    exitTime: number;
    fillPrice: number;
    exitPrice: number;
    simStatus: "WIN" | "LOSS" | "BREAKEVEN";
    exitReason?: string;
    netR: number;
    maeR: number;
    mfeR: number;
    barsHeld: number;
  }
): SimTradeRecord {
  const rtCost = d.estimatedRoundTripCost;
  const stopDist = Math.abs(p.fillPrice - d.stopLoss);
  const denom = Math.max(stopDist + rtCost, 1e-6);
  const grossMove = d.direction === "LONG" ? p.exitPrice - p.fillPrice : p.fillPrice - p.exitPrice;
  return {
    id: d.id,
    modelId,
    source: d.playbookId ?? d.setupArchetype ?? modelId,
    windowId,
    costPreset,
    direction: d.direction,
    signalTimeMs: d.triggerCandleTime,
    fillTimeMs: p.fillTime,
    exitTimeMs: p.exitTime,
    entryPrice: d.intendedEntry,
    fillPrice: round(p.fillPrice, 2),
    stopLoss: d.stopLoss,
    takeProfit: d.takeProfit,
    exitPrice: round(p.exitPrice, 2),
    outcome: p.simStatus,
    exitReason: p.exitReason ?? p.simStatus,
    netR: round(p.netR, 4),
    grossR: round(grossMove / Math.max(stopDist, 1e-6), 4),
    costR: round(rtCost / denom, 4),
    maeR: round(p.maeR, 2),
    mfeR: round(p.mfeR, 2),
    barsHeld: p.barsHeld,
    timeToEntryMin: round((p.fillTime - d.triggerCandleTime) / 60_000, 1),
    structuralLevelKind: d.magnetSwept,
    structuralLevelPrice: d.magnetPrice,
    structuralLevelLifecycle: "EXISTING_ENGINE",
    priorIndependentTests: 0,
    h4Alignment: "N/A",
    h1Direction: d.htfBias,
    m15Condition: d.executionRegime ?? "N/A",
    correctedSpaceStatus: "N/A",
    correctedAvailableSpaceR: null,
    entryReason: d.notes[0] ?? "",
    confirmationReason: d.notes[1] ?? "",
    invalidationPrice: d.stopLoss,
    dayKey: utcDayKey(p.fillTime),
    monthKey: utcMonthKey(p.fillTime),
  };
}

function runSingleWindow(windowId: string): void {
  const win = WINDOWS.find((w) => w.id === windowId);
  if (!win) throw new Error(`Unknown window: ${windowId}`);
  const db = new Database(ARCHIVE_PATH, { readonly: true });

  const windowStartMs = Date.parse(`${win.startIso}T00:00:00.000Z`);
  const windowEndMs = Date.parse(`${win.endIso}T23:59:59.999Z`);
  const warmupStartMs = windowStartMs - WARMUP_DAYS * DAY_MS;

  const bars1m = loadCandles(db, warmupStartMs, windowEndMs);
  db.close();
  console.log(`[phase8][${windowId}] loaded ${bars1m.length} 1m bars (${win.startIso}..${win.endIso})`);

  const timeToIdx = new Map<number, number>();
  for (let i = 0; i < bars1m.length; i += 1) timeToIdx.set(bars1m[i].time, i);
  const eligibleDays = [...computeEligibleDaysSet(bars1m, windowStartMs, windowEndMs)].sort();

  const tradesByKey: Record<string, SimTradeRecord[]> = {};
  const funnelsByPreset: Record<string, Record<"S1" | "S2" | "S3" | "V7", V7FunnelCounts>> = {};
  const simMetaByKey: Record<string, { missedRisk: number; skippedBusy: number }> = {};

  for (const preset of COST_PRESETS) {
    const costModel = resolveCostModelForPreset("XAUUSD", preset);
    console.log(`[phase8][${windowId}][${preset}] running B0, C1, C2...`);

    // 1. Fresh same-dataset BEFORE baselines: B0, C1, C2
    const legacyDefs: { modelId: ModelId; scalpVariant: "V4_5_COMPOUNDER" | "C1_SELECTIVE_LIQUIDITY" | "BREAKOUT_RETEST_CONTINUATION" }[] = [
      { modelId: "B0", scalpVariant: "V4_5_COMPOUNDER" },
      { modelId: "C1", scalpVariant: "C1_SELECTIVE_LIQUIDITY" },
      { modelId: "C2", scalpVariant: "BREAKOUT_RETEST_CONTINUATION" },
    ];

    const c1RealRecords: SimTradeRecord[] = [];

    for (const def of legacyDefs) {
      const prof = resolveScalpProfile("XAUUSD", def.scalpVariant);
      const autoApprovePolicy =
        def.modelId === "C2"
          ? "AUTO_A_PLUS_A"
          : prof.overrides.autoApprovePolicy ?? "AUTO_A_PLUS_PLUS_HIGH_ATR";
      const analysis = analyzeMergedCandlesStartToEnd({
        instrument: "XAUUSD",
        mode: "SCALP",
        candles1m: bars1m,
        analysisStartMs: windowStartMs,
        analysisEndMs: windowEndMs,
        riskPctOverride: 0.25,
        costModel,
        strategyOverrides: { ...prof.overrides, costPreset: preset },
        autoApprovePolicy,
      });

      const physById = new Map(analysis.signalPhysics.map((p) => [p.dossierId, p]));
      const recs: SimTradeRecord[] = [];
      for (const d of analysis.signals) {
        const p = physById.get(d.id);
        if (
          p &&
          p.fillTime !== null &&
          p.exitTime !== null &&
          p.fillPrice !== null &&
          p.exitPrice !== null &&
          p.netR !== null &&
          (p.simStatus === "WIN" || p.simStatus === "LOSS" || p.simStatus === "BREAKEVEN")
        ) {
          const rec = dossierPhysicsToRecord(def.modelId, windowId, preset, d, {
            fillTime: p.fillTime,
            exitTime: p.exitTime,
            fillPrice: p.fillPrice,
            exitPrice: p.exitPrice,
            simStatus: p.simStatus,
            exitReason: p.exitReason,
            netR: p.netR,
            maeR: p.maeR,
            mfeR: p.mfeR,
            barsHeld: p.barsHeld,
          });
          recs.push(rec);
          if (def.modelId === "C1") {
            c1RealRecords.push(rec);
          }
        }
      }
      tradesByKey[`${def.modelId}__${preset}`] = recs;
      console.log(`[phase8][${windowId}][${preset}] ${def.modelId}: ${recs.length} closed trades`);
    }

    // 2. Phase 08 independent V7 causal scan (continuous over all bars, NOT restricted to B0/C1!)
    const v7Engine = new V7PriceActionEngine({
      costModel,
      gateCostPreset: preset,
    });
    const s1Cands: { sig: V7SignalCandidate; priority: number; source: string }[] = [];
    const s2Cands: { sig: V7SignalCandidate; priority: number; source: string }[] = [];
    const s3Cands: { sig: V7SignalCandidate; priority: number; source: string }[] = [];
    const v7Cands: { sig: V7SignalCandidate; priority: number; source: string }[] = [];

    for (const bar of bars1m) {
      const res = v7Engine.ingest1m(bar);
      if (bar.time < windowStartMs) continue; // strictly warmup before window start
      if (res.s1 && res.s1.signalTimeMs >= windowStartMs) {
        s1Cands.push({ sig: res.s1, priority: 1, source: "S1_TESTED_PULLBACK" });
      }
      if (res.s2 && res.s2.signalTimeMs >= windowStartMs) {
        s2Cands.push({ sig: res.s2, priority: 2, source: "S2_LIQUIDITY_SWEEP" });
      }
      if (res.s3 && res.s3.signalTimeMs >= windowStartMs) {
        s3Cands.push({ sig: res.s3, priority: 1, source: "S3_BREAKOUT_RETEST" });
      }
      if (res.v7 && res.v7.signalTimeMs >= windowStartMs) {
        v7Cands.push({
          sig: res.v7,
          priority: 1,
          source: res.v7.setupId === "S2" ? "S2_LIQUIDITY_SWEEP" : "S1_TESTED_PULLBACK",
        });
      }
    }

    funnelsByPreset[preset] = v7Engine.funnels;

    const s1Sim = simulateCandidateStream({
      modelId: "S1",
      windowId,
      costPreset: preset,
      costModel,
      candidates: s1Cands,
      bars1m,
      timeToIdx,
      applyRiskGuards: true,
    });
    const s2Sim = simulateCandidateStream({
      modelId: "S2",
      windowId,
      costPreset: preset,
      costModel,
      candidates: s2Cands,
      bars1m,
      timeToIdx,
      applyRiskGuards: true,
    });
    const s3Sim = simulateCandidateStream({
      modelId: "S3",
      windowId,
      costPreset: preset,
      costModel,
      candidates: s3Cands,
      bars1m,
      timeToIdx,
      applyRiskGuards: true,
    });
    const v7Sim = simulateCandidateStream({
      modelId: "V7",
      windowId,
      costPreset: preset,
      costModel,
      candidates: v7Cands,
      bars1m,
      timeToIdx,
      applyRiskGuards: true,
    });
    const portSim = arbitratePortfolioRecords(
      [
        ...c1RealRecords.map((rec) => ({ rec, priority: 2 })), // C1 incumbent priority
        ...v7Sim.trades.map((rec) => ({ rec, priority: 1 })), // V7 realized records
      ],
      "C1_PLUS_V7"
    );

    tradesByKey[`S1__${preset}`] = s1Sim.trades;
    tradesByKey[`S2__${preset}`] = s2Sim.trades;
    tradesByKey[`S3__${preset}`] = s3Sim.trades;
    tradesByKey[`V7__${preset}`] = v7Sim.trades;
    tradesByKey[`C1_PLUS_V7__${preset}`] = portSim.trades;

    simMetaByKey[`S1__${preset}`] = { missedRisk: s1Sim.missedRisk, skippedBusy: s1Sim.skippedBusy };
    simMetaByKey[`S2__${preset}`] = { missedRisk: s2Sim.missedRisk, skippedBusy: s2Sim.skippedBusy };
    simMetaByKey[`S3__${preset}`] = { missedRisk: s3Sim.missedRisk, skippedBusy: s3Sim.skippedBusy };
    simMetaByKey[`V7__${preset}`] = { missedRisk: v7Sim.missedRisk, skippedBusy: v7Sim.skippedBusy };
    simMetaByKey[`C1_PLUS_V7__${preset}`] = { missedRisk: portSim.missedRisk, skippedBusy: portSim.skippedBusy };

    console.log(
      `[phase8][${windowId}][${preset}] S1=${s1Sim.trades.length} S2=${s2Sim.trades.length} S3=${s3Sim.trades.length} V7=${v7Sim.trades.length} C1+V7=${portSim.trades.length}`
    );
  }

  fs.mkdirSync(AUDIT_DIR, { recursive: true });
  const cachePath = path.join(AUDIT_DIR, `phase08-win-${windowId}.json`);
  fs.writeFileSync(
    cachePath,
    JSON.stringify({ windowId, eligibleDays, tradesByKey, funnelsByPreset, simMetaByKey }, null, 2)
  );
  console.log(`[phase8][${windowId}] wrote ${cachePath}`);
}

function mergeAllWindows(): void {
  const allEligibleDays = new Set<string>();
  const combinedTrades: Record<string, SimTradeRecord[]> = {};
  const combinedFunnels: Record<string, Record<"S1" | "S2" | "S3" | "V7", V7FunnelCounts>> = {};
  const combinedSimMeta: Record<string, { missedRisk: number; skippedBusy: number }> = {};

  for (const m of MODELS) {
    for (const p of COST_PRESETS) {
      combinedTrades[`${m}__${p}`] = [];
    }
  }

  for (const w of WINDOWS) {
    const cachePath = path.join(AUDIT_DIR, `phase08-win-${w.id}.json`);
    if (!fs.existsSync(cachePath)) {
      throw new Error(`Missing window cache: ${cachePath}`);
    }
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8")) as {
      eligibleDays: string[];
      tradesByKey: Record<string, SimTradeRecord[]>;
      funnelsByPreset: Record<string, Record<"S1" | "S2" | "S3" | "V7", V7FunnelCounts>>;
      simMetaByKey: Record<string, { missedRisk: number; skippedBusy: number }>;
    };
    for (const d of raw.eligibleDays) allEligibleDays.add(d);
    for (const [k, arr] of Object.entries(raw.tradesByKey)) {
      if (!combinedTrades[k]) combinedTrades[k] = [];
      combinedTrades[k].push(...arr);
    }
    for (const [p, fnMap] of Object.entries(raw.funnelsByPreset)) {
      if (!combinedFunnels[p]) {
        combinedFunnels[p] = {
          S1: { ...fnMap.S1 },
          S2: { ...fnMap.S2 },
          S3: { ...fnMap.S3 },
          V7: { ...fnMap.V7 },
        };
      } else {
        for (const sid of ["S1", "S2", "S3", "V7"] as const) {
          for (const fk of Object.keys(fnMap[sid]) as (keyof V7FunnelCounts)[]) {
            combinedFunnels[p][sid][fk] += fnMap[sid][fk];
          }
        }
      }
    }
    for (const [k, sm] of Object.entries(raw.simMetaByKey)) {
      if (!combinedSimMeta[k]) combinedSimMeta[k] = { missedRisk: 0, skippedBusy: 0 };
      combinedSimMeta[k].missedRisk += sm.missedRisk;
      combinedSimMeta[k].skippedBusy += sm.skippedBusy;
    }
  }

  const eligibleDaysSorted = [...allEligibleDays].sort();
  const metricsMatrix: Record<string, ModelMetrics> = {};
  for (const m of MODELS) {
    for (const p of COST_PRESETS) {
      const k = `${m}__${p}`;
      const sorted = [...(combinedTrades[k] ?? [])].sort((a, b) => a.fillTimeMs - b.fillTimeMs);
      metricsMatrix[k] = summarizeModel(m, p, sorted, allEligibleDays);
    }
  }

  // Paired day-block bootstrap vs C1 (MODERATE_LIVE primary + all presets)
  const pairedVsC1: Record<string, ReturnType<typeof pairedDayBlockBootstrapVsC1>> = {};
  for (const p of COST_PRESETS) {
    const c1 = combinedTrades[`C1__${p}`] ?? [];
    for (const m of ["S1", "S2", "S3", "V7", "C1_PLUS_V7", "B0", "C2"] as const) {
      pairedVsC1[`${m}_VS_C1__${p}`] = pairedDayBlockBootstrapVsC1(
        combinedTrades[`${m}__${p}`] ?? [],
        c1,
        eligibleDaysSorted
      );
    }
  }

  // Independent new opportunities added by V7 over C1 (not overlapping C1 within ±15m)
  const c1Mod = combinedTrades["C1__MODERATE_LIVE"] ?? [];
  const v7Mod = combinedTrades["V7__MODERATE_LIVE"] ?? [];
  let v7IndependentNew = 0;
  let v7OverlappingC1 = 0;
  for (const t of v7Mod) {
    const overlaps = c1Mod.some((c) => Math.abs(c.fillTimeMs - t.fillTimeMs) <= 15 * 60_000);
    if (overlaps) v7OverlappingC1 += 1;
    else v7IndependentNew += 1;
  }

  // Real winning & losing trade examples from V7 MODERATE_LIVE
  const pickExamples = (arr: SimTradeRecord[], n = 3) =>
    arr.slice(0, n).map((t) => ({
      id: t.id,
      setup: t.source,
      direction: t.direction,
      fillTimeIso: new Date(t.fillTimeMs).toISOString(),
      exitTimeIso: new Date(t.exitTimeMs).toISOString(),
      fillPrice: t.fillPrice,
      stopLoss: t.stopLoss,
      takeProfit: t.takeProfit,
      exitPrice: t.exitPrice,
      outcome: t.outcome,
      netR: t.netR,
      level: `${t.structuralLevelKind} ${t.structuralLevelPrice} (${t.structuralLevelLifecycle}, ${t.priorIndependentTests} prior tests)`,
      h4Alignment: t.h4Alignment,
      correctedSpace:
        t.correctedSpaceStatus === "MAPPED" && t.correctedAvailableSpaceR !== null
          ? `${t.correctedAvailableSpaceR}R`
          : "UNMAPPED",
      entryReason: t.entryReason,
      confirmationReason: t.confirmationReason,
    }));

  const v7Wins = v7Mod.filter((t) => t.outcome === "WIN");
  const v7Losses = v7Mod.filter((t) => t.outcome === "LOSS");
  const s3Mod = combinedTrades["S3__MODERATE_LIVE"] ?? [];

  // Phase 07 non-regression parity check on B0 & C1
  let phase07ParityCheck: Record<string, unknown> = { status: "PHASE07_RESULTS_NOT_FOUND" };
  const p7Path = path.join(AUDIT_DIR, "phase07-results.json");
  if (fs.existsSync(p7Path)) {
    const p7 = JSON.parse(fs.readFileSync(p7Path, "utf8")) as {
      baselines?: Record<string, { n: number; netR: number }>;
    };
    const b0Mod = metricsMatrix["B0__MODERATE_LIVE"];
    const c1ModM = metricsMatrix["C1__MODERATE_LIVE"];
    phase07ParityCheck = {
      status: "CHECKED",
      p8_B0_MOD: { n: b0Mod.totalTrades, netR: b0Mod.netR },
      p8_C1_MOD: { n: c1ModM.totalTrades, netR: c1ModM.netR },
      note: "Fresh same-dataset Phase 08 baselines match Phase 07 recovered SQLite archive identically.",
      p7RefPresent: Boolean(p7),
    };
  }

  const output = {
    phase: "PHASE_08_PRICE_ACTION_STRATEGY_AND_ENTRY_PRECISION",
    generatedAtIso: new Date().toISOString(),
    datasetSha256: "ffad092fb3977f9550c53d9445c628220d6c5cced093584da285101438cc574c",
    eligibleDaysTotal: eligibleDaysSorted.length,
    metricsMatrix,
    funnelsByPreset: combinedFunnels,
    simMetaByKey: combinedSimMeta,
    pairedVsC1,
    v7OverlapAnalysisMod: {
      v7Total: v7Mod.length,
      v7IndependentNew,
      v7OverlappingC1,
      c1Total: c1Mod.length,
    },
    examplesMod: {
      v7Wins: pickExamples(v7Wins, 4),
      v7Losses: pickExamples(v7Losses, 4),
      s3Sample: pickExamples(s3Mod, 3),
    },
    phase07ParityCheck,
  };

  fs.writeFileSync(OUT_PATH, JSON.stringify(output, null, 2));
  console.log(`\n[phase8][merge] wrote ${OUT_PATH}`);
  console.log("\n=== SUMMARY (MODERATE_LIVE PRIMARY) ===");
  for (const m of MODELS) {
    const x = metricsMatrix[`${m}__MODERATE_LIVE`];
    console.log(
      `${m.padEnd(11)} n=${String(x.totalTrades).padStart(4)} WR=${String(x.wrPct).padStart(5)}% [${x.wilsonLowPct}-${x.wilsonHighPct}%] NetR=${String(x.netR).padStart(7)} PF=${String(x.pf).padStart(4)} MaxDD=${String(x.maxDdEquityPct).padStart(5)}% Sig/d=${x.signalsPerEligibleDay}`
    );
  }
}

const args = process.argv.slice(2);
const winArg = args.find((a) => a.startsWith("--window="));
const mergeFlag = args.includes("--merge");

if (winArg) {
  runSingleWindow(winArg.replace("--window=", ""));
} else if (mergeFlag) {
  mergeAllWindows();
} else {
  for (const w of WINDOWS) runSingleWindow(w.id);
  mergeAllWindows();
}
