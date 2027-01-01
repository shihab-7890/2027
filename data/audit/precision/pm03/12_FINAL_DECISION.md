# Final decision

## D — DATA_OR_EXECUTION_MODEL_INSUFFICIENT

The current M1 source is a flat mixed-period file. PM-02A supplies a source fingerprint but no trusted byte-range partition index. PM-03 explicitly forbids reading the entire source and filtering rows after access. The actual PM-03 loader therefore rejects before its reader callback. Quote/tick availability and historical execution-cost evidence are also not established.

No market values were accessed, no entry or exit configurations were evaluated, and no candidate was selected. ZERO_COST, BASE_COST, and STRESS_COST results are all unavailable. This is not a finding that no robust edge exists; the experiment did not run.

### Alternatives

P01 momentum pullback, P02 liquidity sweep reclaim, and P03 session breakout continuation were not evaluated. E01 fixed 2R, E02 half booking and breakeven, and E03 fixed 1R were not compared. There are no result-based rejections or rankings.

### Integrity and production boundary

- PM-03 did not read reserved OHLC rows or reserved outcome artifacts and did not retrieve replacement data.
- The PM-02A cutoff and manifest remain unchanged.
- PM-02A protection is wired at the PM-03 loader boundary, which denies before `readByteRange`.
- No live order, broker request, or production Precision signal was created.
- Production Precision remains `NO_TRADE / PRECISION_STRATEGY_NOT_CONFIGURED`.
- Classic production code and profile configuration were not modified by PM-03.
- The earlier PM-02A audit-output incident remains documented and is not erased by this phase.

### PM-04 prerequisites

Before any new research or validation: obtain a newly provenance-documented source; establish an independently reviewed, hash-pinned partition/index for authorized windows; demonstrate loader integration against that source; establish quote/spread/commission/slippage and gap assumptions; freeze full strategy, horizon, session, split, clustering, cost, and selection definitions before outcomes; and approve any prospective protocol or cutoff change separately. Do not reuse contaminated candidate periods.

**Candidate state:** `NO_CANDIDATE_SELECTED`.
