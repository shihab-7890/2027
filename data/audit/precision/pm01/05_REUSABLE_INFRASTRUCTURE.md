# Reusable infrastructure

- **Immutable input:** shared `Candle` type and verified Finage candle sources can be read by a future separate Precision runner.
- **Aggregation:** `MtfRingAggregator` can be reused by constructing one instance per mode; never share its mutable buffers.
- **Pure calculations:** selected indicator and session utilities can be reused after causal input requirements are audited.
- **Replay:** `range-analyzer.ts` and `sim-helpers.ts` provide validated chronological fill/exit mechanics, cost and gap simulation. Their Classic dossier/admission assumptions mean Precision needs an explicit adapter or separate research runner, not direct signal coupling.
- **Reporting:** report-builder and standard CSV/JSON conventions may be reused with a Precision-specific schema.
- **Existing canonical artifacts:** B0 and E02 ZERO_COST/STRESS_COST caches are present. No Phase 13 or PM-01 replay is substituted for them.

Tightly Classic-coupled and not reused: `StrategyEngine`, P1/P3 playbook evaluation, E02 admission, Classic profile resolution, DeskPsychologyTracker, `DeskRuntime` mutable maps, existing dossier persistence and dashboard profile state.
