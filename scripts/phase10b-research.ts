// @ts-nocheck
/**
 * FINAGE DESK — PHASE 10B: Complete Trader Intelligence, Missed Opportunities
 * & Accuracy Improvement Research
 *
 * Strategy: Frozen browser default V4_5_COMPOUNDER (B0) — zero trading costs.
 * Data: Verified data/audit/eight-month-diagnosis/02_RAW_1M_CANDLES.csv (332,703 real 1m bars).
 * Strictly < 2026-12-30T00:00:00.000Z. Zero external APIs. Zero edits to src/.
 * Uses isolated research copy at /tmp/p10b_core (copied verbatim from src/core with
 * read-only candidate telemetry hook and research toggle flags).
 *
 * Outputs in data/audit/phase10b/:
 *   02_COMPLETE_OPPORTUNITY_FUNNEL.csv
 *   03_ALL_550_REJECTED_CANDIDATES.csv
 *   04_PENDING_AND_OVERLAP_ANALYSIS.csv
 *   05_INDIVIDUAL_RULE_TESTS.csv
 *   06_COMBINED_RULE_TESTS.csv
 *   07_WINNER_VS_LOSER_ANALYSIS.csv
 *   08_ENTRY_TIMING_DIAGNOSIS.csv
 *   09_SL_TP_DIAGNOSIS.csv
 *   10_CONVICTION_SCORE_AUDIT.csv
 *   11_P1_PLAYBOOK_ANALYSIS.csv
 *   12_P3_PLAYBOOK_ANALYSIS.csv
 *   13_MARKET_REGIME_ANALYSIS.csv
 *   14_MONTHLY_COMPARISON.csv
 *   15_MATCHED_TRADE_DIFFERENCES.csv
 *   19_RESEARCH_MANIFEST.json
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
// Import strictly from isolated /tmp/p10b_core so src/ remains 100% untouched
import { getCandleGeometry, getLatestAtr, getLatestEma } from "/tmp/p10b_core/indicators";
import { findCausalConfirmedPivots } from "/tmp/p10b_core/market-context";
import { resolveScalpProfile } from "/tmp/p10b_core/production-profiles";
import { analyzeMergedCandlesStartToEnd } from "/tmp/p10b_core/range-analyzer";
import { isXauMarketClosedUtc } from "/tmp/p10b_core/regime-gate";
import { MtfRingAggregator } from "/tmp/p10b_core/ring-buffer";
import { checkForcedFlatExit, computeWilson95 } from "/tmp/p10b_core/sim-helpers";
import { estimateRoundTripCost } from "/tmp/p10b_core/sweep-trigger";
import {
  TF_MS,
  type Candle,
  type CostModel,
  type DeskPsychologyConfig,
  type Direction,
  type StrategyExperimentConfig,
  type TradeDossier,
} from "/tmp/p10b_core/types";

declare global {
  var __P10B_FLAGS__: {
    disableStopWidth?: boolean;
    disableOpposingMagnet?: boolean;
    allowAllPending?: boolean;
  } | undefined;
  var __P10B_CANDIDATE_HOOK__: ((rec: CapturedCandidate) => void) | undefined;
}

interface CapturedCandidate {
  candidateId: string;
  dossierId: string;
  resolvedAt: number;
  armedAt: number;
  playbookId: string;
  direction: Direction;
  session: string;
  executionRegime: string;
  htfBias: string;
  atrRatio: number | null;
  magnetKind: string;
  magnetPrice: number | null;
  sweepExtreme: number;
  shiftLevel: number;
  status: string;
  reasonDetail: string;
  psychBlockReason: string;
  entry: number;
  entryType: "MARKET" | "LIMIT";
  rawStopLoss: number;
  stopLoss: number;
  target: number | null;
  grossRisk: number;
  trigAtr: number;
  minStopDist: number;
  maxStopDist: number;
  baseTargetR: number;
  netRR: number | null;
  bodyRatio: number;
  triggerBarRangeAtr: number;
  adrUsedPct: number | null;
  ema20DistAtr: number | null;
  dealingRangePos: number;
  opposingMagnetCount: number;
  nearestMagnetKind: string;
  nearestMagnetPrice: number | null;
  opposingWallDistNetR: number | null;
  mentalState: string;
  convictionScore: number | null;
  gradeReasons: string[];
  deskRec: string;
  setupGrade: string;
}

interface CausalClosedBar extends Candle {
  actualCloseTime: number;
  availableAt: number;
}

interface SwingSummary {
  state: "BULL" | "BEAR" | "MIXED" | "RANGE" | "INSUFFICIENT";
  bos: string;
  choch: string;
  hh: boolean;
  hl: boolean;
  lh: boolean;
  ll: boolean;
  lastHigh: number | null;
  lastLow: number | null;
}

const RAW_CSV_PATH = path.resolve("data/audit/eight-month-diagnosis/02_RAW_1M_CANDLES.csv");
const OLD_MON_CSV = path.resolve("data/audit/eight-month-diagnosis/01_MONTHLY_PERFORMANCE.csv");
const OLD_REJ_CSV = path.resolve("data/audit/eight-month-diagnosis/07_REJECTED_OPPORTUNITIES.csv");
const OUT_DIR = path.resolve("data/audit/phase10b");
const FORWARD_CUTOFF_MS = Date.parse("2026-12-30T00:00:00.000Z");

const TARGET_MONTHS = [
  "2025-01",
  "2025-02",
  "2026-01",
  "2026-02",
  "2026-03",
  "2026-04",
  "2026-08",
  "2026-12",
] as const;
const TARGET_SET = new Set<string>(TARGET_MONTHS);

const SEGMENTS: Array<{
  id: string;
  warmupIso: string;
  startIso: string;
  endIso: string;
  months: string[];
}> = [
  { id: "SEG_2025_JAN_FEB", warmupIso: "2024-12-08T00:00:00.000Z", startIso: "2025-01-01T00:00:00.000Z", endIso: "2025-02-28T23:59:59.999Z", months: ["2025-01", "2025-02"] },
  { id: "SEG_2026_JAN_APR", warmupIso: "2025-12-08T00:00:00.000Z", startIso: "2026-01-01T00:00:00.000Z", endIso: "2026-04-30T23:59:59.999Z", months: ["2026-01", "2026-02", "2026-03", "2026-04"] },
  { id: "SEG_2026_AUG", warmupIso: "2026-07-08T00:00:00.000Z", startIso: "2026-08-01T00:00:00.000Z", endIso: "2026-08-31T23:59:59.999Z", months: ["2026-08"] },
  { id: "SEG_2026_DEC", warmupIso: "2026-11-07T00:00:00.000Z", startIso: "2026-12-01T00:00:00.000Z", endIso: "2026-12-29T23:59:59.999Z", months: ["2026-12"] },
];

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

const BASE_PSYCH: DeskPsychologyConfig = {
  maxConsecutiveLosses: 2,
  dailyMaxLossR: 2.0,
  maxDailyTrades: 4,
  dailyProfitTargetStopR: 4.0,
  postLossCooldownMinutes: 45,
  postWinCooldownMinutes: 15,
  maxAdrConsumptionBeforeEntry: 0.85,
  maxDistanceFromEma20Atr: 1.65,
  maxTriggerBarRangeAtr: 2.6,
  fridayHardCutoffUtcHour: 17,
  dealingRangeLookbackBars: 20,
};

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

function parseCsvSimple(filePath: string): Array<Record<string, string>> {
  const text = fs.readFileSync(filePath, "utf8");
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) return [];
  const parseLine = (line: string): string[] => {
    const out: string[] = [];
    let cur = "", inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQ) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') inQ = false;
        else cur += ch;
      } else {
        if (ch === '"') inQ = true;
        else if (ch === ",") { out.push(cur); cur = ""; }
        else cur += ch;
      }
    }
    out.push(cur);
    return out;
  };
  const headers = parseLine(lines[0]);
  return lines.slice(1).map((ln) => {
    const vals = parseLine(ln);
    const obj: Record<string, string> = {};
    for (let i = 0; i < headers.length; i++) obj[headers[i]] = vals[i] ?? "";
    return obj;
  });
}

function assertZeroCost(): void {
  const est = estimateRoundTripCost("XAUUSD", 2500, ZERO_COST, 0, "MARKET");
  if (est.spread !== 0 || est.roundTripCost !== 0 || est.perSideSlippage !== 0) {
    throw new Error(`ZERO_COST_VIOLATION: ${JSON.stringify(est)}`);
  }
}

function makeB0Overrides(): StrategyExperimentConfig {
  const base = resolveScalpProfile("XAUUSD", "V4_5_COMPOUNDER").overrides;
  const copy: StrategyExperimentConfig = { ...base };
  delete copy.costPreset;
  delete copy.signalGateReferenceCostPreset;
  return copy;
}

function loadVerifiedRaw1m(): { bars: Candle[]; sha256: string } {
  const buf = fs.readFileSync(RAW_CSV_PATH);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  const lines = buf.toString("utf8").split(/\r?\n/);
  const byTime = new Map<number, Candle>();
  for (let i = 1; i < lines.length; i++) {
    const ln = lines[i];
    if (!ln) continue;
    const cols = ln.split(",");
    const t = Number(cols[0]);
    if (!Number.isFinite(t) || t >= FORWARD_CUTOFF_MS) continue;
    const o = Number(cols[2]), h = Number(cols[3]), l = Number(cols[4]), c = Number(cols[5]), v = Number(cols[6]);
    if (!Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c)) continue;
    byTime.set(t, { time: t, open: o, high: h, low: l, close: c, volume: Number.isFinite(v) ? v : 0, completeness: 1 });
  }
  const bars = [...byTime.values()].sort((a, b) => a.time - b.time);
  return { bars, sha256 };
}

function findBarIdxAtOrAfter(bars: readonly Candle[], targetMs: number): number {
  let lo = 0, hi = bars.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].time >= targetMs) { ans = mid; hi = mid - 1; } else { lo = mid + 1; }
  }
  return ans;
}

function findLastClosedBarIdxCausal(bars: readonly CausalClosedBar[], decisionTimeMs: number): number {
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

function computeCausalTfs(bars1m: readonly Candle[]): Record<"5m" | "15m" | "1h" | "4h" | "1d", CausalClosedBar[]> {
  const agg = new MtfRingAggregator(1_000_000);
  const out: Record<"5m" | "15m" | "1h" | "4h" | "1d", CausalClosedBar[]> = {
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
        out[tf].push({ ...c, actualCloseTime, availableAt });
      }
    }
  }
  return out;
}

function classifySwingStruct(
  candles: readonly Candle[],
  tf: "5m" | "15m" | "1h" | "4h" | "1d",
  decisionTimeMs: number
): SwingSummary {
  if (candles.length < 15) {
    return { state: "INSUFFICIENT", bos: "NONE", choch: "NONE", hh: false, hl: false, lh: false, ll: false, lastHigh: null, lastLow: null };
  }
  const slice = candles.length > 100 ? candles.slice(-100) : candles;
  const pivots = findCausalConfirmedPivots(slice, tf, 2, 2).filter((p) => p.confirmedAt <= decisionTimeMs);
  const highs = pivots.filter((p) => p.type === "HIGH");
  const lows = pivots.filter((p) => p.type === "LOW");
  if (highs.length < 2 || lows.length < 2) {
    return { state: "INSUFFICIENT", bos: "NONE", choch: "NONE", hh: false, hl: false, lh: false, ll: false, lastHigh: null, lastLow: null };
  }
  const h1 = highs[highs.length - 1].price, h0 = highs[highs.length - 2].price;
  const l1 = lows[lows.length - 1].price, l0 = lows[lows.length - 2].price;
  const hh = h1 > h0, hl = l1 > l0, lh = h1 < h0, ll = l1 < l0;
  const lastClose = slice[slice.length - 1].close;
  let state: SwingSummary["state"] = "RANGE";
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
  return { state, bos, choch, hh, hl, lh, ll, lastHigh: h1, lastLow: l1 };
}

function alignLabel(dir: Direction, st: string): string {
  if (st === "BULL") return dir === "LONG" ? "WITH" : "AGAINST";
  if (st === "BEAR") return dir === "SHORT" ? "WITH" : "AGAINST";
  if (st === "MIXED" || st === "RANGE") return "CONSOLIDATION";
  return "INSUFFICIENT";
}

function parsePillars(reasons: readonly string[]) {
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
    softMagPen: grab(/^(-?\d+)\s+Soft magnet warning/),
  };
}

function pfVal(rs: readonly number[]): number {
  let gp = 0, gl = 0;
  for (const r of rs) {
    if (r > 0) gp += r;
    else if (r < 0) gl += Math.abs(r);
  }
  return gl > 0 ? round(gp / gl, 2) : gp > 0 ? 99 : 0;
}

function simStats(trades: ReadonlyArray<{ netR: number; exitReason: string; day: string; month: string }>) {
  const n = trades.length;
  const W = trades.filter((t) => t.netR > 0).length;
  const L = trades.filter((t) => t.netR < 0).length;
  const BE = trades.filter((t) => t.netR === 0).length;
  const fullTp = trades.filter((t) => t.exitReason === "TP").length;
  const netR = round(trades.reduce((s, t) => s + t.netR, 0), 2);
  const pf = pfVal(trades.map((t) => t.netR));
  let eq = 1, peakEq = 1, maxDdEq = 0, cumR = 0, peakR = 0, maxDdR = 0, curCL = 0, maxCL = 0;
  for (const t of trades) {
    cumR += t.netR;
    if (cumR > peakR) peakR = cumR;
    if (peakR - cumR > maxDdR) maxDdR = peakR - cumR;
    eq *= 1 + (t.netR * 0.25) / 100;
    if (eq > peakEq) peakEq = eq;
    const dd = peakEq > 0 ? ((peakEq - eq) / peakEq) * 100 : 0;
    if (dd > maxDdEq) maxDdEq = dd;
    if (t.netR < 0) { curCL++; if (curCL > maxCL) maxCL = curCL; }
    else if (t.netR > 0) curCL = 0;
  }
  const ci = computeWilson95(W, n);
  const byMonth = new Map<string, number>();
  for (const t of trades) byMonth.set(t.month, (byMonth.get(t.month) ?? 0) + t.netR);
  const posMonths = TARGET_MONTHS.filter((m) => (byMonth.get(m) ?? 0) > 0).length;
  const exDec = trades.filter((t) => t.month !== "2026-12");
  const exDecW = exDec.filter((t) => t.netR > 0).length;
  const exDecNetR = round(exDec.reduce((s, t) => s + t.netR, 0), 2);
  const exDecPf = pfVal(exDec.map((t) => t.netR));
  const lomoRs = TARGET_MONTHS.map((m) => round(trades.filter((t) => t.month !== m).reduce((s, t) => s + t.netR, 0), 2));
  const byDay = new Map<string, number>();
  for (const t of trades) byDay.set(t.day, (byDay.get(t.day) ?? 0) + 1);
  const d3to5 = [...byDay.values()].filter((c) => c >= 3 && c <= 5).length;
  return {
    n, W, L, BE,
    wrPct: n ? round((W / n) * 100, 2) : 0,
    fullTpPct: n ? round((fullTp / n) * 100, 2) : 0,
    netR,
    expR: n ? round(netR / n, 4) : 0,
    pf,
    maxDdR: round(maxDdR, 2),
    maxDdEqPct: round(maxDdEq, 2),
    maxCL,
    ciLow: round(ci.lowPct, 2),
    ciHigh: round(ci.highPct, 2),
    posMonths,
    d3to5,
    exDecN: exDec.length,
    exDecW,
    exDecWr: exDec.length ? round((exDecW / exDec.length) * 100, 2) : 0,
    exDecNetR,
    exDecPf,
    lomoMinNetR: Math.min(...lomoRs),
    lomoMaxNetR: Math.max(...lomoRs),
  };
}

// Deterministic mulberry32 PRNG for reproducible trading-day block bootstrap
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function blockBootstrapDiffP(
  baseTrades: ReadonlyArray<{ day: string; netR: number }>,
  expTrades: ReadonlyArray<{ day: string; netR: number }>,
  allDays: readonly string[],
  iters = 2000
): { meanDiffR: number; ciLowR: number; ciHighR: number; twoSidedP: number } {
  const bMap = new Map<string, number>();
  const eMap = new Map<string, number>();
  for (const t of baseTrades) bMap.set(t.day, (bMap.get(t.day) ?? 0) + t.netR);
  for (const t of expTrades) eMap.set(t.day, (eMap.get(t.day) ?? 0) + t.netR);
  const diffs = allDays.map((d) => (eMap.get(d) ?? 0) - (bMap.get(d) ?? 0));
  const obs = diffs.reduce((s, x) => s + x, 0);
  if (diffs.every((x) => Math.abs(x) < 1e-9)) return { meanDiffR: 0, ciLowR: 0, ciHighR: 0, twoSidedP: 1 };
  const rng = mulberry32(10_10_2026);
  const samples = new Array<number>(iters);
  const nD = diffs.length;
  let ge0 = 0, le0 = 0;
  for (let b = 0; b < iters; b++) {
    let sum = 0;
    for (let i = 0; i < nD; i++) sum += diffs[Math.floor(rng() * nD)];
    samples[b] = sum;
    if (sum >= 0) ge0++;
    if (sum <= 0) le0++;
  }
  samples.sort((a, b) => a - b);
  const twoSidedP = round(Math.min(1, 2 * Math.min(ge0 / iters, le0 / iters)), 4);
  return {
    meanDiffR: round(obs, 2),
    ciLowR: round(samples[Math.floor(0.025 * iters)], 2),
    ciHighR: round(samples[Math.floor(0.975 * iters)], 2),
    twoSidedP,
  };
}

function twoPropZ(w1: number, n1: number, w2: number, n2: number): { diffPp: number; z: number; p: number } {
  if (n1 === 0 || n2 === 0) return { diffPp: 0, z: 0, p: 1 };
  const p1 = w1 / n1, p2 = w2 / n2;
  const pp = (w1 + w2) / (n1 + n2);
  const se = Math.sqrt(pp * (1 - pp) * (1 / n1 + 1 / n2));
  const z = se > 0 ? (p1 - p2) / se : 0;
  const az = Math.abs(z);
  const t = 1 / (1 + 0.2316419 * az);
  const poly = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const p = Math.min(1, 2 * (1 / Math.sqrt(2 * Math.PI)) * Math.exp(-0.5 * az * az) * poly);
  return { diffPp: round((p1 - p2) * 100, 2), z: round(z, 3), p: round(p, 4) };
}

interface SimOutcome {
  status: "WIN" | "LOSS" | "BREAKEVEN" | "UNAVAILABLE";
  reason: string;
  fillTimeMs: number | null;
  fillPrice: number | null;
  exitTimeMs: number | null;
  exitPrice: number | null;
  exitReason: string;
  netR: number | null;
  mfeR: number;
  maeR: number;
  holdMinutes: number;
  sameBarAmbiguity: boolean;
  missingBarsInHold: number;
}

/**
 * Isolated causal 1m trade path simulator (zero-cost, exact next-open fill,
 * DST daily/Friday rollover flat exits matching production V4_5_COMPOUNDER).
 */
