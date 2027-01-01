# FINAGE DESK — PHASE 08 FINAL REPORT
## Price Action Strategy & Entry Precision (`V7_PRICE_ACTION_PRECISION`)

**Date:** 2026-12-31  
**Instrument / Mode:** `XAUUSD` / `SCALP`  
**Strategy ID:** `V7_PRICE_ACTION_PRECISION` (`EXPERIMENTAL_PAPER`, default enabled: **`FALSE`**)  
**Frozen Registry:** `/data/audit/phase08-registry.json` (created & frozen prior to outcome analysis)  
**Frozen Results Artifact:** `/data/audit/phase08-results.json`

---

## 1. Executive Verdicts (Separate Engineering & Strategy)

| Dimension | Verdict | Rationale |
|---|---|---|
| **ENGINEERING** | **`PASS_ZERO_REGRESSION`** | Pure causal engine (`src/core/v7-price-action.ts`), opt-in `EXPERIMENTAL_PAPER` profile, corrected opposing target space helper, minimal 2-tab UI display, strict pre-5m anti-self-qualification, `151/151` tests pass (`+6` Phase 08 tests), `8/8` heap tests pass (`< 15 MB`), `19/19` system verify checks pass (`45` files clean in Core Purity Scan), `tsc --noEmit` 0 errors, `next build` passed. Zero mutations to `B0`, `B7`, `C1`, `C2`, `C3`, `V6`, or `BTCUSD`. |
| **STRATEGY** | **`NO_RELIABLE_IMPROVEMENT`** | On the frozen `MODERATE_LIVE` primary benchmark, `V7_PRICE_ACTION_PRECISION` (`S1 + S2`) recorded `n=1,163`, **`39.3% WR` `[36.5–42.1%]`**, **`-142.95R`**, `PF 0.80`, `MaxDD 31.08%`, underperforming `C1` (`44.0% WR`, `+14.44R`, `PF 1.02`, `MaxDD 15.34%`) by **`-157.39R`** (paired day-block 95% CI `[-261.80R, -55.87R]`, `p(V7 <= C1) = 0.9995`). Negative across all 3 windows and all 3 cost presets. Production promotion remains strictly prohibited. |

---

## 2. Dataset, Archive Freeze & Non-Regression Scope

- **Archive Path:** `/data/phase02b-candles.sqlite` (table: `candles_cache`, `completeness: 1` attached on load)
- **Size:** `68,579,328` bytes | **Rows:** `939,369` canonical 1m `XAUUSD` bars (`32` months)
- **Coverage:** `2023-12-07T00:00:00.000Z` through `2026-12-29T23:59:00.000Z`
- **Canonical SHA-256:** `ffad092fb3977f9550c53d9445c628220d6c5cced093584da285101438cc574c`
- **Windows Evaluated (`647` eligible UTC days, `24`-day warmup each):**
  - `2024`: `2024-01-01` .. `2024-12-31` (previously inspected)
  - `2025_H1`: `2025-01-01` .. `2025-06-30` (previously inspected)
  - `2026`: `2026-01-01` .. `2026-12-29` (previously inspected)
- **Forward Reserve:** Strictly after `2026-12-30` (reserved for Phase 10; **NOT accessed**).
- **Same-Dataset Baseline Note:** Because this recovered archive differs from Phase 06 in 4 months (`2024-10`, `2025-01`, `2025-02`, `2026-10`), fresh same-dataset BEFORE baselines were computed for `B0`, `C1`, and `C2` inside this phase. Exact parity confirmed with Phase 07 (`B0 MOD`: `n=1,156, +0.47R`; `C1 MOD`: `n=1,077, +14.44R`).

---

## 3. Preserved Risk, Execution & Cost Assumptions

