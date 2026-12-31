import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { MtdDrawdownLadder } from "../src/core/portfolio-risk";
import { OPT_IN_PHASE3_PROFILES } from "../src/core/production-profiles";
import {
  computeDeflatedSharpeRatio,
  runStationaryBlockBootstrap,
} from "../src/core/phase3-stats";
import { analyzeMergedCandlesStartToEnd } from "../src/core/range-analyzer";
import { computeMaxDrawdownR, computeMedian, computeWilson95 } from "../src/core/sim-helpers";
import {
  resolveCostModelForPreset,
  type Candle,
  type CostPreset,
  type StrategyExperimentConfig,
} from "../src/core/types";

const DB_PATH = path.join(process.cwd(), "data", "phase02b-candles.sqlite");
const CKPT_DIR = "/tmp/p3-ckpt";
const OUT_JSON = path.join(process.cwd(), "data", "audit", "phase3-intel-results.json");
const WARMUP_DAYS = 24;
const RISK_PCT = 0.25;

const WINDOWS = [
  { id: "2024", year: 2024, startIso: "2024-01-01", endIso: "2024-12-31" },
  { id: "2025_H1", year: 2025, startIso: "2025-01-01", endIso: "2025-06-30" },
  { id: "2026", year: 2026, startIso: "2026-01-01", endIso: "2026-12-29" },
] as const;

const COST_PRESETS: readonly CostPreset[] = ["RAW_ECN", "MODERATE_LIVE", "FINAGE_STRESS"];

const VARIANT_OVERRIDES: Record<string, { name: string; overrides: Partial<StrategyExperimentConfig> }> = {
  B0: { name: "FROZEN_V4_5_COMPOUNDER", overrides: {} },
  B1: { name: "MARKET_BEHAVIOUR_ROUTING", overrides: { marketBehaviourMode: "ROUTING" } },
  B2: { name: "LIQUIDITY_TRAP_VALIDATION", overrides: { liquidityTrapMode: "STRICT" } },
  B3: { name: "CONFIRMED_ENTRY_E1", overrides: { entryTimingMode: "CONFIRMED_E1" } },
  B4: { name: "RETEST_ENTRY_E2", overrides: { entryTimingMode: "RETEST_E2" } },
  B5: { name: "STRUCTURAL_STOP_S1", overrides: { structuralStopMode: "STRUCTURAL_S1" } },
  B6: { name: "STRUCTURAL_REENTRY_CONTROL", overrides: { reentryControlMode: "STRUCTURAL" } },
  // B7 gets dynamically overridden via --b7=<json> or updated explicitly AFTER inspecting B1-B6!
  B7: { name: "COMBINED_SUPPORTED_CANDIDATE", overrides: {} },
};

function round(n: number, d = 2): number {
  const f = Math.pow(10, d);
  return Math.round(n * f) / f;
}

interface StoredTrade {
  id: string;
  windowId: string;
  year: number;
  monthId: string;
  dayId: string;
  direction: "LONG" | "SHORT";
  playbookId: string;
  session: string;
  setupGrade: string;
  convictionScore: number | null;
  riskTier: string;
  atrRatio: number;
  magnetSwept: string;
  entryType: string;
  signalTime: number;
  fillTime: number;
  exitTime: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  exitPrice: number;
  costUsd: number;
  plannedRiskUsd: number;
  costR: number;
  netR: number;
  rawWeight: number;
  weight: number;
  weightedNetR: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  exitReason: string;
  maeR: number;
  mfeR: number;
  holdMinutes: number;
  crossedDataGap: boolean;
  crossedOutage: boolean;
  hitTpAfterSl: boolean | null;
  marketBehaviour?: string;
  liquidityState?: string;
  rejectionQuality?: string;
  entryConfirmation?: string;
  structuralInvalidation?: string;
  reentryClassification?: string;
}

