# `V4.2_PRO_DESK` — Complete Architecture, Implementation & 2026 Causal Ablation Report

**Repository:** `finage-desk-nextjs`  
**Instrument / Mode Tested:** `XAUUSD` `SCALP` (`15m` setup -> `5m` trigger, executed on real `1m` OHLC bars)  
**Benchmark Preserved:** `V4_MULTI_PLAYBOOK_5M` (default untouched; zero drift when V4.2 overrides are unset)  
**Promotion Status:** **NOT PROMOTED** (did not clear strict `PF >= 1.75` and `Max DD <= 6.50R` gates across the full 7-month 2026 Finage sample)  
**Verification Status:** `20/20` unit tests passing, `19/19` `npm run verify` checks passing, `tsc --noEmit` clean, Next.js production build green

---

## 1. Executive Summary & Scope Guard

`V4.2_PRO_DESK` was built as a strictly opt-in layer on top of the existing pure causal engine (`src/core/`) to test **6 structural levers** derived from earlier 2026 `XAUUSD:SCALP` trade diagnostics:

1. **Top-Down `4H` Macro Tide Filter** (`src/core/htfTide.ts`)
2. **Conviction Triage + Real-World Tiered Sizing + Drawdown Brake** (`src/core/portfolio-risk.ts`, `src/core/conviction.ts`)
3. **Pay-Yourself-First Exits (`BE_PROTECT_*` and `SPLIT_*`)** (`src/core/sim-helpers.ts`, `src/core/v4-playbook-engine.ts`)
4. **3 Surgical Setup-Quality Gates** (`trendLongMaxDrPos`, `trendMinBodyRatio` with `RANGE` exempt, `blockWrongSideRangeFade`)
5. **Adaptive Burst Filter (`v42BurstMode`) + Precision Audit** (`src/core/burst-filter.ts`)
6. **Hard Intraday Safety (`ROLLOVER_FLAT` `20:30Z`, `WEEKEND_FLAT` Fri `19:30Z`) + Data-Gap Shield + Optional Max Stop %** (`src/core/sim-helpers.ts`, `src/core/engine.ts`, `src/core/v4-playbook-engine.ts`)

### Explicitly Excluded (Scope Guard Honored)
- No RSI, MACD, Stochastic, Bollinger Bands, RVOL, VWAP/TWAP telemetry additions
- No synthetic news-calendar JSON stubs or fake/demo fallback data
- No `V5` `1m` engine modifications
- No chart UI/CSS redesigns

---

## 2. Phase 0 Root-Cause Diagnostics (Before Edits)

| Issue Diagnosed | Exact File Path & Function | Root Cause |
|---|---|---|
| `burstFilterPrecisionAudit.hiddenSignals == 0` in Jan–Mar reports | `src/core/production-profiles.ts` (`PRODUCTION_PROFILES["XAUUSD:SCALP"]`) & `src/core/burst-filter.ts` (`resolveAdaptiveBurstConfig`) | Default `V4_MULTI_PLAYBOOK_5M` profile never set `burstFilterEnabled: true`; `resolveAdaptiveBurstConfig` defaults `enabled` to `false`. |
| Overnight/weekend holds (`506m–742m`) not flattened | `src/core/production-profiles.ts` & `src/core/sim-helpers.ts` (`checkForcedFlatExit`, `evaluateActiveBarPhysics`) | Default `XAUUSD:SCALP` profile omitted `dailyRolloverFlatUtcHour/Minute` and `fridayWeekendFlatUtcHour/Minute`, so `checkForcedFlatExit` returned `null`. Also, forced flat-out previously ran **after** intrabar SL/TP using `bar.close`. Fixed to run at **Step 0** using `bar.open` (after adverse open gap-through-SL check). |
| Cost-aware `netR` basis for apples-to-apples exit comparison | `src/core/indicators.ts` (`estimateRoundTripCost`) & `src/core/sim-helpers.ts` | For `XAUUSD` `FINAGE_STRESS`, `entryEmbeddedCost = $0.25/oz`, `remainingExitCost = $0.32/oz` (total `$0.57/oz`). `plannedRisk = (LONG ? fillPrice - SL : SL - fillPrice) + remainingExitCost`. Every exit price resolves to `calcNetR(px) = ((LONG ? px - fillPrice : fillPrice - px) - remainingExitCost) / plannedRisk`. |
| Local SQLite cache & retention cap | `src/db/store.ts:125` (`upsertCandles`) | `data/finage-desk.sqlite` was empty on container start and enforces a **105-day rolling retention cutoff** (`DELETE FROM candles_cache WHERE time < maxTime - 105d`). Adding `2026-11..12` evicted `2025-12..2026-03` and `2026-08`. Solved in `src/cli/ablate-v42.ts` via a dedicated non-evicting cache (`data/v42-2026-cache.sqlite`) without altering the live app's storage cap. |
| Fill-time `minNetRR` mismatch on `V4_2_PRO_DESK` | `src/core/scalp-v2.ts:65` (`resolveEffectiveMinNetRR`) | When `scalpModel` switched from `V4_MULTI_PLAYBOOK_5M` to `V4_2_PRO_DESK`, `resolveEffectiveMinNetRR` did not match it and fell back to the stricter legacy floor, filtering out `1.25R–1.35R` exits while allowing `2.00R–2.25R` split exits. Fixed by adding `overrides?.scalpModel === "V4_2_PRO_DESK"` to the `0.95` branch. |

