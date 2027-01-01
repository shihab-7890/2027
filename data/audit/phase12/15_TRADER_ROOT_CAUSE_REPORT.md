# Trader root-cause diagnosis

## What the evidence establishes

B0's 336 fills earned +36.84R at zero cost, but December 2026 contributed +27.70R. Excluding December leaves +9.14R; February 2025 and April 2026 were negative. The same P3 LONG and P1 SHORT ideas that lost in those months also won in stronger periods, so calendar identity cannot be a trading rule. February 2025 P3 LONG was 1/10 wins; April 2026 P1 SHORT was 4/14. Session and context tables retain the pre-entry features for every trade, with missing values explicit.

The original conviction score barely distinguishes winners. Phase 11's eight-component shadow score had AUC 0.49 and inconsistent month ranking. In this phase, `04_WINNER_LOSER_COMPARISON.csv` reports median/MAD, Cliff's delta and Wilson intervals separately for P1/P3 long/short. Visible differences are descriptive and unstable on eight already inspected months. No single pre-entry feature establishes a reproducible win/loss separation across all four groups and months. Post-trade MFE/MAE from Phase 10B are not used as inputs.

Opening Momentum is an independent pre-entry pattern and the reconstruction exactly matches the historical prototype. But it reaches only 58.14% gross WR and PF 1.72 across scored trades. At $0.25/oz cost, PF falls to 1.38 and +14.97R; at $0.57/oz, PF is 1.03 and +1.14R. January 2026 and August 2026 lose even before costs. It fails the every-month 60% objective and the realistic-cost PF 1.50 objective.

| Month | OM scored | Wins | WR | Gross R | $0.25/oz R |
|---|---:|---:|---:|---:|---:|
| 2025-01 | 11 | 7 | 63.64% | +4.75 | +1.75 |
| 2025-02 | 11 | 9 | 81.82% | +9.25 | +6.66 |
| 2026-01 | 7 | 3 | 42.86% | -0.25 | -1.05 |
| 2026-02 | 8 | 4 | 50.0% | +1.00 | +0.32 |
| 2026-03 | 10 | 5 | 50.0% | +0.52 | +0.08 |
| 2026-04 | 11 | 6 | 54.55% | +2.50 | +1.75 |
| 2026-08 | 13 | 5 | 38.46% | -1.75 | -2.81 |
| 2026-12 | 15 | 11 | 73.33% | +9.75 | +8.28 |

## Prior-hour alignment check

Previous-hour direction is measured using 60 observed M1 bars ending immediately before the session anchor. The reconstructed subgroup counts exactly match the supplied external exploratory figures: aligned 16/28 wins, opposed 25/42 wins, and 17 incomplete entries. The filter failed overall; the session splits below are exploratory.

| Session | Alignment | Entries | Scored | Wins |
|---|---|---:|---:|---:|
| LONDON | ALIGNED | 14 | 14 | 11 |
| LONDON | INCOMPLETE | 10 | 10 | 5 |
| LONDON | OPPOSED | 19 | 19 | 11 |
| NEW_YORK | ALIGNED | 14 | 14 | 5 |
| NEW_YORK | INCOMPLETE | 7 | 6 | 4 |
| NEW_YORK | OPPOSED | 23 | 23 | 14 |

## Forced signals and timing

The B0 funnel was 1,086 candidate records (6.39/day), 536 generated signals (3.15/day), and 336 executed fills (1.98/day), with 22 zero-fill days. Approval and overlap reduce fills; zero-trade days are legitimate. The third daily fill was 22/55 wins and -4.80R; same-day directional reversals were 12/38 wins and -9.51R. Those are descriptive sequence effects, not a causal test of removing trades. `forced-summary.csv` also covers first, second and fourth fills, post-loss trades and repeated playbook/direction attempts. No engine rule forces a minimum trade count. The four-fill cap is a maximum; a cap of three has not been causally replayed here.

## Practical diagnosis

Weak months correspond to unfavorable setup mix and weak follow-through, but available context fields overlap existing gates and do not identify a stable, causal discriminator. Structural room, prior tests of liquidity, and execution cost at the actual stop distance are plausible missing context for future work, yet none is validated as a new gate. No trade was removed based on its future path.
