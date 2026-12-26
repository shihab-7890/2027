/**
 * Phase 5 — Walk-Forward Stress Test, Single-Shot Untouched HOLDOUT Lock & Portfolio Audit.
 *
 * STRICT VALIDATION RULES:
 * 1. Parameter freeze before unsealing HOLDOUT: runs ONLY V0_BASELINE ({}) and the two locked
 *    Phase 4 Swing candidates (XAUUSD:SWING & BTCUSD:SWING) — zero tuning or new parameters.
 * 2. Refuses to fake HOLDOUT numbers from synthetic data unless `--demo` is explicitly passed
 *    (which writes to `phase5-demo-dryrun-{date}.md`, NEVER `phase5-holdout-lock-{date}.md`).
 * 3. News-calendar gating remains disabled (`newsEvents: []`) everywhere.
 *
 * Usage:
 *   npm run validate:phase5          (requires data/xauusd_1m.jsonl.gz & data/btcusd_1m.jsonl.gz)
 *   npm run validate:phase5:demo     (dry-run formatting & invariant check on synthetic candles)
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { Candle, Instrument, StrategyExperimentConfig, TradingMode } from "../core/types";
import {
  computeSplitBoundaries,
  computeWilson95,
  EMBARGO_MS,
  evaluateSplitPartition,
  type SplitEvaluation,
  type SplitName,
  type SplitTradeRecord,
} from "../core/validation-splits";
import { generateRealisticDemoCandles } from "../data/demo-generator";
import { mergeCanonical1mBars } from "../data/finage-rest";
import { getRiskEnvConfig, loadLocalEnv } from "../lib/env";

type VariantKey = "V0_BASELINE" | "LOCKED_SWING";
type CostMult = 1.0 | 1.5 | 2.0;
type ValidationVerdict = "PROMOTED_LIVE_PAPER" | "CAUTIOUS_PAPER_TRIAL" | "RETIRED";

interface LockedSwingSpec {
  instrument: Instrument;
  mode: "SWING";
  label: string;
  overrides: StrategyExperimentConfig;
}

const LOCKED_SWING_SPECS: LockedSwingSpec[] = [
  {
    instrument: "XAUUSD",
    mode: "SWING",
    label: "BlockNeutral + HTFAlign[13,14] + LIMIT_BODY_MIDPOINT (3 bars)",
    overrides: {
      blockNeutralRange: true,
      requireHtfAlignedUtcHours: [13, 14],
      entryModel: "LIMIT_BODY_MIDPOINT",
      limitExpiryTriggerBars: 3,
    },
  },
  {
    instrument: "BTCUSD",
    mode: "SWING",
    label: "LIMIT_BODY_MIDPOINT (3 bars) + tightShiftAnchor + minCompleteness 0.80",
    overrides: {
      entryModel: "LIMIT_BODY_MIDPOINT",
      limitExpiryTriggerBars: 3,
      tightShiftAnchor: true,
      minBarCompleteness: 0.8,
    },
  },
];

const COST_MULTIPLIERS: CostMult[] = [1.0, 1.5, 2.0];
const MS_PER_MONTH = 30.4375 * 86_400_000;

interface AggregateMetrics {
  label: string;
  trades: number;
  limitOrdersPlaced: number;
  limitOrdersFilled: number;
  limitFillRatePct: number | null;
  wins: number;
  losses: number;
  winRatePct: number;
  wilson95LowPct: number;
  wilson95HighPct: number;
  expectancyR: number;
  totalNetR: number;
  profitFactor: number;
  maxDrawdownPct: number;
  compoundedReturnPct: number;
  finalEquityUsd: number;
  avgHoldHours: number;
  tradesPerMonth: number;
  longestLosingStreak: number;
}

interface QuarterlyRow {
  quarter: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  expectancyR: number;
  totalNetR: number;
  profitFactor: number;
}

interface ProfilePhase5Result {
  instrument: Instrument;
  mode: "SWING";
  label: string;
  lockedOverrides: StrategyExperimentConfig;
  variants: Record<
    VariantKey,
    Record<
      string,
      {
        DEV: SplitEvaluation;
        VAL: SplitEvaluation;
        HOLDOUT: SplitEvaluation;
        FULL_24M: AggregateMetrics;
        fullTrades: SplitTradeRecord[];
      }
    >
  >;
  quarterly1x: QuarterlyRow[];
  quarterly1_5x: QuarterlyRow[];
  verdict: ValidationVerdict;
  verdictReason: string;
}

function parseArg(prefix: string, fallback: string): string {
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

function loadDatasetStrict(
  instrument: Instrument,
  isDemo: boolean,
  demoDays: number
): { candles: Candle[]; source: string; shaShort: string; barCount: number } {
  const currentMinuteUtc = Math.floor(Date.now() / 60_000) * 60_000;
  const filePath = path.join(process.cwd(), "data", `${instrument.toLowerCase()}_1m.jsonl.gz`);

  if (!isDemo) {
    if (!fs.existsSync(filePath)) {
      throw new Error(
        `Missing canonical 2-year Finage archive: ${filePath}. Restore data/${instrument.toLowerCase()}_1m.jsonl.gz or set FINAGE_API_KEY and run \`npm run download:history\` before running Phase 5 HOLDOUT validation. (Use \`npm run validate:phase5:demo\` only for synthetic dry-runs.)`
      );
    }
    const gz = fs.readFileSync(filePath);
    const shaShort = crypto.createHash("sha256").update(gz).digest("hex").slice(0, 16);
    const text = zlib.gunzipSync(gz).toString("utf-8");
    const raw: Candle[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as Candle;
        if (Number.isFinite(parsed.time) && Number.isFinite(parsed.close)) {
          raw.push(parsed);
        }
      } catch {
        // Skip malformed line cleanly
      }
    }
    const candles = mergeCanonical1mBars([raw], currentMinuteUtc, instrument);
    return {
      candles,
      source: `LOCAL_FINAGE_FILE (${path.basename(filePath)})`,
      shaShort,
      barCount: candles.length,
    };
  }

  const raw = generateRealisticDemoCandles(instrument, demoDays, currentMinuteUtc);
  const candles = mergeCanonical1mBars([raw], currentMinuteUtc, instrument);
  return {
    candles,
    source: `DEMO_SYNTHETIC (${demoDays}d, NON-CANONICAL)`,
    shaShort: "synthetic",
    barCount: candles.length,
  };
}

function summarizeTradeStream(params: {
  label: string;
  trades: readonly SplitTradeRecord[];
  spanMs: number;
  initialEquityUsd: number;
  riskPct: number;
  limitOrdersPlaced: number;
  limitOrdersFilled: number;
}): AggregateMetrics {
  const ordered = [...params.trades].sort((a, b) => {
    if (a.exitTime !== b.exitTime) return a.exitTime - b.exitTime;
    if (a.fillTime !== b.fillTime) return a.fillTime - b.fillTime;
    return a.signalTime - b.signalTime;
  });

  let equity = params.initialEquityUsd;
  let peak = equity;
  let maxDd = 0;
  let wins = 0;
  let losses = 0;
  let grossWinR = 0;
  let grossLossR = 0;
  let holdMins = 0;
  let streak = 0;
  let longestStreak = 0;

  for (const t of ordered) {
    const riskUsd = equity * (params.riskPct / 100);
    equity += riskUsd * t.netR;
    if (equity > peak) peak = equity;
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;

    holdMins += t.holdMinutes;
    if (t.outcome === "WIN") {
      wins += 1;
      grossWinR += t.netR;
      streak = 0;
    } else {
      losses += 1;
      grossLossR += Math.abs(t.netR);
      streak += 1;
      if (streak > longestStreak) longestStreak = streak;
    }
  }

  const n = ordered.length;
  const totalNetR = grossWinR - grossLossR;
  const winRatePct = n > 0 ? Number(((wins / n) * 100).toFixed(2)) : 0;
  const wilson = computeWilson95(wins, n);
  const months = Math.max(params.spanMs / MS_PER_MONTH, 0.25);

  return {
    label: params.label,
    trades: n,
    limitOrdersPlaced: params.limitOrdersPlaced,
    limitOrdersFilled: params.limitOrdersFilled,
    limitFillRatePct:
      params.limitOrdersPlaced > 0
        ? Number(((params.limitOrdersFilled / params.limitOrdersPlaced) * 100).toFixed(1))
        : null,
    wins,
    losses,
    winRatePct,
    wilson95LowPct: wilson.lowPct,
    wilson95HighPct: wilson.highPct,
    expectancyR: n > 0 ? Number((totalNetR / n).toFixed(3)) : 0,
    totalNetR: Number(totalNetR.toFixed(2)),
    profitFactor:
      grossLossR > 0 ? Number((grossWinR / grossLossR).toFixed(2)) : grossWinR > 0 ? 99 : 0,
    maxDrawdownPct: Number(maxDd.toFixed(2)),
    compoundedReturnPct: Number(
      (((equity - params.initialEquityUsd) / params.initialEquityUsd) * 100).toFixed(2)
    ),
    finalEquityUsd: Number(equity.toFixed(2)),
    avgHoldHours: n > 0 ? Number((holdMins / n / 60).toFixed(1)) : 0,
    tradesPerMonth: Number((n / months).toFixed(2)),
    longestLosingStreak: longestStreak,
  };
}

function summarizeSplit(
  ev: SplitEvaluation,
  initialEquityUsd: number,
  riskPct: number
): AggregateMetrics {
  return summarizeTradeStream({
    label: ev.split,
    trades: ev.tradesList,
    spanMs: Math.max(1, ev.boundary.endMs - ev.boundary.startMs),
    initialEquityUsd,
    riskPct,
    limitOrdersPlaced: ev.limitOrdersPlaced,
    limitOrdersFilled: ev.limitOrdersFilled,
  });
}

function utcQuarter(tsMs: number): string {
  const d = new Date(tsMs);
  const q = Math.floor(d.getUTCMonth() / 3) + 1;
  return `${d.getUTCFullYear()}-Q${q}`;
}

function buildQuarterlyBreakdown(trades: readonly SplitTradeRecord[]): QuarterlyRow[] {
  const map = new Map<string, { trades: number; wins: number; losses: number; grossWinR: number; grossLossR: number }>();
  for (const t of trades) {
    const q = utcQuarter(t.signalTime);
    const cur = map.get(q) ?? { trades: 0, wins: 0, losses: 0, grossWinR: 0, grossLossR: 0 };
    cur.trades += 1;
    if (t.outcome === "WIN") {
      cur.wins += 1;
      cur.grossWinR += t.netR;
    } else {
      cur.losses += 1;
      cur.grossLossR += Math.abs(t.netR);
    }
    map.set(q, cur);
  }
  return Array.from(map.keys())
    .sort()
    .map((quarter) => {
      const v = map.get(quarter)!;
      const totalNetR = v.grossWinR - v.grossLossR;
      return {
        quarter,
        trades: v.trades,
        wins: v.wins,
        losses: v.losses,
        winRatePct: v.trades > 0 ? Number(((v.wins / v.trades) * 100).toFixed(1)) : 0,
        expectancyR: v.trades > 0 ? Number((totalNetR / v.trades).toFixed(3)) : 0,
        totalNetR: Number(totalNetR.toFixed(2)),
        profitFactor:
          v.grossLossR > 0
            ? Number((v.grossWinR / v.grossLossR).toFixed(2))
            : v.grossWinR > 0
            ? 99
            : 0,
      };
    });
}

function computeVerdict(params: {
  holdout1x: SplitEvaluation;
  holdout1_5x: SplitEvaluation;
  full1x: AggregateMetrics;
  full1_5x: AggregateMetrics;
}): { verdict: ValidationVerdict; reason: string } {
  const { holdout1x, holdout1_5x, full1x, full1_5x } = params;

  if (holdout1_5x.expectancyR > 0 && holdout1_5x.profitFactor >= 1.2 && full1_5x.expectancyR > 0) {
    return {
      verdict: "PROMOTED_LIVE_PAPER",
      reason: `HOLDOUT @ 1.5x Exp ${fmtSigned(holdout1_5x.expectancyR)} (PF ${holdout1_5x.profitFactor.toFixed(2)} >= 1.20) & Full 24M @ 1.5x Exp ${fmtSigned(full1_5x.expectancyR)} > 0`,
    };
  }
  if (holdout1x.expectancyR > 0 && holdout1x.profitFactor >= 1.1 && full1_5x.expectancyR > 0) {
    return {
      verdict: "CAUTIOUS_PAPER_TRIAL",
      reason: `HOLDOUT @ 1.0x Exp ${fmtSigned(holdout1x.expectancyR)} (PF ${holdout1x.profitFactor.toFixed(2)} >= 1.10) & Full 24M @ 1.5x Exp ${fmtSigned(full1_5x.expectancyR)} > 0`,
    };
  }
  if (holdout1x.expectancyR <= 0 || full1x.expectancyR <= 0) {
    return {
      verdict: "RETIRED",
      reason: `Negative expectancy (HOLDOUT @ 1.0x ${fmtSigned(holdout1x.expectancyR)}, Full 24M @ 1.0x ${fmtSigned(full1x.expectancyR)})`,
    };
  }
  return {
    verdict: "CAUTIOUS_PAPER_TRIAL",
    reason: `Borderline HOLDOUT @ 1.0x (${fmtSigned(holdout1x.expectancyR)}, PF ${holdout1x.profitFactor.toFixed(2)}) — failed 1.5x stress hurdle (${fmtSigned(holdout1_5x.expectancyR)} HOLDOUT / ${fmtSigned(full1_5x.expectancyR)} Full 24M)`,
  };
}

function fmtSigned(n: number, digits = 3, suffix = "R"): string {
  return `${n >= 0 ? "+" : ""}${n.toFixed(digits)}${suffix}`;
}

function fmtFill(m: { limitOrdersPlaced: number; limitOrdersFilled: number; limitFillRatePct: number | null }): string {
  if (m.limitOrdersPlaced === 0) return "-";
  const pct = m.limitFillRatePct ?? 0;
  return `${m.limitOrdersFilled}/${m.limitOrdersPlaced} (${pct.toFixed(1)}%)`;
}

function fmtMetricsRow(
  variantLabel: string,
  splitLabel: string,
  costLabel: string,
  m: AggregateMetrics
): string {
  return `| ${variantLabel} | ${splitLabel} | ${costLabel} | ${m.trades} | ${fmtFill(m)} | ${m.winRatePct.toFixed(1)}% [${m.wilson95LowPct.toFixed(1)}–${m.wilson95HighPct.toFixed(1)}%] | ${fmtSigned(m.expectancyR)} | ${fmtSigned(m.totalNetR, 2)} | ${m.profitFactor.toFixed(2)} | ${m.maxDrawdownPct.toFixed(2)}% | ${m.avgHoldHours.toFixed(1)}h | ${m.tradesPerMonth.toFixed(2)} |`;
}

function main() {
  const startedAt = Date.now();
  loadLocalEnv();
  const riskEnv = getRiskEnvConfig();
  const isDemo = process.argv.includes("--demo");
  const rawDays = Number(parseArg("--days=", "365"));
  const demoDays = Number.isFinite(rawDays)
    ? Math.max(90, Math.min(730, Math.floor(rawDays)))
    : 365;

  const reportsDir = path.join(process.cwd(), "reports");
  fs.mkdirSync(reportsDir, { recursive: true });

  const datasets = new Map<
    Instrument,
    { candles: Candle[]; source: string; shaShort: string; barCount: number }
  >();
  for (const spec of LOCKED_SWING_SPECS) {
    const loaded = loadDatasetStrict(spec.instrument, isDemo, demoDays);
    datasets.set(spec.instrument, loaded);
    console.log(
      `[phase5] Loaded ${spec.instrument} (${loaded.source}): ${loaded.barCount.toLocaleString()} bars`
    );
  }

  // Zero Default Drift Check on DEV 1.0x
  const firstSpec = LOCKED_SWING_SPECS[0];
  const firstData = datasets.get(firstSpec.instrument)!.candles;
  const firstBounds = computeSplitBoundaries(
    firstData[0].time,
    firstData[firstData.length - 1].time,
    EMBARGO_MS
  );
  const driftA = evaluateSplitPartition({
    instrument: firstSpec.instrument,
    mode: "SWING",
    allCandles1m: firstData,
    boundary: firstBounds.DEV,
    costMultiplier: 1.0,
    initialEquityUsd: riskEnv.accountEquityUsd,
    riskPctOverride: riskEnv.swingRiskPct,
  });
  const driftB = evaluateSplitPartition({
    instrument: firstSpec.instrument,
    mode: "SWING",
    allCandles1m: firstData,
    boundary: firstBounds.DEV,
    costMultiplier: 1.0,
    initialEquityUsd: riskEnv.accountEquityUsd,
    riskPctOverride: riskEnv.swingRiskPct,
    strategyOverrides: {},
  });
  if (
    driftA.trades !== driftB.trades ||
    driftA.totalNetR !== driftB.totalNetR ||
    driftA.expectancyR !== driftB.expectancyR
  ) {
    throw new Error("CRITICAL: Empty strategyOverrides={} drifted from V0 baseline!");
  }
  console.log(`[phase5] Zero Default Drift assertion PASSED (${firstSpec.instrument}:SWING DEV).`);

  const profileResults: ProfilePhase5Result[] = [];

  for (const spec of LOCKED_SWING_SPECS) {
    const { candles } = datasets.get(spec.instrument)!;
    const bounds = computeSplitBoundaries(
      candles[0].time,
      candles[candles.length - 1].time,
      EMBARGO_MS
    );

    const variants: ProfilePhase5Result["variants"] = {
      V0_BASELINE: {},
      LOCKED_SWING: {},
    };

    console.log(`\n=== Phase 5 Walk-Forward & Single-Shot HOLDOUT: ${spec.instrument}:SWING ===`);

    for (const variantKey of ["V0_BASELINE", "LOCKED_SWING"] as VariantKey[]) {
      const overrides = variantKey === "V0_BASELINE" ? {} : spec.overrides;

      for (const costMult of COST_MULTIPLIERS) {
        const costKey = `${costMult.toFixed(1)}x`;
        const DEV = evaluateSplitPartition({
          instrument: spec.instrument,
          mode: "SWING",
          allCandles1m: candles,
          boundary: bounds.DEV,
          costMultiplier: costMult,
          initialEquityUsd: riskEnv.accountEquityUsd,
          riskPctOverride: riskEnv.swingRiskPct,
          strategyOverrides: overrides,
        });
        const VAL = evaluateSplitPartition({
          instrument: spec.instrument,
          mode: "SWING",
          allCandles1m: candles,
          boundary: bounds.VAL,
          costMultiplier: costMult,
          initialEquityUsd: riskEnv.accountEquityUsd,
          riskPctOverride: riskEnv.swingRiskPct,
          strategyOverrides: overrides,
        });
        const HOLDOUT = evaluateSplitPartition({
          instrument: spec.instrument,
          mode: "SWING",
          allCandles1m: candles,
          boundary: bounds.HOLDOUT,
          costMultiplier: costMult,
          initialEquityUsd: riskEnv.accountEquityUsd,
          riskPctOverride: riskEnv.swingRiskPct,
          strategyOverrides: overrides,
        });

        const fullTrades = [...DEV.tradesList, ...VAL.tradesList, ...HOLDOUT.tradesList];
        const totalSpanMs =
          Math.max(1, bounds.DEV.endMs - bounds.DEV.startMs) +
          Math.max(1, bounds.VAL.endMs - bounds.VAL.startMs) +
          Math.max(1, bounds.HOLDOUT.endMs - bounds.HOLDOUT.startMs);

        const FULL_24M = summarizeTradeStream({
          label: "Full 24M",
          trades: fullTrades,
          spanMs: totalSpanMs,
          initialEquityUsd: riskEnv.accountEquityUsd,
          riskPct: riskEnv.swingRiskPct,
          limitOrdersPlaced:
            DEV.limitOrdersPlaced + VAL.limitOrdersPlaced + HOLDOUT.limitOrdersPlaced,
          limitOrdersFilled:
            DEV.limitOrdersFilled + VAL.limitOrdersFilled + HOLDOUT.limitOrdersFilled,
        });

        variants[variantKey][costKey] = {
          DEV,
          VAL,
          HOLDOUT,
          FULL_24M,
          fullTrades,
        };

        console.log(
          `  [${variantKey.padEnd(11)} @ ${costKey}] DEV=${DEV.trades}t (${fmtSigned(DEV.expectancyR)}) | VAL=${VAL.trades}t (${fmtSigned(VAL.expectancyR)}) | HOLDOUT=${HOLDOUT.trades}t (${fmtSigned(HOLDOUT.expectancyR)}, PF=${HOLDOUT.profitFactor.toFixed(2)}) | Full24M=${FULL_24M.trades}t (${fmtSigned(FULL_24M.expectancyR)}, PF=${FULL_24M.profitFactor.toFixed(2)})`
        );
      }
    }

    const lock1x = variants.LOCKED_SWING["1.0x"];
    const lock1_5x = variants.LOCKED_SWING["1.5x"];
    const { verdict, reason } = computeVerdict({
      holdout1x: lock1x.HOLDOUT,
      holdout1_5x: lock1_5x.HOLDOUT,
      full1x: lock1x.FULL_24M,
      full1_5x: lock1_5x.FULL_24M,
    });
    console.log(`  => VERDICT (${spec.instrument}:SWING): ${verdict} — ${reason}`);

    profileResults.push({
      instrument: spec.instrument,
      mode: "SWING",
      label: spec.label,
      lockedOverrides: spec.overrides,
      variants,
      quarterly1x: buildQuarterlyBreakdown(lock1x.fullTrades),
      quarterly1_5x: buildQuarterlyBreakdown(lock1_5x.fullTrades),
      verdict,
      verdictReason: reason,
    });
  }

  // Combined Multi-Asset Portfolio (XAUUSD:SWING + BTCUSD:SWING) chronologically merged
  const xauRes = profileResults.find((p) => p.instrument === "XAUUSD")!;
  const btcRes = profileResults.find((p) => p.instrument === "BTCUSD")!;

  const portfolioSections: Record<
    string,
    {
      split: string;
      cost: string;
      metrics: AggregateMetrics;
    }[]
  > = { "1.0x": [], "1.5x": [] };
  let combinedQuarterly1x: QuarterlyRow[] = [];
  let combinedQuarterly1_5x: QuarterlyRow[] = [];

  for (const costKey of ["1.0x", "1.5x"]) {
    const xv = xauRes.variants.LOCKED_SWING[costKey];
    const bv = btcRes.variants.LOCKED_SWING[costKey];

    const splitPairs: { name: SplitName | "Full 24M"; trades: SplitTradeRecord[]; spanMs: number; placed: number; filled: number }[] = [
      {
        name: "DEV",
        trades: [...xv.DEV.tradesList, ...bv.DEV.tradesList],
        spanMs: Math.max(
          xv.DEV.boundary.endMs - xv.DEV.boundary.startMs,
          bv.DEV.boundary.endMs - bv.DEV.boundary.startMs
        ),
        placed: xv.DEV.limitOrdersPlaced + bv.DEV.limitOrdersPlaced,
        filled: xv.DEV.limitOrdersFilled + bv.DEV.limitOrdersFilled,
      },
      {
        name: "VAL",
        trades: [...xv.VAL.tradesList, ...bv.VAL.tradesList],
        spanMs: Math.max(
          xv.VAL.boundary.endMs - xv.VAL.boundary.startMs,
          bv.VAL.boundary.endMs - bv.VAL.boundary.startMs
        ),
        placed: xv.VAL.limitOrdersPlaced + bv.VAL.limitOrdersPlaced,
        filled: xv.VAL.limitOrdersFilled + bv.VAL.limitOrdersFilled,
      },
      {
        name: "HOLDOUT",
        trades: [...xv.HOLDOUT.tradesList, ...bv.HOLDOUT.tradesList],
        spanMs: Math.max(
          xv.HOLDOUT.boundary.endMs - xv.HOLDOUT.boundary.startMs,
          bv.HOLDOUT.boundary.endMs - bv.HOLDOUT.boundary.startMs
        ),
        placed: xv.HOLDOUT.limitOrdersPlaced + bv.HOLDOUT.limitOrdersPlaced,
        filled: xv.HOLDOUT.limitOrdersFilled + bv.HOLDOUT.limitOrdersFilled,
      },
      {
        name: "Full 24M",
        trades: [...xv.fullTrades, ...bv.fullTrades],
        spanMs: Math.max(
          xv.HOLDOUT.boundary.endMs - xv.DEV.boundary.startMs,
          bv.HOLDOUT.boundary.endMs - bv.DEV.boundary.startMs
        ),
        placed: xv.FULL_24M.limitOrdersPlaced + bv.FULL_24M.limitOrdersPlaced,
        filled: xv.FULL_24M.limitOrdersFilled + bv.FULL_24M.limitOrdersFilled,
      },
    ];

    for (const sp of splitPairs) {
      const m = summarizeTradeStream({
        label: sp.name,
        trades: sp.trades,
        spanMs: sp.spanMs,
        initialEquityUsd: riskEnv.accountEquityUsd,
        riskPct: riskEnv.swingRiskPct,
        limitOrdersPlaced: sp.placed,
        limitOrdersFilled: sp.filled,
      });
      portfolioSections[costKey].push({ split: sp.name, cost: costKey, metrics: m });
    }

    if (costKey === "1.0x") {
      combinedQuarterly1x = buildQuarterlyBreakdown([...xv.fullTrades, ...bv.fullTrades]);
    } else {
      combinedQuarterly1_5x = buildQuarterlyBreakdown([...xv.fullTrades, ...bv.fullTrades]);
    }
  }

  const now = new Date();
  const dateStamp = now.toISOString().slice(0, 10);
  const outName = isDemo
    ? `phase5-demo-dryrun-${dateStamp}.md`
    : `phase5-holdout-lock-${dateStamp}.md`;
  const outPath = path.join(reportsDir, outName);

  const lines: string[] = [];
  lines.push(
    isDemo
      ? "# Finage Desk Phase 5 — Synthetic Dry-Run Validation Report (NON-CANONICAL)"
      : "# Finage Desk Phase 5 — Walk-Forward Stress & Single-Shot HOLDOUT Lock Report"
  );
  lines.push("");
  lines.push(`- **Generated At:** ${now.toISOString()}`);
  lines.push(
    `- **Dataset Mode:** ${isDemo ? "DEMO_SYNTHETIC (NON-CANONICAL DRY-RUN)" : "CANONICAL 2-YEAR FINAGE ARCHIVES"}`
  );
  lines.push(
    `- **Account Equity / Swing Risk:** $${riskEnv.accountEquityUsd.toLocaleString()} / ${riskEnv.swingRiskPct.toFixed(2)}% per trade`
  );
  lines.push(`- **News Calendar Gating:** DISABLED (\`newsEvents: []\`)`);
  lines.push(`- **Total Runtime:** ${Date.now() - startedAt} ms`);
  lines.push("");

  lines.push("## 1. Dataset Integrity");
  lines.push("");
  lines.push("| Instrument | Source | 1m Bars | SHA-256 (16) | First UTC | Last UTC |");
  lines.push("| :--- | :--- | ---: | :--- | :--- | :--- |");
  for (const [inst, d] of datasets.entries()) {
    lines.push(
      `| ${inst} | ${d.source} | ${d.barCount.toLocaleString()} | \`${d.shaShort}\` | ${new Date(d.candles[0].time).toISOString().slice(0, 19)}Z | ${new Date(d.candles[d.candles.length - 1].time).toISOString().slice(0, 19)}Z |`
    );
  }
  lines.push("");

  lines.push("## 2. Automated Phase 5 Verdicts (Frozen Phase 4 Swing Candidates)");
  lines.push("");
  lines.push("| Profile | Verdict | Trigger Rationale | Locked Overrides |");
  lines.push("| :--- | :--- | :--- | :--- |");
  for (const pr of profileResults) {
    lines.push(
      `| ${pr.instrument}:SWING | **${pr.verdict}** | ${pr.verdictReason} | \`${JSON.stringify(pr.lockedOverrides)}\` |`
    );
  }
  lines.push("| XAUUSD:SCALP | **RETIRED** | Retired in Phase 4 (negative OOS expectancy on 5m) | `{}` |");
  lines.push("| BTCUSD:SCALP | **RETIRED** | Retired in Phase 4 (negative expectancy under taker costs) | `{}` |");
  lines.push("");

  lines.push("## 3. Cost Stress Matrix (1.0x / 1.5x / 2.0x) — DEV, VAL, Single-Shot HOLDOUT, Full 24M");
  lines.push("");
  for (const pr of profileResults) {
    lines.push(`### ${pr.instrument}:SWING — ${pr.label}`);
    lines.push("");
    lines.push(
      "| Variant | Split | Cost | Trades | Limit Fill % | WR (Wilson 95% CI) | Exp R | Total Net R | PF | Max DD % | Avg Hold (h) | Trades/Mo |"
    );
    lines.push(
      "| :--- | :--- | :---: | ---: | ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: |"
    );

    for (const variantKey of ["V0_BASELINE", "LOCKED_SWING"] as VariantKey[]) {
      const vLabel = variantKey === "V0_BASELINE" ? "V0 Baseline" : "Locked Swing";
      for (const costMult of COST_MULTIPLIERS) {
        const costKey = `${costMult.toFixed(1)}x`;
        const bundle = pr.variants[variantKey][costKey];
        lines.push(
          fmtMetricsRow(
            vLabel,
            "DEV",
            costKey,
            summarizeSplit(bundle.DEV, riskEnv.accountEquityUsd, riskEnv.swingRiskPct)
          )
        );
        lines.push(
          fmtMetricsRow(
            vLabel,
            "VAL",
            costKey,
            summarizeSplit(bundle.VAL, riskEnv.accountEquityUsd, riskEnv.swingRiskPct)
          )
        );
        lines.push(
          fmtMetricsRow(
            vLabel,
            "**HOLDOUT**",
            costKey,
            summarizeSplit(bundle.HOLDOUT, riskEnv.accountEquityUsd, riskEnv.swingRiskPct)
          )
        );
        lines.push(fmtMetricsRow(vLabel, "Full 24M", costKey, bundle.FULL_24M));
      }
    }
    lines.push("");
  }

  lines.push("## 4. Combined Multi-Asset Portfolio (`XAUUSD:SWING + BTCUSD:SWING`)");
  lines.push("");
  lines.push(
    "| Cost | Split | Trades | Trades/Mo | WR % (Wilson 95%) | Exp R | Total Net R | PF | Compounded Return % | Max DD % | Longest Losing Streak |"
  );
  lines.push(
    "| :---: | :--- | ---: | ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: |"
  );
  for (const costKey of ["1.0x", "1.5x"]) {
    for (const row of portfolioSections[costKey]) {
      const m = row.metrics;
      lines.push(
        `| ${costKey} | ${row.split} | ${m.trades} | ${m.tradesPerMonth.toFixed(2)} | ${m.winRatePct.toFixed(1)}% [${m.wilson95LowPct.toFixed(1)}–${m.wilson95HighPct.toFixed(1)}%] | ${fmtSigned(m.expectancyR)} | ${fmtSigned(m.totalNetR, 2)} | ${m.profitFactor.toFixed(2)} | ${fmtSigned(m.compoundedReturnPct, 2, "%")} | ${m.maxDrawdownPct.toFixed(2)}% | ${m.longestLosingStreak} |`
      );
    }
  }
  lines.push("");

  lines.push("## 5. Calendar Quarter Stability Audit (`DEV + VAL + HOLDOUT`)");
  lines.push("");
  const qMap1x = new Map(combinedQuarterly1x.map((q) => [q.quarter, q]));
  const qMap15x = new Map(combinedQuarterly1_5x.map((q) => [q.quarter, q]));
  const xauQ1x = new Map(xauRes.quarterly1x.map((q) => [q.quarter, q]));
  const btcQ1x = new Map(btcRes.quarterly1x.map((q) => [q.quarter, q]));
  const allQuarters = Array.from(
    new Set([...qMap1x.keys(), ...qMap15x.keys(), ...xauQ1x.keys(), ...btcQ1x.keys()])
  ).sort();

  lines.push(
    "| Quarter | XAU:SWING (1.0x) | BTC:SWING (1.0x) | Combined 1.0x (Tr / WR / Exp / Net R / PF) | Combined 1.5x (Tr / WR / Exp / Net R / PF) |"
  );
  lines.push("| :--- | :--- | :--- | :--- | :--- |");
  for (const q of allQuarters) {
    const x = xauQ1x.get(q);
    const b = btcQ1x.get(q);
    const c1 = qMap1x.get(q);
    const c15 = qMap15x.get(q);
    const fmtQ = (row: QuarterlyRow | undefined) =>
      row
        ? `${row.trades}t / ${row.winRatePct.toFixed(1)}% / ${fmtSigned(row.expectancyR)} / ${fmtSigned(row.totalNetR, 2)} / PF ${row.profitFactor.toFixed(2)}`
        : "0t";
    lines.push(
      `| ${q} | ${x ? `${x.trades}t (${fmtSigned(x.totalNetR, 2)})` : "0t"} | ${b ? `${b.trades}t (${fmtSigned(b.totalNetR, 2)})` : "0t"} | ${fmtQ(c1)} | ${fmtQ(c15)} |`
    );
  }
  lines.push("");

  const jsonPayload = {
    schemaVersion: "1.0.0",
    generatedAtIso: now.toISOString(),
    isDemo,
    canonicalHoldout: !isDemo,
    accountEquityUsd: riskEnv.accountEquityUsd,
    swingRiskPct: riskEnv.swingRiskPct,
    datasets: Array.from(datasets.entries()).map(([instrument, d]) => ({
      instrument,
      source: d.source,
      sha256Short: d.shaShort,
      barCount: d.barCount,
    })),
    profiles: profileResults.map((pr) => ({
      instrument: pr.instrument,
      mode: pr.mode,
      verdict: pr.verdict,
      verdictReason: pr.verdictReason,
      lockedOverrides: pr.lockedOverrides,
      variants: Object.fromEntries(
        Object.entries(pr.variants).map(([vk, byCost]) => [
          vk,
          Object.fromEntries(
            Object.entries(byCost).map(([ck, b]) => [
              ck,
              {
                DEV: summarizeSplit(b.DEV, riskEnv.accountEquityUsd, riskEnv.swingRiskPct),
                VAL: summarizeSplit(b.VAL, riskEnv.accountEquityUsd, riskEnv.swingRiskPct),
                HOLDOUT: summarizeSplit(b.HOLDOUT, riskEnv.accountEquityUsd, riskEnv.swingRiskPct),
                FULL_24M: b.FULL_24M,
              },
            ])
          ),
        ])
      ),
      quarterly1x: pr.quarterly1x,
      quarterly1_5x: pr.quarterly1_5x,
    })),
    combinedPortfolio: portfolioSections,
    combinedQuarterly1x,
    combinedQuarterly1_5x,
  };

  lines.push("## 6. Structured JSON Appendix");
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify(jsonPayload, null, 2));
  lines.push("```");
  lines.push("");

  const md = lines.join("\n");
  fs.writeFileSync(outPath, md, "utf-8");
  console.log(
    `\n[phase5] Saved report -> ${outPath} (${(Buffer.byteLength(md, "utf-8") / 1024).toFixed(1)} KB, ${Date.now() - startedAt} ms)`
  );
}

main();