---

## 3. File-by-File Inventory of Everything Built & Modified

### New Files Created
| File | Purpose |
|---|---|
| `src/core/htfTide.ts` | Pure causal `4H` Macro Tide aggregator, completeness filter, Wilder `EMA(20/50)` + `ATR(14)` + `ADX(14)` classifier, deterministic `< 55`-bar fallback, and `15m` reclaim exception evaluator. |
| `src/core/portfolio-risk.ts` | Pure causal risk-tier classifier (`A_PLUS`, `HIGH_VOL_A_PLUS`, `GRADE_A`, `OTHER`), policy admission gate, tiered sizing lookup, and `CausalPortfolioRiskManager` with hysteresis Drawdown Brake. |
| `src/cli/ablate-v42.ts` | Full 8-cluster multi-month real Finage ablation CLI (`npm run ablate:v42`), with non-evicting `data/v42-2026-cache.sqlite` caching, `--skip-fetch`, and `--from-c5` modes. |
| `tests/v42-pro-desk.test.ts` | 7 unit tests covering zero lookahead, exits/SL-first/BE classification, forced flat-out & data-gap shield, quality gates/conviction rescue, tiered sizing + DD brake hysteresis, `v42BurstMode`, and `V4` parity. |
| `docs/V4_2_ABLATION_REPORT.md` | Exact observed 7-month 2026 ablation matrix, Burst Filter Precision Audit, and gate verdict. |
| `docs/V4_2_SYSTEM_AND_IMPLEMENTATION_DETAILS.md` | This comprehensive architecture & implementation specification. |

### Existing Files Modified
| File | Exact Changes |
|---|---|
| `src/core/types.ts` | Added `HtfTideMode`, `HtfTideDirection`, `HtfTideSource`, `V4ExitModel`, `PortfolioRiskSizingMode`, `RiskTier`. Extended `AutoApprovePolicy` (`"AUTO_A_PLUS_PLUS_HIGH_ATR"`), `ScalpModel` (`"V4_2_PRO_DESK"`), `CandidateTerminalStatus` (`"BLOCKED_BY_HTF_TIDE" \| "BLOCKED_DATA_GAP" \| "REJECTED_SETUP_QUALITY_GATE"`), `TradeDossier` (`htfTide*`, `riskTier`, `exitModel`), `SimulatedTrade` (`riskTier`, `effectiveRiskPct`, `drawdownBrakeActive`), and `StrategyExperimentConfig` (all opt-in V4.2 fields). |
| `src/core/scalp-v2.ts` | Added `V4_2_PRO_DESK` alongside `V4_MULTI_PLAYBOOK_5M` and `V4_1_MULTI_PLAYBOOK_5M` in `resolveEffectiveMinNetRR` (`0.95` floor). |
| `src/core/conviction.ts` | Added `AUTO_A_PLUS_PLUS_HIGH_ATR` rescue for high-ATR (`> 1.65x`) setups when `rawScore >= 80`, not counter-HTF (unless range reversion), `netRR <= maxSafetyNetRR` (`2.55R` for 5m/15m, `3.25R` for 1m), and `mentalState === "CALM"`. Legacy policies unchanged. |
| `src/core/sim-helpers.ts` | Added `resolveV4ExitConfig` (`BE_PROTECT_0_95R`, `BE_PROTECT_0_90R` -> `beProtectStopOffsetR: 0.05`), added `beProtectStopOffsetR` to `MutableActivePosState`, moved `ROLLOVER_FLAT`/`WEEKEND_FLAT` to **Step 0** at `bar.open` (after adverse open gap-through-SL check), fixed `BREAKEVEN_STOP` outcome classification (`-0.05 <= netR <= 0.15` -> `"BREAKEVEN"`), updated Step 6 end-of-bar BE ratchet to apply `activeBeOffsetR`. |
| `src/core/v4-playbook-engine.ts` | Added `V4_2_PRO_DESK` to `isV4MultiPlaybookModel`; passed cooldown overrides to `getV4PsychologyConfig`; accepted `contextCandles`, `h4Candles`, `missing1mLast60m`; wired opt-in Data-Gap Shield (`BLOCKED_DATA_GAP`), `maxStopPctOfPrice`, `trendMinBodyRatio` (`TREND_VALUE_PULLBACK` only, `RANGE` exempt), `trendLongMaxDrPos`, `blockWrongSideRangeFade`, `exitModel` (`SPLIT_50_1_0R_2_25R`, `SPLIT_60_0_90R_2_0R`, `BE_PROTECT_0_95R`, `BE_PROTECT_0_90R`), decoupled Pillar 5 conviction `netRR` (`convictionNetRR = splitTp1R !== undefined ? baseTargetR : netRR`), 4H Macro Tide filter (`BLOCKED_BY_HTF_TIDE`), and strict `riskTier` assignment (`isHighAtrAPlus` requires `setupGrade === "A+"`). |
| `src/core/engine.ts` | Imported `isXauMarketClosedUtc` from `./regime-gate`; passed `strategyOverrides` into `getV4PsychologyConfig`; computed trailing 60m missing eligible `1m` minutes (excluding XAU closed market hours) when `maxMissing1mInLast60m` is defined; forwarded `contextCandles`, `h4Candles`, and `missing1mLast60m` to `evaluateV4MultiPlaybookSetup`. |
| `src/core/burst-filter.ts` | Added opt-in `v42BurstMode` (entry proximity, strict upgrade exception, mid-range fade suppression during active clusters, Grade A soft-wall `< 0.30R` check, `postWinCooldownMinOverride`). Legacy mode untouched when `v42BurstMode` is false/unset. |
| `src/core/validation-splits.ts` | Increased `WARMUP_DAYS_BY_MODE.SCALP` from prior default to **`24` calendar days**; added the 3 new terminal statuses to `FUNNEL_STATUS_ORDER`; wired `resolveV4ExitConfig`, `CausalPortfolioRiskManager`, and `magnetKind`/`entryPrice` in `burstFilter.recordClosedOutcome`. |
| `src/core/range-analyzer.ts` | Wired `resolveV4ExitConfig`, `beProtectStopOffsetR`, and `magnetKind`/`entryPrice` to `burstFilter.recordClosedOutcome`. |
| `src/core/backtest-runner.ts` | Wired `resolveV4ExitConfig`, `beProtectStopOffsetR`, and `CausalPortfolioRiskManager` (`riskTier`, `effectiveRiskPct`, `drawdownBrakeActive`). |
| `src/core/report-builder.ts` | Added `BLOCKED_BY_HTF_TIDE`, `BLOCKED_DATA_GAP`, and `REJECTED_SETUP_QUALITY_GATE` to `ALL_STATUSES`. |
| `src/data/pilot-loader.ts` | Set `PILOT_WARMUP_DAYS = 24`. |
| `src/server/runtime.ts` | Set `warmupDays = mode === "SCALP" ? 24 : 10` and added `"AUTO_A_PLUS_PLUS_HIGH_ATR"` handling in auto-triage checks. |
| `src/db/store.ts` | Added `"AUTO_A_PLUS_PLUS_HIGH_ATR"` handling in `applyAutoTriage`. |
| `src/app/api/analyze/route.ts` | Allowed `scalpVariant: "V4_2_PRO_DESK"` and `autoApprovePolicy: "AUTO_A_PLUS_PLUS_HIGH_ATR"`. |
| `src/app/api/desk-scan/route.ts` | Allowed `autoApprovePolicy: "AUTO_A_PLUS_PLUS_HIGH_ATR"`. |
| `src/app/api/dossiers/auto-triage/route.ts` | Allowed `policy: "AUTO_A_PLUS_PLUS_HIGH_ATR"`. |
| `package.json` | Added `"ablate:v42": "tsx src/cli/ablate-v42.ts"`. |