function simulateIsolatedCandidate(params: {
  bars1m: readonly Candle[];
  decisionCloseMs: number;
  direction: Direction;
  intendedEntry: number;
  stopLoss: number;
  target: number | null;
  trigAtr: number;
  overrides: StrategyExperimentConfig;
  entryType: "MARKET" | "LIMIT";
}): SimOutcome {
  const { bars1m, decisionCloseMs, direction, intendedEntry, stopLoss, target, trigAtr, overrides, entryType } = params;
  if (target === null || !Number.isFinite(stopLoss) || !Number.isFinite(target) || !Number.isFinite(intendedEntry)) {
    return { status: "UNAVAILABLE", reason: "MISSING_SL_OR_TP", fillTimeMs: null, fillPrice: null, exitTimeMs: null, exitPrice: null, exitReason: "UNAVAILABLE", netR: null, mfeR: 0, maeR: 0, holdMinutes: 0, sameBarAmbiguity: false, missingBarsInHold: 0 };
  }
  const isLong = direction === "LONG";
  const rawRisk = isLong ? intendedEntry - stopLoss : stopLoss - intendedEntry;
  const rawRew = isLong ? target - intendedEntry : intendedEntry - target;
  if (rawRisk <= 0 || rawRew <= 0) {
    return { status: "UNAVAILABLE", reason: "INVALID_SL_TP_GEOMETRY", fillTimeMs: null, fillPrice: null, exitTimeMs: null, exitPrice: null, exitReason: "UNAVAILABLE", netR: null, mfeR: 0, maeR: 0, holdMinutes: 0, sameBarAmbiguity: false, missingBarsInHold: 0 };
  }
  const startIdx = findBarIdxAtOrAfter(bars1m, decisionCloseMs + 1);
  if (startIdx < 0) {
    return { status: "UNAVAILABLE", reason: "NO_SUBSEQUENT_BAR", fillTimeMs: null, fillPrice: null, exitTimeMs: null, exitPrice: null, exitReason: "UNAVAILABLE", netR: null, mfeR: 0, maeR: 0, holdMinutes: 0, sameBarAmbiguity: false, missingBarsInHold: 0 };
  }
  const maxAdverseGap = 0.35 * Math.max(trigAtr, 0.01);
  let fillIdx = -1, fillPrice = 0, fillTimeMs = 0;
  if (entryType === "MARKET") {
    const b = bars1m[startIdx];
    const gap = isLong ? b.open - intendedEntry : intendedEntry - b.open;
    if (gap > maxAdverseGap && b.time - decisionCloseMs <= 5 * 60_000) {
      return { status: "UNAVAILABLE", reason: "EXCESSIVE_OPEN_GAP", fillTimeMs: null, fillPrice: null, exitTimeMs: null, exitPrice: null, exitReason: "UNFILLED_GAP", netR: null, mfeR: 0, maeR: 0, holdMinutes: 0, sameBarAmbiguity: false, missingBarsInHold: 0 };
    }
    fillIdx = startIdx;
    fillPrice = b.open;
    fillTimeMs = b.time;
  } else {
    const expMs = decisionCloseMs + 15 * 60_000;
    for (let i = startIdx; i < bars1m.length && bars1m[i].time <= expMs; i++) {
      const b = bars1m[i];
      if (isLong ? b.low <= intendedEntry : b.high >= intendedEntry) {
        fillIdx = i;
        fillPrice = intendedEntry;
        fillTimeMs = b.time;
        break;
      }
    }
    if (fillIdx < 0) {
      return { status: "UNAVAILABLE", reason: "LIMIT_EXPIRED", fillTimeMs: null, fillPrice: null, exitTimeMs: null, exitPrice: null, exitReason: "UNFILLED_EXPIRED", netR: null, mfeR: 0, maeR: 0, holdMinutes: 0, sameBarAmbiguity: false, missingBarsInHold: 0 };
    }
  }
  const risk = isLong ? fillPrice - stopLoss : stopLoss - fillPrice;
  if (risk <= 0) {
    return { status: "UNAVAILABLE", reason: "FILLED_BEYOND_STOP", fillTimeMs, fillPrice, exitTimeMs: null, exitPrice: null, exitReason: "INVALID_FILL_STOP", netR: null, mfeR: 0, maeR: 0, holdMinutes: 0, sameBarAmbiguity: false, missingBarsInHold: 0 };
  }
  let mfeR = 0, maeR = 0, sameBarAmb = false, miss = 0, prevT = fillTimeMs;
  const maxHoldMs = 24 * 60 * 60_000;
  for (let i = fillIdx; i < bars1m.length; i++) {
    const b = bars1m[i];
    if (i > fillIdx && b.time - prevT > 60_000 && !isXauMarketClosedUtc(prevT + 60_000)) {
      miss += Math.round((b.time - prevT) / 60_000) - 1;
    }
    prevT = b.time;
    const fav = (isLong ? b.high - fillPrice : fillPrice - b.low) / risk;
    const adv = (isLong ? fillPrice - b.low : b.high - fillPrice) / risk;
    if (fav > mfeR) mfeR = fav;
    if (adv > maeR) maeR = adv;

    const hitSl = isLong ? b.low <= stopLoss : b.high >= stopLoss;
    const hitTp = isLong ? b.high >= target : b.low <= target;
    if (hitSl && hitTp) sameBarAmb = true;
    if (hitSl) {
      const gapPx = isLong ? Math.min(b.open, stopLoss) : Math.max(b.open, stopLoss);
      const netR = round((isLong ? gapPx - fillPrice : fillPrice - gapPx) / risk, 4);
      return { status: netR < 0 ? "LOSS" : netR > 0 ? "WIN" : "BREAKEVEN", reason: "OK", fillTimeMs, fillPrice: round(fillPrice, 2), exitTimeMs: b.time, exitPrice: round(gapPx, 2), exitReason: "SL", netR, mfeR: round(mfeR, 3), maeR: round(maeR, 3), holdMinutes: Math.max(0, Math.round((b.time - fillTimeMs) / 60_000)), sameBarAmbiguity: sameBarAmb, missingBarsInHold: miss };
    }
    if (hitTp) {
      const netR = round((isLong ? target - fillPrice : fillPrice - target) / risk, 4);
      return { status: netR > 0 ? "WIN" : netR < 0 ? "LOSS" : "BREAKEVEN", reason: "OK", fillTimeMs, fillPrice: round(fillPrice, 2), exitTimeMs: b.time, exitPrice: round(target, 2), exitReason: "TP", netR, mfeR: round(mfeR, 3), maeR: round(maeR, 3), holdMinutes: Math.max(0, Math.round((b.time - fillTimeMs) / 60_000)), sameBarAmbiguity: sameBarAmb, missingBarsInHold: miss };
    }
    const flat = checkForcedFlatExit(b.time, "XAUUSD", overrides);
    if (flat || b.time - fillTimeMs >= maxHoldMs) {
      const netR = round((isLong ? b.close - fillPrice : fillPrice - b.close) / risk, 4);
      return { status: netR > 0 ? "WIN" : netR < 0 ? "LOSS" : "BREAKEVEN", reason: "OK", fillTimeMs, fillPrice: round(fillPrice, 2), exitTimeMs: b.time, exitPrice: round(b.close, 2), exitReason: flat ? "ROLLOVER_FLAT" : "TIME_EXIT", netR, mfeR: round(mfeR, 3), maeR: round(maeR, 3), holdMinutes: Math.max(0, Math.round((b.time - fillTimeMs) / 60_000)), sameBarAmbiguity: sameBarAmb, missingBarsInHold: miss };
    }
  }
  return { status: "UNAVAILABLE", reason: "END_OF_DATA_CENSORED", fillTimeMs, fillPrice: round(fillPrice, 2), exitTimeMs: null, exitPrice: null, exitReason: "CENSORED", netR: null, mfeR: round(mfeR, 3), maeR: round(maeR, 3), holdMinutes: 0, sameBarAmbiguity: sameBarAmb, missingBarsInHold: miss };
}

/**
 * Compute detailed 1m post-fill timing path & post-SL recovery metrics for executed trades.
 */
