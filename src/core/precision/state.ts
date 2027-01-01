import type {
  PrecisionDecision,
  PrecisionDirection,
  PrecisionPositionState,
  PrecisionRuntimeState,
  PrecisionTradeHistory,
} from "./types";

function validTimestamp(timeMs: number): void {
  if (!Number.isFinite(timeMs) || timeMs < 0) throw new Error("PRECISION_INVALID_TIMESTAMP");
}

export function createPrecisionState(namespaceId = "default"): PrecisionRuntimeState {
  const safeNamespace = namespaceId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48) || "default";
  return Object.freeze({
    mode: "PRECISION",
    namespaceId: `PRECISION:${safeNamespace}`,
    nextSequence: 1,
    currentDayUtc: null,
    dailyTradeCount: 0,
    dailyLossR: 0,
    cooldownUntilMs: null,
    positions: Object.freeze({}),
    decisionHistory: Object.freeze([]),
    tradeHistory: Object.freeze([]),
    metrics: Object.freeze({ decisions: 0, signals: 0, trades: 0, wins: 0, losses: 0, netR: 0 }),
  });
}

export function nextPrecisionId(state: PrecisionRuntimeState, entity: string): string {
  const safeEntity = entity.replace(/[^a-zA-Z0-9_-]/g, "_").toUpperCase();
  return `${state.namespaceId}:${safeEntity}:${state.nextSequence}`;
}

export function recordPrecisionDecision(
  state: PrecisionRuntimeState,
  decision: Omit<PrecisionDecision, "id" | "signalId">,
): { decision: PrecisionDecision; state: PrecisionRuntimeState } {
  validTimestamp(decision.decidedAtMs);
  const id = nextPrecisionId(state, "DECISION");
  const recorded: PrecisionDecision = Object.freeze({ ...decision, id, signalId: null });
  const day = new Date(decision.decidedAtMs).toISOString().slice(0, 10);
  return {
    decision: recorded,
    state: Object.freeze({
      ...state,
      nextSequence: state.nextSequence + 1,
      currentDayUtc: day,
      dailyTradeCount: state.currentDayUtc === day ? state.dailyTradeCount : 0,
      dailyLossR: state.currentDayUtc === day ? state.dailyLossR : 0,
      decisionHistory: Object.freeze([...state.decisionHistory, recorded]),
      metrics: Object.freeze({ ...state.metrics, decisions: state.metrics.decisions + 1 }),
    }),
  };
}

/** Records a research replay fill only. It cannot submit an order or touch Classic state. */
export function recordPrecisionResearchTrade(
  state: PrecisionRuntimeState,
  trade: { openedAtMs: number; closedAtMs: number; direction: PrecisionDirection; initialRiskR: number; netR: number },
): PrecisionRuntimeState {
  validTimestamp(trade.openedAtMs);
  validTimestamp(trade.closedAtMs);
  if (trade.closedAtMs < trade.openedAtMs || !Number.isFinite(trade.netR) || trade.initialRiskR <= 0) {
    throw new Error("PRECISION_INVALID_RESEARCH_TRADE");
  }
  const positionId = nextPrecisionId(state, "POSITION");
  const historyId = nextPrecisionId({ ...state, nextSequence: state.nextSequence + 1 }, "TRADE");
  const position: PrecisionPositionState = Object.freeze({
    id: positionId,
    openedAtMs: trade.openedAtMs,
    direction: trade.direction,
    initialRiskR: trade.initialRiskR,
    status: "CLOSED",
  });
  const history: PrecisionTradeHistory = Object.freeze({
    id: historyId,
    positionId,
    closedAtMs: trade.closedAtMs,
    netR: trade.netR,
  });
  const day = new Date(trade.closedAtMs).toISOString().slice(0, 10);
  const sameDay = state.currentDayUtc === day;
  return Object.freeze({
    ...state,
    nextSequence: state.nextSequence + 2,
    currentDayUtc: day,
    dailyTradeCount: (sameDay ? state.dailyTradeCount : 0) + 1,
    dailyLossR: (sameDay ? state.dailyLossR : 0) + Math.min(0, trade.netR),
    positions: Object.freeze({ ...state.positions, [positionId]: position }),
    tradeHistory: Object.freeze([...state.tradeHistory, history]),
    metrics: Object.freeze({
      ...state.metrics,
      trades: state.metrics.trades + 1,
      wins: state.metrics.wins + (trade.netR > 0 ? 1 : 0),
      losses: state.metrics.losses + (trade.netR < 0 ? 1 : 0),
      netR: state.metrics.netR + trade.netR,
    }),
  });
}

export function setPrecisionCooldown(state: PrecisionRuntimeState, untilMs: number | null): PrecisionRuntimeState {
  if (untilMs !== null) validTimestamp(untilMs);
  return Object.freeze({ ...state, cooldownUntilMs: untilMs });
}