- **Entry Model:** `MARKET_NEXT_OPEN` at next eligible 1m bar open strictly after closed 5m trigger.
- **Risk Sizing:** `0.25%` per trade (`MaxDD %` computed by compounding equity at `0.25%` per R).
- **Portfolio Guardrails:** Max `1` open position, max `4` trades/day, daily loss lock `-1.5R`, `3`-consecutive-loss tilt lock, `20m` post-loss / `10m` post-win cooldowns.
- **Execution Physics:** Conservative `SL-before-TP` same-bar resolution, adverse gap open execution, DST-exact rollover flat (`16:30 ET` daily / `15:30 ET` Friday), `06:30–17:30 UTC` session gate with DST-exact `08:25–08:45 ET` macro guard.
- **Cost Presets (`XAU_COST_PRESETS`):** `RAW_ECN` (`$0.25/oz`), `MODERATE_LIVE` (`$0.40/oz`, **PRIMARY**), `FINAGE_STRESS` (`$0.57/oz`).
- **Anti-Optimization Compliance:** Zero new indicators, zero parameter sweeps, zero SL/TP/BE/trailing/partial/sizing/11%-cost-filter optimization. Comparable fixed `1.25R` Net-equivalent gross target (`minNetRR = 1.05`).

---

## 4. Architecture & Key Changes Implemented

1. **Frozen Pre-Registration (`/data/audit/phase08-registry.json`):** Locked dataset hash, exact `S1`/`S2`/`S3`/`V7` rules, corrected target space spec, 8-way comparison matrix, and bootstrap protocol prior to outcome evaluation.
2. **Corrected Opposing Target Space (`src/core/market-context.ts`):** Added `computeCorrectedOpposingTarget(...)` and optional `correctedNearestTarget`, `correctedAvailableSpaceR`, `correctedSpaceStatus` on `TradeMarketContextAssessment` **without modifying original Phase 07 `nearestRealisticTarget` or `availableTradingSpaceR`**. Excludes trigger level (by ID and `0.20 * atr15m` dedup tolerance), excludes `INVALIDATED`/`CONSUMED`, enforces directional role matching, deduplicates overlapping zones by origin priority, and returns `UNMAPPED` when none exists. No rejection enforced in Phase 08.
3. **Pure Causal Engine (`src/core/v7-price-action.ts`):** Zero IO/DB/network/React imports. Runs continuously across closed 1m bars via its own `MarketContextShadowTracker("XAUUSD")`. Captures `pre5mLevels` strictly **at the start of each 5m bucket** (before any 1m bar of that candle is ingested), preventing self-qualification of `TESTED` levels or same-bar breakout/retest.
   - `S1` (`V7_TESTED_PULLBACK`): Included in `V7`.
   - `S2` (`V7_LIQUIDITY_SWEEP`): Included in `V7` (`S2 > S1` tie-breaker on same bar; opposite-direction conflict drops both).
   - `S3` (`V7_BREAKOUT_RETEST`): Research-only separate stream (strictly excluded from `V7`).
4. **Opt-In Profile & Minimal 2-Tab UI:** Registered `OPT_IN_PHASE8_PROFILES.V7_PRICE_ACTION_PRECISION` (`EXPERIMENTAL_PAPER`, default disabled) in `src/core/production-profiles.ts`, isolated `isV7Engine` branch in `src/core/engine.ts`, added `v7Metadata` + corrected opposing space display inside existing `Analysis` (`DossierInbox.tsx`) and `Signal History` (`SignalHistoryView.tsx`) tabs only (no new tabs, no redesign), and added V7 playbook keys to `DeskDashboard.tsx`.

---

## 5. Evaluation Hygiene Audit Findings (Caught & Fixed Prior to Reporting)