---

## 4. Deep Technical Specification of the 6 Structural Levers

### Lever 1: Top-Down `4H` Macro Tide Filter (`src/core/htfTide.ts`)
- **Warmup Window:** `SCALP` warmup increased to **`24` calendar days** (`~95` closed `4H` bars) so `4H EMA(50)` stabilizes across every evaluation window.
- **Strictly Closed Bar Aggregation (`buildClosedH4BarsFrom1m` & `filterCompleteH4Bars`):**
  - Only includes `4H` UTC buckets where `bucketStart + 4h <= endCloseMs` (strictly causal).
  - Computes `completeness = count / 240`.
  - Excludes any bar with `completeness < 0.80` cleanly rather than fabricating or forward-filling missing minutes.
  - When consuming bars from `MtfRingAggregator`, reads `bar.completeness` directly so valid `239/240` weekday bars are not erroneously dropped solely due to `missingFinalMinute`.
- **Indicator Stack (`computeHtfTideState`):**
  - Reuses existing `computeEmaSeries`, `computeWilderAtrSeries` (`./indicators`), and `computeAdxSeries` (`./regime`).
  - Normalized slope: `ema20SlopeNorm = (ema20[i] - ema20[i - 3]) / atr14[i]`.
  - **Primary Mode (`>= 55` complete closed `4H` bars, `PRIMARY_4H_EMA50_ADX`):**
    - `BEAR_TIDE`: `close < ema50 && ema20 < ema50 && ema20SlopeNorm < -0.05 && minusDi > plusDi && adx >= 18`
    - `BULL_TIDE`: `close > ema50 && ema20 > ema50 && ema20SlopeNorm > +0.05 && plusDi > minusDi && adx >= 18`
    - Otherwise: `NEUTRAL_TIDE`.
  - **Fallback Mode (`< 55` complete closed `4H` bars, `FALLBACK_EMA20_24H`):**
    - `< 23` bars: `NEUTRAL_TIDE` (`H4_FALLBACK_WARMUP`).
    - `23..54` bars: `BULL_TIDE` if `close > ema20 && ema20SlopeNorm > +0.08`; `BEAR_TIDE` if `close < ema20 && ema20SlopeNorm < -0.08`; else `NEUTRAL_TIDE`.
