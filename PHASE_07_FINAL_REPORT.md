# FINAGE DESK — PHASE 07 FINAL REPORT
## Advanced Market Structure & Trading Location Intelligence (XAUUSD SCALP — Opt-In Shadow Layer)

**Date:** 2026-12-31  
**Pre-Registered Registry:** `data/audit/phase07-registry.json` (frozen `2026-12-31T08:53:00.000Z` prior to outcome evaluation)  
**Study Dataset:** `data/phase02b-candles.sqlite` (recovered real Finage XAUUSD 1m bars: `939,369` canonical bars spanning `2023-12-07T00:00:00.000Z`..`2026-12-29T23:59:00.000Z`, `0` fetch errors, `0` truncated chunks)  
**Study Artifacts:** `data/audit/phase07-results.json` (`6,699` canonical enriched closed trades across `2024`, `2025_H1`, `2026` × `B0` / `C1` × 3 cost presets)

---

## Separate Verdicts

| Track | Verdict | Summary |
|---|---|---|
| **ENGINEERING** | **`PASS_ZERO_REGRESSION`** | Strictly opt-in SHADOW layer implemented in pure TypeScript (`src/core/market-context.ts`). Zero mutations to existing production strategy engines, entries, exits, SL/TP, sizing, conviction, approval policies, cooldowns, or BTCUSD behavior. `145/145` unit tests, `6/6` Phase 07 causality tests, `8/8` heap tests, `19/19` system checks, `tsc --noEmit` (0 errors), and `next build` all pass. Exact closed-trade count parity verified against Phase 06 on unmodified months (`2024 C1: 426/426/426`, `2026 C1: 446`, `2026 B0: 479`). |
| **RESEARCH** | **`PROMISING_CONTEXT_FOUND`** *(Exploratory Only — Not Validated for Production Filtering)* | Pre-registered directional hypotheses `H1`–`H4` **failed** on multi-year real data. However, three genuine, large-sample exploratory associations warrant blind forward tracking post-`2026-12-30`: **(1)** `TESTED` key levels outperformed `FRESH` and `SWEPT_OR_RECLAIMED` across all 3 cost presets (`C1 MOD: 51.6% / +17.61R` vs `41.8% / -12.09R`, `+9.8 pp`; `B0 MOD: 49.0% / +12.68R` vs `41.5% / -15.30R`, consistent 3/3 windows on B0); **(2)** `NEAR_SUPPORT_<=0.45ATR` outperformed `NEAR_RESISTANCE_<=0.45ATR` across all 3 cost presets and all 3 windows on both profiles (`C1 MOD: 46.3%` vs `39.8%`, `+6.5 pp`; `B0 MOD: 46.7%` vs `37.5%`, `+9.2 pp`); and **(3)** `COST_>11%` severely underperformed within `2024` (`RAW_ECN: 28.8% / -41.53R` vs `COST_7-11%: 44.4% / +14.46R`), though pooled comparison is confounded by 2024 vs 2026 gold price levels. **No production entry filters were enabled.** |

> **Previously Inspected Windows Disclosure:** `2024` (`2024-01-01..2024-12-31`), `2025_H1` (`2025-01-01..2025-06-30`), and `2026` (`2026-01-01..2026-12-29`) were previously inspected in Phases 01–06 and are **NOT** blind holdout windows. Fresh post-`2026-12-30` forward data remains strictly reserved for later out-of-sample validation.

---

## 1. Implementation Summary

Phase 07 adds a standalone, strictly causal, read-only market-context and trading-location layer scoped exclusively to **XAUUSD SCALP**:

- **Added:**
  - `data/audit/phase07-registry.json` — Frozen structural definitions, lifecycle states, liquidity states, location tags, shadow warning codes, pre-registered hypotheses `H1`–`H6`, and statistical acceptance criteria before any outcome analysis.
  - `src/core/market-context.ts` — 100% pure TypeScript causal context engine (`findCausalConfirmedPivots`, `MarketContextShadowTracker`, `annotateSignalsWithMarketContextStream`). Uses bounded `MtfRingAggregator(500)` and capped deduplicated structural levels. Zero DB, network, filesystem, or React dependencies (passes Core Purity Scan).
  - `tests/phase7-market-context.test.ts` — 6 deterministic tests verifying causal pivot timing, session-close boundaries (`07:00Z` / `13:00Z`), incomplete HTF isolation, strict prefix invariance, non-mutation & no fabricated order-flow claims, and byte-identical determinism with bounded level counts.
  - `scripts/phase7-run-study.ts` — Multi-year study harness comparing `V4_5_COMPOUNDER` (`B0`) and `C1_SELECTIVE_LIQUIDITY` (`C1`) across `2024`, `2025_H1`, `2026` and all 3 cost presets (`RAW_ECN`, `MODERATE_LIVE`, `FINAGE_STRESS`), using exact Phase 06 canonical `completeness: 1` loading, `autoApprovePolicy: "AUTO_A_PLUS_PLUS_HIGH_ATR"`, and `fillTime/exitTime !== null` closed-trade filtering.
- **Modified (Strictly Optional / Shadow Only):**
  - `src/core/types.ts` — Added strictly optional `marketContext?: TradeMarketContextAssessment` on `TradeDossier` plus Phase 07 structural enums/interfaces.
  - `src/server/runtime.ts` — Calls `annotateSignalsWithMarketContextStream` strictly after `analysis` completes, exclusively for `instrument === "XAUUSD" && mode === "SCALP" && analysis.signals.length > 0`. Never mutates any existing trading field, physics result, or `BTCUSD`.
  - `src/components/DossierInbox.tsx` — Added collapsible `Market Context (Exp)` card section inside the existing Analysis tab (explicitly labeled *Experimental Shadow Analysis — Informational Only*).
  - `src/components/SignalHistoryView.tsx` — Added `Context (Exp)` column and expandable detail row inside the existing Signal History tab (no new tabs).
  - `src/components/PriceChart.tsx` & `src/components/DeskDashboard.tsx` — Added optional `showStructureOverlay?: boolean` prop (default `false`) and `Structure (Exp): ON/OFF` toggle button beside `EMA 20/50` showing `SUP`, `RES`, and `HTF INVAL (EXP)` lines when toggled on.
