# V4.4_SCALP_MASTER — Deep Audit, Reconciliation & Walk-Forward Ablation Report

- **Generated:** 2026-12-27T06:49:30.028Z
- **Canonical Dataset:** `data/v42-2026-cache.sqlite` (204,207 eval `XAUUSD` 1m bars across 7 months + 266,501 real `EURUSD` 1m bars)
- **Outage Definition:** Trade crossing `> 60m` consecutive eligible market-open missing `1m` bars (isolates `2026-09-10T11:15Z -> 2026-09-11T20:01Z`, 1,966m)
- **Walk-Forward Splits (Ex-Outage):** `H1` = `2026-01, 02, 03, 09` (4 months) | `H2` = `2026-10, 11, 12` (3 months)
- **News Blackout File:** `data/news-blackouts.json` — **FULL (32 verified 2026 FOMC/NFP/CPI events, DST-adjusted UTC)** (Federal Reserve & BLS 2026 release schedules, incl. rescheduled Feb 2026 Jan-reference releases)
- **EURUSD Cross-Asset Feed:** **ACTIVE & CACHED** (266,501 real Finage 1m bars across all 7 target months)
- **Runtime:** 84.4s

## 1. Phase 0 Root-Cause & Audit Reconciliation Table

| # | Item | Exact `file:line` & Root Cause / Formula | Fix Applied |
| :---: | :--- | :--- | :--- |
| 1 | Silent `V4 -> V1` check | `src/server/runtime.ts:471-475` & `src/core/production-profiles.ts:361-366`: defaults `SCALP` to `V4_MULTI_PLAYBOOK_5M`; only routes to `EXTERNAL_SWEEP_V1` when `useBaseline=true` or explicit `scalpVariant="EXTERNAL_SWEEP_V1"`. | Added explicit retired-V1 warning banner in `src/core/report-builder.ts`, kept `scalpVariant` pinned in UI guardrails bar, verified `useBaseline` is strictly opt-in. |
| 2 | `softMagnetWarning` vs `opposingWallDistR` mismatch | `src/core/v4-playbook-engine.ts:1502-1557`: `softMagnetWarning` prints `frNetRR = (frontRunPrice - entry - cost) / (grossRisk + cost)` using `0.1 * trigAtr` buffer, while `opposingWallDistR` uses raw `nearest.price` (~0.04R–0.09R higher). | Added exact `opposingWallDistNetR` on `TradeDossier` matching `softMagnetWarning`, preserved `opposingWallDistR`, and aligned `hardOpposingWallDistR` gating on `opposingWallDistNetR`. |
| 3a | `Jan #18` (`DOS_XAUUSD_SCALP_LONG_1769077500000`) | **No sim bug.** `intendedEntry=4826.77`, `SL=4820.00`, `TP=4837.25` (static 1.35R anchored to intended). Actual fill `2026-01-22T10:31Z` at `4825.42443` (`open=4825.17443 + $0.25`), `rawRisk=5.42443`, `plannedRisk=5.74443`. Peak `11:57Z` `high=4836.40687` ($0.84 shy of TP; max gap only 4m `12:19Z->12:23Z`). `mfeR = favMove/plannedRisk = +1.912R` (`netMfeR = +1.856R`, `grossMfeR = +2.025R`). Reversed to SL `4820.00` at `12:59Z` (`low=4819.3188`, `open=4822.5356`). | Verified honest physics; documented exact 1m bar trace and formula difference. |
| 3b | `Mar 2026-03-16 10:49Z` misleading msg | `src/core/sweep-trigger.ts:502-539`: loop tracks max `bestNetRR = 9.55` (`H4_SWING_HIGH > maxTargetRR 4.0`) while nearest magnet `< minNetRR 1.80`. Line 515 checked `opposingMagnets[0]` only, leaving `chosenTarget=null`, printing `bestNetRR 9.55 < min 1.80`. | Tracked `nearestMagnet`/`nearestNetRR` separately and updated `reasonDetail` to distinguish nearest `< min` vs farther `> max cap` without altering V1 emission parity. |
| 4 | Cache-overwrite guard | `src/data/finage-rest.ts:549-573`: `onNewBars` previously pushed freshly fetched chunks blindly. | Added per-chunk guard comparing canonical fetched vs cached bar counts; skips gappier refetches, preserves cache, emits `SKIPPED_GAPPIER_REFETCH` warning in `fetchReport.warnings`. (`src/db/store.ts:146` 105-day cap untouched.) |
| 5 | `V4.2` reconciliation | Live replay reconciliation computed directly in Section 2 below (`C3b` vs `C5_FIXED_1_25`, `C5_SPLIT_60` vs `SPLIT60_A+A`, and all 32 replacement `A+` trades). | Fully reconciled below. |
| 6 | `byDealingRangeBucket` + Ex-Outage + stale spread | `src/core/report-builder.ts:636-640` only read `d.dealingRangeBucket` (ignored `d.psychologyContext.dealingRangePos`), lacked `exOutagePortfolioSummary`, and didn't tag closed-market `liveSpread`. | Added `bucketDealingRangePos` fallback, `exOutagePortfolioSummary` in JSON/MD, `crossedOutage` tracking in `sim-helpers.ts`/`range-analyzer.ts`, and `informational (stale/closed-market)` spread tag. |
| 7 | `getBaseRiskPctForTier` | `src/core/portfolio-risk.ts:75-97`: accepts `gradeARiskMult=0.5`; `A_PLUS = fullRisk`, `HIGH_VOL_A_PLUS / ADR_EXPANSION_A_PLUS = 0.5*fullRisk`, `GRADE_A = gradeARiskMult*fullRisk`, `OTHER = 0.5*fullRisk`. `FLAT_0_25` returns 0 for `GRADE_A` when `gradeARiskMult===0`. | Verified explicit & clean; no hidden drift. |
| 8 | `costPreset` math | `src/core/types.ts:744-762`: `RAW_ECN` = `$0.14 + $0.07 + 2×$0.02 = $0.25/oz`; `MODERATE_LIVE` = `$0.23 + $0.07 + 2×$0.05 = $0.40/oz`; `FINAGE_STRESS` = `$0.30 + $0.07 + 2×$0.10 = $0.57/oz` (`=== DEFAULT_COSTS.XAUUSD`). | Verified exact. |

