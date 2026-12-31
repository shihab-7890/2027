import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

/**
 * Phase 02B regression guard:
 * Baseline reference lookups must key strictly on (strategyId, costPreset, evalWindow, policy, dataset)
 * so unrelated strategies (e.g. 1H_DONCHIAN_20 = 313 trades) can NEVER contaminate
 * V4_5_COMPOUNDER (430 trades, +61.61R weighted, PF 1.32, MaxDD 15.65R).
 */
export interface BaselineKey {
  strategyId: string;
  costPreset: "RAW_ECN" | "MODERATE_LIVE" | "FINAGE_STRESS";
  evalWindow: string;
  policy: string;
  dataset: string;
}

export interface BaselineRefEntry {
  key: BaselineKey;
  trades: number;
  wins: number;
  losses: number;
  breakevens: number;
  winRatePct: number;
  netRWeighted: number;
  netRUnweighted?: number;
  profitFactor: number;
  maxDdR: number;
  sourceFile: string;
}

function makeCompositeKey(k: BaselineKey): string {
  return [k.strategyId, k.costPreset, k.evalWindow, k.policy, k.dataset].join("|");
}

function lookupBaselineStrict(
  entries: readonly BaselineRefEntry[],
  query: BaselineKey
): BaselineRefEntry {
  const target = makeCompositeKey(query);
  const matches = entries.filter((e) => makeCompositeKey(e.key) === target);
  if (matches.length !== 1) {
    throw new Error(
      `Baseline lookup requires exactly 1 exact match for ${target}; found ${matches.length}`
    );
  }
  return matches[0];
}

function loadPhase01BaselineEntries(): BaselineRefEntry[] {
  const fp = path.join(process.cwd(), "PHASE_01_BASELINE.json");
  const json = JSON.parse(fs.readFileSync(fp, "utf8")) as {
    baselineMetrics: {
      v45Compounder12mRawEcnWeighted: {
        n: number;
        wins: number;
        losses: number;
        be: number;
        wrPct: number;
        netR: number;
        pf: number;
        maxDdR: number;
      };
      v45Compounder12mRawEcnUnweighted: { netR: number };
      donchian2012mRawEcn: {
        n: number;
        wins: number;
        losses: number;
        be: number;
        wrPct: number;
        netR: number;
        pf: number;
        maxDdR: number;
      };
      v4Legacy12mRawEcn: {
        n: number;
        wins: number;
        losses: number;
        be: number;
        wrPct: number;
        netR: number;
        pf: number;
        maxDdR: number;
      };
      v45AllWeather12mRawEcn: {
        n: number;
        wins: number;
        losses: number;
        be: number;
        wrPct: number;
        netR: number;
        pf: number;
        maxDdR: number;
      };
    };
  };

  const bm = json.baselineMetrics;
  return [
    {
      key: {
        strategyId: "V4_5_COMPOUNDER",
        costPreset: "RAW_ECN",
        evalWindow: "2026-01-01..2026-12-26",
        policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
        dataset: "XAUUSD_1M_PHASE3",
      },
      trades: bm.v45Compounder12mRawEcnWeighted.n,
      wins: bm.v45Compounder12mRawEcnWeighted.wins,
      losses: bm.v45Compounder12mRawEcnWeighted.losses,
      breakevens: bm.v45Compounder12mRawEcnWeighted.be,
      winRatePct: bm.v45Compounder12mRawEcnWeighted.wrPct,
      netRWeighted: bm.v45Compounder12mRawEcnWeighted.netR,
      netRUnweighted: bm.v45Compounder12mRawEcnUnweighted.netR,
      profitFactor: bm.v45Compounder12mRawEcnWeighted.pf,
      maxDdR: bm.v45Compounder12mRawEcnWeighted.maxDdR,
      sourceFile: "data/audit/phase3-ckpt/p3_12m_compounder_RAW_ECN.json",
    },
    {
      key: {
        strategyId: "1H_DONCHIAN_20",
        costPreset: "RAW_ECN",
        evalWindow: "2026-01-01..2026-12-26",
        policy: "UNFILTERED",
        dataset: "XAUUSD_1M_PHASE3",
      },
      trades: bm.donchian2012mRawEcn.n,
      wins: bm.donchian2012mRawEcn.wins,
      losses: bm.donchian2012mRawEcn.losses,
      breakevens: bm.donchian2012mRawEcn.be,
      winRatePct: bm.donchian2012mRawEcn.wrPct,
      netRWeighted: bm.donchian2012mRawEcn.netR,
      profitFactor: bm.donchian2012mRawEcn.pf,
      maxDdR: bm.donchian2012mRawEcn.maxDdR,
      sourceFile: "data/audit/phase3-ckpt/p3_12m_donchian20_RAW_ECN.json",
    },
    {
      key: {
        strategyId: "V4_MULTI_PLAYBOOK_5M",
        costPreset: "RAW_ECN",
        evalWindow: "2026-01-01..2026-12-26",
        policy: "AUTO_A_PLUS_A",
        dataset: "XAUUSD_1M_PHASE3",
      },
      trades: bm.v4Legacy12mRawEcn.n,
      wins: bm.v4Legacy12mRawEcn.wins,
      losses: bm.v4Legacy12mRawEcn.losses,
      breakevens: bm.v4Legacy12mRawEcn.be,
      winRatePct: bm.v4Legacy12mRawEcn.wrPct,
      netRWeighted: bm.v4Legacy12mRawEcn.netR,
      profitFactor: bm.v4Legacy12mRawEcn.pf,
      maxDdR: bm.v4Legacy12mRawEcn.maxDdR,
      sourceFile: "data/audit/phase3-ckpt/p3_12m_v4_legacy_RAW_ECN.json",
    },
    {
      key: {
        strategyId: "V4_5_ALL_WEATHER",
        costPreset: "RAW_ECN",
        evalWindow: "2026-01-01..2026-12-26",
        policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
        dataset: "XAUUSD_1M_PHASE3",
      },
      trades: bm.v45AllWeather12mRawEcn.n,
      wins: bm.v45AllWeather12mRawEcn.wins,
      losses: bm.v45AllWeather12mRawEcn.losses,
      breakevens: bm.v45AllWeather12mRawEcn.be,
      winRatePct: bm.v45AllWeather12mRawEcn.wrPct,
      netRWeighted: bm.v45AllWeather12mRawEcn.netR,
      profitFactor: bm.v45AllWeather12mRawEcn.pf,
      maxDdR: bm.v45AllWeather12mRawEcn.maxDdR,
      sourceFile: "data/audit/phase3-ckpt/p3_12m_all_weather_RAW_ECN.json",
    },
  ];
}

