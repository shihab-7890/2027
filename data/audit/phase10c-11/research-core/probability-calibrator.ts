import { computeWilson95 } from "./sim-helpers";
import type { Direction } from "./types";

export interface HistoricalOutcomeObservation {
  id: string;
  signalTimeMs: number;
  exitTimeMs: number;
  playbookId: string;
  direction: Direction;
  convictionBand: "A_PLUS" | "A" | "OTHER";
  liquidityTier: "HIGH" | "STANDARD" | "LOW";
  locationTier: "PREMIUM_EDGE" | "DISCOUNT_EDGE" | "MID_RANGE" | "EXTENDED";
  wallClearanceTier: "CLEAR" | "MODERATE" | "TIGHT";
  costToRiskBand: "LOW" | "MED" | "HIGH";
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  netR: number; // Net of transaction costs ONCE (do NOT subtract costs again!)
}

export interface CalibratorConfig {
  minGlobalHistory?: number;
  minBucketHistory?: number;
  shrinkagePseudocount?: number;
  dampingWeight?: number;
  probClampMin?: number;
  probClampMax?: number;
  useDirectionalCalibration?: boolean;
}

export interface ProbabilityEstimate {
  reliability: "RELIABLE" | "INSUFFICIENT_HISTORY";
  sampleSize: number;
  effectiveSampleSize: number;
  baseRate: number | null;
  calibratedProbability: number | null;
  wilsonLow: number | null;
  wilsonHigh: number | null;
  historicalAvgWinR: number | null;
  historicalAvgLossR: number | null;
  historicalNetExpectancyR: number | null;
  expectedNetValueR: number | null; // p * avgWinR - (1 - p) * |avgLossR| (costs already embedded!)
  admitDecision: boolean;
  reason: string;
}

export interface CalibrationReliabilityBand {
  band: string;
  n: number;
  wins: number;
  avgPredictedProb: number | null;
  observedWinRate: number | null;
  absError: number | null;
  netExpectancyR: number | null;
}

export interface CalibrationSummaryMetrics {
  evaluatedCount: number;
  reliableCount: number;
  insufficientCount: number;
  coveragePct: number;
  brierScore: number | null;
  baseRateBrierScore: number | null;
  brierImprovement: number | null;
  ece: number | null;
  bands: CalibrationReliabilityBand[];
}

interface BucketCounter {
  n: number;
  wins: number;
  sumNetR: number;
  sumWinR: number;
  sumLossR: number;
  losses: number;
}

function addToCounter(map: Map<string, BucketCounter>, key: string, obs: HistoricalOutcomeObservation): void {
  let c = map.get(key);
  if (!c) {
    c = { n: 0, wins: 0, sumNetR: 0, sumWinR: 0, sumLossR: 0, losses: 0 };
    map.set(key, c);
  }
  c.n += 1;
  c.sumNetR += obs.netR;
  if (obs.outcome === "WIN") {
    c.wins += 1;
    c.sumWinR += obs.netR;
  } else if (obs.outcome === "LOSS") {
    c.losses += 1;
    c.sumLossR += Math.abs(obs.netR);
  }
}

function shrinkProb(wins: number, n: number, prior: number, k: number): number {
  return (wins + k * prior) / Math.max(n + k, 1);
}