function analyze1mPath(params: {
  bars1m: readonly Candle[];
  fillTimeMs: number;
  fillPrice: number;
  stopLoss: number;
  target: number;
  direction: Direction;
  exitTimeMs: number;
  exitReason: string;
}) {
  const { bars1m, fillTimeMs, fillPrice, stopLoss, target, direction, exitTimeMs, exitReason } = params;
  const isLong = direction === "LONG";
  const risk = isLong ? fillPrice - stopLoss : stopLoss - fillPrice;
  const fIdx = findBarIdxAtOrAfter(bars1m, fillTimeMs);
  if (fIdx < 0 || risk <= 0) return null;

  const horizons = [1, 3, 5, 10, 15, 30, 60];
  const rAt: Record<number, number | ""> = {};
  for (const h of horizons) rAt[h] = "";

  let first025: "WIN" | "LOSS" | "NEITHER" = "NEITHER";
  let first050: "WIN" | "LOSS" | "NEITHER" = "NEITHER";
  let first100: "WIN" | "LOSS" | "NEITHER" = "NEITHER";
  let mfeBeforeExit = 0, maeBeforeExit = 0;
  let reached050BeforeExit = false, reached100BeforeExit = false, dipped050BeforeExit = false;
  let sameBarAmbiguity = false;
  let missInHold = 0;
  let prevT = fillTimeMs;

  // Walk through full session end (22:00 UTC) for post-SL recovery check
  const fillDayStart = Math.floor(fillTimeMs / 86_400_000) * 86_400_000;
  const sessionEndMs = fillDayStart + 21 * 3_600_000; // 21:00 UTC before rollover
  let tpAfterSlSameSession = false;
  let movedBeyondSlAfterSl = false;

  for (let i = fIdx; i < bars1m.length; i++) {
    const b = bars1m[i];
    if (b.time > Math.max(exitTimeMs, sessionEndMs) && b.time > fillTimeMs + 60 * 60_000) break;
    const elapsedMin = Math.round((b.time - fillTimeMs) / 60_000);
    const fav = (isLong ? b.high - fillPrice : fillPrice - b.low) / risk;
    const adv = (isLong ? fillPrice - b.low : b.high - fillPrice) / risk;
    const clsR = (isLong ? b.close - fillPrice : fillPrice - b.close) / risk;

    if (elapsedMin >= 0 && horizons.includes(elapsedMin) && rAt[elapsedMin] === "") {
      rAt[elapsedMin] = round(clsR, 3);
    }

    if (b.time <= exitTimeMs) {
      if (i > fIdx && b.time - prevT > 60_000 && !isXauMarketClosedUtc(prevT + 60_000)) {
        missInHold += Math.round((b.time - prevT) / 60_000) - 1;
      }
      prevT = b.time;
      if (fav > mfeBeforeExit) mfeBeforeExit = fav;
      if (adv > maeBeforeExit) maeBeforeExit = adv;
      if (fav >= 0.5) reached050BeforeExit = true;
      if (fav >= 1.0) reached100BeforeExit = true;
      if (adv >= 0.5) dipped050BeforeExit = true;
      if (first025 === "NEITHER") {
        if (fav >= 0.25 && adv >= 0.25) sameBarAmbiguity = true;
        else if (fav >= 0.25) first025 = "WIN";
        else if (adv >= 0.25) first025 = "LOSS";
      }
      if (first050 === "NEITHER") {
        if (fav >= 0.5 && adv >= 0.5) sameBarAmbiguity = true;
        else if (fav >= 0.5) first050 = "WIN";
        else if (adv >= 0.5) first050 = "LOSS";
      }
      if (first100 === "NEITHER") {
        if (fav >= 1.0 && adv >= 1.0) sameBarAmbiguity = true;
        else if (fav >= 1.0) first100 = "WIN";
        else if (adv >= 1.0) first100 = "LOSS";
      }
    } else if (exitReason === "SL" && b.time <= sessionEndMs) {
      if (isLong ? b.high >= target : b.low <= target) tpAfterSlSameSession = true;
      if (isLong ? b.low < stopLoss - 0.1 * risk : b.high > stopLoss + 0.1 * risk) movedBeyondSlAfterSl = true;
    }
  }

  return {
    rAt1m: rAt[1], rAt3m: rAt[3], rAt5m: rAt[5], rAt10m: rAt[10], rAt15m: rAt[15], rAt30m: rAt[30], rAt60m: rAt[60],
    first025, first050, first100,
    mfeR: round(mfeBeforeExit, 3),
    maeR: round(maeBeforeExit, 3),
    reached050BeforeExit,
    reached100BeforeExit,
    dipped050BeforeExit,
    sameBarAmbiguity,
    missInHold,
    tpAfterSlSameSession,
    movedBeyondSlAfterSl,
  };
}

interface ExperimentSpec {
  id: string;
  group: "BASELINE" | "SINGLE_RULE" | "COMBINED_ABCD" | "DIAGNOSTIC_GROUP";
  label: string;
  factors: string; // e.g. A=OFF,B=ON,C=ON,D=ON
  disableStopWidth?: boolean;
  disableOpposingMagnet?: boolean;
  allowAllPending?: boolean;
  allowOverlap?: boolean;
  psychOverrides?: Partial<DeskPsychologyConfig>;
  isDiagnosticUpperBound?: boolean;
}

interface ExecutedTradeLite {
  id: string;
  segmentId: string;
  month: string;
  day: string;
  decisionTimeMs: number;
  fillTimeMs: number;
  exitTimeMs: number;
  direction: Direction;
  playbookId: string;
  fillPrice: number;
  stopLoss: number;
  takeProfit: number;
  exitReason: string;
  netR: number;
  dossier: TradeDossier;
}

interface RunResult {
  spec: ExperimentSpec;
  detected: number;
  rejected: number;
  generated: number;
  pending: number;
  overlapping: number;
  trades: ExecutedTradeLite[];
  eligibleDays: string[];
  signalsByDay: Map<string, number>;
  execByDay: Map<string, number>;
}

function buildIndividualSpecs(): ExperimentSpec[] {
  return [
    { id: "B0_BASELINE", group: "BASELINE", label: "Frozen B0 Baseline", factors: "A=ON,B=ON,C=ON,D=ON" },
    { id: "R01_NO_STOP_WIDTH", group: "SINGLE_RULE", label: "Disable Stop-Width Gate (max 2.4x ATR)", factors: "A=ON,B=OFF,C=ON,D=ON", disableStopWidth: true },
    { id: "R02_NO_ADR_GATE", group: "SINGLE_RULE", label: "Disable ADR Exhaustion Gate (85%)", factors: "A=OFF,B=ON,C=ON,D=ON", psychOverrides: { maxAdrConsumptionBeforeEntry: 999 } },
    { id: "R03_NO_OPPOSING_MAGNET", group: "SINGLE_RULE", label: "Disable Opposing Liquidity Magnet Gate", factors: "A=ON,B=ON,C=OFF,D=ON", disableOpposingMagnet: true },
    { id: "R04_NO_CONSEC_LOSS_LOCK", group: "SINGLE_RULE", label: "Disable Consecutive Loss Tilt Lock (2)", factors: "A=ON,B=ON,C=ON,D=ON", psychOverrides: { maxConsecutiveLosses: 999 } },
    { id: "R05_NO_POST_LOSS_COOLDOWN", group: "SINGLE_RULE", label: "Disable Post-Loss Cooldown (45m)", factors: "A=ON,B=ON,C=ON,D=ON", psychOverrides: { postLossCooldownMinutes: 0 } },
    { id: "R06_NO_DAILY_TRADE_CAP", group: "SINGLE_RULE", label: "Disable Max Daily Trades Cap (4)", factors: "A=ON,B=ON,C=ON,D=ON", psychOverrides: { maxDailyTrades: 999 } },
    { id: "R07_NO_POST_WIN_COOLDOWN", group: "SINGLE_RULE", label: "Disable Post-Win Cooldown (15m)", factors: "A=ON,B=ON,C=ON,D=ON", psychOverrides: { postWinCooldownMinutes: 0 } },
    { id: "R08_NO_EMA_CHASE", group: "SINGLE_RULE", label: "Disable Overextended EMA20 Chase Gate (1.65 ATR)", factors: "A=ON,B=ON,C=ON,D=OFF", psychOverrides: { maxDistanceFromEma20Atr: 999 } },
    { id: "R09_NO_DAILY_PROFIT_PROTECT", group: "SINGLE_RULE", label: "Disable Daily Profit Protect (+4R)", factors: "A=ON,B=ON,C=ON,D=ON", psychOverrides: { dailyProfitTargetStopR: 999 } },
    { id: "R10_ALLOW_PENDING", group: "SINGLE_RULE", label: "Approve Pending High-ATR / Grade A-B Signals", factors: "A=ON,B=ON,C=ON,D=ON", allowAllPending: true },
    { id: "R11_ALLOW_OVERLAP", group: "SINGLE_RULE", label: "Allow Concurrent Overlapping Positions", factors: "A=ON,B=ON,C=ON,D=ON", allowOverlap: true },
  ];
}
const individualSpecsEarly = () => buildIndividualSpecs().slice(1, 7);
const individualSpecsLate = () => buildIndividualSpecs().slice(7);

function buildCombinedSpecs(): ExperimentSpec[] {
  const out: ExperimentSpec[] = [];
  for (let mask = 0; mask < 16; mask++) {
    const aOff = Boolean(mask & 1);
    const bOff = Boolean(mask & 2);
    const cOff = Boolean(mask & 4);
    const dOff = Boolean(mask & 8);
    const id = `ABCD_${aOff ? "0" : "1"}${bOff ? "0" : "1"}${cOff ? "0" : "1"}${dOff ? "0" : "1"}`;
    const offList = [aOff ? "ADR" : "", bOff ? "STOP" : "", cOff ? "MAG" : "", dOff ? "EMA" : ""].filter(Boolean);
    out.push({
      id,
      group: "COMBINED_ABCD",
      label: offList.length === 0 ? "All A,B,C,D ON (= Baseline)" : `OFF: ${offList.join("+")}`,
      factors: `A=${aOff ? "OFF" : "ON"},B=${bOff ? "OFF" : "ON"},C=${cOff ? "OFF" : "ON"},D=${dOff ? "OFF" : "ON"}`,
      disableStopWidth: bOff,
      disableOpposingMagnet: cOff,
      psychOverrides: {
        ...(aOff ? { maxAdrConsumptionBeforeEntry: 999 } : {}),
        ...(dOff ? { maxDistanceFromEma20Atr: 999 } : {}),
      },
    });
  }
  out.push(
    { id: "G1_NO_COOLDOWNS", group: "DIAGNOSTIC_GROUP", label: "G1: Disable All Cooldowns (R05+R07)", factors: "R05+R07 OFF", psychOverrides: { postLossCooldownMinutes: 0, postWinCooldownMinutes: 0 } },
    { id: "G2_NO_PSYCH_GUARDS", group: "DIAGNOSTIC_GROUP", label: "G2: Disable All Psych Gates (R02+R04+R05+R06+R07+R08+R09)", factors: "PSYCH OFF (DD=-2R kept)", psychOverrides: { maxAdrConsumptionBeforeEntry: 999, maxConsecutiveLosses: 999, postLossCooldownMinutes: 0, maxDailyTrades: 999, postWinCooldownMinutes: 0, maxDistanceFromEma20Atr: 999, dailyProfitTargetStopR: 999 } },
    { id: "G3_PENDING_RELAXED", group: "DIAGNOSTIC_GROUP", label: "G3: Pending Approval Policy Relaxed (non-VETO)", factors: "R10 OFF", allowAllPending: true },
    { id: "G4_OVERLAP_RELAXED", group: "DIAGNOSTIC_GROUP", label: "G4: Overlap Mutex Relaxed (Multi-Slot)", factors: "R11 OFF", allowOverlap: true },
    { id: "G5_NO_SELECTION_GATES", group: "DIAGNOSTIC_GROUP", label: "G5: All Selection Gates Off (A+B+C+D)", factors: "A+B+C+D OFF", disableStopWidth: true, disableOpposingMagnet: true, psychOverrides: { maxAdrConsumptionBeforeEntry: 999, maxDistanceFromEma20Atr: 999 } },
    { id: "G6_DIAGNOSTIC_UPPER_BOUND", group: "DIAGNOSTIC_GROUP", label: "G6: DIAGNOSTIC ONLY — All Rejections/Pending/Overlap OFF", factors: "ALL OFF (UPPER BOUND)", disableStopWidth: true, disableOpposingMagnet: true, allowAllPending: true, allowOverlap: true, isDiagnosticUpperBound: true, psychOverrides: { maxAdrConsumptionBeforeEntry: 999, maxConsecutiveLosses: 999, postLossCooldownMinutes: 0, maxDailyTrades: 999, postWinCooldownMinutes: 0, maxDistanceFromEma20Atr: 999, dailyProfitTargetStopR: 999, dailyMaxLossR: 999 } },
  );
  return out;
}
function getBatchCombinedSpecs(batch: string): ExperimentSpec[] {
  const all = buildCombinedSpecs();
  if (batch === "abcd1") return all.slice(0, 8);
  if (batch === "abcd2") return all.slice(8, 16);
  return all.slice(16);
}

