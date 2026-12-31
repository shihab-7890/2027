# PHASE 05 — FINAL REPORT: ACCURACY-FIRST STRATEGY IMPROVEMENT & FINAL VALIDATION

**Date:** 2026-12-30  
**Status:** FINAL PLANNED RESEARCH PHASE — COMPLETE (NO FURTHER SUB-PHASES / NO PARAMETER SWEEPS)  
**Final Classification:** **`D. NO_RELIABLE_IMPROVEMENT`**  
**Unseen Validation Status:** **`PENDING_UNSEEN_VALIDATION`** (for timestamps after `2026-12-30`)  
**Machine-Readable Results:** `data/audit/phase5-results.json`  
**Pre-Registered Rules:** `data/audit/phase5-registry.json`

---

## 1. Executive Summary

Phase 05 implemented and evaluated a strictly pre-registered, leakage-free **Signal Quality Intelligence** layer (`src/core/signal-quality.ts`) and **chronological expanding Empirical-Bayes probability calibrator** (`src/core/probability-calibrator.ts`), wired them as an opt-in experimental profile (`V6_ACCURACY_FIRST`, disabled by default), simplified the UI to two focused tabs (**`Analysis`** and **`Signal History`**), removed synthetic demo fallback, live broker reconciliation, and unnecessary background polling, and tested **`D1`–`D4`** against preserved references **`B0`**, **`B7`**, and **`C1`** across all three transaction-cost presets (`RAW_ECN`, `MODERATE_LIVE`, `FINAGE_STRESS`) on the verified real XAUUSD SQLite archive (`2024`, `2025_H1`, `2026`; **`650` eligible weekdays**).

**Key Verdict:**
- **`D1`** reproduced **`C1`** trade-for-trade across all 3 cost presets (`d1ExactParityWithC1 = true`), proving engineering integrity and zero lookahead.
- **`D2`** (probability + positive-EV admission gate) raised `RAW_ECN` win rate from **`44.1%` → `48.0%`** (`+3.9 pp`), Profit Factor from **`1.08` → `1.28`**, and halved Max Drawdown (**`10.67%` → `5.37%`**), **but** it was **not statistically significant** (`pExpLeZero = 0.5325` vs `C1`), cut signal frequency from **`1.64/d` → `0.39/d`** (`506` zero-signal days), collapsed to **`60` trades (`0.09/d`)** under `MODERATE_LIVE`, and went negative (**`30` cold-start trades, `36.7%` WR, `-5.89R`**) under `FINAGE_STRESS`.
- **`D3`** (playbook × direction shrinkage) underperformed `D2` across all three cost presets.
- **`C2_SHORT_SHADOW`** and **`D4`** (`D2 + C2_SHORT_SHADOW`, strictly quarantined as research-only shadow on previously examined data) stayed net positive across all three cost presets (`D4`: `+74.01R / +35.89R / +15.90R`; `C2_SHORT_SHADOW`: `+43.88R / +33.53R / +27.10R`), yet remained **statistically indistinguishable from `C1`** (`pExpLeZero = 0.130–0.421`) and **cannot be promoted** using the same historical data that suggested the `SHORT`-only filter.
- **No candidate reached `55%`, `60%`, `65%`, or `70%` win rate, `PF >= 2.0`, or `3–5` quality signals/day.**
- **Production default (`PRODUCTION_PROFILES["XAUUSD:SCALP"]` = `V4_MULTI_PLAYBOOK_5M`) and reference strategies (`B0`, `B7`, `C1`) remain untouched.**

---

## 2. Dataset, Integrity & Holdout Disclosure

- **Archive:** `data/phase02b-candles.sqlite` (verified real 1-minute Finage market bars, `0` synthetic demo bars).
- **Instrument Analyzed:** `XAUUSD` only (`938,610` real 1m bars, `2023-12-07..2026-12-29`). `BTCUSD` (`546,746` bars) remains strictly isolated from XAUUSD accuracy research.
- **Evaluation Windows (`650` eligible weekdays):**
  - `2024`: `2024-01-01..2024-12-31` (`24d` indicator warmup loaded causally prior to start)
  - `2025_H1`: `2025-01-01..2025-06-30`
  - `2026`: `2026-01-01..2026-12-29`
