# FINAGE DESK — Deep 8-Month Trader Intelligence & Accuracy Diagnosis

**Primary Strategy Studied (Actual Browser Default):** `V4_5_COMPOUNDER` (`B0`) — verified in `src/components/DeskDashboard.tsx:358`
**API Default When Omitted:** `V4_MULTI_PLAYBOOK_5M` (`src/core/production-profiles.ts`) — *not* used as primary
**Research Reference (Separate, Untouched):** `C1_SELECTIVE_LIQUIDITY` (`C1`) — *not* substituted for `B0`
**Execution Cost Mode:** Strict **ZERO-COST** (spread = `0`, commission = `0`, slippage = `0`, fee% = `0`, `costPreset` and `signalGateReferenceCostPreset` removed, runtime-asserted via `estimateRoundTripCost`)
**Data Archive:** `data/phase02b-candles.sqlite` (`candles_cache`, `XAUUSD`, SHA-256 `49b787a19c7b02f65094c747a423dd4fc3fca742c7a8a5656c9e95c304b477b5`)
**Forward Reserve Guard:** Strictly `< 2026-12-30T00:00:00.000Z` (`rowsFromDec30 = 0`)
**Code / Config Mutation:** **NONE** (`src/`, profiles, UI, risk limits, indicators, thresholds, and prior reports untouched)

---

## Executive Verdict

Across **30 eligible historical months (`1,298` zero-cost executed trades, `2024-01` to `2026-12-29`)**, the actual browser default `V4_5_COMPOUNDER` achieves:

- **Win Rate:** **`47.69%`** (`619W / 678L / 1BE`, 95% Wilson CI: `[44.98%, 50.41%]`)
- **Net Return:** **`+84.34R`** (`+0.0650R / trade`, **Profit Factor `1.12`**)
- **Selected 8 Months (`n = 336`):** **`49.40%`** (`166W / 169L / 1BE`, CI `[44.10%, 54.73%]`, `+36.84R`, `PF 1.22`)
- **Remaining 22 Months (`n = 962`):** **`47.09%`** (`453W / 509L / 0BE`, CI `[43.95%, 50.25%]`, `+47.50R`, `PF 1.09`)

**Core Trader & Statistical Truth:** At `1.25R` target (breakeven WR = `44.44%`), **`B0` has a real but thin `+3.25pp` edge over breakeven at zero cost — NOT a `60–65%` edge.** The wild month-to-month swing between `2025-02` (`33.33%`) and `2026-12` (`70.83%`) sits **dead inside pure binomial sampling noise**: a chi-square uniformity test across all 30 months yields **`χ² = 30.46` on `df = 29`** (expected under a constant `47.69%` coin: `29.0 ± 7.62`). No single indicator threshold, candle ratio, session filter, or SL tweak in the current feature set lifts `B0` anywhere near `60%` consistently across `2024`, `2025_H1`, and `2026`.

---

## Reconciliation & Runtime Parity Notes

1. **Exact CSV Row Reconciliation:**
   - `01_MONTHLY_PERFORMANCE.csv`: `30` months (`8` selected), `sum(executedTrades) = 1,298` = `03_ALL_EXECUTED_TRADES.csv` (`1,298` rows)
   - `04_PRE_ENTRY_MARKET_CONTEXT.csv`: `1,298` rows | `08_PRICE_MOVEMENT_ANALYSIS.csv`: `1,298` rows
   - `05_LOSING_TRADES_ANALYSIS.csv`: `169` rows (matches 8-month losses `169`)
   - `06_WINNING_TRADES_ANALYSIS.csv`: `166` rows (matches 8-month wins `166`)
   - `07_REJECTED_OPPORTUNITIES.csv`: `2,895` rows (`2,133` `REJECTED_CANDIDATE`, `505` `PENDING_REVIEW`, `251` `OVERLAP_INFO`, `6` `UNFILLED_APPROVED`)
   - `02_RAW_1M_CANDLES.csv`: `332,703` deduplicated real `1m` candles covering all 8 months + 24-day warmups (`33,017,885` bytes, `0` duplicates, `fsync` verified)
   - `1m` bars missing during active holds: `62 / 1,298` (`4.8%`), same-bar TP/SL ambiguity: **`0 / 1,298`**
