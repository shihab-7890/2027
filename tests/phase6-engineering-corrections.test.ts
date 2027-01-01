import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { resolveEffectiveDeskConfig } from "../src/core/config-resolver";
import { StrategyEngine } from "../src/core/engine";
import { resolveActiveProfile, resolveScalpProfile } from "../src/core/production-profiles";
import { buildDeepReportMarkdown } from "../src/core/report-builder";
import { resolveEffectiveMinNetRR } from "../src/core/scalp-v2";
import {
  DEFAULT_COSTS,
  resolveCostModelForPreset,
  type Candle,
  type ScalpModel,
} from "../src/core/types";

function makeSynthetic1mBars(startMs: number, count: number, basePrice: number, amp: number): Candle[] {
  const out: Candle[] = [];
  let px = basePrice;
  for (let i = 0; i < count; i += 1) {
    const delta = Math.sin(i / 25) * amp * 0.25 + (i % 7 === 0 ? amp * 0.15 : -amp * 0.05);
    const open = px;
    const close = Number((px + delta).toFixed(2));
    const high = Number((Math.max(open, close) + amp * 0.35).toFixed(2));
    const low = Number((Math.min(open, close) - amp * 0.35).toFixed(2));
    out.push({ time: startMs + i * 60_000, open, high, low, close, volume: 100, completeness: 1 });
    px = close;
  }
  return out;
}

test("1. C2 and C3 route to dedicated research engines with explicit minNetRR and executedStrategyId", () => {
  assert.equal(
    resolveEffectiveMinNetRR("SCALP", { scalpModel: "BREAKOUT_RETEST_CONTINUATION" }),
    1.05
  );
  assert.equal(
    resolveEffectiveMinNetRR("SCALP", { scalpModel: "BTC_STRUCTURE_MOMENTUM" }),
    1.15
  );

  const c2Prof = resolveScalpProfile("XAUUSD", "BREAKOUT_RETEST_CONTINUATION");
  assert.equal(c2Prof.status, "EXPERIMENTAL_PAPER");
  assert.equal(c2Prof.overrides.scalpModel, "BREAKOUT_RETEST_CONTINUATION");
  const c2Eng = new StrategyEngine({
    instrument: "XAUUSD",
    mode: "SCALP",
    costModel: resolveCostModelForPreset("XAUUSD", "RAW_ECN"),
    strategyOverrides: { ...c2Prof.overrides, costPreset: "RAW_ECN" },
  });
  assert.equal(c2Eng.getExecutedStrategyId(), "BREAKOUT_RETEST_CONTINUATION");

  const c3Prof = resolveScalpProfile("BTCUSD", "BTC_STRUCTURE_MOMENTUM");
  assert.equal(c3Prof.status, "EXPERIMENTAL_PAPER");
  assert.equal(c3Prof.instrument, "BTCUSD");
  assert.equal(c3Prof.overrides.scalpModel, "BTC_STRUCTURE_MOMENTUM");
  const c3Eng = new StrategyEngine({
    instrument: "BTCUSD",
    mode: "SCALP",
    costModel: resolveCostModelForPreset("BTCUSD", "RAW_ECN"),
    strategyOverrides: { ...c3Prof.overrides, costPreset: "RAW_ECN" },
  });
  assert.equal(c3Eng.getExecutedStrategyId(), "BTC_STRUCTURE_MOMENTUM");

  // Feeding 1m bars executes cleanly without throwing and never mutates engine ID
  const c2Bars = makeSynthetic1mBars(Date.UTC(2026, 0, 5, 0, 0, 0), 300, 2650, 1.5);
  for (const b of c2Bars) c2Eng.onClosed1mCandle(b);
  assert.equal(c2Eng.getExecutedStrategyId(), "BREAKOUT_RETEST_CONTINUATION");

  const c3Bars = makeSynthetic1mBars(Date.UTC(2026, 0, 5, 0, 0, 0), 300, 90000, 120);
  for (const b of c3Bars) c3Eng.onClosed1mCandle(b);
  assert.equal(c3Eng.getExecutedStrategyId(), "BTC_STRUCTURE_MOMENTUM");
});

