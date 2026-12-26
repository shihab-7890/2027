# Finage Desk — Complete Architecture & Quantitative Analysis Report

- **Report Date:** 2026-12-26
- **Repository:** `finage-desk-nextjs` (`v1.1.0`)
- **Primary Instruments & Modes:** `XAUUSD` / `BTCUSD` across `SCALP` (`15m → 5m`, plus `1m` Micro-Scalp Lab) and `SWING` (`1h → 15m`)
- **Verified Real Dataset Scope:** `data/finage-desk.sqlite` containing **`69,674` real XAUUSD `1m` bars** (`2026-10-18T22:00:00Z` → `2026-12-25T20:01:00Z`, `FINAGE_API_KEY` unset for offline CLI ablation)

---

## 1. Executive Summary

We engineered a **4-Layer Causal Trading Co-Pilot** (`finage-desk-nextjs`) sharing one pure, zero-lookahead TypeScript core (`src/core/*`) identically across live scanning, chart playback, in-memory backtesting, and multi-window real-data ablation.

### Key Verified Outcomes (Cached XAUUSD Dataset)
- **Production Default (`V4_MULTI_PLAYBOOK_5M` — `T1_V4_LEGACY_MOD`):**
  - Pooled 3-window (`2026-10`, `2026-11`, `2026-12`): **`109` trades (`65W / 44L`)**, **`59.63%` WR**, **`+0.349R` expectancy**, **`+38.09R` net**, **`1.87` PF**, max DD **`6.51R`**.
  - Continuous 48-day window (`2026-11-01` → `2026-12-25`): **`94` trades (`59W / 35L`)**, **`62.77%` WR**, **`+0.420R` expectancy**, **`+39.44R` net**, **`2.13` PF**, max DD **`4.00R`**.
- **Upgraded Precision Engine (`V4_1_MULTI_PLAYBOOK_5M` — `T5D_VERIFIED_BEST_MOD`):**
  - Pooled 3-window: **`70` trades (`42W / 28L`)**, **`60.00%` WR**, **`+0.334R` expectancy**, **`+23.37R` net**, **`1.83` PF**, max DD **`3.00R`** (all 3 monthly windows positive, up from `T2_V4_1_BASE_MOD` at `56.58%` WR / `+19.69R` / `1.60` PF).
  - Continuous 48-day window: **`61` trades (`37W / 24L`)**, **`60.66%` WR**, **`+0.362R` expectancy**, **`+22.09R` net**, **`1.92` PF**, max DD **`3.00R`** (under `FINAGE_STRESS` `$0.57/oz`: `59` trades, `59.32%` WR, `+19.57R`, `1.82` PF).
- **Filter Precision Audit (`T5D_VERIFIED_BEST_MOD`):**
  - Conditional `NY_LATE` (`>= 16:00Z A+ P1_SWEEP_ONLY`) + Adaptive Burst Visibility Filtering hid **`3` redundant/weak setups (`1W / 2L`, counterfactual expectancy `-0.226R`, net `-0.68R`)** → **`NET_POSITIVE_FILTER`**, plus cleanly moved **`16` concurrent overlap setups** off-chart without deleting counterfactual tracking.
  - Asymmetric trend chasing cap (`trendLongMaxDrPos=0.72 / trendShortMinDrPos=0.28`) was **tested and rejected** because the Gate Diff Audit flagged it for removing **`3W / 2L` (`+1.93R`, `+0.386R/trade`)**.

---

## 2. What Was Built — System Architecture

### 2.1 Core Purity & Zero-Lookahead Guarantee
- All strategy logic resides in `src/core/*` (`27` pure TypeScript modules) with zero `next/`, `react`, `better-sqlite3`, `ws`, `node:*`, `fetch(`, or `process.env` imports, enforced automatically by `npm run verify`.
- Multi-timeframe aggregation (`MtfRingAggregator`) builds `5m`, `15m`, `1h`, `4h`, and `1d` bars strictly from closed `1m` candles, tracking `completeness` and `missingFinalMinute` flags (`minBarCompleteness >= 0.80`).
- **Warmup Isolation:** `range-analyzer.ts` feeds historical warmup bars prior to `analysisStartMs` without emitting signals, preserving continuous EMA/ADX/CHOP/ATR/Magnet state while scoping emitted signals strictly inside `[analysisStartMs, analysisEndMs]`.

---

### 2.2 Layer 1 — Causal Multi-Factor Regime Classifier (`src/core/regime.ts`)
Every context close classifies the market into one of five execution regimes using strictly closed bars:

| Execution Regime | Market Bias | Structural & Indicator Conditions |
| :--- | :--- | :--- |
| **`TREND_BULL`** | `BULLISH_DRAW` | `ctxClose > EMA20 > EMA50`, rising `EMA20` (`EMA20 > EMA20[-3]`), `EMA20 - EMA50 >= 0.12 * ATR15`, `macroClose >= macroEMA50 - 0.25 * macroATR`, `+DI > -DI` with `ADX(14) >= 18` (or full `20>50>100>200` stack), `CHOP(14) < 61.8` |
| **`TREND_BEAR`** | `BEARISH_DRAW` | Symmetric bearish stack (`EMA50 - EMA20 >= 0.12 * ATR15`), `-DI > +DI`, `CHOP(14) < 61.8` |
| **`CLEAN_RANGE`** | `NEUTRAL_RANGE` | Non-trending, `ATR ratio 0.72x–1.85x`, 20-bar box height `>= 1.5 * ATR15`, `ADX(14) < 26`, `CHOP(14)` inside `44..68` |
| **`TRANSITION_CHOP`** | `NEUTRAL_RANGE` | Trading blocked (`DEAD_CHOP_ATR < 0.72x`, `EXTREME_PANIC_ATR > 2.40x`, `REGIME_INCOMPLETE_BAR`, session closed, Friday cutoff, or news blackout) |

#### Session, Rollover & News Gates
- **XAUUSD Active Window:** `06:30–17:30 UTC` (configurable); `BTCUSD`: `06:00–22:00 UTC`.
- **Session Tags (`UTC`):** `ASIAN` (`00:00–07:00`), `LONDON_OPEN` (`07:00–09:00`), `LONDON_MID` (`09:00–12:00`), `NY_OPEN_OVERLAP` (`12:00–16:00`), `NY_LATE` (`16:00–21:00`), `OFF_HOURS` (`21:00–00:00`).
- **Friday Protection:** XAUUSD hard entry cutoff at `17:00 UTC` Fridays (`FRIDAY_ROLLOVER_CUTOFF`).
- **USD News Blackout (`src/core/news-blackout.ts`):** Blocks entries `±15m` around supplied high-impact USD macro events (`data/news-blackouts.json`). Reports explicit calendar coverage (`FULL`, `PARTIAL`, or `MISSING`) per window rather than assuming coverage.

---

### 2.3 Layer 2 — Liquidity Magnet Map (`src/core/magnets.ts`)
Tracks unmitigated institutional liquidity levels across sessions and higher timeframes:
- **Daily Extremes:** `PDH` (Previous Day High), `PDL` (Previous Day Low)
- **Session Extremes:** `ASIA_HIGH` / `ASIA_LOW`, `LONDON_HIGH` / `LONDON_LOW`
- **Swing Extremes:** `H4_SWING_HIGH` / `H4_SWING_LOW`
- Magnets are marked `mitigated` once swept/resolved or decisively displaced beyond `1 ATR`, preventing stale re-arming.

---

### 2.4 Layer 3 — Strategy Engines & Playbooks

#### A. `V4_1_MULTI_PLAYBOOK_5M` (`src/core/v4-1-engine.ts`) — Verified Precision `5m` Engine
Routes candidates strictly by Layer 1 `executionRegime` (`requireRegimePlaybookMatch: true`):

1. **`TREND_VALUE_PULLBACK` (`P1`, Active in `TREND_BULL` / `TREND_BEAR`)**
   - **Location:** Price pulls back to within `±0.3 * ATR` of `5m EMA20` without breaking `EMA50 - 0.5 * ATR`, closing back beyond `EMA20` with body `>= 0.30 * ATR` and `trendMinBodyRatio >= 0.35` (verified gate).
   - **Confirmation Candle:** Engulfing close beyond prior bar (`bodyRatio >= 0.50`) OR strong rejection close (`closePos >= 0.65` long / `<= 0.35` short with `>= 30%` rejection wick).
   - **Inducement Proof:**
     - **Primary (`P1_SWEEP_EMA20_PULLBACK`):** Swept prior 1–3 bar micro high/low.
     - **Secondary Gated (`P1_FVG_EMA20_PULLBACK`):** Causal 3-bar FVG tap (`>= 0.05 ATR` width, unbroken prior to tap) restricted to non-chasing zones (`DR <= 72%` & `FV <= +1.25σ` for longs; `DR >= 28%` & `FV >= -1.25σ` for shorts).
     - **`P1_WICK` Disabled:** `disableP1Wick: true` removes unanchored wick bounces.
   - **Stop Loss:** 3-bar swing extreme `± 0.4 * ATR5`, bounded by `[max(0.75 ATR, 3.5 * cost), 2.4 * ATR]`.

2. **`RANGE_SWEEP_REVERSION` (`P3`, Active in `CLEAN_RANGE`)**
   - **Setup:** Turtle Soup liquidity sweep & reclaim (`minPierceAtr >= 0.05`) across unmitigated magnet boundaries (`PDH/PDL`, `ASIA`, `LONDON`, `H4_SWING`) or 24-bar Dealing Range (`DR24_HIGH/LOW`).
   - **Wrong-Side Range Fade Guard (`blockWrongSideRangeFade: true`, verified):** Rejects `SHORT` fades when `DR < 35%` and rejects `LONG` fades when `DR > 65%`, eliminating mid-range / wrong-boundary fades.
   - **Stop Loss:** `sweptBeyondLevel ± 0.4 * ATR5`, capped at `2.4 * ATR`.