2. **Browser `enableMacroNewsBlackout` Delta:**
   - `DeskDashboard.tsx` sends `enableMacroNewsBlackout = true`, while `OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER` leaves it `undefined` (`false`).
   - Exact zero-cost delta logged in `12_RESEARCH_MANIFEST.json`: **`2024` = `0` diff (`551`, `+15.78R`)**, **`2025_H1` = `0` diff (`246`, `+5.60R`)**, **`2026` = `2` trades (`501 → 499`, `+62.96R → +62.67R`, `-0.29R`)**. Material impact: **negligible**.
3. **Prior Cost-Inclusive Ref vs Zero-Cost:**
   - Removing spread/commission/slippage/reference cost shifted the 8 target months upward mainly by allowing borderline trades to pass `Fill-time Net R:R >= 0.95` and eliminating R drag (e.g., `2025-01`: `36.11% (13/36)` → **`47.62% (20/42)`**; `2025-02`: `25.81% (8/31)` → **`33.33% (12/36)`**; `2026-12`: `66.67% (28/42)` → **`70.83% (34/48)`**).

---

## 8-Month Zero-Cost Performance Comparison

| Month | Exec `n` | W / L / BE | Zero-Cost WR | Prev Cost-Incl Ref | Net R | PF | Max DD (R) | Sig/d | Fill/d | Avg Daily Range % |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `2025-01` | 42 | 20 / 22 / 0 | **47.62%** | 36.11% (13/36) | +2.75R | 1.13 | 4.26R | 3.00 | 1.91 | 0.93% |
| `2025-02` | 36 | 12 / 24 / 0 | **33.33%** | 25.81% (8/31) | -9.13R | 0.62 | 12.14R | 2.90 | 1.80 | 1.33% |
| `2026-01` | 39 | 21 / 18 / 0 | **53.85%** | 51.28% (20/39) | +8.48R | 1.47 | 5.02R | 2.95 | 1.77 | 2.79% |
| `2026-02` | 47 | 22 / 24 / 1 | **46.81%** | 47.83% (22/46) | +4.63R | 1.20 | 6.03R | 3.35 | 2.35 | 3.16% |
| `2026-03` | 35 | 16 / 19 / 0 | **45.71%** | 45.71% (16/35) | +0.55R | 1.03 | 11.02R | 3.14 | 1.59 | 3.42% |
| `2026-04` | 37 | 13 / 24 / 0 | **35.14%** | 36.11% (13/36) | -7.65R | 0.68 | 12.51R | 2.77 | 1.68 | 2.16% |
| `2026-08` | 52 | 28 / 24 / 0 | **53.85%** | 52.00% (26/50) | +9.51R | 1.40 | 5.89R | 3.52 | 2.48 | 2.00% |
| `2026-12` | 48 | 34 / 14 / 0 | **70.83%** | 66.67% (28/42) | +27.70R | 2.98 | 5.00R | 3.62 | 2.29 | 2.08% |

### The 6 Direct Month Comparisons (Two-Proportion Z-Tests)

| Comparison | Month A | Month B | Diff (B − A) | `z` | Two-Sided `p` | Statistical Reading |
|---|---|---|---:|---:|---:|---|
| `2025-01` vs `2026-01` | 47.62% (`42`) | 53.85% (`39`) | +6.23 pp | +0.560 | `0.5754` | Indistinguishable from noise |
| `2025-02` vs `2026-02` | 33.33% (`36`) | 46.81% (`47`) | +13.48 pp | +1.237 | `0.2160` | Indistinguishable from noise |
| `2026-03` vs `2026-04` | 45.71% (`35`) | 35.14% (`37`) | −10.58 pp | −0.915 | `0.3603` | Indistinguishable from noise |
| `2025-02` vs `2026-12` | 33.33% (`36`) | 70.83% (`48`) | **+37.50 pp** | **+3.417** | **`0.0006`** | Genuine regime + tail spread |
| `2026-04` vs `2026-12` | 35.14% (`37`) | 70.83% (`48`) | **+35.70 pp** | **+3.282** | **`0.0010`** | Genuine regime + tail spread |
| `2026-08` vs `2026-12` | 53.85% (`52`) | 70.83% (`48`) | +16.99 pp | +1.748 | `0.0804` | Borderline (small sample) |

---

## Matched Winner vs Loser Examples (Same Playbook, Direction & Session)