- **Gating Policy (`evaluateHtfTideFilter`):**
  - Modes: `"OFF"` (default), `"ASYMMETRIC_BEAR_ONLY"`, `"SYMMETRIC"`.
  - Blocks counter-tide `RANGE_SWEEP_REVERSION` entries (LONG against `BEAR_TIDE`; in `SYMMETRIC`, also SHORT against `BULL_TIDE`), **unless** the `A+` `15m` reclaim exception triggers:
    - `setupGrade === "A+"`
    - Major boundary sweep: `PDL` / `LONDON_LOW` for LONG, `PDH` / `LONDON_HIGH` for SHORT
    - Latest closed `15m` candle has `bodyRatio >= 0.45`, matching direction, and closes beyond prior `15m` extreme (`high`/`low`) or `magnetPrice`.
  - Optional `blockTrendAgainst4HTide: true` extends the block to `TREND_VALUE_PULLBACK` and `SESSION_BOS_CONTINUATION`.

### Lever 2: Conviction Triage, Tiered Sizing & Drawdown Brake (`src/core/portfolio-risk.ts`, `src/core/conviction.ts`)
- **High-ATR Rescue Policy (`AUTO_A_PLUS_PLUS_HIGH_ATR`):**
  - In legacy policies (`AUTO_A_PLUS_A`, `AUTO_A_PLUS_ONLY`), `atrRatio > 1.65` caps setups to Grade `B` (`HUMAN_REVIEW`).
  - Under `AUTO_A_PLUS_PLUS_HIGH_ATR`, if `atrRatio > 1.65` is the **only** safety cap triggered (`!counterHtf` for non-range playbooks, `netRR <= maxSafetyNetRR`, `mentalState === "CALM"`) AND `finalScore >= 80`, conviction promotes it to `setupGrade: "A+"`, `deskRecommendation: "AUTO_APPROVE"`.
  - In `v4-playbook-engine.ts`, `riskTier` assigns `"HIGH_VOL_A_PLUS"` only when `setupGrade === "A+" && atrVal > 1.65 && convictionScore >= 80 && !isP1Wick && mentalState === "CALM" && convictionNetRR <= 2.55`.
- **Tiered Base Risk Table (`getBaseRiskPctForTier`):**

| Risk Tier | `FLAT_0_25` | `TIERED_0_50` | `TIERED_0_75` | `TIERED_1_00` |
|---|---:|---:|---:|---:|
| `A_PLUS` (ATR `<= 1.65x`) | `0.25%` | `0.50%` | `0.75%` | `1.00%` |
| `HIGH_VOL_A_PLUS` (ATR `> 1.65x`, rescued) | `0.25%` | `0.25%` | `0.375%` | `0.50%` |
| `GRADE_A` | `0.25%` | `0.25%` | `0.375%` | `0.50%` |
| `OTHER` | `0.25%` | `0.25%` | `0.375%` | `0.50%` |

- **Causal Drawdown Brake (`CausalPortfolioRiskManager`):**
  - Tracks realized `equityUsd`, `peakEquityUsd`, `drawdownPct`, `cumR`, `peakR`, `drawdownR` strictly on **closed** trades.
  - **Activation:** `ddPct <= -6.0%` **OR** `ddR <= -8.0R` -> halves effective risk (`0.5x`) and increments `brakeActivations`.
  - **Recovery Hysteresis:** Clears brake **only when both** `ddPct > -3.0%` **AND** `ddR > -4.0R`.

### Lever 3: Pay-Yourself-First Exits (`src/core/sim-helpers.ts`, `src/core/v4-playbook-engine.ts`)
All exit models share identical cost-aware `netR` math and conservative **SL-first** same-bar resolution:

| `exitModel` | Target / TP1 / TP2 | BE Trigger & Stop Offset | Outcome Classification Note |
|---|---|---|---|
| `FIXED_1_25` | Single target (`1.25R` range / `1.35R` trend) | Disabled | `TP` -> `"WIN"`, `SL` -> `"LOSS"` |
| `BE_PROTECT_0_95R` | Single target | At `+0.95R` end-of-bar MFE -> next-bar SL moved to `cost + 0.05R` | `BREAKEVEN_STOP` with `-0.05 <= netR <= 0.15` -> `"BREAKEVEN"` (not `"WIN"`) |
| `BE_PROTECT_0_90R` | Single target | At `+0.90R` end-of-bar MFE -> next-bar SL moved to `cost + 0.05R` | Same as above |
| `SPLIT_50_1_0R_2_25R` | `50%` @ `1.00R`, `50%` runner @ `2.25R` | After TP1 hit -> runner SL moved to `cost + 0.05R` next bar | `TP1_BE` -> blended `netR` (`WIN` if `>= 0.05R`); `TP1_TP2` -> full win |
| `SPLIT_60_0_90R_2_0R` | `60%` @ `0.90R`, `40%` runner @ `2.00R` | After TP1 hit -> runner SL moved to `cost + 0.05R` next bar | Same as above |

