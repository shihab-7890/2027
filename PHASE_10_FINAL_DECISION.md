# FINAGE DESK — PHASE 10 FINAL DECISION
## Bounded Review of Frozen `XAUUSD` `SCALP` Results & Unseen Validation Gate

**Decision Date:** `2026-12-31`  
**Final Decision:** **`NO_GO`** (no existing strategy has earned a test on unseen post-`2026-12-30` data)  
**Separate Accounting Issue Recorded:** **YES** — Phase 09 `C1_MANAGED_EXIT` double-charged `entryEmbeddedCost` on eligible matched trades and all chronological portfolio trades (fully quantified below; does **not** alter the `NO_GO` decision).  
**Forward Reserve Status:** **UNTOUCHED** (`data/phase02b-candles.sqlite` contains `939,369` rows spanning `2023-12-07T00:00:00.000Z` through `2026-12-29T23:59:00.000Z`; **`0` rows after `2026-12-30`**; zero fetching, inspection, or replay performed).  
**Frozen Defaults Preserved:** `B0` unchanged, `C1` retained as research reference, `V7` and `C1_MANAGED_EXIT` remain disabled. No trading rules, UI, risk limits, approvals, profiles, or historical artifacts were modified. No live orders, deployments, parameter searches, or new phases were started.  
**Reconciliation CSV:** `data/audit/phase10-reconciliation.csv`

---

## 1. Executive Decision