- **Protected Core Files (100% Untouched):**
  - `src/core/engine.ts`, `src/core/v4-playbook-engine.ts`, `src/core/production-profiles.ts`, `src/core/config-resolver.ts`, `src/core/magnets.ts`, `src/core/market-behaviour.ts`, `src/core/liquidity-trap.ts`, `src/core/range-analyzer.ts`, `src/core/scalp-v2.ts`.
  - No excluded indicators added (no Fibonacci, MACD, RSI, ADX, SuperTrend, Bollinger Bands, Order Blocks, or ML).
  - No B1 hard routing activated; no 11% cost filter activated; no new entry filters enabled; no BTCUSD changes.

### Bug Fixes Completed During Phase 07 Verification
1. **`tests/phase7-market-context.test.ts` (Test 2):** Placed explicit session extremes in the final 45 minutes of Asia (`06:20Z`/`06:40Z`) and London (`12:20Z`/`12:40Z`) so they are not yet confirmed as higher-priority 2-right-bar `H1` swings at the exact `07:00Z` / `13:00Z` boundary, proving both zero premature leakage and exact level appearance at session close.
2. **`scripts/phase7-run-study.ts`:** Fixed SQLite table name (`candles` → `candles_cache`), added `completeness: 1` mapping and `fillTime !== null && exitTime !== null` matching `scripts/phase6-regression.ts`, and fixed `autoApprovePolicy` lookup (`prof.autoApprovePolicy` was `undefined`; changed to `prof.overrides.autoApprovePolicy ?? "AUTO_A_PLUS_PLUS_HIGH_ATR"`).
3. **`src/core/market-context.ts`:** Fixed TypeScript build/lint error (`findConfirmedPivots` accepts 1 argument with built-in `leftBars=2, rightBars=2`); kept exact same causal 2-left/2-right confirmation logic with an explicit loop for non-default windows.

---

## 2. Exact Market Structure Definitions (Frozen in Registry)

| Parameter / Concept | Exact Frozen Definition |
|---|---|
| **Causal Pivot Rule** | `leftBars = 2`, `rightBars = 2`, confirmed **only** when `candle[i + 2]` closes (`confirmedAt = candle[i + 2].time + tfSpanMs`). Never backdated. |
| **ATR / EMA** | `ATR(14)`, `EMA(20)` and `EMA(50)` on closed candles only. |
| **Zone Half-Width** | `0.15 * atr15m` (volatility-normalized, strictly causal). |
| **Deduplication Tolerance** | `0.20 * atr15m` on same side; retains highest priority: `PWH/PWL (9) > PDH/PDL (8) > H4_SWING (7) > H1_SWING (6) > LONDON (5) > ASIA (4) > EQH/EQL (3) > CONSOL (2) > BROKEN_SR (1)`. |
| **Equal Highs / Lows (`EQH`/`EQL`)** | Two confirmed `1H` swings of same side separated by `>= 3` closed bars within `0.25 * atr15m`. |
| **Consolidation Box (`CONSOL_H`/`L`)** | 16 closed `15M` bars where `(maxH - minL) <= 2.5 * atr15m` and mean adjacent `barOverlapRatio >= 0.42`. |
| **Session Windows (UTC)** | `ASIA`: `00:00–06:59 UTC` (finalized strictly at `07:00 UTC`); `LONDON`: `07:00–12:59 UTC` (finalized strictly at `13:00 UTC`). |
| **Previous Week (`PWH`/`PWL`)** | Previous completed UTC ISO week using closed Monday–Friday XAUUSD daily bars only; finalized when the new ISO week opens. |
| **Test Separation / Lifecycle** | Independent tests require `>= 3` closed `5M` bars separation; break margin `0.10 * atr5m`; sweep minimum `0.05 * atr5m`; retest tolerance `0.25 * atr5m`; consumed after `3` consecutive or `5` total closes beyond. |
| **Location / Warning Thresholds** | Near S/R: `<= 0.45 * atr15m`; overextended: `> 1.55 * atr15m` from `15M EMA20` or `dealingRangePos > 0.80` (LONG) / `< 0.20` (SHORT); insufficient opposing room: `< 0.50R`; excessive cost-to-risk: `> 0.11`. |
| **Bounded Memory** | `MtfRingAggregator(500)` bars per timeframe; active levels capped (`maxLevels = 12` internally, top `8` closest actionable exposed). |

---

## 3. Multi-Timeframe Decision Logic

Each timeframe is aggregated strictly from closed canonical `1M` bars (with XAUUSD weekend/closed bars stripped):