- **Conviction Decoupling:** For `SPLIT_*` models, Pillar 5 Target Realism scores `convictionNetRR = baseTargetR` (not the `2.00R/2.25R` runner) so changing `exitModel` never silently flips conviction grades.

### Lever 4: 3 Surgical Setup-Quality Gates (`src/core/v4-playbook-engine.ts`)
All rejections record terminal status `"REJECTED_SETUP_QUALITY_GATE"`:
1. **`trendLongMaxDrPos`** (tested `0.85` and `0.88`): Blocks `TREND_VALUE_PULLBACK` `LONG` when `dealingRangePos > threshold`.
2. **`trendMinBodyRatio`** (tested `0.35`): Blocks `TREND_VALUE_PULLBACK` when trigger candle `bodyRatio < threshold` (`RANGE_SWEEP_REVERSION` is explicitly **exempt**).
3. **`blockWrongSideRangeFade`**: Blocks `RANGE_SWEEP_REVERSION` `SHORT` when `drPos < 0.35` and `LONG` when `drPos > 0.65`.

### Lever 5: Adaptive Burst Filter (`v42BurstMode` in `src/core/burst-filter.ts`)
Active only when `burstFilterEnabled: true` (precision audit compares hidden signals against standalone causal counterfactuals via `simulateSingleSignalOutcome`):
- **Entry Proximity (`v42BurstMode`):** Suppresses same-direction repeat when `|intendedEntry - prev.entryPrice| <= 0.6 * refAtr` (and `< 1.0 * refAtr` for active unclosed signals), or same-magnet zone.
- **Strict Upgrade Exception (`v42BurstMode`):** Instead of allowing *any* `A+`, requires `isStrongAPlus` (`A+`, score `>= 80`) **AND** either:
  - `score >= prev.convictionScore + 8`, **OR**
  - `P1_SWEEP` upgrading over an earlier `FVG` or `WICK` signal.
- **Cluster-Only Low-Quality Suppression:** Inside an active non-winning rolling 60m cluster, hides weak Grade `B` (`< 68`, non-`P1_SWEEP`, non-extreme range), penalized Grade `A` (including `softMagnetWallR < 0.30` in `v42BurstMode`), and mid-range fades (`0.35 <= drPos <= 0.65` in `v42BurstMode`).
- **Rolling Cap:** `maxVisiblePerHour` (default `2` per `60m` window).
- **Cooldown Separation:** Uses `postWinCooldownMinOverride` (`15m`) vs `sameZonePostLossCooldownMinutes` (`60m`).

### Lever 6: Hard Intraday Safety & Data-Gap Shield (`src/core/sim-helpers.ts`, `src/core/engine.ts`, `src/core/v4-playbook-engine.ts`)
- **`ROLLOVER_FLAT` (`20:30Z`) & `WEEKEND_FLAT` (Fri `19:30Z`):**
  - Evaluated at **Step 0** of `evaluateActiveBarPhysics` before intrabar SL/TP.
  - Checks adverse open gap-through-SL first (if gapped past stop at open, `SL`/`BREAKEVEN_STOP`/`TP1_BE` wins with `gappedThroughStop: true`).
  - Otherwise closes immediately at **`bar.open`** (never `bar.close`).
  - Pending unfilled orders are canceled when `checkForcedFlatExit !== null`.
- **Data-Gap Shield (`maxMissing1mInLast60m: 10`):**
  - `src/core/engine.ts` counts missing eligible `1m` minutes over `[bar.time - 59m, bar.time]`, skipping closed XAU market hours via `isXauMarketClosedUtc`.
  - Rejects candidate with `"BLOCKED_DATA_GAP"` if `missing1mLast60m > maxMissing1mInLast60m`.
- **Optional Max Stop % Gate (`maxStopPctOfPrice: 0.007`):**
  - Rejects candidate with `"REJECTED_STOP_TOO_WIDE"` when `grossRisk / entry > 0.007` (`0.70%`).

---

## 5. Complete `StrategyExperimentConfig` V4.2 Keys

```ts
{
  scalpModel?: "V4_2_PRO_DESK" | "V4_MULTI_PLAYBOOK_5M" | ...;
  htfTideMode?: "OFF" | "ASYMMETRIC_BEAR_ONLY" | "SYMMETRIC";
  blockTrendAgainst4HTide?: boolean;
  exitModel?: "FIXED_1_25" | "BE_PROTECT_0_95R" | "BE_PROTECT_0_90R" | "SPLIT_50_1_0R_2_25R" | "SPLIT_60_0_90R_2_0R";
  beProtectStopOffsetR?: number;
  autoApprovePolicy?: "AUTO_A_PLUS_A" | "AUTO_A_PLUS_ONLY" | "AUTO_A_PLUS_PLUS_HIGH_ATR" | "MANUAL_ONLY";
  portfolioRiskSizingMode?: "FLAT_0_25" | "TIERED_0_50" | "TIERED_0_75" | "TIERED_1_00";
  enableDrawdownBrake?: boolean;
  maxMissing1mInLast60m?: number;
  maxStopPctOfPrice?: number | null;
  trendLongMaxDrPos?: number | null;
  trendMinBodyRatio?: number;
  blockWrongSideRangeFade?: boolean;
  burstFilterEnabled?: boolean;
  v42BurstMode?: boolean;
  postWinCooldownMinOverride?: number;
  postLossCooldownMinOverride?: number;
  dailyRolloverFlatUtcHour?: number;
  dailyRolloverFlatUtcMinute?: number;
  fridayWeekendFlatUtcHour?: number;
  fridayWeekendFlatUtcMinute?: number;
  disableRangeBodyGate?: boolean;
}
```

