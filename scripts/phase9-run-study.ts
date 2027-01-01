import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import {
  simulateManagedExit1m,
  type ManagedExitSimulationResult,
} from "../src/core/managed-exit";
import { annotateSignalsWithMarketContextStream } from "../src/core/market-context";
import { isDossierAdmittedByPolicy } from "../src/core/portfolio-risk";
import { resolveScalpProfile } from "../src/core/production-profiles";
import { analyzeMergedCandlesStartToEnd } from "../src/core/range-analyzer";
import { isXauMarketClosedUtc } from "../src/core/regime-gate";
import { checkForcedFlatExit, computeWilson95 } from "../src/core/sim-helpers";
import {
  resolveCostModelForPreset,
  TF_MS,
  type Candle,
  type CostPreset,
  type TradeDossier,
} from "../src/core/types";

const ARCHIVE_PATH = path.join(process.cwd(), "data", "phase02b-candles.sqlite");
const AUDIT_DIR = path.join(process.cwd(), "data", "audit");
const OUT_JSON = path.join(AUDIT_DIR, "phase09-results.json");
const OUT_TRADES_CSV = path.join(AUDIT_DIR, "phase09-trade-comparison.csv");
const OUT_PRES_CSV = path.join(AUDIT_DIR, "phase09-signal-preservation.csv");

const DAY_MS = 86_400_000;
const WARMUP_DAYS = 24;
const WINDOWS = [
  { id: "2024", startIso: "2024-01-01", endIso: "2024-12-31" },
  { id: "2025_H1", startIso: "2025-01-01", endIso: "2025-06-30" },
  { id: "2026", startIso: "2026-01-01", endIso: "2026-12-29" },
] as const;

const COST_PRESETS: CostPreset[] = ["RAW_ECN", "MODERATE_LIVE", "FINAGE_STRESS"];

interface TradeRec {
  id: string;
  windowId: string;
  costPreset: CostPreset;
  playbookId: string;
  direction: "LONG" | "SHORT";
  session: string;
  signalOpenTimeMs: number;
  confirmCloseTimeMs: number;
  fillTimeMs: number;
  exitTimeMs: number;
  fillPrice: number;
  stopLoss: number;
  takeProfit: number;
  exitPrice: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  exitReason: string;
  netR: number;
  costToRiskRatio: number;
  maeR: number;
  mfeR: number;
  barsHeld: number;
  dayKey: string;
  monthKey: string;
  // Managed-exit fields
  eligible: boolean;
  eligibilityReason: string;
  opposingStatus: "MAPPED" | "UNMAPPED";
  opposingPrice: number | null;
  opposingNetSpaceR: number | null;
  origTargetNetRR: number;
  tp1Hit: boolean;
  leg1NetR: number | null;
  leg2NetR: number | null;
  gappedThroughStop: boolean;
  // Behaviour diagnostics
  reachedThresholds: {
    r025: boolean;
    r050: boolean;
    r075: boolean;
    r100: boolean;
    r125: boolean;
  };
  minutesToFirstFav025R: number | null;
  immediateAdverseR1m: number;
  immediateAdverseR5m: number;
  encounteredOpposingBeforeTp: boolean;
  structuralInvalidationBeforeSl: boolean;
}

interface MatchedPair {
  id: string;
  windowId: string;
  costPreset: CostPreset;
  playbookId: string;
  direction: "LONG" | "SHORT";
  session: string;
  fillTimeIso: string;
  fillPrice: number;
  stopLoss: number;
  takeProfit: number;
  eligible: boolean;
  eligibilityReason: string;
  opposingStatus: "MAPPED" | "UNMAPPED";
  opposingNetSpaceR: number | null;
  origTargetNetRR: number;
  origOutcome: string;
  origExitReason: string;
  origNetR: number;
  newOutcome: string;
  newExitReason: string;
  newNetR: number;
  tp1Hit: boolean;
  deltaNetR: number;
}