Two study-script defects were caught during forensic auditing and fixed before generating final numbers:
1. **`C2` Reference Approval Policy:** `C2` (`BREAKOUT_RETEST_CONTINUATION`) emits `setupGrade: "A"` / `HUMAN_REVIEW`, so `AUTO_A_PLUS_PLUS_HIGH_ATR` initially suppressed every C2 trade (`n=0`). Fixed by passing `autoApprovePolicy: "AUTO_A_PLUS_A"` for `C2`, restoring real C2 output (`n=910` on `MODERATE_LIVE`).
2. **`C1_PLUS_V7` Lookahead Artifact Eliminated:** Initial study script re-simulated `C1` dossiers starting from `d.triggerCandleTime` (the **5m bar open**, 5 minutes before confirmation), causing a spurious `+440.8R` artifact. Replaced with leak-free chronological `arbitratePortfolioRecords(...)` operating directly on `C1`'s exact realized trade records from `analyzeMergedCandlesStartToEnd` and `V7`'s realized records (`signalTimeMs = 5m close`), yielding the true **`-107.33R`** portfolio result.

---

## 6. Primary 8-Way Results — `MODERATE_LIVE` (`$0.40/oz`, Primary Benchmark)

| Model | Trades | W / L / BE | WR% (Wilson 95%) | Net R | Exp R | PF | MaxDD (R / Eq%) | Consec L | Avg W / L | MAE / MFE | Hold (m) | TTE (m) | Sig/Day |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **B0** (`V4_5`) | 1,156 | 502 / 653 / 1 | 43.4% [40.6–46.3%] | +0.47R | 0.000R | 1.00 | 70.28R / 16.28% | 11 | 1.30 / -1.00 | 0.80 / 0.89 | 54.1 | 5.0 | 1.79 |
| **C1** (Incumbent) | 1,077 | 474 / 602 / 1 | 44.0% [41.1–47.0%] | **+14.44R** | **+0.013R** | **1.02** | 65.82R / 15.34% | 10 | 1.30 / -1.00 | 0.80 / 0.90 | 54.6 | 5.0 | 1.66 |
| **S1** (Tested PB) | 76 | 31 / 45 / 0 | 40.8% [30.4–52.0%] | -8.03R | -0.106R | 0.82 | 17.69R / 4.35% | 7 | 1.21 / -1.01 | 0.78 / 0.92 | 68.4 | 0.0 | 0.12 |
| **S2** (Sweep) | 1,144 | 455 / 688 / 1 | 39.8% [37.0–42.6%] | -129.25R | -0.113R | 0.81 | 133.18R / 28.62% | 11 | 1.22 / -0.99 | 0.78 / 0.86 | 58.2 | 0.0 | 1.77 |
| **S3** (Brk-Retest)* | 1,308 | 511 / 797 / 0 | 39.1% [36.5–41.7%] | -164.13R | -0.125R | 0.79 | 169.39R / 34.82% | 15 | 1.23 / -1.00 | 0.77 / 0.90 | 30.2 | 0.0 | 2.02 |
| **V7** (`S1 + S2`) | 1,163 | 457 / 705 / 1 | 39.3% [36.5–42.1%] | -142.95R | -0.123R | 0.80 | 147.16R / 31.08% | 11 | 1.22 / -0.99 | 0.78 / 0.85 | 58.7 | 0.0 | 1.80 |
| **C1 + V7** (Port.) | 1,645 | 675 / 968 / 2 | 41.0% [38.7–43.4%] | -107.33R | -0.065R | 0.89 | 128.71R / 27.94% | 15 | 1.27 / -0.99 | 0.80 / 0.88 | 56.9 | 2.5 | 2.54 |
| **C2** (Ref for S3) | 910 | 353 / 557 / 0 | 38.8% [35.7–42.0%] | -44.79R | -0.049R | 0.92 | 61.78R / 14.50% | 15 | 1.46 / -1.01 | 0.82 / 0.93 | 86.2 | 5.0 | 1.41 |

*\*S3 is research-only and excluded from `V7`. BE is included in the WR denominator.*

### Research Objectives Scorecard (`V7` vs Phase 08 Targets)