## 2. `V4.2` Reconciliation Diffs & Complete Replacement `A+` Trade Table

### 2A. `C3b_GATES_DR88` vs `C5_FIXED_1_25`
- Config diff: `exitModel: undefined` vs `exitModel: "FIXED_1_25"`
- `C3b_GATES_DR88`: Raw `301t` `+57.42R` (PF `1.39`) | Ex-Outage `300t` `+50.68R` (PF `1.35`)
- `C5_FIXED_1_25`:  Raw `301t` `+57.42R` (PF `1.39`) | Ex-Outage `300t` `+50.68R` (PF `1.35`)
- Trade-by-trade diff (Ex-Outage): Blocked `0` (`+0.00R`), Added `0` (`+0.00R`)

### 2B. `C5_SPLIT_60_0_90R_2_0R` vs `SPLIT60_A+A` vs `SPLIT60_A+_ONLY`
- `C5_SPLIT_60_0_90R_2_0R` (`enforcePolicy: false`): Raw `321t` `+48.56R` | Ex-Outage `320t` `+41.82R` | Embedded `A+` subset: `255t` `+41.21R`
- `SPLIT60_A+A` (`enforcePolicy: true, AUTO_A_PLUS_A`): Raw `305t` `+33.87R` | Ex-Outage `304t` `+27.14R`
  - Diff vs `C5_SPLIT_60` (Ex-Outage): Removed `23t` (`18W/5L/0BE`, `+11.51R`), Admitted `7t` (`2W/5L/0BE`, `-3.18R`)
- `SPLIT60_A+_ONLY` (`enforcePolicy: true, AUTO_A_PLUS_ONLY`): Raw `280t` `+26.84R` | Ex-Outage `279t` `+20.11R`
  - Replacement `A+` trades admitted when Grade A/B blocked: **32** trades (`-8.95R`), dropped from `C5_SPLIT_60` A+ subset: **7** trades (`+5.42R`)

### 2C. Complete Replacement `A+` Trade Table (`SPLIT60_A+_ONLY` vs `C5_SPLIT_60` A+ Subset — 32 Rows)

