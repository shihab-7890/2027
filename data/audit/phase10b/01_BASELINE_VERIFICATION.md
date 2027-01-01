# Phase 10B — Baseline Verification & Data Integrity Audit

**Project:** Finage Desk  
**Instrument / Mode:** `XAUUSD` | `SCALP`  
**Frozen Baseline:** `V4_5_COMPOUNDER` (`B0`)  
**Cost Model:** `ZERO_COST` (raw OHLC, zero spread, zero commission, zero slippage)  
**Generated At:** `2026-12-31T15:55:35.042Z`  
**Production Code Modified:** `false` (`src/core/*`, UI, risk limits, database untouched)  
**Isolated Research Core:** `/tmp/p10b_core/` (read-only hooks + experiment toggles)

---

## 1. Raw Data & Causal Integrity Verification

- **Raw 1-minute candle archive:** `332,703` real bars across 4 continuous segments with 24-day warmups (`SEG_2025_JAN_FEB` = 42 days, `SEG_2026_JAN_APR` = 86 days, `SEG_2026_AUG` = 21 days, `SEG_2026_DEC` = 21 days).
- **Archive SHA-256:** `321c6cf67f9069d617472ff498224846a827031f6925f0b706a3d4f8676ffe80`
- **Forward reserve cutoff:** Strictly `< 2026-12-30T00:00:00.000Z` (`0` post-cutoff bars loaded or inspected).
- **Causal closed-bar logic:** Uses Phase 10A verified `findLastClosedBarIdxCausal()` so every indicator, structure state, and entry decision uses strictly closed historical bars available at the decision timestamp.
- **Data quality flags in `B0` executed trades (`n=336`):**
  - `sameBarAmbiguity = YES`: `4 / 336` (`1.19%`)
  - `missingBarsInHold > 0`: `56 / 336` (`16.67%`)
- **Data quality flags in rejected candidates (`n=550`):**
  - `sameBarAmbiguity = YES`: `0 / 550`
  - `UNAVAILABLE` (`EXCESSIVE_OPEN_GAP`): `75 / 550` (`475 / 550` cleanly reconstructable)
- **Data quality flags in pending & overlapping (`n=200`):**
  - `sameBarAmbiguity = YES`: `0 / 200`
  - `R10` (`PENDING_REVIEW`): `120 / 136` reconstructable (`16` `UNAVAILABLE`)
  - `R11` (`OVERLAP_INFO`): `57 / 64` reconstructable (`7` `UNAVAILABLE`)
- **22 non-target historical months:** `UNVERIFIED_SQLITE_MISSING` (`data/phase02b-candles.sqlite` is absent in this environment). All Phase 10B conclusions strictly apply to the verified 8-month / 170-day archive.

---

## 2. Accounting Reconciliation Correction

Prior summary notes referenced `204` calendar dates and `400` total signal fills. Phase 10B enforces exact session-day, non-overlapping execution accounting:

- **Eligible session days:** **`170`** (NOT `204` calendar dates)
- **Approved / non-overlapping / executed trades:** **`336`** (NOT `400`; `64` overlapping signals are excluded from usable approvals)

---

## 3. Exact `B0_BASELINE` Reconciliation (Zero Cost)