- **Explicit Holdout Disclosure:** `2024`, `2025_H1`, and `2026` have **all been previously examined** in Phases 01–04. They are **NOT untouched blind holdouts**. Genuine unseen forward validation begins after `2026-12-30` and is formally classified **`PENDING_UNSEEN_VALIDATION`**.
- **Risk & Cost Parity:** Risk per trade fixed at `0.25%` (`RISK_PCT = 0.25`), `MtdDrawdownLadder` + `HIGH_VOL_A_PLUS` (`0.75x`) weighting preserved verbatim from Phase 04, round-trip costs modeled identically across `RAW_ECN ($0.25)`, `MODERATE_LIVE ($0.40)`, and `FINAGE_STRESS ($0.57)` **counted exactly once**.

---

## 3. Pre-Registered Phase 05 Experiments (`data/audit/phase5-registry.json`)

Registered **before** running any Phase 05 experiment (zero parameter sweeps, zero re-tuning after viewing outcomes):

| ID | Description | Admission Rule | Status |
|---|---|---|---|
| `B0` | `V4_5_COMPOUNDER` (preserved baseline) | Reference unchanged | Frozen |
| `B7` | `V5_MARKET_INTELLIGENCE` (preserved baseline) | Reference unchanged | Frozen |
| `C1` | `C1_SELECTIVE_LIQUIDITY` (preserved Phase 04 leader) | Reference unchanged | Frozen |
| `D1` | `C1` + expanding Empirical-Bayes calibration annotation | None (must match `C1` trade-for-trade) | Tested |
| `D2` | `C1` + probability & EV admission (`globalN >= 30`, `bucketN >= 15`) | Admit if `p_cal >= expandingBaseRate` AND `EV_net > 0` (cold-start passes through) | Tested |
| `D3` | `D2` + `playbook:direction -> playbook -> global` shrinkage (`K=20`) | Same as `D2` | Tested |
| `C2_SHORT_SHADOW` | Fixed independent `BreakoutRetestEngine` `SHORT`-only hypothesis | Research-only shadow | Quarantined |
| `D4` | Best dev (`D2`) + `C2_SHORT_SHADOW` (`maxDaily=4, maxOpen=1`) | Research-only shadow | Quarantined |

Calibration hyperparameters (fixed): `minGlobalHistory = 30`, `minBucketHistory = 15`, `shrinkagePseudocount = 20`, `dampingWeight = 0.5`, `probClamp = [0.15, 0.85]`, strict `exitTimeMs <= decisionTimeMs` outcome flush (zero unresolved trade leakage).

---

## 4. Full Cross-Cost Performance Matrix (`650` Eligible Weekdays)

### 4.1 `RAW_ECN` (`$0.25` Round-Trip)