| # | Month | Dossier ID | Signal UTC | Dir | Playbook | Magnet | Session | Score | Entry | SL | TP | Exit | Outcome | Net R | Exit Reason | Outage? |
| ---: | :--- | :--- | :--- | :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- | ---: | :--- | :---: |
| 1 | 2026-01 | `DOS_XAUUSD_SCALP_LONG_1767347400000` | 2026-01-02T09:50Z | LONG | TREND_VALUE_PULLBACK | P1_WICK_EMA20_PULLBACK | LONDON_MID | 93 | 4389.61 | 4385.85 | 4398.00 | 4385.85 | LOSS | -1.000R | SL | NO |
| 2 | 2026-01 | `DOS_XAUUSD_SCALP_LONG_1767354000000` | 2026-01-02T11:40Z | LONG | TREND_VALUE_PULLBACK | P1_SWEEP_EMA20_PULLBACK | LONDON_MID | 86 | 4395.40 | 4390.84 | 4405.51 | 4390.84 | LOSS | -1.000R | SL | NO |
| 3 | 2026-01 | `DOS_XAUUSD_SCALP_LONG_1768307100000` | 2026-01-13T12:25Z | LONG | RANGE_SWEEP_REVERSION | P3_RANGE_DR24_LOW | NY_OPEN_OVERLAP | 86 | 4580.86 | 4577.03 | 4589.54 | 4589.54 | WIN | +1.353R | TP1_TP2 | NO |
| 4 | 2026-01 | `DOS_XAUUSD_SCALP_LONG_1768394700000` | 2026-01-14T12:45Z | LONG | TREND_VALUE_PULLBACK | P1_FVG_EMA20_PULLBACK | NY_OPEN_OVERLAP | 82 | 4636.29 | 4632.81 | 4644.09 | 4636.80 | WIN | +0.549R | TP1_BE | NO |
| 5 | 2026-01 | `DOS_XAUUSD_SCALP_LONG_1768402200000` | 2026-01-14T14:50Z | LONG | RANGE_SWEEP_REVERSION | P3_RANGE_DR24_LOW | NY_OPEN_OVERLAP | 88 | 4613.48 | 4604.72 | 4631.96 | 4604.72 | LOSS | -1.000R | SL | NO |
| 6 | 2026-01 | `DOS_XAUUSD_SCALP_LONG_1768411500000` | 2026-01-14T17:25Z | LONG | RANGE_SWEEP_REVERSION | P3_RANGE_DR24_LOW | NY_LATE | 84 | 4611.59 | 4603.78 | 4627.90 | 4603.78 | LOSS | -1.000R | SL | NO |
| 7 | 2026-01 | `DOS_XAUUSD_SCALP_LONG_1768477800000` | 2026-01-15T11:50Z | LONG | TREND_VALUE_PULLBACK | P1_SWEEP_EMA20_PULLBACK | LONDON_MID | 96 | 4618.59 | 4614.71 | 4629.14 | 4614.71 | LOSS | -1.000R | SL | NO |
| 8 | 2026-01 | `DOS_XAUUSD_SCALP_LONG_1768829100000` | 2026-01-19T13:25Z | LONG | TREND_VALUE_PULLBACK | P1_SWEEP_EMA20_PULLBACK | NY_OPEN_OVERLAP | 82 | 4672.13 | 4667.71 | 4678.28 | 4667.71 | LOSS | -1.000R | SL | NO |
| 9 | 2026-01 | `DOS_XAUUSD_SCALP_LONG_1769089500000` | 2026-01-22T13:45Z | LONG | RANGE_SWEEP_REVERSION | P3_RANGE_LONDON_LOW | NY_OPEN_OVERLAP | 86 | 4815.72 | 4809.02 | 4828.59 | 4828.59 | WIN | +1.251R | TP1_TP2 | NO |
| 10 | 2026-01 | `DOS_XAUUSD_SCALP_SHORT_1769529600000` | 2026-01-27T16:00Z | SHORT | RANGE_SWEEP_REVERSION | P3_RANGE_DR24_HIGH | NY_LATE | 94 | 5085.67 | 5095.42 | 5065.21 | 5095.42 | LOSS | -1.000R | SL | NO |
| 11 | 2026-02 | `DOS_XAUUSD_SCALP_SHORT_1771247400000` | 2026-02-16T13:10Z | SHORT | TREND_VALUE_PULLBACK | P1_SWEEP_EMA20_PULLBACK | NY_OPEN_OVERLAP | 84 | 4997.95 | 5004.96 | 4982.85 | 4997.26 | WIN | +0.565R | TP1_BE | NO |
| 12 | 2026-02 | `DOS_XAUUSD_SCALP_SHORT_1771416600000` | 2026-02-18T12:10Z | SHORT | RANGE_SWEEP_REVERSION | P3_RANGE_DR24_HIGH | NY_OPEN_OVERLAP | 91 | 4921.62 | 4927.80 | 4908.18 | 4927.80 | LOSS | -1.000R | SL | NO |
| 13 | 2026-02 | `DOS_XAUUSD_SCALP_LONG_1771832100000` | 2026-02-23T07:35Z | LONG | RANGE_SWEEP_REVERSION | P3_RANGE_ASIA_LOW | LONDON_OPEN | 86 | 5132.88 | 5123.14 | 5153.32 | 5123.14 | LOSS | -1.000R | SL | NO |
| 14 | 2026-03 | `DOS_XAUUSD_SCALP_LONG_1772639400000` | 2026-03-04T15:50Z | LONG | RANGE_SWEEP_REVERSION | P3_RANGE_LONDON_LOW | NY_OPEN_OVERLAP | 86 | 5149.26 | 5130.01 | 5189.41 | 5130.01 | LOSS | -1.000R | SL | NO |
| 15 | 2026-03 | `DOS_XAUUSD_SCALP_SHORT_1773651300000` | 2026-03-16T08:55Z | SHORT | TREND_VALUE_PULLBACK | P1_SWEEP_EMA20_PULLBACK | LONDON_OPEN | 84 | 4990.90 | 5000.35 | 4971.28 | 4990.09 | WIN | +0.550R | TP1_BE | NO |
| 16 | 2026-03 | `DOS_XAUUSD_SCALP_SHORT_1774521300000` | 2026-03-26T10:35Z | SHORT | TREND_VALUE_PULLBACK | P1_WICK_EMA20_PULLBACK | LONDON_MID | 85 | 4430.83 | 4452.16 | 4387.27 | 4452.16 | LOSS | -1.000R | SL | NO |
| 17 | 2026-09 | `DOS_XAUUSD_SCALP_LONG_1788425100000` | 2026-09-03T08:45Z | LONG | TREND_VALUE_PULLBACK | P1_FVG_EMA20_PULLBACK | LONDON_OPEN | 84 | 4438.82 | 4430.16 | 4457.73 | 4430.16 | LOSS | -1.000R | SL | NO |
| 18 | 2026-09 | `DOS_XAUUSD_SCALP_SHORT_1788771000000` | 2026-09-07T08:50Z | SHORT | RANGE_SWEEP_REVERSION | P3_RANGE_PDH | LONDON_OPEN | 83 | 4432.28 | 4435.66 | 4424.56 | 4431.78 | WIN | +0.559R | TP1_BE | NO |
| 19 | 2026-09 | `DOS_XAUUSD_SCALP_SHORT_1788798900000` | 2026-09-07T16:35Z | SHORT | TREND_VALUE_PULLBACK | P1_SWEEP_EMA20_PULLBACK | NY_LATE | 85 | 4394.39 | 4399.70 | 4382.63 | 4399.70 | LOSS | -1.000R | SL | NO |
| 20 | 2026-09 | `DOS_XAUUSD_SCALP_LONG_1788885300000` | 2026-09-08T16:35Z | LONG | RANGE_SWEEP_REVERSION | P3_RANGE_ASIA_LOW | NY_LATE | 84 | 4403.03 | 4397.06 | 4418.78 | 4397.06 | LOSS | -1.000R | SL | NO |
| 21 | 2026-09 | `DOS_XAUUSD_SCALP_SHORT_1790677800000` | 2026-09-29T10:30Z | SHORT | RANGE_SWEEP_REVERSION | P3_RANGE_DR24_HIGH | LONDON_MID | 81 | 4147.88 | 4152.13 | 4139.17 | 4152.13 | LOSS | -1.000R | SL | NO |
| 22 | 2026-10 | `DOS_XAUUSD_SCALP_SHORT_1790850900000` | 2026-10-01T10:35Z | SHORT | RANGE_SWEEP_REVERSION | P3_RANGE_DR24_HIGH | LONDON_MID | 84 | 4169.09 | 4174.36 | 4157.44 | 4174.36 | LOSS | -1.000R | SL | NO |
| 23 | 2026-10 | `DOS_XAUUSD_SCALP_LONG_1791450000000` | 2026-10-08T09:00Z | LONG | TREND_VALUE_PULLBACK | P1_FVG_EMA20_PULLBACK | LONDON_MID | 90 | 4130.74 | 4124.13 | 4139.08 | 4124.13 | LOSS | -1.000R | SL | NO |
| 24 | 2026-10 | `DOS_XAUUSD_SCALP_SHORT_1791480000000` | 2026-10-08T17:20Z | SHORT | RANGE_SWEEP_REVERSION | P3_RANGE_H4_SWING_HIGH | NY_LATE | 86 | 4136.56 | 4148.35 | 4112.59 | 4135.63 | WIN | +0.542R | TP1_BE | NO |
| 25 | 2026-10 | `DOS_XAUUSD_SCALP_SHORT_1792488300000` | 2026-10-20T09:25Z | SHORT | TREND_VALUE_PULLBACK | P1_SWEEP_EMA20_PULLBACK | LONDON_MID | 88 | 4120.89 | 4128.44 | 4104.74 | 4120.17 | WIN | +0.564R | TP1_BE | NO |
| 26 | 2026-10 | `DOS_XAUUSD_SCALP_SHORT_1792501800000` | 2026-10-20T13:10Z | SHORT | TREND_VALUE_PULLBACK | P1_FVG_EMA20_PULLBACK | NY_OPEN_OVERLAP | 84 | 4114.49 | 4122.89 | 4096.88 | 4122.89 | LOSS | -1.000R | SL | NO |
| 27 | 2026-10 | `DOS_XAUUSD_SCALP_SHORT_1792507500000` | 2026-10-20T14:45Z | SHORT | RANGE_SWEEP_REVERSION | P3_RANGE_ASIA_HIGH | NY_OPEN_OVERLAP | 88 | 4142.44 | 4156.58 | 4116.48 | 4121.63 | WIN | +1.046R | ROLLOVER_FLAT | NO |
| 28 | 2026-12 | `DOS_XAUUSD_SCALP_SHORT_1797576600000` | 2026-12-18T06:50Z | SHORT | TREND_VALUE_PULLBACK | P1_FVG_EMA20_PULLBACK | ASIAN | 82 | 3672.11 | 3676.56 | 3662.01 | 3671.55 | WIN | +0.580R | TP1_BE | NO |
| 29 | 2026-12 | `DOS_XAUUSD_SCALP_SHORT_1797581400000` | 2026-12-18T08:10Z | SHORT | TREND_VALUE_PULLBACK | P1_SWEEP_EMA20_PULLBACK | LONDON_OPEN | 87 | 3671.24 | 3676.93 | 3658.63 | 3658.63 | WIN | +1.375R | TP1_TP2 | NO |
| 30 | 2026-12 | `DOS_XAUUSD_SCALP_SHORT_1797932700000` | 2026-12-22T09:45Z | SHORT | TREND_VALUE_PULLBACK | P1_WICK_EMA20_PULLBACK | LONDON_MID | 85 | 3589.89 | 3594.95 | 3578.75 | 3589.30 | WIN | +0.564R | TP1_BE | NO |
| 31 | 2026-12 | `DOS_XAUUSD_SCALP_SHORT_1797936300000` | 2026-12-22T10:45Z | SHORT | TREND_VALUE_PULLBACK | P1_SWEEP_EMA20_PULLBACK | LONDON_MID | 98 | 3588.27 | 3593.37 | 3577.23 | 3593.37 | LOSS | -1.000R | SL | NO |
| 32 | 2026-12 | `DOS_XAUUSD_SCALP_LONG_1798015200000` | 2026-12-23T08:40Z | LONG | TREND_VALUE_PULLBACK | P1_SWEEP_EMA20_PULLBACK | LONDON_OPEN | 84 | 3606.97 | 3601.04 | 3619.73 | 3607.61 | WIN | +0.556R | TP1_BE | NO |

