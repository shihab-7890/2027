# FINAGE DESK — COMPLETE INDICATOR, STRATEGY & SIGNAL LOGIC AUDIT

- **Audit Date:** `2026-12-30`
- **Audit Scope:** Post–Phase 05 **STRICTLY READ-ONLY** forensic audit of actual source code, runtime config resolution, API routes, UI selections, execution physics, and Phase 01–05 reports.
- **Modifications Made:** **ZERO** edits to source code, configs, tests, strategies, indicators, risk rules, execution rules, UI, or existing reports. This document (`/CURRENT_SYSTEM_COMPLETE_AUDIT.md`) is the sole deliverable.
- **Preserved Phase 05 Verdict:** **`D. NO_RELIABLE_IMPROVEMENT`** | Unseen Validation Status: **`PENDING_UNSEEN_VALIDATION`** (for timestamps after `2026-12-30`).
- **Evidence Legend:** **`[PROVEN]`** = directly verified in source code or primary Phase 01–05 output; **`[HYPOTHESIS]`** = plausible interpretation awaiting fresh out-of-sample test; **`[UNVERIFIED]`** = missing evidence (no data / no runtime test / no isolated ablation).

---

## 1. Executive Summary

Finage Desk is **not** a single unified strategy — it is a layered collection of **20 selectable `ScalpModel` enum values** (`src/core/types.ts:328-348`), **4 `PRODUCTION_PROFILES`** (`src/core/production-profiles.ts:49-139`), **5 opt-in profile groups** (`V4.4`, `Phase 1`, `Phase 2`, `Phase 3`, `Phase 03 Intel`, `Phase 04`, `Phase 05`), **3 isolated/quarantined research scripts** (`src/core/strategies/`), and **multiple overlapping indicator, session, volatility, and guard modules**.

Key forensic truths verified directly from the code:

1. **Three completely different defaults exist depending on entry point `[PROVEN]`:**
   - **Browser UI (`Fetch & Analyze`):** `XAUUSD` | `SCALP` | **`V4_5_COMPOUNDER`** (`src/components/DeskDashboard.tsx:358`) | **`RAW_ECN` ($0.25/oz)** (`:359`) | **`enableMacroNewsBlackout: true`** (`:360`) | `maxDailyTrades: 4` (`:361`) | `autoApprovePolicy: "AUTO_A_PLUS_PLUS_HIGH_ATR"` (`:363`).
   - **Backend Config Resolver (when fields omitted):** `XAUUSD` | `SCALP` | **`V4_MULTI_PLAYBOOK_5M`** (`src/core/config-resolver.ts:249`) | **`FINAGE_STRESS` ($0.57/oz)** (`:253`) | **`enableMacroNewsBlackout: false`** (on `PRODUCTION_PROFILES["XAUUSD:SCALP"]`, `src/core/production-profiles.ts:59-69`).
   - **Research Admission Gates on `V4.5` / `V5` / `C1` / `V6`:** Hardcode `signalGateReferenceCostPreset: "FINAGE_STRESS"` (`production-profiles.ts:695,747,777,835`), so admission/stop/wall gates evaluate at `$0.57/oz` friction even when the UI selects `RAW_ECN` (`$0.25/oz`).
2. **Three silent UI/API-to-engine disconnects exist right now `[PROVEN]`:**
   - Clicking **`C2 Breakout-Retest (P4 Exp)`** (`BREAKOUT_RETEST_CONTINUATION`) or **`C3 BTC Momentum (P4 Exp)`** (`BTC_STRUCTURE_MOMENTUM`) in `DeskDashboard.tsx:1769-1770` passes API validation (`src/app/api/analyze/route.ts:102-103`) and config resolution (`config-resolver.ts:40-41`), **but silently falls back to legacy `EXTERNAL_SWEEP_V1` in `src/core/engine.ts:364-372`**, because `isV4MultiPlaybookModel()`, `isV41Model()`, and `isV5MicroModel()` all return `false` for both. Neither `src/core/breakout-retest.ts` nor `src/core/btc-structure-momentum.ts` is wired into `StrategyEngine`.
   - Selecting **`V4_2_PRO_DESK`** passes validation (`route.ts:96`, `config-resolver.ts:35`), **but has no branch in `resolveScalpProfile()` (`production-profiles.ts:148-498`)**, silently falling through to `PRODUCTION_PROFILES["${instrument}:SCALP"]` (`V4_MULTI_PLAYBOOK_5M`) at `:497`.
   - **`V6_ACCURACY_FIRST` live probability calibrator is purely informational and resets cold on every `/api/analyze` request** (`src/server/runtime.ts:654-705`), never filtering or sizing live orders.
3. **Many implemented indicators do NOT run in the active `V4 / V4.5 / V5_MARKET_INTELLIGENCE / C1 / V6` engine (`v4-playbook-engine.ts`) `[PROVEN]`:**
   - `VWAP/TWAP` (`vwap.ts`), `RSI(14)` & divergence (`divergence.ts`), `RVOL(20)` (`participation.ts`), `ADX(14)` & `Choppiness(14)` (`regime.ts`), `4H Macro Tide` (`htfTide.ts`), and `Turtle Soup` (`structure.ts:80`) are **NOT active** in the default `V4` / `V4.5` / `C1` / `V6` path.
   - `MACD`, `Fibonacci`, `Order Blocks`, `MSS`, `Stochastic`, `Ichimoku`, `SuperTrend`, `OBV`, `MFI`, `CCI`, `Keltner`, and `Supply/Demand Zones` **do not exist anywhere in `src/core/`**.
   - `Bollinger Bands(20, 2.0)` exists **only** in quarantined `src/core/strategies/research/stockguru-bb-rsi.ts:40-62`.
   - `V4_7` / `V4.7` (`V4_7_ACCURACY_STRUCT`, `V4_7_ACCURACY_SNIPER`) **does not exist anywhere in `src/`**.
4. **Empirical Reality (Phase 01–05 on `data/phase02b-candles.sqlite`, `938,610` real XAUUSD 1m bars, `650` weekdays across `2024`, `2025_H1`, `2026`) `[PROVEN]`:**
   - **No strategy reaches `55%`, `60%`, `65%`, or `70%` win rate, `PF >= 2.0`, or `3–5` quality signals/day.**
   - Best non-shadow full-period candidate (`C1_SELECTIVE_LIQUIDITY`): **`1,067t` (`1.64/d`), `44.1%` WR, `+41.30R` (`PF 1.08`, DD `10.67%`) at `RAW_ECN`; `+11.84R` (`PF 1.02`) at `MODERATE_LIVE`; `-17.62R` (`PF 0.96`) at `FINAGE_STRESS`**.
   - Strongest single pre-entry accuracy diagnostic found in Phase 05: **`costToRiskBand`** (`LOW <7%` vs `HIGH >11%` of R) — in `RAW_ECN`, `HIGH` (>11%) went **`25.0%` WR / `-32.87R` (`PF 0.55`)** vs `LOW` (<7%) at **`46.7%` WR / `+48.68R` (`PF 1.15`)**.
   - Probability calibration Brier score (`D1`) showed **zero meaningful predictive gain** over the naive expanding base rate (`RAW_ECN`: `0.24759` vs `0.24781`; `MODERATE_LIVE`: `0.24779` vs `0.24776`; `FINAGE_STRESS`: `0.24764` vs `0.24759`), with **zero predictions ever exceeding `0.45`**.
   - **Verdict preserved:** **`D. NO_RELIABLE_IMPROVEMENT` (`PENDING_UNSEEN_VALIDATION`)**.

---

## 2. Complete Indicator Inventory

Every indicator or derived market feature actually found in `src/core/`. **Nothing is assumed to exist.**

### 2.1 Implemented Indicators & Calculations

