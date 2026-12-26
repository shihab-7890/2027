/**
 * Architecture v4 Multi-Playbook Dual-Engine Real Finage Benchmark & Auto-Pruning CLI.
 * Evaluates P1 (TREND_VALUE_PULLBACK), P2 (SESSION_BOS_CONTINUATION), and P3 (RANGE_SWEEP_REVERSION)
 * independently on DEV (first 67%), prunes weak playbooks, picks execution mode purely on DEV,
 * and evaluates single-shot OOS (last 33%, 48h embargo) at 1.0x and 1.5x costs across:
 *   - XAUUSD:SCALP (15m -> 5m)
 *   - BTCUSD:SCALP (15m -> 5m)
 *   - XAUUSD:SWING (1h -> 15m)
 *   - BTCUSD:SWING (1h -> 15m)
 *   - Combined Desk Portfolio (XAU+BTC SCALP, XAU+BTC SWING when both real datasets exist)
 *   - Psychology ON vs OFF impact audit
 *
 * Strictly zero synthetic data substitution: if an instrument has < 10,000 cached bars and
 * FINAGE_API_KEY is unset, it is honestly marked NO_REAL_DATA rather than faking --demo data.
 *
 * Usage:
 *   npm run ablate:v4 -- --days=90
 */
import fs from "node:fs";
import path from "node:path";
import type {
  Candle,
  Instrument,
  PlaybookId,
  StrategyExperimentConfig,
  TradingMode,
} from "../core/types";
import {
  evaluateSplitPartition,
  WARMUP_DAYS_BY_MODE,
  type SplitBoundary,
  type SplitEvaluation,
  type SplitTradeRecord,
} from "../core/validation-splits";
import { ALL_V4_PLAYBOOKS } from "../core/v4-playbook-engine";
import { mergeCanonical1mBars } from "../data/finage-rest";
import { loadPilotCandles1m, MissingFinageKeyError } from "../data/pilot-loader";
import { loadLocalEnv } from "../lib/env";

const PILOT_EMBARGO_MS = 48 * 60 * 60 * 1000;

interface ProfileKeySpec {
  instrument: Instrument;
  mode: TradingMode;
}

const PROFILES: ProfileKeySpec[] = [
  { instrument: "XAUUSD", mode: "SCALP" },
  { instrument: "BTCUSD", mode: "SCALP" },
  { instrument: "XAUUSD", mode: "SWING" },
  { instrument: "BTCUSD", mode: "SWING" },
];

function computePilotBoundaries(firstMs: number, lastMs: number): {
  DEV: SplitBoundary;
  OOS: SplitBoundary;
} {
  const span = Math.max(1, lastMs - firstMs);
  const devEnd = firstMs + Math.floor(span * 0.67);
  const oosStart = Math.min(lastMs, devEnd + PILOT_EMBARGO_MS);
  return {
    DEV: {
      name: "DEV",
      startMs: firstMs,
      endMs: devEnd,
      startIso: new Date(firstMs).toISOString(),
      endIso: new Date(devEnd).toISOString(),
    },
    OOS: {
      name: "VAL",
      startMs: oosStart,
      endMs: lastMs,
      startIso: new Date(oosStart).toISOString(),
      endIso: new Date(lastMs).toISOString(),
    },
  };
}

function calcSubsetMetrics(trades: readonly SplitTradeRecord[]): {
  trades: number;
  wins: number;
  losses: number;
  breakevens: number;
  winRatePct: number;
  expectancyR: number;
  profitFactor: number;
  totalNetR: number;
} {
  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let grossWin = 0;
  let grossLoss = 0;
  for (const t of trades) {
    if (t.outcome === "WIN") {
      wins += 1;
      grossWin += t.netR;
    } else if (t.outcome === "LOSS") {
      losses += 1;
      grossLoss += Math.abs(t.netR);
    } else {
      breakevens += 1;
      if (t.netR >= 0) grossWin += t.netR;
      else grossLoss += Math.abs(t.netR);
    }
  }
  const n = trades.length;
  const totalNetR = grossWin - grossLoss;
  return {
    trades: n,
    wins,
    losses,
    breakevens,
    winRatePct: n > 0 ? Number(((wins / n) * 100).toFixed(1)) : 0,
    expectancyR: n > 0 ? Number((totalNetR / n).toFixed(3)) : 0,
    profitFactor:
      grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 99 : 0,
    totalNetR: Number(totalNetR.toFixed(2)),
  };
}

