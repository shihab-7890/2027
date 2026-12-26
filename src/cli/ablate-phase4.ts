/**
 * Phase 4 — Entry & Confirmation Mechanics Single-Variable Ablations on DEV Split Only.
 *
 * Strict Research Guardrails:
 * 1. Verifies zero default behavior drift (undefined vs {} matches Phase 2 DEV baseline identically).
 * 2. Runs Track A (vs Phase 2 V0) & Track B (vs Phase 3 Regime Baseline) strictly on DEV (50%) at 1.0x & 1.5x costs.
 * 3. Evaluates VAL (25%) ONLY ONCE per profile for at most one top combined DEV candidate passing 1.5x gates.
 * 4. Keeps HOLDOUT strictly sealed (never evaluated) & news gating disabled (newsEvents: []).
 *
 * Usage:
 *   npm run ablate:phase4
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { Candle, Instrument, StrategyExperimentConfig, TradingMode } from "../core/types";
import {
  computeSplitBoundaries,
  EMBARGO_MS,
  evaluateSplitPartition,
  SAMPLE_POWER_MIN_TRADES,
  type SplitEvaluation,
} from "../core/validation-splits";
import { generateRealisticDemoCandles } from "../data/demo-generator";
import { mergeCanonical1mBars } from "../data/finage-rest";
import { getRiskEnvConfig, loadLocalEnv } from "../lib/env";

type TrackId = "TRACK_A" | "TRACK_B";
type LeverFamily =
  | "ANCHOR"
  | "ENTRY_MODEL"
  | "TWO_BAR_SHIFT"
  | "TIGHT_SHIFT"
  | "WICK_BUFFER"
  | "COMPLETENESS";

interface Phase4Spec {
  id: string;
  track: TrackId;
  family: LeverFamily;
  description: string;
  usesLimit: boolean;
  deltaOverrides: StrategyExperimentConfig;
  fullOverrides: StrategyExperimentConfig;
}

interface Phase4AblationRow {
  spec: Phase4Spec;
  dev1x: SplitEvaluation;
  dev1_5x: SplitEvaluation;
  deltaExp1x: number;
  deltaExp1_5x: number;
  deltaPf1_5x: number;
  passedGate: boolean;
  verdictNote: string;
}

interface CombinedCandidateResult {
  winningTrack: TrackId;
  appliedLevers: string[];
  overrides: StrategyExperimentConfig;
  dev1x: SplitEvaluation;
  dev1_5x: SplitEvaluation;
  deltaVsV0Dev1x: number;
  deltaVsV0Dev1_5x: number;
  passesDev1_5xGate: boolean;
  valEvaluated: boolean;
  baselineVal1x: SplitEvaluation | null;
  baselineVal1_5x: SplitEvaluation | null;
  candidateVal1x: SplitEvaluation | null;
  candidateVal1_5x: SplitEvaluation | null;
  devPlusValTrades1x: number;
  devPlusValTrades1_5x: number;
  samplePowerMin: number;
  samplePowerMet1_5x: boolean;
}

const REGIME_BASE_OVERRIDES: StrategyExperimentConfig = {
  blockNeutralRange: true,
  requireHtfAlignedUtcHours: [13, 14],
};

const PHASE4_SPECS: Phase4Spec[] = [
  // Track A — Raw Phase 2 Baseline V0
  {
    id: "P4_0_BASE",
    track: "TRACK_A",
    family: "ANCHOR",
    description: "Exact Phase 2 baseline V0",
    usesLimit: false,
    deltaOverrides: {},
    fullOverrides: {},
  },
  {
    id: "P4_1_LIMIT_MID",
    track: "TRACK_A",
    family: "ENTRY_MODEL",
    description: "LIMIT_BODY_MIDPOINT (50% of confirming displacement bar)",
    usesLimit: true,
    deltaOverrides: { entryModel: "LIMIT_BODY_MIDPOINT" },
    fullOverrides: { entryModel: "LIMIT_BODY_MIDPOINT" },
  },
  {
    id: "P4_2_HYBRID_08",
    track: "TRACK_A",
    family: "ENTRY_MODEL",
    description: "HYBRID_CHASE_CAP (cap 0.8 * setupAtr -> MARKET else LIMIT_BODY_MIDPOINT)",
    usesLimit: true,
    deltaOverrides: { entryModel: "HYBRID_CHASE_CAP", hybridChaseAtrCap: 0.8 },
    fullOverrides: { entryModel: "HYBRID_CHASE_CAP", hybridChaseAtrCap: 0.8 },
  },
  {
    id: "P4_3_LIMIT_MAGNET",
    track: "TRACK_A",
    family: "ENTRY_MODEL",
    description: "LIMIT_MAGNET_RETEST (limit at swept magnet level)",
    usesLimit: true,
    deltaOverrides: { entryModel: "LIMIT_MAGNET_RETEST" },
    fullOverrides: { entryModel: "LIMIT_MAGNET_RETEST" },
  },
  {
    id: "P4_4_TWO_BAR_SHIFT",
    track: "TRACK_A",
    family: "TWO_BAR_SHIFT",
    description: "allowTwoBarShift = true",
    usesLimit: false,
    deltaOverrides: { allowTwoBarShift: true },
    fullOverrides: { allowTwoBarShift: true },
  },
  {
    id: "P4_5_TIGHT_SHIFT",
    track: "TRACK_A",
    family: "TIGHT_SHIFT",
    description: "tightShiftAnchor = true (peakIdx-1..peakIdx, <=1.8x setupAtr)",
    usesLimit: false,
    deltaOverrides: { tightShiftAnchor: true },
    fullOverrides: { tightShiftAnchor: true },
  },
  {
    id: "P4_6_WICK_BUF_12",
    track: "TRACK_A",
    family: "WICK_BUFFER",
    description: "sweepWickBufferAtr = 0.12 (update sweepExtreme on non-closing wick noise)",
    usesLimit: false,
    deltaOverrides: { sweepWickBufferAtr: 0.12 },
    fullOverrides: { sweepWickBufferAtr: 0.12 },
  },
  {
    id: "P4_7_GAP_TOL_80",
    track: "TRACK_A",
    family: "COMPLETENESS",
    description: "minBarCompleteness = 0.80",
    usesLimit: false,
    deltaOverrides: { minBarCompleteness: 0.8 },
    fullOverrides: { minBarCompleteness: 0.8 },
  },

  // Track B — On Top of Phase 3 Surviving Regime Filter
  {
    id: "P4B_0_REGIME_BASE",
    track: "TRACK_B",
    family: "ANCHOR",
    description: "Phase 3 Regime Base (blockNeutralRange + align [13,14] UTC)",
    usesLimit: false,
    deltaOverrides: {},
    fullOverrides: { ...REGIME_BASE_OVERRIDES },
  },
  {
    id: "P4B_1_LIMIT_MID",
    track: "TRACK_B",
    family: "ENTRY_MODEL",
    description: "Regime + LIMIT_BODY_MIDPOINT",
    usesLimit: true,
    deltaOverrides: { entryModel: "LIMIT_BODY_MIDPOINT" },
    fullOverrides: { ...REGIME_BASE_OVERRIDES, entryModel: "LIMIT_BODY_MIDPOINT" },
  },
  {
    id: "P4B_2_HYBRID_08",
    track: "TRACK_B",
    family: "ENTRY_MODEL",
    description: "Regime + HYBRID_CHASE_CAP (0.8 * setupAtr)",
    usesLimit: true,
    deltaOverrides: { entryModel: "HYBRID_CHASE_CAP", hybridChaseAtrCap: 0.8 },
    fullOverrides: {
      ...REGIME_BASE_OVERRIDES,
      entryModel: "HYBRID_CHASE_CAP",
      hybridChaseAtrCap: 0.8,
    },
  },
  {
    id: "P4B_3_LIMIT_MAGNET",
    track: "TRACK_B",
    family: "ENTRY_MODEL",
    description: "Regime + LIMIT_MAGNET_RETEST",
    usesLimit: true,
    deltaOverrides: { entryModel: "LIMIT_MAGNET_RETEST" },
    fullOverrides: { ...REGIME_BASE_OVERRIDES, entryModel: "LIMIT_MAGNET_RETEST" },
  },
  {
    id: "P4B_4_TWO_BAR_SHIFT",
    track: "TRACK_B",
    family: "TWO_BAR_SHIFT",
    description: "Regime + allowTwoBarShift = true",
    usesLimit: false,
    deltaOverrides: { allowTwoBarShift: true },
    fullOverrides: { ...REGIME_BASE_OVERRIDES, allowTwoBarShift: true },
  },
  {
    id: "P4B_5_TIGHT_SHIFT",
    track: "TRACK_B",
    family: "TIGHT_SHIFT",
    description: "Regime + tightShiftAnchor = true",
    usesLimit: false,
    deltaOverrides: { tightShiftAnchor: true },
    fullOverrides: { ...REGIME_BASE_OVERRIDES, tightShiftAnchor: true },
  },
  {
    id: "P4B_6_WICK_BUF_12",
    track: "TRACK_B",
    family: "WICK_BUFFER",
    description: "Regime + sweepWickBufferAtr = 0.12",
    usesLimit: false,
    deltaOverrides: { sweepWickBufferAtr: 0.12 },
    fullOverrides: { ...REGIME_BASE_OVERRIDES, sweepWickBufferAtr: 0.12 },
  },
];

function parseArg(prefix: string, fallback: string): string {
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

function loadDataset(instrument: Instrument, isDemo: boolean, demoDays: number): {
  candles: Candle[];
  source: string;
  shaShort: string;
} {
  const currentMinuteUtc = Math.floor(Date.now() / 60_000) * 60_000;
  const filePath = path.join(process.cwd(), "data", `${instrument.toLowerCase()}_1m.jsonl.gz`);
  if (!isDemo && fs.existsSync(filePath)) {
    const gz = fs.readFileSync(filePath);
    const shaShort = crypto.createHash("sha256").update(gz).digest("hex").slice(0, 16);
    const text = zlib.gunzipSync(gz).toString("utf-8");
    const raw: Candle[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as Candle;
        if (Number.isFinite(parsed.time) && Number.isFinite(parsed.close)) {
          raw.push(parsed);
        }
      } catch {
        // Skip malformed line
      }
    }
    return {
      candles: mergeCanonical1mBars([raw], currentMinuteUtc, instrument),
      source: `LOCAL_FINAGE_FILE (${path.basename(filePath)})`,
      shaShort,
    };
  }
  const raw = generateRealisticDemoCandles(instrument, demoDays, currentMinuteUtc);
  return {
    candles: mergeCanonical1mBars([raw], currentMinuteUtc, instrument),
    source: `DEMO_SYNTHETIC (${demoDays}d)`,
    shaShort: "synthetic",
  };
}

function compactSplit(ev: SplitEvaluation | null) {
  if (!ev) return null;
  return {
    split: ev.split,
    trades: ev.trades,
    wins: ev.wins,
    losses: ev.losses,
    limitOrdersPlaced: ev.limitOrdersPlaced,
    limitOrdersFilled: ev.limitOrdersFilled,
    limitFillRatePct: ev.limitFillRatePct,
    winRatePct: ev.winRatePct,
    wilson95LowPct: ev.wilson95LowPct,
    wilson95HighPct: ev.wilson95HighPct,
    expectancyR: ev.expectancyR,
    totalNetR: ev.totalNetR,
    profitFactor: ev.profitFactor,
    maxDrawdownPct: ev.maxDrawdownPct,
    avgHoldMinutes: ev.avgHoldMinutes,
  };
}

function fmtSigned(n: number, digits = 3, suffix = "R"): string {
  return `${n >= 0 ? "+" : ""}${n.toFixed(digits)}${suffix}`;
}

function fmtFillRate(ev: SplitEvaluation, usesLimit: boolean): string {
  if (!usesLimit && ev.limitOrdersPlaced === 0) return "-";
  if (ev.limitOrdersPlaced === 0) return "0/0 (0.0%)";
  return `${ev.limitOrdersFilled}/${ev.limitOrdersPlaced} (${ev.limitFillRatePct.toFixed(1)}%)`;
}

function pickTrackCandidate(
  track: TrackId,
  rows: readonly Phase4AblationRow[],
  baseConfig: StrategyExperimentConfig
): { levers: string[]; overrides: StrategyExperimentConfig } | null {
  const winnersByFamily = new Map<LeverFamily, Phase4AblationRow>();
  for (const r of rows) {
    if (r.spec.track !== track || !r.passedGate) continue;
    const prev = winnersByFamily.get(r.spec.family);
    if (
      !prev ||
      r.dev1_5x.expectancyR > prev.dev1_5x.expectancyR ||
      (r.dev1_5x.expectancyR === prev.dev1_5x.expectancyR &&
        r.dev1_5x.profitFactor > prev.dev1_5x.profitFactor)
    ) {
      winnersByFamily.set(r.spec.family, r);
    }
  }
  if (winnersByFamily.size === 0) {
    // Allow Track B anchor itself to compete if it cleared minTrades & lifted 1.5x over V0
    return null;
  }
  const levers: string[] = [];
  const overrides: StrategyExperimentConfig = { ...baseConfig };
  for (const r of winnersByFamily.values()) {
    levers.push(r.spec.id);
    Object.assign(overrides, r.spec.deltaOverrides);
  }
  return { levers, overrides };
}

function main() {
  const startedAt = Date.now();
  loadLocalEnv();
  const riskEnv = getRiskEnvConfig();
  const isDemo = process.argv.includes("--demo");
  const rawDays = Number(parseArg("--days=", "180"));
  const demoDays = Number.isFinite(rawDays)
    ? Math.max(30, Math.min(730, Math.floor(rawDays)))
    : 180;

  const rawInst = parseArg("--instrument=", "ALL").toUpperCase();
  const instruments: Instrument[] =
    rawInst === "XAUUSD" || rawInst === "BTCUSD" ? [rawInst] : ["XAUUSD", "BTCUSD"];
  const rawMode = parseArg("--mode=", "ALL").toUpperCase();
  const modes: TradingMode[] =
    rawMode === "SCALP" || rawMode === "SWING" ? [rawMode] : ["SCALP", "SWING"];
  const mergeCache = process.argv.includes("--merge-cache");

  const reportsDir = path.join(process.cwd(), "reports");
  fs.mkdirSync(reportsDir, { recursive: true });
  const cachePath = path.join(reportsDir, ".phase4-cache.json");

  const datasets = new Map<Instrument, { candles: Candle[]; source: string; shaShort: string }>();
  for (const inst of instruments) {
    const loaded = loadDataset(inst, isDemo, demoDays);
    datasets.set(inst, loaded);
    console.log(
      `[phase4] Loaded ${inst} (${loaded.source}): ${loaded.candles.length.toLocaleString()} bars`
    );
  }

  // Zero Default Behavior Drift verification (undefined vs {})
  const driftInst = instruments[0];
  const driftCandles = datasets.get(driftInst)!.candles;
  const driftBounds = computeSplitBoundaries(
    driftCandles[0].time,
    driftCandles[driftCandles.length - 1].time,
    EMBARGO_MS
  );
  const driftMode = modes[0];
  const driftRisk = driftMode === "SCALP" ? riskEnv.scalpRiskPct : riskEnv.swingRiskPct;
  const baseDrift = evaluateSplitPartition({
    instrument: driftInst,
    mode: driftMode,
    allCandles1m: driftCandles,
    boundary: driftBounds.DEV,
    costMultiplier: 1.0,
    initialEquityUsd: riskEnv.accountEquityUsd,
    riskPctOverride: driftRisk,
  });
  const emptyDrift = evaluateSplitPartition({
    instrument: driftInst,
    mode: driftMode,
    allCandles1m: driftCandles,
    boundary: driftBounds.DEV,
    costMultiplier: 1.0,
    initialEquityUsd: riskEnv.accountEquityUsd,
    riskPctOverride: driftRisk,
    strategyOverrides: {},
  });
  if (JSON.stringify(compactSplit(baseDrift)) !== JSON.stringify(compactSplit(emptyDrift))) {
    throw new Error("CRITICAL: Default strategyOverrides={} drifted from Phase 2 DEV baseline!");
  }
  console.log(`[phase4] Zero Default Drift assertion PASSED on ${driftInst}:${driftMode} DEV.`);

  type SerializedProfileReport = {
    instrument: Instrument;
    mode: TradingMode;
    minDevTrades: number;
    samplePowerMin: number;
    rows: Phase4AblationRow[];
    combined: CombinedCandidateResult | null;
  };

  const profileReports: SerializedProfileReport[] = [];

  for (const instrument of instruments) {
    const { candles } = datasets.get(instrument)!;
    const boundaries = computeSplitBoundaries(
      candles[0].time,
      candles[candles.length - 1].time,
      EMBARGO_MS
    );

    for (const mode of modes) {
      const riskPct = mode === "SCALP" ? riskEnv.scalpRiskPct : riskEnv.swingRiskPct;
      const minDevTrades = mode === "SCALP" ? 30 : 15;
      const samplePowerMin = SAMPLE_POWER_MIN_TRADES[mode];
      console.log(`\n=== Phase 4 DEV Ablations: ${instrument} / ${mode} (HOLDOUT SEALED) ===`);

      let anchorA1x: SplitEvaluation | null = null;
      let anchorA1_5x: SplitEvaluation | null = null;
      let anchorB1x: SplitEvaluation | null = null;
      let anchorB1_5x: SplitEvaluation | null = null;

      const rows: Phase4AblationRow[] = [];

      for (const spec of PHASE4_SPECS) {
        const dev1x = evaluateSplitPartition({
          instrument,
          mode,
          allCandles1m: candles,
          boundary: boundaries.DEV,
          costMultiplier: 1.0,
          initialEquityUsd: riskEnv.accountEquityUsd,
          riskPctOverride: riskPct,
          strategyOverrides: spec.fullOverrides,
        });
        const dev1_5x = evaluateSplitPartition({
          instrument,
          mode,
          allCandles1m: candles,
          boundary: boundaries.DEV,
          costMultiplier: 1.5,
          initialEquityUsd: riskEnv.accountEquityUsd,
          riskPctOverride: riskPct,
          strategyOverrides: spec.fullOverrides,
        });

        if (spec.id === "P4_0_BASE") {
          anchorA1x = dev1x;
          anchorA1_5x = dev1_5x;
        } else if (spec.id === "P4B_0_REGIME_BASE") {
          anchorB1x = dev1x;
          anchorB1_5x = dev1_5x;
        }

        const ref1x = spec.track === "TRACK_A" ? anchorA1x! : anchorB1x!;
        const ref1_5x = spec.track === "TRACK_A" ? anchorA1_5x! : anchorB1_5x!;

        const deltaExp1x = Number((dev1x.expectancyR - ref1x.expectancyR).toFixed(3));
        const deltaExp1_5x = Number((dev1_5x.expectancyR - ref1_5x.expectancyR).toFixed(3));
        const deltaPf1_5x = Number((dev1_5x.profitFactor - ref1_5x.profitFactor).toFixed(2));

        let passedGate = false;
        let verdictNote = "-";
        if (spec.family === "ANCHOR") {
          verdictNote = spec.track === "TRACK_A" ? "Phase 2 V0 anchor" : "Phase 3 Regime anchor";
        } else if (dev1_5x.trades < minDevTrades) {
          verdictNote = `Trades ${dev1_5x.trades} < ${minDevTrades}`;
        } else if (deltaExp1_5x <= 0 || deltaPf1_5x <= 0) {
          verdictNote = `No 1.5x lift (dExp=${fmtSigned(deltaExp1_5x)}, dPF=${fmtSigned(deltaPf1_5x, 2, "")})`;
        } else {
          passedGate = true;
          verdictNote = "PASS DEV 1.5x";
        }

        rows.push({
          spec,
          dev1x,
          dev1_5x,
          deltaExp1x,
          deltaExp1_5x,
          deltaPf1_5x,
          passedGate,
          verdictNote,
        });

        const fillTxt = fmtFillRate(dev1_5x, spec.usesLimit);
        console.log(
          `  [${passedGate ? "PASS" : spec.family === "ANCHOR" ? "ANCH" : "SKIP"}] ${spec.id.padEnd(18)} | 1.0x: ${String(dev1x.trades).padStart(3)}t WR=${dev1x.winRatePct.toFixed(1).padStart(5)}% Exp=${fmtSigned(dev1x.expectancyR)} PF=${dev1x.profitFactor.toFixed(2)} DD=${dev1x.maxDrawdownPct.toFixed(2)}% | 1.5x: ${String(dev1_5x.trades).padStart(3)}t Exp=${fmtSigned(dev1_5x.expectancyR)} (d=${fmtSigned(deltaExp1_5x)}) PF=${dev1_5x.profitFactor.toFixed(2)} Fill=${fillTxt}`
        );
      }

      // Build candidate per track, pick at most ONE best DEV 1.5x candidate
      const candA = pickTrackCandidate("TRACK_A", rows, {});
      const candB = pickTrackCandidate("TRACK_B", rows, REGIME_BASE_OVERRIDES);
      const trackCandidates: {
        track: TrackId;
        levers: string[];
        overrides: StrategyExperimentConfig;
        dev1x: SplitEvaluation;
        dev1_5x: SplitEvaluation;
      }[] = [];

      for (const item of [
        candA ? { track: "TRACK_A" as const, ...candA } : null,
        candB ? { track: "TRACK_B" as const, ...candB } : null,
      ]) {
        if (!item) continue;
        const dev1x = evaluateSplitPartition({
          instrument,
          mode,
          allCandles1m: candles,
          boundary: boundaries.DEV,
          costMultiplier: 1.0,
          initialEquityUsd: riskEnv.accountEquityUsd,
          riskPctOverride: riskPct,
          strategyOverrides: item.overrides,
        });
        const dev1_5x = evaluateSplitPartition({
          instrument,
          mode,
          allCandles1m: candles,
          boundary: boundaries.DEV,
          costMultiplier: 1.5,
          initialEquityUsd: riskEnv.accountEquityUsd,
          riskPctOverride: riskPct,
          strategyOverrides: item.overrides,
        });
        trackCandidates.push({
          track: item.track,
          levers: item.levers,
          overrides: item.overrides,
          dev1x,
          dev1_5x,
        });
      }

      // If no Track B Phase 4 lever improved over Regime Base, check whether Regime Base itself cleared V0 + minTrades as fallback
      if (
        !candB &&
        anchorB1_5x &&
        anchorA1_5x &&
        anchorB1_5x.trades >= minDevTrades &&
        anchorB1_5x.expectancyR > anchorA1_5x.expectancyR &&
        anchorB1_5x.profitFactor > anchorA1_5x.profitFactor
      ) {
        trackCandidates.push({
          track: "TRACK_B",
          levers: ["P4B_0_REGIME_BASE"],
          overrides: { ...REGIME_BASE_OVERRIDES },
          dev1x: anchorB1x!,
          dev1_5x: anchorB1_5x,
        });
      }

      let combined: CombinedCandidateResult | null = null;
      if (trackCandidates.length > 0 && anchorA1x && anchorA1_5x) {
        trackCandidates.sort((a, b) => {
          if (b.dev1_5x.expectancyR !== a.dev1_5x.expectancyR) {
            return b.dev1_5x.expectancyR - a.dev1_5x.expectancyR;
          }
          return b.dev1_5x.profitFactor - a.dev1_5x.profitFactor;
        });
        const best = trackCandidates[0];
        const deltaVsV0Dev1x = Number(
          (best.dev1x.expectancyR - anchorA1x.expectancyR).toFixed(3)
        );
        const deltaVsV0Dev1_5x = Number(
          (best.dev1_5x.expectancyR - anchorA1_5x.expectancyR).toFixed(3)
        );
        const passesDev1_5xGate =
          best.dev1_5x.trades >= minDevTrades &&
          best.dev1_5x.expectancyR > anchorA1_5x.expectancyR &&
          best.dev1_5x.profitFactor > anchorA1_5x.profitFactor;

        let baselineVal1x: SplitEvaluation | null = null;
        let baselineVal1_5x: SplitEvaluation | null = null;
        let candidateVal1x: SplitEvaluation | null = null;
        let candidateVal1_5x: SplitEvaluation | null = null;

        if (passesDev1_5xGate) {
          baselineVal1x = evaluateSplitPartition({
            instrument,
            mode,
            allCandles1m: candles,
            boundary: boundaries.VAL,
            costMultiplier: 1.0,
            initialEquityUsd: riskEnv.accountEquityUsd,
            riskPctOverride: riskPct,
          });
          baselineVal1_5x = evaluateSplitPartition({
            instrument,
            mode,
            allCandles1m: candles,
            boundary: boundaries.VAL,
            costMultiplier: 1.5,
            initialEquityUsd: riskEnv.accountEquityUsd,
            riskPctOverride: riskPct,
          });
          candidateVal1x = evaluateSplitPartition({
            instrument,
            mode,
            allCandles1m: candles,
            boundary: boundaries.VAL,
            costMultiplier: 1.0,
            initialEquityUsd: riskEnv.accountEquityUsd,
            riskPctOverride: riskPct,
            strategyOverrides: best.overrides,
          });
          candidateVal1_5x = evaluateSplitPartition({
            instrument,
            mode,
            allCandles1m: candles,
            boundary: boundaries.VAL,
            costMultiplier: 1.5,
            initialEquityUsd: riskEnv.accountEquityUsd,
            riskPctOverride: riskPct,
            strategyOverrides: best.overrides,
          });
        }

        const devPlusValTrades1x =
          best.dev1x.trades + (candidateVal1x ? candidateVal1x.trades : 0);
        const devPlusValTrades1_5x =
          best.dev1_5x.trades + (candidateVal1_5x ? candidateVal1_5x.trades : 0);

        combined = {
          winningTrack: best.track,
          appliedLevers: best.levers,
          overrides: best.overrides,
          dev1x: best.dev1x,
          dev1_5x: best.dev1_5x,
          deltaVsV0Dev1x,
          deltaVsV0Dev1_5x,
          passesDev1_5xGate,
          valEvaluated: passesDev1_5xGate,
          baselineVal1x,
          baselineVal1_5x,
          candidateVal1x,
          candidateVal1_5x,
          devPlusValTrades1x,
          devPlusValTrades1_5x,
          samplePowerMin,
          samplePowerMet1_5x: devPlusValTrades1_5x >= samplePowerMin,
        };

        if (passesDev1_5xGate && candidateVal1x && candidateVal1_5x && baselineVal1x && baselineVal1_5x) {
          console.log(
            `  => WINNER (${best.track}) [${best.levers.join(" + ")}] | DEV 1.5x: ${best.dev1_5x.trades}t ${fmtSigned(best.dev1_5x.expectancyR)} PF=${best.dev1_5x.profitFactor.toFixed(2)} | VAL 1.0x: ${candidateVal1x.trades}t ${fmtSigned(candidateVal1x.expectancyR)} (PF ${candidateVal1x.profitFactor.toFixed(2)}) vs Base ${fmtSigned(baselineVal1x.expectancyR)} | VAL 1.5x: ${candidateVal1_5x.trades}t ${fmtSigned(candidateVal1_5x.expectancyR)} (PF ${candidateVal1_5x.profitFactor.toFixed(2)}) vs Base ${fmtSigned(baselineVal1_5x.expectancyR)} | Power ${devPlusValTrades1_5x}/${samplePowerMin}`
          );
        } else {
          console.log(
            `  => CANDIDATE (${best.track}) [${best.levers.join(" + ")}] failed DEV 1.5x gate (${best.dev1_5x.trades}t, Exp ${fmtSigned(best.dev1_5x.expectancyR)}, PF ${best.dev1_5x.profitFactor.toFixed(2)}) — VAL NOT RUN.`
          );
        }
      } else {
        console.log(`  => NO PHASE 4 LEVER PASSED DEV 1.5x GATE — VAL UNTOUCHED, HOLDOUT SEALED.`);
      }

      profileReports.push({
        instrument,
        mode,
        minDevTrades,
        samplePowerMin,
        rows,
        combined,
      });
    }
  }

  // Cache merging support when splitting profiles across invocations
  type CachedBundle = {
    datasets: Record<
      string,
      { instrument: Instrument; source: string; sha256Short: string; barCount: number }
    >;
    profiles: Record<string, SerializedProfileReport>;
  };

  let bundle: CachedBundle = { datasets: {}, profiles: {} };
  if (mergeCache && fs.existsSync(cachePath)) {
    try {
      bundle = JSON.parse(fs.readFileSync(cachePath, "utf-8")) as CachedBundle;
    } catch {
      bundle = { datasets: {}, profiles: {} };
    }
  }
  for (const [inst, d] of datasets.entries()) {
    bundle.datasets[inst] = {
      instrument: inst,
      source: d.source,
      sha256Short: d.shaShort,
      barCount: d.candles.length,
    };
  }
  for (const pr of profileReports) {
    bundle.profiles[`${pr.instrument}:${pr.mode}`] = pr;
  }
  if (mergeCache) {
    fs.writeFileSync(cachePath, JSON.stringify(bundle), "utf-8");
  }

  const orderedProfileKeys = ["XAUUSD:SCALP", "XAUUSD:SWING", "BTCUSD:SCALP", "BTCUSD:SWING"];
  const mergedReports: SerializedProfileReport[] = mergeCache
    ? orderedProfileKeys
        .map((k) => bundle.profiles[k])
        .filter((x): x is SerializedProfileReport => Boolean(x))
    : profileReports;
  const mergedDatasets = mergeCache
    ? Object.values(bundle.datasets)
    : Array.from(datasets.entries()).map(([inst, d]) => ({
        instrument: inst,
        source: d.source,
        sha256Short: d.shaShort,
        barCount: d.candles.length,
      }));

  const now = new Date();
  const dateStamp = now.toISOString().slice(0, 10);
  const outPath = path.join(reportsDir, `phase4-ablations-${dateStamp}.md`);

  const lines: string[] = [];
  lines.push("# Finage Desk Phase 4 — Entry & Confirmation Mechanics Ablation Report (DEV-Only)");
  lines.push("");
  lines.push(`- **Generated At:** ${now.toISOString()}`);
  lines.push(
    `- **Source Mode:** ${isDemo ? "DEMO_SYNTHETIC" : "LOCAL_FINAGE_ARCHIVE"} (News Gating: **DISABLED**, zero default drift verified)`
  );
  lines.push(`- **Holdout Policy:** **SEALED (never evaluated in Phase 4)**`);
  lines.push(
    `- **DEV Promotion Gate:** Lever must lift \`DEV 1.5x\` Expectancy R & PF above its Track Anchor while keeping \`>= 30\` (Scalp) / \`>= 15\` (Swing) \`1.5x\` DEV trades. Single-shot \`VAL\` runs strictly once per winning profile.`
  );
  lines.push(`- **Total Runtime:** ${Date.now() - startedAt} ms`);
  lines.push("");

  for (const pr of mergedReports) {
    lines.push(`## ${pr.instrument} — ${pr.mode} (Min DEV Trades: ${pr.minDevTrades}, Target DEV+VAL Power: ${pr.samplePowerMin})`);
    lines.push("");
    lines.push(
      "| Track | Lever ID | Cost | Trades | Fill Rate % | WR % | Exp R | dExp R | Total R | PF | Max DD % | Verdict |"
    );
    lines.push(
      "| :--- | :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |"
    );
    for (const r of pr.rows) {
      const trk = r.spec.track === "TRACK_A" ? "A (V0)" : "B (Regime)";
      lines.push(
        `| ${trk} | \`${r.spec.id}\` | 1.0x | ${r.dev1x.trades} | ${fmtFillRate(r.dev1x, r.spec.usesLimit)} | ${r.dev1x.winRatePct.toFixed(1)}% | ${fmtSigned(r.dev1x.expectancyR)} | ${fmtSigned(r.deltaExp1x)} | ${fmtSigned(r.dev1x.totalNetR, 2)} | ${r.dev1x.profitFactor.toFixed(2)} | ${r.dev1x.maxDrawdownPct.toFixed(2)}% | ${r.spec.family === "ANCHOR" ? r.verdictNote : "-"} |`
      );
      lines.push(
        `| ${trk} | \`${r.spec.id}\` | 1.5x | ${r.dev1_5x.trades} | ${fmtFillRate(r.dev1_5x, r.spec.usesLimit)} | ${r.dev1_5x.winRatePct.toFixed(1)}% | ${fmtSigned(r.dev1_5x.expectancyR)} | ${fmtSigned(r.deltaExp1_5x)} | ${fmtSigned(r.dev1_5x.totalNetR, 2)} | ${r.dev1_5x.profitFactor.toFixed(2)} | ${r.dev1_5x.maxDrawdownPct.toFixed(2)}% | ${r.passedGate ? "**PASS**" : r.verdictNote} |`
      );
    }
    lines.push("");

    if (pr.combined) {
      const c = pr.combined;
      lines.push(
        `### Top Combined DEV Candidate (${c.winningTrack}: ${c.appliedLevers.join(" + ")})`
      );
      lines.push("");
      lines.push(`- **Overrides JSON:** \`${JSON.stringify(c.overrides)}\``);
      lines.push(
        `- **DEV 1.0x:** ${c.dev1x.trades}t, Fill ${fmtFillRate(c.dev1x, c.dev1x.limitOrdersPlaced > 0)}, WR ${c.dev1x.winRatePct.toFixed(1)}%, Exp ${fmtSigned(c.dev1x.expectancyR)} (d vs V0 ${fmtSigned(c.deltaVsV0Dev1x)}), Total ${fmtSigned(c.dev1x.totalNetR, 2)}, PF ${c.dev1x.profitFactor.toFixed(2)}, DD ${c.dev1x.maxDrawdownPct.toFixed(2)}%`
      );
      lines.push(
        `- **DEV 1.5x:** ${c.dev1_5x.trades}t, Fill ${fmtFillRate(c.dev1_5x, c.dev1_5x.limitOrdersPlaced > 0)}, WR ${c.dev1_5x.winRatePct.toFixed(1)}%, Exp ${fmtSigned(c.dev1_5x.expectancyR)} (d vs V0 ${fmtSigned(c.deltaVsV0Dev1_5x)}), Total ${fmtSigned(c.dev1_5x.totalNetR, 2)}, PF ${c.dev1_5x.profitFactor.toFixed(2)}, DD ${c.dev1_5x.maxDrawdownPct.toFixed(2)}%`
      );
      lines.push(
        `- **DEV+VAL Sample Power (1.5x):** ${c.devPlusValTrades1_5x} / ${c.samplePowerMin} (${c.samplePowerMet1_5x ? "MET" : "BELOW TARGET"})`
      );

      if (
        c.valEvaluated &&
        c.baselineVal1x &&
        c.candidateVal1x &&
        c.baselineVal1_5x &&
        c.candidateVal1_5x
      ) {
        const bv1 = c.baselineVal1x;
        const cv1 = c.candidateVal1x;
        const bv15 = c.baselineVal1_5x;
        const cv15 = c.candidateVal1_5x;
        lines.push("");
        lines.push(
          "| Split & Cost | Variant | Trades | Fill Rate % | WR (Wilson 95%) | Exp R | Total R | PF | Max DD |"
        );
        lines.push(
          "| :--- | :--- | ---: | ---: | :--- | ---: | ---: | ---: | ---: |"
        );
        lines.push(
          `| VAL 1.0x | Phase 2 Baseline | ${bv1.trades} | - | ${bv1.winRatePct.toFixed(1)}% [${bv1.wilson95LowPct.toFixed(1)}–${bv1.wilson95HighPct.toFixed(1)}%] | ${fmtSigned(bv1.expectancyR)} | ${fmtSigned(bv1.totalNetR, 2)} | ${bv1.profitFactor.toFixed(2)} | ${bv1.maxDrawdownPct.toFixed(2)}% |`
        );
        lines.push(
          `| VAL 1.0x | Phase 4 Candidate | ${cv1.trades} | ${fmtFillRate(cv1, cv1.limitOrdersPlaced > 0)} | ${cv1.winRatePct.toFixed(1)}% [${cv1.wilson95LowPct.toFixed(1)}–${cv1.wilson95HighPct.toFixed(1)}%] | ${fmtSigned(cv1.expectancyR)} | ${fmtSigned(cv1.totalNetR, 2)} | ${cv1.profitFactor.toFixed(2)} | ${cv1.maxDrawdownPct.toFixed(2)}% |`
        );
        lines.push(
          `| VAL 1.5x | Phase 2 Baseline | ${bv15.trades} | - | ${bv15.winRatePct.toFixed(1)}% [${bv15.wilson95LowPct.toFixed(1)}–${bv15.wilson95HighPct.toFixed(1)}%] | ${fmtSigned(bv15.expectancyR)} | ${fmtSigned(bv15.totalNetR, 2)} | ${bv15.profitFactor.toFixed(2)} | ${bv15.maxDrawdownPct.toFixed(2)}% |`
        );
        lines.push(
          `| VAL 1.5x | Phase 4 Candidate | ${cv15.trades} | ${fmtFillRate(cv15, cv15.limitOrdersPlaced > 0)} | ${cv15.winRatePct.toFixed(1)}% [${cv15.wilson95LowPct.toFixed(1)}–${cv15.wilson95HighPct.toFixed(1)}%] | ${fmtSigned(cv15.expectancyR)} | ${fmtSigned(cv15.totalNetR, 2)} | ${cv15.profitFactor.toFixed(2)} | ${cv15.maxDrawdownPct.toFixed(2)}% |`
        );
      } else {
        lines.push(`- **VAL:** Not run (candidate did not clear DEV 1.5x gate).`);
      }
      lines.push("");
    } else {
      lines.push(
        `_No Phase 4 lever cleared the DEV 1.5x gate for ${pr.instrument} ${pr.mode}; VAL untouched and HOLDOUT sealed._`
      );
      lines.push("");
    }
  }

  const jsonPayload = {
    schemaVersion: "1.0.0",
    generatedAtIso: now.toISOString(),
    isDemo,
    holdoutSealed: true,
    datasets: mergedDatasets,
    profiles: mergedReports.map((pr) => ({
      instrument: pr.instrument,
      mode: pr.mode,
      minDevTrades: pr.minDevTrades,
      samplePowerMin: pr.samplePowerMin,
      ablations: pr.rows.map((r) => ({
        id: r.spec.id,
        track: r.spec.track,
        family: r.spec.family,
        usesLimit: r.spec.usesLimit,
        overrides: r.spec.fullOverrides,
        dev1x: compactSplit(r.dev1x),
        dev1_5x: compactSplit(r.dev1_5x),
        deltaExp1x: r.deltaExp1x,
        deltaExp1_5x: r.deltaExp1_5x,
        deltaPf1_5x: r.deltaPf1_5x,
        passedGate: r.passedGate,
        verdictNote: r.verdictNote,
      })),
      combined: pr.combined
        ? {
            winningTrack: pr.combined.winningTrack,
            appliedLevers: pr.combined.appliedLevers,
            overrides: pr.combined.overrides,
            dev1x: compactSplit(pr.combined.dev1x),
            dev1_5x: compactSplit(pr.combined.dev1_5x),
            deltaVsV0Dev1x: pr.combined.deltaVsV0Dev1x,
            deltaVsV0Dev1_5x: pr.combined.deltaVsV0Dev1_5x,
            passesDev1_5xGate: pr.combined.passesDev1_5xGate,
            valEvaluated: pr.combined.valEvaluated,
            baselineVal1x: compactSplit(pr.combined.baselineVal1x),
            candidateVal1x: compactSplit(pr.combined.candidateVal1x),
            baselineVal1_5x: compactSplit(pr.combined.baselineVal1_5x),
            candidateVal1_5x: compactSplit(pr.combined.candidateVal1_5x),
            devPlusValTrades1x: pr.combined.devPlusValTrades1x,
            devPlusValTrades1_5x: pr.combined.devPlusValTrades1_5x,
            samplePowerMin: pr.combined.samplePowerMin,
            samplePowerMet1_5x: pr.combined.samplePowerMet1_5x,
          }
        : null,
    })),
  };

  lines.push("## Structured JSON Appendix");
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify(jsonPayload, null, 2));
  lines.push("```");
  lines.push("");

  const md = lines.join("\n");
  fs.writeFileSync(outPath, md, "utf-8");
  console.log(
    `\n[phase4] Saved report -> ${outPath} (${(Buffer.byteLength(md, "utf-8") / 1024).toFixed(1)} KB, ${Date.now() - startedAt} ms)`
  );
}

main();
