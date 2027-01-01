import { createPrecisionResearchEngine } from "../src/core/precision/engine";

// PM-01 is a wiring smoke run: it consumes no candles and emits no signals.
const engine = createPrecisionResearchEngine();
const result = engine.evaluate(
  { instrument: "XAUUSD", observedAtMs: Date.UTC(2026, 11, 29), availableClosedBars: 0 },
  engine.initialize("pm01-smoke"),
);
if (result.decision.action !== "NO_TRADE" || result.decision.reason !== "PRECISION_STRATEGY_NOT_CONFIGURED") {
  throw new Error("PRECISION_PM01_SAFE_DEFAULT_FAILED");
}
console.log(JSON.stringify({ mode: "PRECISION", action: result.decision.action, reason: result.decision.reason, signals: result.state.metrics.signals }));