| Indicator / Feature | Exact Formula & Parameters | Timeframe(s) | Purpose / Decision Role | Status (in Default `V4`/`V4.5` Path) | Exact `file:line` |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Candle Geometry** | `range = high-low`, `body = \|close-open\|`, `upperWick`, `lowerWick`, `bodyRatio = body/range`, `isBullish`, `isBearish` | `1m`, `5m`, `15m`, `1h` | Displacement/rejection qualification, trigger quality gates, conviction Pillar 4 | **Active by default** | `src/core/indicators.ts:99-114` |
| **Wilder `ATR(14)`** | `TR = max(H-L, \|H-prevC\|, \|L-prevC\|)`; SMA(14) seed then Wilder smoothing `(prev*13 + TR)/14` | `5m`, `15m`, `1h`, `4h` | Stop bounds, buffer sizing, sweep depth, volatility ratios, dealing-range/extension scaling | **Active by default** | `src/core/indicators.ts:120-152` |
| **ATR Ratio #1 (`SMA50`)** | `ATR(14) / SMA(ATR(14), 50)` (dead chop `<0.72`/`<0.75`, panic `>2.85`/`>2.25`) | `15m` / `5m` | Legacy Layer-1 regime gate (`regime-gate.ts`), `high-wr-engine.ts:207` | **Optional / Legacy** (`V4` uses Ratio #2 instead) | `src/core/indicators.ts:158-177` |
| **ATR Ratio #2 (`Median30`)** | `ATR(14) / Median(ATR(14), 30)` (dead chop `<0.72`, panic `>2.40`; `>1.65` caps grade to `B` unless High-ATR expansion `<=2.20`) | `15m` (setup) / `5m` (trigger) | `V4`/`V4.5` Layer-1 volatility gate & conviction Cap B | **Active by default** (**DUPLICATE #2**) | `src/core/v4-playbook-engine.ts:205-214,402-415` & `src/core/regime.ts:158-167` |
| **Confirmed Swing Pivots (`2L/2R`)** | Pivot high iff strictly greater than `2` left and `2` right closed bars; alternating HH/HL/LH/LL extraction | `5m`, `15m`, `1h`, `4h` | Structure highs/lows, BOS/CHoCH, trailing stop (`SWING_HL_LH_TRAIL`), divergence anchors | **Active by default** (**DUPLICATED 3+ times**) | `src/core/indicators.ts:190-242`; `src/core/market-behaviour.ts:22-52`; `src/core/divergence.ts:96-111`; `src/core/sim-helpers.ts:313-353`; `src/core/strategies/sim-utils.ts` |
| **`EMA(20 / 50 / 100 / 200)`** | SMA-seeded exponential MA: `k = 2/(p+1)` | `5m`, `15m`, `1h`, `4h`, `1d` | Trend stack alignment (`EMA20/50`), pullback value anchor (`EMA20`), distance-to-EMA20 extension guard, chart overlay | **Active by default** | `src/core/indicators.ts:248-270` |
| **`EMA(9)`** | SMA-seeded `EMA(9)` | Research TF | Fast trend crossover only in quarantined script | **Unused (research only)** | `src/core/strategies/gautam-turning-point.ts:117` |
| **`ADR(10)`** | Mean of `(high - low)` across prior `10` **completed** `1d` bars | `1d` | Intraday range exhaustion FOMO guard (`maxAdrConsumptionBeforeEntry = 0.82` default in `V4`; opt-in `1.50` in `SMART_TREND_150`) | **Active by default** | `src/core/indicators.ts:276-289`; `src/core/psychology-guard.ts:16-83` |
| **Session `VWAP` / `TWAP` + σ Bands** | UTC `00:00` reset; `VWAP` iff `>=80%` bars have `volume > 0`, else `TWAP_NO_VOLUME`; `±1.0/1.5/2.0σ`, 15-bar slope | `1m` rolling | Fair-value band classification | **Computed on every 1m bar (`engine.ts:345`) but UNUSED in `V4`/`V4.5`/`C1`/`V6`!** Only passed to `V4.1` and `V5 1m` | `src/core/vwap.ts:28-148`; `src/core/engine.ts:345` |
| **Wilder `RSI(14)` & Causal Divergence** | Wilder RSI(14) + 2L/2R pivot divergence check | `5m` / `1m` | Divergence bonus (`+6 pts`) in `V4.1` / `V5 1m` | **Optional / Inactive in `V4`/`V4.5`/`C1`/`V6`** (also duplicated in quarantined `stockguru-bb-rsi.ts:65-88`) | `src/core/divergence.ts:7-45,61-185` |
| **Volume / Participation (`RVOL(20)`)** | Current bar volume / SMA(volume, 20) + exhaustion climax flag | `5m` / `1m` | Participation filter | **Optional / Inactive in `V4`/`V4.5`/`C1`/`V6`** (`V4.1` / `V5 1m` only) | `src/core/participation.ts:19-84` |
| **Wilder `ADX(14)` (`+DI / -DI`) & `Choppiness(14)`** | Standard Wilder DMI/ADX(14); `CHOP = 100 * log10(sum(TR,14)/(maxH-minL)) / log10(14)` | `15m` / `5m` / `4h` | Causal trend vs chop regime classifier in `V4.1`/`V5 1m` and `4H Macro Tide` | **Optional / Disabled in all default profiles** | `src/core/regime.ts:23-106,113-140` |
| **4H Macro Tide (`EMA20/50 + ADX14 + 3-bar slope`)** | Closed complete 4H bars (`completeness >= 0.80`); primary `55+` bars, fallback `23+` EMA20 slope | `4h` (fallback `15m`/24h) | Asymmetric bear-only or symmetric HTF trend veto (`htfTideMode`) | **Disabled in all defaults (`"OFF"`)** | `src/core/htfTide.ts:14-302`; `src/core/v4-playbook-engine.ts:2476-2518` |
| **Dealing Range Position #1 (`24` bars)** | `(price - minLow24) / (maxHigh24 - minLow24)` (chase cap `0.85`) | `15m` / `5m` | `V4.1` & `V5 1m` premium/discount guard | **Optional / Legacy** (**DUPLICATE #1**) | `src/core/structure.ts:21-61` |
| **Dealing Range Position #2 (`20` bars)** | `(price - minLow20) / (maxHigh20 - minLow20)` (blocks `LONG > 0.80`, `SHORT < 0.20` unless reclaimed) | Trigger TF (`5m` / `15m`) | `V4`/`V4.5` psychology guard (`PSYCH_PREMIUM_DISCOUNT_VIOLATION`) | **Active by default** (**DUPLICATE #2**) | `src/core/psychology-guard.ts:490-507` |
| **Opposing Magnet Wall Distance** | Distance to nearest unmitigated opposing liquidity magnet in net R (with `0.1 * trigAtr` buffer) | `5m` / `15m` | Hard wall veto (`hardOpposingWallDistNetR: 0.25` on `V4.5`/`V5`/`C1`/`V6`) & soft `-8pt` warning | **Active by default** (**inline duplicate in `v4-playbook-engine.ts`**) | `src/core/structure.ts:130-170` & inline in `src/core/v4-playbook-engine.ts` |
| **Turtle Soup Sweep Validator** | Sweep & reclaim validation for `V4.1` | `15m` / `5m` | Sweep validity check | **Optional (`V4.1` only)** | `src/core/structure.ts:80-118` |
| **Liquidity `MagnetMap`** | Tracks `PDH/PDL` (p4), `H4_SWING` (p3), `LONDON_H/L` (07:00–12:59Z, p2), `ASIA_H/L` (00:00–06:59Z, p1); caps 6 closest; mitigates after sweep/1 ATR break | `15m`, `4h`, `1d` | Structural S/R & liquidity draw targets; `computeMarketBias()` used only in legacy `V1`/`SWING` baseline | **Active by default** | `src/core/magnets.ts:31-247` |
| **Market Behaviour (9-State Classifier)** | Confirmed swings (`2L/2R`), BOS/CHoCH, directional efficiency, bar overlap, body/wick, displacement ATR, pullback depth, impulse/pullback ratio | `15m` / `5m` | Classifies `FRESH_TREND`, `HEALTHY_CONTINUATION`, `MATURE_EXTENDED`, `WEAKENING_TREND`, `BALANCED_RANGE`, `VOLATILITY_COMPRESSION`, `DIRECTIONAL_EXPANSION`, `FAILED_BREAKOUT`, `TRANSITIONAL_CONFLICT` | **Experimental — `SHADOW` only on `V5`/`C1`/`V6` (logs only, NEVER blocks!)**; `OFF` on `V4`/`V4.5` | `src/core/market-behaviour.ts:22-409`; `src/core/v4-playbook-engine.ts:2347-2359` |
| **Liquidity Trap Lifecycle Validator** | Tracks `FRESH_LEVEL`, `TESTED`, `PENETRATED`, `RECLAIMED_SWEEP`, `FAILED_BREAKOUT`, `ACCEPTED_BREAKOUT`, `CONSUMED`; rejection quality; prior tests; closes beyond; penetration depth ATR; opposing fresh wall room | `5m` / `15m` | Blocks weak/consumed/accepted-breakout fades (and continuations into `<0.50R` fresh wall in `STRICT`) | **Experimental — `STRICT` on `V5`, `RANGE_ONLY_STRICT` on `C1`/`V6`, `OFF` on `V4`/`V4.5`** | `src/core/liquidity-trap.ts:19-277`; `src/core/v4-playbook-engine.ts:2362-2389` |
| **Cost-Model Estimator** | Fixed `spread + commission + 2*slippage` (`XAUUSD`); `%` taker/maker fee + `%` slippage (`BTCUSD`); `MARKET` vs `LIMIT` maker | Per trade | Embeds entry cost, deducts remaining exit cost, drives `netRR`, `minStopDist`, and `costToRiskRatio` | **Active by default** | `src/core/indicators.ts:8-87`; `src/core/types.ts:934-996` |
| **6-Pillar Conviction Scorer** | 100-pt rubric: MTF `30` + Value Zone `20` + Inducement `15` + Candle/Entry `15` + Target Realism `10` + Psych/Regime `10` + mid-range `-10` + RSI div `+6` + soft magnet `-8`; Grades `A+>=80`, `A>=65`, `B>=45`, `C<45` | Signal time | Setup grading & `autoApprovePolicy` admission (**NOT calibrated win probability**) | **Active by default** | `src/core/conviction.ts:64-380` |
| **Signal Quality 5-Dim Assessment** | Buckets: `convictionBand`, `liquidityTier`, `locationTier`, `wallClearanceTier`, `costToRiskBand` (`<7%`, `7–11%`, `>11%`) | Signal time | Diagnostic quality index & calibrator bucket keys | **Experimental (`V6_ACCURACY_FIRST` only; informational in live)** | `src/core/signal-quality.ts:80-304`; `src/server/runtime.ts:660-683` |
| **Expanding Empirical-Bayes Calibrator** | Shrunk win probability (`minGlobal=30`, `minBucket=15`, `K=20`, damping `0.5`, clamp `[0.15, 0.85]`, strict `exitTimeMs <= decisionTimeMs`) | Chronological | Estimates `calibratedProbability` & `EV_net` | **Experimental (`V6_ACCURACY_FIRST` only; resets cold per request, never blocks live)** | `src/core/probability-calibrator.ts:116-342`; `src/server/runtime.ts:654-705` |
| **1H Donchian(20) Breakout** | 20-bar 1H high/low channel breakout, `1.5x` 1H ATR(14) SL, `2.0R` TP | `1h` | Dumb baseline benchmark for Phase 3 research | **Unused (CLI benchmark only)** | `src/core/phase3-stats.ts:266-432` |
| **Bollinger Bands(20, 2.0)** | SMA(20) ± `2.0 * stddev(20)` | Research TF | Mean-reversion test paired with local Wilder RSI(14) | **Unused (quarantined research script)** | `src/core/strategies/research/stockguru-bb-rsi.ts:40-88` |
| **Session Clocks (3 overlapping defs!)** | (a) `regime.ts:142` & `v4-playbook-engine.ts:216`: `07-09`, `09-12`, `12-16`, `16-21`; (b) `regime-gate.ts:29`: `07-10:30`, `10:30-12:30`, `12:30-16:30`, `16:30-20:00`; (c) `breakout-retest.ts:125`: `07-10`, `10-12`, `12-16`, `16-21` | Clock (UTC) | Session tagging & filters | **Active by default (CONFLICTING definitions)** | `src/core/regime.ts:142`; `src/core/regime-gate.ts:29`; `src/core/v4-playbook-engine.ts:216`; `src/core/breakout-retest.ts:125` |
| **Macro / News / LBMA Guards** | `macro-calendar.ts` (32 2026 + 5 Jan 2027 US events, `±20m` NFP/CPI/GDP/PCE, `-20m/+60m` FOMC); `news-blackout.ts` (`data/news-blackouts.json`); `lbma-guard.ts` (London fix auction) | Clock (UTC / ET / London) | Event blackout gating | **Dual parallel systems**: UI turns `macro-calendar` **ON** by default; backend defaults **OFF**; `news-blackout.ts` only used by `V4.1`/`V5 1m`; `lbma-guard.ts` **OFF** on all defaults | `src/core/macro-calendar.ts:29-254`; `src/core/news-blackout.ts:13-49`; `src/core/lbma-guard.ts:6-71`; `src/server/runtime.ts:571-581` |