| Model | Trades | WR% (Wilson 95%) | Gross R | Net R (Unwt) | Net R (Wtd) | Exp/t | PF | MaxDD R (Eq%) | Streak | Sig/d | 0-d | %≥3 | G/R Mo | ex-Dec26 | `p` vs `C1` | `p` vs `B0` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `B0` | 1,145 | 43.6% [40.7–46.5] | +114.01 | +44.06 | +35.99 | +0.031 | 1.07 | 43.51 (10.46%) | 11 | 1.76 | 83 | 22.9% | 14/16 | +12.68 | 0.6500 | 1.0000 |
| `B7` | 1,030 | 44.0% [41.0–47.0] | +112.78 | +49.84 | +34.01 | +0.033 | 1.07 | 41.33 (9.96%) | 10 | 1.59 | 111 | 18.3% | 13/17 | +15.17 | 0.7620 | 0.5210 |
| `C1` | 1,067 | 44.1% [41.2–47.1] | +119.51 | +54.51 | +41.30 | +0.039 | 1.08 | 44.50 (10.67%) | 10 | 1.64 | 99 | 19.4% | 13/17 | +20.07 | 1.0000 | 0.3370 |
| `D1` | 1,067 | 44.1% [41.2–47.1] | +119.51 | +54.51 | +41.30 | +0.039 | 1.08 | 44.50 (10.67%) | 10 | 1.64 | 99 | 19.4% | 13/17 | +20.07 | 1.0000 | 0.3370 |
| `D2` | 254 | 48.0% [42.0–54.2] | +41.91 | +30.08 | +35.53 | +0.140 | 1.28 | 21.97 (5.37%) | 8 | 0.39 | 506 | 4.3% | 7/8 | +14.62 | 0.5325 | 0.5110 |
| `D3` | 306 | 45.8% [40.3–51.4] | +38.65 | +22.91 | +23.48 | +0.077 | 1.15 | 25.92 (6.32%) | 8 | 0.47 | 466 | 4.0% | 9/10 | +1.25 | 0.6820 | 0.6620 |
| `C2_SHORT_SHADOW`* | 457 | 44.4% [39.9–49.0] | +67.13 | +43.88 | +43.88 | +0.096 | 1.17 | 20.62 (5.09%) | 10 | 0.70 | 354 | 5.4% | 19/11 | +46.63 | 0.4205 | 0.3790 |
| `D4`* | 650 | 46.0% [42.2–49.8] | +106.34 | +73.94 | +74.01 | +0.114 | 1.22 | 21.59 (5.32%) | 12 | 1.00 | 296 | 11.2% | 18/12 | +57.12 | 0.1525 | 0.1370 |

### 4.2 `MODERATE_LIVE` (`$0.40` Round-Trip)

| Model | Trades | WR% (Wilson 95%) | Gross R | Net R (Unwt) | Net R (Wtd) | Exp/t | PF | MaxDD R (Eq%) | Streak | Sig/d | 0-d | %≥3 | G/R Mo | ex-Dec26 | `p` vs `C1` | `p` vs `B0` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `B0` | 1,148 | 43.6% [40.7–46.4] | +110.64 | +3.33 | +2.17 | +0.002 | 1.00 | 60.04 (14.06%) | 11 | 1.77 | 83 | 22.9% | 13/17 | -19.53 | 0.7825 | 1.0000 |
| `B7` | 1,031 | 43.9% [40.9–47.0] | +108.81 | +12.38 | +5.30 | +0.005 | 1.01 | 56.05 (13.20%) | 10 | 1.59 | 111 | 18.3% | 12/18 | -12.12 | 0.7530 | 0.3870 |
| `C1` | 1,068 | 44.1% [41.2–47.1] | +115.59 | +16.00 | +11.84 | +0.011 | 1.02 | 57.69 (13.55%) | 10 | 1.64 | 99 | 19.4% | 12/18 | -7.91 | 1.0000 | 0.2065 |
| `D1` | 1,068 | 44.1% [41.2–47.1] | +115.59 | +16.00 | +11.84 | +0.011 | 1.02 | 57.69 (13.55%) | 10 | 1.64 | 99 | 19.4% | 12/18 | -7.91 | 1.0000 | 0.2065 |
| `D2` | 60 | 46.7% [34.6–59.1] | +8.44 | +2.19 | +3.09 | +0.052 | 1.10 | 11.41 (2.82%) | 7 | 0.09 | 615 | 0.8% | 1/3 | -7.08 | 0.5870 | 0.4795 |
| `D3` | 93 | 41.9% [32.4–52.1] | +6.92 | -4.39 | -2.57 | -0.028 | 0.95 | 17.59 (4.32%) | 6 | 0.14 | 592 | 0.5% | 1/5 | -13.93 | 0.6410 | 0.5610 |
| `C2_SHORT_SHADOW`* | 443 | 43.6% [39.0–48.2] | +66.72 | +33.53 | +33.53 | +0.076 | 1.13 | 21.16 (5.23%) | 10 | 0.68 | 362 | 4.8% | 18/12 | +36.79 | 0.2690 | 0.2035 |
| `D4`* | 477 | 44.7% [40.3–49.1] | +79.69 | +42.45 | +35.89 | +0.075 | 1.14 | 24.70 (6.05%) | 9 | 0.73 | 347 | 4.9% | 17/13 | +25.30 | 0.2255 | 0.1640 |

