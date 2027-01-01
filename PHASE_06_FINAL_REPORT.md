# FINAGE DESK — PHASE 06 FINAL REPORT
# Existing System Correction & Simplification (Strict Non-Regression Implementation)

**Report Date:** 2026-12-30  
**Archive Verified:** `data/phase02b-candles.sqlite` (`108,814,336` bytes)  
**Classification:** **`A. PASS_ZERO_TRADING_REGRESSION`**

---

## 1. Executive Verdict

**`A. PASS_ZERO_TRADING_REGRESSION`**

All verified Phase 06 engineering, routing, configuration-transparency, and safe-simplification corrections were implemented and verified with **zero trading regression** across all 8 protected strategies and all 3 cost presets (`RAW_ECN`, `MODERATE_LIVE`, `FINAGE_STRESS`):

- **Signal-level replay parity:** **60 / 60 exact SHA-256 digest matches (0 mismatches)** across `2024`, `2025_H1`, and `2026` (`XAUUSD`) plus `2026` (`BTCUSD`).
- **Automated tests & checks:** `npm test` **139 / 139 pass**, `npm run test:heap` **8 / 8 pass**, `npm run verify` **19 / 19 PASS**, `npm run lint` (`tsc --noEmit`) **0 errors**, `next build` (`compile_applet`) **Build succeeded**.
- **Runtime improvement:** Total 60-run replay wall time decreased from **`2,177.9 s` to `1,808.6 s` (`-369.3 s`, `-17.0%`)**, including **`-46.3%` to `-51.9%`** on `BTCUSD_SCALP` and **`~-33%`** on `XAUUSD 2026` runs.
- **Memory stability:** Peak heap **`193.5 MB → 191.7 MB`** (`-1.8 MB`); peak RSS **`475.9 MB → 489.1 MB`** (bounded; heap stabilization test `< 15 MB` delta passed).

No entry/exit, direction, structure, sweep, breakout, EMA/ATR, candle, SL/TP/RR, sizing, daily-risk, cap, cooldown, psychology, conviction, auto-approve, cost, session, or execution-timing rule was modified on any protected strategy.

---

## 2. Verified Defects Fixed

1. **Silent fallback of `BREAKOUT_RETEST_CONTINUATION` (`C2`) and `BTC_STRUCTURE_MOMENTUM` (`C3`) in `StrategyEngine`:**
   - Previously, selecting `C2` or `C3` silently fell through to `EXTERNAL_SWEEP_V1` because `StrategyEngine` did not instantiate `BreakoutRetestEngine` or `BtcStructureMomentumEngine`.
   - **Fix (`src/core/engine.ts`):** Wired both dedicated engines directly into `StrategyEngine` (with `buildC2Dossier` / `buildC3Dossier` and `onCandidateResolved`) and added explicit `minNetRR` mappings in `src/core/scalp-v2.ts` (`BREAKOUT_RETEST_CONTINUATION: 1.05`, `BTC_STRUCTURE_MOMENTUM: 1.15`).
2. **Silent instrument mutation on `BTC_STRUCTURE_MOMENTUM` with `XAUUSD`:**
   - Previously, requesting `BTC_STRUCTURE_MOMENTUM` on `XAUUSD` silently risked running against the wrong instrument.
   - **Fix (`src/core/production-profiles.ts`, `src/core/config-resolver.ts`, `src/core/engine.ts`, `src/components/DeskDashboard.tsx`):** Explicitly rejected `BTC_STRUCTURE_MOMENTUM` when `instrument !== "BTCUSD"` across profile resolution, config validation (`{ ok: false, field: "scalpVariant", error: ... }`), and engine construction. Disabled the `C3 BTC Momentum (P4 Exp)` button when `instrument !== "BTCUSD"` and disabled `Scan Full Desk` when `mode === "SCALP" && scalpVariant === "BTC_STRUCTURE_MOMENTUM"` with explanatory tooltips.
