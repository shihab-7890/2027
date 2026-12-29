import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import Database from "better-sqlite3";
import { scoreTradeConviction } from "../src/core/conviction";
import { StrategyEngine } from "../src/core/engine";
import { CausalPortfolioRiskManager } from "../src/core/portfolio-risk";
import {
  OPT_IN_PHASE1_PROFILES,
  OPT_IN_V44_PROFILES,
  PRODUCTION_PROFILES,
  resolveActiveProfile,
} from "../src/core/production-profiles";
import { DeskPsychologyTracker } from "../src/core/psychology-guard";
import {
  analyzeMergedCandlesStartToEnd,
  analyzeStreamedCandlesStartToEnd,
} from "../src/core/range-analyzer";
import {
  checkForcedFlatExit,
  evaluateActiveBarPhysics,
  getNewYorkLocalTime,
  isUsMacro0830EtWindowIntl,
  type MutableActivePosState,
} from "../src/core/sim-helpers";
import {
  DEFAULT_COSTS,
  MODE_PROFILES,
  resolveCostModelForPreset,
  type Candle,
  type TradeDossier,
} from "../src/core/types";
import {
  classifyExecutionRegime,
  evaluateV4MultiPlaybookSetup,
} from "../src/core/v4-playbook-engine";
import { ThinDeskStore } from "../src/db/store";

const CACHE_DB_PATH = path.join(process.cwd(), "data", "v42-2026-cache.sqlite");

function makeFlatTrendCandles(
  count: number,
  startMs: number,
  stepMs: number,
  basePrice: number,
  driftPerBar: number,
  spreadRange = 2
): Candle[] {
  const out: Candle[] = [];
  let px = basePrice;
  for (let i = 0; i < count; i++) {
    const open = px;
    const close = px + driftPerBar;
    const high = Math.max(open, close) + spreadRange * 0.5;
    const low = Math.min(open, close) - spreadRange * 0.5;
    out.push({
      time: startMs + i * stepMs,
      open: Number(open.toFixed(2)),
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: 100,
    });
    px = close;
  }
  return out;
}