## 3. `Grade A` Wall/EMA/DR Defect Attribution (All 7 Months, Ex-Outage)

- Gate tested: `hardOpposingWallDistR: 0.8` + `trendMaxEma20DistAtr: 1.45`

| Month | Grade A Before (N, W/L, Net R, PF) | Grade A After (N, W/L, Net R, PF) | Delta Net R |
| :--- | :--- | :--- | ---: |
| 2026-01 | 7 (3/4, -0.10R, PF 0.98) | 3 (2/1, +1.47R, PF 2.47) | +1.57R |
| 2026-02 | 2 (1/1, +0.25R, PF 1.25) | 4 (3/1, +2.73R, PF 3.73) | +2.48R |
| 2026-03 | 7 (3/4, -0.25R, PF 0.94) | 2 (1/1, +0.23R, PF 1.23) | +0.48R |
| 2026-09 | 7 (1/6, -4.73R, PF 0.21) | 4 (1/3, -1.73R, PF 0.42) | +3.00R |
| 2026-10 | 8 (2/6, -3.48R, PF 0.42) | 5 (3/2, +1.73R, PF 1.87) | +5.21R |
| 2026-11 | 6 (3/3, +0.92R, PF 1.31) | 3 (2/1, +1.62R, PF 2.62) | +0.70R |
| 2026-12 | 5 (2/3, -0.31R, PF 0.90) | 4 (3/1, +2.92R, PF 3.92) | +3.23R |
| **TOTAL** | **42 (15/27, -7.69R, PF 0.72)** | **25 (15/10, +8.97R, PF 1.90)** | **+16.66R** |