3. **`SESSION_BOS_CONTINUATION` (`P2`, Active in Trends if enabled)**
   - Break of an 8-bar consolidation box (`<= 2.4 ATR` height) during London/NY momentum windows with `bodyRatio >= 0.60`, `body >= 0.55 ATR`, `ADR <= 80%`, and close within `1.65 ATR` of `EMA20`.

#### B. Quantitative Feature Modules Supporting `V4.1` & `V5`
- **Causal Session Fair Value (`src/core/vwap.ts`):** Resets daily at `00:00 UTC`. Computes `O(1)` running moments from `1m` typical prices. Dynamically selects **`VWAP`** when `>= 80%` of session bars have positive finite volume, otherwise **`TWAP_NO_VOLUME`**. Outputs `±1.0σ`, `±1.5σ`, `±2.0σ` bands, fair-value distance `distFromFairValueSigma`, and 15-bar slope.
- **Participation & Climax Trap Guard (`src/core/participation.ts`):** Computes `RVOL(20)` when `>= 80%` of prior 20 bars contain valid volume (`null` otherwise—never fabricates volume). Hard-blocks **Exhaustion Climax Bars** (`range > 1.80 ATR` AND either `>45%` opposing rejection wick or `RVOL > 2.5`).
- **Strictly Causal RSI(14) Divergence (`src/core/divergence.ts`):** Uses `leftBars=2, rightBars=2` closed pivots (only observable once `p + 2 <= n - 1`). Adds `+6` conviction bonus on aligned `RANGE_SWEEP_REVERSION` / `M1_RANGE_SWEEP_RECLAIM` setups.
- **Opposing Magnet Wall & Target Front-Running (`evaluateOpposingMagnetWall`):**
  - Hard-blocks if nearest opposing magnet is `< 0.25R` (`hardBlockOpposingWallR = 0.25`).
  - Front-runs opposing magnets between entry and TP if remaining path yields `>= 1.05R` net (`minNetRROverride`).
  - Hard-blocks unmitigated `PDH/PDL` blocking `< 0.65R`; otherwise attaches `softMagnetWarning` and `-8` conviction penalty.
- **Entry & Target Modes:** Supports `MARKET_NEXT_OPEN` (default for V4.1 `XAUUSD:SCALP`), `LIMIT_BODY_MIDPOINT`, and `HYBRID_CHASE_CAP` (35% limit pullback if trigger candle exceeds `1.5 ATR`), plus `FIXED_1_25`, `FIXED_1_50`, and `SPLIT_1_25_AND_2_25` targets.

#### C. `V5_MICRO_SCALP_1M` (`src/core/v5-micro-engine.ts`) — High-R:R `1m` Micro-Scalp Lab
- **2-Tier Engine:**
  - `V5PoiTracker` creates causal `5m/15m` Points of Interest (`M1_TREND_MICRO_PULLBACK` and `M1_RANGE_SWEEP_RECLAIM`) valid for `6 x 5m bars` (`30m` lifetime, max `2` trades per POI).
  - Closed `1m` candles matching an active POI with prior 6-bar micro-sweep + 3-bar micro-BOS trigger an order.
- **Entry & Cost-Aware SL Bounds:** `LIMIT_50_DISPLACEMENT` (default, 3m expiry) or `LIMIT_1M_FVG` / `MARKET_1M`. Structural stop (`sweepExtreme ± max(0.15 ATR1m, $0.25)` on XAU) must clear cost-aware floor `max($2.00, 5 * cost)` and cap `min($5.50, 2.5 * atr5m)`.
- **Targets & Psych:** `SPLIT_1_25_AND_3_0` (50% off at `1.25R` + BE ratchet `+0.05R`, runner to `3.0R`) with `30m` max-hold time-stop, `5m` post-win / `15m` post-loss cooldowns, `3` consecutive loss tilt lock, `2.5R` daily max loss, and max `6` daily trades.

---

### 2.5 Layer 3.5 — Split Conviction Rubric & Auto-Approval (`src/core/conviction.ts`)
100-point scoring across 6 pillars (`A+ >= 80`, `A >= 68`, `B >= 55`, `C < 55`):