### 2.2 Confirmed ABSENT Indicators (ZERO Implementation in `src/core/`)

Verified absent across `src/core/` `[PROVEN]`:
- **`MACD`** — NOT implemented.
- **`Fibonacci` retracements/extensions** — NOT implemented.
- **`Order Blocks`** — NOT implemented.
- **`MSS` (Market Structure Shift as distinct named detector)** — NOT implemented (only generic BOS/CHoCH in `market-behaviour.ts` and micro `shiftLevel` sweep break in legacy `sweep-trigger.ts`).
- **`Stochastic` oscillator** — NOT implemented.
- **`Ichimoku` Cloud** — NOT implemented.
- **`SuperTrend`** — NOT implemented.
- **`OBV`, `MFI`, `CCI`** — NOT implemented.
- **`Keltner Channels`** — NOT implemented.
- **`Supply / Demand Zones`** — NOT implemented.
- **`Bollinger Bands`** — ABSENT from runtime (`src/core/*.ts`); exists **only** in quarantined `src/core/strategies/research/stockguru-bb-rsi.ts:40-62`.

---

## 3. Complete Strategy Inventory

| Strategy / Variant ID | File / Profile Location | Active Playbooks & TFs | Entry / Confirmation / Invalidation | SL / TP / RR / Exit Logic | Suitable Regime (Observed) | Activation & Wiring Status | Historical Performance (`RAW_ECN`, Verified Primary Reports) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`V4_MULTI_PLAYBOOK_5M`** (Frozen Backend Default `XAUUSD:SCALP`) | `production-profiles.ts:50-70`, `v4-playbook-engine.ts` | `P1` (`TREND_VALUE_PULLBACK`) + `P3` (`RANGE_SWEEP_REVERSION`), `15m→5m` (`P2` disabled) | `MARKET_NEXT_OPEN`; closed `5m` trigger; `minBarCompleteness: 0.80`; soft magnet warning; Desk Psych v4 | Target `1.25R`; `minNetRR 0.95` (`scalp-v2.ts:76`); fixed SL/TP, Friday cutoff `17:00Z` | Trending/clean-range XAU; weak in summer chop | **Backend default (`config-resolver.ts:249`)**, NOT UI default | 12M 2026 (`p3_12m_v4_legacy`): `589t, 48.6% WR, +51.90R, PF 1.17, DD 24.15R` (Phase 01) |
| **`V4_5_COMPOUNDER` (`B0`)** (UI Default!) | `production-profiles.ts:686-703` | Same `P1+P3` (`15m→5m`) + `hardOpposingWallDistNetR: 0.25` @ `$0.57` ref + `dstRolloverFlatEt` + `useEntryDayKeyRisk` + `mtdSoftLadder` + `allowHighAtrExpansion` (`0.75x`) | `MARKET_NEXT_OPEN`; `AUTO_A_PLUS_PLUS_HIGH_ATR` (`A+` + High-ATR `1.65–2.20x`) | Target `1.25R`; `16:30 ET` daily / `Fri 15:30 ET` flat; SL before TP | Favorable 2026; **loses in 2024** | **UI Default (`DeskDashboard.tsx:358`)** | 3-window Phase 04 (`650d`): `1,145t, 43.6% WR, +35.99R, PF 1.07, DD 10.46%` (`2024: -30.42R`, `2025H1: +12.41R`, `2026: +54.00R`); `MOD +2.17R`; `STRESS -29.51R` |
| **`V4_5_PHASE1_ACCURACY` / `A_PLUS_ONLY`** | `production-profiles.ts:613-635` | `V4` + `hardOpposingWallDistNetR: 0.25` @ `$0.57` (`A_PLUS_ONLY` adds `AUTO_A_PLUS_ONLY`) | `MARKET_NEXT_OPEN` | Target `1.25R`, `minNetRR 0.95` | 2026 DEV 8M only | Opt-in selectable | `A_PLUS_ONLY` 8M 2026 `$0.57`: `272t, 51.8% WR, +43.96R, PF 1.34, DD 12.52R` (Phase 01) |
| **`V4_5_ALL_WEATHER`** | `production-profiles.ts:704-724` | `V4_5_COMPOUNDER` + `highVolMinStopPctOfPrice: 0.0018` | Same as `B0` + 0.18% stop floor | Over-filtered summer (`94–100%` of bars) | Failed May–Aug 2026 | **`RETIRED_OVERFIT_HOLDOUT`** (still selectable) | 12M 2026 `$0.25`: `211t, 49.8% WR, +27.65R, PF 1.28` (`May–Aug: -6.96R`) |
| **`V4_2_PRO_DESK`** | `config-resolver.ts:35`, `route.ts:96`, `v4-playbook-engine.ts:89` | **SILENT BUG: NO branch in `resolveScalpProfile()` (`production-profiles.ts:148-498`)** | Silently runs `V4_MULTI_PLAYBOOK_5M` | Silently runs `V4_MULTI_PLAYBOOK_5M` | N/A | **Broken wiring (falls through at `:497`)** | `UNVERIFIED` as live route (only CLI `ablate-v42.ts`) |
| **`V4_1_MULTI_PLAYBOOK_5M`** | `src/core/v4-1-engine.ts` (`isV41Model` `:57`) | Legacy V4.1 with `VWAP`, `RSI14` div, `RVOL20`, `ADX/CHOP`, `burstFilterEnabled: true`, `news-blackout.ts` | Causal Turtle Soup sweep + VWAP/RSI | `targetMode` / `minNetRR 0.95` | Experimental legacy | Opt-in selectable | `UNVERIFIED` in Phase 01–05 unified archive |
| **`V4_MULTI_PLAYBOOK_15M`** (`XAUUSD:SWING` / `BTCUSD:SWING`) | `production-profiles.ts:71-92,117-138` | `XAUUSD:SWING`: `P3` only (`1h→15m`); `BTCUSD:SWING`: `P2` only (`1h→15m`) | `XAU`: `HYBRID_CHASE_CAP` (`1.5 ATR`); `BTC`: `MARKET_NEXT_OPEN` | `XAU`: `1.60R`; `BTC`: `1.50R`; `minNetRR 1.05` (`scalp-v2.ts:82`) | Thin sample | Default for `SWING` mode (`scalpVariant` ignored) | `XAU SWING`: DEV `9t 66.7%` (OOS `1t`); `BTC SWING`: DEV `3t` (0 OOS) |
| **`V4_7` / `V4.7` (`V4_7_ACCURACY_STRUCT`, `SNIPER`)** | **NOT FOUND** | — | — | — | — | **ABSENT FROM CODEBASE** `[PROVEN]` | None |
| **`V5_MICRO_SCALP_1M`** | `src/core/v5-micro-engine.ts` (`isV5MicroModel` `:68`) | `1m` micro-pullback & sweep reclaim + `VWAP`, `RSI14`, `RVOL20`, `ADX/CHOP`, `news-blackout.ts` | `LIMIT_50_DISPLACEMENT` / `LIMIT_1M_FVG` / `MARKET_NEXT_1M_OPEN` | `minNetRR 1.35`; `V5ExitMode` (`2.0R–3.0R` / split) | Experimental | Opt-in selectable | `UNVERIFIED` on Phase 02B archive |
| **`V5_MARKET_INTELLIGENCE` (`B7`)** | `production-profiles.ts:741-756` | `B0` + `marketBehaviourMode: "SHADOW"` + `liquidityTrapMode: "STRICT"` | Same as `B0` + B2 trap block on **both** P1 (`0.50R` fresh wall) & P3 | Same as `B0` (`1.25R`) | Better in 2026 (`ex-Dec +11.87R`), slipped 2025H1 | Opt-in `EXPERIMENTAL_PAPER` | Phase 04 `RAW`: `1,030t, 44.0% WR, +34.01R, PF 1.07, DD 9.96%`; `MOD +5.30R`; `STRESS -26.01R` |
| **`C1_SELECTIVE_LIQUIDITY` (`C1`)** | `production-profiles.ts:771-785` | `B0` + `marketBehaviourMode: "SHADOW"` + `liquidityTrapMode: "RANGE_ONLY_STRICT"` | Same as `B0`, but B2 trap check applies **ONLY to `RANGE_SWEEP_REVERSION`** | Same as `B0` (`1.25R`) | Best non-shadow P04 model; still loses 2024 | Opt-in `EXPERIMENTAL_PAPER` | Phase 04/05 `RAW`: `1,067t, 44.1% WR, +41.30R, PF 1.08, DD 10.67%`; `MOD +11.84R`; `STRESS -17.62R` |
| **`BREAKOUT_RETEST_CONTINUATION` (`C2`)** | `src/core/breakout-retest.ts` (pure engine), `production-profiles.ts:786-798` | `1H` context, `15m` structure, `5m` confirm, `1m` exec (`breakout-retest.ts`) | Retest confirmation after boundary break; 3×15m expiry | Stop beyond broken level; fixed target | **SHORT profitable (`+41.31R`), LONG lost (`-48.68R`)** | **CLI/Research ONLY — DISCONNECTED in live `engine.ts:364-372`!** | Phase 04 `RAW`: `982t, 39.7% WR, -7.37R, PF 0.99`; `MOD -33.53R`; `STRESS -35.90R` |
| **`BTC_STRUCTURE_MOMENTUM` (`C3`)** | `src/core/btc-structure-momentum.ts` (pure engine), `production-profiles.ts:799-812` | 24/7 UTC BTC: `4H` context, `1H` swing, `15m` comp/pullback, `5m` confirm | `COMPRESSION_BREAK` / `CONTROLLED_PULLBACK`; `SPOT` vs `PERP` | Models `0x/1x/2x` 8h funding (`0.01%`) | `COMPRESSION_BREAK` `+16.47R` vs `PULLBACK` `-24.35R`; weekends negative | **CLI/Research ONLY — DISCONNECTED in live `engine.ts:364-372`!** | 2026 only `PERP 1x`: `RAW 318t, 34.6%, -7.87R`; `MOD 194t, +5.80R`; `STRESS 124t, -7.73R`; `SPOT` negative all 3 |
| **`V6_ACCURACY_FIRST`** (Phase 05 Opt-In) | `production-profiles.ts:829-844` | Built on `C1` + `signal-quality.ts` + `probability-calibrator.ts` | Live runtime: **annotations ONLY** (does NOT gate orders; resets cold per request `runtime.ts:654-657`) | Same as `C1` (`1.25R`) | Same as `C1` live | Opt-in `EXPERIMENTAL_PAPER` | Phase 05 `D1` (= `C1` exact parity). `D2` gated (CLI): `RAW 254t, 48.0% WR, +35.53R, PF 1.28, DD 5.37%` (`p=0.5325 vs C1`); `MOD 60t +3.09R`; `STRESS 30t -5.89R` |
| **Phase 03 Variants `B1–B6`** | `v4-playbook-engine.ts:2345-2446`, `market-behaviour.ts`, `reentry-control.ts` | `B1` Behaviour Routing; `B2` Liquidity Trap (`STRICT`); `B3` Entry E1 (1-bar confirm); `B4` Retest E2 (LIMIT); `B5` Structural Stop S1; `B6` Re-entry Ledger | Opt-in flags on `StrategyExperimentConfig` | `B5` capped 3.0× ATR, TP unshrunk | `B1` over-filtered `50.6%`; `B4` severe adverse selection; `B5` compressed R:R | **All OFF in defaults** (only `B2` used in `B7`/`C1`/`V6`, `B1` in `SHADOW`) | Phase 03 `RAW` (1,155t `B0` `+35.07R`): `B1 +16.56R`, `B2 +36.99R`, `B3 +18.50R`, `B4 -56.60R`, `B5 +10.58R`, `B6 +34.03R` |
| **Phase 04 Portfolios `C4`, `C5`, `C6`** | `src/core/portfolio-arbitrator.ts`, `scripts/phase4-run-experiments.ts` | `C4`=`B0+C2`; `C5`=`C1+C2`; `C6`=`C5+C3` (2026 only) | Chronological arbitrator `(time, priority, id)`, `maxDaily=4`, `dailyLoss=2.0R`, `dailyProfit=3.5R` | Preserved production risk caps | Cross-instrument XAU/BTC corr `-0.035` to `+0.091` | **CLI/Research ONLY** | `RAW`: `C4 +28.76R (DD 16.11%)`, `C5 +28.10R (DD 17.94%)`, `C6 (2026) +41.62R (61.0% ≥3 sig/wkday)` |
| **Phase 05 `D1–D4`, `C2_SHORT_SHADOW`** | `scripts/phase5-run-experiments.ts` | `D1`=`C1`+cal; `D2`=`C1`+prob/EV gate; `D3`=`D2`+playbook:dir shrinkage; `C2_SHORT_SHADOW`; `D4`=`D2+C2_SHORT_SHADOW` | `p_cal >= baseRate && EV_net > 0` (cold-start passes through) | Same as `C1` / `C2` | `C2_SHORT_SHADOW` & `D4` quarantined (same-data filter) | **CLI/Research ONLY** (`D4`/`C2_SHORT` quarantined) | `RAW`: `D1 +41.30R`, `D2 +35.53R (0.39/d)`, `D3 +23.48R`, `C2_SHORT* +43.88R`, `D4* +74.01R`; `STRESS`: `D2 -5.89R`, `D3 -14.65R`, `D4* +15.90R` |
| **V4.3/V4.4 Ablation Labels `C4/C5/C6`** | `src/cli/ablate-v43.ts:874-896`, `src/cli/ablate-v44.ts:1396` | **NOT Phase 04 strategies!** Ablation cluster labels: `C4`=LBMA auction guards, `C5`=exit models, `C6`=policy/risk tiers | CLI research only | Various | N/A | **Legacy CLI only** | Superseded by Phase 02B–05 |
| **`HIGH_WR_15M_*`, `HYBRID_DUAL_SCALP`, `TREND_PULLBACK_FVG`, `REVERSAL_TIGHT_15R`** | `src/core/high-wr-engine.ts`, `src/core/scalp-v2.ts` | Early legacy scalp prototypes | Various | `minNetRR 1.0–1.4` (`scalp-v2.ts:85-99`) | Superseded | Legacy selectable | `UNVERIFIED` in Phase 02B–05 archive |
| **`EXTERNAL_SWEEP_V1`** | `src/core/engine.ts`, `src/core/sweep-trigger.ts` | Original Phase 1–2 external magnet sweep baseline | Arm on sweep, displace across `shiftLevel` | `minNetRR 1.8` scalp / `2.0` swing (`types.ts:916,927`) | Superseded; **currently hit silently by broken `C2`/`C3` live routing!** | Legacy fallback | Retired baseline |
| **`SWING_V5_RECOVERED`** | `production-profiles.ts:651-669` | `1H→15m` sweep with `LIMIT_BODY_MIDPOINT` + overnight swap `0.015%/day` | 2-bar shift, tight anchor | `minNetRR 2.0`, Fri `12:00Z` | Failed | **`RETIRED_RESEARCH_ONLY`** | Phase 2: `30t, 16.7% WR, -12.81R, PF 0.49` @ `$0.57`+swap |
| **`gautam-sweep.ts`, `gautam-turning-point.ts`, `stockguru-bb-rsi.ts`** | `src/core/strategies/` | Isolated research scripts (incl. `EMA(9)` and `BB(20,2)+RSI(14)`) | Standalone backtest funcs | Isolated | Research only | **Quarantined (`RESEARCH_EXPERIMENTAL`) — ZERO runtime imports** | CLI-only; excluded from production |
| **`1H_DONCHIAN_20`** | `src/core/phase3-stats.ts:266-432` | Simple 20-bar 1H breakout benchmark | Next-bar entry | `1.5× 1H ATR14` SL, `2.0R` TP | Benchmark only | **CLI-only benchmark** | Phase 01 ref: `313t, 35.5% WR, +19.96R, PF 1.10, DD 19.00R` |

