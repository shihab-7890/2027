# Execution pipeline audit

Scope: source inspection of the existing XAUUSD SCALP path plus verified historical CSV ledgers. A live broker fill path was not available, so operational order behavior is recorded as unverified rather than inferred.

| Stage | Evidence | Finding |
|---|---|---|
| Market data | `src/data/finage-ws.ts`, `src/data/finage-rest.ts`, `src/core/ring-buffer.ts:MtfRingAggregator.ingest1m` | M1 feed and MTF aggregation exist. Candle completeness and gaps are represented. Historical archive rows are minute bars, not bid/ask quotes. |
| Signal generation | `src/core/engine.ts:StrategyEngine.ingest`, `src/core/v4-playbook-engine.ts:evaluateV4MultiPlaybookSetup` | B0 generates P1/P3 on closed timeframe inputs. V4.5 is UI-selected; omitted backend config selects V4 legacy. |
| Decision/approval | `src/core/range-analyzer.ts:analyzeMergedCandlesStartToEnd`, `src/core/portfolio-risk.ts:isDossierAdmittedByPolicy` | Causal admission, active position mutex, cooldown and daily guards are replayed. Historical E02 approval is frozen research policy only. |
| Order request/fill | `src/core/range-analyzer.ts`, `src/core/sim-helpers.ts:simulateSingleSignalOutcome` | Historical engine uses next eligible M1 open with gap and RR checks. A candle open is a simulator fill assumption, not an observed broker execution. Current tree is a co-pilot; no verified order submit/ack/fill integration was found in this path. |
| Position/exit | `src/core/range-analyzer.ts`, `src/core/sim-helpers.ts:evaluateActiveBarPhysics` | Stop/target and forced-flat simulation exist; SL-first resolution applies when both levels touch in one unresolved candle. Intraminute order is unknowable from OHLC. |
| Trade ledger | Phase 10C `19_COMPLETE_TRADE_LEDGERS.csv` | Historical records contain modeled fill and exit, not broker execution cost breakdown. Phase 12.5 recorder preserves observed nulls and hash links. |

No reliable runtime evidence was available to classify stale quote handling, exchange bid/ask side, partial fills, cancel/replace races, broker rejection behavior, latency, financing or stop execution. See risk register. Estimated spread/cost presets are not observed costs. The paper recorder does not resolve these gaps itself; it creates a place to record observations once separately authorized forward collection begins.
