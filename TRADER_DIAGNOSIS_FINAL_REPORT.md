# Finage Desk — XAUUSD High-Grade Setup Diagnosis & Isolated Zero-Cost Replay

**Date:** 2026-12-31  
**Mode:** Read-only diagnostic + one isolated paper replay (`Arm B`: early `1m` `P1` EMA20 rejection/confirmation) vs `Arm A` (unchanged zero-cost `C1_SELECTIVE_LIQUIDITY`)  
**Frozen Registry:** `data/audit/trader-diagnosis-registry.json` (written prior to running replay outcomes)  
**Study Runner:** `scripts/trader-diagnosis-study.ts` (isolated; `0` files modified in `src/`)  
**Generated Artifacts:** `data/audit/trader-diagnosis-results.json`, `data/audit/trader-diagnosis-trades.csv`, `data/audit/charts/pair-1-win.svg` .. `pair-6-loss.svg`, `data/audit/charts/counterexample.svg`  
**Forward Reserve:** Strictly untouched (`0` rows after `2026-12-30` in `data/phase02b-candles.sqlite`)

---

## 1. Fair Starting Point & Code Truth

### Actual Default Strategies
- **Browser default strategy:** `V4_5_COMPOUNDER` (`B0`), configured in `src/components/DeskDashboard.tsx:358`.
- **API default strategy (when `scalpVariant` is omitted):** `V4_MULTI_PLAYBOOK_5M`, resolved in `src/core/production-profiles.ts:557` via `resolveActiveProfile(...)` from `src/app/api/analyze/route.ts`.
- **Primary research reference:** `C1_SELECTIVE_LIQUIDITY` (`C1` / `Arm A`). `B0` is kept strictly separate as a diagnostic control. `V7_PRICE_ACTION_PRECISION`, `C1_MANAGED_EXIT`, original UI, profiles, risk limits, and other instruments remain untouched.

### Zero-Cost Enforcement & Trap Verification
To prevent cost leakage into scoring, target room checks, walls, sizing, or fills:
- Both `V4_5_COMPOUNDER` and `C1_SELECTIVE_LIQUIDITY` carry `signalGateReferenceCostPreset: "FINAGE_STRESS"`. The study runner deletes both `costPreset` and `signalGateReferenceCostPreset` from overrides (`makeZeroOverrides`).
- `ZERO_COST` explicitly sets `spread: 0`, `commissionPerUnit: 0`, `slippagePerSide: 0`, `feePctPerSide: 0`, `makerFeePctPerSide: 0`, `slippagePctPerSide: 0`, `tickSize: 0.01`, `minStep: 0.01`.
- Runtime assertions (`assertZeroCostRuntime`) verified `spread = 0`, `roundTripCost = 0`, `perSideSlippage = 0`, `entryEmbeddedCost = 0`, and `remainingExitCost = 0`.

### Archive & Missing Session Bars (`06:30–17:30 UTC`)
Source archive: `data/phase02b-candles.sqlite` (`939,369` canonical XAUUSD `1m` bars through `2026-12-29T23:59:00.000Z`, `0` rows after `2026-12-30`, SHA-256 `ffad092fb3977f9550c53d9445c628220d6c5cced093584da285101438cc574c`). Warmup excluded (`24` days prior to each window).

| Window | Eligible UTC Days | Expected `1m` Bars | Present `1m` Bars | Missing `1m` Bars | Completeness |
| :--- | ---: | ---: | ---: | ---: | ---: |
| `2024` | 260 | 171,600 | 169,965 | 1,635 | 99.05% |
| `2025_H1` | 128 | 84,480 | 83,237 | 1,243 | 98.53% |
| `2026` | 259 | 170,940 | 168,669 | 2,271 | 98.67% |
| **Total** | **647** | **427,020** | **421,871** | **5,149** | **98.79%** |

### Causal Prefix-Truncation Invariance
Tested on `12` real `C1` opportunities (`4` per window across `P1`/`P3` `LONG`/`SHORT`) by truncating input candles strictly before the confirming `5m` bar close: **`12/12 EXACT_MATCH`** on direction, playbook, stopLoss, takeProfit, convictionScore, and setupGrade.

---

## 2. Candle-to-Outcome Trace: 1 Real BUY & 1 Real SELL (`Arm A`, Zero-Cost)

