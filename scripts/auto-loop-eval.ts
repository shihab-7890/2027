/**
 * Fast, deterministic headless CLI evaluator for Finage Desk auto-quant research loop.
 *
 * Usage:
 *   npx tsx scripts/auto-loop-eval.ts --profile B0 [--json] [--save-cache]
 *   npx tsx scripts/auto-loop-eval.ts --profile E02 [--json]
 *
 * Safety locks:
 * - Strictly refuses any candle timestamp >= 2026-12-30T00:00:00Z.
 * - Verifies raw 1m CSV SHA256, 332,703 bars, and 170 eligible UTC days.
 * - Evaluates ZERO_COST, RAW_ECN ($0.25/oz), and STRESS_COST ($0.57/oz) on every profile.
 * - Runs automated causality truncation test on 10 signal timestamps for research sleeves.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { analyzeMergedCandlesStartToEnd } from "../data/audit/phase10c-11/research-core/range-analyzer";
import { resolveScalpProfile } from "../data/audit/phase10c-11/research-core/production-profiles";
import { isXauMarketClosedUtc } from "../data/audit/phase10c-11/research-core/regime-gate";
import { TF_MS } from "../data/audit/phase10c-11/research-core/types";
import type { Candle } from "../src/core/types";
import {
  DEV_OOS_EX_DEC_MONTHS,
  DEV_OOS_MONTHS,
  DEV_TRAIN_MONTHS,
  RESEARCH_COST_MODELS,
  RESEARCH_MONTHS,
  RESEARCH_SEGMENTS,
  SEALED_CUTOFF_MS,
  computeMetrics,
  roundNum,
  simulatePortfolioSignals,
  verifyCausalityTruncation,
  type CostMode,
  type MetricsSummary,
  type PortfolioSimConfig,
  type ResearchSignal,
  type ResearchTrade,
} from "../src/core/research-strategies";

const RAW_CSV_PATH = path.resolve("data/audit/phase10c-11/source-data/02_RAW_1M_CANDLES.csv");
const EXPECTED_SHA256 = "321c6cf67f9069d617472ff498224846a827031f6925f0b706a3d4f8676ffe80";
const CACHE_DIR = path.resolve("data/audit/auto-loop/cache");
const OUT_DIR = path.resolve("data/audit/auto-loop");

function dayStr(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function monthStr(ms: number): string {
  return dayStr(ms).slice(0, 7);
}

export function loadRawCandles(): { bars: Candle[]; sha256: string } {
  const data = fs.readFileSync(RAW_CSV_PATH);
  const sha256 = crypto.createHash("sha256").update(data).digest("hex");
  if (sha256 !== EXPECTED_SHA256) {
    throw new Error(`RAW_SHA256_MISMATCH: got ${sha256}, expected ${EXPECTED_SHA256}`);
  }
  const map = new Map<number, Candle>();
  const lines = data.toString("utf8").split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const c = line.split(",");
    const t = Number(c[0]);
    if (!Number.isFinite(t)) continue;
    if (t >= SEALED_CUTOFF_MS) {
      throw new Error(`SEALED_DATA_VIOLATION: encountered candle timestamp ${t} >= cutoff`);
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
  if (bars.length !== 332703) {
    throw new Error(`RAW_BAR_COUNT_MISMATCH: got ${bars.length}, expected 332703`);
  }
  return { bars, sha256 };
}

export function computeEligibleDays(bars: readonly Candle[], startMs: number, endMs: number): string[] {
  const ds = new Set<string>();
  for (const b of bars) {
    if (b.time < startMs || b.time > endMs || isXauMarketClosedUtc(b.time, b)) continue;
    const dt = new Date(b.time);
    const wd = dt.getUTCDay();
    const minutes = dt.getUTCHours() * 60 + dt.getUTCMinutes();
    if (wd > 0 && wd < 6 && minutes >= 390 && minutes < 1050) {
      ds.add(dayStr(b.time));
    }
  }
  return [...ds].sort();
}

export interface EvalSegment {
  id: string;
  startMs: number;
  endMs: number;
  bars: Candle[];
  eligibleDays: string[];
}

export function buildSegments(allBars: readonly Candle[]): {
  segments: EvalSegment[];
  allDays: string[];
} {
  const segments: EvalSegment[] = RESEARCH_SEGMENTS.map((seg) => {
    const bars = allBars.filter((b) => b.time >= seg.warmupStartMs && b.time <= seg.endMs);
    const eligibleDays = computeEligibleDays(bars, seg.startMs, seg.endMs);
    return { id: seg.id, startMs: seg.startMs, endMs: seg.endMs, bars, eligibleDays };
  });
  const allDays = segments.flatMap((s) => s.eligibleDays).sort();
  if (allDays.length !== 170) {
    throw new Error(`ELIGIBLE_DAYS_MISMATCH: got ${allDays.length}, expected 170`);
  }
  return { segments, allDays };
}

interface CanonicalCacheBundle {
  sha256: string;
  profile: string;
  costMode: CostMode;
  detected: number;
  generated: number;
  pending: number;
  overlap: number;
  signals: ResearchSignal[];
  trades: ResearchTrade[];
}

function runCanonicalEngine(params: {
  profile: "B0" | "E02";
  segments: EvalSegment[];
  sha256: string;
  costMode: CostMode;
  saveCache?: boolean;
}): {
  trades: ResearchTrade[];
  signals: ResearchSignal[];
  detected: number;
  generated: number;
  pending: number;
  overlap: number;
} {
  const cacheFile = path.join(CACHE_DIR, `canonical_${params.profile}_${params.costMode}.json`);
  if (!params.saveCache && fs.existsSync(cacheFile)) {
    const saved = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as CanonicalCacheBundle;
    if (saved.sha256 === params.sha256) {
      return saved;
    }
  }

  const base = resolveScalpProfile("XAUUSD", "V4_5_COMPOUNDER").overrides;
  const overrides = { ...base };
  delete overrides.costPreset;
  delete overrides.signalGateReferenceCostPreset;
  const costModel = RESEARCH_COST_MODELS[params.costMode];
  const monthSet = new Set<string>(RESEARCH_MONTHS);

  const trades: ResearchTrade[] = [];
  const signals: ResearchSignal[] = [];
  let detected = 0;
  let generated = 0;
  let pending = 0;
  let overlap = 0;

  for (const seg of params.segments) {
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
        params.profile === "B0"
          ? undefined
          : (d, _t, admitted) => {
              if (admitted) return true;
              if (d.deskRecommendation === "AUTO_VETO" || d.setupGrade === "C") return false;
              return d.playbookId === "RANGE_SWEEP_REVERSION" && d.direction === "LONG";
            },
    });

    const cs = res.candidates.filter(
      (c) => c.resolvedAt >= seg.startMs && c.resolvedAt <= seg.endMs && monthSet.has(monthStr(c.resolvedAt))
    );
    const sigs = res.signals.filter((d) => {
      const t = d.triggerCandleTime + TF_MS[d.triggerTimeframe];
      return t >= seg.startMs && t <= seg.endMs && monthSet.has(monthStr(t));
    });
    const phys = new Map(res.signalPhysics.map((p) => [p.dossierId, p]));

    detected += cs.length;
    generated += sigs.length;

    // Fast lookup for bar open/high/low/close to compute hitHalfRBeforeSl identically
    const barIdxByTime = new Map<number, number>();
    for (let i = 0; i < seg.bars.length; i++) barIdxByTime.set(seg.bars[i].time, i);

    for (const d of sigs) {
      const decisionMs = d.triggerCandleTime + TF_MS[d.triggerTimeframe];
      const p = phys.get(d.id);
      const isAdmitted =
        params.profile === "B0"
          ? d.deskStatus === "APPROVED" || d.deskStatus === "OVERLAP_INFO"
          : d.deskStatus === "APPROVED" || d.deskStatus === "OVERLAP_INFO";
      if (isAdmitted) {
        signals.push({
          id: d.id,
          sleeveId: d.playbookId ?? "UNKNOWN",
          segmentId: seg.id,
          decisionTimeMs: decisionMs,
          eligibleFromMs: decisionMs,
          expiresAtMs: decisionMs + 30 * 60_000,
          direction: d.direction,
          session: d.session,
          intendedEntry: d.intendedEntry,
          stopLoss: d.stopLoss,
          takeProfit: d.takeProfit,
          triggerAtr: Math.max(0.01, Math.abs(d.intendedEntry - d.stopLoss) / 1.5),
          maxAdverseGapAtr: undefined,
          minNetRR: 1.0,
          meta: {
            playbookId: d.playbookId ?? "",
            setupGrade: d.setupGrade ?? "",
            convictionScore: d.convictionScore ?? 0,
            deskRecommendation: d.deskRecommendation ?? "",
          },
        });
      }

      if (!p) continue;
      if (p.simStatus === "WIN" || p.simStatus === "LOSS" || p.simStatus === "BREAKEVEN") {
        if (!p.fillTime || !p.exitTime || !monthSet.has(monthStr(p.fillTime))) continue;
        const fillPrice = p.fillPrice ?? d.intendedEntry;
        const slDistUsd = Math.abs(fillPrice - d.stopLoss);
        const rtCost = costModel.spread + costModel.commissionPerUnit + 2 * costModel.slippagePerSide;
        const plannedRiskUsd = slDistUsd + costModel.spread * 0.5 + costModel.commissionPerUnit + costModel.slippagePerSide;

        // Compute strict hitHalfRBeforeSl from 1m bars prior to exit bar
        let hitHalfR = false;
        if (p.simStatus === "LOSS") {
          const iStart = barIdxByTime.get(p.fillTime);
          const iEnd = barIdxByTime.get(p.exitTime);
          if (iStart !== undefined && iEnd !== undefined && plannedRiskUsd > 0) {
            for (let bi = iStart; bi < iEnd; bi++) {
              const b = seg.bars[bi];
              const fav = d.direction === "LONG" ? b.high - fillPrice : fillPrice - b.low;
              if (fav / plannedRiskUsd >= 0.5) {
                hitHalfR = true;
                break;
              }
            }
          }
        }

        trades.push({
          id: d.id,
          sleeveId: d.playbookId ?? "UNKNOWN",
          segmentId: seg.id,
          decisionTimeIso: new Date(decisionMs).toISOString(),
          fillTimeMs: p.fillTime,
          fillTimeIso: new Date(p.fillTime).toISOString(),
          exitTimeMs: p.exitTime,
          exitTimeIso: new Date(p.exitTime).toISOString(),
          month: monthStr(p.fillTime),
          day: dayStr(p.fillTime),
          direction: d.direction,
          session: d.session,
          fillPrice: roundNum(fillPrice, 4),
          exitPrice: roundNum(p.exitPrice ?? fillPrice, 4),
          stopLoss: roundNum(d.stopLoss, 4),
          takeProfit: roundNum(d.takeProfit, 4),
          slDistUsd: roundNum(slDistUsd, 4),
          plannedRiskUsd: roundNum(plannedRiskUsd, 4),
          costRoundTripUsd: roundNum(rtCost, 4),
          costToRiskPct: plannedRiskUsd > 0 ? roundNum((rtCost / plannedRiskUsd) * 100, 2) : 0,
          fillNetRR: roundNum(p.fillNetRR ?? d.netRR ?? 0, 3),
          mfeR: roundNum(p.mfeR ?? 0, 3),
          maeR: roundNum(p.maeR ?? 0, 3),
          hitHalfRBeforeSl: hitHalfR,
          barsHeld: p.barsHeld ?? 0,
          outcome: p.simStatus,
          exitReason: p.exitReason ?? (p.simStatus === "WIN" ? "TP" : "SL"),
          gappedThroughStop: Boolean(p.gappedThroughStop),
          netR: roundNum(p.netR ?? 0, 4),
        });
      } else if (p.overlapSkipped) {
        overlap += 1;
      } else {
        pending += 1;
      }
    }
  }

  trades.sort((a, b) => a.fillTimeMs - b.fillTimeMs || a.id.localeCompare(b.id));

  if (params.saveCache || !fs.existsSync(cacheFile)) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const bundle: CanonicalCacheBundle = {
      sha256: params.sha256,
      profile: params.profile,
      costMode: params.costMode,
      detected,
      generated,
      pending,
      overlap,
      signals,
      trades,
    };
    fs.writeFileSync(cacheFile, JSON.stringify(bundle));
  }

  return { trades, signals, detected, generated, pending, overlap };
}

/** Replays ten seeded-random B0/E02 signal timestamps on bar prefixes only. */
function verifyCanonicalCausality(params: {
  segments: EvalSegment[];
  b0Signals: ResearchSignal[];
  e02Signals: ResearchSignal[];
}): { passed: boolean; tested: number; failures: string[] } {
  const hash = (s: string): number => {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  };
  const sample = <T>(xs: T[], n: number, idOf: (x: T) => string) =>
    [...xs]
      .sort((a, b) => hash(idOf(a)) - hash(idOf(b)) || idOf(a).localeCompare(idOf(b)))
      .slice(0, n);
  const b0Ids = new Set(params.b0Signals.map((s) => s.id));
  const e02Added = params.e02Signals.filter((s) => !b0Ids.has(s.id));
  const chosen: Array<{ profile: "B0" | "E02"; signal: ResearchSignal }> = [
    ...sample(params.b0Signals, 5, (s) => s.id).map((signal) => ({ profile: "B0" as const, signal })),
    ...sample(e02Added, 5, (s) => s.id).map((signal) => ({ profile: "E02" as const, signal })),
  ];
  if (chosen.length < 10) {
    const existing = new Set(chosen.map((x) => `${x.profile}:${x.signal.id}`));
    const remainder = [
      ...params.b0Signals.map((signal) => ({ profile: "B0" as const, signal })),
      ...params.e02Signals.map((signal) => ({ profile: "E02" as const, signal })),
    ].filter((x) => !existing.has(`${x.profile}:${x.signal.id}`));
    chosen.push(...sample(remainder, 10 - chosen.length, (x) => x.signal.id));
  }

  const failures: string[] = [];
  const base = resolveScalpProfile("XAUUSD", "V4_5_COMPOUNDER").overrides;
  const overrides = { ...base };
  delete overrides.costPreset;
  delete overrides.signalGateReferenceCostPreset;

  for (const { profile, signal } of chosen) {
    const seg = params.segments.find((x) => x.id === signal.segmentId);
    if (!seg) {
      failures.push(`${profile}: missing segment for ${signal.id}`);
      continue;
    }
    const prefix = seg.bars.filter((b) => b.time + 60_000 <= signal.decisionTimeMs);
    const result = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: prefix,
      analysisStartMs: seg.startMs,
      analysisEndMs: signal.decisionTimeMs,
      riskPctOverride: 0.25,
      costModel: RESEARCH_COST_MODELS.ZERO_COST,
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
    const dossier = result.signals.find(
      (d) => d.id === signal.id && d.triggerCandleTime + TF_MS[d.triggerTimeframe] === signal.decisionTimeMs
    );
    if (!dossier) {
      failures.push(`${profile}: missing prefix signal ${signal.id}`);
      continue;
    }
    const decisionTimeMs = dossier.triggerCandleTime + TF_MS[dossier.triggerTimeframe];
    const prefixSignal: ResearchSignal = {
      id: dossier.id,
      sleeveId: dossier.playbookId ?? "UNKNOWN",
      segmentId: seg.id,
      decisionTimeMs,
      eligibleFromMs: decisionTimeMs,
      expiresAtMs: decisionTimeMs + 30 * 60_000,
      direction: dossier.direction,
      session: dossier.session,
      intendedEntry: dossier.intendedEntry,
      stopLoss: dossier.stopLoss,
      takeProfit: dossier.takeProfit,
      triggerAtr: Math.max(0.01, Math.abs(dossier.intendedEntry - dossier.stopLoss) / 1.5),
      maxAdverseGapAtr: undefined,
      minNetRR: 1.0,
      meta: {
        playbookId: dossier.playbookId ?? "",
        setupGrade: dossier.setupGrade ?? "",
        convictionScore: dossier.convictionScore ?? 0,
        deskRecommendation: dossier.deskRecommendation ?? "",
      },
    };
    if (JSON.stringify(prefixSignal) !== JSON.stringify(signal)) {
      failures.push(`${profile}: bitwise signal mismatch for ${signal.id}`);
    }
  }
  return { passed: chosen.length === 10 && failures.length === 0, tested: chosen.length, failures };
}