interface WindowSummary {
  variantId: string;
  windowId: string;
  costPreset: CostPreset;
  digest: string;
  dossiersGenerated: number;
  approvedSignals: number;
  rejectedSignals: number;
  unfilledOrders: number;
  overlapSkipped: number;
  trades: StoredTrade[];
  metrics: {
    n: number;
    wins: number;
    losses: number;
    be: number;
    wrPct: number;
    wilsonLow: number;
    wilsonHigh: number;
    netRUnwt: number;
    netRWeighted: number;
    expectancyR: number;
    pf: number;
    maxDdR: number;
    maxEqDdPct: number;
    avgCostR: number;
    avgWinR: number;
    avgLossR: number;
    medianHoldMin: number;
    greenMonths: number;
    redMonths: number;
    zeroSignalDays: number;
    totalWeekdays: number;
    signalsPerDay: number;
    postStopTpHits: number;
    postStopTpPct: number;
    exBestMonthName: string;
    exBestMonthNetR: number;
    exOutageNetR: number;
    exOutageN: number;
  };
  rejectionReasons: Record<string, number>;
  behaviourCounts: Record<string, number>;
}

function loadCandles(db: Database.Database, startMs: number, endMs: number): Candle[] {
  const rows = db
    .prepare(
      `SELECT time, open, high, low, close, volume
       FROM candles_cache
       WHERE instrument = 'XAUUSD' AND time >= ? AND time <= ?
       ORDER BY time ASC`
    )
    .all(startMs, endMs) as { time: number; open: number; high: number; low: number; close: number; volume: number }[];
  return rows.map((r) => ({
    time: r.time,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: r.volume,
  }));
}

function checkHitTpAfterSl(
  bars: readonly Candle[],
  direction: "LONG" | "SHORT",
  exitTimeMs: number,
  tp: number
): boolean | null {
  const endMs = exitTimeMs + 4 * 3_600_000;
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid].time <= exitTimeMs) lo = mid + 1;
    else hi = mid;
  }
  let seen = 0;
  for (let i = lo; i < bars.length; i++) {
    const b = bars[i];
    if (b.time > endMs) break;
    seen += 1;
    if (direction === "LONG" && b.high >= tp) return true;
    if (direction === "SHORT" && b.low <= tp) return true;
  }
  return seen >= 30 ? false : null;
}