| Target | Required | `V7` (`MOD`) | `C1` (`MOD`) | Met? |
|---|---:|---:|---:|:---:|
| Minimum Win Rate | >= 60.0% (65%+ pref) | 39.3% | 44.0% | **NO** |
| Daily Quality Opportunities | 3–5 / day | 1.80 / day | 1.66 / day | **NO** |
| Profit Factor | >= 1.50 | 0.80 | 1.02 | **NO** |
| Positive Net Expectancy | > 0.00R | -0.123R | +0.013R | **NO** |
| Max Equity Drawdown | <= 10.0% | 31.08% | 15.34% | **NO** |

---

## 7. Cost Sensitivity — `RAW_ECN` (`$0.25/oz`) & `FINAGE_STRESS` (`$0.57/oz`)

| Model | `RAW_ECN` (n / WR% / Net R / PF / DD%) | `FINAGE_STRESS` (n / WR% / Net R / PF / DD%) |
|---|---:|---:|
| **B0** | 1,153 / 43.5% / +41.63R / 1.06 / 11.69% | 1,159 / 43.3% / -42.93R / 0.93 / 20.75% |
| **C1** | 1,076 / 44.1% / **+53.42R** / **1.09** / 10.93% | 1,078 / 43.9% / **-26.30R** / **0.96** / 19.75% |
| **S1** | 76 / 43.4% / -0.97R / 0.98 / 3.76% | 76 / 38.2% / -12.85R / 0.73 / 4.88% |
| **S2** | 1,162 / 41.3% / -87.42R / 0.87 / 20.76% | 1,126 / 37.6% / -185.30R / 0.73 / 37.95% |
| **S3** | 1,333 / 41.0% / -106.28R / 0.86 / 24.92% | 1,300 / 37.3% / -216.84R / 0.73 / 42.58% |
| **V7** | 1,182 / 41.0% / -96.15R / 0.86 / 22.53% | 1,144 / 37.2% / -197.98R / 0.72 / 39.93% |
| **C1 + V7** | 1,662 / 42.0% / -42.80R / 0.96 / 18.46% | 1,634 / 39.8% / -181.57R / 0.81 / 38.81% |
| **C2** | 958 / 40.0% / -19.99R / 0.97 / 11.77% | 834 / 38.1% / -52.26R / 0.90 / 14.32% |

---

## 8. Window Consistency, Ex-Dec-2026 Sensitivity & Direction Splits (`MODERATE_LIVE`)

| Model | `2024` (n / WR% / Net R) | `2025_H1` (n / WR% / Net R) | `2026` (n / WR% / Net R) | `Ex-Dec-2026` (n / WR% / Net R / PF) | BUY (n / WR% / Net R) | SELL (n / WR% / Net R) |
|---|---:|---:|---:|---:|---:|---:|
| **B0** | 455 / 38.7% / -47.27R | 222 / 42.3% / -2.46R | 479 / 48.4% / +50.20R | 1,114 / 42.5% / -21.58R / 0.97 | 613 / 43.2% / -2.68R | 543 / 43.6% / +3.15R |
| **C1** | 426 / 38.5% / -46.46R | 205 / 42.0% / -4.25R | 446 / 50.2% / +65.15R | 1,036 / 43.1% / -5.65R / 0.99 | 576 / 43.4% / +0.10R | 501 / 44.7% / +14.34R |
| **S1** | 33 / 51.5% / +3.11R | 16 / 25.0% / -6.26R | 27 / 37.0% / -4.88R | 75 / 41.3% / -7.03R / 0.84 | 30 / 40.0% / -3.21R | 46 / 41.3% / -4.81R |
| **S2** | 484 / 37.4% / -80.58R | 212 / 40.6% / -18.74R | 448 / 42.0% / -29.93R | 1,107 / 40.0% / -119.17R / 0.82 | 583 / 40.0% / -68.20R | 561 / 39.6% / -61.05R |
| **S3** | 587 / 37.6% / -91.16R | 236 / 37.3% / -38.39R | 485 / 41.6% / -34.57R | 1,266 / 38.8% / -165.94R / 0.79 | 673 / 37.3% / -110.91R | 635 / 40.9% / -53.22R |
| **V7** | 486 / 36.6% / -88.04R | 218 / 39.9% / -22.43R | 459 / 41.8% / -32.48R | 1,125 / 39.6% / -131.87R / 0.80 | 591 / 39.3% / -77.55R | 572 / 39.3% / -65.40R |
| **C1+V7** | 655 / 37.6% / -94.63R | 317 / 41.0% / -16.95R | 673 / 44.4% / +4.24R | 1,590 / 40.7% / -116.42R / 0.88 | 868 / 41.5% / -48.47R | 777 / 40.5% / -58.86R |
| **C2** | 314 / 36.0% / -38.12R | 191 / 37.2% / -16.18R | 405 / 41.7% / +9.51R | 870 / 39.0% / -38.73R / 0.93 | 485 / 34.6% / -72.91R | 425 / 43.5% / +28.12R |

