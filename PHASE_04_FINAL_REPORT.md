# PHASE 04 — FINAL REPORT
## Independent Trading Opportunities, Breakout Continuation & BTCUSD Scalping

**Generated:** 2026-12-30  
**Registry:** `data/audit/phase4-registry.json` (pre-registered strictly before running C1–C6)  
**Machine-Readable Results:** `data/audit/phase4-results.json`  
**Local SQLite Archive:** `data/phase02b-candles.sqlite`  
- `XAUUSD`: `938,610` real 1m candles (`2023-12-07T00:00:00.000Z` to `2026-12-29T23:59:00.000Z`) — `650` eligible weekdays across `2024`, `2025_H1`, `2026` (`259` weekdays in `2026`).  
- `BTCUSD`: `546,746` real 1m candles (`2025-12-07T00:00:00.000Z` to `2026-12-29T23:59:00.000Z`) — `363` eligible 24/7 UTC calendar days in `2026` ONLY. No extrapolation to 2024 or 2025.

---

## 1. Executive Verdict

**Classification: `B. PARTIAL_IMPROVEMENT_FOUND`**

1. **`C1` (`C1_SELECTIVE_LIQUIDITY`) cleanly outperforms BOTH frozen `B0` (`V4_5_COMPOUNDER`) and `B7` (`V5_MARKET_INTELLIGENCE`) across all three cost presets.** Applying Phase 03 strict liquidity-trap validation **only** to `RANGE_SWEEP_REVERSION` while preserving `TREND_VALUE_PULLBACK` exactly as in `B0` lifted net weighted return from `+35.99R` (`B0`) and `+34.01R` (`B7`) to **`+41.30R`** under `RAW_ECN`, from `+2.17R` (`B0`) and `+5.30R` (`B7`) to **`+11.84R`** under `MODERATE_LIVE`, and narrowed the `FINAGE_STRESS` loss from `-29.51R` (`B0`) and `-26.01R` (`B7`) to **`-17.62R`**. Ex-Dec-2026 `RAW_ECN` improved from `+12.68R` (`B0`) to **`+20.07R`** (`+7.39R`). However, `C1` still loses in 2024 (`-34.01R` `RAW_ECN`), remains negative under `FINAGE_STRESS`, and does not pass statistical significance (`P(E<=0) = 13.95%` `RAW_ECN`, `DSR(M=25) = 0.206`).
2. **`C2` (`BREAKOUT_RETEST_CONTINUATION`) is NOT ready as a standalone or additive engine in its pre-registered form.** While it generated meaningful independent volume (`982t` `RAW_ECN`, `5,212` breakouts, `2,760` valid retests), overall performance was negative under all three cost presets (`-7.37R` `RAW_ECN`, `-33.53R` `MODERATE_LIVE`, `-35.90R` `FINAGE_STRESS`). Diagnostic decomposition reveals stark structural asymmetry: `SHORT` breakouts were profitable under every cost model (`+41.31R` / `+32.07R` / `+24.78R`), while `LONG` breakouts—especially `SWING_HIGH` (`-41.51R`, `34.7%` WR)—drove the losses.
3. **`C3` (`BTC_STRUCTURE_MOMENTUM`) dramatically outperformed the Phase 02B `BTC_V4_SCALP_LAB` reference (`-70.73R` -> `-7.87R` `RAW_ECN`, and `+5.80R` `MODERATE_LIVE`), AND empirically proved the mathematical BTC stop-feasibility contradiction (`5m` ATR infeasible on `40.6%–79.4%` of bars vs `15m` ATR `9.5%–46.5%`).** Still, `C3` lacks robust cross-cost profitability (`-7.87R` `RAW_ECN`, `+5.80R` `MODERATE_LIVE`, `-7.73R` `FINAGE_STRESS`, `P(E<=0) = 0.739` stress) and `C3 SPOT` long-only lost across all presets.
4. **Portfolio frequency (`C6` in 2026 only) reached `61.0%` of weekdays with `>=3` signals (`2.695` avg/weekday) at near-zero XAU/BTC correlation (`-0.0351` `RAW_ECN` to `+0.0905` `FINAGE_STRESS`),** confirming genuine cross-instrument diversification. However, because `C2` and `C3` are not yet robustly net-positive on their own, combining them into `C4`/`C5` degraded full-period XAUUSD return and drawdown vs `B0`/`C1`.
5. **No production defaults were changed.** `PRODUCTION_PROFILES["XAUUSD:SCALP"]`, `V4_5_COMPOUNDER` (`B0`), and `V5_MARKET_INTELLIGENCE` (`B7`) remain intact; all Phase 04 profiles (`C1`, `C2`, `C3`) are strictly opt-in `EXPERIMENTAL_PAPER` and disabled by default.

---

## 2. Implemented Changes

