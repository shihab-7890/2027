import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runFastBacktest } from "../src/core/backtest-runner";
import {
  canonicalizeJson,
  computeDeterministicConfigHash,
  resolveEffectiveDeskConfig,
} from "../src/core/config-resolver";
import { reconcileLiveFills, type LiveFillRecord, type LiveSimRefTrade } from "../src/core/phase4-reconciliation";
import { MtdDrawdownLadder, isDossierAdmittedByPolicy } from "../src/core/portfolio-risk";
import { PRODUCTION_PROFILES } from "../src/core/production-profiles";
import { analyzeMergedCandlesStartToEnd } from "../src/core/range-analyzer";
import { buildDeepReportMarkdown } from "../src/core/report-builder";
import { estimateRoundTripCost } from "../src/core/sweep-trigger";
import {
  TF_MS,
  resolveCostModelForPreset,
  type Candle,
  type TradeDossier,
} from "../src/core/types";
import { generateRealisticDemoCandles } from "../src/data/demo-generator";
import { ThinDeskStore } from "../src/db/store";

function makeMinimalDossier(overrides: Partial<TradeDossier> = {}): TradeDossier {
  const triggerCandleTime = Date.parse("2026-06-15T10:00:00Z");
  return {
    id: `dos-${triggerCandleTime}-${Math.random().toString(36).slice(2, 6)}`,
    instrument: "XAUUSD",
    mode: "SCALP",
    direction: "LONG",
    createdAt: triggerCandleTime + TF_MS["5m"],
    triggerCandleTime,
    triggerTimeframe: "5m",
    setupTimeframe: "15m",
    session: "LONDON",
    htfBias: "BULLISH",
    magnetSwept: "ASIA_LOW",
    magnetPrice: 3300,
    sweepPrice: 3299.2,
    structureShiftPrice: 3302.5,
    intendedEntry: 3303.0,
    stopLoss: 3299.0,
    takeProfit: 3308.0,
    grossRR: 1.25,
    netRR: 1.19,
    liveSpread: 0.14,
    estimatedRoundTripCost: 0.25,
    riskPct: 0.25,
    atrRatio: 1.0,
    setupGrade: "A+",
    convictionScore: 86,
    deskRecommendation: "AUTO_APPROVE",
    deskStatus: "PENDING",
    decision: "PENDING",
    outcome: "OPEN",
    scoreBreakdown: [],
    checklist: [],
    reasons: [],
    entryType: "MARKET",
    playbookId: "RANGE_SWEEP_REVERSION",
    riskTier: "A_PLUS",
    ...overrides,
  } as TradeDossier;
}

