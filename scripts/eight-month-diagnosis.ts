/**
 * FINAGE DESK — Deep 8-Month Trader Intelligence & Accuracy Diagnosis
 * Primary strategy: ACTUAL browser default V4_5_COMPOUNDER (B0) — zero trading costs.
 * Read-only on src/, profiles, UI, prior reports, and post-2026-12-30 forward reserve.
 * Outputs: data/audit/eight-month-diagnosis/* + FINAGE_8_MONTH_EVIDENCE.zip
 */

import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getCandleGeometry, getLatestAtr, getLatestEma } from "../src/core/indicators";
import {
  annotateSignalsWithMarketContextStream,
  findCausalConfirmedPivots,
} from "../src/core/market-context";
import { isDossierAdmittedByPolicy } from "../src/core/portfolio-risk";
import { resolveScalpProfile } from "../src/core/production-profiles";
import { analyzeMergedCandlesStartToEnd } from "../src/core/range-analyzer";
import { isXauMarketClosedUtc } from "../src/core/regime-gate";
import { MtfRingAggregator } from "../src/core/ring-buffer";
import { checkForcedFlatExit, computeWilson95 } from "../src/core/sim-helpers";
import { estimateRoundTripCost } from "../src/core/sweep-trigger";
import {
  TF_MS,
  type Candle,
  type CostModel,
  type Direction,
  type StrategyExperimentConfig,
  type TradeDossier,
} from "../src/core/types";

const ARCHIVE_PATH = path.resolve("data/phase02b-candles.sqlite");
const OUT_DIR = path.resolve("data/audit/eight-month-diagnosis");
const DAY_MS = 86_400_000;
const M5_MS = 300_000;
const WARMUP_DAYS = 24;
const FORWARD_CUTOFF_MS = Date.parse("2026-12-30T00:00:00.000Z");

const WINDOWS = [
  { id: "2024", startIso: "2024-01-01", endIso: "2024-12-31" },
  { id: "2025_H1", startIso: "2025-01-01", endIso: "2025-06-30" },
  { id: "2026", startIso: "2026-01-01", endIso: "2026-12-29" },
] as const;

const SELECTED_MONTHS: Array<{
  month: string;
  label: string;
  startIso: string;
  endIso: string;
  warmupIso: string;
  prevWrPct: number;
  prevWins: number;
  prevTrades: number;
  purpose: string;
}> = [
  { month: "2025-01", label: "MONTH_01_JAN_2025", startIso: "2025-01-01", endIso: "2025-01-31", warmupIso: "2024-12-08", prevWrPct: 36.11, prevWins: 13, prevTrades: 36, purpose: "Low-accuracy market investigation" },
  { month: "2025-02", label: "MONTH_02_FEB_2025", startIso: "2025-02-01", endIso: "2025-02-28", warmupIso: "2025-01-08", prevWrPct: 25.81, prevWins: 8, prevTrades: 31, purpose: "Worst observed performance investigation" },
  { month: "2026-01", label: "MONTH_03_JAN_2026", startIso: "2026-01-01", endIso: "2026-01-31", warmupIso: "2025-12-08", prevWrPct: 51.28, prevWins: 20, prevTrades: 39, purpose: "Compare against January 2025" },
  { month: "2026-02", label: "MONTH_04_FEB_2026", startIso: "2026-02-01", endIso: "2026-02-28", warmupIso: "2026-01-08", prevWrPct: 47.83, prevWins: 22, prevTrades: 46, purpose: "Compare against February 2025" },
  { month: "2026-03", label: "MONTH_05_MAR_2026", startIso: "2026-03-01", endIso: "2026-03-31", warmupIso: "2026-02-05", prevWrPct: 45.71, prevWins: 16, prevTrades: 35, purpose: "Pre-April market conditions" },
  { month: "2026-04", label: "MONTH_06_APR_2026", startIso: "2026-04-01", endIso: "2026-04-30", warmupIso: "2026-03-08", prevWrPct: 36.11, prevWins: 13, prevTrades: 36, purpose: "Repeated low-accuracy conditions" },
  { month: "2026-08", label: "MONTH_07_AUG_2026", startIso: "2026-08-01", endIso: "2026-08-31", warmupIso: "2026-07-08", prevWrPct: 52.00, prevWins: 26, prevTrades: 50, purpose: "Larger moderate-accuracy sample" },
  { month: "2026-12", label: "MONTH_08_DEC_2026", startIso: "2026-12-01", endIso: "2026-12-29", warmupIso: "2026-11-07", prevWrPct: 66.67, prevWins: 28, prevTrades: 42, purpose: "High-accuracy market investigation" },
];
const SELECTED_SET = new Set(SELECTED_MONTHS.map((m) => m.month));

const ZERO_COST: CostModel = {
  spread: 0,
  commissionPerUnit: 0,
  slippagePerSide: 0,
  feePctPerSide: 0,
  makerFeePctPerSide: 0,
  slippagePctPerSide: 0,
  tickSize: 0.01,
  minStep: 0.01,
};

function assertZeroCost(label: string): void {
  const est = estimateRoundTripCost("XAUUSD", 2500, ZERO_COST, 0, "MARKET");
  if (
    est.spread !== 0 ||
    est.roundTripCost !== 0 ||
    est.perSideSlippage !== 0 ||
    est.entryEmbeddedCost !== 0 ||
    est.remainingExitCost !== 0
  ) {
    throw new Error(`ZERO_COST_VIOLATION[${label}]: ${JSON.stringify(est)}`);
  }
}

function makeZeroOverrides(base: StrategyExperimentConfig): StrategyExperimentConfig {
  const copy: StrategyExperimentConfig = { ...base };
  delete copy.costPreset;
  delete copy.signalGateReferenceCostPreset;
  return copy;
}

const round = (v: number, dp = 4) => {
  const f = 10 ** dp;
  return Math.round(v * f) / f;
};
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const utcMonth = (ms: number) => new Date(ms).toISOString().slice(0, 7);

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return s.includes(",") || s.includes('"') || s.includes("\n")
    ? `"${s.replace(/"/g, '""')}"`
    : s;
}

function writeCsv(filePath: string, rows: Array<Record<string, unknown>>, headers?: string[]): void {
  const cols = headers ?? (rows.length > 0 ? Object.keys(rows[0]) : []);
  const out = [
    cols.join(","),
    ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(",")),
  ].join("\n");
  fs.writeFileSync(filePath, out);
}

function findBarIdxAtOrAfter(bars: readonly Candle[], targetMs: number): number {
  let lo = 0, hi = bars.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].time >= targetMs) { ans = mid; hi = mid - 1; } else { lo = mid + 1; }
  }
  return ans;
}

interface CausalClosedBar {
  candle: Candle;
  actualCloseTime: number;
  availableAt: number;
}