1. **MTF Trend & Bias Confluence (`0..30`):** `+30` MTF aligned; `+26` `CLEAN_RANGE` on range playbooks; `+8` external counter-HTF sweep.
2. **Value Zone & Dealing Range (`0..20`) — Split by Playbook:**
   - **Range Reversion Playbooks:** Rewards outer boundaries (`+20` if `DR <= 25% / >= 75%` or `|FV| >= 1.5σ`; `+12` for `DR <= 35% / >= 65%` or `|FV| >= 1.0σ`; **`-10` penalty** for mid-range traps `35% <= DR <= 65%` and `|FV| < 0.8σ`).
   - **Trend Pullback Playbooks:** Rewards `EMA20` value zone (`-0.35..+1.05 ATR`) + non-chasing DR (`LONG <= 70%`, `SHORT >= 30%`).
3. **Retail Trap / Liquidity Inducement (`0..15`):** `+15` sweep reclaim / value pullback, `+13` Session BOS, `+11` FVG continuation.
4. **Confirmation Candle & Entry Efficiency (`0..15`):** Body ratio (`+5..+10`) + clean entry (`+5` limit or `<= 1.25 ATR`, else `+2`).
5. **Target Realism (`0..10`):** `+10` (`<= 1.85R`), `+8` (`<= 2.25R`), `+5` (`<= 2.55R`), `+2` (`<= 3.0R`).
6. **Psychology, Session & Calmness (`0..10`):** `+4` `CALM`, `+3` killzone (`LONDON_OPEN` / `NY_OPEN_OVERLAP`), `+3` healthy ATR (`<= 1.4x`) & ADR (`<= 75%`), plus optional `+6` RSI divergence bonus (`RANGE_SWEEP_REVERSION`) and `-8` soft opposing magnet penalty.
- **Safety Caps:** `NEUTRAL_RANGE` (non-range playbooks) hard-capped at `49` (`C`, `AUTO_VETO`). Counter-HTF, target `> 2.55R`, `ATR > 1.65x`, or non-`CALM` mental state capped at `74` (`B`, `HUMAN_REVIEW`).

---

### 2.6 Layer 4 — Desk Psychology & Adaptive Burst Visibility Filter

#### Desk Psychology Guardrails (`V4_1_SCALP_PSYCHOLOGY_CONFIG`, `src/core/psychology-guard.ts`)
- `maxConsecutiveLosses`: `2` → `TILT_LOCKED` (resets UTC day or on win)
- `dailyMaxLossR`: `2.0R` → `DAILY_DD_LOCKED`
- `dailyProfitTargetStopR`: `4.5R` → `PROFIT_PROTECTED`
- `maxDailyTrades`: `5` (`maxAdrConsumptionBeforeEntry`: `0.85`, `maxDistanceFromEma20Atr`: `1.65 ATR`, `maxTriggerBarRangeAtr`: `2.60 ATR`)
- **Non-blocking Cooldowns:** `15m` post-win, `45m` post-loss (general), plus smart **`60m` same-zone post-loss protection**.

#### Adaptive Signal-Burst Visibility Filter (`src/core/burst-filter.ts`)
Replaces blind global clock throttling with causal signal ranking so valid fast setups survive while redundant clusters are hidden from the default chart & alert inbox:
1. **`NY_LATE` (`>= 16:00 UTC`) Quality Gate (`nyLateMode: "A_PLUS_P1_SWEEP_ONLY"`):** Hides low-edge late-session `RANGE_SWEEP_REVERSION` / weak `P1_FVG` setups while preserving `A+` `P1_SWEEP_EMA20_PULLBACK` continuations (`HIDDEN_NY_LATE_QUALITY`).
2. **Same-Zone Repeat Suppression (`HIDDEN_SAME_ZONE_REPEAT`):** Hides repeat same-direction setups within `0.5 * ATR15` during the rolling `60m` burst window (or `60m` after a same-zone loss) unless the signal is strong `A+` (`score >= 80`). Winning closed trades clear prior active zone locks (`closedAsWin = true`).
3. **Cluster Low-Quality Burst Suppression (`HIDDEN_LOW_QUALITY_BURST`):** When an unclosed/non-winning visible signal is active in the `60m` window, suppresses clustered Grade `B` (`score < 68`) or penalized Grade `A` (soft wall / `EMA > 1.25 ATR`) setups, while explicitly **exempting** clean `P1_SWEEP` pullbacks and extreme-DR (`<= 25%` / `>= 75%`) `P3_RANGE` sweeps.
4. **Rolling Hourly Cap (`HIDDEN_BURST_CAP`):** Caps visible alerts/markers at `maxVisiblePerHour: 2`.
5. **Overlap Tracking (`OVERLAP_INFO`):** Concurrent signals while a trade is open are hidden from default alerts/markers but fully simulated (`standaloneOutcome`) for counterfactual diagnostics.

---

### 2.7 Execution Physics, Cost Models & Chart UI
- **Execution Simulation (`src/core/sim-helpers.ts`, `src/core/range-analyzer.ts`):**
  - Strictly next-bar `open` fills (zero same-bar fill + TP peeking).
  - Worst-case intrabar resolution: SL checked before TP; gap-through-stop exits at adverse open.
  - Mandatory flat-outs (`dailyRolloverFlatUtcHour: 20:30 UTC` daily, `19:30 UTC` Fridays) and `OVERLAP_INFO` counterfactual simulation.
