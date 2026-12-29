/**
 * V4.3_PRECISION Univariate Feature Export & Edge Report CLI.
 *
 * Replays frozen C3b_GATES_DR88 across all cached 2026 real Finage XAUUSD 1m bars
 * in `data/v42-2026-cache.sqlite`, exports every executed trade + causal entry features
 * to `data/audit/xauusd-candidates-2026.csv`, and prints a Univariate Edge Report.
 *
 * Usage:
 *   npm run export:features
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { StrategyEngine } from "../core/engine";
import { getLatestAtr } from "../core/indicators";
import { isXauMarketClosedUtc } from "../core/regime-gate";
import { resolveEffectiveMinNetRR } from "../core/scalp-v2";
import {
  checkForcedFlatExit,
  countMissingEligibleBetween,
  evaluateActiveBarPhysics,
  resolveV4ExitConfig,
  type MutableActivePosState,
} from "../core/sim-helpers";
import { estimateRoundTripCost } from "../core/sweep-trigger";
import {
  MODE_PROFILES,
  resolveCostModelForPreset,
  type Candle,
  type Instrument,
  type StrategyExperimentConfig,
  type TradeDossier,
} from "../core/types";
import { WARMUP_DAYS_BY_MODE } from "../core/validation-splits";

const INSTRUMENT: Instrument = "XAUUSD";
const MODE = "SCALP" as const;
const WARMUP_DAYS = WARMUP_DAYS_BY_MODE.SCALP;
const OUTAGE_GAP_MINS = 60;

const TARGET_MONTHS = [
  { id: "2026-01", startIso: "2026-01-01", endIso: "2026-01-31" },
  { id: "2026-02", startIso: "2026-02-01", endIso: "2026-02-28" },
  { id: "2026-03", startIso: "2026-03-01", endIso: "2026-03-31" },
  { id: "2026-09", startIso: "2026-09-01", endIso: "2026-09-30" },
  { id: "2026-10", startIso: "2026-10-01", endIso: "2026-10-31" },
  { id: "2026-11", startIso: "2026-11-01", endIso: "2026-11-30" },
  { id: "2026-12", startIso: "2026-12-01", endIso: "2026-12-26" },
] as const;

export const C3B_FROZEN_OVERRIDES: StrategyExperimentConfig = {
  scalpModel: "V4_MULTI_PLAYBOOK_5M",
  costPreset: "FINAGE_STRESS",
  enablePsychologyGuards: true,
  dailyRolloverFlatUtcHour: 20,
  dailyRolloverFlatUtcMinute: 30,
  fridayWeekendFlatUtcHour: 19,
  fridayWeekendFlatUtcMinute: 30,
  maxMissing1mInLast60m: 15,
  maxStopPctOfPrice: 0.007,
  trendLongMaxDrPos: 0.88,
  trendMinBodyRatio: 0.35,
  blockWrongSideRangeFade: true,
  htfTideMode: "OFF",
  burstFilterEnabled: false,
  autoApprovePolicy: "AUTO_A_PLUS_A",
};

interface FeatureRow {
  monthId: string;
  dossierId: string;
  signalTimeIso: string;
  fillTimeIso: string;
  exitTimeIso: string;
  playbookId: string;
  magnetKind: string;
  direction: string;
  session: string;
  setupGrade: string;
  convictionScore: number;
  netR: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  exitReason: string;
  mfeR: number;
  maeR: number;
  holdMinutes: number;
  maxEligibleGapMins: number;
  crossedOutage: boolean;
  sweepDepthAtr: number;
  rejectionWickRatio: number;
  stopPctOfPrice: number;
  opposingWallDistR: number | null;
  opposingWallDistNetR: number | null;
  missing1mLast60m: number;
  triggerBarRangeAtr: number;
  adrUsedPct: number;
  ema20DistAtr: number;
  dealingRangePos: number;
  bodyRatio: number;
  atrRatio: number;
  plannedNetRR: number;
  entryType: string;
}

function loadCachedRange(db: Database.Database, fromMs: number, toMs: number): Candle[] {
  return db
    .prepare(
      `SELECT time, open, high, low, close, volume
       FROM candles_cache
       WHERE instrument = ? AND time >= ? AND time <= ?
       ORDER BY time ASC`
    )
    .all(INSTRUMENT, fromMs, toMs) as Candle[];
}

function maxEligibleGapDuringHold(fillMs: number, exitMs: number, bars: readonly Candle[], startIdx: number): number {
  let maxGap = 0;
  let prev = fillMs;
  for (let i = startIdx; i < bars.length; i++) {
    const t = bars[i].time;
    if (t <= fillMs) {
      prev = t;
      continue;
    }
    if (t > exitMs) break;
    if (isXauMarketClosedUtc(t, bars[i])) continue;
    const g = countMissingEligibleBetween(INSTRUMENT, prev, t);
    if (g > maxGap) maxGap = g;
    prev = t;
  }
  return maxGap;
}

interface ActivePos extends MutableActivePosState {
  triggerAtr: number;
  bodyRatio: number;
  fillIdx: number;
}

function runMonth(
  monthId: string,
  allBars: readonly Candle[],
  analysisStartMs: number,
  analysisEndMs: number
): FeatureRow[] {
  const costs = resolveCostModelForPreset(INSTRUMENT, "FINAGE_STRESS");
  const profile = MODE_PROFILES[MODE];
  const effectiveMinNetRR = resolveEffectiveMinNetRR(MODE, C3B_FROZEN_OVERRIDES);
  const resolvedExit = resolveV4ExitConfig(C3B_FROZEN_OVERRIDES);
  const bodyRatioById = new Map<string, number>();

  const engine = new StrategyEngine({
    instrument: INSTRUMENT,
    mode: MODE,
    costModel: costs,
    regimeConfig: { newsEvents: [] },
    strategyOverrides: C3B_FROZEN_OVERRIDES,
    onCandidateResolved: (rec) => {
      if (rec.dossierId && rec.metrics?.bodyRatio !== undefined) {
        bodyRatioById.set(rec.dossierId, rec.metrics.bodyRatio);
      }
    },
  });

  let pendingOrder: {
    dossier: TradeDossier;
    expiresAt: number;
    maxAdverseGap: number;
    triggerAtr: number;
    bodyRatio: number;
  } | null = null;
  let activePos: ActivePos | null = null;
  const rows: FeatureRow[] = [];

  for (let i = 0; i < allBars.length; i++) {
    const bar = allBars[i];
    if (bar.time > analysisEndMs) break;
    if (isXauMarketClosedUtc(bar.time, bar)) continue;

    if (bar.time < analysisStartMs) {
      engine.onClosed1mCandle(bar);
      continue;
    }

    let justFilledLimit = false;
    if (pendingOrder && !activePos) {
      const forcedFlat = checkForcedFlatExit(INSTRUMENT, bar.time, C3B_FROZEN_OVERRIDES);
      if (bar.time > pendingOrder.expiresAt || forcedFlat !== null) {
        pendingOrder = null;
      } else {
        const d = pendingOrder.dossier;
        const isLimit = (d.entryType ?? "MARKET") === "LIMIT";
        if (isLimit) {
          const touched =
            d.direction === "LONG" ? bar.low <= d.intendedEntry : bar.high >= d.intendedEntry;
          const gapSl =
            d.direction === "LONG" ? bar.open <= d.stopLoss : bar.open >= d.stopLoss;
          const missedTp =
            d.direction === "LONG"
              ? bar.open >= d.takeProfit || (!touched && bar.high >= d.takeProfit)
              : bar.open <= d.takeProfit || (!touched && bar.low <= d.takeProfit);
          if (gapSl || missedTp) {
            pendingOrder = null;
          } else if (touched) {
            const fc = estimateRoundTripCost(INSTRUMENT, d.intendedEntry, costs, undefined, "LIMIT");
            const fillPrice =
              d.direction === "LONG"
                ? d.intendedEntry + fc.entryEmbeddedCost
                : d.intendedEntry - fc.entryEmbeddedCost;
            const rawRisk = d.direction === "LONG" ? fillPrice - d.stopLoss : d.stopLoss - fillPrice;
            const rawRew = d.direction === "LONG" ? d.takeProfit - fillPrice : fillPrice - d.takeProfit;
            const plannedRisk = rawRisk + fc.remainingExitCost;
            const rr = plannedRisk > 0 ? (rawRew - fc.remainingExitCost) / plannedRisk : 0;
            if (plannedRisk <= 0 || rr < effectiveMinNetRR) {
              pendingOrder = null;
            } else {
              justFilledLimit = true;
              activePos = {
                dossier: d,
                fillTime: bar.time,
                fillIdx: i,
                entryPrice: fillPrice,
                stopLoss: d.stopLoss,
                takeProfit: d.takeProfit,
                remainingCostPerUnit: fc.remainingExitCost,
                plannedRiskPerUnit: plannedRisk,
                mfeR: 0,
                maeR: 0,
                barsHeld: 0,
                lastSeenBarTime: bar.time,
                tp1Price: d.tp1Price,
                tp1Fraction: d.tp1Fraction,
                runnerBeOffsetR: d.runnerBeOffsetR,
                beProtectStopOffsetR: resolvedExit.beProtectStopOffsetR,
                triggerAtr: pendingOrder.triggerAtr,
                bodyRatio: pendingOrder.bodyRatio,
              };
              engine.notifyTradeOpened(bar.time);
              pendingOrder = null;
            }
          }
        } else {
          const fc = estimateRoundTripCost(INSTRUMENT, bar.open, costs, undefined, "MARKET");
          const fillPrice =
            d.direction === "LONG" ? bar.open + fc.entryEmbeddedCost : bar.open - fc.entryEmbeddedCost;
          const advGap =
            d.direction === "LONG" ? bar.open - d.intendedEntry : d.intendedEntry - bar.open;
          const gapSl = d.direction === "LONG" ? fillPrice <= d.stopLoss : fillPrice >= d.stopLoss;
          const gapTp = d.direction === "LONG" ? fillPrice >= d.takeProfit : fillPrice <= d.takeProfit;
          const rawRisk = d.direction === "LONG" ? fillPrice - d.stopLoss : d.stopLoss - fillPrice;
          const rawRew = d.direction === "LONG" ? d.takeProfit - fillPrice : fillPrice - d.takeProfit;
          const plannedRisk = rawRisk + fc.remainingExitCost;
          const rr = plannedRisk > 0 ? (rawRew - fc.remainingExitCost) / plannedRisk : 0;
          if (
            gapSl ||
            gapTp ||
            advGap > pendingOrder.maxAdverseGap ||
            plannedRisk <= 0 ||
            rr < effectiveMinNetRR
          ) {
            pendingOrder = null;
          } else {
            activePos = {
              dossier: d,
              fillTime: bar.time,
              fillIdx: i,
              entryPrice: fillPrice,
              stopLoss: d.stopLoss,
              takeProfit: d.takeProfit,
              remainingCostPerUnit: fc.remainingExitCost,
              plannedRiskPerUnit: plannedRisk,
              mfeR: 0,
              maeR: 0,
              barsHeld: 0,
              lastSeenBarTime: bar.time,
              tp1Price: d.tp1Price,
              tp1Fraction: d.tp1Fraction,
              runnerBeOffsetR: d.runnerBeOffsetR,
              beProtectStopOffsetR: resolvedExit.beProtectStopOffsetR,
              triggerAtr: pendingOrder.triggerAtr,
              bodyRatio: pendingOrder.bodyRatio,
            };
            engine.notifyTradeOpened(bar.time);
            pendingOrder = null;
          }
        }
      }
    }

    if (activePos) {
      const stepRes = evaluateActiveBarPhysics({
        instrument: INSTRUMENT,
        pos: activePos,
        bar,
        justFilledLimitOnThisBar: justFilledLimit,
        tickSize: costs.tickSize,
        breakevenAtR: resolvedExit.breakevenAtR,
        strategyOverrides: C3B_FROZEN_OVERRIDES,
      });
      if (stepRes.closed && stepRes.netR !== undefined) {
        const d = activePos.dossier;
        const maxGap = maxEligibleGapDuringHold(activePos.fillTime, bar.time, allBars, activePos.fillIdx);
        rows.push({
          monthId,
          dossierId: d.id,
          signalTimeIso: new Date(d.triggerCandleTime).toISOString(),
          fillTimeIso: new Date(activePos.fillTime).toISOString(),
          exitTimeIso: new Date(bar.time).toISOString(),
          playbookId: d.playbookId ?? d.setupArchetype ?? "UNKNOWN",
          magnetKind: d.magnetSwept,
          direction: d.direction,
          session: d.session,
          setupGrade: d.setupGrade ?? "UNGRADED",
          convictionScore: d.convictionScore ?? 0,
          netR: Number(stepRes.netR.toFixed(3)),
          outcome: stepRes.outcome ?? "LOSS",
          exitReason: stepRes.exitReason ?? "UNKNOWN",
          mfeR: Number(activePos.mfeR.toFixed(3)),
          maeR: Number(activePos.maeR.toFixed(3)),
          holdMinutes: Math.max(1, Math.round((bar.time - activePos.fillTime) / 60_000)),
          maxEligibleGapMins: maxGap,
          crossedOutage: maxGap > OUTAGE_GAP_MINS,
          sweepDepthAtr: d.sweepDepthAtr ?? 0,
          rejectionWickRatio: d.rejectionWickRatio ?? 0,
          stopPctOfPrice: d.stopPctOfPrice ?? 0,
          opposingWallDistR: d.opposingWallDistR ?? null,
          opposingWallDistNetR: d.opposingWallDistNetR ?? null,
          missing1mLast60m: d.missing1mLast60m ?? 0,
          triggerBarRangeAtr: d.triggerBarRangeAtr ?? d.psychologyContext?.triggerBarRangeAtr ?? 0,
          adrUsedPct: d.psychologyContext?.adrUsedPct ?? 0,
          ema20DistAtr: d.psychologyContext?.ema20DistAtr ?? 0,
          dealingRangePos: d.psychologyContext?.dealingRangePos ?? 0.5,
          bodyRatio: d.bodyRatio ?? activePos.bodyRatio,
          atrRatio: d.atrRatio,
          plannedNetRR: d.netRR,
          entryType: d.entryType ?? "MARKET",
        });
        engine.notifyTradeClosed(bar.time, stepRes.outcome ?? "LOSS", stepRes.netR, {
          magnetPrice: d.magnetPrice,
          magnetKind: d.magnetSwept,
          direction: d.direction,
          atr: activePos.triggerAtr,
        });
        activePos = null;
      }
    }

    const dossier = engine.onClosed1mCandle(bar);
    if (dossier && dossier.triggerCandleTime >= analysisStartMs && dossier.triggerCandleTime <= analysisEndMs) {
      if (!activePos && !pendingOrder) {
        const trigAtr = getLatestAtr(engine.getCandles(dossier.triggerTimeframe), 14) ?? 1;
        const isLimit = (dossier.entryType ?? "MARKET") === "LIMIT";
        const expiryMin = isLimit
          ? dossier.limitExpiryMinutes ?? profile.entryExpiryMinutes
          : profile.entryExpiryMinutes;
        pendingOrder = {
          dossier,
          expiresAt: bar.time + expiryMin * 60_000,
          maxAdverseGap: 0.35 * trigAtr,
          triggerAtr: trigAtr,
          bodyRatio: bodyRatioById.get(dossier.id) ?? 0.5,
        };
      }
    }
  }

  return rows;
}

function csvCell(v: string | number | boolean | null): string {
  if (v === null) return "";
  const s = String(v);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function summarize(rows: readonly FeatureRow[]): { n: number; w: number; l: number; wr: number; netR: number; expR: number; pf: number } {
  let w = 0;
  let l = 0;
  let gw = 0;
  let gl = 0;
  for (const r of rows) {
    if (r.outcome === "WIN") w += 1;
    else if (r.outcome === "LOSS") l += 1;
    if (r.netR >= 0) gw += r.netR;
    else gl += Math.abs(r.netR);
  }
  const n = rows.length;
  const netR = gw - gl;
  return {
    n,
    w,
    l,
    wr: n > 0 ? (w / n) * 100 : 0,
    netR,
    expR: n > 0 ? netR / n : 0,
    pf: gl > 0 ? gw / gl : gw > 0 ? 99 : 0,
  };
}

const H1_MONTHS = new Set(["2026-01", "2026-02", "2026-03", "2026-09"]);
const H2_MONTHS = new Set(["2026-10", "2026-11", "2026-12"]);

function printUnivariateTable(title: string, rows: readonly FeatureRow[], bucketFn: (r: FeatureRow) => string, order?: readonly string[]) {
  const map = new Map<string, FeatureRow[]>();
  for (const r of rows) {
    const k = bucketFn(r);
    const list = map.get(k) ?? [];
    list.push(r);
    map.set(k, list);
  }
  const keys = order
    ? [...order.filter((k) => map.has(k)), ...Array.from(map.keys()).filter((k) => !order.includes(k)).sort()]
    : Array.from(map.keys()).sort();

  console.log(`\n### ${title}`);
  console.log(`| Bucket | N | W/L | WR% | Exp R | Net R | PF | H1 Exp R | H2 Exp R | SignFlip? |`);
  console.log(`| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |`);
  for (const k of keys) {
    const list = map.get(k)!;
    const s = summarize(list);
    const h1 = summarize(list.filter((r) => H1_MONTHS.has(r.monthId)));
    const h2 = summarize(list.filter((r) => H2_MONTHS.has(r.monthId)));
    const flip = h1.n >= 3 && h2.n >= 3 && Math.sign(h1.expR) !== 0 && Math.sign(h2.expR) !== 0 && Math.sign(h1.expR) !== Math.sign(h2.expR);
    console.log(
      `| ${k} | ${s.n} | ${s.w}/${s.l} | ${s.wr.toFixed(1)}% | ${s.expR >= 0 ? "+" : ""}${s.expR.toFixed(3)}R | ${s.netR >= 0 ? "+" : ""}${s.netR.toFixed(2)}R | ${s.pf.toFixed(2)} | ${h1.n > 0 ? `${h1.expR >= 0 ? "+" : ""}${h1.expR.toFixed(3)}R (n=${h1.n})` : "-"} | ${h2.n > 0 ? `${h2.expR >= 0 ? "+" : ""}${h2.expR.toFixed(3)}R (n=${h2.n})` : "-"} | ${flip ? "YES" : "NO"} |`
    );
  }
}

function main() {
  const dbPath = path.join(process.cwd(), "data", "v42-2026-cache.sqlite");
  if (!fs.existsSync(dbPath)) {
    throw new Error(`Cache database not found at ${dbPath}`);
  }
  const db = new Database(dbPath, { readonly: true });
  const allRows: FeatureRow[] = [];

  for (const m of TARGET_MONTHS) {
    const startMs = Date.parse(`${m.startIso}T00:00:00Z`);
    const endMs = Date.parse(`${m.endIso}T00:00:00Z`) + 86_400_000 - 1;
    const warmStartMs = startMs - WARMUP_DAYS * 86_400_000;
    const bars = loadCachedRange(db, warmStartMs, endMs);
    if (bars.length < 500) continue;
    allRows.push(...runMonth(m.id, bars, startMs, endMs));
  }
  db.close();

  const outDir = path.join(process.cwd(), "data", "audit");
  fs.mkdirSync(outDir, { recursive: true });
  const outCsv = path.join(outDir, "xauusd-candidates-2026.csv");
  const header = [
    "monthId","dossierId","signalTimeIso","fillTimeIso","exitTimeIso","playbookId","magnetKind",
    "direction","session","setupGrade","convictionScore","netR","outcome","exitReason","mfeR",
    "maeR","holdMinutes","maxEligibleGapMins","crossedOutage","sweepDepthAtr","rejectionWickRatio",
    "stopPctOfPrice","opposingWallDistR","opposingWallDistNetR","missing1mLast60m","triggerBarRangeAtr","adrUsedPct","ema20DistAtr",
    "dealingRangePos","bodyRatio","atrRatio","plannedNetRR","entryType",
  ];
  const lines = [header.join(",")];
  for (const r of allRows) {
    lines.push(
      header
        .map((k) => csvCell((r as unknown as Record<string, string | number | boolean | null>)[k]))
        .join(",")
    );
  }
  fs.writeFileSync(outCsv, lines.join("\n") + "\n", "utf8");

  const exOutage = allRows.filter((r) => !r.crossedOutage);
  const rawS = summarize(allRows);
  const exS = summarize(exOutage);
  console.log(`Exported ${allRows.length} C3b trades to ${outCsv}`);
  console.log(`Raw:      N=${rawS.n}, W/L=${rawS.w}/${rawS.l}, WR=${rawS.wr.toFixed(1)}%, Net=${rawS.netR >= 0 ? "+" : ""}${rawS.netR.toFixed(2)}R, PF=${rawS.pf.toFixed(2)}`);
  console.log(`Ex-Outage: N=${exS.n}, W/L=${exS.w}/${exS.l}, WR=${exS.wr.toFixed(1)}%, Net=${exS.netR >= 0 ? "+" : ""}${exS.netR.toFixed(2)}R, PF=${exS.pf.toFixed(2)} (excluded ${allRows.length - exOutage.length} outage trade(s))`);

  printUnivariateTable("By Playbook (Ex-Outage)", exOutage, (r) => r.playbookId);
  printUnivariateTable("By Magnet Kind (Ex-Outage)", exOutage, (r) => r.magnetKind);
  printUnivariateTable("By Session (Ex-Outage)", exOutage, (r) => r.session, [
    "LONDON_OPEN","LONDON_MID","NY_OPEN_OVERLAP","NY_LATE","ASIAN",
  ]);
  printUnivariateTable("By Setup Grade (Ex-Outage)", exOutage, (r) => r.setupGrade, ["A+","A","B","C"]);
  printUnivariateTable(
    "By Sweep Depth ATR (Ex-Outage)",
    exOutage,
    (r) =>
      r.sweepDepthAtr === 0
        ? "0.00 (no sweep)"
        : r.sweepDepthAtr < 0.15
          ? "0.01-0.14"
          : r.sweepDepthAtr < 0.25
            ? "0.15-0.24"
            : r.sweepDepthAtr < 0.5
              ? "0.25-0.49"
              : "0.50+",
    ["0.00 (no sweep)","0.01-0.14","0.15-0.24","0.25-0.49","0.50+"]
  );
  printUnivariateTable(
    "By Rejection Wick Ratio (Ex-Outage)",
    exOutage,
    (r) =>
      r.rejectionWickRatio < 0.2
        ? "<0.20"
        : r.rejectionWickRatio < 0.35
          ? "0.20-0.34"
          : r.rejectionWickRatio < 0.5
            ? "0.35-0.49"
            : "0.50+",
    ["<0.20","0.20-0.34","0.35-0.49","0.50+"]
  );
  printUnivariateTable(
    "By Trigger Bar Range ATR (Ex-Outage)",
    exOutage,
    (r) =>
      r.triggerBarRangeAtr <= 1.0
        ? "<=1.00"
        : r.triggerBarRangeAtr <= 1.2
          ? "1.01-1.20"
          : r.triggerBarRangeAtr <= 1.5
            ? "1.21-1.50"
            : r.triggerBarRangeAtr <= 2.0
              ? "1.51-2.00"
              : ">2.00",
    ["<=1.00","1.01-1.20","1.21-1.50","1.51-2.00",">2.00"]
  );
  printUnivariateTable(
    "By Stop % of Price (Ex-Outage)",
    exOutage,
    (r) => {
      const pct = r.stopPctOfPrice * 100;
      if (pct < 0.15) return "<0.15%";
      if (pct < 0.25) return "0.15-0.24%";
      if (pct < 0.4) return "0.25-0.39%";
      return "0.40%+";
    },
    ["<0.15%","0.15-0.24%","0.25-0.39%","0.40%+"]
  );
  printUnivariateTable(
    "By Opposing Wall Dist R (Ex-Outage)",
    exOutage,
    (r) =>
      r.opposingWallDistR === null
        ? "NONE"
        : r.opposingWallDistR < 1.0
          ? "<1.0R"
          : r.opposingWallDistR < 1.5
            ? "1.0-1.49R"
            : r.opposingWallDistR < 2.5
              ? "1.5-2.49R"
              : "2.5R+",
    ["<1.0R","1.0-1.49R","1.5-2.49R","2.5R+","NONE"]
  );
  printUnivariateTable(
    "By ADR Used % (Ex-Outage)",
    exOutage,
    (r) =>
      r.adrUsedPct < 0.35
        ? "<35%"
        : r.adrUsedPct < 0.6
          ? "35-59%"
          : r.adrUsedPct < 0.75
            ? "60-74%"
            : "75-85%",
    ["<35%","35-59%","60-74%","75-85%"]
  );
  printUnivariateTable(
    "By Body Ratio (Ex-Outage)",
    exOutage,
    (r) =>
      r.bodyRatio < 0.45
        ? "0.35-0.44"
        : r.bodyRatio < 0.6
          ? "0.45-0.59"
          : r.bodyRatio < 0.75
            ? "0.60-0.74"
            : "0.75+",
    ["0.35-0.44","0.45-0.59","0.60-0.74","0.75+"]
  );
  printUnivariateTable(
    "By Opposing Wall Dist Net R (Ex-Outage — Exact front-run)",
    exOutage,
    (r) =>
      r.opposingWallDistNetR === null
        ? "NONE"
        : r.opposingWallDistNetR < 0.4
          ? "<0.40R"
          : r.opposingWallDistNetR < 0.75
            ? "0.40-0.74R"
            : r.opposingWallDistNetR < 1.0
              ? "0.75-0.99R"
              : r.opposingWallDistNetR < 1.5
                ? "1.00-1.49R"
                : r.opposingWallDistNetR < 2.5
                  ? "1.50-2.49R"
                  : "2.50R+",
    ["<0.40R","0.40-0.74R","0.75-0.99R","1.00-1.49R","1.50-2.49R","2.50R+","NONE"]
  );
  printUnivariateTable(
    "By EMA20 Dist ATR (Ex-Outage)",
    exOutage,
    (r) => {
      const a = Math.abs(r.ema20DistAtr);
      if (a <= 0.5) return "<=0.50";
      if (a <= 1.0) return "0.51-1.00";
      if (a <= 1.35) return "1.01-1.35";
      if (a <= 1.45) return "1.36-1.45";
      return ">1.45";
    },
    ["<=0.50","0.51-1.00","1.01-1.35","1.36-1.45",">1.45"]
  );
  printUnivariateTable(
    "By ATR Ratio (Ex-Outage)",
    exOutage,
    (r) =>
      r.atrRatio < 0.9
        ? "<0.90x"
        : r.atrRatio <= 1.3
          ? "0.90-1.30x"
          : r.atrRatio <= 1.65
            ? "1.31-1.65x"
            : ">1.65x",
    ["<0.90x","0.90-1.30x","1.31-1.65x",">1.65x"]
  );
}

main();
