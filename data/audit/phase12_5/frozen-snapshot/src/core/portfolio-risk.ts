import type {
  AutoApprovePolicy,
  PortfolioRiskSizingMode,
  RiskTier,
  TradeDossier,
} from "./types";

export const DRAWDOWN_BRAKE_TRIGGER_PCT = -6.0;
export const DRAWDOWN_BRAKE_TRIGGER_R = -8.0;
export const DRAWDOWN_BRAKE_RECOVER_PCT = -3.0;
export const DRAWDOWN_BRAKE_RECOVER_R = -4.0;

/**
 * Classifies a dossier into its real-world risk sizing tier.
 * `HIGH_VOL_A_PLUS`: high-ATR (>1.65x) setup with raw conviction >= 80, non-P1_WICK, CALM,
 * and admitted via `AUTO_A_PLUS_PLUS_HIGH_ATR` at half risk.
 */
export function classifyTradeRiskTier(dossier: TradeDossier): RiskTier {
  if (dossier.riskTier) return dossier.riskTier;
  const score = dossier.convictionScore ?? 0;
  const isHighAtr = (dossier.atrRatio ?? 1) > 1.65;
  const isP1Wick = dossier.magnetSwept.startsWith("P1_WICK");
  const isCalm = (dossier.psychologyContext?.mentalState ?? "CALM") === "CALM";
  const isCounterHtf =
    dossier.playbookId !== "RANGE_SWEEP_REVERSION" &&
    dossier.htfBias !== "NEUTRAL_RANGE" &&
    ((dossier.direction === "LONG" && dossier.htfBias !== "BULLISH_DRAW") ||
      (dossier.direction === "SHORT" && dossier.htfBias !== "BEARISH_DRAW"));

  if (dossier.setupGrade === "A+" && score >= 80 && !isHighAtr) {
    return "A_PLUS";
  }
  const isHighAtrExpansionAdmitted =
    dossier.setupGrade === "A+" &&
    (dossier.gradeReasons ?? []).some((r) => r.includes("High-ATR expansion"));
  if (
    isHighAtr &&
    score >= 80 &&
    (!isP1Wick || isHighAtrExpansionAdmitted) &&
    isCalm &&
    !isCounterHtf &&
    dossier.netRR <= 2.55
  ) {
    return "HIGH_VOL_A_PLUS";
  }
  if (dossier.setupGrade === "A") {
    return "GRADE_A";
  }
  return "OTHER";
}

export function isDossierAdmittedByPolicy(
  dossier: TradeDossier,
  policy: AutoApprovePolicy
): boolean {
  if (policy === "MANUAL_ONLY") return false;
  if (dossier.deskRecommendation === "AUTO_VETO" || dossier.setupGrade === "C") return false;

  const tier = classifyTradeRiskTier(dossier);
  if (policy === "AUTO_A_PLUS_ONLY") {
    return tier === "A_PLUS" || tier === "ADR_EXPANSION_A_PLUS";
  }
  if (policy === "AUTO_A_PLUS_PLUS_HIGH_ATR") {
    return tier === "A_PLUS" || tier === "HIGH_VOL_A_PLUS" || tier === "ADR_EXPANSION_A_PLUS";
  }
  // AUTO_A_PLUS_A
  return (
    dossier.deskRecommendation === "AUTO_APPROVE" ||
    tier === "A_PLUS" ||
    tier === "ADR_EXPANSION_A_PLUS" ||
    tier === "GRADE_A"
  );
}

/**
 * Base risk percentage per tier before any Drawdown Brake multiplier.
 */