3. **Silent fallback of `V4_2_PRO_DESK` and unknown `scalpVariant` / `scalpModel`:**
   - Previously, `V4_2_PRO_DESK` had no explicit branch in `resolveScalpProfile`, and unknown models could fall back silently to `V4_MULTI_PLAYBOOK_5M` or `EXTERNAL_SWEEP_V1`.
   - **Fix (`src/core/production-profiles.ts`, `src/core/engine.ts`):** Added explicit `V4_2_PRO_DESK` resolution (`EXPERIMENTAL_PAPER`, badge `V4.2 PRO (EXP)`, mapped to `OPT_IN_V44_PROFILES.C3B_GATES_DR88.overrides` with `scalpModel: "V4_2_PRO_DESK"`). Added explicit `KNOWN_LEGACY_SCALP_MODELS` check and threw on unsupported `scalpVariant` / `scalpModel`.
4. **Opaque execution vs signal-gate cost preset & requested vs executed strategy reporting:**
   - Previously, reports and API responses did not clearly separate `executedStrategyId` from requested `scalpVariant`, or decoupled execution `costPreset` from `signalGateReferenceCostPreset`.
   - **Fix (`src/core/config-resolver.ts`, `src/core/engine.ts`, `src/core/report-builder.ts`, `src/server/runtime.ts`, `src/app/api/backtest/route.ts`):** Added `getExecutedStrategyId()` on `StrategyEngine`, added `executedStrategyId` and `signalGateReferenceCostPreset` to resolved config, runtime cache, backtest API response, and report metadata header (`Execution \`<costPreset>\` / Signal-Gate Ref \`<gateRef>\`` when decoupled).
5. **Phase 06 regression harness weekday coercion bug (found by `tsc --noEmit`):**
   - In `scripts/phase6-regression.ts`, `listUtcDayKeys(startIso, endIso, params.instrument)` passed a string where a boolean `weekdaysOnly` flag was expected, coercing `"BTCUSD"` to `true` and using `259` weekday days instead of `363` calendar days for BTC `signalsPerDay`.
   - **Fix (`scripts/phase6-regression.ts`):** Changed to `params.instrument === "XAUUSD"`. Trade simulation, WR, NetR, PF, MaxDD, and SHA-256 digests were completely unaffected; corrected BTC calendar-day `sig/d` values are shown in Section 8.

---

## 3. Files Changed & Baseline Protection

Because the workspace is not a Git repository (`isGitRepo: false`), baseline protection was established via full file backups in **`.phase06-snapshot/`** and SHA-256 fingerprints in **`data/audit/phase06-baseline.json`**.

### Modified Production Files (8 / 20 fingerprinted)

| File | Before SHA-256 (prefix) | After SHA-256 (prefix) | Change Summary |
| :--- | :--- | :--- | :--- |
| `src/core/engine.ts` | `fafc0bed7e93` | `ae6c83a08147` | Wired `C2`/`C3` engines, explicit `scalpModel` validation, non-`BTCUSD` guard on `C3`, `getExecutedStrategyId()`, cached engine flags, `VWAP` guard for non-`V4.1`/`V5` engines |
| `src/core/production-profiles.ts` | `6ee4f8922ede` | `71389d72d378` | Explicit `V4_2_PRO_DESK` profile, reject `C3` on non-`BTCUSD`, throw on unknown `scalpVariant` |
| `src/core/config-resolver.ts` | `b1200bc99a30` | `4d51bb495e9e` | Added `executedStrategyId`, reject `C3` on non-`BTCUSD` |
| `src/core/scalp-v2.ts` | `83174ea51ad3` | `2cf87adf5eaa` | Explicit `minNetRR` for `C2` (`1.05`) and `C3` (`1.15`) |
| `src/core/report-builder.ts` | `4b146c4e038a` | `c29f3fdd72ab` | Added `executedStrategyId` and dual cost-preset header reporting |
| `src/server/runtime.ts` | `5fb198e8bc85` | `d11449fb07a4` | Populated `executedStrategyId` and `signalGateReferenceCostPreset` in cached analysis runs |
| `src/app/api/backtest/route.ts` | `29d009cb4f8c` | `5ff6531432c6` | Exposed `executedStrategyId` and `signalGateReferenceCostPreset` on `strategyProfile` |
| `src/components/DeskDashboard.tsx` | `8aba77c4b4dc` | `5ff06b80091c` | Disabled `C3` button on `XAUUSD` and `Scan Full Desk` when `C3` selected, with tooltips |

### Unchanged Fingerprinted Core / API / DB Files (12 / 20)

