# Statistical validation

Eight previously inspected development months; 170 paired eligible trading days. 4,000 paired day bootstrap replicates, fixed seed 101127. Benjamini–Hochberg adjustment across the tested nonbaseline arms. Confidence intervals are percentile bootstrap for total Net R difference and Wilson for win rate. These intervals do not establish unseen validation.

| Arm | ΔR vs B0 | 95% paired CI | p | BH p | WR 95% CI | Ex Dec R |
|---|---:|---:|---:|---:|---:|---:|
| E00 | +0.00 | [+0.00, +0.00] | 1.0000 | 1.0000 | [44.10%, 54.73%] | +9.14 |
| E01 | +15.92 | [-6.22, +38.03] | 0.1550 | 0.2436 | [45.45%, 55.31%] | +25.55 |
| E02 | +12.04 | [-1.04, +26.23] | 0.0750 | 0.1439 | [45.45%, 55.64%] | +17.37 |
| E03 | +4.07 | [-14.71, +21.62] | 0.6485 | 0.7133 | [44.20%, 54.43%] | +17.51 |
| E04 | -33.22 | [-68.88, +2.86] | 0.0675 | 0.1439 | [35.59%, 57.90%] | +4.33 |
| E05 | -16.51 | [-41.86, +8.81] | 0.1900 | 0.2463 | [41.84%, 54.18%] | +8.76 |
| E06 | -36.84 | [-77.53, +2.05] | 0.0700 | 0.1439 | [0.00%, 0.00%] | +0.00 |
| E07 | +0.00 | [+0.00, +0.00] | 1.0000 | 1.0000 | [44.10%, 54.73%] | +9.14 |
| E08 | +12.04 | [-1.70, +26.10] | 0.0785 | 0.1439 | [45.45%, 55.64%] | +17.37 |
| E09 | -35.74 | [-75.51, +0.84] | 0.0550 | 0.1439 | [31.71%, 59.93%] | +0.81 |
| E10 | -35.74 | [-73.65, +0.38] | 0.0510 | 0.1439 | [31.71%, 59.93%] | +0.81 |
| E11 | -24.04 | [-62.02, +13.19] | 0.2015 | 0.2463 | [41.72%, 65.99%] | +8.89 |

Month leave-one-out values are in `statistical-results.csv`. Adjustment controls the current tested family only; earlier Phase 10B experiments and repeated researcher inspection make all p values exploratory.
