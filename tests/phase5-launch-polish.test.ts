import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  easternWallTimeToUtcMs,
  evaluateMacroNewsBlackout,
  formatMacroGuardStatus,
  MACRO_CALENDAR_COUNT_2026,
  MACRO_CALENDAR_COUNT_2027,
} from "../src/core/macro-calendar";
import { classifyTradeRiskTier } from "../src/core/portfolio-risk";
import {
  OPT_IN_PHASE3_PROFILES,
  OPT_IN_V44_PROFILES,
  PRODUCTION_PROFILES,
  resolveActiveProfile,
} from "../src/core/production-profiles";
import { DeskPsychologyTracker } from "../src/core/psychology-guard";
import { computeWeightedPortfolioSummary } from "../src/core/report-builder";
import { buildTradeThesisFromDossier } from "../src/core/trade-thesis";
import type { SignalPhysicsAudit, TradeDossier } from "../src/core/types";
import { getV4PsychologyConfig } from "../src/core/v4-playbook-engine";

function makeDossier(overrides: Partial<TradeDossier> = {}): TradeDossier {
  return {
    id: overrides.id ?? "DOS_TEST_1",
    createdAt: overrides.createdAt ?? Date.parse("2026-02-27T16:35:00Z"),
    instrument: "XAUUSD",
    mode: "SCALP",
    direction: "LONG",
    setupTimeframe: "15m",
    triggerTimeframe: "5m",
    magnetSwept: overrides.magnetSwept ?? "P1_WICK_EMA20_PULLBACK",
    magnetPrice: 4800,
    htfBias: "BULLISH_DRAW",
    session: "NY_OPEN_OVERLAP",
    atrRatio: overrides.atrRatio ?? 2.17,
    intendedEntry: 4802,
    stopLoss: 4794,
    takeProfit: 4812,
    targetLabel: "1.25R",
    liveSpread: 0.14,
    estimatedRoundTripCost: 0.25,
    grossRR: 1.25,
    netRR: 1.22,
    riskPct: 0.5,
    triggerCandleTime: overrides.triggerCandleTime ?? Date.parse("2026-02-27T16:35:00Z"),
    notes: ["v4 TREND_VALUE_PULLBACK"],
    decision: "APPROVED",
    outcome: "OPEN",
    setupGrade: overrides.setupGrade ?? "A+",
    convictionScore: overrides.convictionScore ?? 85,
    deskRecommendation: "AUTO_APPROVE",
    playbookId: "TREND_VALUE_PULLBACK",
    psychologyContext: {
      setupArchetype: "TREND_VALUE_PULLBACK",
      trendStack: "15m/5m TREND_BULL",
      mentalState: "CALM",
      tradesTodayAtEntry: 0,
      dailyPnlRAtEntry: 0,
      consecutiveLossesAtEntry: 0,
      adrUsedPct: 0.5,
      ema20DistAtr: 0.4,
      dealingRangePos: 0.4,
      triggerBarRangeAtr: 1.1,
      guardrailChecksPassed: ["ALL"],
    },
    ...overrides,
  };
}

function makePhysics(
  dossierId: string,
  simStatus: SignalPhysicsAudit["simStatus"],
  netR: number,
  fillTime: number,
  exitTime: number
): SignalPhysicsAudit {
  return {
    dossierId,
    simStatus,
    fillTime,
    exitTime,
    fillPrice: 4802,
    exitPrice: 4812,
    mfeR: Math.max(0, netR),
    maeR: Math.min(0, netR),
    barsHeld: 15,
    netR,
    overlapSkipped: false,
    note: "test",
  };
}

