import type { Direction, StrategyExperimentConfig, TradeDossier, VisibilityReason } from "./types";

export interface BurstVisibilityDecision {
  visibleOnChart: boolean;
  alertSuppressed: boolean;
  visibilityReason: VisibilityReason;
  detail: string;
}

export interface BurstHistoryEntry {
  timeMs: number;
  direction: Direction;
  magnetKind: string;
  magnetPrice: number;
  entryPrice: number;
  atr: number;
  visible: boolean;
  convictionScore: number;
  setupGrade?: string;
  closedAsWin?: boolean;
}

export interface BurstLossZoneEntry {
  exitTimeMs: number;
  direction: Direction;
  magnetKind: string;
  magnetPrice: number;
  entryPrice: number;
  atr: number;
}

export interface AdaptiveBurstConfig {
  enabled: boolean;
  v42BurstMode: boolean;
  burstWindowMinutes: number;
  maxVisiblePerHour: number;
  sameZoneAtrMult: number;
  sameZonePostLossCooldownMinutes: number;
  postWinCooldownMinutes: number;
  nyLateMode: "ALL" | "A_PLUS_P1_SWEEP_ONLY" | "HARD_CUTOFF_16";
}

export function resolveAdaptiveBurstConfig(
  overrides?: StrategyExperimentConfig
): AdaptiveBurstConfig {
  return {
    enabled: Boolean(overrides?.burstFilterEnabled),
    v42BurstMode: Boolean(overrides?.v42BurstMode),
    burstWindowMinutes: Math.max(15, overrides?.burstWindowMinutes ?? 60),
    maxVisiblePerHour: Math.max(1, overrides?.maxVisiblePerHour ?? 2),
    sameZoneAtrMult: Math.max(0.1, overrides?.sameZoneAtrMult ?? 0.5),
    sameZonePostLossCooldownMinutes: Math.max(
      15,
      overrides?.sameZonePostLossCooldownMinutes ?? 60
    ),
    postWinCooldownMinutes: Math.max(0, overrides?.postWinCooldownMinOverride ?? 15),
    nyLateMode: overrides?.nyLateMode ?? "ALL",
  };
}

export function isSameMagnetZone(params: {
  dirA: Direction;
  priceA: number;
  dirB: Direction;
  priceB: number;
  atr: number;
  sameZoneAtrMult: number;
}): boolean {
  if (params.dirA !== params.dirB) return false;
  if (!Number.isFinite(params.atr) || params.atr <= 0) return false;
  return Math.abs(params.priceA - params.priceB) <= params.sameZoneAtrMult * params.atr;
}

export function isQualifiedNyLateAPlusP1Sweep(dossier: TradeDossier): boolean {
  return (
    dossier.setupGrade === "A+" &&
    dossier.playbookId === "TREND_VALUE_PULLBACK" &&
    dossier.magnetSwept.startsWith("P1_SWEEP")
  );
}

/**
 * Pure Causal Adaptive Signal-Burst Visibility Filter.
 * Zero Node, React, SQLite, fetch, or env dependencies.
 * Guarantees strict prefix invariance: each decision depends ONLY on the dossier
 * and strictly earlier events inside the rolling `[nowMs - windowMs, nowMs]` horizon.
 */
export class BurstVisibilityFilter {
  private readonly cfg: AdaptiveBurstConfig;
  private readonly emittedSignals: BurstHistoryEntry[] = [];
  private readonly recentLosses: BurstLossZoneEntry[] = [];

  constructor(overrides?: StrategyExperimentConfig) {
    this.cfg = resolveAdaptiveBurstConfig(overrides);
  }

  getConfig(): AdaptiveBurstConfig {
    return this.cfg;
  }

  private pruneOld(nowMs: number): void {
    const windowCutoff = nowMs - this.cfg.burstWindowMinutes * 60_000;
    while (this.emittedSignals.length > 0 && this.emittedSignals[0].timeMs < windowCutoff) {
      this.emittedSignals.shift();
    }
    const lossCutoff = nowMs - this.cfg.sameZonePostLossCooldownMinutes * 60_000;
    while (this.recentLosses.length > 0 && this.recentLosses[0].exitTimeMs < lossCutoff) {
      this.recentLosses.shift();
    }
  }

  recordClosedOutcome(params: {
    exitTimeMs: number;
    outcome: "WIN" | "LOSS" | "BREAKEVEN";
    direction: Direction;
    magnetPrice: number;
    atr: number;
    magnetKind?: string;
    entryPrice?: number;
  }): void {
    if (params.outcome === "WIN") {
      for (const entry of this.emittedSignals) {
        if (
          isSameMagnetZone({
            dirA: entry.direction,
            priceA: entry.magnetPrice,
            dirB: params.direction,
            priceB: params.magnetPrice,
            atr: Math.max(entry.atr, params.atr, 0.01),
            sameZoneAtrMult: this.cfg.sameZoneAtrMult,
          })
        ) {
          entry.closedAsWin = true;
        }
      }
      return;
    }
    if (params.outcome !== "LOSS") return;
    this.recentLosses.push({
      exitTimeMs: params.exitTimeMs,
      direction: params.direction,
      magnetKind: params.magnetKind ?? "",
      magnetPrice: params.magnetPrice,
      entryPrice: params.entryPrice ?? params.magnetPrice,
      atr: Math.max(params.atr, 0.01),
    });
  }