---

## 6. Real 2026 Finage Dataset Coverage

Cached cleanly in `data/v42-2026-cache.sqlite` (`0` failed API chunks, `<= 5`-day paced REST fetches):
- **Block A (`2025-12-08..2026-03-31`):** `112,558` bars (`23` API chunks, `30.5s`)
- **Block B (`2026-08-08..2026-12-26`):** `138,366` bars (`29` total chunks, `0` failed)
- **Total Canonical `1m` Bars:** `250,924`

| Month | In-Month `1m` Bars | Preceding `24d` Warmup Bars |
|---|---:|---:|
| `2026-01` | `30,789` | `24,121` |
| `2026-02` | `28,262` | `23,757` |
| `2026-03` | `29,386` | `23,890` |
| `2026-09` | `29,256` | `22,596` |
| `2026-10` | `30,967` | `23,637` |
| `2026-11` | `29,282` | `23,885` |
| `2026-12` (through Dec 26) | `26,265` | `22,090` |

---

## 7. Complete 8-Cluster Causal Ablation Results

### Clusters 1–6 (Sequential `FINAGE_STRESS`, Deduplicated Combined Totals)

| Config | Jan | Feb | Mar | Sep | Oct | Nov | Dec | Trades (W/L/BE) | FullW% / Pos% | Net R | PF | MaxDD R / % | Ret% | Ovrnt |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `C1_BASE_V4` | +11.70R | -3.83R | +4.38R | +8.61R | -4.79R | +10.79R | +24.00R | 313 (158/155/0) | 50.5% / 50.5% | **+50.86R** | 1.33 | 12.17R / 3.02% | +13.4% | 6 |
| `C2a_SAFETY` | +10.94R | -4.00R | +4.38R | +14.33R | -6.62R | +10.79R | +24.00R | 313 (158/154/1) | 48.9% / 50.8% | **+53.82R** | 1.35 | 14.00R / 3.47% | +14.2% | 1* |
| `C2b_SAFETY_MAXSTOP_0.7%` | +10.94R | -2.02R | +4.35R | +14.33R | -6.62R | +10.79R | +24.00R | 310 (158/152/0) | 49.4% / 51.0% | **+55.77R** | 1.37 | 14.00R / 3.47% | +14.8% | 1* |
| `C3a_GATES_DR85` | +11.85R | +1.38R | +3.81R | +4.72R | -3.08R | +10.44R | +29.24R | 300 (155/145/0) | 50.0% / 51.7% | **+58.36R** | 1.40 | 13.07R / 3.24% | +15.6% | 1* |
| **`C3b_GATES_DR88`** | +9.63R | +1.38R | +5.35R | +7.34R | -3.08R | +10.44R | +29.24R | 303 (157/146/0) | 50.2% / 51.8% | **+60.30R** | **1.41** | 11.70R / 2.89% | +16.1% | 1* |
| `C4b_TIDE_ASYM_BEAR` (32 blk) | +9.63R | +1.38R | +4.20R | +6.64R | -4.27R | +8.88R | +29.24R | 292 (150/142/0) | 49.7% / 51.4% | **+55.69R** | 1.39 | 11.70R / 2.89% | +14.8% | 1* |
| `C4c_TIDE_SYMMETRIC` (48 blk) | +3.02R | +1.38R | +2.96R | +6.64R | -4.27R | +7.67R | +28.09R | 285 (142/143/0) | 48.4% / 49.8% | **+45.48R** | 1.32 | 11.77R / 2.91% | +11.9% | 1* |
| `C4d_TIDE_ASYM+TREND` (87 blk) | +9.63R | +1.02R | +4.81R | +3.76R | -0.14R | +8.55R | +25.44R | 275 (142/133/0) | 49.5% / 51.6% | **+53.06R** | 1.40 | 12.06R / 2.98% | +14.0% | 1* |
| `C4e_TIDE_SYM+TREND` (118 blk) | +2.67R | -0.32R | +3.57R | +3.76R | -0.14R | +8.05R | +22.46R | 259 (129/130/0) | 47.9% / 49.8% | **+40.04R** | 1.31 | 13.40R / 3.30% | +10.4% | 1* |
| `C5_FIXED_1_25` | +9.63R | +1.38R | +5.35R | +4.46R | -3.08R | +10.44R | +29.24R | 301 (155/146/0) | 49.8% / 51.5% | **+57.42R** | 1.39 | 11.70R / 2.89% | +15.3% | 1* |
| `C5_BE_PROTECT_0_95R` | +6.94R | -2.22R | +8.50R | +8.98R | +0.92R | +4.30R | +25.33R | 323 (142/138/43) | 43.3% / 57.3% | **+52.76R** | 1.38 | 10.74R / 2.66% | +13.9% | 1* |
| `C5_BE_PROTECT_0_90R` | +5.72R | -2.17R | +8.50R | +7.53R | -2.51R | +4.30R | +25.18R | 324 (137/138/49) | 41.7% / 57.4% | **+46.56R** | 1.34 | 14.17R / 3.49% | +12.2% | 1* |
| `C5_SPLIT_50_1_0R_2_25R` | +7.47R | +3.67R | +3.71R | +3.24R | -6.04R | +5.92R | +24.67R | 310 (169/141/0) | 27.7% / 54.5% | **+42.64R** | 1.30 | 16.43R / 4.05% | +11.1% | 1* |
| **`C5_SPLIT_60_0_90R_2_0R`** | +6.55R | +2.05R | +6.00R | +11.55R | -2.19R | +3.94R | +20.65R | 321 (186/135/0) | 30.2% / **57.9%** | **+48.56R** | 1.36 | **9.61R** / 2.38% | +12.8% | 1* |
| `C6b_BURST_V42_ON` | +6.56R | -1.57R | +5.02R | +10.69R | -2.59R | +3.39R | +18.32R | 312 (176/136/0) | 30.1% / 56.4% | **+39.82R** | 1.29 | 10.47R / 2.59% | +10.3% | 1* |