describe("Phase 5: Launch Polish, Macro News Blackout & Daily Cadence Cap", () => {
  it("1. riskTier classifies High-ATR expansion A+ (2.17x incl. P1_WICK) as HIGH_VOL_A_PLUS (0.75x) and <=1.65x as A_PLUS", () => {
    const highAtrP1Wick = makeDossier({
      atrRatio: 2.17,
      setupGrade: "A+",
      convictionScore: 85,
      magnetSwept: "P1_WICK_EMA20_PULLBACK",
      gradeReasons: ["High-ATR expansion (2.17x <= 2.20x) A+ admitted at 0.75x risk"],
      riskTier: undefined,
    });
    assert.equal(classifyTradeRiskTier(highAtrP1Wick), "HIGH_VOL_A_PLUS");

    const thesis = buildTradeThesisFromDossier({
      ...highAtrP1Wick,
      riskTier: "HIGH_VOL_A_PLUS",
    });
    assert.match(thesis.points[5].primary, /0\.75x/);

    const legacyOtherHighAtr = makeDossier({
      atrRatio: 2.17,
      setupGrade: "A+",
      convictionScore: 85,
      riskTier: "OTHER",
      gradeReasons: ["High-ATR expansion (2.17x <= 2.20x) A+ admitted at 0.75x risk"],
    });
    const thesisLegacy = buildTradeThesisFromDossier(legacyOtherHighAtr);
    assert.match(thesisLegacy.points[5].primary, /0\.75x/);

    const normalAtr = makeDossier({
      atrRatio: 1.4,
      setupGrade: "A+",
      convictionScore: 85,
      riskTier: undefined,
    });
    assert.equal(classifyTradeRiskTier(normalAtr), "A_PLUS");
  });

  it("2. weightedApprovedSummary applies 0.75x High-ATR x MTD_LADDER_SOFT accurately", () => {
    const baseMs = Date.parse("2026-02-02T14:00:00Z");
    const d1 = makeDossier({ id: "T1", atrRatio: 1.2, riskTier: "A_PLUS", triggerCandleTime: baseMs });
    const d2 = makeDossier({ id: "T2", atrRatio: 1.2, riskTier: "A_PLUS", triggerCandleTime: baseMs + 3_600_000 });
    const d3 = makeDossier({ id: "T3", atrRatio: 1.2, riskTier: "A_PLUS", triggerCandleTime: baseMs + 7_200_000 });
    const d4 = makeDossier({
      id: "T4",
      atrRatio: 2.17,
      riskTier: "HIGH_VOL_A_PLUS",
      triggerCandleTime: baseMs + 10_800_000,
    });

    const phys = new Map<string, SignalPhysicsAudit>([
      ["T1", makePhysics("T1", "LOSS", -1.0, baseMs, baseMs + 1_000_000)],
      ["T2", makePhysics("T2", "LOSS", -1.0, baseMs + 3_600_000, baseMs + 4_600_000)],
      ["T3", makePhysics("T3", "LOSS", -1.0, baseMs + 7_200_000, baseMs + 8_200_000)],
      // After -3.0R closed MTD, ladder throttles T4 to 0.75x, and HIGH_VOL_A_PLUS weights 0.75x -> 0.5625x!
      ["T4", makePhysics("T4", "WIN", 2.0, baseMs + 10_800_000, baseMs + 12_000_000)],
    ]);

    const w = computeWeightedPortfolioSummary([d1, d2, d3, d4], phys, {
      highVolAtrRiskMult: 0.75,
      mtdSoftLadder: true,
    });
    assert.equal(w.closedTrades, 4);
    assert.equal(w.highVolTradesCount, 1);
    assert.equal(w.mtdThrottledTradesCount, 1);
    // Expected: -1 - 1 - 1 + (2.0 * 0.75 * 0.75) = -3.0 + 1.125 = -1.875 -> -1.88
    assert.equal(w.totalNetR, -1.88);
  });

  it("3. enableMacroNewsBlackout enforces Jan 2027 NFP, CPI, MLK early halt, FOMC (-20/+60m), and GDP/PCE windows", () => {
    assert.equal(MACRO_CALENDAR_COUNT_2026, 32);
    assert.equal(MACRO_CALENDAR_COUNT_2027, 5);

    // 2027-01-08 08:30 ET (NFP) ±20m
    assert.equal(evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 8, 8, 10)).blocked, true);
    assert.equal(evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 8, 8, 30)).blocked, true);
    assert.equal(evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 8, 8, 50)).blocked, true);
    assert.equal(evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 8, 8, 55)).blocked, false);
    assert.equal(evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 8, 8, 5)).blocked, false);

    // 2027-01-13 08:30 ET (CPI) ±20m
    assert.equal(evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 13, 8, 15)).blocked, true);
    assert.equal(evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 13, 8, 45)).blocked, true);
    assert.equal(evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 13, 9, 0)).blocked, false);

    // 2027-01-18 MLK Jr. Day CME Metals early halt (13:30–17:00 ET block, >=14:00 ET forceFlat)
    const mlkPre = evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 18, 13, 30));
    assert.equal(mlkPre.blocked, true);
    assert.equal(mlkPre.forceFlat, false);
    const mlkFlat = evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 18, 14, 0));
    assert.equal(mlkFlat.blocked, true);
    assert.equal(mlkFlat.forceFlat, true);
    assert.equal(evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 18, 16, 55)).blocked, true);
    assert.equal(evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 18, 13, 15)).blocked, false);

    // 2027-01-27 14:00 ET (FOMC) -20m/+60m (13:40–15:00 ET)
    assert.equal(evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 27, 13, 40)).blocked, true);
    assert.equal(evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 27, 14, 55)).blocked, true);
    assert.equal(evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 27, 13, 30)).blocked, false);
    assert.equal(evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 27, 15, 5)).blocked, false);

    // 2027-01-28 08:30 ET (GDP/PCE) ±20m
    assert.equal(evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 28, 8, 30)).blocked, true);
    assert.equal(evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 28, 9, 0)).blocked, false);

    // Disabled flag bypasses cleanly
    assert.equal(evaluateMacroNewsBlackout(easternWallTimeToUtcMs(2027, 1, 8, 8, 30), false).blocked, false);

    // Guardrails status formatting
    const armed = formatMacroGuardStatus(easternWallTimeToUtcMs(2027, 1, 4, 8, 0), true);
    assert.equal(armed.state, "ARMED");
    assert.match(armed.label, /US Payrolls \(NFP\)/);
    const active = formatMacroGuardStatus(easternWallTimeToUtcMs(2027, 1, 8, 8, 30), true);
    assert.equal(active.state, "BLACKOUT");
    assert.match(active.label, /BLACKOUT ACTIVE/);
  });

  it("4. maxDailyTrades: 2 and 3 enforce strictly on UTC entry day", () => {
    const cfg2 = getV4PsychologyConfig("SCALP", undefined, { maxDailyTrades: 2 });
    assert.equal(cfg2.maxDailyTrades, 2);
    const cfg3 = getV4PsychologyConfig("SCALP", undefined, { maxDailyTrades: 3 });
    assert.equal(cfg3.maxDailyTrades, 3);

    const tracker = new DeskPsychologyTracker(cfg2);
    const day1 = Date.parse("2026-06-02T10:00:00Z");
    tracker.onTradeOpened(day1);
    tracker.onTradeOpened(day1 + 3_600_000);
    const resBlocked = tracker.evaluateGate({
      nowMs: day1 + 7_200_000,
      instrument: "XAUUSD",
      direction: "LONG",
      entryPrice: 4000,
      triggerBar: { time: day1 + 7_200_000, open: 3999, high: 4001, low: 3998, close: 4000, volume: 10 },
      m15Candles: [],
      ema20: 3999,
      atr15m: 5,
      adr10: 50,
      currentDayHigh: 4010,
      currentDayLow: 3990,
      trendStack: "15m/5m TREND_BULL",
      setupArchetype: "TREND_VALUE_PULLBACK",
      enableGuards: true,
    });
    assert.equal(resBlocked.allowed, false);
    assert.equal(resBlocked.reason, "PSYCH_MAX_DAILY_TRADES");
  });

  it("5. Frozen baseline parity preserved across V4_MULTI_PLAYBOOK_5M, C3B_GATES_DR88, and V4_5_COMPOUNDER", () => {
    assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");
    assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.enableMacroNewsBlackout, undefined);
    assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.maxDailyTrades, undefined);

    const c3b = OPT_IN_V44_PROFILES.C3B_GATES_DR88.overrides;
    assert.equal(c3b.scalpModel, "V4_MULTI_PLAYBOOK_5M");
    assert.equal(c3b.enableMacroNewsBlackout, undefined);

    const comp = OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.overrides;
    assert.equal(comp.scalpModel, "V4_5_COMPOUNDER");
    assert.equal(comp.autoApprovePolicy, "AUTO_A_PLUS_PLUS_HIGH_ATR");
    assert.equal(comp.highVolAtrRiskMult, 0.75);
    assert.equal(comp.mtdSoftLadder, true);
    assert.equal(comp.enableMacroNewsBlackout, undefined);
    assert.equal(comp.maxDailyTrades, undefined);

    const legacy = resolveActiveProfile("XAUUSD", "SCALP", "V4_MULTI_PLAYBOOK_5M");
    assert.equal(legacy.overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");
  });
});