  evaluate(dossier: TradeDossier, atr15m: number): BurstVisibilityDecision {
    const nowMs = dossier.triggerCandleTime;
    const safeAtr = Math.max(atr15m, 0.01);
    this.pruneOld(nowMs);

    if (dossier.deskStatus === "OVERLAP_INFO") {
      return {
        visibleOnChart: false,
        alertSuppressed: true,
        visibilityReason: "OVERLAP_INFO",
        detail: "Skipped while earlier position remained active",
      };
    }

    if (!this.cfg.enabled) {
      return {
        visibleOnChart: true,
        alertSuppressed: false,
        visibilityReason: "VISIBLE_EXECUTABLE",
        detail: "Burst filter disabled",
      };
    }

    // 1. NY_LATE (>= 16:00 UTC) conditional quality gate
    const utcHour = new Date(nowMs).getUTCHours();
    if (
      this.cfg.nyLateMode === "A_PLUS_P1_SWEEP_ONLY" &&
      utcHour >= 16 &&
      !isQualifiedNyLateAPlusP1Sweep(dossier)
    ) {
      return {
        visibleOnChart: false,
        alertSuppressed: true,
        visibilityReason: "HIDDEN_NY_LATE_QUALITY",
        detail: `NY_LATE (${String(utcHour).padStart(2, "0")}:00Z) requires A+ P1_SWEEP trend pullback`,
      };
    }

    const score = dossier.convictionScore ?? 0;
    const isStrongAPlus = dossier.setupGrade === "A+" && score >= 80;
    const isP1Sweep =
      dossier.playbookId === "TREND_VALUE_PULLBACK" &&
      dossier.magnetSwept.startsWith("P1_SWEEP");
    const isUpgradeOver = (prev: {
      convictionScore: number;
      magnetKind?: string;
    }): boolean => {
      if (!this.cfg.v42BurstMode) return isStrongAPlus;
      if (!isStrongAPlus) return false;
      const prevIsWeakKind =
        (prev.magnetKind ?? "").includes("FVG") || (prev.magnetKind ?? "").includes("WICK");
      const scoreJump = score >= prev.convictionScore + 8;
      const kindUpgrade = isP1Sweep && prevIsWeakKind;
      return scoreJump || kindUpgrade;
    };

    const pushEntry = (visible: boolean) => {
      this.emittedSignals.push({
        timeMs: nowMs,
        direction: dossier.direction,
        magnetKind: dossier.magnetSwept,
        magnetPrice: dossier.magnetPrice,
        entryPrice: dossier.intendedEntry,
        atr: safeAtr,
        visible,
        convictionScore: score,
        setupGrade: dossier.setupGrade,
      });
    };

    // 2. Rule A: Same-zone repeat within burst window (and entry proximity in v42BurstMode)
    const matchingRecentLosses = this.recentLosses.filter((loss) => {
      const refAtr = Math.max(safeAtr, loss.atr);
      const sameMag = isSameMagnetZone({
        dirA: dossier.direction,
        priceA: dossier.magnetPrice,
        dirB: loss.direction,
        priceB: loss.magnetPrice,
        atr: refAtr,
        sameZoneAtrMult: this.cfg.sameZoneAtrMult,
      });
      const sameEntry =
        this.cfg.v42BurstMode &&
        dossier.direction === loss.direction &&
        Math.abs(dossier.intendedEntry - loss.entryPrice) <= 0.6 * refAtr;
      return sameMag || sameEntry;
    });
    const sameZonePrior = this.emittedSignals.filter((prev) => {
      if (prev.closedAsWin) return false;
      const refAtr = Math.max(safeAtr, prev.atr);
      const sameMag = isSameMagnetZone({
        dirA: dossier.direction,
        priceA: dossier.magnetPrice,
        dirB: prev.direction,
        priceB: prev.magnetPrice,
        atr: refAtr,
        sameZoneAtrMult: this.cfg.sameZoneAtrMult,
      });
      const sameEntry =
        this.cfg.v42BurstMode &&
        dossier.direction === prev.direction &&
        Math.abs(dossier.intendedEntry - prev.entryPrice) <= 0.6 * refAtr &&
        Math.abs(dossier.intendedEntry - prev.entryPrice) < 1.0 * refAtr;
      return sameMag || sameEntry;
    });

    if (matchingRecentLosses.length > 0 && !isStrongAPlus) {
      pushEntry(false);
      return {
        visibleOnChart: false,
        alertSuppressed: true,
        visibilityReason: "HIDDEN_SAME_ZONE_REPEAT",
        detail: `Hidden same-zone repeat after loss within ${this.cfg.sameZonePostLossCooldownMinutes}m`,
      };
    }

    if (sameZonePrior.length >= 1) {
      const highestPrior = sameZonePrior.reduce((best, p) =>
        p.convictionScore > best.convictionScore ? p : best
      );
      if (!isUpgradeOver(highestPrior)) {
        pushEntry(false);
        return {
          visibleOnChart: false,
          alertSuppressed: true,
          visibilityReason: "HIDDEN_SAME_ZONE_REPEAT",
          detail: `Hidden choppy same-zone repeat within ${this.cfg.burstWindowMinutes}m`,
        };
      }
    }

    // 3. Rule B: Low-quality burst suppression ONLY when clustered with an unclosed/non-winning signal in rolling window
    const visibleInWindow = this.emittedSignals.filter((s) => s.visible);
    const activeOrNonWinCluster = visibleInWindow.filter((s) => !s.closedAsWin);
    if (activeOrNonWinCluster.length >= 1) {
      const emaDist = dossier.psychologyContext?.ema20DistAtr ?? 0;
      const drPos = dossier.psychologyContext?.dealingRangePos ?? 0.5;
      const isCleanP1Sweep = isP1Sweep;
      const isExtremeRangeSweep =
        dossier.playbookId === "RANGE_SWEEP_REVERSION" &&
        (drPos <= 0.25 || drPos >= 0.75);
      const isMidRangeFade =
        this.cfg.v42BurstMode &&
        dossier.playbookId === "RANGE_SWEEP_REVERSION" &&
        drPos >= 0.35 &&
        drPos <= 0.65;
      const weakGradeB =
        (dossier.setupGrade === "B" || score < 68) &&
        !isCleanP1Sweep &&
        !isExtremeRangeSweep;
      const penalizedGradeA =
        dossier.setupGrade === "A" &&
        (Boolean(dossier.softMagnetWarning) ||
          emaDist > 1.25 ||
          (this.cfg.v42BurstMode &&
            dossier.softMagnetWallR !== undefined &&
            dossier.softMagnetWallR < 0.3));

      if (weakGradeB || penalizedGradeA || isMidRangeFade) {
        pushEntry(false);
        return {
          visibleOnChart: false,
          alertSuppressed: true,
          visibilityReason: "HIDDEN_LOW_QUALITY_BURST",
          detail: weakGradeB
            ? `Hidden low-quality burst (${dossier.setupGrade ?? "-"} ${score}/100) during active 60m cluster`
            : isMidRangeFade
              ? `Hidden mid-range fade (DR ${(drPos * 100).toFixed(0)}%) during active 60m cluster`
              : `Hidden penalized Grade A burst (soft wall / EMA dist ${emaDist.toFixed(2)} ATR) during 60m cluster`,
        };
      }
    }

    // 4. Rule C: Rolling hour visible signal cap
    if (visibleInWindow.length >= this.cfg.maxVisiblePerHour) {
      pushEntry(false);
      return {
        visibleOnChart: false,
        alertSuppressed: true,
        visibilityReason: "HIDDEN_BURST_CAP",
        detail: `Rolling ${this.cfg.burstWindowMinutes}m visible cap (${this.cfg.maxVisiblePerHour}/hr) reached`,
      };
    }

    // Kept visible & executable
    pushEntry(true);
    return {
      visibleOnChart: true,
      alertSuppressed: false,
      visibilityReason: "VISIBLE_EXECUTABLE",
      detail: "Passed adaptive burst filter",
    };
  }
}

export function applyAdaptiveBurstFilter(params: {
  dossiers: readonly TradeDossier[];
  atrByDossierId?: ReadonlyMap<string, number>;
  defaultAtr?: number;
  overrides?: StrategyExperimentConfig;
}): {
  dossiers: TradeDossier[];
  decisionsById: Map<string, BurstVisibilityDecision>;
} {
  const filter = new BurstVisibilityFilter(params.overrides);
  const decisionsById = new Map<string, BurstVisibilityDecision>();
  const ordered = [...params.dossiers].sort(
    (a, b) => a.triggerCandleTime - b.triggerCandleTime
  );
  const outById = new Map<string, TradeDossier>();

  for (const d of ordered) {
    const atr = params.atrByDossierId?.get(d.id) ?? params.defaultAtr ?? 5;
    const dec = filter.evaluate(d, atr);
    decisionsById.set(d.id, dec);
    outById.set(d.id, {
      ...d,
      visibleOnChart: dec.visibleOnChart,
      alertSuppressed: dec.alertSuppressed,
      visibilityReason: dec.visibilityReason,
    });
  }

  return {
    dossiers: params.dossiers.map((d) => outById.get(d.id) ?? d),
    decisionsById,
  };
}