interface PreservationEntry {
  id: string;
  windowId: string;
  costPreset: CostPreset;
  fillTimeIso: string;
  direction: string;
  playbookId: string;
  status: "RETAINED" | "LOST" | "GAINED";
  reason: string;
  origOutcome: string | null;
  origNetR: number | null;
  newOutcome: string | null;
  newNetR: number | null;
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
function seededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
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
function computeEligibleDays(bars: Candle[], s: number, e: number): string[] {
  const set = new Set<string>();
  for (const b of bars) {
    if (b.time < s || b.time > e) continue;
    if (!isXauMarketClosedUtc(b.time)) {
      const d = new Date(b.time);
      const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
      if (mins >= 390 && mins < 1050) set.add(utcDayKey(b.time));
    }
  }
  return [...set].sort();
}
function findBarIdxAtOrAfter(bars: readonly Candle[], targetMs: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].time >= targetMs) {
      ans = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

function calcMaxDd(trades: { exitTimeMs: number; netR: number }[], riskPct = 0.25) {
  let cumR = 0, peakR = 0, maxDdR = 0, eq = 1.0, peakEq = 1.0, maxDdEq = 0;
  for (const t of [...trades].sort((a, b) => a.exitTimeMs - b.exitTimeMs)) {
    cumR += t.netR;
    if (cumR > peakR) peakR = cumR;
    if (peakR - cumR > maxDdR) maxDdR = peakR - cumR;
    eq *= 1 + (t.netR * riskPct) / 100;
    if (eq > peakEq) peakEq = eq;
    const dd = peakEq > 0 ? ((peakEq - eq) / peakEq) * 100 : 0;
    if (dd > maxDdEq) maxDdEq = dd;
  }
  return { maxDdR: round(maxDdR, 2), maxDdEquityPct: round(maxDdEq, 2) };
}

function calcMaxConsecLosses(trades: { exitTimeMs: number; outcome: string }[]): number {
  let cur = 0, max = 0;
  for (const t of [...trades].sort((a, b) => a.exitTimeMs - b.exitTimeMs)) {
    if (t.outcome === "LOSS") {
      cur += 1;
      if (cur > max) max = cur;
    } else {
      cur = 0;
    }
  }
  return max;
}

function summarize(
  label: string,
  trades: TradeRec[],
  eligibleDaysSet: Set<string>
) {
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
  const winArr = trades.filter((t) => t.outcome === "WIN");
  const lossArr = trades.filter((t) => t.outcome === "LOSS");
  const avgWinR = winArr.length > 0 ? round(winArr.reduce((s, t) => s + t.netR, 0) / winArr.length, 2) : 0;
  const avgLossR = lossArr.length > 0 ? round(lossArr.reduce((s, t) => s + t.netR, 0) / lossArr.length, 2) : 0;

  const byDay = new Map<string, number>();
  for (const t of trades) byDay.set(t.dayKey, (byDay.get(t.dayKey) ?? 0) + 1);
  let zeroTradeDays = 0, days3Plus = 0, daysOver4 = 0;
  for (const d of eligibleDaysSet) {
    const c = byDay.get(d) ?? 0;
    if (c === 0) zeroTradeDays += 1;
    if (c >= 3) days3Plus += 1;
    if (c > 4) daysOver4 += 1;
  }

  const byWindow: Record<string, unknown> = {};
  for (const w of WINDOWS) {
    const sub = trades.filter((t) => t.windowId === w.id);
    const sw = sub.filter((t) => t.outcome === "WIN").length;
    const sNet = round(sub.reduce((s, t) => s + t.netR, 0), 2);
    const sGp = sub.filter((t) => t.netR > 0).reduce((s, t) => s + t.netR, 0);
    const sGl = Math.abs(sub.filter((t) => t.netR < 0).reduce((s, t) => s + t.netR, 0));
    const sDd = calcMaxDd(sub, 0.25);
    byWindow[w.id] = {
      n: sub.length,
      wins: sw,
      losses: sub.filter((t) => t.outcome === "LOSS").length,
      be: sub.filter((t) => t.outcome === "BREAKEVEN").length,
      wrPct: sub.length > 0 ? round((sw / sub.length) * 100, 1) : 0,
      netR: sNet,
      expR: sub.length > 0 ? round(sNet / sub.length, 3) : 0,
      pf: sGl > 0 ? round(sGp / sGl, 2) : sGp > 0 ? 99 : 0,
      maxDdEquityPct: sDd.maxDdEquityPct,
    };
  }

  const exDec = trades.filter((t) => t.monthKey !== "2026-12");
  const exW = exDec.filter((t) => t.outcome === "WIN").length;
  const exNet = round(exDec.reduce((s, t) => s + t.netR, 0), 2);
  const exGp = exDec.filter((t) => t.netR > 0).reduce((s, t) => s + t.netR, 0);
  const exGl = Math.abs(exDec.filter((t) => t.netR < 0).reduce((s, t) => s + t.netR, 0));

  const byMonth: Record<string, { n: number; wins: number; wrPct: number; netR: number }> = {};
  const mg = new Map<string, TradeRec[]>();
  for (const t of trades) {
    const a = mg.get(t.monthKey) ?? [];
    a.push(t);
    mg.set(t.monthKey, a);
  }
  let posMonths = 0, negMonths = 0;
  for (const [mk, a] of [...mg.entries()].sort()) {
    const mw = a.filter((t) => t.outcome === "WIN").length;
    const mn = round(a.reduce((s, t) => s + t.netR, 0), 2);
    if (mn > 0) posMonths += 1;
    else if (mn < 0) negMonths += 1;
    byMonth[mk] = { n: a.length, wins: mw, wrPct: a.length > 0 ? round((mw / a.length) * 100, 1) : 0, netR: mn };
  }

  return {
    label,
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
    eligibleDays: eligibleDaysSet.size,
    signalsPerEligibleDay: eligibleDaysSet.size > 0 ? round(n / eligibleDaysSet.size, 2) : 0,
    zeroTradeDays,
    days3Plus,
    daysOver4,
    posMonths,
    negMonths,
    exDec2026: {
      n: exDec.length,
      wins: exW,
      wrPct: exDec.length > 0 ? round((exW / exDec.length) * 100, 1) : 0,
      netR: exNet,
      expR: exDec.length > 0 ? round(exNet / exDec.length, 3) : 0,
      pf: exGl > 0 ? round(exGp / exGl, 2) : exGp > 0 ? 99 : 0,
    },
    byWindow,
    byMonth,
  };
}

function pairedBootstrap(
  cand: TradeRec[],
  ref: TradeRec[],
  eligibleDays: string[],
  seed = 4209,
  iters = 2000
) {
  const cMap = new Map<string, number>();
  const rMap = new Map<string, number>();
  for (const t of cand) cMap.set(t.dayKey, (cMap.get(t.dayKey) ?? 0) + t.netR);
  for (const t of ref) rMap.set(t.dayKey, (rMap.get(t.dayKey) ?? 0) + t.netR);
  const diffs = eligibleDays.map((d) => (cMap.get(d) ?? 0) - (rMap.get(d) ?? 0));
  const totalDiff = diffs.reduce((s, x) => s + x, 0);
  const rng = seededRng(seed);
  const samples: number[] = [];
  let nonPos = 0;
  for (let i = 0; i < iters; i += 1) {
    let sum = 0;
    for (let j = 0; j < diffs.length; j += 1) {
      sum += diffs[Math.floor(rng() * diffs.length)];
    }
    samples.push(sum);
    if (sum <= 0) nonPos += 1;
  }
  samples.sort((a, b) => a - b);
  return {
    totalDiffNetR: round(totalDiff, 2),
    meanDiffPerDay: diffs.length > 0 ? round(totalDiff / diffs.length, 4) : 0,
    ci95LowTotalR: round(samples[Math.floor(iters * 0.025)] ?? 0, 2),
    ci95HighTotalR: round(samples[Math.floor(iters * 0.975)] ?? 0, 2),
    pCandLeRef: round(nonPos / iters, 4),
    daysCandBetter: diffs.filter((x) => x > 1e-6).length,
    daysRefBetter: diffs.filter((x) => x < -1e-6).length,
    daysTied: diffs.filter((x) => Math.abs(x) <= 1e-6).length,
  };
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? round((s[mid - 1] + s[mid]) / 2, 2) : round(s[mid], 2);
}

function computeLossDiagnostics(label: string, trades: TradeRec[]) {
  const n = trades.length;
  const losses = trades.filter((t) => t.outcome === "LOSS");
  const ln = losses.length;
  const pct = (c: number, d: number) => (d > 0 ? round((c / d) * 100, 1) : 0);
  const reach = {
    r025: losses.filter((t) => t.reachedThresholds.r025).length,
    r050: losses.filter((t) => t.reachedThresholds.r050).length,
    r075: losses.filter((t) => t.reachedThresholds.r075).length,
    r100: losses.filter((t) => t.reachedThresholds.r100).length,
    r125: losses.filter((t) => t.reachedThresholds.r125).length,
  };
  const mfeL = losses.map((t) => t.mfeR);
  const favTimes = losses.map((t) => t.minutesToFirstFav025R).filter((v): v is number => v !== null);
  return {
    label,
    totalTrades: n,
    wins: trades.filter((t) => t.outcome === "WIN").length,
    losses: ln,
    wrPct: pct(trades.filter((t) => t.outcome === "WIN").length, n),
    netR: round(trades.reduce((s, t) => s + t.netR, 0), 2),
    losersReached: {
      r025: { count: reach.r025, pctOfLosses: pct(reach.r025, ln) },
      r050: { count: reach.r050, pctOfLosses: pct(reach.r050, ln) },
      r075: { count: reach.r075, pctOfLosses: pct(reach.r075, ln) },
      r100: { count: reach.r100, pctOfLosses: pct(reach.r100, ln) },
      r125: { count: reach.r125, pctOfLosses: pct(reach.r125, ln) },
    },
    avgMfeAll: n > 0 ? round(trades.reduce((s, t) => s + t.mfeR, 0) / n, 2) : 0,
    avgMaeAll: n > 0 ? round(trades.reduce((s, t) => s + t.maeR, 0) / n, 2) : 0,
    avgMfeLosersSurrendered: ln > 0 ? round(mfeL.reduce((s, x) => s + x, 0) / ln, 2) : 0,
    medianMfeLosersSurrendered: median(mfeL),
    avgTimeToFav025RLosers: favTimes.length > 0 ? round(favTimes.reduce((s, x) => s + x, 0) / favTimes.length, 1) : 0,
    avgTimeToSlLosers: ln > 0 ? round(losses.reduce((s, t) => s + t.barsHeld, 0) / ln, 1) : 0,
    avgCostToRiskPct: n > 0 ? round((trades.reduce((s, t) => s + t.costToRiskRatio, 0) / n) * 100, 1) : 0,
    avgImmediateAdverse1mAll: n > 0 ? round(trades.reduce((s, t) => s + t.immediateAdverseR1m, 0) / n, 2) : 0,
    avgImmediateAdverse5mAll: n > 0 ? round(trades.reduce((s, t) => s + t.immediateAdverseR5m, 0) / n, 2) : 0,
    avgImmediateAdverse5mLosers: ln > 0 ? round(losses.reduce((s, t) => s + t.immediateAdverseR5m, 0) / ln, 2) : 0,
    encounteredOpposingBeforeTpLosers: losses.filter((t) => t.encounteredOpposingBeforeTp).length,
    structuralInvalidationBeforeSlLosers: losses.filter((t) => t.structuralInvalidationBeforeSl).length,
  };
}

function runSingleWindow(windowId: string): void {
  const win = WINDOWS.find((w) => w.id === windowId);
  if (!win) throw new Error(`Unknown window: ${windowId}`);
  const db = new Database(ARCHIVE_PATH, { readonly: true });
  const ws = Date.parse(`${win.startIso}T00:00:00.000Z`);
  const we = Date.parse(`${win.endIso}T23:59:59.999Z`);
  const bars = loadCandles(db, ws - WARMUP_DAYS * DAY_MS, we);
  db.close();
  console.log(`[phase9][${windowId}] loaded ${bars.length} bars`);

  const eligibleDays = computeEligibleDays(bars, ws, we);
  const b0Prof = resolveScalpProfile("XAUUSD", "V4_5_COMPOUNDER");
  const c1Prof = resolveScalpProfile("XAUUSD", "C1_SELECTIVE_LIQUIDITY");

  const data: Record<string, unknown> = { windowId, eligibleDays };

  for (const preset of COST_PRESETS) {
    const cm = resolveCostModelForPreset("XAUUSD", preset);
    const rtCost = cm.spread + cm.commissionPerUnit + 2 * cm.slippagePerSide;
    const isForcedExit = (ts: number) => checkForcedFlatExit("XAUUSD", ts, c1Prof.overrides);

    // 1. Reproduce exact B0
    const b0Res = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: bars,
      analysisStartMs: ws,
      analysisEndMs: we,
      riskPctOverride: 0.25,
      costModel: cm,
      strategyOverrides: { ...b0Prof.overrides, costPreset: preset },
      autoApprovePolicy: b0Prof.overrides.autoApprovePolicy ?? "AUTO_A_PLUS_PLUS_HIGH_ATR",
    });
    const b0Phys = new Map(b0Res.signalPhysics.map((p) => [p.dossierId, p]));
    const b0Trades: TradeRec[] = [];
    for (const d of b0Res.signals) {
      const p = b0Phys.get(d.id);
      if (p && p.fillTime !== null && p.exitTime !== null && p.fillPrice !== null && p.exitPrice !== null && p.netR !== null &&
          (p.simStatus === "WIN" || p.simStatus === "LOSS" || p.simStatus === "BREAKEVEN")) {
        b0Trades.push({
          id: d.id, windowId, costPreset: preset, playbookId: d.playbookId ?? "B0",
          direction: d.direction, session: d.session,
          signalOpenTimeMs: d.triggerCandleTime,
          confirmCloseTimeMs: d.triggerCandleTime + TF_MS[d.triggerTimeframe],
          fillTimeMs: p.fillTime, exitTimeMs: p.exitTime, fillPrice: round(p.fillPrice),
          stopLoss: d.stopLoss, takeProfit: d.takeProfit, exitPrice: round(p.exitPrice),
          outcome: p.simStatus, exitReason: p.exitReason ?? p.simStatus,
          netR: round(p.netR, 4), costToRiskRatio: round(rtCost / Math.max(Math.abs(p.fillPrice - d.stopLoss) + rtCost, 1e-6), 4),
          maeR: round(p.maeR), mfeR: round(p.mfeR), barsHeld: p.barsHeld,
          dayKey: utcDayKey(p.fillTime), monthKey: utcMonthKey(p.fillTime),
          eligible: false, eligibilityReason: "B0", opposingStatus: "UNMAPPED", opposingPrice: null,
          opposingNetSpaceR: null, origTargetNetRR: d.netRR, tp1Hit: false, leg1NetR: null, leg2NetR: null,
          gappedThroughStop: Boolean(p.gappedThroughStop),
          reachedThresholds: { r025: false, r050: false, r075: false, r100: false, r125: false },
          minutesToFirstFav025R: null, immediateAdverseR1m: 0, immediateAdverseR5m: 0,
          encounteredOpposingBeforeTp: false, structuralInvalidationBeforeSl: false,
        });
      }
    }

    // 2. Reproduce exact C1 + attach strictly causal MarketContext assessments at decision time
    const c1Res = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: bars,
      analysisStartMs: ws,
      analysisEndMs: we,
      riskPctOverride: 0.25,
      costModel: cm,
      strategyOverrides: { ...c1Prof.overrides, costPreset: preset },
      autoApprovePolicy: c1Prof.overrides.autoApprovePolicy ?? "AUTO_A_PLUS_PLUS_HIGH_ATR",
    });
    const ctxRun = annotateSignalsWithMarketContextStream({
      instrument: "XAUUSD",
      candles1m: bars,
      dossiers: c1Res.signals,
    });
    const c1Phys = new Map(c1Res.signalPhysics.map((p) => [p.dossierId, p]));

    const c1OrigTrades: TradeRec[] = [];
    const matchedManagedTrades: TradeRec[] = [];
    const matchedPairs: MatchedPair[] = [];

    for (const d of c1Res.signals) {
      const p = c1Phys.get(d.id);
      if (!p || p.fillTime === null || p.exitTime === null || p.fillPrice === null || p.exitPrice === null || p.netR === null) continue;
      if (p.simStatus !== "WIN" && p.simStatus !== "LOSS" && p.simStatus !== "BREAKEVEN") continue;

      const mc = ctxRun.assessmentsById.get(d.id);
      const oppStatus: "MAPPED" | "UNMAPPED" = mc?.correctedSpaceStatus ?? "UNMAPPED";
      const oppPrice = oppStatus === "MAPPED" ? mc?.correctedNearestTarget?.price ?? null : null;
      const fillIdx = findBarIdxAtOrAfter(bars, p.fillTime);
      if (fillIdx < 0) continue;

      // Chronological 1m replay for baseline diagnostics
      const diagSim = simulateManagedExit1m({
        direction: d.direction,
        fillPrice: p.fillPrice,
        initialStopLoss: d.stopLoss,
        originalTakeProfit: d.takeProfit,
        fillBarIdx: fillIdx,
        bars1m: bars,
        costModel: cm,
        correctedOpposingTargetPrice: oppPrice,
        correctedOpposingSpaceStatus: oppStatus,
        isForcedExit,
        roundTripCostOverride: rtCost,
        forceBaseline: true,
      });

      // Chronological 1m replay for C1_MANAGED_EXIT (A. Matched-Entry comparison)
      const mgdSim = simulateManagedExit1m({
        direction: d.direction,
        fillPrice: p.fillPrice,
        initialStopLoss: d.stopLoss,
        originalTakeProfit: d.takeProfit,
        fillBarIdx: fillIdx,
        bars1m: bars,
        costModel: cm,
        correctedOpposingTargetPrice: oppPrice,
        correctedOpposingSpaceStatus: oppStatus,
        isForcedExit,
        roundTripCostOverride: rtCost,
      });

      const stopDist = Math.abs(p.fillPrice - d.stopLoss);
      const costToRiskRatio = round(rtCost / Math.max(stopDist + rtCost, 1e-6), 4);
      const structInv = diagSim.outcome === "LOSS" && diagSim.maeR >= 0.75 && diagSim.barsHeld >= 5;

      const baseRec: TradeRec = {
        id: d.id, windowId, costPreset: preset, playbookId: d.playbookId ?? "C1",
        direction: d.direction, session: d.session,
        signalOpenTimeMs: d.triggerCandleTime,
        confirmCloseTimeMs: d.triggerCandleTime + TF_MS[d.triggerTimeframe],
        fillTimeMs: p.fillTime, exitTimeMs: p.exitTime, fillPrice: round(p.fillPrice),
        stopLoss: d.stopLoss, takeProfit: d.takeProfit, exitPrice: round(p.exitPrice),
        outcome: p.simStatus, exitReason: p.exitReason ?? p.simStatus,
        netR: round(p.netR, 4), costToRiskRatio,
        maeR: round(p.maeR), mfeR: round(p.mfeR), barsHeld: p.barsHeld,
        dayKey: utcDayKey(p.fillTime), monthKey: utcMonthKey(p.fillTime),
        eligible: mgdSim.eligible, eligibilityReason: mgdSim.eligibilityReason,
        opposingStatus: oppStatus, opposingPrice: oppPrice,
        opposingNetSpaceR: mgdSim.opposingNetSpaceR, origTargetNetRR: mgdSim.origTargetNetRR,
        tp1Hit: false, leg1NetR: null, leg2NetR: null,
        gappedThroughStop: Boolean(p.gappedThroughStop),
        reachedThresholds: diagSim.reachedThresholds,
        minutesToFirstFav025R: diagSim.minutesToFirstFav025R,
        immediateAdverseR1m: diagSim.immediateAdverseR1m,
        immediateAdverseR5m: diagSim.immediateAdverseR5m,
        encounteredOpposingBeforeTp: diagSim.encounteredOpposingBeforeTp,
        structuralInvalidationBeforeSl: structInv,
      };
      c1OrigTrades.push(baseRec);

      // For ineligible trades, preserve exact original C1 realized trade identically
      const useMgd = mgdSim.eligible && mgdSim.outcome !== "OPEN_AT_END";
      const mgdRec: TradeRec = useMgd
        ? {
            ...baseRec,
            exitTimeMs: mgdSim.exitTimeMs,
            exitPrice: round(mgdSim.exitPrice),
            outcome: mgdSim.outcome as "WIN" | "LOSS" | "BREAKEVEN",
            exitReason: mgdSim.exitReason,
            netR: mgdSim.netR,
            maeR: mgdSim.maeR,
            mfeR: mgdSim.mfeR,
            barsHeld: mgdSim.barsHeld,
            tp1Hit: mgdSim.tp1Hit,
            leg1NetR: mgdSim.leg1NetR,
            leg2NetR: mgdSim.leg2NetR,
            gappedThroughStop: mgdSim.gappedThroughStop,
          }
        : { ...baseRec };
      matchedManagedTrades.push(mgdRec);

      matchedPairs.push({
        id: d.id, windowId, costPreset: preset, playbookId: d.playbookId ?? "C1",
        direction: d.direction, session: d.session,
        fillTimeIso: new Date(p.fillTime).toISOString(),
        fillPrice: round(p.fillPrice), stopLoss: d.stopLoss, takeProfit: d.takeProfit,
        eligible: mgdSim.eligible, eligibilityReason: mgdSim.eligibilityReason,
        opposingStatus: oppStatus, opposingNetSpaceR: mgdSim.opposingNetSpaceR,
        origTargetNetRR: mgdSim.origTargetNetRR,
        origOutcome: baseRec.outcome, origExitReason: baseRec.exitReason, origNetR: baseRec.netR,
        newOutcome: mgdRec.outcome, newExitReason: mgdRec.exitReason, newNetR: mgdRec.netR,
        tp1Hit: mgdRec.tp1Hit,
        deltaNetR: round(mgdRec.netR - baseRec.netR, 4),
      });
    }

    // 3. B. Full Chronological Portfolio Replay over ALL approved C1 signals
    //    Recalculates occupancy, daily cap (4), daily loss (-1.5R), consec loss (3), cooldowns (20m/10m)
    //    directly from actual realized managed-exit outcomes!
    const policy = c1Prof.overrides.autoApprovePolicy ?? "AUTO_A_PLUS_PLUS_HIGH_ATR";
    const approvedDossiers = c1Res.signals
      .filter((d: TradeDossier) => isDossierAdmittedByPolicy(d, policy) && d.deskStatus !== "OVERLAP_INFO")
      .sort((a, b) => a.triggerCandleTime - b.triggerCandleTime);

    const origById = new Map(c1OrigTrades.map((t) => [t.id, t]));
    const portTrades: TradeRec[] = [];
    const presList: PreservationEntry[] = [];
    let portBusyUntilMs = -1;
    let curDay = "";
    let tToday = 0;
    let dPnl = 0;
    let consecL = 0;
    let lastExitMs = -1;
    let lastOut: "WIN" | "LOSS" | "BREAKEVEN" | null = null;
    let riskBlocked = 0;
    let busySkipped = 0;
    let unfilled = 0;

    for (const d of approvedDossiers) {
      const confirmCloseMs = d.triggerCandleTime + TF_MS[d.triggerTimeframe];
      const fillIdx = findBarIdxAtOrAfter(bars, confirmCloseMs);
      const origMatch = origById.get(d.id) ?? null;

      if (fillIdx < 0 || bars[fillIdx].time - confirmCloseMs > 15 * 60_000) {
        unfilled += 1;
        if (origMatch) {
          presList.push({
            id: d.id, windowId, costPreset: preset, fillTimeIso: new Date(origMatch.fillTimeMs).toISOString(),
            direction: d.direction, playbookId: d.playbookId ?? "C1", status: "LOST",
            reason: "UNFILLED_STALE_GAP", origOutcome: origMatch.outcome, origNetR: origMatch.netR,
            newOutcome: null, newNetR: null,
          });
        }
        continue;
      }

      const fillBar = bars[fillIdx];
      const dayKey = utcDayKey(fillBar.time);
      if (dayKey !== curDay) {
        curDay = dayKey; tToday = 0; dPnl = 0; consecL = 0;
      }

      if (confirmCloseMs < portBusyUntilMs || fillBar.time < portBusyUntilMs) {
        busySkipped += 1;
        if (origMatch) {
          presList.push({
            id: d.id, windowId, costPreset: preset, fillTimeIso: new Date(origMatch.fillTimeMs).toISOString(),
            direction: d.direction, playbookId: d.playbookId ?? "C1", status: "LOST",
            reason: "SKIPPED_BUSY_EXTENDED_HOLD", origOutcome: origMatch.outcome, origNetR: origMatch.netR,
            newOutcome: null, newNetR: null,
          });
        }
        continue;
      }

      let blockReason: string | null = null;
      if (tToday >= 4) blockReason = "MAX_DAILY_TRADES_4";
      else if (dPnl <= -1.5) blockReason = "DAILY_MAX_LOSS_LOCK";
      else if (consecL >= 3) blockReason = "CONSEC_LOSS_TILT_LOCK";
      else if (lastExitMs > 0 && lastOut !== null) {
        const cd = lastOut === "LOSS" ? 20 : 10;
        if (fillBar.time - lastExitMs < cd * 60_000) {
          blockReason = lastOut === "LOSS" ? "POST_LOSS_COOLDOWN_20M" : "POST_WIN_COOLDOWN_10M";
        }
      }
      if (blockReason) {
        riskBlocked += 1;
        if (origMatch) {
          presList.push({
            id: d.id, windowId, costPreset: preset, fillTimeIso: new Date(origMatch.fillTimeMs).toISOString(),
            direction: d.direction, playbookId: d.playbookId ?? "C1", status: "LOST",
            reason: blockReason, origOutcome: origMatch.outcome, origNetR: origMatch.netR,
            newOutcome: null, newNetR: null,
          });
        }
        continue;
      }

      const mc = ctxRun.assessmentsById.get(d.id);
      const oppStatus: "MAPPED" | "UNMAPPED" = mc?.correctedSpaceStatus ?? "UNMAPPED";
      const oppPrice = oppStatus === "MAPPED" ? mc?.correctedNearestTarget?.price ?? null : null;

      // Exact C1 fill price for original entries, else next-bar open for newly unblocked entries
      const simFillPrice = origMatch ? origMatch.fillPrice : fillBar.open;
      const sim: ManagedExitSimulationResult = simulateManagedExit1m({
        direction: d.direction,
        fillPrice: simFillPrice,
        initialStopLoss: d.stopLoss,
        originalTakeProfit: d.takeProfit,
        fillBarIdx: origMatch ? findBarIdxAtOrAfter(bars, origMatch.fillTimeMs) : fillIdx,
        bars1m: bars,
        costModel: cm,
        correctedOpposingTargetPrice: oppPrice,
        correctedOpposingSpaceStatus: oppStatus,
        isForcedExit,
        roundTripCostOverride: rtCost,
      });
      if (sim.outcome === "OPEN_AT_END") continue;

      const rec: TradeRec = {
        id: d.id, windowId, costPreset: preset, playbookId: d.playbookId ?? "C1",
        direction: d.direction, session: d.session,
        signalOpenTimeMs: d.triggerCandleTime, confirmCloseTimeMs: confirmCloseMs,
        fillTimeMs: origMatch ? origMatch.fillTimeMs : fillBar.time,
        exitTimeMs: sim.exitTimeMs, fillPrice: round(simFillPrice),
        stopLoss: d.stopLoss, takeProfit: d.takeProfit, exitPrice: round(sim.exitPrice),
        outcome: sim.outcome, exitReason: sim.exitReason, netR: sim.netR,
        costToRiskRatio: round(rtCost / Math.max(Math.abs(simFillPrice - d.stopLoss) + rtCost, 1e-6), 4),
        maeR: sim.maeR, mfeR: sim.mfeR, barsHeld: sim.barsHeld,
        dayKey: utcDayKey(origMatch ? origMatch.fillTimeMs : fillBar.time),
        monthKey: utcMonthKey(origMatch ? origMatch.fillTimeMs : fillBar.time),
        eligible: sim.eligible, eligibilityReason: sim.eligibilityReason,
        opposingStatus: oppStatus, opposingPrice: oppPrice,
        opposingNetSpaceR: sim.opposingNetSpaceR, origTargetNetRR: sim.origTargetNetRR,
        tp1Hit: sim.tp1Hit, leg1NetR: sim.leg1NetR, leg2NetR: sim.leg2NetR,
        gappedThroughStop: sim.gappedThroughStop,
        reachedThresholds: sim.reachedThresholds,
        minutesToFirstFav025R: sim.minutesToFirstFav025R,
        immediateAdverseR1m: sim.immediateAdverseR1m,
        immediateAdverseR5m: sim.immediateAdverseR5m,
        encounteredOpposingBeforeTp: sim.encounteredOpposingBeforeTp,
        structuralInvalidationBeforeSl: false,
      };
      portTrades.push(rec);
      portBusyUntilMs = sim.exitTimeMs;
      tToday += 1;
      dPnl += sim.netR;
      lastExitMs = sim.exitTimeMs;
      lastOut = sim.outcome;
      if (sim.outcome === "LOSS") consecL += 1;
      else if (sim.outcome === "WIN") consecL = 0;

      if (origMatch) {
        presList.push({
          id: d.id, windowId, costPreset: preset, fillTimeIso: new Date(origMatch.fillTimeMs).toISOString(),
          direction: d.direction, playbookId: d.playbookId ?? "C1", status: "RETAINED",
          reason: sim.eligible ? "MANAGED_EXIT_EXECUTED" : "UNCHANGED_C1_EXECUTED",
          origOutcome: origMatch.outcome, origNetR: origMatch.netR,
          newOutcome: sim.outcome, newNetR: sim.netR,
        });
      } else {
        presList.push({
          id: d.id, windowId, costPreset: preset, fillTimeIso: new Date(rec.fillTimeMs).toISOString(),
          direction: d.direction, playbookId: d.playbookId ?? "C1", status: "GAINED",
          reason: "UNBLOCKED_BY_CHANGED_EXIT_PATH", origOutcome: null, origNetR: null,
          newOutcome: sim.outcome, newNetR: sim.netR,
        });
      }
    }

    data[preset] = {
      b0Trades,
      c1OrigTrades,
      matchedManagedTrades,
      matchedPairs,
      portTrades,
      presList,
      pipeline: {
        detectedCandidates: c1Res.analysisStats.pipelineCounts?.detectedCandidates ?? c1Res.candidates.length,
        emittedSignals: c1Res.signals.length,
        approvedSignals: approvedDossiers.length,
        portExecuted: portTrades.length,
        portRiskBlocked: riskBlocked,
        portBusySkipped: busySkipped,
        portUnfilled: unfilled,
        origC1Executed: c1OrigTrades.length,
      },
    };
    console.log(
      `[phase9][${windowId}][${preset}] B0=${b0Trades.length} C1=${c1OrigTrades.length} Elig=${matchedManagedTrades.filter((t)=>t.eligible).length} MatchedNetR=${round(matchedManagedTrades.reduce((s,t)=>s+t.netR,0))} PortN=${portTrades.length} PortNetR=${round(portTrades.reduce((s,t)=>s+t.netR,0))}`
    );
  }

  fs.mkdirSync(AUDIT_DIR, { recursive: true });
  const cachePath = path.join(AUDIT_DIR, `phase09-win-${windowId}.json`);
  fs.writeFileSync(cachePath, JSON.stringify(data));
  console.log(`[phase9][${windowId}] wrote ${cachePath}`);
}

