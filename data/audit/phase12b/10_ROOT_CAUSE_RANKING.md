# Root-cause ranking

All rows are historical associations, not proven causes. Proposed action is **no new gate**.

| Rank | Observable mechanism | Before entry | Affected | Winners affected | Losses affected | Net R | Avg R | Negative months | Wilson 95% loss rate | Missing/coverage | Prior test | Independent? |
|---|---|---|---:|---:|---:|---:|---:|---:|---|---|---|---|
| 1 | P1_LONDON_MID: P1 and 09:30-12:00 UTC | YES | 47 | 15 | 32 | -13.88 | -0.2953 | 6/8 | 0.538–0.796 | 342/342 | YES | NO; same development data |
| 2 | HIGH_COST_RISK: known round-trip stress cost / initial risk >= 0.12 | YES | 77 | 33 | 44 | -3.39 | -0.044 | 2/6 | 0.460–0.676 | 342/342 | RELATED_VARIANTS | NO; same development data |
| 3 | M5_COMPRESSION: last 3 completed M5 mean range < 0.70 x prior 12 completed M5 mean range | YES | 30 | 10 | 20 | -7.58 | -0.2527 | 4/8 | 0.488–0.808 | 342/342 | RELATED_VARIANTS | NO; same development data |
| 4 | H1_OPPOSED: last three confirmed H1 closes net against trade direction | YES | 126 | 57 | 69 | +1.71 | 0.0136 | 5/8 | 0.461–0.632 | 342/342 | YES | NO; same development data |
| 5 | M5_EXTENDED: latest completed M5 range >= 1.50 x 14-bar M5 ATR | YES | 60 | 31 | 29 | +9.34 | 0.1557 | 3/8 | 0.362–0.607 | 342/342 | RELATED_VARIANTS | NO; same development data |
| 6 | RANGE_EXTREME: entry direction near outer 20% of prior observed 60-minute range | YES | 49 | 20 | 29 | -5.14 | -0.1049 | 5/8 | 0.452–0.718 | 342/342 | RELATED_VARIANTS | NO; same development data |
| 7 | NARROW_STOP: entry-stop distance < 1.0 x completed M5 ATR | YES | 17 | 6 | 11 | -3.59 | -0.2112 | 3/5 | 0.413–0.827 | 342/342 | YES | NO; same development data |
| 8 | LOW_VOL_M5_RANK: completed M5 ATR rank < 0.33 against prior 100 completed M5 ATRs | YES | 75 | 34 | 41 | +0.92 | 0.0123 | 4/8 | 0.434–0.654 | 342/342 | YES | NO; same development data |

Post-entry low MFE is the largest observed loss description, but cannot be an entry signal. H1 label and cost-flip defects are implementation defects. The underlying market cause for individual losses remains unknown without independent order-book/quote evidence or a distinct validated pre-entry discriminator.