### 4.3 `FINAGE_STRESS` (`$0.57` Round-Trip)

| Model | Trades | WR% (Wilson 95%) | Gross R | Net R (Unwt) | Net R (Wtd) | Exp/t | PF | MaxDD R (Eq%) | Streak | Sig/d | 0-d | %≥3 | G/R Mo | ex-Dec26 | `p` vs `C1` | `p` vs `B0` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `B0` | 1,151 | 43.4% [40.6–46.3] | +106.55 | -39.63 | -29.51 | -0.026 | 0.94 | 74.53 (17.10%) | 11 | 1.77 | 83 | 22.9% | 11/19 | -49.53 | 0.8495 | 1.0000 |
| `B7` | 1,032 | 43.9% [40.9–46.9] | +104.38 | -26.80 | -26.01 | -0.025 | 0.95 | 70.11 (16.18%) | 10 | 1.59 | 111 | 18.3% | 12/18 | -40.92 | 0.8375 | 0.3805 |
| `C1` | 1,069 | 44.0% [41.0–47.0] | +111.23 | -24.25 | -17.62 | -0.016 | 0.96 | 71.48 (16.46%) | 10 | 1.65 | 99 | 19.4% | 12/18 | -34.78 | 1.0000 | 0.1400 |
| `D1` | 1,069 | 44.0% [41.0–47.0] | +111.23 | -24.25 | -17.62 | -0.016 | 0.96 | 71.48 (16.46%) | 10 | 1.65 | 99 | 19.4% | 12/18 | -34.78 | 1.0000 | 0.1400 |
| `D2` | 30 | 36.7% [21.9–54.5] | -1.48 | -7.37 | -5.89 | -0.196 | 0.65 | 8.07 (2.00%) | 6 | 0.05 | 633 | 0.2% | 0/1 | -5.89 | 0.3470 | 0.2580 |
| `D3` | 60 | 33.3% [22.7–45.9] | -4.91 | -17.07 | -14.65 | -0.244 | 0.60 | 16.82 (4.13%) | 6 | 0.09 | 613 | 0.2% | 0/3 | -14.65 | 0.4480 | 0.3400 |
| `C2_SHORT_SHADOW`* | 412 | 43.0% [38.3–47.8] | +65.81 | +27.10 | +27.10 | +0.066 | 1.12 | 20.20 (4.99%) | 12 | 0.63 | 382 | 4.5% | 15/15 | +30.47 | 0.1300 | 0.0915 |
| `D4`* | 428 | 42.5% [37.9–47.3] | +62.23 | +18.98 | +15.90 | +0.037 | 1.07 | 22.03 (5.42%) | 12 | 0.66 | 369 | 3.7% | 14/16 | +19.78 | 0.1915 | 0.1270 |

*\* `C2_SHORT_SHADOW` and `D4` are quarantined research-only shadow runs on previously examined data.*

---

## 5. Window-by-Window Stability (`2024`, `2025_H1`, `2026`)