*Note on `P2_SESSION_BOS_RETEST` (`v4-playbook-engine.ts:798-932`):* Exists inside `v4-playbook-engine.ts` and `COMBO_V44` (`production-profiles.ts:592`), **never enabled** in any default or Phase 03–05 profile.

---

## 4. Actual Active vs Inactive Functionality & End-to-End Runtime Trace

### 4.1 End-to-End Trace (All 4 Core Modes)

| Stage | `XAUUSD SCALP` | `XAUUSD SWING` | `BTCUSD SCALP` | `BTCUSD SWING` |
| :--- | :--- | :--- | :--- | :--- |
| **1. UI Defaults** (`DeskDashboard.tsx:348-363`) | `V4_5_COMPOUNDER`, `RAW_ECN`, `macroNews=true`, `maxDaily=4`, `AUTO_A_PLUS_PLUS_HIGH_ATR` | Same UI controls, `mode="SWING"` | Same UI controls, `instrument="BTCUSD"` | Same UI controls, `BTCUSD` + `SWING` |
| **2. API Validation** | `POST /api/analyze` (`route.ts:84-121`) or `/api/desk-scan` (`desk-scan/route.ts:78-131` — **fixed since Phase 01**: forwards all overrides via `resolveEffectiveDeskConfig`) | Same | Same | Same |
| **3. Config Resolver** (`config-resolver.ts:189-290`) | **If omitted:** `V4_MULTI_PLAYBOOK_5M`, `FINAGE_STRESS`, `macroNews=false` | **Ignores `scalpVariant` (`:245-247`)**; always `V4_MULTI_PLAYBOOK_15M` | Same as XAU Scalp if omitted | Ignores `scalpVariant`; always `V4_MULTI_PLAYBOOK_15M` |
| **4. Profile Overrides** (`production-profiles.ts`) | `V4_5_COMPOUNDER` (UI) or `V4_MULTI_PLAYBOOK_5M` (API default); playbooks `P1+P3`; `MARKET_NEXT_OPEN`; `1.25R`; `wall>=0.25R @ $0.57` | `P3` only; `HYBRID_CHASE_CAP` (`1.5 ATR`); `1.60R`; `minNetRR 1.05` | `P1+P2` (`P3` pruned); `HYBRID_CHASE_CAP`; `1.35R`; **`V4` % cost crush** | `P2` only; `MARKET_NEXT_OPEN`; `1.50R` |
| **5. Candle Ingestion & MTF** (`runtime.ts:480-619`, `engine.ts:344-361`) | Finage REST → SQLite `candles_cache` (105d prune) → `store.iterateCandlesInRange()` → `analyzeStreamedCandlesStartToEnd()` → `MtfRingAggregator` (closed `5m/15m/1h/4h/1d` bars) | Same (`1h→15m` TFs) | Same (24/7 UTC) | Same |
| **6. Market Analysis & Strategy** (`engine.ts:363-383`) | `v4-playbook-engine.ts` (`V4`/`V4.5`/`V5`/`C1`/`V6`). **Note:** `vwapTracker.ingest1m(bar)` runs (`engine.ts:345`) but is **never read** by V4! `usdImpulseLookup` (`engine.ts:729`) is **never passed** by runtime! | `v4-playbook-engine.ts` (`V4_MULTI_PLAYBOOK_15M`) | `v4-playbook-engine.ts` (`V4_MULTI_PLAYBOOK_5M` — **note:** `C3` falls back to `EXTERNAL_SWEEP_V1`!) | `v4-playbook-engine.ts` (`V4_MULTI_PLAYBOOK_15M`) |
| **7. Filtering & News** | `macro-calendar.ts` (when UI `true`), `DeskPsychologyTracker`, `hardOpposingWallDistNetR: 0.25`, optional `B2` (`V5`/`C1`/`V6`). `news-blackout.ts` **NOT loaded** (`runtime.ts:571`). `burstFilterEnabled` = `false` (bypassed at `burst-filter.ts:163`). `htfTideMode` = `"OFF"`. `lbmaFixGuard` = `"OFF"`. | Same, minus `macro-calendar` unless UI passes `true` | `macro-calendar` NOT applied to BTC | Same |
| **8. Risk Validation & Execution** (`range-analyzer.ts`, `sim-helpers.ts:399-699`) | Next `1m` open (`eligibleFromMs = bar.time+1`), adverse embedded cost, SL-before-TP, adverse gap fill, DST-exact `16:30 ET` / `Fri 15:30 ET` forced flat (`V4.5+`), `AUTO_A_PLUS_PLUS_HIGH_ATR` causal triage, `MtdDrawdownLadder` (`0.75x/0.50x/0.25x`) | Same (`minNetRR 1.05`) | Same (`%` taker/slippage fees — **~0.18R avg cost**) | Same |
| **9. Post-Run & UI Reporting** (`runtime.ts:653-730`) | Persists dossiers + outcomes to SQLite; if `V6_ACCURACY_FIRST`, attaches **read-only cold-start** `phase5Calibration` (`runtime.ts:654-705`); UI renders 2 tabs: **`Analysis`** & **`Signal History`**. | Same | Same | Same |