| Field | Trace BUY (`LOSS`) | Trace SELL (`WIN`) |
| :--- | :--- | :--- |
| Dossier ID | `DOS_XAUUSD_SCALP_LONG_1704195900000` | `DOS_XAUUSD_SCALP_SHORT_1704215400000` |
| Date / Session | `2024-01-02` / `LONDON_MID` | `2024-01-02` / `NY_LATE` |
| Playbook / Score | `RANGE_SWEEP_REVERSION` (`P3`) / `89` (`A+`) | `TREND_VALUE_PULLBACK` (`P1`) / `83` (`A+`) |
| Defended Level | `P3_RANGE_DR24_LOW` (`2068.51`) | `P1_WICK_EMA20_PULLBACK` (`2065.07`) |
| `1H` / `15m` Swing | `BULL` / `RANGE` | `MIXED` / `BEAR` |
| EMA20 Dist (ATR) | `-2.363` | `+0.124` |
| Opposing Space | `1.00R` (`MAPPED`) | `0.84R` (`MAPPED`) |
| Entry / SL / TP | `2069.83` / `2067.69` / `2072.42` | `2064.85` / `2067.76` / `2061.19` |
| Exit / Reason | `2067.69` / `SL` (`14` bars held) | `2061.19` / `TP` (`95` bars held) |
| Outcome / Net R | `LOSS` / **`-1.00R`** | `WIN` / **`+1.2577R`** |
| MFE / MAE | `0.27R` / `1.56R` | `1.27R` / `0.14R` |

---

## 3. Zero-Cost Baselines (`647` Eligible Days)

| System | Trades (`W / L / F`) | Win Rate (`95% CI`) | Full TP Rate | Net R | Exp R/Trade | PF | Max DD (`R` / Eq%) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `B0` (`V4_5_COMPOUNDER` control) | `1,298` (`619 / 678 / 1`) | `47.69%` | `47.00%` | `+84.34R` | `+0.0650R` | — | — |
| `C1` direct engine reference | `1,209` executed | — | — | `+95.04R` | `+0.0786R` | — | — |
| **`Arm A` (`C1` zero-cost replay)** | **`1,212`** (`584 / 628 / 0`) | **`48.18%`** (`[45.38, 51.00]`) | **`47.44%`** (`575`) | **`+91.63R`** | **`+0.0756R`** | **`1.15`** | **`16.99R` / `4.22%`** |

*Note on `Arm A` (`1,212`) vs `C1` direct ref (`1,209`):* `Arm A` replays all `1,214` unique approved non-overlap dossiers chronologically on the exact next `1m` open with zero costs (`0` busy skips, `2` daily-risk skips), accounting for the `+3` trade difference and `-3.41R` drift relative to the engine's internal fill tracker.

**Critical Reality Check:** Even with **ZERO spread, ZERO commission, and ZERO slippage**, `C1` (`Arm A`) only wins **`48.18%`** of trades (`~11.8 pp` below the `60%` target). That proves the shortfall is NOT caused by broker fees alone — the underlying `1.25R` entry/direction/structure edge itself sits slightly below a coin flip (`48.18%`, PF `1.15`).

---

## 4. Pre-Entry Forensic Diagnostics (`Arm A`, `n = 1,212`: `584` Wins vs `628` Losses)

### A. Direction & Higher-Timeframe Structure (Causal Confirmed Pivots `2/2`)

| Split | `n` (`W / L`) | Win Rate (`95% CI`) | Net R | `2024` | `2025_H1` | `2026` |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `1H_ALIGNED` | `549` (`254 / 295`) | **`46.3%`** (`[42.1, 50.5]`) | `+18.89R` | `44.5%` (`-2.69R`) | `39.1%` (`-13.87R`) | `52.2%` (`+35.45R`) |
| `1H_OPPOSING` | `179` (`96 / 83`) | **`53.6%`** (`[46.3, 60.8]`) | `+33.36R` | `49.4%` (`+7.21R`) | `64.3%` (`+12.45R`) | `54.5%` (`+13.70R`) |
| `1H_MIXED_RANGE_INSUFF` | `484` (`234 / 250`) | `48.3%` (`[43.9, 52.8]`) | `+39.38R` | `45.5%` (`+3.08R`) | `48.8%` (`+8.14R`) | `51.0%` (`+28.16R`) |
| `15M_ALIGNED` | `551` (`271 / 280`) | `49.2%` (`[45.0, 53.4]`) | `+53.36R` | `49.6%` (`+25.73R`) | `44.0%` (`-0.91R`) | `50.7%` (`+28.54R`) |
| `15M_OPPOSING` | `206` (`100 / 106`) | `48.5%` (`[41.8, 55.3]`) | `+15.29R` | `49.4%` (`+7.81R`) | `45.2%` (`+0.05R`) | `49.4%` (`+7.44R`) |