## 4. Complete Track A 7-Month Ablation Matrix (vs `C3b_GATES_DR88`, `FINAGE_STRESS $0.57/oz`)

| Config | Raw N (W/L/BE) | Raw WR% [Wilson95] | Raw Net R | Raw PF | Ex N | Ex WR% | Ex Net R | Ex Exp R | Ex PF | Ex MaxDD | PosM | H1 ΔR | H2 ΔR | Blocked (Ex) | Added (Ex) | Limit Fill | TimeStop (Ex) |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | :--- | :--- | :--- | :--- |
| `C3b_GATES_DR88` | 301 (155/146/0) | 51.5% [45.9-57.1] | +57.42R | 1.39 | 300 | 51.3% | +50.68R | +0.169R | 1.35 | 13.42R | 5/7 | +0.00R | +0.00R | - | - | 46/76 (60.5%) | - |
| `WALL_NET_040` | 278 (147/131/0) | 52.9% [47-58.7] | +60.67R | 1.46 | 277 | 52.7% | +53.94R | +0.195R | 1.41 | 10.13R | 6/7 | +14.80R | -11.55R | 24W/27L (+4.69R) | 16W/12L (+7.95R) | 45/74 (60.8%) | - |
| `WALL_NET_065` | 266 (145/121/0) | 54.5% [48.5-60.4] | +67.83R | 1.56 | 265 | 54.3% | +61.10R | +0.231R | 1.50 | 10.34R | 7/7 | +14.21R | -3.80R | 29W/38L (+0.37R) | 19W/13L (+10.79R) | 44/71 (62%) | - |
| `WALL_NET_080` | 258 (142/116/0) | 55.0% [48.9-61] | +68.78R | 1.59 | 257 | 54.9% | +62.05R | +0.241R | 1.53 | 10.42R | 7/7 | +13.36R | -2.00R | 34W/47L (-2.20R) | 21W/17L (+9.16R) | 42/67 (62.7%) | - |
| `WALL_NET_100` | 251 (137/114/0) | 54.6% [48.4-60.6] | +63.78R | 1.56 | 250 | 54.4% | +57.05R | +0.228R | 1.50 | 10.80R | 7/7 | +8.96R | -2.60R | 39W/53L (-1.28R) | 21W/21L (+5.08R) | 40/62 (64.5%) | - |
| `EMA_DIST_145` | 301 (155/146/0) | 51.5% [45.9-57.1] | +57.31R | 1.39 | 300 | 51.3% | +50.58R | +0.169R | 1.35 | 12.19R | 5/7 | -0.11R | +0.00R | 1W/3L (-1.66R) | 1W/3L (-1.76R) | 47/76 (61.8%) | - |
| `EMA_DIST_135` | 301 (155/146/0) | 51.5% [45.9-57.1] | +57.15R | 1.39 | 300 | 51.3% | +50.41R | +0.168R | 1.35 | 12.35R | 5/7 | -1.46R | +1.19R | 3W/7L (-2.96R) | 3W/7L (-3.23R) | 46/75 (61.3%) | - |
| `SHORT_DR_012` | 294 (151/143/0) | 51.4% [45.7-57] | +55.52R | 1.39 | 293 | 51.2% | +48.79R | +0.167R | 1.34 | 14.23R | 5/7 | -1.36R | -0.55R | 5W/4L (+2.12R) | 1W/1L (+0.23R) | 45/76 (59.2%) | - |
| `P1_SWEEP_005` | 277 (143/134/0) | 51.6% [45.8-57.5] | +53.13R | 1.40 | 276 | 51.4% | +46.40R | +0.168R | 1.35 | 10.61R | 6/7 | -0.56R | -3.73R | 31W/33L (+6.72R) | 19W/21L (+2.43R) | 49/79 (62%) | - |
| `NO_P1_WICK` | 295 (151/144/0) | 51.2% [45.5-56.8] | +54.32R | 1.38 | 294 | 51.0% | +47.59R | +0.162R | 1.33 | 12.36R | 5/7 | -0.08R | -3.02R | 8W/10L (+0.48R) | 4W/8L (-2.62R) | 48/78 (61.5%) | - |
| `P3_CLEAN_008_W30` | 293 (147/146/0) | 50.2% [44.5-55.9] | +47.50R | 1.33 | 292 | 50.0% | +40.77R | +0.140R | 1.28 | 13.49R | 4/7 | -9.60R | -0.32R | 11W/6L (+7.79R) | 3W/6L (-2.13R) | 46/78 (59%) | - |
| `MAX_SWEEPS_2` | 296 (154/142/0) | 52.0% [46.4-57.7] | +59.27R | 1.42 | 295 | 51.9% | +52.53R | +0.178R | 1.37 | 10.65R | 6/7 | +2.74R | -0.90R | 4W/7L (-1.50R) | 3W/3L (+0.35R) | 44/73 (60.3%) | - |
| `LOCK_MAGNET_2L` | 301 (155/146/0) | 51.5% [45.9-57.1] | +57.42R | 1.39 | 300 | 51.3% | +50.68R | +0.169R | 1.35 | 13.42R | 5/7 | +0.00R | +0.00R | - | - | 46/76 (60.5%) | - |
| `TIME_STOP_180M` | 302 (148/151/3) | 49.0% [43.4-54.6] | +48.56R | 1.33 | 301 | 48.8% | +41.83R | +0.139R | 1.29 | 14.24R | 4/7 | -6.92R | -1.94R | 3W/1L (+2.65R) | 2W/3L (-0.52R) | 47/78 (60.3%) | 15 (+0.78R) |
| `TIME_STOP_240M` | 300 (150/148/2) | 50.0% [44.4-55.6] | +52.30R | 1.36 | 299 | 49.8% | +45.57R | +0.152R | 1.31 | 15.56R | 5/7 | -2.73R | -2.39R | 2W/0L (+2.46R) | 0W/1L (-1.00R) | 46/76 (60.5%) | 7 (-0.01R) |
| `HYBRID_LIM_25` | 291 (144/146/1) | 49.5% [43.8-55.2] | +44.62R | 1.31 | 290 | 49.3% | +37.08R | +0.128R | 1.25 | 19.35R | 6/7 | -7.81R | -5.80R | 28W/20L (+16.57R) | 16W/21L (-0.04R) | 108/173 (62.4%) | - |
| `HYBRID_LIM_38` | 286 (141/145/0) | 49.3% [43.5-55.1] | +41.65R | 1.29 | 285 | 49.1% | +32.45R | +0.114R | 1.22 | 22.04R | 5/7 | -14.41R | -3.83R | 44W/28L (+29.55R) | 26W/31L (+1.46R) | 94/194 (48.5%) | - |
| `EXIT_FIXED_115` | 311 (161/150/0) | 51.8% [46.2-57.3] | +38.78R | 1.26 | 310 | 51.6% | +32.05R | +0.103R | 1.21 | 20.34R | 4/7 | -10.11R | -8.53R | 4W/0L (+5.12R) | 6W/8L (-1.28R) | 46/79 (58.2%) | - |
| `EXIT_BE_110` | 313 (145/146/22) | 46.3% [40.9-51.9] | +44.85R | 1.31 | 312 | 46.2% | +38.11R | +0.122R | 1.26 | 14.97R | 4/7 | -5.03R | -7.54R | 3W/1L (+2.76R) | 6W/10L (-2.42R) | 48/80 (60%) | - |
| `EXIT_HYBRID_RANGE_SP60` | 309 (163/146/0) | 52.8% [47.2-58.3] | +37.97R | 1.26 | 308 | 52.6% | +31.24R | +0.101R | 1.21 | 16.60R | 5/7 | -6.52R | -12.93R | 7W/2L (+5.94R) | 10W/7L (+2.81R) | 50/81 (61.7%) | - |
| `EXIT_SWING_TRAIL` | 299 (139/160/0) | 46.5% [40.9-52.1] | +53.10R | 1.40 | 298 | 46.3% | +46.36R | +0.156R | 1.34 | 13.38R | 5/7 | +1.22R | -5.54R | 7W/7L (+0.03R) | 6W/6L (+3.80R) | 48/78 (61.5%) | - |
| `TARGET_DOL_MAGNET` | 297 (150/147/0) | 50.5% [44.9-56.1] | +55.61R | 1.38 | 296 | 50.3% | +48.88R | +0.165R | 1.33 | 18.27R | 4/7 | -1.47R | -0.34R | 2W/3L (-0.42R) | 1W/0L (+1.35R) | 46/77 (59.7%) | - |
| `LBMA_SKIP_10M` | 296 (152/144/0) | 51.4% [45.7-57] | +55.21R | 1.38 | 295 | 51.2% | +48.47R | +0.164R | 1.34 | 12.46R | 5/7 | +0.50R | -2.71R | 8W/6L (+4.30R) | 5W/4L (+2.09R) | 42/68 (61.8%) | - |
| `LBMA_SKIP_PM_20M` | 297 (153/144/0) | 51.5% [45.9-57.1] | +56.54R | 1.39 | 296 | 51.4% | +49.81R | +0.168R | 1.35 | 11.70R | 5/7 | +0.86R | -1.74R | 5W/4L (+2.64R) | 3W/2L (+1.77R) | 44/71 (62%) | - |
| `USD_IMPULSE_12` | 292 (149/143/0) | 51.0% [45.3-56.7] | +52.60R | 1.37 | 291 | 50.9% | +45.86R | +0.158R | 1.32 | 9.39R | 5/7 | +3.07R | -7.89R | 15W/14L (+5.38R) | 9W/11L (+0.56R) | 42/71 (59.2%) | - |
| `USD_IMPULSE_15` | 296 (153/143/0) | 51.7% [46-57.3] | +58.09R | 1.41 | 295 | 51.5% | +51.36R | +0.174R | 1.36 | 10.20R | 5/7 | +1.31R | -0.64R | 6W/5L (+2.59R) | 4W/2L (+3.27R) | 43/74 (58.1%) | - |