---

## 9. Statistical Comparison vs `C1` (Day-Block Paired Bootstrap, 2,000 Resamples, Seed `4208`)

| Comparison (`MODERATE_LIVE`) | Total Diff Net R | Mean Diff / Day | 95% CI (Total R) | `p(Cand <= C1)` | Days Cand Better / C1 Better / Tied |
|---|---:|---:|---:|---:|---:|
| `S1 vs C1` | -22.47R | -0.0347R | [-102.39, +54.38] | 0.7215 | 258 / 298 / 91 |
| `S2 vs C1` | -143.69R | -0.2221R | [-247.66, -44.31] | 0.9980 | 266 / 332 / 49 |
| `S3 vs C1` | -178.57R | -0.2760R | [-275.81, -81.85] | 0.9995 | 255 / 334 / 58 |
| `V7 vs C1` | **-157.39R** | **-0.2433R** | **[-261.80, -55.87]** | **0.9995** | 262 / 336 / 49 |
| `C1+V7 vs C1` | **-121.77R** | **-0.1882R** | **[-191.69, -51.02]** | **1.0000** | 195 / 254 / 198 |
| `B0 vs C1` | -13.97R | -0.0216R | [-41.76, +15.10] | 0.8340 | 35 / 53 / 559 |
| `C2 vs C1` | -52.45R | -0.0811R | [-146.83, +40.35] | 0.8675 | 284 / 295 / 68 |

**Multiple-Trial Disclosure:** The 2024/2025_H1/2026 XAUUSD archive has been inspected across Phases 01–07. Phase 08 evaluated 3 new fixed setups (`S1`, `S2`, `S3`) and 1 fixed combination (`V7`) without parameter tuning. Because `V7`, `S2`, and `S3` all failed decisively against `C1` (`p >= 0.998` worse), no retrospective optimization is warranted.

---

## 10. Signal Cadence, Funnel Diagnostics & Overlap Analysis (`MODERATE_LIVE`)

### Eligible Day Distribution (`647` eligible days)

| Model | `0` trades | `1` trade | `2` trades | `3` trades | `4` trades | `5+` trades |
|---|---:|---:|---:|---:|---:|---:|
| **B0** | 78 | 175 | 240 | 115 | 39 | 0 |
| **C1** | 93 | 190 | 233 | 103 | 28 | 0 |
| **S1** | 576 | 66 | 5 | 0 | 0 | 0 |
| **S2** | 72 | 186 | 252 | 94 | 43 | 0 |
| **S3** | 67 | 128 | 274 | 80 | 98 | 0 |
| **V7** | 69 | 181 | 255 | 96 | 46 | 0 |
| **C1 + V7** | 12 | 75 | 272 | 126 | 162 | 0 |
| **C2** | 158 | 207 | 177 | 87 | 16 | 2 |

### Funnel & Portfolio Overlap