export function getBaseRiskPctForTier(
  tier: RiskTier,
  mode: PortfolioRiskSizingMode,
  gradeARiskMult = 0.5,
  highVolRiskMult = 0.5
): number {
  if (mode === "FLAT_0_25") {
    if (tier === "GRADE_A" && gradeARiskMult === 0) return 0;
    return 0.25;
  }
  const fullRisk =
    mode === "TIERED_1_00" ? 1.0 : mode === "TIERED_0_75" ? 0.75 : 0.5;
  if (tier === "A_PLUS") {
    return fullRisk;
  }
  if (tier === "HIGH_VOL_A_PLUS") {
    return Number((fullRisk * highVolRiskMult).toFixed(4));
  }
  if (tier === "ADR_EXPANSION_A_PLUS") {
    return Number((fullRisk * 0.5).toFixed(4));
  }
  if (tier === "GRADE_A") {
    return Number((fullRisk * Math.max(0, gradeARiskMult)).toFixed(4));
  }
  // OTHER / ungraded fallback stays capped at half risk
  return Number((fullRisk * 0.5).toFixed(4));
}

export interface RiskManagerSnapshot {
  equityUsd: number;
  peakEquityUsd: number;
  drawdownPct: number;
  cumR: number;
  peakR: number;
  drawdownR: number;
  brakeActive: boolean;
  maxDrawdownPct: number;
  maxDrawdownR: number;
  brakeActivations: number;
}

/**
 * Pure causal portfolio risk manager tracking closed running equity USD, cumulative realized R,
 * and the Drawdown Brake (halves risk at <= -6.0% equity or <= -8.0R until recovery > -3.0% AND > -4.0R).
 */
export class CausalPortfolioRiskManager {
  private readonly initialEquityUsd: number;
  private readonly sizingMode: PortfolioRiskSizingMode;
  private readonly enableBrake: boolean;
  private readonly gradeARiskMult: number;
  private readonly highVolRiskMult: number;
  private equityUsd: number;
  private peakEquityUsd: number;
  private cumR = 0;
  private peakR = 0;
  private maxDrawdownPct = 0;
  private maxDrawdownR = 0;
  private brakeActive = false;
  private brakeActivations = 0;

  constructor(params: {
    initialEquityUsd?: number;
    sizingMode?: PortfolioRiskSizingMode;
    enableDrawdownBrake?: boolean;
    gradeARiskMult?: number;
    highVolRiskMult?: number;
  }) {
    this.initialEquityUsd = params.initialEquityUsd ?? 10_000;
    this.sizingMode = params.sizingMode ?? "FLAT_0_25";
    this.enableBrake = Boolean(params.enableDrawdownBrake);
    this.gradeARiskMult = params.gradeARiskMult ?? 0.5;
    this.highVolRiskMult = params.highVolRiskMult ?? 0.5;
    this.equityUsd = this.initialEquityUsd;
    this.peakEquityUsd = this.initialEquityUsd;
  }

  getSizingMode(): PortfolioRiskSizingMode {
    return this.sizingMode;
  }

  isBrakeActive(): boolean {
    return this.brakeActive;
  }

  getEffectiveRiskPct(tier: RiskTier): { riskPct: number; brakeActive: boolean } {
    const base = getBaseRiskPctForTier(
      tier,
      this.sizingMode,
      this.gradeARiskMult,
      this.highVolRiskMult
    );
    const riskPct = this.brakeActive ? Number((base * 0.5).toFixed(4)) : base;
    return { riskPct, brakeActive: this.brakeActive };
  }

  getRiskUsd(tier: RiskTier): { riskUsd: number; riskPct: number; brakeActive: boolean } {
    const { riskPct, brakeActive } = this.getEffectiveRiskPct(tier);
    return {
      riskUsd: this.equityUsd * (riskPct / 100),
      riskPct,
      brakeActive,
    };
  }

