import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTradeThesisFromCandidate,
  buildTradeThesisFromDossier,
  classifyAmdPhase,
  classifyDealingRangeZone,
  classifyPathClearance,
  formatRolloverCountdown,
  parseMt5ShadowCsv,
  reconcileShadowFills,
  type Mt5ShadowFillRecord,
  type SimulatedRefTrade,
} from "../src/core/trade-thesis";
import type { CandidateAuditRecord, TradeDossier } from "../src/core/types";

const BASE_DOSSIER: TradeDossier = {
  id: "dos-1",
  createdAt: Date.parse("2026-12-18T08:15:00Z"),
  instrument: "XAUUSD",
  mode: "SCALP",
  direction: "LONG",
  setupTimeframe: "15m",
  triggerTimeframe: "5m",
  magnetSwept: "LONDON_LOW",
  magnetPrice: 2639.5,
  htfBias: "BULLISH_DRAW",
  session: "LONDON_OPEN",
  atrRatio: 1.15,
  intendedEntry: 2642.0,
  stopLoss: 2637.0,
  takeProfit: 2648.5,
  targetLabel: "PDH 2648.50",
  liveSpread: 0.16,
  estimatedRoundTripCost: 0.25,
  grossRR: 1.3,
  netRR: 1.25,
  riskPct: 0.5,
  triggerCandleTime: Date.parse("2026-12-18T08:15:00Z"),
  notes: ["bodyRatio: 0.62", "Clean sweep reclaim"],
  decision: "APPROVED",
  outcome: "OPEN",
  entryType: "MARKET",
  setupGrade: "A+",
  convictionScore: 86,
  playbookId: "TREND_VALUE_PULLBACK",
  sweepDepthAtr: 0.24,
  rejectionWickRatio: 0.55,
  stopPctOfPrice: 0.189,
  opposingWallDistR: 0.82,
  triggerBarRangeAtr: 1.05,
  riskTier: "A_PLUS",
  psychologyContext: {
    trendStack: "BULL_ALIGNED",
    setupArchetype: "VALUE_SWEEP_RECLAIM",
    adrUsedPct: 0.64,
    ema20DistAtr: 0.42,
    dealingRangePos: 0.28,
    triggerBarRangeAtr: 1.05,
    tradesTodayAtEntry: 1,
    dailyPnlRAtEntry: 0.85,
    consecutiveLossesAtEntry: 0,
    mentalState: "CALM",
    guardrailChecksPassed: ["SESSION_OK", "ADR_OK"],
  },
};

test("AMD phase, path clearance, dealing range, and rollover countdown classify causally", () => {
  assert.equal(classifyAmdPhase(Date.parse("2026-12-18T02:00:00Z")).code, "ACCUMULATION");
  assert.equal(classifyAmdPhase(Date.parse("2026-12-18T07:30:00Z")).code, "MANIPULATION");
  assert.equal(classifyAmdPhase(Date.parse("2026-12-18T10:15:00Z")).code, "DISTRIBUTION");
  assert.equal(classifyAmdPhase(Date.parse("2026-12-18T13:30:00Z")).code, "EXPANSION");
  assert.equal(classifyAmdPhase(Date.parse("2026-12-18T18:00:00Z")).code, "LATE_DISTRIBUTION");
  assert.equal(classifyAmdPhase(Date.parse("2026-12-18T21:00:00Z")).code, "OFF_HOURS");

  assert.equal(classifyPathClearance(0.82), "CLEAN");
  assert.equal(classifyPathClearance(0.55), "CAUTION");
  assert.equal(classifyPathClearance(0.32), "BLOCKED");
  assert.equal(classifyPathClearance(null), "OPEN");

  assert.equal(classifyDealingRangeZone(0.25), "DISCOUNT");
  assert.equal(classifyDealingRangeZone(0.5), "EQUILIBRIUM");
  assert.equal(classifyDealingRangeZone(0.75), "PREMIUM");
  assert.equal(classifyDealingRangeZone(undefined), "UNKNOWN");

  // 2026-12-18 is a Friday -> Weekend Flat 19:30Z
  assert.match(formatRolloverCountdown(Date.parse("2026-12-18T15:00:00Z"), "XAUUSD"), /Weekend Flat 19:30Z in 4h 30m/);
  // 2026-12-17 is a Thursday -> Rollover Flat 20:30Z
  assert.match(formatRolloverCountdown(Date.parse("2026-12-17T18:00:00Z"), "XAUUSD"), /Rollover Flat 20:30Z in 2h 30m/);
  // Saturday -> Market closed
  assert.match(formatRolloverCountdown(Date.parse("2026-12-19T12:00:00Z"), "XAUUSD"), /Market Closed/);
});

test("buildTradeThesisFromDossier populates all 6 institutional points accurately", () => {
  const thesis = buildTradeThesisFromDossier(BASE_DOSSIER, null);
  assert.equal(thesis.sourceKind, "DOSSIER");
  assert.equal(thesis.points.length, 6);
  assert.equal(thesis.amd.code, "MANIPULATION");
  assert.equal(thesis.pathClearance, "CLEAN");
  assert.equal(thesis.dealingRangeZone, "DISCOUNT");
  assert.equal(thesis.dealingRangePct, 28);
  assert.match(thesis.points[1].primary, /Sweep 0\.24 ATR/);
  assert.match(thesis.points[1].primary, /Wick 55%/);
  assert.match(thesis.points[1].primary, /Body 62%/);
  assert.match(thesis.points[2].primary, /CLEAN \(0\.82R\)/);
  assert.match(thesis.points[4].primary, /MARKET @ 2642\.00/);
  assert.match(thesis.points[5].primary, /A\+ Full \(1\.0x\)/);

  const pctThesis = buildTradeThesisFromDossier(
    { ...BASE_DOSSIER, notes: ["5m displacement body 77% of range"] },
    null
  );
  assert.match(pctThesis.points[1].primary, /Body 77%/);
});