**Track A Hybrid Limit Avg Improvement ($/oz vs trigger close):**
- `HYBRID_LIM_25`: 108/173 filled (62.4%), avg improvement `+2.019 $/oz`
- `HYBRID_LIM_38`: 94/194 filled (48.5%), avg improvement `+2.986 $/oz`

## 5. Complete Track B Standalone Expansion Table (Isolated vs `C3b_GATES_DR88`)

| Config | Raw N (W/L/BE) | Raw WR% [Wilson95] | Raw Net R | Raw PF | Ex N | Ex WR% | Ex Net R | Ex Exp R | Ex PF | Ex MaxDD | PosM | H1 ΔR | H2 ΔR | Blocked (Ex) | Added (Ex) | Limit Fill | TimeStop (Ex) | Verdict |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | :--- | :--- | :--- | :--- | :---: |
| `P2_RETEST_ALONE` | 64 (27/37/0) | 42.2% [30.9-54.4] | -1.15R | 0.97 | 64 | 42.2% | -1.15R | -0.018R | 0.97 | 9.98R | 2/7 | -13.10R | -38.75R | 149W/143L (+47.22R) | 23W/33L (-2.31R) | 3/4 (75%) | - | DROP |
| `P2_RETEST_ADDED` | 315 (164/151/0) | 52.1% [46.6-57.5] | +64.47R | 1.43 | 314 | 51.9% | +57.74R | +0.184R | 1.38 | 13.36R | 6/7 | +8.19R | -1.14R | 12W/20L (-4.09R) | 21W/25L (+2.96R) | 47/73 (64.4%) | - | **KEEP** |
| `SMART_TREND_150` | 336 (170/166/0) | 50.6% [45.3-55.9] | +57.82R | 1.35 | 335 | 50.4% | +51.09R | +0.152R | 1.31 | 13.30R | 6/7 | +0.86R | -0.47R | 1W/2L (-0.75R) | 16W/22L (-0.35R) | 51/82 (62.2%) | - | DROP |
| `WIDE_STOP_LIM_40` | 303 (156/147/0) | 51.5% [45.9-57.1] | +57.78R | 1.39 | 302 | 51.3% | +51.05R | +0.169R | 1.35 | 13.37R | 5/7 | +0.05R | +0.31R | 2W/5L (-2.42R) | 3W/6L (-2.05R) | 55/92 (59.8%) | - | **KEEP** |
| `WIDE_STOP_LIM_50` | 302 (156/146/0) | 51.7% [46-57.2] | +58.83R | 1.40 | 301 | 51.5% | +52.10R | +0.173R | 1.36 | 13.37R | 5/7 | +0.05R | +1.36R | 2W/5L (-2.46R) | 3W/5L (-1.05R) | 53/95 (55.8%) | - | **KEEP** |
| `MULTI_SLOT_2` | 308 (154/154/0) | 50.0% [44.5-55.5] | +48.23R | 1.31 | 307 | 49.8% | +41.49R | +0.135R | 1.27 | 13.73R | 4/7 | -1.65R | -7.54R | 3W/0L (+3.88R) | 2W/8L (-5.31R) | 47/76 (61.8%) | - | DROP |

