# Execution timing correction

Phase 10B's isolated candidate simulator in `scripts/phase10b-research.ts` uses `findBarIdxAtOrAfter(bars1m, decisionCloseMs + 1)` at line 532. That forces the first fill to be strictly **after** the decision timestamp. The canonical production helper `simulateSingleSignalOutcome` in `src/core/sim-helpers.ts` and the chronological `range-analyzer` loop admit the first eligible M1 open **at or after** the completed M5 confirmation close. The two conventions differ by one minute when an M1 bar opens at that close. The reconstructed rejected-candidate outcomes in Phase 10B are therefore exploratory and are not treated as corrected results here.

Example: 2025-01-02 08:35 UTC M1 open is `2633.87184`; 08:36 UTC open is `2634.07691` (rounded `2634.08`). The Phase 10B isolated path selected the latter because of `+1`; the canonical fill helper may select 08:35, subject to gap, geometry, expiry, market-hours, and risk checks.

Timestamp definitions: `decisionTime` is the completed trigger-bar close; `confirmationClose` equals decisionTime for an immediately confirmed P1/P3 signal; `firstEligibleFill` is the first valid M1 bar open with `bar.time >= decisionTime`; `actualFill` is the open selected after the canonical engine's checks; `revalidationTime` is absent unless a delayed experimental confirmation explicitly occurs. Neither the decision nor fill uses the high, low, or close of the entry candle. Exit physics begins only after a fill and applies the original adverse gap and stop-first rules.

The Phase 10C replay calls the copied canonical `analyzeMergedCandlesStartToEnd` engine for every evaluated P1/P3 arm. No isolated candidate simulator is used to claim executable results. The production source was not edited.