describe("Phase 2 — Shared Configuration Resolver & Parity", () => {
  it("preserves frozen production default XAUUSD:SCALP -> V4_MULTI_PLAYBOOK_5M when variant omitted", () => {
    assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");
    const res = resolveEffectiveDeskConfig({ instrument: "XAUUSD", mode: "SCALP" });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.config.scalpVariant, "V4_MULTI_PLAYBOOK_5M");
    assert.equal(res.config.costPreset, "FINAGE_STRESS");
    assert.match(res.config.effectiveConfigFingerprint, /^cfg-[0-9a-f]{16}$/);
  });

  it("never drops explicit V4_5_COMPOUNDER + RAW_ECN + News ON + Cap 3 overrides and produces deterministic fingerprint", () => {
    const a = resolveEffectiveDeskConfig({
      instrument: "XAUUSD",
      mode: "SCALP",
      scalpVariant: "V4_5_COMPOUNDER",
      costPreset: "RAW_ECN",
      enableMacroNewsBlackout: true,
      maxDailyTrades: 3,
      autoApprovePolicy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    });
    const b = resolveEffectiveDeskConfig({
      autoApprovePolicy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
      maxDailyTrades: 3,
      enableMacroNewsBlackout: true,
      costPreset: "RAW_ECN",
      scalpVariant: "V4_5_COMPOUNDER",
      mode: "SCALP",
      instrument: "XAUUSD",
    });
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    if (!a.ok || !b.ok) return;
    assert.equal(a.config.effectiveConfigFingerprint, b.config.effectiveConfigFingerprint);
    assert.equal(a.config.canonicalConfigJson, b.config.canonicalConfigJson);
    assert.equal(a.config.strategyOverrides.scalpModel, "V4_5_COMPOUNDER");
    assert.equal(a.config.strategyOverrides.costPreset, "RAW_ECN");
    assert.equal(a.config.strategyOverrides.enableMacroNewsBlackout, true);
    assert.equal(a.config.strategyOverrides.maxDailyTrades, 3);
    assert.equal(a.config.strategyOverrides.autoApprovePolicy, "AUTO_A_PLUS_PLUS_HIGH_ATR");

    // Different cap MUST produce a different fingerprint
    const c = resolveEffectiveDeskConfig({
      instrument: "XAUUSD",
      mode: "SCALP",
      scalpVariant: "V4_5_COMPOUNDER",
      costPreset: "RAW_ECN",
      enableMacroNewsBlackout: true,
      maxDailyTrades: 2,
      autoApprovePolicy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    });
    assert.equal(c.ok, true);
    if (!c.ok) return;
    assert.notEqual(a.config.effectiveConfigFingerprint, c.config.effectiveConfigFingerprint);
  });

  it("enforces BTCUSD / XAUUSD separation (ignores XAUUSD macro news blackout with explicit warning)", () => {
    const res = resolveEffectiveDeskConfig({
      instrument: "BTCUSD",
      mode: "SCALP",
      enableMacroNewsBlackout: true,
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.config.enableMacroNewsBlackout, false);
    assert.equal(res.config.strategyOverrides.enableMacroNewsBlackout, false);
    assert.equal(res.config.warnings.length > 0, true);
    assert.match(res.config.warnings[0], /BTCUSD/);
  });

  it("rejects invalid inputs cleanly instead of silently falling back", () => {
    assert.equal(resolveEffectiveDeskConfig({ instrument: "EURUSD" }).ok, false);
    assert.equal(resolveEffectiveDeskConfig({ mode: "HFT" }).ok, false);
    assert.equal(resolveEffectiveDeskConfig({ costPreset: "FREE" }).ok, false);
    assert.equal(resolveEffectiveDeskConfig({ scalpVariant: "UNKNOWN_V99" }).ok, false);
    assert.equal(resolveEffectiveDeskConfig({ maxDailyTrades: 0 }).ok, false);
    assert.equal(resolveEffectiveDeskConfig({ maxDailyTrades: 2.5 }).ok, false);
    assert.equal(resolveEffectiveDeskConfig({ costMultiplier: -1 }).ok, false);
    assert.equal(resolveEffectiveDeskConfig({ fromIso: "2026-05-10", toIso: "2026-05-01" }).ok, false);
  });

  it("canonicalizeJson sorts nested keys identically regardless of insertion order", () => {
    const h1 = computeDeterministicConfigHash(canonicalizeJson({ b: 1, a: { z: 2, y: 3 } }));
    const h2 = computeDeterministicConfigHash(canonicalizeJson({ a: { y: 3, z: 2 }, b: 1 }));
    assert.equal(h1, h2);
  });
});