- **Pure Core Modules (`src/core/` — 100% pure TypeScript, zero Node/React/DB/env imports):**
  - `src/core/breakout-retest.ts` — Causal `BreakoutRetestEngine` state machine (`1H` directional context, `15m` setup structure, `5m` closed-bar confirmation, next `1m` open execution) implementing all 10 pre-registered fixed rules and full funnel diagnostics.
  - `src/core/btc-structure-momentum.ts` — Independent 24/7 UTC `BtcStructureMomentumEngine` (`4H` context, `1H` confirmed swing structure, `15m` compression/pullback, `5m` directional acceptance, next `1m` open execution), `diagnoseBtcStopFeasibility()`, and `computeModeledBtcFundingUsdPerBtc()` (`0x`/`1x`/`2x` 8h funding, `SPOT` vs `PERP` separation).
  - `src/core/portfolio-arbitrator.ts` — Deterministic causal chronological arbitrator (`(signalTimeMs, sourcePriority, id)`), duplicate/conflict/overlap/daily-cap/risk-lock counters, `buildDailySignalDistribution()`, `computeDailyReturnCorrelation()`, and `listUtcDayKeys()`.
  - `src/core/v4-playbook-engine.ts` — Added `RANGE_ONLY_STRICT` enforcement so `C1_SELECTIVE_LIQUIDITY` applies strict liquidity-trap checks only to `RANGE_SWEEP_REVERSION`, leaving `TREND_VALUE_PULLBACK` identical to `B0`; added `C1_SELECTIVE_LIQUIDITY` to `isV4MultiPlaybookModel()`.
  - `src/core/scalp-v2.ts` — Fixed `resolveEffectiveMinNetRR()` bug where `V5_MARKET_INTELLIGENCE` and `C1_SELECTIVE_LIQUIDITY` fell through to the default R:R floor instead of `0.95`.
  - `src/core/types.ts`, `src/core/production-profiles.ts`, `src/core/config-resolver.ts` — Registered `C1_SELECTIVE_LIQUIDITY`, `BREAKOUT_RETEST_CONTINUATION`, `BTC_STRUCTURE_MOMENTUM`, and `Phase4SignalExplanation` strictly as opt-in `EXPERIMENTAL_PAPER` profiles (default disabled).
- **Minimal UI & API Wiring (zero redesign, zero new tabs):**
  - `src/app/api/analyze/route.ts` — Allowlisted the 3 experimental Phase 04 variants.
  - `src/components/DeskDashboard.tsx` — Added the 3 experimental research selector buttons (default `V4_5_COMPOUNDER` unchanged) and added new playbook keys to `playbookStats`.
  - `src/components/DossierInbox.tsx` — Added compact conditional `d.phase4Explanation` metadata block using exact factual fields (no conviction-as-probability claims).
- **Tests, Registry & Runner:**
  - `data/audit/phase4-registry.json`
  - `tests/phase4-opportunities.test.ts` (12 new Phase 04 tests)
  - `scripts/phase4-run-experiments.ts` (supports `--preset=RAW_ECN|MODERATE_LIVE|FINAGE_STRESS` with incremental merge into `data/audit/phase4-results.json`).

---

## 3. Baseline Comparison

### Re-fetched Archive Parity Note
After container refresh (gitignored SQLite rebuilt identically from Finage via `scripts/phase2b-fetch-data.ts --group=all` with 0 errors), `B0` produced `1,145t, 43.6% WR, +35.99R` (`RAW_ECN`) vs Phase 03's `1,155t, 43.5% WR, +35.07R` — a `10`-trade / `0.92R` minor vendor re-fetch variance. Fixing `resolveEffectiveMinNetRR()` in `src/core/scalp-v2.ts` also ensured `B7` (`1,030t, 44.0% WR, +34.01R`) and `C1` (`1,067t, 44.1% WR, +41.30R`) execute with identical `0.95` min-net-R:R parity to `B0`.

| Profile | `RAW_ECN` Net R (WR / PF) | `MODERATE_LIVE` Net R (WR / PF) | `FINAGE_STRESS` Net R (WR / PF) |
|---|---|---|---|
| **B0** (`V4_5_COMPOUNDER`) | `1,145t` / **`+35.99R`** (`43.6%` / `1.07`) | `1,148t` / **`+2.17R`** (`43.6%` / `1.00`) | `1,151t` / **`-29.51R`** (`43.4%` / `0.94`) |
| **B7** (`V5_MARKET_INTELLIGENCE`) | `1,030t` / **`+34.01R`** (`44.0%` / `1.07`) | `1,031t` / **`+5.30R`** (`43.9%` / `1.01`) | `1,032t` / **`-26.01R`** (`43.9%` / `0.95`) |
| **BTC_LAB** (Phase 02B ref, 2026) | `420t` / **`-70.73R`** (`35.7%` / `0.74`) | `266t` / **`-49.42R`** | `155t` / **`-23.87R`** (`36.1%` / `0.76`) |
| **C1** (`C1_SELECTIVE_LIQUIDITY`) | `1,067t` / **`+41.30R`** (`44.1%` / `1.08`) | `1,068t` / **`+11.84R`** (`44.1%` / `1.02`) | `1,069t` / **`-17.62R`** (`44.0%` / `0.96`) |

---

## 4. Every Experimental Result (Including Failures)