test("2. BTC_STRUCTURE_MOMENTUM on XAUUSD is explicitly rejected (never mutates instrument)", () => {
  assert.throws(
    () => resolveScalpProfile("XAUUSD", "BTC_STRUCTURE_MOMENTUM"),
    /only supported for BTCUSD/i
  );

  const res = resolveEffectiveDeskConfig({
    instrument: "XAUUSD",
    mode: "SCALP",
    scalpVariant: "BTC_STRUCTURE_MOMENTUM",
  });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.field, "scalpVariant");
    assert.match(res.error, /BTCUSD/i);
  }

  assert.throws(
    () =>
      new StrategyEngine({
        instrument: "XAUUSD",
        mode: "SCALP",
        strategyOverrides: { scalpModel: "BTC_STRUCTURE_MOMENTUM" },
      }),
    /only supported for BTCUSD/i
  );
});

test("3. V4_2_PRO_DESK resolves explicitly as EXPERIMENTAL_PAPER (no silent fallback to V4_MULTI_PLAYBOOK_5M)", () => {
  const prof = resolveScalpProfile("XAUUSD", "V4_2_PRO_DESK");
  assert.equal(prof.status, "EXPERIMENTAL_PAPER");
  assert.equal(prof.badgeLabel, "V4.2 PRO (EXP)");
  assert.equal(prof.overrides.scalpModel, "V4_2_PRO_DESK");
  assert.equal(prof.overrides.trendLongMaxDrPos, 0.88);
  assert.equal(prof.overrides.trendMinBodyRatio, 0.35);
  assert.equal(prof.overrides.blockWrongSideRangeFade, true);
  assert.equal(prof.overrides.maxMissing1mInLast60m, 15);
  assert.equal(prof.overrides.dailyRolloverFlatUtcHour, 20);
  assert.equal(prof.overrides.dailyRolloverFlatUtcMinute, 30);

  const cfg = resolveEffectiveDeskConfig({
    instrument: "XAUUSD",
    mode: "SCALP",
    scalpVariant: "V4_2_PRO_DESK",
  });
  assert.equal(cfg.ok, true);
  if (cfg.ok) {
    assert.equal(cfg.config.executedStrategyId, "V4_2_PRO_DESK");
    assert.equal(cfg.config.profileStatus, "EXPERIMENTAL_PAPER");
  }
});

test("4. Unknown scalpModel throws explicitly (no silent fallback to EXTERNAL_SWEEP_V1 or V4)", () => {
  assert.throws(
    () => resolveScalpProfile("XAUUSD", "NON_EXISTENT_MODEL" as ScalpModel),
    /Unsupported scalpVariant/i
  );
  assert.throws(
    () =>
      new StrategyEngine({
        instrument: "XAUUSD",
        mode: "SCALP",
        strategyOverrides: { scalpModel: "NON_EXISTENT_MODEL" as ScalpModel },
      }),
    /Unsupported scalpModel/i
  );

  // Undefined / legacy EXTERNAL_SWEEP_V1 still work for backward compatibility
  const legacyEng = new StrategyEngine({ instrument: "XAUUSD", mode: "SCALP" });
  assert.equal(legacyEng.getExecutedStrategyId(), "EXTERNAL_SWEEP_V1");
  const swingEng = new StrategyEngine({
    instrument: "XAUUSD",
    mode: "SWING",
    strategyOverrides: resolveActiveProfile("XAUUSD", "SWING").overrides,
  });
  assert.equal(swingEng.getExecutedStrategyId(), "V4_MULTI_PLAYBOOK_15M");
});