- **`1D` (Closed Daily + ISO Week Context):** Tracks `PDH`, `PDL`, `previousDayRange`, `PWH`, `PWL`, and daily bias (`BULLISH` if `prev.close > prev2.high`, `BEARISH` if `prev.close < prev2.low`, else `RANGE`).
- **`4H` (Macro Swing Structure):** Extracts alternating causally confirmed pivots (`2L/2R`). `HH + HL` → `BULLISH` (protected/invalidation = last confirmed `HL`); `LH + LL` → `BEARISH` (protected/invalidation = last confirmed `LH`); close inside `[lastLow, lastHigh]` → `RANGE`; otherwise `UNCLEAR`.
- **`1H` (Intraday Swing Structure & Event):** Keeps direction separate from `4H`. Reuses `classifyMarketBehaviour()` to detect causal `BOS_BULL`, `BOS_BEAR`, `CHOCH_BULL`, `CHOCH_BEAR`, and classifies `IMPULSE` vs `CORRECTION` vs `RANGE`. `HTF Alignment` compares the trade direction against `4H` + `1H` separately (`ALIGNED`, `CONFLICTING`, `NEUTRAL`, `INSUFFICIENT_DATA`).
- **`15M` (Market Condition & Breakout State):** Reuses `classifyMarketBehaviour()` and closed-bar overlap box checks to assign one of 10 states: `STRONG_BULLISH_TREND`, `STRONG_BEARISH_TREND`, `HEALTHY_PULLBACK`, `WEAKENING_TREND`, `CLEAN_RANGE`, `VOLATILITY_COMPRESSION`, `DIRECTIONAL_EXPANSION`, `POTENTIAL_REVERSAL`, `TRANSITIONAL_CONFLICT`, `INSUFFICIENT_DATA`. Breakout state distinguishes `ACCEPTED_BREAKOUT`, `FAILED_BREAKOUT`, `BREAKOUT_RETEST`, `FAILED_RETEST`, `UNCONFIRMED`, or `NONE`.
- **`5M` (Trigger Reaction & Level Lifecycle):** Evaluates the closed `5M` trigger candle geometry (`STRONG_REJECTION`, `WEAK_REJECTION`, `NEUTRAL`, `NO_DATA`), displacement in `ATR5m`, closing location within bar range, and updates every confirmed level's lifecycle state strictly when `closeTime > level.confirmedAt`.
- **`1M` (Base Feed):** Feeds `MtfRingAggregator(500)` chronologically; duplicate/out-of-order and XAUUSD closed-market bars are ignored. No future bar is ever accessible when assessing a signal at `triggerCandleTime + TF_MS[triggerTimeframe]`.

All narrative explanations are strictly factual OHLC observations — zero fabricated institutional, order-flow, delta, whale, or buyer/seller-volume claims (enforced by Test 5).

---

## 4. Support / Resistance Lifecycle

Every confirmed structural level progresses strictly forward from closed `5M` bars (`closeTime > confirmedAt`):

1. **`FRESH`** — Newly confirmed level with zero independent touches.
2. **`TESTED`** — Touched within `[zoneLow, zoneHigh]` (`>= 3` bars since last test) without closing beyond `price ± 0.10 * atr5m`.
3. **`SWEPT`** / **`RECLAIMED`** — Wick penetrated beyond `price ± 0.05 * atr5m` while closing back inside the level. Increments `independentTests` and records `PENETRATED` in `previousReactions`.
4. **`BROKEN`** — Closed beyond `price ± 0.10 * atr5m`. Records `CLOSED_BEYOND` and spawns an opposite-side flip level (`BROKEN_RES_AS_SUP` or `BROKEN_SUP_AS_RES`) when origin priority `>= 4`.
5. **`RETESTED`** — Previously `BROKEN` level re-approached within `0.25 * atr5m` and held without closing back beyond.
6. **`CONSUMED`** — `>= 3` consecutive closes beyond **or** `>= 5` total closes beyond (marked non-actionable for fresh bounces).
7. **`INVALIDATED`** — Reserved terminal state excluded from active projections.

---

## 5. Liquidity and Breakout Classification

Reusing `evaluateLiquidityTrap()` strictly on closed `5M` bars at the dossier's `magnetPrice`, each signal receives one explicit state (explicitly permitting `UNCONFIRMED` when closed evidence is ambiguous or insufficient):

- `FRESH_LIQUIDITY` — Unmitigated magnet level with no prior consumption.
- `BUY_SIDE_LIQUIDITY` / `SELL_SIDE_LIQUIDITY` — Active opposing stop-pool framing for shorts/longs when not yet swept/reclaimed.
- `LIQUIDITY_SWEEP` — Level penetrated (`PENETRATED`) without clean reclaim yet.
- `SWEEP_RECLAIMED` — Level swept and reclaimed back inside (`RECLAIMED_SWEEP`).
- `FAILED_BREAKOUT` — Poke beyond structure rejected back inside.
- `ACCEPTED_BREAKOUT` — Two consecutive `15M` closes beyond consolidation boundary (or engine-classified `ACCEPTED_BREAKOUT`).
- `BREAKOUT_RETEST` / `FAILED_RETEST` — Post-break retest holding or failing back into box.
- `CONSUMED_LIQUIDITY` — Level repeatedly closed through (`>= 3` consecutive / `>= 5` total closes beyond).
- `UNCONFIRMED` — Fewer than 6 closed `5M` bars or single-bar unconfirmed breakout close.

---

## 6. Actual Verified Trade Examples (`C1_SELECTIVE_LIQUIDITY`, `RAW_ECN`, `2026`)

| Field | Winning BUY | Winning SELL | Losing Trade |
|---|---|---|---|
| **Dossier ID** | `DOS_XAUUSD_SCALP_LONG_1767337800000` | `DOS_XAUUSD_SCALP_SHORT_1767775200000` | `DOS_XAUUSD_SCALP_LONG_1767347400000` |
| **Trigger Time (UTC)** | `2026-01-02T07:10:00Z` | `2026-01-07T08:40:00Z` | `2026-01-02T09:50:00Z` |
| **Playbook** | `TREND_VALUE_PULLBACK` | `RANGE_SWEEP_REVERSION` | `TREND_VALUE_PULLBACK` |
| **Entry / SL / TP** | `4377.85` / `4371.40` / `4387.20` | `4466.84` / `4476.40` / `4453.61` | `4389.33` / `4385.85` / `4394.96` |
| **Outcome / Net R (MAE / MFE)** | **WIN `+1.43R`** (`0.87R` / `1.73R`) | **WIN `+1.31R`** | **LOSS `-1.00R`** (`1.10R` / `0.00R`) |
| **4H / 1H Structure** | `BEARISH (LH_LL)` / `BEARISH (CHOCH_BULL)` | `RANGE` / `BULLISH (HH_HL)` | `UNCLEAR (MIXED)` / `BEARISH (CHOCH_BULL)` |
| **HTF Alignment** | `CONFLICTING` | `CONFLICTING` | `CONFLICTING` |
| **15M Condition** | `CLEAN_RANGE` | `POTENTIAL_REVERSAL` | `WEAKENING_TREND` |
| **Key Level (State)** | `ASIA_HIGH` (`FRESH`) @ `4381.75` | `H1_SWING_LOW` (`RECLAIMED`) @ `4459.98` | `CONSOL_LOW` (`FRESH`) @ `4371.30` |
| **Liquidity / Location** | `CONSUMED_LIQUIDITY` / `OVEREXTENDED` | `SWEEP_RECLAIMED` / `LIQUIDITY_SWEEP_ZONE` | `CONSUMED_LIQUIDITY` / `OVEREXTENDED` |
| **Opposing Room / Cost%** | `0.60R` / `3.9%` | `0.72R` / `2.6%` | `46.15R` / `7.2%` |
| **Shadow Warnings** | `CONFLICTING_HTF_STRUCTURE`, `MIDDLE_OF_RANGE_ENTRY`, `LATE_OVEREXTENDED_ENTRY`, `CONSUMED_LIQUIDITY` | `CONFLICTING_HTF_STRUCTURE` | `CONFLICTING_HTF_STRUCTURE`, `MIDDLE_OF_RANGE_ENTRY`, `LATE_OVEREXTENDED_ENTRY`, `CONSUMED_LIQUIDITY` |