1. **P1 LONG (`LONDON_MID`, score `85` on both):**
   - **LOSS (`2025-02`):** `DOS_XAUUSD_SCALP_LONG_1739440800000` (`2025-02-13T10:05Z`) — Entry `2916.88`, SL `2913.10`, TP `2921.61` → SL (`-1.0R`, `196m`). **MFE reached `+1.164R`** then reversed; `H1 = BULL (WITH)`, `M15 = BEAR`, `emaD = +1.066 ATR`, `body = 0.535`, `oppR = 1.57`, `tp4h = false`.
   - **WIN (`2026-12`):** `DOS_XAUUSD_SCALP_LONG_1796120700000` (`2026-12-01T10:30Z`) — Entry `3654.81`, SL `3649.05`, TP `3662.03` → TP (`+1.25R`, `46m`). `MAE = 0.923R`, `MFE = 1.339R`; `H1 = RANGE (CONSOLIDATION)`, `M15 = BULL`, `emaD = +0.823 ATR`, `body = 0.578`, `oppR = 6.03`.
2. **P1 SHORT (`LONDON_OPEN`):**
   - **LOSS (`2026-04`):** `DOS_XAUUSD_SCALP_SHORT_1775548200000` (`2026-04-07T07:55Z`, **score `90`**) — Entry `4640.04`, SL `4648.38`, TP `4629.37` → SL (`-1.0R`, `6m`). Immediate failure: `MFE = 0.100R`, `body = 0.624`, `emaD = +1.060 ATR`, `tp4h = false`.
   - **WIN (`2026-12`):** `DOS_XAUUSD_SCALP_SHORT_1796886000000` (`2026-12-10T07:05Z`, **score `85`**) — Entry `3779.59`, SL `3788.14`, TP `3769.06` → TP (`+1.23R`, `50m`). `MFE = 1.652R`, `MAE = 0.341R`, `emaD = +0.344 ATR`, `body = 0.551`.
3. **P3 LONG (`ASIAN`):**
   - **LOSS (`2025-02`):** `DOS_XAUUSD_SCALP_LONG_1738651200000` (`2025-02-04T06:45Z`, score `84`) — Entry `2812.81`, SL `2810.42`, TP `2815.80` → SL (`-1.0R`, `39m`). `MFE = 0.663R`, `H1 = BULL (WITH)`, `M15 = BEAR`, **`tp4h = true` (hindsight recovery after stopping out)**.
   - **WIN (`2026-12`):** `DOS_XAUUSD_SCALP_LONG_1796798100000` (`2026-12-09T06:40Z`, score `89`) — Entry `3755.42`, SL `3749.68`, TP `3762.35` → TP (`+1.21R`, `56m`). `MAE = 0.896R`, `H1 = MIXED (CONSOLIDATION)`.
4. **P3 SHORT (`LONDON_MID` vs `LONDON_OPEN`):**
   - **LOSS (`2026-04`):** `DOS_XAUUSD_SCALP_SHORT_1775820600000` (`2026-04-10T11:35Z`, score `89`) — Entry `4759.42`, SL `4764.67`, TP `4752.88` → SL (`-1.0R`, `9m`). `MFE = 0.030R`, `H1 = BEAR (WITH)`, `tp4h = false`.
   - **WIN (`2026-12`):** `DOS_XAUUSD_SCALP_SHORT_1796802900000` (`2026-12-09T08:00Z`, score `94`) — Entry `3770.22`, SL `3775.95`, TP `3761.26` → TP (`+1.57R`, `6m`). `MFE = 1.819R`, `MAE = 0.001R`.

---

## Explicit Answers to All 20 Diagnostic Questions

### Q1. Why did `2025-01`, `2025-02`, and `2026-04` perform so poorly compared to `2026-12`?
Two factors: **(a) Trading costs distorted `2025-01` heavily** — at zero cost it jumped `+11.51pp` from `36.11%` (`13/36`) to `47.62%` (`20/42`, `+2.75R`), making it a completely normal month. **(b) True low-WR variance + broad tide-shift in `2026-12`:** Even at zero cost, `2025-02` (`33.33%`, `-9.13R`) and `2026-04` (`35.14%`, `-7.65R`) suffered elevated immediate SL rates (`66.7%` and `62.2%` vs `29.2%` in `2026-12`). In `2026-12`, **every single dimension won simultaneously** (LONG `69.2%`, SHORT `72.7%`, P1 `69.4%`, P3 `75.0%`, London `66.7%`, Overlap `76.5%`), alongside the highest trend-playbook share of all 30 months (`75.0%`). Across all 30 months, however, `χ² = 30.46 / df = 29` proves months as bad as `33%` and as good as `71%` occur naturally in a `47.7%` WR process.