- **V7 Setup Composition (`MODERATE_LIVE`):** `S2_LIQUIDITY_SWEEP`: `1,121` trades (`39.2% WR`, `-141.21R`, `PF 0.79`); `S1_TESTED_PULLBACK`: `42` trades (`42.9% WR`, `-1.74R`, `PF 0.93`).
- **V7 vs C1 Overlap (±15m):** Of `1,163` V7 trades, **`1,009`** were independent new opportunities and **`154`** overlapped `C1` — confirming genuine structural independence, though with negative incremental expectancy.
- **Engine Funnel (`MODERATE_LIVE`):**
  - `S1`: `detected=238`, `uniqueValid=90`, `rejectedSessionOrData=141`, `rejectedStopBounds=1`, `rejectedDuplicateOrCooldown=6`, `missedRisk=1`, `skippedBusy=5`.
  - `S2`: `detected=4,610`, `uniqueValid=1,899`, `rejectedSessionOrData=2,635`, `rejectedStopBounds=76`, `rejectedAcceptedBreakout=15,517`, `rejectedConsumed=567`, `expired=902`, `invalidated=7,693`, `missedRisk=325`, `skippedBusy=276`.
  - `S3`: `detected=4,350`, `uniqueValid=2,146`, `rejectedSessionOrData=1,946`, `rejectedStopBounds=258`, `rejectedRunaway=1,714`, `expired=1,101`, `invalidated=3,221`, `missedRisk=491`, `skippedBusy=180`.
  - `V7`: `detected=1,977`, `uniqueValid=1,977`, `rejectedConflictSameBar=0`, `missedRisk=348`, `skippedBusy=306`.

---

## 11. Diagnostic Breakdowns: Corrected Target Space & 4H Alignment (`MODERATE_LIVE`)

### Corrected Opposing Target Space (Observational Only — No Filter Enforced)

| Bucket | `V7` (n / WR% / Net R) | `S2` (n / WR% / Net R) | `S3` (n / WR% / Net R) |
|---|---:|---:|---:|
| **`>= 1.50R`** | 935 / 39.7% / -105.59R | 919 / 40.2% / -94.86R | 839 / 39.1% / -105.24R |
| **`1.00–1.49R`** | 110 / 40.0% / -10.71R | 110 / 40.0% / -10.71R | 122 / 39.3% / -14.51R |
| **`0.50–0.99R`** | 81 / 38.3% / -13.89R | 78 / 39.7% / -10.92R | 128 / 35.9% / -24.49R |
| **`< 0.50R`** | 28 / 32.1% / -8.29R | 29 / 31.0% / -9.29R | 73 / 42.5% / -3.68R |
| **`UNMAPPED`** | 9 / 22.2% / -4.47R | 8 / 25.0% / -3.47R | 146 / 39.7% / -16.21R |

*Observation:* On `V7` and `S2`, `< 0.50R` and `UNMAPPED` had the lowest win rates (`22–32%`), confirming the corrected target-space mapper separates cramped/unmapped entries cleanly — yet even `>= 1.50R` remained deeply negative (`-105.59R`), showing opposing-room filtering alone cannot make `V7` profitable.

### 4H Structural Alignment (Observational Only)

| 4H Alignment | `V7` (n / WR% / Net R) | `S1` (n / WR% / Net R) |
|---|---:|---:|
| `ALIGNED` | 384 / 39.3% / -48.50R | 24 / 41.7% / -2.25R |
| `CONFLICTING` | 350 / 40.3% / -37.17R | 20 / 45.0% / -0.56R |
| `NEUTRAL` | 291 / 39.2% / -35.47R | 20 / 30.0% / -7.00R |
| `INSUFFICIENT_DATA` | 138 / 37.0% / -21.81R | 12 / 50.0% / +1.78R |

*Observation:* 4H alignment provided **no positive separation** for `V7` (`39.3%` aligned vs `40.3%` conflicting), consistent with Phase 07's `H1` non-confirmation.

---

