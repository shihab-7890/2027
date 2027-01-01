import type { Instrument } from "../types";

export type PrecisionAction = "BUY" | "SELL" | "WAIT" | "NO_TRADE";
export type PrecisionDirection = "LONG" | "SHORT";

/** Immutable market facts shared by reference only; no Classic state is accepted. */
export interface PrecisionMarketContext {
  readonly instrument: Instrument;
  readonly observedAtMs: number;
  readonly sourceFingerprint?: string;
  readonly availableClosedBars: number;
  readonly sessionId?: string;
}

export interface PrecisionSetupEvaluation {
  readonly setupId: string;
  readonly qualified: boolean;
  readonly reasons: readonly string[];
  readonly evaluatedAtMs: number;
}

export interface PrecisionInvalidation {
  readonly invalid: boolean;
  readonly reason: string | null;
  readonly invalidatedAtMs: number | null;
}

export interface PrecisionRiskEvaluation {
  readonly allowed: boolean;
  readonly reason: string;
  readonly riskPct: number;
}

export interface PrecisionDecision {
  readonly id: string;
  readonly action: PrecisionAction;
  readonly reason: string;
  readonly decidedAtMs: number;
  readonly signalId: null;
}

export interface PrecisionExecutionRequest {
  readonly id: string;
  readonly decisionId: string;
  readonly direction: PrecisionDirection;
  readonly createdAtMs: number;
  readonly status: "RESEARCH_ONLY";
}

export interface PrecisionPositionState {
  readonly id: string;
  readonly openedAtMs: number;
  readonly direction: PrecisionDirection;
  readonly initialRiskR: number;
  readonly status: "OPEN" | "CLOSED";
}

export interface PrecisionTradeHistory {
  readonly id: string;
  readonly positionId: string;
  readonly closedAtMs: number;
  readonly netR: number;
}

export interface PrecisionResearchMetrics {
  readonly decisions: number;
  readonly signals: number;
  readonly trades: number;
  readonly wins: number;
  readonly losses: number;
  readonly netR: number;
}

export interface PrecisionRuntimeState {
  readonly mode: "PRECISION";
  readonly namespaceId: string;
  readonly nextSequence: number;
  readonly currentDayUtc: string | null;
  readonly dailyTradeCount: number;
  readonly dailyLossR: number;
  readonly cooldownUntilMs: number | null;
  readonly positions: Readonly<Record<string, PrecisionPositionState>>;
  readonly decisionHistory: readonly PrecisionDecision[];
  readonly tradeHistory: readonly PrecisionTradeHistory[];
  readonly metrics: PrecisionResearchMetrics;
}

export interface PrecisionEvaluation {
  readonly decision: PrecisionDecision;
  readonly setup: null;
  readonly risk: PrecisionRiskEvaluation;
  readonly executionRequest: null;
  readonly state: PrecisionRuntimeState;
}
