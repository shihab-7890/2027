# Precision PM-01 architecture

## Implemented boundary

`src/core/precision/` is an independent research namespace. Its engine takes a `PrecisionMarketContext` and a `PrecisionRuntimeState`; it cannot receive a `StrategyEngine`, Classic runtime, dossier, signal-history store or Classic risk/psychology object. `PrecisionConfig` is separately frozen. Existing immutable market facts may be supplied later, but the PM-01 engine does not subscribe to feeds or load candles.

The mode has explicit decision values `BUY`, `SELL`, `WAIT`, `NO_TRADE`. Since no strategy is configured, every valid evaluation records `NO_TRADE / PRECISION_STRATEGY_NOT_CONFIGURED`, with a null signal ID, no setup and no execution request. Risk evaluation denies execution. The smoke command consumes no candles and creates no fabricated signal.

## State and identifiers

Each engine initialization returns a new immutable state containing its own decision/trade history, open/closed position map, daily count/loss, cooldown and metrics. Pure reducers return new states. IDs are namespaced `PRECISION:<instance>:<entity>:<sequence>` and cannot collide with historical `DOS_...` IDs. No persistence or production account integration is enabled.

## Future extension points

The types define market context, setup evaluation, invalidation, risk evaluation, execution request, position state, trade history and metrics. PM-01 does not instantiate setups, signals, orders or strategy rules. Execution requests are typed as research-only and the config hard-disables live execution.

## Mode selection

No UI/API mode selection is added. Classic remains the current application default. Precision can be instantiated directly by research code only. This avoids changing current users’ API compatibility and runtime behavior while providing a separately testable engine boundary.