> **Shadow Factual Explanation (Losing Trade Example):** *"1H structure is bearish (4H unclear). 15M condition is weakening trend; entry location: overextended. Nearest level is CONSOL_LOW (FRESH) at 4371.30. Liquidity state: consumed liquidity with strong rejection on 5M. Nearest opposing resistance (PWH) is 46.15R away. Higher-timeframe structure conflicts with entry."*  
> Notably, the losing trade had `1.65 ATR` extension from `15M EMA20` and `0.00R` MFE — price immediately reversed into the stop (`1.10R` MAE). Conversely, the winning BUY fired the same morning with the exact same 4 warnings, illustrating why single-trade anecdotes must never justify hard filtering.

---

## 7. Market Context vs. Trading Outcome Statistics (`6,699` Enriched Closed Trades)

### 7.0 Overall Unweighted Pooled Performance (`2024` + `2025_H1` + `2026`)

| Profile × Cost | N | W / L / BE | WR% [Wilson 95%] | Net R | Exp R | PF | 2024 (n / WR / R) | 2025_H1 (n / WR / R) | 2026 (n / WR / R) |
|---|---|---|---|---|---|---|---|---|---|
| `B0 (V4_5_COMPOUNDER) RAW_ECN` | 1153 | 501 / 651 / 1 | 43.5% [40.6–46.3] | +41.63 | +0.036 | 1.06 | 455 / 38.7% / -27.02R | 221 / 42.1% / +4.59R | 477 / 48.6% / +64.06R |
| `B0 (V4_5_COMPOUNDER) MODERATE_LIVE` | 1156 | 502 / 653 / 1 | 43.4% [40.6–46.3] | +0.47 | +0.000 | 1.00 | 455 / 38.7% / -47.27R | 222 / 42.3% / -2.46R | 479 / 48.4% / +50.20R |
| `B0 (V4_5_COMPOUNDER) FINAGE_STRESS` | 1159 | 502 / 655 / 2 | 43.3% [40.5–46.2] | -42.93 | -0.037 | 0.93 | 455 / 38.5% / -68.07R | 223 / 42.2% / -12.23R | 481 / 48.4% / +37.37R |
| `C1 (SELECTIVE_LIQ) RAW_ECN` | 1076 | 474 / 601 / 1 | 44.1% [41.1–47.0] | +53.42 | +0.050 | 1.09 | 426 / 38.5% / -27.61R | 205 / 42.0% / +3.44R | 445 / 50.3% / +77.59R |
| `C1 (SELECTIVE_LIQ) MODERATE_LIVE` | 1077 | 474 / 602 / 1 | 44.0% [41.1–47.0] | +14.44 | +0.013 | 1.02 | 426 / 38.5% / -46.46R | 205 / 42.0% / -4.25R | 446 / 50.2% / +65.15R |
| `C1 (SELECTIVE_LIQ) FINAGE_STRESS` | 1078 | 473 / 603 / 2 | 43.9% [40.9–46.9] | -26.30 | -0.024 | 0.96 | 426 / 38.3% / -65.85R | 205 / 42.0% / -12.21R | 447 / 50.1% / +51.76R |

### 7.1 `C1_SELECTIVE_LIQUIDITY` — `MODERATE_LIVE` Breakdowns (All 11 Groupings + Warnings)

*(Note: `B0` results show the same directional pattern unless explicitly noted; full `B0` + all 3 cost presets are preserved in `data/audit/phase07-results.json`.)*

**1. HTF Alignment (4H + 1H vs Trade Direction)**

| Group | n | WR% [95% CI] | Net R | Exp R | PF | 2024 | 2025_H1 | 2026 |
|---|---|---|---|---|---|---|---|---|
| `ALIGNED` | 514 | 43.4% [39.2–47.7] | +0.86 | +0.002 | 1.00 | 38.2% / -25.48R | 44.0% / +2.79R | 48.5% / +23.55R |
| `CONFLICTING` | 415 | 45.3% [40.6–50.1] | +17.67 | +0.043 | 1.08 | 40.0% / -11.44R | 37.5% / -9.03R | 53.8% / +38.14R |
| `NEUTRAL` | 131 | 42.0% [33.9–50.6] | -6.01 | -0.046 | 0.92 | 28.2% / -13.73R | 47.6% / +2.56R | 47.9% / +5.16R |
| `INSUFFICIENT_DATA` | 17 | 47.1% [26.2–69.0] | +1.92 | +0.113 | 1.21 | 60.0% / +4.19R | 33.3% / -0.57R | 25.0% / -1.70R |

**2. 15M Market Condition**

