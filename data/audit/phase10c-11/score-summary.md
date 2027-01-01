# Unfitted shadow score evaluation

Development data only. Every component was frozen in `02_RESEARCH_RULES_FROZEN.md`; no weights were fitted.

Winner mean score: 10.26; loser/BE mean: 10.32. Pairwise AUC: 0.490; old conviction AUC: 0.510.

| Score bin | Trades | Win rate | Net R |
|---|---:|---:|---:|
| 4–7 | 13 | 46.2% | +0.27 |
| 8–11 | 253 | 48.2% | +18.35 |
| 12–15 | 70 | 54.3% | +18.22 |

| Month | AUC | N |
|---|---:|---:|
| 2025-01 | 0.331 | 42 |
| 2025-02 | 0.595 | 36 |
| 2026-01 | 0.571 | 39 |
| 2026-02 | 0.525 | 47 |
| 2026-03 | 0.342 | 35 |
| 2026-04 | 0.564 | 37 |
| 2026-08 | 0.426 | 52 |
| 2026-12 | 0.558 | 48 |

Score bins are descriptive calibration only. AUC and month stability are evaluated on the same eight inspected months; no independent predictive claim.