**First `±1R` Move Within `60` Tradable Minutes:**
- `HIT_PLUS_1R`: **`538`** (`499` ended WIN, `39` ended LOSS)
- `HIT_MINUS_1R`: **`509`** (`0` ended WIN, `509` ended LOSS)
- `NEITHER`: **`141`** (`72` WIN, `69` LOSS)
- `SAME_BAR_AMBIGUOUS`: **`0`**
- `MISSING_DATA`: **`24`** (`13` WIN, `11` LOSS)

*Key finding:* `1H_ALIGNED` underperformed `1H_OPPOSING` by **`-7.3 pp`** across all three windows (`2024`, `2025_H1`, `2026`). `15m` swing alignment showed virtually no separation (`49.2%` vs `48.5%`). Nearly half of trades (`509/1,212 = 42.0%`) hit `-1R` before `+1R` within the first hour.

### B. Entry Timing, EMA20 Extension, Playbook & Conviction Score

| Split | `n` (`W / L`) | Win Rate (`95% CI`) | Full TP | Net R | `2024` | `2025_H1` | `2026` |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `P1_ALL` (Trend Pullback) | `742` (`362 / 380`) | `48.8%` (`[45.2, 52.4]`) | `48.1%` | `+65.50R` | `47.9%` (`+20.41R`) | `44.1%` (`-1.24R`) | `51.7%` (`+46.33R`) |
| `P1_BUY` | `419` (`200 / 219`) | `47.7%` (`[43.0, 52.5]`) | `47.3%` | `+27.92R` | `49.8%` (`+21.06R`) | `47.5%` (`+5.25R`) | `44.9%` (`+1.61R`) |
| `P1_SELL` | `323` (`162 / 161`) | `50.2%` (`[44.7, 55.6]`) | `49.2%` | `+37.58R` | `44.6%` (`-0.65R`) | `38.3%` (`-6.48R`) | `57.3%` (`+44.72R`) |
| `P3_ALL` (Range Sweep) | `470` (`222 / 248`) | `47.2%` (`[42.8, 51.8]`) | `46.4%` | `+26.12R` | `42.3%` (`-12.82R`) | `48.0%` (`+7.96R`) | `52.7%` (`+30.98R`) |
| `P3_BUY` | `238` (`118 / 120`) | `49.6%` (`[43.3, 55.9]`) | `47.9%` | `+24.06R` | `43.3%` (`-4.92R`) | `50.0%` (`+5.48R`) | `56.0%` (`+23.50R`) |
| `P3_SELL` | `232` (`104 / 128`) | `44.8%` (`[38.6, 51.3]`) | `44.8%` | `+2.06R` | `41.3%` (`-7.90R`) | `46.0%` (`+2.48R`) | `48.7%` (`+7.48R`) |
| **`P1_BUY < 1 ATR`** | `308` (`152 / 156`) | **`49.4%`** (`[43.8, 54.9]`) | `49.0%` | `+32.04R` | `49.7%` (`+15.04R`) | `47.4%` (`+3.70R`) | `50.0%` (`+13.30R`) |
| **`P1_BUY >= 1 ATR`** | `111` (`48 / 63`) | **`43.2%`** (`[34.4, 52.5]`) | `42.3%` | **`-4.11R`** | `50.0%` (`+6.03R`) | `47.8%` (`+1.55R`) | `29.4%` (`-11.69R`) |
| **`P1_SELL < 1 ATR`** | `250` (`120 / 130`) | **`48.0%`** (`[41.9, 54.2]`) | `46.8%` | `+16.85R` | `43.5%` (`-2.76R`) | `35.1%` (`-7.73R`) | `54.7%` (`+27.33R`) |
| **`P1_SELL >= 1 ATR`** | `73` (`42 / 31`) | **`57.5%`** (`[46.1, 68.2]`) | `57.5%` | `+20.73R` | `48.1%` (`+2.11R`) | `50.0%` (`+1.24R`) | `66.7%` (`+17.38R`) |
| **`P1 Score < 90`** | `382` (`198 / 184`) | **`51.8%`** (`[46.8, 56.8]`) | `51.3%` | **`+59.16R`** | `51.5%` (`+23.09R`) | `50.0%` (`+8.37R`) | `53.1%` (`+27.70R`) |
| **`P1 Score 90+`** | `360` (`164 / 196`) | **`45.6%`** (`[40.5, 50.7]`) | `44.7%` | **`+6.34R`** | `43.9%` (`-2.68R`) | `37.3%` (`-9.61R`) | `50.3%` (`+18.63R`) |
| `P3 Score < 90` | `302` (`142 / 160`) | `47.0%` (`[41.5, 52.7]`) | `46.4%` | `+14.86R` | `38.8%` (`-17.95R`) | `57.1%` (`+17.23R`) | `50.9%` (`+15.58R`) |
| `P3 Score 90+` | `168` (`80 / 88`) | `47.6%` (`[40.2, 55.1]`) | `46.4%` | `+11.26R` | `48.6%` (`+5.13R`) | `32.4%` (`-9.27R`) | `55.9%` (`+15.41R`) |
| `CHASED` (bar `>=1.5ATR` or EMA `>=1ATR`) | `297` (`145 / 152`) | `48.8%` (`[43.2, 54.5]`) | `48.1%` | `+27.47R` | `47.7%` (`+8.46R`) | `44.2%` (`-0.37R`) | `52.2%` (`+19.38R`) |
| `NOT_CHASED` | `915` (`439 / 476`) | `48.0%` (`[44.8, 51.2]`) | `47.2%` | `+64.16R` | `45.1%` (`-0.87R`) | `46.3%` (`+7.09R`) | `52.0%` (`+57.93R`) |

