import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { BreakoutRetestEngine } from "../src/core/breakout-retest";
import { BtcStructureMomentumEngine } from "../src/core/btc-structure-momentum";
import { listUtcDayKeys } from "../src/core/portfolio-arbitrator";
import { MtdDrawdownLadder } from "../src/core/portfolio-risk";
import {
  OPT_IN_PHASE3_INTEL_PROFILES,
  OPT_IN_PHASE3_PROFILES,
  OPT_IN_PHASE4_PROFILES,
  OPT_IN_PHASE5_PROFILES,
  resolveActiveProfile,
} from "../src/core/production-profiles";
import { analyzeMergedCandlesStartToEnd } from "../src/core/range-analyzer";
import { isXauMarketClosedUtc } from "../src/core/regime-gate";
import { computeMaxDrawdownR } from "../src/core/sim-helpers";
import {
  resolveCostModelForPreset,
  TF_MS,
  type Candle,
  type CostPreset,
  type Instrument,
  type StrategyExperimentConfig,
  type TradingMode,
} from "../src/core/types";

const DB_PATH = path.join(process.cwd(), "data", "phase02b-candles.sqlite");
const BEFORE_PATH = "/tmp/phase6-before.json";
const AFTER_PATH = "/tmp/phase6-after.json";
const SUMMARY_PATH = path.join(process.cwd(), "data", "audit", "phase06-regression-summary.json");
const COVERAGE_PATH = path.join(process.cwd(), "data", "audit", "phase06-data-coverage.json");
const WARMUP_DAYS = 24;
const RISK_PCT = 0.25;
const COST_PRESETS: readonly CostPreset[] = ["RAW_ECN", "MODERATE_LIVE", "FINAGE_STRESS"];

const XAU_WINDOWS = [
  { id: "2024", startIso: "2024-01-01", endIso: "2024-12-31" },
  { id: "2025_H1", startIso: "2025-01-01", endIso: "2025-06-30" },
  { id: "2026", startIso: "2026-01-01", endIso: "2026-12-29" },
] as const;

const BTC_WINDOWS = [
  { id: "2026", startIso: "2026-01-01", endIso: "2026-12-29" },
] as const;

interface SignalRecord {
  id: string;
  direction: string;
  playbookId: string;
  triggerCandleTime: number;
  intendedEntry: number;
  stopLoss: number;
  takeProfit: number;
  decision: string;
  setupGrade: string;
  convictionScore: number;
  riskTier: string;
  simStatus: string;
  exitReason: string;
  fillTime: number | null;
  exitTime: number | null;
  fillPrice: number | null;
  exitPrice: number | null;
  netR: number | null;
  weightedNetR: number | null;
}

interface RunResult {
  key: string;
  profileId: string;
  instrument: Instrument;
  mode: TradingMode;
  windowId: string;
  costPreset: CostPreset;
  durationMs: number;
  peakHeapUsedMb: number;
  peakRssMb: number;
  emittedSignals: number;
  closedTrades: number;
  wins: number;
  losses: number;
  be: number;
  wrPct: number;
  unwtNetR: number;
  weightedNetR: number;
  pf: number;
  maxDdR: number;
  maxEqDdPct: number;
  signalsPerEligibleDay: number;
  eligibleDays: number;
  digest: string;
  signals: SignalRecord[];
}

interface RefResearchSignal {
  id: string;
  direction: string;
  signalTimeMs: number;
  intendedEntry: number;
  stopLoss: number;
  takeProfit: number;
  netRR: number;
}

interface MonthCoverageRow {
  instrument: Instrument;
  month: string;
  startIso: string;
  endIso: string;
  totalBars: number;
  distinctUtcDays: number;
  expectedApproxMinDays: number;
  duplicateCount: number;
  invalidOhlcCount: number;
  gapEventsOver5m: number;
  largestGapMin: number;
  firstBarIso: string | null;
  lastBarIso: string | null;
  status: "OK" | "PARTIAL" | "EMPTY";
}

interface SnapshotPayload {
  phase: string;
  capturedAtIso: string;
  totalRuntimeMs: number;
  peakHeapUsedMb: number;
  peakRssMb: number;
  runs: RunResult[];
  researchRefs: {
    C2_XAU_2026_RAW_ECN: RefResearchSignal[];
    C3_BTC_2026_RAW_ECN: RefResearchSignal[];
  };
  monthlyCoverage?: MonthCoverageRow[];
}

function round(n: number, d = 2): number {
  const f = Math.pow(10, d);
  return Math.round(n * f) / f;
}

function loadCandles(
  db: Database.Database,
  instrument: Instrument,
  startMs: number,
  endMs: number
): Candle[] {
  const rows = db
    .prepare(
      `SELECT time, open, high, low, close, volume
       FROM candles_cache
       WHERE instrument = ? AND time >= ? AND time <= ?
       ORDER BY time ASC`
    )
    .all(instrument, startMs, endMs) as {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }[];
  return rows.map((r) => ({
    time: r.time,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: r.volume,
    completeness: 1,
  }));
}

