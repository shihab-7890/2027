export interface PrecisionConfig {
  readonly mode: "PRECISION";
  readonly instrument: "XAUUSD";
  readonly strategyConfigured: false;
  readonly riskPct: 0.25;
  readonly maxDailyTrades: 3;
  readonly allowLiveExecution: false;
  readonly idNamespace: "PRECISION";
}

/** PM-01 deliberately has no active setup rules. */
export const DEFAULT_PRECISION_CONFIG: PrecisionConfig = Object.freeze({
  mode: "PRECISION",
  instrument: "XAUUSD",
  strategyConfigured: false,
  riskPct: 0.25,
  maxDailyTrades: 3,
  allowLiveExecution: false,
  idNamespace: "PRECISION",
});