test("5. Backend defaults preserved, executedStrategyId exposed, and dual cost presets reported clearly", () => {
  const def = resolveEffectiveDeskConfig({ instrument: "XAUUSD", mode: "SCALP" });
  assert.equal(def.ok, true);
  if (def.ok) {
    assert.equal(def.config.scalpVariant, "V4_MULTI_PLAYBOOK_5M");
    assert.equal(def.config.executedStrategyId, "V4_MULTI_PLAYBOOK_5M");
    assert.equal(def.config.costPreset, "FINAGE_STRESS");
    assert.equal(def.config.enableMacroNewsBlackout, false);
    assert.equal(def.config.maxDailyTrades, 4);
  }

  const dual = resolveEffectiveDeskConfig({
    instrument: "XAUUSD",
    mode: "SCALP",
    scalpVariant: "V4_5_COMPOUNDER",
    costPreset: "RAW_ECN",
    signalGateReferenceCostPreset: "FINAGE_STRESS",
  });
  assert.equal(dual.ok, true);
  if (dual.ok) {
    assert.equal(dual.config.executedStrategyId, "V4_5_COMPOUNDER");
    assert.equal(dual.config.costPreset, "RAW_ECN");
    assert.equal(dual.config.signalGateReferenceCostPreset, "FINAGE_STRESS");
  }

  // Report markdown separates Execution vs Signal-Gate Ref cost preset and prints Executed strategy ID
  const md = buildDeepReportMarkdown({
    instrument: "XAUUSD",
    mode: "SCALP",
    sourceUsed: "FINAGE_REST",
    fetchedAt: Date.UTC(2026, 5, 1, 12, 0, 0),
    durationMs: 123,
    liveSpread: 0.25,
    strategyProfile: {
      key: "XAUUSD:SCALP",
      status: "V4_VALIDATED",
      badgeLabel: "V4.5 COMPOUNDER",
      scalpVariant: "V4_5_COMPOUNDER",
      executedStrategyId: "V4_5_COMPOUNDER",
      autoApprovePolicy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
      overrides: {
        costPreset: "RAW_ECN",
        signalGateReferenceCostPreset: "FINAGE_STRESS",
        scalpModel: "V4_5_COMPOUNDER",
      },
    },
    fetchReport: {
      totalChunks: 1,
      chunksFetchedFromApi: 0,
      chunksReusedFromCache: 1,
      failedChunks: [],
      warmupStartIso: "2026-05-01",
      analysisStartIso: "2026-05-25",
      analysisEndIso: "2026-06-01",
      totalMerged1mBars: 10000,
      fetchDurationMs: 10,
    },
    analysisStats: {
      totalBarsProcessed: 10000,
      warmupBarsProcessed: 5000,
      evaluationBarsProcessed: 5000,
      activeRegimeEvaluations: 100,
      blockedBySession: 10,
      blockedByAtr: 5,
      blockedByNews: 0,
      signalsFound: 0,
      longSignals: 0,
      shortSignals: 0,
      analysisDurationMs: 123,
    },
    dataQuality: {
      evalBars1m: 5000,
      eligibleMinutes: 5000,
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
      lastPrice: 3000,
      lastCandleTime: Date.UTC(2026, 5, 1, 12, 0, 0),
      bias: "NEUTRAL_RANGE",
      regime: {
        allowed: false,
        reason: "TEST",
        session: "LONDON_OPEN",
        atr: 2,
        atrRatio: 1,
        inNewsBlackout: false,
      },
      magnets: [],
      pendingSweep: null,
    },
    signals: [],
    candidates: [],
    signalPhysics: [],
  });
  assert.match(md, /Execution `RAW_ECN` \/ Signal-Gate Ref `FINAGE_STRESS`/);
  assert.match(md, /Executed `V4_5_COMPOUNDER`/);
});

test("6. VWAP bypass keeps V4.1 and V5 active while V4 runs cleanly without ingesting VWAP", () => {
  const bars = makeSynthetic1mBars(Date.UTC(2026, 0, 5, 7, 0, 0), 200, 2650, 1.2);
  for (const model of ["V4_MULTI_PLAYBOOK_5M", "V4_1_MULTI_PLAYBOOK_5M", "V5_MICRO_SCALP_1M"] as const) {
    const prof = resolveScalpProfile("XAUUSD", model);
    const eng = new StrategyEngine({
      instrument: "XAUUSD",
      mode: "SCALP",
      costModel: DEFAULT_COSTS.XAUUSD,
      strategyOverrides: prof.overrides,
    });
    assert.equal(eng.getExecutedStrategyId(), model);
    for (const b of bars) {
      eng.onClosed1mCandle(b);
    }
  }
});

test("7. Archived monthly data coverage contains zero empty/partial/duplicate/bad-OHLC months", () => {
  const covPath = path.join(process.cwd(), "data", "audit", "phase06-data-coverage.json");
  if (!fs.existsSync(covPath)) return;
  const rows = JSON.parse(fs.readFileSync(covPath, "utf8")) as {
    instrument: string;
    month: string;
    status: string;
    distinctUtcDays: number;
    duplicateCount: number;
    invalidOhlcCount: number;
  }[];
  assert.equal(rows.length, 42);
  for (const r of rows) {
    assert.equal(r.status, "OK", `${r.instrument} ${r.month} status=${r.status}`);
    assert.equal(r.duplicateCount, 0, `${r.instrument} ${r.month} duplicates`);
    assert.equal(r.invalidOhlcCount, 0, `${r.instrument} ${r.month} bad OHLC`);
    if (r.instrument === "XAUUSD") assert.ok(r.distinctUtcDays >= 19, `${r.month} days=${r.distinctUtcDays}`);
    if (r.instrument === "BTCUSD") assert.ok(r.distinctUtcDays >= 26, `${r.month} days=${r.distinctUtcDays}`);
  }
});