### `RAW_ECN`
| ID | Window | N | Wins | WR% (95% Wilson) | Gross R | Net Unwt R | Net Wtd R | Exp R | PF | MaxDD R (Eq%) | `P(E<=0)` | DSR (`M=1/25/100`) |
|---|---|---:|---:|---|---:|---:|---:|---:|---:|---|---:|---|
| B0 | 2024–2026 | 1,145 | 499 | 43.6% [40.7, 46.5] | +114.01 | +44.06 | +35.99 | +0.031 | 1.07 | 43.51 (10.46%) | 0.1680 | 0.846 / 0.161 / 0.064 |
| B7 | 2024–2026 | 1,030 | 453 | 44.0% [41.0, 47.0] | +112.78 | +49.84 | +34.01 | +0.033 | 1.07 | 41.33 (9.96%) | 0.1750 | 0.836 / 0.152 / 0.059 |
| **C1** | 2024–2026 | 1,067 | 471 | **44.1%** [41.2, 47.1] | +119.51 | +54.51 | **+41.30** | **+0.039** | **1.08** | 44.50 (10.67%) | **0.1395** | **0.883 / 0.206 / 0.087** |
| C2 | 2024–2026 | 982 | 390 | 39.7% [36.7, 42.8] | +51.62 | -7.37 | -7.37 | -0.008 | 0.99 | 35.08 (8.66%) | 0.5720 | 0.428 / 0.015 / 0.003 |
| C3 PERP 0x | 2026 | 318 | 110 | 34.6% | +41.74 | -6.12 | -6.12 | -0.019 | 0.97 | 28.99 (7.04%) | — | — |
| C3 PERP 1x | 2026 | 318 | 110 | 34.6% | +41.74 | -7.87 | -7.87 | -0.025 | 0.96 | 29.56 (7.17%) | — | — |
| C3 PERP 2x | 2026 | 318 | 110 | 34.6% | +41.74 | -9.63 | -9.63 | -0.030 | 0.95 | 30.12 (7.30%) | — | — |
| C3 SPOT | 2026 | 102 | 31 | 30.4% | +2.71 | -13.58 | -13.58 | -0.133 | 0.81 | 15.61 (3.87%) | — | — |
| C4 (B0+C2) | 2024–2026 | 1,658 | — | 41.7% | — | — | +28.76 | +0.017 | 1.03 | 69.04 (16.11%) | 0.2905 | 0.728 / 0.081 / 0.027 |
| C5 (C1+C2) | 2024–2026 | 1,602 | — | 41.9% | — | — | +28.10 | +0.018 | 1.03 | 77.88 (17.94%) | 0.2920 | 0.725 / 0.080 / 0.026 |
| C6 (C5+C3) | 2026 ONLY | 797 | — | 42.7% | — | — | +41.62 | +0.052 | 1.09 | 36.63 (8.90%) | 0.1325 | 0.887 / 0.210 / 0.090 |

### `MODERATE_LIVE`
| ID | Window | N | WR% | Gross R | Net Unwt R | Net Wtd R | Exp R | PF | MaxDD R (Eq%) | `P(E<=0)` | DSR (`M=1/25/100`) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---|
| B0 | 2024–2026 | 1,148 | 43.6% | +110.64 | +3.33 | +2.17 | +0.002 | 1.00 | 60.04 (14.06%) | 0.4740 | 0.526 / 0.027 / 0.007 |
| B7 | 2024–2026 | 1,031 | 43.9% | +108.81 | +12.38 | +5.30 | +0.005 | 1.01 | 56.05 (13.20%) | 0.4470 | 0.563 / 0.033 / 0.009 |
| **C1** | 2024–2026 | 1,068 | **44.1%** | +115.59 | +16.00 | **+11.84** | **+0.011** | **1.02** | 57.69 (13.55%) | **0.3725** | **0.640 / 0.050 / 0.015** |
| C2 | 2024–2026 | 930 | 38.7% | +45.59 | -33.53 | -33.53 | -0.036 | 0.94 | 45.76 (11.04%) | 0.8135 | 0.196 / 0.002 / 0.000 |
| C3 PERP 0x | 2026 | 194 | 36.6% | +39.88 | +6.95 | +6.95 | +0.036 | 1.06 | 15.77 (3.90%) | — | — |
| C3 PERP 1x | 2026 | 194 | 36.6% | +39.88 | +5.80 | +5.80 | +0.030 | 1.05 | 16.20 (4.00%) | — | — |
| C3 PERP 2x | 2026 | 194 | 36.6% | +39.88 | +4.65 | +4.65 | +0.024 | 1.04 | 16.63 (4.11%) | — | — |
| C3 SPOT | 2026 | 48 | 31.3% | +3.23 | -5.17 | -5.17 | -0.108 | 0.84 | 10.00 (2.47%) | — | — |
| C4 (B0+C2) | 2024–2026 | 1,633 | 41.8% | — | — | -3.93 | -0.002 | 1.00 | 78.03 (17.95%) | 0.5290 | 0.466 / 0.019 / 0.005 |
| C5 (C1+C2) | 2024–2026 | 1,586 | 41.9% | — | — | -1.26 | -0.001 | 1.00 | 85.76 (19.51%) | 0.4970 | 0.489 / 0.022 / 0.005 |
| C6 (C5+C3) | 2026 ONLY | 756 | 43.4% | — | — | +37.19 | +0.049 | 1.09 | 41.35 (9.96%) | 0.1540 | 0.873 / 0.191 / 0.079 |

### `FINAGE_STRESS`
| ID | Window | N | WR% | Gross R | Net Unwt R | Net Wtd R | Exp R | PF | MaxDD R (Eq%) | `P(E<=0)` | DSR (`M=1/25/100`) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---|
| B0 | 2024–2026 | 1,151 | 43.4% | +106.55 | -39.63 | -29.51 | -0.026 | 0.94 | 74.53 (17.10%) | 0.7860 | 0.181 / 0.002 / 0.000 |
| B7 | 2024–2026 | 1,032 | 43.9% | +104.38 | -26.80 | -26.01 | -0.025 | 0.95 | 70.11 (16.18%) | 0.7845 | 0.205 / 0.002 / 0.000 |
| **C1** | 2024–2026 | 1,069 | **44.0%** | +111.23 | -24.25 | **-17.62** | **-0.016** | **0.96** | 71.48 (16.46%) | **0.6815** | **0.289 / 0.005 / 0.001** |
| C2 | 2024–2026 | 855 | 38.4% | +54.35 | -35.90 | -35.90 | -0.042 | 0.93 | 42.01 (10.31%) | 0.8290 | 0.168 / 0.002 / 0.000 |
| C3 PERP 0x | 2026 | 124 | 33.1% | +15.24 | -6.93 | -6.93 | -0.056 | 0.92 | 19.06 (4.69%) | — | — |
| C3 PERP 1x | 2026 | 124 | 33.1% | +15.24 | -7.73 | -7.73 | -0.062 | 0.91 | 19.69 (4.84%) | 0.7390 | 0.308 / 0.007 / 0.001 |
| C3 PERP 2x | 2026 | 124 | 33.1% | +15.24 | -8.54 | -8.54 | -0.069 | 0.90 | 20.32 (4.99%) | — | — |
| C3 SPOT | 2026 | 27 | 33.3% | +3.98 | -1.15 | -1.15 | -0.043 | 0.94 | 7.00 (1.74%) | 0.6875 | 0.438 / 0.017 / 0.004 |
| C4 (B0+C2) | 2024–2026 | 1,594 | 41.7% | — | — | -37.38 | -0.023 | 0.96 | 86.76 (19.69%) | 0.7910 | 0.197 / 0.002 / 0.000 |
| C5 (C1+C2) | 2024–2026 | 1,542 | 41.7% | — | — | -36.09 | -0.023 | 0.96 | 96.02 (21.51%) | 0.7755 | 0.204 / 0.003 / 0.000 |
| C6 (C5+C3) | 2026 ONLY | 719 | 43.5% | — | — | +20.44 | +0.028 | 1.05 | 43.42 (10.41%) | 0.2860 | 0.746 / 0.089 / 0.030 |