function forceGc(): void {
  const g = (globalThis as { gc?: () => void }).gc;
  if (typeof g === "function") {
    g();
  }
}

class CausalTfAggregator {
  private readonly tfMs: number;
  private readonly maxLen: number;
  private cur: Candle | null = null;
  private curBucket = -1;
  public readonly closed: Candle[] = [];

  constructor(tfMs: number, maxLen: number) {
    this.tfMs = tfMs;
    this.maxLen = maxLen;
  }

  push1m(bar: Candle): boolean {
    const bucket = Math.floor(bar.time / this.tfMs) * this.tfMs;
    if (this.curBucket === -1) {
      this.curBucket = bucket;
      this.cur = { ...bar, time: bucket };
      return false;
    }
    if (bucket !== this.curBucket) {
      if (this.cur) {
        this.closed.push(this.cur);
        if (this.closed.length > this.maxLen) this.closed.shift();
      }
      this.curBucket = bucket;
      this.cur = { ...bar, time: bucket };
      return true;
    }
    if (this.cur) {
      if (bar.high > this.cur.high) this.cur.high = bar.high;
      if (bar.low < this.cur.low) this.cur.low = bar.low;
      this.cur.close = bar.close;
      this.cur.volume += bar.volume;
    }
    return false;
  }
}

function captureResearchC2Ref(bars: readonly Candle[], startMs: number, endMs: number): RefResearchSignal[] {
  const costModel = resolveCostModelForPreset("XAUUSD", "RAW_ECN");
  const engine = new BreakoutRetestEngine({
    instrument: "XAUUSD",
    costModel,
    gateCostPreset: "RAW_ECN",
  });
  const agg5 = new CausalTfAggregator(TF_MS["5m"], 80);
  const agg15 = new CausalTfAggregator(TF_MS["15m"], 100);
  const agg1h = new CausalTfAggregator(TF_MS["1h"], 80);
  const out: RefResearchSignal[] = [];

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (isXauMarketClosedUtc(b.time, b)) continue;
    agg1h.push1m(b);
    const closed15 = agg15.push1m(b);
    const closed5 = agg5.push1m(b);
    if (closed15) engine.onClosed15m(agg15.closed, agg1h.closed);
    if (closed5 && b.time >= startMs && b.time <= endMs) {
      const sig = engine.onClosed5m(agg5.closed, agg15.closed);
      if (sig) {
        out.push({
          id: sig.id,
          direction: sig.direction,
          signalTimeMs: sig.signalTimeMs,
          intendedEntry: sig.intendedEntry,
          stopLoss: sig.stopLoss,
          takeProfit: sig.takeProfit,
          netRR: sig.netRR,
        });
      }
    }
  }
  return out;
}

function captureResearchC3Ref(bars: readonly Candle[], startMs: number, endMs: number): RefResearchSignal[] {
  const costModel = resolveCostModelForPreset("BTCUSD", "RAW_ECN");
  const engine = new BtcStructureMomentumEngine({
    costModel,
    gateCostPreset: "RAW_ECN",
    venue: "PERP",
    specs: { fundingMultiplier: 1.0 },
  });
  const agg5 = new CausalTfAggregator(TF_MS["5m"], 60);
  const agg15 = new CausalTfAggregator(TF_MS["15m"], 60);
  const agg1h = new CausalTfAggregator(TF_MS["1h"], 80);
  const agg4h = new CausalTfAggregator(TF_MS["4h"], 80);
  const out: RefResearchSignal[] = [];

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    agg4h.push1m(b);
    agg1h.push1m(b);
    agg15.push1m(b);
    const closed5 = agg5.push1m(b);
    if (closed5 && b.time >= startMs && b.time <= endMs) {
      const sig = engine.evaluateOnClosed5m({
        h4Candles: agg4h.closed,
        h1Candles: agg1h.closed,
        m15Candles: agg15.closed,
        m5Candles: agg5.closed,
      });
      if (sig) {
        out.push({
          id: sig.id,
          direction: sig.direction,
          signalTimeMs: sig.signalTimeMs,
          intendedEntry: sig.intendedEntry,
          stopLoss: sig.stopLoss,
          takeProfit: sig.takeProfit,
          netRR: sig.netRR,
        });
      }
    }
  }
  return out;
}

