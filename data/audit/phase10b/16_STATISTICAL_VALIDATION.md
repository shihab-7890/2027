# Phase 10B — Statistical Validation & Multiple-Testing Discipline

**Sample:** `170` eligible UTC session days (`8` target months; `22` non-target months = `UNVERIFIED_SQLITE_MISSING`)  
**Total Unique Experiments:** `33` (`B0_BASELINE` + `11` single-rule `R01..R11` + `15` non-baseline `{A,B,C,D}` combinations + `6` diagnostic groups `G1..G6`; `ABCD_1111` is identical to `B0_BASELINE`)  
**Multiple-Testing Family:** `32` non-baseline counterfactual runs adjusted via Benjamini-Hochberg FDR (`bhAdjP`).  
**Bootstrap Procedure:** `2,000` paired trading-day block bootstrap resamples of daily Net R differences vs `B0_BASELINE` (preserving intra-day serial/cluster correlation).

---

## 1. Headline Finding

> **ZERO out of 32 counterfactual experiments survive statistical validation.**  
> Every single experiment achieves **`bhAdjP = 1.000`** after Benjamini-Hochberg FDR correction. Even before FDR adjustment, **no experiment reaches raw `p < 0.05`**.

---

## 2. Top-Line Confidence Intervals (`B0` and Key Variants)

| Experiment | Trades | WR% | 95% Wilson CI (WR%) | Net R | ΔR vs B0 | 95% Boot CI (ΔR) | Raw Boot `p` | BH-FDR `p` | Ex-Dec Net R | LOMO Net R Range | Verdict |
| :--- | ---: | ---: | :---: | ---: | ---: | :---: | ---: | ---: | ---: | :---: | :--- |
| `B0_BASELINE` | 336 | 49.40% | `[44.10%, 54.73%]` | `+36.84R` | `0.00R` | `[0.00, 0.00]` | 1.000 | 1.000 | `+9.14R` | `[+9.14, +45.97]` | `KEEP` |
| `R10_ALLOW_PENDING` / `G3` | 391 | 50.38% | `[45.45%, 55.31%]` | `+52.76R` | `+15.92R` | `[-5.97, +37.82]` | **0.158** | **1.000** | `+25.55R` | `[+25.55, +62.36]` | `REJECT` |
| `G1_NO_COOLDOWNS` | 356 | 50.00% | `[44.83%, 55.17%]` | `+43.49R` | `+6.65R` | `[-10.54, +23.10]` | 0.424 | 1.000 | `+14.56R` | `[+14.56, +53.66]` | `REJECT` |
| `G2_NO_PSYCH_GUARDS` | 451 | 49.00% | `[44.42%, 53.60%]` | `+43.26R` | `+6.42R` | `[-17.00, +30.90]` | 0.600 | 1.000 | `+18.63R` | `[+18.63, +54.58]` | `DIAGNOSTIC_ONLY` |
| `R05_NO_POST_LOSS_COOLDOWN` | 352 | 49.72% | `[44.52%, 54.91%]` | `+40.68R` | `+3.84R` | `[-13.11, +19.72]` | 0.607 | 1.000 | `+12.98R` | `[+12.98, +50.85]` | `REJECT` |
| `ABCD_1001` (`STOP+MAG OFF`) | 349 | 49.57% | `[44.36%, 54.79%]` | `+39.66R` | `+2.82R` | `[-12.72, +19.62]` | 0.755 | 1.000 | `+10.52R` | `[+10.52, +46.31]` | `REJECT` |
| `R01_NO_STOP_WIDTH` | 340 | 49.71% | `[44.42%, 54.99%]` | `+38.83R` | `+1.99R` | `[-3.91, +9.23]` | 0.559 | 1.000 | `+11.13R` | `[+11.13, +46.74]` | `REJECT` |
| `R02_NO_ADR_GATE` | 392 | 48.98% | `[44.06%, 53.91%]` | `+37.71R` | `+0.87R` | `[-15.22, +18.28]` | 0.927 | 1.000 | `+11.77R` | `[+11.77, +50.01]` | `REJECT` |
| `R03_NO_OPPOSING_MAGNET` | 344 | 49.13% | `[43.88%, 54.39%]` | `+36.39R` | `-0.45R` | `[-14.10, +15.16]` | 0.931 | 1.000 | `+7.25R` | `[+7.25, +44.26]` | `REJECT` |
| `R08_NO_EMA_CHASE` | 338 | 48.82% | `[43.53%, 54.13%]` | `+32.62R` | `-4.22R` | `[-9.66, 0.00]` | **0.103** | 1.000 | `+8.14R` | `[+8.14, +41.75]` | `REJECT` |
| `R11_ALLOW_OVERLAP` / `G4` | 394 | 47.97% | `[43.08%, 52.90%]` | `+32.49R` | `-4.35R` | `[-22.35, +14.08]` | 0.606 | 1.000 | `+1.04R` | `[+1.04, +47.62]` | `REJECT` |
| `G6_DIAGNOSTIC_UPPER_BOUND` | 955 | 46.49% | `[43.35%, 49.66%]` | `+47.91R` | `+11.07R` | `[-44.55, +65.72]` | 0.678 | 1.000 | `+17.20R` | `[+17.20, +61.86]` | `DIAGNOSTIC_ONLY` |