### 4.2 Parity Check: UI vs Backend Defaults vs Persisted Settings vs Research Backtests

- **UI vs Backend Defaults:** **MISMATCHED** (`V4_5_COMPOUNDER` + `RAW_ECN` + `macroNews=true` in UI vs `V4_MULTI_PLAYBOOK_5M` + `FINAGE_STRESS` + `macroNews=false` in `config-resolver.ts`).
- **UI vs Phase 03–05 Research Backtests:** **MOSTLY ALIGNED** when running `V4_5_COMPOUNDER` / `C1_SELECTIVE_LIQUIDITY` / `V6_ACCURACY_FIRST` (fixed `FINAGE_STRESS` gate ref cost + `AUTO_A_PLUS_PLUS_HIGH_ATR` + `MtdDrawdownLadder`), **EXCEPT** (a) live browser caps range at `90` days (so `V6` cold calibrator barely warms up), (b) live UI turns `enableMacroNewsBlackout: true` by default while `B0`/`B7`/`C1` Phase 03–04 benchmarks ran with `macroNews` off, and (c) `C2` & `C3` UI buttons silently run `EXTERNAL_SWEEP_V1` instead of their research engines!
- **Dead / Removed UI Modules Confirmed:** `src/components/BacktestPanel.tsx` and `src/components/ShadowReconcilePanel.tsx` exist on disk with **zero imports** in `DeskDashboard.tsx` (removed in Phase 05). `DEMO` option was removed from the UI dropdown, though `generateRealisticDemoCandles` still resides in `src/server/runtime.ts:524` for explicit `source === "DEMO"` API calls.
- **`desk-scan` Check (Update vs Phase 01):** `src/app/api/desk-scan/route.ts:78-131` **now forwards** `scalpVariant`, `costPreset`, `enableMacroNewsBlackout`, `maxDailyTrades`, and `autoApprovePolicy` through `resolveEffectiveDeskConfig()`. (Old Phase 01 bug fixed in Phase 02.)

---

## 5. End-to-End Signal Generation Flowchart

```text
[User Click: Fetch & Analyze]  (DeskDashboard.tsx:528 -> POST /api/analyze)
         |
         v
[resolveEffectiveDeskConfig()] (config-resolver.ts:189)
   |-- UI sends: V4_5_COMPOUNDER | RAW_ECN | macroNews=true | maxDaily=4 | AUTO_A+_HIGH_ATR
   |-- Omitted defaults: V4_MULTI_PLAYBOOK_5M | FINAGE_STRESS | macroNews=false
   |-- BUG: BREAKOUT_RETEST_CONTINUATION / BTC_STRUCTURE_MOMENTUM -> not in isV4*/isV5* -> falls back to EXTERNAL_SWEEP_V1!
   |-- BUG: V4_2_PRO_DESK -> no branch in resolveScalpProfile() -> falls back to V4_MULTI_PLAYBOOK_5M!
         |
         v
[Finage 1m REST Stream -> SQLite candles_cache (105d prune)] (runtime.ts:480-515)
         |
         v
[Causal 1m Loop: analyzeStreamedCandlesStartToEnd()] (range-analyzer.ts)
   |-- STEP 0: Manual/Auto approvals & pending order fill (next 1m open, adverse cost)
   |-- STEP 1: Active position evaluation (sim-helpers.ts:399)
   |       1. Forced flat (16:30 ET / Fri 15:30 ET) @ open (after gap-through-SL check)
   |       2. Max-hold time stop @ open (if configured)
   |       3. SL strictly BEFORE TP1 / TP (adverse open-gap fills)
   |       4. TP1 partial -> move SL to BE at END of bar (next bar active)
   |       5. TP / TP2 hit
   |       6. End-of-bar breakevenAtR / SWING_HL_LH_TRAIL ratchet
   |-- STEP 2: StrategyEngine.onClosed1mCandle(bar) (engine.ts:330)
   |       - MtfRingAggregator closes 5m / 15m / 1h / 4h / 1d strictly on bar close
   |       - vwapTracker.ingest1m(bar)  [UNUSED by V4/V4.5/C1/V6!]
   |       - MagnetMap updates PDH/PDL, H4_SWING, LONDON_H/L, ASIA_H/L
   |       - Layer 1: Regime, Session (06:30-17:30Z XAU), ATR/Median30, Macro Calendar
   |       - Layer 2: Playbook Setup (5m trigger SCALP / 15m SWING)
   |            * P1: TREND_VALUE_PULLBACK (sweep/FVG/wick pullback to EMA20)
   |            * P3: RANGE_SWEEP_REVERSION (sweep & reclaim magnet or DR24 boundary)
   |            * (P2 disabled on XAUUSD:SCALP; enabled on BTCUSD)
   |       - Layer 2.5: Stop bounds, Opposing Wall (0.25R @ $0.57 ref), NetRR >= 0.95
   |       - Layer 3: DeskPsychologyTracker (tilt, daily DD, maxDaily=4, cooldowns, ADR, DR20, EMA20 dist)
   |       - Layer 3.2 (Opt-in P3/P4):
   |            * marketBehaviourMode="SHADOW" (logs ONLY, never blocks)
   |            * liquidityTrapMode="STRICT" (V5) / "RANGE_ONLY_STRICT" (C1, V6)
   |       - Layer 3.5: scoreTradeConviction() (100-pt 6-pillar -> A+/A/B/C + Cap B checks)
   |       - Emit TradeDossier -> burstFilter (OFF unless V4.1) -> causal policy admission -> pendingOrder (bar.time+1)
         |
         v
[Post-Run Persistence & Cold V6 Annotation] (runtime.ts:654-730)
   |-- If V6_ACCURACY_FIRST: new ExpandingProbabilityCalibrator() [INFO ONLY, resets each run!]
   |-- Save to SQLite -> Display in 2 Tabs: [Analysis] | [Signal History]
```

---

## 6. Exact BUY / SELL Decision Rules & Real Trade Traces

### 6.1 Core Decision Mechanics (`V4_5_COMPOUNDER` / `C1_SELECTIVE_LIQUIDITY`)

1. **Trend / Range / Sideways Detection (`v4-playbook-engine.ts`):**
   - `TREND_BULL` / `TREND_BEAR`: Aligned EMA stack (`EMA20` vs `EMA50`) on setup/context TFs with acceptable `ATR(14)/Median(30)` (`0.72` to `2.40`).
   - `CLEAN_RANGE`: Flat/mixed structure without dead chop (`<0.72`) or panic (`>2.40`).
   - `UNTRADEABLE_NOISE`: Outside XAU session window (`06:30–17:30Z`), Friday cutoff, US macro blackout (when enabled), dead volatility (`<0.72`), or panic (`>2.40`).
2. **S/R & Liquidity (`magnets.ts`):** Tracks `PDH/PDL` (priority 4), `H4_SWING` (p3), `LONDON_H/L` (07:00–12:59Z, p2), `ASIA_H/L` (00:00–06:59Z, p1), plus rolling `DR24` boundaries for `P3`. Swept or `>1 ATR` broken levels become `mitigated`.
3. **Genuine vs Fake Breakout:**
   - Default `V4` / `V4.5` uses single closed trigger-bar rejection/reclaim geometry (`bodyRatio`, wick rejection).
   - `V5_MARKET_INTELLIGENCE` (`STRICT`) and `C1`/`V6` (`RANGE_ONLY_STRICT`) add `evaluateLiquidityTrap()` (`liquidity-trap.ts:19-277`) to block weak rejections, consumed levels, and accepted breakouts (more closes beyond level).
4. **Entry Timing:** `MARKET_NEXT_OPEN` (default XAUUSD) fills strictly at `open` of the **next** `1m` bar (`eligibleFromMs = bar.time + 1`) with embedded entry spread/slippage cost. `100%` of `B0` trades (`1,155/1,155`) executed as `MARKET`.
5. **Confidence / Probability Scoring:** `scoreTradeConviction()` (`conviction.ts:64-380`) assigns `0–100` pts and grade `A+ (>=80) / A (>=65) / B (>=45) / C (<45)`. **Safety Cap B** demotes to `B` on counter-HTF, `netRR > 2.55`, `atrRatio > 1.65`, or non-CALM state (`allowHighAtrExpansion` rescues `A+` with `1.65 < ATR <= 2.20` at `0.75x` risk). **Phase 03 & 05 proved this score is NOT monotonic win probability.**
6. **Approval / Rejection / Suppression / Skip:**
   - **Auto-approved (`AUTO_A_PLUS_PLUS_HIGH_ATR`):** `A+` and `HIGH_VOL_A_PLUS` only; `A`/`B`/`C` remain `PENDING` and **since Phase 02 no longer mutate tilt/cooldown/cap/overlap state**.
   - **Blocked/Rejected:** Layer-1 regime, Psychology Guard (`maxConsecutiveLosses=2`, `dailyMaxLossR=2.0`, `maxDailyTrades=4`, `dailyProfitTargetStopR=3.5`, `postLossCooldown=60m` default / `45m` UI config override, `postWinCooldown=30m` default / `15m` UI, `ADR > 0.82`, `EMA20 dist > 1.55 ATR`, `DR20 > 0.80/< 0.20`), `hardOpposingWallDistNetR < 0.25`, `minNetRR < 0.95`, or `B2` liquidity-trap veto.