function computeMonthlyCoverage(db: Database.Database): MonthCoverageRow[] {
  const specs: { instrument: Instrument; months: string[]; lastDayOverride?: Record<string, string> }[] = [
    {
      instrument: "XAUUSD",
      months: [
        "2024-01", "2024-02", "2024-03", "2024-04", "2024-05", "2024-06",
        "2024-07", "2024-08", "2024-09", "2024-10", "2024-11", "2024-12",
        "2025-01", "2025-02", "2025-03", "2025-04", "2025-05", "2025-06",
        "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06",
        "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12",
      ],
      lastDayOverride: { "2026-12": "2026-12-29" },
    },
    {
      instrument: "BTCUSD",
      months: [
        "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06",
        "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12",
      ],
      lastDayOverride: { "2026-12": "2026-12-29" },
    },
  ];

  const rows: MonthCoverageRow[] = [];
  for (const s of specs) {
    for (const month of s.months) {
      const [yStr, mStr] = month.split("-");
      const y = Number(yStr);
      const m = Number(mStr);
      const lastDayNum = new Date(Date.UTC(y, m, 0)).getUTCDate();
      const startIso = `${month}-01`;
      const endIso = s.lastDayOverride?.[month] ?? `${month}-${String(lastDayNum).padStart(2, "0")}`;
      const fromMs = Date.parse(`${startIso}T00:00:00Z`);
      const toMs = Date.parse(`${endIso}T23:59:59.999Z`);
      const candles = loadCandles(db, s.instrument, fromMs, toMs);

      const seenTimes = new Set<number>();
      const daySet = new Set<string>();
      let duplicateCount = 0;
      let invalidOhlcCount = 0;
      let gapEventsOver5m = 0;
      let largestGapMin = 0;
      let prevTime = -1;

      for (const c of candles) {
        if (seenTimes.has(c.time)) duplicateCount += 1;
        seenTimes.add(c.time);
        daySet.add(new Date(c.time).toISOString().slice(0, 10));
        if (
          !Number.isFinite(c.open) || !Number.isFinite(c.high) ||
          !Number.isFinite(c.low) || !Number.isFinite(c.close) ||
          c.high < Math.max(c.open, c.close) ||
          c.low > Math.min(c.open, c.close) ||
          c.low <= 0
        ) {
          invalidOhlcCount += 1;
        }
        if (prevTime !== -1) {
          const gapMin = Math.round((c.time - prevTime) / 60_000) - 1;
          if (gapMin > 5) {
            // Skip normal XAU weekend closures when counting unexpected gaps
            const isNormalXauWeekend =
              s.instrument === "XAUUSD" && isXauMarketClosedUtc(prevTime + 60_000);
            if (!isNormalXauWeekend) {
              gapEventsOver5m += 1;
              if (gapMin > largestGapMin) largestGapMin = gapMin;
            }
          }
        }
        prevTime = c.time;
      }

      const expectedApproxMinDays = s.instrument === "BTCUSD" ? 26 : 19;
      const status: MonthCoverageRow["status"] =
        candles.length === 0
          ? "EMPTY"
          : daySet.size >= expectedApproxMinDays
            ? "OK"
            : "PARTIAL";

      rows.push({
        instrument: s.instrument,
        month,
        startIso,
        endIso,
        totalBars: candles.length,
        distinctUtcDays: daySet.size,
        expectedApproxMinDays,
        duplicateCount,
        invalidOhlcCount,
        gapEventsOver5m,
        largestGapMin,
        firstBarIso: candles.length > 0 ? new Date(candles[0].time).toISOString() : null,
        lastBarIso: candles.length > 0 ? new Date(candles[candles.length - 1].time).toISOString() : null,
        status,
      });
    }
  }
  return rows;
}

