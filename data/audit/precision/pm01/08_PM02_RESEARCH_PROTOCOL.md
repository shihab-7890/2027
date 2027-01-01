# PM-02 preregistered research protocol (design only; not executed)

## Objective

Discover whether XAUUSD has repeatable, cost-feasible directional opportunities using raw market behavior independently of Classic P1/P3, E02 and their admitted signal stream. PM-02 is an observational opportunity-discovery study, not a deployable strategy search.

## Data gate and unit of analysis

Before opening candidate OHLC values, create a metadata-only provenance register for every candidate month and verify prior research coverage. Only `ELIGIBLE_UNSEEN` months may be evaluation data. If none qualify, stop and report insufficient independent data. Use approved development periods only for implementation and label-definition debugging. Preserve each continuous segment and its established warmup independently; never bridge data gaps. Enforce the exclusive sealed cutoff `2026-12-30T00:00:00Z`.

Freeze the opportunity unit before feature extraction: one candidate move onset per instrument/session, with a deterministic refractory/overlap rule. Merge overlapping outcome windows into one event and record all excluded overlapping candidates. Keep the complete eligible session/window denominator, including no-move and failed-move windows.

## Retrospective outcome labels

Predefine a small grid of descriptive, horizon-based outcomes without tuning on reserved periods: directional excursion in risk-normalized units within fixed 15m/30m/60m windows, adverse excursion before favorable excursion, reversal/continuation type, and invalidation. Label meaningful moves, failed attempts, ordinary windows and ambiguous OHLC path cases separately. Labels may use the future horizon only as outcome fields and must be physically separated from decision-feature tables.

## Causal observation set

At each fixed candidate decision time, compute only fields available from completed candles: prior range/structure state, liquidity-event state, directional displacement/pace, volatility and compression/expansion state, session/time, and data quality. Store source timestamps and maximum input timestamp per feature. Do not derive features from the future outcome window, trade results, Classic signal flags, or future-confirmed pivots.

## Comparators and analysis

Compare move-onset windows with matched ordinary windows and failed opportunities from the same instrument, session and volatility strata. Deduplicate overlapping episodes before matching. Report opportunity supply, false discovery, missingness, ambiguity and abstention rates, not only winner-like windows. Keep descriptive subgroup tables separate from any later hypothesis selection.

Estimate uncertainty with chronological and block-aware resampling. Report month/session denominators, paired-window differences, month sensitivity, concentration and cost/execution feasibility. Candlestick OHLC cannot identify intrabar ordering when both barriers are touched; classify such cases ambiguous or use a conservative predefined rule. Model spread/slippage scenarios only from already approved assumptions; label costs as modeled unless actual quotes/fills are recorded.

## Leakage controls and immutable endpoint

Split by whole chronological segments/months. Label and feature code receive separate schemas; feature functions cannot access outcome columns. Run prefix-invariance checks, source-cutoff checks, duplicate/gap checks and future-column mutation tests. Freeze code/config hashes, candidate periods, label horizons, overlap rules, sample minimums and stop criteria before evaluation. No early stopping, favorable reruns or threshold adjustment.

PM-02 will not promote or deploy a strategy. A later phase may preregister one materially distinct hypothesis only if discovery demonstrates stable causal separation, adequate independent supply and plausible cost survival. PM-02 itself is not executed during PM-01.