| Gate | Verdict | Reason |
|---|---|---|
| **Unseen Validation Eligibility (All Strategies)** | **`NO_GO`** | **Zero** existing `XAUUSD` `SCALP` strategies (`B0`, `C1`, `C2`, `V7`, `S1`, `S2`, `S3`, `C1+V7`, `C1_MANAGED_EXIT`) meet the evaluation targets. Every candidate fails primary `WR ≥ 60%`, `3–5` daily quality opportunities, `PF ≥ 1.50`, `MaxDD ≤ 10%` (except `S1` with `n=76` / `0.12/day`), and positive net expectancy across all three cost presets. |
| **Phase 09 Accounting Audit** | **`ACCOUNTING_DEFECT_RECORDED`** | `scripts/phase9-run-study.ts` passed `p.fillPrice` (which `range-analyzer.ts:1008-1009` already adjusts by `entryEmbeddedCost`) alongside full `roundTripCostOverride: rtCost` into `simulateManagedExit1m(...)`. This double-charged `entryEmbeddedCost` (`$0.165/oz` on `MODERATE_LIVE`, making effective cost `$0.565/oz`). Exact single-charged `C1_MANAGED_EXIT` net R totals are therefore marked **`UNVERIFIED_DUE_TO_DOUBLE_CHARGED_COST`**. |
| **Sufficiency of Evidence** | **`SUFFICIENT_FOR_NO_GO`** (not `INCONCLUSIVE`) | `C1` itself and all Phase 08 strategies (`B0`, `C2`, `V7`, `S1–S3`, `C1+V7`) are unaffected by `managed-exit.ts` and decisively fail. Moreover, even for `C1_MANAGED_EXIT` under `RAW_ECN` (where double-charged effective cost is `$0.25 + $0.09 = $0.34/oz` — **cheaper** than `MODERATE_LIVE`'s `$0.40/oz`), `C1_MANAGED_MATCHED` still trailed `C1` by **`-38.13R`**, reached only `47.0% WR`, `PF 1.03`, `MaxDD 12.96%`, and `1.66/day`. |
| **Live Trading Approval** | **`NONE`** | No strategy is approved for live trading or unseen-data promotion. |

---

## 2. Ledger Comparison (`MODERATE_LIVE` Primary + Independent Cost Checks)

Verified on the frozen Phase 09 archive (`data/phase02b-candles.sqlite`, SHA-256 `ffad092fb3977f9550c53d9445c628220d6c5cced093584da285101438cc574c`, `647` eligible UTC days, `24`-day warmup excluded). Each position counts as **one trade**, including both partial legs.

### 2.1 Primary `MODERATE_LIVE` (`$0.40/oz`) — Ledger-Verified

| Strategy | Trades | Unique IDs | W / L / BE | WR% | Unweighted Net R | PF | AvgW / AvgL | MaxDD (R / Eq%) | Compounded Eq Return (0.25%/R) | Ledger Status |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| **`C1` (Original Reference)** | `1,077` | `1,077` | `474 / 602 / 1` | `44.01%` | **`+14.4400R`** | `1.0241` | `1.2959 / -0.9963` | `65.82R / 15.34%` | `+3.2203%` *(linear `+3.6100%`)* | **VERIFIED** (exact match to JSON) |
| **`C1_MANAGED_MATCHED`** | `1,077` | `1,077` | `494 / 582 / 1` | `45.87%` | **`-21.6275R`** | `0.9627` | `1.1290 / -0.9955` | `75.45R / 17.34%` | `-5.6357%` *(linear `-5.4069%`)* | **VERIFIED vs JSON**; `607` eligible trades **double-charged** |
| **`C1_MANAGED_PORTFOLIO`** | `1,071` | `1,071` | `492 / 578 / 1` | `45.94%` | **`-38.3507R`** | `0.9334` | `1.0930 / -0.9967` | `81.83R / 18.64%` | `-9.4852%` *(linear `-9.5877%`)* | **VERIFIED vs JSON**; all `1,071` trades **double-charged** |

**Unweighted Net R vs Equity Weighting:** All headline R totals and `portfolio − matched` identities are **unweighted sums of trade net R**. At `0.25%` compounded risk per R, volatility drag/cushion differs from linear scaling (`netR × 0.25%`) by:
- `C1`: `+3.2203% − 3.6100% = -0.3897%`
- `C1_MANAGED_MATCHED`: `-5.6357% − (-5.4069%) = -0.2288%`
- `C1_MANAGED_PORTFOLIO`: `-9.4852% − (-9.5877%) = +0.1025%`

### 2.2 Independent Cost Checks (`RAW_ECN` `$0.25/oz` & `FINAGE_STRESS` `$0.57/oz`)

Per-trade CSV ledgers were **not saved** in Phase 09 for `RAW_ECN` or `FINAGE_STRESS` (only `MODERATE_LIVE` CSVs exist); therefore per-trade joins for those two presets are marked **`UNVERIFIED`**. Summary metrics from `data/audit/phase09-results.json` are:

| Preset & Strategy | Trades | W / L / BE | WR% | Net R | Exp R | PF | MaxDD Eq% | Effective Cost Under Phase 09 Script |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| `RAW_ECN` — `C1` | `1,076` | `474 / 601 / 1` | `44.1%` | `+53.42R` | `+0.050R` | `1.09` | `10.93%` | `$0.25/oz` (single-charged) |
| `RAW_ECN` — `C1_MANAGED_MATCHED` | `1,076` | `506 / 569 / 1` | `47.0%` | `+15.29R` | `+0.014R` | `1.03` | `12.96%` | `$0.34/oz` on eligible (`$0.25 + $0.09` double-charged) |
| `RAW_ECN` — `C1_MANAGED_PORTFOLIO` | `1,070` | `503 / 566 / 1` | `47.0%` | `+4.42R` | `+0.004R` | `1.01` | `13.39%` | `$0.34/oz` on all (`$0.25 + $0.09` double-charged) |
| `FINAGE_STRESS` — `C1` | `1,078` | `473 / 603 / 2` | `43.9%` | `-26.30R` | `-0.024R` | `0.96` | `19.75%` | `$0.57/oz` (single-charged) |
| `FINAGE_STRESS` — `C1_MANAGED_MATCHED` | `1,078` | `483 / 593 / 2` | `44.8%` | `-64.35R` | `-0.060R` | `0.89` | `22.43%` | `$0.82/oz` on eligible (`$0.57 + $0.25` double-charged) |
| `FINAGE_STRESS` — `C1_MANAGED_PORTFOLIO` | `1,070` | `480 / 589 / 1` | `44.9%` | `-89.46R` | `-0.084R` | `0.85` | `25.97%` | `$0.82/oz` on all (`$0.57 + $0.25` double-charged) |

---

## 3. Matched Conversion Attribution (`−36.0675R`, Rounded `−36.07R`)

Exact full-precision attribution across all `1,077` `MODERATE_LIVE` trades (`data/audit/phase09-trade-comparison.csv`):

| Outcome Group | Count | Orig `C1` Net R | Managed Matched Net R | ΔNetR (`Managed − Orig`) |
|---|---:|---:|---:|---:|
| `INELIGIBLE` (preserved via `{ ...baseRec }`) | `470` | `-1.3300R` | `-1.3300R` | **`0.0000R`** |
| `ELIG_LOSS_TO_WIN` *(reported `20`)* | **`20`** | `-20.4200R` | `+9.9653R` | **`+30.3853R`** |
| `ELIG_WIN_TO_WIN_REDUCED` *(reported `243`)* | **`243`** | `+319.6100R` | `+251.0044R` | **`-68.6056R`** |
| `ELIG_WIN_TO_WIN_IMPROVED` *(reported `24`)* | **`24`** | `+25.0200R` | `+27.1493R` | **`+2.1293R`** |
| `ELIG_WIN_TO_WIN_UNCHANGED` | `4` | `+5.0000R` | `+4.9992R` | `-0.0008R` |
| `ELIG_LOSS_TO_LOSS` | `315` | `-313.4200R` | `-313.4068R` | `+0.0132R` |
| `ELIG_BE_TO_BE` | `1` | `-0.0200R` | `-0.0089R` | `+0.0111R` |
| **TOTAL** | **`1,077`** | **`+14.4400R`** | **`-21.6275R`** | **`-36.0675R`** |

- **Counts Verified:** `20` losses converted to wins, `243` reduced winners, and `24` improved winners match Phase 09 **exactly**.
- **Net R Given Up on Winners:** `-68.6056R + 2.1293R - 0.0008R =` **`-66.4771R`**.
- **Net R Recovered on Losses:** `+30.3853R + 0.0132R =` **`+30.3985R`**.
- **Breakeven Rounding Shift:** `+0.0111R`.
- **Check:** `-66.4771R + 30.3985R + 0.0111R = -36.0675R` (`0.0000R` residual).

---

## 4. Exact Full-Precision Identity: `portfolio − matched` (`−16.723200R`)

Joining `phase09-trade-comparison.csv` (`1,077` rows) and `phase09-signal-preservation.csv` (`1,080` rows) by stable opportunity ID confirms: **`1,068` retained**, **`9` lost**, **`3` gained** (`1,068 + 9 = 1,077`; `1,068 + 3 = 1,071`).

### 4.1 Full-Precision Identity Check

| Term | Full-Precision Value (R) | Rounded (R) |
|---|---:|---:|
| `sum(portfolio)` (`1,071` trades) | `-38.350700` | `-38.35` |
| `sum(matched)` (`1,077` trades) | `-21.627500` | `-21.63` |
| **LHS: `portfolio − matched`** | **`-16.723200`** | **`-16.72`** |
| `sum(portfolio − matched on retained)` (`1,068` trades) | **`-17.070600`** | **`-17.07`** |
| `sum(portfolio on gained)` (`3` trades) | `-1.129800` | `-1.13` |
| `sum(matched on lost)` (`9` trades) | `-1.477200` | `-1.48` |
| **RHS: `(-17.070600) + (-1.129800) − (-1.477200)`** | **`-16.723200`** | **`-16.72`** |
| **Unexplained Residual (`LHS − RHS`)** | **`0.000000000000`** | **`0.00`** |

**Critical Correction to Phase 09 Narrative:** Phase 09 implied missed trades caused the `-16.72R` gap. **The exact identity proves the opposite:**
- Skipping the `9` lost trades actually **improved** portfolio net R by **`+1.4772R`** (`-(-1.4772R)`).
- Adding the `3` gained trades cost **`-1.1298R`**.
- Net trade-selection effect (`gained − lost`) was **`+0.3474R`** — **slightly positive!**
- **The entire `-16.7232R` drop (`-17.0706R`, `102.1%` of LHS) occurred inside the `1,068` RETAINED trades**, due to the **Phase 09 `entryEmbeddedCost` double-charging defect**.

### 4.2 Root Cause of Retained Differences (`1,068` Retained Trades)

| Category | n | Matched Sum (R) | Portfolio Sum (R) | `P − M` (R) | Verified Root Cause |
|---|---:|---:|---:|---:|---|
| `ELIG_EXACT` | `600` | `-18.5603` | `-18.5603` | **`0.0000`** | Both `MATCHED` and `PORTFOLIO` passed `p.fillPrice` + full `rtCost`, identically double-charging `$0.165/oz`. |
| `INELIG_EXACT` (all `-1.00R` SL) | `259` | `-259.0000` | `-259.0000` | **`0.0000`** | Full stop-outs equal `-1.00R` under both `remainingExitCost` and `rtCost` denominators. |
| **`INELIG_DIFF_WIN_TP`** | **`196`** | `+260.2000` | `+243.4605` | **`-16.7395`** | `MATCHED` preserved `{ ...baseRec }` (single-charged, `remainingExitCost = $0.235/oz`); `PORTFOLIO` re-ran `simulateManagedExit1m` with `rtCost = $0.40/oz` on already cost-embedded `p.fillPrice` (`maxErrPort = 0.000050R`). |
| `INELIG_DIFF_WIN_ROLLOVER_FLAT` | `5` | `+2.8100` | `+2.5861` | `-0.2239` | `entryEmbeddedCost` double-charge + `checkForcedFlatExit` timing (`sim-helpers.ts:453` bar open vs `managed-exit.ts:467` bar close). |
| `INELIG_DIFF_WIN_WEEKEND_FLAT` | `1` | `+0.3600` | `+0.2311` | `-0.1289` | `entryEmbeddedCost` double-charge + `checkForcedFlatExit` timing. |
| `INELIG_DIFF_LOSS_WEEKEND_FLAT` | `2` | `-0.8800` | `-0.8514` | `+0.0286` | `entryEmbeddedCost` double-charge + `checkForcedFlatExit` timing. |
| `INELIG_DIFF_LOSS_SL` (all adverse gaps) | `5` | `-5.0800` | `-5.0869` | `-0.0069` | 2-dp rounding (`range-analyzer.ts:582,1138`) vs 4-dp (`managed-exit.ts:70`) + `rtCost` denominator on gap overshoots + 2-dp rounded `origMatch.fillPrice` (`scripts/phase9-run-study.ts:685`). |
| **TOTAL RETAINED** | **`1,068`** | **`-20.1503`** | **`-37.2209`** | **`-17.0706`** | **`0.0000R` unexplained.** |

**Exact Cost Decomposition Verified (`estimateRoundTripCost` in `src/core/indicators.ts:8`):**
- `RAW_ECN` (`$0.25/oz`): `entryEmbeddedCost = $0.09`, `remainingExitCost = $0.16`
- `MODERATE_LIVE` (`$0.40/oz`): `entryEmbeddedCost = $0.165`, `remainingExitCost = $0.235`
- `FINAGE_STRESS` (`$0.57/oz`): `entryEmbeddedCost = $0.25`, `remainingExitCost = $0.32`
- On `range-analyzer.ts:1008-1009`, `fillPrice = bar.open ± entryEmbeddedCost`. Passing `p.fillPrice` **and** full `roundTripCostOverride: rtCost` into `simulateManagedExit1m(...)` double-charged `entryEmbeddedCost` on every simulated leg.

### 4.3 Lost (`9`) & Gained (`3`) Signals — Original `C1` vs Managed Matched Returns

| Signal ID | Window | Fill Time (UTC) | Dir | Playbook | Status / Cause | Elig? | Orig `C1` Net R | Managed Matched Net R | Portfolio Net R |
|---|---|---|---|---|---|---|---:|---:|---:|
| `DOS_XAUUSD_SCALP_LONG_1714125000000` | `2024` | `2024-04-26T09:55Z` | `LONG` | `TREND_VALUE_PULLBACK` | `LOST` / `POST_WIN_COOLDOWN_10M` | `true` | `-1.0000` | `-1.0000` | — |
| `DOS_XAUUSD_SCALP_LONG_1722248400000` | `2024` | `2024-07-29T10:25Z` | `LONG` | `TREND_VALUE_PULLBACK` | `LOST` / `SKIPPED_BUSY_EXTENDED_HOLD` | `false` | `-1.0000` | `-1.0000` | — |
| `DOS_XAUUSD_SCALP_LONG_1731079200000` | `2024` | `2024-11-08T15:25Z` | `LONG` | `RANGE_SWEEP_REVERSION` | `LOST` / `DAILY_MAX_LOSS_LOCK` | `true` | `-0.1500` | **`-0.2380`** | — |
| `DOS_XAUUSD_SCALP_SHORT_1734435600000` | `2024` | `2024-12-17T11:45Z` | `SHORT` | `TREND_VALUE_PULLBACK` | `LOST` / `SKIPPED_BUSY_EXTENDED_HOLD` | `true` | `-1.0000` | `-1.0000` | — |
| `DOS_XAUUSD_SCALP_LONG_1787573100000` | `2026` | `2026-08-24T12:10Z` | `LONG` | `TREND_VALUE_PULLBACK` | `LOST` / `DAILY_MAX_LOSS_LOCK` | `false` | `+1.2600` | `+1.2600` | — |
| `DOS_XAUUSD_SCALP_SHORT_1791552600000` | `2026` | `2026-10-09T13:35Z` | `SHORT` | `RANGE_SWEEP_REVERSION` | `LOST` / `POST_WIN_COOLDOWN_10M` | `true` | `-1.0000` | `-1.0000` | — |
| `DOS_XAUUSD_SCALP_SHORT_1793694900000` | `2026` | `2026-11-03T08:40Z` | `SHORT` | `TREND_VALUE_PULLBACK` | `LOST` / `SKIPPED_BUSY_EXTENDED_HOLD` | `true` | `+1.2600` | **`+1.2500`** | — |
| `DOS_XAUUSD_SCALP_LONG_1795432800000` | `2026` | `2026-11-23T11:25Z` | `LONG` | `TREND_VALUE_PULLBACK` | `LOST` / `SKIPPED_BUSY_EXTENDED_HOLD` | `true` | `-1.0000` | `-1.0000` | — |
| `DOS_XAUUSD_SCALP_LONG_1796209800000` | `2026` | `2026-12-02T11:15Z` | `LONG` | `TREND_VALUE_PULLBACK` | `LOST` / `SKIPPED_BUSY_EXTENDED_HOLD` | `true` | `+1.4700` | **`+1.2508`** | — |
| **Subtotal LOST (`9`)** | | | | | | | **`-1.1600`** | **`-1.4772`** | — |
| `DOS_XAUUSD_SCALP_LONG_1729094700000` | `2024` | `2024-10-16T16:10Z` | `LONG` | `RANGE_SWEEP_REVERSION` | `GAINED` / `UNBLOCKED` | — | — | — | `+0.8702` |
| `DOS_XAUUSD_SCALP_SHORT_1781002800000` | `2026` | `2026-06-09T11:05Z` | `SHORT` | `RANGE_SWEEP_REVERSION` | `GAINED` / `UNBLOCKED` | — | — | — | `-1.0000` |
| `DOS_XAUUSD_SCALP_LONG_1785150300000` | `2026` | `2026-07-27T11:10Z` | `LONG` | `TREND_VALUE_PULLBACK` | `GAINED` / `UNBLOCKED` | — | — | — | `-1.0000` |
| **Subtotal GAINED (`3`)** | | | | | | | — | — | **`-1.1298`** |

---

## 5. `C1` Pipeline Counts, Daily Supply & Warmup Audit (`MODERATE_LIVE`, `647` Eligible UTC Days)

Read-only verification executed via the unchanged `analyzeMergedCandlesStartToEnd` on the frozen Phase 09 archive (`2024 = 260`, `2025_H1 = 128`, `2026 = 259` eligible UTC days; `24`-day warmup excluded):

| Stage | `2024` | `2025_H1` | `2026` | Combined | Per Eligible Day |
|---|---:|---:|---:|---:|---:|
| Detected Candidates | `1,829` | `834` | `1,631` | **`4,294`** | `6.64/day` *(setup count)* |
| Unique Candidates | `1,829` | `834` | `1,631` | **`4,294`** | `6.64/day` |
| Emitted Signals | `670` | `297` | `668` | **`1,635`** | `2.53/day` |
| Approved Signals *(incl. `OVERLAP_INFO`)* | `539` | `235` | `552` | `1,326` *(246 overlap)* | `2.05/day` |
| **Unique Approved Non-Overlap *(quality proxy)*** | **`427`** | **`205`** | **`448`** | **`1,080`** | **`1.67/day`** |
| Pending Review *(not approved)* | `131` | `62` | `116` | `309` | — |
| Unfilled *(pending + 3 approved unfilled)* | `132` | `62` | `118` | `312` | — |
| **Executed & Closed** | **`426`** | **`205`** | **`446`** | **`1,077`** | **`1.66/day`** |
| Open at Window End | `0` | `0` | `0` | `0` | — |
| **Warmup Leakage (signals / approved / executed)** | **`0 / 0 / 0`** | **`0 / 0 / 0`** | **`0 / 0 / 0`** | **`0 / 0 / 0`** | **PASS** |

### Daily Distribution (`647` Eligible UTC Days, `0` Non-Eligible Days)

| Metric | `0` | `1` | `2` | `3` | `4` | `5+` | Target Bucket |
|---|---:|---:|---:|---:|---:|---:|---|
| **Unique Approved Opportunities *(quality proxy)*** | **`93`** | `187` | `236` | `103` | `28` | `0` | **`3–5` days: `131 / 647` (`20.2%`)** |
| **Executed Trades *(4-trade cap preserved)*** | **`93`** | `190` | `233` | `103` | `28` | `0` | **`3–4` days: `131 / 647` (`20.2%`)** |

*(`C1_MANAGED_PORTFOLIO` executed day histogram: `0: 93`, `1: 188`, `2: 238`, `3: 105`, `4: 23`, `5+: 0` — also `131 / 647` days at `3–4` executions.)*

### Non-`C1` Defects Kept Strictly Separate
- **`C2` non-eligible UTC days:** `14` trades totaling `-6.78R` (reconciles Phase 08 `C2 − C1`: `-59.23R − (-6.78R) = -52.45R`).
- **`C2` daily cap bypass:** `src/core/engine.ts:523` (`isC2Engine` bypasses `maxDailyTrades: 4`; `2` days at 5 trades: `2024-08-01` `+0.01R`, `2026-11-18` `-2.51R`).
- **`C2` timestamp delay:** `src/core/engine.ts:307` passes 5m bar **close** into `triggerCandleTime`, adding an extra `+5m` fill delay.
- **`V7` candidate residual:** `1` unresolved candidate out of `1,818` in-window unique valid candidates (`1,163` executed + `348` risk-blocked + `306` busy-skipped = `1,817`; `159` warmup-only excluded from `1,977`).

---

## 6. Independent Target Scorecard & Final Decision

Targets: primary `WR ≥ 60%`, `3–5` daily quality opportunities (*proxy: unique approved non-overlap opportunities; setup counts shown separately*), `PF ≥ 1.50`, `MaxDD ≤ 10%`, positive net expectancy in **every** cost preset. Replacements must also preserve `C1` WR, signal supply, and execution count, with a **positive lower 95% paired CI** for incremental net R.

| Strategy | `WR ≥ 60%` (`MOD`) | `3–5 / day` Quality Proxy | `PF ≥ 1.50` (`MOD`) | `DD ≤ 10%` (`MOD`) | `> 0R` All 3 Costs (`RAW / MOD / STR`) | Preserves `C1` & CI Lower > 0? | Decision |
|---|---|---|---|---|---|---|---|
| **`B0`** (`V4_5_COMPOUNDER`) | FAIL (`43.4%`) | FAIL (`1.79/d` exec) | FAIL (`1.00`) | FAIL (`16.28%`) | FAIL (`+41.63 / +0.47 / -42.93R`) | Ref baseline (`CI [-41.76, +15.10]`) | **`NO_GO`** |
| **`C1`** (`C1_SELECTIVE_LIQUIDITY`) | FAIL (`44.0%`) | FAIL (`1.67/d` app; `1.66/d` exec; `131/647` days) | FAIL (`1.02`) | FAIL (`15.34%`) | FAIL (`+53.42 / +14.44 / -26.30R`) | Incumbent ref | **`NO_GO`** |
| **`C2`** (`BREAKOUT_RETEST_CONTINUATION`) | FAIL (`38.8%`) | FAIL (`1.41/d` exec) | FAIL (`0.92`) | FAIL (`14.50%`) | FAIL (`-19.99 / -44.79 / -52.26R`) | FAIL (`CI [-146.83, +40.35]`) | **`NO_GO`** |
| **`S1`** (`V7_TESTED_PULLBACK`) | FAIL (`40.8%`) | FAIL (`0.12/d` exec) | FAIL (`0.82`) | PASS* (`4.35%`, `n=76`) | FAIL (`-0.97 / -8.03 / -12.85R`) | FAIL (`CI [-102.39, +54.38]`) | **`NO_GO`** |
| **`S2`** (`V7_LIQUIDITY_SWEEP`) | FAIL (`39.8%`) | FAIL (`1.77/d` exec) | FAIL (`0.81`) | FAIL (`28.62%`) | FAIL (`-87.42 / -129.25 / -185.30R`) | FAIL (`CI [-247.66, -44.31]`) | **`NO_GO`** |
| **`S3`** (`V7_BREAKOUT_RETEST`) | FAIL (`39.1%`) | FAIL (`2.02/d` exec) | FAIL (`0.79`) | FAIL (`34.82%`) | FAIL (`-106.28 / -164.13 / -216.84R`) | FAIL (`CI [-275.81, -81.85]`) | **`NO_GO`** |
| **`V7`** (`S1 + S2`) | FAIL (`39.3%`) | FAIL (`1.80/d` exec) | FAIL (`0.80`) | FAIL (`31.08%`) | FAIL (`-96.15 / -142.95 / -197.98R`) | FAIL (`CI [-261.80, -55.87]`) | **`NO_GO`** |
| **`C1 + V7`** | FAIL (`41.0%`) | FAIL (`2.54/d` exec) | FAIL (`0.89`) | FAIL (`27.94%`) | FAIL (`-42.80 / -107.33 / -181.57R`) | FAIL (`CI [-191.69, -51.02]`) | **`NO_GO`** |
| **`C1_MANAGED_MATCHED`**† | FAIL (`45.9%`) | FAIL (`1.66/d`) | FAIL (`0.96`) | FAIL (`17.34%`) | FAIL (`+15.29 / -21.63 / -64.35R`) | FAIL (`CI [-55.34, -15.94]`) | **`NO_GO`** |
| **`C1_MANAGED_PORTFOLIO`**† | FAIL (`45.9%`) | FAIL (`1.66/d`) | FAIL (`0.93`) | FAIL (`18.64%`) | FAIL (`+4.42 / -38.35 / -89.46R`) | FAIL (`1,071 < 1,077`, `CI [-73.69, -31.91]`) | **`NO_GO`** |

*\*`S1` stays below `10%` drawdown solely because it took only `76` trades over `647` days (`0.12/day`).*  
*†Exact single-charged `C1_MANAGED_EXIT` net R figures are **`UNVERIFIED_DUE_TO_DOUBLE_CHARGED_COST`**; even under `RAW_ECN` (`$0.34/oz` effective, cheaper than `MODERATE_LIVE` `$0.40/oz`), `C1_MANAGED_MATCHED` trailed `C1` by `-38.13R` at `47.0% WR` / `PF 1.03` / `DD 12.96%`.*

---

## 7. Closing Statement

**`PHASE 10 FINAL DECISION: NO_GO.`**

No existing `XAUUSD` `SCALP` strategy is eligible for unseen post-`2026-12-30` validation or live deployment. The forward reserve strictly after `2026-12-30` remains completely untouched. `B0` remains unchanged, `C1` remains the research reference, and `V7` and `C1_MANAGED_EXIT` remain disabled. The Phase 09 `entryEmbeddedCost` double-charging defect is formally logged alongside the separate `C2` (`engine.ts:307,523`, non-eligible days) and `V7` (`1` unresolved candidate) items. No further phases, parameter tuning, or forward-reserve tests are initiated.