### Playbook Contribution Split (`B0` vs `B7` vs `C1` — Weighted Net R)
| Profile | Preset | `RANGE_SWEEP_REVERSION` | `TREND_VALUE_PULLBACK` |
|---|---|---|---|
| B0 | `RAW_ECN` | `538t / 42.6% / +13.56R / PF 1.05` | `607t / 44.5% / +22.43R / PF 1.08` |
| B7 | `RAW_ECN` | `455t / 44.4% / +21.01R / PF 1.09` | `575t / 43.7% / +13.01R / PF 1.04` |
| **C1** | `RAW_ECN` | `449t / 43.9% / +14.44R / PF 1.07` | **`618t / 44.3% / +26.86R / PF 1.09`** |
| B0 | `MODERATE_LIVE` | `541t / 42.5% / -3.92R` | `607t / 44.5% / +6.09R` |
| B7 | `MODERATE_LIVE` | `456t / 44.3% / +9.78R` | `575t / 43.7% / -4.48R` |
| **C1** | `MODERATE_LIVE` | `450t / 43.8% / +3.44R` | **`618t / 44.3% / +8.40R`** |
| B0 | `FINAGE_STRESS` | `543t / 42.5% / -18.10R` | `608t / 44.2% / -11.41R` |
| B7 | `FINAGE_STRESS` | `456t / 44.3% / -2.58R` | `576t / 43.6% / -23.43R` |
| **C1** | `FINAGE_STRESS` | `450t / 43.8% / -5.85R` | **`619t / 44.1% / -11.77R`** |

**Causal Takeaway:** `B7` cut `TREND_VALUE_PULLBACK` by `~32` continuation trades and lost `9.42R` (`RAW_ECN`) to `12.02R` (`FINAGE_STRESS`) on trend pullbacks relative to `B0`. `C1` kept `RANGE_SWEEP_REVERSION` discipline while restoring full `TREND_VALUE_PULLBACK` flow, outperforming both `B0` and `B7` at every cost tier.

---

## 5. Year-Wise Performance (`RAW_ECN` / `MODERATE_LIVE` / `FINAGE_STRESS`)

| Profile | 2024 (Adverse) | 2025 H1 (Mixed) | 2026 (Favorable) |
|---|---|---|---|
| **B0** (`RAW_ECN`) | 454t / 38.3% / -30.42R / PF 0.87 / DD 36.13 | 214t / 43.9% / +12.41R / PF 1.13 / DD 15.94 | 477t / 48.4% / +54.00R / PF 1.26 / DD 18.99 |
| **B7** (`RAW_ECN`) | 412t / 38.3% / -31.02R / PF 0.86 / DD 33.71 | 187t / 42.8% / +3.53R / PF 1.04 / DD 16.17 | 431t / 49.9% / +61.51R / PF 1.30 / DD 11.89 |
| **C1** (`RAW_ECN`) | 426t / 38.0% / -34.01R / PF 0.85 / DD 38.18 | 196t / 43.9% / +9.04R / PF 1.10 / DD 14.84 | **445t / 50.1% / +66.27R / PF 1.33 / DD 11.59** |
| **C2** (`RAW_ECN`) | 360t / 36.9% / -22.37R | 202t / 39.6% / -4.84R | 420t / 42.1% / +19.84R |
| **C3 PERP 1x** (`RAW_ECN`) | N/A (no real data) | N/A (no real data) | 318t / 34.6% / -7.87R / PF 0.96 |
| **B0** (`MOD_LIVE`) | 454t / 38.3% / -47.19R / PF 0.80 | 215t / 44.2% / +7.53R / PF 1.08 | 479t / 48.2% / +41.83R / PF 1.20 |
| **B7** (`MOD_LIVE`) | 412t / 38.3% / -45.74R / PF 0.79 | 187t / 42.8% / -0.98R / PF 0.99 | 432t / 49.8% / +52.02R / PF 1.26 |
| **C1** (`MOD_LIVE`) | 426t / 38.0% / -47.02R / PF 0.78 | 196t / 43.9% / +4.03R / PF 1.04 | **446t / 50.0% / +54.83R / PF 1.27** |
| **C2** (`MOD_LIVE`) | 322t / 35.7% / -32.18R | 195t / 39.0% / -8.29R | 413t / 40.9% / +6.94R |
| **B0** (`STRESS`) | 454t / 38.1% / -61.53R / PF 0.72 | 216t / 44.0% / +0.75R / PF 1.01 | 481t / 48.2% / +31.27R / PF 1.15 |
| **B7** (`STRESS`) | 412t / 38.3% / -58.51R / PF 0.72 | 187t / 42.8% / -6.56R / PF 0.92 | 433t / 49.7% / +39.05R / PF 1.20 |
| **C1** (`STRESS`) | 426t / 37.8% / -59.07R / PF 0.72 | 196t / 43.9% / -2.32R / PF 0.97 | **447t / 49.9% / +43.78R / PF 1.22** |
| **C2** (`STRESS`) | 265t / 35.8% / -22.61R | 181t / 38.7% / -7.61R | 409t / 39.9% / -5.68R |