function countWeekdays(startIso: string, endIso: string): number {
  let c = 0;
  const d = new Date(`${startIso}T00:00:00Z`);
  const end = new Date(`${endIso}T00:00:00Z`);
  while (d <= end) {
    const dow = d.getUTCDay();
    if (dow >= 1 && dow <= 5) c += 1;
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return c;
}

function computeMetrics(
  trades: StoredTrade[],
  startIso: string,
  endIso: string
): WindowSummary["metrics"] {
  const n = trades.length;
  const wins = trades.filter((t) => t.outcome === "WIN");
  const losses = trades.filter((t) => t.outcome === "LOSS");
  const be = trades.filter((t) => t.outcome === "BREAKEVEN").length;
  const wilson = computeWilson95(wins.length, n);
  const netRUnwt = round(trades.reduce((s, t) => s + t.netR, 0), 2);
  const netRWeighted = round(trades.reduce((s, t) => s + t.weightedNetR, 0), 2);
  const gp = trades.filter((t) => t.weightedNetR > 0).reduce((s, t) => s + t.weightedNetR, 0);
  const gl = Math.abs(trades.filter((t) => t.weightedNetR < 0).reduce((s, t) => s + t.weightedNetR, 0));
  const pf = gl > 0 ? round(gp / gl, 2) : gp > 0 ? 99 : 0;
  const maxDdR = computeMaxDrawdownR(trades.map((t) => t.weightedNetR));

  // Equity curve compounding at 0.25% per 1.0R
  let eq = 100;
  let peakEq = 100;
  let maxEqDdPct = 0;
  for (const t of trades) {
    eq *= 1 + (t.weightedNetR * RISK_PCT) / 100;
    if (eq > peakEq) peakEq = eq;
    const dd = peakEq > 0 ? ((peakEq - eq) / peakEq) * 100 : 0;
    if (dd > maxEqDdPct) maxEqDdPct = dd;
  }

  const byMonth = new Map<string, number>();
  const activeDays = new Set<string>();
  for (const t of trades) {
    byMonth.set(t.monthId, (byMonth.get(t.monthId) ?? 0) + t.weightedNetR);
    activeDays.add(t.dayId);
  }
  let greenMonths = 0;
  let redMonths = 0;
  let bestMonth = "";
  let bestMonthR = -Infinity;
  for (const [m, r] of byMonth.entries()) {
    if (r > 0) greenMonths += 1;
    else if (r < 0) redMonths += 1;
    if (r > bestMonthR) {
      bestMonthR = r;
      bestMonth = m;
    }
  }
  const exBestMonthNetR = bestMonth ? round(netRWeighted - bestMonthR, 2) : netRWeighted;
  const totalWeekdays = countWeekdays(startIso, endIso);
  const zeroSignalDays = Math.max(0, totalWeekdays - activeDays.size);

  const exOutageTrades = trades.filter((t) => !t.crossedOutage);
  const postStopTpHits = losses.filter((t) => t.hitTpAfterSl === true).length;

  return {
    n,
    wins: wins.length,
    losses: losses.length,
    be,
    wrPct: n > 0 ? round((wins.length / n) * 100, 1) : 0,
    wilsonLow: wilson.lowPct,
    wilsonHigh: wilson.highPct,
    netRUnwt,
    netRWeighted,
    expectancyR: n > 0 ? round(netRWeighted / n, 3) : 0,
    pf,
    maxDdR,
    maxEqDdPct: round(maxEqDdPct, 2),
    avgCostR: n > 0 ? round(trades.reduce((s, t) => s + t.costR, 0) / n, 4) : 0,
    avgWinR: wins.length > 0 ? round(wins.reduce((s, t) => s + t.netR, 0) / wins.length, 3) : 0,
    avgLossR: losses.length > 0 ? round(losses.reduce((s, t) => s + t.netR, 0) / losses.length, 3) : 0,
    medianHoldMin: computeMedian(trades.map((t) => t.holdMinutes)),
    greenMonths,
    redMonths,
    zeroSignalDays,
    totalWeekdays,
    signalsPerDay: totalWeekdays > 0 ? round(n / totalWeekdays, 2) : 0,
    postStopTpHits,
    postStopTpPct: losses.length > 0 ? round((postStopTpHits / losses.length) * 100, 1) : 0,
    exBestMonthName: bestMonth,
    exBestMonthNetR,
    exOutageNetR: round(exOutageTrades.reduce((s, t) => s + t.weightedNetR, 0), 2),
    exOutageN: exOutageTrades.length,
  };
}

function runVariantWindow(
  db: Database.Database,
  variantId: string,
  extraOverrides: Partial<StrategyExperimentConfig>,
  win: (typeof WINDOWS)[number],
  costPreset: CostPreset
): WindowSummary {
  const analysisStartMs = Date.parse(`${win.startIso}T00:00:00Z`);
  const analysisEndMs = Date.parse(`${win.endIso}T23:59:59.999Z`);
  const fetchStartMs = analysisStartMs - WARMUP_DAYS * 86_400_000;
  const fetchEndMs = analysisEndMs + 4 * 3_600_000;

  const bars = loadCandles(db, fetchStartMs, fetchEndMs);
  const analysisBars = bars.filter((b) => b.time <= analysisEndMs);
  const costModel = resolveCostModelForPreset("XAUUSD", costPreset);
  const overrides: StrategyExperimentConfig = {
    ...OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.overrides,
    ...extraOverrides,
    costPreset,
  };

  const result = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: analysisBars,
    analysisStartMs,
    analysisEndMs,
    costModel,
    autoApprovePolicy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    strategyOverrides: overrides,
  });

  const trades: StoredTrade[] = [];
  const physicsMap = new Map(result.signalPhysics.map((p) => [p.dossierId, p]));
  let unfilledOrders = 0;
  let overlapSkipped = 0;

  for (const d of result.signals) {
    const ph = physicsMap.get(d.id);
    if (!ph) continue;
    if (ph.simStatus === "UNFILLED") unfilledOrders += 1;
    if (ph.simStatus === "SKIPPED_WHILE_BUSY") overlapSkipped += 1;
    if (
      ph.simStatus !== "WIN" &&
      ph.simStatus !== "LOSS" &&
      ph.simStatus !== "BREAKEVEN"
    ) {
      continue;
    }
    if (ph.fillTime === null || ph.exitTime === null || ph.fillPrice === null || ph.exitPrice === null || ph.netR === null) {
      continue;
    }
    const rawStopDist = Math.abs(d.intendedEntry - d.stopLoss);
    const costUsd = d.estimatedRoundTripCost;
    const plannedRiskUsd = rawStopDist + costUsd;
    const rawWeight = d.riskTier === "HIGH_VOL_A_PLUS" ? 0.75 : 1.0;
    const hitTpAfterSl =
      ph.simStatus === "LOSS"
        ? checkHitTpAfterSl(bars, d.direction, ph.exitTime, d.takeProfit)
        : null;

    trades.push({
      id: d.id,
      windowId: win.id,
      year: win.year,
      monthId: new Date(ph.fillTime).toISOString().slice(0, 7),
      dayId: new Date(ph.fillTime).toISOString().slice(0, 10),
      direction: d.direction,
      playbookId: d.playbookId ?? "UNKNOWN",
      session: d.session,
      setupGrade: d.setupGrade ?? "UNKNOWN",
      convictionScore: d.convictionScore ?? null,
      riskTier: d.riskTier ?? "OTHER",
      atrRatio: d.atrRatio,
      magnetSwept: d.magnetSwept,
      entryType: d.entryType ?? "MARKET",
      signalTime: d.triggerCandleTime,
      fillTime: ph.fillTime,
      exitTime: ph.exitTime,
      entryPrice: ph.fillPrice,
      stopLoss: d.stopLoss,
      takeProfit: d.takeProfit,
      exitPrice: ph.exitPrice,
      costUsd: round(costUsd, 4),
      plannedRiskUsd: round(plannedRiskUsd, 4),
      costR: plannedRiskUsd > 0 ? round(costUsd / plannedRiskUsd, 4) : 0,
      netR: ph.netR,
      rawWeight,
      weight: rawWeight,
      weightedNetR: round(ph.netR * rawWeight, 4),
      outcome: ph.simStatus,
      exitReason: ph.exitReason ?? ph.simStatus,
      maeR: ph.maeR,
      mfeR: ph.mfeR,
      holdMinutes: round((ph.exitTime - ph.fillTime) / 60_000, 1),
      crossedDataGap: Boolean(ph.crossedDataGap),
      crossedOutage: Boolean(ph.crossedOutage),
      hitTpAfterSl,
      marketBehaviour: d.phase3Decision?.marketBehaviour,
      liquidityState: d.phase3Decision?.liquidityState,
      rejectionQuality: d.phase3Decision?.rejectionQuality,
      entryConfirmation: d.phase3Decision?.entryConfirmation,
      structuralInvalidation: d.phase3Decision?.structuralInvalidation,
      reentryClassification: d.phase3Decision?.reentryClassification,
    });
  }

  // Apply causal MTD soft DD ladder identical to Phase 02B
  trades.sort((a, b) => a.fillTime - b.fillTime || a.signalTime - b.signalTime);
  const ladder = new MtdDrawdownLadder();
  const pendingCloses: { exitTime: number; weightedR: number }[] = [];
  for (const t of trades) {
    pendingCloses.sort((a, b) => a.exitTime - b.exitTime);
    while (pendingCloses.length > 0 && pendingCloses[0].exitTime <= t.fillTime) {
      const c = pendingCloses.shift()!;
      ladder.recordClosedTrade(c.exitTime, c.weightedR);
    }
    const { mult } = ladder.getRiskMultiplier(t.fillTime);
    t.weight = round(t.rawWeight * mult, 4);
    t.weightedNetR = round(t.netR * t.weight, 4);
    pendingCloses.push({ exitTime: t.exitTime, weightedR: t.weightedNetR });
  }

  const rejectionReasons: Record<string, number> = {};
  const behaviourCounts: Record<string, number> = {};
  let rejectedSignals = 0;
  for (const c of result.candidates) {
    if (c.status !== "CONFIRMED_SIGNAL") {
      rejectedSignals += 1;
      const key = c.reasonDetail.startsWith("[P3_")
        ? c.reasonDetail.slice(0, 40)
        : c.status;
      rejectionReasons[key] = (rejectionReasons[key] ?? 0) + 1;
    }
    if (c.phase3Decision?.marketBehaviour) {
      const b = c.phase3Decision.marketBehaviour;
      behaviourCounts[b] = (behaviourCounts[b] ?? 0) + 1;
    }
  }

  const digestHash = crypto
    .createHash("sha256")
    .update(trades.map((t) => `${t.id}|${t.fillTime}|${t.exitTime}|${t.netR}|${t.weight}`).join("\n"))
    .digest("hex")
    .slice(0, 16);

  return {
    variantId,
    windowId: win.id,
    costPreset,
    digest: digestHash,
    dossiersGenerated: result.signals.length,
    approvedSignals: result.signals.filter((s) => s.decision === "APPROVED").length,
    rejectedSignals,
    unfilledOrders,
    overlapSkipped,
    trades,
    metrics: computeMetrics(trades, win.startIso, win.endIso),
    rejectionReasons,
    behaviourCounts,
  };
}