7. **SL / TP:** Structural stop behind sweep/pullback extreme; `targetNetRR = 1.25R` (XAU Scalp), `1.60R` (XAU Swing), `1.35R` (BTC Scalp), `1.50R` (BTC Swing); forced flat at `16:30 ET` daily / `Fri 15:30 ET` (`V4.5+`).

### 6.2 Actual Verified BUY (LONG) & SELL (SHORT) Examples (`PHASE_02B_TRADE_FORENSICS.csv`)

- **Real BUY (`LONG`) Example — `DOS_XAUUSD_SCALP_LONG_1767337800000`:**
  - Strategy: `V4_5_COMPOUNDER` | Cost Preset: `RAW_ECN` (`$0.25/oz`) | Session: `LONDON_OPEN` | Regime: `TREND_BULL`
  - Playbook: `TREND_VALUE_PULLBACK` | Magnet: `P1_SWEEP_EMA20_PULLBACK` @ **`4376.02`** | Opposing Wall: **`0.434R`** (cleared `>=0.25R`)
  - Conviction: **`A+` (`92/100`)**, `AUTO_APPROVE`, `risk_tier: A_PLUS`, `atr_ratio: 1.00`
  - Signal: `2026-01-02T07:10:00Z` → Fill (`MARKET` next 5m close/1m open): `07:15:00Z` @ **`4377.75`**
  - SL: **`4371.40`** (`$6.35` stop + `$0.25` cost = `$6.60` planned risk, **`costR = 3.79%`** — `LOW` band!) | TP: **`4387.20`**
  - Outcome: **`WIN` (`TP`)** at `08:34:00Z` (`79m`, `80` bars) | `MAE: 0.87R` | `MFE: 1.73R` | Gross: `+1.4318R` | **Net: `+1.43R`**
- **Real SELL (`SHORT`) Example — `DOS_XAUUSD_SCALP_SHORT_1767775200000`:**
  - Strategy: `V4_5_COMPOUNDER` | Cost Preset: `RAW_ECN` (`$0.25/oz`) | Session: `LONDON_OPEN` | Regime: `CLEAN_RANGE`
  - Playbook: `RANGE_SWEEP_REVERSION` | Magnet: `P3_RANGE_DR24_HIGH` @ **`4472.50`** | Opposing Wall: **`2.24R`** (wide open)
  - Conviction: **`A+` (`86/100`)**, `AUTO_APPROVE`, `risk_tier: A_PLUS`, `atr_ratio: 1.06`
  - Signal: `2026-01-07T08:40:00Z` → Fill (`MARKET`): `08:45:00Z` @ **`4466.72`**
  - SL: **`4476.40`** (`$9.68` stop + `$0.25` cost = `$9.93` planned risk, **`costR = 2.52%`** — `LOW` band!) | TP: **`4453.61`**
  - Outcome: **`WIN` (`TP`)** at `11:36:00Z` (`171m`, `172` bars) | `MAE: 0.40R` | `MFE: 1.40R` | Gross: `+1.3202R` | **Net: `+1.31R`**

---

## 7. Redundant, Conflicting & Disconnected Logic

1. **Duplicate Indicators `[PROVEN]`:**
   - **ATR Ratio:** `ATR/SMA(50)` (`indicators.ts:158`) vs `ATR/Median(30)` (`v4-playbook-engine.ts:205` AND `regime.ts:158`).
   - **Confirmed 2L/2R Pivots:** Implemented separately in `indicators.ts:190`, `market-behaviour.ts:22`, `divergence.ts:96`, `sim-helpers.ts:313`, and `strategies/sim-utils.ts`.
   - **Dealing Range Position:** `24` bars (`structure.ts:21`) vs `20` bars (`psychology-guard.ts:490`).
   - **Opposing Magnet Wall:** `structure.ts:130` vs inline re-implementation in `v4-playbook-engine.ts`.
   - **Wilder RSI(14):** `divergence.ts:7` vs quarantined `stockguru-bb-rsi.ts:65`.
2. **Conflicting Session Clocks `[PROVEN]`:** Three different UTC boundaries across `regime.ts:142` / `v4-playbook-engine.ts:216` (`07-09, 09-12, 12-16, 16-21`), `regime-gate.ts:29` (`07-10:30, 10:30-12:30, 12:30-16:30, 16:30-20:00`), and `breakout-retest.ts:125` (`07-10, 10-12, 12-16, 16-21`).
3. **Dual Parallel News Systems `[PROVEN]`:** `news-blackout.ts` (`data/news-blackouts.json`, only `V4.1`/`V5 1m`) vs `macro-calendar.ts` (hardcoded 2026–Jan 2027 events, UI default ON, backend default OFF).
4. **Silent Runtime Disconnects (CRITICAL) `[PROVEN]`:**
   - `C2` (`BREAKOUT_RETEST_CONTINUATION`) and `C3` (`BTC_STRUCTURE_MOMENTUM`) UI buttons silently run `EXTERNAL_SWEEP_V1` (`engine.ts:364-372`).
   - `V4_2_PRO_DESK` silently runs `V4_MULTI_PLAYBOOK_5M` (`production-profiles.ts:497`).
   - `usdImpulseVeto` (`engine.ts:729`) has no runtime lookup wired.
   - `vwapTracker.ingest1m(bar)` runs on every 1m bar (`engine.ts:345`) even when unused by `V4`/`V4.5`/`C1`/`V6`.
   - `V6` live `ExpandingProbabilityCalibrator` resets cold every request and never gates orders (`runtime.ts:654-705`).
   - `SWING` mode silently ignores `scalpVariant` (`config-resolver.ts:245-247`).
5. **Over-Filtering & Inverted Grading `[PROVEN]`:**
   - In `C3b` 7M DEV, `BLOCKED_BY_PSYCHOLOGY_GUARD` accounted for **`62.3%` (`314/504`)** of all engine blocks (`PHASE_01_FORENSIC_AUDIT.md:158`).
   - `B1` (`MARKET_BEHAVIOUR_ROUTING`) discarded **`50.6%`** of trades and lost `-18.51R` vs `B0`.
   - `score 90–94` **inverted negatively** across the full 3-year archive (`B0: 342t, 41.5% WR, -2.06R`; `B7: 313t, 41.5% WR, -5.48R` vs `85–89: +23.21R`, `PHASE_03_FINAL_REPORT.md:267-272`).
6. **BTC Stop-Feasibility Mathematical Contradiction `[PROVEN]`:** Under percentage crypto fees/slippage, `minStopDist = max(0.75×ATR, 3.5×cost)` exceeded `maxStopDist = 2.4×ATR` on **`40.6%` (`RAW`) / `63.6%` (`MOD`) / `79.4%` (`STRESS`)** of 5m BTC bars vs `9.5%–46.5%` on 15m ATR (`PHASE_04_FINAL_REPORT.md:210-218`).
7. **Lookahead / Repainting Check `[PROVEN]`:** Core `MtfRingAggregator`, `evaluateActiveBarPhysics` (SL-before-TP, adverse open-gap, next-1m-open fill), `StructuralReentryLedger`, and `ExpandingProbabilityCalibrator` (`exitTimeMs <= decisionTimeMs`) are **strictly causal — ZERO lookahead found**. `D1 === C1` exact parity verified in Phase 05.
8. **Backtest vs Runtime Divergence `[PROVEN]`:** Fixed in `desk-scan` and `PENDING` contamination; **still present** in `C2`/`C3` routing, `V4_2_PRO_DESK` fallback, UI-vs-backend defaults, and cold-start `V6` live calibrator.

---

## 8. Performance Contribution Summary (Verified Phase 01–05 Reports)

All numbers below come strictly from `PHASE_01` through `PHASE_05` on `data/phase02b-candles.sqlite` (`XAUUSD`: `938,610` real 1m bars, `650` eligible weekdays across `2024`, `2025_H1`, `2026`; `BTCUSD`: `546,746` real 1m bars, `2026` only). **None of `2024–2026` are untouched blind holdouts.**

### 8.1 Strategy Comparison (`650` Weekdays — Phase 04 & 05)