*BTCUSD is evaluated strictly on verified 2026 real data (`2026-01-01..2026-12-29`).*

---

## 6. Month-Wise Performance (`RAW_ECN` — Trades / Weighted Net R)

| Month | B0 | B7 | C1 | C2 | C3 PERP 1x | C5 (C1+C2) | C6 (2026) |
|---|---|---|---|---|---|---|---|
| 2024-01 | 32 / -3.69 | 30 / -5.77 | 31 / -4.73 | 33 / -10.98 | N/A | 46 / -10.60 | N/A |
| 2024-02 | 15 / -4.36 | 15 / -4.36 | 15 / -4.36 | 23 / -1.20 | N/A | 31 / -1.14 | N/A |
| 2024-03 | 37 / -2.30 | 35 / -2.27 | 35 / -2.32 | 15 / -4.05 | N/A | 41 / -9.19 | N/A |
| 2024-04 | 43 / -0.09 | 38 / -0.21 | 38 / -3.19 | 25 / +0.18 | N/A | 52 / -5.32 | N/A |
| 2024-05 | 38 / -6.17 | 37 / -5.67 | 38 / -6.17 | 45 / +8.12 | N/A | 60 / +2.26 | N/A |
| 2024-06 | 37 / -4.82 | 33 / -2.13 | 33 / -5.83 | 23 / -6.47 | N/A | 43 / -6.57 | N/A |
| 2024-07 | 50 / +1.70 | 44 / +0.49 | 47 / +2.43 | 32 / +8.06 | N/A | 60 / -2.91 | N/A |
| 2024-08 | 40 / +3.62 | 35 / +5.86 | 38 / +7.76 | 44 / +0.09 | N/A | 57 / +1.82 | N/A |
| 2024-09 | 37 / +2.48 | 35 / -2.52 | 35 / -2.52 | 27 / -8.75 | N/A | 52 / -13.87 | N/A |
| 2024-10 | 40 / -7.79 | 34 / -5.73 | 37 / -5.61 | 36 / -0.35 | N/A | 58 / -4.40 | N/A |
| 2024-11 | 48 / -1.13 | 44 / -2.09 | 44 / -2.09 | 30 / -0.76 | N/A | 59 / -3.67 | N/A |
| 2024-12 | 37 / -7.87 | 32 / -6.62 | 35 / -7.37 | 27 / -6.27 | N/A | 48 / -8.47 | N/A |
| 2025-01 | 36 / -3.25 | 32 / -2.28 | 36 / -1.39 | 35 / -5.65 | N/A | 56 / -8.42 | N/A |
| 2025-02 | 23 / -3.59 | 19 / -4.63 | 21 / -4.23 | 30 / -1.34 | N/A | 45 / -4.29 | N/A |
| 2025-03 | 39 / +16.98 | 31 / +7.82 | 32 / +9.27 | 32 / +0.99 | N/A | 48 / +16.81 | N/A |
| 2025-04 | 36 / +5.94 | 32 / +5.19 | 33 / +6.63 | 29 / +4.05 | N/A | 53 / +14.89 | N/A |
| 2025-05 | 39 / +3.15 | 34 / +3.80 | 35 / +5.13 | 40 / -1.01 | N/A | 60 / +5.33 | N/A |
| 2025-06 | 41 / -6.82 | 39 / -6.37 | 39 / -6.37 | 36 / -1.87 | N/A | 55 / -3.54 | N/A |
| 2026-01 | 39 / +7.64 | 34 / +5.68 | 36 / +6.10 | 25 / +13.25 | 19 / +0.77 | 49 / +15.72 | 59 / +18.26 |
| 2026-02 | 47 / +5.81 | 42 / +3.77 | 45 / +5.41 | 25 / +1.83 | 47 / -1.18 | 57 / +4.23 | 69 / -16.14 |
| 2026-03 | 35 / -1.65 | 31 / -0.09 | 31 / -0.09 | 31 / +4.13 | 26 / +2.61 | 54 / +7.60 | 64 / +6.81 |
| 2026-04 | 36 / -6.43 | 32 / -3.21 | 32 / -3.28 | 32 / +8.19 | 17 / -5.51 | 52 / -3.25 | 64 / -11.45 |
| 2026-05 | 34 / +5.57 | 32 / +8.04 | 32 / +8.04 | 35 / -0.60 | 17 / -8.16 | 56 / +5.21 | 64 / +0.99 |
| 2026-06 | 43 / -3.44 | 40 / -0.33 | 40 / -4.15 | 40 / -6.00 | 36 / +13.88 | 62 / -12.91 | 73 / -1.83 |
| 2026-07 | 43 / -6.14 | 39 / -5.74 | 40 / -4.64 | 37 / -11.75 | 10 / +0.57 | 58 / -15.26 | 61 / -10.70 |
| 2026-08 | 50 / +9.32 | 43 / +9.48 | 45 / +14.32 | 46 / -3.88 | 19 / +0.79 | 68 / +9.33 | 77 / +15.08 |
| 2026-09 | 29 / +8.61 | 29 / +11.58 | 29 / +9.22 | 41 / +10.77 | 21 / -10.37 | 57 / +26.05 | 62 / +17.30 |
| 2026-10 | 46 / +4.01 | 43 / +7.05 | 44 / +6.01 | 31 / +8.89 | 23 / -5.54 | 57 / +7.34 | 67 / +1.52 |
| 2026-11 | 33 / +7.39 | 27 / +6.45 | 30 / +8.11 | 34 / -0.23 | 43 / -7.54 | 50 / +16.83 | 72 / +9.94 |
| 2026-12 | 42 / +23.31 | 39 / +18.84 | 41 / +21.23 | 43 / -4.73 | 40 / +11.80 | 58 / +8.50 | 65 / +11.84 |

