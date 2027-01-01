# Trading pipeline audit

| Stage | Actual source/function | Decision role |
|---|---|---|
| Raw M1 and timeframe aggregation | `src/core/range-analyzer.ts:analyzeMergedCandlesStartToEnd`, `src/core/ring-buffer.ts:MtfRingAggregator.ingest1m` | Closed M1 advances 5m/15m/H1/H4/D1. Bucket close or first next-bucket M1 makes higher timeframe bar available. |
| Market context | `src/core/engine.ts:StrategyEngine.ingest`, `src/core/regime-gate.ts`, `src/core/magnets.ts` | Session/volatility gate, confirmed liquidity map. |
| Setup | `src/core/v4-playbook-engine.ts:evaluateV4MultiPlaybookSetup` | P1 trend value pullback and P3 range sweep reversal generate B0 dossiers; other playbooks are not B0 signals. |
| Conviction | `src/core/conviction.ts` | Six pillar score sets grade; grade affects admission, but is not calibrated win probability. |
| Psychology/risk | `src/core/psychology-guard.ts`, `src/core/portfolio-risk.ts:isDossierAdmittedByPolicy` | ADR, extension, cooldown, consecutive loss, daily loss, four-fill cap, approval. |
| Execution and exit | `src/core/range-analyzer.ts:analyzeMergedCandlesStartToEnd`, `src/core/sim-helpers.ts:evaluateActiveBarPhysics` | First eligible M1 open at/after confirmation; one position; stop before TP on unresolved same-minute touch; forced flat and position management. |

**Actual versus diagnostic:** `src/core/market-behaviour.ts` and `src/core/liquidity-trap.ts` are off in B0; Phase 07/08 context labels do not generate B0 orders. `src/core/vwap.ts` may calculate context but its V4.5 decision path ignores it. EMA/ATR/range information contributes to several gates and conviction pillars, so score evidence is partly redundant. Phase 10B found 55 constant P1 and 51 constant P3 points and nearly equal winner/loser scores. Phase 11 unfitted score AUC was 0.49. More score stacking has no demonstrated value.

**Configuration conflict:** UI selects `V4_5_COMPOUNDER` (`src/components/DeskDashboard.tsx:358`), while omitted backend variant resolves to `V4_MULTI_PLAYBOOK_5M` (`src/core/production-profiles.ts:150`, `src/core/config-resolver.ts`). B0 research explicitly selected V4.5. Cost reference presets can differ from visible execution cost. No production defaults were changed.

**Causality and timing:** Phase 10A corrected reporting-only higher-timeframe exposure; Phase 10C used canonical next-open replay. The old Phase 10B isolated rejected-candidate simulator stepped one minute late, so its hypothetical outcomes are not treated as executable fills. Current Phase 12 B0 context is joined from Phase 10B causal decision-time file and 1m-indexed fills. The observed prior trade outcome and post-entry MFE/MAE are used only for diagnosis.
