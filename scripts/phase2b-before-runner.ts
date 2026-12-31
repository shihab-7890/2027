/**
 * Runs inside isolated /tmp/phase02b-before/ staging dir where src/core/*
 * contains the EXACT pre-Phase-02 snapshot files from .phase02-snapshot/.
 * Never modifies any file inside the main workspace.
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { MtdDrawdownLadder, isDossierAdmittedByPolicy } from "../src/core/portfolio-risk";
import { OPT_IN_PHASE3_PROFILES } from "../src/core/production-profiles";
import { analyzeMergedCandlesStartToEnd } from "../src/core/range-analyzer";
import { resolveCostModelForPreset, type Candle, type TradeDossier } from "../src/core/types";

const DB_PATH = path.resolve(process.env.PHASE2B_DB_PATH || "data/phase02b-candles.sqlite");
const OUT_PATH = path.resolve(process.env.PHASE2B_OUT_PATH || "/tmp/phase02b-before-out.json");
const WARMUP_DAYS = 24;

const MONTHS_2026_P1 = [
  { id: "2026-01", startIso: "2026-01-01", endIso: "2026-01-31" },
  { id: "2026-02", startIso: "2026-02-01", endIso: "2026-02-28" },
  { id: "2026-03", startIso: "2026-03-01", endIso: "2026-03-31" },
  { id: "2026-04", startIso: "2026-04-01", endIso: "2026-04-30" },
  { id: "2026-05", startIso: "2026-05-01", endIso: "2026-05-31" },
  { id: "2026-06", startIso: "2026-06-01", endIso: "2026-06-30" },
  { id: "2026-07", startIso: "2026-07-01", endIso: "2026-07-31" },
  { id: "2026-08", startIso: "2026-08-01", endIso: "2026-08-31" },
  { id: "2026-09", startIso: "2026-09-01", endIso: "2026-09-30" },
  { id: "2026-10", startIso: "2026-10-01", endIso: "2026-10-31" },
  { id: "2026-11", startIso: "2026-11-01", endIso: "2026-11-30" },
  { id: "2026-12", startIso: "2026-12-01", endIso: "2026-12-26" },
];

interface OutSignal {
  key: string;
  monthId: string;
  dossierId: string;
  direction: "LONG" | "SHORT";
  signalTime: number;
  setupGrade?: string;
  convictionScore?: number;
  deskRecommendation?: string;
  riskTier?: string;
  playbookId?: string;
  session: string;
  admittedByPolicy: boolean;
  simStatus: string;
  overlapSkipped: boolean;
  fillTime: number | null;
  exitTime: number | null;
  fillPrice: number | null;
  exitPrice: number | null;
  stopLoss: number;
  takeProfit: number;
  netR: number | null;
  rawWeight: number;
  weightedMult: number;
  crossedOutage: boolean;
  exitReason?: string;
  outcome: string;
}

function main(): void {
  const t0 = Date.now();
  const db = new Database(DB_PATH, { readonly: true });
  const stmt = db.prepare(
    `SELECT time, open, high, low, close, volume
     FROM candles_cache
     WHERE instrument = ? AND time >= ? AND time <= ?
     ORDER BY time ASC`
  );

  const costModel = resolveCostModelForPreset("XAUUSD", "RAW_ECN");
  const overrides = { ...OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.overrides, costPreset: "RAW_ECN" as const };
  const policy = "AUTO_A_PLUS_PLUS_HIGH_ATR" as const;

  const allSignals: OutSignal[] = [];

  for (const m of MONTHS_2026_P1) {
    const startMs = Date.parse(`${m.startIso}T00:00:00Z`);
    const endMs = Date.parse(`${m.endIso}T23:59:59.999Z`);
    const warmupStartMs = startMs - WARMUP_DAYS * 86_400_000;
    const candles = stmt.all("XAUUSD", warmupStartMs, endMs) as Candle[];

    // NOTE: pre-Phase-02 analyzeMergedCandlesStartToEnd did NOT accept autoApprovePolicy
    // (it simulated PENDING trades inside the execution loop, contaminating cooldowns/overlap!)
    const res = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: candles,
      analysisStartMs: startMs,
      analysisEndMs: endMs,
      costModel,
      strategyOverrides: overrides,
    } as Parameters<typeof analyzeMergedCandlesStartToEnd>[0]);

    const physById = new Map(res.signalPhysics.map((p) => [p.dossierId, p]));
    for (const d of res.signals as TradeDossier[]) {
      const p = physById.get(d.id);
      const admitted = isDossierAdmittedByPolicy(d, policy);
      const isHighVol = d.riskTier === "HIGH_VOL_A_PLUS" || (d.atrRatio ?? 1) > 1.65;
      const netR = p?.netR ?? null;
      const outcome =
        netR === null
          ? p?.simStatus ?? "NONE"
          : netR > 0.03
          ? "WIN"
          : netR < -0.03
          ? "LOSS"
          : "BREAKEVEN";

      allSignals.push({
        key: `${m.id}|${d.direction}|${d.triggerCandleTime}`,
        monthId: m.id,
        dossierId: d.id,
        direction: d.direction,
        signalTime: d.triggerCandleTime,
        setupGrade: d.setupGrade,
        convictionScore: d.convictionScore,
        deskRecommendation: d.deskRecommendation,
        riskTier: d.riskTier,
        playbookId: d.playbookId,
        session: d.session,
        admittedByPolicy: admitted,
        simStatus: p?.simStatus ?? "MISSING_PHYSICS",
        overlapSkipped: Boolean(p?.overlapSkipped),
        fillTime: p?.fillTime ?? null,
        exitTime: p?.exitTime ?? null,
        fillPrice: p?.fillPrice ?? null,
        exitPrice: p?.exitPrice ?? null,
        stopLoss: d.stopLoss,
        takeProfit: d.takeProfit,
        netR,
        rawWeight: isHighVol ? 0.75 : 1.0,
        weightedMult: isHighVol ? 0.75 : 1.0,
        crossedOutage: Boolean(p?.crossedOutage),
        exitReason: p?.exitReason,
        outcome,
      });
    }
  }

  db.close();

  // Apply MTD Soft Ladder post-hoc on admitted executed trades (matching Phase 3 ablate-phase3.ts!)
  const execAdmitted = allSignals
    .filter(
      (s) =>
        s.admittedByPolicy &&
        !s.overlapSkipped &&
        (s.simStatus === "WIN" || s.simStatus === "LOSS" || s.simStatus === "BREAKEVEN") &&
        s.netR !== null &&
        s.fillTime !== null &&
        s.exitTime !== null
    )
    .sort((a, b) => a.fillTime! - b.fillTime! || a.signalTime - b.signalTime);

  const ladder = new MtdDrawdownLadder();
  const pendingCloses: { exitTime: number; weightedR: number }[] = [];
  for (const s of execAdmitted) {
    pendingCloses.sort((a, b) => a.exitTime - b.exitTime);
    while (pendingCloses.length > 0 && pendingCloses[0].exitTime <= s.fillTime!) {
      const c = pendingCloses.shift()!;
      ladder.recordClosedTrade(c.exitTime, c.weightedR);
    }
    const { mult } = ladder.getRiskMultiplier(s.fillTime!);
    const effWeight = Number((s.rawWeight * mult).toFixed(4));
    pendingCloses.push({ exitTime: s.exitTime!, weightedR: s.netR! * effWeight });
    s.weightedMult = effWeight;
  }

  // Also test pre-Phase-02 WIDE_STOP_LIM_50 cost leak if present? We record core V4_5_COMPOUNDER here.
  const exO = execAdmitted.filter((s) => !s.crossedOutage);
  const netWeightedExO = exO.reduce((acc, s) => acc + (s.netR ?? 0) * s.weightedMult, 0);
  const netUnweightedExO = exO.reduce((acc, s) => acc + (s.netR ?? 0), 0);
  console.log(
    `[BEFORE SNAPSHOT] allSignals=${allSignals.length} | admittedExecRaw=${execAdmitted.length} | admittedExecExO=${exO.length} | weightedExO=${netWeightedExO.toFixed(2)}R | unweightedExO=${netUnweightedExO.toFixed(2)}R | elapsed=${((Date.now() - t0) / 1000).toFixed(1)}s`
  );

  fs.writeFileSync(OUT_PATH, JSON.stringify({ elapsedMs: Date.now() - t0, signals: allSignals }, null, 2), "utf8");
}

main();