function runProfileWindow(params: {
  profileId: string;
  instrument: Instrument;
  mode: TradingMode;
  windowId: string;
  startIso: string;
  endIso: string;
  bars: readonly Candle[];
  costPreset: CostPreset;
  baseOverrides: StrategyExperimentConfig;
  autoApprovePolicy: "AUTO_A_PLUS_A" | "AUTO_A_PLUS_PLUS_HIGH_ATR";
}): RunResult {
  const analysisStartMs = Date.parse(`${params.startIso}T00:00:00Z`);
  const analysisEndMs = Date.parse(`${params.endIso}T23:59:59.999Z`);
  const costModel = resolveCostModelForPreset(params.instrument, params.costPreset);
  const overrides: StrategyExperimentConfig = {
    ...params.baseOverrides,
    costPreset: params.costPreset,
  };

  forceGc();
  const t0 = performance.now();
  const res = analyzeMergedCandlesStartToEnd({
    instrument: params.instrument,
    mode: params.mode,
    candles1m: params.bars,
    analysisStartMs,
    analysisEndMs,
    costModel,
    autoApprovePolicy: params.autoApprovePolicy,
    strategyOverrides: overrides,
  });
  const durationMs = round(performance.now() - t0, 1);
  const mem = process.memoryUsage();
  const peakHeapUsedMb = round(mem.heapUsed / (1024 * 1024), 1);
  const peakRssMb = round(mem.rss / (1024 * 1024), 1);

  const physicsMap = new Map(res.signalPhysics.map((p) => [p.dossierId, p]));
  const signals: SignalRecord[] = [];
  const closedForMetrics: {
    fillTime: number;
    signalTime: number;
    exitTime: number;
    netR: number;
    rawWeight: number;
    weightedNetR: number;
    outcome: "WIN" | "LOSS" | "BREAKEVEN";
  }[] = [];

  for (const d of res.signals) {
    const ph = physicsMap.get(d.id);
    const simStatus = ph?.simStatus ?? "NONE";
    const netR = ph?.netR ?? null;
    const isClosed =
      (simStatus === "WIN" || simStatus === "LOSS" || simStatus === "BREAKEVEN") &&
      ph?.fillTime !== null &&
      ph?.exitTime !== null &&
      netR !== null;
    const rawWeight = d.riskTier === "HIGH_VOL_A_PLUS" ? 0.75 : 1.0;

    if (isClosed && ph) {
      closedForMetrics.push({
        fillTime: ph.fillTime!,
        signalTime: d.triggerCandleTime,
        exitTime: ph.exitTime!,
        netR: netR!,
        rawWeight,
        weightedNetR: netR! * rawWeight,
        outcome: simStatus,
      });
    }

    signals.push({
      id: d.id,
      direction: d.direction,
      playbookId: d.playbookId ?? "LEGACY",
      triggerCandleTime: d.triggerCandleTime,
      intendedEntry: d.intendedEntry,
      stopLoss: d.stopLoss,
      takeProfit: d.takeProfit,
      decision: d.decision,
      setupGrade: d.setupGrade ?? "",
      convictionScore: d.convictionScore ?? -1,
      riskTier: d.riskTier ?? "",
      simStatus,
      exitReason: ph?.exitReason ?? "",
      fillTime: ph?.fillTime ?? null,
      exitTime: ph?.exitTime ?? null,
      fillPrice: ph?.fillPrice ?? null,
      exitPrice: ph?.exitPrice ?? null,
      netR,
      weightedNetR: null,
    });
  }

  closedForMetrics.sort((a, b) => a.fillTime - b.fillTime || a.signalTime - b.signalTime);
  const ladder = new MtdDrawdownLadder();
  const pending: { exitTime: number; weightedR: number }[] = [];
  const weightByFill = new Map<string, number>();
  for (const t of closedForMetrics) {
    pending.sort((a, b) => a.exitTime - b.exitTime);
    while (pending.length > 0 && pending[0].exitTime <= t.fillTime) {
      const c = pending.shift()!;
      ladder.recordClosedTrade(c.exitTime, c.weightedR);
    }
    const { mult } = ladder.getRiskMultiplier(t.fillTime);
    const w = round(t.rawWeight * mult, 4);
    t.weightedNetR = round(t.netR * w, 4);
    pending.push({ exitTime: t.exitTime, weightedR: t.weightedNetR });
    weightByFill.set(`${t.signalTime}|${t.fillTime}`, t.weightedNetR);
  }
  for (const s of signals) {
    if (s.fillTime !== null) {
      const wn = weightByFill.get(`${s.triggerCandleTime}|${s.fillTime}`);
      if (wn !== undefined) s.weightedNetR = wn;
    }
  }

  const wins = closedForMetrics.filter((t) => t.outcome === "WIN").length;
  const losses = closedForMetrics.filter((t) => t.outcome === "LOSS").length;
  const be = closedForMetrics.filter((t) => t.outcome === "BREAKEVEN").length;
  const n = closedForMetrics.length;
  const unwtNetR = round(closedForMetrics.reduce((s, t) => s + t.netR, 0), 2);
  const weightedNetR = round(closedForMetrics.reduce((s, t) => s + t.weightedNetR, 0), 2);
  const gp = closedForMetrics.filter((t) => t.weightedNetR > 0).reduce((s, t) => s + t.weightedNetR, 0);
  const gl = Math.abs(closedForMetrics.filter((t) => t.weightedNetR < 0).reduce((s, t) => s + t.weightedNetR, 0));
  const pf = gl > 0 ? round(gp / gl, 2) : gp > 0 ? 99 : 0;
  const maxDdR = computeMaxDrawdownR(closedForMetrics.map((t) => t.weightedNetR));
  let eq = 100;
  let peakEq = 100;
  let maxEqDdPct = 0;
  for (const t of closedForMetrics) {
    eq *= 1 + (t.weightedNetR * RISK_PCT) / 100;
    if (eq > peakEq) peakEq = eq;
    const dd = peakEq > 0 ? ((peakEq - eq) / peakEq) * 100 : 0;
    if (dd > maxEqDdPct) maxEqDdPct = dd;
  }

  const eligibleDays = listUtcDayKeys(params.startIso, params.endIso, params.instrument === "XAUUSD").length;
  const digest = crypto
    .createHash("sha256")
    .update(
      signals
        .map(
          (s) =>
            `${s.id}|${s.direction}|${s.playbookId}|${s.triggerCandleTime}|${s.intendedEntry}|${s.stopLoss}|${s.takeProfit}|${s.decision}|${s.setupGrade}|${s.convictionScore}|${s.riskTier}|${s.simStatus}|${s.exitReason}|${s.fillTime}|${s.exitTime}|${s.netR}|${s.weightedNetR}`
        )
        .join("\n")
    )
    .digest("hex")
    .slice(0, 16);

  return {
    key: `${params.profileId}__${params.instrument}_${params.mode}__${params.windowId}__${params.costPreset}`,
    profileId: params.profileId,
    instrument: params.instrument,
    mode: params.mode,
    windowId: params.windowId,
    costPreset: params.costPreset,
    durationMs,
    peakHeapUsedMb,
    peakRssMb,
    emittedSignals: signals.length,
    closedTrades: n,
    wins,
    losses,
    be,
    wrPct: n > 0 ? round((wins / n) * 100, 1) : 0,
    unwtNetR,
    weightedNetR,
    pf,
    maxDdR,
    maxEqDdPct: round(maxEqDdPct, 2),
    signalsPerEligibleDay: eligibleDays > 0 ? round(n / eligibleDays, 2) : 0,
    eligibleDays,
    digest,
    signals,
  };
}