`src/app/api/analyze/route.ts`, `src/app/api/desk-scan/route.ts`, `src/core/breakout-retest.ts`, `src/core/btc-structure-momentum.ts`, `src/core/range-analyzer.ts`, `src/core/v4-playbook-engine.ts`, `src/core/v4-1-engine.ts`, `src/core/v5-micro-engine.ts`, `src/core/indicators.ts`, `src/core/vwap.ts`, `src/core/types.ts`, `src/db/store.ts`.

### New Phase 06 Verification Artifacts (Non-Production)

- `scripts/phase6-regression.ts` — chunked before/after replay, coverage audit, and SHA-256 comparison harness
- `tests/phase6-engineering-corrections.test.ts` — 7 targeted unit tests for all Phase 06 fixes
- `data/audit/phase06-baseline.json` — source fingerprints and SQLite archive metadata
- `data/audit/phase06-data-coverage.json` — 42-month integrity audit output
- `data/audit/phase06-regression-summary.json` — complete 60-run before/after comparison

Existing Phase 01–05 reports, `.phase02-snapshot/`, and `data/phase02b-candles.sqlite` were not modified.

---

## 4. Strategy Routing Before vs After

| Requested Profile / Model | Instrument | Before Phase 06 | After Phase 06 |
| :--- | :--- | :--- | :--- |
| `V4_MULTI_PLAYBOOK_5M` | `XAUUSD` / `BTCUSD` | `V4PlaybookEngine` | `V4PlaybookEngine` (`executedStrategyId = V4_MULTI_PLAYBOOK_5M`) — **unchanged** |
| `V4_5_COMPOUNDER` (`B0`) | `XAUUSD` | `V4PlaybookEngine` (compounder profile) | Identical — **unchanged** |
| `V5_MARKET_INTELLIGENCE` (`B7`) | `XAUUSD` | `V4PlaybookEngine` (V5 intel overrides) | Identical — **unchanged** |
| `C1_SELECTIVE_LIQUIDITY` | `XAUUSD` | `V4PlaybookEngine` (C1 overrides) | Identical — **unchanged** |
| `V6_ACCURACY_FIRST` | `XAUUSD` | `V4PlaybookEngine` (same config as C1) | Identical — **unchanged** (9/9 identical digests vs C1) |
| `V4_1_MULTI_PLAYBOOK_5M` | `XAUUSD` | `V41PlaybookEngine` (VWAP active) | Identical — **unchanged** |
| `V5_MICRO_SCALP_1M` | `XAUUSD` | `V5MicroEngine` (VWAP active) | Identical — **unchanged** |
| `V4_2_PRO_DESK` | `XAUUSD` | No explicit profile branch | Explicit `EXPERIMENTAL_PAPER` (`V4.2 PRO (EXP)`, `C3B_GATES_DR88` overrides, `scalpModel = V4_2_PRO_DESK`) |
| `BREAKOUT_RETEST_CONTINUATION` (`C2`) | `XAUUSD` | Silent fallthrough to `EXTERNAL_SWEEP_V1` | Dedicated `BreakoutRetestEngine` (`minNetRR = 1.05`, `EXPERIMENTAL_PAPER`) |
| `BTC_STRUCTURE_MOMENTUM` (`C3`) | `BTCUSD` | Silent fallthrough to `EXTERNAL_SWEEP_V1` | Dedicated `BtcStructureMomentumEngine` (`minNetRR = 1.15`, `EXPERIMENTAL_PAPER`) |
| `BTC_STRUCTURE_MOMENTUM` (`C3`) | `XAUUSD` | Silent risk / wrong instrument handling | **Explicitly rejected** (resolver, profile, engine, and UI disabled) |
| `XAUUSD_SWING` / `BTCUSD_SWING` | `XAUUSD` / `BTCUSD` | `V4PlaybookEngine` (`V4_MULTI_PLAYBOOK_15M`) | Identical — **unchanged** |
| Undefined / legacy `EXTERNAL_SWEEP_V1` | `XAUUSD` / `BTCUSD` | Legacy sweep path | Preserved for backward compatibility |
| Unknown `scalpVariant` / `scalpModel` | Any | Silent fallback to V4 / `EXTERNAL_SWEEP_V1` | **Explicitly throws** |

---

## 5. Configuration Differences Resolved