| Group | n | WR% [95% CI] | Net R | Exp R | PF | 2024 | 2025_H1 | 2026 |
|---|---|---|---|---|---|---|---|---|
| `POTENTIAL_REVERSAL` | 366 | 44.0% [39.0–49.1] | +1.02 | +0.003 | 1.01 | 38.1% / -19.39R | 40.0% / -4.52R | 51.7% / +24.93R |
| `CLEAN_RANGE` | 302 | 44.7% [39.2–50.3] | +11.62 | +0.038 | 1.07 | 34.5% / -22.70R | 37.5% / -7.45R | 57.6% / +41.77R |
| `TRANSITIONAL_CONFLICT` | 145 | 46.2% [38.3–54.3] | +8.72 | +0.060 | 1.11 | 41.7% / -2.61R | 48.0% / +3.51R | 50.0% / +7.82R |
| `WEAKENING_TREND` | 103 | 44.7% [35.4–54.3] | +5.87 | +0.057 | 1.10 | 46.7% / +4.92R | 36.0% / -3.85R | 48.5% / +4.80R |
| `HEALTHY_PULLBACK` | 81 | 38.3% [28.5–49.2] | -10.97 | -0.135 | 0.78 | 37.5% / -3.79R | 50.0% / +2.75R | 34.1% / -9.93R |
| `VOLATILITY_COMPRESSION` | 29 | 44.8% [28.4–62.5] | +0.33 | +0.011 | 1.02 | 33.3% / -0.84R | 50.0% / +1.25R | 44.4% / -0.08R |
| `DIRECTIONAL_EXPANSION` | 21 | 52.4% [32.4–71.7] | +4.45 | +0.212 | 1.44 | 33.3% / -1.95R | 83.3% / +5.56R | 50.0% / +0.84R |
| `STRONG_BULLISH_TREND` | 18 | 33.3% [16.3–56.3] | -3.80 | -0.211 | 0.68 | 57.1% / +2.57R | 33.3% / -0.67R | 12.5% / -5.70R |
| `STRONG_BEARISH_TREND` | 12 | 33.3% [13.8–60.9] | -2.80 | -0.233 | 0.65 | 20.0% / -2.67R | 33.3% / -0.83R | 50.0% / +0.70R |

**3. S/R Proximity (`<= 0.45 ATR15m`)**

| Group | n | WR% [95% CI] | Net R | Exp R | PF | 2024 | 2025_H1 | 2026 |
|---|---|---|---|---|---|---|---|---|
| `AWAY_FROM_SR` | 829 | 44.0% [40.7–47.4] | +12.14 | +0.015 | 1.03 | 39.1% / -29.72R | 41.3% / -5.81R | 50.0% / +47.67R |
| `NEAR_SUPPORT_<=0.45ATR` | 121 | 46.3% [37.7–55.1] | +8.32 | +0.069 | 1.13 | 39.0% / -6.44R | 57.9% / +6.66R | 51.2% / +8.10R |
| `NEAR_RESISTANCE_<=0.45ATR` | 118 | 39.8% [31.5–48.9] | -11.28 | -0.096 | 0.84 | 32.6% / -10.95R | 27.8% / -6.48R | 49.1% / +6.15R |
| `BETWEEN_NEAR_SR` | 9 | 66.7% [35.4–87.9] | +5.26 | +0.584 | 2.75 | 50.0% / +0.65R | 100.0% / +1.38R | 75.0% / +3.23R |

**4. Key Level Lifecycle (`FRESH` vs `TESTED` vs `SWEPT` / `BROKEN`)**

| Group | n | WR% [95% CI] | Net R | Exp R | PF | 2024 | 2025_H1 | 2026 |
|---|---|---|---|---|---|---|---|---|
| `FRESH` | 538 | 44.6% [40.5–48.8] | +17.10 | +0.032 | 1.06 | 38.7% / -18.80R | 45.0% / +5.62R | 49.6% / +30.28R |
| `SWEPT_OR_RECLAIMED` | 337 | 41.8% [36.7–47.2] | -12.09 | -0.036 | 0.94 | 37.2% / -22.92R | 40.7% / -3.12R | 47.7% / +13.95R |
| `BROKEN_OR_RETESTED` | 111 | 41.4% [32.7–50.7] | -8.18 | -0.074 | 0.87 | 33.3% / -10.40R | 33.3% / -5.38R | 53.3% / +7.60R |
| **`TESTED`** | **91** | **51.6% [41.5–61.6]** | **+17.61** | **+0.194** | **1.40** | 48.6% / +5.66R | 38.5% / -1.37R | 58.5% / +13.32R |

*(On `B0 MODERATE_LIVE`, `TESTED` was `n=96`, **`49.0% WR / +12.68R / PF=1.26`** — positive in **3/3** windows: `24: 47.2%`, `25H1: 46.2%`, `26: 51.1%`!)*

**5. Liquidity Status**

| Group | n | WR% [95% CI] | Net R | Exp R | PF | 2024 | 2025_H1 | 2026 |
|---|---|---|---|---|---|---|---|---|
| `CONSUMED_LIQUIDITY` | 619 | 44.6% [40.7–48.5] | +14.52 | +0.023 | 1.04 | 41.2% / -10.33R | 39.0% / -9.43R | 49.5% / +34.28R |
| `SWEEP_RECLAIMED` | 439 | 42.6% [38.1–47.3] | -6.92 | -0.016 | 0.97 | 35.1% / -36.07R | 44.3% / +4.26R | 50.3% / +24.89R |
| `FAILED_BREAKOUT` | 19 | 57.9% [36.3–76.9] | +6.84 | +0.360 | 1.96 | 37.5% / -0.06R | 66.7% / +0.92R | 75.0% / +5.98R |

**6. Closed 5M Rejection Strength**

| Group | n | WR% [95% CI] | Net R | Exp R | PF | 2024 | 2025_H1 | 2026 |
|---|---|---|---|---|---|---|---|---|
| `STRONG_REJECTION` | 1051 | 44.0% [41.0–47.0] | +13.11 | +0.012 | 1.02 | 38.7% / -43.53R | 42.6% / -1.25R | 49.7% / +57.89R |
| `NEUTRAL` | 26 | 46.2% [28.8–64.5] | +1.33 | +0.051 | 1.10 | 30.0% / -2.93R | 0.0% / -3.00R | 69.2% / +7.26R |

**7. Pullback vs Overextended / Chasing**