test("buildTradeThesisFromCandidate formats blocked sweeps cleanly", () => {
  const blocked: CandidateAuditRecord = {
    id: "cand-9",
    instrument: "XAUUSD",
    mode: "SCALP",
    direction: "SHORT",
    armedAt: Date.parse("2026-12-18T13:00:00Z"),
    resolvedAt: Date.parse("2026-12-18T13:10:00Z"),
    magnetKind: "PDH",
    magnetPrice: 2660.0,
    sweepExtreme: 2661.2,
    shiftLevel: 2658.4,
    session: "NY_OPEN_OVERLAP",
    htfBias: "BEARISH_DRAW",
    atrRatio: 1.4,
    slotsElapsed: 2,
    status: "REJECTED_BLOCKED_BY_OPPOSING_MAGNET",
    reasonDetail: "Opposing PDL wall inside 0.35R path.",
    playbookId: "TREND_VALUE_PULLBACK",
    metrics: { bodyRatio: 0.48, opposingMagnetCount: 1, bestNetRR: 0.85, roundTripCost: 0.57 },
  };
  const thesis = buildTradeThesisFromCandidate(blocked);
  assert.equal(thesis.sourceKind, "BLOCKED_CANDIDATE");
  assert.equal(thesis.pathClearance, "BLOCKED");
  assert.equal(thesis.points.length, 6);
  assert.match(thesis.points[2].primary, /BLOCKED/);
});

test("parseMt5ShadowCsv parses valid rows and reports malformed rows", () => {
  const csv = [
    "dossierId,instrument,direction,fillTime,exitTime,fillPrice,exitPrice,spread,commission,slippage,netR,lotSize,notes",
    "dos-1,XAUUSD,BUY,2026-12-18T08:16:00Z,2026-12-18T09:05:00Z,2642.15,2648.40,0.16,0.06,0.15,1.18,0.01,Clean fill",
    ",XAUUSD,SELL,BAD_DATE,2026-12-18T10:00:00Z,0,2640,0.18,0.06,0.05,-1,0.01,Bad row",
  ].join("\n");

  const parsed = parseMt5ShadowCsv(csv);
  assert.equal(parsed.fills.length, 1);
  assert.equal(parsed.errors.length, 1);
  assert.equal(parsed.fills[0].direction, "LONG");
  assert.equal(parsed.fills[0].fillPrice, 2642.15);
  assert.equal(parsed.fills[0].dossierId, "dos-1");
});

test("reconcileShadowFills computes slippage, miss rate, R delta, and scaling verdict", () => {
  const simRefs: SimulatedRefTrade[] = [
    {
      dossierId: "dos-1",
      instrument: "XAUUSD",
      direction: "LONG",
      triggerTime: Date.parse("2026-12-18T08:15:00Z"),
      fillTime: Date.parse("2026-12-18T08:16:00Z"),
      entryPrice: 2642.0,
      exitPrice: 2648.5,
      stopLoss: 2637.0,
      takeProfit: 2648.5,
      spread: 0.16,
      roundTripCost: 0.25,
      simStatus: "WIN",
      netR: 1.25,
      approved: true,
    },
    {
      dossierId: "dos-2",
      instrument: "XAUUSD",
      direction: "SHORT",
      triggerTime: Date.parse("2026-12-18T08:25:00Z"),
      fillTime: Date.parse("2026-12-18T08:26:00Z"),
      entryPrice: 2650.0,
      exitPrice: 2655.0,
      stopLoss: 2655.0,
      takeProfit: 2643.5,
      spread: 0.16,
      roundTripCost: 0.25,
      simStatus: "LOSS",
      netR: -1.0,
      approved: true,
    },
  ];

  const brokerFills: Mt5ShadowFillRecord[] = [
    {
      id: "m1",
      dossierId: "dos-1",
      instrument: "XAUUSD",
      direction: "LONG",
      fillTime: Date.parse("2026-12-18T08:16:00Z"),
      exitTime: Date.parse("2026-12-18T09:05:00Z"),
      fillPrice: 2642.15,
      exitPrice: 2648.4,
      spread: 0.18,
      commission: 0.06,
      slippage: 0.15,
      netR: 1.15,
      lotSize: 0.01,
      notes: "",
      createdAt: Date.now(),
    },
  ];

  const res = reconcileShadowFills(brokerFills, simRefs);
  assert.equal(res.matchedCount, 1);
  assert.equal(res.missedSimCount, 1);
  assert.equal(res.missRatePct, 50);
  assert.equal(res.avgEntrySlippageUsd, 0.15);
  assert.equal(res.avgSpreadUsd, 0.18);
  assert.equal(res.totalNetRDelta, -0.1);
  assert.equal(res.verdict, "SAMPLE_SMALL");
});