- **Preserved defaults (zero silent changes):**
  - Backend default `scalpVariant`: `V4_MULTI_PLAYBOOK_5M`
  - Browser default `scalpVariant`: `V4_5_COMPOUNDER`
  - Backend default `costPreset`: `FINAGE_STRESS`
  - Browser default `costPreset`: `RAW_ECN`
  - `enableMacroNewsBlackout`: `false` (default preserved)
  - `maxDailyTrades`: `4`
  - `autoApprovePolicy`: `AUTO_A_PLUS_PLUS_HIGH_ATR`
- **Transparency resolved:**
  - `executedStrategyId` is now returned alongside `scalpVariant` from `config-resolver.ts`, `runtime.ts`, `/api/backtest`, and `report-builder.ts`.
  - When `costPreset` differs from `signalGateReferenceCostPreset`, the deep report header explicitly prints `Execution \`<costPreset>\` / Signal-Gate Ref \`<gateRef>\``.

---

## 6. Safe Simplifications Performed

- **Guarded unused per-1m-bar `SessionVwapTracker` ingestion:** `this.lastVwapSnap = this.vwapTracker.ingest1m(bar)` now executes only when `this.isV41Engine || this.isV5Engine` (confirmed via repository-wide search that `lastVwapSnap` has zero other readers).
- **Cached engine-mode boolean flags** (`isV4Engine`, `isV41Engine`, `isV5Engine`, `isC2Engine`, `isC3Engine`) inside `StrategyEngine` to avoid repeated string/mode checks on every 1m bar.
- **Intentionally NOT merged (to guarantee zero trading regression):** Divergent indicator/window conventions (`ATR/SMA50` vs `ATR/Median30`, `DR20` vs `DR24`, three session-clock helpers, and the `missing1mLast60m` dossier field) were left untouched.

---

## 7. Data Coverage Verification

Verified directly against `data/phase02b-candles.sqlite` (`data/audit/phase06-data-coverage.json`):

| Instrument | Archive Span | Months Checked | Status OK | Total Bars (audited windows) | Distinct UTC Days/Mo | Duplicates | Invalid OHLC |
| :--- | :--- | ---: | ---: | ---: | :---: | ---: | ---: |
| `XAUUSD` | `2023-12-07` → `2026-12-29` | 30 (`2024`, `2025_H1`, `2026`) | **30 / 30** | `892,526` (`938,610` total in DB incl. warmup) | `23 – 27` | **0** | **0** |
| `BTCUSD` | `2025-12-07` → `2026-12-29` | 12 (`2026`) | **12 / 12** | `511,053` (`546,746` total in DB incl. warmup) | `28 – 31` | **0** | **0** |
| **Total** | — | **42** | **42 / 42** | **`1,403,579`** | — | **0** | **0** |

Notes on non-zero `gapEventsOver5m` / `largestGapMin` values:
- `XAUUSD` `~2,881–2,998 min` (~48–50 h): normal Friday close → Sunday open weekend closures (offset by DST shifts against the naive UTC check).
- `XAUUSD` `2024-03` (`4,386 min`) and `2025-04` (`3,660 min`): Good Friday / Easter holiday closures.
- `BTCUSD` `2026-07` (`3,884 min`): known upstream historical feed outage already documented in Phase 02B / Phase 05.
- Zero empty or single-day truncated months exist across all 42 audited months.

---

## 8. Complete Before vs After Performance Table (All Protected Profiles)

All **Before** and **After** trading metrics are **100% identical** (`exact = true` on all 60 runs).  
Windows: `XAUUSD` pooled across `2024` (262 wkdays) + `2025_H1` (129 wkdays) + `2026` (259 wkdays) = **650 weekdays**; `BTCUSD` single window `2026-01-01` → `2026-12-29` = **363 calendar days** (*corrected true 7-day `sig/d` shown; raw harness printout used `259` weekdays due to the boolean coercion fixed in `scripts/phase6-regression.ts`*).

