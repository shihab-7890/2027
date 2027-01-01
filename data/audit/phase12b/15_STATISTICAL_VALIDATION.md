# Statistical validation
342 E02 STRESS_COST fills, 161 wins and 181 losses across 170 eligible days. The original six 2026 months contain 267 fills (136 wins, 131 losses). The legacy journal records 45 winners with MAE <= -0.5R; our OHLC reconstruction counts 44 in those months and 52 in all eight months, a one-trade normalization/rounding discrepancy. Early heat alone is not a valid filter. Exact pre-entry matching produced 75 matched and 106 unmatched losers; rules were fixed before computing outcomes: same setup, direction, session, M5 ATR-rank bucket, stop/ATR bucket and M15 efficiency bucket; each winner used at most once. Matching is descriptive and may leave substantial unmatched cases.

| Original losing pattern | Losers | Matched winners | Unmatched losers | Loser net R | Matched winner net R |
|---|---:|---:|---:|---:|---:|
| LOSS_IMMEDIATE_BLOWOUT | 74 | 31 | 43 | -74.06 | +38.10 |
| LOSS_COUNTER_HTF_TREND | 23 | 6 | 17 | -23.02 | +7.20 |
| LOSS_NEAR_MISS_REVERSAL | 17 | 9 | 8 | -17.00 | +10.90 |
| LOSS_COST_FLIPPED | 8 | 2 | 6 | -8.00 | +2.31 |
| LOSS_BURST_CHOP_REENTRY | 6 | 2 | 4 | -6.00 | +2.58 |
| LOSS_FORCED_OR_TIME | 3 | 1 | 2 | -0.83 | +1.24 |

`10_ROOT_CAUSE_RANKING.md` gives Wilson 95% uncertainty for each diagnostic condition. Those intervals are binomial summaries only; serial dependence and eight inspected months make them optimistic for future prediction. No paired-day strategy comparison exists because no modified strategy was run. Candidate losses avoided, winners sacrificed, zero-trade days and changed monthly accuracy are **NOT_RUN**, not inferred by deleting historical rows. Baseline zero-trade days are retained in `12_EXPERIMENT_COMPARISON.csv`. December 2026 contributes strongly to E02; ex-Dec E02 is -5.24R, January–February 2025 is -19.22R, and five 2026 ex-Dec months are +13.98R. No independent validation was opened.