function splitFillRatePct(ev: SplitEvaluation): number {
  const filled = ev.trades + (ev.openAtRangeEnd ? 1 : 0);
  const actionable = filled + ev.unfilledOrders;
  return actionable > 0 ? Number(((filled / actionable) * 100).toFixed(1)) : 0;
}

function splitSignalsPerDay(ev: SplitEvaluation): number {
  return ev.tradingDays > 0 ? Number((ev.dossiersGenerated / ev.tradingDays).toFixed(2)) : 0;
}

function splitFilledPerDay(ev: SplitEvaluation): number {
  const filled = ev.trades + (ev.openAtRangeEnd ? 1 : 0);
  return ev.tradingDays > 0 ? Number((filled / ev.tradingDays).toFixed(2)) : 0;
}

function computePortfolioMaxDd(
  trades: readonly SplitTradeRecord[],
  riskPct: number
): number {
  const sorted = [...trades].sort((a, b) => a.exitTime - b.exitTime);
  let equity = 10_000;
  let peak = 10_000;
  let maxDd = 0;
  for (const t of sorted) {
    equity += equity * (riskPct / 100) * t.netR;
    if (equity > peak) peak = equity;
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;
  }
  return Number(maxDd.toFixed(2));
}

function combineEvaluations(
  xau: SplitEvaluation,
  btc: SplitEvaluation,
  mode: TradingMode
): {
  signalsPerDay: number;
  filledPerDay: number;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  expectancyR: number;
  profitFactor: number;
  totalNetR: number;
  maxDrawdownPct: number;
  approvedTrades: number;
  approvedWinRatePct: number;
  approvedExpR: number;
} {
  const allTrades = [...xau.tradesList, ...btc.tradesList];
  const m = calcSubsetMetrics(allTrades);
  const appTrades = allTrades.filter(
    (t) => t.setupGrade === "A+" || t.setupGrade === "A"
  );
  const appM = calcSubsetMetrics(appTrades);
  const riskPct = mode === "SCALP" ? 0.25 : 0.5;
  return {
    signalsPerDay: Number((splitSignalsPerDay(xau) + splitSignalsPerDay(btc)).toFixed(2)),
    filledPerDay: Number((splitFilledPerDay(xau) + splitFilledPerDay(btc)).toFixed(2)),
    trades: m.trades,
    wins: m.wins,
    losses: m.losses,
    winRatePct: m.winRatePct,
    expectancyR: m.expectancyR,
    profitFactor: m.profitFactor,
    totalNetR: m.totalNetR,
    maxDrawdownPct: computePortfolioMaxDd(allTrades, riskPct),
    approvedTrades: appM.trades,
    approvedWinRatePct: appM.winRatePct,
    approvedExpR: appM.expectancyR,
  };
}

function parseDaysArg(): number {
  const arg = process.argv.find((a) => a.startsWith("--days="));
  const val = arg ? Number(arg.split("=")[1]) : 90;
  return Number.isFinite(val) && val >= 21 ? Math.round(val) : 90;
}

function baseV4Config(mode: TradingMode): StrategyExperimentConfig {
  return {
    scalpModel: mode === "SCALP" ? "V4_MULTI_PLAYBOOK_5M" : "V4_MULTI_PLAYBOOK_15M",
    entryModel: "HYBRID_CHASE_CAP",
    hybridImpulseAtrThreshold: 1.5,
    limitExpiryTriggerBars: 2,
    targetNetRR: mode === "SCALP" ? 1.35 : 1.6,
    minBarCompleteness: 0.8,
    softOpposingMagnetHandling: true,
    enablePsychologyGuards: true,
    fridayCutoffUtcHour: 17,
  };
}

interface PlaybookAuditRow {
  instrument: Instrument;
  mode: TradingMode;
  playbook: PlaybookId;
  dev1x: SplitEvaluation;
  dev1_5x: SplitEvaluation;
  passed: boolean;
  reason: string;
}