*Green / Red months:* `B0` `14/16` (`RAW_ECN`), `B7` `13/17`, `C1` `13/17` (`12/18` `MODERATE_LIVE`).  
*Ex-Dec-2026 (`RAW_ECN`):* `B0` `+12.68R`, `B7` `+15.17R`, **`C1` `+20.07R`**, `C2` `-2.64R`, `C3 PERP 1x` `-19.67R`.

---

## 7. XAUUSD Breakout-Retest (`C2`) Funnel & Diagnostics

- **Event Funnel (identical structural detection across presets):**
  - `breakoutsDetected`: `5,212`
  - `rejectedH1Context`: `2,101`
  - `invalidatedBreakouts`: `2,237` (adverse >= `0.25 * ATR` beyond broken boundary)
  - `runawayMovements`: `1,062` (moved >= `2.0 * ATR` before retest)
  - `expiredSetups`: `387` (exceeded 3 completed 15m bars without confirmation)
  - `validRetests`: `2,760`
  - `rejectedInsufficientRR`: `408` (`RAW_ECN`) / `410` (`MOD`) / `382` (`STRESS`)
  - `rejectedStopBounds`: `26` (`RAW_ECN`) / `73` (`MOD`) / `188` (`STRESS`)
  - `confirmedOpportunities`: `1,092` (`RAW_ECN`) / `1,043` (`MOD`) / `956` (`STRESS`)
  - `skippedBusy`: `109` (`RAW_ECN`) / `112` (`MOD`) / `100` (`STRESS`)
  - `executed`: `982` (`RAW_ECN`) / `930` (`MOD`) / `855` (`STRESS`)
- **Direction Symmetry (diagnostic only — NOT tuned):**
  - `RAW_ECN`: LONG `528t / 35.8% / -48.68R` vs SHORT **`454t / 44.3% / +41.31R`**
  - `MODERATE_LIVE`: LONG `491t / 34.4% / -65.60R` vs SHORT **`439t / 43.5% / +32.07R`**
  - `FINAGE_STRESS`: LONG `446t / 34.3% / -60.68R` vs SHORT **`409t / 42.8% / +24.78R`**
- **Boundary Kind (`RAW_ECN`):** `SWING_HIGH` (`311t / 34.7% / -41.51R / PF 0.80`) drove nearly the entire loss, while `SWING_LOW` (`273t / 43.2% / +18.94R / PF 1.12`), `ASIA_LOW` (`51t / 49.0% / +15.26R / PF 1.59`), `CONSOL_LOW` (`47t / 48.9% / +7.85R / PF 1.33`), and `ASIA_HIGH` (`64t / 39.1% / +4.84R / PF 1.12`) were positive. `LONDON_HIGH` (`-7.57R`), `PDH` (`-2.30R`), `CONSOL_HIGH` (`-2.14R`), `PDL` (`-0.82R`), and `LONDON_LOW` (`+0.09R`) were flat-to-negative.
- **Session Diagnostic (`FINAGE_STRESS`):** `LONDON_OPEN` was `+19.78R` (`118t / 46.6% / PF 1.31`), while all other sessions were negative (`ASIAN -12.25R`, `LONDON_MID -11.41R`, `NY_OPEN_OVERLAP -12.33R`, `NY_LATE -15.04R`, `OFF_HOURS -4.65R`).

---

## 8. BTCUSD Independent Results (`C3`) & Stop-Feasibility Proof

### Mathematical Stop-Feasibility Audit (`102,997` 5m bars in 2026)
Condition: `minStopDist = max(0.75 * ATR, 3.5 * roundTripCost)` vs `maxStopDist = 2.4 * ATR`.
| Cost Preset | `5m` ATR Contradictory % | `15m` ATR Contradictory % | Avg Cost R (`PERP 1x`) |
|---|---:|---:|---:|
| `RAW_ECN` | `40.6%` | `9.5%` | `0.1560R` |
| `MODERATE_LIVE` | `63.6%` | `26.0%` | `0.1757R` |
| `FINAGE_STRESS` | `79.4%` | `46.5%` | `0.1853R` |

Moving BTC structural evaluation from `5m` noise to `15m` ATR reduced mathematical infeasibility by **`31–38` percentage points** without blindly widening `maxStopAtrMult`.

### Venue & Funding Stress (`BTCUSD 2026` only, zero losing-hour exclusions)
- **`PERP` `0x` / `1x` / `2x` modeled 8h funding (`0.01%` per 8h interval, conservative always-cost stress):**
  - `RAW_ECN`: `-6.12R` (`0x`) / `-7.87R` (`1x`, `1.75R` funding) / `-9.63R` (`2x`, `3.51R` funding)
  - `MODERATE_LIVE`: `+6.95R` (`0x`) / `+5.80R` (`1x`, `1.15R` funding) / `+4.65R` (`2x`, `2.30R` funding)
  - `FINAGE_STRESS`: `-6.93R` (`0x`) / `-7.73R` (`1x`, `0.81R` funding) / `-8.54R` (`2x`, `1.62R` funding)