- **Cost Presets (`src/core/types.ts`):**
  - XAUUSD `RAW_ECN`: `$0.25/oz` (`$0.14` spread + `$0.07` comm + `$0.04` 2x slip)
  - XAUUSD `MODERATE_LIVE`: `$0.40/oz` (`$0.23` spread + `$0.07` comm + `$0.10` 2x slip)
  - XAUUSD `FINAGE_STRESS`: `$0.57/oz` (`$0.30` spread + `$0.07` comm + `$0.20` 2x slip)
  - BTCUSD `FINAGE_STRESS`: `$12` spread + `0.06%` taker / `0.02%` maker + `0.03%` slip/side (`0.75x` for Moderate, `0.5x` for ECN).
- **UI & Chart Decluttering (`PriceChart.tsx`, `DossierInbox.tsx`, `DeskDashboard.tsx`):**
  - Defaults chart markers to `Approved Only` with `Show Filtered (N)` OFF.
  - Responsive compact marker formatting below `640px` or zoomed-out ranges (`> 1.5d`), spacing clustering bars (`<= 4` bars apart) cleanly.
  - Interactive `[data-testid="signal-detail-drawer"]` bottom/top card triggered via bar click (`±1` bar mobile touch tolerance) or Signal List selection, displaying fill/exit timestamps, net R, DR%, ADR%, EMA distance, and counterfactual outcomes.

---

## 3. Complete Quantitative Analysis Details (Verified Real Data)

All figures below come directly from `reports/v5-ablation-latest.json` (`2026-12-26T11:19:55Z`), executed via `npm run ablate:v5` across **`69,674` real cached XAUUSD `1m` bars** (`2026-10-18T22:00:00Z` → `2026-12-25T20:01:00Z`).
- **Pooled Monthly Evaluation Windows:**
  - `2026-10`: `2026-10-21T22:00Z` → `2026-10-31T23:59Z` (`9` trading days, `9,885` eval bars, `4,242` warmup bars, News: `MISSING`)
  - `2026-11`: `2026-11-01T00:00Z` → `2026-11-30T23:59Z` (`26` trading days, `29,282` eval bars, `14,127` warmup bars, News: `MISSING`)
  - `2026-12`: `2026-12-01T00:00Z` → `2026-12-25T20:01Z` (`22` trading days, `26,265` eval bars, `13,343` warmup bars, News: `FULL`)
- **Continuous Window:** `2026-11-01T22:00Z` → `2026-12-25T20:01Z` (`48` trading days after 14-day warmup).

### 3.1 Full Strategy Tier Ablation Table (Pooled 3-Window + Continuous 48d)