interface WinnerResult {
  instrument: Instrument;
  mode: TradingMode;
  enabledPlaybooks: PlaybookId[];
  pruneNote: string;
  chosenLabel: string;
  overrides: StrategyExperimentConfig;
  dev1x: SplitEvaluation;
  dev1_5x: SplitEvaluation;
  oos1x: SplitEvaluation;
  oos1_5x: SplitEvaluation;
  psychOffOos1x: SplitEvaluation;
  psychOffDev1x: SplitEvaluation;
}

interface InstrumentLoadInfo {
  candles: Candle[];
  sourceLabel: string;
  spanDays: number;
  missingReason: string | null;
}

async function main() {
  loadLocalEnv();
  const days = parseDaysArg();
  if (process.argv.includes("--demo")) {
    throw new Error("ablate:v4 strictly prohibits --demo runs. Use real Finage pilot cache/API.");
  }

  console.log(`\n=== Architecture v4 Multi-Playbook Real ${days}-Day Benchmark ===`);
  const datasets: Record<Instrument, InstrumentLoadInfo> = {
    XAUUSD: { candles: [], sourceLabel: "NONE", spanDays: 0, missingReason: null },
    BTCUSD: { candles: [], sourceLabel: "NONE", spanDays: 0, missingReason: null },
  };

  for (const inst of ["XAUUSD", "BTCUSD"] as const) {
    try {
      const pilot = await loadPilotCandles1m(inst, days);
      const merged = mergeCanonical1mBars([pilot.candles]);
      const firstMs = merged[0].time;
      const lastMs = merged[merged.length - 1].time;
      const spanDays = Number(((lastMs - firstMs) / 86_400_000).toFixed(1));
      const firstIso = new Date(firstMs).toISOString().slice(0, 16);
      const lastIso = new Date(lastMs).toISOString().slice(0, 16);
      datasets[inst] = {
        candles: merged,
        sourceLabel: `${pilot.source} (${spanDays}d span: ${firstIso}Z -> ${lastIso}Z)`,
        spanDays,
        missingReason: null,
      };
      console.log(
        `Loaded ${inst}: ${merged.length.toLocaleString()} real 1m bars (${firstIso}Z -> ${lastIso}Z, ${spanDays}d span) [source=${pilot.source}, chunks=${pilot.chunksReusedFromCache} cache / ${pilot.chunksFetchedFromApi} API]`
      );
    } catch (err) {
      if (err instanceof MissingFinageKeyError) {
        datasets[inst] = {
          candles: [],
          sourceLabel: "NO_REAL_DATA",
          spanDays: 0,
          missingReason: err.message,
        };
        console.warn(`WARNING [${inst}]: ${err.message}`);
      } else {
        throw err;
      }
    }
  }

  if (datasets.XAUUSD.candles.length === 0 && datasets.BTCUSD.candles.length === 0) {
    throw new Error("Neither XAUUSD nor BTCUSD has cached real Finage bars and FINAGE_API_KEY is unset.");
  }

  const playbookRows: PlaybookAuditRow[] = [];
  const winners: WinnerResult[] = [];
  const comparisonRows: {
    instrument: Instrument;
    mode: TradingMode;
    variant: string;
    dev1x: SplitEvaluation;
    oos1x: SplitEvaluation;
  }[] = [];

  for (const { instrument, mode } of PROFILES) {
    const info = datasets[instrument];
    if (info.candles.length === 0) {
      console.log(`\n--- Skipping ${instrument}:${mode} (NO_REAL_DATA: ${info.missingReason}) ---`);
      continue;
    }

    const allCandles1m = info.candles;
    const warmupMs = WARMUP_DAYS_BY_MODE[mode] * 86_400_000;
    const bounds = computePilotBoundaries(
      allCandles1m[0].time + warmupMs,
      allCandles1m[allCandles1m.length - 1].time
    );
    const baseCfg = baseV4Config(mode);

    console.log(
      `\n--- Benchmarking ${instrument}:${mode} (${mode === "SCALP" ? "15m -> 5m" : "1h -> 15m"}) | DEV ${bounds.DEV.startIso.slice(0, 10)}..${bounds.DEV.endIso.slice(0, 10)} | OOS ${bounds.OOS.startIso.slice(0, 10)}..${bounds.OOS.endIso.slice(0, 10)} ---`
    );

    const passingPlaybooks: PlaybookId[] = [];
    const pbScores: { pb: PlaybookId; expR: number; wr: number; trades: number }[] = [];

    for (const pb of ALL_V4_PLAYBOOKS) {
      const cfg: StrategyExperimentConfig = {
        ...baseCfg,
        enabledPlaybooks: [pb],
      };
      const dev1x = evaluateSplitPartition({
        instrument,
        mode,
        allCandles1m,
        boundary: bounds.DEV,
        costMultiplier: 1.0,
        strategyOverrides: cfg,
      });
      const dev1_5x = evaluateSplitPartition({
        instrument,
        mode,
        allCandles1m,
        boundary: bounds.DEV,
        costMultiplier: 1.5,
        strategyOverrides: cfg,
      });

      const passed = dev1x.trades >= 2 && dev1x.winRatePct >= 45 && dev1x.expectancyR > 0;
      const reason =
        dev1x.trades < 2
          ? `PRUNED (low sample ${dev1x.trades}t)`
          : dev1x.winRatePct < 45
            ? `PRUNED (WR ${dev1x.winRatePct}% < 45%)`
            : dev1x.expectancyR <= 0
              ? `PRUNED (Exp ${dev1x.expectancyR.toFixed(3)}R <= 0)`
              : `PASS (WR ${dev1x.winRatePct}%, +${dev1x.expectancyR.toFixed(3)}R)`;

      if (passed) passingPlaybooks.push(pb);
      pbScores.push({ pb, expR: dev1x.expectancyR, wr: dev1x.winRatePct, trades: dev1x.trades });
      playbookRows.push({ instrument, mode, playbook: pb, dev1x, dev1_5x, passed, reason });
      console.log(
        `  [${pb}] DEV 1.0x: ${dev1x.trades}t (${splitFilledPerDay(dev1x)}/d, fill ${splitFillRatePct(dev1x)}%), WR ${dev1x.winRatePct}%, Exp ${dev1x.expectancyR >= 0 ? "+" : ""}${dev1x.expectancyR}R, PF ${dev1x.profitFactor} => ${reason}`
      );
    }

    const allMktCfg: StrategyExperimentConfig = {
      ...baseCfg,
      entryModel: "MARKET_NEXT_OPEN",
      targetNetRR: mode === "SCALP" ? 1.25 : 1.5,
    };
    const allHybCfg: StrategyExperimentConfig = {
      ...baseCfg,
      entryModel: "HYBRID_CHASE_CAP",
      targetNetRR: mode === "SCALP" ? 1.35 : 1.6,
    };
    for (const [label, cfg] of [
      ["V4_ALL_MARKET_1.25R", allMktCfg],
      ["V4_ALL_HYBRID_1.35R", allHybCfg],
    ] as const) {
      comparisonRows.push({
        instrument,
        mode,
        variant: label,
        dev1x: evaluateSplitPartition({
          instrument,
          mode,
          allCandles1m,
          boundary: bounds.DEV,
          costMultiplier: 1.0,
          strategyOverrides: cfg,
        }),
        oos1x: evaluateSplitPartition({
          instrument,
          mode,
          allCandles1m,
          boundary: bounds.OOS,
          costMultiplier: 1.0,
          strategyOverrides: cfg,
        }),
      });
    }

    let finalPlaybooks: PlaybookId[] = passingPlaybooks;
    let pruneNote = `Pruned to DEV winners: [${passingPlaybooks.join(", ")}]`;
    if (finalPlaybooks.length === 0) {
      const relaxed = pbScores
        .filter((x) => x.trades >= 2 && x.wr >= 42 && x.expR > 0)
        .sort((a, b) => b.expR - a.expR);
      if (relaxed.length > 0) {
        finalPlaybooks = relaxed.map((x) => x.pb);
        pruneNote = `Fallback (>=42% WR & Exp>0): [${finalPlaybooks.join(", ")}]`;
      } else {
        const bestSingle = [...pbScores]
          .filter((x) => x.trades > 0)
          .sort((a, b) => b.expR - a.expR)[0];
        finalPlaybooks = bestSingle ? [bestSingle.pb] : ["TREND_VALUE_PULLBACK"];
        pruneNote = `Zero DEV positive-Exp playbooks; best single [${finalPlaybooks.join(", ")}] retained for lab review`;
      }
    }

    const candMarket: { label: string; cfg: StrategyExperimentConfig } = {
      label: "V4_PRUNED_MARKET",
      cfg: {
        ...baseCfg,
        enabledPlaybooks: finalPlaybooks,
        entryModel: "MARKET_NEXT_OPEN",
        targetNetRR: mode === "SCALP" ? 1.25 : 1.5,
      },
    };
    const candHybrid: { label: string; cfg: StrategyExperimentConfig } = {
      label: "V4_PRUNED_HYBRID",
      cfg: {
        ...baseCfg,
        enabledPlaybooks: finalPlaybooks,
        entryModel: "HYBRID_CHASE_CAP",
        targetNetRR: mode === "SCALP" ? 1.35 : 1.6,
      },
    };

    const devMkt = evaluateSplitPartition({
      instrument,
      mode,
      allCandles1m,
      boundary: bounds.DEV,
      costMultiplier: 1.0,
      strategyOverrides: candMarket.cfg,
    });
    const devHyb = evaluateSplitPartition({
      instrument,
      mode,
      allCandles1m,
      boundary: bounds.DEV,
      costMultiplier: 1.0,
      strategyOverrides: candHybrid.cfg,
    });

    const pickMarket =
      devMkt.totalNetR > devHyb.totalNetR && devMkt.winRatePct >= devHyb.winRatePct;
    const chosen = pickMarket ? candMarket : candHybrid;
    const dev1x = pickMarket ? devMkt : devHyb;

    const dev1_5x = evaluateSplitPartition({
      instrument,
      mode,
      allCandles1m,
      boundary: bounds.DEV,
      costMultiplier: 1.5,
      strategyOverrides: chosen.cfg,
    });
    const oos1x = evaluateSplitPartition({
      instrument,
      mode,
      allCandles1m,
      boundary: bounds.OOS,
      costMultiplier: 1.0,
      strategyOverrides: chosen.cfg,
    });
    const oos1_5x = evaluateSplitPartition({
      instrument,
      mode,
      allCandles1m,
      boundary: bounds.OOS,
      costMultiplier: 1.5,
      strategyOverrides: chosen.cfg,
    });

    const psychOffCfg: StrategyExperimentConfig = {
      ...chosen.cfg,
      enablePsychologyGuards: false,
    };
    const psychOffDev1x = evaluateSplitPartition({
      instrument,
      mode,
      allCandles1m,
      boundary: bounds.DEV,
      costMultiplier: 1.0,
      strategyOverrides: psychOffCfg,
    });
    const psychOffOos1x = evaluateSplitPartition({
      instrument,
      mode,
      allCandles1m,
      boundary: bounds.OOS,
      costMultiplier: 1.0,
      strategyOverrides: psychOffCfg,
    });

    winners.push({
      instrument,
      mode,
      enabledPlaybooks: finalPlaybooks,
      pruneNote,
      chosenLabel: chosen.label,
      overrides: chosen.cfg,
      dev1x,
      dev1_5x,
      oos1x,
      oos1_5x,
      psychOffDev1x,
      psychOffOos1x,
    });

    console.log(
      `  [WINNER ${chosen.label}] ${pruneNote}\n    DEV 1.0x: ${dev1x.trades}t (${splitSignalsPerDay(dev1x)} sig/d, ${splitFilledPerDay(dev1x)} fill/d, fill ${splitFillRatePct(dev1x)}%), WR ${dev1x.winRatePct}%, Exp ${dev1x.expectancyR}R, PF ${dev1x.profitFactor}, Net ${dev1x.totalNetR}R\n    OOS 1.0x: ${oos1x.trades}t (${splitSignalsPerDay(oos1x)} sig/d, ${splitFilledPerDay(oos1x)} fill/d, fill ${splitFillRatePct(oos1x)}%), WR ${oos1x.winRatePct}%, Exp ${oos1x.expectancyR}R, PF ${oos1x.profitFactor}, Net ${oos1x.totalNetR}R, DD ${oos1x.maxDrawdownPct}%`
    );
  }

  const xauScalp = winners.find((w) => w.instrument === "XAUUSD" && w.mode === "SCALP");
  const btcScalp = winners.find((w) => w.instrument === "BTCUSD" && w.mode === "SCALP");
  const xauSwing = winners.find((w) => w.instrument === "XAUUSD" && w.mode === "SWING");
  const btcSwing = winners.find((w) => w.instrument === "BTCUSD" && w.mode === "SWING");

  const todayIso = new Date().toISOString().slice(0, 10);
  const reportDir = path.join(process.cwd(), "reports");
  fs.mkdirSync(reportDir, { recursive: true });
  const reportPath = path.join(reportDir, `v4-multi-playbook-${days}d-${todayIso}.md`);

  const lines: string[] = [];
  lines.push(`# Architecture v4 Multi-Playbook Real Finage Benchmark (${todayIso})`);
  lines.push("");
  lines.push(`- **Requested Window:** ${days}d | **XAUUSD:** ${datasets.XAUUSD.sourceLabel} | **BTCUSD:** ${datasets.BTCUSD.sourceLabel}`);
  if (datasets.BTCUSD.missingReason) {
    lines.push(`- **Real-Data Gap Notice (BTCUSD):** ${datasets.BTCUSD.missingReason}`);
  }
  lines.push(`- **Splits:** DEV first 67% | 48h Embargo | OOS final 33% (after causal warmup ${WARMUP_DAYS_BY_MODE.SCALP}d SCALP / ${WARMUP_DAYS_BY_MODE.SWING}d SWING)`);
  lines.push(`- **Timeframes:** \`SCALP\` = \`15m -> 5m\` (\`V4_MULTI_PLAYBOOK_5M\`) | \`SWING\` = \`1h -> 15m\` (\`V4_MULTI_PLAYBOOK_15M\`)`);
  lines.push("");

  lines.push("## 1. Per-Playbook Real Finage Breakdown (DEV @ 1.0x)");
  lines.push("");
  lines.push("| Profile | Playbook | Trades | Filled/Day | Fill% | WR% | Exp R | PF | Net R | Decision |");
  lines.push("| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |");
  for (const r of playbookRows) {
    const e = r.dev1x;
    lines.push(
      `| ${r.instrument}:${r.mode} | ${r.playbook} | ${e.trades} | ${splitFilledPerDay(e).toFixed(2)} | ${splitFillRatePct(e).toFixed(1)}% | ${e.winRatePct.toFixed(1)}% | ${e.expectancyR >= 0 ? "+" : ""}${e.expectancyR.toFixed(3)}R | ${e.profitFactor.toFixed(2)} | ${e.totalNetR >= 0 ? "+" : ""}${e.totalNetR.toFixed(2)}R | ${r.reason} |`
    );
  }
  for (const inst of ["XAUUSD", "BTCUSD"] as const) {
    if (datasets[inst].missingReason) {
      for (const m of ["SCALP", "SWING"] as const) {
        lines.push(`| ${inst}:${m} | ALL_PLAYBOOKS | - | - | - | - | - | - | - | NO_REAL_DATA (FINAGE_API_KEY unset) |`);
      }
    }
  }
  lines.push("");

  lines.push("## 2. Reference Combined Variants vs V4_PRUNED_WINNER (1.0x)");
  lines.push("");
  lines.push("| Profile | Variant | DEV Trades (Fill/d) | DEV WR% | DEV Exp R | DEV PF | OOS Trades (Fill/d) | OOS WR% | OOS Exp R | OOS PF |");
  lines.push("| :--- | :--- | :---: | ---: | ---: | ---: | :---: | ---: | ---: | ---: |");
  for (const c of comparisonRows) {
    lines.push(
      `| ${c.instrument}:${c.mode} | ${c.variant} | ${c.dev1x.trades} (${splitFilledPerDay(c.dev1x).toFixed(2)}) | ${c.dev1x.winRatePct.toFixed(1)}% | ${c.dev1x.expectancyR >= 0 ? "+" : ""}${c.dev1x.expectancyR.toFixed(3)}R | ${c.dev1x.profitFactor.toFixed(2)} | ${c.oos1x.trades} (${splitFilledPerDay(c.oos1x).toFixed(2)}) | ${c.oos1x.winRatePct.toFixed(1)}% | ${c.oos1x.expectancyR >= 0 ? "+" : ""}${c.oos1x.expectancyR.toFixed(3)}R | ${c.oos1x.profitFactor.toFixed(2)} |`
    );
  }
  for (const w of winners) {
    lines.push(
      `| ${w.instrument}:${w.mode} | **${w.chosenLabel}** | ${w.dev1x.trades} (${splitFilledPerDay(w.dev1x).toFixed(2)}) | ${w.dev1x.winRatePct.toFixed(1)}% | ${w.dev1x.expectancyR >= 0 ? "+" : ""}${w.dev1x.expectancyR.toFixed(3)}R | ${w.dev1x.profitFactor.toFixed(2)} | ${w.oos1x.trades} (${splitFilledPerDay(w.oos1x).toFixed(2)}) | ${w.oos1x.winRatePct.toFixed(1)}% | ${w.oos1x.expectancyR >= 0 ? "+" : ""}${w.oos1x.expectancyR.toFixed(3)}R | ${w.oos1x.profitFactor.toFixed(2)} |`
    );
  }
  lines.push("");

  lines.push("## 3. Real V4_PRUNED_WINNER Individual + Combined Desk Portfolio (DEV + OOS @ 1.0x & 1.5x)");
  lines.push("");
  lines.push("| Profile / Portfolio | Split & Cost | Playbooks | Sig/Day | Filled/Day | Fill% | Closed (W/L) | WR% | Exp R | PF | Total R | Max DD% | A+/A Subset |");
  lines.push("| :--- | :--- | :--- | ---: | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | :--- |");
  for (const w of winners) {
    for (const [splitName, ev] of [
      ["DEV 1.0x", w.dev1x],
      ["DEV 1.5x", w.dev1_5x],
      ["OOS 1.0x", w.oos1x],
      ["OOS 1.5x", w.oos1_5x],
    ] as const) {
      const app = calcSubsetMetrics(
        ev.tradesList.filter((t) => t.setupGrade === "A+" || t.setupGrade === "A")
      );
      lines.push(
        `| ${w.instrument}:${w.mode} (${w.chosenLabel}) | ${splitName} | ${w.enabledPlaybooks.join("+")} | ${splitSignalsPerDay(ev).toFixed(2)} | ${splitFilledPerDay(ev).toFixed(2)} | ${splitFillRatePct(ev).toFixed(1)}% | ${ev.trades} (${ev.wins}W/${ev.losses}L) | ${ev.winRatePct.toFixed(1)}% | ${ev.expectancyR >= 0 ? "+" : ""}${ev.expectancyR.toFixed(3)}R | ${ev.profitFactor.toFixed(2)} | ${ev.totalNetR >= 0 ? "+" : ""}${ev.totalNetR.toFixed(2)}R | ${ev.maxDrawdownPct.toFixed(2)}% | ${app.trades}t • ${app.winRatePct.toFixed(1)}% WR • ${app.expectancyR >= 0 ? "+" : ""}${app.expectancyR.toFixed(3)}R |`
      );
    }
  }
  if (xauScalp && btcScalp) {
    for (const [label, c] of [
      ["XAU+BTC SCALP (DEV 1.0x)", combineEvaluations(xauScalp.dev1x, btcScalp.dev1x, "SCALP")],
      ["XAU+BTC SCALP (OOS 1.0x)", combineEvaluations(xauScalp.oos1x, btcScalp.oos1x, "SCALP")],
      ["XAU+BTC SCALP (OOS 1.5x)", combineEvaluations(xauScalp.oos1_5x, btcScalp.oos1_5x, "SCALP")],
    ] as const) {
      lines.push(
        `| **${label}** | Portfolio | Pruned Winners | ${c.signalsPerDay.toFixed(2)} | ${c.filledPerDay.toFixed(2)} | - | ${c.trades} (${c.wins}W/${c.losses}L) | ${c.winRatePct.toFixed(1)}% | ${c.expectancyR >= 0 ? "+" : ""}${c.expectancyR.toFixed(3)}R | ${c.profitFactor.toFixed(2)} | ${c.totalNetR >= 0 ? "+" : ""}${c.totalNetR.toFixed(2)}R | ${c.maxDrawdownPct.toFixed(2)}% | ${c.approvedTrades}t • ${c.approvedWinRatePct.toFixed(1)}% WR • ${c.approvedExpR >= 0 ? "+" : ""}${c.approvedExpR.toFixed(3)}R |`
      );
    }
  }
  if (xauSwing && btcSwing) {
    for (const [label, c] of [
      ["XAU+BTC SWING (DEV 1.0x)", combineEvaluations(xauSwing.dev1x, btcSwing.dev1x, "SWING")],
      ["XAU+BTC SWING (OOS 1.0x)", combineEvaluations(xauSwing.oos1x, btcSwing.oos1x, "SWING")],
      ["XAU+BTC SWING (OOS 1.5x)", combineEvaluations(xauSwing.oos1_5x, btcSwing.oos1_5x, "SWING")],
    ] as const) {
      lines.push(
        `| **${label}** | Portfolio | Pruned Winners | ${c.signalsPerDay.toFixed(2)} | ${c.filledPerDay.toFixed(2)} | - | ${c.trades} (${c.wins}W/${c.losses}L) | ${c.winRatePct.toFixed(1)}% | ${c.expectancyR >= 0 ? "+" : ""}${c.expectancyR.toFixed(3)}R | ${c.profitFactor.toFixed(2)} | ${c.totalNetR >= 0 ? "+" : ""}${c.totalNetR.toFixed(2)}R | ${c.maxDrawdownPct.toFixed(2)}% | ${c.approvedTrades}t • ${c.approvedWinRatePct.toFixed(1)}% WR • ${c.approvedExpR >= 0 ? "+" : ""}${c.approvedExpR.toFixed(3)}R |`
      );
    }
  }
  lines.push("");

  lines.push("## 4. Psychology ON vs OFF Impact Table (V4_PRUNED_WINNER @ 1.0x)");
  lines.push("");
  lines.push("| Profile | Split | Psych ON (Trades / WR% / Exp R / Total R / DD%) | Psych OFF (Trades / WR% / Exp R / Total R / DD%) | Blocked Setups |");
  lines.push("| :--- | :--- | :--- | :--- | ---: |");
  for (const w of winners) {
    for (const [splitLabel, onEv, offEv] of [
      ["DEV 1.0x", w.dev1x, w.psychOffDev1x],
      ["OOS 1.0x", w.oos1x, w.psychOffOos1x],
    ] as const) {
      lines.push(
        `| ${w.instrument}:${w.mode} | ${splitLabel} | ${onEv.trades}t / ${onEv.winRatePct.toFixed(1)}% / ${onEv.expectancyR >= 0 ? "+" : ""}${onEv.expectancyR.toFixed(3)}R / ${onEv.totalNetR >= 0 ? "+" : ""}${onEv.totalNetR.toFixed(2)}R / ${onEv.maxDrawdownPct.toFixed(2)}% | ${offEv.trades}t / ${offEv.winRatePct.toFixed(1)}% / ${offEv.expectancyR >= 0 ? "+" : ""}${offEv.expectancyR.toFixed(3)}R / ${offEv.totalNetR >= 0 ? "+" : ""}${offEv.totalNetR.toFixed(2)}R / ${offEv.maxDrawdownPct.toFixed(2)}% | ${onEv.totalPsychBlocked} |`
      );
    }
  }
  lines.push("");

  lines.push("## 5. Locked V4_PRUNED_WINNER JSON Overrides");
  lines.push("```json");
  lines.push(
    JSON.stringify(
      winners.map((w) => ({
        key: `${w.instrument}:${w.mode}`,
        chosenVariant: w.chosenLabel,
        pruneNote: w.pruneNote,
        oos1x: {
          trades: w.oos1x.trades,
          winRatePct: w.oos1x.winRatePct,
          expectancyR: w.oos1x.expectancyR,
          profitFactor: w.oos1x.profitFactor,
          totalNetR: w.oos1x.totalNetR,
          maxDrawdownPct: w.oos1x.maxDrawdownPct,
        },
        overrides: w.overrides,
      })),
      null,
      2
    )
  );
  lines.push("```");

  const mdContent = lines.join("\n");
  fs.writeFileSync(reportPath, mdContent, "utf8");
  console.log(`\nSaved benchmark report -> ${reportPath}\n`);
  console.log(mdContent);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