function getCanonicalCausalityEvidence(params: {
  sha256: string;
  segments: EvalSegment[];
  b0Signals: ResearchSignal[];
  e02Signals: ResearchSignal[];
}): { passed: boolean; tested: number; failures: string[] } {
  const evidencePath = path.join(OUT_DIR, "eval_E02.json");
  if (fs.existsSync(evidencePath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(evidencePath, "utf8")) as {
        rawSha256?: string;
        causality?: { passed: boolean; tested: number; failures: string[] };
      };
      if (
        saved.rawSha256 === params.sha256 &&
        saved.causality?.passed === true &&
        saved.causality.tested === 10
      ) {
        return saved.causality;
      }
    } catch {
      // Re-run below if the evidence file is incomplete or malformed.
    }
  }
  return verifyCanonicalCausality(params);
}

interface EvalReport {
  profile: string;
  costMode: CostMode;
  totalSignals: number;
  all: MetricsSummary;
  train: MetricsSummary;
  oos: MetricsSummary;
  oosExDec: MetricsSummary;
  monthly: Record<string, MetricsSummary & { signals: number }>;
  trades: ResearchTrade[];
}

function summarizeRun(
  profile: string,
  costMode: CostMode,
  totalSignals: number,
  trades: ResearchTrade[],
  allDays: string[],
  signalDecisionTimes: number[]
): EvalReport {
  const trainDays = allDays.filter((d) => DEV_TRAIN_MONTHS.has(d.slice(0, 7)));
  const oosDays = allDays.filter((d) => DEV_OOS_MONTHS.has(d.slice(0, 7)));
  const oosExDecDays = allDays.filter((d) => DEV_OOS_EX_DEC_MONTHS.has(d.slice(0, 7)));

  const monthly: Record<string, MetricsSummary & { signals: number }> = {};
  for (const m of RESEARCH_MONTHS) {
    const md = allDays.filter((d) => d.startsWith(m));
    monthly[m] = {
      ...computeMetrics(trades.filter((t) => t.month === m), md),
      signals: signalDecisionTimes.filter((t) => monthStr(t) === m).length,
    };
  }

  return {
    profile,
    costMode,
    totalSignals,
    all: computeMetrics(trades, allDays),
    train: computeMetrics(
      trades.filter((t) => DEV_TRAIN_MONTHS.has(t.month)),
      trainDays
    ),
    oos: computeMetrics(
      trades.filter((t) => DEV_OOS_MONTHS.has(t.month)),
      oosDays
    ),
    oosExDec: computeMetrics(
      trades.filter((t) => DEV_OOS_EX_DEC_MONTHS.has(t.month)),
      oosExDecDays
    ),
    monthly,
    trades,
  };
}