describe("Phase 1 Accuracy Levers, Physics Hygiene & Streaming Heap Purge", () => {
  it("1. Frozen baselines V4_MULTI_PLAYBOOK_5M and C3b_GATES_DR88 remain byte-identical; OPT_IN_PHASE1_PROFILES registered", () => {
    const prod = PRODUCTION_PROFILES["XAUUSD:SCALP"];
    assert.equal(prod.overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");
    assert.equal(prod.overrides.hardOpposingWallDistNetR, undefined);
    assert.equal(prod.overrides.minStopPctOfPrice, undefined);
    assert.equal(prod.overrides.wideBarLimitRetracePct, undefined);
    assert.equal(prod.overrides.p3RequireNoH1ImpulseConflict, undefined);
    assert.equal(prod.overrides.sessionProfile, undefined);
    assert.equal(prod.overrides.usMacro0830Guard, undefined);
    assert.equal(prod.overrides.allowHighAtrExpansion, undefined);
    assert.equal(prod.overrides.dstRolloverFlatEt, undefined);
    assert.equal(prod.overrides.useEntryDayKeyRisk, undefined);

    const c3b = OPT_IN_V44_PROFILES.C3B_GATES_DR88;
    assert.equal(c3b.overrides.hardOpposingWallDistNetR, undefined);
    assert.equal(c3b.overrides.minStopPctOfPrice, undefined);

    const active = resolveActiveProfile("XAUUSD", "SCALP");
    assert.equal(active.overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");

    const phase1 = OPT_IN_PHASE1_PROFILES.V4_5_PHASE1_ACCURACY;
    assert.equal(phase1.overrides.hardOpposingWallDistNetR, 0.25);
    assert.equal(phase1.promotionCriteriaPassed, true);
  });

  it("2. DST-exact 16:30 ET daily rollover & Friday 15:30 ET weekend flat-out (EST & EDT)", () => {
    const cfg = { dstRolloverFlatEt: true };

    // Winter EST (UTC-5): 2026-01-14 (Wed) 21:29Z = 16:29 ET -> open; 21:30Z = 16:30 ET -> ROLLOVER_FLAT
    assert.equal(checkForcedFlatExit("XAUUSD", Date.parse("2026-01-14T21:29:00Z"), cfg), null);
    assert.equal(
      checkForcedFlatExit("XAUUSD", Date.parse("2026-01-14T21:30:00Z"), cfg),
      "ROLLOVER_FLAT"
    );
    assert.equal(checkForcedFlatExit("XAUUSD", Date.parse("2026-01-14T23:00:00Z"), cfg), null);

    // Summer EDT (UTC-4): 2026-07-15 (Wed) 20:29Z = 16:29 ET -> open; 20:30Z = 16:30 ET -> ROLLOVER_FLAT
    assert.equal(checkForcedFlatExit("XAUUSD", Date.parse("2026-07-15T20:29:00Z"), cfg), null);
    assert.equal(
      checkForcedFlatExit("XAUUSD", Date.parse("2026-07-15T20:30:00Z"), cfg),
      "ROLLOVER_FLAT"
    );

    // Friday weekend flat-out: 15:30 ET (20:30Z in winter, 19:30Z in summer)
    assert.equal(checkForcedFlatExit("XAUUSD", Date.parse("2026-01-16T20:29:00Z"), cfg), null);
    assert.equal(
      checkForcedFlatExit("XAUUSD", Date.parse("2026-01-16T20:30:00Z"), cfg),
      "WEEKEND_FLAT"
    );
    assert.equal(checkForcedFlatExit("XAUUSD", Date.parse("2026-07-17T19:29:00Z"), cfg), null);
    assert.equal(
      checkForcedFlatExit("XAUUSD", Date.parse("2026-07-17T19:30:00Z"), cfg),
      "WEEKEND_FLAT"
    );

    // 08:30 ET macro release guard (EST 13:25-13:45Z, EDT 12:25-12:45Z)
    assert.equal(isUsMacro0830EtWindowIntl(Date.parse("2026-01-14T13:24:00Z")), false);
    assert.equal(isUsMacro0830EtWindowIntl(Date.parse("2026-01-14T13:30:00Z")), true);
    assert.equal(isUsMacro0830EtWindowIntl(Date.parse("2026-01-14T13:46:00Z")), false);
    assert.equal(isUsMacro0830EtWindowIntl(Date.parse("2026-07-15T12:24:00Z")), false);
    assert.equal(isUsMacro0830EtWindowIntl(Date.parse("2026-07-15T12:30:00Z")), true);
    assert.equal(isUsMacro0830EtWindowIntl(Date.parse("2026-07-15T12:46:00Z")), false);
    assert.equal(getNewYorkLocalTime(Date.parse("2026-07-15T12:30:00Z")).hour, 8);
  });

  it("3. useEntryDayKeyRisk attributes PnL & streak to entry UTC day while keeping cooldown on exitTimeMs", () => {
    const tracker = new DeskPsychologyTracker();
    const day1Entry = Date.parse("2026-04-10T23:50:00Z");
    const day2Exit = Date.parse("2026-04-11T00:20:00Z");
    const day2CheckCooldown = Date.parse("2026-04-11T00:25:00Z");
    const day2AfterCooldown = Date.parse("2026-04-11T02:00:00Z");

    // 3 consecutive losses closing just after midnight UTC, all opened on day 1
    tracker.onTradeClosed(day2Exit - 60_000, "LOSS", -1.0, {
      entryTimeMs: day1Entry,
      useEntryDayKeyRisk: true,
    });
    tracker.onTradeClosed(day2Exit - 30_000, "LOSS", -1.0, {
      entryTimeMs: day1Entry,
      useEntryDayKeyRisk: true,
    });
    tracker.onTradeClosed(day2Exit, "LOSS", -1.0, {
      entryTimeMs: day1Entry,
      useEntryDayKeyRisk: true,
    });

    // Cooldown remains anchored on real exitTimeMs (5m after exit < 45m loss cooldown)
    assert.equal(tracker.getMentalState(day2CheckCooldown, "XAUUSD"), "POST_LOSS_COOLDOWN");
    // After cooldown expires on day 2, day 2 has NO tilt lock / daily DD lock because losses charged to day 1
    assert.equal(tracker.getMentalState(day2AfterCooldown, "XAUUSD"), "CALM");
  });

  it("4. allowHighAtrExpansion admits calm aligned A+ setup up to 2.2x ATR without Cap B demotion", () => {
    const baseInput = {
      direction: "LONG" as const,
      bias: "BULLISH_DRAW" as const,
      session: "LONDON_OPEN" as const,
      bodyRatio: 0.78,
      netRR: 1.35,
      atrRatio: 1.9,
      isExternalSweep: true,
      entryType: "MARKET" as const,
      playbookId: "TREND_VALUE_PULLBACK" as const,
      mentalState: "CALM" as const,
      dealingRangePos: 0.3,
    };

    const legacy = scoreTradeConviction({ ...baseInput, allowHighAtrExpansion: false });
    const expanded = scoreTradeConviction({ ...baseInput, allowHighAtrExpansion: true });
    assert.notEqual(legacy.deskRecommendation, "AUTO_APPROVE");
    assert.equal(expanded.deskRecommendation, "AUTO_APPROVE");
    assert.equal(expanded.setupGrade, "A+");

    const mgrDefault = new CausalPortfolioRiskManager({ sizingMode: "TIERED_1_00" });
    const mgrExpanded = new CausalPortfolioRiskManager({
      sizingMode: "TIERED_1_00",
      highVolRiskMult: 0.75,
    });
    assert.equal(mgrDefault.getEffectiveRiskPct("HIGH_VOL_A_PLUS").riskPct, 0.5);
    assert.equal(mgrExpanded.getEffectiveRiskPct("HIGH_VOL_A_PLUS").riskPct, 0.75);
  });

  it("5. Pre-aggregation weekend tick guard discards Saturday XAUUSD closed ticks", () => {
    const engine = new StrategyEngine({
      instrument: "XAUUSD",
      mode: "SCALP",
      costModel: DEFAULT_COSTS.XAUUSD,
    });
    const satBar: Candle = {
      time: Date.parse("2026-04-11T12:00:00Z"), // Saturday
      open: 3000,
      high: 3001,
      low: 2999,
      close: 3000.5,
      volume: 10,
    };
    const res = engine.onClosed1mCandle(satBar);
    assert.equal(res, null);
    assert.equal(engine.getCandles("1m").length, 0);
  });

  it("6. p3RequireNoH1ImpulseConflict blocks counter-impulse P3 reversion on strong 1H bear impulse", () => {
    const start1h = Date.parse("2026-03-01T00:00:00Z");
    const h1 = makeFlatTrendCandles(60, start1h, 3_600_000, 3200, -4, 3);
    // Construct sharp 2-bar breakdown below prior 6-bar low
    const prev6Low = Math.min(...h1.slice(-8, -2).map((c) => c.low));
    h1[h1.length - 2] = {
      time: h1[h1.length - 2].time,
      open: prev6Low + 1,
      high: prev6Low + 1.5,
      low: prev6Low - 12,
      close: prev6Low - 10,
      volume: 200,
    };
    h1[h1.length - 1] = {
      time: h1[h1.length - 1].time,
      open: prev6Low - 10,
      high: prev6Low - 8,
      low: prev6Low - 24,
      close: prev6Low - 22,
      volume: 220,
    };

    const end1h = h1[h1.length - 1].time;
    const m15 = makeFlatTrendCandles(40, end1h - 39 * 900_000, 900_000, 2945, 0, 6);
    const m5 = makeFlatTrendCandles(40, end1h - 39 * 300_000, 300_000, 2945, 0, 3);
    // Make last 5m bar sweep below prior range low & reclaim strongly upward
    const trigTime = Date.parse("2026-03-03T11:55:00Z");
    m5[m5.length - 1] = {
      time: trigTime,
      open: 2940,
      high: 2946,
      low: 2936,
      close: 2945.5,
      volume: 150,
    };

    const classification = classifyExecutionRegime({
      instrument: "XAUUSD",
      mode: "SCALP",
      barTimeMs: trigTime,
      contextCandles: m15,
      macroCandles: h1,
      lastTriggerBar: m5[m5.length - 1],
      strategyOverrides: { scalpModel: "V4_MULTI_PLAYBOOK_5M" },
    });
    const resOff = evaluateV4MultiPlaybookSetup({
      instrument: "XAUUSD",
      profile: MODE_PROFILES.SCALP,
      nowMs: trigTime,
      classification,
      triggerCandles: m5,
      h1Candles: h1,
      activeMagnets: [],
      costs: resolveCostModelForPreset("XAUUSD", "FINAGE_STRESS"),
      adr10: 40,
      currentDayHigh: 2960,
      currentDayLow: 2930,
      lastSignalTime: null,
      psychTracker: new DeskPsychologyTracker(),
      strategyOverrides: {
        scalpModel: "V4_MULTI_PLAYBOOK_5M",
        enabledPlaybooks: ["RANGE_SWEEP_REVERSION"],
        p3RequireNoH1ImpulseConflict: false,
      },
    });
    const resOn = evaluateV4MultiPlaybookSetup({
      instrument: "XAUUSD",
      profile: MODE_PROFILES.SCALP,
      nowMs: trigTime,
      classification,
      triggerCandles: m5,
      h1Candles: h1,
      activeMagnets: [],
      costs: resolveCostModelForPreset("XAUUSD", "FINAGE_STRESS"),
      adr10: 40,
      currentDayHigh: 2960,
      currentDayLow: 2930,
      lastSignalTime: null,
      psychTracker: new DeskPsychologyTracker(),
      strategyOverrides: {
        scalpModel: "V4_MULTI_PLAYBOOK_5M",
        enabledPlaybooks: ["RANGE_SWEEP_REVERSION"],
        p3RequireNoH1ImpulseConflict: true,
      },
    });

    if (resOff.status === "SIGNAL") {
      assert.equal(resOn.status, "REJECTED");
      assert.match(resOn.candidate?.reasonDetail ?? "", /1H impulse/i);
    } else {
      assert.ok(resOn.status === "NONE" || resOn.status === "REJECTED");
    }
  });

  it("7. Wide-bar LIMIT expiry & non-same-bar fill physics work conservatively", () => {
    const t0 = Date.parse("2026-04-14T10:00:00Z");
    const dossier: TradeDossier = {
      id: "test-lim-1",
      createdAt: t0,
      triggerCandleTime: t0 - 300_000,
      instrument: "XAUUSD",
      mode: "SCALP",
      direction: "LONG",
      setupTimeframe: "15m",
      triggerTimeframe: "5m",
      entryType: "LIMIT",
      limitExpiryMinutes: 10,
      intendedEntry: 3000,
      stopLoss: 2992,
      takeProfit: 3010,
      liveSpread: 0.25,
      estimatedRoundTripCost: 0.57,
      grossRR: 1.25,
      netRR: 1.18,
      riskPct: 0.25,
      atrRatio: 1.0,
      htfBias: "BULLISH_DRAW",
      session: "LONDON_OPEN",
      magnetSwept: "P1_SWEEP",
      magnetPrice: 2995,
      targetLabel: "1.25R",
      notes: ["test"],
      decision: "APPROVED",
      outcome: "OPEN",
    };

    const pos: MutableActivePosState = {
      dossier,
      fillTime: t0,
      entryPrice: 3000,
      stopLoss: 2992,
      takeProfit: 3010,
      remainingCostPerUnit: 0.3,
      plannedRiskPerUnit: 8.3,
      mfeR: 0,
      maeR: 0,
      barsHeld: 0,
      lastSeenBarTime: t0,
    };

    // On limit fill bar, even if high reaches TP, cannot claim same-bar TP
    const sameBar = evaluateActiveBarPhysics({
      instrument: "XAUUSD",
      pos,
      bar: { time: t0, open: 3001, high: 3015, low: 2999, close: 3012, volume: 100 },
      justFilledLimitOnThisBar: true,
      tickSize: 0.01,
    });
    assert.equal(sameBar.closed, false);

    // Same-bar SL still fires conservatively
    const slBar = evaluateActiveBarPhysics({
      instrument: "XAUUSD",
      pos,
      bar: { time: t0 + 60_000, open: 3000, high: 3015, low: 2991, close: 2995, volume: 100 },
      justFilledLimitOnThisBar: false,
      tickSize: 0.01,
    });
    assert.equal(slBar.closed, true);
    assert.equal(slBar.outcome, "LOSS");
  });

  it("8. Streaming vs array byte-for-byte parity + 5-cycle 30d heap stabilization (< 15 MB delta)", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "phase1-test-"));
    const tmpDb = path.join(tmpDir, "stream-test.sqlite");
    const store = new ThinDeskStore(tmpDb);

    try {
      const startMs = Date.parse("2026-04-01T00:00:00Z");
      const endMs = Date.parse("2026-04-30T23:59:59.999Z");
      const warmupStartMs = startMs - 24 * 86_400_000;
      let bars: Candle[];

      if (fs.existsSync(CACHE_DB_PATH)) {
        const src = new Database(CACHE_DB_PATH, { readonly: true });
        try {
          bars = src
            .prepare(
              `SELECT time, open, high, low, close, volume
               FROM candles_cache
               WHERE instrument = ? AND time >= ? AND time <= ?
               ORDER BY time ASC`
            )
            .all("XAUUSD", warmupStartMs, endMs) as Candle[];
        } finally {
          src.close();
        }
      } else {
        bars = makeFlatTrendCandles(40_000, warmupStartMs, 60_000, 3100, 0.005, 1.5);
      }

      // Exercise chunked <= 5,000-row upsertCandles transaction path
      store.upsertCandles("XAUUSD", bars);
      assert.equal(store.getCachedCandleCountInRange("XAUUSD", warmupStartMs, endMs), bars.length);

      const costModel = resolveCostModelForPreset("XAUUSD", "FINAGE_STRESS");
      const overrides = PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides;

      const arrayRes = analyzeMergedCandlesStartToEnd({
        instrument: "XAUUSD",
        mode: "SCALP",
        candles1m: bars,
        analysisStartMs: startMs,
        analysisEndMs: endMs,
        costModel,
        strategyOverrides: overrides,
      });

      const streamRes = analyzeStreamedCandlesStartToEnd({
        instrument: "XAUUSD",
        mode: "SCALP",
        candles1m: store.iterateCandlesInRange("XAUUSD", warmupStartMs, endMs),
        open1mCursor: (fromMs) => store.iterateCandlesInRange("XAUUSD", fromMs, endMs),
        analysisStartMs: startMs,
        analysisEndMs: endMs,
        costModel,
        strategyOverrides: overrides,
      });

      assert.equal(
        streamRes.analysisStats.evaluationBarsProcessed,
        arrayRes.analysisStats.evaluationBarsProcessed
      );
      assert.deepEqual(streamRes.signals, arrayRes.signals);
      assert.deepEqual(streamRes.signalPhysics, arrayRes.signalPhysics);

      // 5-cycle streaming memory check
      const maybeGc = (globalThis as { gc?: () => void }).gc;
      const heapSamples: number[] = [];
      for (let cycle = 1; cycle <= 5; cycle++) {
        store.shrinkMemory();
        const r = analyzeStreamedCandlesStartToEnd({
          instrument: "XAUUSD",
          mode: "SCALP",
          candles1m: store.iterateCandlesInRange("XAUUSD", warmupStartMs, endMs),
          open1mCursor: (fromMs) => store.iterateCandlesInRange("XAUUSD", fromMs, endMs),
          analysisStartMs: startMs,
          analysisEndMs: endMs,
          costModel,
          strategyOverrides: overrides,
        });
        assert.equal(r.signals.length, arrayRes.signals.length);
        store.shrinkMemory();
        if (typeof maybeGc === "function") maybeGc();
        heapSamples.push(process.memoryUsage().heapUsed / 1024 / 1024);
      }

      const deltaMb = heapSamples[4] - heapSamples[1];
      assert.ok(
        deltaMb < 15,
        `Expected Cycle 5 - Cycle 2 heap delta < 15 MB, got ${deltaMb.toFixed(2)} MB`
      );
    } finally {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