*\*Single flagged hold = real Finage feed outage `2026-09-10T11:15:00Z -> 2026-09-11T20:01:00Z` (`1966m`), immediately flattened at `bar.open` by `WEEKEND_FLAT` (`+6.73R`). Zero normal-hours overnight/weekend holds occurred.*

### Burst Filter Precision Audit (`C6b_BURST_V42_ON`)
- Total signals evaluated: `352` (`346` visible, `6` hidden)
- Hidden breakdown: `HIDDEN_SAME_ZONE_REPEAT: 4`, `HIDDEN_LOW_QUALITY_BURST: 2`
- Hidden outcomes: `6` closed (`4` Wins / Missed Winners, `2` Losses / Avoided Losers, `0` BE)
- Hidden Net R: **`+0.91R`** | Hidden Expectancy R: **`+0.15R`**
- Impact vs `C6a_BURST_OFF`: `-8.74R`, PF `1.36 -> 1.29`, Max DD `9.61R -> 10.47R`

### Clusters 7 & 8: Conviction Triage, Tiered Sizing (+ DD Brake) & Cost Sensitivity

| Policy / Exit / Cost | Months (`01\|02\|03\|09\|10\|11\|12`) | Trades (W/L/BE) | Net R | PF | MaxDD R | PosM | `FLAT_0_25` Ret/DD | `TIERED_0_50` Ret/DD | `TIERED_0_75` Ret/DD | `TIERED_1_00` Ret/DD | Tier Attribution |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `SPLIT60_A+A` (`FINAGE_STRESS`) | `+2.87\|+1.13\|+4.20\|+7.57\|-3.09\|+2.61\|+18.58` | 305 (170/135/0) | +33.87R | 1.25 | 10.66R | 6/7 | +6.7% / 2.42% | +15.1% / 4.42% | **+18.9% / 6.57%** | +25.0% / 8.23% | `A+`: 257 (+37.55R), `A`: 48 (-3.67R) |
| `SPLIT60_A+_ONLY` (`FINAGE_STRESS`) | `+0.40\|-3.89\|+2.78\|+10.58\|-3.29\|+1.42\|+18.84` | 280 (155/125/0) | +26.84R | 1.21 | 11.60R | 5/7 | +4.8% / 3.04% | +6.2% / 6.42% | +13.3% / 7.44% | +19.7% / 8.61% | `A+`: 280 (+26.84R) |
| `SPLIT60_A++HIATR` (`FINAGE_STRESS`) | `+0.96\|-3.89\|+2.78\|+12.21\|-3.29\|+1.42\|+20.30` | 284 (159/125/0) | +30.49R | 1.24 | 11.60R | 5/7 | +6.0% / 3.04% | +8.0% / 6.42% | +14.4% / 7.44% | +21.7% / 8.61% | `A+`: 280 (+26.84R), `HI_ATR`: 4 (+3.65R) |
| `FIXED125_A++HIATR` (`FINAGE_STRESS`) | `+3.70\|-0.07\|+2.41\|+10.40\|-1.76\|+6.28\|+29.94` | 265 (136/129/0) | +50.91R | 1.39 | 12.23R | 5/7 | +12.0% / 2.62% | +22.3% / 5.19% | +31.6% / 7.70% | +42.7% / 9.09% | `A+`: 261 (+45.43R), `HI_ATR`: 4 (+5.48R) |
| `SPLIT60_A++HIATR` (`MODERATE_LIVE`) | `+1.89\|-3.27\|+4.35\|+13.14\|+0.76\|+1.30\|+23.55` | 288 (166/122/0) | +41.72R | 1.34 | 11.03R | 6/7 | +9.6% / 2.42% | +18.5% / 4.80% | +24.8% / 7.12% | +34.7% / 8.49% | `A+`: 284 (+38.06R), `HI_ATR`: 4 (+3.67R) |
| `SPLIT60_A++HIATR` (`RAW_ECN`) | `+2.75\|-2.46\|+4.40\|+16.29\|+1.72\|+0.59\|+25.02` | 290 (170/120/0) | +48.32R | 1.40 | 11.02R | 6/7 | +11.5% / 2.42% | +22.4% / 4.79% | +30.6% / 7.12% | +40.0% / 8.79% | `A+`: 286 (+44.64R), `HI_ATR`: 4 (+3.68R) |