function summarizeVariant(summaries: WindowSummary[]) {
  const byKey = new Map<string, WindowSummary>();
  for (const s of summaries) {
    byKey.set(`${s.windowId}|${s.costPreset}`, s);
  }
  const rawAll = WINDOWS.flatMap((w) => byKey.get(`${w.id}|RAW_ECN`)?.trades ?? []);
  const rawNetRs = rawAll.map((t) => t.weightedNetR);
  const boot = runStationaryBlockBootstrap(rawNetRs, 2000, 10, 42);
  const dsr = computeDeflatedSharpeRatio(rawNetRs, [1, 25, 100]);

  const modAll = WINDOWS.flatMap((w) => byKey.get(`${w.id}|MODERATE_LIVE`)?.trades ?? []);
  const strAll = WINDOWS.flatMap((w) => byKey.get(`${w.id}|FINAGE_STRESS`)?.trades ?? []);

  return {
    rawTotalN: rawAll.length,
    rawTotalWins: rawAll.filter((t) => t.outcome === "WIN").length,
    rawTotalLosses: rawAll.filter((t) => t.outcome === "LOSS").length,
    rawTotalWrPct: rawAll.length > 0 ? round((rawAll.filter((t) => t.outcome === "WIN").length / rawAll.length) * 100, 1) : 0,
    rawTotalNetR: round(rawAll.reduce((s, t) => s + t.weightedNetR, 0), 2),
    modTotalNetR: round(modAll.reduce((s, t) => s + t.weightedNetR, 0), 2),
    strTotalNetR: round(strAll.reduce((s, t) => s + t.weightedNetR, 0), 2),
    bootstrapProbExpLeZeroPct: round(boot.pExpLeZero * 100, 2),
    bootstrapMeanCi95: [round(boot.expCi95Low, 4), round(boot.expCi95High, 4)],
    dsrM1: dsr.dsrByM[1],
    dsrM25: dsr.dsrByM[25],
    dsrM100: dsr.dsrByM[100],
  };
}

