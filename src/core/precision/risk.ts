import type { PrecisionConfig } from "./config";
import type { PrecisionRiskEvaluation, PrecisionRuntimeState } from "./types";

export function evaluatePrecisionRisk(config: PrecisionConfig, _state: PrecisionRuntimeState): PrecisionRiskEvaluation {
  if (!config.strategyConfigured) {
    return Object.freeze({ allowed: false, reason: "PRECISION_STRATEGY_NOT_CONFIGURED", riskPct: 0 });
  }
  return Object.freeze({ allowed: false, reason: "PRECISION_LIVE_EXECUTION_DISABLED", riskPct: 0 });
}
