/**
 * Lightweight, zero-dependency automated verification suite for finage-desk-nextjs.
 * Usage: npm run verify
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runFastBacktest } from "../src/core/backtest-runner";
import { scoreTradeConviction } from "../src/core/conviction";
import { StrategyEngine } from "../src/core/engine";
import { evaluateHighWr15mSetup } from "../src/core/high-wr-engine";
import { computeEmaSeries, estimateRoundTripCost } from "../src/core/indicators";
import { MagnetMap } from "../src/core/magnets";
import {
  getProductionProfile,
  PHASE4_LOCKED_SWING_OVERRIDES,
  PRODUCTION_PROFILES,
  resolveScalpProfile,
} from "../src/core/production-profiles";
import { DeskPsychologyTracker } from "../src/core/psychology-guard";
import {
  classifyExecutionRegime,
  evaluateV4MultiPlaybookSetup,
} from "../src/core/v4-playbook-engine";
import { analyzeMergedCandlesStartToEnd, computeSignalPhysics } from "../src/core/range-analyzer";
import { evaluateRegimeGate, isXauMarketClosedUtc } from "../src/core/regime-gate";
import {
  buildDeepReportCsv,
  buildDeepReportJson,
  buildDeepReportMarkdown,
} from "../src/core/report-builder";
import { isBarQualityAcceptable, MtfRingAggregator } from "../src/core/ring-buffer";
import {
  computeSetupGrade,
  evaluateTrendPullbackFvg,
  resolveReversalOverrides,
} from "../src/core/scalp-v2";
import {
  detectLiquiditySweep,
  evaluateDisplacementConfirmation,
} from "../src/core/sweep-trigger";
import {
  DEFAULT_COSTS,
  MODE_PROFILES,
  TF_MS,
  type Candle,
  type Instrument,
  type MagnetLevel,
  type PendingSweep,
  type SplitMetrics,
  type StrategyExperimentConfig,
  type Timeframe,
  type TradeDossier,
  type TradingMode,
} from "../src/core/types";
import {
  computeWilson95,
  EMBARGO_MS,
  runEmbargoedValidationSuite,
} from "../src/core/validation-splits";
import { generateRealisticDemoCandles } from "../src/data/demo-generator";
import {
  buildDynamicFinageChunks,
  buildMissingDayChunks,
  fetchMergedFinageRange,
  getAggEndpoint,
  mergeCanonical1mBars,
  shiftIsoDateDays,
} from "../src/data/finage-rest";
import { ThinDeskStore } from "../src/db/store";

function checkFiniteMetrics(label: string, m: SplitMetrics): void {
  const fields: (keyof SplitMetrics)[] = [
    "trades",
    "wins",
    "losses",
    "winRatePct",
    "expectancyR",
    "profitFactor",
    "maxDrawdownPct",
    "netReturnPct",
    "finalEquityUsd",
  ];
  for (const k of fields) {
    const val = m[k];
    if (typeof val === "number") {
      assert.ok(Number.isFinite(val), `${label}.${k} must be finite, got ${val}`);
    }
  }
}

function testCorePurity(): void {
  const coreDir = path.join(process.cwd(), "src", "core");
  const files = fs.readdirSync(coreDir).filter((f) => f.endsWith(".ts"));
  assert.ok(files.includes("range-analyzer.ts"), "range-analyzer.ts must exist inside src/core/");
  assert.ok(files.includes("report-builder.ts"), "report-builder.ts must exist inside src/core/");
  assert.ok(files.includes("validation-splits.ts"), "validation-splits.ts must exist inside src/core/");
  assert.ok(files.includes("production-profiles.ts"), "production-profiles.ts must exist inside src/core/");
  assert.ok(files.includes("scalp-v2.ts"), "scalp-v2.ts must exist inside src/core/");
  assert.ok(files.includes("conviction.ts"), "conviction.ts must exist inside src/core/");
  assert.ok(files.includes("high-wr-engine.ts"), "high-wr-engine.ts must exist inside src/core/");
  assert.ok(files.includes("psychology-guard.ts"), "psychology-guard.ts must exist inside src/core/");
  assert.ok(files.includes("v4-playbook-engine.ts"), "v4-playbook-engine.ts must exist inside src/core/");
  assert.ok(files.length >= 17, `Expected >=17 core files, found ${files.length}`);

  const forbidden: { label: string; pattern: RegExp }[] = [
    { label: "next/ import", pattern: /from\s+["']next\// },
    { label: "react import", pattern: /from\s+["']react["']/ },
    { label: "better-sqlite3 import", pattern: /from\s+["']better-sqlite3["']/ },
    { label: "ws import", pattern: /from\s+["']ws["']/ },
    { label: "node: import", pattern: /from\s+["']node:/ },
    { label: "fetch() call", pattern: /\bfetch\s*\(/ },
    { label: "process.env access", pattern: /\bprocess\.env\b/ },
  ];

  for (const file of files) {
    const content = fs.readFileSync(path.join(coreDir, file), "utf-8");
    for (const rule of forbidden) {
      assert.ok(
        !rule.pattern.test(content),
        `Core purity violation in src/core/${file}: found ${rule.label}`
      );
    }
  }
  console.log(`PASS [1/10] Core Purity Scan (${files.length} files clean, incl. range-analyzer.ts & report-builder.ts)`);
}

function testDynamicFiveDayChunkPlanner(): void {
  const verifyContiguous = (startIso: string, endIso: string, expectedCounts: number[]) => {
    const chunks = buildDynamicFinageChunks(startIso, endIso, 5);
    assert.deepEqual(
      chunks.map((c) => c.days),
      expectedCounts,
      `Chunk lengths mismatch for ${startIso}..${endIso}`
    );
    assert.equal(chunks[0].from, startIso, "First chunk must start at startIso");
    assert.equal(chunks[chunks.length - 1].to, endIso, "Last chunk must end at endIso");
    for (let i = 0; i < chunks.length; i++) {
      assert.ok(chunks[i].days >= 1 && chunks[i].days <= 5, "Chunk must be 1..5 days");
      if (i > 0) {
        const expectedNextFrom = shiftIsoDateDays(chunks[i - 1].to, 1);
        assert.equal(
          chunks[i].from,
          expectedNextFrom,
          "Chunks must be strictly contiguous with zero overlap and zero skipped days"
        );
      }
    }
  };

  verifyContiguous("2026-12-01", "2026-12-03", [3]); // 3d -> 1 chunk
  verifyContiguous("2026-12-01", "2026-12-05", [5]); // 5d -> 1 chunk
  verifyContiguous("2026-12-01", "2026-12-06", [5, 1]); // 6d -> 2 chunks
  verifyContiguous("2026-12-01", "2026-12-12", [5, 5, 2]); // 12d -> 3 chunks
  verifyContiguous("2026-12-01", "2026-12-14", [5, 5, 4]); // 14d -> 3 chunks
  verifyContiguous("2026-12-01", "2026-12-30", [5, 5, 5, 5, 5, 5]); // 30d -> 6 chunks

  // Reject invalid calendar dates and reversed ranges
  assert.equal(buildDynamicFinageChunks("2026-02-31", "2026-03-05", 5).length, 0);
  assert.equal(buildDynamicFinageChunks("2026-12-10", "2026-12-01", 5).length, 0);

  console.log("PASS [2/10] Dynamic <=5-Day Chunk Planner (3d/5d/6d/12d/14d/30d contiguous & valid)");
}

async function testMultiChunkMergeAndDedup(): Promise<void> {
  const base = Date.UTC(2026, 11, 1, 10, 0, 0);
  const currentMinuteUtc = base + 10 * 60_000;

  const chunkA: Candle[] = [
    { time: base + 120_000, open: 2652, high: 2654, low: 2651, close: 2653, volume: 10 },
    { time: base / 1000, open: 2650, high: 2652, low: 2649, close: 2651, volume: 12 }, // seconds epoch!
    { time: base + 60_000, open: 2651, high: 2649, low: 2650, close: 2651, volume: 5 }, // invalid high < low
  ];
  const chunkB: Candle[] = [
    { time: base + 120_000, open: 2652, high: 2655, low: 2651, close: 2654, volume: 20 }, // duplicate overlap
    { time: base + 180_000, open: 2654, high: 2656, low: 2653, close: Number.NaN, volume: 10 }, // NaN close
    { time: base + 240_000, open: 2654, high: 2656, low: 2653, close: 2655, volume: 15 },
  ];
  const chunkC: Candle[] = [
    { time: base + 60_000, open: 2651, high: 2653, low: 2650, close: 2652, volume: 11 }, // valid fill for +60s
    { time: currentMinuteUtc, open: 2660, high: 2661, low: 2659, close: 2660, volume: 99 }, // open minute!
    { time: currentMinuteUtc + 60_000, open: 2661, high: 2662, low: 2660, close: 2661, volume: 99 }, // future!
  ];

  const merged = mergeCanonical1mBars([chunkA, chunkB, chunkC], currentMinuteUtc);
  assert.deepEqual(
    merged.map((b) => b.time),
    [base, base + 60_000, base + 120_000, base + 240_000],
    "Merged output must be unique, strictly ascending, and strip malformed/open bars"
  );
  assert.equal(merged[2].close, 2654, "Later overlapping chunk should cleanly replace duplicate epoch");

  // Also test fetchMergedFinageRange with mock chunk fetcher (3 chunks, 1 cached, 1 failed)
  let apiCalls = 0;
  const mockResult = await fetchMergedFinageRange({
    instrument: "BTCUSD",
    warmupStartIso: "2026-12-01",
    analysisStartIso: "2026-12-05",
    endIso: "2026-12-12",
    apiKey: "TEST_KEY",
    pacingMs: 0,
    retryBaseMs: 0,
    nowMs: Date.parse("2026-12-20T12:00:00Z"),
    getCachedRange: (fromMs) => {
      if (fromMs === Date.parse("2026-12-01T00:00:00Z")) {
        // Complete coverage for 5d BTC chunk (7000 / 7200 = 97.2%, spanning all 5 UTC days)
        return Array.from({ length: 7000 }, (_, i) => ({
          time: fromMs + i * 60_000,
          open: 95000,
          high: 95100,
          low: 94900,
          close: 95050,
          volume: 10,
        }));
      }
      return [];
    },
    chunkFetcher: async (_inst, from) => {
      apiCalls += 1;
      if (from === "2026-12-11") {
        throw new Error("Simulated transient HTTP 503");
      }
      const start = Date.parse(`${from}T00:00:00Z`);
      return [
        { time: start, open: 95100, high: 95200, low: 95000, close: 95150, volume: 12 },
        { time: start + 60_000, open: 95150, high: 95250, low: 95050, close: 95200, volume: 14 },
      ];
    },
  });

  assert.equal(mockResult.fetchReport.totalChunks, 3);
  assert.equal(mockResult.fetchReport.chunksReusedFromCache, 1);
  assert.equal(mockResult.fetchReport.chunksFetchedFromApi, 1);
  assert.deepEqual(mockResult.fetchReport.failedChunks, ["2026-12-11..2026-12-12"]);
  assert.equal(apiCalls, 4, "1 success chunk + 3 retry attempts on failing chunk = 4 calls");
  console.log(
    `PASS [3/10] Multi-Chunk Merge, Dedup & Cache-First Retry (merged=${mockResult.fetchReport.totalMerged1mBars}, api=1, cache=1, failed=1)`
  );
}

function testStartToEndAnalysisAndWarmupIsolation(): void {
  const fullEndMs = Date.UTC(2026, 11, 20, 23, 59, 0);
  const full = generateRealisticDemoCandles("XAUUSD", 15, fullEndMs); // single deterministic path
  const prefix = full.slice(0, full.length - 500);
  const analysisEndMs = prefix[prefix.length - 1].time;
  const analysisStartMs = full[0].time + 4 * 86_400_000; // 4d warmup + ~10.6d eval

  const res = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: prefix,
    analysisStartMs,
    analysisEndMs,
  });

  const eligiblePrefixCount = prefix.filter((b) => !isXauMarketClosedUtc(b.time, b)).length;
  assert.equal(
    res.analysisStats.warmupBarsProcessed + res.analysisStats.evaluationBarsProcessed,
    eligiblePrefixCount,
    "warmupBarsProcessed + evaluationBarsProcessed must equal eligible open-market bars"
  );
  assert.ok(res.analysisStats.warmupBarsProcessed > 1000, "Expected warmup bars before analysisStartMs");
  assert.ok(res.analysisStats.evaluationBarsProcessed > 5000, "Expected evaluation bars inside ~10d window");

  for (const sig of res.signals) {
    assert.ok(
      sig.triggerCandleTime >= analysisStartMs,
      `Signal leaked from warmup window: ${sig.triggerCandleTime} < ${analysisStartMs}`
    );
  }

  // Full 10-day chart candle coverage (NOT truncated to 500 bars on 5m / 15m!)
  assert.ok(
    res.chartCandlesByTf["5m"].length > 500,
    `Expected >500 5m chart bars over 10 days, got ${res.chartCandlesByTf["5m"].length}`
  );
  assert.ok(
    res.chartCandlesByTf["15m"].length > 500,
    `Expected >500 15m chart bars over 10 days, got ${res.chartCandlesByTf["15m"].length}`
  );

  // Prefix invariance through range analyzer: append +500 future bars from the SAME deterministic path
  const resExtended = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: full,
    analysisStartMs,
    analysisEndMs: full[full.length - 1].time,
  });
  const origIds = res.signals.map((s) => JSON.stringify(s));
  const extSubset = resExtended.signals
    .filter((s) => s.triggerCandleTime <= analysisEndMs)
    .map((s) => JSON.stringify(s));
  assert.deepEqual(
    origIds,
    extSubset,
    "Range analyzer signals must remain byte-identical when +500 future bars are appended"
  );

  console.log(
    `PASS [4/10] Start-to-End Analysis, Warmup Isolation & Full Chart Coverage (warmup=${res.analysisStats.warmupBarsProcessed}, eval=${res.analysisStats.evaluationBarsProcessed}, 5m=${res.chartCandlesByTf["5m"].length}, 15m=${res.chartCandlesByTf["15m"].length}, signals=${res.signals.length})`
  );
}

function testRingBufferBoundsAndGaps(): void {
  const agg = new MtfRingAggregator(500);
  const start = Date.UTC(2026, 5, 1, 0, 0, 0);

  let gapped5mCount = 0;
  let gapped15mCount = 0;

  for (let i = 0; i < 1200; i++) {
    if (i === 102 || i === 103) continue;
    const bar: Candle = {
      time: start + i * 60_000,
      open: 2600 + i * 0.1,
      high: 2601 + i * 0.1,
      low: 2599 + i * 0.1,
      close: 2600.5 + i * 0.1,
      volume: i === 50 ? Number.NaN : 100,
    };
    const { closed } = agg.ingest1m(bar);
    if (closed["5m"]?.hasGap) gapped5mCount += 1;
    if (closed["15m"]?.hasGap) gapped15mCount += 1;
  }

  const beforeLen = agg.getCandles("1m").length;
  agg.ingest1m({ time: start + 1199 * 60_000, open: 1, high: 2, low: 0, close: 1, volume: 1 });
  agg.ingest1m({ time: start + 1205 * 60_000, open: 10, high: 5, low: 12, close: 8, volume: 1 });
  assert.equal(agg.getCandles("1m").length, beforeLen, "Duplicate/invalid bars must be rejected");

  const tfs: Timeframe[] = ["1m", "5m", "15m", "1h", "4h", "1d"];
  for (const tf of tfs) {
    assert.ok(agg.getCandles(tf).length <= 500, `${tf} buffer exceeded 500 bars`);
  }

  assert.ok(gapped5mCount >= 1, "Expected at least one gapped 5m candle");
  assert.ok(gapped15mCount >= 1, "Expected at least one gapped 15m candle");
  console.log(
    `PASS [5/10] Ring Buffer Bounds & Gap Integrity (1m=${agg.getCandles("1m").length}<=500, gapped5m=${gapped5mCount}, gapped15m=${gapped15mCount})`
  );
}

function testSameTickArmConfirmGuard(): void {
  const base = Date.UTC(2026, 5, 1, 0, 0, 0);
  const fakeMagnet: MagnetLevel = {
    id: "XAUUSD_ASIA_HIGH_TEST",
    instrument: "XAUUSD",
    kind: "ASIA_HIGH",
    side: "HIGH",
    price: 2655,
    createdAt: base,
    mitigated: false,
  };
  const setupCandles: Candle[] = Array.from({ length: 22 }, (_, i) => {
    const t = base + i * 15 * 60_000;
    const isLast = i === 21;
    return {
      time: t,
      open: isLast ? 2654 : 2650,
      high: isLast ? 2658 : 2652,
      low: isLast ? 2648 : 2648,
      close: isLast ? 2649 : 2650.5,
      volume: 100,
    };
  });
  const triggerCandles: Candle[] = Array.from({ length: 10 }, (_, i) => ({
    time: base + (21 * 15 + i * 5) * 60_000,
    open: 2652,
    high: 2656,
    low: 2648,
    close: 2649,
    volume: 100,
  }));

  const sweep = detectLiquiditySweep(
    "XAUUSD",
    MODE_PROFILES.SCALP,
    setupCandles,
    triggerCandles,
    [fakeMagnet]
  );
  assert.ok(sweep !== null, "Expected synthetic sweep to arm");
  const lastSetupBar = setupCandles[setupCandles.length - 1];
  assert.equal(sweep.armedCloseTime, lastSetupBar.time + 15 * 60_000);
  assert.ok(sweep.armedCloseTime > lastSetupBar.time);

  const engine2 = new StrategyEngine({
    instrument: "XAUUSD",
    mode: "SCALP",
    regimeConfig: { enforceSessions: false },
  });
  const warmBars = generateRealisticDemoCandles("XAUUSD", 5, Date.UTC(2026, 5, 10, 7, 14, 0));
  for (const b of warmBars) {
    const prevPending = engine2.getSnapshot().pendingSweep;
    const d = engine2.onClosed1mCandle(b);
    if (d) {
      assert.ok(prevPending !== null, "Dossier cannot confirm without a pre-existing armed sweep");
      assert.ok(d.triggerCandleTime >= prevPending.armedCloseTime);
    }
  }
  console.log("PASS [6/10] Same-Tick Arm+Confirm Guard verified");
}

function testBacktestPhysicsAndReconciliation(): void {
  const combos: [Instrument, TradingMode][] = [
    ["XAUUSD", "SCALP"],
    ["XAUUSD", "SWING"],
    ["BTCUSD", "SCALP"],
    ["BTCUSD", "SWING"],
  ];

  const stressSummary: string[] = [];

  for (const [instrument, mode] of combos) {
    const candles = generateRealisticDemoCandles(instrument, 90, Date.UTC(2026, 11, 20, 0, 0, 0));
    const r1 = runFastBacktest({ instrument, mode, candles1m: candles, costMultiplier: 1.0 });
    const r2 = runFastBacktest({ instrument, mode, candles1m: candles, costMultiplier: 2.0 });

    for (const [tag, res] of [
      [`${instrument}/${mode}@1x`, r1],
      [`${instrument}/${mode}@2x`, r2],
    ] as const) {
      checkFiniteMetrics(`${tag}.overall`, res.overall);
      checkFiniteMetrics(`${tag}.inSample`, res.inSample);
      checkFiniteMetrics(`${tag}.outOfSample`, res.outOfSample);

      const rhs =
        res.overall.trades +
        res.unfilledOrders +
        res.skippedWhileBusy +
        (res.openAtRangeEnd ? 1 : 0);
      assert.equal(res.dossiersGenerated, rhs, `Reconciliation mismatch for ${tag}`);
    }

    const runRaw = (mult: number) => {
      const base =
        instrument === "XAUUSD"
          ? { spread: 0.3 * mult, commissionPerUnit: 0.07 * mult, slippagePerSide: 0.1 * mult }
          : {
              spread: 12.0 * mult,
              feePctPerSide: 0.0006 * mult,
              slippagePctPerSide: 0.0003 * mult,
            };
      const eng = new StrategyEngine({ instrument, mode, costModel: base });
      const map = new Map<string, TradeDossier>();
      for (const b of candles) {
        const d = eng.onClosed1mCandle(b);
        if (d) map.set(d.id, d);
      }
      return map;
    };
    const m1 = runRaw(1.0);
    const m2 = runRaw(2.0);
    let matchedCount = 0;
    for (const [id, d1] of m1.entries()) {
      const d2 = m2.get(id);
      if (d2 && d1.targetLabel === d2.targetLabel) {
        matchedCount += 1;
        if (d1.targetLabel.startsWith("Capped 2.5R")) {
          assert.ok(Math.abs(d2.takeProfit - d2.intendedEntry) > Math.abs(d1.takeProfit - d1.intendedEntry));
        } else {
          assert.ok(d2.netRR < d1.netRR);
        }
      }
    }

    if (r1.dossiersGenerated > 0) {
      assert.ok(
        r2.overall.expectancyR < r1.overall.expectancyR ||
          r2.dossiersGenerated < r1.dossiersGenerated ||
          r2.overall.trades < r1.overall.trades ||
          matchedCount > 0,
        `Cost stress 2x did not degrade ${instrument}/${mode}`
      );
    }

    stressSummary.push(
      `${instrument}/${mode}: 1x(dos=${r1.dossiersGenerated}, tr=${r1.overall.trades}, exp=${r1.overall.expectancyR}R) -> 2x(dos=${r2.dossiersGenerated}, tr=${r2.overall.trades}, exp=${r2.overall.expectancyR}R) [matched=${matchedCount}]`
    );
  }

  console.log("PASS [7/10] Backtest Physics, Cost Stress & Exact Reconciliation:");
  for (const line of stressSummary) console.log(`    - ${line}`);
}

function testSqliteStorePersistence(): void {
  const tmpFile = path.join(os.tmpdir(), `finage-verify-${Date.now()}.sqlite`);
  const store = new ThinDeskStore(tmpFile);

  try {
    const t0 = Date.UTC(2026, 11, 20, 10, 0, 0);
    store.upsertCandles("XAUUSD", [
      { time: t0, open: 2650, high: 2652, low: 2649, close: 2651, volume: 120 },
      { time: t0 + 60_000, open: 2651, high: 2653, low: 2650, close: 2652, volume: 150 },
    ]);
    assert.equal(store.getCachedCandles("XAUUSD", 10).length, 2);
    assert.equal(store.getCachedCandlesInRange("XAUUSD", t0, t0 + 60_000).length, 2);

    const sampleDossier: TradeDossier = {
      id: "DOS_TEST_1",
      createdAt: t0,
      instrument: "XAUUSD",
      mode: "SCALP",
      direction: "LONG",
      setupTimeframe: "15m",
      triggerTimeframe: "5m",
      magnetSwept: "ASIA_LOW (2648.00)",
      magnetPrice: 2648,
      htfBias: "BULLISH_DRAW",
      session: "LONDON_OPEN",
      atrRatio: 1.2,
      intendedEntry: 2651,
      stopLoss: 2647,
      takeProfit: 2660,
      targetLabel: "PDH (2660.00)",
      liveSpread: 0.3,
      estimatedRoundTripCost: 0.57,
      grossRR: 2.25,
      netRR: 2.1,
      riskPct: 0.25,
      triggerCandleTime: t0,
      notes: ["Test dossier"],
      decision: "PENDING",
      outcome: "OPEN",
    };

    store.saveDossier(sampleDossier);
    assert.equal(store.updateDecision(sampleDossier.id, "APPROVED", "Clean sweep")?.decision, "APPROVED");
    const won = store.updateOutcome(sampleDossier.id, "WIN", 2.1);
    assert.equal(won?.outcome, "WIN");
    assert.equal(won?.realizedR, 2.1);

    const stats = store.getJournalStats();
    assert.equal(stats.totalDossiers, 1);
    assert.equal(stats.approvedCount, 1);
    assert.equal(stats.humanApprovedClosed.wins, 1);
    assert.equal(stats.humanApprovedClosed.totalR, 2.1);

    // Attempt to overwrite settled WIN with VETOED — MUST be ignored
    const afterVetoAttempt = store.updateDecision(sampleDossier.id, "VETOED", "Should not clobber");
    assert.equal(afterVetoAttempt?.decision, "APPROVED");
    assert.equal(afterVetoAttempt?.outcome, "WIN");

    // Re-save same dossier ID with freshly computed math — MUST update SL/TP/entry/netRR while preserving human fields
    const updatedMath: TradeDossier = {
      ...sampleDossier,
      intendedEntry: 2652.5,
      stopLoss: 2648.25,
      takeProfit: 2662.75,
      netRR: 2.22,
      decision: "PENDING",
      outcome: "OPEN",
    };
    store.saveDossier(updatedMath);
    const synced = store.getDossierById(sampleDossier.id);
    assert.equal(synced?.intendedEntry, 2652.5, "Fresh intendedEntry must sync to SQLite");
    assert.equal(synced?.stopLoss, 2648.25, "Fresh stopLoss must sync to SQLite");
    assert.equal(synced?.takeProfit, 2662.75, "Fresh takeProfit must sync to SQLite");
    assert.equal(synced?.netRR, 2.22, "Fresh netRR must sync to SQLite");
    assert.equal(synced?.decision, "APPROVED", "Human decision must be preserved on resync");
    assert.equal(synced?.outcome, "WIN", "Human outcome must be preserved on resync");
    assert.equal(synced?.realizedR, 2.1, "Human realizedR must be preserved on resync");

    console.log("PASS [8/10] SQLite Store Persistence, Fresh-Math Sync & Settled-Trade Protection");
  } finally {
    store.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const f = `${tmpFile}${suffix}`;
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  }
}

function testDeepDiagnosticReport(): void {
  const fullEndMs = Date.UTC(2026, 11, 20, 23, 59, 0);
  const full = generateRealisticDemoCandles("XAUUSD", 30, fullEndMs);
  const analysisStartMs = full[0].time + 4 * 86_400_000;

  const res = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: full,
    analysisStartMs,
    analysisEndMs: fullEndMs,
  });

  const confirmedCount = res.candidates.filter((c) => c.status === "CONFIRMED_SIGNAL").length;
  assert.equal(
    confirmedCount,
    res.signals.length,
    `CONFIRMED_SIGNAL candidates (${confirmedCount}) must match emitted signals (${res.signals.length})`
  );
  assert.ok(
    res.candidates.length > res.signals.length,
    `Expected rejected/expired/blocked sweep telemetry beyond confirmed signals (candidates=${res.candidates.length}, signals=${res.signals.length})`
  );
  for (const c of res.candidates) {
    assert.ok(c.reasonDetail.trim().length > 0, `Candidate ${c.id} missing reasonDetail`);
    assert.ok(c.resolvedAt >= analysisStartMs && c.resolvedAt <= fullEndMs);
  }
  for (const p of res.signalPhysics) {
    assert.ok(Number.isFinite(p.mfeR) && p.mfeR >= 0, `Invalid mfeR for ${p.dossierId}: ${p.mfeR}`);
    assert.ok(Number.isFinite(p.maeR) && p.maeR >= 0, `Invalid maeR for ${p.dossierId}: ${p.maeR}`);
    const dossier = res.signals.find((s) => s.id === p.dossierId)!;
    if (p.fillTime !== null) {
      const confirmCloseTime = dossier.triggerCandleTime + TF_MS[dossier.triggerTimeframe];
      assert.ok(
        p.fillTime >= confirmCloseTime,
        `Fill lookahead detected for ${p.dossierId}: fillTime ${p.fillTime} < confirmCloseTime ${confirmCloseTime}`
      );
    }
    if (p.simStatus === "WIN") {
      assert.equal(
        p.exitPrice,
        Number(dossier.takeProfit.toFixed(2)),
        `Non-gapped WIN ${p.dossierId} exit ${p.exitPrice} != TP ${dossier.takeProfit}`
      );
    } else if (p.simStatus === "LOSS" && !p.gappedThroughStop) {
      assert.equal(
        p.exitPrice,
        Number(dossier.stopLoss.toFixed(2)),
        `Non-gapped LOSS ${p.dossierId} exit ${p.exitPrice} != SL ${dossier.stopLoss}`
      );
    }
  }
  assert.equal(res.analysisStats.blockedByNews, 0, "News blackout gating must stay disabled");
  assert.ok(res.dataQuality.evalBars1m === res.analysisStats.evaluationBarsProcessed);
  assert.ok(
    res.dataQuality.eligibleMinutes !== undefined &&
      res.dataQuality.evalBars1m + res.dataQuality.missingMinutes <= res.dataQuality.eligibleMinutes,
    `Gap math invariant violated: eval=${res.dataQuality.evalBars1m} + missing=${res.dataQuality.missingMinutes} > eligible=${res.dataQuality.eligibleMinutes}`
  );

  const reportInput = {
    instrument: "XAUUSD" as const,
    mode: "SCALP" as const,
    sourceUsed: "DEMO_SIMULATION" as const,
    fetchedAt: fullEndMs,
    durationMs: 250,
    liveSpread: 0.3,
    fetchReport: {
      totalChunks: 6,
      chunksFetchedFromApi: 0,
      chunksReusedFromCache: 6,
      failedChunks: [],
      warmupStartIso: new Date(full[0].time).toISOString().slice(0, 10),
      analysisStartIso: new Date(analysisStartMs).toISOString().slice(0, 10),
      analysisEndIso: new Date(fullEndMs).toISOString().slice(0, 10),
      totalMerged1mBars: full.length,
      fetchDurationMs: 50,
    },
    analysisStats: res.analysisStats,
    dataQuality: res.dataQuality,
    snapshot: res.snapshot,
    signals: res.signals,
    candidates: res.candidates,
    signalPhysics: res.signalPhysics,
    generatedAt: fullEndMs,
  };

  const jsonReport = buildDeepReportJson(reportInput);
  const md = buildDeepReportMarkdown(reportInput);
  const csv = buildDeepReportCsv(reportInput);
  assert.ok(md.includes("## 1. Automated Strategy-Improvement Bottlenecks"));
  assert.ok(md.includes("## 1B. Performance Breakdowns"));
  assert.ok(md.includes("## 3. Sweep Candidate Funnel & Rejection Audit"));
  assert.ok(md.includes("**All Signals Physics (Raw):**"));
  assert.ok(md.includes("**All Signals Physics (Ex-Outage >60m):**"));
  assert.ok(md.includes("**Approved Signals Only Physics:**"));
  if (res.signals.length > 0) {
    assert.ok(md.includes("### 4B. Complete Per-Trade Audit Log"));
  }
  assert.ok(md.includes("## 7. Structured JSON Appendix"));

  const csvLines = csv.trim().split("\n");
  assert.equal(csvLines.length, res.signals.length + 1, "CSV must contain header + 1 row per signal");
  assert.ok(csvLines[0].includes("fill_price") && csvLines[0].includes("conviction_score") && csvLines[0].includes("sim_status"));

  const jsonBlock = md.match(/```json\n([\s\S]+?)\n```/);
  assert.ok(jsonBlock && jsonBlock[1], "Embedded JSON appendix missing");
  const parsed = JSON.parse(jsonBlock[1]);
  assert.equal(parsed.schemaVersion, jsonReport.schemaVersion);
  assert.equal(parsed.signals.length, res.signals.length);
  assert.equal(
    parsed.rejectedOrBlockedCandidates.length,
    res.candidates.length - confirmedCount
  );
  assert.ok(parsed.portfolioSummary, "portfolioSummary must exist in JSON report");
  assert.ok(parsed.approvedPortfolioSummary, "approvedPortfolioSummary must exist in JSON report");
  assert.ok(parsed.breakdowns?.byGrade && parsed.breakdowns?.byDecision, "breakdowns must exist in JSON report");

  console.log(
    `PASS [9/10] Deep Diagnostic Report, Zero Lookahead & SL/TP Parity (signals=${res.signals.length}, closed=${parsed.portfolioSummary.closedTrades}, skippedBusy=${parsed.portfolioSummary.skippedWhileBusy}, mdBytes=${md.length})`
  );
}

function testP0RegressionGuards(): void {
  // (a) XAUUSD weekend/rollover stripping + gap invariant
  const friOpen = Date.UTC(2026, 11, 18, 21, 30, 0); // Friday 21:30 UTC (normal open)
  const friRolloverFlat = Date.UTC(2026, 11, 18, 21, 45, 0); // Friday 21:45 flat print
  const friClosed = Date.UTC(2026, 11, 18, 22, 10, 0); // Friday >= 22:00 closed
  const satFlat = Date.UTC(2026, 11, 19, 12, 0, 0); // Saturday closed
  const sunFlat = Date.UTC(2026, 11, 20, 14, 0, 0); // Sunday < 22:00 closed
  const sunOpen = Date.UTC(2026, 11, 20, 22, 5, 0); // Sunday >= 22:00 open

  const rawWithWeekend: Candle[] = [
    { time: friOpen, open: 2650, high: 2651, low: 2649, close: 2650.5, volume: 10 },
    { time: friRolloverFlat, open: 2650.5, high: 2650.5, low: 2650.5, close: 2650.5, volume: 0 },
    { time: friClosed, open: 2650.5, high: 2650.5, low: 2650.5, close: 2650.5, volume: 0 },
    { time: satFlat, open: 2650.5, high: 2650.5, low: 2650.5, close: 2650.5, volume: 0 },
    { time: sunFlat, open: 2650.5, high: 2650.5, low: 2650.5, close: 2650.5, volume: 0 },
    { time: sunOpen, open: 2651, high: 2652, low: 2650, close: 2651.5, volume: 12 },
  ];
  const mergedXau = mergeCanonical1mBars([rawWithWeekend], sunOpen + 600_000, "XAUUSD");
  assert.deepEqual(
    mergedXau.map((b) => b.time),
    [friOpen, sunOpen],
    "XAUUSD canonical merge must strip flat rollover and weekend bars"
  );

  // Feed weekend-polluted XAUUSD directly into analyzeMergedCandlesStartToEnd (simulating stale SQLite cache)
  const pollutedStart = Date.UTC(2026, 11, 18, 0, 0, 0);
  const pollutedEnd = Date.UTC(2026, 11, 21, 18, 0, 0);
  const baseDemo = generateRealisticDemoCandles("XAUUSD", 10, pollutedEnd);
  const injected: Candle[] = [
    ...baseDemo,
    ...Array.from({ length: 120 }, (_, i) => ({
      time: Date.UTC(2026, 11, 19, 8, 0, 0) + i * 60_000,
      open: 2650,
      high: 2650,
      low: 2650,
      close: 2650,
      volume: 0,
    })),
  ].sort((a, b) => a.time - b.time);

  const xauAnalysis = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: injected,
    analysisStartMs: pollutedStart,
    analysisEndMs: pollutedEnd,
  });
  assert.equal(
    xauAnalysis.candidates.filter((c) => c.reasonDetail.includes("XAU_WEEKEND_CLOSED")).length,
    0,
    "Zero XAU_WEEKEND_CLOSED candidates should appear once closed-market bars are filtered"
  );
  for (const tf of ["1m", "5m", "15m", "1h"] as Timeframe[]) {
    for (const c of xauAnalysis.chartCandlesByTf[tf]) {
      if (tf === "1m") {
        assert.ok(!isXauMarketClosedUtc(c.time, c), `Weekend 1m bar leaked into chart buffer: ${c.time}`);
      }
    }
  }
  assert.ok(
    xauAnalysis.dataQuality.eligibleMinutes !== undefined &&
      xauAnalysis.dataQuality.evalBars1m + xauAnalysis.dataQuality.missingMinutes <=
        xauAnalysis.dataQuality.eligibleMinutes,
    "XAUUSD weekend-injected gap invariant must hold"
  );

  // (b) Manual news-calendar blocking must be disabled even if newsEvents are passed
  const sampleCtx: Candle[] = Array.from({ length: 80 }, (_, i) => ({
    time: Date.UTC(2026, 11, 21, 0, 0, 0) + i * 3_600_000,
    open: 2650 + i * 0.1,
    high: 2655 + i * 0.1,
    low: 2648 + i * 0.1,
    close: 2652 + i * 0.1,
    volume: 100,
  }));
  const testTime = Date.UTC(2026, 11, 21, 13, 30, 0);
  const reg = evaluateRegimeGate("XAUUSD", testTime, sampleCtx, {
    newsEvents: [{ name: "FAKE_NFP", utcMs: testTime + 60_000 }],
    newsBufferMinutes: 30,
    minAtrRatio: 0.72,
    maxAtrRatio: 2.85,
    enforceSessions: true,
  });
  assert.equal(reg.inNewsBlackout, false, "News blackout gating must remain disabled");
  assert.ok(!reg.reason.includes("NEWS_BLACKOUT"), "Regime reason must not be NEWS_BLACKOUT");

  // (c) Co-located magnet dedup & paired mitigation
  const mm = new MagnetMap("XAUUSD");
  const tDay = Date.UTC(2026, 11, 20, 0, 0, 0);
  mm.onDailyClose({ time: tDay, open: 2650, high: 2670, low: 2640, close: 2660, volume: 100 });
  // Create H4_SWING_LOW at exact same price 2640 (confirmed pivot at index 2 of 5 bars)
  const h4Bars: Candle[] = [
    { time: tDay + 0 * 4 * 3_600_000, open: 2660, high: 2665, low: 2648, close: 2652, volume: 10 },
    { time: tDay + 1 * 4 * 3_600_000, open: 2652, high: 2656, low: 2644, close: 2646, volume: 10 },
    { time: tDay + 2 * 4 * 3_600_000, open: 2646, high: 2650, low: 2640, close: 2649, volume: 10 },
    { time: tDay + 3 * 4 * 3_600_000, open: 2649, high: 2655, low: 2645, close: 2654, volume: 10 },
    { time: tDay + 4 * 4 * 3_600_000, open: 2654, high: 2660, low: 2648, close: 2658, volume: 10 },
  ];
  mm.on4hClose(h4Bars);
  const rawLows = mm.getActiveMagnets(2650, 0).filter((m) => m.side === "LOW");
  assert.equal(rawLows.length, 2, "Expected both PDL and H4_SWING_LOW before dedup");
  const dedupedLows = mm.getActiveMagnets(2650, 0.5).filter((m) => m.side === "LOW");
  assert.equal(dedupedLows.length, 1, "Co-located LOW magnets must collapse to 1");
  assert.equal(dedupedLows[0].kind, "PDL", "PDL priority must beat H4_SWING_LOW");
  mm.markMitigated(dedupedLows[0].id, 0.5);
  assert.equal(
    mm.getActiveMagnets(2650, 0).filter((m) => m.side === "LOW").length,
    0,
    "Mitigating PDL must also mitigate its co-located H4_SWING_LOW twin"
  );

  // (d) Slot-5 expiry MUST take precedence over sweepExtreme invalidation
  const armedAt = Date.UTC(2026, 11, 21, 7, 0, 0);
  const armedCloseTime = armedAt + TF_MS["15m"]; // 07:15
  const pending: PendingSweep = {
    id: "SWP_SLOT5_TEST",
    instrument: "XAUUSD",
    mode: "SCALP",
    direction: "LONG",
    magnet: dedupedLows[0],
    sweepExtreme: 2640,
    shiftLevel: 2645,
    armedAt,
    armedCloseTime,
    expiresAfterTriggerBars: 4,
    triggerBarsElapsed: 4,
    lastEvaluatedTriggerTime: armedCloseTime + 3 * TF_MS["5m"],
    setupAtr: 3,
  };
  const slot5Time = armedCloseTime + 4 * TF_MS["5m"]; // elapsedSlots = 5 > 4
  const slot5TriggerBars: Candle[] = [
    {
      time: slot5Time,
      open: 2642,
      high: 2643,
      low: 2638, // breaks sweepExtreme 2640 on slot 5!
      close: 2639,
      volume: 10,
    },
  ];
  const slot5Res = evaluateDisplacementConfirmation({
    pending,
    profile: MODE_PROFILES.SCALP,
    triggerCandles: slot5TriggerBars,
    activeMagnets: [],
    bias: "NEUTRAL_RANGE",
    regime: reg,
    costs: DEFAULT_COSTS.XAUUSD,
  });
  assert.equal(
    slot5Res.status,
    "EXPIRED",
    "Slot-5 bar breaking sweepExtreme must resolve as EXPIRED"
  );
  assert.equal(
    slot5Res.terminalStatus,
    "EXPIRED_NO_DISPLACEMENT",
    "Slot-5 bar breaking sweepExtreme must have terminalStatus EXPIRED_NO_DISPLACEMENT"
  );

  // (e) Single active concurrent position overlap skip in computeSignalPhysics
  const s1Time = Date.UTC(2026, 11, 21, 8, 0, 0);
  const s2Time = s1Time + 5 * 60_000;
  const sig1: TradeDossier = {
    id: "SIG_OVERLAP_1",
    createdAt: s1Time,
    instrument: "XAUUSD",
    mode: "SCALP",
    direction: "LONG",
    setupTimeframe: "15m",
    triggerTimeframe: "5m",
    magnetSwept: "ASIA_LOW (2648)",
    magnetPrice: 2648,
    htfBias: "BULLISH_DRAW",
    session: "LONDON_OPEN",
    atrRatio: 1.0,
    intendedEntry: 2650,
    stopLoss: 2646,
    takeProfit: 2660,
    targetLabel: "PDH (2660)",
    liveSpread: 0.3,
    estimatedRoundTripCost: 0.57,
    grossRR: 2.5,
    netRR: 2.06,
    riskPct: 0.25,
    triggerCandleTime: s1Time,
    notes: [],
    decision: "PENDING",
    outcome: "OPEN",
  };
  const sig2: TradeDossier = {
    ...sig1,
    id: "SIG_OVERLAP_2",
    createdAt: s2Time,
    triggerCandleTime: s2Time,
  };
  const simBars: Candle[] = Array.from({ length: 30 }, (_, i) => ({
    time: s1Time + i * 60_000,
    open: 2650,
    high: i === 20 ? 2661 : 2652,
    low: 2649,
    close: 2651,
    volume: 10,
  }));
  const physics = computeSignalPhysics(
    "XAUUSD",
    "SCALP",
    [sig1, sig2],
    simBars,
    s1Time + 30 * 60_000,
    DEFAULT_COSTS.XAUUSD
  );
  assert.equal(physics[0].fillTime, s1Time + 300_000, "sig1 must fill strictly at confirmCloseTime");
  assert.equal(physics[0].simStatus, "WIN");
  assert.equal(physics[0].exitPrice, 2660);
  assert.equal(physics[1].simStatus, "SKIPPED_WHILE_BUSY", "sig2 must be marked SKIPPED_WHILE_BUSY while sig1 is open");
  assert.equal(physics[1].overlapSkipped, true);

  console.log(
    "PASS [10/11] P0 Regression Guards (weekend strip, gap invariant, news disabled, magnet dedup, slot-5 expiry, overlap skip)"
  );
}

function testEmbargoedValidationSplits(): void {
  const endMs = Date.UTC(2026, 11, 20, 0, 0, 0);
  const candles = generateRealisticDemoCandles("XAUUSD", 90, endMs);

  // Run with HOLDOUT revealed strictly inside unit test to validate all 3 boundaries
  const res = runEmbargoedValidationSuite({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: candles,
    costMultiplier: 1.0,
    includeHoldout: true,
  });

  const { DEV, VAL, HOLDOUT } = res.boundaries;
  assert.ok(
    DEV.endMs + EMBARGO_MS <= VAL.startMs,
    `DEV->VAL embargo violated: ${DEV.endMs} + ${EMBARGO_MS} > ${VAL.startMs}`
  );
  assert.ok(
    VAL.endMs + EMBARGO_MS <= HOLDOUT.startMs,
    `VAL->HOLDOUT embargo violated: ${VAL.endMs} + ${EMBARGO_MS} > ${HOLDOUT.startMs}`
  );

  // Wilson CI sanity checks
  const w0 = computeWilson95(0, 0);
  assert.deepEqual(w0, { lowPct: 0, highPct: 0 });
  const wHalf = computeWilson95(50, 100);
  assert.ok(wHalf.lowPct > 35 && wHalf.lowPct < 50 && wHalf.highPct > 50 && wHalf.highPct < 65);

  const seenSignalTimes = new Set<number>();
  for (const ev of [res.splits.DEV, res.splits.VAL, res.splits.HOLDOUT!]) {
    // Reconciliation invariant
    const rhs =
      ev.trades +
      ev.unfilledOrders +
      ev.skippedWhileBusy +
      (ev.openAtRangeEnd ? 1 : 0);
    assert.equal(ev.dossiersGenerated, rhs, `Reconciliation mismatch in split ${ev.split}`);

    // Wilson bounds invariant
    assert.ok(
      ev.wilson95LowPct >= 0 &&
        ev.wilson95LowPct <= ev.winRatePct &&
        ev.winRatePct <= ev.wilson95HighPct &&
        ev.wilson95HighPct <= 100,
      `Invalid Wilson CI in ${ev.split}: [${ev.wilson95LowPct}, ${ev.winRatePct}, ${ev.wilson95HighPct}]`
    );

    // Zero warmup leakage & zero overlap across splits
    for (const tr of ev.tradesList) {
      assert.ok(
        tr.signalTime >= ev.boundary.startMs && tr.signalTime <= ev.boundary.endMs,
        `Signal leaked outside ${ev.split}: ${tr.signalTime}`
      );
      assert.ok(!seenSignalTimes.has(tr.signalTime), `Duplicate signal across splits: ${tr.signalTime}`);
      seenSignalTimes.add(tr.signalTime);
    }
  }

  // Default run MUST keep HOLDOUT sealed (null)
  const sealed = runEmbargoedValidationSuite({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: candles,
    costMultiplier: 1.0,
  });
  assert.equal(sealed.splits.HOLDOUT, null, "HOLDOUT must remain sealed by default");
  assert.equal(sealed.holdoutRevealed, false);

  console.log(
    `PASS [11/11] Embargoed 50/25/25 Validation Splits (72h embargo, DEV=${res.splits.DEV.trades}t, VAL=${res.splits.VAL.trades}t, HOLDOUT=${res.splits.HOLDOUT!.trades}t, powerOk=${res.samplePowerOk})`
  );
}

function testInclusiveFinageEndDateAndGapResume(): void {
  const xauUrl = getAggEndpoint("XAUUSD", "2025-09-06", "2025-09-10", "KEY");
  const btcUrl = getAggEndpoint("BTCUSD", "2025-09-06", "2025-09-10", "KEY");
  assert.ok(
    xauUrl.includes("/agg/forex/XAUUSD/1/minute/2025-09-06/2025-09-11"),
    `Expected XAUUSD inclusive +1 end date, got ${xauUrl}`
  );
  assert.ok(
    btcUrl.includes("/agg/crypto/BTCUSD/1/minute/2025-09-06/2025-09-11"),
    `Expected BTCUSD inclusive +1 end date, got ${btcUrl}`
  );

  // Simulate 4 full BTCUSD days + 1 bar on the 5th day (5,761 bars — previously bypassed old >=5000 resume check!)
  const bars: Candle[] = [];
  const start = Date.parse("2025-09-06T00:00:00Z");
  for (let m = 0; m < 4 * 1440 + 1; m++) {
    const t = start + m * 60_000;
    bars.push({ time: t, open: 100, high: 101, low: 99, close: 100.5, volume: 1 });
  }
  const plan = buildMissingDayChunks({
    instrument: "BTCUSD",
    startIso: "2025-09-06",
    endIso: "2025-09-10",
    existingBars: bars,
    todayUtcIso: "2025-12-01",
    maxDaysPerChunk: 5,
  });
  assert.equal(plan.skippedDays, 4, `Expected 4 complete days skipped, got ${plan.skippedDays}`);
  assert.deepEqual(plan.chunks, [{ from: "2025-09-10", to: "2025-09-10", days: 1 }]);

  console.log(
    "PASS [12/12] Inclusive Finage End-Date (+1d) & Per-Day Gap Resume (5,761/7,200 hole caught)"
  );
}

function testPhase3ExperimentFlags(): void {
  const endMs = Date.UTC(2026, 11, 20, 0, 0, 0);
  const candles = generateRealisticDemoCandles("XAUUSD", 45, endMs);

  // 1. Zero default drift: undefined vs {} vs explicit defaults must produce byte-identical validation results
  const baseSuite = runEmbargoedValidationSuite({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: candles,
    costMultiplier: 1.0,
  });
  const emptySuite = runEmbargoedValidationSuite({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: candles,
    costMultiplier: 1.0,
    strategyOverrides: {},
  });
  const explicitDefaultOverrides: StrategyExperimentConfig = {
    maxTargetRROverride: 4.0,
    farTargetCapR: 2.5,
    minNetRROverride: 1.8,
    blockNeutralRange: false,
    requireHtfAligned: false,
    excludeUtcHours: [],
    requireHtfAlignedUtcHours: [],
    minBarCompleteness: 1.0,
    minBodyRatio: 0.55,
    minBodyAtrMult: 0.7,
    entryModel: "MARKET_NEXT_OPEN",
    allowTwoBarShift: false,
    tightShiftAnchor: false,
    sweepWickBufferAtr: 0,
  };
  const explicitDefaultSuite = runEmbargoedValidationSuite({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: candles,
    costMultiplier: 1.0,
    strategyOverrides: explicitDefaultOverrides,
  });

  assert.equal(
    JSON.stringify(baseSuite),
    JSON.stringify(emptySuite),
    "Empty strategyOverrides {} drifted from baseline"
  );
  assert.equal(
    JSON.stringify(baseSuite),
    JSON.stringify(explicitDefaultSuite),
    "Explicit baseline defaults in StrategyExperimentConfig drifted from baseline"
  );

  // 2. minBarCompleteness: 0.80 admits 4/5 with final minute present, rejects missingFinalMinute & 3/5
  const agg = new MtfRingAggregator(50);
  const t0 = Date.UTC(2026, 5, 1, 0, 0, 0);
  // Bucket 1 (00:00-00:04): missing minute 00:01 (4/5 = 0.80, final minute 00:04 present)
  let bucket1: Candle | undefined;
  for (const m of [0, 2, 3, 4]) {
    const res = agg.ingest1m({
      time: t0 + m * 60_000,
      open: 2600,
      high: 2602,
      low: 2599,
      close: 2601,
      volume: 10,
    });
    if (res.closed["5m"]) bucket1 = res.closed["5m"];
  }
  assert.ok(bucket1 && bucket1.hasGap === true, "4/5 bucket must still set binary hasGap=true");
  assert.equal(isBarQualityAcceptable(bucket1, 1.0), false);
  assert.equal(isBarQualityAcceptable(bucket1, 0.8), true);

  // Bucket 2 (00:05-00:09): missing final minute 00:09 (4/5, closes late on 00:10 arrival)
  for (const m of [5, 6, 7, 8]) {
    agg.ingest1m({ time: t0 + m * 60_000, open: 2601, high: 2603, low: 2600, close: 2602, volume: 10 });
  }
  const lateClose = agg.ingest1m({
    time: t0 + 10 * 60_000,
    open: 2602,
    high: 2604,
    low: 2601,
    close: 2603,
    volume: 10,
  });
  assert.ok(lateClose.closed["5m"], "Late close expected when next bucket begins");
  assert.equal(lateClose.closed["5m"]!.missingFinalMinute, true);
  assert.equal(isBarQualityAcceptable(lateClose.closed["5m"]!, 0.8), false);

  // 3. excludeUtcHours blocks specified UTC hours cleanly via Layer 1 RegimeGate
  const warmCtx: Candle[] = Array.from({ length: 60 }, (_, idx) => ({
    time: Date.UTC(2026, 5, 1, 7, 0, 0) + idx * 3_600_000,
    open: 2650,
    high: 2655,
    low: 2645,
    close: 2652,
    volume: 100,
  }));
  const hr13 = Date.UTC(2026, 5, 1, 13, 15, 0);
  assert.equal(
    evaluateRegimeGate("XAUUSD", hr13, warmCtx, {
      newsEvents: [],
      newsBufferMinutes: 30,
      minAtrRatio: 0.72,
      maxAtrRatio: 2.85,
      enforceSessions: true,
      excludeUtcHours: [13, 14],
    }).allowed,
    false
  );

  // 4. requireHtfAligned removes non-aligned trades; excludeUtcHours removes trades in [13, 14]
  const alignedSuite = runEmbargoedValidationSuite({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: candles,
    costMultiplier: 1.0,
    strategyOverrides: { requireHtfAligned: true },
  });
  for (const tr of alignedSuite.splits.DEV.tradesList) {
    assert.ok(
      (tr.direction === "LONG" && tr.htfBias === "BULLISH_DRAW") ||
        (tr.direction === "SHORT" && tr.htfBias === "BEARISH_DRAW"),
      `requireHtfAligned leaked unaligned trade: ${tr.direction} vs ${tr.htfBias}`
    );
  }

  console.log(
    `PASS [13/14] Phase 3 StrategyExperimentConfig (zero default drift verified, minBarCompleteness/excludeUtcHours/requireHtfAligned OK)`
  );
}

function testPhase4EntryMechanics(): void {
  // 1. Limit-fill anti-lookahead & missed-move cancellation in computeSignalPhysics
  const tSignal = Date.UTC(2026, 11, 21, 8, 0, 0); // 5m trigger bar opening 08:00, closing 08:05
  const confirmClose = tSignal + TF_MS["5m"]; // 08:05
  const baseLimitDossier: TradeDossier = {
    id: "DOS_LIMIT_TEST",
    createdAt: tSignal,
    instrument: "XAUUSD",
    mode: "SCALP",
    direction: "LONG",
    setupTimeframe: "15m",
    triggerTimeframe: "5m",
    magnetSwept: "ASIA_LOW (2648.00)",
    magnetPrice: 2648,
    htfBias: "BULLISH_DRAW",
    session: "LONDON_OPEN",
    atrRatio: 1.1,
    intendedEntry: 2650,
    stopLoss: 2645,
    takeProfit: 2662,
    targetLabel: "PDH (2662.00)",
    liveSpread: 0.3,
    estimatedRoundTripCost: 0.47,
    grossRR: 2.4,
    netRR: 2.09,
    riskPct: 0.25,
    triggerCandleTime: tSignal,
    notes: [],
    decision: "PENDING",
    outcome: "OPEN",
    entryType: "LIMIT",
    limitExpiryMinutes: 15,
  };

  // (a) Bar touches BOTH limitPrice (2650) AND takeProfit (2662) on fill bar: must NOT claim same-bar WIN!
  const barsSameBarWinBlocked: Candle[] = [
    { time: confirmClose, open: 2652, high: 2663, low: 2649.5, close: 2660, volume: 10 }, // fills limit, touches TP same bar
    { time: confirmClose + 60_000, open: 2660, high: 2660.5, low: 2658, close: 2659, volume: 10 }, // does NOT hit TP
  ];
  const resBlocked = computeSignalPhysics(
    "XAUUSD",
    "SCALP",
    [baseLimitDossier],
    barsSameBarWinBlocked,
    confirmClose + 120_000,
    DEFAULT_COSTS.XAUUSD
  );
  assert.notEqual(
    resBlocked[0].simStatus,
    "WIN",
    "Limit fill bar touching both limitPrice and takeProfit MUST NOT close as same-bar WIN"
  );
  assert.equal(resBlocked[0].simStatus, "OPEN_AT_END");
  assert.equal(resBlocked[0].fillTime, confirmClose);

  // (b) Bar touches BOTH limitPrice (2650) AND stopLoss (2645): MUST close as immediate LOSS
  const barsSameBarLoss: Candle[] = [
    { time: confirmClose, open: 2652, high: 2653, low: 2644.5, close: 2646, volume: 10 },
  ];
  const resLoss = computeSignalPhysics(
    "XAUUSD",
    "SCALP",
    [baseLimitDossier],
    barsSameBarLoss,
    confirmClose + 120_000,
    DEFAULT_COSTS.XAUUSD
  );
  assert.equal(resLoss[0].simStatus, "LOSS", "Limit fill bar hitting SL must close as immediate LOSS");
  assert.equal(resLoss[0].exitTime, confirmClose);
  assert.equal(resLoss[0].netR, -1);

  // (c) Bar hits takeProfit WITHOUT touching limitPrice: must cancel as UNFILLED
  const barsMissedMove: Candle[] = [
    { time: confirmClose, open: 2654, high: 2663, low: 2653, close: 2662, volume: 10 }, // hits TP 2662, never touched 2650
    { time: confirmClose + 60_000, open: 2662, high: 2662, low: 2649, close: 2650, volume: 10 }, // later pullback must NOT fill cancelled order!
  ];
  const resMissed = computeSignalPhysics(
    "XAUUSD",
    "SCALP",
    [baseLimitDossier],
    barsMissedMove,
    confirmClose + 120_000,
    DEFAULT_COSTS.XAUUSD
  );
  assert.equal(resMissed[0].simStatus, "UNFILLED", "Runaway move hitting TP without touching limit must cancel order");

  // 2. Two-bar cumulative displacement shift (0.55 ATR + 0.55 ATR)
  const armedAt = Date.UTC(2026, 11, 21, 7, 0, 0);
  const armedCloseTime = armedAt + TF_MS["15m"]; // 07:15
  const trigStart = armedCloseTime - 16 * TF_MS["5m"];
  const trigBars: Candle[] = Array.from({ length: 16 }, (_, i) => ({
    time: trigStart + i * TF_MS["5m"],
    open: 2649.5,
    high: 2650.8,
    low: 2648.8, // range ~ 2.0 => triggerAtr ~ 2.0
    close: 2649.2,
    volume: 10,
  }));
  // Slot 1 (07:15) & Slot 2 (07:20): each 0.55 ATR body (1.1 pts), combined 2.2 pts (~1.1 ATR), bodyRatio ~0.95
  trigBars.push({
    time: armedCloseTime,
    open: 2649.0,
    high: 2650.2,
    low: 2649.0,
    close: 2650.1,
    volume: 10,
  });
  trigBars.push({
    time: armedCloseTime + TF_MS["5m"],
    open: 2650.1,
    high: 2651.3,
    low: 2650.0,
    close: 2651.2,
    volume: 10,
  });

  const testMagnetLow: MagnetLevel = {
    id: "XAUUSD_ASIA_LOW_2BAR",
    instrument: "XAUUSD",
    kind: "ASIA_LOW",
    side: "LOW",
    price: 2648.5,
    createdAt: armedAt - 60_000,
    mitigated: false,
  };
  const testMagnetHigh: MagnetLevel = {
    id: "XAUUSD_PDH_2BAR",
    instrument: "XAUUSD",
    kind: "PDH",
    side: "HIGH",
    price: 2665.0,
    createdAt: armedAt - 60_000,
    mitigated: false,
  };
  const dummyRegime = evaluateRegimeGate("XAUUSD", armedCloseTime + TF_MS["5m"], Array.from({ length: 60 }, (_, i) => ({
    time: armedAt - (60 - i) * 3_600_000,
    open: 2650,
    high: 2654,
    low: 2648,
    close: 2651,
    volume: 50,
  })), {
    newsEvents: [],
    newsBufferMinutes: 30,
    minAtrRatio: 0.72,
    maxAtrRatio: 2.85,
    enforceSessions: true,
  });

  const pendingOff: PendingSweep = {
    id: "SWP_2BAR_TEST",
    instrument: "XAUUSD",
    mode: "SCALP",
    direction: "LONG",
    magnet: testMagnetLow,
    sweepExtreme: 2648.0,
    shiftLevel: 2650.5,
    armedAt,
    armedCloseTime,
    expiresAfterTriggerBars: 4,
    triggerBarsElapsed: 1,
    lastEvaluatedTriggerTime: armedCloseTime,
    setupAtr: 3.0,
  };
  const twoBarOffRes = evaluateDisplacementConfirmation({
    pending: { ...pendingOff },
    profile: MODE_PROFILES.SCALP,
    triggerCandles: trigBars,
    activeMagnets: [testMagnetHigh],
    bias: "BULLISH_DRAW",
    regime: dummyRegime,
    costs: DEFAULT_COSTS.XAUUSD,
    strategyOverrides: { allowTwoBarShift: false },
  });
  assert.equal(twoBarOffRes.status, "WAITING", "Two 0.55 ATR bars must stay WAITING when allowTwoBarShift=false");

  const twoBarOnRes = evaluateDisplacementConfirmation({
    pending: { ...pendingOff },
    profile: MODE_PROFILES.SCALP,
    triggerCandles: trigBars,
    activeMagnets: [testMagnetHigh],
    bias: "BULLISH_DRAW",
    regime: dummyRegime,
    costs: DEFAULT_COSTS.XAUUSD,
    strategyOverrides: { allowTwoBarShift: true, entryModel: "LIMIT_BODY_MIDPOINT" },
  });
  assert.equal(twoBarOnRes.status, "CONFIRMED", "Two consecutive 0.55 ATR bars must confirm when allowTwoBarShift=true");
  assert.equal(twoBarOnRes.dossier.entryType, "LIMIT");
  assert.equal(twoBarOnRes.dossier.limitExpiryMinutes, 15);
  assert.equal(twoBarOnRes.dossier.intendedEntry, 2650.1, "2-bar LIMIT_BODY_MIDPOINT must average [prevBar.open=2649.0, bar.close=2651.2]");

  // 3. Backtest reconciliation with LIMIT_BODY_MIDPOINT on demo candles
  const demoCandles = generateRealisticDemoCandles("XAUUSD", 60, Date.UTC(2026, 11, 20, 0, 0, 0));
  const limitBt = runFastBacktest({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: demoCandles,
    strategyOverrides: { entryModel: "LIMIT_BODY_MIDPOINT", allowTwoBarShift: true },
  });
  assert.equal(
    limitBt.dossiersGenerated,
    limitBt.overall.trades + limitBt.unfilledOrders + limitBt.skippedWhileBusy + (limitBt.openAtRangeEnd ? 1 : 0),
    "Reconciliation invariant must hold for LIMIT backtest"
  );
  assert.ok(limitBt.limitOrdersPlaced >= limitBt.limitOrdersFilled);

  console.log(
    `PASS [14/14] Phase 4 Entry & Limit Mechanics (anti-lookahead, missed-move cancel, 2-bar shift, reconciliation OK; limits=${limitBt.limitOrdersFilled}/${limitBt.limitOrdersPlaced})`
  );
}

function testPhase5ProductionAndParity(): void {
  // 1. Architecture v4 PRODUCTION_PROFILES verification:
  //    - XAUUSD:SCALP = V4_VALIDATED ("V4 HIGH-WR") running V4_MULTI_PLAYBOOK_5M (P1+P3, MARKET_NEXT_OPEN, 1.25R)
  //    - XAUUSD:SWING = CAUTIOUS_PAPER ("V4 PAPER") running V4_MULTI_PLAYBOOK_15M (P3, HYBRID_CHASE_CAP, 1.60R)
  //    - BTCUSD:SCALP & BTCUSD:SWING = EXPERIMENTAL_PAPER ("V4 LAB") pending real Finage OOS data
  assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].status, "V4_VALIDATED");
  assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].badgeLabel, "V4 HIGH-WR");
  assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");
  assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.entryModel, "MARKET_NEXT_OPEN");
  assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.enablePsychologyGuards, true);
  assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.minBarCompleteness, 0.8);

  assert.equal(PRODUCTION_PROFILES["XAUUSD:SWING"].status, "CAUTIOUS_PAPER");
  assert.equal(PRODUCTION_PROFILES["XAUUSD:SWING"].badgeLabel, "V4 PAPER");
  assert.equal(PRODUCTION_PROFILES["XAUUSD:SWING"].overrides.scalpModel, "V4_MULTI_PLAYBOOK_15M");
  assert.equal(PRODUCTION_PROFILES["XAUUSD:SWING"].overrides.entryModel, "HYBRID_CHASE_CAP");
  assert.equal(PRODUCTION_PROFILES["XAUUSD:SWING"].overrides.minBarCompleteness, 0.8);

  assert.equal(PRODUCTION_PROFILES["BTCUSD:SCALP"].status, "EXPERIMENTAL_PAPER");
  assert.equal(PRODUCTION_PROFILES["BTCUSD:SCALP"].badgeLabel, "V4 LAB");
  assert.equal(PRODUCTION_PROFILES["BTCUSD:SCALP"].overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");
  assert.equal(PRODUCTION_PROFILES["BTCUSD:SWING"].status, "EXPERIMENTAL_PAPER");
  assert.equal(PRODUCTION_PROFILES["BTCUSD:SWING"].badgeLabel, "V4 LAB");
  assert.equal(PRODUCTION_PROFILES["BTCUSD:SWING"].overrides.scalpModel, "V4_MULTI_PLAYBOOK_15M");

  const v3Xau = resolveScalpProfile("XAUUSD", "HIGH_WR_15M_PULLBACK");
  assert.equal(v3Xau.status, "HIGH_WR_ACTIVE");
  assert.equal(v3Xau.badgeLabel, "HIGH-WR 15M v3");

  const legacyXau = resolveScalpProfile("XAUUSD", "HYBRID_DUAL_SCALP");
  assert.equal(legacyXau.status, "EXPERIMENTAL_PAPER");
  assert.equal(legacyXau.badgeLabel, "SCALP V2 LEGACY");

  const v1Xau = resolveScalpProfile("XAUUSD", "EXTERNAL_SWEEP_V1");
  const v1Btc = resolveScalpProfile("BTCUSD", "EXTERNAL_SWEEP_V1");
  assert.equal(v1Xau.status, "RETIRED_RESEARCH_ONLY");
  assert.equal(v1Btc.status, "RETIRED_RESEARCH_ONLY");
  assert.deepEqual(v1Xau.overrides, {});
  assert.deepEqual(v1Btc.overrides, {});

  // 2. Legacy Phase 4 locked SWING overrides must remain preserved for parity checks
  const xauPhase4 = PHASE4_LOCKED_SWING_OVERRIDES.XAUUSD;
  const btcPhase4 = PHASE4_LOCKED_SWING_OVERRIDES.BTCUSD;
  assert.equal(xauPhase4.entryModel, "LIMIT_BODY_MIDPOINT");
  assert.equal(xauPhase4.limitExpiryTriggerBars, 3);
  assert.equal(xauPhase4.blockNeutralRange, true);
  assert.deepEqual(xauPhase4.requireHtfAlignedUtcHours, [13, 14]);
  assert.equal(btcPhase4.entryModel, "LIMIT_BODY_MIDPOINT");
  assert.equal(btcPhase4.limitExpiryTriggerBars, 3);
  assert.equal(btcPhase4.tightShiftAnchor, true);
  assert.equal(btcPhase4.minBarCompleteness, 0.8);

  // 3. Conservative Limit-Fill Parity across analyzeMergedCandlesStartToEnd -> buildDeepReportJson/Markdown & runFastBacktest
  const endMs = Date.UTC(2026, 11, 20, 23, 59, 0);
  const full = generateRealisticDemoCandles("XAUUSD", 45, endMs);
  const analysisStartMs = full[0].time + 10 * 86_400_000;

  const swingAnalysis = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD",
    mode: "SWING",
    candles1m: full,
    analysisStartMs,
    analysisEndMs: endMs,
    strategyOverrides: xauPhase4,
  });

  for (const sig of swingAnalysis.signals) {
    assert.equal(sig.entryType, "LIMIT", "Locked Phase 4 XAUUSD:SWING must emit LIMIT entries");
    assert.equal(sig.limitExpiryMinutes, 45, "Locked 3x 15m limit expiry must equal 45m");
  }

  const deepInput = {
    instrument: "XAUUSD" as const,
    mode: "SWING" as const,
    sourceUsed: "DEMO_SIMULATION" as const,
    fetchedAt: endMs,
    durationMs: 120,
    liveSpread: 0.3,
    fetchReport: {
      totalChunks: 9,
      chunksFetchedFromApi: 0,
      chunksReusedFromCache: 9,
      failedChunks: [],
      warmupStartIso: new Date(full[0].time).toISOString().slice(0, 10),
      analysisStartIso: new Date(analysisStartMs).toISOString().slice(0, 10),
      analysisEndIso: new Date(endMs).toISOString().slice(0, 10),
      totalMerged1mBars: full.length,
      fetchDurationMs: 25,
    },
    analysisStats: swingAnalysis.analysisStats,
    dataQuality: swingAnalysis.dataQuality,
    snapshot: swingAnalysis.snapshot,
    signals: swingAnalysis.signals,
    candidates: swingAnalysis.candidates,
    signalPhysics: swingAnalysis.signalPhysics,
    generatedAt: endMs,
  };
  const deepJson = buildDeepReportJson(deepInput);
  const deepMd = buildDeepReportMarkdown(deepInput);
  const deepCsv = buildDeepReportCsv(deepInput);

  assert.equal(deepJson.schemaVersion, "1.3.0");
  assert.ok(deepJson.portfolioSummary.limitOrdersPlaced >= deepJson.portfolioSummary.limitOrdersFilled);
  assert.ok(Array.isArray(deepJson.breakdowns.byArchetype));
  assert.ok(Array.isArray(deepJson.breakdowns.byHourUtc));
  assert.ok(deepMd.includes("## 2B. Desk Psychology & Anti-Tilt Guardrails Audit"));
  assert.ok(deepCsv.startsWith("trade_num,id,") && deepCsv.includes(",setup_archetype,") && deepCsv.includes(",exit_reason,") && deepCsv.includes(",mental_state,"));
  if (swingAnalysis.signals.length > 0) {
    assert.ok(deepMd.includes("LIMIT (45m)"), "Markdown report must display LIMIT (45m) entry type");
  }

  console.log(
    `PASS [15/18] Phase 5 + High-WR 15m v3 Production Registry, v1.3.0 Deep Report & Limit Parity (signals=${swingAnalysis.signals.length}, limits=${deepJson.portfolioSummary.limitOrdersFilled}/${deepJson.portfolioSummary.limitOrdersPlaced})`
  );
}

function testScalpV2EngineAndGrading(): void {
  const endMs = Date.UTC(2026, 11, 20, 23, 59, 0);
  const full = generateRealisticDemoCandles("XAUUSD", 45, endMs);

  // 1. Zero default drift for EXTERNAL_SWEEP_V1 vs omitted
  const sBase = runEmbargoedValidationSuite({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: full,
    costMultiplier: 1.0,
  });
  const sV1 = runEmbargoedValidationSuite({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: full,
    costMultiplier: 1.0,
    strategyOverrides: { scalpModel: "EXTERNAL_SWEEP_V1" },
  });
  assert.equal(
    JSON.stringify(sBase),
    JSON.stringify(sV1),
    "Explicit scalpModel=EXTERNAL_SWEEP_V1 drifted from V1 baseline"
  );

  // 2. Causal EMA check
  const sampleBars: Candle[] = Array.from({ length: 30 }, (_, i) => ({
    time: endMs + i * 60_000,
    open: 2600 + i,
    high: 2602 + i,
    low: 2599 + i,
    close: 2601 + i,
    volume: 10,
  }));
  const emaPrefix = computeEmaSeries(sampleBars.slice(0, 24), 20);
  const emaFull = computeEmaSeries(sampleBars, 20);
  assert.equal(emaPrefix[18], null);
  assert.ok(emaPrefix[19] !== null);
  assert.deepEqual(emaFull.slice(0, 24), emaPrefix, "EMA must be strictly causal");

  // 3. Deterministic 100-pt 6-Pillar Conviction Grading & Auto-Approval Rubric checks
  const aPlusLimit = scoreTradeConviction({
    direction: "LONG",
    bias: "BULLISH_DRAW",
    session: "LONDON_OPEN",
    bodyRatio: 0.78,
    netRR: 1.8,
    atrRatio: 1.1,
    isExternalSweep: false,
    entryType: "LIMIT",
    setupArchetype: "VALUE_SWEEP_RECLAIM",
  });
  assert.equal(aPlusLimit.setupGrade, "A+");
  assert.equal(aPlusLimit.deskRecommendation, "AUTO_APPROVE");
  assert.equal(aPlusLimit.convictionScore, 100);

  // ASIAN + LIMIT + HTF aligned + 0.72 body + 1.7R + 1.05x ATR = 30+20+6+15+10+8 = 89 -> A+
  assert.equal(
    computeSetupGrade({
      direction: "LONG",
      bias: "BULLISH_DRAW",
      session: "ASIAN",
      bodyRatio: 0.72,
      netRR: 1.7,
      atrRatio: 1.05,
      isExternalSweep: false,
      entryType: "LIMIT",
    }).setupGrade,
    "A+"
  );

  // Grade A (65..79) -> AUTO_APPROVE: HTF aligned (+30), zone (+12), std (+6), 0.60 body+mkt (+10), 2.4R (+5), ASIAN+1.0x (+8) = 71
  const gradeA = scoreTradeConviction({
    direction: "LONG",
    bias: "BULLISH_DRAW",
    session: "ASIAN",
    bodyRatio: 0.6,
    netRR: 2.4,
    atrRatio: 1.0,
    isExternalSweep: false,
    entryType: "MARKET",
  });
  assert.equal(gradeA.setupGrade, "A");
  assert.equal(gradeA.deskRecommendation, "AUTO_APPROVE");
  assert.equal(gradeA.convictionScore, 71);

  // Non-CALM mentalState caps Grade A+ candidate at B (HUMAN_REVIEW)
  const cooldownCap = scoreTradeConviction({
    direction: "LONG",
    bias: "BULLISH_DRAW",
    session: "LONDON_OPEN",
    bodyRatio: 0.85,
    netRR: 1.6,
    atrRatio: 1.05,
    isExternalSweep: false,
    entryType: "LIMIT",
    setupArchetype: "VALUE_SWEEP_RECLAIM",
    mentalState: "POST_LOSS_COOLDOWN",
  });
  assert.equal(cooldownCap.setupGrade, "B");
  assert.equal(cooldownCap.deskRecommendation, "HUMAN_REVIEW");

  // Counter-HTF external sweep -> capped at B (HUMAN_REVIEW)
  const counterB = scoreTradeConviction({
    direction: "SHORT",
    bias: "BULLISH_DRAW",
    session: "NY_OPEN_OVERLAP",
    bodyRatio: 0.85,
    netRR: 2.0,
    atrRatio: 1.1,
    isExternalSweep: true,
    entryType: "LIMIT",
  });
  assert.equal(counterB.setupGrade, "B");
  assert.equal(counterB.deskRecommendation, "HUMAN_REVIEW");

  // Stretched target > 2.55R -> capped at B (HUMAN_REVIEW)
  assert.equal(
    computeSetupGrade({
      direction: "LONG",
      bias: "BULLISH_DRAW",
      session: "LONDON_OPEN",
      bodyRatio: 0.85,
      netRR: 3.1,
      atrRatio: 1.1,
      isExternalSweep: true,
    }).setupGrade,
    "B"
  );

  // NEUTRAL_RANGE -> hard-capped at Grade C (<= 49) and AUTO_VETO
  const neutralC = scoreTradeConviction({
    direction: "LONG",
    bias: "NEUTRAL_RANGE",
    session: "LONDON_OPEN",
    bodyRatio: 0.9,
    netRR: 1.8,
    atrRatio: 1.1,
    isExternalSweep: true,
    entryType: "LIMIT",
  });
  assert.equal(neutralC.setupGrade, "C");
  assert.equal(neutralC.deskRecommendation, "AUTO_VETO");
  assert.ok(neutralC.convictionScore <= 49);

  // 4. Blocking magnet < 1.2R rejection & synthetic FVG trigger unit test
  const tBase = Date.UTC(2026, 11, 21, 7, 0, 0);
  const setup24: Candle[] = Array.from({ length: 24 }, (_, i) => ({
    time: tBase - (24 - i) * 15 * 60_000,
    open: 2630 + i * 1.2,
    high: 2632 + i * 1.2,
    low: 2629 + i * 1.2,
    close: 2631 + i * 1.2,
    volume: 100,
  }));
  // Create a clear bullish 15m swing low at idx 10 well below current price
  setup24[10].low = 2620;
  // Build 5m trigger candles (20 bars): uptrend -> FVG at [15,16,17] -> pullback bar [18] dipping into FVG -> strong bullish continuation [19]
  const trig20: Candle[] = Array.from({ length: 16 }, (_, i) => ({
    time: tBase + i * 5 * 60_000,
    open: 2650 + i * 0.4,
    high: 2651.2 + i * 0.4,
    low: 2649.6 + i * 0.4,
    close: 2650.5 + i * 0.4,
    volume: 50,
  }));
  // c0 = idx 15 (high = 2651.2 + 15*0.4 = 2657.2), c1 = idx 16, c2 = idx 17 (low = 2658.6) -> FVG [2657.2, 2658.6]
  trig20.push({ time: tBase + 16 * 5 * 60_000, open: 2656.9, high: 2659.9, low: 2656.6, close: 2659.6, volume: 60 });
  trig20.push({ time: tBase + 17 * 5 * 60_000, open: 2659.6, high: 2660.9, low: 2658.6, close: 2660.2, volume: 60 });
  trig20.push({ time: tBase + 18 * 5 * 60_000, open: 2660.2, high: 2660.3, low: 2657.7, close: 2658.2, volume: 55 });
  trig20.push({ time: tBase + 19 * 5 * 60_000, open: 2658.2, high: 2661.6, low: 2658.0, close: 2661.2, volume: 80 });

  const dummyRegime = {
    allowed: true,
    reason: "ACTIVE_WINDOW",
    session: "LONDON_OPEN" as const,
    atr: 5.0,
    atrRatio: 1.15,
    inNewsBlackout: false,
  };
  const okTrend = evaluateTrendPullbackFvg({
    instrument: "XAUUSD",
    profile: MODE_PROFILES.SCALP,
    setupCandles: setup24,
    triggerCandles: trig20,
    activeMagnets: [],
    bias: "BULLISH_DRAW",
    regime: dummyRegime,
    costs: DEFAULT_COSTS.XAUUSD,
    lastSignalTime: null,
    strategyOverrides: { scalpModel: "TREND_PULLBACK_FVG", scalpTargetR: 1.6, entryModel: "LIMIT_BODY_MIDPOINT", limitExpiryTriggerBars: 2 },
  });
  assert.equal(okTrend.status, "SIGNAL", "Expected synthetic 5m FVG pullback to emit SIGNAL");
  if (okTrend.status === "SIGNAL") {
    assert.equal(okTrend.dossier.entryType, "LIMIT");
    assert.equal(okTrend.dossier.limitExpiryMinutes, 10);
    assert.equal(okTrend.dossier.setupGrade, "A+");
    assert.equal(okTrend.dossier.htfBias, "BULLISH_DRAW");
  }

  // Now place an opposing magnet right above entry (< 1.2R) -> must reject
  const blockingMag: MagnetLevel = {
    id: "XAUUSD_PDH_BLOCK",
    instrument: "XAUUSD",
    kind: "PDH",
    side: "HIGH",
    price: 2661.5,
    createdAt: tBase - 3_600_000,
    mitigated: false,
  };
  const blockedTrend = evaluateTrendPullbackFvg({
    instrument: "XAUUSD",
    profile: MODE_PROFILES.SCALP,
    setupCandles: setup24,
    triggerCandles: trig20,
    activeMagnets: [blockingMag],
    bias: "BULLISH_DRAW",
    regime: dummyRegime,
    costs: DEFAULT_COSTS.XAUUSD,
    lastSignalTime: null,
    strategyOverrides: { scalpModel: "TREND_PULLBACK_FVG", scalpTargetR: 1.6, entryModel: "LIMIT_BODY_MIDPOINT", limitExpiryTriggerBars: 2 },
  });
  assert.equal(blockedTrend.status, "REJECTED");
  if (blockedTrend.status === "REJECTED") {
    assert.equal(blockedTrend.candidate.status, "REJECTED_NET_RR_TOO_LOW");
  }

  // Must NEVER emit in NEUTRAL_RANGE
  const neutralTrend = evaluateTrendPullbackFvg({
    instrument: "XAUUSD",
    profile: MODE_PROFILES.SCALP,
    setupCandles: setup24,
    triggerCandles: trig20,
    activeMagnets: [],
    bias: "NEUTRAL_RANGE",
    regime: dummyRegime,
    costs: DEFAULT_COSTS.XAUUSD,
    lastSignalTime: null,
    strategyOverrides: { scalpModel: "TREND_PULLBACK_FVG" },
  });
  assert.equal(neutralTrend.status, "NONE");

  // 5. Prefix invariance & strict HTF bias enforcement on range-analyzer + reconciliation on backtests
  const prefix = full.slice(0, full.length - 500);
  const prefixEndMs = prefix[prefix.length - 1].time;
  const analysisStartMs = full[0].time + 4 * 86_400_000;
  const trendOverrides: StrategyExperimentConfig = {
    scalpModel: "TREND_PULLBACK_FVG",
    scalpTargetR: 1.6,
    entryModel: "LIMIT_BODY_MIDPOINT",
    limitExpiryTriggerBars: 2,
  };
  const resPrefix = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: prefix,
    analysisStartMs,
    analysisEndMs: prefixEndMs,
    strategyOverrides: trendOverrides,
  });
  const resFull = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: full,
    analysisStartMs,
    analysisEndMs: endMs,
    strategyOverrides: trendOverrides,
  });
  assert.deepEqual(
    resPrefix.signals.map((s) => JSON.stringify(s)),
    resFull.signals.filter((s) => s.triggerCandleTime <= prefixEndMs).map((s) => JSON.stringify(s)),
    "TREND_PULLBACK_FVG signals must be strictly prefix-invariant (zero lookahead)"
  );
  for (const s of resFull.signals) {
    assert.notEqual(s.htfBias, "NEUTRAL_RANGE", "TREND_PULLBACK_FVG leaked NEUTRAL_RANGE trade");
    assert.ok(
      (s.direction === "LONG" && s.htfBias === "BULLISH_DRAW") ||
        (s.direction === "SHORT" && s.htfBias === "BEARISH_DRAW"),
      `TREND_PULLBACK_FVG emitted counter-HTF trade: ${s.direction} vs ${s.htfBias}`
    );
    assert.ok(
      s.setupGrade === "A+" || s.setupGrade === "A" || s.setupGrade === "B",
      `Missing setupGrade on ${s.id}`
    );
  }

  for (const model of ["REVERSAL_TIGHT_15R", "TREND_PULLBACK_FVG", "HYBRID_DUAL_SCALP"] as const) {
    const bt = runFastBacktest({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: prefix,
      strategyOverrides: {
        scalpModel: model,
        entryModel: "LIMIT_BODY_MIDPOINT",
        limitExpiryTriggerBars: 2,
      },
    });
    assert.equal(
      bt.dossiersGenerated,
      bt.overall.trades + bt.unfilledOrders + bt.skippedWhileBusy + (bt.openAtRangeEnd ? 1 : 0),
      `Backtest reconciliation failed for ${model}`
    );
  }

  // 6. Audit regression guards: resolveReversalOverrides undefined safety, pbStart extreme, FVG close invalidation, post-close cooldown
  const revWithUndef = resolveReversalOverrides("SCALP", {
    scalpModel: "REVERSAL_TIGHT_15R",
    minNetRROverride: undefined,
  });
  assert.equal(revWithUndef?.minNetRROverride, 1.4, "undefined property must not clobber REVERSAL_TIGHT_15R minNetRR=1.4");

  // Trigger bar with deeper dip at n-4 (idx 16 = 2656.7, deeper than idx 17/18/19 lows yet within FVG tolerance) -> stop must sit below 2656.7
  const trigDeepPb = trig20.map((c, idx) =>
    idx === 16 ? { ...c, low: 2656.7 } : c
  );
  const deepRes = evaluateTrendPullbackFvg({
    instrument: "XAUUSD",
    profile: MODE_PROFILES.SCALP,
    setupCandles: setup24,
    triggerCandles: trigDeepPb,
    activeMagnets: [],
    bias: "BULLISH_DRAW",
    regime: dummyRegime,
    costs: DEFAULT_COSTS.XAUUSD,
    lastSignalTime: null,
    strategyOverrides: { scalpModel: "TREND_PULLBACK_FVG", scalpTargetR: 1.6, entryModel: "MARKET_NEXT_OPEN" },
  });
  assert.equal(deepRes.status, "SIGNAL", "Expected deep n-4 pullback wick to still emit SIGNAL");
  if (deepRes.status === "SIGNAL") {
    assert.ok(deepRes.dossier.stopLoss < 2656.7, `Stop loss ${deepRes.dossier.stopLoss} must sit below n-4 low 2656.7`);
  }

  // FVG close invalidation inside pullback window: bar 17 closing below fvgLow must not qualify via bar [15,16,17]
  const trigBrokenFvg = trig20.map((c) => ({ ...c }));
  // Shift FVG to [14,15,16]: c14.high=2656.8, c16.low=2658.2; then bar 17 closes below 2656.8 (2656.0)
  trigBrokenFvg[16] = { time: tBase + 16 * 5 * 60_000, open: 2658.4, high: 2660.0, low: 2658.2, close: 2659.5, volume: 60 };
  trigBrokenFvg[17] = { time: tBase + 17 * 5 * 60_000, open: 2659.5, high: 2659.6, low: 2655.8, close: 2656.0, volume: 60 };
  const brokenRes = evaluateTrendPullbackFvg({
    instrument: "XAUUSD",
    profile: MODE_PROFILES.SCALP,
    setupCandles: setup24,
    triggerCandles: trigBrokenFvg,
    activeMagnets: [],
    bias: "BULLISH_DRAW",
    regime: dummyRegime,
    costs: DEFAULT_COSTS.XAUUSD,
    lastSignalTime: null,
    strategyOverrides: { scalpModel: "TREND_PULLBACK_FVG", scalpTargetR: 1.6 },
  });
  assert.equal(brokenRes.status, "NONE", "FVG closed through inside pullback window must not trigger");

  // postCloseCooldownMs parity check in computeSignalPhysics
  const cdBase = Date.UTC(2026, 11, 21, 8, 0, 0);
  const cdSig1: TradeDossier = {
    id: "CD_1",
    createdAt: cdBase,
    instrument: "XAUUSD",
    mode: "SCALP",
    direction: "LONG",
    setupTimeframe: "15m",
    triggerTimeframe: "5m",
    magnetSwept: "5M_FVG_PULLBACK",
    magnetPrice: 2648,
    htfBias: "BULLISH_DRAW",
    session: "LONDON_OPEN",
    atrRatio: 1.1,
    intendedEntry: 2650,
    stopLoss: 2646,
    takeProfit: 2657,
    targetLabel: "Trend 1.6R",
    liveSpread: 0.3,
    estimatedRoundTripCost: 0.57,
    grossRR: 1.75,
    netRR: 1.41,
    riskPct: 0.25,
    triggerCandleTime: cdBase,
    notes: [],
    decision: "PENDING",
    outcome: "OPEN",
  };
  const cdSig2: TradeDossier = {
    ...cdSig1,
    id: "CD_2",
    createdAt: cdBase + 10 * 60_000, // closes at +15m, only 9m after cdSig1 exits at +6m
    triggerCandleTime: cdBase + 10 * 60_000,
  };
  const cdBars: Candle[] = Array.from({ length: 25 }, (_, i) => ({
    time: cdBase + i * 60_000,
    open: 2650,
    high: i === 6 ? 2658 : 2652, // exits cdSig1 at +6m
    low: 2649,
    close: 2651,
    volume: 10,
  }));
  const cdPhysics = computeSignalPhysics(
    "XAUUSD",
    "SCALP",
    [cdSig1, cdSig2],
    cdBars,
    cdBase + 25 * 60_000,
    DEFAULT_COSTS.XAUUSD,
    new Map(),
    1.2,
    15 * 60_000
  );
  assert.equal(cdPhysics[0].simStatus, "WIN");
  assert.equal(cdPhysics[1].simStatus, "SKIPPED_WHILE_BUSY", "Signal within 15m post-close cooldown must be skipped");
  assert.ok(cdPhysics[1].note.includes("cooldown"));

  console.log(
    `PASS [16/18] Scalp Engine v2 (zero-drift, causal EMA, FVG+blocking-magnet, prefix-invariance, cooldown & 6-pillar grading OK; trendSignals=${resFull.signals.length})`
  );
}

function testMakerCostsAndAutoTriage(): void {
  // 1. Passive LIMIT maker costing must be strictly cheaper than MARKET taker costing,
  //    while MARKET math remains exact.
  const btcPrice = 90_000;
  const btcMkt = estimateRoundTripCost("BTCUSD", btcPrice, DEFAULT_COSTS.BTCUSD, undefined, "MARKET");
  const btcLim = estimateRoundTripCost("BTCUSD", btcPrice, DEFAULT_COSTS.BTCUSD, undefined, "LIMIT");
  const expectedBtcMkt = DEFAULT_COSTS.BTCUSD.spread + btcPrice * 2 * (0.0006 + 0.0003);
  const expectedBtcLim = DEFAULT_COSTS.BTCUSD.spread + btcPrice * (0.0002 + 0.0006 + 0.0003);
  assert.ok(Math.abs(btcMkt.roundTripCost - expectedBtcMkt) < 1e-6, `BTC MARKET cost drifted: ${btcMkt.roundTripCost}`);
  assert.ok(Math.abs(btcLim.roundTripCost - expectedBtcLim) < 1e-6, `BTC LIMIT cost drifted: ${btcLim.roundTripCost}`);
  assert.ok(btcLim.roundTripCost < btcMkt.roundTripCost, "BTCUSD LIMIT maker cost must be below MARKET cost");
  assert.equal(btcLim.entryEmbeddedCost, DEFAULT_COSTS.BTCUSD.spread / 2, "LIMIT entry must pay half-spread only (0 entry slip)");
  assert.ok(
    Math.abs(btcLim.entryEmbeddedCost + btcLim.remainingExitCost - btcLim.roundTripCost) < 1e-6,
    "BTCUSD LIMIT cost split must sum to roundTripCost"
  );

  const xauMkt = estimateRoundTripCost("XAUUSD", 2650, DEFAULT_COSTS.XAUUSD, undefined, "MARKET");
  const xauLim = estimateRoundTripCost("XAUUSD", 2650, DEFAULT_COSTS.XAUUSD, undefined, "LIMIT");
  const expectedXauMkt =
    DEFAULT_COSTS.XAUUSD.spread + DEFAULT_COSTS.XAUUSD.commissionPerUnit + 2 * DEFAULT_COSTS.XAUUSD.slippagePerSide;
  const expectedXauLim =
    DEFAULT_COSTS.XAUUSD.spread + DEFAULT_COSTS.XAUUSD.commissionPerUnit + DEFAULT_COSTS.XAUUSD.slippagePerSide;
  assert.ok(Math.abs(xauMkt.roundTripCost - expectedXauMkt) < 1e-6, `XAU MARKET cost drifted: ${xauMkt.roundTripCost}`);
  assert.ok(Math.abs(xauLim.roundTripCost - expectedXauLim) < 1e-6, `XAU LIMIT cost drifted: ${xauLim.roundTripCost}`);
  assert.ok(xauLim.roundTripCost < xauMkt.roundTripCost, "XAUUSD LIMIT maker cost must be below MARKET cost");

  // 2. ThinDeskStore auto-triage must auto-approve A+/A, auto-veto C, leave B pending,
  //    and NEVER overwrite manual human overrides or settled outcomes.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "finage-autotriage-"));
  const dbPath = path.join(tmpDir, "desk.sqlite");
  const store = new ThinDeskStore(dbPath);
  try {
    const now = Date.UTC(2026, 11, 21, 10, 0, 0);
    const base: TradeDossier = {
      id: "AT_BASE",
      createdAt: now,
      instrument: "XAUUSD",
      mode: "SCALP",
      direction: "LONG",
      setupTimeframe: "15m",
      triggerTimeframe: "5m",
      magnetSwept: "5M_FVG_PULLBACK",
      magnetPrice: 2648,
      htfBias: "BULLISH_DRAW",
      session: "LONDON_OPEN",
      atrRatio: 1.1,
      intendedEntry: 2650,
      stopLoss: 2646,
      takeProfit: 2657.2,
      targetLabel: "Trend 1.8R",
      liveSpread: 0.3,
      estimatedRoundTripCost: 0.47,
      grossRR: 1.8,
      netRR: 1.68,
      riskPct: 0.25,
      triggerCandleTime: now,
      notes: [],
      decision: "PENDING",
      outcome: "OPEN",
      entryType: "LIMIT",
    };

    store.saveDossier({
      ...base,
      id: "AT_APLUS",
      setupGrade: "A+",
      convictionScore: 92,
      deskRecommendation: "AUTO_APPROVE",
    });
    store.saveDossier({
      ...base,
      id: "AT_B",
      setupGrade: "B",
      convictionScore: 55,
      deskRecommendation: "HUMAN_REVIEW",
    });
    store.saveDossier({
      ...base,
      id: "AT_C",
      htfBias: "NEUTRAL_RANGE",
      setupGrade: "C",
      convictionScore: 42,
      deskRecommendation: "AUTO_VETO",
    });
    store.saveDossier({
      ...base,
      id: "AT_MANUAL",
      setupGrade: "A+",
      convictionScore: 94,
      deskRecommendation: "AUTO_APPROVE",
      decision: "VETOED",
      decisionNote: "Manual Override → Vetoed before news",
      outcome: "SKIPPED",
    });
    store.saveDossier({
      ...base,
      id: "AT_SETTLED",
      setupGrade: "C",
      convictionScore: 40,
      deskRecommendation: "AUTO_VETO",
      decision: "PENDING",
      outcome: "WIN",
      realizedR: 1.8,
    });

    // MANUAL_ONLY must change nothing
    const noopRes = store.autoTriagePending("MANUAL_ONLY");
    assert.equal(noopRes.updatedIds.length, 0);

    const res = store.autoTriagePending("AUTO_A_PLUS_A");
    assert.equal(res.approved, 1, "Expected 1 auto-approved A+ dossier");
    assert.equal(res.vetoed, 1, "Expected 1 auto-vetoed C dossier");
    assert.equal(res.leftPending, 2, "Expected Grade B and settled AT_SETTLED left PENDING untouched");

    assert.equal(store.getDossierById("AT_APLUS")?.decision, "APPROVED");
    assert.ok(store.getDossierById("AT_APLUS")?.decisionNote?.startsWith("Auto-Approved"));
    assert.equal(store.getDossierById("AT_B")?.decision, "PENDING");
    assert.equal(store.getDossierById("AT_C")?.decision, "VETOED");
    assert.ok(store.getDossierById("AT_C")?.decisionNote?.startsWith("Auto-Vetoed"));

    // Explicit direct call on manual override & settled outcome must be ignored
    const manRes = store.applyAutoTriage("AT_MANUAL", "AUTO_A_PLUS_A");
    assert.equal(manRes.changed, false);
    assert.equal(manRes.dossier?.decision, "VETOED");
    assert.equal(manRes.dossier?.decisionNote, "Manual Override → Vetoed before news");

    const setRes = store.applyAutoTriage("AT_SETTLED", "AUTO_A_PLUS_A");
    assert.equal(setRes.changed, false);
    assert.equal(setRes.dossier?.decision, "PENDING");
    assert.equal(setRes.dossier?.outcome, "WIN");

    // 3. Simulated physics persistence powers Approved Win Rate automatically while keeping Override unlocked
    store.saveDossier({
      ...base,
      id: "AT_SIM_WIN",
      setupGrade: "A+",
      convictionScore: 95,
      deskRecommendation: "AUTO_APPROVE",
    });
    store.saveDossier({
      ...base,
      id: "AT_SIM_LOSS",
      setupGrade: "A",
      convictionScore: 76,
      deskRecommendation: "AUTO_APPROVE",
    });
    store.applyAutoTriage("AT_SIM_WIN", "AUTO_A_PLUS_A");
    store.applyAutoTriage("AT_SIM_LOSS", "AUTO_A_PLUS_A");
    store.saveSimulatedPhysics({
      dossierId: "AT_SIM_WIN",
      simStatus: "WIN",
      fillTime: now + 60_000,
      exitTime: now + 600_000,
      fillPrice: 2650,
      exitPrice: 2657.2,
      mfeR: 1.9,
      maeR: 0.2,
      barsHeld: 9,
      netR: 1.8,
      note: "Hit TP",
    });
    store.saveSimulatedPhysics({
      dossierId: "AT_SIM_LOSS",
      simStatus: "LOSS",
      fillTime: now + 60_000,
      exitTime: now + 300_000,
      fillPrice: 2650,
      exitPrice: 2646,
      mfeR: 0.4,
      maeR: 1.0,
      barsHeld: 4,
      netR: -1.0,
      note: "Hit SL",
    });
    // AT_APLUS has no sim outcome; AT_SIM_WIN (+1.8R) and AT_SIM_LOSS (-1.0R) -> 50.0% WR, +0.80R, PF 1.80
    const statsBeforeOverride = store.getJournalStats();
    assert.equal(statsBeforeOverride.humanApprovedClosed.total, 2);
    assert.equal(statsBeforeOverride.humanApprovedClosed.wins, 1);
    assert.equal(statsBeforeOverride.humanApprovedClosed.losses, 1);
    assert.equal(statsBeforeOverride.humanApprovedClosed.winRatePct, 50);
    assert.equal(statsBeforeOverride.humanApprovedClosed.totalR, 0.8);
    assert.equal(statsBeforeOverride.humanApprovedClosed.profitFactor, 1.8);
    assert.equal(statsBeforeOverride.humanApprovedClosed.simClosed, 2);

    // Override -> Veto on AT_SIM_LOSS must still be allowed and immediately lift Approved Win Rate to 100%!
    const overridden = store.updateDecision("AT_SIM_LOSS", "VETOED", "Manual Override → Veto");
    assert.equal(overridden?.decision, "VETOED");
    const statsAfterOverride = store.getJournalStats();
    assert.equal(statsAfterOverride.humanApprovedClosed.total, 1);
    assert.equal(statsAfterOverride.humanApprovedClosed.winRatePct, 100);
    assert.equal(statsAfterOverride.humanApprovedClosed.totalR, 1.8);

    const outcomesMap = store.getSignalOutcomesMap(["AT_SIM_WIN", "AT_SIM_LOSS"]);
    assert.equal(outcomesMap.AT_SIM_WIN.simStatus, "WIN");
    assert.equal(outcomesMap.AT_SIM_LOSS.netR, -1);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(
    `PASS [17/18] Passive LIMIT Maker Costing & Non-Destructive Auto-Triage (BTC lim=$${btcLim.roundTripCost.toFixed(0)} vs mkt=$${btcMkt.roundTripCost.toFixed(0)}, XAU lim=$${xauLim.roundTripCost.toFixed(2)} vs mkt=$${xauMkt.roundTripCost.toFixed(2)})`
  );
}

function testHighWr15mAndPsychologyGuardrails(): void {
  // 1. Prefix invariance & reconciliation for HIGH_WR_15M_PULLBACK (XAUUSD) & HIGH_WR_15M_DUAL
  const endMs = Date.UTC(2026, 11, 20, 23, 59, 0);
  const full = generateRealisticDemoCandles("XAUUSD", 45, endMs);
  const prefix = full.slice(0, full.length - 480);
  const prefixEndMs = prefix[prefix.length - 1].time;
  const analysisStartMs = full[0].time + 6 * 86_400_000;
  const xauV3Overrides = resolveScalpProfile("XAUUSD", "HIGH_WR_15M_PULLBACK").overrides;

  const hwrPrefix = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: prefix,
    analysisStartMs,
    analysisEndMs: prefixEndMs,
    strategyOverrides: xauV3Overrides,
  });
  const hwrFull = analyzeMergedCandlesStartToEnd({
    instrument: "XAUUSD",
    mode: "SCALP",
    candles1m: full,
    analysisStartMs,
    analysisEndMs: endMs,
    strategyOverrides: xauV3Overrides,
  });
  assert.deepEqual(
    hwrPrefix.signals.map((s) => JSON.stringify(s)),
    hwrFull.signals.filter((s) => s.triggerCandleTime <= prefixEndMs).map((s) => JSON.stringify(s)),
    "HIGH_WR_15M_PULLBACK must be strictly prefix-invariant (zero lookahead)"
  );
  for (const s of hwrFull.signals) {
    assert.equal(s.triggerTimeframe, "15m");
    assert.equal(s.entryType, "LIMIT");
    assert.ok(s.psychologyContext, "High-WR 15m dossiers must carry psychologyContext");
    assert.ok(
      s.setupArchetype === "VALUE_SWEEP_RECLAIM" || s.setupArchetype === "FVG_TREND_CONTINUATION"
    );
  }

  for (const variantOverrides of [
    xauV3Overrides,
    { ...resolveScalpProfile("BTCUSD", "HIGH_WR_15M_PULLBACK").overrides, scalpModel: "HIGH_WR_15M_DUAL" as const, breakevenAtR: 0.8, maxHoldMinutes: 480 },
  ]) {
    const bt = runFastBacktest({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: prefix,
      strategyOverrides: variantOverrides,
    });
    assert.equal(
      bt.dossiersGenerated,
      bt.overall.trades + bt.unfilledOrders + bt.skippedWhileBusy + (bt.openAtRangeEnd ? 1 : 0),
      `High-WR backtest reconciliation failed for ${variantOverrides.scalpModel}`
    );
    checkFiniteMetrics("HWR_BT", bt.overall);
  }

  // 2. DeskPsychologyTracker guardrails: tilt lock, midnight reset, cooldown, anti-FOMO, climax bar, Friday rollover
  const tracker = new DeskPsychologyTracker();
  const baseDay = Date.UTC(2026, 11, 21, 9, 0, 0); // Monday 09:00 UTC
  const sampleM15: Candle[] = Array.from({ length: 24 }, (_, i) => ({
    time: baseDay - (24 - i) * 15 * 60_000,
    open: 2648 + i * 0.2,
    high: 2650 + i * 0.2,
    low: 2647 + i * 0.2,
    close: 2649 + i * 0.2,
    volume: 50,
  }));
  const normalBar: Candle = {
    time: baseDay,
    open: 2652,
    high: 2654,
    low: 2651.5,
    close: 2653.8,
    volume: 75,
  };

  tracker.onTradeOpened(baseDay + 60_000);
  tracker.onTradeClosed(baseDay + 15 * 60_000, "LOSS", -1.0);
  // Within 60m cooldown -> POST_LOSS_COOLDOWN
  const cdCheck = tracker.evaluateGate({
    nowMs: baseDay + 45 * 60_000,
    instrument: "XAUUSD",
    direction: "LONG",
    entryPrice: 2653.8,
    triggerBar: normalBar,
    m15Candles: sampleM15,
    ema20: 2652.5,
    atr15m: 2.5,
    adr10: 30,
    currentDayHigh: 2656,
    currentDayLow: 2648,
    trendStack: "1H BULL + 15m BULL",
    setupArchetype: "VALUE_SWEEP_RECLAIM",
    enableGuards: true,
  });
  assert.equal(cdCheck.allowed, false);
  assert.equal(cdCheck.reason, "PSYCH_POST_LOSS_COOLDOWN");
  assert.equal(cdCheck.mentalState, "POST_LOSS_COOLDOWN");

  // Second consecutive loss triggers TILT_LOCKED
  tracker.onTradeOpened(baseDay + 80 * 60_000);
  tracker.onTradeClosed(baseDay + 100 * 60_000, "LOSS", -1.0);
  const tiltCheck = tracker.evaluateGate({
    nowMs: baseDay + 180 * 60_000,
    instrument: "XAUUSD",
    direction: "LONG",
    entryPrice: 2653.8,
    triggerBar: normalBar,
    m15Candles: sampleM15,
    ema20: 2652.5,
    atr15m: 2.5,
    adr10: 30,
    currentDayHigh: 2656,
    currentDayLow: 2648,
    trendStack: "1H BULL + 15m BULL",
    setupArchetype: "VALUE_SWEEP_RECLAIM",
    enableGuards: true,
  });
  assert.equal(tiltCheck.allowed, false);
  assert.equal(tiltCheck.reason, "PSYCH_TILT_CONSECUTIVE_LOSS_LOCK");
  assert.equal(tiltCheck.mentalState, "TILT_LOCKED");

  // Guardrails OFF bypasses block while preserving context
  const bypassCheck = tracker.evaluateGate({
    nowMs: baseDay + 180 * 60_000,
    instrument: "XAUUSD",
    direction: "LONG",
    entryPrice: 2653.8,
    triggerBar: normalBar,
    m15Candles: sampleM15,
    ema20: 2652.5,
    atr15m: 2.5,
    adr10: 30,
    currentDayHigh: 2656,
    currentDayLow: 2648,
    trendStack: "1H BULL + 15m BULL",
    setupArchetype: "VALUE_SWEEP_RECLAIM",
    enableGuards: false,
  });
  assert.equal(bypassCheck.allowed, true);
  assert.equal(bypassCheck.reason, "PSYCH_NONE");

  // Next UTC day resets daily counters & tilt streak
  const nextDay = baseDay + 86_400_000;
  const resetTel = tracker.getTelemetry({
    nowMs: nextDay,
    instrument: "XAUUSD",
    currentPrice: 2653.8,
    adr10: 30,
    currentDayHigh: 2656,
    currentDayLow: 2648,
    ema20: 2652.5,
    atr15m: 2.5,
    trendStack: "1H BULL + 15m BULL",
  });
  assert.equal(resetTel.tradesToday, 0);
  assert.equal(resetTel.dailyPnlR, 0);
  assert.equal(resetTel.consecutiveLosses, 0);
  assert.equal(tracker.getMentalState(nextDay, "XAUUSD"), "CALM");

  // Anti-FOMO EMA extension (> 1.45 ATR), ADR exhaustion (> 75%), Climax candle (> 2.6 ATR), Friday cutoff (>= 17:00 UTC)
  const fresh = new DeskPsychologyTracker();
  const chaseCheck = fresh.evaluateGate({
    nowMs: nextDay,
    instrument: "XAUUSD",
    direction: "LONG",
    entryPrice: 2657.0,
    triggerBar: normalBar,
    m15Candles: sampleM15,
    ema20: 2652.0, // +2.0 ATR > 1.45
    atr15m: 2.5,
    adr10: 30,
    currentDayHigh: 2658,
    currentDayLow: 2648,
    trendStack: "1H BULL + 15m BULL",
    setupArchetype: "VALUE_SWEEP_RECLAIM",
    enableGuards: true,
  });
  assert.equal(chaseCheck.allowed, false);
  assert.equal(chaseCheck.reason, "PSYCH_OVEREXTENDED_CHASE");

  const adrCheck = fresh.evaluateGate({
    nowMs: nextDay,
    instrument: "XAUUSD",
    direction: "LONG",
    entryPrice: 2654.0,
    triggerBar: normalBar,
    m15Candles: sampleM15,
    ema20: 2653.0,
    atr15m: 2.5,
    adr10: 20,
    currentDayHigh: 2655,
    currentDayLow: 2637, // (2654 - 2637) / 20 = 0.85 > 0.75
    trendStack: "1H BULL + 15m BULL",
    setupArchetype: "VALUE_SWEEP_RECLAIM",
    enableGuards: true,
  });
  assert.equal(adrCheck.allowed, false);
  assert.equal(adrCheck.reason, "PSYCH_ADR_EXHAUSTED_FOMO");

  const climaxBar: Candle = {
    time: nextDay,
    open: 2650,
    high: 2658,
    low: 2649, // range 9.0 / 2.5 ATR = 3.6 > 2.6
    close: 2657.5,
    volume: 150,
  };
  const climaxCheck = fresh.evaluateGate({
    nowMs: nextDay,
    instrument: "XAUUSD",
    direction: "LONG",
    entryPrice: 2654.0,
    triggerBar: climaxBar,
    m15Candles: sampleM15,
    ema20: 2653.0,
    atr15m: 2.5,
    adr10: 40,
    currentDayHigh: 2658,
    currentDayLow: 2648,
    trendStack: "1H BULL + 15m BULL",
    setupArchetype: "VALUE_SWEEP_RECLAIM",
    enableGuards: true,
  });
  assert.equal(climaxCheck.allowed, false);
  assert.equal(climaxCheck.reason, "PSYCH_CLIMAX_CANDLE_TRAP");

  const friCutoffMs = Date.UTC(2026, 11, 18, 17, 15, 0); // Friday 17:15 UTC
  const friXau = fresh.evaluateGate({
    nowMs: friCutoffMs,
    instrument: "XAUUSD",
    direction: "LONG",
    entryPrice: 2653.5,
    triggerBar: normalBar,
    m15Candles: sampleM15,
    ema20: 2652.5,
    atr15m: 2.5,
    adr10: 40,
    currentDayHigh: 2656,
    currentDayLow: 2648,
    trendStack: "1H BULL + 15m BULL",
    setupArchetype: "VALUE_SWEEP_RECLAIM",
    enableGuards: true,
  });
  assert.equal(friXau.allowed, false);
  assert.equal(friXau.reason, "PSYCH_FRIDAY_ROLLOVER_CUTOFF");
  assert.equal(fresh.getMentalState(friCutoffMs, "BTCUSD"), "CALM");

  // 3. Synthetic 15m Value Sweep Reclaim -> opposing HTF magnet blocking (<1.15R) vs Front-Run (>=1.15R)
  const tSig = Date.UTC(2026, 11, 21, 9, 0, 0);
  const h1Bull: Candle[] = Array.from({ length: 60 }, (_, i) => ({
    time: tSig - (60 - i) * 3_600_000,
    open: 2600 + i * 0.8,
    high: 2602 + i * 0.8,
    low: 2599 + i * 0.8,
    close: 2601.5 + i * 0.8,
    volume: 100,
  }));
  const m15Bull: Candle[] = Array.from({ length: 55 }, (_, i) => {
    const base = 2635 + i * 0.25;
    if (i === 48) {
      // Internal swing low around 2644.0
      return { time: tSig - (55 - i) * 900_000, open: 2647.5, high: 2648.0, low: 2644.0, close: 2646.8, volume: 60 };
    }
    if (i === 53) {
      // Pullback sweeping internal swing low & dipping below 15m EMA20 while defending EMA50
      return { time: tSig - 2 * 900_000, open: 2647.5, high: 2647.8, low: 2643.7, close: 2645.2, volume: 70 };
    }
    if (i === 54) {
      // Strong bullish engulfing close reclaiming swing low above EMA20
      return { time: tSig - 900_000, open: 2645.2, high: 2648.8, low: 2645.0, close: 2648.5, volume: 90 };
    }
    return {
      time: tSig - (55 - i) * 900_000,
      open: base,
      high: base + 1.4,
      low: base - 0.8,
      close: base + 0.9,
      volume: 55,
    };
  });

  const dummyHwrRegime = {
    allowed: true,
    reason: "ACTIVE_15M_HIGH_WR_REGIME",
    session: "LONDON_OPEN" as const,
    atr: 3.5,
    atrRatio: 1.05,
    inNewsBlackout: false,
  };
  const blockingPdh: MagnetLevel = {
    id: "XAU_PDH_NEAR",
    instrument: "XAUUSD",
    kind: "PDH",
    side: "HIGH",
    price: 2650.5, // Only ~0.4R above entry -> must reject
    createdAt: tSig - 86_400_000,
    mitigated: false,
  };
  const blockedByHtf = evaluateHighWr15mSetup({
    instrument: "XAUUSD",
    profile: MODE_PROFILES.SCALP,
    nowMs: tSig,
    h1Candles: h1Bull,
    m15Candles: m15Bull,
    activeMagnets: [blockingPdh],
    regime: dummyHwrRegime,
    costs: DEFAULT_COSTS.XAUUSD,
    adr10: 35,
    currentDayHigh: 2650,
    currentDayLow: 2642,
    lastSignalTime: null,
    psychTracker: new DeskPsychologyTracker(),
    strategyOverrides: { scalpModel: "HIGH_WR_15M_PULLBACK", entryModel: "MARKET_NEXT_OPEN", targetNetRR: 1.5, allowMagnetFrontRun: true },
  });
  assert.equal(blockedByHtf.status, "REJECTED");
  if (blockedByHtf.status === "REJECTED") {
    assert.equal(blockedByHtf.candidate.status, "REJECTED_BLOCKED_BY_OPPOSING_MAGNET");
  }

  // Front-run PDH sitting at ~1.32R above entry (between 1.15R and 1.50R)
  const frontRunPdh: MagnetLevel = {
    id: "XAU_PDH_FRONT",
    instrument: "XAUUSD",
    kind: "PDH",
    side: "HIGH",
    price: 2657.0,
    createdAt: tSig - 86_400_000,
    mitigated: false,
  };
  const frontRunRes = evaluateHighWr15mSetup({
    instrument: "XAUUSD",
    profile: MODE_PROFILES.SCALP,
    nowMs: tSig,
    h1Candles: h1Bull,
    m15Candles: m15Bull,
    activeMagnets: [frontRunPdh],
    regime: dummyHwrRegime,
    costs: DEFAULT_COSTS.XAUUSD,
    adr10: 35,
    currentDayHigh: 2650,
    currentDayLow: 2642,
    lastSignalTime: null,
    psychTracker: new DeskPsychologyTracker(),
    strategyOverrides: { scalpModel: "HIGH_WR_15M_PULLBACK", entryModel: "MARKET_NEXT_OPEN", targetNetRR: 1.5, allowMagnetFrontRun: true },
  });
  assert.equal(frontRunRes.status, "SIGNAL");
  if (frontRunRes.status === "SIGNAL") {
    assert.equal(frontRunRes.dossier.setupArchetype, "VALUE_SWEEP_RECLAIM");
    assert.ok(frontRunRes.dossier.targetLabel.startsWith("Front-Run PDH"));
    assert.ok(frontRunRes.dossier.takeProfit < frontRunPdh.price);
  }

  // 4. breakevenAtR=0.8 SL-first anti-lookahead & maxHoldMinutes time-stop in computeSignalPhysics
  const physBase = Date.UTC(2026, 11, 21, 10, 0, 0);
  const physSig: TradeDossier = {
    id: "PHYS_BE_1",
    createdAt: physBase,
    instrument: "XAUUSD",
    mode: "SCALP",
    direction: "LONG",
    setupTimeframe: "1h",
    triggerTimeframe: "15m",
    magnetSwept: "15M_VALUE_SWEEP_RECLAIM",
    magnetPrice: 2648,
    htfBias: "BULLISH_DRAW",
    session: "LONDON_OPEN",
    atrRatio: 1.0,
    intendedEntry: 2650,
    stopLoss: 2640,
    takeProfit: 2670,
    targetLabel: "15m Value 1.50R",
    liveSpread: 0.3,
    estimatedRoundTripCost: 0.57,
    grossRR: 2.0,
    netRR: 1.84,
    riskPct: 0.25,
    triggerCandleTime: physBase,
    notes: [],
    decision: "PENDING",
    outcome: "OPEN",
  };

  // Case A: Same bar hits +1.1R AND SL -> must be LOSS (SL before BE ratchet)
  const confirmAt = physBase + TF_MS["15m"];
  const sameBarSl: Candle[] = [
    { time: confirmAt, open: 2650, high: 2662, low: 2639, close: 2641, volume: 10 },
  ];
  const resSameBar = computeSignalPhysics(
    "XAUUSD",
    "SCALP",
    [physSig],
    sameBarSl,
    confirmAt + 5 * 60_000,
    DEFAULT_COSTS.XAUUSD,
    new Map(),
    1.2,
    0,
    0.8
  );
  assert.equal(resSameBar[0].simStatus, "LOSS");
  assert.equal(resSameBar[0].exitReason, "SL");

  // Case B: Bar 0 reaches +0.95R cleanly -> ratchets BE stop -> Bar 1 pulls back through BE stop -> BREAKEVEN / BREAKEVEN_STOP
  const beProtectedBars: Candle[] = [
    { time: confirmAt, open: 2650, high: 2660, low: 2649, close: 2658, volume: 10 },
    { time: confirmAt + 60_000, open: 2658, high: 2658, low: 2648, close: 2649, volume: 10 },
  ];
  const resBe = computeSignalPhysics(
    "XAUUSD",
    "SCALP",
    [physSig],
    beProtectedBars,
    confirmAt + 5 * 60_000,
    DEFAULT_COSTS.XAUUSD,
    new Map(),
    1.2,
    0,
    0.8
  );
  assert.equal(resBe[0].simStatus, "BREAKEVEN");
  assert.equal(resBe[0].exitReason, "BREAKEVEN_STOP");

  // Case C: Time-stop after maxHoldMinutes=2 -> exits at bar close with TIME_STOP_WIN
  const timeStopBars: Candle[] = [
    { time: confirmAt, open: 2650, high: 2654, low: 2649, close: 2653, volume: 10 },
    { time: confirmAt + 60_000, open: 2653, high: 2656, low: 2652, close: 2655, volume: 10 },
    { time: confirmAt + 2 * 60_000, open: 2655, high: 2657, low: 2654, close: 2656, volume: 10 },
  ];
  const resTime = computeSignalPhysics(
    "XAUUSD",
    "SCALP",
    [physSig],
    timeStopBars,
    confirmAt + 10 * 60_000,
    DEFAULT_COSTS.XAUUSD,
    new Map(),
    1.2,
    0,
    undefined,
    2
  );
  assert.equal(resTime[0].simStatus, "WIN");
  assert.equal(resTime[0].exitReason, "TIME_STOP_WIN");

  console.log(
    `PASS [18/19] High-WR 15m v3 & Desk Psychology Guardrails (prefix-invariant, tilt/cooldown/FOMO/climax/Friday guards, HTF magnet front-run, BE@0.8R & time-stop OK)`
  );
}

function testArchitectureV4MultiPlaybook(): void {
  const endMs = Date.UTC(2026, 11, 20, 23, 59, 0);
  const full = generateRealisticDemoCandles("XAUUSD", 45, endMs);
  const prefix = full.slice(0, full.length - 480);
  const prefixEndMs = prefix[prefix.length - 1].time;
  const analysisStartMs = full[0].time + 6 * 86_400_000;

  // 1. Prefix invariance + true dual-timeframe separation (5m for SCALP, 15m for SWING)
  for (const [mode, prodKey] of [
    ["SCALP", "XAUUSD:SCALP"],
    ["SWING", "XAUUSD:SWING"],
  ] as const) {
    const overrides = PRODUCTION_PROFILES[prodKey].overrides;
    const pfx = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode,
      candles1m: prefix,
      analysisStartMs,
      analysisEndMs: prefixEndMs,
      strategyOverrides: overrides,
    });
    const fl = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode,
      candles1m: full,
      analysisStartMs,
      analysisEndMs: endMs,
      strategyOverrides: overrides,
    });

    assert.deepEqual(
      pfx.signals.map((s) => JSON.stringify(s)),
      fl.signals.filter((s) => s.triggerCandleTime <= prefixEndMs).map((s) => JSON.stringify(s)),
      `${prodKey} must be strictly prefix-invariant (zero lookahead)`
    );

    const expectedTrigTf = mode === "SCALP" ? "5m" : "15m";
    for (const s of fl.signals) {
      assert.equal(s.triggerTimeframe, expectedTrigTf, `${prodKey} triggerTimeframe must be ${expectedTrigTf}`);
      assert.ok(s.playbookId, `${prodKey} signal missing playbookId`);
      assert.ok(s.executionRegime, `${prodKey} signal missing executionRegime`);
      if (s.playbookId === "RANGE_SWEEP_REVERSION") {
        assert.equal(s.executionRegime, "CLEAN_RANGE", "P3 Range Sweep must only fire inside CLEAN_RANGE");
      } else {
        assert.ok(
          s.executionRegime === "TREND_BULL" || s.executionRegime === "TREND_BEAR",
          `${s.playbookId} must only fire inside TREND_BULL or TREND_BEAR`
        );
      }
    }

    const bt = runFastBacktest({
      instrument: "XAUUSD",
      mode,
      candles1m: prefix,
      strategyOverrides: overrides,
    });
    assert.equal(
      bt.dossiersGenerated,
      bt.overall.trades + bt.unfilledOrders + bt.skippedWhileBusy + (bt.openAtRangeEnd ? 1 : 0),
      `v4 backtest reconciliation mismatch for ${prodKey}`
    );
    checkFiniteMetrics(`V4_${prodKey}`, bt.overall);
  }

  // 2. HYBRID_CHASE_CAP (MARKET on normal bar <= 1.50 ATR vs 35% LIMIT on impulse > 1.50 ATR) + Soft Magnet Warning
  const tSig = Date.UTC(2026, 11, 21, 9, 0, 0);
  const macroH1: Candle[] = Array.from({ length: 60 }, (_, i) => ({
    time: tSig - (60 - i) * 3_600_000,
    open: 2600 + i * 0.8,
    high: 2602 + i * 0.8,
    low: 2599 + i * 0.8,
    close: 2601.5 + i * 0.8,
    volume: 100,
  }));
  const ctxM15: Candle[] = Array.from({ length: 60 }, (_, i) => ({
    time: tSig - (60 - i) * 900_000,
    open: 2630 + i * 0.35,
    high: 2632 + i * 0.35,
    low: 2629.2 + i * 0.35,
    close: 2631.4 + i * 0.35,
    volume: 80,
  }));

  const buildM5Pullback = (wideImpulseLastBar: boolean): Candle[] =>
    Array.from({ length: 58 }, (_, i) => {
      const b = 2642 + i * 0.12;
      if (i === 52) {
        return { time: tSig - (58 - i) * 300_000, open: 2649.0, high: 2649.3, low: 2647.8, close: 2648.6, volume: 60 };
      }
      if (i === 56) {
        // Pullback sweeping internal swing low & dipping toward EMA20
        return { time: tSig - 2 * 300_000, open: 2648.9, high: 2649.0, low: 2647.3, close: 2648.1, volume: 70 };
      }
      if (i === 57) {
        // Normal bar (~1.1 ATR range) vs Wide impulse bar (~1.9 ATR range, <= 2.6 ATR)
        return wideImpulseLastBar
          ? { time: tSig - 300_000, open: 2648.1, high: 2651.2, low: 2648.0, close: 2651.0, volume: 120 }
          : { time: tSig - 300_000, open: 2648.1, high: 2649.7, low: 2648.0, close: 2649.6, volume: 90 };
      }
      return {
        time: tSig - (58 - i) * 300_000,
        open: b,
        high: b + 0.9,
        low: b - 0.6,
        close: b + 0.4,
        volume: 55,
      };
    });

  const m5Normal = buildM5Pullback(false);
  const m5Impulse = buildM5Pullback(true);
  const cls = classifyExecutionRegime({
    instrument: "XAUUSD",
    mode: "SCALP",
    barTimeMs: tSig,
    contextCandles: ctxM15,
    macroCandles: macroH1,
    lastTriggerBar: m5Normal[m5Normal.length - 1],
  });
  assert.equal(cls.regime.allowed, true, `Expected TREND_BULL regime, got ${cls.regime.reason}`);
  assert.equal(cls.executionRegime, "TREND_BULL");

  const farPdh: MagnetLevel = {
    id: "V4_FAR_PDH",
    instrument: "XAUUSD",
    kind: "PDH",
    side: "HIGH",
    price: 2675,
    createdAt: tSig - 86_400_000,
    mitigated: false,
  };

  const normalHybrid = evaluateV4MultiPlaybookSetup({
    instrument: "XAUUSD",
    profile: MODE_PROFILES.SCALP,
    nowMs: tSig,
    classification: cls,
    triggerCandles: m5Normal,
    activeMagnets: [farPdh],
    costs: DEFAULT_COSTS.XAUUSD,
    adr10: 40,
    currentDayHigh: 2652,
    currentDayLow: 2642,
    lastSignalTime: null,
    psychTracker: new DeskPsychologyTracker(),
    strategyOverrides: {
      scalpModel: "V4_MULTI_PLAYBOOK_5M",
      entryModel: "HYBRID_CHASE_CAP",
      hybridImpulseAtrThreshold: 1.5,
      targetNetRR: 1.25,
      softOpposingMagnetHandling: true,
    },
  });
  assert.equal(normalHybrid.status, "SIGNAL", "Normal bar pullback should emit SIGNAL");
  if (normalHybrid.status === "SIGNAL") {
    assert.equal(normalHybrid.dossier.entryType, "MARKET", "Normal bar <= 1.5 ATR must use MARKET");
    assert.equal(normalHybrid.dossier.playbookId, "TREND_VALUE_PULLBACK");
  }

  const impulseHybrid = evaluateV4MultiPlaybookSetup({
    instrument: "XAUUSD",
    profile: MODE_PROFILES.SCALP,
    nowMs: tSig,
    classification: cls,
    triggerCandles: m5Impulse,
    activeMagnets: [farPdh],
    costs: DEFAULT_COSTS.XAUUSD,
    adr10: 40,
    currentDayHigh: 2652,
    currentDayLow: 2642,
    lastSignalTime: null,
    psychTracker: new DeskPsychologyTracker(),
    strategyOverrides: {
      scalpModel: "V4_MULTI_PLAYBOOK_5M",
      entryModel: "HYBRID_CHASE_CAP",
      hybridImpulseAtrThreshold: 1.5,
      targetNetRR: 1.25,
      softOpposingMagnetHandling: true,
    },
  });
  assert.equal(impulseHybrid.status, "SIGNAL", "Wide impulse bar pullback should emit SIGNAL with 35% LIMIT");
  if (impulseHybrid.status === "SIGNAL") {
    assert.equal(impulseHybrid.dossier.entryType, "LIMIT", "Impulse > 1.5 ATR must switch HYBRID_CHASE_CAP to LIMIT");
    assert.ok(impulseHybrid.dossier.intendedEntry < 2651.0, "Bullish 35% pullback limit must sit below bar.close");
  }

  // Soft opposing-magnet warning (intermediate level at ~0.85R -> soft penalty -8pt) vs hard PDH veto (< 0.65R)
  const intermediateSoftMagnet: MagnetLevel = {
    id: "V4_SOFT_ASIA_H",
    instrument: "XAUUSD",
    kind: "ASIA_HIGH",
    side: "HIGH",
    price: 2651.7,
    createdAt: tSig - 3600_000,
    mitigated: false,
  };
  const softWarnRes = evaluateV4MultiPlaybookSetup({
    instrument: "XAUUSD",
    profile: MODE_PROFILES.SCALP,
    nowMs: tSig,
    classification: cls,
    triggerCandles: m5Normal,
    activeMagnets: [intermediateSoftMagnet, farPdh],
    costs: DEFAULT_COSTS.XAUUSD,
    adr10: 40,
    currentDayHigh: 2652,
    currentDayLow: 2642,
    lastSignalTime: null,
    psychTracker: new DeskPsychologyTracker(),
    strategyOverrides: {
      scalpModel: "V4_MULTI_PLAYBOOK_5M",
      entryModel: "MARKET_NEXT_OPEN",
      targetNetRR: 1.25,
      softOpposingMagnetHandling: true,
    },
  });
  assert.equal(softWarnRes.status, "SIGNAL", "Non-PDH intermediate magnet must warn softly rather than hard veto");
  if (softWarnRes.status === "SIGNAL") {
    assert.ok(softWarnRes.dossier.softMagnetWarning, "Expected softMagnetWarning note");
    assert.equal(softWarnRes.dossier.convictionPenalty, -8, "Expected -8pt convictionPenalty");
  }

  const hardVetoPdh: MagnetLevel = {
    id: "V4_HARD_PDH",
    instrument: "XAUUSD",
    kind: "PDH",
    side: "HIGH",
    price: 2650.4,
    createdAt: tSig - 86_400_000,
    mitigated: false,
  };
  const hardVetoRes = evaluateV4MultiPlaybookSetup({
    instrument: "XAUUSD",
    profile: MODE_PROFILES.SCALP,
    nowMs: tSig,
    classification: cls,
    triggerCandles: m5Normal,
    activeMagnets: [hardVetoPdh],
    costs: DEFAULT_COSTS.XAUUSD,
    adr10: 40,
    currentDayHigh: 2652,
    currentDayLow: 2642,
    lastSignalTime: null,
    psychTracker: new DeskPsychologyTracker(),
    strategyOverrides: {
      scalpModel: "V4_MULTI_PLAYBOOK_5M",
      entryModel: "MARKET_NEXT_OPEN",
      targetNetRR: 1.25,
      softOpposingMagnetHandling: true,
    },
  });
  assert.equal(hardVetoRes.status, "REJECTED", "PDH < 0.65R ahead must still hard-veto");
  if (hardVetoRes.status === "REJECTED") {
    assert.equal(hardVetoRes.candidate.status, "REJECTED_BLOCKED_BY_OPPOSING_MAGNET");
  }

  console.log(
    "PASS [19/19] Architecture v4 Multi-Playbook (5m/15m dual separation, prefix-invariance, playbook isolation, HYBRID_CHASE_CAP & soft-magnet handling)"
  );
}

async function main() {
  const started = Date.now();
  testCorePurity();
  testDynamicFiveDayChunkPlanner();
  await testMultiChunkMergeAndDedup();
  testStartToEndAnalysisAndWarmupIsolation();
  testRingBufferBoundsAndGaps();
  testSameTickArmConfirmGuard();
  testBacktestPhysicsAndReconciliation();
  testSqliteStorePersistence();
  testDeepDiagnosticReport();
  testP0RegressionGuards();
  testEmbargoedValidationSplits();
  testInclusiveFinageEndDateAndGapResume();
  testPhase3ExperimentFlags();
  testPhase4EntryMechanics();
  testPhase5ProductionAndParity();
  testScalpV2EngineAndGrading();
  testMakerCostsAndAutoTriage();
  testHighWr15mAndPsychologyGuardrails();
  testArchitectureV4MultiPlaybook();
  console.log(`\nALL 19 VERIFICATION CHECKS PASSED in ${Date.now() - started} ms`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