| Group | n | WR% [95% CI] | Net R | Exp R | PF | 2024 | 2025_H1 | 2026 |
|---|---|---|---|---|---|---|---|---|
| `OTHER_LOCATION` | 411 | 44.0% [39.3–48.9] | +7.26 | +0.018 | 1.03 | 40.1% / -11.17R | 39.7% / -6.29R | 50.3% / +24.72R |
| `OVEREXTENDED_CHASING` | 386 | 43.0% [38.2–48.0] | -3.15 | -0.008 | 0.99 | 35.1% / -30.61R | 45.8% / +5.70R | 50.7% / +21.76R |
| `TREND_PULLBACK` | 280 | 45.4% [39.6–51.2] | +10.33 | +0.037 | 1.07 | 41.9% / -4.68R | 40.0% / -3.66R | 49.6% / +18.67R |

**8. Boundary vs Equilibrium / Premium / Discount**

| Group | n | WR% [95% CI] | Net R | Exp R | PF | 2024 | 2025_H1 | 2026 |
|---|---|---|---|---|---|---|---|---|
| `RANGE_BOUNDARY` | 342 | 42.7% [37.6–48.0] | -5.81 | -0.017 | 0.97 | 36.0% / -21.23R | 36.4% / -11.19R | 52.1% / +26.61R |
| `EQUILIBRIUM_MIDDLE` | 292 | 45.2% [39.6–50.9] | +9.67 | +0.033 | 1.06 | 40.0% / -7.90R | 50.0% / +6.84R | 47.8% / +10.73R |
| `OTHER` | 161 | 44.1% [36.7–51.8] | +2.90 | +0.018 | 1.03 | 38.8% / -7.83R | 45.5% / +1.68R | 49.2% / +9.05R |
| `PREMIUM` | 148 | 42.6% [34.9–50.6] | -1.75 | -0.012 | 0.98 | 39.4% / -4.97R | 31.8% / -5.47R | 50.0% / +8.69R |
| `DISCOUNT` | 134 | 46.3% [38.1–54.7] | +9.43 | +0.070 | 1.13 | 39.7% / -4.53R | 48.3% / +3.89R | 53.2% / +10.07R |

**9. Available Space to Nearest Opposing Structural Level (`R`)**

| Group | n | WR% [95% CI] | Net R | Exp R | PF | 2024 | 2025_H1 | 2026 |
|---|---|---|---|---|---|---|---|---|
| `>=1.50R` | 694 | 43.4% [39.7–47.1] | +0.65 | +0.001 | 1.00 | 35.4% / -45.69R | 42.5% / -1.81R | 51.0% / +48.15R |
| `0.50-0.99R` | 136 | 46.3% [38.2–54.7] | +9.83 | +0.072 | 1.13 | 55.1% / +13.29R | 36.4% / -3.21R | 43.1% / -0.25R |
| `1.00-1.49R` | 127 | 46.5% [38.0–55.1] | +7.16 | +0.056 | 1.11 | 42.6% / -2.83R | 38.1% / -1.61R | 53.8% / +11.60R |
| `UNMAPPED` | 64 | 35.9% [25.3–48.2] | -11.17 | -0.175 | 0.73 | 27.3% / -11.84R | 36.8% / -2.59R | 58.3% / +3.26R |
| `<0.50R` | 56 | 50.0% [37.3–62.7] | +7.97 | +0.142 | 1.28 | 45.5% / +0.61R | 66.7% / +4.97R | 48.0% / +2.39R |

**10. Direction & Playbook**

| Group | n | WR% [95% CI] | Net R | Exp R | PF | 2024 | 2025_H1 | 2026 |
|---|---|---|---|---|---|---|---|---|
| `BUY` | 576 | 43.4% [39.4–47.5] | +0.10 | +0.000 | 1.00 | 38.7% / -27.56R | 45.6% / +6.94R | 47.5% / +20.72R |
| `SELL` | 501 | 44.7% [40.4–49.1] | +14.34 | +0.029 | 1.05 | 38.3% / -18.90R | 37.4% / -11.19R | 52.9% / +44.43R |
| `TREND_VALUE_PULLBACK` | 621 | 44.6% [40.7–48.5] | +14.86 | +0.024 | 1.04 | 41.0% / -11.33R | 39.6% / -8.09R | 49.5% / +34.28R |
| `RANGE_SWEEP_REVERSION` | 456 | 43.2% [38.7–47.8] | -0.42 | -0.001 | 1.00 | 35.4% / -35.13R | 44.4% / +3.84R | 51.5% / +30.87R |

**11. Cost-to-Risk Diagnostic (`COST_>11%` Shadow Check — Filter Disabled) Across All 3 Cost Presets (`C1`)**

| Cost Preset | `COST_<7%` (n / WR / Net R) | `COST_7-11%` (n / WR / Net R) | `COST_>11%` (n / WR / Net R) | `2024` `COST_>11%` | `2026` `COST_>11%` |
|---|---|---|---|---|---|
| `RAW_ECN` | 632 / **47.9%** / +73.97R | 264 / 44.3% / +21.87R | 180 / **30.0%** / -42.42R | 156 / **28.8%** / -41.53R | 0 / — |
| `MODERATE_LIVE` | 352 / **46.3%** / +19.74R | 273 / **49.8%** / +35.67R | 452 / **38.7%** / -40.97R | 339 / **37.2%** / -43.41R | 19 / **63.2%** / +8.84R |
| `FINAGE_STRESS` | 167 / **49.7%** / +18.14R | 250 / 43.6% / -5.43R | 661 / **42.5%** / -39.01R | 404 / **38.9%** / -57.85R | 104 / **58.7%** / +30.80R |

**Shadow Warning Frequency & Performance (`C1 MODERATE_LIVE`)**

