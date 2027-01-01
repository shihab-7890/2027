/**
 * Headless 12-Month Manual-Style Trading Journal Builder (2026-01-01 to 2026-12-29 UTC).
 *
 * STRICT SAFETY LOCKS:
 * - Read-only on all strategy logic, production profiles, and UI code.
 * - Strictly refuses any candle at or after 2026-12-30T00:00:00Z.
 * - Never fabricates missing months or inserts synthetic candles.
 * - Writes outputs exclusively under data/audit/12m-journal/.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { analyzeMergedCandlesStartToEnd } from "../data/audit/phase10c-11/research-core/range-analyzer";
import { resolveScalpProfile } from "../data/audit/phase10c-11/research-core/production-profiles";
import { isXauMarketClosedUtc } from "../data/audit/phase10c-11/research-core/regime-gate";
import { TF_MS } from "../data/audit/phase10c-11/research-core/types";
import type { Candle, Direction, TradeDossier } from "../src/core/types";
import {
  RESEARCH_COST_MODELS,
  SEALED_CUTOFF_MS,
  computeAtr,
  roundNum,
  type CostMode,
} from "../src/core/research-strategies";

const RAW_CSV_PATH = path.resolve("data/audit/phase10c-11/source-data/02_RAW_1M_CANDLES.csv");
const EXPECTED_SHA256 = "321c6cf67f9069d617472ff498224846a827031f6925f0b706a3d4f8676ffe80";
const OUT_DIR = path.resolve("data/audit/12m-journal");
const MONTHLY_DIR = path.join(OUT_DIR, "monthly_journals");

const ALL_2026_MONTHS = [
  "2026-01",
  "2026-02",
  "2026-03",
  "2026-04",
  "2026-05",
  "2026-06",
  "2026-07",
  "2026-08",
  "2026-09",
  "2026-10",
  "2026-11",
  "2026-12",
] as const;

const EVAL_SEGMENTS_2026 = [
  {
    id: "SEG_2026_JAN_APR",
    warmupStartMs: Date.parse("2025-12-08T00:00:00Z"),
    startMs: Date.parse("2026-01-01T00:00:00Z"),
    endMs: Date.parse("2026-04-30T23:59:59.999Z"),
    months: ["2026-01", "2026-02", "2026-03", "2026-04"],
  },
  {
    id: "SEG_2026_AUG",
    warmupStartMs: Date.parse("2026-07-08T00:00:00Z"),
    startMs: Date.parse("2026-08-01T00:00:00Z"),
    endMs: Date.parse("2026-08-31T23:59:59.999Z"),
    months: ["2026-08"],
  },
  {
    id: "SEG_2026_DEC",
    warmupStartMs: Date.parse("2026-11-07T00:00:00Z"),
    startMs: Date.parse("2026-12-01T00:00:00Z"),
    endMs: Date.parse("2026-12-29T23:59:59.999Z"),
    months: ["2026-12"],
  },
] as const;

const EVAL_MONTH_SET = new Set(["2026-01", "2026-02", "2026-03", "2026-04", "2026-08", "2026-12"]);
const WARMUP_ONLY_MONTH_SET = new Set(["2026-07", "2026-11"]);

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function dayIso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
function monthIso(ms: number): string {
  return dayIso(ms).slice(0, 7);
}
function timeIso(ms: number): string {
  return new Date(ms).toISOString().slice(11, 16);
}
function csvEscape(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return /[,"\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}
function writeCsv(filePath: string, headers: string[], rows: Record<string, unknown>[]): void {
  const lines = [headers.join(",")];
  for (const r of rows) {
    lines.push(headers.map((h) => csvEscape(r[h])).join(","));
  }
  fs.writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
}
function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
function fmtR(v: number): string {
  return `${v >= 0 ? "+" : ""}${v.toFixed(2)}R`;
}

function classifySessionBucket(ms: number): string {
  const d = new Date(ms);
  const m = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (m < 7 * 60) return "ASIAN";
  if (m < 9 * 60 + 30) return "LONDON_OPEN";
  if (m < 12 * 60) return "LONDON_MID";
  if (m < 16 * 60) return "NY_OPEN_OVERLAP";
  return "NY_LATE";
}

function shortSetup(playbookId: string | undefined): string {
  if (playbookId === "TREND_VALUE_PULLBACK") return "P1";
  if (playbookId === "RANGE_SWEEP_REVERSION") return "P3";
  if (playbookId === "OPENING_MOMENTUM") return "OM";
  return playbookId ?? "UNK";
}

function loadRawCandles(): { bars: Candle[]; sha256: string } {
  const buf = fs.readFileSync(RAW_CSV_PATH);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  if (sha256 !== EXPECTED_SHA256) {
    throw new Error(`RAW_SHA256_MISMATCH: got ${sha256}`);
  }
  const map = new Map<number, Candle>();
  const lines = buf.toString("utf8").split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const ln = lines[i];
    if (!ln) continue;
    const c = ln.split(",");
    const t = Number(c[0]);
    if (!Number.isFinite(t)) continue;
    if (t >= SEALED_CUTOFF_MS) {
      throw new Error(`SEALED_DATA_VIOLATION: candle timestamp ${t} >= 2026-12-30T00:00:00Z`);
    }
    map.set(t, {
      time: t,
      open: Number(c[2]),
      high: Number(c[3]),
      low: Number(c[4]),
      close: Number(c[5]),
      volume: Number(c[6]),
      completeness: 1,
    });
  }
  const bars = [...map.values()].sort((a, b) => a.time - b.time);
  return { bars, sha256 };
}

function computeEmaSeries(closes: number[], period: number): number[] {
  const out: number[] = [];
  const k = 2 / (period + 1);
  let ema = 0;
  for (let i = 0; i < closes.length; i++) {
    if (i === 0) ema = closes[i];
    else ema = closes[i] * k + ema * (1 - k);
    out.push(ema);
  }
  return out;
}

interface CompletedTfBar extends Candle {
  availableAtMs: number;
}

function buildCompletedTfBars(bars1m: readonly Candle[], tfMinutes: number): CompletedTfBar[] {
  const tfMs = tfMinutes * 60_000;
  const out: CompletedTfBar[] = [];
  let bucketStart = -1;
  let cur: Candle | null = null;
  for (const b of bars1m) {
    if (isXauMarketClosedUtc(b.time, b)) continue;
    const bs = Math.floor(b.time / tfMs) * tfMs;
    if (cur && bs > bucketStart) {
      out.push({ ...cur, availableAtMs: Math.max(bucketStart + tfMs, cur.time + 60_000) });
      cur = null;
    }
    if (!cur) {
      bucketStart = bs;
      cur = {
        time: bs,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
        completeness: 1,
      };
    } else {
      if (b.high > cur.high) cur.high = b.high;
      if (b.low < cur.low) cur.low = b.low;
      cur.close = b.close;
      cur.volume += b.volume;
    }
  }
  if (cur && bars1m.length > 0) {
    const lastClose = bars1m[bars1m.length - 1].time + 60_000;
    if (lastClose >= bucketStart + tfMs) {
      out.push({ ...cur, availableAtMs: Math.max(bucketStart + tfMs, lastClose) });
    }
  }
  return out;
}

interface ContextIndex {
  get: (decisionMs: number) => {
    m5Atr: number;
    h1Trend: string;
    m15Context: string;
    m5TriggerClv: number;
    volRegime: string;
    missingPre15m: number;
  };
}

function buildCausalContextIndex(bars1m: readonly Candle[]): ContextIndex {
  const m5 = buildCompletedTfBars(bars1m, 5);
  const m15 = buildCompletedTfBars(bars1m, 15);
  const h1 = buildCompletedTfBars(bars1m, 60);

  const m5AtrArr: number[] = m5.map((_b, i) =>
    i >= 14 ? computeAtr(m5.slice(i - 14, i + 1), 14) : computeAtr(m5.slice(0, i + 1), 14)
  );
  const h1AtrArr: number[] = h1.map((_b, i) =>
    i >= 14 ? computeAtr(h1.slice(i - 14, i + 1), 14) : computeAtr(h1.slice(0, i + 1), 14)
  );
  const h1Ema20 = computeEmaSeries(
    h1.map((b) => b.close),
    20
  );

  const present1m = new Set<number>();
  for (const b of bars1m) {
    if (!isXauMarketClosedUtc(b.time, b)) present1m.add(b.time);
  }

  const findAt = (arr: CompletedTfBar[], t: number): number => {
    let lo = 0;
    let hi = arr.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid].availableAtMs <= t) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  };

  return {
    get(decisionMs: number) {
      const i5 = findAt(m5, decisionMs);
      const i15 = findAt(m15, decisionMs);
      const i1 = findAt(h1, decisionMs);

      const m5Atr = i5 >= 0 ? m5AtrArr[i5] : 0;
      const b5 = i5 >= 0 ? m5[i5] : null;
      const m5Rng = b5 ? b5.high - b5.low : 0;
      const m5TriggerClv = m5Rng > 0 && b5 ? (b5.close - b5.low) / m5Rng : 0.5;

      // Volatility regime vs prior 100 completed M5 ATRs
      let volRegime = "NORMAL_VOL";
      if (i5 >= 20) {
        const winStart = Math.max(0, i5 - 100);
        const hist = m5AtrArr.slice(winStart, i5);
        if (hist.length > 0) {
          const rank = hist.filter((x) => x <= m5Atr).length / hist.length;
          volRegime = rank < 0.33 ? "LOW_VOL" : rank > 0.67 ? "HIGH_VOL" : "NORMAL_VOL";
        }
      }

      // H1 trend context (strictly causal)
      let h1Trend = "NEUTRAL";
      if (i1 >= 3) {
        const c = h1[i1].close;
        const ema = h1Ema20[i1];
        const emaPrev = h1Ema20[i1 - 3];
        const atr1 = Math.max(0.01, h1AtrArr[i1]);
        const dist = (c - ema) / atr1;
        const slope = ema - emaPrev;
        if (dist >= 0.5 && slope > 0) h1Trend = "STRONG_BULL";
        else if (c > ema && slope >= 0) h1Trend = "BULL";
        else if (dist <= -0.5 && slope < 0) h1Trend = "STRONG_BEAR";
        else if (c < ema && slope <= 0) h1Trend = "BEAR";
        else h1Trend = "NEUTRAL";
      }

      // M15 context (directional efficiency over last 8 completed M15 bars)
      let m15Context = "CHOPPY";
      if (i15 >= 8) {
        const slice = m15.slice(i15 - 7, i15 + 1);
        const net = slice[7].close - slice[0].close;
        let travel = 0;
        for (let k = 1; k < slice.length; k++) travel += Math.abs(slice[k].close - slice[k - 1].close);
        const eff = travel > 0 ? Math.abs(net) / travel : 0;
        const lastRng = slice[7].high - slice[7].low;
        const prevRanges = m15.slice(Math.max(0, i15 - 20), i15).map((x) => x.high - x.low);
        const medRng = median(prevRanges);
        if (medRng > 0 && lastRng >= 1.5 * medRng && eff >= 0.45) {
          m15Context = net > 0 ? "EXPANSION_UP" : "EXPANSION_DN";
        } else if (eff >= 0.55) {
          m15Context = net > 0 ? "TREND_UP" : "TREND_DN";
        } else if (eff <= 0.25) {
          m15Context = "BALANCED_RANGE";
        } else {
          m15Context = "CHOPPY";
        }
      }

      // Missing eligible M1 bars in [decisionMs - 15m, decisionMs)
      let missingPre15m = 0;
      for (let t = decisionMs - 15 * 60_000; t < decisionMs; t += 60_000) {
        if (!isXauMarketClosedUtc(t) && !present1m.has(t)) missingPre15m += 1;
      }

      return { m5Atr, h1Trend, m15Context, m5TriggerClv, volRegime, missingPre15m };
    },
  };
}

interface CoverageRow {
  month: string;
  status: "FULL_EVAL" | "WARMUP_ONLY" | "MISSING";
  rawBars: number;
  eligibleDays: number;
  missingEligibleM1: number;
  minUtc: string;
  maxUtc: string;
}

function audit2026Coverage(allBars: readonly Candle[]): CoverageRow[] {
  const byMonth = new Map<string, Candle[]>();
  for (const b of allBars) {
    const m = monthIso(b.time);
    if (!m.startsWith("2026-")) continue;
    let arr = byMonth.get(m);
    if (!arr) {
      arr = [];
      byMonth.set(m, arr);
    }
    arr.push(b);
  }

  const rows: CoverageRow[] = [];
  for (const m of ALL_2026_MONTHS) {
    const arr = byMonth.get(m) ?? [];
    if (arr.length === 0) {
      rows.push({
        month: m,
        status: "MISSING",
        rawBars: 0,
        eligibleDays: 0,
        missingEligibleM1: 0,
        minUtc: "N/A",
        maxUtc: "N/A",
      });
      continue;
    }
    const status = EVAL_MONTH_SET.has(m)
      ? "FULL_EVAL"
      : WARMUP_ONLY_MONTH_SET.has(m)
        ? "WARMUP_ONLY"
        : "MISSING";
    const ds = new Set<string>();
    const present = new Set<number>();
    for (const b of arr) {
      present.add(b.time);
      if (isXauMarketClosedUtc(b.time, b)) continue;
      const dt = new Date(b.time);
      const wd = dt.getUTCDay();
      const mins = dt.getUTCHours() * 60 + dt.getUTCMinutes();
      if (wd > 0 && wd < 6 && mins >= 390 && mins < 1050) ds.add(dayIso(b.time));
    }
    // Count missing eligible M1 minutes within [min, max] for that month
    let missing = 0;
    const minT = arr[0].time;
    const maxT = arr[arr.length - 1].time;
    for (let t = minT; t <= maxT; t += 60_000) {
      if (!isXauMarketClosedUtc(t) && !present.has(t)) missing += 1;
    }
    rows.push({
      month: m,
      status,
      rawBars: arr.length,
      eligibleDays: ds.size,
      missingEligibleM1: missing,
      minUtc: new Date(minT).toISOString().slice(0, 16) + "Z",
      maxUtc: new Date(maxT).toISOString().slice(0, 16) + "Z",
    });
  }
  return rows;
}

function computeEligibleDays(bars: readonly Candle[], startMs: number, endMs: number): string[] {
  const ds = new Set<string>();
  for (const b of bars) {
    if (b.time < startMs || b.time > endMs || isXauMarketClosedUtc(b.time, b)) continue;
    const dt = new Date(b.time);
    const wd = dt.getUTCDay();
    const minutes = dt.getUTCHours() * 60 + dt.getUTCMinutes();
    if (wd > 0 && wd < 6 && minutes >= 390 && minutes < 1050) ds.add(dayIso(b.time));
  }
  return [...ds].sort();
}

interface RawSignalRec {
  id: string;
  month: string;
  decisionMs: number;
  playbookId: string;
  direction: Direction;
  sessionBucket: string;
  deskStatus: string;
  stressOutcome: "FILLED" | "PENDING" | "OVERLAP" | "VETOED" | "UNFILLED";
  stressR: number;
  zeroR: number;
}

interface JournalRow {
  trade_no: number;
  month: string;
  utc_date: string;
  utc_time: string;
  day_of_week: string;
  session: string;
  profile: string;
  setup: string;
  direction: Direction;
  trade_order_in_day: number;
  signals_in_rolling_2h: number;
  minutes_since_prev_trade: number | "";
  prev_trade_outcome: string;
  entry_price: number;
  sl_price: number;
  tp_price: number;
  sl_dollars: number;
  tp_dollars: number;
  planned_rr: number;
  m5_atr_dollars: number;
  sl_atr_ratio: number;
  h1_trend_context: string;
  m15_context: string;
  m5_trigger_clv: number;
  volatility_regime: string;
  missing_m1_pre_15m: number;
  fill_price: number;
  open_gap_dollars: number;
  cost_dollars: number;
  cost_drag_R: number;
  exit_time: string;
  hold_minutes: number;
  exit_reason: string;
  mfe_R: number;
  mae_R: number;
  reached_0_5R: boolean;
  reached_0_8R: boolean;
  minutes_to_mfe: number;
  profit_giveback_R: number;
  outcome: string;
  zero_cost_R: number;
  stress_cost_R: number;
  cum_stress_R: number;
  failure_or_win_tag: string;
  plain_english_journal_note: string;
  // internal helpers
  _decisionMs: number;
  _fillMs: number;
  _exitMs: number;
  _id: string;
}

function isCounterHtf(dir: Direction, h1Trend: string): boolean {
  if (dir === "LONG" && (h1Trend === "BEAR" || h1Trend === "STRONG_BEAR")) return true;
  if (dir === "SHORT" && (h1Trend === "BULL" || h1Trend === "STRONG_BULL")) return true;
  return false;
}

function assignTag(r: {
  stressR: number;
  zeroR: number;
  exitReason: string;
  maeR: number; // <= 0
  mfeR: number; // >= 0
  costDragR: number;
  slDollars: number;
  signalsIn2h: number;
  minsSincePrev: number | null;
  prevOutcome: string;
  direction: Direction;
  h1Trend: string;
}): string {
  if (r.stressR > 0) {
    const hitTp = r.exitReason.includes("TP");
    if (hitTp && r.maeR >= -0.35 && r.costDragR < 0.08) return "WIN_CLEAN_DIRECT";
    if (hitTp && r.maeR < -0.5) return "WIN_DEEP_HEAT_RECOVERY";
    if (r.costDragR >= 0.1) return "WIN_HIGH_COST_SURVIVOR";
    return "WIN_STANDARD";
  }
  const forcedOrTime =
    r.exitReason.includes("FLAT") || r.exitReason.includes("TIME_STOP") || r.exitReason.includes("END");
  if (forcedOrTime) return "LOSS_FORCED_OR_TIME";
  if (r.zeroR > 0 || r.costDragR >= 0.12) return "LOSS_COST_FLIPPED";
  if (r.signalsIn2h >= 3 || (r.prevOutcome === "LOSS" && r.minsSincePrev !== null && r.minsSincePrev <= 45)) {
    return "LOSS_BURST_CHOP_REENTRY";
  }
  if (r.mfeR >= 0.8) return "LOSS_NEAR_MISS_REVERSAL";
  if (r.mfeR < 0.5) return "LOSS_IMMEDIATE_BLOWOUT";
  return "LOSS_COUNTER_HTF_TREND";
}

function buildJournalNote(row: {
  direction: Direction;
  setup: string;
  session: string;
  holdMins: number;
  mfeR: number;
  maeR: number;
  slDollars: number;
  costDragR: number;
  zeroR: number;
  stressR: number;
  tag: string;
  signalsIn2h: number;
  minsSincePrev: number | null;
  prevOutcome: string;
  h1Trend: string;
  exitReason: string;
  openGap: number;
}): string {
  const gapTxt = Math.abs(row.openGap) >= 0.15 ? `, gap ${row.openGap >= 0 ? "+" : ""}$${row.openGap.toFixed(2)}` : "";
  const h1Tag = isCounterHtf(row.direction, row.h1Trend) ? ` vs ${row.h1Trend} H1` : ` (${row.h1Trend} H1)`;
  const burstTxt =
    row.signalsIn2h >= 3 ? ` inside a ${row.signalsIn2h}-signal 2h burst` : "";
  const reentryTxt =
    row.prevOutcome === "LOSS" && row.minsSincePrev !== null && row.minsSincePrev <= 60
      ? `, ${row.minsSincePrev}m after prior SL`
      : "";

  if (row.stressR > 0) {
    const style =
      row.tag === "WIN_CLEAN_DIRECT"
        ? "clean follow-through"
        : row.tag === "WIN_DEEP_HEAT_RECOVERY"
          ? "deep-heat recovery"
          : row.tag === "WIN_HIGH_COST_SURVIVOR"
            ? "survived heavy spread drag"
            : "standard win";
    return `${row.direction} ${row.setup} in ${row.session} won ${fmtR(row.stressR)} net (${fmtR(row.zeroR)} gross) in ${row.holdMins}m via ${row.exitReason} (${style}): MAE ${row.maeR.toFixed(2)}R, SL $${row.slDollars.toFixed(2)}, cost ${row.costDragR.toFixed(2)}R${gapTxt}${h1Tag}.`;
  }

  let why = "";
  if (row.tag === "LOSS_COST_FLIPPED") {
    why = row.zeroR > 0
      ? `gross winner (${fmtR(row.zeroR)}) flipped negative by ${row.costDragR.toFixed(2)}R friction (SL $${row.slDollars.toFixed(2)})`
      : `friction-heavy stop (cost ${row.costDragR.toFixed(2)}R on SL $${row.slDollars.toFixed(2)}, MFE ${fmtR(row.mfeR)})`;
  } else if (row.tag === "LOSS_BURST_CHOP_REENTRY") {
    why = `chop/tilt entry (MFE ${fmtR(row.mfeR)}, SL $${row.slDollars.toFixed(2)}, cost ${row.costDragR.toFixed(2)}R)`;
  } else if (row.tag === "LOSS_NEAR_MISS_REVERSAL") {
    why = `reached ${fmtR(row.mfeR)} before reversing to SL (giveback ${(row.mfeR - row.stressR).toFixed(2)}R)`;
  } else if (row.tag === "LOSS_IMMEDIATE_BLOWOUT") {
    why = `never reached +0.50R (MFE ${fmtR(row.mfeR)}, SL $${row.slDollars.toFixed(2)}, cost ${row.costDragR.toFixed(2)}R)`;
  } else if (row.tag === "LOSS_FORCED_OR_TIME") {
    why = `closed via ${row.exitReason} after ${row.holdMins}m (MFE ${fmtR(row.mfeR)}, MAE ${row.maeR.toFixed(2)}R)`;
  } else {
    why = `peaked at ${fmtR(row.mfeR)} and reversed${h1Tag} (SL $${row.slDollars.toFixed(2)}, cost ${row.costDragR.toFixed(2)}R)`;
  }
  return `${row.direction} ${row.setup} in ${row.session} lost ${fmtR(row.stressR)} net (${fmtR(row.zeroR)} gross) in ${row.holdMins}m: ${why}${gapTxt}${burstTxt}${reentryTxt}.`;
}

function runCanonicalProfile(
  profile: "E02" | "B0",
  segments: { id: string; startMs: number; endMs: number; bars: Candle[] }[],
  costMode: CostMode
) {
  const base = resolveScalpProfile("XAUUSD", "V4_5_COMPOUNDER").overrides;
  const overrides = { ...base };
  delete overrides.costPreset;
  delete overrides.signalGateReferenceCostPreset;
  const costModel = RESEARCH_COST_MODELS[costMode];

  const allSignals: { segId: string; d: TradeDossier; decisionMs: number; phys: any }[] = [];
  const execTrades: {
    segId: string;
    d: TradeDossier;
    decisionMs: number;
    fillMs: number;
    exitMs: number;
    fillPrice: number;
    exitPrice: number;
    exitReason: string;
    outcome: string;
    netR: number;
    mfeR: number;
    maeR: number;
    barsHeld: number;
  }[] = [];

  for (const seg of segments) {
    const res = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: seg.bars,
      analysisStartMs: seg.startMs,
      analysisEndMs: seg.endMs,
      riskPctOverride: 0.25,
      costModel,
      strategyOverrides: overrides,
      autoApprovePolicy: base.autoApprovePolicy,
      researchAdmission:
        profile === "B0"
          ? undefined
          : (d, _t, admitted) => {
              if (admitted) return true;
              if (d.deskRecommendation === "AUTO_VETO" || d.setupGrade === "C") return false;
              return d.playbookId === "RANGE_SWEEP_REVERSION" && d.direction === "LONG";
            },
    });
    const physMap = new Map(res.signalPhysics.map((p) => [p.dossierId, p]));
    for (const d of res.signals) {
      const dec = d.triggerCandleTime + TF_MS[d.triggerTimeframe];
      if (dec < seg.startMs || dec > seg.endMs || !EVAL_MONTH_SET.has(monthIso(dec))) continue;
      const p = physMap.get(d.id);
      allSignals.push({ segId: seg.id, d, decisionMs: dec, phys: p });
      if (p && (p.simStatus === "WIN" || p.simStatus === "LOSS" || p.simStatus === "BREAKEVEN")) {
        if (!p.fillTime || !p.exitTime || !EVAL_MONTH_SET.has(monthIso(p.fillTime))) continue;
        execTrades.push({
          segId: seg.id,
          d,
          decisionMs: dec,
          fillMs: p.fillTime,
          exitMs: p.exitTime,
          fillPrice: p.fillPrice ?? d.intendedEntry,
          exitPrice: p.exitPrice ?? d.intendedEntry,
          exitReason: p.exitReason ?? (p.simStatus === "WIN" ? "TP" : "SL"),
          outcome: p.simStatus,
          netR: p.netR ?? 0,
          mfeR: p.mfeR ?? 0,
          maeR: p.maeR ?? 0,
          barsHeld: p.barsHeld ?? 0,
        });
      }
    }
  }
  execTrades.sort((a, b) => a.fillMs - b.fillMs || a.d.id.localeCompare(b.d.id));
  allSignals.sort((a, b) => a.decisionMs - b.decisionMs || a.d.id.localeCompare(b.d.id));
  return { allSignals, execTrades };
}

function calcPathMetrics(params: {
  bars: readonly Candle[];
  barIdxByTime: Map<number, number>;
  fillMs: number;
  exitMs: number;
  fillPrice: number;
  direction: Direction;
  plannedRiskUsd: number;
  stressR: number;
  exitReason: string;
}): { mfeR: number; maeR: number; reached05: boolean; reached08: boolean; minsToMfe: number } {
  const iStart = params.barIdxByTime.get(params.fillMs);
  const iEnd = params.barIdxByTime.get(params.exitMs);
  if (iStart === undefined || iEnd === undefined || !(params.plannedRiskUsd > 0)) {
    return { mfeR: 0, maeR: 0, reached05: false, reached08: false, minsToMfe: 0 };
  }
  let mfe = 0;
  let mae = 0; // <= 0
  let minsToMfe = 0;
  let reached05 = false;
  let reached08 = false;
  for (let i = iStart; i <= iEnd && i < params.bars.length; i++) {
    const b = params.bars[i];
    const fav =
      params.direction === "LONG" ? b.high - params.fillPrice : params.fillPrice - b.low;
    const adv =
      params.direction === "LONG" ? b.low - params.fillPrice : params.fillPrice - b.high;
    const favR = Math.max(0, fav / params.plannedRiskUsd);
    const advR = Math.min(0, adv / params.plannedRiskUsd);
    const isSlExitBar = i === iEnd && params.exitReason === "SL";
    // Conservative SL-first: on SL exit bar do not credit intrabar favorable spike as reached before SL
    if (!isSlExitBar) {
      if (favR > mfe) {
        mfe = favR;
        minsToMfe = Math.round((b.time - params.fillMs) / 60_000);
      }
      if (favR >= 0.5) reached05 = true;
      if (favR >= 0.8) reached08 = true;
    }
    if (advR < mae) mae = advR;
  }
  return {
    mfeR: roundNum(mfe, 2),
    maeR: roundNum(mae, 2),
    reached05,
    reached08,
    minsToMfe,
  };
}

interface BurstRow {
  burst_id: string;
  month: string;
  window_start_utc: string;
  window_end_utc: string;
  signal_count: number;
  filled_count: number;
  pending_count: number;
  overlap_count: number;
  net_zero_R: number;
  net_stress_R: number;
  sessions: string;
  setups: string;
}

function buildBursts(rawSignals: RawSignalRec[]): BurstRow[] {
  const twoH = 120 * 60_000;
  // Greedy non-overlapping peak-window extraction for clean trader audit
  const candidates: { startIdx: number; endIdx: number; count: number }[] = [];
  let r = 0;
  for (let l = 0; l < rawSignals.length; l++) {
    while (r < rawSignals.length && rawSignals[r].decisionMs - rawSignals[l].decisionMs <= twoH) {
      r++;
    }
    const cnt = r - l;
    if (cnt >= 3) {
      candidates.push({ startIdx: l, endIdx: r - 1, count: cnt });
    }
  }
  // Pick highest-count windows first, skipping overlapping signal ranges
  candidates.sort(
    (a, b) =>
      b.count - a.count || rawSignals[a.startIdx].decisionMs - rawSignals[b.startIdx].decisionMs
  );
  const used = new Set<number>();
  const picked: { startIdx: number; endIdx: number }[] = [];
  for (const c of candidates) {
    let overlap = false;
    for (let i = c.startIdx; i <= c.endIdx; i++) {
      if (used.has(i)) {
        overlap = true;
        break;
      }
    }
    if (overlap) continue;
    for (let i = c.startIdx; i <= c.endIdx; i++) used.add(i);
    picked.push({ startIdx: c.startIdx, endIdx: c.endIdx });
  }
  picked.sort((a, b) => rawSignals[a.startIdx].decisionMs - rawSignals[b.startIdx].decisionMs);

  return picked.map((p, idx) => {
    const slice = rawSignals.slice(p.startIdx, p.endIdx + 1);
    const filled = slice.filter((s) => s.stressOutcome === "FILLED");
    const pending = slice.filter((s) => s.stressOutcome === "PENDING");
    const ovlp = slice.filter((s) => s.stressOutcome === "OVERLAP");
    const sessions = [...new Set(slice.map((s) => s.sessionBucket))].join("|");
    const setups = [...new Set(slice.map((s) => `${shortSetup(s.playbookId)}_${s.direction}`))].join("|");
    return {
      burst_id: `B${String(idx + 1).padStart(3, "0")}`,
      month: slice[0].month,
      window_start_utc: new Date(slice[0].decisionMs).toISOString().slice(0, 16) + "Z",
      window_end_utc: new Date(slice[slice.length - 1].decisionMs).toISOString().slice(0, 16) + "Z",
      signal_count: slice.length,
      filled_count: filled.length,
      pending_count: pending.length,
      overlap_count: ovlp.length,
      net_zero_R: roundNum(slice.reduce((s, x) => s + x.zeroR, 0), 2),
      net_stress_R: roundNum(slice.reduce((s, x) => s + x.stressR, 0), 2),
      sessions,
      setups,
    };
  });
}

function calcEqStats(rs: number[], riskPct = 0.25): { ddPct: number; ddR: number; pf: number } {
  let cum = 0;
  let peak = 0;
  let ddR = 0;
  let eq = 100;
  let peakEq = 100;
  let ddPct = 0;
  let gp = 0;
  let gl = 0;
  for (const r of rs) {
    cum += r;
    if (cum > peak) peak = cum;
    ddR = Math.max(ddR, peak - cum);
    eq *= 1 + r * (riskPct / 100);
    if (eq > peakEq) peakEq = eq;
    ddPct = Math.max(ddPct, ((peakEq - eq) / peakEq) * 100);
    if (r > 0) gp += r;
    else gl += -r;
  }
  return {
    ddPct: roundNum(ddPct, 2),
    ddR: roundNum(ddR, 2),
    pf: gl > 0 ? roundNum(gp / gl, 2) : gp > 0 ? 99.99 : 0,
  };
}

function maxSignalsInRolling2h(times: number[]): number {
  const s = [...times].sort((a, b) => a - b);
  let l = 0;
  let best = 0;
  for (let r = 0; r < s.length; r++) {
    while (s[r] - s[l] > 120 * 60_000) l++;
    if (r - l + 1 > best) best = r - l + 1;
  }
  return best;
}

function main() {
  fs.mkdirSync(MONTHLY_DIR, { recursive: true });
  const { bars: allBars, sha256 } = loadRawCandles();
  const coverage = audit2026Coverage(allBars);
  console.log("=== 2026 COVERAGE AUDIT ===");
  for (const c of coverage) {
    console.log(
      `  ${c.month} | ${c.status.padEnd(11)} | bars=${String(c.rawBars).padStart(5)} | eligDays=${String(c.eligibleDays).padStart(2)} | missingM1=${String(c.missingEligibleM1).padStart(4)} | ${c.minUtc} -> ${c.maxUtc}`
    );
  }

  const segments = EVAL_SEGMENTS_2026.map((s) => {
    const bars = allBars.filter((b) => b.time >= s.warmupStartMs && b.time <= s.endMs);
    const barIdxByTime = new Map<number, number>();
    for (let i = 0; i < bars.length; i++) barIdxByTime.set(bars[i].time, i);
    const ctx = buildCausalContextIndex(bars);
    const eligDays = computeEligibleDays(bars, s.startMs, s.endMs);
    return { ...s, bars, barIdxByTime, ctx, eligDays };
  });
  const segById = new Map<string, (typeof segments)[number]>(segments.map((s) => [s.id, s]));

  // Run E02 (primary), B0 (parity), and EXP-002 OM_MIN_STOP_1_5 (optional comparison)
  const e02Zero = runCanonicalProfile("E02", segments, "ZERO_COST");
  const e02Stress = runCanonicalProfile("E02", segments, "STRESS_COST");
  const b0Zero = runCanonicalProfile("B0", segments, "ZERO_COST");
  const b0Stress = runCanonicalProfile("B0", segments, "STRESS_COST");

  // Load optional EXP-002 (OM_MIN_STOP_1_5) comparison from auto-loop output if present
  const omEvalPath = path.resolve("data/audit/auto-loop/eval_OM_MIN_STOP_1_5.json");
  let omZeroTrades: { month: string; netR: number }[] = [];
  let omStressTrades: { month: string; netR: number }[] = [];
  if (fs.existsSync(omEvalPath)) {
    const omJson = JSON.parse(fs.readFileSync(omEvalPath, "utf8")) as {
      tradesZero?: { month: string; netR: number }[];
      tradesStress?: { month: string; netR: number }[];
    };
    omZeroTrades = (omJson.tradesZero ?? []).filter((t) => EVAL_MONTH_SET.has(t.month));
    omStressTrades = (omJson.tradesStress ?? []).filter((t) => EVAL_MONTH_SET.has(t.month));
  }

  // Map ZERO_COST outcomes by dossierId for E02
  const e02ZeroById = new Map(e02Zero.execTrades.map((t) => [t.d.id, t]));
  const e02StressById = new Map(e02Stress.execTrades.map((t) => [t.d.id, t]));

  // Raw signal stream for rolling 2h burst calculation (from STRESS_COST run)
  const rawSignals: RawSignalRec[] = e02Stress.allSignals.map((s) => {
    const zt = e02ZeroById.get(s.d.id);
    const st = e02StressById.get(s.d.id);
    let stressOutcome: RawSignalRec["stressOutcome"] = "UNFILLED";
    if (st) stressOutcome = "FILLED";
    else if (s.phys?.overlapSkipped) stressOutcome = "OVERLAP";
    else if (s.d.deskStatus === "VETOED") stressOutcome = "VETOED";
    else if (s.d.deskStatus === "PENDING") stressOutcome = "PENDING";
    return {
      id: s.d.id,
      month: monthIso(s.decisionMs),
      decisionMs: s.decisionMs,
      playbookId: s.d.playbookId ?? "UNK",
      direction: s.d.direction,
      sessionBucket: classifySessionBucket(s.decisionMs),
      deskStatus: s.d.deskStatus ?? "",
      stressOutcome,
      stressR: st ? roundNum(st.netR, 4) : 0,
      zeroR: zt ? roundNum(zt.netR, 4) : 0,
    };
  });
  const bursts = buildBursts(rawSignals);

  const stressCostModel = RESEARCH_COST_MODELS.STRESS_COST;
  const rtCostUsd =
    stressCostModel.spread + stressCostModel.commissionPerUnit + 2 * stressCostModel.slippagePerSide;

  // Build master journal rows (E02 STRESS_COST executed trades + matched ZERO_COST R)
  const dayCounts = new Map<string, number>();
  let prevFillMs: number | null = null;
  let prevExitMs: number | null = null;
  let prevOutcome = "NONE";
  let cumStressR = 0;

  const journalRows: JournalRow[] = e02Stress.execTrades.map((t, idx) => {
    const seg = segById.get(t.segId)!;
    const ctx = seg.ctx.get(t.decisionMs);
    const zt = e02ZeroById.get(t.d.id);
    const zeroR = zt ? roundNum(zt.netR, 2) : roundNum(t.netR, 2);
    const stressR = roundNum(t.netR, 2);
    cumStressR = roundNum(cumStressR + stressR, 2);

    const dIso = dayIso(t.fillMs);
    const orderInDay = (dayCounts.get(dIso) ?? 0) + 1;
    dayCounts.set(dIso, orderInDay);

    const signalsIn2h = rawSignals.filter(
      (s) => s.decisionMs <= t.decisionMs && s.decisionMs >= t.decisionMs - 120 * 60_000
    ).length;

    const minsSincePrev =
      prevExitMs !== null && dayIso(prevExitMs) === dIso
        ? Math.max(0, Math.round((t.fillMs - prevExitMs) / 60_000))
        : prevFillMs !== null && dayIso(prevFillMs) === dIso
          ? Math.max(0, Math.round((t.fillMs - prevFillMs) / 60_000))
          : null;
    const prevOutForThis = prevExitMs !== null && dayIso(prevExitMs) === dIso ? prevOutcome : "NONE";

    const slDollars = roundNum(Math.abs(t.fillPrice - t.d.stopLoss), 2);
    const tpDollars = roundNum(Math.abs(t.d.takeProfit - t.fillPrice), 2);
    const remainingCost = stressCostModel.spread * 0.5 + stressCostModel.commissionPerUnit + stressCostModel.slippagePerSide;
    const plannedRiskUsd = slDollars + remainingCost;
    const plannedRR = plannedRiskUsd > 0 ? roundNum((tpDollars - remainingCost) / plannedRiskUsd, 2) : 0;
    const costDragR = plannedRiskUsd > 0 ? roundNum(rtCostUsd / plannedRiskUsd, 3) : 0;
    const openGap =
      t.d.direction === "LONG"
        ? roundNum(t.fillPrice - stressCostModel.spread * 0.5 - stressCostModel.slippagePerSide - t.d.intendedEntry, 2)
        : roundNum(t.d.intendedEntry - (t.fillPrice + stressCostModel.spread * 0.5 + stressCostModel.slippagePerSide), 2);

    const pathM = calcPathMetrics({
      bars: seg.bars,
      barIdxByTime: seg.barIdxByTime,
      fillMs: t.fillMs,
      exitMs: t.exitMs,
      fillPrice: t.fillPrice,
      direction: t.d.direction,
      plannedRiskUsd,
      stressR,
      exitReason: t.exitReason,
    });

    const holdMins = Math.max(1, Math.round((t.exitMs - t.fillMs) / 60_000));
    const setup = shortSetup(t.d.playbookId);
    const sess = classifySessionBucket(t.fillMs);
    const tag = assignTag({
      stressR,
      zeroR,
      exitReason: t.exitReason,
      maeR: pathM.maeR,
      mfeR: pathM.mfeR,
      costDragR,
      slDollars,
      signalsIn2h,
      minsSincePrev,
      prevOutcome: prevOutForThis,
      direction: t.d.direction,
      h1Trend: ctx.h1Trend,
    });
    const note = buildJournalNote({
      direction: t.d.direction,
      setup,
      session: sess,
      holdMins,
      mfeR: pathM.mfeR,
      maeR: pathM.maeR,
      slDollars,
      costDragR,
      zeroR,
      stressR,
      tag,
      signalsIn2h,
      minsSincePrev,
      prevOutcome: prevOutForThis,
      h1Trend: ctx.h1Trend,
      exitReason: t.exitReason,
      openGap,
    });

    const row: JournalRow = {
      trade_no: idx + 1,
      month: monthIso(t.fillMs),
      utc_date: dIso,
      utc_time: timeIso(t.fillMs),
      day_of_week: DAY_NAMES[new Date(t.fillMs).getUTCDay()],
      session: sess,
      profile: "E02",
      setup,
      direction: t.d.direction,
      trade_order_in_day: orderInDay,
      signals_in_rolling_2h: signalsIn2h,
      minutes_since_prev_trade: minsSincePrev === null ? "" : minsSincePrev,
      prev_trade_outcome: prevOutForThis,
      entry_price: roundNum(t.d.intendedEntry, 2),
      sl_price: roundNum(t.d.stopLoss, 2),
      tp_price: roundNum(t.d.takeProfit, 2),
      sl_dollars: slDollars,
      tp_dollars: tpDollars,
      planned_rr: plannedRR,
      m5_atr_dollars: roundNum(ctx.m5Atr, 2),
      sl_atr_ratio: ctx.m5Atr > 0 ? roundNum(slDollars / ctx.m5Atr, 2) : 0,
      h1_trend_context: ctx.h1Trend,
      m15_context: ctx.m15Context,
      m5_trigger_clv: roundNum(ctx.m5TriggerClv, 2),
      volatility_regime: ctx.volRegime,
      missing_m1_pre_15m: ctx.missingPre15m,
      fill_price: roundNum(t.fillPrice, 2),
      open_gap_dollars: openGap,
      cost_dollars: roundNum(rtCostUsd, 2),
      cost_drag_R: roundNum(costDragR, 2),
      exit_time: timeIso(t.exitMs),
      hold_minutes: holdMins,
      exit_reason: t.exitReason,
      mfe_R: pathM.mfeR,
      mae_R: pathM.maeR,
      reached_0_5R: pathM.reached05,
      reached_0_8R: pathM.reached08,
      minutes_to_mfe: pathM.minsToMfe,
      profit_giveback_R: roundNum(Math.max(0, pathM.mfeR - stressR), 2),
      outcome: stressR > 0 ? "WIN" : stressR < 0 ? "LOSS" : "FLAT",
      zero_cost_R: zeroR,
      stress_cost_R: stressR,
      cum_stress_R: cumStressR,
      failure_or_win_tag: tag,
      plain_english_journal_note: note,
      _decisionMs: t.decisionMs,
      _fillMs: t.fillMs,
      _exitMs: t.exitMs,
      _id: t.d.id,
    };

    prevFillMs = t.fillMs;
    prevExitMs = t.exitMs;
    prevOutcome = stressR > 0 ? "WIN" : stressR < 0 ? "LOSS" : "FLAT";
    return row;
  });

  const journalHeaders = [
    "trade_no",
    "month",
    "utc_date",
    "utc_time",
    "day_of_week",
    "session",
    "profile",
    "setup",
    "direction",
    "trade_order_in_day",
    "signals_in_rolling_2h",
    "minutes_since_prev_trade",
    "prev_trade_outcome",
    "entry_price",
    "sl_price",
    "tp_price",
    "sl_dollars",
    "tp_dollars",
    "planned_rr",
    "m5_atr_dollars",
    "sl_atr_ratio",
    "h1_trend_context",
    "m15_context",
    "m5_trigger_clv",
    "volatility_regime",
    "missing_m1_pre_15m",
    "fill_price",
    "open_gap_dollars",
    "cost_dollars",
    "cost_drag_R",
    "exit_time",
    "hold_minutes",
    "exit_reason",
    "mfe_R",
    "mae_R",
    "reached_0_5R",
    "reached_0_8R",
    "minutes_to_mfe",
    "profit_giveback_R",
    "outcome",
    "zero_cost_R",
    "stress_cost_R",
    "cum_stress_R",
    "failure_or_win_tag",
    "plain_english_journal_note",
  ];
  writeCsv(
    path.join(OUT_DIR, "master_trade_journal_2026.csv"),
    journalHeaders,
    journalRows as unknown as Record<string, unknown>[]
  );

  const burstHeaders = [
    "burst_id",
    "month",
    "window_start_utc",
    "window_end_utc",
    "signal_count",
    "filled_count",
    "pending_count",
    "overlap_count",
    "net_zero_R",
    "net_stress_R",
    "sessions",
    "setups",
  ];
  writeCsv(
    path.join(OUT_DIR, "raw_signal_bursts_2026.csv"),
    burstHeaders,
    bursts as unknown as Record<string, unknown>[]
  );

  // Also save compact comparison CSVs for B0 & EXP-002
  writeCsv(
    path.join(OUT_DIR, "comparison_summary_profiles_2026.csv"),
    ["profile", "month", "zero_fills", "zero_wr", "zero_R", "stress_fills", "stress_wr", "stress_R", "stress_pf", "stress_dd_pct"],
    ["E02", "B0", "EXP-002_OM_1.5"].flatMap((prof) =>
      [...EVAL_MONTH_SET].sort().map((m) => {
        const zList =
          prof === "E02"
            ? e02Zero.execTrades.filter((t) => monthIso(t.fillMs) === m).map((t) => t.netR)
            : prof === "B0"
              ? b0Zero.execTrades.filter((t) => monthIso(t.fillMs) === m).map((t) => t.netR)
              : omZeroTrades.filter((t) => t.month === m).map((t) => t.netR);
        const sList =
          prof === "E02"
            ? e02Stress.execTrades.filter((t) => monthIso(t.fillMs) === m).map((t) => t.netR)
            : prof === "B0"
              ? b0Stress.execTrades.filter((t) => monthIso(t.fillMs) === m).map((t) => t.netR)
              : omStressTrades.filter((t) => t.month === m).map((t) => t.netR);
        const eqS = calcEqStats(sList);
        return {
          profile: prof,
          month: m,
          zero_fills: zList.length,
          zero_wr: zList.length ? roundNum((zList.filter((r) => r > 0).length / zList.length) * 100, 2) : 0,
          zero_R: roundNum(zList.reduce((a, b) => a + b, 0), 2),
          stress_fills: sList.length,
          stress_wr: sList.length ? roundNum((sList.filter((r) => r > 0).length / sList.length) * 100, 2) : 0,
          stress_R: roundNum(sList.reduce((a, b) => a + b, 0), 2),
          stress_pf: eqS.pf,
          stress_dd_pct: eqS.ddPct,
        };
      })
    )
  );

  const LOSS_TAGS = [
    "LOSS_IMMEDIATE_BLOWOUT",
    "LOSS_COST_FLIPPED",
    "LOSS_BURST_CHOP_REENTRY",
    "LOSS_NEAR_MISS_REVERSAL",
    "LOSS_COUNTER_HTF_TREND",
    "LOSS_FORCED_OR_TIME",
  ] as const;

  // Generate ALL 12 Monthly Notebooks
  const monthSummaryRows: any[] = [];
  for (const cov of coverage) {
    const m = cov.month;
    const mdPath = path.join(MONTHLY_DIR, `${m}.md`);
    if (cov.status !== "FULL_EVAL") {
      const reason =
        cov.status === "WARMUP_ONLY"
          ? `This month exists locally **only as a partial warmup window** (${cov.minUtc} to ${cov.maxUtc}, ${cov.rawBars.toLocaleString()} raw M1 bars, ${cov.missingEligibleM1} missing eligible M1 minutes) with no preceding 24-day warmup data. No strategy replay or fabricated trades were generated.`
          : `**NO RAW 1-MINUTE CANDLES EXIST** in the local repository (\`data/audit/phase10c-11/source-data/02_RAW_1M_CANDLES.csv\`, and no \`data/finage-desk.sqlite\` is present). Per strict anti-fabrication rules, zero synthetic candles or interpolated results were created.`;
      fs.writeFileSync(
        mdPath,
        `# ${m} — Manual Trading Journal (E02)\n\n> **COVERAGE STATUS: \`${cov.status}\`**\n\n${reason}\n`,
        "utf8"
      );
      monthSummaryRows.push({
        month: m,
        status: cov.status,
        rawSignals: "-",
        max2h: "-",
        fills: "-",
        wrPct: "-",
        zeroR: "-",
        stressR: "-",
        costPerFill: "-",
        ddPct: "-",
        topLeak: cov.status,
      });
      continue;
    }

    const rows = journalRows.filter((r) => r.month === m);
    const zMonth = e02Zero.execTrades.filter((t) => monthIso(t.fillMs) === m);
    const sigs = rawSignals.filter((s) => s.month === m);
    const mBursts = bursts.filter((b) => b.month === m);
    const max2h = maxSignalsInRolling2h(sigs.map((s) => s.decisionMs));

    const wins = rows.filter((r) => r.stress_cost_R > 0);
    const losses = rows.filter((r) => r.stress_cost_R <= 0);
    const zWins = zMonth.filter((t) => t.netR > 0).length;
    const zR = roundNum(zMonth.reduce((s, t) => s + t.netR, 0), 2);
    const sR = roundNum(rows.reduce((s, r) => s + r.stress_cost_R, 0), 2);
    const totalCostDrag = roundNum(zR - sR, 2);
    const eqS = calcEqStats(rows.map((r) => r.stress_cost_R));
    const avgWinR = wins.length ? roundNum(wins.reduce((s, r) => s + r.stress_cost_R, 0) / wins.length, 2) : 0;
    const medHoldWin = wins.length ? roundNum(median(wins.map((r) => r.hold_minutes)), 1) : 0;
    const cleanWins = wins.filter((r) => r.failure_or_win_tag === "WIN_CLEAN_DIRECT").length;
    const deepWins = wins.filter((r) => r.failure_or_win_tag === "WIN_DEEP_HEAT_RECOVERY").length;
    const best3 = [...wins].sort((a, b) => b.stress_cost_R - a.stress_cost_R).slice(0, 3);
    const worst5 = [...losses].sort((a, b) => a.stress_cost_R - b.stress_cost_R).slice(0, 5);

    const lossTagRows = LOSS_TAGS.map((tag) => {
      const sub = losses.filter((r) => r.failure_or_win_tag === tag);
      return { tag, count: sub.length, r: roundNum(sub.reduce((s, x) => s + x.stress_cost_R, 0), 2) };
    }).sort((a, b) => a.r - b.r);

    const topLeak = lossTagRows[0].count > 0 ? `${lossTagRows[0].tag} (${lossTagRows[0].r.toFixed(2)}R)` : "NONE";

    const sessions = ["ASIAN", "LONDON_OPEN", "LONDON_MID", "NY_OPEN_OVERLAP", "NY_LATE"];
    const sessLines = sessions.map((sn) => {
      const sub = rows.filter((r) => r.session === sn);
      const w = sub.filter((r) => r.stress_cost_R > 0).length;
      const net = roundNum(sub.reduce((s, x) => s + x.stress_cost_R, 0), 2);
      return `| ${sn} | ${sub.length} | ${w}/${sub.length - w} | ${sub.length ? ((w / sub.length) * 100).toFixed(1) : "0.0"}% | ${fmtR(net)} |`;
    });
    const setupLines = [
      ["P1 LONG", rows.filter((r) => r.setup === "P1" && r.direction === "LONG")],
      ["P1 SHORT", rows.filter((r) => r.setup === "P1" && r.direction === "SHORT")],
      ["P3 LONG", rows.filter((r) => r.setup === "P3" && r.direction === "LONG")],
      ["P3 SHORT", rows.filter((r) => r.setup === "P3" && r.direction === "SHORT")],
    ].map(([label, sub]) => {
      const arr = sub as JournalRow[];
      const w = arr.filter((r) => r.stress_cost_R > 0).length;
      const net = roundNum(arr.reduce((s, x) => s + x.stress_cost_R, 0), 2);
      return `| ${label} | ${arr.length} | ${w}/${arr.length - w} | ${arr.length ? ((w / arr.length) * 100).toFixed(1) : "0.0"}% | ${fmtR(net)} |`;
    });

    const worstBursts = [...mBursts].sort((a, b) => a.net_stress_R - b.net_stress_R).slice(0, 5);
    const totalBurstStressR = roundNum(mBursts.reduce((s, b) => s + b.net_stress_R, 0), 2);

    const bestSess = sessions
      .map((sn) => ({
        sn,
        n: rows.filter((r) => r.session === sn).length,
        r: roundNum(rows.filter((r) => r.session === sn).reduce((s, x) => s + x.stress_cost_R, 0), 2),
      }))
      .sort((a, b) => b.r - a.r)[0];

    const md = `# ${m} — Manual Trading Journal (E02)

> Coverage: \`FULL_EVAL\` | Raw M1 bars: \`${cov.rawBars.toLocaleString()}\` | Eligible UTC days: \`${cov.eligibleDays}\` | Missing eligible M1: \`${cov.missingEligibleM1}\`

## 1. Month Scorecard
| Metric | Value |
|---|---|
| Eligible UTC Days | ${cov.eligibleDays} |
| Raw Generated Signals | ${sigs.length} (max **${max2h}** in rolling 2h) |
| Executable Fills (STRESS / ZERO) | ${rows.length} / ${zMonth.length} (${(rows.length / cov.eligibleDays).toFixed(2)} / day) |
| W / L / F (STRESS) | ${wins.length} / ${losses.filter((x) => x.stress_cost_R < 0).length} / ${losses.filter((x) => x.stress_cost_R === 0).length} |
| Win Rate (ZERO / STRESS) | ${zMonth.length ? ((zWins / zMonth.length) * 100).toFixed(2) : "0.00"}% / ${rows.length ? ((wins.length / rows.length) * 100).toFixed(2) : "0.00"}% |
| Profit Factor (STRESS) | ${eqS.pf.toFixed(2)} |
| ZERO_COST Net R | ${fmtR(zR)} |
| STRESS_COST Net R (\$0.57/oz) | ${fmtR(sR)} |
| Total Cost Drag (R / R per fill) | ${fmtR(-totalCostDrag)} (${rows.length ? (-totalCostDrag / rows.length).toFixed(3) : "0.000"} R/fill) |
| Max Equity Drawdown (0.25% risk) | ${eqS.ddPct.toFixed(2)}% (${eqS.ddR.toFixed(2)}R) |

## 2. Win Analysis
- **Total wins:** ${wins.length} | **Avg win (STRESS):** ${fmtR(avgWinR)} | **Median hold:** ${medHoldWin}m
- **Win quality:** ${cleanWins} clean direct (${wins.length ? ((cleanWins / wins.length) * 100).toFixed(1) : "0.0"}%) | ${deepWins} deep-heat recovery (${wins.length ? ((deepWins / wins.length) * 100).toFixed(1) : "0.0"}%)

| Time (UTC) | Setup | Session | Hold | Stress R | Note |
|---|---|---|---:|---:|---|
${best3.length ? best3.map((r) => `| ${r.utc_date} ${r.utc_time} | ${r.direction} ${r.setup} | ${r.session} | ${r.hold_minutes}m | ${fmtR(r.stress_cost_R)} | ${r.plain_english_journal_note} |`).join("\n") : "| - | - | - | - | - | No winning trades this month |"}

## 3. Loss Autopsy (Why Trades Failed)
| Loss Tag | Count | Stress R | Share of Losses |
|---|---:|---:|---:|
${lossTagRows.map((x) => `| \`${x.tag}\` | ${x.count} | ${fmtR(x.r)} | ${losses.length ? ((x.count / losses.length) * 100).toFixed(1) : "0.0"}% |`).join("\n")}

## 4. Worst 5 Losing Trades
| Time (UTC) | Setup | Session | SL ($) | MFE / MAE | Hold | Stress R | Tag | Reason |
|---|---|---|---:|---|---:|---:|---|---|
${worst5.length ? worst5.map((r) => `| ${r.utc_date} ${r.utc_time} | ${r.direction} ${r.setup} | ${r.session} | $${r.sl_dollars.toFixed(2)} | +${r.mfe_R.toFixed(2)} / ${r.mae_R.toFixed(2)}R | ${r.hold_minutes}m | ${fmtR(r.stress_cost_R)} | \`${r.failure_or_win_tag}\` | ${r.plain_english_journal_note} |`).join("\n") : "| - | - | - | - | - | - | - | - | No losing trades |"}

## 5. Session, Setup & Direction Split (STRESS_COST)
| Session | Fills | W/L | WR% | Stress R |
|---|---:|---:|---:|---:|
${sessLines.join("\n")}

| Setup / Dir | Fills | W/L | WR% | Stress R |
|---|---:|---:|---:|---:|
${setupLines.join("\n")}

## 6. 2-Hour Signal Burst Audit
- **Burst windows (≥3 signals / 2h):** ${mBursts.length} | **Combined Stress R inside bursts:** ${fmtR(totalBurstStressR)}

| Burst | Window (UTC) | Signals | Filled / Pend / Ovlp | Stress R | Setups |
|---|---|---:|---|---:|---|
${worstBursts.length ? worstBursts.map((b) => `| ${b.burst_id} | ${b.window_start_utc} → ${b.window_end_utc} | ${b.signal_count} | ${b.filled_count}/${b.pending_count}/${b.overlap_count} | ${fmtR(b.net_stress_R)} | ${b.setups} |`).join("\n") : "| - | No 2h burst ≥3 signals | - | - | - | - |"}

## 7. Monthly Trader Takeaway
- **Net result:** ${sR >= 0 ? "Profitable" : "Losing"} month at ${fmtR(sR)} stress-cost (${fmtR(zR)} zero-cost; cost drag ${fmtR(-totalCostDrag)} across ${rows.length} fills).
- **Biggest leak:** \`${lossTagRows[0].tag}\` accounted for ${lossTagRows[0].count}/${losses.length} losses and ${fmtR(lossTagRows[0].r)} stress-cost loss.
- **Best pocket:** \`${bestSess.sn}\` (${bestSess.n} fills, ${fmtR(bestSess.r)} stress-cost); rolling 2h bursts (${mBursts.length} episodes) contributed ${fmtR(totalBurstStressR)}.
`;
    fs.writeFileSync(mdPath, md, "utf8");

    monthSummaryRows.push({
      month: m,
      status: cov.status,
      rawSignals: sigs.length,
      max2h,
      fills: rows.length,
      wrPct: `${rows.length ? ((wins.length / rows.length) * 100).toFixed(1) : "0.0"}%`,
      zeroR: fmtR(zR),
      stressR: fmtR(sR),
      costPerFill: rows.length ? `${(-totalCostDrag / rows.length).toFixed(3)}R` : "0.000R",
      ddPct: `${eqS.ddPct.toFixed(2)}%`,
      topLeak,
    });
  }

  // Build Master 12-Month Summary Report
  const allWins = journalRows.filter((r) => r.stress_cost_R > 0);
  const allLosses = journalRows.filter((r) => r.stress_cost_R <= 0);
  const totalZeroR = roundNum(e02Zero.execTrades.reduce((s, t) => s + t.netR, 0), 2);
  const totalStressR = roundNum(journalRows.reduce((s, r) => s + r.stress_cost_R, 0), 2);
  const totalCostDragAll = roundNum(totalZeroR - totalStressR, 2);
  const eqAll = calcEqStats(journalRows.map((r) => r.stress_cost_R));

  const exDecRows = journalRows.filter((r) => r.month !== "2026-12");
  const exDecZero = e02Zero.execTrades.filter((t) => monthIso(t.fillMs) !== "2026-12");
  const exDecZeroR = roundNum(exDecZero.reduce((s, t) => s + t.netR, 0), 2);
  const exDecStressR = roundNum(exDecRows.reduce((s, r) => s + r.stress_cost_R, 0), 2);
  const eqExDec = calcEqStats(exDecRows.map((r) => r.stress_cost_R));

  const lossRollup = LOSS_TAGS.map((tag) => {
    const sub = allLosses.filter((r) => r.failure_or_win_tag === tag);
    return {
      tag,
      count: sub.length,
      r: roundNum(sub.reduce((s, x) => s + x.stress_cost_R, 0), 2),
      avgSl: sub.length ? roundNum(sub.reduce((s, x) => s + x.sl_dollars, 0) / sub.length, 2) : 0,
      avgCostR: sub.length ? roundNum(sub.reduce((s, x) => s + x.cost_drag_R, 0) / sub.length, 2) : 0,
    };
  }).sort((a, b) => a.r - b.r);

  const top5Bursts = [...bursts].sort((a, b) => a.net_stress_R - b.net_stress_R).slice(0, 5);
  const totalBurstR = roundNum(bursts.reduce((s, b) => s + b.net_stress_R, 0), 2);

  // Best session/setup pockets
  const pockets: { name: string; n: number; w: number; wr: number; r: number }[] = [];
  for (const sn of ["ASIAN", "LONDON_OPEN", "LONDON_MID", "NY_OPEN_OVERLAP", "NY_LATE"]) {
    for (const su of ["P1", "P3"]) {
      const sub = journalRows.filter((r) => r.session === sn && r.setup === su);
      if (sub.length === 0) continue;
      const w = sub.filter((r) => r.stress_cost_R > 0).length;
      pockets.push({
        name: `${sn} × ${su}`,
        n: sub.length,
        w,
        wr: roundNum((w / sub.length) * 100, 1),
        r: roundNum(sub.reduce((s, x) => s + x.stress_cost_R, 0), 2),
      });
    }
  }
  pockets.sort((a, b) => b.r - a.r);

  // Parity roll-ups
  const b0Z = roundNum(b0Zero.execTrades.reduce((s, t) => s + t.netR, 0), 2);
  const b0S = roundNum(b0Stress.execTrades.reduce((s, t) => s + t.netR, 0), 2);
  const omZ = roundNum(omZeroTrades.reduce((s, t) => s + t.netR, 0), 2);
  const omS = roundNum(omStressTrades.reduce((s, t) => s + t.netR, 0), 2);

  const summaryMd = `# 12-Month Manual Trading Journal Summary (2026)

> **HONEST DATA COVERAGE AUDIT (Local Repo — No Synthetic Data):**
> - Source file: \`data/audit/phase10c-11/source-data/02_RAW_1M_CANDLES.csv\` (SHA-256 \`${sha256}\`; no \`data/finage-desk.sqlite\` exists in checkout).
> - Sealed cutoff enforced: strictly \`< 2026-12-30T00:00:00Z\`.
> - **6 of 12 evaluation months present in full** (\`2026-01\`, \`2026-02\`, \`2026-03\`, \`2026-04\`, \`2026-08\`, \`2026-12\`).
> - **2 warmup-only partial months** (\`2026-07\` from Jul 8, \`2026-11\` from Nov 8 — no preceding 24-day warmup, not evaluated).
> - **4 months completely missing from local store** (\`2026-05\`, \`2026-06\`, \`2026-09\`, \`2026-10\`).

## 1. Monthly Coverage & Performance Table (Primary: \`E02\`)
| Month | Status | Signals | Max 2h | Fills (S) | WR% (S) | ZERO_COST R | STRESS_COST R | Cost Drag/Fill | Max DD% | #1 Loss Reason |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
${monthSummaryRows.map((r) => `| ${r.month} | ${r.status} | ${r.rawSignals} | ${r.max2h} | ${r.fills} | ${r.wrPct} | ${r.zeroR} | ${r.stressR} | ${r.costPerFill} | ${r.ddPct} | ${r.topLeak} |`).join("\n")}
| **6M Available Total** | **6 FULL** | **${rawSignals.length}** | **${maxSignalsInRolling2h(rawSignals.map((s) => s.decisionMs))}** | **${journalRows.length}** | **${((allWins.length / journalRows.length) * 100).toFixed(2)}%** | **${fmtR(totalZeroR)}** | **${fmtR(totalStressR)}** | **${(-totalCostDragAll / journalRows.length).toFixed(3)}R** | **${eqAll.ddPct.toFixed(2)}%** | \`${lossRollup[0].tag}\` |
| **5M Ex-Dec Total** | **5 FULL** | **${rawSignals.filter((s) => s.month !== "2026-12").length}** | **${maxSignalsInRolling2h(rawSignals.filter((s) => s.month !== "2026-12").map((s) => s.decisionMs))}** | **${exDecRows.length}** | **${((exDecRows.filter((r) => r.stress_cost_R > 0).length / exDecRows.length) * 100).toFixed(2)}%** | **${fmtR(exDecZeroR)}** | **${fmtR(exDecStressR)}** | **${(-roundNum(exDecZeroR - exDecStressR, 2) / exDecRows.length).toFixed(3)}R** | **${eqExDec.ddPct.toFixed(2)}%** | - |

### Profile Parity Comparison (Same 6 Available 2026 Months)
| Profile | ZERO Fills | ZERO_COST R | STRESS Fills | STRESS WR% | STRESS PF | STRESS_COST R | STRESS DD% |
|---|---:|---:|---:|---:|---:|---:|---:|
| **E02 (Primary Journal)** | ${e02Zero.execTrades.length} | ${fmtR(totalZeroR)} | ${journalRows.length} | ${((allWins.length / journalRows.length) * 100).toFixed(2)}% | ${eqAll.pf.toFixed(2)} | ${fmtR(totalStressR)} | ${eqAll.ddPct.toFixed(2)}% |
| **B0 (\`V4_5_COMPOUNDER\`)** | ${b0Zero.execTrades.length} | ${fmtR(b0Z)} | ${b0Stress.execTrades.length} | ${((b0Stress.execTrades.filter((t) => t.netR > 0).length / b0Stress.execTrades.length) * 100).toFixed(2)}% | ${calcEqStats(b0Stress.execTrades.map((t) => t.netR)).pf.toFixed(2)} | ${fmtR(b0S)} | ${calcEqStats(b0Stress.execTrades.map((t) => t.netR)).ddPct.toFixed(2)}% |
| **EXP-002 (\`OM_MIN_STOP_1_5\`)** | ${omZeroTrades.length} | ${fmtR(omZ)} | ${omStressTrades.length} | ${((omStressTrades.filter((t) => t.netR > 0).length / omStressTrades.length) * 100).toFixed(2)}% | ${calcEqStats(omStressTrades.map((t) => t.netR)).pf.toFixed(2)} | ${fmtR(omS)} | ${calcEqStats(omStressTrades.map((t) => t.netR)).ddPct.toFixed(2)}% |

> **Note:** \`${e02Zero.execTrades.filter((t) => !e02StressById.has(t.d.id)).length}\` trades filled under \`ZERO_COST\` were skipped/displaced under \`STRESS_COST\` due to fill-time cost/RR gating and downstream cooldown/state changes.

## 2. Loss Autopsy Roll-Up (Ranked Biggest Leak → Smallest)
| Rank | Loss Tag | Count | Stress R Lost | Share of Losses | Avg SL ($) | Avg Cost Drag (R) |
|---:|---|---:|---:|---:|---:|---:|
${lossRollup.map((x, i) => `| ${i + 1} | \`${x.tag}\` | ${x.count} | ${fmtR(x.r)} | ${((x.count / allLosses.length) * 100).toFixed(1)}% | $${x.avgSl.toFixed(2)} | ${x.avgCostR.toFixed(2)}R |`).join("\n")}

## 3. Win Profile Roll-Up
- **Total wins (STRESS):** ${allWins.length} / ${journalRows.length} (${((allWins.length / journalRows.length) * 100).toFixed(2)}%)
- **Avg win R (STRESS):** ${fmtR(roundNum(allWins.reduce((s, r) => s + r.stress_cost_R, 0) / allWins.length, 2))}
- **Median MFE (all wins):** +${median(allWins.map((r) => r.mfe_R)).toFixed(2)}R | **Avg profit giveback (all trades):** ${roundNum(journalRows.reduce((s, r) => s + r.profit_giveback_R, 0) / journalRows.length, 2)}R
- **Win tags:** ${["WIN_CLEAN_DIRECT", "WIN_DEEP_HEAT_RECOVERY", "WIN_HIGH_COST_SURVIVOR", "WIN_STANDARD"].map((tg) => `${tg}=${allWins.filter((r) => r.failure_or_win_tag === tg).length}`).join(" | ")}

### Best & Worst Session × Setup Pockets (STRESS_COST)
| Pocket | Fills | W/L | WR% | Stress R |
|---|---:|---:|---:|---:|
${pockets.map((p) => `| ${p.name} | ${p.n} | ${p.w}/${p.n - p.w} | ${p.wr.toFixed(1)}% | ${fmtR(p.r)} |`).join("\n")}

## 4. Top 5 Worst 2-Hour Signal Bursts of 2026
(Total burst episodes ≥3 signals in 2h: **${bursts.length}**, combined Stress R: **${fmtR(totalBurstR)}**)

| Burst | Window (UTC) | Signals | Filled / Pend / Ovlp | ZERO R | STRESS R | Setups |
|---|---|---:|---|---:|---:|---|
${top5Bursts.map((b) => `| ${b.burst_id} | ${b.window_start_utc} → ${b.window_end_utc} | ${b.signal_count} | ${b.filled_count}/${b.pending_count}/${b.overlap_count} | ${fmtR(b.net_zero_R)} | ${fmtR(b.net_stress_R)} | ${b.setups} |`).join("\n")}

## 5. Checklist Handoff — Top 3 Data-Backed Leaks to Fix Next
1. **\`${lossRollup[0].tag}\` (${lossRollup[0].count} trades, ${fmtR(lossRollup[0].r)}):** ${lossRollup[0].tag === "LOSS_IMMEDIATE_BLOWOUT" ? "More than half of all losers never even reach +0.50R — focus on entry location / regime edge rather than trailing stops." : "Largest single R leak in the ledger."}
2. **\`${lossRollup[1].tag}\` (${lossRollup[1].count} trades, ${fmtR(lossRollup[1].r)}):** Second-largest leak; inspect exact timestamps in [master_trade_journal_2026.csv](master_trade_journal_2026.csv).
3. **\`${lossRollup[2].tag}\` (${lossRollup[2].count} trades, ${fmtR(lossRollup[2].r)}):** Third-largest leak; pair with real live bid/ask quotes to verify whether actual spread matches \`RAW_ECN\` (\$0.25/oz) vs \`FINAGE_STRESS\` (\$0.57/oz) — gap between \`ZERO_COST\` (${fmtR(totalZeroR)}) and \`STRESS_COST\` (${fmtR(totalStressR)}) is **${fmtR(-totalCostDragAll)}** across ${journalRows.length} fills!
`;

  fs.writeFileSync(path.join(OUT_DIR, "12m_journal_summary.md"), summaryMd, "utf8");
  console.log(`\nWrote outputs to ${OUT_DIR}`);
  console.log(`  master_trade_journal_2026.csv: ${journalRows.length} trades`);
  console.log(`  raw_signal_bursts_2026.csv: ${bursts.length} bursts`);
  console.log(`  monthly_journals/: 12 files (6 FULL_EVAL, 2 WARMUP_ONLY, 4 MISSING)`);
  console.log(`  E02 6M: ZERO=${fmtR(totalZeroR)} (${e02Zero.execTrades.length}t) | STRESS=${fmtR(totalStressR)} (${journalRows.length}t, WR=${((allWins.length / journalRows.length) * 100).toFixed(2)}%, PF=${eqAll.pf.toFixed(2)}, DD=${eqAll.ddPct.toFixed(2)}%)`);
  console.log(`  E02 5M ex-Dec: ZERO=${fmtR(exDecZeroR)} | STRESS=${fmtR(exDecStressR)}`);
  console.log("  Loss roll-up:", lossRollup.map((x) => `${x.tag}=${x.count}(${fmtR(x.r)})`).join(", "));
}

main();