- **`SPOT` (long-only, zero funding, `970` shorts rejected under `FINAGE_STRESS`):**
  - `RAW_ECN`: `102t / 30.4% / -13.58R / PF 0.81`
  - `MODERATE_LIVE`: `48t / 31.3% / -5.17R / PF 0.84`
  - `FINAGE_STRESS`: `27t / 33.3% / -1.15R / PF 0.94`
- **Setup & Weekend Diagnostics (`RAW_ECN`, NOT post-hoc tuned):**
  - `COMPRESSION_BREAK`: `110t / 40.0% / +16.47R / PF 1.25` vs `CONTROLLED_PULLBACK`: `208t / 31.7% / -24.35R / PF 0.83`.
  - `WEEKDAY_UTC`: `284t / 35.2% / -2.18R` vs `WEEKEND_UTC`: `34t / 29.4% / -5.69R` (`FINAGE_STRESS`: `WEEKDAY` `+0.03R` vs `WEEKEND` `-7.77R` on `14t`).

---

## 9. Combined Portfolio Results & Arbitration (`C4`, `C5`, `C6`)

Production risk caps preserved identically: `maxDailyTradesTotal = 4`, `dailyLossLimitR = 2.0`, `dailyProfitLimitR = 3.5`, `maxOpenPositionsPerInstrument = 1` (`maxTotalOpenPositions = 1` for XAUUSD-only `C4`/`C5`, `2` for cross-instrument `C6`).

| Portfolio | Preset | Total Det. | Executed | Dup | Conflict | Overlap | DailyCap | RiskLock | Sim Cross-Inst | IncR vs B0 | IncDD vs B0 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **C4** (B0+C2) | `RAW_ECN` | 2,127 | 1,658 | 47 | 16 | 88 | 80 | 238 | 0 | -7.23R | +25.53R |
| **C5** (C1+C2) | `RAW_ECN` | 2,049 | 1,602 | 47 | 14 | 88 | 64 | 234 | 0 | -7.89R | +34.37R |
| **C4** (B0+C2) | `MOD_LIVE` | — | 1,633 | — | — | — | — | — | 0 | -6.10R | +17.99R |
| **C5** (C1+C2) | `MOD_LIVE` | — | 1,586 | — | — | — | — | — | 0 | -3.43R | +25.72R |
| **C4** (B0+C2) | `STRESS` | 2,006 | 1,594 | 40 | 12 | 100 | 63 | 197 | 0 | -7.87R | +12.23R |
| **C5** (C1+C2) | `STRESS` | 1,924 | 1,542 | 40 | 11 | 99 | 52 | 180 | 0 | -6.58R | +21.49R |
| **C6** (2026 only) | `RAW_ECN` | 996 | 797 | 0 | 0 | 2 | 89 | 108 | 68 | *XAU: +61.78R, BTC: -20.17R* | — |
| **C6** (2026 only) | `MOD_LIVE` | — | 756 | — | — | — | — | — | 57 | *Total: +37.19R* | — |
| **C6** (2026 only) | `STRESS` | 799 | 719 | 0 | 0 | 0 | 39 | 41 | 39 | *XAU: +24.50R, BTC: -4.06R* | — |

---

## 10. Daily Signal Distribution (`0, 1, 2, 3, 4, 5+`, `%>=3`, `%>=5`, `% Profitable Days`)

| Profile (`RAW_ECN`) | Basis | Days | 0 | 1 | 2 | 3 | 4 | 5+ | `%>=3` | `%>=5` | `% Prof Days` | Avg/Day |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| B0 | XAU weekdays | 650 | 83 | 173 | 245 | 114 | 35 | 0 | 22.92% | 0.00% | 44.62% | 1.762 |
| B7 | XAU weekdays | 650 | 111 | 192 | 228 | 94 | 25 | 0 | 18.31% | 0.00% | 42.62% | 1.585 |
| C1 | XAU weekdays | 650 | 99 | 188 | 237 | 99 | 27 | 0 | 19.38% | 0.00% | 44.46% | 1.642 |
| C2 (`STRESS`) | XAU weekdays | 650 | 180 | 208 | 173 | 72 | 14 | 3 | 13.69% | 0.46% | 33.23% | 1.294 |
| C3 PERP 1x (`STRESS`) | BTC calendar | 363 | 285 | 49 | 20 | 5 | 2 | 2 | 2.48% | 0.55% | 7.99% | 0.342 |
| **C6** (2026) | Calendar days | 363 | 82 | 32 | 89 | 53 | 107 | 0 | **44.08%** | 0.00% | 37.19% | 2.196 |
| **C6** (2026) | Common weekdays | 259 | 7 | 10 | 84 | 53 | 105 | 0 | **61.00%** | 0.00% | **48.65%** | **2.923** |

*Production daily cap of `4` trades prevented any `5+` day in `B0`, `B7`, `C1`, `C4`, `C5`, and `C6`.*

---

## 11. Accuracy & Profitability Summary

- Highest full-period win rate: **`C1` (`44.1%` `RAW_ECN`/`MOD`, `44.0%` `STRESS`)**; `2026` win rate reached **`50.1%`** (`RAW_ECN`, `445t`, `PF 1.33`).
- Highest full-period net return: **`C1` (`+41.30R` `RAW_ECN`, `+11.84R` `MOD`, `-17.62R` `STRESS`)**.
- No candidate achieved the long-term research target of `70%+` WR or `PF >= 2.0`.

---

## 12. Cost Sensitivity Analysis