| Config ID | Tier / Configuration | Cost Preset | Pooled Trades (W/L) | Pooled WR% | Pooled Exp | Pooled Net R | Pooled PF | Cont Trades | Cont WR% | Cont Net R | Cont PF |
| :--- | :--- | :--- | :---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | ---: |
| `T1_V4_LEGACY_MOD` | T1 V4 Legacy | `MODERATE_LIVE` | 109 (65/44) | 59.63% | +0.349R | +38.09R | 1.87 | 94 | 62.77% | +39.44R | 2.13 |
| `T1_V4_LEGACY_STRESS` | T1 V4 Legacy | `FINAGE_STRESS` | 107 (64/43) | 59.81% | +0.355R | +37.95R | 1.88 | 92 | 63.04% | +39.30R | 2.16 |
| `T2_V4_1_BASE_MOD` | T2 V4.1 Ungated Base | `MODERATE_LIVE` | 76 (43/33) | 56.58% | +0.259R | +19.69R | 1.60 | 64 | 57.81% | +19.09R | 1.71 |
| `T2A_BODY_GATE_ONLY` | T2a `trendMinBodyRatio=0.35` | `MODERATE_LIVE` | 75 (43/32) | 57.33% | +0.276R | +20.69R | 1.65 | 63 | 58.73% | +20.09R | 1.77 |
| `T2B_RANGE_SIDE_ONLY` | T2b `blockWrongSideRangeFade=true` | `MODERATE_LIVE` | 74 (43/31) | 58.11% | +0.293R | +21.69R | 1.70 | 63 | 58.73% | +20.09R | 1.77 |
| `T2C_ASYM_DR_ONLY` | T2c Asym DR `72/28` *(rejected)* | `MODERATE_LIVE` | 70 (40/30) | 57.14% | +0.268R | +18.76R | 1.63 | 59 | 57.63% | +17.16R | 1.69 |
| `T3_V4_1_GATES_MOD` | T3 Combined Gates (incl. DR72) | `MODERATE_LIVE` | 67 (40/27) | 59.70% | +0.325R | +21.76R | 1.81 | 57 | 59.65% | +19.16R | 1.83 |
| `T3B_VERIFIED_GATES_MOD` | T3b `Body>=0.35` + `WrongSideFade` | `MODERATE_LIVE` | 73 (43/30) | 58.90% | +0.311R | +22.69R | 1.76 | 62 | 59.68% | +21.09R | 1.84 |
| `T4_V4_1_BURST_MOD` | T4 T3 + Burst Filter | `MODERATE_LIVE` | 67 (40/27) | 59.70% | +0.325R | +21.76R | 1.81 | 57 | 59.65% | +19.16R | 1.83 |
| `T4_V4_1_BURST_STRESS` | T4 T3 + Burst Filter | `FINAGE_STRESS` | 64 (36/28) | 56.25% | +0.246R | +15.72R | 1.56 | 55 | 58.18% | +16.64R | 1.72 |
| `T5A_NY_LATE_AP_SWEEP` | T5a T4 + `NY_LATE A+P1Swp` | `MODERATE_LIVE` | 64 (39/25) | 60.94% | +0.351R | +22.44R | 1.90 | 56 | 60.71% | +20.16R | 1.92 |
| `T5A_NY_LATE_STRESS` | T5a T4 + `NY_LATE A+P1Swp` | `FINAGE_STRESS` | 61 (35/26) | 57.38% | +0.269R | +16.40R | 1.63 | 54 | 59.26% | +17.64R | 1.80 |
| `T5B_NY_LATE_CUTOFF16` | T5b T4 + Hard Cutoff `16Z` | `MODERATE_LIVE` | 61 (37/24) | 60.66% | +0.362R | +22.11R | 1.92 | 54 | 61.11% | +19.94R | 1.95 |
| `T5C_BURST_ON_T2_CLEAN` | T5c T2 + Burst + `NY_LATE` | `MODERATE_LIVE` | 73 (42/31) | 57.53% | +0.279R | +20.37R | 1.66 | 63 | 58.73% | +20.09R | 1.77 |
| **`T5D_VERIFIED_BEST_MOD`** | **T5d Verified V4.1 Production Best** | **`MODERATE_LIVE`** | **70 (42/28)** | **60.00%** | **+0.334R** | **+23.37R** | **1.83** | **61** | **60.66%** | **+22.09R** | **1.92** |
| **`T5D_VERIFIED_BEST_STRESS`** | **T5d Verified V4.1 Production Best** | **`FINAGE_STRESS`** | **67 (38/29)** | **56.72%** | **+0.259R** | **+17.33R** | **1.60** | **59** | **59.32%** | **+19.57R** | **1.82** |

---

### 3.2 Per-Window & Statistical Robustness Breakdown (Key Tiers)

