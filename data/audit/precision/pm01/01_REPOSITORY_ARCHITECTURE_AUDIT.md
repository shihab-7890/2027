# PM-01 repository architecture audit

## Scope and tree state

Inspected the current repository and preserved all pre-existing modifications. PM-01 does not edit production source, `package.json`, `tsconfig.json`, APIs, database schema, or UI. Existing dirty files from before PM-01 include `src/core/range-analyzer.ts`, `src/core/report-builder.ts`, `src/core/types.ts`, `src/server/runtime.ts`, `tsconfig.json`, and the active journal/research artifacts listed in the repository manifest.

## Data-to-decision path

| Layer | Existing implementation | Reuse / coupling |
|---|---|---|
| Live/history data | `src/data/finage-ws.ts`, `src/data/finage-rest.ts`; `src/db/store.ts` SQLite persistence | Feed and immutable candle records are reusable. Store APIs persist Classic dossiers/outcomes and are not connected to Precision. |
| Timeframe aggregation | `src/core/ring-buffer.ts` (`MtfRingAggregator`) and shared `Candle` in `src/core/types.ts` | Reusable as read-only input later. Aggregator contains mutable buffers, so a future Precision instance must own its aggregator or consume immutable snapshots. |
| Market context | indicators, market-context, magnets, regime and news modules under `src/core/` | Some are pure/reusable; `StrategyEngine` owns mutable context and psychology trackers. Precision does not import them in PM-01. |
| Profiles/config | `src/core/production-profiles.ts`, `src/core/config-resolver.ts` | Classic-specific profiles and validation. No Precision profile was added to this registry. |
| Signal engine | `src/core/engine.ts` (`StrategyEngine`) | Stateful, strategy-specific Classic implementation; not reused or wrapped by Precision. |
| Replay/execution simulation | `src/core/range-analyzer.ts`, `src/core/sim-helpers.ts`, research runners | Validated simulator can later be called as an isolated dependency; it currently accepts Classic dossier/config semantics and is not called by Precision. |
| Runtime state | `src/server/runtime.ts` (`DeskRuntime`) | Holds cached analyses, pending/order outcome data, profile runs and transient processing. Not shared with Precision. |
| Persistence/history | `src/db/store.ts`; dossier and outcome APIs | Existing mode scope is based on instrument and `SCALP`/`SWING`; introducing `PRECISION` there would require schema/API migration. None was made. |
| API | `/api/analyze`, `/api/desk-scan`, `/api/backtest`, report and dossier routes | Existing `TradingMode` is `SCALP | SWING`. No route accepts or invokes Precision. |
| Frontend | `src/components/DeskDashboard.tsx` and supporting views | Existing selector and flow remain unchanged; no Precision option was exposed. |

## Isolation risks

The current Classic engine, psychology guard, aggregator, runtime maps and SQLite records are mutable. Sharing an engine/runtime, profile object, mutable aggregator or unscoped signal ID would couple modes. PM-01 avoids those risks by keeping Precision in `src/core/precision/`, accepting no Classic object, creating immutable per-instance state and using `PRECISION:<instance>:<entity>:<sequence>` IDs. No simultaneous live execution path exists. Any future live integration needs account-level shared risk controls before two modes may place orders.

## Classic naming note

The actual production default resolved in this checkout is `XAUUSD:SCALP -> V4_MULTI_PLAYBOOK_5M`. `V4_5_COMPOUNDER` is an explicit profile used in the supplied eight-month research references. PM-01 preserves the existing default and the explicit profile exactly; it does not change the app’s default to the compounder.