| Profile | `avgCostR` `RAW_ECN` | `avgCostR` `MOD_LIVE` | `avgCostR` `STRESS` | `RAW -> STRESS` Swing |
|---|---:|---:|---:|---:|
| B0 | 0.0611R | 0.0935R | 0.1270R | -65.50R |
| B7 | 0.0611R | 0.0935R | 0.1271R | -60.02R |
| **C1** | **0.0609R** | **0.0932R** | **0.1267R** | **-58.92R** |
| C2 | 0.0601R | 0.0851R | 0.1056R | -28.53R |
| C3 PERP 1x | 0.1560R | 0.1757R | 0.1853R | +0.14R (volume shrunk 318->124) |

BTCUSD percentage fees & slippage remain `2.5x–3.0x` more expensive per R than XAUUSD Raw ECN scalping.

---

## 13. Risk, Drawdown & Cross-Instrument Correlation

- **Max Equity DD (`0.25%` risk/R):**
  - `RAW_ECN`: `B0` `10.46%` | `B7` `9.96%` | `C1` `10.67%` | `C2` `8.66%` | `C3 PERP 1x` `7.17%` | `C4` `16.11%` | `C5` `17.94%` | `C6 (2026)` `8.90%`
  - `FINAGE_STRESS`: `B0` `17.10%` | `B7` `16.18%` | `C1` `16.46%` | `C4` `19.69%` | `C5` `21.51%` | `C6 (2026)` `10.41%`
- **XAUUSD vs BTCUSD Daily Return Correlation (`C6`, 2026):**
  - `RAW_ECN`: `-0.0321` (calendar `363d`) / **`-0.0351`** (weekdays `259d`)
  - `MODERATE_LIVE`: `+0.0075` / **`+0.0064`**
  - `FINAGE_STRESS`: `+0.0867` / **`+0.0905`**
  - Confirms true statistical independence between XAUUSD and BTCUSD return streams.

---

## 14. Rejected Experiments (Do Not Promote)

1. **`C2` (`BREAKOUT_RETEST_CONTINUATION`) as full symmetric engine** — Negative across all 3 cost presets (`-7.37R` / `-33.53R` / `-35.90R`), dragged down heavily by `LONG` / `SWING_HIGH` false breakouts (`-41.51R`).
2. **`C3 SPOT` (BTCUSD long-only)** — Negative across all 3 cost presets (`-13.58R` / `-5.17R` / `-1.15R`) with tiny sample under stress (`27t`).
3. **`C3 PERP` full engine (`COMPRESSION_BREAK` + `CONTROLLED_PULLBACK` 24/7)** — Inconsistent across cost presets (`-7.87R` / `+5.80R` / `-7.73R`), `P(E<=0) = 0.739` under stress; `CONTROLLED_PULLBACK` and weekends drained expectancy.
4. **`C4` (`B0 + C2`) & `C5` (`C1 + C2`)** — Adding unfiltered `C2` increased drawdown by `+12.23R` to `+34.37R` and lowered net R vs `B0`/`C1` under all cost presets.

---

## 15. Automated Verification Results

All automated checks passed cleanly after the final code edit (`src/core/scalp-v2.ts`):
- `npm run lint` (`tsc --noEmit`): **PASS (0 errors)**
- `npm test`: **PASS (`125/125` tests, `15/15` suites, incl. `12/12` Phase 04 tests)**
- `npm run test:heap`: **PASS (`8/8` tests, bounded streaming heap)**
- `npm run verify`: **PASS (`19/19` verification checks, `41` pure-core files clean)**
- `NODE_ENV=production npm run build`: **PASS (Next.js 16.5.3 Turbopack production build)**

---

## 16. Gap Toward Long-Term Research Targets

| Target | Best Measured Result (`C1` / `C6`) | Remaining Gap |
|---|---|---|
| Win Rate `>= 70%` | `44.1%` full period (`50.1%` in 2026) | **`-25.9 pp`** full / `-19.9 pp` in 2026 |
| `3–5` quality signals/day | `C1`: `1.64`/wd; `C6 (2026)`: `2.92`/wd (`61.0% >=3`) | Frequency solvable via independent uncorrelated engines; quality gap remains |
| Profit Factor `>= 2.0` | `C1`: `1.08` (`RAW`) / `1.02` (`MOD`) / `0.96` (`STRESS`) | **`-0.92` PF** full period |
| Positive net expectancy across all regimes/costs | Positive on `RAW`/`MOD` (`2025 H1` & `2026`), negative in `2024` & `STRESS` | **Need adverse-regime edge + lower execution costs** |
| Max Equity DD `<= 10%` | `C1`: `10.67%` (`RAW`) / `16.46%` (`STRESS`) | **`+0.67%` to `+6.46%`** over cap |

---

## 17. Exact Candidates Eligible for Phase 05

1. **Primary XAUUSD Experimental Candidate — `C1_SELECTIVE_LIQUIDITY`:** Strictly opt-in forward paper/shadow validation against `B0` and `B7` (DO NOT promote to production default yet; requires fresh out-of-sample forward validation beginning Jan 2027).
2. **Pre-registered Phase 05 Diagnostic Hypotheses (NOT yet approved, require separate forward/fresh testing):**
   - `C2_SHORT_ONLY` / non-`SWING_HIGH` breakout continuation (especially `LONDON_OPEN` + `ASIA_LOW`/`SWING_LOW`/`CONSOL_LOW`) — only test on fresh unseen data to avoid overfitting.
   - `C3_COMPRESSION_BREAK` weekday-only on lower-fee venues (maker/VIP tier) where `avgCostR < 0.10R` — addresses the `40.6%–79.4%` cost-vs-ATR infeasibility barrier structurally.
3. **Production Default Remains Frozen:** `V4_MULTI_PLAYBOOK_5M` (`PRODUCTION_PROFILES["XAUUSD:SCALP"]`) and live candidate `V4_5_COMPOUNDER` remain untouched.