### Q2. Why did `V4_5_COMPOUNDER` still fail to reach `60–65%` accuracy even with zero spread, fees, and slippage?
Because its core entry edge is **`47.69%` WR at `1.25R` TP** (`+3.25pp` above the `44.44%` breakeven, `PF = 1.12`). Removing costs only eliminates execution friction; it cannot turn a `48%` random-walk-heavy `5m` trigger into a `60%+` directional predictor.

### Q3. Are the differences between low and high months explained by market regime, structure, volatility, or mostly statistical variation?
**Mostly statistical variation plus broad directional cleanliness**, NOT a single switch. `Pearson r(trendShare, monthlyWR)` across all 30 months is only **`+0.164`** — e.g., `2024-03` had `68.3%` trend share yet `41.46%` WR, whereas `2025-03` had only `41.5%` trend share yet `60.98%` WR. Volatility (`avgDailyRangePct`) also did not drive accuracy: `2026-04` (`2.16%`) and `2026-12` (`2.08%`) had nearly identical daily range percentages yet differed by `35.7pp` (`p = 0.0010`).

### Q4. Which exact failure patterns happen most often in losing trades?
Across the 8 selected months (`169L` vs `166W`), **almost no pre-entry retail flag separates losers from winners cleanly:**
- `EXTENDED_EMA_GTE_1ATR`: `47.3%` L vs `43.4%` W
- `CONSOLIDATION_1H`: `42.0%` L vs `44.6%` W
- `HIGH_SCORE_90PLUS`: `41.4%` L vs `42.8%` W
- `MID_RANGE_LOCATION`: `29.0%` L vs `25.9%` W
- `WEAK_BODY_LT_045`: `22.5%` L vs `27.1%` W *(winners actually had MORE weak bodies!)*
- `SHALLOW_SWEEP`: `20.1%` L vs `25.3%` W
- `LOW_TARGET_SPACE_LT_1R`: `18.3%` L vs `12.7%` W (`+5.6pp`, but flipped in 2024 — see Q11)
- `GAPPED_STOP`: `3.0%` L (`5/169`) vs `0.0%` W (`10` across all 30m, `0W`, `-10.19R` total)
- **The ONLY clean separator is post-entry price action:** `61.9%` of all losses (`420/678`; `60.9%` in 8m) **never even reached `+0.50R`**, and `99.5%` of uncensored SL exits broke their defended level.

### Q5. Are trades failing immediately because of poor entry location / chasing, or late invalidation?
**Mainly immediate lack of follow-through / failed local reaction**, NOT chasing extended distance:
- `mean rAt_1m`: W `+0.048R` vs L `-0.032R` | `rAt_3m`: W `+0.117R` vs L `-0.084R` | `rAt_5m`: W `+0.156R` vs L `-0.115R` | `rAt_10m`: W `+0.236R` vs L `-0.155R`.
- `firstRace_025R`: Winners hit `+0.25R` first `399` vs `215` (`65.0%`); losers hit `-0.25R` first `407` vs `266` (`60.5%`).
- `firstRace_050R`: Winners hit `+0.50R` first `470` vs `148` (`76.1%`); losers hit `-0.50R` first `474` vs `204` (`69.9%`).
- Pre-entry `|EMA(20) dist|` is **identical** between winners (`0.981 ATR`) and losers (`0.981 ATR`), and `adrUsedPct` is actually *higher* in winners (`40.7%` vs `39.1%`).

### Q6. How often do stopped-out trades later reach TP, and does that justify widening stops?
**No — widening stops is NOT justified.** On uncensored SL exits (`n = 648` across 30m; `n = 158` in 8m):
- **TP hit within 4h post-SL:** `293 / 648` (**`45.2%`**) all 30m; `79 / 158` (`50.0%`) in 8m.
- **Continued beyond SL:** **`631 / 648` (`97.4%`)** all 30m; `153 / 158` (`96.8%`) in 8m.
- **Defended level broken post-SL:** **`645 / 648` (`99.5%`)** all 30m; `157 / 158` (`99.4%`) in 8m.
Even though roughly half eventually drift back to TP within 4 hours (typical of noisy intraday gold mean-reversion), **`97.4%` push further past SL and `99.5%` break the defended structure** — meaning wider stops turn manageable `-1R` losses into larger drawdowns.