| Config ID | Window | Days | Closed (W/L) | WR% | Wilson 95% CI | Exp R | Net R | PF | Max DD | Median Hold | Trades/Day | Psych Blocked | A+ Subset (WR% / Net R / PF) |
| :--- | :--- | :---: | :---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| **`T1_V4_LEGACY_MOD`** | `2026-10` | 9 | 15 (6/9) | 40.00% | `19.8%–64.3%` | -0.090R | -1.35R | 0.85 | 6.51R | 16.0m | 1.67 | 28 | 13t (46.2% / +0.65R / 1.09) |
| | `2026-11` | 26 | 44 (26/18) | 59.09% | `44.4%–72.3%` | +0.341R | +14.99R | 1.83 | 4.00R | 29.5m | 1.69 | 58 | 33t (54.6% / +7.77R / 1.52) |
| | `2026-12` | 22 | 50 (33/17) | 66.00% | `52.2%–77.6%` | +0.489R | +24.45R | 2.44 | 3.00R | 29.0m | 2.27 | 46 | 39t (71.8% / +24.01R / 3.18) |
| | **Cont (48d)** | 48 | **94 (59/35)** | **62.77%** | `52.7%–71.9%` | **+0.420R** | **+39.44R** | **2.13** | **4.00R** | 29.0m | 1.96 | — | — |
| **`T2_V4_1_BASE_MOD`** | `2026-10` | 9 | 12 (6/6) | 50.00% | `25.4%–74.6%` | +0.050R | +0.60R | 1.10 | 3.40R | 27.0m | 1.33 | 6 | 6t (50.0% / -0.21R / 0.93) |
| | `2026-11` | 26 | 26 (16/10) | 61.54% | `42.5%–77.6%` | +0.407R | +10.58R | 2.06 | 3.00R | 28.5m | 1.00 | 21 | 21t (52.4% / +4.28R / 1.43) |
| | `2026-12` | 22 | 38 (21/17) | 55.26% | `39.7%–69.9%` | +0.224R | +8.51R | 1.50 | 4.00R | 28.0m | 1.73 | 15 | 35t (57.1% / +9.16R / 1.61) |
| | **Cont (48d)** | 48 | **64 (37/27)** | **57.81%** | `45.6%–69.1%` | **+0.298R** | **+19.09R** | **1.71** | **4.00R** | 28.0m | 1.33 | — | — |
| **`T5D_VERIFIED_BEST_MOD`** | `2026-10` | 9 | 9 (5/4) | 55.56% | `26.7%–81.1%` | +0.142R | +1.28R | 1.32 | 1.89R | 23.0m | 1.00 | 6 | 6t (50.0% / -0.21R / 0.93) |
| | `2026-11` | 26 | 25 (16/9) | 64.00% | `44.5%–79.8%` | +0.463R | +11.58R | 2.29 | 3.00R | 26.0m | 0.96 | 21 | 20t (55.0% / +5.28R / 1.59) |
| | `2026-12` | 22 | 36 (21/15) | 58.33% | `42.2%–72.9%` | +0.292R | +10.51R | 1.70 | 3.00R | 28.0m | 1.64 | 12 | 34t (58.8% / +10.16R / 1.73) |
| | **Cont (48d)** | 48 | **61 (37/24)** | **60.66%** | `48.1%–71.9%` | **+0.362R** | **+22.09R** | **1.92** | **3.00R** | 27.0m | 1.27 | — | — |
| **`T5D_VERIFIED_BEST_STRESS`** | `2026-10` | 9 | 8 (3/5) | 37.50% | `13.7%–69.4%` | -0.280R | -2.24R | 0.55 | 3.44R | 42.0m | 0.89 | 8 | 6t (50.0% / -0.24R / 0.92) |
| | `2026-11` | 26 | 24 (15/9) | 62.50% | `42.7%–78.8%` | +0.427R | +10.25R | 2.14 | 3.00R | 29.5m | 0.92 | 21 | 20t (55.0% / +5.26R / 1.58) |
| | `2026-12` | 22 | 35 (20/15) | 57.14% | `40.9%–72.0%` | +0.266R | +9.32R | 1.62 | 3.00R | 36.0m | 1.59 | 12 | 33t (57.6% / +8.97R / 1.64) |
| | **Cont (48d)** | 48 | **59 (35/24)** | **59.32%** | `46.6%–70.9%` | **+0.332R** | **+19.57R** | **1.82** | **3.00R** | 31.0m | 1.23 | — | — |

*Pooled Wilson 95% WR bounds for `T5D_VERIFIED_BEST_MOD` (`70t`): **`48.29%–70.67%`**, pooled Max DD **`3.00R`**, median hold **`27m`**, **`1.23` filled trades/day**, **`3/3` positive windows**.*

---

### 3.3 Filter Precision Audit (Burst Filter Counterfactuals — Pooled Windows)

Every hidden/suppressed signal is tracked with its counterfactual `standaloneOutcome` so filter quality is directly audited against missed winners vs avoided losers:

| Config ID | Total Evaluated | Visible Closed | Overlap (`OVERLAP_INFO`) | Hidden Signals | Hidden Closed | Hidden Wins (Missed) | Hidden Losses (Avoided) | Hidden Total R | Hidden Exp R | Verdict |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| `T1_V4_LEGACY_MOD` | 140 | 109 | 31 | 0 | 0 | 0 | 0 | 0.00R | +0.000R | `NO_HIDDEN` |
| `T2_V4_1_BASE_MOD` | 94 | 76 | 18 | 0 | 0 | 0 | 0 | 0.00R | +0.000R | `NO_HIDDEN` |
| `T4_V4_1_BURST_MOD` | 80 | 67 | 13 | 0 | 0 | 0 | 0 | 0.00R | +0.000R | `NO_HIDDEN` |
| `T5A_NY_LATE_AP_SWEEP` | 80 | 64 | 13 | 3 | 3 | 1 | 2 | -0.68R | **-0.226R** | **`NET_POSITIVE_FILTER`** |
| `T5C_BURST_ON_T2_CLEAN` | 94 | 73 | 18 | 3 | 3 | 1 | 2 | -0.68R | **-0.226R** | **`NET_POSITIVE_FILTER`** |
| **`T5D_VERIFIED_BEST_MOD`** | **89** | **70** | **16** | **3** | **3** | **1** | **2** | **-0.68R** | **-0.226R** | **`NET_POSITIVE_FILTER`** |
| **`T5D_VERIFIED_BEST_STRESS`** | **86** | **67** | **16** | **3** | **3** | **1** | **2** | **-0.68R** | **-0.226R** | **`NET_POSITIVE_FILTER`** |

*On the continuous 48-day window, `T5D_VERIFIED_BEST_MOD` evaluated `77` candidates: `61` visible (`37W/24L`), `15` concurrent overlaps, and `1` hidden `HIDDEN_NY_LATE_QUALITY` trade (`0W / 1L`, `-1.000R`, `NET_POSITIVE_FILTER`).*