function saveGroup(phase: "before" | "after", group: string, data: unknown, tag?: string): string {
  const name = tag ? `${group}-${tag}` : group;
  const outPath = `/tmp/phase6-${phase}-${name}.json`;
  fs.writeFileSync(outPath, JSON.stringify(data));
  return outPath;
}

function getXauProfiles(): {
  id: string;
  mode: TradingMode;
  overrides: StrategyExperimentConfig;
  policy: "AUTO_A_PLUS_A" | "AUTO_A_PLUS_PLUS_HIGH_ATR";
}[] {
  return [
    {
      id: "V4_MULTI_PLAYBOOK_5M",
      mode: "SCALP",
      overrides: resolveActiveProfile("XAUUSD", "SCALP", "V4_MULTI_PLAYBOOK_5M").overrides,
      policy: "AUTO_A_PLUS_A",
    },
    {
      id: "V4_5_COMPOUNDER",
      mode: "SCALP",
      overrides: OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.overrides,
      policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    },
    {
      id: "V5_MARKET_INTELLIGENCE",
      mode: "SCALP",
      overrides: OPT_IN_PHASE3_INTEL_PROFILES.V5_MARKET_INTELLIGENCE.overrides,
      policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    },
    {
      id: "C1_SELECTIVE_LIQUIDITY",
      mode: "SCALP",
      overrides: OPT_IN_PHASE4_PROFILES.C1_SELECTIVE_LIQUIDITY.overrides,
      policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    },
    {
      id: "V6_ACCURACY_FIRST",
      mode: "SCALP",
      overrides: OPT_IN_PHASE5_PROFILES.V6_ACCURACY_FIRST.overrides,
      policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    },
    {
      id: "XAUUSD_SWING",
      mode: "SWING",
      overrides: resolveActiveProfile("XAUUSD", "SWING").overrides,
      policy: "AUTO_A_PLUS_A",
    },
  ];
}