function logit(p: number): number {
  const c = Math.max(0.01, Math.min(0.99, p));
  return Math.log(c / (1 - c));
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

/**
 * Pure chronological expanding-window Empirical-Bayes probability calibrator.
 *
 * Guarantees:
 * 1. Zero lookahead: `recordClosedOutcome` is ONLY applied when `obs.exitTimeMs <= decisionTimeMs`.
 * 2. No unresolved trade leakage: pending/open trades never contribute.
 * 3. No double cost subtraction: expectedNetValueR uses realized net avgWinR & avgLossR directly.
 * 4. Honest uncertainty: returns `INSUFFICIENT_HISTORY` when sample size is too small.
 * 5. Regularized shrinkage toward global base rate prevents narrow-bucket overfitting.
 */
export class ExpandingProbabilityCalibrator {
  private readonly minGlobalHistory: number;
  private readonly minBucketHistory: number;
  private readonly k: number;
  private readonly damping: number;
  private readonly clampMin: number;
  private readonly clampMax: number;
  private readonly useDirectional: boolean;

  private readonly pending: HistoricalOutcomeObservation[] = [];
  private readonly recordedIds = new Set<string>();
  private global: BucketCounter = { n: 0, wins: 0, sumNetR: 0, sumWinR: 0, sumLossR: 0, losses: 0 };
  private readonly byPlaybook = new Map<string, BucketCounter>();
  private readonly byPlaybookDir = new Map<string, BucketCounter>();
  private readonly byConviction = new Map<string, BucketCounter>();
  private readonly byLiquidity = new Map<string, BucketCounter>();
  private readonly byLocation = new Map<string, BucketCounter>();
  private readonly byWall = new Map<string, BucketCounter>();
  private readonly byCost = new Map<string, BucketCounter>();

  constructor(cfg: CalibratorConfig = {}) {
    this.minGlobalHistory = cfg.minGlobalHistory ?? 30;
    this.minBucketHistory = cfg.minBucketHistory ?? 15;
    this.k = cfg.shrinkagePseudocount ?? 20;
    this.damping = cfg.dampingWeight ?? 0.5;
    this.clampMin = cfg.probClampMin ?? 0.15;
    this.clampMax = cfg.probClampMax ?? 0.85;
    this.useDirectional = cfg.useDirectionalCalibration ?? false;
  }

  /**
   * Queues a trade outcome so it will only be folded into calibration statistics
   * strictly AFTER `obs.exitTimeMs <= decisionTimeMs` during future calls to `evaluate()`.
   */
  public enqueueOutcome(obs: HistoricalOutcomeObservation): void {
    if (this.recordedIds.has(obs.id)) return;
    this.pending.push(obs);
  }

  /**
   * Flushes all trades whose outcomes were definitively closed at or before `decisionTimeMs`.
   */
  public flushClosedAsOf(decisionTimeMs: number): number {
    let flushed = 0;
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const obs = this.pending[i];
      if (obs.exitTimeMs <= decisionTimeMs) {
        this.pending.splice(i, 1);
        if (this.recordedIds.has(obs.id)) continue;
        this.recordedIds.add(obs.id);
        this.global.n += 1;
        this.global.sumNetR += obs.netR;
        if (obs.outcome === "WIN") {
          this.global.wins += 1;
          this.global.sumWinR += obs.netR;
        } else if (obs.outcome === "LOSS") {
          this.global.losses += 1;
          this.global.sumLossR += Math.abs(obs.netR);
        }
        addToCounter(this.byPlaybook, obs.playbookId, obs);
        addToCounter(this.byPlaybookDir, `${obs.playbookId}:${obs.direction}`, obs);
        addToCounter(this.byConviction, obs.convictionBand, obs);
        addToCounter(this.byLiquidity, obs.liquidityTier, obs);
        addToCounter(this.byLocation, obs.locationTier, obs);
        addToCounter(this.byWall, obs.wallClearanceTier, obs);
        addToCounter(this.byCost, obs.costToRiskBand, obs);
        flushed += 1;
      }
    }
    return flushed;
  }

  public getPendingCount(): number {
    return this.pending.length;
  }

  public getGlobalSampleSize(): number {
    return this.global.n;
  }

  public evaluate(
    features: Omit<HistoricalOutcomeObservation, "id" | "exitTimeMs" | "outcome" | "netR">,
    enforceAdmissionRule = false
  ): ProbabilityEstimate {
    this.flushClosedAsOf(features.signalTimeMs);

    if (this.global.n < this.minGlobalHistory) {
      return {
        reliability: "INSUFFICIENT_HISTORY",
        sampleSize: this.global.n,
        effectiveSampleSize: this.global.n,
        baseRate: this.global.n > 0 ? Number((this.global.wins / this.global.n).toFixed(4)) : null,
        calibratedProbability: null,
        wilsonLow: null,
        wilsonHigh: null,
        historicalAvgWinR: null,
        historicalAvgLossR: null,
        historicalNetExpectancyR: null,
        expectedNetValueR: null,
        admitDecision: true, // Cold-start passes through transparently
        reason: `INSUFFICIENT_HISTORY (${this.global.n}/${this.minGlobalHistory} closed trades)`,
      };
    }

    const baseRate = this.global.wins / this.global.n;
    const baseLogit = logit(baseRate);
    const pbCounter = this.byPlaybook.get(features.playbookId);
    const pbPrior = pbCounter ? shrinkProb(pbCounter.wins, pbCounter.n, baseRate, this.k) : baseRate;

    // Compact marginal log-odds adjustments with hierarchical Empirical-Bayes shrinkage
    const deltas: number[] = [];
    let effectiveN = pbCounter?.n ?? this.global.n;

    if (this.useDirectional) {
      const pdCounter = this.byPlaybookDir.get(`${features.playbookId}:${features.direction}`);
      if (pdCounter && pdCounter.n >= 5) {
        const pDir = shrinkProb(pdCounter.wins, pdCounter.n, pbPrior, this.k);
        deltas.push(logit(pDir) - baseLogit);
        effectiveN = Math.min(effectiveN, pdCounter.n);
      } else {
        deltas.push(logit(pbPrior) - baseLogit);
      }
    } else {
      deltas.push(logit(pbPrior) - baseLogit);
    }

    const marginals: [Map<string, BucketCounter>, string][] = [
      [this.byConviction, features.convictionBand],
      [this.byLiquidity, features.liquidityTier],
      [this.byLocation, features.locationTier],
      [this.byWall, features.wallClearanceTier],
      [this.byCost, features.costToRiskBand],
    ];
    for (const [map, key] of marginals) {
      const c = map.get(key);
      if (c && c.n >= 5) {
        const pMarg = shrinkProb(c.wins, c.n, baseRate, this.k);
        deltas.push(logit(pMarg) - baseLogit);
      }
    }

    const avgDelta = deltas.length > 0 ? deltas.reduce((s, d) => s + d, 0) / deltas.length : 0;
    const rawCalib = sigmoid(baseLogit + this.damping * avgDelta);
    const calProb = Math.max(this.clampMin, Math.min(this.clampMax, rawCalib));

    // Historical net payoff estimates (prefer playbook-dir / playbook if sufficiently sampled, else global)
    const payoffSource =
      this.useDirectional &&
      (this.byPlaybookDir.get(`${features.playbookId}:${features.direction}`)?.n ?? 0) >= this.minBucketHistory
        ? this.byPlaybookDir.get(`${features.playbookId}:${features.direction}`)!
        : (pbCounter?.n ?? 0) >= this.minBucketHistory
          ? pbCounter!
          : this.global;

    const avgWinR =
      payoffSource.wins > 0
        ? payoffSource.sumWinR / payoffSource.wins
        : this.global.wins > 0
          ? this.global.sumWinR / this.global.wins
          : 1.3;
    const avgLossAbsR =
      payoffSource.losses > 0
        ? payoffSource.sumLossR / payoffSource.losses
        : this.global.losses > 0
          ? this.global.sumLossR / this.global.losses
          : 1.0;

    // Single-counted cost expectation (net win/loss R already includes fees/slippage/spread)
    const expectedNetValueR = calProb * avgWinR - (1 - calProb) * avgLossAbsR;
    const histNetExpR = payoffSource.n > 0 ? payoffSource.sumNetR / payoffSource.n : 0;
    const wilson = computeWilson95(Math.round(calProb * effectiveN), Math.max(effectiveN, 1));

    const isReliable = effectiveN >= this.minBucketHistory;
    if (!isReliable) {
      return {
        reliability: "INSUFFICIENT_HISTORY",
        sampleSize: this.global.n,
        effectiveSampleSize: effectiveN,
        baseRate: Number(baseRate.toFixed(4)),
        calibratedProbability: null,
        wilsonLow: null,
        wilsonHigh: null,
        historicalAvgWinR: Number(avgWinR.toFixed(3)),
        historicalAvgLossR: Number((-avgLossAbsR).toFixed(3)),
        historicalNetExpectancyR: Number(histNetExpR.toFixed(3)),
        expectedNetValueR: Number(expectedNetValueR.toFixed(3)),
        admitDecision: true,
        reason: `INSUFFICIENT_HISTORY (bucket n=${effectiveN}/${this.minBucketHistory})`,
      };
    }

    // Pre-registered single admission rule (D2 & D3):
    // Require calibratedProb >= expandingBaseRate AND expectedNetValueR > 0
    const meetsRule = calProb >= baseRate && expectedNetValueR > 0;
    const admit = enforceAdmissionRule ? meetsRule : true;
    const reason = meetsRule
      ? `PASS (p=${(calProb * 100).toFixed(1)}% >= base ${(baseRate * 100).toFixed(1)}%, EV=${expectedNetValueR >= 0 ? "+" : ""}${expectedNetValueR.toFixed(3)}R)`
      : `FILTERED_LOW_QUALITY (p=${(calProb * 100).toFixed(1)}% vs base ${(baseRate * 100).toFixed(1)}%, EV=${expectedNetValueR >= 0 ? "+" : ""}${expectedNetValueR.toFixed(3)}R)`;

    return {
      reliability: "RELIABLE",
      sampleSize: this.global.n,
      effectiveSampleSize: effectiveN,
      baseRate: Number(baseRate.toFixed(4)),
      calibratedProbability: Number(calProb.toFixed(4)),
      wilsonLow: Number((wilson.lowPct / 100).toFixed(4)),
      wilsonHigh: Number((wilson.highPct / 100).toFixed(4)),
      historicalAvgWinR: Number(avgWinR.toFixed(3)),
      historicalAvgLossR: Number((-avgLossAbsR).toFixed(3)),
      historicalNetExpectancyR: Number(histNetExpR.toFixed(3)),
      expectedNetValueR: Number(expectedNetValueR.toFixed(3)),
      admitDecision: admit,
      reason,
    };
  }
}

