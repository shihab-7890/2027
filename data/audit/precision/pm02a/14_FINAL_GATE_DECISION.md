# PM-02A final gate decision

## D. CONTAMINATION_OR_PROTECTION_FAILURE

All four reserved candidate periods are contaminated by historical Phase 3 research: May/June were in the May–August holdout/full-year output; September/October were development months. The current local M1 source does not contain these months, but historical aggregate results and code/report evidence do. No month is eligible unseen.

The audit also violated its own restriction when a broad search printed reserved-period performance output. This output is not reproduced here. The audit is stopped at the independence gate; no PM-02 opportunity discovery, strategy backtest, market-data retrieval, or reserved OHLC reading occurred.

Protection suite: 17/17 pass. PM-01 suite: 12/12 pass. Typecheck and safe smoke pass. PM-01 package integrity passes. These engineering results cannot reverse historical contamination or the audit-output incident.

Classic production was not modified. Precision remains `NO_TRADE / PRECISION_STRATEGY_NOT_CONFIGURED`.

**Next authorized action:** review this incident and gate report. Do not authorize PM-02B on these months. Any future research requires a separately reviewed prospective protocol and a new period whose provenance is established before values are accessed.