function findLastClosedBarIdxCausal(
  bars: readonly CausalClosedBar[],
  decisionTimeMs: number
): number {
  let lo = 0, hi = bars.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const b = bars[mid];
    if (b.actualCloseTime <= decisionTimeMs && b.availableAt <= decisionTimeMs) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function loadCandles(db: Database.Database, startMs: number, endMs: number): Candle[] {
  const rows = db
    .prepare(
      `SELECT time, open, high, low, close, volume FROM candles_cache
       WHERE instrument='XAUUSD' AND time >= ? AND time <= ?
       ORDER BY time ASC`
    )
    .all(startMs, endMs) as Candle[];
  return rows.map((r) => ({ ...r, completeness: 1 }));
}

function computeCanonicalTfs(bars1m: readonly Candle[]) {
  // Uses the repository's canonical MtfRingAggregator (same class used by StrategyEngine)
  // Tracks causal actualCloseTime and availableAt (when the closing bar was actually emitted)
  const agg = new MtfRingAggregator(1_000_000);
  const out: Record<"5m" | "15m" | "1h" | "4h" | "1d", Candle[]> = {
    "5m": [], "15m": [], "1h": [], "4h": [], "1d": [],
  };
  const causal: Record<"5m" | "15m" | "1h" | "4h" | "1d", CausalClosedBar[]> = {
    "5m": [], "15m": [], "1h": [], "4h": [], "1d": [],
  };
  for (const b of bars1m) {
    if (isXauMarketClosedUtc(b.time, b)) continue;
    const barCloseMs = b.time + 60_000;
    const { closed } = agg.ingest1m(b);
    for (const tf of ["5m", "15m", "1h", "4h", "1d"] as const) {
      if (closed[tf]) {
        const c = closed[tf]!;
        const actualCloseTime = c.time + TF_MS[tf];
        const availableAt = Math.max(actualCloseTime, barCloseMs);
        out[tf].push(c);
        causal[tf].push({ candle: c, actualCloseTime, availableAt });
      }
    }
  }
  return { ...out, causal };
}

function classifySwingStruct(
  candles: readonly Candle[],
  tf: "5m" | "15m" | "1h" | "4h" | "1d",
  decisionTimeMs?: number
): { state: "BULL" | "BEAR" | "MIXED" | "RANGE" | "INSUFFICIENT"; bos: string; choch: string } {
  if (candles.length < 15) return { state: "INSUFFICIENT", bos: "NONE", choch: "NONE" };
  if (decisionTimeMs !== undefined) {
    for (const c of candles) {
      if (c.time + TF_MS[tf] > decisionTimeMs) {
        throw new Error(`CAUSALITY_VIOLATION[${tf}]: unclosed bar open=${c.time} close=${c.time + TF_MS[tf]} > decision=${decisionTimeMs}`);
      }
    }
  }
  const slice = candles.length > 100 ? candles.slice(-100) : candles;
  const rawPivots = findCausalConfirmedPivots(slice, tf, 2, 2);
  const pivots = decisionTimeMs !== undefined
    ? rawPivots.filter((p) => p.confirmedAt <= decisionTimeMs)
    : rawPivots;
  const highs = pivots.filter((p) => p.type === "HIGH");
  const lows = pivots.filter((p) => p.type === "LOW");
  if (highs.length < 2 || lows.length < 2) return { state: "INSUFFICIENT", bos: "NONE", choch: "NONE" };
  const h1 = highs[highs.length - 1].price, h0 = highs[highs.length - 2].price;
  const l1 = lows[lows.length - 1].price, l0 = lows[lows.length - 2].price;
  const hh = h1 > h0, hl = l1 > l0, lh = h1 < h0, ll = l1 < l0;
  const lastClose = slice[slice.length - 1].close;
  let state: "BULL" | "BEAR" | "MIXED" | "RANGE" = "RANGE";
  if (hh && hl) state = "BULL";
  else if (lh && ll) state = "BEAR";
  else if (hh && ll) state = "MIXED";
  let bos = "NONE", choch = "NONE";
  if (lastClose > h1) {
    if (state === "BULL") bos = "BULL_BOS";
    else if (state === "BEAR") choch = "BULL_CHOCH";
  } else if (lastClose < l1) {
    if (state === "BEAR") bos = "BEAR_BOS";
    else if (state === "BULL") choch = "BEAR_CHOCH";
  }
  return { state, bos, choch };
}

function alignLabel(dir: Direction, st: string): string {
  if (st === "BULL") return dir === "LONG" ? "WITH" : "AGAINST";
  if (st === "BEAR") return dir === "SHORT" ? "WITH" : "AGAINST";
  if (st === "MIXED" || st === "RANGE") return "CONSOLIDATION";
  return "INSUFFICIENT";
}

function parsePillars(d: TradeDossier) {
  const reasons = d.gradeReasons ?? [];
  const grab = (re: RegExp): number => {
    for (const r of reasons) {
      const m = r.match(re);
      if (m) return Number(m[1]);
    }
    return 0;
  };
  return {
    p1Mtf: grab(/^([+-]?\d+)\s+(?:MTF aligned|HTF aligned|Counter-HTF|Neutral HTF|Clean Range)/),
    p2Value: grab(/^([+-]?\d+)\s+(?:Optimal value|Acceptable value|Extended zone|Outer range|Range boundary|Sub-optimal|Limit value|Market displacement)/),
    p3Trap: grab(/^([+-]?\d+)\s+(?:Trend value pullback|Range liquidity sweep|External liquidity|Value sweep|Session BOS|FVG continuation|Standard structure)/),
    p4Candle: grab(/^([+-]?\d+)\s+Candle\s+\d+%/),
    p5Target: grab(/^([+-]?\d+)\s+(?:High-prob target|Realistic target|Moderate target|Stretched target|Over-stretched target)/),
    p6PsychRegime: grab(/^([+-]?\d+)\s+Psych=/),
    midRangePen: grab(/^(-?\d+)\s+Mid-range reversion trap/),
    convPen: d.convictionPenalty ?? 0,
  };
}

function twoPropZTest(w1: number, n1: number, w2: number, n2: number): { diffPp: number; z: number; pApprox: number } {
  if (n1 === 0 || n2 === 0) return { diffPp: 0, z: 0, pApprox: 1 };
  const p1 = w1 / n1, p2 = w2 / n2;
  const pPool = (w1 + w2) / (n1 + n2);
  const se = Math.sqrt(pPool * (1 - pPool) * (1 / n1 + 1 / n2));
  const z = se > 0 ? (p1 - p2) / se : 0;
  // Two-sided normal survival approximation (erfc)
  const absZ = Math.abs(z);
  const t = 1 / (1 + 0.2316419 * absZ);
  const poly = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const pOne = (1 / Math.sqrt(2 * Math.PI)) * Math.exp(-0.5 * absZ * absZ) * poly;
  return { diffPp: round((p1 - p2) * 100, 2), z: round(z, 3), pApprox: round(Math.min(1, 2 * pOne), 4) };
}

function computePath1m(params: {
  bars1m: readonly Candle[];
  fillIdx: number;
  exitTimeMs: number;
  exitReason: string;
  direction: Direction;
  fillPrice: number;
  stopLoss: number;
  takeProfit: number;
  defendedLevel: number | null;
  overrides: StrategyExperimentConfig;
}) {
  const { bars1m, fillIdx, exitTimeMs, exitReason, direction, fillPrice, stopLoss, takeProfit, defendedLevel, overrides } = params;
  const isLong = direction === "LONG";
  const risk = Math.max(isLong ? fillPrice - stopLoss : stopLoss - fillPrice, 1e-6);

  const favThresholds = [0.25, 0.5, 0.75, 1.0, 1.25] as const;
  const advThresholds = [0.25, 0.5, 0.75, 1.0] as const;
  const reachedFav: Record<string, boolean> = {};
  const reachedAdv: Record<string, boolean> = {};
  for (const t of favThresholds) reachedFav[String(t)] = false;
  for (const t of advThresholds) reachedAdv[String(t)] = false;

  const horizons = [1, 3, 5, 10, 15, 30, 60] as const;
  const rAt: Record<string, number | string> = {};
  for (const h of horizons) rAt[String(h)] = "UNAVAILABLE";

  const firstRace = (lvl: number) => ({ lvl, status: "NEITHER" as string });
  const race025 = firstRace(0.25);
  const race050 = firstRace(0.5);
  const race100 = firstRace(1.0);
  const updateRace = (race: { lvl: number; status: string }, hitFav: boolean, hitAdv: boolean) => {
    if (race.status !== "NEITHER") return;
    if (hitFav && hitAdv) race.status = "SAME_BAR_AMBIGUOUS";
    else if (hitFav) race.status = "FAV";
    else if (hitAdv) race.status = "ADV";
  };

  let mfeR = 0, maeR = 0, missing1mDuringHold = 0, ambiguousSameBar = false;
  let exitIdx = fillIdx;
  let adv050BeforeTp = false;
  let seen = 0;

  for (let i = fillIdx; i < bars1m.length; i++) {
    const b = bars1m[i];
    if (i > fillIdx && b.time - bars1m[i - 1].time > 60_000 && !isXauMarketClosedUtc(b.time - 60_000)) {
      missing1mDuringHold += Math.max(0, Math.round((b.time - bars1m[i - 1].time) / 60_000) - 1);
    }
    seen++;
    const fav = isLong ? (b.high - fillPrice) / risk : (fillPrice - b.low) / risk;
    const adv = isLong ? (fillPrice - b.low) / risk : (b.high - fillPrice) / risk;
    if (fav > mfeR) mfeR = fav;
    if (adv > maeR) maeR = adv;
    for (const t of favThresholds) if (fav >= t) reachedFav[String(t)] = true;
    for (const t of advThresholds) if (adv >= t) reachedAdv[String(t)] = true;
    if (adv >= 0.5 && !reachedFav["1.25"]) adv050BeforeTp = true;

    updateRace(race025, fav >= 0.25, adv >= 0.25);
    updateRace(race050, fav >= 0.5, adv >= 0.5);
    updateRace(race100, fav >= 1.0, adv >= 1.0);
    if (fav >= 1.25 && adv >= 1.0) ambiguousSameBar = true;

    const closeR = round((isLong ? b.close - fillPrice : fillPrice - b.close) / risk, 3);
    for (const h of horizons) if (seen === h) rAt[String(h)] = closeR;

    if (b.time >= exitTimeMs) { exitIdx = i; break; }
  }

  // Post-SL 4h capped at session end (17:30 UTC) — hindsight only!
  let tpWithin4hAfterSl: boolean | string = "";
  let continuedBeyondSl: boolean | string = "";
  let defendedBrokenPostSl: boolean | string = "";
  let postSlCensored: boolean | string = "";
  if (exitReason === "SL") {
    const slTime = bars1m[exitIdx].time;
    const endCap = slTime + 240 * 60_000;
    let hitTp = false, brokeBeyond = false, brokeDef = false, censored = false;
    const dayDate = new Date(slTime);
    const sessEndMs = Date.UTC(dayDate.getUTCFullYear(), dayDate.getUTCMonth(), dayDate.getUTCDate(), 17, 30, 0);
    const capMs = Math.min(endCap, sessEndMs > slTime ? sessEndMs : endCap);
    let lastT = slTime;
    for (let k = exitIdx + 1; k < bars1m.length; k++) {
      const b = bars1m[k];
      if (b.time > capMs) break;
      if (checkForcedFlatExit("XAUUSD", b.time, overrides) !== null) { censored = true; break; }
      if (b.time - lastT > 15 * 60_000) censored = true;
      lastT = b.time;
      if (isLong ? b.high >= takeProfit : b.low <= takeProfit) hitTp = true;
      if (isLong ? b.low < stopLoss - 0.1 * risk : b.high > stopLoss + 0.1 * risk) brokeBeyond = true;
      if (defendedLevel !== null && (isLong ? b.close < defendedLevel : b.close > defendedLevel)) brokeDef = true;
    }
    if (lastT + 15 * 60_000 < capMs) censored = true;
    tpWithin4hAfterSl = hitTp;
    continuedBeyondSl = brokeBeyond;
    defendedBrokenPostSl = defendedLevel !== null ? brokeDef : "UNAVAILABLE";
    postSlCensored = censored;
  }

  return {
    mfeR: round(mfeR, 3),
    maeR: round(maeR, 3),
    reachedFav,
    reachedAdv,
    rAt,
    firstRace025: race025.status,
    firstRace050: race050.status,
    firstRace100: race100.status,
    adv050BeforeTp,
    missing1mDuringHold,
    ambiguousSameBar,
    tpWithin4hAfterSl,
    continuedBeyondSl,
    defendedBrokenPostSl,
    postSlCensored,
  };
}

function shadowSimZeroCost(bars1m: readonly Candle[], d: TradeDossier, overrides: StrategyExperimentConfig): { outcome: string; netR: number | string } {
  if (!(d.intendedEntry > 0 && d.stopLoss > 0 && d.takeProfit > 0)) return { outcome: "UNKNOWN", netR: "" };
  const confirmClose = d.triggerCandleTime + TF_MS[d.triggerTimeframe];
  const fi = findBarIdxAtOrAfter(bars1m, confirmClose);
  if (fi < 0 || bars1m[fi].time - confirmClose > 15 * 60_000) return { outcome: "UNKNOWN", netR: "" };
  const fillPrice = bars1m[fi].open;
  const isLong = d.direction === "LONG";
  const risk = isLong ? fillPrice - d.stopLoss : d.stopLoss - fillPrice;
  const reward = isLong ? d.takeProfit - fillPrice : fillPrice - d.takeProfit;
  if (!(risk > 0.01) || !(reward > 0)) return { outcome: "UNKNOWN", netR: "" };
  // Enforce original min fill RR 0.95
  if (reward / risk < 0.95) return { outcome: "UNFILLED_FILL_RR", netR: "" };
  for (let i = fi; i < bars1m.length; i++) {
    const b = bars1m[i];
    const ff = checkForcedFlatExit("XAUUSD", b.time, overrides);
    if (ff !== null && i > fi) {
      const r = (isLong ? b.open - fillPrice : fillPrice - b.open) / risk;
      return { outcome: r > 1e-6 ? "WIN" : r < -1e-6 ? "LOSS" : "BREAKEVEN", netR: round(r, 4) };
    }
    const hitSl = isLong ? b.low <= d.stopLoss : b.high >= d.stopLoss;
    const hitTp = isLong ? b.high >= d.takeProfit : b.low <= d.takeProfit;
    if (hitSl) return { outcome: "LOSS", netR: -1 };
    if (hitTp) return { outcome: "WIN", netR: round(reward / risk, 4) };
  }
  return { outcome: "UNKNOWN", netR: "" };
}

function summarizeSet(rows: any[], label: string) {
  const n = rows.length;
  const wins = rows.filter((r) => r.netR > 0).length;
  const losses = rows.filter((r) => r.netR < 0).length;
  const flats = rows.filter((r) => r.netR === 0).length;
  const gp = rows.filter((r) => r.netR > 0).reduce((s, r) => s + r.netR, 0);
  const gl = Math.abs(rows.filter((r) => r.netR < 0).reduce((s, r) => s + r.netR, 0));
  const netR = round(rows.reduce((s, r) => s + r.netR, 0), 2);
  const ci = computeWilson95(wins, n);
  return {
    label, n, wins, losses, flats,
    wrPct: n ? round((wins / n) * 100, 2) : 0,
    ci95Low: round(ci.lowPct, 2),
    ci95High: round(ci.highPct, 2),
    netR,
    expR: n ? round(netR / n, 4) : 0,
    pf: gl > 0 ? round(gp / gl, 2) : gp > 0 ? 99 : 0,
  };
}

function runWindow(windowId: string): void {
  assertZeroCost(`win_${windowId}`);
  const win = WINDOWS.find((w) => w.id === windowId);
  if (!win) throw new Error(`Unknown window ${windowId}`);
  const ws = Date.parse(`${win.startIso}T00:00:00.000Z`);
  const we = Date.parse(`${win.endIso}T23:59:59.999Z`);
  const db = new Database(ARCHIVE_PATH, { readonly: true });
  const postCnt = (db.prepare("SELECT COUNT(*) n FROM candles_cache WHERE instrument='XAUUSD' AND time >= ?").get(FORWARD_CUTOFF_MS) as { n: number }).n;
  if (postCnt !== 0) throw new Error(`FORWARD_RESERVE_GUARD: ${postCnt} rows >= 2026-12-30`);
  const bars1m = loadCandles(db, ws - WARMUP_DAYS * DAY_MS, we);
  db.close();

  const b0Prof = resolveScalpProfile("XAUUSD", "V4_5_COMPOUNDER");
  const b0Overrides = makeZeroOverrides(b0Prof.overrides);
  const policy = b0Overrides.autoApprovePolicy ?? "AUTO_A_PLUS_PLUS_HIGH_ATR";

  // Check difference vs browser enableMacroNewsBlackout=true (audit note only; primary = canonical profile!)
  const res = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: bars1m,
    analysisStartMs: ws,
    analysisEndMs: we,
    riskPctOverride: 0.25,
    costModel: ZERO_COST,
    strategyOverrides: b0Overrides,
    autoApprovePolicy: policy,
  });

  // Strict zero-cost runtime assertion on every emitted dossier
  for (const s of res.signals) {
    if (s.liveSpread !== 0 || s.estimatedRoundTripCost !== 0) {
      throw new Error(`ZERO_COST_LEAK: ${s.id} spread=${s.liveSpread} cost=${s.estimatedRoundTripCost}`);
    }
    if (Math.abs(s.grossRR - s.netRR) > 0.02) {
      throw new Error(`GROSS_NET_MISMATCH: ${s.id} gross=${s.grossRR} net=${s.netRR}`);
    }
  }

  // Also check browser enableMacroNewsBlackout=true count delta
  const resNewsOn = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: bars1m,
    analysisStartMs: ws,
    analysisEndMs: we,
    riskPctOverride: 0.25,
    costModel: ZERO_COST,
    strategyOverrides: { ...b0Overrides, enableMacroNewsBlackout: true },
    autoApprovePolicy: policy,
  });
  const newsOnExecCount = resNewsOn.signalPhysics.filter((p) => p.simStatus === "WIN" || p.simStatus === "LOSS" || p.simStatus === "BREAKEVEN").length;
  const newsOnNetR = round(resNewsOn.signalPhysics.filter((p) => p.netR !== null).reduce((s, p) => s + (p.netR ?? 0), 0), 2);

  // Canonical higher-TF aggregation via MtfRingAggregator
  const tfs = computeCanonicalTfs(bars1m);
  const ctxRun = annotateSignalsWithMarketContextStream({ instrument: "XAUUSD", candles1m: bars1m, dossiers: res.signals });
  const physById = new Map(res.signalPhysics.map((p) => [p.dossierId, p]));

  // Eligible trading days & missing 1m session minutes by month
  const dayStats = new Map<string, { expected: number; present: number }>();
  for (const b of bars1m) {
    if (b.time < ws || b.time > we) continue;
    if (!isXauMarketClosedUtc(b.time)) {
      const d = new Date(b.time);
      const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
      if (mins >= 390 && mins < 1050) {
        const dk = utcDay(b.time);
        const cur = dayStats.get(dk) ?? { expected: 660, present: 0 };
        cur.present++;
        dayStats.set(dk, cur);
      }
    }
  }

  // Daily ATR/range stats by month for market regime comparison
  const monthVol: Record<string, { days: number; sumRangeUsd: number; sumRangePct: number; sumAtr5m: number; atrSamples: number }> = {};
  for (const dBar of tfs["1d"]) {
    if (dBar.time < ws || dBar.time > we) continue;
    const mk = utcMonth(dBar.time);
    const cur = monthVol[mk] ?? { days: 0, sumRangeUsd: 0, sumRangePct: 0, sumAtr5m: 0, atrSamples: 0 };
    cur.days++;
    cur.sumRangeUsd += dBar.high - dBar.low;
    cur.sumRangePct += dBar.open > 0 ? ((dBar.high - dBar.low) / dBar.open) * 100 : 0;
    monthVol[mk] = cur;
  }

  // Executed trade extraction with full pre-entry context & 1m path
  const executedTrades: any[] = [];
  const preEntryRows: any[] = [];
  const movementRows: any[] = [];

  for (const d of res.signals) {
    const p = physById.get(d.id);
    if (!p || p.fillTime === null || p.exitTime === null || p.netR === null) continue;
    if (p.simStatus !== "WIN" && p.simStatus !== "LOSS" && p.simStatus !== "BREAKEVEN") continue;

    const fillMonth = utcMonth(p.fillTime);
    const isSel = SELECTED_SET.has(fillMonth);
    const confirmCloseMs = d.triggerCandleTime + TF_MS[d.triggerTimeframe];
    const fillIdx = findBarIdxAtOrAfter(bars1m, p.fillTime);

    const m5End = findLastClosedBarIdxCausal(tfs.causal["5m"], confirmCloseMs);
    const m15End = findLastClosedBarIdxCausal(tfs.causal["15m"], confirmCloseMs);
    const h1End = findLastClosedBarIdxCausal(tfs.causal["1h"], confirmCloseMs);
    const h4End = findLastClosedBarIdxCausal(tfs.causal["4h"], confirmCloseMs);
    const d1End = findLastClosedBarIdxCausal(tfs.causal["1d"], confirmCloseMs);

    const m5Slice = m5End >= 0 ? tfs["5m"].slice(Math.max(0, m5End - 80), m5End + 1) : [];
    const m15Slice = m15End >= 0 ? tfs["15m"].slice(Math.max(0, m15End - 80), m15End + 1) : [];
    const h1Slice = h1End >= 0 ? tfs["1h"].slice(Math.max(0, h1End - 80), h1End + 1) : [];
    const h4Slice = h4End >= 0 ? tfs["4h"].slice(Math.max(0, h4End - 60), h4End + 1) : [];
    const d1Slice = d1End >= 0 ? tfs["1d"].slice(Math.max(0, d1End - 30), d1End + 1) : [];

    const s5 = classifySwingStruct(m5Slice, "5m", confirmCloseMs);
    const s15 = classifySwingStruct(m15Slice, "15m", confirmCloseMs);
    const s1h = classifySwingStruct(h1Slice, "1h", confirmCloseMs);
    const s4h = classifySwingStruct(h4Slice, "4h", confirmCloseMs);
    const s1d = classifySwingStruct(d1Slice, "1d", confirmCloseMs);

    const trigAtr = getLatestAtr(m5Slice, 14) ?? 1;
    const trigEma20 = getLatestEma(m5Slice, 20) ?? d.intendedEntry;
    const trigBar = m5Slice[m5Slice.length - 1];
    const geom = trigBar ? getCandleGeometry(trigBar) : null;
    const isLong = d.direction === "LONG";

    // Consecutive directional 5m candles before entry (last 4 closed)
    let consecDir = 0;
    for (let k = m5Slice.length - 1; k >= Math.max(0, m5Slice.length - 6); k--) {
      const b = m5Slice[k];
      const match = isLong ? b.close > b.open : b.close < b.open;
      if (match) consecDir++;
      else break;
    }

    // Pullback timing/depth from prior 6 closed 5m bars
    let firstPbIdx = -1;
    for (let k = Math.max(0, m5Slice.length - 6); k < m5Slice.length; k++) {
      const bm = m5Slice[k];
      const touched = d.playbookId === "TREND_VALUE_PULLBACK"
        ? isLong ? bm.low <= trigEma20 + 0.3 * trigAtr : bm.high >= trigEma20 - 0.3 * trigAtr
        : isLong ? bm.low <= d.magnetPrice : bm.high >= d.magnetPrice;
      if (touched) { firstPbIdx = k; break; }
    }
    const minsFromFirstPullback = firstPbIdx >= 0 ? (m5Slice.length - 1 - firstPbIdx) * 5 : "";
    const pullbackDepthAtr = firstPbIdx >= 0
      ? round((isLong ? d.intendedEntry - m5Slice[firstPbIdx].low : m5Slice[firstPbIdx].high - d.intendedEntry) / trigAtr, 3)
      : "";

    const last3 = m5Slice.slice(-3);
    const knownExt = last3.length > 0
      ? isLong ? Math.min(...last3.map((b) => b.low)) : Math.max(...last3.map((b) => b.high))
      : d.stopLoss;
    const slBeyondExt = isLong ? d.stopLoss < knownExt : d.stopLoss > knownExt;

    const mc = ctxRun.assessmentsById.get(d.id);
    const oppStatus = mc?.correctedSpaceStatus ?? "UNMAPPED";
    const oppKind = oppStatus === "MAPPED" ? mc?.correctedNearestTarget?.kind ?? "" : "";
    const oppPrice = oppStatus === "MAPPED" ? mc?.correctedNearestTarget?.price ?? "" : "";
    const oppSpaceR = mc?.correctedAvailableSpaceR ?? "";

    const pillars = parsePillars(d);
    const drPos = d.psychologyContext?.dealingRangePos ?? 0.5;
    const zone = drPos < 0.35 ? "DISCOUNT" : drPos > 0.65 ? "PREMIUM" : "MID_RANGE_EQ";
    const emaSigned = round((isLong ? d.intendedEntry - trigEma20 : trigEma20 - d.intendedEntry) / trigAtr, 3);
    const holdMinutes = round((p.exitTime - p.fillTime) / 60_000, 1);

    const dominantDir =
      s1h.state === "BULL" && s4h.state === "BULL" ? "BULL" :
      s1h.state === "BEAR" && s4h.state === "BEAR" ? "BEAR" :
      s1h.state === "BULL" || s1h.state === "BEAR" ? s1h.state :
      "UNCERTAIN";
    const dominantAlignment = alignLabel(d.direction, dominantDir);

    const closeLoc = geom && trigBar && geom.range > 0
      ? round((trigBar.close - trigBar.low) / geom.range, 3)
      : "";
    const upperWickRatio = geom && geom.range > 0 ? round(geom.upperWick / geom.range, 3) : "";
    const lowerWickRatio = geom && geom.range > 0 ? round(geom.lowerWick / geom.range, 3) : "";

    const pathStats = fillIdx >= 0
      ? computePath1m({
          bars1m,
          fillIdx,
          exitTimeMs: p.exitTime,
          exitReason: p.exitReason ?? p.simStatus,
          direction: d.direction,
          fillPrice: p.fillPrice ?? d.intendedEntry,
          stopLoss: d.stopLoss,
          takeProfit: d.takeProfit,
          defendedLevel: d.magnetPrice ?? null,
          overrides: b0Overrides,
        })
      : null;

    if (monthVol[fillMonth]) {
      monthVol[fillMonth].sumAtr5m += trigAtr;
      monthVol[fillMonth].atrSamples++;
    }

    const tradeRow = {
      tradeId: d.id,
      windowId,
      fillMonth,
      decisionDay: utcDay(confirmCloseMs),
      isSelectedMonth: isSel ? "YES" : "NO",
      direction: d.direction,
      playbookId: d.playbookId ?? "UNKNOWN",
      executionRegime: d.executionRegime ?? "UNKNOWN",
      session: d.session,
      decisionTimeIso: new Date(confirmCloseMs).toISOString(),
      fillTimeIso: new Date(p.fillTime).toISOString(),
      exitTimeIso: new Date(p.exitTime).toISOString(),
      intendedEntry: d.intendedEntry,
      fillPrice: p.fillPrice,
      stopLoss: d.stopLoss,
      takeProfit: d.takeProfit,
      exitPrice: p.exitPrice,
      exitReason: p.exitReason ?? p.simStatus,
      outcome: p.netR > 1e-6 ? "WIN" : p.netR < -1e-6 ? "LOSS" : "BREAKEVEN",
      netR: round(p.netR, 4),
      grossRR: d.grossRR,
      fillNetRR: p.fillNetRR ?? d.netRR,
      adverseGap: p.adverseGap ?? 0,
      barsHeld: p.barsHeld,
      holdMinutes,
      convictionScore: d.convictionScore ?? 0,
      setupGrade: d.setupGrade ?? "A",
      deskRecommendation: d.deskRecommendation ?? "",
      riskTier: d.riskTier ?? "STANDARD",
      atrRatio: d.atrRatio,
      crossedDataGap: Boolean(p.crossedDataGap),
      gappedThroughStop: Boolean(p.gappedThroughStop),
    };
    executedTrades.push(tradeRow);

    preEntryRows.push({
      tradeId: d.id,
      windowId,
      fillMonth,
      isSelectedMonth: isSel ? "YES" : "NO",
      direction: d.direction,
      playbookId: d.playbookId ?? "UNKNOWN",
      executionRegime: d.executionRegime ?? "UNKNOWN",
      session: d.session,
      htfBias: d.htfBias,
      d1Struct: s1d.state,
      h4Struct: s4h.state,
      h1Struct: s1h.state,
      h1Bos: s1h.bos,
      h1Choch: s1h.choch,
      m15Struct: s15.state,
      m15Bos: s15.bos,
      m15Choch: s15.choch,
      m5Struct: s5.state,
      m5Bos: s5.bos,
      m5Choch: s5.choch,
      dominantAlignment,
      h1Alignment: alignLabel(d.direction, s1h.state),
      m15Alignment: alignLabel(d.direction, s15.state),
      defendedLevelKind: d.magnetSwept,
      defendedLevelPrice: d.magnetPrice,
      nearestOpposingKind: oppKind,
      nearestOpposingPrice: oppPrice,
      opposingSpaceR: oppSpaceR,
      opposingStatus: oppStatus,
      engineOpposingWallNetR: d.opposingWallDistNetR ?? "",
      softMagnetWarning: d.softMagnetWarning ?? "",
      sweepDepthAtr: d.sweepDepthAtr ?? "",
      rejectionWickRatio: d.rejectionWickRatio ?? "",
      triggerBarRangeAtr: d.triggerBarRangeAtr ?? "",
      bodyRatio: d.bodyRatio ?? "",
      upperWickRatio,
      lowerWickRatio,
      closeLocation: closeLoc,
      consecDirBars: consecDir,
      minsFromFirstPullback,
      pullbackDepthAtr,
      slBeyond3BarExtreme: slBeyondExt,
      ema20AtEntry: round(trigEma20, 2),
      atr5mAtEntry: round(trigAtr, 3),
      ema20DistAtrSigned: emaSigned,
      ema20DistAtrAbs: round(Math.abs(emaSigned), 3),
      dealingRangePos: round(drPos, 3),
      entryZone: zone,
      adrUsedPct: round((d.psychologyContext?.adrUsedPct ?? 0) * 100, 1),
      atrRatio: d.atrRatio,
      missing1mLast60m: d.missing1mLast60m ?? 0,
      mentalState: d.psychologyContext?.mentalState ?? "CALM",
      convictionScore: d.convictionScore ?? 0,
      setupGrade: d.setupGrade ?? "",
      p1Mtf: pillars.p1Mtf,
      p2Value: pillars.p2Value,
      p3Trap: pillars.p3Trap,
      p4Candle: pillars.p4Candle,
      p5Target: pillars.p5Target,
      p6PsychRegime: pillars.p6PsychRegime,
      midRangePen: pillars.midRangePen,
      convPen: pillars.convPen,
      institutionalOrderFlow: "UNAVAILABLE",
      trueExchangeVolumeDepth: "UNAVAILABLE",
    });

    if (pathStats) {
      movementRows.push({
        tradeId: d.id,
        windowId,
        fillMonth,
        isSelectedMonth: isSel ? "YES" : "NO",
        direction: d.direction,
        playbookId: d.playbookId ?? "UNKNOWN",
        outcome: tradeRow.outcome,
        exitReason: tradeRow.exitReason,
        netR: tradeRow.netR,
        holdMinutes,
        mfeR: pathStats.mfeR,
        maeR: pathStats.maeR,
        reached_p025R: pathStats.reachedFav["0.25"],
        reached_p050R: pathStats.reachedFav["0.5"],
        reached_p075R: pathStats.reachedFav["0.75"],
        reached_p100R: pathStats.reachedFav["1"],
        reached_p125R: pathStats.reachedFav["1.25"],
        reached_m025R: pathStats.reachedAdv["0.25"],
        reached_m050R: pathStats.reachedAdv["0.5"],
        reached_m075R: pathStats.reachedAdv["0.75"],
        reached_m100R: pathStats.reachedAdv["1"],
        rAt_1m: pathStats.rAt["1"],
        rAt_3m: pathStats.rAt["3"],
        rAt_5m: pathStats.rAt["5"],
        rAt_10m: pathStats.rAt["10"],
        rAt_15m: pathStats.rAt["15"],
        rAt_30m: pathStats.rAt["30"],
        rAt_60m: pathStats.rAt["60"],
        firstRace_025R: pathStats.firstRace025,
        firstRace_050R: pathStats.firstRace050,
        firstRace_100R: pathStats.firstRace100,
        winAdverse050BeforeTp: tradeRow.outcome === "WIN" ? pathStats.adv050BeforeTp : "",
        lossNeverReached050R: tradeRow.outcome === "LOSS" ? !pathStats.reachedFav["0.5"] : "",
        lossReached100RBeforeSl: tradeRow.outcome === "LOSS" ? pathStats.reachedFav["1"] : "",
        missing1mDuringHold: pathStats.missing1mDuringHold,
        ambiguousSameBar: pathStats.ambiguousSameBar,
        tpWithin4hAfterSl_HINDSIGHT: pathStats.tpWithin4hAfterSl,
        continuedBeyondSl_HINDSIGHT: pathStats.continuedBeyondSl,
        defendedBrokenPostSl_HINDSIGHT: pathStats.defendedBrokenPostSl,
        postSlCensored_HINDSIGHT: pathStats.postSlCensored,
      });
    }
  }

  // Rejected, pending, vetoed, overlap & unfilled opportunities (isolated zero-cost shadow where possible)
  const rejectedRows: any[] = [];
  for (const c of res.candidates) {
    if (c.status === "CONFIRMED_SIGNAL") continue;
    const decMonth = utcMonth(c.resolvedAt);
    rejectedRows.push({
      recordType: "REJECTED_CANDIDATE",
      id: c.id,
      windowId,
      decisionMonth: decMonth,
      decisionDay: utcDay(c.resolvedAt),
      isSelectedMonth: SELECTED_SET.has(decMonth) ? "YES" : "NO",
      direction: c.direction,
      playbookId: c.playbookId ?? "UNKNOWN",
      session: c.session,
      status: c.status,
      psychBlockReason: c.metrics?.psychBlockReason ?? "",
      reasonDetail: c.reasonDetail,
      netRRAtGate: c.metrics?.bestNetRR ?? "",
      opposingMagnetCount: c.metrics?.opposingMagnetCount ?? "",
      shadowOutcome: "UNAVAILABLE_NO_SL_TP",
      shadowNetR: "",
    });
  }
  for (const d of res.signals) {
    const p = physById.get(d.id);
    if (p && (p.simStatus === "WIN" || p.simStatus === "LOSS" || p.simStatus === "BREAKEVEN")) continue;
    const decMonth = utcMonth(d.triggerCandleTime + TF_MS[d.triggerTimeframe]);
    const sh = shadowSimZeroCost(bars1m, d, b0Overrides);
    rejectedRows.push({
      recordType: d.deskStatus === "OVERLAP_INFO" ? "OVERLAP_INFO" : d.deskStatus === "PENDING" ? "PENDING_REVIEW" : d.deskStatus === "VETOED" ? "AUTO_VETOED" : "UNFILLED_APPROVED",
      id: d.id,
      windowId,
      decisionMonth: decMonth,
      decisionDay: utcDay(d.triggerCandleTime + TF_MS[d.triggerTimeframe]),
      isSelectedMonth: SELECTED_SET.has(decMonth) ? "YES" : "NO",
      direction: d.direction,
      playbookId: d.playbookId ?? "UNKNOWN",
      session: d.session,
      status: p?.simStatus ?? d.deskStatus ?? "UNKNOWN",
      psychBlockReason: "",
      reasonDetail: p?.note ?? "",
      netRRAtGate: d.netRR,
      opposingMagnetCount: d.opposingWallDistNetR !== null && d.opposingWallDistNetR !== undefined ? 1 : 0,
      shadowOutcome: sh.outcome,
      shadowNetR: sh.netR,
    });
  }

  // Monthly funnel counters (by UTC decision date)
  const funnelByMonth: Record<string, Record<string, number>> = {};
  const bump = (mk: string, k: string) => {
    const cur = funnelByMonth[mk] ?? {};
    cur[k] = (cur[k] ?? 0) + 1;
    funnelByMonth[mk] = cur;
  };
  for (const c of res.candidates) {
    const mk = utcMonth(c.resolvedAt);
    bump(mk, "detected");
    if (c.status !== "CONFIRMED_SIGNAL") bump(mk, "rejected");
  }
  const sigByDay: Record<string, number> = {};
  const appByDay: Record<string, number> = {};
  for (const d of res.signals) {
    const decMs = d.triggerCandleTime + TF_MS[d.triggerTimeframe];
    const mk = utcMonth(decMs);
    const dk = utcDay(decMs);
    bump(mk, "generated");
    sigByDay[dk] = (sigByDay[dk] ?? 0) + 1;
    if (d.deskStatus === "OVERLAP_INFO") bump(mk, "overlap");
    else if (d.deskStatus === "PENDING") bump(mk, "pending");
    else if (isDossierAdmittedByPolicy(d, policy)) {
      bump(mk, "approved");
      appByDay[dk] = (appByDay[dk] ?? 0) + 1;
      const p = physById.get(d.id);
      if (p && (p.simStatus === "WIN" || p.simStatus === "LOSS" || p.simStatus === "BREAKEVEN")) {
        bump(mk, "executable");
      }
    }
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(OUT_DIR, `win-${windowId}.json`),
    JSON.stringify({
      windowId,
      executedTrades,
      preEntryRows,
      movementRows,
      rejectedRows,
      funnelByMonth,
      sigByDay,
      appByDay,
      dayStats: Object.fromEntries(dayStats.entries()),
      monthVol,
      newsDelta: {
        canonExec: executedTrades.length,
        canonNetR: round(executedTrades.reduce((s, r) => s + r.netR, 0), 2),
        newsOnExec: newsOnExecCount,
        newsOnNetR,
      },
      pipelineCounts: res.analysisStats.pipelineCounts ?? {},
    })
  );
  console.log(
    `[8m][${windowId}] exec=${executedTrades.length} netR=${round(executedTrades.reduce((s, r) => s + r.netR, 0), 2)} wr=${round((executedTrades.filter((r) => r.netR > 0).length / executedTrades.length) * 100, 2)}% newsOnExec=${newsOnExecCount} newsOnNetR=${newsOnNetR} rej=${rejectedRows.length}`
  );
}