| Metric | Value | Note |
| :--- | ---: | :--- |
| Eligible Session Days | `170` | 8 target months |
| Detected Opportunities | `1,086` | `550` rejected + `536` generated |
| Rejected Candidates | `550` | `550 / 550` exact ID match to prior `07_REJECTED_OPPORTUNITIES.csv` |
| Generated Signals | `536` | `136` pending + `64` overlapping + `336` approved/executed |
| Pending (`R10`, `PENDING_REVIEW`) | `136` | Grade `A`: 86, `B`: 49, `A+`: 1 |
| Overlapping (`R11`, `OVERLAP_INFO`) | `64` | Grade `A+`: 64 |
| Executed Trades | `336` | `166` W / `169` L / `1` BE |
| Win Rate | **`49.40%`** | 95% Wilson CI: `[44.10%, 54.73%]` |
| Full TP Rate | `49.11%` | `165` TP, `167` SL, `3` ROLLOVER_FLAT, `1` WEEKEND_FLAT |
| Profit Factor | **`1.22`** | Zero trading costs |
| Net Result | **`+36.84R`** | Expectancy: **`+0.1096R / trade`** |
| Max Drawdown | **`16.42R`** | `4.05%` equity DD; max consecutive losses: `11` |
| Excluding Dec 2026 | **`+9.14R`** | `288` trades, `45.83%` WR, `PF 1.06` |
| Positive Months | `6 / 8` | Losses in `2025-02` (`-9.13R`) and `2026-04` (`-7.65R`) |
| Avg Executed / Day | **`1.98`** | `55` days (`32.4%`) with 3–5 trades; `70` days (`41.2%`) `<3` generated; `22` days `0` exec |

---

## 4. Monthly Baseline Funnel (`02_COMPLETE_OPPORTUNITY_FUNNEL.csv`)

| Month | Days | Detected | Rejected | Generated | Pending | Overlap | Executed | W / L / BE | WR% | PF | Net R | Max DD R | Days Gen<3 | Days Exec=0 | Days 3–5 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `2025-01` | 22 | 156 | 90 | 66 | 17 | 7 | 42 | 20 / 22 / 0 | 47.62% | 1.13 | `+2.75R` | 4.26R | 12 | 0 | 4 |
| `2025-02` | 20 | 108 | 50 | 58 | 16 | 6 | 36 | 12 / 24 / 0 | 33.33% | 0.62 | `-9.13R` | 12.14R | 8 | 3 | 6 |
| `2026-01` | 22 | 152 | 87 | 65 | 19 | 7 | 39 | 21 / 18 / 0 | 53.85% | 1.47 | `+8.48R` | 5.02R | 11 | 6 | 6 |
| `2026-02` | 20 | 133 | 66 | 67 | 13 | 7 | 47 | 22 / 24 / 1 | 46.81% | 1.20 | `+4.63R` | 6.03R | 6 | 2 | 10 |
| `2026-03` | 22 | 127 | 58 | 69 | 28 | 6 | 35 | 16 / 19 / 0 | 45.71% | 1.03 | `+0.55R` | 11.02R | 9 | 4 | 3 |
| `2026-04` | 22 | 125 | 64 | 61 | 16 | 8 | 37 | 13 / 24 / 0 | 35.14% | 0.68 | `-7.65R` | 12.51R | 11 | 3 | 5 |
| `2026-08` | 21 | 143 | 69 | 74 | 10 | 12 | 52 | 28 / 24 / 0 | 53.85% | 1.40 | `+9.51R` | 5.89R | 7 | 1 | 11 |
| `2026-12` | 21 | 142 | 66 | 76 | 17 | 11 | 48 | 34 / 14 / 0 | 70.83% | 2.98 | `+27.70R` | 5.00R | 6 | 3 | 10 |
| **TOTAL** | **170** | **1,086** | **550** | **536** | **136** | **64** | **336** | **166 / 169 / 1** | **49.40%** | **1.22** | **`+36.84R`** | **16.42R** | **70** | **22** | **55** |

**Concentration Risk Note:** December 2026 alone generated **`+27.70R` (`75.2%` of total `+36.84R`)** at `70.83%` WR. Removing Dec 2026 drops the 7-month baseline to **`45.83%` WR, `PF 1.06`, `+9.14R`**.

---

## 5. Verdict on Baseline Reconciliation

**VERIFIED (`100.00%` exact match).** All 1,086 detected opportunities, 550 rejected IDs, 136 pending setups, 64 overlapping setups, and 336 executed trades reconcile identically to the frozen zero-cost baseline before any counterfactual rule toggle is applied.