## 6. `COMBO_V44` Finalist Sizing & Cost Matrix

- **Included Levers (Track A: 0 passed strict H1 & H2 > 0; Track B: Ex-Outage PF >= 1.35, PosM >= 5/7, Net R > C3b):** `P2_RETEST_ADDED` (note: H1 `+8.19R`, H2 `-1.14R` standalone), `WIDE_STOP_LIM_50` (active override; supersedes `WIDE_STOP_LIM_40`)
- **Strict Walk-Forward Winner (Track A + B, H1 ΔR > 0 AND H2 ΔR > 0):** `WIDE_STOP_LIM_50` (`301t` `+52.10R`, PF `1.36`, PosM `5/7`, H1 `+0.05R`, H2 `+1.36R`; exported as opt-in `OPT_IN_V44_PROFILES.V44_STRICT_WF`)
- **Baseline `COMBO_V44` (FLAT_0_25, $0.57/oz):** Raw `316t` `+65.88R` (PF `1.44`) | Ex-Outage `315t` `+59.15R` (PF `1.39`, MaxDD `13.31R`, PosM `6/7`; exported as opt-in `OPT_IN_V44_PROFILES.COMBO_V44`)
- _*Annualized Pace is a mathematical historical extrapolation from 7 cached 2026 months, NOT a guaranteed future return._