const BAND_DEFS = [
  { band: "<0.40", min: 0, max: 0.4 },
  { band: "0.40-0.45", min: 0.4, max: 0.45 },
  { band: "0.45-0.50", min: 0.45, max: 0.5 },
  { band: "0.50-0.55", min: 0.5, max: 0.55 },
  { band: "0.55-0.60", min: 0.55, max: 0.6 },
  { band: ">=0.60", min: 0.6, max: 1.01 },
] as const;

export function computeCalibrationMetrics(
  records: readonly {
    calibratedProbability: number | null;
    baseRate: number | null;
    reliability: "RELIABLE" | "INSUFFICIENT_HISTORY";
    outcome: "WIN" | "LOSS" | "BREAKEVEN";
    netR: number;
  }[]
): CalibrationSummaryMetrics {
  const reliable = records.filter(
    (r) =>
      r.reliability === "RELIABLE" &&
      r.calibratedProbability !== null &&
      r.baseRate !== null
  );
  const n = reliable.length;
  const total = records.length;
  if (n === 0) {
    return {
      evaluatedCount: total,
      reliableCount: 0,
      insufficientCount: total,
      coveragePct: 0,
      brierScore: null,
      baseRateBrierScore: null,
      brierImprovement: null,
      ece: null,
      bands: BAND_DEFS.map((b) => ({
        band: b.band,
        n: 0,
        wins: 0,
        avgPredictedProb: null,
        observedWinRate: null,
        absError: null,
        netExpectancyR: null,
      })),
    };
  }

  let brier = 0;
  let baseBrier = 0;
  for (const r of reliable) {
    const y = r.outcome === "WIN" ? 1 : 0;
    const p = r.calibratedProbability!;
    const pb = r.baseRate!;
    brier += (p - y) * (p - y);
    baseBrier += (pb - y) * (pb - y);
  }
  brier /= n;
  baseBrier /= n;

  let ece = 0;
  const bands: CalibrationReliabilityBand[] = BAND_DEFS.map((def) => {
    const sub = reliable.filter(
      (r) => r.calibratedProbability! >= def.min && r.calibratedProbability! < def.max
    );
    if (sub.length === 0) {
      return {
        band: def.band,
        n: 0,
        wins: 0,
        avgPredictedProb: null,
        observedWinRate: null,
        absError: null,
        netExpectancyR: null,
      };
    }
    const wins = sub.filter((r) => r.outcome === "WIN").length;
    const avgP = sub.reduce((s, r) => s + r.calibratedProbability!, 0) / sub.length;
    const obsWr = wins / sub.length;
    const absErr = Math.abs(avgP - obsWr);
    ece += (sub.length / n) * absErr;
    return {
      band: def.band,
      n: sub.length,
      wins,
      avgPredictedProb: Number(avgP.toFixed(4)),
      observedWinRate: Number(obsWr.toFixed(4)),
      absError: Number(absErr.toFixed(4)),
      netExpectancyR: Number((sub.reduce((s, r) => s + r.netR, 0) / sub.length).toFixed(3)),
    };
  });

  return {
    evaluatedCount: total,
    reliableCount: n,
    insufficientCount: total - n,
    coveragePct: total > 0 ? Number(((n / total) * 100).toFixed(1)) : 0,
    brierScore: Number(brier.toFixed(5)),
    baseRateBrierScore: Number(baseBrier.toFixed(5)),
    brierImprovement: Number((baseBrier - brier).toFixed(5)),
    ece: Number(ece.toFixed(4)),
    bands,
  };
}