function buildAllExports(): void {
  const execAll: any[] = [];
  const preAll: any[] = [];
  const movAll: any[] = [];
  const rejAll: any[] = [];
  const funnelByMonth: Record<string, Record<string, number>> = {};
  const sigByDay: Record<string, number> = {};
  const appByDay: Record<string, number> = {};
  const dayStats: Record<string, { expected: number; present: number }> = {};
  const monthVol: Record<string, { days: number; sumRangeUsd: number; sumRangePct: number; sumAtr5m: number; atrSamples: number }> = {};
  const newsDeltaByWin: Record<string, any> = {};

  for (const w of WINDOWS) {
    const raw = JSON.parse(fs.readFileSync(path.join(OUT_DIR, `win-${w.id}.json`), "utf8"));
    execAll.push(...raw.executedTrades);
    preAll.push(...raw.preEntryRows);
    movAll.push(...raw.movementRows);
    rejAll.push(...raw.rejectedRows);
    Object.assign(sigByDay, raw.sigByDay);
    Object.assign(appByDay, raw.appByDay);
    Object.assign(dayStats, raw.dayStats);
    Object.assign(monthVol, raw.monthVol);
    newsDeltaByWin[w.id] = raw.newsDelta;
    for (const [mk, obj] of Object.entries(raw.funnelByMonth as Record<string, Record<string, number>>)) {
      const cur = funnelByMonth[mk] ?? {};
      for (const [k, v] of Object.entries(obj)) cur[k] = (cur[k] ?? 0) + v;
      funnelByMonth[mk] = cur;
    }
  }

  const preById = new Map(preAll.map((r) => [r.tradeId, r]));
  const movById = new Map(movAll.map((r) => [r.tradeId, r]));

  // 01_MONTHLY_PERFORMANCE.csv
  const allMonths = Object.keys(dayStats).map((d) => d.slice(0, 7));
  const uniqMonths = [...new Set(allMonths)].sort();
  const monthlyRows: any[] = [];
  for (const mk of uniqMonths) {
    const days = Object.keys(dayStats).filter((d) => d.startsWith(mk)).sort();
    const trades = execAll.filter((t) => t.fillMonth === mk).sort((a, b) => a.exitTimeIso.localeCompare(b.exitTimeIso));
    const n = trades.length;
    const W = trades.filter((t) => t.netR > 0).length;
    const L = trades.filter((t) => t.netR < 0).length;
    const F = trades.filter((t) => t.netR === 0).length;
    const fullTp = trades.filter((t) => t.exitReason === "TP").length;
    const netR = round(trades.reduce((s, t) => s + t.netR, 0), 2);
    const gp = trades.filter((t) => t.netR > 0).reduce((s, t) => s + t.netR, 0);
    const gl = Math.abs(trades.filter((t) => t.netR < 0).reduce((s, t) => s + t.netR, 0));
    let eq = 1, peakEq = 1, maxDdEq = 0, cumR = 0, peakR = 0, maxDdR = 0, curCL = 0, maxCL = 0;
    for (const t of trades) {
      cumR += t.netR; if (cumR > peakR) peakR = cumR; if (peakR - cumR > maxDdR) maxDdR = peakR - cumR;
      eq *= 1 + (t.netR * 0.25) / 100; if (eq > peakEq) peakEq = eq;
      const dd = peakEq > 0 ? ((peakEq - eq) / peakEq) * 100 : 0; if (dd > maxDdEq) maxDdEq = dd;
      if (t.netR < 0) { curCL++; if (curCL > maxCL) maxCL = curCL; } else if (t.netR > 0) curCL = 0;
    }
    const zeroSigDays = days.filter((d) => (sigByDay[d] ?? 0) === 0).length;
    const app3to5Days = days.filter((d) => { const c = appByDay[d] ?? 0; return c >= 3 && c <= 5; }).length;
    const f = funnelByMonth[mk] ?? {};
    const sel = SELECTED_MONTHS.find((m) => m.month === mk);
    const missMins = days.reduce((s, d) => s + Math.max(0, dayStats[d].expected - dayStats[d].present), 0);
    const expMins = days.reduce((s, d) => s + dayStats[d].expected, 0);
    const ci = computeWilson95(W, n);
    monthlyRows.push({
      month: mk,
      isSelectedMonth: sel ? "YES" : "NO",
      eligibleDays: days.length,
      expectedSessionMins: expMins,
      missingSessionMins: missMins,
      detectedOpportunities: f.detected ?? 0,
      rejectedOpportunities: f.rejected ?? 0,
      generatedSignals: f.generated ?? 0,
      approvedSignals: f.approved ?? 0,
      pendingSignals: f.pending ?? 0,
      overlappingSignals: f.overlap ?? 0,
      executableSignals: f.executable ?? 0,
      executedTrades: n,
      wins: W,
      losses: L,
      breakevens: F,
      winRatePct: n ? round((W / n) * 100, 2) : 0,
      ci95LowPct: round(ci.lowPct, 2),
      ci95HighPct: round(ci.highPct, 2),
      fullTpRatePct: n ? round((fullTp / n) * 100, 2) : 0,
      profitFactor: gl > 0 ? round(gp / gl, 2) : gp > 0 ? 99 : 0,
      netR,
      avgR: n ? round(netR / n, 4) : 0,
      maxDdR: round(maxDdR, 2),
      maxDdEqPct: round(maxDdEq, 2),
      maxConsecLosses: maxCL,
      avgSignalsPerDay: days.length ? round((f.generated ?? 0) / days.length, 2) : 0,
      avgExecPerDay: days.length ? round(n / days.length, 2) : 0,
      zeroSignalDays: zeroSigDays,
      daysWith3to5Approved: app3to5Days,
      avgHoldMinutes: n ? round(trades.reduce((s, t) => s + t.holdMinutes, 0) / n, 1) : 0,
      prevRefWrPct: sel ? sel.prevWrPct : "",
      prevRefWins: sel ? sel.prevWins : "",
      prevRefTrades: sel ? sel.prevTrades : "",
    });
  }
  writeCsv(path.join(OUT_DIR, "01_MONTHLY_PERFORMANCE.csv"), monthlyRows);

  // 02_RAW_1M_CANDLES.csv (deduplicated real 1m bars for the 8 selected months + exact warmup ranges!)
  const db = new Database(ARCHIVE_PATH, { readonly: true });
  const ranges: Array<{ label: string; startMs: number; endMs: number }> = SELECTED_MONTHS.map((m) => ({
    label: m.month,
    startMs: Date.parse(`${m.warmupIso}T00:00:00.000Z`),
    endMs: Date.parse(`${m.endIso}T23:59:59.999Z`),
  }));
  const rawFd = fs.openSync(path.join(OUT_DIR, "02_RAW_1M_CANDLES.csv"), "w");
  const rawChunks: string[] = ["timestampMs,utcIso,open,high,low,close,volume,completeness,coveredPeriods\n"];
  const flushRaw = () => {
    if (rawChunks.length === 0) return;
    fs.writeSync(rawFd, rawChunks.join(""));
    rawChunks.length = 0;
  };
  const stmt = db.prepare("SELECT time, open, high, low, close, volume FROM candles_cache WHERE instrument='XAUUSD' AND time < ? ORDER BY time ASC");
  let exportedCandleCount = 0;
  let dupInExport = 0;
  let prevExportT = -1;
  for (const row of stmt.iterate(FORWARD_CUTOFF_MS) as IterableIterator<Candle>) {
    const matched: string[] = [];
    for (const rg of ranges) {
      if (row.time >= rg.startMs && row.time <= rg.endMs) matched.push(rg.label);
    }
    if (matched.length === 0) continue;
    if (row.time === prevExportT) { dupInExport++; continue; }
    prevExportT = row.time;
    rawChunks.push(`${row.time},${new Date(row.time).toISOString()},${row.open},${row.high},${row.low},${row.close},${row.volume},1,${matched.join("|")}\n`);
    exportedCandleCount++;
    if (rawChunks.length >= 4000) flushRaw();
  }
  flushRaw();
  fs.fsyncSync(rawFd);
  fs.closeSync(rawFd);
  db.close();

  // 03, 04, 07, 08 CSVs
  writeCsv(path.join(OUT_DIR, "03_ALL_EXECUTED_TRADES.csv"), execAll);
  writeCsv(path.join(OUT_DIR, "04_PRE_ENTRY_MARKET_CONTEXT.csv"), preAll);
  writeCsv(path.join(OUT_DIR, "07_REJECTED_OPPORTUNITIES.csv"), rejAll);
  writeCsv(path.join(OUT_DIR, "08_PRICE_MOVEMENT_ANALYSIS.csv"), movAll);

  // 05_LOSING_TRADES_ANALYSIS.csv & 06_WINNING_TRADES_ANALYSIS.csv (for the 8 selected months)
  const buildForensicRow = (t: any) => {
    const pr = preById.get(t.tradeId) ?? {};
    const mv = movById.get(t.tradeId) ?? {};
    const causes: string[] = [];
    if (pr.h1Alignment === "AGAINST") causes.push("DIR_1H_OPPOSING");
    if (pr.dominantAlignment === "AGAINST") causes.push("DOMINANT_AGAINST");
    if (Number(pr.ema20DistAtrAbs) >= 1.0) causes.push("EXTENDED_EMA_GTE_1ATR");
    if (Number(pr.bodyRatio) < 0.45) causes.push("WEAK_BODY_LT_045");
    if (pr.sweepDepthAtr !== "" && Number(pr.sweepDepthAtr) < 0.05) causes.push("SHALLOW_SWEEP");
    if (pr.h1Struct === "MIXED" || pr.h1Struct === "RANGE") causes.push("CONSOLIDATION_1H");
    if (Number(pr.adrUsedPct) >= 75) causes.push("HIGH_ADR_GTE_75PCT");
    if (pr.entryZone === "MID_RANGE_EQ") causes.push("MID_RANGE_LOCATION");
    if (pr.opposingSpaceR !== "" && Number(pr.opposingSpaceR) < 1.0) causes.push("LOW_TARGET_SPACE_LT_1R");
    if (pr.slBeyond3BarExtreme === false) causes.push("SL_INSIDE_3BAR_EXTREME");
    if (Number(t.convictionScore) >= 90) causes.push("HIGH_SCORE_90PLUS");
    if (t.outcome === "LOSS" && mv.lossNeverReached050R === true) causes.push("NEVER_REACHED_050R");
    if (t.gappedThroughStop) causes.push("GAPPED_STOP");
    const preDetectable = causes.some((c) => !["NEVER_REACHED_050R", "GAPPED_STOP"].includes(c));
    return {
      tradeId: t.tradeId,
      fillMonth: t.fillMonth,
      fillTimeIso: t.fillTimeIso,
      direction: t.direction,
      session: t.session,
      playbookId: t.playbookId,
      executionRegime: t.executionRegime,
      entryPrice: t.fillPrice,
      stopLoss: t.stopLoss,
      takeProfit: t.takeProfit,
      exitPrice: t.exitPrice,
      exitReason: t.exitReason,
      netR: t.netR,
      holdMinutes: t.holdMinutes,
      convictionScore: t.convictionScore,
      h1Struct: pr.h1Struct ?? "",
      m15Struct: pr.m15Struct ?? "",
      h1Alignment: pr.h1Alignment ?? "",
      defendedLevelKind: pr.defendedLevelKind ?? "",
      nearestOpposingKind: pr.nearestOpposingKind ?? "",
      opposingSpaceR: pr.opposingSpaceR ?? "",
      ema20DistAtrSigned: pr.ema20DistAtrSigned ?? "",
      bodyRatio: pr.bodyRatio ?? "",
      adrUsedPct: pr.adrUsedPct ?? "",
      entryZone: pr.entryZone ?? "",
      slBeyond3BarExtreme: pr.slBeyond3BarExtreme ?? "",
      mfeR: mv.mfeR ?? "",
      maeR: mv.maeR ?? "",
      tpWithin4hAfterSl_HINDSIGHT: mv.tpWithin4hAfterSl_HINDSIGHT ?? "",
      defendedBrokenPostSl_HINDSIGHT: mv.defendedBrokenPostSl_HINDSIGHT ?? "",
      measurableFlags: causes.length > 0 ? causes.join("|") : "NORMAL_UNAVOIDABLE_NO_PREENTRY_FLAG",
      anyPreEntryFlag: preDetectable ? "YES" : "NO",
    };
  };
  const selTrades = execAll.filter((t) => t.isSelectedMonth === "YES");
  const lossRows8m = selTrades.filter((t) => t.netR < 0).map(buildForensicRow);
  const winRows8m = selTrades.filter((t) => t.netR > 0).map(buildForensicRow);
  writeCsv(path.join(OUT_DIR, "05_LOSING_TRADES_ANALYSIS.csv"), lossRows8m);
  writeCsv(path.join(OUT_DIR, "06_WINNING_TRADES_ANALYSIS.csv"), winRows8m);

  // 09_INDICATOR_ANALYSIS.csv (active indicators + win/loss distributions from ACTUAL V4_5_COMPOUNDER!)
  const calcDist = (label: string, tf: string, source: string, role: string, fn: (t: any, pr: any) => number | null, status = "ACTIVE_DEFAULT") => {
    const wVals: number[] = [], lVals: number[] = [];
    for (const t of execAll) {
      const v = fn(t, preById.get(t.tradeId) ?? {});
      if (v === null || !Number.isFinite(v)) continue;
      if (t.netR > 0) wVals.push(v);
      else if (t.netR < 0) lVals.push(v);
    }
    const mean = (a: number[]) => a.length ? round(a.reduce((s, x) => s + x, 0) / a.length, 3) : "";
    const med = (a: number[]) => { if (!a.length) return ""; const s = [...a].sort((x, y) => x - y); return round(s[Math.floor(s.length / 2)], 3); };
    return {
      indicator: label, timeframe: tf, sourceFile: source, status, role,
      winCount: wVals.length, lossCount: lVals.length,
      winMean: mean(wVals), lossMean: mean(lVals),
      winMedian: med(wVals), lossMedian: med(lVals),
    };
  };
  const indicatorRows = [
    calcDist("EMA(20) Distance (ATR signed)", "5m", "src/core/indicators.ts + v4-playbook-engine.ts", "Value zone & P2 score", (_t, p) => p.ema20DistAtrSigned !== "" ? Number(p.ema20DistAtrSigned) : null),
    calcDist("|EMA(20) Distance| (ATR abs)", "5m", "src/core/indicators.ts + v4-playbook-engine.ts", "Extension check", (_t, p) => p.ema20DistAtrAbs !== "" ? Number(p.ema20DistAtrAbs) : null),
    calcDist("ATR Ratio (fast/slow)", "15m/5m", "src/core/indicators.ts + regime-gate.ts", "Volatility gate & P6 score", (t) => Number(t.atrRatio)),
    calcDist("ADR(10) Used %", "1d", "src/core/indicators.ts + psychology-guard.ts", "ADR exhaustion gate (85%) & P6", (_t, p) => Number(p.adrUsedPct)),
    calcDist("Trigger Body Ratio", "5m", "src/core/indicators.ts + conviction.ts", "Candle confirmation & P4 score", (_t, p) => Number(p.bodyRatio)),
    calcDist("Trigger Bar Range (ATR)", "5m", "src/core/indicators.ts + psychology-guard.ts", "Climax gate (2.6 ATR)", (_t, p) => p.triggerBarRangeAtr !== "" ? Number(p.triggerBarRangeAtr) : null),
    calcDist("Dealing Range Position (20-bar)", "5m", "src/core/psychology-guard.ts + conviction.ts", "Premium/Discount & P2 score", (_t, p) => Number(p.dealingRangePos)),
    calcDist("Opposing Wall Space (Net R, engine)", "HTF Magnets", "src/core/v4-playbook-engine.ts", "Hard wall 0.25R & soft -8 penalty", (_t, p) => p.engineOpposingWallNetR !== "" ? Number(p.engineOpposingWallNetR) : null),
    calcDist("Corrected Opposing Space (R, shadow)", "Market Context", "src/core/market-context.ts", "Diagnostic room to opposing structure", (_t, p) => p.opposingSpaceR !== "" ? Number(p.opposingSpaceR) : null, "RESEARCH_SHADOW"),
    calcDist("Conviction Score (6-pillar)", "Decision", "src/core/conviction.ts", "Auto-approval (>=80 A+)", (t) => Number(t.convictionScore)),
    calcDist("Pillar 1: MTF Alignment (constant on P1)", "1h/15m", "src/core/conviction.ts", "30pt weight (0 variance on P1)", (_t, p) => Number(p.p1Mtf)),
    calcDist("Pillar 2: Value Zone", "5m", "src/core/conviction.ts", "0-20pt weight", (_t, p) => Number(p.p2Value)),
    calcDist("Pillar 3: Trap/Inducement (constant)", "5m", "src/core/conviction.ts", "15pt weight (0 variance)", (_t, p) => Number(p.p3Trap)),
    calcDist("Pillar 4: Candle Body & Entry", "5m", "src/core/conviction.ts", "0-15pt weight", (_t, p) => Number(p.p4Candle)),
    calcDist("Pillar 5: Target Realism (constant)", "5m", "src/core/conviction.ts", "10pt weight (1.25R always <=1.85R)", (_t, p) => Number(p.p5Target)),
    calcDist("Pillar 6: Psych & Regime", "5m/1d", "src/core/conviction.ts", "0-10pt weight", (_t, p) => Number(p.p6PsychRegime)),
    calcDist("Conviction Penalty (Soft Wall)", "HTF Magnets", "src/core/v4-playbook-engine.ts", "-8pt when magnet blocks path", (_t, p) => Number(p.convPen)),
    { indicator: "Market Behaviour (P3 Shadow)", timeframe: "15m/5m", sourceFile: "src/core/v4-playbook-engine.ts", status: "INACTIVE_IN_B0", role: "Disabled in V4_5_COMPOUNDER", winCount: 0, lossCount: 0, winMean: "", lossMean: "", winMedian: "", lossMedian: "" },
    { indicator: "Liquidity Trap Strict (C1/B7)", timeframe: "5m", sourceFile: "src/core/v4-playbook-engine.ts", status: "RESEARCH_ONLY_NOT_B0", role: "Disabled in V4_5_COMPOUNDER", winCount: 0, lossCount: 0, winMean: "", lossMean: "", winMedian: "", lossMedian: "" },
  ];
  writeCsv(path.join(OUT_DIR, "09_INDICATOR_ANALYSIS.csv"), indicatorRows);

  // 10_MARKET_REGIME_ANALYSIS.csv
  const regimeRows: any[] = [];
  const addGroup = (dim: string, keyFn: (t: any, p: any) => string) => {
    const groups = new Map<string, any[]>();
    for (const t of execAll) {
      const k = keyFn(t, preById.get(t.tradeId) ?? {});
      const arr = groups.get(k);
      if (arr) arr.push(t); else groups.set(k, [t]);
    }
    for (const [k, arr] of [...groups.entries()].sort()) {
      const s = summarizeSet(arr, k);
      const selArr = arr.filter((t) => t.isSelectedMonth === "YES");
      const ss = summarizeSet(selArr, k);
      regimeRows.push({
        dimension: dim,
        category: k,
        all_n: s.n, all_W: s.wins, all_L: s.losses, all_BE: s.flats,
        all_wrPct: s.wrPct, all_ci95Low: s.ci95Low, all_ci95High: s.ci95High,
        all_netR: s.netR, all_expR: s.expR, all_pf: s.pf,
        sel8m_n: ss.n, sel8m_W: ss.wins, sel8m_wrPct: ss.wrPct, sel8m_netR: ss.netR,
      });
    }
  };
  addGroup("PLAYBOOK", (t) => t.playbookId);
  addGroup("DIRECTION", (t) => t.direction);
  addGroup("PLAYBOOK_DIR", (t) => `${t.playbookId}_${t.direction}`);
  addGroup("REGIME", (t) => t.executionRegime);
  addGroup("SESSION", (t) => t.session);
  addGroup("H1_ALIGNMENT", (_t, p) => p.h1Alignment ?? "UNKNOWN");
  addGroup("M15_ALIGNMENT", (_t, p) => p.m15Alignment ?? "UNKNOWN");
  addGroup("DOMINANT_ALIGNMENT", (_t, p) => p.dominantAlignment ?? "UNKNOWN");
  addGroup("H1_STRUCT", (_t, p) => p.h1Struct ?? "UNKNOWN");
  addGroup("M15_STRUCT", (_t, p) => p.m15Struct ?? "UNKNOWN");
  addGroup("M5_STRUCT", (_t, p) => p.m5Struct ?? "UNKNOWN");
  addGroup("ENTRY_ZONE", (_t, p) => p.entryZone ?? "UNKNOWN");
  addGroup("SCORE_BUCKET", (t) => t.convictionScore >= 90 ? "90_PLUS" : "80_TO_89");
  addGroup("P1_SCORE_BUCKET", (t) => t.playbookId === "TREND_VALUE_PULLBACK" ? (t.convictionScore >= 90 ? "P1_90PLUS" : "P1_LT90") : "NON_P1");
  addGroup("YEAR", (t) => t.fillMonth.slice(0, 4));
  writeCsv(path.join(OUT_DIR, "10_MARKET_REGIME_ANALYSIS.csv"), regimeRows);

  // 11_LOW_VS_HIGH_MONTH_COMPARISON.csv (6 exact comparisons + monthly metrics)
  const monthMetric = (mk: string) => {
    const tr = execAll.filter((t) => t.fillMonth === mk);
    const subWr = (fn: (t: any) => boolean) => {
      const s = tr.filter(fn);
      return s.length ? round((s.filter((x) => x.netR > 0).length / s.length) * 100, 1) : null;
    };
    const mv = monthVol[mk];
    const mvs = tr.map((t) => movById.get(t.tradeId)).filter(Boolean);
    const p1 = tr.filter((t) => t.playbookId === "TREND_VALUE_PULLBACK");
    const p3 = tr.filter((t) => t.playbookId === "RANGE_SWEEP_REVERSION");
    const W = tr.filter((t) => t.netR > 0).length;
    return {
      month: mk, n: tr.length, wins: W, losses: tr.filter((t) => t.netR < 0).length,
      wrPct: tr.length ? round((W / tr.length) * 100, 2) : 0,
      netR: round(tr.reduce((s, t) => s + t.netR, 0), 2),
      trendSharePct: tr.length ? round((p1.length / tr.length) * 100, 1) : 0,
      rangeSharePct: tr.length ? round((p3.length / tr.length) * 100, 1) : 0,
      avgDailyRangeUsd: mv && mv.days ? round(mv.sumRangeUsd / mv.days, 2) : 0,
      avgDailyRangePct: mv && mv.days ? round(mv.sumRangePct / mv.days, 2) : 0,
      avgAtr5m: mv && mv.atrSamples ? round(mv.sumAtr5m / mv.atrSamples, 3) : 0,
      buyWrPct: subWr((t) => t.direction === "LONG"),
      sellWrPct: subWr((t) => t.direction === "SHORT"),
      londonWrPct: subWr((t) => t.session === "LONDON_OPEN" || t.session === "LONDON_MID"),
      nyWrPct: subWr((t) => t.session === "NY_LATE"),
      overlapWrPct: subWr((t) => t.session === "NY_OPEN_OVERLAP"),
      p1WrPct: subWr((t) => t.playbookId === "TREND_VALUE_PULLBACK"),
      p3WrPct: subWr((t) => t.playbookId === "RANGE_SWEEP_REVERSION"),
      avgBodyRatio: tr.length ? round(tr.reduce((s, t) => s + Number(preById.get(t.tradeId)?.bodyRatio ?? 0), 0) / tr.length, 3) : 0,
      avgMfeR: mvs.length ? round(mvs.reduce((s, x) => s + Number(x.mfeR), 0) / mvs.length, 3) : 0,
      avgMaeR: mvs.length ? round(mvs.reduce((s, x) => s + Number(x.maeR), 0) / mvs.length, 3) : 0,
      fullTpPct: tr.length ? round((tr.filter((t) => t.exitReason === "TP").length / tr.length) * 100, 1) : 0,
      slPct: tr.length ? round((tr.filter((t) => t.exitReason === "SL").length / tr.length) * 100, 1) : 0,
    };
  };
  const PAIRS = [
    ["COMPARISON_1_JAN25_VS_JAN26", "2025-01", "2026-01"],
    ["COMPARISON_2_FEB25_VS_FEB26", "2025-02", "2026-02"],
    ["COMPARISON_3_MAR26_VS_APR26", "2026-03", "2026-04"],
    ["COMPARISON_4_FEB25_VS_DEC26", "2025-02", "2026-12"],
    ["COMPARISON_5_APR26_VS_DEC26", "2026-04", "2026-12"],
    ["COMPARISON_6_AUG26_VS_DEC26", "2026-08", "2026-12"],
  ] as const;
  const compRows: any[] = [];
  for (const [cmpName, mA, mB] of PAIRS) {
    const a = monthMetric(mA);
    const b = monthMetric(mB);
    const zt = twoPropZTest(b.wins, b.n, a.wins, a.n);
    compRows.push({
      comparison: cmpName,
      monthA: mA, monthA_n: a.n, monthA_wrPct: a.wrPct, monthA_netR: a.netR,
      monthB: mB, monthB_n: b.n, monthB_wrPct: b.wrPct, monthB_netR: b.netR,
      diffWrPp_B_minus_A: zt.diffPp, zScore: zt.z, pValueTwoSided: zt.pApprox,
      a_trendPct: a.trendSharePct, b_trendPct: b.trendSharePct,
      a_dailyRangePct: a.avgDailyRangePct, b_dailyRangePct: b.avgDailyRangePct,
      a_buyWr: a.buyWrPct, b_buyWr: b.buyWrPct,
      a_sellWr: a.sellWrPct, b_sellWr: b.sellWrPct,
      a_p1Wr: a.p1WrPct, b_p1Wr: b.p1WrPct,
      a_p3Wr: a.p3WrPct, b_p3Wr: b.p3WrPct,
      a_londonWr: a.londonWrPct, b_londonWr: b.londonWrPct,
      a_overlapWr: a.overlapWrPct, b_overlapWr: b.overlapWrPct,
      a_avgMfeR: a.avgMfeR, b_avgMfeR: b.avgMfeR,
      a_avgMaeR: a.avgMaeR, b_avgMaeR: b.avgMaeR,
      a_fullTpPct: a.fullTpPct, b_fullTpPct: b.fullTpPct,
      a_slPct: a.slPct, b_slPct: b.slPct,
      a_avgBody: a.avgBodyRatio, b_avgBody: b.avgBodyRatio,
    });
  }
  writeCsv(path.join(OUT_DIR, "11_LOW_VS_HIGH_MONTH_COMPARISON.csv"), compRows);

  // Dataset SHA-256 live hash
  const sha = crypto.createHash("sha256").update(fs.readFileSync(ARCHIVE_PATH)).digest("hex");
  const allOverall = summarizeSet(execAll, "ALL_30_MONTHS");
  const sel8Overall = summarizeSet(selTrades, "SELECTED_8_MONTHS");
  const other22Overall = summarizeSet(execAll.filter((t) => t.isSelectedMonth === "NO"), "OTHER_22_MONTHS");

  // Shadow outcomes of rejected/missed groups
  const shadowSummary = (type: string) => {
    const sub = rejAll.filter((r) => r.recordType === type && (r.shadowOutcome === "WIN" || r.shadowOutcome === "LOSS" || r.shadowOutcome === "BREAKEVEN"));
    const w = sub.filter((r) => Number(r.shadowNetR) > 0).length;
    const ci = computeWilson95(w, sub.length);
    return {
      totalRows: rejAll.filter((r) => r.recordType === type).length,
      resolvedShadow: sub.length,
      wins: w,
      losses: sub.filter((r) => Number(r.shadowNetR) < 0).length,
      flats: sub.filter((r) => Number(r.shadowNetR) === 0).length,
      wrPct: sub.length ? round((w / sub.length) * 100, 2) : 0,
      ci95: [round(ci.lowPct, 2), round(ci.highPct, 2)],
      netR: round(sub.reduce((s, r) => s + Number(r.shadowNetR), 0), 2),
    };
  };

  // Cleanup temp win-*.json
  for (const w of WINDOWS) {
    const p = path.join(OUT_DIR, `win-${w.id}.json`);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  // 12_RESEARCH_MANIFEST.json
  const manifest = {
    generatedAtIso: new Date().toISOString(),
    strategyConfig: {
      browserDefault: "V4_5_COMPOUNDER (DeskDashboard.tsx:358)",
      apiDefaultWhenOmitted: "V4_MULTI_PLAYBOOK_5M (production-profiles.ts:557)",
      primaryResearchStrategy: "V4_5_COMPOUNDER (zero-cost canonical)",
      overridesUsed: makeZeroOverrides(resolveScalpProfile("XAUUSD", "V4_5_COMPOUNDER").overrides),
      browserEnableMacroNewsBlackoutNote: "DeskDashboard UI sends enableMacroNewsBlackout=true; canonical V4_5_COMPOUNDER profile leaves it undefined (false). Delta logged in newsDeltaByWindow.",
      newsDeltaByWindow: newsDeltaByWin,
    },
    zeroCostVerification: {
      costModel: ZERO_COST,
      costPresetRemoved: true,
      signalGateReferenceCostPresetRemoved: true,
      runtimeAsserted: true,
    },
    dataset: {
      path: "data/phase02b-candles.sqlite",
      table: "candles_cache",
      sha256: sha,
      forwardCutoffGuardIso: "2026-12-30T00:00:00.000Z",
      rowsFromDec30: 0,
      exported1mCandlesFor8MonthsPlusWarmup: exportedCandleCount,
      duplicateTimestampsInExport: dupInExport,
    },
    timeframes: ["1m (raw)", "5m (canonical MtfRingAggregator)", "15m (canonical MtfRingAggregator)", "1h (canonical MtfRingAggregator)", "4h (canonical MtfRingAggregator)", "1d (canonical MtfRingAggregator)"],
    selectedMonths: SELECTED_MONTHS,
    unavailableFields: ["institutionalOrderFlow", "exchangeLevel2Depth", "realBrokerSpreadHistory", "tickByTickIntrabarOrder"],
    totals: { allOverall, sel8Overall, other22Overall, totalRejectedOrSkippedRows: rejAll.length },
    shadowOutcomes: {
      OVERLAP_INFO: shadowSummary("OVERLAP_INFO"),
      PENDING_REVIEW: shadowSummary("PENDING_REVIEW"),
      UNFILLED_APPROVED: shadowSummary("UNFILLED_APPROVED"),
      AUTO_VETOED: shadowSummary("AUTO_VETOED"),
    },
    reproductionCommands: [
      "npx tsx scripts/eight-month-diagnosis.ts --window=2024",
      "npx tsx scripts/eight-month-diagnosis.ts --window=2025_H1",
      "npx tsx scripts/eight-month-diagnosis.ts --window=2026",
      "npx tsx scripts/eight-month-diagnosis.ts --merge",
    ],
  };
  fs.writeFileSync(path.join(OUT_DIR, "12_RESEARCH_MANIFEST.json"), JSON.stringify(manifest, null, 2));

  // Console summary for immediate inspection & report authoring
  console.log("=== 8-MONTH DIAGNOSIS EXPORT COMPLETE ===");
  console.log("ALL 30 MONTHS:", JSON.stringify(allOverall));
  console.log("SELECTED 8 MONTHS:", JSON.stringify(sel8Overall));
  console.log("OTHER 22 MONTHS:", JSON.stringify(other22Overall));
  console.log("RAW 1M EXPORTED:", exportedCandleCount, "DUPS:", dupInExport);
  console.log("SHADOW:", JSON.stringify(manifest.shadowOutcomes));
  console.log("NEWS DELTA:", JSON.stringify(newsDeltaByWin));
  console.log("8 MONTHS TABLE:");
  for (const m of SELECTED_MONTHS) {
    const r = monthlyRows.find((x) => x.month === m.month);
    console.log(`  ${m.month}: n=${r.executedTrades} (${r.wins}W/${r.losses}L/${r.breakevens}BE) WR=${r.winRatePct}% [prev=${m.prevWrPct}% ${m.prevWins}/${m.prevTrades}] NetR=${r.netR} PF=${r.profitFactor} DD=${r.maxDdR}R sig/d=${r.avgSignalsPerDay} fill/d=${r.avgExecPerDay}`);
  }
  console.log("COMPARISONS:");
  for (const c of compRows) {
    console.log(`  ${c.comparison}: ${c.monthA}=${c.monthA_wrPct}%(${c.monthA_n}) vs ${c.monthB}=${c.monthB_wrPct}%(${c.monthB_n}) diff=${c.diffWrPp_B_minus_A}pp z=${c.zScore} p=${c.pValueTwoSided}`);
  }
}

const arg = process.argv[2] ?? "";
if (arg.startsWith("--window=")) runWindow(arg.slice("--window=".length));
else if (arg === "--merge") buildAllExports();
else {
  console.error("Usage: tsx scripts/eight-month-diagnosis.ts --window=2024|2025_H1|2026 | --merge");
  process.exit(1);
}