| Warning Code | n | WR% [95% CI] | Net R | Exp R | PF |
|---|---|---|---|---|---|
| `CONSUMED_LIQUIDITY` | 619 | 44.6% [40.7–48.5] | +14.52 | +0.023 | 1.04 |
| `EXCESSIVE_COST_TO_RISK` | 452 | **38.7% [34.3–43.3]** | **-40.97** | -0.091 | 0.85 |
| `CONFLICTING_HTF_STRUCTURE` | 415 | 45.3% [40.6–50.1] | +17.67 | +0.043 | 1.08 |
| `LATE_OVEREXTENDED_ENTRY` | 386 | 43.0% [38.2–48.0] | -3.15 | -0.008 | 0.99 |
| `MIDDLE_OF_RANGE_ENTRY` | 282 | 45.7% [40.0–51.6] | +13.44 | +0.048 | 1.09 |
| `UNCONFIRMED_BREAKOUT` | 152 | 39.5% [32.1–47.4] | -10.52 | -0.069 | 0.88 |
| `INSUFFICIENT_ROOM_TO_OPPOSING` | 56 | 50.0% [37.3–62.7] | +7.97 | +0.142 | 1.28 |
| `UNCLEAR_DIRECTION` | 17 | 47.1% [26.2–69.0] | +1.92 | +0.113 | 1.21 |

---

## 8. Which Locations Historically Performed Better *(Exploratory)*

Across **both** `B0` and `C1` and **all 3 cost presets**:

- **`TESTED` Key Levels:** `C1 RAW: 52.2% / +22.25R`, `MOD: 51.6% / +17.61R`, `STR: 51.6% / +13.76R` (`n=91`); `B0 MOD: 49.0% / +12.68R` (`n=96`, positive in `2024`, `2025_H1`, and `2026`). Outperformed `SWEPT_OR_RECLAIMED` by `+9.8 pp` (C1) / `+7.5 pp` (B0).
- **`NEAR_SUPPORT_<=0.45ATR`:** `C1 RAW: 46.3% / +12.82R`, `MOD: 46.3% / +8.32R`, `STR: 46.3% / +3.62R` (`n=121`); `B0 MOD: 46.7% / +10.76R` (`n=135`). Beat `NEAR_RESISTANCE_<=0.45ATR` in all 3 windows on both profiles (`+6.5 pp` C1, `+9.2 pp` B0).
- **`COST_<7%` and `COST_7-11%` (vs `COST_>11%`):** Particularly pronounced inside `2024` on `RAW_ECN` (`43.5%` / `44.4%` vs `28.8%`).

---

## 9. Which Locations Historically Produced More Losses *(Exploratory)*

- **`EXCESSIVE_COST_TO_RISK` (`> 11%`):** `-42.42R` (`RAW`), `-40.97R` (`MOD`), `-39.01R` (`STR`) on `C1`; `-42.85R` (`MOD`) on `B0`. **Important caveat:** heavily skewed toward `2024` (`339/452` trades on `MOD`) when gold traded ~$2,000–$2,700 with tighter dollar stops; in `2026`, `COST_>11%` actually won `63.2%` (`n=19`, `MOD`) and `58.7%` (`n=104`, `STR`).
- **`NEAR_RESISTANCE_<=0.45ATR`:** `-11.28R` (`C1 MOD`, `39.8%`) and `-19.66R` (`B0 MOD`, `37.5%`).
- **`HEALTHY_PULLBACK` (15M) & `UNCONFIRMED_BREAKOUT` Warning:** `HEALTHY_PULLBACK` lost `-10.97R` (`C1 MOD`, `38.3%`, `n=81`) and `-13.08R` (`B0 MOD`, `37.8%`, `n=90`), losing across all 3 cost presets (`RAW: -8.41R`, `MOD: -10.97R`, `STR: -13.65R`). `UNCONFIRMED_BREAKOUT` lost `-10.52R` (`C1 MOD`, `39.5%`, `n=152`) and `-10.68R` (`B0 MOD`, `39.5%`, `n=152`).
- **`SWEPT_OR_RECLAIMED` & `BROKEN_OR_RETESTED` Level Lifecycles:** `-12.09R` (`41.8%`) and `-8.18R` (`41.4%`) on `C1 MOD`.

---

## 10. Pre-Registered Hypotheses & Inconclusive Findings

| Hypothesis | Result | Evidence / Why Inconclusive or Rejected |
|---|---|---|
| `H1_HTF_ALIGNMENT` | **REJECTED** | `CONFLICTING` (`45.3%`, `+17.67R`) slightly outperformed `ALIGNED` (`43.4%`, `+0.86R`) on `C1 MOD`; CIs overlap completely. Mean-reversion fades naturally trigger against 1H/4H swings. |
| `H2_LOCATION_EDGE` | **REJECTED** | `EQUILIBRIUM_MIDDLE` (`45.2%`, `+9.67R`) beat `RANGE_BOUNDARY` (`42.7%`, `-5.81R`). `TREND_PULLBACK` beat `OVEREXTENDED_CHASING` by only `+2.4 pp` (< `4.0 pp` bar) and reversed in `2025_H1`. |
| `H3_SWEEP_RECLAIM` | **REJECTED** | `SWEEP_RECLAIMED` (`42.6%`) did not beat `CONSUMED_LIQUIDITY` (`44.6%`). `FAILED_BREAKOUT` (`57.9%`, `n=19`) and `NEUTRAL` rejection (`46.2%`, `n=26`) are severely underpowered (`n < 50`). |
| `H4_TARGET_SPACE` | **REJECTED** | Inverted direction: `<0.50R` (`50.0%`, `+7.97R`) and `0.50–0.99R` (`46.3%`, `+9.83R`) outperformed `>=1.50R` (`43.4%`, `+0.65R`). Likely artifact of nearest-level shadowing reclaimed triggers rather than true target walls. |
| `H5_FRESH_VS_TESTED` | **PROMISING (Exploratory)** | `TESTED` beat `FRESH` by `+7.0 pp` (`51.6%` vs `44.6%`) and `SWEPT_OR_RECLAIMED` by `+9.8 pp` (`51.6%` vs `41.8%`) on `C1 MOD`, positive across all 3 cost presets. C1 `2025_H1` dipped (`38.5%`, `n=13`), and Wilson 95% CIs still partially overlap. |
| `H6_COST_TO_RISK_CONTEXT` | **PROMISING / CONFOUNDED** | Massive pooled & within-`2024` spread (`28.8%` vs `44.4%` on `RAW_ECN`), but confounded by 2024 vs 2026 gold price regime (`2026` `COST_>11%` was profitable on `MOD`/`STR`). Filter remains **disabled**. |

