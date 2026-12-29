import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  checkPreExitDecisionLock,
  computeHumanVetoScorecard,
  computeMtdLadderMultiplier,
  formatDstRolloverCountdown,
  parseLiveFillsCsv,
  reconcileLiveFills,
  type LiveFillRecord,
  type LiveSimRefTrade,
} from "../src/core/phase4-reconciliation";
import {
  OPT_IN_PHASE3_PROFILES,
  OPT_IN_V44_PROFILES,
  PRODUCTION_PROFILES,
  resolveScalpProfile,
} from "../src/core/production-profiles";
import { buildTradeThesisFromDossier } from "../src/core/trade-thesis";
import type { TradeDossier } from "../src/core/types";
import { ThinDeskStore } from "../src/db/store";

function makeDossier(id: string, triggerMs: number): TradeDossier {
  return {
    id,
    createdAt: triggerMs,
    instrument: "XAUUSD",
    mode: "SCALP",
    direction: "LONG",
    setupTimeframe: "15m",
    triggerTimeframe: "5m",
    magnetSwept: "PDL",
    magnetPrice: 4000,
    htfBias: "BULLISH_DRAW",
    session: "LONDON_OPEN",
    atrRatio: 1.15,
    intendedEntry: 4002.0,
    stopLoss: 3994.0,
    takeProfit: 4012.0,
    targetLabel: "PDH",
    liveSpread: 0.14,
    estimatedRoundTripCost: 0.25,
    grossRR: 1.25,
    netRR: 1.22,
    riskPct: 0.25,
    triggerCandleTime: triggerMs,
    notes: ["Body 65%"],
    decision: "PENDING",
    outcome: "OPEN",
    setupGrade: "A+",
    convictionScore: 86,
    riskTier: "A_PLUS",
    opposingWallDistNetR: 0.72,
    psychologyContext: {
      trendStack: "BULL_STACK",
      setupArchetype: "TREND_VALUE_PULLBACK",
      adrUsedPct: 0.42,
      ema20DistAtr: 0.35,
      dealingRangePos: 0.28,
      triggerBarRangeAtr: 0.9,
      tradesTodayAtEntry: 0,
      dailyPnlRAtEntry: 0,
      consecutiveLossesAtEntry: 0,
      mentalState: "CALM",
      guardrailChecksPassed: ["WALL_OK"],
    },
  };
}