| Preset | Model | `2024` (n / WR / Net R) | `2025_H1` (n / WR / Net R) | `2026` (n / WR / Net R) |
|---|---|---|---|---|
| `RAW_ECN` | `C1` / `D1` | 426 / 38.0% / -34.01R | 196 / 43.9% / +9.04R | 445 / 50.1% / +66.27R |
| `RAW_ECN` | `D2` | 34 / 38.2% / -3.10R | 3 / 0.0% / -3.00R | 217 / 50.2% / +41.64R |
| `RAW_ECN` | `D3` | 68 / 33.8% / -11.39R | 3 / 0.0% / -3.00R | 235 / 49.8% / +37.87R |
| `RAW_ECN` | `C2_SHORT_SHADOW`* | 142 / 39.4% / -2.33R | 73 / 39.7% / -1.42R | 242 / 48.8% / +47.63R |
| `RAW_ECN` | `D4`* | 170 / 40.6% / +0.48R | 73 / 38.4% / -5.76R | 407 / 49.6% / +79.30R |
| `MODERATE_LIVE` | `C1` / `D1` | 426 / 38.0% / -47.02R | 196 / 43.9% / +4.03R | 446 / 50.0% / +54.83R |
| `MODERATE_LIVE` | `D2` | 30 / 36.7% / -5.08R | 0 / — / 0.00R | 30 / 56.7% / +8.17R |
| `MODERATE_LIVE` | `C2_SHORT_SHADOW`* | 132 / 38.6% / -4.29R | 73 / 39.7% / -1.73R | 238 / 47.5% / +39.56R |
| `FINAGE_STRESS` | `C1` / `D1` | 426 / 37.8% / -59.07R | 196 / 43.9% / -2.32R | 447 / 49.9% / +43.78R |
| `FINAGE_STRESS` | `D2` | 30 / 36.7% / -5.89R | 0 / — / 0.00R | 0 / — / 0.00R |
| `FINAGE_STRESS` | `C2_SHORT_SHADOW`* | 107 / 39.3% / +0.37R | 70 / 38.6% / -2.91R | 235 / 46.0% / +29.63R |

**Observation:** Every model remains heavily regime-dependent (`2024` low-edge/choppy drawdown vs `2026` strong trend/volatility expansion). Even `D2` on `RAW_ECN` derived **`117%`** of its cumulative net R from `2026` alone (`+41.64R` vs `-6.10R` in `2024 + 2025_H1`).

---

## 6. Probability Calibration Quality (`D1` on `C1` Candidate Stream)

| Cost Preset | Brier Score | Base-Rate Brier | Improvement | ECE | Coverage | `<0.40` Band (n / pred / obs / exp) | `0.40–0.45` Band (n / pred / obs / exp) |
|---|---:|---:|---:|---:|---:|---|---|
| `RAW_ECN` | `0.24759` | `0.24781` | `+0.00022` | `0.0461` | 97.2% | 500 / 37.7% / 41.0% / -0.004R | 537 / 41.7% / 47.5% / +0.114R |
| `MODERATE_LIVE` | `0.24779` | `0.24776` | `-0.00003` | `0.0463` | 97.2% | 516 / 37.7% / 41.5% / -0.035R | 522 / 41.7% / 47.1% / +0.077R |
| `FINAGE_STRESS` | `0.24764` | `0.24759` | `-0.00005` | `0.0454` | 97.2% | 536 / 37.7% / 40.3% / -0.102R | 503 / 41.7% / 48.3% / +0.075R |

**Honest Interpretation:**
- Zero predictions ever exceeded **`0.45`** calibrated probability across the entire 3-year archive — demonstrating empirically why claiming `55%–70%+` win probability from these existing features is unsupported.
- Brier score improvement over the naive expanding base rate is **negligible (`+0.00022`) on `RAW_ECN` and slightly negative on `MODERATE_LIVE` / `FINAGE_STRESS`**.
- Note: **False-signal rejection accounting** confirmed `D2` is genuinely pruning negative-expectancy tails on `RAW_ECN` (rejected **`813`**: `463` avoided losses vs `349` missed winners; `D3` rejected `761`: `429` avoided losses vs `331` missed winners), while `MODERATE_LIVE` (`1,008`: `564L / 443W`) and `FINAGE_STRESS` (`1,039`: `578L / 459W`) over-prune into near-shutdown.

---

## 7. Signal Quality Dimension Diagnostics (`C1`)

Across all five independent pre-entry dimensions in `src/core/signal-quality.ts`, **cost-to-risk ratio (`costToRiskBand`)** was the **only** factor that separated winners from losers cleanly across **every** cost preset:

| Preset | `LOW` (<7% of R) | `MED` (7–11% of R) | `HIGH` (>11% of R) |
|---|---|---|---|
| `RAW_ECN` | 677t / **46.7% WR** / +48.68R / PF 1.15 | 278t / **45.7% WR** / +25.50R / PF 1.20 | 112t / **25.0% WR** / **-32.87R** / PF 0.55 |
| `MODERATE_LIVE` | 397t / **45.6% WR** / +13.29R / PF 1.07 | 300t / **48.0% WR** / +22.24R / PF 1.17 | 371t / **39.4% WR** / **-23.70R** / PF 0.87 |
| `FINAGE_STRESS` | 201t / **50.2% WR** / +18.08R / PF 1.20 | 291t / **45.7% WR** / +7.11R / PF 1.05 | 577t / **40.9% WR** / **-42.81R** / PF 0.84 |

By contrast, `directionalTier`, `locationTier`, `liquidityTier`, and `wallClearanceTier` showed weak/flat win-rate separation (`42%–45%` across tiers) — confirming that tight-stop cost drag, rather than missing indicator combinations, dominates accuracy loss in `C1`.

---

## 8. BUY vs SELL Independent Analysis (`C1` Playbook × Direction)

| Playbook : Direction | `RAW_ECN` (n / WR / Net R / PF) | `MODERATE_LIVE` (n / WR / Net R / PF) | `FINAGE_STRESS` (n / WR / Net R / PF) |
|---|---|---|---|
| `RANGE_SWEEP_REVERSION:LONG` | 230 / **46.1%** / +14.79R / 1.14 | 230 / **46.1%** / +11.20R / 1.11 | 230 / **46.1%** / +6.34R / 1.06 |
| `RANGE_SWEEP_REVERSION:SHORT` | 219 / 41.6% / -0.35R / 1.00 | 220 / 41.4% / -7.76R / 0.93 | 220 / 41.4% / -12.19R / 0.89 |
| `TREND_VALUE_PULLBACK:LONG` | 338 / 42.9% / +7.99R / 1.05 | 338 / 42.9% / -3.43R / 0.98 | 339 / 42.5% / -15.35R / 0.91 |
| `TREND_VALUE_PULLBACK:SHORT` | 280 / **46.1%** / +18.87R / 1.14 | 280 / **46.1%** / +11.83R / 1.09 | 280 / **46.1%** / +3.58R / 1.03 |

Overall `C1` aggregate BUY vs SELL remained nearly identical (`RAW_ECN`: `BUY 44.2%` vs `SELL 44.1%`). The playbook-level inversion (`RANGE_SWEEP_REVERSION` favored `LONG`; `TREND_VALUE_PULLBACK` favored `SHORT`) was masked at the global level and stayed too modest (`+4.6 pp`) for reliable directional gating without larger samples (`D3` degraded relative to `D2`).

---

## 9. Accuracy Milestone & Research Target Audit

| Target | Required | Best Non-Shadow (`D2` `RAW_ECN`) | Best Shadow (`D4` `RAW_ECN`*) | Status |
|---|---:|---:|---:|---|
| Win Rate `55%+` | ≥ 55.0% | 48.0% | 46.0% | **NOT MET** |
| Win Rate `60%+` | ≥ 60.0% | 48.0% | 46.0% | **NOT MET** |
| Win Rate `65%+` | ≥ 65.0% | 48.0% | 46.0% | **NOT MET** |
| Win Rate `70%+` | ≥ 70.0% | 48.0% | 46.0% | **NOT MET** |
| Daily Quality Signals | 3–5/day | 0.39/day | 1.00/day | **NOT MET** |
| Profit Factor | ≥ 2.00 | 1.28 | 1.22 | **NOT MET** |
| Max Equity Drawdown | ≤ 10.0% | **5.37%** | **5.32%** | MET (`RAW_ECN` only) |
| Net Expectancy > 0 (all 3 costs) | > 0R | Fails `FINAGE_STRESS` | +0.037R..+0.114R* | **NOT MET** (non-shadow) |