- **Median `|EMA20 distance|`:** Winners vs Losers are virtually identical (`All: 0.924 vs 0.890 ATR`; `P1: 0.716 vs 0.687 ATR`; `P3: 1.350 vs 1.384 ATR`).
- **Pullback delay (`minsFromFirstPullback`):** `0m`: `48.4%` (`76/157`, CI `[40.7, 56.2]`); `5–10m`: `48.2%` (`200/415`, CI `[43.4, 53.0]`); `>=15m`: `48.1%` (`308/640`, CI `[44.3, 52.0]`). Completely flat!
- **Key asymmetry & broken conviction score:**
  - `P1_BUY >= 1 ATR` lagged (`43.2%`, `-4.11R`), **but the mirrored `P1_SELL >= 1 ATR` did the opposite (`57.5%`, `+20.73R`)**, positive in all three windows! So simple symmetric EMA-distance chasing does NOT explain failures.
  - **Conviction scoring is inverted on `P1`!** `P1 < 90` beat `P1 90+` by **`+6.2 pp`** (`51.8%` / `+59.16R` vs `45.6%` / `+6.34R`) consistently in every single window (`2024: +7.6 pp`, `2025_H1: +12.7 pp`, `2026: +2.8 pp`). On `P3`, score `90+` showed no edge (`47.6%` vs `47.0%`).

### C. Stop Placement Forensics (`624` SL Exits, `584` Winners)
- SL beyond known `3`-bar structural extreme: **`1,209 / 1,212`** (`582` winners, `627` losers). Only **`3`** trades had SL inside the extreme (`2` wins, `1` tiny `-0.0015R` loss).
- Winners moving `>= 0.5R` against entry before TP: **`207 / 584` (`35.4%`)**.
- Stopped trades hitting original TP within `4h` (capped at `17:30 UTC`): **`273 / 624` (`43.8%`)** — hindsight only.
- Fresh intervening break beyond SL after stop: **`478 / 624` (`76.6%`)**.
- Post-SL censored before `4h`: **`49 / 624`**. Gapped stops: **`10 / 1,212`**.
- *Interpretation:* Stops are NOT routinely placed inside recent noise; **`76.6%`** of stopped trades saw a real structural break past SL.