describe("Phase 2 — Causal Policy Admission & Zero Pending Trade Contamination", () => {
  it("MANUAL_ONLY policy emits zero approved/filled trades and isolates all signals to counterfactuals", () => {
    const candles = generateRealisticDemoCandles("XAUUSD", 25);
    const startMs = candles[Math.floor(candles.length * 0.2)].time;
    const endMs = candles[candles.length - 1].time;
    const cfg = resolveEffectiveDeskConfig({
      instrument: "XAUUSD",
      mode: "SCALP",
      scalpVariant: "V4_5_COMPOUNDER",
      costPreset: "RAW_ECN",
      autoApprovePolicy: "MANUAL_ONLY",
    });
    assert.equal(cfg.ok, true);
    if (!cfg.ok) return;

    const res = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: candles,
      analysisStartMs: startMs,
      analysisEndMs: endMs,
      costModel: cfg.config.costModel,
      strategyOverrides: cfg.config.strategyOverrides,
      autoApprovePolicy: "MANUAL_ONLY",
    });

    const pc = res.analysisStats.pipelineCounts;
    assert.ok(pc);
    assert.equal(pc.approvedSignals, 0);
    assert.equal(pc.filledTrades, 0);
    assert.equal(pc.closedTrades, 0);
    assert.equal(pc.overlapSkippedSignals, 0);
    for (const s of res.signals) {
      assert.notEqual(s.decision, "APPROVED");
      assert.notEqual(s.deskStatus, "OVERLAP_INFO");
    }
    for (const p of res.signalPhysics) {
      assert.equal(p.overlapSkipped, false);
      assert.equal(p.fillTime, null);
    }
  });

  it("runFastBacktest under MANUAL_ONLY executes zero trades and zero busy-skips", () => {
    const candles = generateRealisticDemoCandles("XAUUSD", 25);
    const res = runFastBacktest({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: candles,
      autoApprovePolicy: "MANUAL_ONLY",
      strategyOverrides: {
        scalpModel: "V4_5_COMPOUNDER",
        costPreset: "RAW_ECN",
      },
    });
    assert.equal(res.overall.trades, 0);
    assert.equal(res.skippedWhileBusy, 0);
    assert.equal(res.unfilledOrders, 0);
  });

  it("causal policy admission agrees across range-analyzer signals and admission predicate", () => {
    const candles: Candle[] = generateRealisticDemoCandles("XAUUSD", 30);
    const startMs = candles[Math.floor(candles.length * 0.2)].time;
    const endMs = candles[candles.length - 1].time;
    const cfg = resolveEffectiveDeskConfig({
      instrument: "XAUUSD",
      mode: "SCALP",
      scalpVariant: "V4_5_COMPOUNDER",
      costPreset: "RAW_ECN",
      autoApprovePolicy: "AUTO_A_PLUS_ONLY",
    });
    assert.equal(cfg.ok, true);
    if (!cfg.ok) return;

    const res = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: candles,
      analysisStartMs: startMs,
      analysisEndMs: endMs,
      costModel: cfg.config.costModel,
      strategyOverrides: cfg.config.strategyOverrides,
      autoApprovePolicy: "AUTO_A_PLUS_ONLY",
    });

    const physById = new Map(res.signalPhysics.map((p) => [p.dossierId, p]));
    for (const s of res.signals) {
      const p = physById.get(s.id);
      if (!p) continue;
      if (!isDossierAdmittedByPolicy(s, "AUTO_A_PLUS_ONLY")) {
        assert.equal(p.overlapSkipped, false, `Unapproved signal ${s.id} must never be OVERLAP_INFO`);
        assert.equal(p.fillTime, null, `Unapproved signal ${s.id} must never fill`);
        assert.notEqual(s.decision, "APPROVED");
      } else if (s.deskStatus !== "OVERLAP_INFO") {
        assert.equal(s.decision, "APPROVED");
        if (s.decidedAt !== undefined && p.exitTime !== null) {
          assert.equal(s.decidedAt <= p.exitTime, true, "Causal decidedAt must precede exitTime");
        }
      }
    }
    const pc = res.analysisStats.pipelineCounts;
    assert.ok(pc);
    assert.equal(
      pc.emittedSignals,
      pc.approvedSignals + pc.pendingReviewSignals + pc.autoVetoedSignals
    );
  });

  it("delayed manual approval is causal (expired approval stays UNFILLED, never retroactive)", () => {
    const candles = generateRealisticDemoCandles("XAUUSD", 25);
    const startMs = candles[Math.floor(candles.length * 0.2)].time;
    const endMs = candles[candles.length - 1].time;
    const baseRun = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: candles,
      analysisStartMs: startMs,
      analysisEndMs: endMs,
      strategyOverrides: { scalpModel: "V4_5_COMPOUNDER", costPreset: "RAW_ECN" },
      autoApprovePolicy: "MANUAL_ONLY",
    });
    if (baseRun.signals.length === 0) return; // Deterministic generator guard

    const target = baseRun.signals[0];
    const farPastExpiry = target.triggerCandleTime + 120 * 60_000;
    const delayedRun = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: candles,
      analysisStartMs: startMs,
      analysisEndMs: endMs,
      strategyOverrides: { scalpModel: "V4_5_COMPOUNDER", costPreset: "RAW_ECN" },
      autoApprovePolicy: "MANUAL_ONLY",
      manualApprovals: { [target.id]: farPastExpiry },
    });
    const phys = delayedRun.signalPhysics.find((p) => p.dossierId === target.id);
    assert.equal(phys?.simStatus, "UNFILLED");
    assert.equal(phys?.fillTime, null);
  });
});