### Q7. How often do losing trades reach `+0.50R` or `+1.00R` before stopping out, and how often do winning trades pull back `>=0.50R`?
Across all `1,298` trades:
- **Losses reaching `+0.25R`:** `404 / 678` (`59.6%`)
- **Losses reaching `+0.50R`:** `258 / 678` (`38.1%`) — conversely `420 / 678` (**`61.9%`**) never reached `+0.50R`
- **Losses reaching `+0.75R`:** `133 / 678` (`19.6%`)
- **Losses reaching `+1.00R` before SL:** only **`45 / 678` (`6.6%`)**
- **Winners dipping `>= 0.50R` adverse before TP:** **`214 / 619` (`34.6%`)** (`215` touched `-0.50R`, `97` touched `-0.75R`)
Because `34.6%` of winners experience `-0.50R` drawdown before TP while only `6.6%` of losers reach `+1.00R`, **naive tight breakeven/trailing stops destroy more winners than they save** (confirming Phase 09's negative finding on `C1_MANAGED_EXIT`).

### Q8. Does `1H` / `15m` / `5m` trend alignment actually help win rate?
**Shockingly, the OPPOSITE is true for causal pivot-based `H1` alignment — monotonically across BOTH playbooks AND out-of-sample (`OTHER_22M`)!**
- **All `H1` alignment (`n = 1,298`):**
  - `AGAINST` (`n = 197`): **`53.30% WR`**, **`+35.70R` (`PF 1.39`)** | `O22`: **`52.78%`** | By year: `2024 50.0%`, `2025_H1 65.7%`, `2026 51.4%`
  - `CONSOLIDATION` (`n = 521`): `48.75% WR`, `+47.51R` (`PF 1.18`)
  - `WITH` (`n = 580`): **`44.83% WR`**, **`+1.13R` (`PF 1.00`)** | `O22`: **`44.57%`** | By year: `2024 42.5%`, `2025_H1 38.0%`, `2026 51.1%`
- **Split by playbook:**
  - `P1` (`TREND_VALUE_PULLBACK`): `H1=WITH` `46.63%` (`+15.25R`) vs `H1=CONSOL` `49.45%` (`+28.75R`) vs **`H1=AGAINST` `55.36%` (`+24.17R`)** (`O22: 54.32%`)
  - `P3` (`RANGE_SWEEP_REVERSION`): `H1=WITH` **`42.26%` (`-14.12R`)** vs `H1=CONSOL` `47.97%` (`+18.76R`) vs **`H1=AGAINST` `50.59%` (`+11.53R`)** (`O22: 50.79%`)
- **Trader diagnosis:** Causal `(2,2)` pivot confirmation on `1H` **lags**. When `1H` finally prints `HH+HL` or `LH+LL` AND a `5m` pullback/sweep appears, the swing is often mature/exhausted (`WITH`). When `1H` has *not* turned yet (`AGAINST`), price action is catching an **early turn or fresh liquidity sweep**. (`15m` and `5m` alignment alone showed no consistent monotonic gap.)

### Q9. Does the current 6-pillar conviction score (`80–89` vs `90+`) reliably predict higher accuracy?
**No — it is flat to slightly INVERTED.**
- Overall `80–89` (`n = 747`): **`48.59% WR`**, **`+63.15R` (`PF 1.16`)**
- Overall `90+` (`n = 551`): **`46.46% WR`**, **`+21.19R` (`PF 1.07`)**
- **`P1` (`TREND_VALUE_PULLBACK`) specifically:**
  - **`P1 < 90` (`n = 376`):** **`51.86% WR`**, **`+58.38R` (`PF 1.32`)** (`2024: 51.5%`, `2025_H1: 50.0%`, `2026: 53.1%`; `O22: 51.26%`)
  - **`P1 90+` (`n = 352`):** **`46.02% WR`**, **`+9.79R` (`PF 1.05`)** (`2024: 44.1%`, `2025_H1: 37.9%`, `2026: 51.0%`; `O22: 44.44%`)
- **Exact mechanism discovered in `04` / `09`:** On EVERY `P1` trade, **55 out of 100 points are hard-coded constants** (`p1Mtf = 30.0`, `p3Trap = 15.0`, `p5Target = 10.0`, zero variance). Therefore, `90+` only selects trades with **higher `p2Value` (closer to EMA20: `0.530` vs `0.864` ATR)**, **higher `p4Candle` (bigger body ratio: `0.664` vs `0.589`)**, and **fewer `-8pt` soft opposing-magnet penalties (`-0.636` vs `-3.085`)** — every single one of which performed slightly *worse*!

### Q10. Are any active indicators redundant, zero-variance, or counter-productive?
- **Zero-variance on `P1` (`55/100` score pts):** `Pillar 1 (MTF = 30)`, `Pillar 3 (Trap = 15)`, `Pillar 5 (Target = 10)`.
- **Zero separation between W and L:**
  - `|EMA(20) dist|`: W `0.981` vs L `0.981` ATR
  - `ATR Ratio`: W `1.098` vs L `1.108`
  - `Trigger Bar Range (ATR)`: W `1.122` vs L `1.103`
  - `ADR(10) Used %`: W `40.75%` vs L `39.11%` (at `>=75%`: `47.62%` vs `<75%`: `47.69%`)
  - `Trigger Body Ratio`: **slightly counter-productive** — `<0.45` (`n=314`) won **`50.96%` (`+42.41R`)** vs `>=0.45` (`n=984`) **`46.65%` (`+41.93R`)** (`O22: 49.78% vs 46.24%`).
- **Inactive in `B0` (documented accurately):** `Market Behaviour (P3 Shadow)` and `Liquidity Trap Strict (C1/B7)` are disabled in `V4_5_COMPOUNDER`.

### Q11. Does opposing structure/liquidity space predict failures?
**No — neither the engine's magnet distance nor the shadow opposing-space metric separates winners from losers reliably.**
- **Engine opposing wall `< 1.25R` (`n = 246`):** **`50.00% WR` (`+27.00R`)**, identical in `O22` (`50.00%`) vs `>= 1.25R` (`n = 877`): **`47.09% WR` (`+48.01R`)**. (This is why `convPen = -8` accidentally improved `P1_<90`!)
- **Shadow `opposingSpaceR < 1.0R`:** `2024 = 56.9%` (`58/102`), `2025_H1 = 47.2%` (`17/36`), `2026 = 45.9%` (`39/85`) — **unstable/flipped across years**, not a reliable blocker.
- `softMagnetWarning` flag was `NO` on all `1,298` executed rows (already converted into `convPen = -8`).

### Q12. Which playbook and direction drive the strategy's weakness?
- **`TREND_VALUE_PULLBACK` (`P1`, `n = 728`):** **`49.04% WR`**, **`+68.17R` (`PF 1.18`)** — generates **`80.8%`** of total zero-cost profits!
  - `P1 LONG`: `48.05%` (`197/410`, `+30.09R`, `PF 1.14`)
  - `P1 SHORT`: `50.31%` (`160/318`, `+38.08R`, `PF 1.24`) — though swung wildly (`45.5%` / `38.3%` / `57.1%`)
- **`RANGE_SWEEP_REVERSION` (`P3`, `n = 570`):** **`45.96% WR`**, **`+16.17R` (`PF 1.05`)** — barely above breakeven *even at zero cost*.
  - `P3 LONG`: `48.11%` (`140/291`, `+20.09R`, `PF 1.13`)
  - **`P3 SHORT`: `43.73%` (`122/279`, `-3.92R`, `PF 0.97`)** — **underperformed in ALL 3 years** (`2024: 41.8%`, `2025_H1: 44.3%`, `2026: 45.8%`) — consistent with gold's structural 2024–2026 secular uptrend punishing short range fades.

### Q13. Do specific sessions (`Asian`, `London`, `NY Overlap`, `NY Late`) explain the accuracy problem?
**No.** Across all `1,298` trades, sessions cluster tightly around `47–49%`:
- `ASIAN` (`n=114`): `49.12%` (`+11.21R`, `PF 1.19`)
- `LONDON_OPEN` (`n=313`): `48.24%` (`+26.19R`, `PF 1.16`)
- `NY_OPEN_OVERLAP` (`n=389`): `47.81%` (`+23.35R`, `PF 1.12`)
- `LONDON_MID` (`n=399`): `47.37%` (`+23.26R`, `PF 1.11`)
- `NY_LATE` (`n=83`): `44.58%` (`+0.33R`, `PF 1.01`) — smallest sample, CI `[34.36%, 55.27%]` overlaps every other session.

### Q14. Does entry location (`DISCOUNT` / `MID_RANGE_EQ` / `PREMIUM` dealing range) consistently help?
**Partially/regime-dependently — NOT robust enough alone:**
- `DISCOUNT` (`n=440`): `49.77%` (`+46.97R`, `PF 1.21`) — **driven almost entirely by 2026!** (`2024: 44.6%`, `2025_H1: 43.9%`, `2026: 57.5%`).
- `MID_RANGE_EQ` (`n=327`): `48.62%` (`+27.57R`, `PF 1.17`).
- `PREMIUM` (`n=531`): `45.39%` (`+9.80R`, `PF 1.03`) — flat across all 3 years (`45.9%`, `45.9%`, `44.4%`).
- Unexpected nuance: `SHORT DISCOUNT` (`n=148`) won `55.41%` (`+34.65R`) and `LONG MID` (`n=175`) won `52.57%` (`+30.49R`), suggesting breakout/continuation entries in gold outperformed classic textbook "sell premium / buy discount" fades.

### Q15. Are rejected, pending, or overlapping setups hiding better opportunities (`>= 60%`)?
**No.** Full isolated counterfactual shadow simulations prove there is **no hidden `60%` goldmine** being blocked:
- `PENDING_REVIEW` (`505` signals held back by `AUTO_A_PLUS_PLUS_HIGH_ATR` policy, `504` resolved): **`46.63% WR`** (CI `[42.31%, 50.99%]`, `+22.64R`) — **slightly worse** than executed trades (`47.69%`).
- `OVERLAP_INFO` (`251` signals skipped while position open, `250` resolved): **`44.00% WR`** (CI `[37.98%, 50.20%]`, **`-5.56R`**) — below breakeven!
- `UNFILLED_APPROVED` (`6` signals): all failed `Fill-time Net R:R < 0.95` (`0.70` to `0.94`).
- `REJECTED_CANDIDATE` (`2,133` pre-dossier rejects): `1,230` psychology guard (`527` ADR>85%, `389` tilt lock 2 losses, `169` post-loss cooldown, `72` daily trade cap, `36` post-win cooldown, `36` overextended, `1` daily profit protect), `528` stop too wide, `375` opposing magnet. Note: shadow outcomes are not simulated for pre-dossier rejects without full stop/target construction.

### Q16. How well does execution frequency match the `3–5` daily opportunities target?
- Across the 8 target months: **`2.77` to `3.62` raw signals/day**, resulting in **`1.59` to `2.48` executed fills/day**.
- Because `B0`'s base edge is only `47.7%`, **increasing trade count without first raising true setup expectancy will only amplify noise and real-world cost drag.**

### Q17. Are gapped stops, missing candles, or lookahead bugs contaminating these results?
- **No lookahead / zero cost violations:** All `1,298` trades ran through the canonical causal engine with zero-cost runtime assertion passing and `0` rows from `>= 2026-12-30`.
- **Same-bar TP/SL ambiguity:** `0 / 1,298`.
- **Crossed data gap:** `6 / 1,298` (`4W/2L`, `+2.88R`, negligible).
- **Gapped through stop:** `10 / 1,298` (`0W/10L`, `-10.19R`, worst `-1.07R`) — minor tail impact (`-0.008R/trade`).
- **Missing 1m bars during hold:** `62 / 1,298` (`4.8%`, balanced: `5.2%` W vs `4.4%` L).

### Q18. What are the unavailable data fields that limit what historical candle research can prove?
Recorded explicitly in `12_RESEARCH_MANIFEST.json`: **`institutionalOrderFlow`**, **`exchangeLevel2Depth`**, **`realBrokerSpreadHistory`**, and **`tickByTickIntrabarOrder`**. On `XAUUSD` spot CFDs, we only observe broker/feed OHLC + tick volume, never resting limit-book liquidity or aggressive buyer/seller delta.

### Q19. What are the strongest repeatable differences between winners and losers across ALL 3 years (`2024`, `2025_H1`, `2026`)?
Only **three** pre-entry patterns held the same sign in every single year (`2024`, `2025_H1`, `2026`) — and **none** exceeds `~55%` on its own:
1. **Causal `H1` alignment `AGAINST` beat `WITH`** (`53.3%` vs `44.8%`, `+8.5pp`, `p = 0.0395`; `2024`: `50.0% vs 42.5%`, `2025_H1`: `65.7% vs 38.0%`, `2026`: `51.4% vs 51.1%`).
2. **`P1` score `<90` beat `P1` score `90+`** (`51.9%` vs `46.0%`, `+5.8pp`, `p = 0.115`; `2024`: `51.5% vs 44.1%`, `2025_H1`: `50.0% vs 37.9%`, `2026`: `53.1% vs 51.0%`).
3. **`P3` short fades (`RANGE_SWEEP_REVERSION_SHORT`) lagged every year** (`43.7%`, `-3.92R`, `PF 0.97`; `2024`: `41.8%`, `2025_H1`: `44.3%`, `2026`: `45.8%`).

### Q20. What is the single honest scientific conclusion about achieving `60–65%` accuracy with the current system?
**It cannot be reached by tuning `V4_5_COMPOUNDER` (`B0`) indicators, scoring thresholds, sessions, or SL/TP ratios.** Every existing feature in `B0` sits inside a `44–55%` band over `1,298` zero-cost trades (`47.69%` overall, `χ² = 30.46 / df = 29`). Expecting `60–65%` WR with `1.25R` TP (`PF ~ 1.88–2.32`) from a `5m` single-instrument OHLC trigger with `55/100` constant score points is unrealistic without a fundamentally different, genuinely predictive edge tested strictly out-of-sample on unseen post-`2026-12-30` data.

---

## Ranked Evidence-Based Improvements (Research Hypotheses Only — Do NOT Implement Yet)

| Rank | Hypothesis | Evidence Supporting It | Expected Realism | Status |
|---:|---|---|---|---|
| **1** | **De-duplicate / re-design the broken 6-pillar conviction score** (`55/100` pts constant on P1; `90+` underperforms `<90` in all 3 years; `-8` soft-magnet penalty inversely selects winners) | `P1 <90`: `51.86%` (`+58.38R`) vs `P1 90+`: `46.02%` (`+9.79R`) | Fixes a broken approval gate (`autoApprovePolicy`) | Unverified forward |
| **2** | **Audit / rethink `RANGE_SWEEP_REVERSION_SHORT` & `H1=WITH` counter-momentum entries** | `P3 SHORT`: `43.73%` (`-3.92R`, negative all 3 yrs); `P3 + H1=WITH`: **`42.26%` (`-14.12R`)** | Trims structural drag rather than chasing `65%` | Unverified forward |
| **3** | **Investigate lagging causal `H1 (2,2)` pivot timing** (fresh structural turns `AGAINST` beat mature `WITH` swings `+8.47pp`, `p=0.0395`) | Monotonic in both `P1` (`55.4/49.5/46.6%`) and `P3` (`50.6/48.0/42.3%`) across `O22` | Most promising genuine market-structure hypothesis | Needs unseen validation |
| **4** | **Retire naive indicator-threshold tuning (`EMA dist`, `ADR%`, `bodyRatio`, `ATR ratio`, `opposingSpaceR`)** | Zero or inverted separation over `1,298` trades | Saves time and prevents overfitting | Reject tuning |
| **5** | **Do NOT widen SL or add tight `+0.5R/+1.0R` breakeven stops** | `97.4%` continue past SL (`99.5%` break defended level); `34.6%` of winners dip `≥0.50R` while only `6.6%` of losers reach `+1.0R` | Prevents damaging trade management | Reject |

---

## Final Recommendation

**HOLD / DO NOT DEPLOY OR TUNE `V4_5_COMPOUNDER` FOR A `60–65%` TARGET.** Keep production unchanged, preserve the untouched post-`2026-12-30` forward reserve, and treat the current `B0` engine honestly as a **`~47.7%` zero-cost WR / `PF ~1.12` marginal baseline** (even weaker once live spread/slippage return). If future research is authorized separately, focus on **early-vs-late swing maturity (`H1` pivot lag) and replacing the constant-heavy conviction score** — and validate any hypothesis strictly on frozen unseen forward data rather than re-optimizing these 30 months.
