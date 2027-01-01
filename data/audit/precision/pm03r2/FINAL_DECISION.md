# Final decision

## R2-F — RESEARCH_INTEGRITY_FAILURE

The PM-03R incident remains pending independent disposition. The current execution context contains the prior broad-search output and therefore does not meet PM-03R2's clean-context requirement. The scoped amendment is inactive and cannot call the Finage fetcher.

Public documentation confirms that Finage documents a Forex aggregates endpoint with date parameters and a result limit, but it does not verify this account's historical XAUUSD M1 entitlement, remaining quota, no-additional-charge status, or precise date-boundary behavior. No market-data request was made. No additional charge was incurred.

PM-03R2 prepared and tested the scoped authorization gate, but acquired no data and ran no PM-03 strategies. The 27 planned primary strategy-cost cells are explicitly marked NOT_RUN. All performance and statistical metrics are N/A; this is not evidence for or against a trading edge. Half-booking was not compared.

The original PM-02A policy and fingerprint remain unchanged. Its exclusive cutoff remains 2026-12-30T00:00:00Z, and its contaminated periods remain prohibited. No candidate was selected. Production Precision remains NO_TRADE / PRECISION_STRATEGY_NOT_CONFIGURED; Classic production was not modified.

### Conditions to resume

1. Obtain an independent trusted reviewer's written incident disposition and review of the scoped amendment.
2. Start a separately controlled research context that does not include prohibited outcome information.
3. Obtain non-market-data Finage account evidence confirming historical XAUUSD M1 entitlement, enough remaining quota for the bounded request budget, no additional charges, and date-boundary semantics.
4. Activate the reviewed amendment only after these checks pass; then acquire only its eight segments, validate the partitions, pass the data readiness gate, and resume the already authorized PM-03 experiments.

No PM-04 or independent validation is authorized.