### D. Target & Invalidation Forensics
- Nearest valid opposing structural level (`MAPPED`: `1,138/1,212`, `48.5%` WR, CI `[45.6, 51.4]`; `UNMAPPED`: `74`).
- Opposing level reached BEFORE TP: **`130` winners** vs **`30` losers** (`4.8%` of losers).
- **Loss MFE distribution (`628` losers):**
  - `< 0.5R`: **`390` (`62.1%`)** — trade never really worked!
  - `0.5–1.0R`: **`192` (`30.6%`)**
  - `>= 1.0R`: **`46` (`7.3%`)**
- Median MFE / MAE: Winners `1.35R / 0.34R`; Losers `0.34R / 1.10R`.
- Defended-level invalidation timing: **`549/628` (`87.4%`)** losers invalidated *pre-SL* (`67` on SL); **`164/584` (`28.1%`)** winners also dipped through defended level pre-SL.

### E. Pipeline Funnel & Missed Trades (Shadow Zero-Cost — Never Added to Portfolio)
- Detected candidates: **`4,260`** (`rejectedCandidates`: `2,472`)
- Emitted signals: **`1,788`**
- Approved total incl. overlap: **`1,447`** (`unique non-overlap`: **`1,214`**, `OVERLAP_INFO`: **`233`**)
- `PENDING_REVIEW`: **`341`**
- Shadow outcomes (isolated zero-cost, `0` unknowns):
  - `OVERLAP_INFO` (`n = 233`): `101W / 132L`, **`43.3%`** WR (`95% CI: [37.1, 49.8]`), **`-8.84R`**
  - `PENDING_REVIEW` (`n = 341`): `153W / 188L`, **`44.9%`** WR (`95% CI: [39.7, 50.2]`), **`+3.09R`**
- *Takeaway:* Approvals are NOT missing hidden gems — both skipped pools performed **worse** than `Arm A` (`48.18%`).

---

## 5. Isolated Paper Replay: `Arm B` (`EARLY_P1_1M`) vs `Arm A` (`C1` Zero-Cost)

**Hypothesis tested:** Does entering `P1` earlier inside the `5m` bucket on the first closed `1m` EMA20 rejection + later `1m` confirmation close improve win rate / full TP rate and reach `60%` WR / `3–5` opps/day?

### Overall Comparison (`647` Eligible Days, Zero-Cost)

| Metric | `Arm A` (`C1`) | `Arm B` (`EARLY_P1_1M`) | Delta (`B − A`) |
| :--- | ---: | ---: | ---: |
| Executed trades (`W / L / F`) | `1,212` (`584 / 628 / 0`) | `1,908` (`922 / 986 / 0`) | `+696` |
| **Win Rate (`netR > 0 / closed`)** | **`48.18%`** (`[45.38, 51.00]`) | **`48.32%`** (`[46.09, 50.57]`) | **`+0.14 pp`** |
| **Paired 95% Day-Block Bootstrap CI (`ΔWR`)** | — | — | **`[-8.93 pp, +8.90 pp]`** |
| **Full TP Rate** | **`47.44%`** (`575`) | **`47.69%`** (`910`) | **`+0.25 pp`** |
| **Paired 95% Day-Block Bootstrap CI (`ΔFullTP`)** | — | — | **`[-8.70 pp, +8.96 pp]`** |
| Net R / Expectancy | `+91.63R` / `+0.0756R` | `+151.27R` / `+0.0793R` | `+59.64R` (pure volume) |
| Profit Factor | `1.15` | `1.15` | `0.00` |
| Max Drawdown (`R` / Equity%) | `16.99R` / `4.22%` | **`21.69R` / `5.34%`** | **`+4.70R` worse** |
| Unique Approvals (`per day`) | `1,214` (`1.88/day`) | **`4,606` (`7.12/day`)** | `+3,392` (`+5.24/day`) |
| Fills per Day (`>4/day` count) | `1.87/day` (`0`) | `2.95/day` (`0`) | `+1.08/day` |
| Zero-trade Days | `74` | `10` | `-64` |
| Days with `3–5` Approvals / `3–4` Executions | `175` / `175` | `180` / `388` | `+5` / `+213` |

### Window Stability (`Arm A` vs `Arm B`)

