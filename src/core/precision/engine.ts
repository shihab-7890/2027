import { DEFAULT_PRECISION_CONFIG, type PrecisionConfig } from "./config";
import { validatePrecisionContext } from "./context";
import { evaluatePrecisionRisk } from "./risk";
import { createPrecisionState, recordPrecisionDecision } from "./state";
import type { PrecisionEvaluation, PrecisionMarketContext, PrecisionRuntimeState } from "./types";

export class PrecisionResearchEngine {
  public readonly config: PrecisionConfig;
  constructor(config: PrecisionConfig = DEFAULT_PRECISION_CONFIG) {
    this.config = Object.freeze({ ...config });
  }

  initialize(namespaceId = "default"): PrecisionRuntimeState {
    return createPrecisionState(namespaceId);
  }

  evaluate(context: PrecisionMarketContext, state: PrecisionRuntimeState): PrecisionEvaluation {
    if (state.mode !== "PRECISION" || !state.namespaceId.startsWith("PRECISION:")) {
      throw new Error("PRECISION_STATE_NAMESPACE_MISMATCH");
    }
    const contextError = validatePrecisionContext(context);
    const reason = contextError ?? (this.config.strategyConfigured ? "PRECISION_LIVE_EXECUTION_DISABLED" : "PRECISION_STRATEGY_NOT_CONFIGURED");
    const recorded = recordPrecisionDecision(state, {
      action: "NO_TRADE",
      reason,
      decidedAtMs: context.observedAtMs,
    });
    return Object.freeze({
      decision: recorded.decision,
      setup: null,
      risk: evaluatePrecisionRisk(this.config, recorded.state),
      executionRequest: null,
      state: recorded.state,
    });
  }
}

export function createPrecisionResearchEngine(config?: PrecisionConfig): PrecisionResearchEngine {
  return new PrecisionResearchEngine(config);
}