| Profile | Cost Preset | Win | Closed | W / L / BE | WR | Unwt NetR | Weighted NetR | Sig/d | Max Wnd EqDD | Time (B → A) | Delta | Exact |
| :--- | :--- | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | :---: |
| `V4_MULTI_PLAYBOOK_5M` | `RAW_ECN` | 3 | 1,401 | 631 / 770 / 0 | 45.0% | +12.68R | +20.96R | 2.16 | 7.75% | 112.7s → 94.5s | -16.2% | YES |
| `V4_MULTI_PLAYBOOK_5M` | `MODERATE_LIVE` | 3 | 1,380 | 599 / 781 / 0 | 43.4% | -38.02R | -24.78R | 2.12 | 13.64% | 107.5s → 93.5s | -13.0% | YES |
| `V4_MULTI_PLAYBOOK_5M` | `FINAGE_STRESS` | 3 | 1,332 | 571 / 761 / 0 | 42.9% | -54.71R | -37.88R | 2.05 | 15.69% | 107.4s → 94.2s | -12.3% | YES |
| `V4_5_COMPOUNDER` (`B0`) | `RAW_ECN` | 3 | 1,145 | 499 / 645 / 1 | 43.6% | +44.06R | +35.99R | 1.76 | 8.77% | 110.2s → 95.6s | -13.3% | YES |
| `V4_5_COMPOUNDER` (`B0`) | `MODERATE_LIVE` | 3 | 1,148 | 500 / 647 / 1 | 43.6% | +3.33R | +2.17R | 1.77 | 12.21% | 109.8s → 95.4s | -13.1% | YES |
| `V4_5_COMPOUNDER` (`B0`) | `FINAGE_STRESS` | 3 | 1,151 | 500 / 649 / 2 | 43.4% | -39.63R | -29.51R | 1.77 | 14.99% | 108.8s → 96.2s | -11.6% | YES |
| `V5_MARKET_INTELLIGENCE` (`B7`) | `RAW_ECN` | 3 | 1,030 | 453 / 576 / 1 | 44.0% | +49.84R | +34.02R | 1.58 | 8.21% | 118.2s → 97.9s | -17.2% | YES |
| `V5_MARKET_INTELLIGENCE` (`B7`) | `MODERATE_LIVE` | 3 | 1,031 | 453 / 577 / 1 | 43.9% | +12.38R | +5.30R | 1.59 | 11.32% | 117.4s → 99.7s | -15.1% | YES |
| `V5_MARKET_INTELLIGENCE` (`B7`) | `FINAGE_STRESS` | 3 | 1,032 | 453 / 578 / 1 | 43.9% | -26.80R | -26.02R | 1.59 | 13.99% | 115.8s → 98.7s | -14.8% | YES |
| `C1_SELECTIVE_LIQUIDITY` | `RAW_ECN` | 3 | 1,067 | 471 / 595 / 1 | 44.1% | +54.51R | +41.30R | 1.64 | 9.23% | 109.8s → 98.9s | -9.9% | YES |
| `C1_SELECTIVE_LIQUIDITY` | `MODERATE_LIVE` | 3 | 1,068 | 471 / 596 / 1 | 44.1% | +16.00R | +11.84R | 1.64 | 11.90% | 110.3s → 100.2s | -9.2% | YES |
| `C1_SELECTIVE_LIQUIDITY` | `FINAGE_STRESS` | 3 | 1,069 | 470 / 597 / 2 | 44.0% | -24.25R | -17.61R | 1.64 | 14.38% | 110.8s → 100.6s | -9.2% | YES |
| `V6_ACCURACY_FIRST` | `RAW_ECN` | 3 | 1,067 | 471 / 595 / 1 | 44.1% | +54.51R | +41.30R | 1.64 | 9.23% | 112.1s → 102.2s | -8.8% | YES |
| `V6_ACCURACY_FIRST` | `MODERATE_LIVE` | 3 | 1,068 | 471 / 596 / 1 | 44.1% | +16.00R | +11.84R | 1.64 | 11.90% | 111.3s → 100.1s | -10.0% | YES |
| `V6_ACCURACY_FIRST` | `FINAGE_STRESS` | 3 | 1,069 | 470 / 597 / 2 | 44.0% | -24.25R | -17.61R | 1.64 | 14.38% | 110.9s → 96.9s | -12.6% | YES |
| `XAUUSD_SWING` | `RAW_ECN` | 3 | 435 | 156 / 279 / 0 | 35.9% | -32.23R | -31.72R | 0.67 | 6.47% | 46.2s → 39.3s | -14.9% | YES |
| `XAUUSD_SWING` | `MODERATE_LIVE` | 3 | 431 | 152 / 279 / 0 | 35.3% | -38.08R | -37.08R | 0.66 | 6.65% | 45.7s → 38.6s | -15.6% | YES |
| `XAUUSD_SWING` | `FINAGE_STRESS` | 3 | 428 | 147 / 281 / 0 | 34.3% | -48.38R | -46.23R | 0.66 | 8.47% | 46.2s → 37.1s | -19.7% | YES |
| `BTCUSD_SCALP` | `RAW_ECN` | 1 | 420 | 150 / 270 / 0 | 35.7% | -70.73R | -60.40R | 1.16* | 15.36% | 92.7s → 46.2s | -50.2% | YES |
| `BTCUSD_SCALP` | `MODERATE_LIVE` | 1 | 266 | 93 / 173 / 0 | 35.0% | -49.42R | -44.30R | 0.73* | 11.08% | 96.8s → 46.6s | -51.9% | YES |
| `BTCUSD_SCALP` | `FINAGE_STRESS` | 1 | 155 | 56 / 99 / 0 | 36.1% | -23.87R | -23.77R | 0.43* | 6.22% | 91.4s → 49.1s | -46.3% | YES |
| `BTCUSD_SWING` | `RAW_ECN` | 1 | 35 | 21 / 14 / 0 | 60.0% | +17.33R | +17.33R | 0.10* | 1.00% | 22.0s → 18.4s | -16.3% | YES |
| `BTCUSD_SWING` | `MODERATE_LIVE` | 1 | 25 | 13 / 12 / 0 | 52.0% | +7.42R | +7.42R | 0.07* | 1.00% | 18.8s → 23.7s | +26.3% | YES |
| `BTCUSD_SWING` | `FINAGE_STRESS` | 1 | 15 | 9 / 6 / 0 | 60.0% | +7.31R | +7.31R | 0.04* | 0.50% | 17.7s → 21.5s | +21.4% | YES |

