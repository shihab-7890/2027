# Final trader decision — development research

**Verdict: B. PARTIAL_IMPROVEMENT_TARGET_NOT_REACHED.** No arm meets the joint targets. The numerical closest usable challenger is E02, selective P3 LONG pending: +1.15 percentage points WR over B0, 2.15 vs 1.98 fills/day, PF 1.27 vs 1.22, +48.88R vs +36.84R, and 162/166 original winners retained. Its paired 95% Net R improvement interval is [-1.04, 26.23]R with BH-adjusted p=0.1439; the interval crosses zero. Classification: **PARTIAL_IMPROVEMENT**, development only. E01 has larger raw profit and frequency, but loses 16 original winners and is similarly uncertain.

The four required selective contrasts (E02 vs E00, E01 vs E03, E01 vs E00, E02 vs E01) are in `selective-pending-contrasts.csv`. Pending and overlap counts show state changes; the copied engine also enforces cooldown and daily guards chronologically. Individual cooldown causal attribution was not instrumented, so no precise cooldown-displacement count is claimed.

| Arm | Fills | WR | PF | Net R | Fills/day | Equity DD | Ex Dec R |
|---|---:|---:|---:|---:|---:|---:|---:|
| E00 | 336 | 49.4% | 1.22 | +36.84R | 1.98 | 4.05% | +9.14R |
| E01 | 391 | 50.38% | 1.28 | +52.76R | 2.3 | 3.66% | +25.55R |
| E02 | 366 | 50.55% | 1.27 | +48.88R | 2.15 | 4% | +17.37R |
| E03 | 363 | 49.31% | 1.23 | +40.91R | 2.14 | 3.42% | +17.51R |
| E04 | 73 | 46.58% | 1.09 | +3.62R | 0.43 | 1.59% | +4.33R |
| E05 | 248 | 47.98% | 1.16 | +20.33R | 1.46 | 3.2% | +8.76R |
| E06 | 0 | 0% | 0 | +0.00R | 0 | 0% | +0.00R |
| E07 | 336 | 49.4% | 1.22 | +36.84R | 1.98 | 4.05% | +9.14R |
| E08 | 366 | 50.55% | 1.27 | +48.88R | 2.15 | 4% | +17.37R |
| E09 | 44 | 45.45% | 1.05 | +1.10R | 0.26 | 1.89% | +0.81R |
| E10 | 44 | 45.45% | 1.05 | +1.10R | 0.26 | 1.89% | +0.81R |
| E11 | 61 | 54.1% | 1.46 | +12.80R | 0.36 | 2.3% | +8.89R |

## Hinglish executive answers

1. Haan, E02 ki observed accuracy 49.40% se 50.55% hui (+1.15 points), lekin reliable proof nahin mila.
2. Best selective challenger ki accuracy 50.55%; E01 R10 50.38%.
3. Haan, E02 fills/day 1.98 se 2.15; E01 2.30. 3/day nahin.
4. 60% minimum achieve nahin hua.
5. 65% preferred achieve nahin hua.
6. P3 BUY selective approval exploratory useful lagta hai: +12.04R, 23 new wins, 19 new losses, 4 original wins displaced; paired CI crosses zero. Production mein retain nahin karna.
7. Regime route E04 73 fills, 46.58% WR, +3.62R; frequency aur profit dono girte hain. Shadow observation rakhen, gate reject.
8. Entry-quality E05 248 fills, 47.98% WR, +20.33R. Improvement nahin; challenger reject.
9. P4 ne zero qualified opportunities di; incremental profitability demonstrate nahin hui. Reject this fixed P4.
10. E02 ne 162 of 166 original winners preserve kiye; 4 displaced. E01 ne 150 preserve kiye.
11. Feb 2025 E02 -9.13R se -6.19R improve hua; April 2026 -7.65R se -9.84R worse hua. Dono weak months recover nahin hue.
12. Haan, E02 December ke bina +17.37R; B0 +9.14R. Positive, par evidence still uncertain.
13. E02 practical tradeoff mein sabse behtar exploratory arm hai; statistical reliability establish nahin hui.
14. Production B0 aur saare risk guards retain. E02 ko research lead rakhen; E01 broad pending, E04 regime gate, E05 entry gate, E06 P4, aur combined E09–E11 deploy/recommend nahin karne.
15. Phase 12 independent validation ke liye frozen E02 hypothesis candidate hai, production rollout ke liye ready nahin. Phase 12 yahan start nahin kiya.

## Specific recovery and opportunity supply

Feb 2025 E02: 42 fills, 38.1% WR, -6.19R. P3 LONG improved from 1/10 wins, -7.81R to 6/17 wins, -3.52R; still negative. April 2026: 39 fills, 33.33% WR, -9.84R. P1 SHORT remained 4/14 wins and -5.14R. December 2026: 31.51R vs B0 +27.70R, so profitable month survives. P4 new supply is zero. Third/fourth daily trade ledger: E00 trade #3: 55 fills, -4.80R; E00 trade #4: 17 fills, +7.12R; E01 trade #3: 71 fills, +15.00R; E01 trade #4: 34 fills, +4.12R; E02 trade #3: 65 fills, +7.46R; E02 trade #4: 28 fills, +5.17R. Session splits are in `session-comparison.csv`. These are descriptive, not a rule to force daily fills.

## Consolidated comparison

| Metric | Original B0 | R10 | Best challenger E02 | Target | Status |
|---|---:|---:|---:|---:|---|
| Win rate | 49.40% | 50.38% | 50.55% | >=60% (preferred >=65%) | Fail |
| Executable fills/day | 1.98 | 2.30 | 2.15 | >=3 | Fail |
| Profit factor | 1.22 | 1.28 | 1.27 | >=1.50 | Fail |
| Net R | +36.84 | +52.76 | +48.88 | Positive | Pass |
| Equity DD | 4.05% | 3.66% | 4.00% | <=10% | Pass |
| Ex Dec Net R | +9.14 | +25.55 | +17.37 | Positive | Pass |

The eight months were already inspected and are development data. The original SQLite archive was unavailable for optional wider-period tests. No unseen validation claim is made.