| Model | `RAW_ECN` (`$0.25`) | `MODERATE_LIVE` (`$0.40`) | `FINAGE_STRESS` (`$0.57`) | `Sig/d` (`RAW`) | Verdict |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **`B0` (`V4_5_COMPOUNDER`)** | `1,145t / 43.6% / +35.99R / PF 1.07 / DD 10.46%` | `1,148t / 43.6% / +2.17R / PF 1.00 / DD 14.06%` | `1,151t / 43.4% / -29.51R / PF 0.94 / DD 17.10%` | `1.76` | Baseline (loses 2024 & stress) |
| **`B7` (`V5_MARKET_INTELLIGENCE`)** | `1,030t / 44.0% / +34.01R / PF 1.07 / DD 9.96%` | `1,031t / 43.9% / +5.30R / PF 1.01 / DD 13.20%` | `1,032t / 43.9% / -26.01R / PF 0.95 / DD 16.18%` | `1.59` | Partial (B2 hurt trend P1) |
| **`C1` / `D1` (`C1_SELECTIVE_LIQUIDITY`)** | **`1,067t / 44.1% / +41.30R / PF 1.08 / DD 10.67%`** | **`1,068t / 44.1% / +11.84R / PF 1.02 / DD 13.55%`** | **`1,069t / 44.0% / -17.62R / PF 0.96 / DD 16.46%`** | `1.64` | Best non-shadow P04 (`p=0.337 vs B0`) |
| **`D2` (`C1` + Prob/EV Gate)** | `254t / 48.0% / +35.53R / PF 1.28 / DD 5.37%` | `60t / 46.7% / +3.09R / PF 1.10 / DD 2.82%` | `30t / 36.7% / -5.89R / PF 0.65 / DD 2.00%` | **`0.39`** | Not sig (`p=0.5325 vs C1`); collapses at stress |
| **`D3` (`D2` + Playbook:Dir)** | `306t / 45.8% / +23.48R / PF 1.15 / DD 6.32%` | `93t / 41.9% / -2.57R / PF 0.95 / DD 4.32%` | `60t / 33.3% / -14.65R / PF 0.60 / DD 4.13%` | `0.47` | Rejected (worse than D2) |
| **`C2` (Full Symmetric)** | `982t / 39.7% / -7.37R / PF 0.99 / DD 8.66%` | `930t / 38.7% / -33.53R / PF 0.94` | `855t / 38.4% / -35.90R / PF 0.93` | `1.51` | Losing (LONG/SWING_HIGH `-41.51R`) |
| **`C2_SHORT_SHADOW`* (Quarantined)** | `457t / 44.4% / +43.88R / PF 1.17 / DD 5.09%` | `443t / 43.6% / +33.53R / PF 1.13 / DD 5.23%` | `412t / 43.0% / +27.10R / PF 1.12 / DD 4.99%` | `0.70` | Quarantined (`p=0.130–0.421`) |
| **`D4`* (`D2 + C2_SHORT_SHADOW`)** | `650t / 46.0% / +74.01R / PF 1.22 / DD 5.32%` | `477t / 44.7% / +35.89R / PF 1.14 / DD 6.05%` | `428t / 42.5% / +15.90R / PF 1.07 / DD 5.42%` | `1.00` | Quarantined (in-sample filter) |
| **`C3 PERP 1x` (BTC 2026 only)** | `318t / 34.6% / -7.87R / PF 0.96` | `194t / 36.6% / +5.80R / PF 1.05` | `124t / 33.1% / -7.73R / PF 0.91` | `0.88` | Inconsistent; crushed by % costs |
| **`BTC_V4_SCALP_LAB` (P02B 2026)** | `420t / 35.7% / -70.73R / PF 0.74 / DD 18.59%` | `266t / -49.42R` | `155t / 36.1% / -23.87R / PF 0.76` | `1.16` | Severe loser (`11/12` red months) |

### 8.2 Regime & Cost-Ratio Breakdown (Proven vs Hypothesis)

- **Multi-year regime swing (`C1`, `RAW_ECN`) `[PROVEN]`:**
  - `2024` (choppy / higher relative cost `avgCostR 0.0856R`): `426t / 38.0% / -34.01R / PF 0.85`
  - `2025_H1` (mixed `0.0646R`): `196t / 43.9% / +9.04R / PF 1.10`
  - `2026` (trending / high nominal gold price `0.0365R`): `445t / 50.1% / +66.27R / PF 1.33`
- **Strongest predictive diagnostic (`C1` `costToRiskBand`, Phase 05 §7) `[PROVEN]`:**
  - `RAW_ECN`: `LOW (<7%)`: `677t / 46.7% / +48.68R / PF 1.15` | `MED (7–11%)`: `278t / 45.7% / +25.50R / PF 1.20` | **`HIGH (>11%)`: `112t / 25.0% / -32.87R / PF 0.55`**
  - `MODERATE_LIVE`: `LOW`: `45.6% / +13.29R` | `MED`: `48.0% / +22.24R` | **`HIGH`: `39.4% / -23.70R`**
  - `FINAGE_STRESS`: `LOW`: `50.2% / +18.08R` | `MED`: `45.7% / +7.11R` | **`HIGH`: `40.9% / -42.81R`**
- **Weak/flat predictors in Phase 05 (`C1`) `[PROVEN]`:** `directionalTier`, `locationTier`, `liquidityTier`, and `wallClearanceTier` all sat flat in `42%–45%` WR.
- **Playbook × Direction (`C1`, `RAW_ECN`) `[PROVEN]`:** `RANGE_SWEEP_REVERSION:LONG` (`46.1% / +14.79R`) vs `SHORT` (`41.6% / -0.35R`); `TREND_VALUE_PULLBACK:LONG` (`42.9% / +7.99R`) vs `SHORT` (`46.1% / +18.87R`). Overall BUY `44.2%` vs SELL `44.1%` — negligible aggregate asymmetry.
- **Individual indicator isolated contribution (`VWAP`, `RSI14`, `RVOL`, `ADX`, `CHOP`, `LBMA`, `4H Tide` on `2024–2026` real archive):** **`[UNVERIFIED]`** (never isolated in Phase 03–05 on `phase02b-candles.sqlite`).
- **True `C2_SHORT_SHADOW` & `costToRiskRatio <= 0.11` edge:** **`[HYPOTHESIS]`** — must be tested strictly on unseen post-`2026-12-30` data.

---

## 9. Evidence-Backed Strengths & Weaknesses

### Strengths `[PROVEN]`
1. **Strict causality & zero-lookahead physics:** `MtfRingAggregator`, next-1m-open fills, SL-before-TP, adverse gap fills, DST-exact `America/New_York` rollover flats, `D1 === C1` exact parity.
2. **Genuine real-data archive:** `1,485,730` real Finage 1m bars (`XAUUSD` 3 windows, `BTCUSD` 2026) with zero synthetic demo bars.
3. **Clean engineering separation:** Pure TypeScript `src/core/`, fixed `desk-scan` config parity, `PENDING` contamination bug eliminated in Phase 02, simplified 2-tab UI (`Analysis` / `Signal History`).
4. **Validated partial improvements:** `B2` range-only liquidity trap (`C1`) beat `B0` & `B7` across all 3 cost tiers (`+41.30R / +11.84R / -17.62R`), and `macro-calendar.ts` caught CPI losers in Phase 01 counterfactual (`-2.00R`).
5. **Cross-asset independence:** `XAUUSD` vs `BTCUSD` daily return correlation `-0.0351` to `+0.0905` (`C6`, 2026).

### Weaknesses `[PROVEN]`
1. **Massive regime fragility:** Same `C1` engine lost `-34.01R` in `2024` and made `+66.27R` in `2026`.
2. **Cost-to-risk ratio destroys accuracy:** Tight stops (`costToRisk > 11%`) cratered to `25.0%` WR (`-32.87R`, `PF 0.55`) even on `RAW_ECN`; `FINAGE_STRESS` pushes `B0/B7/C1` negative.
3. **Non-monotonic conviction score:** `90–94` underperformed `80–89` across 2024–2026; calibrated probability never exceeded `0.45`.
4. **Low frequency on single asset:** `1.59–1.76` signals/day (max `4`/day cap; `D2` dropped to `0.39/d`).
5. **Silent UI/engine wiring defects:** `C2`, `C3`, and `V4_2_PRO_DESK` do not execute their named engines when selected from the UI/API.
6. **High post-stop TP hit rate:** `37%–45%` of XAUUSD losers hit their original TP within 4 hours after stopping out (`PHASE_02B_FINAL_REPORT.md:59`), yet blindly widening SL (`B5`) compressed R:R and lost `-24.49R`.

---

## 10. Missing Capabilities

1. **Untouched forward out-of-sample data** strictly after `2026-12-30` (zero blind holdout exists in `2024–2026`).
2. **Multi-year `BTCUSD` history** (`2024` and `2025` missing — only `2026` exists).
3. **Persistent probability calibration state** across live `/api/analyze` sessions (currently resets cold per call).
4. **Unified runtime wiring** so `C2` (`BreakoutRetestEngine`) and `C3` (`BtcStructureMomentumEngine`) execute inside live runtime rather than silently falling back to `EXTERNAL_SWEEP_V1`.
5. **Live broker spread / real slippage telemetry & tick/orderbook data** (currently fixed cost presets; no bid-ask tick history or volume-profile/delta data).
6. **Correlated macro inputs (`DXY`, US yields, real volatility/news impulse)** — `usdImpulseLookup` exists as a stub parameter (`engine.ts:729`) with no data feed.
7. **Automated cost-to-risk gate (`<= 11%`)** tested causally out-of-sample (Phase 05 discovered it diagnostically but did NOT deploy or sweep it).

---

## 11. `KEEP` / `REVIEW` / `REDUNDANT` / `UNUSED` Classification

| Component / Module | Classification | Rationale |
| :--- | :---: | :--- |
| `ring-buffer.ts`, `sim-helpers.ts`, `config-resolver.ts`, `types.ts`, `magnets.ts`, `indicators.ts` (ATR/EMA/ADR/Geometry/Cost) | **`KEEP`** | Clean, causal, verified backbone of the entire system. |
| `macro-calendar.ts` | **`KEEP`** | DST-exact 2026–2027 US catalysts; align UI vs backend default. |
| `portfolio-risk.ts` (`MtdDrawdownLadder`, policy admission) | **`KEEP`** | Causal post-Phase-02 risk & sizing engine. |
| `v4-playbook-engine.ts` (`P1` + `P3`) & `C1_SELECTIVE_LIQUIDITY` (`RANGE_ONLY_STRICT`) | **`KEEP`** (Paper/Exp) | Best verified non-shadow engine across all 3 cost presets. |
| `signal-quality.ts` (`costToRiskBand`) | **`KEEP`** (Diagnostic) | Only dimension that cleanly separated winners from losers across all 3 costs. |
| `DeskPsychologyTracker` (`psychology-guard.ts`) | **`REVIEW`** | Blocked `62.3%` of candidate triggers; `repeat same-dir <=4h` actually outperformed first trades in Phase 01 (`+29.49R`). |
| `conviction.ts` (6-pillar score & Cap B) | **`REVIEW`** | Non-monotonic (`90–94` negative in 3-year archive; `Grade B` ATR-cap outperformed `A` in Phase 01). |
| `probability-calibrator.ts` (`V6` live) | **`REVIEW`** | Zero Brier improvement over base rate; resets cold every live request. |
| `market-behaviour.ts` (`B1`) | **`REVIEW`** | `ROUTING` destroyed `-18.51R`; only `TRANSITIONAL_CONFLICT` (`-3.68R`) looked negative in `SHADOW`. |
| `liquidity-trap.ts` (`B2` on P1 trend) | **`REVIEW`** | Helped `P3` range fades (`+16.00R` in 2026), **hurt `P1` trend pullbacks** (`-9.55R` to `-12.02R`). |
| `breakout-retest.ts` (`C2`) & `btc-structure-momentum.ts` (`C3`) | **`REVIEW`** | Real engines, **currently disconnected from live `engine.ts`!** `C2` symmetric loses; `C2_SHORT` & `C3` compression need unseen data. |
| `PRODUCTION_PROFILES` / `DeskDashboard` default mismatch (`V4` vs `V4.5`, `FINAGE_STRESS` vs `RAW_ECN`) & `V4_2_PRO_DESK` fallback | **`REVIEW`** | Causes silent confusion between UI runs, API defaults, and docs. |
| Duplicate `ATR/SMA50` vs `ATR/Median30`; 3+ pivot finders; `DR24` vs `DR20`; inline wall calc; 3 session clocks; `news-blackout.ts` vs `macro-calendar.ts` | **`REDUNDANT`** | Overlapping logic creating silent drift and audit friction. |
| `reentry-control.ts` (`B6`) | **`REDUNDANT`** | Identical to existing desk guards on `566/569` days (`-1.04R`). |
| `vwap.ts` (in `V4/V4.5/C1/V6`), `divergence.ts`, `participation.ts`, `htfTide.ts`, `lbma-guard.ts`, `burst-filter.ts` (OFF in V4+), `usdImpulseLookup` stub | **`UNUSED`** (in default runtime) | Computed/present on disk, disabled or never read by active `V4/V4.5/C1/V6`. |
| `BacktestPanel.tsx`, `ShadowReconcilePanel.tsx` | **`UNUSED`** | Removed from UI in Phase 05; zero imports in `DeskDashboard.tsx`. |
| `SWING_V5_RECOVERED`, `V4_5_ALL_WEATHER`, `gautam-sweep.ts`, `gautam-turning-point.ts`, `stockguru-bb-rsi.ts`, `1H_DONCHIAN_20`, legacy `V4.1`/`V5 1m`/`HIGH_WR_15M_*` | **`UNUSED`** | Retired, quarantined research, or CLI-only benchmarks. |

