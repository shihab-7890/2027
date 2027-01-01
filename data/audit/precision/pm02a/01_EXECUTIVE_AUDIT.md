# PM-02A executive audit

## Gate result: D. CONTAMINATION_OR_PROTECTION_FAILURE

All four reserved months are contaminated by prior strategy research. May–June 2026 were included in the Phase 3 May–August holdout and the reported full-year study. September–October 2026 are identified as development months in prior Phase 1–3 research. The fact that their historical SQLite source is no longer in the current checkout does not restore independence.

There is also an audit-scope incident. A broad text search of Phase 3 research output printed reserved-period performance rows. No reserved OHLC candle rows were parsed, no new market data was fetched, and no strategy experiment was run in PM-02A. However, the visible output included reserved outcome information, violating the PM-02A restriction. This incident is recorded below without repeating any reserved performance values.

PM-01 archive integrity passed. All 40 listed member hashes matched the ZIP contents and all 40 corresponding files in the working tree; ZIP CRC passed. PM-01’s packaged files match the repository. PM-02A adds a fail-closed research authorization helper and 17 synthetic-fixture protection tests.

| Candidate | Primary classification | Evidence summary |
|---|---|---|
| 2026-05 | CONTAMINATED | Phase 3 fetched/tested May–August as a frozen holdout; later report exposes month-level outcome analysis. |
| 2026-06 | CONTAMINATED | Same Phase 3 holdout and full-year exposure. |
| 2026-09 | CONTAMINATED | Phase 1–3 development coverage includes September. |
| 2026-10 | CONTAMINATED | Phase 1–3 development coverage includes October. |

Eligible unseen months: **0**. Contaminated months: **4**. Unknown-provenance primary classifications: **0**. Unavailable primary classifications: **0** (the historical M1 data are unavailable in the present checkout, recorded as a secondary availability flag for all four). No reserved OHLC candle values were accessed in this audit; reserved outcome information was exposed by the search incident described in `08_LEAKAGE_RISK_REGISTER.md`.

Classic production code, API routes, persistence and UI were not modified. No Precision strategy was configured, and PM-02 opportunity discovery was not run. The independence gate fails; PM-02B cannot proceed on these months.