function runGroup(phase: "before" | "after", group: string, costFilter?: CostPreset[], tag?: string): void {
  if (!fs.existsSync(DB_PATH)) {
    throw new Error(`Missing SQLite archive: ${DB_PATH}`);
  }
  const db = new Database(DB_PATH, { readonly: true });
  const tStart = performance.now();
  const presets = costFilter && costFilter.length > 0 ? costFilter : COST_PRESETS;

  if (group === "coverage") {
    const monthlyCoverage = computeMonthlyCoverage(db);
    db.close();
    fs.writeFileSync(COVERAGE_PATH, JSON.stringify(monthlyCoverage, null, 2));
    const empty = monthlyCoverage.filter((m) => m.status === "EMPTY").length;
    const partial = monthlyCoverage.filter((m) => m.status === "PARTIAL").length;
    const dups = monthlyCoverage.reduce((s, m) => s + m.duplicateCount, 0);
    const badOhlc = monthlyCoverage.reduce((s, m) => s + m.invalidOhlcCount, 0);
    console.log(
      `[P6 coverage] ${monthlyCoverage.length} months checked | empty=${empty} partial=${partial} dups=${dups} badOhlc=${badOhlc}`
    );
    return;
  }

  if (group === "refs") {
    const xauStart = Date.parse("2026-01-01T00:00:00Z");
    const xauEnd = Date.parse("2026-12-29T23:59:59.999Z");
    const xauBars = loadCandles(db, "XAUUSD", xauStart - WARMUP_DAYS * 86_400_000, xauEnd);
    const c2Ref = captureResearchC2Ref(xauBars, xauStart, xauEnd);
    const btcBars = loadCandles(db, "BTCUSD", xauStart - WARMUP_DAYS * 86_400_000, xauEnd);
    const c3Ref = captureResearchC3Ref(btcBars, xauStart, xauEnd);
    db.close();
    const outPath = saveGroup(phase, "refs", { C2_XAU_2026_RAW_ECN: c2Ref, C3_BTC_2026_RAW_ECN: c3Ref }, tag);
    console.log(`[P6 ${phase} refs] C2=${c2Ref.length}, C3=${c3Ref.length} (${round(performance.now() - tStart, 0)} ms) -> ${outPath}`);
    return;
  }

  const runs: RunResult[] = [];
  let maxHeap = 0;
  let maxRss = 0;
  const trackMem = (r: RunResult) => {
    if (r.peakHeapUsedMb > maxHeap) maxHeap = r.peakHeapUsedMb;
    if (r.peakRssMb > maxRss) maxRss = r.peakRssMb;
  };

  if (group.startsWith("xau-")) {
    const parts = group.split("-");
    const winKey = parts[1]; // 2024 | 2025_H1 | 2026
    const win = XAU_WINDOWS.find((w) => w.id.toLowerCase() === winKey.toLowerCase());
    if (!win) throw new Error(`Unknown XAU window in group=${group}`);
    const startMs = Date.parse(`${win.startIso}T00:00:00Z`);
    const endMs = Date.parse(`${win.endIso}T23:59:59.999Z`);
    const bars = loadCandles(db, "XAUUSD", startMs - WARMUP_DAYS * 86_400_000, endMs);
    console.log(`[P6 ${phase} ${group}${tag ? `-${tag}` : ""}] Loaded ${bars.length.toLocaleString()} XAUUSD bars (${win.startIso}..${win.endIso})`);

    for (const p of getXauProfiles()) {
      for (const costPreset of presets) {
        const r = runProfileWindow({
          profileId: p.id,
          instrument: "XAUUSD",
          mode: p.mode,
          windowId: win.id,
          startIso: win.startIso,
          endIso: win.endIso,
          bars,
          costPreset,
          baseOverrides: p.overrides,
          autoApprovePolicy: p.policy,
        });
        trackMem(r);
        runs.push(r);
        console.log(
          `  ${r.profileId} [${r.costPreset}]: n=${r.closedTrades} WR=${r.wrPct}% NetR=${r.weightedNetR} PF=${r.pf} DD=${r.maxEqDdPct}% ${r.durationMs}ms heap=${r.peakHeapUsedMb}MB ${r.digest}`
        );
      }
    }
  } else if (group === "btc-2026") {
    const win = BTC_WINDOWS[0];
    const startMs = Date.parse(`${win.startIso}T00:00:00Z`);
    const endMs = Date.parse(`${win.endIso}T23:59:59.999Z`);
    const bars = loadCandles(db, "BTCUSD", startMs - WARMUP_DAYS * 86_400_000, endMs);
    console.log(`[P6 ${phase} ${group}${tag ? `-${tag}` : ""}] Loaded ${bars.length.toLocaleString()} BTCUSD bars (${win.startIso}..${win.endIso})`);

    const btcProfiles: {
      id: string;
      mode: TradingMode;
      overrides: StrategyExperimentConfig;
      policy: "AUTO_A_PLUS_A";
    }[] = [
      {
        id: "BTCUSD_SCALP",
        mode: "SCALP",
        overrides: resolveActiveProfile("BTCUSD", "SCALP").overrides,
        policy: "AUTO_A_PLUS_A",
      },
      {
        id: "BTCUSD_SWING",
        mode: "SWING",
        overrides: resolveActiveProfile("BTCUSD", "SWING").overrides,
        policy: "AUTO_A_PLUS_A",
      },
    ];
    for (const p of btcProfiles) {
      for (const costPreset of presets) {
        const r = runProfileWindow({
          profileId: p.id,
          instrument: "BTCUSD",
          mode: p.mode,
          windowId: win.id,
          startIso: win.startIso,
          endIso: win.endIso,
          bars,
          costPreset,
          baseOverrides: p.overrides,
          autoApprovePolicy: p.policy,
        });
        trackMem(r);
        runs.push(r);
        console.log(
          `  ${r.profileId} [${r.costPreset}]: n=${r.closedTrades} WR=${r.wrPct}% NetR=${r.weightedNetR} PF=${r.pf} DD=${r.maxEqDdPct}% ${r.durationMs}ms heap=${r.peakHeapUsedMb}MB ${r.digest}`
        );
      }
    }
  } else {
    db.close();
    throw new Error(`Unknown group=${group}`);
  }

  db.close();
  const totalRuntimeMs = round(performance.now() - tStart, 1);
  const outPath = saveGroup(
    phase,
    group,
    {
      phase,
      group,
      capturedAtIso: new Date().toISOString(),
      totalRuntimeMs,
      peakHeapUsedMb: maxHeap,
      peakRssMb: maxRss,
      runs,
    },
    tag
  );
  console.log(
    `[P6 ${phase} ${group}${tag ? `-${tag}` : ""}] Done: ${runs.length} runs in ${totalRuntimeMs} ms (peak heap ${maxHeap} MB, peak RSS ${maxRss} MB) -> ${outPath}`
  );
}