---

### 3.4 Incremental Gate Diff Audit (Continuous 48d Window)

Each proposed gate was isolated individually against its baseline to test whether removed signals were actual losers (`Exp < 0`) or clipped edge (`Exp > +0.15R`):

| Gate Rule Tested | Baseline Closed | Gated Closed | Removed Count | Removed Wins | Removed Losses | Removed Net R | Removed Exp R | Audit Verdict | Shipped in `V4.1`? |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- | :---: |
| **`T2a`: `trendMinBodyRatio = 0.35`** | 64 | 63 | 1 | 0 | 1 | -1.00R | **-1.000R** | **`NET_POSITIVE`** | **Yes** |
| **`T2b`: `blockWrongSideRangeFade = true`** | 64 | 63 | 1 | 0 | 1 | -1.00R | **-1.000R** | **`NET_POSITIVE`** | **Yes** |
| **`T2c`: `trendLong <= 0.72 / Short >= 0.28`** | 64 | 59 | 5 | 3 | 2 | **+1.93R** | **+0.386R** | **`FLAGGED (> +0.15R)`** | **No (Dropped)** |
| **`T3`: Combined Gates (incl. `T2c`)** | 64 | 57 | 7 | 3 | 4 | -0.07R | -0.010R | `NET_POSITIVE` *(diluted by T2c)* | Superseded by `T3b` |
| **`T5a vs T4`: `nyLate = A_PLUS_P1_SWEEP_ONLY`** | 57 | 56 | 1 | 0 | 1 | -1.00R | **-1.000R** | **`NET_POSITIVE`** | **Yes** |
| **`T5b vs T4`: `nyLate = HARD_CUTOFF_16`** | 57 | 54 | 3 | 1 | 2 | -0.78R | -0.260R | `NET_POSITIVE` | Rejected (vs `T5a`) |

---

## 4. Key Analytical Findings & Engineering Decisions

1. **Precision Over Frequency vs Raw Expectancy (`V4.1` vs `V4 Legacy`):**
   - `T1_V4_LEGACY_MOD` produces higher raw total volume and return (`109t / +38.09R` pooled, `94t / +39.44R` continuous) with an October drawdown (`6.51R`, `-1.35R` net in `2026-10`).
   - `T5D_VERIFIED_BEST_MOD` (`V4.1`) eliminates losing October chop (`+1.28R`, `1.89R` max DD in `2026-10`), cuts overall max drawdown more than in half (**`3.00R` vs `6.51R`** pooled), achieves **`3/3` positive monthly windows**, and maintains **`60.00%–60.66%` WR** (`1.83–1.92` PF) with zero blind clock throttling.
2. **Evidence-Driven Gate Pruning Saved `+1.93R`:**
   - Tightening trend dealing-range chasing caps to `72% / 28%` (`T2c`) removed `3` winning momentum pullbacks against `2` losses (`+0.386R` per removed trade). Keeping the symmetric `85%` chasing ceiling and pairing **`trendMinBodyRatio = 0.35`** + **`blockWrongSideRangeFade = true`** (`T3b`) jumped pooled net return from `+19.69R` (`1.60` PF) to `+22.69R` (`1.76` PF).
3. **Conditional `NY_LATE` (`>= 16:00Z`) Outperforms Hard Cutoff (`16:00Z`):**
   - Switching from `ALL` to `A_PLUS_P1_SWEEP_ONLY` (`T5a`) removed `1` losing non-sweep trade (`-1.000R`), whereas a blanket `HARD_CUTOFF_16` (`T5b`) additionally removed `1W / 1L` valid `A+ P1_SWEEP` trades (`+22.09R` continuous in `T5D` vs `+19.94R` in `T5B`).
4. **Cost Sensitivity (`MODERATE_LIVE` `$0.40/oz` vs `FINAGE_STRESS` `$0.57/oz`):**
   - Under `FINAGE_STRESS`, `T5D_VERIFIED_BEST_STRESS` remains profitable over the 48d continuous run (**`59.32%` WR, `+19.57R`, `1.82` PF, `3.00R` max DD**), while the short 9-day `2026-10` sub-window (`8t`) flips slightly negative (`-2.24R`), highlighting spread sensitivity during low-volatility October sessions.
5. **Reproducibility & Validation Suite:**
   - **`13/13` Unit Tests (`tests/*.test.ts`):** Verify `BurstVisibilityFilter`, `V4.1` cooldowns, prefix invariance, `SessionVwapTracker`, causal regime classification, `evaluateParticipation`, causal `RSI(14)` divergence (`rightBars=2`), split conviction scoring, and bar physics.
   - **`19/19` System Verification Checks (`npm run verify`):** Verify pure `src/core` boundaries, chunk/gap reconciliation, zero lookahead, SQLite ledger parity, cost-stress math, and multi-playbook separation.