async function main() {
  const tStart = Date.now();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  assertZeroCost();

  console.log("Loading verified 02_RAW_1M_CANDLES.csv...");
  const { bars: allBars, sha256: rawSha256 } = loadVerifiedRaw1m();
  console.log(`Loaded ${allBars.length} unique real 1m bars (sha256=${rawSha256.slice(0, 12)}...)`);

  // Read prior verified monthly & rejected reference files for strict reconciliation
  const oldMonthly = parseCsvSimple(OLD_MON_CSV).filter((r) => TARGET_SET.has(r.month));
  const oldRej = parseCsvSimple(OLD_REJ_CSV).filter((r) => TARGET_SET.has(r.decisionMonth));
  const oldMonthlyMap = new Map(oldMonthly.map((r) => [r.month, r]));

  // Pre-slice the 4 continuous segments & pre-compute causal MTF aggregations ONCE (bounded memory!)
  const segData = SEGMENTS.map((seg) => {
    const wMs = Date.parse(seg.warmupIso);
    const sMs = Date.parse(seg.startIso);
    const eMs = Date.parse(seg.endIso);
    const bars = allBars.filter((b) => b.time >= wMs && b.time <= eMs);
    const tfs = computeCausalTfs(bars);
    // Compute eligible trading days matching original 01_MONTHLY_PERFORMANCE.csv (weekdays with >=1 market-open bar in session)
    const dayBarSet = new Set<string>();
    for (const b of bars) {
      if (b.time < sMs || b.time > eMs) continue;
      if (isXauMarketClosedUtc(b.time, b)) continue;
      const d = new Date(b.time);
      const dow = d.getUTCDay();
      if (dow === 0 || dow === 6) continue;
      const hhmm = d.getUTCHours() * 60 + d.getUTCMinutes();
      if (hhmm >= 6 * 60 + 30 && hhmm < 17 * 60 + 30) dayBarSet.add(utcDay(b.time));
    }
    // Reconcile against session days with any real bar inside analysis window
    const eligibleDays = [...dayBarSet].sort();
    console.log(`[${seg.id}] bars=${bars.length} eligDays=${eligibleDays.length}`);
    return { ...seg, sMs, eMs, bars, tfs, eligibleDays };
  });

  const allEligibleDays = segData.flatMap((s) => s.eligibleDays).sort();
  console.log(`Total eligible session days across 8 target months: ${allEligibleDays.length}`);

  const baseOverrides = makeB0Overrides();
  const basePolicy = baseOverrides.autoApprovePolicy!;

  // Helper to run ONE full chronological experiment across all 4 continuous segments
  const runExperiment = (spec: ExperimentSpec, captureCandidates = false): { run: RunResult; captured: CapturedCandidate[]; allSignals: Map<string, { d: TradeDossier; segIdx: number; phys: any }> } => {
    const captured: CapturedCandidate[] = [];
    const seenCand = new Set<string>();
    globalThis.__P10B_FLAGS__ = {
      disableStopWidth: Boolean(spec.disableStopWidth),
      disableOpposingMagnet: Boolean(spec.disableOpposingMagnet),
      allowAllPending: Boolean(spec.allowAllPending),
    };
    globalThis.__P10B_CANDIDATE_HOOK__ = captureCandidates
      ? (rec) => {
          if (rec.resolvedAt < Date.parse("2025-01-01T00:00:00.000Z")) return;
          if (!TARGET_SET.has(utcMonth(rec.resolvedAt))) return;
          const k = `${rec.candidateId}|${rec.status}`;
          if (!seenCand.has(k)) {
            seenCand.add(k);
            captured.push(rec);
          }
        }
      : undefined;

    const overrides: StrategyExperimentConfig = {
      ...baseOverrides,
      ...(spec.psychOverrides
        ? { psychologyConfig: { ...BASE_PSYCH, ...spec.psychOverrides } }
        : { psychologyConfig: { ...BASE_PSYCH } }),
    };

    let detected = 0, rejected = 0, generated = 0, pending = 0, overlapping = 0;
    const trades: ExecutedTradeLite[] = [];
    const signalsByDay = new Map<string, number>();
    const execByDay = new Map<string, number>();
    const allSignals = new Map<string, { d: TradeDossier; segIdx: number; phys: any }>();

    for (let segIdx = 0; segIdx < segData.length; segIdx++) {
      const seg = segData[segIdx];
      const res = analyzeMergedCandlesStartToEnd({
        instrument: "XAUUSD",
        mode: "SCALP",
        candles1m: seg.bars,
        analysisStartMs: seg.sMs,
        analysisEndMs: seg.eMs,
        riskPctOverride: 0.25,
        costModel: ZERO_COST,
        strategyOverrides: overrides,
        autoApprovePolicy: basePolicy,
      });

      const targetCands = res.candidates.filter((c) => c.resolvedAt >= seg.sMs && c.resolvedAt <= seg.eMs && TARGET_SET.has(utcMonth(c.resolvedAt)));
      const targetSigs = res.signals.filter((d) => {
        const cm = d.triggerCandleTime + TF_MS[d.triggerTimeframe];
        return cm >= seg.sMs && cm <= seg.eMs && TARGET_SET.has(utcMonth(cm));
      });
      const physById = new Map(res.signalPhysics.map((p) => [p.dossierId, p]));

      detected += targetCands.length;
      rejected += targetCands.filter((c) => c.status !== "CONFIRMED_SIGNAL").length;
      generated += targetSigs.length;

      for (const d of targetSigs) {
        const cm = d.triggerCandleTime + TF_MS[d.triggerTimeframe];
        const dk = utcDay(cm);
        signalsByDay.set(dk, (signalsByDay.get(dk) ?? 0) + 1);
        allSignals.set(d.id, { d, segIdx, phys: physById.get(d.id) });
      }

      if (!spec.allowOverlap) {
        for (const d of targetSigs) {
          const p = physById.get(d.id);
          if (!p) continue;
          if (p.simStatus === "WIN" || p.simStatus === "LOSS" || p.simStatus === "BREAKEVEN") {
            const fm = utcMonth(p.fillTime!);
            const fd = utcDay(p.fillTime!);
            if (!TARGET_SET.has(fm)) continue;
            execByDay.set(fd, (execByDay.get(fd) ?? 0) + 1);
            trades.push({
              id: d.id,
              segmentId: seg.id,
              month: fm,
              day: fd,
              decisionTimeMs: d.triggerCandleTime + TF_MS[d.triggerTimeframe],
              fillTimeMs: p.fillTime!,
              exitTimeMs: p.exitTime!,
              direction: d.direction,
              playbookId: d.playbookId ?? "UNKNOWN",
              fillPrice: p.fillPrice!,
              stopLoss: d.stopLoss,
              takeProfit: d.takeProfit,
              exitReason: p.exitReason ?? (p.netR! > 0 ? "TP" : "SL"),
              netR: p.netR!,
              dossier: d,
            });
          } else if (p.overlapSkipped) {
            overlapping++;
          } else {
            pending++;
          }
        }
      } else {
        // Isolated multi-slot concurrent executor for R11 / G4 / G6 (keeps all valid SL/TP/rollover flat rules!)
        for (const d of targetSigs) {
          const isApproved = spec.allowAllPending
            ? d.deskRecommendation !== "AUTO_VETO" && d.setupGrade !== "C"
            : d.deskStatus !== "PENDING_REVIEW" && d.deskRecommendation === "AUTO_APPROVE";
          if (!isApproved) { pending++; continue; }
          const cm = d.triggerCandleTime + TF_MS[d.triggerTimeframe];
          const p = physById.get(d.id);
          if (p && (p.simStatus === "WIN" || p.simStatus === "LOSS" || p.simStatus === "BREAKEVEN")) {
            const fm = utcMonth(p.fillTime!);
            const fd = utcDay(p.fillTime!);
            execByDay.set(fd, (execByDay.get(fd) ?? 0) + 1);
            trades.push({
              id: d.id,
              segmentId: seg.id,
              month: fm,
              day: fd,
              decisionTimeMs: cm,
              fillTimeMs: p.fillTime!,
              exitTimeMs: p.exitTime!,
              direction: d.direction,
              playbookId: d.playbookId ?? "UNKNOWN",
              fillPrice: p.fillPrice!,
              stopLoss: d.stopLoss,
              takeProfit: d.takeProfit,
              exitReason: p.exitReason ?? (p.netR! > 0 ? "TP" : "SL"),
              netR: p.netR!,
              dossier: d,
            });
          } else {
            // Simulate concurrently filled trade (previously SKIPPED_WHILE_BUSY)
            const sim = simulateIsolatedCandidate({
              bars1m: seg.bars,
              decisionCloseMs: cm,
              direction: d.direction,
              intendedEntry: d.intendedEntry,
              stopLoss: d.stopLoss,
              target: d.takeProfit,
              trigAtr: d.atrRatio ? (Math.abs(d.intendedEntry - d.stopLoss) / 1.5) : 1,
              overrides,
              entryType: d.entryType ?? "MARKET",
            });
            if (sim.status === "WIN" || sim.status === "LOSS" || sim.status === "BREAKEVEN") {
              const fm = utcMonth(sim.fillTimeMs!);
              const fd = utcDay(sim.fillTimeMs!);
              execByDay.set(fd, (execByDay.get(fd) ?? 0) + 1);
              trades.push({
                id: d.id,
                segmentId: seg.id,
                month: fm,
                day: fd,
                decisionTimeMs: cm,
                fillTimeMs: sim.fillTimeMs!,
                exitTimeMs: sim.exitTimeMs!,
                direction: d.direction,
                playbookId: d.playbookId ?? "UNKNOWN",
                fillPrice: sim.fillPrice!,
                stopLoss: d.stopLoss,
                takeProfit: d.takeProfit,
                exitReason: sim.exitReason,
                netR: sim.netR!,
                dossier: d,
              });
            }
          }
        }
      }
    }

    globalThis.__P10B_FLAGS__ = undefined;
    globalThis.__P10B_CANDIDATE_HOOK__ = undefined;
    trades.sort((a, b) => a.fillTimeMs - b.fillTimeMs);
    return { run: { spec, detected, rejected, generated, pending, overlapping, trades, eligibleDays: allEligibleDays, signalsByDay, execByDay }, captured, allSignals };
  };

  const batchArg = process.argv.find((a) => a.startsWith("--batch="))?.split("=")[1] ?? "all";
  const CACHE_DIR = "/tmp/p10b_cache";
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const cachePath = (id: string) => path.join(CACHE_DIR, `${id}.json`);
  const saveCachedRun = (id: string, run: RunResult) => {
    const slim = {
      spec: run.spec,
      detected: run.detected,
      rejected: run.rejected,
      generated: run.generated,
      pending: run.pending,
      overlapping: run.overlapping,
      trades: run.trades.map((t) => ({
        id: t.id, segmentId: t.segmentId, month: t.month, day: t.day,
        decisionTimeMs: t.decisionTimeMs, fillTimeMs: t.fillTimeMs, exitTimeMs: t.exitTimeMs,
        direction: t.direction, playbookId: t.playbookId, fillPrice: t.fillPrice,
        stopLoss: t.stopLoss, takeProfit: t.takeProfit, exitReason: t.exitReason, netR: t.netR,
        session: t.dossier.session, executionRegime: t.dossier.executionRegime,
        htfBias: t.dossier.htfBias, atrRatio: t.dossier.atrRatio,
        magnetSwept: t.dossier.magnetSwept, convictionScore: t.dossier.convictionScore,
        setupGrade: t.dossier.setupGrade, gradeReasons: t.dossier.gradeReasons,
        psychologyContext: t.dossier.psychologyContext,
      })),
      signalsByDay: [...run.signalsByDay.entries()],
      execByDay: [...run.execByDay.entries()],
    };
    fs.writeFileSync(cachePath(id), JSON.stringify(slim));
  };
  const loadCachedRun = (id: string): RunResult | null => {
    const fp = cachePath(id);
    if (!fs.existsSync(fp)) return null;
    const raw = JSON.parse(fs.readFileSync(fp, "utf8"));
    return {
      spec: raw.spec,
      detected: raw.detected,
      rejected: raw.rejected,
      generated: raw.generated,
      pending: raw.pending,
      overlapping: raw.overlapping,
      trades: raw.trades.map((t: any) => ({
        ...t,
        dossier: {
          id: t.id, session: t.session, executionRegime: t.executionRegime,
          htfBias: t.htfBias, atrRatio: t.atrRatio, magnetSwept: t.magnetSwept,
          convictionScore: t.convictionScore, setupGrade: t.setupGrade,
          gradeReasons: t.gradeReasons ?? [], psychologyContext: t.psychologyContext,
        } as TradeDossier,
      })),
      eligibleDays: allEligibleDays,
      signalsByDay: new Map<string, number>(raw.signalsByDay),
      execByDay: new Map<string, number>(raw.execByDay),
    };
  };

  console.log(`\nRunning Phase 10B batch="${batchArg}"...`);
  const runOrLoad = (spec: ExperimentSpec, capture = false): { run: RunResult; captured: CapturedCandidate[]; allSignals: Map<string, { d: TradeDossier; segIdx: number; phys: any }> } => {
    if (!capture) {
      const cached = loadCachedRun(spec.id);
      if (cached) {
        return { run: cached, captured: [], allSignals: new Map() };
      }
    }
    const out = runExperiment(spec, capture);
    saveCachedRun(spec.id, out.run);
    return out;
  };

  const b0Spec: ExperimentSpec = { id: "B0_BASELINE", group: "BASELINE", label: "Frozen V4_5_COMPOUNDER (B0) zero-cost baseline", factors: "A=ON,B=ON,C=ON,D=ON" };
  const needBaseCapture = batchArg === "all" || batchArg === "base" || batchArg === "finalize";
  const baseOut = needBaseCapture
    ? runOrLoad(b0Spec, true)
    : { run: runOrLoad(b0Spec, false).run, captured: [] as CapturedCandidate[], allSignals: new Map<string, { d: TradeDossier; segIdx: number; phys: any }>() };
  const baseRun = baseOut.run;
  const baseStats = simStats(baseRun.trades);
  console.log("B0 RECONCILIATION:", {
    eligibleDays: baseRun.eligibleDays.length,
    detected: baseRun.detected,
    rejected: baseRun.rejected,
    generated: baseRun.generated,
    pending: baseRun.pending,
    overlapping: baseRun.overlapping,
    executed: baseStats.n,
    W: baseStats.W,
    L: baseStats.L,
    BE: baseStats.BE,
    wrPct: baseStats.wrPct,
    pf: baseStats.pf,
    netR: baseStats.netR,
    avgExecDay: round(baseStats.n / 170, 2),
    days3to5: baseStats.d3to5,
    capturedTotal: baseOut.captured.length,
  });

  if (batchArg === "indiv1") {
    for (const s of individualSpecsEarly()) {
      const r = runOrLoad(s, false).run;
      const st = simStats(r.trades);
      console.log(`  [CACHED ${s.id}] n=${st.n} (${st.W}W/${st.L}L) WR=${st.wrPct}% PF=${st.pf} netR=${st.netR} DD=${st.maxDdR}R`);
    }
    return;
  }
  if (batchArg === "indiv2") {
    for (const s of individualSpecsLate()) {
      const r = runOrLoad(s, false).run;
      const st = simStats(r.trades);
      console.log(`  [CACHED ${s.id}] n=${st.n} (${st.W}W/${st.L}L) WR=${st.wrPct}% PF=${st.pf} netR=${st.netR} DD=${st.maxDdR}R`);
    }
    return;
  }
  if (batchArg === "abcd1" || batchArg === "abcd2" || batchArg === "groups") {
    const specs = getBatchCombinedSpecs(batchArg);
    for (const s of specs) {
      if (s.id === "ABCD_1111") { saveCachedRun("ABCD_1111", baseRun); continue; }
      const r = runOrLoad(s, false).run;
      const st = simStats(r.trades);
      console.log(`  [CACHED ${s.id}] n=${st.n} (${st.W}W/${st.L}L) WR=${st.wrPct}% PF=${st.pf} netR=${st.netR} DD=${st.maxDdR}R`);
    }
    return;
  }

  // Strict reconciliation check!
  const baseTradeById = new Map(baseRun.trades.map((t) => [t.id, t]));
  const baseWinIds = new Set(baseRun.trades.filter((t) => t.netR > 0).map((t) => t.id));
  const baseLossIds = new Set(baseRun.trades.filter((t) => t.netR < 0).map((t) => t.id));

  // Build lookup of causal context helper (Phase 10A strictly causal!)
  const getCausalContext = (segIdx: number, decisionCloseMs: number, direction: Direction, entry: number) => {
    const seg = segData[segIdx];
    const tfs = seg.tfs;
    const s5i = findLastClosedBarIdxCausal(tfs["5m"], decisionCloseMs);
    const s15i = findLastClosedBarIdxCausal(tfs["15m"], decisionCloseMs);
    const s1hi = findLastClosedBarIdxCausal(tfs["1h"], decisionCloseMs);
    const s4hi = findLastClosedBarIdxCausal(tfs["4h"], decisionCloseMs);
    const s1di = findLastClosedBarIdxCausal(tfs["1d"], decisionCloseMs);
    const m5Slice = s5i >= 0 ? tfs["5m"].slice(Math.max(0, s5i - 80), s5i + 1) : [];
    const m15Slice = s15i >= 0 ? tfs["15m"].slice(Math.max(0, s15i - 80), s15i + 1) : [];
    const h1Slice = s1hi >= 0 ? tfs["1h"].slice(Math.max(0, s1hi - 80), s1hi + 1) : [];
    const h4Slice = s4hi >= 0 ? tfs["4h"].slice(Math.max(0, s4hi - 60), s4hi + 1) : [];
    const d1Slice = s1di >= 0 ? tfs["1d"].slice(Math.max(0, s1di - 30), s1di + 1) : [];
    const s5 = classifySwingStruct(m5Slice, "5m", decisionCloseMs);
    const s15 = classifySwingStruct(m15Slice, "15m", decisionCloseMs);
    const s1h = classifySwingStruct(h1Slice, "1h", decisionCloseMs);
    const s4h = classifySwingStruct(h4Slice, "4h", decisionCloseMs);
    const s1d = classifySwingStruct(d1Slice, "1d", decisionCloseMs);

    // Causal PDH/PDL (prior completed day), Asian H/L (00:00–07:00 UTC today if closed), London H/L (07:00–12:00 UTC today if closed)
    const pdBar = d1Slice.length > 0 ? d1Slice[d1Slice.length - 1] : null;
    const dayStart = Math.floor(decisionCloseMs / 86_400_000) * 86_400_000;
    const asiaEnd = dayStart + 7 * 3_600_000;
    const lonEnd = dayStart + 12 * 3_600_000;
    let asiaH: number | null = null, asiaL: number | null = null;
    let lonH: number | null = null, lonL: number | null = null;
    if (decisionCloseMs >= asiaEnd) {
      const aStart = findBarIdxAtOrAfter(seg.bars, dayStart);
      if (aStart >= 0) {
        let hi = -Infinity, lo = Infinity;
        for (let k = aStart; k < seg.bars.length && seg.bars[k].time < asiaEnd; k++) {
          if (seg.bars[k].high > hi) hi = seg.bars[k].high;
          if (seg.bars[k].low < lo) lo = seg.bars[k].low;
        }
        if (Number.isFinite(hi)) { asiaH = round(hi, 2); asiaL = round(lo, 2); }
      }
    }
    if (decisionCloseMs >= lonEnd) {
      const lStart = findBarIdxAtOrAfter(seg.bars, asiaEnd);
      if (lStart >= 0) {
        let hi = -Infinity, lo = Infinity;
        for (let k = lStart; k < seg.bars.length && seg.bars[k].time < lonEnd; k++) {
          if (seg.bars[k].high > hi) hi = seg.bars[k].high;
          if (seg.bars[k].low < lo) lo = seg.bars[k].low;
        }
        if (Number.isFinite(hi)) { lonH = round(hi, 2); lonL = round(lo, 2); }
      }
    }
    const trigBar = m5Slice.length > 0 ? m5Slice[m5Slice.length - 1] : null;
    const geom = trigBar ? getCandleGeometry(trigBar) : null;
    const atr5 = getLatestAtr(m5Slice, 14) ?? 1;
    const upperWick = trigBar && geom && geom.range > 0 ? (trigBar.high - Math.max(trigBar.open, trigBar.close)) / geom.range : 0;
    const lowerWick = trigBar && geom && geom.range > 0 ? (Math.min(trigBar.open, trigBar.close) - trigBar.low) / geom.range : 0;
    const rejWickRatio = direction === "LONG" ? lowerWick : upperWick;
    const eqHighs = h1Slice.length >= 10 && s1h.lastHigh !== null && Math.abs(h1Slice[h1Slice.length - 1].high - s1h.lastHigh) <= 0.3 * atr5;
    const eqLows = h1Slice.length >= 10 && s1h.lastLow !== null && Math.abs(h1Slice[h1Slice.length - 1].low - s1h.lastLow) <= 0.3 * atr5;
    const m5Ema20 = getLatestEma(m5Slice, 20) ?? entry;
    const emaDistAtr = atr5 > 0 ? round(((direction === "LONG" ? entry - m5Ema20 : m5Ema20 - entry) / atr5), 3) : 0;
    return {
      s5, s15, s1h, s4h, s1d,
      h1Align: alignLabel(direction, s1h.state),
      m15Align: alignLabel(direction, s15.state),
      m5Align: alignLabel(direction, s5.state),
      h4Align: alignLabel(direction, s4h.state),
      d1Align: alignLabel(direction, s1d.state),
      htfDisagree: (s1h.state === "BULL" && s4h.state === "BEAR") || (s1h.state === "BEAR" && s4h.state === "BULL"),
      pdh: pdBar ? round(pdBar.high, 2) : "",
      pdl: pdBar ? round(pdBar.low, 2) : "",
      asiaH: asiaH ?? "",
      asiaL: asiaL ?? "",
      lonH: lonH ?? "",
      lonL: lonL ?? "",
      eqHighs, eqLows,
      trigBodyRatio: geom ? round(geom.bodyRatio, 3) : "",
      trigRangeAtr: trigBar && atr5 > 0 ? round((trigBar.high - trigBar.low) / atr5, 3) : "",
      rejWickRatio: round(rejWickRatio, 3),
      emaDistAtr,
      distToPdhAtr: pdBar && atr5 > 0 ? round((pdBar.high - entry) / atr5, 2) : "",
      distToPdlAtr: pdBar && atr5 > 0 ? round((entry - pdBar.low) / atr5, 2) : "",
    };
  };

  // =========================================================================
  // 2. RECONSTRUCT ALL 550 REJECTED CANDIDATES (R01..R09) + 136 PENDING + 64 OVERLAP
  // =========================================================================
  console.log("\nReconstructing all 550 rejected candidates, 136 pending, and 64 overlapping...");
  const rejCaptured = baseOut.captured.filter((c) => c.status !== "CONFIRMED_SIGNAL");
  const segByMonth = new Map<string, number>();
  segData.forEach((s, i) => s.months.forEach((m) => segByMonth.set(m, i)));

  const codeForRejection = (status: string, psychReason: string): string => {
    if (status === "REJECTED_STOP_TOO_WIDE") return "R01";
    if (psychReason === "PSYCH_ADR_EXHAUSTED_FOMO") return "R02";
    if (status === "REJECTED_BLOCKED_BY_OPPOSING_MAGNET") return "R03";
    if (psychReason === "PSYCH_TILT_CONSECUTIVE_LOSS_LOCK") return "R04";
    if (psychReason === "PSYCH_POST_LOSS_COOLDOWN") return "R05";
    if (psychReason === "PSYCH_MAX_DAILY_TRADES") return "R06";
    if (psychReason === "PSYCH_POST_WIN_COOLDOWN") return "R07";
    if (psychReason === "PSYCH_OVEREXTENDED_CHASE") return "R08";
    if (psychReason === "PSYCH_DAILY_PROFIT_PROTECT") return "R09";
    return "OTHER";
  };

  // Build lookup of old 07_REJECTED_OPPORTUNITIES for exact ID join verification
  const oldRejById = new Map(oldRej.map((r) => [r.id, r]));
  const rejectedRows: Array<Record<string, unknown>> = [];
  const rejSimByCode = new Map<string, { total: number; recon: number; W: number; L: number; BE: number; rs: number[] }>();

  for (const c of rejCaptured) {
    const mk = utcMonth(c.resolvedAt);
    const segIdx = segByMonth.get(mk) ?? 0;
    const seg = segData[segIdx];
    const code = codeForRejection(c.status, c.psychBlockReason);
    const confirmCloseMs = c.resolvedAt + TF_MS["5m"];
    const sim = simulateIsolatedCandidate({
      bars1m: seg.bars,
      decisionCloseMs: confirmCloseMs,
      direction: c.direction,
      intendedEntry: c.entry,
      stopLoss: c.stopLoss,
      target: c.target,
      trigAtr: c.trigAtr,
      overrides: baseOverrides,
      entryType: c.entryType,
    });
    const ctx = getCausalContext(segIdx, confirmCloseMs, c.direction, c.entry);

    // Other applicable rejection flags (check independently!)
    const other: string[] = [];
    if (code !== "R01" && c.grossRisk > c.maxStopDist) other.push("R01_STOP_TOO_WIDE");
    if (code !== "R02" && c.adrUsedPct !== null && c.adrUsedPct > 0.85) other.push("R02_ADR_EXHAUSTED");
    if (code !== "R03" && c.opposingWallDistNetR !== null && c.opposingWallDistNetR < 0.25) other.push("R03_OPPOSING_MAGNET");
    if (code !== "R08" && c.ema20DistAtr !== null && c.ema20DistAtr > 1.65) other.push("R08_OVEREXTENDED_CHASE");

    const agg = rejSimByCode.get(code) ?? { total: 0, recon: 0, W: 0, L: 0, BE: 0, rs: [] };
    agg.total++;
    if (sim.status !== "UNAVAILABLE" && sim.netR !== null) {
      agg.recon++;
      if (sim.status === "WIN") agg.W++;
      else if (sim.status === "LOSS") agg.L++;
      else agg.BE++;
      agg.rs.push(sim.netR);
    }
    rejSimByCode.set(code, agg);

    rejectedRows.push({
      candidateId: c.candidateId,
      rejectionCode: code,
      decisionTimeIso: new Date(confirmCloseMs).toISOString(),
      month: mk,
      day: utcDay(confirmCloseMs),
      playbookId: c.playbookId,
      direction: c.direction,
      executionRegime: c.executionRegime,
      htfBias: c.htfBias,
      session: c.session,
      d1Struct: ctx.s1d.state,
      h4Struct: ctx.s4h.state,
      h1Struct: ctx.s1h.state,
      h1Align: ctx.h1Align,
      m15Struct: ctx.s15.state,
      m5Struct: ctx.s5.state,
      magnetKind: c.magnetKind,
      nearestMagnetKind: c.nearestMagnetKind,
      opposingWallDistNetR: c.opposingWallDistNetR !== null ? round(c.opposingWallDistNetR, 3) : "",
      bodyRatio: c.bodyRatio,
      adrUsedPct: c.adrUsedPct !== null ? round(c.adrUsedPct * 100, 1) : "",
      ema20DistAtr: c.ema20DistAtr !== null ? round(c.ema20DistAtr, 3) : "",
      dealingRangePos: round(c.dealingRangePos, 3),
      atrRatio: c.atrRatio !== null ? round(c.atrRatio, 3) : "",
      originalRejectionStatus: c.status,
      psychBlockReason: c.psychBlockReason,
      reasonDetail: c.reasonDetail,
      otherApplicableReasons: other.join("|"),
      inOldRejectedCsv: oldRejById.has(c.candidateId) ? "YES" : "NO",
      intendedEntry: round(c.entry, 2),
      stopLoss: round(c.stopLoss, 2),
      takeProfit: c.target !== null ? round(c.target, 2) : "",
      grossRisk: round(c.grossRisk, 3),
      maxStopDist: round(c.maxStopDist, 3),
      stopOverAtrRatio: c.trigAtr > 0 ? round(c.grossRisk / c.trigAtr, 2) : "",
      plannedRR: c.netRR !== null ? round(c.netRR, 3) : "",
      reconstructedStatus: sim.status,
      reconReason: sim.reason,
      potentialFillTimeIso: sim.fillTimeMs ? new Date(sim.fillTimeMs).toISOString() : "",
      potentialFillPrice: sim.fillPrice ?? "",
      potentialExitTimeIso: sim.exitTimeMs ? new Date(sim.exitTimeMs).toISOString() : "",
      potentialExitReason: sim.exitReason,
      potentialNetR: sim.netR ?? "",
      mfeR: sim.mfeR,
      maeR: sim.maeR,
      holdMinutes: sim.holdMinutes,
      sameBarAmbiguity: sim.sameBarAmbiguity ? "YES" : "NO",
      missingBarsInHold: sim.missingBarsInHold,
    });
  }
  writeCsv(path.join(OUT_DIR, "03_ALL_550_REJECTED_CANDIDATES.csv"), rejectedRows);
  console.log(`Saved 03_ALL_550_REJECTED_CANDIDATES.csv (${rejectedRows.length} rows)`);

  // Pending (R10) & Overlap (R11) isolated reconstruction
  const pendingOverlapRows: Array<Record<string, unknown>> = [];
  for (const [id, info] of baseOut.allSignals.entries()) {
    const { d, segIdx, phys } = info;
    if (phys && (phys.simStatus === "WIN" || phys.simStatus === "LOSS" || phys.simStatus === "BREAKEVEN")) continue;
    const isOverlap = Boolean(phys?.overlapSkipped);
    const code = isOverlap ? "R11" : "R10";
    const seg = segData[segIdx];
    const confirmCloseMs = d.triggerCandleTime + TF_MS[d.triggerTimeframe];
    const sim = simulateIsolatedCandidate({
      bars1m: seg.bars,
      decisionCloseMs: confirmCloseMs,
      direction: d.direction,
      intendedEntry: d.intendedEntry,
      stopLoss: d.stopLoss,
      target: d.takeProfit,
      trigAtr: d.atrRatio ? Math.max(0.5, Math.abs(d.intendedEntry - d.stopLoss) / 1.5) : 1,
      overrides: baseOverrides,
      entryType: d.entryType ?? "MARKET",
    });
    const ctx = getCausalContext(segIdx, confirmCloseMs, d.direction, d.intendedEntry);
    const pillars = parsePillars(d.gradeReasons ?? []);
    const agg = rejSimByCode.get(code) ?? { total: 0, recon: 0, W: 0, L: 0, BE: 0, rs: [] };
    agg.total++;
    if (sim.status !== "UNAVAILABLE" && sim.netR !== null) {
      agg.recon++;
      if (sim.status === "WIN") agg.W++;
      else if (sim.status === "LOSS") agg.L++;
      else agg.BE++;
      agg.rs.push(sim.netR);
    }
    rejSimByCode.set(code, agg);

    pendingOverlapRows.push({
      candidateId: id,
      category: code,
      deskStatus: isOverlap ? "OVERLAP_INFO" : "PENDING_REVIEW",
      month: utcMonth(confirmCloseMs),
      day: utcDay(confirmCloseMs),
      decisionTimeIso: new Date(confirmCloseMs).toISOString(),
      playbookId: d.playbookId ?? "",
      direction: d.direction,
      session: d.session,
      executionRegime: d.executionRegime,
      htfBias: d.htfBias,
      h1Struct: ctx.s1h.state,
      h1Align: ctx.h1Align,
      convictionScore: d.convictionScore ?? "",
      setupGrade: d.setupGrade ?? "",
      deskRecommendation: d.deskRecommendation ?? "",
      atrRatio: d.atrRatio ?? "",
      intendedEntry: round(d.intendedEntry, 2),
      stopLoss: round(d.stopLoss, 2),
      takeProfit: round(d.takeProfit, 2),
      plannedRR: round(d.netRR, 3),
      p1Mtf: pillars.p1Mtf,
      p2Value: pillars.p2Value,
      p3Trap: pillars.p3Trap,
      p4Candle: pillars.p4Candle,
      p5Target: pillars.p5Target,
      p6PsychRegime: pillars.p6PsychRegime,
      skipNote: phys?.note ?? "",
      reconstructedStatus: sim.status,
      reconReason: sim.reason,
      potentialExitReason: sim.exitReason,
      potentialNetR: sim.netR ?? "",
      mfeR: sim.mfeR,
      maeR: sim.maeR,
      holdMinutes: sim.holdMinutes,
      sameBarAmbiguity: sim.sameBarAmbiguity ? "YES" : "NO",
      missingBarsInHold: sim.missingBarsInHold,
    });
  }
  writeCsv(path.join(OUT_DIR, "04_PENDING_AND_OVERLAP_ANALYSIS.csv"), pendingOverlapRows);
  console.log(`Saved 04_PENDING_AND_OVERLAP_ANALYSIS.csv (${pendingOverlapRows.length} rows)`);

  // =========================================================================
  // 3. INDIVIDUAL RULE EXPERIMENTS (R01..R11) — ONE RULE CHANGED PER TEST
  // =========================================================================
  const individualSpecs: ExperimentSpec[] = [
    { id: "B0_BASELINE", group: "BASELINE", label: "Frozen B0 Baseline", factors: "A=ON,B=ON,C=ON,D=ON" },
    { id: "R01_NO_STOP_WIDTH", group: "SINGLE_RULE", label: "Disable Stop-Width Gate (max 2.4x ATR)", factors: "A=ON,B=OFF,C=ON,D=ON", disableStopWidth: true },
    { id: "R02_NO_ADR_GATE", group: "SINGLE_RULE", label: "Disable ADR Exhaustion Gate (85%)", factors: "A=OFF,B=ON,C=ON,D=ON", psychOverrides: { maxAdrConsumptionBeforeEntry: 999 } },
    { id: "R03_NO_OPPOSING_MAGNET", group: "SINGLE_RULE", label: "Disable Opposing Liquidity Magnet Gate", factors: "A=ON,B=ON,C=OFF,D=ON", disableOpposingMagnet: true },
    { id: "R04_NO_CONSEC_LOSS_LOCK", group: "SINGLE_RULE", label: "Disable Consecutive Loss Tilt Lock (2)", factors: "A=ON,B=ON,C=ON,D=ON", psychOverrides: { maxConsecutiveLosses: 999 } },
    { id: "R05_NO_POST_LOSS_COOLDOWN", group: "SINGLE_RULE", label: "Disable Post-Loss Cooldown (45m)", factors: "A=ON,B=ON,C=ON,D=ON", psychOverrides: { postLossCooldownMinutes: 0 } },
    { id: "R06_NO_DAILY_TRADE_CAP", group: "SINGLE_RULE", label: "Disable Max Daily Trades Cap (4)", factors: "A=ON,B=ON,C=ON,D=ON", psychOverrides: { maxDailyTrades: 999 } },
    { id: "R07_NO_POST_WIN_COOLDOWN", group: "SINGLE_RULE", label: "Disable Post-Win Cooldown (15m)", factors: "A=ON,B=ON,C=ON,D=ON", psychOverrides: { postWinCooldownMinutes: 0 } },
    { id: "R08_NO_EMA_CHASE", group: "SINGLE_RULE", label: "Disable Overextended EMA20 Chase Gate (1.65 ATR)", factors: "A=ON,B=ON,C=ON,D=OFF", psychOverrides: { maxDistanceFromEma20Atr: 999 } },
    { id: "R09_NO_DAILY_PROFIT_PROTECT", group: "SINGLE_RULE", label: "Disable Daily Profit Protect (+4R)", factors: "A=ON,B=ON,C=ON,D=ON", psychOverrides: { dailyProfitTargetStopR: 999 } },
    { id: "R10_ALLOW_PENDING", group: "SINGLE_RULE", label: "Approve Pending High-ATR / Grade A-B Signals", factors: "A=ON,B=ON,C=ON,D=ON", allowAllPending: true },
    { id: "R11_ALLOW_OVERLAP", group: "SINGLE_RULE", label: "Allow Concurrent Overlapping Positions", factors: "A=ON,B=ON,C=ON,D=ON", allowOverlap: true },
  ];

  // =========================================================================
  // 4. COMBINED RULE INTERACTION TESTS: ALL 16 {A,B,C,D} + G1..G6
  // =========================================================================
  const combinedSpecs: ExperimentSpec[] = [];
  for (let mask = 0; mask < 16; mask++) {
    const aOff = Boolean(mask & 1); // A = ADR
    const bOff = Boolean(mask & 2); // B = StopWidth
    const cOff = Boolean(mask & 4); // C = OpposingMagnet
    const dOff = Boolean(mask & 8); // D = EmaChase
    const id = `ABCD_${aOff ? "0" : "1"}${bOff ? "0" : "1"}${cOff ? "0" : "1"}${dOff ? "0" : "1"}`;
    const offList = [aOff ? "ADR" : "", bOff ? "STOP" : "", cOff ? "MAG" : "", dOff ? "EMA" : ""].filter(Boolean);
    combinedSpecs.push({
      id,
      group: "COMBINED_ABCD",
      label: offList.length === 0 ? "All A,B,C,D ON (= Baseline)" : `OFF: ${offList.join("+")}`,
      factors: `A=${aOff ? "OFF" : "ON"},B=${bOff ? "OFF" : "ON"},C=${cOff ? "OFF" : "ON"},D=${dOff ? "OFF" : "ON"}`,
      disableStopWidth: bOff,
      disableOpposingMagnet: cOff,
      psychOverrides: {
        ...(aOff ? { maxAdrConsumptionBeforeEntry: 999 } : {}),
        ...(dOff ? { maxDistanceFromEma20Atr: 999 } : {}),
      },
    });
  }
  combinedSpecs.push(
    { id: "G1_NO_COOLDOWNS", group: "DIAGNOSTIC_GROUP", label: "G1: Disable All Cooldowns (R05+R07)", factors: "R05+R07 OFF", psychOverrides: { postLossCooldownMinutes: 0, postWinCooldownMinutes: 0 } },
    { id: "G2_NO_PSYCH_GUARDS", group: "DIAGNOSTIC_GROUP", label: "G2: Disable All Psych Gates (R02+R04+R05+R06+R07+R08+R09)", factors: "PSYCH OFF (DD=-2R kept)", psychOverrides: { maxAdrConsumptionBeforeEntry: 999, maxConsecutiveLosses: 999, postLossCooldownMinutes: 0, maxDailyTrades: 999, postWinCooldownMinutes: 0, maxDistanceFromEma20Atr: 999, dailyProfitTargetStopR: 999 } },
    { id: "G3_PENDING_RELAXED", group: "DIAGNOSTIC_GROUP", label: "G3: Pending Approval Policy Relaxed (non-VETO)", factors: "R10 OFF", allowAllPending: true },
    { id: "G4_OVERLAP_RELAXED", group: "DIAGNOSTIC_GROUP", label: "G4: Overlap Mutex Relaxed (Multi-Slot)", factors: "R11 OFF", allowOverlap: true },
    { id: "G5_NO_SELECTION_GATES", group: "DIAGNOSTIC_GROUP", label: "G5: All Selection Gates Off (A+B+C+D)", factors: "A+B+C+D OFF", disableStopWidth: true, disableOpposingMagnet: true, psychOverrides: { maxAdrConsumptionBeforeEntry: 999, maxDistanceFromEma20Atr: 999 } },
    { id: "G6_DIAGNOSTIC_UPPER_BOUND", group: "DIAGNOSTIC_GROUP", label: "G6: DIAGNOSTIC ONLY — All Rejections/Pending/Overlap OFF", factors: "ALL OFF (UPPER BOUND)", disableStopWidth: true, disableOpposingMagnet: true, allowAllPending: true, allowOverlap: true, isDiagnosticUpperBound: true, psychOverrides: { maxAdrConsumptionBeforeEntry: 999, maxConsecutiveLosses: 999, postLossCooldownMinutes: 0, maxDailyTrades: 999, postWinCooldownMinutes: 0, maxDistanceFromEma20Atr: 999, dailyProfitTargetStopR: 999, dailyMaxLossR: 999 } },
  );

  const summarizeExperiment = (run: RunResult, rejCode?: string) => {
    const st = simStats(run.trades);
    const expIds = new Map(run.trades.map((t) => [t.id, t]));
    let origWinPres = 0, origWinLost = 0, origLossAvoided = 0, addW = 0, addL = 0;
    for (const id of baseWinIds) {
      if (expIds.has(id)) origWinPres++;
      else origWinLost++;
    }
    for (const id of baseLossIds) {
      if (!expIds.has(id)) origLossAvoided++;
    }
    for (const t of run.trades) {
      if (!baseTradeById.has(t.id)) {
        if (t.netR > 0) addW++;
        else if (t.netR < 0) addL++;
      }
    }
    const boot = blockBootstrapDiffP(baseRun.trades, run.trades, allEligibleDays, 2000);
    const wrDiff = round(st.wrPct - baseStats.wrPct, 2);
    const netRDiff = round(st.netR - baseStats.netR, 2);
    const iso = rejCode ? rejSimByCode.get(rejCode) : undefined;
    const verdict =
      run.spec.id === "B0_BASELINE"
        ? "KEEP"
        : run.spec.isDiagnosticUpperBound
          ? "DIAGNOSTIC_ONLY"
          : run.spec.id.startsWith("R04") || run.spec.id.startsWith("R06") || run.spec.id.startsWith("R09") || run.spec.id.startsWith("G2") || run.spec.id.startsWith("G6")
            ? "DIAGNOSTIC_ONLY"
            : st.netR > baseStats.netR && st.exDecNetR > baseStats.exDecNetR && boot.twoSidedP < 0.05 && st.maxDdR <= baseStats.maxDdR * 1.15
              ? "KEEP"
              : st.netR > baseStats.netR + 5 && st.exDecNetR > baseStats.exDecNetR && origWinLost <= 2
                ? "PROMISING_BUT_UNVERIFIED"
                : "REJECT";

    return {
      experimentId: run.spec.id,
      group: run.spec.group,
      ruleTested: run.spec.label,
      factors: run.spec.factors,
      totalCandidates: run.detected,
      generatedSignals: run.generated,
      approvedSignals: st.n,
      executedTrades: st.n,
      wins: st.W,
      losses: st.L,
      breakevens: st.BE,
      winRatePct: st.wrPct,
      wrDiffPp: wrDiff,
      fullTpRatePct: st.fullTpPct,
      profitFactor: st.pf,
      netR: st.netR,
      netRDiff,
      expectancyR: st.expR,
      maxDdR: st.maxDdR,
      maxDdEqPct: st.maxDdEqPct,
      maxConsecLosses: st.maxCL,
      avgDailyUsable: round(st.n / 170, 2),
      daysWith3to5Exec: st.d3to5,
      pctDays3to5: round((st.d3to5 / 170) * 100, 1),
      origWinnersPreserved: origWinPres,
      origWinnersLost: origWinLost,
      origLossesAvoided: origLossAvoided,
      additionalWinners: addW,
      additionalLosses: addL,
      positiveMonths: `${st.posMonths}/8`,
      exDecTrades: st.exDecN,
      exDecWrPct: st.exDecWr,
      exDecNetR: st.exDecNetR,
      exDecPf: st.exDecPf,
      lomoMinNetR: st.lomoMinNetR,
      lomoMaxNetR: st.lomoMaxNetR,
      ci95LowPct: st.ciLow,
      ci95HighPct: st.ciHigh,
      bootDiffCiLowR: boot.ciLowR,
      bootDiffCiHighR: boot.ciHighR,
      bootTwoSidedP: boot.twoSidedP,
      bhAdjP: boot.twoSidedP, // filled below with Benjamini-Hochberg
      isolatedTotalRej: iso?.total ?? "",
      isolatedRecon: iso?.recon ?? "",
      isolatedPotW: iso?.W ?? "",
      isolatedPotL: iso?.L ?? "",
      isolatedPotWrPct: iso && iso.recon > 0 ? round((iso.W / iso.recon) * 100, 2) : "",
      isolatedPotNetR: iso ? round(iso.rs.reduce((s, x) => s + x, 0), 2) : "",
      isolatedPotPf: iso ? pfVal(iso.rs) : "",
      finalVerdict: verdict,
    };
  };

  console.log("\nRunning 12 individual rule experiments (B0 + R01..R11)...");
  const indivRows: Array<ReturnType<typeof summarizeExperiment>> = [];
  const tradeDiffRows: Array<Record<string, unknown>> = [];
  const runCache = new Map<string, RunResult>();
  runCache.set("B0_BASELINE", baseRun);

  for (const spec of individualSpecs) {
    const run = spec.id === "B0_BASELINE" ? baseRun : runOrLoad(spec, false).run;
    runCache.set(spec.id, run);
    const code = spec.id.startsWith("R") ? spec.id.slice(0, 3) : undefined;
    const row = summarizeExperiment(run, code);
    indivRows.push(row);
    console.log(`  [${spec.id}] n=${row.executedTrades} (${row.wins}W/${row.losses}L) WR=${row.winRatePct}% (${row.wrDiffPp >= 0 ? "+" : ""}${row.wrDiffPp}pp) PF=${row.profitFactor} netR=${row.netR} (${row.netRDiff >= 0 ? "+" : ""}${row.netRDiff}R) DD=${row.maxDdR}R exDec=${row.exDecNetR}R p=${row.bootTwoSidedP} -> ${row.finalVerdict}`);

    if (spec.id !== "B0_BASELINE") {
      const expMap = new Map(run.trades.map((t) => [t.id, t]));
      for (const t of run.trades) {
        if (!baseTradeById.has(t.id)) {
          tradeDiffRows.push({
            experimentId: spec.id,
            diffType: t.netR > 0 ? "RECOVERED_WIN" : t.netR < 0 ? "INTRODUCED_LOSS" : "INTRODUCED_BE",
            tradeId: t.id,
            month: t.month,
            day: t.day,
            playbookId: t.playbookId,
            direction: t.direction,
            exitReason: t.exitReason,
            netR: round(t.netR, 2),
          });
        }
      }
      for (const t of baseRun.trades) {
        if (!expMap.has(t.id)) {
          tradeDiffRows.push({
            experimentId: spec.id,
            diffType: t.netR > 0 ? "DISPLACED_BASE_WIN" : t.netR < 0 ? "AVOIDED_BASE_LOSS" : "DISPLACED_BASE_BE",
            tradeId: t.id,
            month: t.month,
            day: t.day,
            playbookId: t.playbookId,
            direction: t.direction,
            exitReason: t.exitReason,
            netR: round(t.netR, 2),
          });
        }
      }
    }
  }

  console.log("\nRunning 22 combined interaction experiments (16 ABCD + G1..G6)...");
  const combRows: Array<ReturnType<typeof summarizeExperiment>> = [];
  for (const spec of combinedSpecs) {
    const run = spec.id === "ABCD_1111" ? baseRun : runOrLoad(spec, false).run;
    runCache.set(spec.id, run);
    const row = summarizeExperiment(run);
    combRows.push(row);
    console.log(`  [${spec.id}] n=${row.executedTrades} (${row.wins}W/${row.losses}L) WR=${row.winRatePct}% PF=${row.profitFactor} netR=${row.netR} DD=${row.maxDdR}R exDec=${row.exDecNetR}R p=${row.bootTwoSidedP} -> ${row.finalVerdict}`);
  }

  // Apply Benjamini-Hochberg FDR adjustment across all non-baseline experiments
  const allNonBase = [...indivRows.filter((r) => r.experimentId !== "B0_BASELINE"), ...combRows.filter((r) => r.experimentId !== "ABCD_1111")];
  const sortedP = [...allNonBase].sort((a, b) => a.bootTwoSidedP - b.bootTwoSidedP);
  const mTests = sortedP.length;
  let runningMin = 1;
  for (let i = mTests - 1; i >= 0; i--) {
    const q = Math.min(1, (sortedP[i].bootTwoSidedP * mTests) / (i + 1));
    runningMin = Math.min(runningMin, q);
    sortedP[i].bhAdjP = round(runningMin, 4);
  }

  writeCsv(path.join(OUT_DIR, "05_INDIVIDUAL_RULE_TESTS.csv"), indivRows as any);
  writeCsv(path.join(OUT_DIR, "06_COMBINED_RULE_TESTS.csv"), combRows as any);
  writeCsv(path.join(OUT_DIR, "15_MATCHED_TRADE_DIFFERENCES.csv"), tradeDiffRows);

  // =========================================================================
  // 5. DEEP TRADER DIAGNOSTICS (07, 08, 09, 10, 11, 12, 13, 14, 02)
  // =========================================================================
  console.log("\nComputing deep trader diagnostics (structure, liquidity, 1m timing, SL/TP, conviction, playbooks, regimes)...");
  const wvlRows: Array<Record<string, unknown>> = [];
  const timingRows: Array<Record<string, unknown>> = [];
  const slTpRows: Array<Record<string, unknown>> = [];
  const convRows: Array<Record<string, unknown>> = [];
  const p1Rows: Array<Record<string, unknown>> = [];
  const p3Rows: Array<Record<string, unknown>> = [];

  for (const t of baseRun.trades) {
    const segIdx = segByMonth.get(t.month)!;
    const seg = segData[segIdx];
    const d = t.dossier;
    const ctx = getCausalContext(segIdx, t.decisionTimeMs, t.direction, t.fillPrice);
    const path1m = analyze1mPath({
      bars1m: seg.bars,
      fillTimeMs: t.fillTimeMs,
      fillPrice: t.fillPrice,
      stopLoss: t.stopLoss,
      target: t.takeProfit,
      direction: t.direction,
      exitTimeMs: t.exitTimeMs,
      exitReason: t.exitReason,
    });
    const pillars = parsePillars(d.gradeReasons ?? []);
    const entryZone = d.psychologyContext?.dealingRangePos !== undefined
      ? d.psychologyContext.dealingRangePos <= 0.35 ? "DISCOUNT" : d.psychologyContext.dealingRangePos >= 0.65 ? "PREMIUM" : "MID_RANGE_EQ"
      : "UNKNOWN";
    const outcome = t.netR > 0 ? "WIN" : t.netR < 0 ? "LOSS" : "BREAKEVEN";
    const holdMin = Math.max(0, Math.round((t.exitTimeMs - t.fillTimeMs) / 60_000));
    const adrPct = round((d.psychologyContext?.adrUsedPct ?? 0) * 100, 1);

    // Objective failure/success class (evidence-based only — never invent when uncertain!)
    let causeTag = "CLEAN_WIN";
    if (outcome === "LOSS" && path1m) {
      if (!path1m.reached050BeforeExit && holdMin <= 15) causeTag = "IMMEDIATE_REJECTION_NO_FOLLOWTHROUGH";
      else if (path1m.reached100BeforeExit) causeTag = "NEAR_TARGET_REVERSAL_GE_1R";
      else if (path1m.reached050BeforeExit) causeTag = "PARTIAL_FOLLOWTHROUGH_REVERSAL";
      else if (path1m.tpAfterSlSameSession) causeTag = "STOPPED_BEFORE_SAME_SESSION_TP";
      else causeTag = "WRONG_DIRECTION_OR_WEAK_MOMENTUM";
    } else if (outcome === "BREAKEVEN") {
      causeTag = "BREAKEVEN";
    }

    const commonRec = {
      tradeId: t.id,
      month: t.month,
      day: t.day,
      decisionTimeIso: new Date(t.decisionTimeMs).toISOString(),
      fillTimeIso: new Date(t.fillTimeMs).toISOString(),
      exitTimeIso: new Date(t.exitTimeMs).toISOString(),
      playbookId: t.playbookId,
      direction: t.direction,
      session: d.session,
      executionRegime: d.executionRegime,
      htfBias: d.htfBias,
      outcome,
      exitReason: t.exitReason,
      netR: round(t.netR, 2),
      holdMinutes: holdMin,
      d1Struct: ctx.s1d.state,
      h4Struct: ctx.s4h.state,
      h1Struct: ctx.s1h.state,
      h1Bos: ctx.s1h.bos,
      h1Choch: ctx.s1h.choch,
      h1Align: ctx.h1Align,
      m15Struct: ctx.s15.state,
      m15Align: ctx.m15Align,
      m5Struct: ctx.s5.state,
      m5Align: ctx.m5Align,
      htfDisagree: ctx.htfDisagree ? "YES" : "NO",
      pdh: ctx.pdh, pdl: ctx.pdl, asiaH: ctx.asiaH, asiaL: ctx.asiaL, lonH: ctx.lonH, lonL: ctx.lonL,
      eqHighs: ctx.eqHighs ? "YES" : "NO", eqLows: ctx.eqLows ? "YES" : "NO",
      magnetKind: d.magnetSwept ?? "",
      entryZone,
      dealingRangePos: d.psychologyContext?.dealingRangePos ?? "",
      ema20DistAtr: d.psychologyContext?.ema20DistAtr ?? "",
      trigBodyRatio: ctx.trigBodyRatio,
      trigRangeAtr: ctx.trigRangeAtr,
      rejWickRatio: ctx.rejWickRatio,
      adrUsedPct: adrPct,
      atrRatio: d.atrRatio ?? "",
      convictionScore: d.convictionScore ?? "",
      setupGrade: d.setupGrade ?? "",
      causeTag,
    };
    wvlRows.push(commonRec);

    if (t.playbookId === "TREND_VALUE_PULLBACK") p1Rows.push(commonRec);
    else if (t.playbookId === "RANGE_SWEEP_REVERSION") p3Rows.push(commonRec);

    timingRows.push({
      tradeId: t.id, month: t.month, playbookId: t.playbookId, direction: t.direction, session: d.session,
      outcome, netR: round(t.netR, 2), holdMinutes: holdMin,
      rAt1m: path1m?.rAt1m ?? "", rAt3m: path1m?.rAt3m ?? "", rAt5m: path1m?.rAt5m ?? "",
      rAt10m: path1m?.rAt10m ?? "", rAt15m: path1m?.rAt15m ?? "", rAt30m: path1m?.rAt30m ?? "", rAt60m: path1m?.rAt60m ?? "",
      firstTouch025R: path1m?.first025 ?? "", firstTouch050R: path1m?.first050 ?? "", firstTouch100R: path1m?.first100 ?? "",
      mfeR: path1m?.mfeR ?? "", maeR: path1m?.maeR ?? "",
      missingBarsInHold: path1m?.missInHold ?? 0,
      sameBarAmbiguity: path1m?.sameBarAmbiguity ? "YES" : "NO",
    });

    const slDist = Math.abs(t.fillPrice - t.stopLoss);
    const tpDist = Math.abs(t.takeProfit - t.fillPrice);
    slTpRows.push({
      tradeId: t.id, month: t.month, playbookId: t.playbookId, direction: t.direction,
      outcome, exitReason: t.exitReason, netR: round(t.netR, 2),
      fillPrice: round(t.fillPrice, 2), stopLoss: round(t.stopLoss, 2), takeProfit: round(t.takeProfit, 2),
      slDistUsd: round(slDist, 2), tpDistUsd: round(tpDist, 2),
      plannedRR: slDist > 0 ? round(tpDist / slDist, 3) : "",
      mfeR: path1m?.mfeR ?? "", maeR: path1m?.maeR ?? "",
      reached050BeforeExit: path1m?.reached050BeforeExit ? "YES" : "NO",
      reached100BeforeExit: path1m?.reached100BeforeExit ? "YES" : "NO",
      dipped050BeforeExit: path1m?.dipped050BeforeExit ? "YES" : "NO",
      tpAfterSlSameSession: path1m?.tpAfterSlSameSession ? "YES" : "NO",
      movedBeyondSlAfterSl: path1m?.movedBeyondSlAfterSl ? "YES" : "NO",
      causeTag,
    });

    convRows.push({
      population: outcome === "WIN" ? "ACCEPTED_WIN" : outcome === "LOSS" ? "ACCEPTED_LOSS" : "ACCEPTED_BE",
      id: t.id, month: t.month, playbookId: t.playbookId, direction: t.direction,
      convictionScore: d.convictionScore ?? "", setupGrade: d.setupGrade ?? "",
      p1Mtf: pillars.p1Mtf, p2Value: pillars.p2Value, p3Trap: pillars.p3Trap,
      p4Candle: pillars.p4Candle, p5Target: pillars.p5Target, p6PsychRegime: pillars.p6PsychRegime,
      midRangePen: pillars.midRangePen, softMagPen: pillars.softMagPen,
      outcome, netR: round(t.netR, 2),
    });
  }

  // Add Pending (R10) & Overlap (R11) to conviction audit!
  for (const r of pendingOverlapRows) {
    convRows.push({
      population: r.category === "R10" ? "PENDING_REVIEW" : "OVERLAP_INFO",
      id: r.candidateId, month: r.month, playbookId: r.playbookId, direction: r.direction,
      convictionScore: r.convictionScore, setupGrade: r.setupGrade,
      p1Mtf: r.p1Mtf, p2Value: r.p2Value, p3Trap: r.p3Trap,
      p4Candle: r.p4Candle, p5Target: r.p5Target, p6PsychRegime: r.p6PsychRegime,
      midRangePen: "", softMagPen: "",
      outcome: r.reconstructedStatus, netR: r.potentialNetR,
    });
  }

  writeCsv(path.join(OUT_DIR, "07_WINNER_VS_LOSER_ANALYSIS.csv"), wvlRows);
  writeCsv(path.join(OUT_DIR, "08_ENTRY_TIMING_DIAGNOSIS.csv"), timingRows);
  writeCsv(path.join(OUT_DIR, "09_SL_TP_DIAGNOSIS.csv"), slTpRows);
  writeCsv(path.join(OUT_DIR, "10_CONVICTION_SCORE_AUDIT.csv"), convRows);
  writeCsv(path.join(OUT_DIR, "11_P1_PLAYBOOK_ANALYSIS.csv"), p1Rows);
  writeCsv(path.join(OUT_DIR, "12_P3_PLAYBOOK_ANALYSIS.csv"), p3Rows);

  // Market Regime Analysis (13)
  const regimeGroups = ["TREND_BULL", "TREND_BEAR", "CLEAN_RANGE"];
  const regimeRows: Array<Record<string, unknown>> = [];
  for (const reg of regimeGroups) {
    const sub = baseRun.trades.filter((t) => t.dossier.executionRegime === reg);
    const st = simStats(sub);
    regimeRows.push({
      executionRegime: reg,
      trades: st.n, wins: st.W, losses: st.L, breakevens: st.BE,
      wrPct: st.wrPct, pf: st.pf, netR: st.netR, expR: st.expR, maxDdR: st.maxDdR,
      p1Trades: sub.filter((t) => t.playbookId === "TREND_VALUE_PULLBACK").length,
      p3Trades: sub.filter((t) => t.playbookId === "RANGE_SWEEP_REVERSION").length,
      longWrPct: round((sub.filter((t) => t.direction === "LONG" && t.netR > 0).length / Math.max(1, sub.filter((t) => t.direction === "LONG").length)) * 100, 2),
      shortWrPct: round((sub.filter((t) => t.direction === "SHORT" && t.netR > 0).length / Math.max(1, sub.filter((t) => t.direction === "SHORT").length)) * 100, 2),
      ci95Low: st.ciLow, ci95High: st.ciHigh,
    });
  }
  // Volatility buckets (atrRatio)
  const volBuckets: Array<{ label: string; fn: (a: number) => boolean }> = [
    { label: "LOW_ATR_LT_0_9", fn: (a) => a < 0.9 },
    { label: "NORMAL_ATR_0_9_1_3", fn: (a) => a >= 0.9 && a <= 1.3 },
    { label: "ELEVATED_ATR_1_3_1_65", fn: (a) => a > 1.3 && a <= 1.65 },
    { label: "HIGH_ATR_GT_1_65", fn: (a) => a > 1.65 },
  ];
  for (const vb of volBuckets) {
    const sub = baseRun.trades.filter((t) => vb.fn(t.dossier.atrRatio ?? 1));
    const st = simStats(sub);
    regimeRows.push({
      executionRegime: vb.label,
      trades: st.n, wins: st.W, losses: st.L, breakevens: st.BE,
      wrPct: st.wrPct, pf: st.pf, netR: st.netR, expR: st.expR, maxDdR: st.maxDdR,
      p1Trades: sub.filter((t) => t.playbookId === "TREND_VALUE_PULLBACK").length,
      p3Trades: sub.filter((t) => t.playbookId === "RANGE_SWEEP_REVERSION").length,
      longWrPct: sub.filter((t) => t.direction === "LONG").length ? round((sub.filter((t) => t.direction === "LONG" && t.netR > 0).length / sub.filter((t) => t.direction === "LONG").length) * 100, 2) : "",
      shortWrPct: sub.filter((t) => t.direction === "SHORT").length ? round((sub.filter((t) => t.direction === "SHORT" && t.netR > 0).length / sub.filter((t) => t.direction === "SHORT").length) * 100, 2) : "",
      ci95Low: st.ciLow, ci95High: st.ciHigh,
    });
  }
  writeCsv(path.join(OUT_DIR, "13_MARKET_REGIME_ANALYSIS.csv"), regimeRows);

  // Funnel (02) & Monthly Comparison (14)
  const funnelRows: Array<Record<string, unknown>> = [];
  const monthlyCompRows: Array<Record<string, unknown>> = [];
  for (const m of TARGET_MONTHS) {
    const oldM = oldMonthlyMap.get(m);
    const mDays = segData.find((s) => s.months.includes(m))!.eligibleDays.filter((d) => d.startsWith(m));
    const mTrades = baseRun.trades.filter((t) => t.month === m);
    const st = simStats(mTrades);
    const mDet = rejectedRows.filter((r) => r.month === m).length + [...baseOut.allSignals.values()].filter((s) => utcMonth(s.d.triggerCandleTime + TF_MS[s.d.triggerTimeframe]) === m).length;
    const mRej = rejectedRows.filter((r) => r.month === m).length;
    const mGen = [...baseOut.allSignals.values()].filter((s) => utcMonth(s.d.triggerCandleTime + TF_MS[s.d.triggerTimeframe]) === m).length;
    const mPend = pendingOverlapRows.filter((r) => r.month === m && r.category === "R10").length;
    const mOvlp = pendingOverlapRows.filter((r) => r.month === m && r.category === "R11").length;
    const daysLt3Gen = mDays.filter((d) => (baseRun.signalsByDay.get(d) ?? 0) < 3).length;
    const days3to5Exec = mDays.filter((d) => { const c = baseRun.execByDay.get(d) ?? 0; return c >= 3 && c <= 5; }).length;
    const daysZeroExec = mDays.filter((d) => (baseRun.execByDay.get(d) ?? 0) === 0).length;

    funnelRows.push({
      month: m,
      eligibleDays: mDays.length,
      detected: mDet,
      rejected: mRej,
      generated: mGen,
      pending: mPend,
      overlapping: mOvlp,
      approvedNonOverlapping: mTrades.length,
      executable: mTrades.length,
      filled: mTrades.length,
      wins: st.W, losses: st.L, breakevens: st.BE,
      daysGenLt3: daysLt3Gen,
      daysExecZero: daysZeroExec,
      daysExec3to5: days3to5Exec,
      avgGenPerDay: round(mGen / mDays.length, 2),
      avgExecPerDay: round(mTrades.length / mDays.length, 2),
      oldRefEligibleDays: oldM?.eligibleDays ?? "",
      oldRefDetected: oldM?.detectedOpportunities ?? "",
      oldRefRejected: oldM?.rejectedOpportunities ?? "",
      oldRefGenerated: oldM?.generatedSignals ?? "",
      oldRefPending: oldM?.pendingSignals ?? "",
      oldRefOverlap: oldM?.overlappingSignals ?? "",
      oldRefExecuted: oldM?.executedTrades ?? "",
    });

    monthlyCompRows.push({
      month: m,
      eligibleDays: mDays.length,
      baseExec: st.n, baseW: st.W, baseL: st.L, baseBE: st.BE,
      baseWrPct: st.wrPct, basePf: st.pf, baseNetR: st.netR, baseMaxDdR: st.maxDdR,
      r01StopNetR: round((runCache.get("R01_NO_STOP_WIDTH")?.trades.filter((t) => t.month === m) ?? []).reduce((s, t) => s + t.netR, 0), 2),
      r02AdrNetR: round((runCache.get("R02_NO_ADR_GATE")?.trades.filter((t) => t.month === m) ?? []).reduce((s, t) => s + t.netR, 0), 2),
      r03MagNetR: round((runCache.get("R03_NO_OPPOSING_MAGNET")?.trades.filter((t) => t.month === m) ?? []).reduce((s, t) => s + t.netR, 0), 2),
      r05PlcNetR: round((runCache.get("R05_NO_POST_LOSS_COOLDOWN")?.trades.filter((t) => t.month === m) ?? []).reduce((s, t) => s + t.netR, 0), 2),
      r07PwcNetR: round((runCache.get("R07_NO_POST_WIN_COOLDOWN")?.trades.filter((t) => t.month === m) ?? []).reduce((s, t) => s + t.netR, 0), 2),
      r08EmaNetR: round((runCache.get("R08_NO_EMA_CHASE")?.trades.filter((t) => t.month === m) ?? []).reduce((s, t) => s + t.netR, 0), 2),
      r10PendNetR: round((runCache.get("R10_ALLOW_PENDING")?.trades.filter((t) => t.month === m) ?? []).reduce((s, t) => s + t.netR, 0), 2),
      r11OvlpNetR: round((runCache.get("R11_ALLOW_OVERLAP")?.trades.filter((t) => t.month === m) ?? []).reduce((s, t) => s + t.netR, 0), 2),
      g5NoSelNetR: round((runCache.get("G5_NO_SELECTION_GATES")?.trades.filter((t) => t.month === m) ?? []).reduce((s, t) => s + t.netR, 0), 2),
      g6UpperNetR: round((runCache.get("G6_DIAGNOSTIC_UPPER_BOUND")?.trades.filter((t) => t.month === m) ?? []).reduce((s, t) => s + t.netR, 0), 2),
      p1WrPct: (() => { const x = mTrades.filter((t) => t.playbookId === "TREND_VALUE_PULLBACK"); return x.length ? round((x.filter((t) => t.netR > 0).length / x.length) * 100, 2) : 0; })(),
      p3WrPct: (() => { const x = mTrades.filter((t) => t.playbookId === "RANGE_SWEEP_REVERSION"); return x.length ? round((x.filter((t) => t.netR > 0).length / x.length) * 100, 2) : 0; })(),
    });
  }
  writeCsv(path.join(OUT_DIR, "02_COMPLETE_OPPORTUNITY_FUNNEL.csv"), funnelRows);
  writeCsv(path.join(OUT_DIR, "14_MONTHLY_COMPARISON.csv"), monthlyCompRows);

  // Build isolated category summary JSON inside manifest
  const rejCategorySummary: Record<string, unknown> = {};
  for (const [k, v] of [...rejSimByCode.entries()].sort()) {
    const netR = round(v.rs.reduce((s, x) => s + x, 0), 2);
    rejCategorySummary[k] = {
      total: v.total,
      reconstructable: v.recon,
      unavailable: v.total - v.recon,
      potentialWins: v.W,
      potentialLosses: v.L,
      potentialBE: v.BE,
      wrPct: v.recon ? round((v.W / v.recon) * 100, 2) : 0,
      pf: pfVal(v.rs),
      netR,
      avgR: v.recon ? round(netR / v.recon, 4) : 0,
    };
  }

  const totalDaysGenLt3 = allEligibleDays.filter((d) => (baseRun.signalsByDay.get(d) ?? 0) < 3).length;
  const manifest = {
    phase: "PHASE_10B_COMPLETE_RESEARCH",
    generatedAtUtc: new Date().toISOString(),
    runtimeMs: Date.now() - tStart,
    instrument: "XAUUSD",
    mode: "SCALP",
    baselineStrategy: "V4_5_COMPOUNDER (B0)",
    costMode: "ZERO_COST",
    raw1mCsvSha256: rawSha256,
    raw1mBars: allBars.length,
    sqlite22MonthsStatus: "UNVERIFIED_SQLITE_MISSING",
    forwardReserveCutoff: "2026-12-30T00:00:00.000Z",
    srcModified: false,
    baselineReconciliation: {
      eligibleDays: allEligibleDays.length,
      daysGenLt3: totalDaysGenLt3,
      detected: baseRun.detected,
      rejected: baseRun.rejected,
      generated: baseRun.generated,
      pending: baseRun.pending,
      overlapping: baseRun.overlapping,
      executed: baseStats.n,
      wins: baseStats.W,
      losses: baseStats.L,
      breakevens: baseStats.BE,
      wrPct: baseStats.wrPct,
      pf: baseStats.pf,
      netR: baseStats.netR,
      expR: baseStats.expR,
      maxDdR: baseStats.maxDdR,
      maxDdEqPct: baseStats.maxDdEqPct,
      avgExecPerDay: round(baseStats.n / 170, 2),
      daysWith3to5Executed: baseStats.d3to5,
    },
    isolatedRejectionCategories: rejCategorySummary,
    experimentCount: indivRows.length + combRows.length - 1,
  };
  fs.writeFileSync(path.join(OUT_DIR, "19_RESEARCH_MANIFEST.json"), JSON.stringify(manifest, null, 2));

  console.log("\n=== ISOLATED REJECTION CATEGORY SUMMARY (R01..R11) ===");
  console.log(JSON.stringify(rejCategorySummary, null, 2));
  console.log(`\nPhase 10B runner completed in ${((Date.now() - tStart) / 1000).toFixed(1)}s`);
}

main().catch((err) => {
  console.error("PHASE10B_FATAL:", err);
  process.exit(1);
});