function printReport(zero: EvalReport, raw: EvalReport, stress: EvalReport, causality?: { passed: boolean; tested: number; failures: string[] }): void {
  console.log(`\n=== AUTO-LOOP EVAL: ${zero.profile} ===`);
  if (causality) {
    console.log(`Causality test: ${causality.passed ? "PASS" : "FAIL"} (${causality.tested} random signal timestamps truncated)`);
    for (const f of causality.failures) console.log(`  FAIL: ${f}`);
  }
  const fmt = (label: string, m: MetricsSummary) =>
    `${label.padEnd(14)} | fills=${String(m.fills).padStart(3)} (${m.fillsPerDay.toFixed(2)}/d) | W/L/F=${m.wins}/${m.losses}/${m.flats} | WR=${m.wrPct.toFixed(2)}% | PF=${m.pf.toFixed(2)} | R=${m.totalR >= 0 ? "+" : ""}${m.totalR.toFixed(2)} | DD=${m.maxDdPct.toFixed(2)}% (${m.maxDdR.toFixed(2)}R) | +M=${m.positiveMonths} | SL<0.5R=${m.lossesBeforeHalfR}/${m.losses} (${m.lossesBeforeHalfRPct.toFixed(1)}%) | c/R=${m.avgCostToRiskPct.toFixed(1)}% | medSL=$${m.medianSlUsd.toFixed(2)}`;
  console.log("--- ZERO_COST ---");
  console.log(fmt("ALL", zero.all));
  console.log(fmt("DEV-TRAIN", zero.train));
  console.log(fmt("DEV-OOS", zero.oos));
  console.log(fmt("OOS_ex_Dec", zero.oosExDec));
  console.log("--- RAW_ECN ($0.25/oz) ---");
  console.log(fmt("ALL", raw.all));
  console.log(fmt("DEV-TRAIN", raw.train));
  console.log(fmt("DEV-OOS", raw.oos));
  console.log(fmt("OOS_ex_Dec", raw.oosExDec));
  console.log("--- STRESS_COST ($0.57/oz) ---");
  console.log(fmt("ALL", stress.all));
  console.log(fmt("DEV-TRAIN", stress.train));
  console.log(fmt("DEV-OOS", stress.oos));
  console.log(fmt("OOS_ex_Dec", stress.oosExDec));
  console.log("--- MONTHLY (ZERO_COST | STRESS_COST) ---");
  for (const m of RESEARCH_MONTHS) {
    const zm = zero.monthly[m];
    const sm = stress.monthly[m];
    const split = DEV_TRAIN_MONTHS.has(m) ? "TRAIN" : m === "2026-12" ? "OOS* " : "OOS  ";
    console.log(
      `  ${m} [${split}] | Z: ${String(zm.signals).padStart(2)}s/${String(zm.fills).padStart(2)}t ${zm.wrPct.toFixed(1).padStart(5)}% PF ${zm.pf.toFixed(2)} ${zm.totalR >= 0 ? "+" : ""}${zm.totalR.toFixed(2).padStart(6)}R | S: ${String(sm.signals).padStart(2)}s/${String(sm.fills).padStart(2)}t ${sm.wrPct.toFixed(1).padStart(5)}% PF ${sm.pf.toFixed(2)} ${sm.totalR >= 0 ? "+" : ""}${sm.totalR.toFixed(2).padStart(6)}R`
    );
  }
}