## 12. Real Trade Examples (`V7`, `MODERATE_LIVE`)

- **WIN — `S2` SHORT (`+1.24R`)**: `2024-01-02T10:05Z` → `10:19Z` | Fill `2076.58`, SL `2078.00`, TP `2073.93` | Level: `H1_SWING_HIGH 2076.77` (`BROKEN`, `0` prior tests) | `4H: ALIGNED` | Corrected Space: `9.45R` | Single-bar sweep & reclaim with `60%` upper rejection wick, `closeLoc 0%`.
- **WIN — `S2` LONG (`+1.20R`)**: `2024-01-02T13:20Z` → `13:33Z` | Fill `2066.37`, SL `2064.67`, TP `2069.28` | Level: `LONDON_LOW 2065.16` (`RECLAIMED`, `1` prior test) | `4H: CONFLICTING` | Corrected Space: `3.38R` | Sweep & genuine reclaim 1 bar post-sweep, `closeLoc 72%`.
- **LOSS — `S2` SHORT (`-1.00R`)**: `2024-01-02T09:25Z` → `09:33Z` | Fill `2074.23`, SL `2075.86`, TP `2071.27` | Level: `H4_SWING_HIGH 2074.88` (`BROKEN`, `2` prior tests) | `4H: ALIGNED` | Corrected Space: `6.68R` | Sweep & reclaim 3 bars post-sweep, stopped out quickly as trend broke higher.
- **LOSS — `S2` LONG (`-1.00R`)**: `2024-01-03T08:45Z` → `09:11Z` | Fill `2061.78`, SL `2058.82`, TP `2066.31` | Level: `ASIA_LOW 2059.31` (`RECLAIMED`, `1` prior test) | `4H: NEUTRAL` | Corrected Space: `1.46R` | Strong reclaim bar (`closeLoc 99%`) still reversed through the sweep extreme.

---

## 13. Verification Summary & Next-Phase Recommendation

- **Verification Results:**
  - `tests/phase8-v7-price-action.test.ts`: `6/6` passed (corrected target space, `UNMAPPED`, SHORT mirroring, profile isolation, prefix invariance & determinism, pre-5m anti-self-qualification, S3 breakout/retest separation).
  - `npm test`: **`151/151` passed (`18` suites, `0` failed)**.
  - `npm run test:heap`: **`8/8` passed (`< 15 MB` 5-cycle delta)**.
  - `npm run verify`: **`19/19` passed (`45` files clean in Core Purity Scan)**.
  - `next build` & `tsc --noEmit`: **0 errors** (verified after adding V7 keys in `DeskDashboard.tsx` and narrowing `correctedAvailableSpaceR`).
- **Recommendation (Do Not Start Phase 09 Automatically):**
  - Keep `V7_PRICE_ACTION_PRECISION` strictly **`EXPERIMENTAL_PAPER` and disabled by default**. Do **NOT** promote `V7`, `S1`, `S2`, or `S3` to production or merge `V7` with `C1`.
  - **`C1_SELECTIVE_LIQUIDITY`** remains the strongest baseline across all 3 cost presets (`44.0% WR`, `+14.44R` MOD, `+53.42R` RAW, `-26.30R` STR).
  - Key structural takeaway for any future Phase 09 research: **generic discretionary price-action triggers (`S2` sweep/reclaim and `S3` breakout/retest) with fixed `1.25R` exits and `0.15 * atr5m` stop buffers average `~39–41% WR` — well below the `~45%` breakeven rate at `$0.40/oz` costs.** Future Phase 09 work should focus on **exit/payoff asymmetry (e.g., why `C2`'s structural targets delivered `AW=1.46R` vs `S3`'s `1.23R` and why `C2 SELL` achieved `43.5% WR / +28.12R` vs `BUY` `34.6% WR / -72.91R`)**, volatility-aware stop buffers, and regime-selective execution on `C1` — strictly validated out-of-sample on post-`2026-12-30` data in Phase 10.