function main(): void {
  fs.mkdirSync(CKPT_DIR, { recursive: true });
  const args = process.argv.slice(2);
  const variantArg = args.find((a) => a.startsWith("--variant="))?.split("=")[1];
  const analyzeOnly = args.includes("--analyze");
  const b7JsonArg = args.find((a) => a.startsWith("--b7="))?.slice(5);

  if (b7JsonArg) {
    VARIANT_OVERRIDES.B7.overrides = JSON.parse(b7JsonArg) as Partial<StrategyExperimentConfig>;
  }

  const db = new Database(DB_PATH, { readonly: true });

  if (variantArg) {
    const def = VARIANT_OVERRIDES[variantArg];
    if (!def) throw new Error(`Unknown variant ${variantArg}`);
    const out: WindowSummary[] = [];
    for (const win of WINDOWS) {
      for (const preset of COST_PRESETS) {
        const t0 = Date.now();
        const s = runVariantWindow(db, variantArg, def.overrides, win, preset);
        out.push(s);
        console.log(
          `[${variantArg}] ${win.id} ${preset}: n=${s.metrics.n} W=${s.metrics.wins} L=${s.metrics.losses} WR=${s.metrics.wrPct}% wtR=${s.metrics.netRWeighted} PF=${s.metrics.pf} DD=${s.metrics.maxDdR}R unfilled=${s.unfilledOrders} postTp=${s.metrics.postStopTpPct}% digest=${s.digest} (${Date.now() - t0}ms)`
        );
      }
    }
    const ckptPath = path.join(CKPT_DIR, `${variantArg}.json`);
    fs.writeFileSync(ckptPath, JSON.stringify({ variantId: variantArg, name: def.name, overrides: def.overrides, summaries: out }), "utf8");
    const agg = summarizeVariant(out);
    console.log(`[${variantArg}] TOTAL RAW_ECN: n=${agg.rawTotalN} WR=${agg.rawTotalWrPct}% wtR=${agg.rawTotalNetR} | MOD=${agg.modTotalNetR} | STR=${agg.strTotalNetR} | P<=0=${agg.bootstrapProbExpLeZeroPct}% | DSR(1/25/100)=${agg.dsrM1}/${agg.dsrM25}/${agg.dsrM100}`);
    db.close();
    return;
  }

  if (analyzeOnly) {
    const files = fs.readdirSync(CKPT_DIR).filter((f) => f.endsWith(".json")).sort();
    const allVariants: Record<string, { name: string; overrides: Partial<StrategyExperimentConfig>; agg: ReturnType<typeof summarizeVariant>; windows: Record<string, Omit<WindowSummary, "trades">>; tradesRaw: StoredTrade[] }> = {};

    for (const f of files) {
      const data = JSON.parse(fs.readFileSync(path.join(CKPT_DIR, f), "utf8")) as {
        variantId: string;
        name: string;
        overrides: Partial<StrategyExperimentConfig>;
        summaries: WindowSummary[];
      };
      const windows: Record<string, Omit<WindowSummary, "trades">> = {};
      const tradesRaw: StoredTrade[] = [];
      for (const s of data.summaries) {
        const { trades, ...rest } = s;
        windows[`${s.windowId}|${s.costPreset}`] = rest;
        if (s.costPreset === "RAW_ECN") tradesRaw.push(...trades);
      }
      allVariants[data.variantId] = {
        name: data.name,
        overrides: data.overrides,
        agg: summarizeVariant(data.summaries),
        windows,
        tradesRaw,
      };
    }

    // Build paired day-level comparison vs B0 (RAW_ECN)
    const b0 = allVariants.B0;
    const pairedVsB0: Record<string, unknown> = {};
    if (b0) {
      const b0ByDay = new Map<string, number>();
      const b0TradeIds = new Map<string, StoredTrade>();
      for (const t of b0.tradesRaw) {
        b0ByDay.set(t.dayId, (b0ByDay.get(t.dayId) ?? 0) + t.weightedNetR);
        b0TradeIds.set(t.id, t);
      }
      for (const [vid, v] of Object.entries(allVariants)) {
        if (vid === "B0") continue;
        const vByDay = new Map<string, number>();
        const vTradeIds = new Map<string, StoredTrade>();
        for (const t of v.tradesRaw) {
          vByDay.set(t.dayId, (vByDay.get(t.dayId) ?? 0) + t.weightedNetR);
          vTradeIds.set(t.id, t);
        }
        const days = new Set([...b0ByDay.keys(), ...vByDay.keys()]);
        let betterDays = 0, worseDays = 0, tiedDays = 0;
        for (const day of days) {
          const d = (vByDay.get(day) ?? 0) - (b0ByDay.get(day) ?? 0);
          if (d > 0.01) betterDays += 1;
          else if (d < -0.01) worseDays += 1;
          else tiedDays += 1;
        }
        let avoidedLosses = 0, avoidedLossR = 0, missedWinners = 0, missedWinnerR = 0;
        let lossToWin = 0, winToLoss = 0, bothWin = 0, bothLoss = 0;
        for (const [id, bt] of b0TradeIds.entries()) {
          const vt = vTradeIds.get(id);
          if (!vt) {
            if (bt.outcome === "LOSS") { avoidedLosses += 1; avoidedLossR += Math.abs(bt.weightedNetR); }
            else if (bt.outcome === "WIN") { missedWinners += 1; missedWinnerR += bt.weightedNetR; }
          } else {
            if (bt.outcome === "LOSS" && vt.outcome === "WIN") lossToWin += 1;
            else if (bt.outcome === "WIN" && vt.outcome === "LOSS") winToLoss += 1;
            else if (bt.outcome === "WIN" && vt.outcome === "WIN") bothWin += 1;
            else if (bt.outcome === "LOSS" && vt.outcome === "LOSS") bothLoss += 1;
          }
        }
        const newTrades = v.tradesRaw.filter((t) => !b0TradeIds.has(t.id));
        const newWins = newTrades.filter((t) => t.outcome === "WIN").length;
        const newLosses = newTrades.filter((t) => t.outcome === "LOSS").length;
        const newNetR = round(newTrades.reduce((s, t) => s + t.weightedNetR, 0), 2);
        pairedVsB0[vid] = {
          betterDays, worseDays, tiedDays,
          avoidedLosses, avoidedLossR: round(avoidedLossR, 2),
          missedWinners, missedWinnerR: round(missedWinnerR, 2),
          lossToWin, winToLoss, bothWin, bothLoss,
          newTradesN: newTrades.length, newWins, newLosses, newNetR,
          deltaNetR: round(v.agg.rawTotalNetR - b0.agg.rawTotalNetR, 2),
        };
      }
    }

    // Playbook & behaviour/liquidity attribution per variant (RAW_ECN)
    const compactVariants: Record<string, unknown> = {};
    for (const [vid, v] of Object.entries(allVariants)) {
      const byPlaybook: Record<string, { n: number; w: number; l: number; wtR: number; pf: number }> = {};
      const byMonth: Record<string, { n: number; w: number; l: number; wtR: number }> = {};
      const bySession: Record<string, { n: number; w: number; l: number; wtR: number }> = {};
      const byDirection: Record<string, { n: number; w: number; l: number; wtR: number }> = {};
      const byBehaviour: Record<string, { n: number; w: number; l: number; wtR: number }> = {};
      const byLiquidity: Record<string, { n: number; w: number; l: number; wtR: number }> = {};
      const byScoreBand: Record<string, { n: number; w: number; l: number; wtR: number }> = {};
      const byEntryType: Record<string, { n: number; w: number; l: number; wtR: number }> = {};

      const addGrp = (
        map: Record<string, { n: number; w: number; l: number; wtR: number; gp?: number; gl?: number; pf?: number }>,
        k: string,
        t: StoredTrade
      ) => {
        if (!map[k]) map[k] = { n: 0, w: 0, l: 0, wtR: 0, gp: 0, gl: 0 };
        map[k].n += 1;
        if (t.outcome === "WIN") map[k].w += 1;
        else if (t.outcome === "LOSS") map[k].l += 1;
        map[k].wtR = round(map[k].wtR + t.weightedNetR, 2);
        if (t.weightedNetR > 0) map[k].gp! += t.weightedNetR;
        else if (t.weightedNetR < 0) map[k].gl! += Math.abs(t.weightedNetR);
      };

      for (const t of v.tradesRaw) {
        addGrp(byPlaybook, `${t.windowId}|${t.playbookId}`, t);
        addGrp(byMonth, t.monthId, t);
        addGrp(bySession, t.session, t);
        addGrp(byDirection, t.direction, t);
        addGrp(byEntryType, t.entryType, t);
        if (t.marketBehaviour) addGrp(byBehaviour, t.marketBehaviour, t);
        if (t.liquidityState) addGrp(byLiquidity, `${t.liquidityState}|${t.rejectionQuality ?? "NA"}`, t);
        const s = t.convictionScore ?? -1;
        const band = s >= 95 ? "95-100" : s >= 90 ? "90-94" : s >= 85 ? "85-89" : s >= 80 ? "80-84" : "<80";
        addGrp(byScoreBand, band, t);
      }
      for (const row of Object.values(byPlaybook)) {
        const rr = row as { gp?: number; gl?: number; pf?: number };
        rr.pf = (rr.gl ?? 0) > 0 ? round((rr.gp ?? 0) / rr.gl!, 2) : (rr.gp ?? 0) > 0 ? 99 : 0;
        delete rr.gp; delete rr.gl;
      }
      for (const mp of [byMonth, bySession, byDirection, byBehaviour, byLiquidity, byScoreBand, byEntryType]) {
        for (const row of Object.values(mp)) {
          const rr = row as { gp?: number; gl?: number };
          delete rr.gp; delete rr.gl;
        }
      }

      compactVariants[vid] = {
        name: v.name,
        overrides: v.overrides,
        agg: v.agg,
        windows: v.windows,
        byPlaybook,
        byMonth,
        bySession,
        byDirection,
        byBehaviour,
        byLiquidity,
        byScoreBand,
        byEntryType,
      };
    }

    const reportObj = {
      generatedAt: new Date().toISOString(),
      dataset: "data/phase02b-candles.sqlite (XAUUSD 2024, 2025 H1, 2026 through 2026-12-29)",
      variants: compactVariants,
      pairedVsB0,
    };
    fs.writeFileSync(OUT_JSON, JSON.stringify(reportObj, null, 2), "utf8");
    console.log(`Saved full analysis JSON to ${OUT_JSON}`);
    console.log("\n=== SUMMARY TABLE (RAW_ECN) ===");
    for (const [vid, v] of Object.entries(allVariants)) {
      const w24 = v.windows["2024|RAW_ECN"]?.metrics;
      const w25 = v.windows["2025_H1|RAW_ECN"]?.metrics;
      const w26 = v.windows["2026|RAW_ECN"]?.metrics;
      console.log(
        `${vid} (${v.name}): 2024=${w24?.n}t/${w24?.wrPct}%/${w24?.netRWeighted}R/PF${w24?.pf}/DD${w24?.maxDdR} | 25H1=${w25?.n}t/${w25?.wrPct}%/${w25?.netRWeighted}R/PF${w25?.pf} | 2026=${w26?.n}t/${w26?.wrPct}%/${w26?.netRWeighted}R/PF${w26?.pf}/DD${w26?.maxDdR}/exBest=${w26?.exBestMonthNetR} | TOT=${v.agg.rawTotalN}t/${v.agg.rawTotalWrPct}%/${v.agg.rawTotalNetR}R (MOD ${v.agg.modTotalNetR}, STR ${v.agg.strTotalNetR}) P<=0=${v.agg.bootstrapProbExpLeZeroPct}%`
      );
    }
    console.log("\n=== PAIRED VS B0 ===");
    console.log(JSON.stringify(pairedVsB0, null, 2));
    db.close();
    return;
  }

  db.close();
  console.log("Usage: npx tsx scripts/phase3-run-experiments.ts --variant=B0|B1|...|B7 [--b7=JSON] OR --analyze");
}

main();