test("PHASE 02B baseline guard: V4_5_COMPOUNDER matches 430 trades / +61.61R (never 313 Donchian)", () => {
  const entries = loadPhase01BaselineEntries();
  const v45 = lookupBaselineStrict(entries, {
    strategyId: "V4_5_COMPOUNDER",
    costPreset: "RAW_ECN",
    evalWindow: "2026-01-01..2026-12-26",
    policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    dataset: "XAUUSD_1M_PHASE3",
  });
  const donch = lookupBaselineStrict(entries, {
    strategyId: "1H_DONCHIAN_20",
    costPreset: "RAW_ECN",
    evalWindow: "2026-01-01..2026-12-26",
    policy: "UNFILTERED",
    dataset: "XAUUSD_1M_PHASE3",
  });

  assert.equal(v45.trades, 430);
  assert.equal(v45.wins, 212);
  assert.equal(v45.losses, 217);
  assert.equal(v45.breakevens, 1);
  assert.equal(v45.winRatePct, 49.3);
  assert.equal(v45.netRWeighted, 61.61);
  assert.equal(v45.netRUnweighted, 64.1);
  assert.equal(v45.profitFactor, 1.32);
  assert.equal(v45.maxDdR, 15.65);

  assert.equal(donch.trades, 313);
  assert.notEqual(v45.trades, donch.trades);
});

test("PHASE 02B baseline guard: phase3 checkpoint files match PHASE_01_BASELINE.json counts", () => {
  const entries = loadPhase01BaselineEntries();
  for (const e of entries) {
    const raw = JSON.parse(fs.readFileSync(path.join(process.cwd(), e.sourceFile), "utf8")) as unknown[];
    assert.equal(
      raw.length,
      e.trades,
      `${e.key.strategyId} checkpoint ${e.sourceFile} has ${raw.length} rows, expected ${e.trades}`
    );
  }
});

test("PHASE 02B baseline guard: mismatched policy/costPreset/dataset throws instead of silently falling back", () => {
  const entries = loadPhase01BaselineEntries();
  assert.throws(() =>
    lookupBaselineStrict(entries, {
      strategyId: "V4_5_COMPOUNDER",
      costPreset: "FINAGE_STRESS",
      evalWindow: "2026-01-01..2026-12-26",
      policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
      dataset: "XAUUSD_1M_PHASE3",
    })
  );
  assert.throws(() =>
    lookupBaselineStrict(entries, {
      strategyId: "V4_5_COMPOUNDER",
      costPreset: "RAW_ECN",
      evalWindow: "2026-01-01..2026-12-26",
      policy: "UNFILTERED",
      dataset: "XAUUSD_1M_PHASE3",
    })
  );
});

test("PHASE 02B baseline guard: documents PHASE_02_BEFORE_AFTER.csv:8 contamination without mutating Phase 02 artifact", () => {
  const csv = fs.readFileSync(path.join(process.cwd(), "PHASE_02_BEFORE_AFTER.csv"), "utf8");
  assert.match(
    csv,
    /xauusd_2026_raw_1m_replay,RAW_DATA,313_trades_phase01_ref/,
    "Historical PHASE_02_BEFORE_AFTER.csv must remain preserved verbatim"
  );
});