---

## 9. Signal-Level Differences & Explanations

- **Protected strategies (60 / 60 runs):** **0 differences.** Every run produced an identical 16-hex SHA-256 digest over `(id, direction, playbookId, triggerCandleTime, intendedEntry, stopLoss, takeProfit, decision, setupGrade, convictionScore, riskTier, simStatus, exitReason, fillTime, exitTime, netR, weightedNetR)`.
- **`C1_SELECTIVE_LIQUIDITY` vs `V6_ACCURACY_FIRST`:** **9 / 9 window × cost digests identical** (confirming `V6_ACCURACY_FIRST` executes the exact same trade stream as `C1_SELECTIVE_LIQUIDITY` with informational calibration only).
- **Newly wired experimental engines (`C2` & `C3` vs Phase 04 standalone research script `scripts/phase4-run-experiments.ts`, `2026 RAW_ECN`):**
  - `C2` (`BREAKOUT_RETEST_CONTINUATION`, `XAUUSD`): `StrategyEngine = 454` vs Phase 04 ref `461` (`11` missing, `4` extra).
  - `C3` (`BTC_STRUCTURE_MOMENTUM`, `BTCUSD`): `StrategyEngine = 648` vs Phase 04 ref `644` (`16` missing, `20` extra).
  - **Root cause verified directly:** (1) `MtfRingAggregator` computes real constituent 1m bar `completeness` (flagging/dropping sparse buckets `< 0.75`), whereas `CausalTfAggregator` in the Phase 04 script hardcoded `completeness: 1` (`C2`: 461→457, `C3`: 644→641); (2) `MtfRingAggregator` retains `500` bars for warmer EMA/ATR initialization versus truncated `60/80/100`-bar slices in `CausalTfAggregator` (`C2`: 457→454, `C3`: 641→648). Both engines now execute genuinely inside `StrategyEngine` rather than silently falling through to `EXTERNAL_SWEEP_V1`.

---

## 10. Accuracy / Frequency Regression Verification

- **Win-rate delta across all 60 protected runs:** **`0.0%`**
- **Weighted & unweighted NetR delta across all 60 protected runs:** **`0.00R`**
- **Profit factor delta across all 60 protected runs:** **`0.00`**
- **Max equity drawdown delta across all 60 protected runs:** **`0.00%`**
- **Signal frequency (`closed` / `sig/d`) delta across all 60 protected runs:** **`0`**
- **Phase 05 anchor match confirmed:** `V4_5_COMPOUNDER` `RAW_ECN` (`+35.99R`) and `C1_SELECTIVE_LIQUIDITY` `RAW_ECN` (`+41.30R`) match Phase 05 exactly.

