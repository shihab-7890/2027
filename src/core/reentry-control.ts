import type {
  Direction,
  Instrument,
  PlaybookId,
  ReentryClassification,
} from "./types";

export interface StructuralOpportunityKey {
  instrument: Instrument;
  direction: Direction;
  playbookId: PlaybookId;
  impulseLegId: string;
  liquidityEventId: string;
  levelId: string;
  levelPrice: number;
  barTimeMs: number;
}

interface RecordedThesis {
  opportunityId: string;
  dayKey: number;
  instrument: Instrument;
  direction: Direction;
  playbookId: PlaybookId;
  impulseLegId: string;
  liquidityEventId: string;
  levelId: string;
  levelPrice: number;
  outcome: "ACTIVE" | "WIN" | "LOSS" | "BREAKEVEN";
  updatedAtMs: number;
}

/**
 * Builds a deterministic structural opportunity ID from:
 * (instrument, direction, playbook, confirmed impulse/leg, liquidity event, level identity).
 */
export function buildStructuralOpportunityId(key: StructuralOpportunityKey): string {
  return [
    key.instrument,
    key.direction,
    key.playbookId,
    key.impulseLegId,
    key.liquidityEventId,
    key.levelId,
  ].join("|");
}

/**
 * Pure causal repeated-entry controller (B6).
 *
 * CRITICAL INVARIANT:
 *   Pending, vetoed, unfilled, or suppressed signals MUST NEVER mutate this ledger.
 *   Only actually filled (`recordApprovedFill`) and realized closed (`recordApprovedClose`)
 *   positions are recorded.
 */
export class StructuralReentryLedger {
  private readonly history: RecordedThesis[] = [];
  private activeDayKey: number | null = null;
  private maxHistory = 64;

  resetIfNewDay(barTimeMs: number): void {
    const dayKey = Math.floor(barTimeMs / 86_400_000);
    if (this.activeDayKey === null || dayKey > this.activeDayKey) {
      this.activeDayKey = dayKey;
      // Keep only genuinely still-active thesis across rollover, prune old day history
      for (let i = this.history.length - 1; i >= 0; i--) {
        if (this.history[i].outcome !== "ACTIVE") {
          this.history.splice(i, 1);
        }
      }
    }
  }

  evaluate(
    key: StructuralOpportunityKey,
    contextAtr: number
  ): {
    allowed: boolean;
    classification: ReentryClassification;
    opportunityId: string;
    reason: string;
  } {
    this.resetIfNewDay(key.barTimeMs);
    const opportunityId = buildStructuralOpportunityId(key);
    const tol = 0.5 * Math.max(contextAtr, 0.01);

    // 1. Exact duplicate of an already-filled or closed opportunity
    const exact = this.history.find((h) => h.opportunityId === opportunityId);
    if (exact) {
      return {
        allowed: false,
        classification: "DUPLICATE_SIGNAL",
        opportunityId,
        reason: `Duplicate structural opportunity already recorded (${exact.outcome})`,
      };
    }

    // 2. Check recent realized losses & prior opposite/same-direction theses on same day
    const sameDirSamePlaybookNearLevelLoss = this.history.find(
      (h) =>
        h.outcome === "LOSS" &&
        h.instrument === key.instrument &&
        h.direction === key.direction &&
        h.playbookId === key.playbookId &&
        Math.abs(h.levelPrice - key.levelPrice) <= tol &&
        h.impulseLegId === key.impulseLegId
    );
    if (sameDirSamePlaybookNearLevelLoss) {
      return {
        allowed: false,
        classification: "SAME_FAILED_THESIS",
        opportunityId,
        reason: `Same failed thesis blocked (SL loss already realized on ${sameDirSamePlaybookNearLevelLoss.levelId} in leg ${key.impulseLegId})`,
      };
    }

    // 3. Classify legitimate new opportunity types cleanly
    const hadSameDirPriorLeg = this.history.some(
      (h) =>
        h.instrument === key.instrument &&
        h.direction === key.direction &&
        h.impulseLegId !== key.impulseLegId
    );
    const hadOppositePrior = this.history.some(
      (h) =>
        h.instrument === key.instrument && h.direction !== key.direction
    );
    const hadDifferentLevelSameDir = this.history.some(
      (h) =>
        h.instrument === key.instrument &&
        h.direction === key.direction &&
        Math.abs(h.levelPrice - key.levelPrice) > tol
    );

    if (hadOppositePrior && this.history[this.history.length - 1]?.direction !== key.direction) {
      return {
        allowed: true,
        classification: "NEW_CONFIRMED_REVERSAL",
        opportunityId,
        reason: `Opposite direction thesis after prior ${this.history[this.history.length - 1].direction}`,
      };
    }
    if (hadSameDirPriorLeg) {
      return {
        allowed: true,
        classification: "FRESH_CONTINUATION",
        opportunityId,
        reason: `New confirmed impulse leg (${key.impulseLegId})`,
      };
    }
    if (hadDifferentLevelSameDir) {
      return {
        allowed: true,
        classification: "NEW_INDEPENDENT_LIQUIDITY_EVENT",
        opportunityId,
        reason: `Independent liquidity level (${key.levelId} @ ${key.levelPrice.toFixed(2)})`,
      };
    }

    return {
      allowed: true,
      classification: "GENUINE_NEW_OPPORTUNITY",
      opportunityId,
      reason: "First thesis on this structural opportunity",
    };
  }

  /** Call ONLY when an approved order actually fills — NEVER on PENDING/VETOED/UNFILLED. */
  recordApprovedFill(key: StructuralOpportunityKey): void {
    this.resetIfNewDay(key.barTimeMs);
    const opportunityId = buildStructuralOpportunityId(key);
    const existing = this.history.find((h) => h.opportunityId === opportunityId);
    if (existing) {
      existing.outcome = "ACTIVE";
      existing.updatedAtMs = key.barTimeMs;
      return;
    }
    this.history.push({
      opportunityId,
      dayKey: Math.floor(key.barTimeMs / 86_400_000),
      instrument: key.instrument,
      direction: key.direction,
      playbookId: key.playbookId,
      impulseLegId: key.impulseLegId,
      liquidityEventId: key.liquidityEventId,
      levelId: key.levelId,
      levelPrice: key.levelPrice,
      outcome: "ACTIVE",
      updatedAtMs: key.barTimeMs,
    });
    if (this.history.length > this.maxHistory) {
      this.history.shift();
    }
  }

  /** Call ONLY when an actually filled approved trade closes. */
  recordApprovedClose(
    opportunityId: string,
    outcome: "WIN" | "LOSS" | "BREAKEVEN",
    exitTimeMs: number
  ): void {
    const entry = this.history.find((h) => h.opportunityId === opportunityId);
    if (entry) {
      entry.outcome = outcome;
      entry.updatedAtMs = exitTimeMs;
    }
  }

  getSize(): number {
    return this.history.length;
  }
}
