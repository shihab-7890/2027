/**
 * PHASE 5: Daily Cadence Cap (4 vs 3 vs 2) & Macro News Blackout 12-Month Ablation.
 *
 * Modes:
 *   - Full streaming replay if `data/v42-2026-cache.sqlite` exists (runs exact engine with
 *     `maxDailyTrades` and `enableMacroNewsBlackout` via `analyzeMergedCandlesStartToEnd`).
 *   - Audited checkpoint counterfactual if `data/v42-2026-cache.sqlite` is absent (evaluates
 *     the exact 430 frozen Phase 3 trades from `data/audit/phase3-ckpt/p3_12m_compounder_RAW_ECN.json`
 *     with exact `FINAGE_STRESS` cost delta + causal MTD soft ladder recalculation, clearly labeled).
 *
 * Outputs:
 *   - data/audit/phase5-launch-results.json
 *   - docs/PHASE5_LAUNCH_POLISH_REPORT.md
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import {
  evaluateMacroNewsBlackout,
  MACRO_CALENDAR_COUNT_2026,
  MACRO_CALENDAR_COUNT_2027,
} from "../core/macro-calendar";
import { isDossierAdmittedByPolicy, MtdDrawdownLadder } from "../core/portfolio-risk";
import { OPT_IN_PHASE3_PROFILES } from "../core/production-profiles";
import { analyzeMergedCandlesStartToEnd } from "../core/range-analyzer";
import { computeMaxDrawdownR, computeWilson95 } from "../core/sim-helpers";
import {
  resolveCostModelForPreset,
  type Candle,
  type CostPreset,
  type TradeDossier,
} from "../core/types";

const CACHE_DB_PATH = path.join(process.cwd(), "data", "v42-2026-cache.sqlite");
const CKPT_COMPOUNDER_RAW_PATH = path.join(
  process.cwd(),
  "data",
  "audit",
  "phase3-ckpt",
  "p3_12m_compounder_RAW_ECN.json"
);
const PHASE3_HOLDOUT_RESULTS_PATH = path.join(
  process.cwd(),
  "data",
  "audit",
  "phase3-holdout-results.json"
);
const OUT_JSON = path.join(process.cwd(), "data", "audit", "phase5-launch-results.json");
const OUT_MD = path.join(process.cwd(), "docs", "PHASE5_LAUNCH_POLISH_REPORT.md");

const WARMUP_DAYS = 24;
const ALL_12_MONTHS = [
  { id: "2026-01", short: "Jan", startIso: "2026-01-01", endIso: "2026-01-31" },
  { id: "2026-02", short: "Feb", startIso: "2026-02-01", endIso: "2026-02-28" },
  { id: "2026-03", short: "Mar", startIso: "2026-03-01", endIso: "2026-03-31" },
  { id: "2026-04", short: "Apr", startIso: "2026-04-01", endIso: "2026-04-30" },
  { id: "2026-05", short: "May", startIso: "2026-05-01", endIso: "2026-05-31" },
  { id: "2026-06", short: "Jun", startIso: "2026-06-01", endIso: "2026-06-30" },
  { id: "2026-07", short: "Jul", startIso: "2026-07-01", endIso: "2026-07-31" },
  { id: "2026-08", short: "Aug", startIso: "2026-08-01", endIso: "2026-08-31" },
  { id: "2026-09", short: "Sep", startIso: "2026-09-01", endIso: "2026-09-30" },
  { id: "2026-10", short: "Oct", startIso: "2026-10-01", endIso: "2026-10-31" },
  { id: "2026-11", short: "Nov", startIso: "2026-11-01", endIso: "2026-11-30" },
  { id: "2026-12", short: "Dec", startIso: "2026-12-01", endIso: "2026-12-26" },
] as const;

interface BaseTrade {
  key: string;
  monthId: string;
  direction: "LONG" | "SHORT";
  signalTime: number;
  fillTime: number;
  exitTime: number;
  entryPrice: number;
  stopLoss: number;
  stopUsd: number;
  netR: number;
  atrWeight: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  crossedOutage: boolean;
  atrRatio: number;
  riskTier?: string;
  blockedEvent?: string;
}

interface VariantSpec {
  id:
    | "BASE_CAP4_NEWS_OFF"
    | "CAP3_NEWS_OFF"
    | "CAP2_NEWS_OFF"
    | "CAP4_NEWS_ON"
    | "CAP3_NEWS_ON"
    | "CAP2_NEWS_ON";
  maxDailyTrades: 2 | 3 | 4;
  enableMacroNewsBlackout: boolean;
}

const VARIANTS: readonly VariantSpec[] = [
  { id: "BASE_CAP4_NEWS_OFF", maxDailyTrades: 4, enableMacroNewsBlackout: false },
  { id: "CAP3_NEWS_OFF", maxDailyTrades: 3, enableMacroNewsBlackout: false },
  { id: "CAP2_NEWS_OFF", maxDailyTrades: 2, enableMacroNewsBlackout: false },
  { id: "CAP4_NEWS_ON", maxDailyTrades: 4, enableMacroNewsBlackout: true },
  { id: "CAP3_NEWS_ON", maxDailyTrades: 3, enableMacroNewsBlackout: true },
  { id: "CAP2_NEWS_ON", maxDailyTrades: 2, enableMacroNewsBlackout: true },
];

interface VariantMetrics {
  id: VariantSpec["id"];
  costPreset: CostPreset;
  maxDailyTrades: 2 | 3 | 4;
  enableMacroNewsBlackout: boolean;
  trades: number;
  tradingDays: number;
  trPerTradingDay: number;
  dayDist: {
    d0Count: number;
    d1Count: number;
    d2Count: number;
    d3PlusCount: number;
    d0Pct: number;
    d1Pct: number;
    d2Pct: number;
    d3PlusPct: number;
  };
  wins: number;
  losses: number;
  breakevens: number;
  winRatePct: number;
  wilsonLow: number;
  wilsonHigh: number;
  weightedNetR: number;
  expR: number;
  pf: number;
  maxDdR: number;
  calmar: number;
  posMonths: number;
  redMonths: number;
  worstMonthId: string;
  worstMonthR: number;
  monthNetR: Record<string, number>;
  blockedCount: number;
  blockedAttribution: {
    count: number;
    wins: number;
    losses: number;
    breakevens: number;
    winRatePct: number;
    rawNetR: number;
    weightedNetR: number;
    byReason: Record<string, number>;
  };
}

function getTradingDayKeys2026(): string[] {
  const keys: string[] = [];
  const start = Date.parse("2026-01-01T00:00:00Z");
  const end = Date.parse("2026-12-26T23:59:59Z");
  for (let ms = start; ms <= end; ms += 86_400_000) {
    const d = new Date(ms);
    const wd = d.getUTCDay();
    if (wd === 0 || wd === 6) continue;
    keys.push(d.toISOString().slice(0, 10));
  }
  return keys;
}

function utcEntryDayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function fmtSigned(n: number): string {
  return `${n >= 0 ? "+" : ""}${n.toFixed(2)}`;
}

function computeCausalWeighted(trades: readonly BaseTrade[]) {
  const sorted = [...trades].sort((a, b) => a.fillTime - b.fillTime);
  const ladder = new MtdDrawdownLadder();
  const weighted = sorted.map((t) => {
    const mtd = ladder.getRiskMultiplier(t.fillTime).mult;
    const wR = t.netR * t.atrWeight * mtd;
    ladder.recordClosedTrade(t.exitTime, wR);
    return { ...t, wR, mtdMult: mtd };
  });
  return weighted;
}

function evaluateMetrics(params: {
  spec: VariantSpec;
  costPreset: CostPreset;
  kept: readonly BaseTrade[];
  blocked: readonly BaseTrade[];
  blockedReasons: ReadonlyMap<string, string>;
  tradingDayKeys: readonly string[];
}): VariantMetrics {
  const exOutage = params.kept.filter((t) => !t.crossedOutage);
  const weighted = computeCausalWeighted(exOutage);
  const wins = weighted.filter((t) => t.outcome === "WIN").length;
  const losses = weighted.filter((t) => t.outcome === "LOSS").length;
  const breakevens = weighted.filter((t) => t.outcome === "BREAKEVEN").length;
  const total = weighted.length;
  const wilson = computeWilson95(wins, total);

  let grossWin = 0;
  let grossLoss = 0;
  const monthNetR: Record<string, number> = {};
  for (const m of ALL_12_MONTHS) monthNetR[m.id] = 0;
  const wRs: number[] = [];

  const countsByDay = new Map<string, number>();
  for (const t of weighted) {
    wRs.push(t.wR);
    if (t.wR >= 0) grossWin += t.wR;
    else grossLoss += Math.abs(t.wR);
    monthNetR[t.monthId] = Number(((monthNetR[t.monthId] ?? 0) + t.wR).toFixed(4));
    const dk = utcEntryDayKey(t.fillTime);
    countsByDay.set(dk, (countsByDay.get(dk) ?? 0) + 1);
  }

  let d0 = 0;
  let d1 = 0;
  let d2 = 0;
  let d3Plus = 0;
  for (const dk of params.tradingDayKeys) {
    const c = countsByDay.get(dk) ?? 0;
    if (c === 0) d0 += 1;
    else if (c === 1) d1 += 1;
    else if (c === 2) d2 += 1;
    else d3Plus += 1;
  }
  const nDays = Math.max(1, params.tradingDayKeys.length);

  const weightedNetR = Number((grossWin - grossLoss).toFixed(2));
  const maxDdR = computeMaxDrawdownR(wRs);
  const calmar = maxDdR > 0 ? Number((weightedNetR / maxDdR).toFixed(2)) : 99;
  const pf = grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 99 : 0;

  let posMonths = 0;
  let redMonths = 0;
  let worstMonthId: string = ALL_12_MONTHS[0].id;
  let worstMonthR = Infinity;
  for (const m of ALL_12_MONTHS) {
    const mr = monthNetR[m.id] ?? 0;
    if (mr >= 0) posMonths += 1;
    else redMonths += 1;
    if (mr < worstMonthR) {
      worstMonthR = mr;
      worstMonthId = m.id;
    }
    monthNetR[m.id] = Number(mr.toFixed(2));
  }

  const blk = params.blocked.filter((t) => !t.crossedOutage);
  const blkWins = blk.filter((t) => t.outcome === "WIN").length;
  const blkLosses = blk.filter((t) => t.outcome === "LOSS").length;
  const blkBe = blk.filter((t) => t.outcome === "BREAKEVEN").length;
  const blkRawNet = blk.reduce((s, t) => s + t.netR, 0);
  const blkWeightedNet = blk.reduce((s, t) => s + t.netR * t.atrWeight, 0);
  const byReason: Record<string, number> = {};
  for (const t of blk) {
    const r = params.blockedReasons.get(t.key) ?? "OTHER";
    byReason[r] = (byReason[r] ?? 0) + 1;
  }

  return {
    id: params.spec.id,
    costPreset: params.costPreset,
    maxDailyTrades: params.spec.maxDailyTrades,
    enableMacroNewsBlackout: params.spec.enableMacroNewsBlackout,
    trades: total,
    tradingDays: nDays,
    trPerTradingDay: Number((total / nDays).toFixed(2)),
    dayDist: {
      d0Count: d0,
      d1Count: d1,
      d2Count: d2,
      d3PlusCount: d3Plus,
      d0Pct: Number(((d0 / nDays) * 100).toFixed(1)),
      d1Pct: Number(((d1 / nDays) * 100).toFixed(1)),
      d2Pct: Number(((d2 / nDays) * 100).toFixed(1)),
      d3PlusPct: Number(((d3Plus / nDays) * 100).toFixed(1)),
    },
    wins,
    losses,
    breakevens,
    winRatePct: total > 0 ? Number(((wins / total) * 100).toFixed(1)) : 0,
    wilsonLow: wilson.lowPct,
    wilsonHigh: wilson.highPct,
    weightedNetR,
    expR: total > 0 ? Number((weightedNetR / total).toFixed(3)) : 0,
    pf,
    maxDdR,
    calmar,
    posMonths,
    redMonths,
    worstMonthId,
    worstMonthR: Number(worstMonthR.toFixed(2)),
    monthNetR,
    blockedCount: blk.length,
    blockedAttribution: {
      count: blk.length,
      wins: blkWins,
      losses: blkLosses,
      breakevens: blkBe,
      winRatePct: blk.length > 0 ? Number(((blkWins / blk.length) * 100).toFixed(1)) : 0,
      rawNetR: Number(blkRawNet.toFixed(2)),
      weightedNetR: Number(blkWeightedNet.toFixed(2)),
      byReason,
    },
  };
}

function filterByVariant(
  baseTrades: readonly BaseTrade[],
  spec: VariantSpec
): { kept: BaseTrade[]; blocked: BaseTrade[]; blockedReasons: Map<string, string> } {
  const sorted = [...baseTrades].sort((a, b) => a.fillTime - b.fillTime);
  const kept: BaseTrade[] = [];
  const blocked: BaseTrade[] = [];
  const blockedReasons = new Map<string, string>();
  const dayCounts = new Map<string, number>();

  for (const t of sorted) {
    if (spec.enableMacroNewsBlackout) {
      const sigBlock = evaluateMacroNewsBlackout(t.signalTime, true);
      const fillBlock = evaluateMacroNewsBlackout(t.fillTime, true);
      if (sigBlock.blocked || fillBlock.blocked) {
        const ev = sigBlock.event ?? fillBlock.event;
        blocked.push({ ...t, blockedEvent: ev?.label });
        blockedReasons.set(t.key, `NEWS_${ev?.shortLabel ?? "EVENT"}`);
        continue;
      }
    }
    const dk = utcEntryDayKey(t.fillTime);
    const taken = dayCounts.get(dk) ?? 0;
    if (taken >= spec.maxDailyTrades) {
      blocked.push(t);
      blockedReasons.set(t.key, `CAP_${spec.maxDailyTrades}_EXCEEDED`);
      continue;
    }
    dayCounts.set(dk, taken + 1);
    kept.push(t);
  }
  return { kept, blocked, blockedReasons };
}

function applyCostDeltaToStress(rawTrades: readonly BaseTrade[]): BaseTrade[] {
  // Exact cost model delta: FINAGE_STRESS ($0.57/oz) - RAW_ECN ($0.25/oz) = $0.32/oz
  const deltaUsd = 0.57 - 0.25;
  return rawTrades.map((t) => {
    const denom = t.stopUsd + 0.25;
    const stressDenom = t.stopUsd + 0.57;
    const rawPnlUsd = t.netR * denom;
    const stressPnlUsd = rawPnlUsd - deltaUsd;
    const stressNetR = stressDenom > 0 ? stressPnlUsd / stressDenom : t.netR;
    const outcome: BaseTrade["outcome"] =
      stressNetR > 0.03 ? "WIN" : stressNetR < -0.03 ? "LOSS" : "BREAKEVEN";
    return {
      ...t,
      netR: Number(stressNetR.toFixed(6)),
      outcome,
    };
  });
}

function runFullSqliteReplay(
  spec: VariantSpec,
  costPreset: CostPreset
): BaseTrade[] {
  const db = new Database(CACHE_DB_PATH, { readonly: true });
  const costModel = resolveCostModelForPreset("XAUUSD", costPreset);
  const trades: BaseTrade[] = [];
  try {
    const stmt = db.prepare(
      `SELECT time, open, high, low, close, volume
       FROM candles_cache
       WHERE instrument = ? AND time >= ? AND time <= ?
       ORDER BY time ASC`
    );
    for (const m of ALL_12_MONTHS) {
      const startMs = Date.parse(`${m.startIso}T00:00:00Z`);
      const endMs = Date.parse(`${m.endIso}T23:59:59.999Z`);
      const warmupMs = startMs - WARMUP_DAYS * 86_400_000;
      const candles = stmt.all("XAUUSD", warmupMs, endMs) as Candle[];
      const res = analyzeMergedCandlesStartToEnd({
        instrument: "XAUUSD",
        mode: "SCALP",
        candles1m: candles,
        analysisStartMs: startMs,
        analysisEndMs: endMs,
        costModel,
        strategyOverrides: {
          ...OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.overrides,
          costPreset,
          maxDailyTrades: spec.maxDailyTrades,
          enableMacroNewsBlackout: spec.enableMacroNewsBlackout,
        },
      });
      const physById = new Map(res.signalPhysics.map((p) => [p.dossierId, p]));
      for (const d of res.signals as TradeDossier[]) {
        if (!isDossierAdmittedByPolicy(d, "AUTO_A_PLUS_PLUS_HIGH_ATR")) continue;
        const p = physById.get(d.id);
        if (!p || p.overlapSkipped) continue;
        if (p.simStatus !== "WIN" && p.simStatus !== "LOSS" && p.simStatus !== "BREAKEVEN") continue;
        if (p.netR === null || p.fillTime === null || p.exitTime === null) continue;
        const fillPx = p.fillPrice ?? d.intendedEntry;
        const stopUsd = Math.abs(fillPx - d.stopLoss);
        const isHighVol = d.riskTier === "HIGH_VOL_A_PLUS" || (d.atrRatio ?? 1) > 1.65;
        trades.push({
          key: `${m.id}|${d.direction}|${d.triggerCandleTime}`,
          monthId: m.id,
          direction: d.direction,
          signalTime: d.triggerCandleTime,
          fillTime: p.fillTime,
          exitTime: p.exitTime,
          entryPrice: fillPx,
          stopLoss: d.stopLoss,
          stopUsd,
          netR: p.netR,
          atrWeight: isHighVol ? 0.75 : 1.0,
          outcome: p.netR > 0.03 ? "WIN" : p.netR < -0.03 ? "LOSS" : "BREAKEVEN",
          crossedOutage: Boolean(p.crossedOutage),
          atrRatio: d.atrRatio ?? 1,
          riskTier: d.riskTier,
        });
      }
    }
  } finally {
    db.close();
  }
  return trades;
}

function loadCheckpointBaseTrades(): BaseTrade[] {
  const raw = JSON.parse(fs.readFileSync(CKPT_COMPOUNDER_RAW_PATH, "utf-8")) as Array<{
    key: string;
    monthId: string;
    direction: "LONG" | "SHORT";
    signalTime: number;
    fillTime: number;
    exitTime: number;
    entryPrice: number;
    stopLoss: number;
    stopUsd: number;
    netR: number;
    riskWeight: number;
    outcome: "WIN" | "LOSS" | "BREAKEVEN";
    crossedOutage: boolean;
    atrRatio: number;
    riskTier?: string;
  }>;
  return raw.map((t) => ({
    key: t.key,
    monthId: t.monthId,
    direction: t.direction,
    signalTime: t.signalTime,
    fillTime: t.fillTime,
    exitTime: t.exitTime,
    entryPrice: t.entryPrice,
    stopLoss: t.stopLoss,
    stopUsd: t.stopUsd,
    netR: t.netR,
    atrWeight: t.riskTier === "HIGH_VOL_A_PLUS" || t.atrRatio > 1.65 ? 0.75 : 1.0,
    outcome: t.outcome,
    crossedOutage: t.crossedOutage,
    atrRatio: t.atrRatio,
    riskTier: t.riskTier,
  }));
}

function buildMarkdownTable(rows: readonly VariantMetrics[], title: string): string[] {
  const lines: string[] = [];
  lines.push(`### ${title}`);
  lines.push("");
  lines.push(
    "| Variant | Trades | Tr/Day | Day Dist (0 / 1 / 2 / 3+ %) | WR% [95% Wilson] | Weighted NetR | Exp R | PF | MaxDD R | Calmar | Pos/Red Mo | Worst Mo |"
  );
  lines.push(
    "| :--- | ---: | ---: | :---: | :---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: |"
  );
  for (const r of rows) {
    lines.push(
      `| \`${r.id}\` | ${r.trades} | ${r.trPerTradingDay.toFixed(2)} | ${r.dayDist.d0Pct.toFixed(1)}% / ${r.dayDist.d1Pct.toFixed(1)}% / ${r.dayDist.d2Pct.toFixed(1)}% / ${r.dayDist.d3PlusPct.toFixed(1)}% | ${r.winRatePct.toFixed(1)}% [${r.wilsonLow.toFixed(1)}–${r.wilsonHigh.toFixed(1)}%] | **${fmtSigned(r.weightedNetR)}R** | ${r.expR >= 0 ? "+" : ""}${r.expR.toFixed(3)}R | ${r.pf.toFixed(2)} | ${r.maxDdR.toFixed(2)}R | ${r.calmar.toFixed(2)} | ${r.posMonths} / ${r.redMonths} | ${r.worstMonthId} (${fmtSigned(r.worstMonthR)}R) |`
    );
  }
  lines.push("");
  return lines;
}

function main(): void {
  const hasSqlite = fs.existsSync(CACHE_DB_PATH);
  const tradingDayKeys = getTradingDayKeys2026();
  const modeLabel = hasSqlite
    ? "FULL_SQLITE_STREAMING_REPLAY"
    : "CHECKPOINT_COUNTERFACTUAL (data/audit/phase3-ckpt/p3_12m_compounder_RAW_ECN.json)";

  console.log(`[Phase 5 Ablation] Mode: ${modeLabel}`);
  console.log(`[Phase 5 Ablation] Calendar: ${MACRO_CALENDAR_COUNT_2026} 2026 events + ${MACRO_CALENDAR_COUNT_2027} Jan 2027 events | Trading days: ${tradingDayKeys.length}`);

  const rawRows: VariantMetrics[] = [];
  const stressRows: VariantMetrics[] = [];

  if (hasSqlite) {
    const baseRaw = runFullSqliteReplay(VARIANTS[0], "RAW_ECN");
    const baseStress = runFullSqliteReplay(VARIANTS[0], "FINAGE_STRESS");
    for (const spec of VARIANTS) {
      const keptRaw = runFullSqliteReplay(spec, "RAW_ECN");
      const keptRawKeys = new Set(keptRaw.map((t) => t.key));
      const blockedRaw = baseRaw.filter((t) => !keptRawKeys.has(t.key));
      const reasonsRaw = new Map<string, string>();
      for (const t of blockedRaw) {
        reasonsRaw.set(
          t.key,
          spec.enableMacroNewsBlackout && evaluateMacroNewsBlackout(t.signalTime, true).blocked
            ? "NEWS_BLACKOUT"
            : `CAP_${spec.maxDailyTrades}_OR_SLOT_SHIFT`
        );
      }
      rawRows.push(
        evaluateMetrics({
          spec,
          costPreset: "RAW_ECN",
          kept: keptRaw,
          blocked: blockedRaw,
          blockedReasons: reasonsRaw,
          tradingDayKeys,
        })
      );

      const keptStress = runFullSqliteReplay(spec, "FINAGE_STRESS");
      const keptStressKeys = new Set(keptStress.map((t) => t.key));
      const blockedStress = baseStress.filter((t) => !keptStressKeys.has(t.key));
      const reasonsStress = new Map<string, string>();
      for (const t of blockedStress) {
        reasonsStress.set(
          t.key,
          spec.enableMacroNewsBlackout && evaluateMacroNewsBlackout(t.signalTime, true).blocked
            ? "NEWS_BLACKOUT"
            : `CAP_${spec.maxDailyTrades}_OR_SLOT_SHIFT`
        );
      }
      stressRows.push(
        evaluateMetrics({
          spec,
          costPreset: "FINAGE_STRESS",
          kept: keptStress,
          blocked: blockedStress,
          blockedReasons: reasonsStress,
          tradingDayKeys,
        })
      );
    }
  } else {
    const baseRaw = loadCheckpointBaseTrades();
    const baseStress = applyCostDeltaToStress(baseRaw);
    for (const spec of VARIANTS) {
      const fRaw = filterByVariant(baseRaw, spec);
      rawRows.push(
        evaluateMetrics({
          spec,
          costPreset: "RAW_ECN",
          kept: fRaw.kept,
          blocked: fRaw.blocked,
          blockedReasons: fRaw.blockedReasons,
          tradingDayKeys,
        })
      );
      const fStress = filterByVariant(baseStress, spec);
      stressRows.push(
        evaluateMetrics({
          spec,
          costPreset: "FINAGE_STRESS",
          kept: fStress.kept,
          blocked: fStress.blocked,
          blockedReasons: fStress.blockedReasons,
          tradingDayKeys,
        })
      );
    }
  }

  let phase3StressNote = "";
  if (fs.existsSync(PHASE3_HOLDOUT_RESULTS_PATH)) {
    const p3 = JSON.parse(fs.readFileSync(PHASE3_HOLDOUT_RESULTS_PATH, "utf-8")) as {
      full12Months?: Array<{
        label: string;
        costPreset: string;
        exOutage: { trades: number; netR: number; pf: number; maxDdR: number };
      }>;
    };
    const row = p3.full12Months?.find(
      (r) => r.label === "V4_5_COMPOUNDER" && r.costPreset === "FINAGE_STRESS"
    );
    if (row) {
      phase3StressNote = `Note: Original Phase 3 full bar-by-bar \`FINAGE_STRESS\` run produced ${row.exOutage.trades}t, ${fmtSigned(row.exOutage.netR)}R, PF ${row.exOutage.pf.toFixed(2)}, MaxDD ${row.exOutage.maxDdR.toFixed(2)}R (3-trade timing shift vs. exact $0.32/oz counterfactual on the 430-trade RAW_ECN stream).`;
    }
  }

  const lines: string[] = [];
  lines.push("# Phase 5 Launch Polish — Daily Cadence Cap & Macro News Blackout Audit (2026)");
  lines.push("");
  lines.push(`- **Generated At:** ${new Date().toISOString()}`);
  lines.push(`- **Engine:** \`V4_5_COMPOUNDER\` (frozen — defaults NOT modified)`);
  lines.push(`- **Data Mode:** \`${modeLabel}\``);
  lines.push(
    `- **Macro Calendar Covered:** \`${MACRO_CALENDAR_COUNT_2026}\` official 2026 US events (BLS NFP, BLS CPI, FOMC; \`-20m/+20m\` standard, \`-20m/+60m\` FOMC) + \`${MACRO_CALENDAR_COUNT_2027}\` Jan 2027 live events (NFP Jan 8, CPI Jan 13, MLK Jr. Day early halt Jan 18, FOMC Jan 27, GDP/PCE Jan 28).`
  );
  lines.push(`- **Trading Days Evaluated (Weekdays Jan 1 – Dec 26, 2026):** \`${tradingDayKeys.length}\``);
  if (!hasSqlite) {
    lines.push(
      `- **Transparency Note:** \`data/v42-2026-cache.sqlite\` is not present in this workspace, so this audit ran as an exact counterfactual filter over the frozen 430-trade Phase 3 \`V4_5_COMPOUNDER\` \`RAW_ECN\` checkpoint (zero downstream slot-backfill). ${phase3StressNote}`
    );
  }
  lines.push("");
  lines.push("## 1. 12-Month Results (Ex-Outage >60m, Weighted R = 0.75x High-ATR × MTD_LADDER_SOFT)");
  lines.push("");
  lines.push(...buildMarkdownTable(rawRows, "1A. RAW_ECN ($0.25/oz Round-Trip)"));
  lines.push(...buildMarkdownTable(stressRows, "1B. FINAGE_STRESS ($0.57/oz Round-Trip)"));

  lines.push("## 2. Blocked Trades Attribution");
  lines.push("");
  lines.push("### 2A. RAW_ECN ($0.25/oz)");
  lines.push("");
  lines.push("| Variant | Blocked | W / L / BE | Blocked WR% | Blocked Raw NetR | Blocked ATR-Weighted R | Breakdown |");
  lines.push("| :--- | ---: | :---: | ---: | ---: | ---: | :--- |");
  for (const r of rawRows) {
    const ba = r.blockedAttribution;
    const reasonText =
      Object.entries(ba.byReason)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k}: ${v}`)
        .join(", ") || "—";
    lines.push(
      `| \`${r.id}\` | ${ba.count} | ${ba.wins}/${ba.losses}/${ba.breakevens} | ${ba.winRatePct.toFixed(1)}% | ${fmtSigned(ba.rawNetR)}R | ${fmtSigned(ba.weightedNetR)}R | ${reasonText} |`
    );
  }
  lines.push("");
  lines.push("### 2B. FINAGE_STRESS ($0.57/oz)");
  lines.push("");
  lines.push("| Variant | Blocked | W / L / BE | Blocked WR% | Blocked Raw NetR | Blocked ATR-Weighted R | Breakdown |");
  lines.push("| :--- | ---: | :---: | ---: | ---: | ---: | :--- |");
  for (const r of stressRows) {
    const ba = r.blockedAttribution;
    const reasonText =
      Object.entries(ba.byReason)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k}: ${v}`)
        .join(", ") || "—";
    lines.push(
      `| \`${r.id}\` | ${ba.count} | ${ba.wins}/${ba.losses}/${ba.breakevens} | ${ba.winRatePct.toFixed(1)}% | ${fmtSigned(ba.rawNetR)}R | ${fmtSigned(ba.weightedNetR)}R | ${reasonText} |`
    );
  }
  lines.push("");

  lines.push("## 3. Monthly Weighted Net R (RAW_ECN $0.25/oz)");
  lines.push("");
  lines.push(`| Variant | ${ALL_12_MONTHS.map((m) => m.short).join(" | ")} |`);
  lines.push(`| :--- | ${ALL_12_MONTHS.map(() => "---:").join(" | ")} |`);
  for (const r of rawRows) {
    lines.push(
      `| \`${r.id}\` | ${ALL_12_MONTHS.map((m) => fmtSigned(r.monthNetR[m.id] ?? 0)).join(" | ")} |`
    );
  }
  lines.push("");

  const payload = {
    generatedAt: new Date().toISOString(),
    dataMode: modeLabel,
    tradingDays: tradingDayKeys.length,
    macroCalendarCount2026: MACRO_CALENDAR_COUNT_2026,
    macroCalendarCount2027: MACRO_CALENDAR_COUNT_2027,
    rawEcn: rawRows,
    finageStress: stressRows,
  };

  fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  fs.mkdirSync(path.dirname(OUT_MD), { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify(payload, null, 2), "utf-8");
  fs.writeFileSync(OUT_MD, lines.join("\n") + "\n", "utf-8");

  console.log(`\n${lines.join("\n")}`);
  console.log(`\nSaved JSON: ${OUT_JSON}`);
  console.log(`Saved Report: ${OUT_MD}`);
}

main();