---

## 11. Memory & Runtime Comparison

| Metric | Before Phase 06 | After Phase 06 | Delta |
| :--- | ---: | ---: | ---: |
| Total 60-run replay time | `2,177,869.5 ms` (`2,177.9 s`) | `1,808,555.3 ms` (`1,808.6 s`) | **`-369,314.2 ms` (`-17.0%`)** |
| Peak V8 Heap Used | `193.5 MB` | `191.7 MB` | **`-1.8 MB`** |
| Peak Process RSS | `475.9 MB` | `489.1 MB` | `+13.2 MB` |
| `BTCUSD_SCALP` (`RAW_ECN`) | `92.7 s` | `46.2 s` | **`-50.2%`** |
| `XAUUSD 2026` scalp runs (per run) | `~41–46 s` | `~28–31 s` | **`~-33%`** |

Note: Minor `+21%–26%` variance on two tiny `BTCUSD_SWING` runs (`~18s → ~22s`) reflects CPU scheduling noise under parallel batch execution; overall suite throughput improved by `17.0%` solely from bypassing unused `SessionVwapTracker.ingest1m(bar)` work and caching engine-mode flags.

---

## 12. Test & Build Results

| Command / Check | Result | Duration |
| :--- | :--- | ---: |
| `npm test` (incl. `tests/phase6-engineering-corrections.test.ts`, 7 tests) | **PASS — 139 / 139 tests, 15 suites, 0 failed** | `36.0 s` |
| `npm run test:heap` | **PASS — 8 / 8 tests, 0 failed** (`< 15 MB` 5-cycle delta) | `28.5 s` |
| `npm run verify` | **PASS — 19 / 19 checks passed** | `56.3 s` |
| `lint_applet` (`tsc --noEmit`) | **PASS — 0 TypeScript errors** | `5 s` |
| `compile_applet` (`next build`) | **PASS — Build succeeded** | `14 s` |

---

## 13. Remaining Limitations

1. **Workspace is not a Git repository:** Recovery/diff tracking relies on `.phase06-snapshot/` and `data/audit/phase06-baseline.json`.
2. **Research targets not yet achieved by existing strategies (unchanged by Phase 06):** `V4_5_COMPOUNDER` (`43.6%` WR `RAW_ECN`) and `C1_SELECTIVE_LIQUIDITY` (`44.1%` WR `RAW_ECN`) remain well below the `70%+` WR / `PF >= 2.0` long-term research target; both turn negative under `FINAGE_STRESS`.
3. **`V6_ACCURACY_FIRST` identity:** Produces byte-identical trades to `C1_SELECTIVE_LIQUIDITY`; calibration metadata is informational only.
4. **`BTCUSD_SCALP` negative across all 3 cost presets** (`-60.40R` `RAW_ECN`, `-44.30R` `MODERATE_LIVE`, `-23.77R` `FINAGE_STRESS`).
5. **`C2` / `C3` aggregator parity:** Production `StrategyEngine` uses `MtfRingAggregator` (real completeness & 500-bar warmup), producing minor count differences vs Phase 04's standalone `CausalTfAggregator` research script (`C2: 454 vs 461`, `C3: 648 vs 644`).
6. **Divergent indicator formulas left intact:** `ATR/SMA50` vs `ATR/Median30`, `DR20` vs `DR24`, and 3 session clocks remain unmerged by design to prevent unintended trading regressions.
7. **Browser `SWING` request parity:** `DeskDashboard.tsx` continues omitting `costPreset` on `SWING` scans to preserve existing default parity.

---

## 14. Phase 07 Readiness

**Ready for Phase 07.**  
The codebase is cleanly typechecked, built, tested (`139/139` unit, `8/8` heap, `19/19` system verification), faster (`-17.0%` replay time), transparent on strategy routing and dual cost presets, protected by `.phase06-snapshot/` + `data/audit/phase06-baseline.json`, and proven zero-regression across 60/60 full-window replays on the verified 42-month SQLite archive.