---

## 10. UI Simplification & Application Integration Summary

All requested Phase 05 application simplifications are complete:
- **Two main tabs only:** **`Analysis`** and **`Signal History`** (`src/components/DeskDashboard.tsx`, `src/components/SignalHistoryView.tsx`).
- **Removed from visible UI:** Live Broker Reconciliation (`<ShadowReconcilePanel />`), synthetic backtest panel (`<BacktestPanel />`), `<option value="DEMO">Demo</option>` dropdown, silent synthetic `DEMO` fallback in `src/server/runtime.ts`, and unnecessary `30,000ms` background polling.
- **Added explicit `V6_ACCURACY_FIRST` opt-in profile:** Default **disabled**; visible in SCALP engine switcher (`"V6 Accuracy-First (P5 Exp)"`); displays calibrated probability (or `INSUFFICIENT_HISTORY`), EV, and sample size `n` in `DossierInbox.tsx` and `SignalHistoryView.tsx`.
- **BUY / SELL accuracy & zero-trade safety:** Both `Analysis` and `Signal History` tabs display **Overall**, **BUY**, and **SELL** accuracy, explicitly rendering **`N/A`** on zero-closed-trade windows.
- **Full-month & persisted history preserved:** Stored SQLite historical records and `RAW_ECN` / `MODERATE_LIVE` / `FINAGE_STRESS` cost simulation remain intact.

---

## 11. Exact Files Created / Modified in Phase 05

- **Created:**
  - `data/audit/phase5-registry.json`
  - `data/audit/phase5-results.json`
  - `src/core/signal-quality.ts` (100% pure TS)
  - `src/core/probability-calibrator.ts` (100% pure TS)
  - `src/components/SignalHistoryView.tsx`
  - `tests/phase5-accuracy.test.ts`
  - `scripts/phase5-run-experiments.ts`
  - `PHASE_05_FINAL_REPORT.md`
- **Modified:**
  - `src/core/types.ts`, `src/core/production-profiles.ts`, `src/core/config-resolver.ts`, `src/core/v4-playbook-engine.ts`, `src/core/scalp-v2.ts`
  - `src/app/api/analyze/route.ts`, `src/server/runtime.ts`
  - `src/components/DeskDashboard.tsx`, `src/components/DossierInbox.tsx`

---

## 12. Limitations, Failure Modes & Unseen Validation Protocol

1. **No untouched blind holdout in 2024–2026:** Every historical window has been previously inspected in Phases 01–04.
2. **Low-cost dependency:** `C1`/`D2` expectancy turns negative at `$0.57` stress costs because tight stops magnify cost-to-risk drag above `11%`.
3. **Zero-trade cold-start & over-pruning:** Under elevated costs, expanding EV gating shuts down signal flow rather than discovering a higher-accuracy subset.
4. **Statistical power:** Paired stationary block bootstrap `pExpLeZero` exceeded `0.05` across all Phase 05 candidates relative to `C1` and `B0`.
5. **Unseen Validation Rule:** Keep `PRODUCTION_PROFILES["XAUUSD:SCALP"]` unchanged and `V6_ACCURACY_FIRST` opt-in/paper-only. Any future evaluation of `C2_SHORT_SHADOW` or `costToRiskRatio <= 0.11` requires fresh market data strictly after **`2026-12-30`**.

---

## 13. Final Classification & Formal Conclusion

**Classification: `D. NO_RELIABLE_IMPROVEMENT`**

Phase 05 concludes the planned 5-phase research cycle. Across Phases 01–05, the engineering pipeline was corrected, real historical data was recovered, leakage was eliminated, transaction-cost drag was accurately modeled, and pre-registered accuracy-first probability calibration was honestly tested. No further optimization sweeps, sub-phases, or live promotions are performed here. Production defaults remain protected, `V6_ACCURACY_FIRST` remains disabled by default, and unseen forward validation after `2026-12-30` remains **`PENDING_UNSEEN_VALIDATION`**.