| Cost Preset ($/oz) | Sizing Mode | DD Brake | Ex N | Ex WR% | Ex Net R | Ex PF | NonComp Ret% | NonComp MaxDD% | Comp Ret% | Comp MaxDD% | Ann. Pace* (NC / C) |
| :--- | :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| FINAGE_STRESS ($0.57) | `FLAT_0_25` | OFF | 315 | 52.1% | +59.15R | 1.39 | +14.79% | 3.11% | +15.78% | 3.29% | +25.4% / +28.6% |
| FINAGE_STRESS ($0.57) | `FLAT_0_25` | ON | 315 | 52.1% | +59.15R | 1.39 | +13.71% | 2.70% | +14.58% | 2.86% | +23.5% / +26.3% |
| FINAGE_STRESS ($0.57) | `TIERED_0_50` | OFF | 315 | 52.1% | +59.15R | 1.39 | +26.52% | 4.84% | +29.82% | 5.40% | +45.5% / +56.4% |
| FINAGE_STRESS ($0.57) | `TIERED_0_50` | ON | 315 | 52.1% | +59.15R | 1.39 | +24.82% | 3.71% | +27.79% | 4.09% | +42.5% / +52.2% |
| FINAGE_STRESS ($0.57) | `TIERED_0_75` | OFF | 315 | 52.1% | +59.15R | 1.39 | +39.78% | 6.88% | +47.44% | 8.06% | +68.2% / +94.6% |
| FINAGE_STRESS ($0.57) | `TIERED_0_75` | ON | 315 | 52.1% | +59.15R | 1.39 | +35.05% | 5.83% | +41.09% | 6.77% | +60.1% / +80.4% |
| FINAGE_STRESS ($0.57) | `TIERED_1_00` | OFF | 315 | 52.1% | +59.15R | 1.39 | +53.04% | 8.71% | +67.11% | 10.69% | +90.9% / +141.1% |
| FINAGE_STRESS ($0.57) | `TIERED_1_00` | ON | 315 | 52.1% | +59.15R | 1.39 | +45.62% | 7.48% | +56.14% | 9.06% | +78.2% / +114.6% |
| MODERATE_LIVE ($0.40) | `FLAT_0_25` | OFF | 315 | 52.1% | +59.15R | 1.39 | +14.79% | 3.12% | +15.78% | 3.29% | +25.3% / +28.6% |
| MODERATE_LIVE ($0.40) | `FLAT_0_25` | ON | 315 | 52.1% | +59.15R | 1.39 | +13.69% | 2.70% | +14.57% | 2.86% | +23.5% / +26.3% |
| MODERATE_LIVE ($0.40) | `TIERED_0_50` | OFF | 315 | 52.1% | +59.15R | 1.39 | +25.55% | 5.11% | +28.57% | 5.66% | +43.8% / +53.9% |
| MODERATE_LIVE ($0.40) | `TIERED_0_50` | ON | 315 | 52.1% | +59.15R | 1.39 | +24.15% | 3.85% | +26.94% | 4.29% | +41.4% / +50.5% |
| MODERATE_LIVE ($0.40) | `TIERED_0_75` | OFF | 315 | 52.1% | +59.15R | 1.39 | +38.33% | 7.27% | +45.33% | 8.44% | +65.7% / +89.8% |
| MODERATE_LIVE ($0.40) | `TIERED_0_75` | ON | 315 | 52.1% | +59.15R | 1.39 | +33.55% | 6.23% | +39.00% | 7.20% | +57.5% / +75.9% |
| MODERATE_LIVE ($0.40) | `TIERED_1_00` | OFF | 315 | 52.1% | +59.15R | 1.39 | +51.10% | 9.23% | +63.93% | 11.19% | +87.6% / +133.3% |
| MODERATE_LIVE ($0.40) | `TIERED_1_00` | ON | 315 | 52.1% | +59.15R | 1.39 | +43.31% | 8.20% | +52.67% | 9.79% | +74.2% / +106.6% |
| RAW_ECN ($0.25) | `FLAT_0_25` | OFF | 315 | 52.1% | +59.24R | 1.39 | +14.81% | 3.12% | +15.81% | 3.29% | +25.4% / +28.6% |
| RAW_ECN ($0.25) | `FLAT_0_25` | ON | 315 | 52.1% | +59.24R | 1.39 | +13.72% | 2.69% | +14.60% | 2.85% | +23.5% / +26.3% |
| RAW_ECN ($0.25) | `TIERED_0_50` | OFF | 315 | 52.1% | +59.24R | 1.39 | +25.91% | 4.95% | +29.04% | 5.50% | +44.4% / +54.8% |
| RAW_ECN ($0.25) | `TIERED_0_50` | ON | 315 | 52.1% | +59.24R | 1.39 | +24.39% | 3.77% | +27.24% | 4.17% | +41.8% / +51.1% |
| RAW_ECN ($0.25) | `TIERED_0_75` | OFF | 315 | 52.1% | +59.24R | 1.39 | +38.87% | 7.04% | +46.12% | 8.20% | +66.6% / +91.6% |
| RAW_ECN ($0.25) | `TIERED_0_75` | ON | 315 | 52.1% | +59.24R | 1.39 | +34.37% | 6.07% | +40.14% | 7.03% | +58.9% / +78.3% |
| RAW_ECN ($0.25) | `TIERED_1_00` | OFF | 315 | 52.1% | +59.24R | 1.39 | +51.83% | 8.93% | +65.11% | 10.88% | +88.8% / +136.2% |
| RAW_ECN ($0.25) | `TIERED_1_00` | ON | 315 | 52.1% | +59.24R | 1.39 | +43.78% | 7.99% | +53.38% | 9.57% | +75.1% / +108.2% |

## 7. Acceptance Gate Verdict Table

| Gate | Criteria | Result | Verdict |
| :--- | :--- | :--- | :---: |
| Parity (`C3b === C5_FIXED_1_25`) | Exact trade & Net R match on canonical cache | `301t +57.42R` vs `301t +57.42R` | PASS |
| Walk-Forward Track A | At least 1 lever improves Ex-Outage PF/MaxDD AND ΔR > 0 in both H1 & H2 | 0 passed (none) | FAIL |
| `COMBO_V44` Quality | Ex-Outage PF >= C3b (1.35) AND PosM >= 5/7 | PF `1.39`, PosM `6/7` | PASS |
| Real-World Risk (`RAW_ECN TIERED_1_00 BRK_ON`) | Positive NonComp Ret% & MaxDD <= 15% | +43.78% / DD 7.99% | PASS |


## 8. Post-Audit Closure: Verified 2026 News Calendar Overlap (`±30m`, Ex-Outage)

Checking all 300 ex-outage `C3b_GATES_DR88` trades in `data/audit/xauusd-candidates-2026.csv` against the 32 official 2026 Federal Reserve FOMC + BLS NFP/CPI releases in `data/news-blackouts.json`:
- **Matched trades within `±30m`:** `3` (`0W / 3L`, **`-3.00R`** total — all `SHORT RANGE_SWEEP_REVERSION` into US CPI releases):
  1. `2026-01-13T13:25:00Z` (`DOS_XAUUSD_SCALP_SHORT_1768310700000`) — `US CPI Release (Dec 2025)` — `-1.00R`
  2. `2026-02-13T13:40:00Z` (`DOS_XAUUSD_SCALP_SHORT_1770990000000`) — `US CPI Release (Jan 2026, rescheduled)` — `-1.00R`
  3. `2026-10-14T12:15:00Z` (`DOS_XAUUSD_SCALP_SHORT_1791980100000`) — `US CPI Release (Sep 2026)` — `-1.00R`
- **Cache note:** `data/v42-2026-cache.sqlite` was not present on disk after the earlier container restart; it was intentionally not overwritten via REST refetch. All 5 intermediate replay parts remain preserved under `data/audit/v44-parts/*.json`.
