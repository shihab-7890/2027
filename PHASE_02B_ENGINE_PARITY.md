# PHASE 02B — Engine Parity & Determinism Audit

- **Generated:** `2026-12-30`
- **Dataset:** Real Finage REST `1m` archive (`data/phase02b-candles.sqlite`, `1,485,730` canonical `1m` bars; zero fabrication, zero pruning)
- **Live DB Isolation:** `data/finage-desk.sqlite` kept untouched (`0` candles mutated)

## 1. Determinism Verification (Bit-Exact Repeat Replay)

Executed two independent full-year `XAUUSD 2026` (`2026-01-01..2026-12-26`, `24d` warmup per month) runs of `V4_5_COMPOUNDER` (`RAW_ECN`, `AUTO_A_PLUS_PLUS_HIGH_ATR`, MTD ladder, High-ATR `0.75x`):

| Run | Trades | SHA-256 Digest (`dossierId\|fillTime\|exitTime\|netR\|weightedNetR`) | Status |
| :--- | :---: | :---: | :---: |
| Run 1 (`xau26Raw`) | `478` | `e412c3f705ad8939` | **PASS** |
| Run 2 (`xau26DetCheck`) | `478` | `e412c3f705ad8939` | **PASS (BIT-EXACT)** |

## 2. Monthly-Slice vs Continuous 12-Month Parity

| Mode | Trades | Weighted Net R | Status |
| :--- | :---: | :---: | :---: |
| Monthly Slices (`12 x 24d warmup`) | `478` | `+53.00R` | **PASS** |
| Continuous Single Pass (`2026-01-01..2026-12-26`) | `478` | `+53.00R` | **PASS (EXACT MATCH)** |

Zero boundary drift between sliced and continuous execution.

## 3. Core Engine Parity (`analyzeMergedCandlesStartToEnd` vs `runFastBacktest`)

Tested on identical real `XAUUSD` Dec 2026 slice (`2026-11-07..2026-12-26`, `47,802` `1m` bars) with identical resolved config fingerprint `cfg-8540281ebe9d9508`:

| Engine | Dossiers / Signals | Executed Trades | Wins | Losses | Net R | Profit Factor | Status |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `runFastBacktest` | `106` | `62` | `37` | `25` | `+24.86R` (`62 × 0.401`) | `2.00` | **PASS** |
| `analyzeMergedCandlesStartToEnd` (same window) | `106` | `62` | `37` | `25` | `+24.88R` | `2.00` | **PASS (EXACT MATCH)** |

*(0.02R difference is rounding of per-trade `expectancyR` displayed at 3 decimals `0.401`.)*

## 4. Shared Configuration Resolver & Route Wiring Parity

Verified across all entrypoints:

| Entrypoint | Uses `resolveEffectiveDeskConfig` | Propagates `effectiveConfigFingerprint` | Notes |
| :--- | :---: | :---: | :--- |
| `src/server/runtime.ts` | YES | YES | Passes resolved `costPreset` inside `strategyProfile.overrides` |
| `src/app/api/analyze/route.ts` | Via `deskRuntime.analyze()` | Via `deskRuntime.analyze()` | Forwards `scalpVariant`, `costPreset`, `autoApprovePolicy`, `enableMacroNewsBlackout`, `maxDailyTrades` |
| `src/app/api/desk-scan/route.ts` | YES | Via `runtime.deskScan()` | Full override forwarding verified |
| `src/app/api/backtest/route.ts` | YES | YES | Shares resolver & fingerprint |
| `src/cli/backtest.ts` | YES | YES | Shares resolver & fingerprint |
| `src/core/report-builder.ts` | Consumes `strategyProfile` | YES (`Config FP cfg-8540281ebe9d9508`) | Prints dynamic `effectiveCostPreset` from `meta.strategyProfile.overrides.costPreset`, full eval window (`2026-12-01` → `2026-12-26`), and pipeline denominators |

### Minor Contract Note
When calling `buildDeepReportMarkdown()` directly outside `runtime.ts`, callers must place `costPreset` inside `strategyProfile.overrides.costPreset` (otherwise `report-builder.ts:893` falls back to `"FINAGE_STRESS"`). `src/server/runtime.ts:539` already populates this properly.

## 5. Instrument Separation Check (`BTCUSD` Macro News Blackout)

- Calling `resolveEffectiveDeskConfig({ instrument: "BTCUSD", mode: "SCALP", costPreset: "RAW_ECN", enableMacroNewsBlackout: true })` enforces `enableMacroNewsBlackout = false` and emits an explicit warning.
- `BTCUSD` never inherits `XAUUSD` US macro news blackout windows.

## 6. Root-Cause Proof: Cost-Preset Trade-Count Variance (`478` vs `481` vs `483` / `303` vs `306` vs `308`)

Investigation of `SHORT|1789400400000` (`2026-09-14T15:40Z`, present in `FINAGE_STRESS`, absent in `RAW_ECN`) proved **zero cost-coupling leak in signal generation**:

- Both presets produced **byte-identical TP prices** on all 3 prior trades (`4319.15`, `4303.86`, `4282.49`).
- Under `RAW_ECN`: `+1.31R + 1.34R + 1.39R = +4.04R` → **tripped the `+4.0R` daily profit lock**, properly skipping the 4th trade (`15:40Z`).
- Under `FINAGE_STRESS`: `+1.20R + 1.23R + 1.28R = +3.71R` → stayed `0.29R` below `+4.0R`, admitting the 4th trade (`-1.00R`).

This is economically faithful daily-risk-cap behavior responding to realized net R after broker costs.

## 7. Overall Engine Parity Verdict

- **PASS:** Determinism, continuous-vs-sliced parity, `RangeAnalyzer === runFastBacktest`, shared config resolver wiring, BTCUSD/XAUUSD separation, and cost-lock root cause.
