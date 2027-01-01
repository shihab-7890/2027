# PHASE 10A — Corrected Trader Diagnosis (Zero-Cost, Causal Decision-Time Evidence Only)

**Strategy:** `V4_5_COMPOUNDER` (`B0`, actual browser default)  
**Verified Sample:** All **8 target months** (`2025-01`, `2025-02`, `2026-01`, `2026-02`, `2026-03`, `2026-04`, `2026-08`, `2026-12`) — **`204` trading days, `536` signals, `400` approved, `336` executed trades** (`166W / 169L / 1BE`, **`49.40%` WR**, 95% CI `[44.10%, 54.73%]`, **`+36.84R`**, **`PF 1.22`**, **`+0.1096R/trade`**).  
**Trade Parity vs Prior 8-Month Diagnosis:** **100.0% identical** (`0` wins/losses added or removed, `0` entry/SL/TP changes).  
**Unverified Scope:** Remaining 22 non-target months require `data/phase02b-candles.sqlite` (absent in this sandbox) and are marked `UNVERIFIED_SQLITE_MISSING`. No future-leaked fields are used in any conclusion below.

---

## Verified Monthly Performance Table (All 8 Target Months)

| Month | Days | Signals | Approved | Exec `n` | W / L / BE | WR % | PF | Net R | Exp R | Max DD (R) | Max CL | P1 WR (`n`) | P3 WR (`n`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `2025-01` | 27 | 66 | 49 | 42 | 20 / 22 / 0 | 47.62% | 1.13 | +2.75R | +0.0655 | 4.26R | 4 | 51.85% (27) | 40.00% (15) |
| `2025-02` | 24 | 58 | 42 | 36 | 12 / 24 / 0 | **33.33%** | **0.62** | **-9.13R** | -0.2536 | 12.14R | 8 | 42.11% (19) | **23.53% (17)** |
| `2026-01` | 26 | 65 | 46 | 39 | 21 / 18 / 0 | 53.85% | 1.47 | +8.48R | +0.2174 | 5.02R | 3 | 45.00% (20) | 63.16% (19) |
| `2026-02` | 23 | 67 | 54 | 47 | 22 / 24 / 1 | 46.81% | 1.20 | +4.63R | +0.0985 | 6.03R | 5 | 43.48% (23) | 50.00% (24) |
| `2026-03` | 27 | 69 | 41 | 35 | 16 / 19 / 0 | 45.71% | 1.03 | +0.55R | +0.0157 | 11.02R | 11 | 62.50% (16) | 31.58% (19) |
| `2026-04` | 26 | 61 | 45 | 37 | 13 / 24 / 0 | **35.14%** | **0.68** | **-7.65R** | -0.2068 | 12.51R | 9 | **33.33% (21)** | 37.50% (16) |
| `2026-08` | 26 | 74 | 64 | 52 | 28 / 24 / 0 | 53.85% | 1.40 | +9.51R | +0.1829 | 5.89R | 5 | 57.14% (28) | 50.00% (24) |
| `2026-12` | 25 | 76 | 59 | 48 | 34 / 14 / 0 | **70.83%** | **2.98** | **+27.70R** | +0.5771 | 5.00R | 5 | 69.44% (36) | 75.00% (12) |
| **8M Total** | **204** | **536** | **400** | **336** | **166 / 169 / 1** | **49.40%** | **1.22** | **+36.84R** | **+0.1096** | — | — | **52.11% (190)** | **45.89% (146)** |

*Note on playbook names:* `P1` = `TREND_VALUE_PULLBACK`, `P3` = `RANGE_SWEEP_REVERSION`.

---

## Explicit Answers to All 10 Section 9 Questions

### 1. Why did `2025-02` perform badly?
- **Headline:** `36` executed trades, `12W / 24L / 0BE`, **`33.33%` WR**, **`PF 0.62`**, **`-9.13R`**, max DD `12.14R`, max consecutive losses `8`.
- **Where the damage came from:** **`P3` (`RANGE_SWEEP_REVERSION`) collapsed to `4W / 13L` (`23.53%` WR, `-8.13R`, `PF 0.37`)**, accounting for **`89.0%` of the month's net loss**! Specifically, **`P3 LONG` went `1W / 9L` (`10.00%` WR, `-7.81R`, `PF 0.13`)**, while `P3 SHORT` was nearly flat (`3W / 4L`, `-0.32R`). `P1` was almost breakeven (`8W / 11L`, `42.11%`, `-1.00R`).
- **Direction & corrected H1 alignment:** Both directions failed (`LONG 8/24 = 33.33%, -6.16R`; `SHORT 4/12 = 33.33%, -2.97R`). Under **strictly causal** `H1`: `WITH` went `5/18` (`27.78%, -7.02R`), `CONSOLIDATION` went `4/15` (`26.67%, -5.86R`), and `AGAINST` went `3/3` (`100.00%, +3.75R` — tiny `n=3`).
- **Statistical check:** vs the other 7 months (`154/300 = 51.33%`), `2025-02` is `-18.00pp` (`z = -2.041, p = 0.0412`) — a real bad-month tail exacerbated by `P3 LONG` sweep failures, not a single broken indicator.

### 2. Why did `2026-04` perform badly?
- **Headline:** `37` executed trades, `13W / 24L / 0BE`, **`35.14%` WR**, **`PF 0.68`**, **`-7.65R`**, max DD `12.51R`, max consecutive losses `9`.
- **Unlike `2025-02`, BOTH playbooks lost — led by `P1`:** `P1` (`TREND_VALUE_PULLBACK`) fell to **`7W / 14L` (`33.33%` WR, `-5.05R`, `PF 0.63`)**, while `P3` went `6W / 10L` (`37.50%`, `-2.60R`, `PF 0.74`).
- **Worst cluster:** `P1 SHORT` went `4W / 10L` (`28.57%`, `-5.14R`, `PF 0.49`) and `P1` with **`H1=AGAINST` went `0W / 4L` (`0.00%`, `-4.00R`)**. Across *all* `2026-04` trades, corrected **`H1=AGAINST` went `0W / 6L` (`0.00%`, `-6.00R`)** — the exact opposite of `2025-02`! `H1=WITH` was nearly flat (`7/16 = 43.75%, -0.03R`).
- **Statistical check:** vs the other 7 months (`153/299 = 51.17%`), `2026-04` is `-16.04pp` (`z = -1.840, p = 0.0657`) — borderline sampling variation combined with broad execution losses.

### 3. Why did `2026-12` perform exceptionally well?
- **Headline:** `48` executed trades, `34W / 14L / 0BE`, **`70.83%` WR**, **`PF 2.98`**, **`+27.70R`**, max DD only `5.00R` (generating **`75.2%`** of the entire 8-month net R!).
- **Broad-based win across every dimension simultaneously:**
  - Playbooks: `P1 25/36` (`69.44%, +19.43R, PF 2.77`), `P3 9/12` (`75.00%, +8.27R, PF 3.76`)
  - Directions: `LONG 18/26` (`69.23%, +14.41R`), `SHORT 16/22` (`72.73%, +13.29R`)
  - Engine Regimes: `CLEAN_RANGE 9/12` (`75.00%`), `TREND_BEAR 15/21` (`71.43%`), `TREND_BULL 10/15` (`66.67%`)
  - Corrected `H1` alignment: **`WITH 13/15` (`86.67%, +13.84R, PF 7.92`)**, `AGAINST 8/10` (`80.00%, +7.99R, PF 5.00`), `CONSOL 13/23` (`56.52%, +5.87R, PF 1.59`).
- **Statistical check:** vs the other 7 months (`132/288 = 45.83%`), `2026-12` is **`+25.00pp` (`z = +3.207, p = 0.0013`)** — a genuine favorable market-condition outlier in the 8-month sample. It must **not** be treated as `B0`'s baseline expectancy.

### 4. What actually happened to `P1` (`TREND_VALUE_PULLBACK`) in `2026-04`?
- **`21` executed trades: `7W / 14L`, `33.33%` WR, `-5.05R`, `PF 0.63`.**
- Split by direction: `LONG` was flat (`3W / 4L`, `42.86%`, `+0.09R`, `PF 1.02`), whereas **`SHORT` drove `100%` of the loss** (`4W / 10L`, `28.57%`, **`-5.14R`**, `PF 0.49`).
- Split by corrected `H1` alignment: **`AGAINST 0W / 4L` (`0.00%, -4.00R`)**, `WITH 3W / 6L` (`33.33%, -2.12R`), `CONSOLIDATION 4W / 4L` (`50.00%, +1.07R`).
- Split by conviction: `<90` went `2W / 8L` (`20.00%, -5.53R`), while `>=90` went `5W / 6L` (`45.45%, +0.48R`) — reversing the aggregate pattern.

### 5. What actually happened to `P3` (`RANGE_SWEEP_REVERSION`) in `2025-02`?
- **`17` executed trades: `4W / 13L`, `23.53%` WR, `-8.13R`, `PF 0.37`** (worst single playbook-month in the 8-month sample).
- **`P3 LONG` failed catastrophically:** `1W / 9L` (`10.00%` WR, **`-7.81R`**, `PF 0.13`), while `P3 SHORT` was nearly flat (`3W / 4L`, `42.86%`, `-0.32R`).
- Corrected `H1` alignment: `WITH` went `1W / 7L` (`12.50%, -5.85R`), `CONSOLIDATION` went `2W / 6L` (`25.00%, -3.56R`), `AGAINST` went `1W / 0L` (`+1.28R`, `n=1`).
- Corrected `M15` alignment: `AGAINST 1/6` (`16.67%, -3.81R`), `CONSOLIDATION 1/5` (`20.00%, -2.75R`), `WITH 2/6` (`33.33%, -1.57R`).
- Across all 8 verified months, `P3` (`n=146`) earned **`45.89%` WR (`67W / 78L / 1BE`, `+4.99R`, `PF 1.06`)**, barely above zero-cost breakeven — **but note that in the 8 verified months `P3 LONG` (`44.44%, -0.33R`) actually lagged `P3 SHORT` (`47.69%, +5.32R`)**, reversing the old 30-month claim on this 8m slice!

### 6. Does conviction score `90+` beat `<90` on `P1` (and overall)?
- **No — conviction is flat/uninformative across all 8 verified months:**
  - **All trades:** `>=90` (`n=141`): `50.35%` (`+18.63R`, `PF 1.27`) vs `<90` (`n=195`): `48.72%` (`+18.21R`, `PF 1.18`). *(Every executed trade scored `>=80`.)*
  - **`P1` only:** `>=90` (`n=91`): `50.55%` (`46/91, +12.11R, PF 1.28`) vs `<90` (`n=99`): `53.54%` (`53/99, +19.74R, PF 1.43`). Difference = `-2.99pp` (**`z = -0.412, p = 0.6806` — pure noise!**).
  - **Crucial month-by-month check on `P1`:** **`>=90` actually BEAT `<90` in `5 of 8` months** (`2025-02`: `45.5% vs 37.5%`, `2026-02`: `46.2% vs 40.0%`, `2026-03`: `63.6% vs 60.0%`, `2026-04`: `45.5% vs 20.0%`, `2026-12`: `71.4% vs 68.2%`). Virtually the entire `<90` advantage came from **one single month (`2025-01`: `1/7 = 14.29%` vs `13/20 = 65.00%`)**.
  - **`P3` only:** `>=90` (`n=50`): `50.00%` (`+6.52R`, `PF 1.26`) vs `<90` (`n=96`): `43.75%` (`-1.53R`, `PF 0.97`) (`+6.25pp`, `z = 0.719, p = 0.4720` — also noise).
- **Verified structural defect:** On **every single `P1` trade (`190 / 190`)**, **`55 / 100` score points are hard-coded constants** (`p1Mtf = 30`, `p3Trap = 15`, `p5Target = 10` — zero variance!). That remains 100% true regardless of look-ahead fixes.

### 7. What is the **corrected** `H1` alignment breakdown (`AGAINST` vs `CONSOLIDATION` vs `WITH`)?
| Scope | `old_h1Alignment` (BUGGY — leaked future H1 bar) | **Corrected `h1Alignment` (CAUSAL)** | Key Shift |
|---|---|---|---|
| **All 8m (`n=336`)** | `AGAINST`: `54.72%` (`29/53`, `+11.73R`, `PF 1.49`)<br>`CONSOL`: `51.03%` (`74/145`, `+20.86R`, `PF 1.29`)<br>`WITH`: `45.65%` (`63/138`, `+4.25R`, `PF 1.06`) | **`AGAINST`: `54.69%`** (`35/64`, `+14.62R`, `PF 1.50`)<br>**`CONSOL`: `48.57%`** (`68/140`, `+12.15R`, `PF 1.17`)<br>**`WITH`: `47.73%`** (`63/132`, `+10.07R`, `PF 1.15`) | Gap `AGAINST - WITH` **shrank from `+9.06pp` (`p=0.2616`) to `+6.96pp` (`z=0.914, p=0.3608`)** — **NOT statistically significant.** |
| **`P1` (`n=190`)** | `AGAINST`: `58.06%` (`18/31`, `+9.11R`)<br>`CONSOL`: `55.26%` (`42/76`, `+17.67R`)<br>`WITH`: `46.99%` (`39/83`, `+5.07R`) | **`AGAINST`: `55.88%`** (`19/34`, `+8.34R`, `PF 1.56`)<br>**`CONSOL`: `54.67%`** (`41/75`, `+16.58R`, `PF 1.49`)<br>**`WITH`: `48.15%`** (`39/81`, `+6.93R`, `PF 1.17`) | Gap narrowed from `+11.07pp` to **`+7.73pp` (`p=0.4491`)**. |
| **`P3` (`n=146`)** | `AGAINST`: `50.00%` (`11/22`, `+2.62R`)<br>`CONSOL`: `46.38%` (`32/69`, `+3.19R`)<br>`WITH`: `43.64%` (`24/55`, `-0.82R`, `PF 0.97`) | **`AGAINST`: `53.33%`** (`16/30`, `+6.28R`, `PF 1.45`)<br>**`WITH`: `47.06%`** (`24/51`, `+3.14R`, `PF 1.12`)<br>**`CONSOL`: `41.54%`** (`27/65`, `-4.43R`, `PF 0.88`) | **Monotonic order BROKE!** `WITH` flipped from negative (`-0.82R`) to **positive (`+3.14R`, `PF 1.12`)**, beating `CONSOLIDATION` (`41.54%`). |

- **`47 / 336` (`14.0%`)** of trades changed their `H1` alignment label after removing the future bar leak.
  - Most damaging transition: `WITH -> CONSOLIDATION` (`n=17`): **`35.29%` (`6/17`, `-3.50R`)** — the old bug wrongly blamed `H1=WITH` for 11 losses that actually occurred during `H1=CONSOLIDATION`!
  - `CONSOLIDATION -> WITH` (`n=11`): `54.55%` (`6/11`, `+2.32R`).
  - `CONSOLIDATION -> AGAINST` (`n=15`): `53.33%` (`8/15`, `+3.30R`).
  - `AGAINST -> CONSOLIDATION` (`n=4`): `50.00%` (`2/4`, `+0.41R`).
- **Corrected `M15` alignment (`28 / 336` labels changed):**
  - `CONSOLIDATION` (`n=120`): `55.00%` (`+28.89R`, `PF 1.55`) vs `WITH` (`n=152`): `48.03%` (`+11.96R`, `PF 1.15`) vs `AGAINST` (`n=64`): `42.19%` (`-4.01R`, `PF 0.89`) — `CONSOL` vs `AGAINST` is `z = 1.656, p = 0.0978` (suggestive only, not significant).
- **Corrected `H1` BOS/CHoCH:** `BULL_BOS` (`27`): `44.44%` (`+0.34R`); `BEAR_BOS` (`11`): `45.45%` (`-0.01R`); `NONE` (`298`): `50.00%` (`+36.51R`). `BULL_CHOCH` (`22`): `54.55%` (`+5.32R`); `BEAR_CHOCH` (`7`): `57.14%` (`+2.27R`).

### 8. Other Key Causal Dimensions (Session, Entry Zone, Actual Engine Regime, Opposing Space)
- **Entry Zone (causal dealing range):** `DISCOUNT` (`113`): `50.44%` (`+14.72R`, `PF 1.27`); `PREMIUM` (`131`): `50.38%` (`+17.13R`, `PF 1.26`); `MID_RANGE_EQ` (`92`): `46.74%` (`+4.99R`, `PF 1.10`). Inside `P1`, `DISCOUNT` (`36`) hit `61.11%` (`+13.30R`, `PF 1.95`) vs `MID_RANGE_EQ` (`91`) `47.25%` (`+5.99R`) — `z = 1.408, p = 0.1591` (not significant).
- **Actual Engine `htfBias` / `executionRegime`:** `TREND_BULL` (`117`): `52.14%` (`+20.00R`, `PF 1.36`); `TREND_BEAR` (`73`): `52.05%` (`+11.85R`, `PF 1.35`); `CLEAN_RANGE` (`146`): `45.89%` (`+4.99R`, `PF 1.06`).
- **Session:** `ASIAN` (`27`): `59.26%` (`+8.76R`); `NY_OPEN_OVERLAP` (`110`): `52.73%` (`+19.78R`); `LONDON_OPEN` (`83`): `50.60%` (`+11.55R`); `LONDON_MID` (`95`): `43.16%` (`-3.00R`); `NY_LATE` (`21`): `42.86%` (`-0.25R`).
- **Opposing Space Status:** `MAPPED` (`315`): `49.84%` (`+38.22R`, `PF 1.25`); `UNMAPPED` (`21`): `42.86%` (`-1.38R`, `PF 0.88`).

### 9. Which Previous Diagnosis Conclusions Remain Valid vs Which Changed / Must Be Rejected?
| Previous Claim (`13_FINAL_TRADER_DIAGNOSIS.md`) | Phase 10A Verdict | Exact Reason |
|---|---|---|
| Core `B0` WR / Net R / PF (`336` 8m: `49.40%`, `+36.84R`, `PF 1.22`; `1,298` 30m: `47.69%`, `+84.34R`, `PF 1.12`) | **VALID (8m verified)** / **30m unverified here** | Production engine is causal; `336/336` 8m trades match entry/SL/TP/outcome identically. |
| `60–65%` WR cannot be reached by tuning `B0`'s current indicators/thresholds | **VALID** | Even at zero cost, `B0` is `49.40%` WR in 8m (`PF 1.22`); no causal feature clears `60%` reliably. |
| `P1` hardcodes `55/100` constant conviction points (`30+15+10`) | **VALID** | Verified across all `190/190` causal `P1` rows (`p1Mtf=30, p3Trap=15, p5Target=10`). |
| `2026-12` (`70.83%`) was a broad outlier, `2025-02` (`33.33%`) & `2026-04` (`35.14%`) were drawdown months | **VALID** | Unchanged trade outcomes (`p=0.0013` for `2026-12` vs other 7m). |
| **Causal `H1=AGAINST` beats `H1=WITH` monotonically in BOTH `P1` and `P3` (`p = 0.0395` on 30m)** | **CHANGED / MUST NOT BE ACCEPTED AS PROVEN** | `311/336` rows leaked future H1 bar; `47/336` `H1` alignment labels changed. In 8m causal data: gap narrowed (`+9.06pp → +6.96pp`, **`p=0.3608` NS**), **`P3` monotonic order BROKE** (`WITH` flipped `-0.82R → +3.14R` and beat `CONSOL`), and **`2026-04` went `0/6` on `H1=AGAINST`**. Full 30m SQLite replay is required before accepting or rejecting the 30m `H1` claim. |
| **`P1 <90` consistently beats `P1 >=90` across months** | **WEAKENED / NOT ROBUST** | On 8m, diff is only `-2.99pp` (`p=0.6806`), and **`>=90` beat `<90` in `5/8` months** (entire gap driven by `2025-01`). |
| **`P3 SHORT` persistently lagged `P3 LONG`** | **MIXED (not seen in 8m)** | On the 8 verified months, `P3 SHORT` (`47.69%, +5.32R`) beat `P3 LONG` (`44.44%, -0.33R`). Needs full 30m verification. |
| **All `1,298` trades / `04_PRE_ENTRY_MARKET_CONTEXT.csv` had "no lookahead"** | **REJECTED (reporting layer)** | **`BUG-01` leaked future HTF bars in `336/336` (`100%`) of 8m diagnostic rows.** Only the *production engine* was free of lookahead; the *diagnostic CSV context* was not! |

### 10. Honest Trader Verdict on What Actually Prevents `60–65%` Accuracy
- **It is NOT a future-candle bug in the trading engine.** Removing `BUG-01` changed **zero** trades and **zero** dollars/R.
- **`V4_5_COMPOUNDER` (`B0`) genuinely produces `~49.4%` WR (`PF 1.22`) in these 8 verified months at zero cost** (and `~47.7%` previously reported across 30m), with wide month-to-month swings (`33.3%` to `70.8%`).
- **Two structural limitations dominate:** (1) thin base directional edge of `5m` single-instrument OHLC triggers (`~48–50%` at `1.25R` TP), and (2) an uninformative conviction gate where `55/100` `P1` points are constants.
- **No single pre-entry causal label (`H1`, `M15`, dealing range, session, conviction) delivers a statistically significant, stable `60%+` filter.** Do **not** start a filter-tuning loop based on the old leaked `H1` report.