function mergeAll(): void {
  const allEligDays = new Set<string>();
  const combined: Record<string, {
    b0Trades: TradeRec[];
    c1OrigTrades: TradeRec[];
    matchedManagedTrades: TradeRec[];
    matchedPairs: MatchedPair[];
    portTrades: TradeRec[];
    presList: PreservationEntry[];
    pipeline: Record<string, number>;
  }> = {};

  for (const p of COST_PRESETS) {
    combined[p] = {
      b0Trades: [], c1OrigTrades: [], matchedManagedTrades: [], matchedPairs: [],
      portTrades: [], presList: [],
      pipeline: {
        detectedCandidates: 0, emittedSignals: 0, approvedSignals: 0,
        portExecuted: 0, portRiskBlocked: 0, portBusySkipped: 0, portUnfilled: 0, origC1Executed: 0,
      },
    };
  }

  for (const w of WINDOWS) {
    const cachePath = path.join(AUDIT_DIR, `phase09-win-${w.id}.json`);
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8")) as Record<string, unknown>;
    for (const d of raw.eligibleDays as string[]) allEligDays.add(d);
    for (const p of COST_PRESETS) {
      const part = raw[p] as typeof combined[string];
      combined[p].b0Trades.push(...part.b0Trades);
      combined[p].c1OrigTrades.push(...part.c1OrigTrades);
      combined[p].matchedManagedTrades.push(...part.matchedManagedTrades);
      combined[p].matchedPairs.push(...part.matchedPairs);
      combined[p].portTrades.push(...part.portTrades);
      combined[p].presList.push(...part.presList);
      for (const [k, v] of Object.entries(part.pipeline)) {
        combined[p].pipeline[k] = (combined[p].pipeline[k] ?? 0) + v;
      }
    }
  }

  const eligDaysSorted = [...allEligDays].sort();
  const summaries: Record<string, unknown> = {};
  const bootstraps: Record<string, unknown> = {};
  const conversionMatrices: Record<string, unknown> = {};

  for (const p of COST_PRESETS) {
    const d = combined[p];
    summaries[`B0__${p}`] = summarize(`B0_${p}`, d.b0Trades, allEligDays);
    summaries[`C1__${p}`] = summarize(`C1_${p}`, d.c1OrigTrades, allEligDays);
    summaries[`C1_MANAGED_MATCHED__${p}`] = summarize(`C1_MANAGED_MATCHED_${p}`, d.matchedManagedTrades, allEligDays);
    summaries[`C1_MANAGED_PORTFOLIO__${p}`] = summarize(`C1_MANAGED_PORTFOLIO_${p}`, d.portTrades, allEligDays);

    bootstraps[`MATCHED_VS_C1__${p}`] = pairedBootstrap(d.matchedManagedTrades, d.c1OrigTrades, eligDaysSorted);
    bootstraps[`PORTFOLIO_VS_C1__${p}`] = pairedBootstrap(d.portTrades, d.c1OrigTrades, eligDaysSorted);

    const eligPairs = d.matchedPairs.filter((x) => x.eligible);
    const reasonCounts: Record<string, number> = {};
    for (const x of d.matchedPairs) {
      reasonCounts[x.eligibilityReason] = (reasonCounts[x.eligibilityReason] ?? 0) + 1;
    }
    const exitReasonCounts: Record<string, number> = {};
    for (const t of d.matchedManagedTrades) {
      exitReasonCounts[t.exitReason] = (exitReasonCounts[t.exitReason] ?? 0) + 1;
    }
    conversionMatrices[p] = {
      eligibleCount: eligPairs.length,
      ineligibleCount: d.matchedPairs.length - eligPairs.length,
      eligibilityReasons: reasonCounts,
      managedExitReasons: exitReasonCounts,
      winToLoss: eligPairs.filter((x) => x.origOutcome === "WIN" && x.newOutcome === "LOSS").length,
      lossToWin: eligPairs.filter((x) => x.origOutcome === "LOSS" && x.newOutcome === "WIN").length,
      winToBe: eligPairs.filter((x) => x.origOutcome === "WIN" && x.newOutcome === "BREAKEVEN").length,
      lossToBe: eligPairs.filter((x) => x.origOutcome === "LOSS" && x.newOutcome === "BREAKEVEN").length,
      winToWinImproved: eligPairs.filter((x) => x.origOutcome === "WIN" && x.newOutcome === "WIN" && x.deltaNetR > 0.001).length,
      winToWinReduced: eligPairs.filter((x) => x.origOutcome === "WIN" && x.newOutcome === "WIN" && x.deltaNetR < -0.001).length,
      tp1HitThenBe: eligPairs.filter((x) => x.newExitReason === "TP1_BE").length,
      tp1HitThenTp2: eligPairs.filter((x) => x.newExitReason === "TP1_TP2").length,
      tp1HitThenGapSl: eligPairs.filter((x) => x.newExitReason === "TP1_GAP_SL").length,
      sumDeltaEligibleNetR: round(eligPairs.reduce((s, x) => s + x.deltaNetR, 0), 2),
      pipeline: d.pipeline,
      signalPreservationSummary: {
        retained: d.presList.filter((x) => x.status === "RETAINED").length,
        lost: d.presList.filter((x) => x.status === "LOST").length,
        gained: d.presList.filter((x) => x.status === "GAINED").length,
      },
    };
  }

  // Trade behaviour diagnostics strictly on C1 MODERATE_LIVE
  const c1Mod = combined.MODERATE_LIVE.c1OrigTrades;
  const diagnostics = {
    overall: computeLossDiagnostics("ALL_C1_MOD", c1Mod),
    byPlaybook: {
      TREND_VALUE_PULLBACK: computeLossDiagnostics("TREND_VALUE_PULLBACK", c1Mod.filter((t) => t.playbookId === "TREND_VALUE_PULLBACK")),
      RANGE_SWEEP_REVERSION: computeLossDiagnostics("RANGE_SWEEP_REVERSION", c1Mod.filter((t) => t.playbookId === "RANGE_SWEEP_REVERSION")),
    },
    byDirection: {
      LONG: computeLossDiagnostics("BUY", c1Mod.filter((t) => t.direction === "LONG")),
      SHORT: computeLossDiagnostics("SELL", c1Mod.filter((t) => t.direction === "SHORT")),
    },
    bySession: Object.fromEntries(
      [...new Set(c1Mod.map((t) => t.session))].sort().map((sess) => [
        sess,
        computeLossDiagnostics(sess, c1Mod.filter((t) => t.session === sess)),
      ])
    ),
    byWindow: Object.fromEntries(
      WINDOWS.map((w) => [
        w.id,
        computeLossDiagnostics(w.id, c1Mod.filter((t) => t.windowId === w.id)),
      ])
    ),
  };

  // Write trade-level CSV (MODERATE_LIVE primary matched comparison)
  const tHeaders = [
    "id", "windowId", "playbookId", "direction", "session", "fillTimeIso",
    "fillPrice", "stopLoss", "takeProfit", "eligible", "eligibilityReason",
    "opposingStatus", "opposingNetSpaceR", "origTargetNetRR",
    "origOutcome", "origExitReason", "origNetR",
    "newOutcome", "newExitReason", "newNetR", "tp1Hit", "deltaNetR",
  ];
  const tRows = [
    tHeaders.join(","),
    ...combined.MODERATE_LIVE.matchedPairs.map((x) =>
      tHeaders.map((h) => JSON.stringify((x as unknown as Record<string, unknown>)[h] ?? "")).join(",")
    ),
  ];
  fs.writeFileSync(OUT_TRADES_CSV, tRows.join("\n"));

  // Write signal preservation CSV (MODERATE_LIVE primary portfolio replay)
  const pHeaders = [
    "id", "windowId", "fillTimeIso", "direction", "playbookId",
    "status", "reason", "origOutcome", "origNetR", "newOutcome", "newNetR",
  ];
  const pRows = [
    pHeaders.join(","),
    ...combined.MODERATE_LIVE.presList.map((x) =>
      pHeaders.map((h) => JSON.stringify((x as unknown as Record<string, unknown>)[h] ?? "")).join(",")
    ),
  ];
  fs.writeFileSync(OUT_PRES_CSV, pRows.join("\n"));

  const output = {
    phase: "PHASE_09_RISK_AND_TRADE_MANAGEMENT",
    generatedAtIso: new Date().toISOString(),
    datasetSha256: "ffad092fb3977f9550c53d9445c628220d6c5cced093584da285101438cc574c",
    eligibleDaysTotal: eligDaysSorted.length,
    summaries,
    bootstraps,
    conversionMatrices,
    diagnosticsMod: diagnostics,
    csvPaths: {
      tradeComparison: OUT_TRADES_CSV,
      signalPreservation: OUT_PRES_CSV,
    },
  };
  fs.writeFileSync(OUT_JSON, JSON.stringify(output, null, 2));

  console.log(`\n[phase9][merge] wrote ${OUT_JSON}`);
  console.log(`=== PHASE 09 SUMMARY (MODERATE_LIVE PRIMARY) ===`);
  for (const k of ["B0__MODERATE_LIVE", "C1__MODERATE_LIVE", "C1_MANAGED_MATCHED__MODERATE_LIVE", "C1_MANAGED_PORTFOLIO__MODERATE_LIVE"]) {
    const s = summaries[k] as ReturnType<typeof summarize>;
    console.log(
      `${k.padEnd(36)} n=${String(s.totalTrades).padStart(4)} W=${s.wins} L=${s.losses} BE=${s.be} WR=${s.wrPct}% [${s.wilsonLowPct}-${s.wilsonHighPct}%] NetR=${s.netR} PF=${s.pf} DD=${s.maxDdEquityPct}%`
    );
  }
  console.log("Matched conversion MOD:", JSON.stringify(conversionMatrices.MODERATE_LIVE));
  console.log("Bootstrap Matched MOD:", JSON.stringify(bootstraps["MATCHED_VS_C1__MODERATE_LIVE"]));
  console.log("Bootstrap Portfolio MOD:", JSON.stringify(bootstraps["PORTFOLIO_VS_C1__MODERATE_LIVE"]));
  console.log("Losers reached MOD:", JSON.stringify(diagnostics.overall.losersReached));
}

const args = process.argv.slice(2);
const winArg = args.find((a) => a.startsWith("--window="));
const mergeFlag = args.includes("--merge");
if (winArg) runSingleWindow(winArg.replace("--window=", ""));
else if (mergeFlag) mergeAll();
else {
  for (const w of WINDOWS) runSingleWindow(w.id);
  mergeAll();
}