describe("Phase 4: Live Reconciliation, Human Veto Lift, Pre-Exit Lock & Retirement", () => {
  it("1. V4_5_ALL_WEATHER is retired (RETIRED_OVERFIT_HOLDOUT) and V4_5_COMPOUNDER & baselines stay frozen", () => {
    const aw = resolveScalpProfile("XAUUSD", "V4_5_ALL_WEATHER");
    assert.equal(aw.status, "RETIRED_OVERFIT_HOLDOUT");
    assert.equal(OPT_IN_PHASE3_PROFILES.V4_5_ALL_WEATHER.status, "RETIRED_OVERFIT_HOLDOUT");
    assert.match(aw.badgeLabel, /RETIRED/i);

    const comp = resolveScalpProfile("XAUUSD", "V4_5_COMPOUNDER");
    assert.equal(comp.status, "V4_VALIDATED");
    assert.equal(comp.overrides.hardOpposingWallDistNetR, 0.25);
    assert.equal(comp.overrides.signalGateReferenceCostPreset, "FINAGE_STRESS");
    assert.equal(comp.overrides.autoApprovePolicy, "AUTO_A_PLUS_PLUS_HIGH_ATR");
    assert.equal(comp.overrides.dstRolloverFlatEt, true);
    assert.equal(comp.overrides.useEntryDayKeyRisk, true);
    assert.equal(comp.overrides.mtdSoftLadder, true);
    assert.equal(comp.overrides.allowHighAtrExpansion, true);
    assert.equal(comp.overrides.highVolAtrRiskMult, 0.75);

    assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");
    assert.equal(OPT_IN_V44_PROFILES.C3B_GATES_DR88.overrides.trendLongMaxDrPos, 0.88);
  });

  it("2. Broker drift math computes slippage, all-in cost ($/oz), missedSignalPct, cumulativeRDelta & amber warnings", () => {
    const t0 = Date.parse("2026-12-15T09:00:00Z");
    const sims: LiveSimRefTrade[] = [
      {
        dossierId: "sig-1",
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
      {
        dossierId: "sig-2",
        instrument: "XAUUSD",
        direction: "SHORT",
        triggerTime: t0 + 120 * 60_000,
        fillTime: t0 + 121 * 60_000,
        exitTime: t0 + 160 * 60_000,
        entryPrice: 4015.0,
        exitPrice: 4023.0,
        stopLoss: 4023.0,
        takeProfit: 4005.0,
        spread: 0.14,
        roundTripCost: 0.25,
        simStatus: "LOSS",
        netR: -1.0,
        approved: true,
      },
    ];

    const fills: LiveFillRecord[] = [
      {
        id: "lf-1",
        dossierId: "sig-1",
        instrument: "XAUUSD",
        direction: "LONG",
        status: "FILLED",
        fillTime: t0 + 90_000,
        exitTime: t0 + 30 * 60_000,
        brokerFillPrice: 4000.2, // +$0.20 adverse slip on LONG
        brokerExitPrice: 4010.0,
        brokerSpreadUsd: 0.18,
        brokerCommissionUsd: 0.07,
        brokerSwapUsd: 0.02,
        brokerSlippageUsd: 0,
        brokerNetR: 1.15, // ΔR = -0.10
        lotSize: 0.01,
        notes: "",
        createdAt: t0,
      },
      {
        id: "lf-2",
        dossierId: null,
        instrument: "XAUUSD",
        direction: "SHORT",
        status: "MISSED",
        fillTime: t0 + 122 * 60_000, // matches sig-2 within ±5m
        exitTime: null,
        brokerFillPrice: null,
        brokerExitPrice: null,
        brokerSpreadUsd: 0,
        brokerCommissionUsd: 0,
        brokerSwapUsd: 0,
        brokerSlippageUsd: 0,
        brokerNetR: null,
        lotSize: null,
        notes: "requote",
        createdAt: t0,
      },
    ];

    const summary = reconcileLiveFills(fills, sims);
    assert.equal(summary.matchedTrades, 2);
    assert.equal(summary.filledCount, 1);
    assert.equal(summary.missedLoggedCount, 1);
    assert.equal(summary.avgEntrySlippageUsd, 0.2);
    // All-in = 0.18 spread + 0.07 comm + 0.02 swap + 0.20 slip = $0.47/oz (> $0.35!)
    assert.equal(summary.avgAllInCostUsdPerOz, 0.47);
    assert.equal(summary.missedSignalPct, 50);
    assert.equal(summary.cumulativeRDelta, -0.1);
    assert.equal(summary.highCostWarning, true);
    assert.equal(summary.highMissWarning, true);
    assert.equal(summary.amberWarning, true);
    assert.equal(summary.verdict, "WARN_DRIFT");

    // Verify CSV parser handles FILLED + MISSED + swap/commission
    const csv = [
      "dossierId,instrument,direction,status,fillTime,brokerFillPrice,brokerSpreadUsd,brokerCommissionUsd,brokerSwapUsd,brokerNetR",
      "sig-1,XAUUSD,LONG,FILLED,2026-12-15T09:01:00Z,4000.10,0.12,0.07,0.00,1.20",
      "sig-2,XAUUSD,SHORT,MISSED,2026-12-15T11:01:00Z,,0,0,0,",
    ].join("\n");
    const parsed = parseLiveFillsCsv(csv);
    assert.equal(parsed.errors.length, 0);
    assert.equal(parsed.fills.length, 2);
    assert.equal(parsed.fills[0].status, "FILLED");
    assert.equal(parsed.fills[1].status, "MISSED");
  });

  it("3. Pre-exit lock blocks post-exit hindsight edits in both pure check and ThinDeskStore", () => {
    const exitTime = Date.parse("2026-12-15T10:00:00Z");
    assert.equal(
      checkPreExitDecisionLock({ outcome: "OPEN", simExitTime: exitTime, nowMs: exitTime - 1000 })
        .locked,
      false
    );
    assert.equal(
      checkPreExitDecisionLock({ outcome: "OPEN", simExitTime: exitTime, nowMs: exitTime }).locked,
      true
    );
    assert.equal(
      checkPreExitDecisionLock({ outcome: "WIN", simExitTime: null, nowMs: exitTime - 1000 }).locked,
      true
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-phase4-test-"));
    const dbPath = path.join(tmpDir, "desk.sqlite");
    const store = new ThinDeskStore(dbPath);
    try {
      const d = makeDossier("dos-lock-1", Date.parse("2026-12-15T09:00:00Z"));
      store.saveDossier(d);
      store.saveSimulatedPhysics({
        dossierId: d.id,
        simStatus: "WIN",
        fillTime: Date.parse("2026-12-15T09:05:00Z"),
        exitTime,
        fillPrice: 4002.1,
        exitPrice: 4012.0,
        mfeR: 1.3,
        maeR: 0.2,
        barsHeld: 55,
        netR: 1.24,
        note: "TP",
      });

      const okPreExit = store.updateDecisionLocked(d.id, "APPROVED", "pre-exit", exitTime - 60_000);
      assert.equal(okPreExit.locked, false);
      assert.equal(okPreExit.dossier?.decision, "APPROVED");

      const blockedPostExit = store.updateDecisionLocked(d.id, "VETOED", "hindsight", exitTime + 1000);
      assert.equal(blockedPostExit.locked, true);
      assert.equal(blockedPostExit.dossier?.decision, "APPROVED");
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("4. Human Veto Lift (R) = Approved Net R - All-Emitted Net R with VETOED counterfactual", () => {
    const scorecard = computeHumanVetoScorecard([
      { decision: "APPROVED", outcome: "OPEN", realizedR: null, simStatus: "WIN", simNetR: 1.25, overlapSkipped: false },
      { decision: "APPROVED", outcome: "OPEN", realizedR: null, simStatus: "WIN", simNetR: 1.25, overlapSkipped: false },
      { decision: "VETOED", outcome: "SKIPPED", realizedR: null, simStatus: "LOSS", simNetR: -1.0, overlapSkipped: false },
      { decision: "VETOED", outcome: "SKIPPED", realizedR: null, simStatus: "LOSS", simNetR: -1.0, overlapSkipped: false },
    ]);
    assert.equal(scorecard.approved.total, 2);
    assert.equal(scorecard.approved.netR, 2.5);
    assert.equal(scorecard.vetoedCounterfactual.total, 2);
    assert.equal(scorecard.vetoedCounterfactual.netR, -2.0);
    assert.equal(scorecard.allEmitted.netR, 0.5);
    assert.equal(scorecard.humanVetoLiftR, 2.0);
  });

  it("5. MTD ladder multiplier, DST rollover ET countdown & 6-point Trade Thesis card", () => {
    assert.equal(computeMtdLadderMultiplier(2.5).mult, 1);
    assert.equal(computeMtdLadderMultiplier(-3.0).mult, 0.75);
    assert.equal(computeMtdLadderMultiplier(-5.5).mult, 0.5);
    assert.equal(computeMtdLadderMultiplier(-7.0).mult, 0.25);

    // Winter EST (UTC-5): Wed 2026-12-16 19:30Z = 14:30 ET -> Flat 16:30 ET in 2h 00m
    const winterWed = formatDstRolloverCountdown(Date.parse("2026-12-16T19:30:00Z"), "XAUUSD");
    assert.equal(winterWed.isClosed, false);
    assert.match(winterWed.label, /Flat 16:30 ET in 2h 00m/);

    // Friday EST: 2026-12-18 19:30Z = 14:30 ET -> Fri 15:30 ET in 1h 00m
    const winterFri = formatDstRolloverCountdown(Date.parse("2026-12-18T19:30:00Z"), "XAUUSD");
    assert.match(winterFri.label, /Fri 15:30 ET in 1h 00m/);

    // 6-point ICT Trade Thesis card surfaces wall >= 0.25R, fillNetRR, ET flat & MTD multiplier
    const thesis = buildTradeThesisFromDossier(
      makeDossier("dos-thesis-1", Date.parse("2026-12-16T14:00:00Z")),
      { simStatus: "WIN", netR: 1.18, exitReason: "TP", fillTime: null, exitTime: null, fillNetRR: 1.19 },
      { mtdLadderMult: 0.75 }
    );
    assert.equal(thesis.points.length, 6);
    assert.match(thesis.points[2].primary, /PASS/);
    assert.match(thesis.points[4].primary, /fillNet 1:1\.19/);
    assert.match(thesis.points[5].primary, /0\.75x MTD/);
  });
});