function loadMergedGroups(phase: "before" | "after"): {
  runs: RunResult[];
  totalRuntimeMs: number;
  peakHeapUsedMb: number;
  peakRssMb: number;
} {
  const prefix = `phase6-${phase}-`;
  const files = fs
    .readdirSync("/tmp")
    .filter((f) => f.startsWith(prefix) && f.endsWith(".json") && !f.includes("refs"))
    .sort();
  const byKey = new Map<string, RunResult>();
  let totalRuntimeMs = 0;
  let peakHeapUsedMb = 0;
  let peakRssMb = 0;
  for (const f of files) {
    const data = JSON.parse(fs.readFileSync(path.join("/tmp", f), "utf8")) as {
      totalRuntimeMs: number;
      peakHeapUsedMb: number;
      peakRssMb: number;
      runs: RunResult[];
    };
    totalRuntimeMs += data.totalRuntimeMs;
    if (data.peakHeapUsedMb > peakHeapUsedMb) peakHeapUsedMb = data.peakHeapUsedMb;
    if (data.peakRssMb > peakRssMb) peakRssMb = data.peakRssMb;
    for (const r of data.runs) {
      byKey.set(r.key, r);
    }
  }
  return { runs: Array.from(byKey.values()), totalRuntimeMs: round(totalRuntimeMs, 1), peakHeapUsedMb, peakRssMb };
}