async function main() {
  const args = process.argv.slice(2);
  const pIdx = args.indexOf("--profile");
  const profile = pIdx >= 0 ? args[pIdx + 1] : "B0";
  const saveCache = args.includes("--save-cache");
  const jsonOut = args.includes("--json");
  const skipCausality = args.includes("--skip-causality");

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const { bars, sha256 } = loadRawCandles();
  const { segments, allDays } = buildSegments(bars);

  let zeroReport: EvalReport;
  let rawReport: EvalReport;
  let stressReport: EvalReport;
  let causality: { passed: boolean; tested: number; failures: string[] } | undefined;

  if (profile === "B0" || profile === "E02") {
    const zRun = runCanonicalEngine({ profile, segments, sha256, costMode: "ZERO_COST", saveCache });
    const rRun = runCanonicalEngine({ profile, segments, sha256, costMode: "RAW_ECN", saveCache });
    const sRun = runCanonicalEngine({ profile, segments, sha256, costMode: "STRESS_COST", saveCache });
    zeroReport = summarizeRun(profile, "ZERO_COST", zRun.signals.length, zRun.trades, allDays, zRun.signals.map((s) => s.decisionTimeMs));
    rawReport = summarizeRun(profile, "RAW_ECN", rRun.signals.length, rRun.trades, allDays, rRun.signals.map((s) => s.decisionTimeMs));
    stressReport = summarizeRun(profile, "STRESS_COST", sRun.signals.length, sRun.trades, allDays, sRun.signals.map((s) => s.decisionTimeMs));
    if (!skipCausality) {
      const b0Zero =
        profile === "B0"
          ? zRun
          : runCanonicalEngine({ profile: "B0", segments, sha256, costMode: "ZERO_COST" });
      const e02Zero =
        profile === "E02"
          ? zRun
          : runCanonicalEngine({ profile: "E02", segments, sha256, costMode: "ZERO_COST" });
      causality = getCanonicalCausalityEvidence({
        sha256,
        segments,
        b0Signals: b0Zero.signals,
        e02Signals: e02Zero.signals,
      });
    }
  } else {
    // Dynamically import isolated research profile registry
    const mod = await import("../src/core/research-strategies");
    const registry = (mod as { getResearchProfile?: (id: string) => {
      id: string;
      description: string;
      generateSignals?: (
        seg: EvalSegment,
        canonicalCache: { b0Signals: ResearchSignal[]; e02Signals: ResearchSignal[] }
      ) => ResearchSignal[];
      causalityGenerator?: (
        bars1m: readonly Candle[],
        segmentId: string,
        startMs: number,
        endMs: number,
        eligibleDays: readonly string[]
      ) => ResearchSignal[];
      portfolioConfig?: Partial<PortfolioSimConfig>;
    } | undefined }).getResearchProfile;
    const spec = registry?.(profile);
    if (!spec) {
      throw new Error(`UNKNOWN_PROFILE: ${profile}`);
    }

    // Load cached canonical B0/E02 signals (ZERO_COST decision stream) if needed
    const b0Zero = runCanonicalEngine({ profile: "B0", segments, sha256, costMode: "ZERO_COST" });
    const e02Zero = runCanonicalEngine({ profile: "E02", segments, sha256, costMode: "ZERO_COST" });

    if (!skipCausality && spec.causalityGenerator) {
      // Run truncation test on first segment with sufficient signals
      let bestSeg = segments[0];
      let bestCount = 0;
      for (const seg of segments) {
        const sc = spec.causalityGenerator(seg.bars, seg.id, seg.startMs, seg.endMs, seg.eligibleDays).length;
        if (sc > bestCount) {
          bestCount = sc;
          bestSeg = seg;
        }
      }
      causality = verifyCausalityTruncation({
        label: profile,
        bars1m: bestSeg.bars,
        segmentId: bestSeg.id,
        startMs: bestSeg.startMs,
        endMs: bestSeg.endMs,
        eligibleDays: bestSeg.eligibleDays,
        generateSignals: spec.causalityGenerator,
        sampleCount: 10,
      });
    }
    if (!skipCausality && spec.generateSignals) {
      const canonicalCausality = getCanonicalCausalityEvidence({
        sha256,
        segments,
        b0Signals: b0Zero.signals,
        e02Signals: e02Zero.signals,
      });
      causality = causality
        ? {
            passed: causality.passed && canonicalCausality.passed,
            tested: causality.tested + canonicalCausality.tested,
            failures: [...causality.failures, ...canonicalCausality.failures],
          }
        : canonicalCausality;
    }

    const evalCost = (costMode: CostMode): EvalReport => {
      const trades: ResearchTrade[] = [];
      const signalDecisionTimes: number[] = [];
      let totalSignals = 0;
      for (const seg of segments) {
        const segSignals = spec.generateSignals
          ? spec.generateSignals(seg, {
              b0Signals: b0Zero.signals.filter((s) => s.segmentId === seg.id),
              e02Signals: e02Zero.signals.filter((s) => s.segmentId === seg.id),
            })
          : spec.causalityGenerator!(seg.bars, seg.id, seg.startMs, seg.endMs, seg.eligibleDays);
        totalSignals += segSignals.length;
        signalDecisionTimes.push(...segSignals.map((s) => s.decisionTimeMs));
        const sim = simulatePortfolioSignals({
          signals: segSignals,
          bars1m: seg.bars,
          segmentId: seg.id,
          startMs: seg.startMs,
          endMs: seg.endMs,
          costMode,
          config: spec.portfolioConfig,
        });
        trades.push(...sim.trades);
      }
      trades.sort((a, b) => a.fillTimeMs - b.fillTimeMs || a.id.localeCompare(b.id));
      return summarizeRun(profile, costMode, totalSignals, trades, allDays, signalDecisionTimes);
    };

    zeroReport = evalCost("ZERO_COST");
    rawReport = evalCost("RAW_ECN");
    stressReport = evalCost("STRESS_COST");
  }

  const outJson = path.join(OUT_DIR, `eval_${profile}.json`);
  const payload = {
    profile,
    rawSha256: sha256,
    causality,
    zero: { ...zeroReport, trades: undefined },
    raw: { ...rawReport, trades: undefined },
    stress: { ...stressReport, trades: undefined },
    tradesZero: zeroReport.trades,
    tradesStress: stressReport.trades,
  };
  fs.writeFileSync(outJson, JSON.stringify(payload, null, 2));

  if (jsonOut) {
    console.log(JSON.stringify({ profile, causality, zero: payload.zero, raw: payload.raw, stress: payload.stress }));
  } else {
    printReport(zeroReport, rawReport, stressReport, causality);
  }
}

if (process.argv[1]?.endsWith("auto-loop-eval.ts")) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