describe("Phase 2 — Cost Integrity, Spread Audit & Half-Spread Overlap Transparency", () => {
  it("estimateRoundTripCost never double-counts spread, commission, or slippage", () => {
    const raw = resolveCostModelForPreset("XAUUSD", "RAW_ECN");
    const est = estimateRoundTripCost("XAUUSD", 3300, raw, undefined, "MARKET");
    assert.equal(Number(est.roundTripCost.toFixed(4)), 0.25);
    assert.equal(
      Number((est.entryEmbeddedCost + est.remainingExitCost).toFixed(4)),
      Number(est.roundTripCost.toFixed(4))
    );

    const stress = resolveCostModelForPreset("XAUUSD", "FINAGE_STRESS");
    const estStress = estimateRoundTripCost("XAUUSD", 3300, stress, undefined, "MARKET");
    assert.equal(Number(estStress.roundTripCost.toFixed(4)), 0.57);
    assert.equal(
      Number((estStress.entryEmbeddedCost + estStress.remainingExitCost).toFixed(4)),
      Number(estStress.roundTripCost.toFixed(4))
    );
  });

  it("reconcileLiveFills exposes estimatedSpreadOverlapUsd & adjustedAllInCostUsdPerOz without breaking legacy contract", () => {
    const t0 = Date.parse("2026-12-15T09:00:00Z");
    const sims: LiveSimRefTrade[] = [
      {
        dossierId: "s-1",
        instrument: "XAUUSD",
        direction: "LONG",
        triggerTime: t0,
        fillTime: t0 + 60_000,
        exitTime: t0 + 30 * 60_000,
        entryPrice: 4000.0,
        exitPrice: 4010.0,
        stopLoss: 3992.0,
        takeProfit: 4010.0,
        spread: 0.14,
        roundTripCost: 0.25,
        simStatus: "WIN",
        netR: 1.25,
        approved: true,
      },
    ];
    const fills: LiveFillRecord[] = [
      {
        id: "lf-1",
        dossierId: "s-1",
        instrument: "XAUUSD",
        direction: "LONG",
        status: "FILLED",
        fillTime: t0 + 60_000,
        exitTime: t0 + 30 * 60_000,
        brokerFillPrice: 4000.2,
        brokerExitPrice: 4010.0,
        brokerSpreadUsd: 0.34,
        brokerCommissionUsd: 0.07,
        brokerSwapUsd: 0,
        brokerSlippageUsd: 0,
        brokerNetR: 1.15,
        lotSize: 0.01,
        notes: "",
        createdAt: t0,
      },
    ];
    const summary = reconcileLiveFills(fills, sims);
    const row = summary.rows[0] as unknown as {
      allInCostUsdPerOz: number;
      estimatedSpreadOverlapUsd?: number;
      adjustedAllInCostUsdPerOz?: number;
    };
    assert.equal(row.allInCostUsdPerOz, 0.61); // legacy sum: 0.34 + 0.07 + 0 + 0.20
    assert.equal(row.estimatedSpreadOverlapUsd, 0.1); // 0.5 * (0.34 - 0.14)
    assert.equal(row.adjustedAllInCostUsdPerOz, 0.51);
  });

  it("wideStopLimitRecovery in v4-playbook-engine uses gateCostModel when decoupled", () => {
    const src = fs.readFileSync("src/core/v4-playbook-engine.ts", "utf8");
    assert.match(src, /const recGateCost = gateCostModel/);
    assert.match(src, /3\.5 \* recGateCost\.roundTripCost/);
    assert.match(src, /4\.0 \* recGateCost\.roundTripCost/);
  });
});