---

## 8. Acceptance Gate Scorecard & Decision

| Gate | Target | Best Observed | Status |
|---|---|---|---|
| Positive months | `>= 85%` (`6/7`) | `6/7` (`85.7%`) on `C3b`, `C5_SPLIT_60`, `SPLIT60_A+A`; `5/7` on `A+_ONLY` / `A++HIATR` | PARTIAL |
| Feb Net R | `>= -1.50R` | `+1.38R` (`C3b`), `+2.05R` (`C5_SPLIT_60`), `+1.13R` (`SPLIT60_A+A`), `-0.07R` (`FIXED125_A++HIATR`), `-3.89R` (`SPLIT60_A++HIATR`) | PARTIAL |
| Mar Net R | `>= -1.50R` | `+2.41R` to `+6.00R` | **PASS** |
| Profit Factor | `>= 1.75` | `1.41` (`FINAGE_STRESS`), `1.40` (`RAW_ECN`) | **FAIL** |
| Max DD (R) | `<= 6.50R` | `9.61R` (`C5_SPLIT_60`), `10.66R` (`SPLIT60_A+A`) | **FAIL** |
| Max DD (%) @ `TIERED_0_75` | `<= 7.0%` | `6.57%` (`SPLIT60_A+A`), `7.44%` (`SPLIT60_A++HIATR`), `7.70%` (`FIXED125_A++HIATR`) | PARTIAL |
| Overnight/weekend holds | `0` | `0` normal-hours; `1` real Finage outage (`2026-09-10 -> 2026-09-11`) flattened immediately by `WEEKEND_FLAT` | NOTE |
| Burst Filter Hidden Exp R | `<= +0.15R` | `+0.15R` (though `BURST_OFF` outperformed `BURST_V42_ON` by `+8.74R`) | BORDERLINE |

**Decision:** **`V4_2_PRO_DESK` is NOT promoted.** `V4_MULTI_PLAYBOOK_5M` stays untouched in `src/core/production-profiles.ts`. Every V4.2 lever remains cleanly available behind opt-in `StrategyExperimentConfig` flags.

---

## 9. Unit Tests & Verification Results

- **`tests/v42-pro-desk.test.ts` (7 new tests, all passing):**
  1. `4H` Macro Tide truncation invariance (zero lookahead), `< 55`-bar `FALLBACK_EMA20_24H`, `completeness < 0.80` exclusion, `buildClosedH4BarsFrom1m`, and `A+` `PDL` `15m` reclaim exception.
  2. `BE_PROTECT_0_95R` / `SPLIT_50_1_0R_2_25R` next-bar activation, conservative SL-first resolution, and `BREAKEVEN_STOP` classified as `"BREAKEVEN"`.
  3. `ROLLOVER_FLAT` (`20:30Z`) & `WEEKEND_FLAT` (Fri `19:30Z`) at `bar.open`, adverse gap-through-SL precedence, and `BLOCKED_DATA_GAP`.
  4. `AUTO_A_PLUS_PLUS_HIGH_ATR` rescue vs legacy Grade `B` cap & `HIGH_VOL_A_PLUS` risk-tier admission.
  5. `TIERED_0_50 / 0_75 / 1_00` sizing + `CausalPortfolioRiskManager` Drawdown Brake activation (`<= -6%` or `<= -8R`) and hysteresis recovery (`> -3%` AND `> -4R`).
  6. `BurstVisibilityFilter` `v42BurstMode` (entry proximity, strict upgrade exception, mid-range fade suppression, isolated `15m` post-win vs `60m` post-loss cooldowns).
  7. `V4_MULTI_PLAYBOOK_5M` exact parity when V4.2 overrides are unset.
- **Full Suite:** `npx tsx --test tests/*.test.ts` -> **`20/20` passed** (`0` failed).
- **System Verification:** `npm run verify` -> **`19/19` checks passed** (including Core Purity Scan across 29 files in `src/core/`).
- **Build & Typecheck:** `compile_applet`, `lint_applet`, and `npx tsc --noEmit` -> **all green**.

---

## 10. How to Reproduce

```bash
# Run unit tests (20/20)
npx tsx --test tests/*.test.ts

# Run system verification (19/19)
npm run verify

# Run full ablation using the cached 250,924 real Finage 1m bars
npm run ablate:v42 -- --skip-fetch

# Fast re-run starting from Cluster 5 (after Cluster 4 winner)
npm run ablate:v42 -- --skip-fetch --from-c5
```