Small-sample regimes (`n < 50`, strictly inconclusive): `STRONG_BULLISH_TREND` (`n=18`), `STRONG_BEARISH_TREND` (`n=12`), `DIRECTIONAL_EXPANSION` (`n=21`), `VOLATILITY_COMPRESSION` (`n=29`), `FAILED_BREAKOUT` (`n=19`), `BETWEEN_NEAR_SR` (`n=9`), `UNCLEAR_DIRECTION` (`n=17`).

---

## 11. Phase 06 vs. Phase 07 Regression Comparison

### Archive Recovery Note
After the prior container reset, `data/phase02b-candles.sqlite` was missing from disk and was re-fetched cleanly from Finage API (`939,369` canonical XAUUSD 1m bars, `0` errors, `0` truncated chunks). Comparing month-by-month counts against `data/audit/phase06-data-coverage.json`:
- **26 of 30 study months matched bar-for-bar identically.**
- **4 months had minor Finage historical backfill differences:** `2024-10` (`-101` bars), `2025-01` (`+12` bars), `2025-02` (`+700` bars), `2026-10` (`+148` bars).

### Exact Closed-Trade Parity (`MODERATE_LIVE`)

| Profile × Window | Phase 06 Baseline (n / WR / wtNetR) | Phase 07 Run (n / WR / unwtNetR) | Parity Status |
|---|---|---|---|
| `C1_SELECTIVE_LIQUIDITY 2024` | `426 / 38.0% / -47.02R` | `426 / 38.5% / -46.46R` | **EXACT count (`426 = 426`)** *(tiny delta from `-101` `2024-10` bars)* |
| `C1_SELECTIVE_LIQUIDITY 2025_H1` | `196 / 43.9% / +4.03R` | `205 / 42.0% / -4.25R` | **Explained by `+700` backfilled `2025-02` bars** |
| `C1_SELECTIVE_LIQUIDITY 2026` | `446 / 50.0% / +54.83R` | `446 / 50.2% / +65.15R` | **EXACT count (`446 = 446`)** *(unweighted vs weighted; `+148` `2026-10` bars)* |
| `V4_5_COMPOUNDER 2024` | `454 / 38.3% / -47.19R` | `455 / 38.7% / -47.27R` | `+1` trade from `-101` `2024-10` bars |
| `V4_5_COMPOUNDER 2025_H1` | `215 / 44.2% / +7.53R` | `222 / 42.3% / -2.46R` | Explained by `+700` backfilled `2025-02` bars |
| `V4_5_COMPOUNDER 2026` | `479 / 48.2% / +41.83R` | `479 / 48.4% / +50.20R` | **EXACT count (`479 = 479`)** |

Zero production trading logic files were modified; non-regression is guaranteed **by construction** because `MarketContextShadowTracker` runs strictly post-analysis on its own ring buffers with no write path back into `StrategyEngine`.

---

## 12. Test, Memory & Build Verification Results

| Check | Command / Tool | Result |
|---|---|---|
| **Phase 07 Causality Suite** | `node --import tsx --test tests/phase7-market-context.test.ts` | **`6 / 6` PASSED** (`0` fail) |
| **Full Unit Test Suite** | `npm test` | **`145 / 145` PASSED** (`15` suites, `0` fail) |
| **Heap Stabilization** | `npm run test:heap` | **`8 / 8` PASSED** (5-cycle delta `< 15 MB`) |
| **System Verification** | `npm run verify` | **`19 / 19` PASSED** (`44` files clean in Core Purity Scan incl. `src/core/market-context.ts`) |
| **Type Check / Lint** | `lint_applet` (`tsc --noEmit`) | **PASSED** (`0` errors) |
| **Production Build** | `compile_applet` (`next build`) | **PASSED** (*Build succeeded - the applet is compiled*) |

---

## 13. Evidence-Backed Recommendations for Phase 08

Do **NOT** turn Phase 07 labels into hard production entry filters yet. All 3 study windows were previously inspected, and no hypothesis cleared strict non-overlapping Wilson 95% CIs across all 3 windows on `C1`. Recommended next steps when authorized:

1. **Pre-Register Shadow Tracking Post-`2026-12-30`:** Keep `marketContext` running in shadow mode on fresh live/forward XAUUSD SCALP signals and specifically track **`TESTED` vs `FRESH` / `SWEPT_OR_RECLAIMED`**, **`NEAR_SUPPORT_<=0.45ATR` vs `NEAR_RESISTANCE_<=0.45ATR`** (split by BUY vs SELL!), **`HEALTHY_PULLBACK`**, **`UNCONFIRMED_BREAKOUT`**, and **`COST_>11%`** (normalized by gold price / ATR rather than raw dollars).
2. **Refine `availableTradingSpaceR` Target Semantics in Shadow:** `H4` inverted because `nearestSupport`/`nearestResistance` often selected the *same* reclaimed level that triggered the entry (`< 0.50R`). Exclude the entry's own trigger/magnet level when measuring *opposing* target clearance in a future shadow revision.
3. **Keep Production Defaults Frozen:** Preserve `V4_5_COMPOUNDER` and `C1_SELECTIVE_LIQUIDITY` untouched, keep `B1` hard routing off, and keep the `11%` cost filter disabled until forward post-`2026-12-30` evidence validates any rule out-of-sample.
4. **Do Not Over-Engineer Additional Indicators:** `H1`–`H3` proved that simply stacking standard HTF direction or range-boundary tags does not improve XAUUSD SCALP accuracy without separating mean-reversion (`RANGE_SWEEP_REVERSION`) from continuation (`TREND_VALUE_PULLBACK`) mechanics.