function runCompare(): void {
  const before = loadMergedGroups("before");
  const after = loadMergedGroups("after");

  const afterMap = new Map(after.runs.map((r) => [r.key, r]));
  const diffs: {
    key: string;
    digestMatch: boolean;
    countDiff: number;
    missingSignalIds: string[];
    extraSignalIds: string[];
    fieldMismatchCount: number;
    sampleMismatches: string[];
    beforeSummary: Omit<RunResult, "signals">;
    afterSummary: Omit<RunResult, "signals">;
  }[] = [];

  let exactMatches = 0;
  let mismatches = 0;

  for (const br of before.runs) {
    const ar = afterMap.get(br.key);
    if (!ar) {
      mismatches += 1;
      console.error(`MISSING AFTER RUN: ${br.key}`);
      continue;
    }
    const bSigMap = new Map(br.signals.map((s) => [s.id, s]));
    const aSigMap = new Map(ar.signals.map((s) => [s.id, s]));
    const missingSignalIds = br.signals.filter((s) => !aSigMap.has(s.id)).map((s) => s.id);
    const extraSignalIds = ar.signals.filter((s) => !bSigMap.has(s.id)).map((s) => s.id);

    const sampleMismatches: string[] = [];
    let fieldMismatchCount = 0;
    for (const bs of br.signals) {
      const as = aSigMap.get(bs.id);
      if (!as) continue;
      if (JSON.stringify(bs) !== JSON.stringify(as)) {
        fieldMismatchCount += 1;
        if (sampleMismatches.length < 5) {
          sampleMismatches.push(`${bs.id}: before=${JSON.stringify(bs)} after=${JSON.stringify(as)}`);
        }
      }
    }

    const isExact =
      br.digest === ar.digest &&
      missingSignalIds.length === 0 &&
      extraSignalIds.length === 0 &&
      fieldMismatchCount === 0;
    if (isExact) exactMatches += 1;
    else mismatches += 1;

    const { signals: _bs, ...beforeSummary } = br;
    const { signals: _as, ...afterSummary } = ar;
    void _bs;
    void _as;

    diffs.push({
      key: br.key,
      digestMatch: br.digest === ar.digest,
      countDiff: ar.closedTrades - br.closedTrades,
      missingSignalIds,
      extraSignalIds,
      fieldMismatchCount,
      sampleMismatches,
      beforeSummary,
      afterSummary,
    });
  }

  const poolStats = (runs: readonly RunResult[], profileId: string, costPreset: CostPreset) => {
    const sub = runs.filter((r) => r.profileId === profileId && r.costPreset === costPreset);
    if (sub.length === 0) return null;
    const closed = sub.reduce((s, r) => s + r.closedTrades, 0);
    const wins = sub.reduce((s, r) => s + r.wins, 0);
    const losses = sub.reduce((s, r) => s + r.losses, 0);
    const be = sub.reduce((s, r) => s + r.be, 0);
    const unwtNetR = round(sub.reduce((s, r) => s + r.unwtNetR, 0), 2);
    const weightedNetR = round(sub.reduce((s, r) => s + r.weightedNetR, 0), 2);
    const eligibleDays = sub.reduce((s, r) => s + r.eligibleDays, 0);
    const maxEqDdPct = Math.max(...sub.map((r) => r.maxEqDdPct), 0);
    const totalMs = round(sub.reduce((s, r) => s + r.durationMs, 0), 1);
    return {
      profileId,
      costPreset,
      windows: sub.length,
      closed,
      wins,
      losses,
      be,
      wrPct: closed > 0 ? round((wins / closed) * 100, 1) : 0,
      unwtNetR,
      weightedNetR,
      signalsPerDay: eligibleDays > 0 ? round(closed / eligibleDays, 2) : 0,
      maxWindowEqDdPct: maxEqDdPct,
      totalRuntimeMs: totalMs,
    };
  };

  const profileIds = Array.from(new Set(before.runs.map((r) => r.profileId)));
  const pooledBefore = profileIds
    .flatMap((id) => COST_PRESETS.map((cp) => poolStats(before.runs, id, cp)))
    .filter((x): x is NonNullable<typeof x> => x !== null);
  const pooledAfter = profileIds
    .flatMap((id) => COST_PRESETS.map((cp) => poolStats(after.runs, id, cp)))
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const summary = {
    comparedAtIso: new Date().toISOString(),
    totalRuns: before.runs.length,
    exactMatches,
    mismatches,
    runtimeBeforeMs: before.totalRuntimeMs,
    runtimeAfterMs: after.totalRuntimeMs,
    runtimeDeltaMs: round(after.totalRuntimeMs - before.totalRuntimeMs, 1),
    runtimeDeltaPct: before.totalRuntimeMs > 0 ? round(((after.totalRuntimeMs - before.totalRuntimeMs) / before.totalRuntimeMs) * 100, 1) : 0,
    peakHeapBeforeMb: before.peakHeapUsedMb,
    peakHeapAfterMb: after.peakHeapUsedMb,
    peakRssBeforeMb: before.peakRssMb,
    peakRssAfterMb: after.peakRssMb,
    pooledBefore,
    pooledAfter,
    mismatchedRuns: diffs.filter((d) => !d.digestMatch || d.missingSignalIds.length > 0 || d.extraSignalIds.length > 0 || d.fieldMismatchCount > 0),
    allRunsCompact: diffs.map((d) => ({
      key: d.key,
      exact: d.digestMatch && d.missingSignalIds.length === 0 && d.extraSignalIds.length === 0 && d.fieldMismatchCount === 0,
      closedB: d.beforeSummary.closedTrades,
      closedA: d.afterSummary.closedTrades,
      wrB: d.beforeSummary.wrPct,
      wrA: d.afterSummary.wrPct,
      netRB: d.beforeSummary.weightedNetR,
      netRA: d.afterSummary.weightedNetR,
      pfB: d.beforeSummary.pf,
      pfA: d.afterSummary.pf,
      ddB: d.beforeSummary.maxEqDdPct,
      ddA: d.afterSummary.maxEqDdPct,
      msB: d.beforeSummary.durationMs,
      msA: d.afterSummary.durationMs,
      digestB: d.beforeSummary.digest,
      digestA: d.afterSummary.digest,
    })),
  };

  fs.writeFileSync(SUMMARY_PATH, JSON.stringify(summary, null, 2));
  console.log(`[P6 compare] Total=${summary.totalRuns} ExactMatches=${exactMatches} Mismatches=${mismatches}`);
  console.log(`[P6 compare] Runtime: ${before.totalRuntimeMs} ms -> ${after.totalRuntimeMs} ms (${summary.runtimeDeltaPct}%)`);
  console.log(`[P6 compare] Peak Heap: ${before.peakHeapUsedMb} MB -> ${after.peakHeapUsedMb} MB | RSS: ${before.peakRssMb} MB -> ${after.peakRssMb} MB`);
  for (const p of pooledBefore) {
    const a = pooledAfter.find((x) => x.profileId === p.profileId && x.costPreset === p.costPreset);
    if (!a) continue;
    console.log(
      `  ${p.profileId} [${p.costPreset}] (${p.windows}w): n=${p.closed}->${a.closed} WR=${p.wrPct}%->${a.wrPct}% NetR=${p.weightedNetR}->${a.weightedNetR} sig/d=${p.signalsPerDay}->${a.signalsPerDay} ms=${p.totalRuntimeMs}->${a.totalRuntimeMs}`
    );
  }
  if (mismatches > 0) {
    process.exitCode = 1;
  }
}

const phaseArg = process.argv.find((a) => a.startsWith("--phase="))?.split("=")[1] ?? "before";
const groupArg = process.argv.find((a) => a.startsWith("--group="))?.split("=")[1] ?? "xau-2026";
const costsArg = process.argv.find((a) => a.startsWith("--costs="))?.split("=")[1];
const tagArg = process.argv.find((a) => a.startsWith("--tag="))?.split("=")[1];
const costFilter = costsArg
  ? (costsArg.split(",").map((c) => c.trim().toUpperCase()) as CostPreset[])
  : undefined;

if (phaseArg === "before" || phaseArg === "after") {
  runGroup(phaseArg, groupArg, costFilter, tagArg);
} else if (phaseArg === "compare") {
  runCompare();
} else {
  throw new Error(`Invalid --phase=${phaseArg} (expected before|after|compare)`);
}
