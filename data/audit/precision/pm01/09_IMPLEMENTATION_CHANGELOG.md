# PM-01 implementation changelog

- Added `src/core/precision/` with independent types, frozen config, context validation, risk deny-by-default, immutable state reducers and research-only engine.
- Added a no-candle Precision smoke runner and automated tests.
- Added reproduction instructions and a PM-01-only added-files patch.
- Added PM-01 architecture, parity, prior research, data protection and PM-02 protocol artifacts.
- Did not modify Classic production implementation, API, store, dashboard, profile registry, package configuration or existing research artifacts.
- Precision is not registered as active and cannot send orders. Its default returns `NO_TRADE / PRECISION_STRATEGY_NOT_CONFIGURED`.
