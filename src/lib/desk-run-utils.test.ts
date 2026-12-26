import test from "node:test";
import assert from "node:assert/strict";
import type { TradeDossier } from "../core/types";
import {
  collectActiveRunKeepIds,
  mergeDossiersById,
  replaceProfileDossiers,
  selectInboxDossiers,
} from "./desk-run-utils";

function makeDossier(
  id: string,
  instrument: "XAUUSD" | "BTCUSD",
  mode: "SCALP" | "SWING",
  createdAt: number
): TradeDossier {
  return {
    id,
    createdAt,
    instrument,
    mode,
    direction: "LONG",
    setupTimeframe: mode === "SCALP" ? "15m" : "1h",
    triggerTimeframe: mode === "SCALP" ? "5m" : "15m",
    magnetSwept: "P1_FVG_EMA20_PULLBACK",
    magnetPrice: instrument === "XAUUSD" ? 3650 : 50000,
    htfBias: "BULLISH_DRAW",
    session: "LONDON_OPEN",
    atrRatio: 1.0,
    intendedEntry: instrument === "XAUUSD" ? 3650 : 50000,
    stopLoss: instrument === "XAUUSD" ? 3645 : 49700,
    takeProfit: instrument === "XAUUSD" ? 3657 : 50450,
    targetLabel: "Value 1.25R",
    liveSpread: 0.3,
    estimatedRoundTripCost: 0.5,
    grossRR: 1.4,
    netRR: 1.25,
    riskPct: 0.25,
    triggerCandleTime: createdAt,
    notes: [],
    decision: "APPROVED",
    outcome: "OPEN",
  };
}

test("mergeDossiersById deduplicates and sorts newest first", () => {
  const older = makeDossier("D1", "BTCUSD", "SCALP", 1000);
  const oldSecond = makeDossier("D2", "BTCUSD", "SCALP", 2000);
  const fresh = makeDossier("D3", "BTCUSD", "SCALP", 3000);
  const updatedOlder = { ...older, decision: "VETOED" as const };

  const merged = mergeDossiersById([fresh, updatedOlder], [older, oldSecond]);
  assert.deepEqual(
    merged.map((d) => d.id),
    ["D3", "D2", "D1"]
  );
  assert.equal(merged.find((d) => d.id === "D1")?.decision, "VETOED");
});

test("selectInboxDossiers strictly isolates 7D current run even when 0 signals emitted", () => {
  const oldScan1 = makeDossier("OLD_1", "BTCUSD", "SWING", 1000);
  const oldScan2 = makeDossier("OLD_2", "BTCUSD", "SWING", 2000);
  const xau = makeDossier("XAU_1", "XAUUSD", "SCALP", 3000);

  // Active 7D BTCUSD:SWING run emitted 0 signals -> Current Run must return 0, not leak oldScan1/oldScan2
  const emptyRun = selectInboxDossiers({
    dossiers: [xau, oldScan2, oldScan1],
    instrument: "BTCUSD",
    mode: "SWING",
    activeRunSignalIds: new Set<string>(),
    inboxScope: "CURRENT_RUN",
  });
  assert.equal(emptyRun.currentRunCount, 0);
  assert.equal(emptyRun.allHistoryCount, 2);
  assert.equal(emptyRun.visibleBase.length, 0);

  // Switching to ALL_HISTORY reveals the 2 prior BTCUSD:SWING signals
  const historyView = selectInboxDossiers({
    dossiers: [xau, oldScan2, oldScan1],
    instrument: "BTCUSD",
    mode: "SWING",
    activeRunSignalIds: new Set<string>(),
    inboxScope: "ALL_HISTORY",
  });
  assert.equal(historyView.visibleBase.length, 2);
});

test("selectInboxDossiers isolates 7D BTCUSD SCALP signals from 14D/30D history", () => {
  const oldBtc = makeDossier("BTC_OLD", "BTCUSD", "SCALP", 1000);
  const newBtc = makeDossier("BTC_7D", "BTCUSD", "SCALP", 5000);
  const xau = makeDossier("XAU_7D", "XAUUSD", "SCALP", 6000);

  const scoped = selectInboxDossiers({
    dossiers: [xau, newBtc, oldBtc],
    instrument: "BTCUSD",
    mode: "SCALP",
    activeRunSignalIds: new Set(["BTC_7D"]),
    inboxScope: "CURRENT_RUN",
  });
  assert.equal(scoped.currentRunCount, 1);
  assert.equal(scoped.allHistoryCount, 2);
  assert.deepEqual(
    scoped.visibleBase.map((d) => d.id),
    ["BTC_7D"]
  );
});

test("replaceProfileDossiers drops stale unlogged profile dossiers while keeping manual logs and other profiles", () => {
  const oldXau = makeDossier("XAU_OLD", "XAUUSD", "SCALP", 1000);
  const manualXau = {
    ...makeDossier("XAU_MANUAL", "XAUUSD", "SCALP", 1500),
    outcome: "WIN" as const,
    realizedR: 1.3,
  };
  const btcOther = makeDossier("BTC_KEEP", "BTCUSD", "SCALP", 2000);
  const freshXau = makeDossier("XAU_NEW", "XAUUSD", "SCALP", 5000);

  const next = replaceProfileDossiers(
    [freshXau],
    [oldXau, manualXau, btcOther],
    "XAUUSD",
    "SCALP"
  );
  assert.deepEqual(
    next.map((d) => d.id),
    ["XAU_NEW", "BTC_KEEP", "XAU_MANUAL"]
  );

  const keepIds = collectActiveRunKeepIds({
    "XAUUSD:SCALP": { signalIds: new Set(["XAU_NEW"]) },
    "BTCUSD:SCALP": { signalIds: new Set(["BTC_KEEP", "XAU_NEW"]) },
  });
  assert.deepEqual(keepIds.sort(), ["BTC_KEEP", "XAU_NEW"]);
});