| Window | `Arm A` Trades / WR / Net R / MaxDD | `Arm B` Trades / WR / Net R / MaxDD | `ΔWR` |
| :--- | :--- | :--- | ---: |
| `2024` (`260d`) | `516` / `45.74%` / `+7.59R` / `16.99R` | `783` / `47.64%` / `+49.91R` / `16.11R` | `+1.90 pp` |
| `2025_H1` (`128d`) | `227` / `45.81%` / `+6.72R` / `15.20R` | `371` / `48.25%` / `+28.25R` / `10.10R` | `+2.44 pp` |
| `2026` (`259d`) | `469` / **`52.03%`** / `+77.31R` / `12.34R` | `754` / **`49.07%`** / `+73.12R` / **`21.69R`** | **`-2.96 pp`** |

### Trade-Level Mechanism & Displacement (`Arm B`)
- Early `1m` bucket funnel: `45,292` trend buckets scanned → `3,959` triggered → `184` rejected session/macro, `235` rejected stop bounds (`[0.75, 2.40] ATR`), `0` missing next bar → **`3,540` candidates**.
- Early `1m` trades executed in `Arm B`: **`1,248`** (`48.60%` WR, `+104.12R`).
- `earlyOnlyCount`: **`1,100`**.
- Matched-bucket outcome changes: `changedWins = 11`, `damagedWinners = 1`.
- **Heavy displacement:** **`lostArmATrades = 552`** (nearly half of `C1`!), **`displacedP3Trades = 95`** (`-0.46R`).
- `Arm B` skips: `busy = 1,418`, `risk = 1,280`, `dedup = 148`, `unfilled = 0` (`Arm A` skips: `busy = 0`, `risk = 2`).

### Separate Target Scorecard (`Arm B`)
- **60%+ Accuracy Target:** **FAIL** (`48.32%`, `-11.68 pp` short; 95% CI upper bound `50.57%` still far below `60%`).
- **3–5 Quality Opportunities/Day Target:** **PARTIAL / NOISE** (`2.95` fills/day, `180/647` days with `3–5` approvals, but flooded `7.12` unique approvals/day and increased MaxDD to `21.69R`).

---

## 6. Paired Winner/Loser Chart Evidence (`data/audit/charts/`)

All 6 pairs are matched on playbook, direction, session, and closest date with causal pre-entry `1m` candles + outcome reveal:

| Pair | Playbook / Dir / Session | Winner (`ID`, Entry / SL / TP, `netR`, `EMA`, `Score`, `1H/15m`) | Loser (`ID`, Entry / SL / TP, `netR`, `EMA`, `Score`, `1H/15m`) | Files |
| :--- | :--- | :--- | :--- | :--- |
| 1 | `P1` `LONG` `LONDON_MID` | `DOS_XAUUSD_SCALP_LONG_1736248800000` (`2644.03/2641.60/2647.05`, `+1.24R`, `EMA=+0.23`, `80`, `BULL/RANGE`) | `DOS_XAUUSD_SCALP_LONG_1736330100000` (`2653.68/2652.11/2655.67`, `-1.00R`, `EMA=+0.62`, `80`, `BEAR/BULL`, TP4h=`true`) | `pair-1-win.svg` / `pair-1-loss.svg` |
| 2 | `P1` `SHORT` `LONDON_OPEN` | `DOS_XAUUSD_SCALP_SHORT_1773387900000` (`5085.37/5095.26/5072.71`, `+1.28R`, `EMA=+0.90`, `95`, `BEAR/BEAR`) | `DOS_XAUUSD_SCALP_SHORT_1773391200000` (`5076.30/5086.78/5063.45`, `-1.00R`, `EMA=+0.64`, `98`, `BEAR/BEAR`, MFE=`0`) | `pair-2-win.svg` / `pair-2-loss.svg` |
| 3 | `P1` `LONG` `LONDON_OPEN` | `DOS_XAUUSD_SCALP_LONG_1705045800000` (`2037.94/2035.25/2041.33`, `+1.26R`, `EMA=+1.38`, `87`, `RANGE/BULL`) | `DOS_XAUUSD_SCALP_LONG_1704956700000` (`2034.59/2033.28/2036.21`, `-1.00R`, `EMA=+1.00`, `84`, `MIXED/BULL`, Opp=`0.46R`) | `pair-3-win.svg` / `pair-3-loss.svg` |
| 4 | `P3` `LONG` `LONDON_MID` | `DOS_XAUUSD_SCALP_LONG_1736847900000` (`2667.11/2664.35/2670.47`, `+1.22R`, `EMA=-1.44`, `94`, `BEAR/MIXED`) | `DOS_XAUUSD_SCALP_LONG_1736762700000` (`2680.76/2678.30/2683.93`, `-1.00R`, `EMA=-1.87`, `94`, `RANGE/BEAR`) | `pair-4-win.svg` / `pair-4-loss.svg` |
| 5 | `P3` `SHORT` `NY_OPEN_OVERLAP` | `DOS_XAUUSD_SCALP_SHORT_1704382200000` (`2045.63/2048.62/2041.85`, `+1.26R`, `EMA=-1.43`, `94`, `BULL/BEAR`) | `DOS_XAUUSD_SCALP_SHORT_1704728100000` (`2030.45/2034.28/2025.69`, `-1.00R`, `EMA=-1.93`, `94`, `BEAR/BEAR`, MFE=`0`) | `pair-5-win.svg` / `pair-5-loss.svg` |
| 6 | `P3` `SHORT` `ASIAN` | `DOS_XAUUSD_SCALP_SHORT_1742539200000` (`3032.38/3034.74/3029.50`, `+1.22R`, `EMA=-1.17`, `84`, `MIXED/BEAR`) | `DOS_XAUUSD_SCALP_SHORT_1742970900000` (`3024.65/3026.46/3022.25`, `-1.00R`, `EMA=-2.05`, `89`, `MIXED/MIXED`, TP4h=`true`) | `pair-6-win.svg` / `pair-6-loss.svg` |