describe("Phase 2 — ThinDeskStore Causal decidedAt, UTC MTD Hysteresis, Replay Isolation & Idempotency", () => {
  it("stamps causal decidedAt on applyAutoTriage and deduplicates repeated saves", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "finage-p2-store-"));
    const dbPath = path.join(tmpDir, "test.sqlite");
    const store = new ThinDeskStore(dbPath);
    try {
      const d = makeMinimalDossier({ id: "dos-causal-1" });
      store.saveDossier(d);
      store.saveDossier(d); // Idempotent rerun
      assert.equal(store.listDossiers(100).length, 1);

      const res = store.applyAutoTriage(d.id, "AUTO_A_PLUS_ONLY");
      assert.equal(res.changed, true);
      const expectedDecisionMs = d.triggerCandleTime + TF_MS[d.triggerTimeframe];
      assert.equal(res.dossier?.decidedAt, expectedDecisionMs);
      assert.equal(res.dossier?.decision, "APPROVED");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("computes MTD summary by UTC exit month with High-ATR 0.75x weighting, hysteresis, and liveOnly isolation", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "finage-p2-mtd-"));
    const dbPath = path.join(tmpDir, "test.sqlite");
    const store = new ThinDeskStore(dbPath);
    try {
      // Trade 1: exited in May 2026 UTC (must NOT count in June 2026 UTC)
      const mayTrade = makeMinimalDossier({
        id: "t-may",
        triggerCandleTime: Date.parse("2026-05-31T22:00:00Z"),
        decision: "APPROVED",
      });
      store.saveDossier(mayTrade);
      store.updateDecision(mayTrade.id, "APPROVED", "ok", Date.parse("2026-05-31T22:05:00Z"));
      store.saveSimulatedPhysics({
        dossierId: mayTrade.id,
        simStatus: "LOSS",
        fillTime: Date.parse("2026-05-31T22:06:00Z"),
        exitTime: Date.parse("2026-05-31T23:55:00Z"),
        fillPrice: 3300,
        exitPrice: 3296,
        mfeR: 0,
        maeR: 1,
        barsHeld: 109,
        netR: -1.0,
        overlapSkipped: false,
        note: "",
      });

      // Trade 2: High-ATR loss in June 2026 UTC (sim only, -4.0R raw => -3.0R weighted)
      const juneSim = makeMinimalDossier({
        id: "t-june-sim",
        triggerCandleTime: Date.parse("2026-06-02T10:00:00Z"),
        atrRatio: 2.0,
        riskTier: "HIGH_VOL_A_PLUS",
      });
      store.saveDossier(juneSim);
      store.updateDecision(juneSim.id, "APPROVED", "ok", Date.parse("2026-06-02T10:05:00Z"));
      store.saveSimulatedPhysics({
        dossierId: juneSim.id,
        simStatus: "LOSS",
        fillTime: Date.parse("2026-06-02T10:06:00Z"),
        exitTime: Date.parse("2026-06-02T10:30:00Z"),
        fillPrice: 3300,
        exitPrice: 3296,
        mfeR: 0,
        maeR: 1,
        barsHeld: 24,
        netR: -4.0,
        overlapSkipped: false,
        note: "",
      });

      const juneRef = Date.parse("2026-06-15T12:00:00Z");
      const combined = store.getMtdPnlSummary(juneRef, { highVolAtrRiskMult: 0.75 });
      assert.equal(combined.mtdMonthUtc, "2026-06");
      assert.equal(combined.closedTradesCount, 1);
      assert.equal(combined.rawMtdPnlR, -4.0);
      assert.equal(combined.mtdPnlR, -3.0);
      assert.equal(combined.mtdLadderMult, 0.75);

      // Replay isolation: liveOnly excludes simulation-only dossiers
      const liveOnly = store.getMtdPnlSummary(juneRef, { liveOnly: true });
      assert.equal(liveOnly.basis, "LIVE_MANUAL_ONLY");
      assert.equal(liveOnly.closedTradesCount, 0);
      assert.equal(liveOnly.mtdPnlR, 0);
      assert.equal(liveOnly.mtdLadderMult, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("MtdDrawdownLadder hysteresis matches UTC exit month reset cleanly", () => {
    const ladder = new MtdDrawdownLadder();
    ladder.recordClosedTrade(Date.parse("2026-06-01T12:00:00Z"), -3.5);
    assert.equal(ladder.getRiskMultiplier(Date.parse("2026-06-01T13:00:00Z")).mult, 0.75);
    // Small recovery stays throttled until hysteresis threshold cleared
    ladder.recordClosedTrade(Date.parse("2026-06-02T12:00:00Z"), 0.8);
    assert.equal(ladder.getRiskMultiplier(Date.parse("2026-06-02T13:00:00Z")).mult, 0.75);
    // New UTC month resets cleanly to 1.0x
    assert.equal(ladder.getRiskMultiplier(Date.parse("2026-07-01T00:00:00Z")).mult, 1);
  });
});

describe("Phase 2 — Report Builder Cost Label & Pure Core Boundary", () => {
  it("buildDeepReportMarkdown prints actual RAW_ECN costPreset, config fingerprint, and pipelineCounts", () => {
    const md = buildDeepReportMarkdown({
      instrument: "XAUUSD",
      mode: "SCALP",
      sourceUsed: "DEMO_SIMULATION",
      fetchedAt: Date.parse("2026-06-15T12:00:00Z"),
      durationMs: 120,
      liveSpread: 0.14,
      strategyProfile: {
        key: "XAUUSD:SCALP",
        status: "V4_VALIDATED",
        badgeLabel: "V4.5",
        useBaseline: false,
        scalpVariant: "V4_5_COMPOUNDER",
        autoApprovePolicy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
        effectiveConfigFingerprint: "cfg-0123456789abcdef",
        overrides: {
          costPreset: "RAW_ECN",
          enableMacroNewsBlackout: true,
        },
      } as Parameters<typeof buildDeepReportMarkdown>[0]["strategyProfile"],
      fetchReport: {
        totalChunks: 1,
        chunksFetchedFromApi: 0,
        chunksReusedFromCache: 1,
        failedChunks: [],
        warmupStartIso: "2026-05-28",
        analysisStartIso: "2026-06-01",
        analysisEndIso: "2026-06-15",
        totalMerged1mBars: 1000,
        fetchDurationMs: 5,
      },
      analysisStats: {
        warmupBarsProcessed: 200,
        evaluationBarsProcessed: 800,
        totalBarsProcessed: 1000,
        activeRegimeEvaluations: 100,
        blockedBySession: 10,
        blockedByAtr: 5,
        blockedByNews: 2,
        signalsFound: 0,
        longSignals: 0,
        shortSignals: 0,
        analysisDurationMs: 50,
        pipelineCounts: {
          detectedCandidates: 12,
          emittedSignals: 3,
          approvedSignals: 1,
          manualApprovedSignals: 0,
          pendingReviewSignals: 1,
          autoVetoedSignals: 1,
          burstSuppressedSignals: 0,
          overlapSkippedSignals: 0,
          unfilledSignals: 0,
          filledTrades: 1,
          closedTrades: 1,
          openAtEndTrades: 0,
        },
      },
      dataQuality: {
        evalBars1m: 800,
        eligibleMinutes: 800,
        gapEvents: 0,
        missingMinutes: 0,
        largestGapMinutes: 0,
        gapped5m: 0,
        gapped15m: 0,
        gapped1h: 0,
        gapped4h: 0,
      },
      snapshot: {
        instrument: "XAUUSD",
        mode: "SCALP",
        lastTime: Date.parse("2026-06-15T12:00:00Z"),
        lastPrice: 3300,
        htfBias: "BULLISH",
        regime: {
          allowed: true,
          reason: "OK",
          session: "LONDON",
          atrRatio: 1,
          inNewsBlackout: false,
        },
        activeMagnets: [],
        sessionLevels: {
          asiaHigh: null,
          asiaLow: null,
          londonHigh: null,
          londonLow: null,
          nyHigh: null,
          nyLow: null,
          pdh: null,
          pdl: null,
          pwh: null,
          pwl: null,
        },
        psychology: {
          mentalState: "CALM",
          tradesToday: 0,
          dailyPnlR: 0,
          consecutiveLosses: 0,
          consecutiveWins: 0,
          adrUsedPct: 0.45,
          ema20DistAtr: 0.8,
          trendStack: "BULL_ALIGNED",
          canTrade: true,
          blockReason: null,
          blockDetail: "",
          cooldownUntilMs: null,
        },
        metrics: { ema20: 3300, ema50: 3298, ema200: 3290, atr14: 2.5 },
      } as unknown as Parameters<typeof buildDeepReportMarkdown>[0]["snapshot"],
      signals: [],
      candidates: [],
      signalPhysics: [],
    });

    assert.match(md, /Historical Cost Basis:\*\* `RAW_ECN`/);
    assert.doesNotMatch(md, /Deterministic `DEFAULT_COSTS\[XAUUSD\]`/);
    assert.match(md, /cfg-0123456789abcdef/);
    assert.match(md, /Pipeline Denominators:\*\* Detected 12 → Emitted 3 → Approved 1/);
  });

  it("src/core/config-resolver.ts remains 100% pure TypeScript (zero node/next/react/db/env/fetch)", () => {
    const content = fs.readFileSync("src/core/config-resolver.ts", "utf8");
    const forbidden = [
      /from\s+["']node:/,
      /from\s+["']next/,
      /from\s+["']react/,
      /from\s+["']better-sqlite3/,
      /from\s+["']ws["']/,
      /\bprocess\.env\b/,
      /\bfetch\s*\(/,
    ];
    for (const pat of forbidden) {
      assert.equal(pat.test(content), false, `Forbidden import/reference matched: ${pat}`);
    }
  });
});