---

## 3. Why Isolated Rejection Stats Are Misleading (Selection Bias Warning)

A classic pitfall is looking at isolated rejected trades (without chronological slot/cooldown displacement):
- **`R05` (Post-Loss Cooldown):** Appeared strong in isolation (`37` recon, `20W/17L`, `54.05%` WR, `PF 1.77`, `+13.04R`). When actually switched off chronologically in the real engine, it added only `+3.84R` (`p = 0.607`, displaced `5` original winners, introduced `11` new losses).
- **`R08` (EMA20 Chase Gate):** Weakest isolated group (`2W/7L`, `22.22%` WR, `-3.26R`). Chronologically, disabling `D=EMA_CHASE` **reduced Net R in ALL 8 out of 8 `{A,B,C}` twin pairs** — confirming `R08` is genuinely protective even though sample size (`11`) gives `p = 0.103`.
- **`R11` (Overlap Mutex):** Strongly negative in isolation (`22W/35L`, `38.60%` WR, `-5.62R`). Chronologically, disabling it dropped WR to `47.97%`, increased DD to `18.90R`, and crushed ex-Dec Net R from `+9.14R` down to **`+1.04R` (`-8.10R`)**.

---

## 4. Exploratory Lead Assessment: `R10_ALLOW_PENDING`

`R10_ALLOW_PENDING` (identical to `G3_PENDING_RELAXED`) is the strongest unverified exploratory lead:
- **Metrics:** `n=391` (`197W/192L/2BE`), `WR=50.38%` (`+0.98pp`), `PF=1.28`, `netR=+52.76R` (`+15.92R`), `DD=14.86R` (`-1.56R`), `exDec=+25.55R` (`+16.41R`).
- **Why it is STILL `REJECT` (not promoted):**
  1. Raw bootstrap `p = 0.158` (`95% CI: [-5.97R, +37.82R]` crosses zero).
  2. BH-FDR adjusted `p = 1.000`.
  3. Month-by-month win rate vs `B0` is a **coin flip (`4/8` months better, `4/8` months worse)**:
     - Beat `B0`: `2025-02` (`-4.48` vs `-9.13`), `2026-01` (`+19.31` vs `+8.48`), `2026-03` (`+6.82` vs `+0.55`), `2026-08` (`+12.27` vs `+9.51`).
     - Lost to `B0`: `2025-01` (`+0.90` vs `+2.75`), `2026-02` (`+0.33` vs `+4.63`), `2026-04` (`-9.60` vs `-7.65`), `2026-12` (`+27.21` vs `+27.70`).
  4. Upper bound of `R10` Wilson CI is **`55.31%`** — still **4.7 percentage points below** the `60%` target even in the best-case tail.
  5. Displaced `16` original winners (`150` preserved) and added `47` wins vs `44` losses.

---

## 5. Regime & Sub-Period Instability

- **Dec 2026 outlier:** `B0` earned `+27.70R` in Dec 2026 (`70.83%` WR, `PF 2.98`) vs `+9.14R` across the other 7 months (`45.83%` WR, `PF 1.06`).
- **Playbook swings:**
  - `P3` LONG in `2025-02`: `10` trades, `1W / 9L` (`10.00%` WR, `-7.81R`).
  - `P1` SHORT in `2026-04`: `14` trades, `4W / 10L` (`28.57%` WR, `-5.14R`).
  - `P1` SHORT in `2026-12`: `21` trades, `15W / 6L` (`71.43%` WR, `+11.72R`).
- **Distance from target:** Even the upper bound of `B0`'s 95% Wilson CI (`54.73%`) is **`5.27pp` below `60%`** and **`10.27pp` below `65%`**. Sample noise cannot explain the gap between `49.4%` and `60–65%`.
- **Small-sample cautions:** `eqHighs=YES` (`n=16`, `37.5%`), `eqLows=YES` (`n=16`, `31.2%`), `HIGH_ATR_GT_1_65` (`n=8`, `62.5%`), and `R09` (`n=1`) are strictly exploratory and must NOT be turned into production filters.

---

## 6. Statistical Validation Conclusion

No rule toggle or combination of existing `B0` gates yields a statistically reliable improvement, and **`B0` shows zero statistical evidence of a latent `60–65%` win-rate edge inside its current signal universe.**