  recordClosedTrade(params: { riskUsd: number; netR: number }): RiskManagerSnapshot {
    const pnlUsd = params.riskUsd * params.netR;
    this.equityUsd += pnlUsd;
    if (this.equityUsd > this.peakEquityUsd) {
      this.peakEquityUsd = this.equityUsd;
    }
    this.cumR += params.netR;
    if (this.cumR > this.peakR) {
      this.peakR = this.cumR;
    }

    const ddPct =
      this.peakEquityUsd > 0
        ? -((this.peakEquityUsd - this.equityUsd) / this.peakEquityUsd) * 100
        : 0;
    const ddR = -(this.peakR - this.cumR);

    if (-ddPct > this.maxDrawdownPct) this.maxDrawdownPct = -ddPct;
    if (-ddR > this.maxDrawdownR) this.maxDrawdownR = -ddR;

    if (this.enableBrake) {
      if (
        !this.brakeActive &&
        (ddPct <= DRAWDOWN_BRAKE_TRIGGER_PCT || ddR <= DRAWDOWN_BRAKE_TRIGGER_R)
      ) {
        this.brakeActive = true;
        this.brakeActivations += 1;
      } else if (
        this.brakeActive &&
        ddPct > DRAWDOWN_BRAKE_RECOVER_PCT &&
        ddR > DRAWDOWN_BRAKE_RECOVER_R
      ) {
        this.brakeActive = false;
      }
    }

    return this.getSnapshot();
  }

  getSnapshot(): RiskManagerSnapshot {
    const ddPct =
      this.peakEquityUsd > 0
        ? -((this.peakEquityUsd - this.equityUsd) / this.peakEquityUsd) * 100
        : 0;
    const ddR = -(this.peakR - this.cumR);
    return {
      equityUsd: Number(this.equityUsd.toFixed(2)),
      peakEquityUsd: Number(this.peakEquityUsd.toFixed(2)),
      drawdownPct: Number(ddPct.toFixed(2)),
      cumR: Number(this.cumR.toFixed(3)),
      peakR: Number(this.peakR.toFixed(3)),
      drawdownR: Number(ddR.toFixed(3)),
      brakeActive: this.brakeActive,
      maxDrawdownPct: Number(this.maxDrawdownPct.toFixed(2)),
      maxDrawdownR: Number(this.maxDrawdownR.toFixed(2)),
      brakeActivations: this.brakeActivations,
    };
  }
}

export type MtdThrottleTier = "NORMAL" | "SOFT_075" | "SOFT_050" | "SOFT_025";

/**
 * Strictly causal Month-to-Date soft drawdown ladder:
 * - Closed MTD PnL <= -3R -> 0.75x risk
 * - Closed MTD PnL <= -5R -> 0.50x risk
 * - Closed MTD PnL <= -7R -> 0.25x risk
 * - Resets to 1.0x on a new UTC month OR when closed MTD PnL recovers > -2R.
 */
export class MtdDrawdownLadder {
  private currentMonth: string | null = null;
  private mtdR = 0;
  private activeMult = 1.0;

  private syncMonth(monthKey: string): void {
    if (this.currentMonth !== monthKey) {
      this.currentMonth = monthKey;
      this.mtdR = 0;
      this.activeMult = 1.0;
    }
  }

  getRiskMultiplier(entryTimeMs: number): { mult: number; tier: MtdThrottleTier; mtdR: number } {
    const mk = new Date(entryTimeMs).toISOString().slice(0, 7);
    this.syncMonth(mk);
    const tier: MtdThrottleTier =
      this.activeMult <= 0.25
        ? "SOFT_025"
        : this.activeMult <= 0.5
          ? "SOFT_050"
          : this.activeMult <= 0.75
            ? "SOFT_075"
            : "NORMAL";
    return { mult: this.activeMult, tier, mtdR: Number(this.mtdR.toFixed(3)) };
  }

  recordClosedTrade(exitTimeMs: number, realizedWeightedR: number): void {
    const mk = new Date(exitTimeMs).toISOString().slice(0, 7);
    if (this.currentMonth !== null && mk < this.currentMonth) return;
    this.syncMonth(mk);
    this.mtdR += realizedWeightedR;
    if (this.mtdR <= -7) {
      this.activeMult = 0.25;
    } else if (this.mtdR <= -5) {
      this.activeMult = Math.min(this.activeMult, 0.5);
    } else if (this.mtdR <= -3) {
      this.activeMult = Math.min(this.activeMult, 0.75);
    } else if (this.mtdR > -2) {
      this.activeMult = 1.0;
    }
  }
}