**Counterexample (`P1 >= 1.0 ATR` winner):** `DOS_XAUUSD_SCALP_SHORT_1704441900000` (`2042.55 / SL 2044.93 / TP 2039.60`, `+1.24R`, `EMA=+1.121 ATR`, Score `84`, `MIXED/MIXED`, MFE `1.25R`, MAE `0.51R`) — file: `data/audit/charts/counterexample.svg`.

---

## 7. Strongest Supported Issue, Unknowns & Limitations

### Strongest Supported Issue
**The core directional & scoring edge — NOT entry timing or broker cost — is the bottleneck.** Even at zero spread/fees/slippage, `C1` only achieves `48.18%` WR (`PF 1.15`).
1. **`62.1%` (`390/628`) of losers never even reach `+0.5R`**, and **`76.6%` (`478/624`)** of stopped trades suffer a fresh structural break beyond SL.
2. **Conviction scoring (`90+`) is inverted on `P1`:** `P1 < 90` beat `P1 90+` by **`+6.2 pp`** (`51.8%` / `+59.16R` vs `45.6%` / `+6.34R`) in all three windows.
3. **`1H` swing alignment (`1H_ALIGNED`: `46.3%`) trailed `1H_OPPOSING` (`53.6%`) across all three windows**, showing the current regime classifier does not align cleanly with higher-timeframe structure.

### Limitations & What Remains Unknown
- `Arm B` (`EARLY_P1_1M`) intentionally scanned pre-bucket `5m/15m/1h` trend state without `v4-playbook-engine`'s full `DeskPsychology` non-limit checks (ADR exhaustion/climax) or opposing-wall room check (`opposingStatus: "UNMAPPED"`), while keeping session, macro, stop bounds, `1` open position, `4/day`, `-1.5R` daily lock, `3` consec losses, and cooldowns. Even with that looser gate (`4,606` approvals), WR failed to budge (`+0.14 pp`).
- `5,149` missing `1m` session bars (`1.21%`) leave `24` trades marked `MISSING_DATA` in the `60m` `±1R` check and `49` stopped trades censored within `4h`.
- No unseen post-`2026-12-30` market data was touched.

---

## 8. Final Decision

# **REJECT / NO IMPROVEMENT**

Do **NOT** promote `Arm B` (`EARLY_P1_1M`), and do **NOT** expect `5m`-to-`1m` faster entry timing alone to push `C1` toward `60%` win rate. The paired day-block bootstrap CI for `ΔwinRate` is **`[-8.93 pp, +8.90 pp]`** (`+0.14 pp` point estimate), `2026` win rate fell **`-2.96 pp`** (`52.03% → 49.07%`), MaxDD rose from **`16.99R` to `21.69R`**, approvals exploded to **`7.12/day`**, and `552` `Arm A` trades were displaced. All production files, profiles, UI, risk limits, and forward reserve remain untouched.
