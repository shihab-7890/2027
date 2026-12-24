/**
 * Lightweight, zero-dependency automated verification suite for finage-desk-nextjs.
 * Usage: npm run verify
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runFastBacktest } from "../src/core/backtest-runner";
import { StrategyEngine } from "../src/core/engine";
import { MagnetMap } from "../src/core/magnets";
import { analyzeMergedCandlesStartToEnd, computeSignalPhysics } from "../src/core/range-analyzer";
import { evaluateRegimeGate, isXauMarketClosedUtc } from "../src/core/regime-gate";
import { buildDeepReportJson, buildDeepReportMarkdown } from "../src/core/report-builder";
import { MtfRingAggregator } from "../src/core/ring-buffer";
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
  type Timeframe,
  type TradeDossier,
  type TradingMode,
} from "../src/core/types";
import { generateRealisticDemoCandles } from "../src/data/demo-generator";
import {
  buildDynamicFinageChunks,
  fetchMergedFinageRange,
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
  assert.ok(files.length >= 10, `Expected >=10 core files, found ${files.length}`);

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
        // Sufficient coverage for 5d BTC chunk (~7200 * 0.7 = 5040)
        return Array.from({ length: 5000 }, (_, i) => ({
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
  assert.ok(md.includes("## 1. Automated Strategy-Improvement Bottlenecks"));
  assert.ok(md.includes("## 3. Sweep Candidate Funnel & Rejection Audit"));
  assert.ok(md.includes("Single-Position Portfolio Sim:"));
  assert.ok(md.includes("## 7. Structured JSON Appendix"));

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
    "PASS [10/10] P0 Regression Guards (weekend strip, gap invariant, news disabled, magnet dedup, slot-5 expiry, overlap skip)"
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
  console.log(`\nALL 10 VERIFICATION CHECKS PASSED in ${Date.now() - started} ms`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