---

## 12. Top 5 Evidence-Backed Reasons for Low Accuracy & Frequency

1. **Tight-Stop Cost-to-Risk Drag (`PROVEN`):** When round-trip friction exceeds `11%` of planned risk (`costToRiskBand === "HIGH"`), `C1` win rate collapses to **`25.0%` (`-32.87R`, `PF 0.55`)** even at `RAW_ECN`, and hits **`577/1,069` trades (`54%`)** under `FINAGE_STRESS`. On `BTCUSD`, `%` fees/slippage average `0.156–0.202R` per trade (`40.6%–79.4%` mathematically infeasible on 5m ATR).
2. **Severe Market Regime Dependency (`PROVEN`):** A single static `1.25R` mean-reversion/pullback rule loses sharply in choppy low-price `2024` (`38.0%` WR, `-34.01R`) and only thrives in trending high-volatility `2026` (`50.1%` WR, `+66.27R`).
3. **Uninformative / Inverted Entry Scoring (`PROVEN`):** Across `1,145` trades in 3 years, conviction scores `90–94` performed **worse** (`41.5%`, `-2.06R`) than `85–89` (`45.7%`, `+23.21R`), and Phase 05 Empirical-Bayes calibration could not push any predicted win probability above **`0.45`** (Brier vs base rate `±0.0002`).
4. **Stop-Placement Noise vs. R:R Geometry (`PROVEN`):** `37%–45%` of XAUUSD losers hit their original TP within 4 hours of stopping out (`PHASE_02B_FINAL_REPORT.md:59`), yet simply widening stops (`B5`) compressed R:R and erased `+25.81R` in `2026` — showing **entry timing/location**, not just SL width, is insufficient.
5. **Single-Instrument Structural Cap + Heavy Gating (`PROVEN`):** XAUUSD `5m` with `maxDailyTrades=4` and strict `AUTO_A_PLUS_PLUS_HIGH_ATR` / psychology locks (`62.3%` of blocks) only generates `1.59–1.76` signals/day (`0` days with `5+`). Adding an **independent, cost-feasible** second engine/asset (`C6` reached `61.0%` weekdays `>=3/d`) is required for `3–5/d`, not loosening XAUUSD filters.

---

## 13. Explicit Answers to the 6 Final Questions

### 1. What exactly is our application currently using?
When you click **Fetch & Analyze** in the browser (`DeskDashboard.tsx:358-363`), it runs **`V4_5_COMPOUNDER`** (`P1 TREND_VALUE_PULLBACK` + `P3 RANGE_SWEEP_REVERSION` on `15m→5m`), **`MARKET_NEXT_OPEN`**, `targetNetRR = 1.25R`, **`RAW_ECN` ($0.25/oz)** execution costs (with admission gates pinned to `$0.57/oz`), **`macro-calendar.ts` ON**, `maxDailyTrades = 4`, **`AUTO_A_PLUS_PLUS_HIGH_ATR`**, DST-exact `16:30 ET` / `Fri 15:30 ET` flat-outs, `MtdDrawdownLadder`, and indicators: **EMA(20/50/100/200), Wilder ATR(14), ATR/Median(30), 2L/2R pivots, ADR(10), 20-bar Dealing Range, `MagnetMap` (PDH/PDL, H4, London, Asia), opposing wall distance, candle geometry, and the 100-pt 6-pillar conviction scorer**. If you omit parameters calling `/api/analyze` directly, the backend defaults instead to **`V4_MULTI_PLAYBOOK_5M` + `FINAGE_STRESS` ($0.57/oz) + `macroNews=false`**.

### 2. What is genuinely working?
The **engineering pipeline** works honestly: zero-lookahead closed-bar MTF aggregation, causal SL-before-TP execution physics, real Finage 1m history (`1.48M` bars), fixed `desk-scan` & `PENDING`-isolation parity, and a clean 2-tab UI. Strategically, only **`C1_SELECTIVE_LIQUIDITY`** (range-only liquidity trap) and **`macro-calendar` blackouts** showed modest, consistent gains over `B0` — **NOT** statistical significance (`p = 0.337 vs B0`, negative in `2024` and `FINAGE_STRESS`). The single strongest proven diagnostic is **`costToRiskBand`** (`<7–11%` vs `>11%` of R).

### 3. What is implemented but never used?
- **Inside active default runtime (`V4`/`V4.5`/`C1`/`V6`):** `VWAP/TWAP` (computed every 1m bar in `engine.ts:345` then discarded!), `RSI(14)` & divergence, `RVOL(20)`, `ADX(14)`, `Choppiness(14)`, `4H Macro Tide`, `LBMA Fix Guard`, `BurstVisibilityFilter`, `news-blackout.ts`, `P2_SESSION_BOS_RETEST`, `usdImpulseLookup` stub, and `marketBehaviourMode` (`SHADOW` logs only, never blocks).
- **Broken/Disconnected UI options:** `C2` (`BREAKOUT_RETEST_CONTINUATION`) and `C3` (`BTC_STRUCTURE_MOMENTUM`) silently run `EXTERNAL_SWEEP_V1`; `V4_2_PRO_DESK` silently runs `V4_MULTI_PLAYBOOK_5M`.
- **Dead UI / Quarantined code:** `BacktestPanel.tsx`, `ShadowReconcilePanel.tsx`, `gautam-sweep.ts`, `gautam-turning-point.ts`, `stockguru-bb-rsi.ts` (where Bollinger Bands & `EMA9` live), and `1H_DONCHIAN_20`.
- **Never implemented anywhere:** `MACD`, `Fibonacci`, `Order Blocks`, `MSS`, `Stochastic`, `Ichimoku`, `SuperTrend`, `OBV`, `MFI`, `CCI`, `Keltner`, `Supply/Demand Zones`, and `V4_7`.

### 4. Is our system unnecessarily complicated?
**YES `[PROVEN]`.** There are **20 `ScalpModel` IDs**, **duplicate formulas** for ATR ratio, 2L/2R pivots, dealing range, opposing wall, RSI, and 3 conflicting session clocks, **two separate news systems**, unused calculations running per 1m bar (`VWAP`), and **three silent fallback bugs** — all wrapping a core strategy that boils down to just **2 simple `5m` playbooks (`P1` EMA20 pullback + `P3` magnet/DR24 sweep reversion)** whose accuracy still hovers around **`44%`**.

### 5. Is the main limitation strategy logic, entry timing, market understanding, execution costs or signal filtering?
**Primary: execution costs relative to stop distance (`costToRiskRatio`) + regime/market understanding (`2024` vs `2026` swing). Secondary: strategy logic & entry geometry (`44.7%` of XAU losers hit TP within 4h, while widening SL destroys R:R and waiting for extra confirmation lags trends).** Signal filtering is **NOT** the cure: stricter filters (`B1`, `D2`, `D3`) mostly crushed frequency (`0.05–0.47/d`) without achieving statistical significance or `55%+` accuracy.

### 6. What evidence is still missing before making a decision?
1. **Fresh unseen forward market data strictly after `2026-12-30`** (`PENDING_UNSEEN_VALIDATION`) — zero blind holdout remains in `2024–2026`.
2. **Multi-year `BTCUSD` history (`2024–2025`)** plus realistic **maker/VIP exchange fee modeling** (to test `C3` compression breakouts cleanly).
3. **True out-of-sample test of `costToRiskRatio <= 0.11`** and **`C2_SHORT_SHADOW`** (neither can be trusted on the same `2024–2026` data that suggested them).
4. **Isolated ablation on `phase02b-candles.sqlite`** for legacy unused modules (`VWAP`, `RSI`, `RVOL`, `ADX`, `4H Tide`, `LBMA`) if any are ever considered for re-activation.
5. **Real live broker fill/spread/slippage logs** to confirm whether live execution resembles `RAW_ECN` (`$0.25`), `MODERATE_LIVE` (`$0.40`), or `FINAGE_STRESS` (`$0.57`).

---

*Read-only audit complete. Zero source, configuration, test, dataset, or report files were modified. Phase 05 verdict **`D. NO_RELIABLE_IMPROVEMENT` (`PENDING_UNSEEN_VALIDATION`)** is preserved unchanged. Awaiting your decision before making any changes.*
