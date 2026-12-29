# Finage Desk — Complete Master System Documentation & Forensic Loss Analysis

- **Updated:** `2026-12-27`
- **Dataset:** `data/v42-2026-cache.sqlite` — **285,956 unique real Finage `XAUUSD` 1m bars**
  - **H1 (Jan–Apr 2026):** `2026-01-01..2026-04-30` (warmup from `2025-12-08`, `145,932` bars)
  - **H2 (Sep–Dec 2026):** `2026-09-01..2026-12-26` (warmup from `2026-08-08`, `140,024` bars)
  - **Active Trading Days:** `202` across 8 clean months (zero May–Aug gap leakage)
  - **Warmup Months Stored:** `2025-12` (`24,121` bars), `2026-08` (`22,596` bars)
- **Macro News Calendar:** `data/news-blackouts.json` — **32 verified 2026 Federal Reserve FOMC + BLS NFP/CPI events** (DST-adjusted UTC, `±30m` buffer, `FULL` coverage across all 12 months)
- **All-In Modeled Costs (at `$4,000/oz` XAUUSD, `MARKET`):** `FINAGE_STRESS = $0.57/oz` | `MODERATE_LIVE = $0.40/oz` | `RAW_ECN = $0.25/oz` (passive `LIMIT` lowers XAUUSD to `$0.47/oz` at stress)
- **Verification Status:** `49/49` unit tests PASS · `19/19` `npm run verify` PASS · `npx tsc --noEmit` PASS · `compile_applet` PASS · `lint_applet` PASS

---

## 1. Executive Summary

We built a pure, causal, event-driven Gold (`XAUUSD`) & `BTCUSD` trading desk and quantitative research suite with zero lookahead, conservative SL-first bar simulation, adverse open-gap fills, mandatory rollover/weekend flat-outs, multi-cost realism, verified 2026 macro news dates, and strict walk-forward promotion gates.

Across **8 full clean months of real 2026 XAUUSD 1m data (`285,956` bars)**:

| Engine / Module | Trades (ExOut) | WR% | Net R (`$0.57`) | PF | H1 (`Jan–Apr`) | H2 (`Sep–Dec`) | PosM/8 | MedStop$ | MedCostR | Status |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **`V4_MULTI_PLAYBOOK_5M`** | 377 | 48.8% | **+36.02R** | 1.19 | -2.68R / 0.97 | +38.70R / 1.43 | 5/8 | $7.58 | 0.072 | Active Default |
| **`C3b_GATES_DR88`** (`$0.57`) | 348 | 48.6% | **+36.46R** | 1.20 | -0.56R / 0.99 | +37.02R / 1.45 | 5/8 | $7.14 | 0.074 | Opt-In Frozen Baseline |
| **`C3b_GATES_DR88`** (`$0.40`) | 353 | 49.3% | **+42.80R** | 1.24 | +1.74R / 1.02 | +41.06R / 1.49 | 5/8 | $7.07 | 0.053 | Moderate Broker Ref |
| **`C3b_GATES_DR88`** (`$0.25`) | 354 | 49.2% | **+41.90R** | 1.23 | +2.06R / 1.02 | +39.84R / 1.47 | 5/8 | $7.00 | 0.035 | Raw ECN Ref |
| **`V5_MICRO_SCALP_1M`** (`$0.57`) | 64 | 50.0% | **+11.77R** | **1.39** | +15.15R / 2.26 | -3.38R / 0.82 | 5/8 | $3.58 | 0.120 | Experimental Lab |
| **`G_1H_PDL_OPP`** (Gautam 1H) | 30 | 40.0% | +0.71R | 1.04 | -0.74R / 0.87 | +1.45R / 1.14 | 2/8 | $26.66 | 0.021 | `QUARANTINE_RESEARCH` |
| **`G_1H_PDL_OPP_H1_STRICT`** | 9 | 55.6% | **+7.91R** | **3.19** | +1.82R / 4.02 | +6.09R / 3.03 | 4/8 | $18.42 | 0.030 | `QUARANTINE_RESEARCH` (N=9) |
| **`TP_Z05_2_00`** (Turning Pt) | 23 | 43.5% | +4.46R | 1.36 | +5.33R / 2.01 | -0.87R / 0.88 | 3/8 | $14.99 | 0.037 | `QUARANTINE_RESEARCH` |
| **`SG_5M_RCL_1_50_H1`** (StockGuru) | 189 | 39.4% | -7.68R | 0.93 | +4.33R / 1.08 | -12.01R / 0.80 | 2/8 | $7.08 | 0.077 | `QUARANTINE_RESEARCH` |

> **Important Note on `V4.4` (`+50.68R`, 300t) vs `V5.1` (`+36.46R`, 348t):** `docs/V4_4_DEEP_AUDIT_AND_ABLATION_REPORT.md` tested **7 months** (excluding April 2026) in separate monthly slices, while `V5.1` tested **8 months including April 2026 (`-9.31R` alone)** in 2 contiguous `H1`/`H2` blocks. Both numbers are 100% genuine.

---

## 2. Everything We Built (Complete System Architecture)

### 2.1 Core Architectural Principle: Pure Engine Separation
- Everything inside `src/core/` is **100% pure TypeScript** — zero Node, React, Next.js, SQLite, `fetch`, WebSocket, or `process.env` imports (enforced automatically by `npm run verify` check `[1/10]`).
- Exact same causal bar pipeline runs identically in **live streaming**, **full-range analysis**, **backtesting**, and **walk-forward ablation**.

### 2.2 Directory & Module Map

| Layer | Files | Purpose |
| :--- | :--- | :--- |
| **Pure Types & Cost Models** | `src/core/types.ts` | Canonical `Candle`, `TradeDossier`, `SignalPhysicsAudit`, `StrategyExperimentConfig`, `CostPreset` (`RAW_ECN`, `MODERATE_LIVE`, `FINAGE_STRESS`), `DEFAULT_COSTS`. |
| **Production & Opt-In Profiles** | `src/core/production-profiles.ts` | Frozen `PRODUCTION_PROFILES` (`XAUUSD:SCALP` = `V4_MULTI_PLAYBOOK_5M`, `SWING` = `V4_MULTI_PLAYBOOK_15M`), `resolveScalpProfile`, and strictly opt-in `OPT_IN_V44_PROFILES` (`C3B_GATES_DR88`, `V44_STRICT_WF`, `COMBO_V44`). |
| **Indicators & Regime** | `src/core/indicators.ts`, `src/core/regime-gate.ts`, `src/core/news-blackout.ts` | Wilder ATR, EMA, candle geometry, `estimateRoundTripCost`, XAU market-closed weekend/rollover detection, DST-aware news coverage & blackout gating. |
| **Simulation Physics** | `src/core/sim-helpers.ts`, `src/core/range-analyzer.ts`, `src/core/backtest-runner.ts`, `src/core/validation-splits.ts` | Closed-bar causal fills, zero same-bar fill+TP, SL-first conflict resolution, adverse gap-through-SL, `ROLLOVER_FLAT 20:30Z`, `WEEKEND_FLAT Fri 19:30Z`, `crossedOutage > 60m`, Wilson 95% CI, MaxDD R, embargoed 50/25/25 walk-forward splits. |
| **Primary ICT Engines** | `src/core/v4-playbook-engine.ts`, `src/core/v5-micro-engine.ts`, `src/core/scalp-v2.ts`, `src/core/sweep-trigger.ts` | `V4_MULTI_PLAYBOOK_5M` / `15M` (P1 Trend Value Pullback, P2 Session BOS, P3 Range Sweep Reversion), `V5_MICRO_SCALP_1M` (1H/15m/5m POI + 1m displacement BOS + passive `LIMIT_50_DISPLACEMENT` + `SPLIT_1_25_AND_3_0`), legacy `V1`/`V2`/`V3` preserved for comparison. |
| **V5.1 Pure Research Modules** | `src/core/strategies/sim-utils.ts`, `src/core/strategies/gautam-sweep.ts`, `src/core/strategies/gautam-turning-point.ts`, `src/core/strategies/research/stockguru-bb-rsi.ts` | Shared causal resampler, H1 EMA20/50 bias, confirmed pivots, US 08:30 ET DST macro guard, `simulateResearchTrade`, `combineTradeStreams` (sweep-line multi-slot combiner), Gautam PDH/PDL sweep reclaim (`1m/5m/15m/1h`), Gautam Turning Point `15m`, and **strictly quarantined** StockGuru `BB(20, 2.0) + Wilder RSI(14)`. |
| **Portfolio & Reports** | `src/core/portfolio-risk.ts`, `src/core/report-builder.ts` | Risk tiers (`getBaseRiskPctForTier`), `exOutagePortfolioSummary`, `byDealingRangeBucket`, retired-V1 warning banner, `opposingWallDistNetR` parity with `softMagnetWarning`. |
| **Data & Persistence** | `src/data/finage-rest.ts`, `src/data/finage-ws.ts`, `src/data/pilot-loader.ts`, `src/db/store.ts` | Dynamic `<= 5`-day Finage chunk planner, per-chunk cache-overwrite guard (`SKIPPED_GAPPIER_REFETCH`), canonical dedup/merge (zero fabricated bars), SQLite WAL persistence. |
| **CLI Research Suite** | `src/cli/fetch-v51-cache.ts`, `src/cli/ablate-v44.ts`, `src/cli/ablate-v5.ts`, `src/cli/ablate-v51.ts`, `scripts/verify-system.ts` | Builds the real 8-month SQLite cache, runs full walk-forward ablations, writes JSON/MD audit artifacts, and runs 19 automated system verification checks. |
| **Tests** | `tests/v51-gautam-stockguru.test.ts` + existing suites | `49/49` deterministic tests covering prefix invariance, weekend exclusion, DST macro windows, causal stop-break & split-TP/next-bar-BE physics, StockGuru quarantine, multi-slot concurrency/risk cap (incl. early-opening overlapping candidate regression), and frozen `V4`/`C3b` parity. |

### 2.3 Safety & Realism Guardrails Enforced Everywhere
- **Zero lookahead:** Resampling, H1 bias (`EMA20` vs `EMA50`), weekly zones, PDH/PDL, session highs/lows (`ASIA 00:00–06:30Z`, `LONDON 07:00–12:00Z`), swing pivots (`left=2, right=2` confirmed strictly at `bar[i+2].close`), and BB/RSI all use **strictly closed past bars**.
- **Conservative fills:** `STOP_BREAK` fills at `max(open, trigger)` (long) / `min(open, trigger)` (short). No same-bar fill→TP fantasy. Same-bar SL+TP always resolves **SL first**. Adverse open gap through SL fills at `bar.open`.
- **Mandatory flat exits:** Daily `ROLLOVER_FLAT` at `20:30 UTC`; Friday `WEEKEND_FLAT` at `19:30 UTC`.
- **Outage & gap accounting:** Missing eligible market-open bars `> 60m` flag `crossedOutage = true`; every report shows **both Raw and Ex-Outage** metrics.
- **Weekend contamination stripped:** Market-closed bars (e.g., Saturday outliers) are ignored before building Monday `PDH`/`PDL`.
- **US `08:30 ET` DST guard:** Correctly maps `08:25–08:45 ET` to `13:25–13:45 UTC` in EST and `12:25–12:45 UTC` in EDT.
- **Strict multi-slot combiner (`combineTradeStreams`):** Reserves base trades first, blocks duplicate same-direction same-level trades within `30m` & `0.25 ATR`, and uses a sweep-line interval peak check across each candidate's full `[fillTime, exitTime)` to guarantee `MaxOpen <= maxOpenPositions` and `PeakRisk <= maxCombinedRiskMult` (even when a candidate opens *before* a base trade).
- **Quarantine enforced by unit test:** `stockguru-bb-rsi.ts` lives under `src/core/strategies/research/`, has zero imports from `V4`/`C3b`/`V5`, and zero ICT core files reference `stockguru` or `bollinger`.

---

## 3. Complete `V5.1` 8-Month Real-Data Results

### 3.1 Matrix 0 — Frozen Baselines

| Config | Jan | Feb | Mar | Apr | Sep | Oct | Nov | Dec | Trades (W/L/BE) | Tr/Day | WR% | Wilson95 | NetR Raw | NetR ExOut | ExpR ExOut | PF Raw | PF ExOut | MaxDD R | H1 R/PF | H2 R/PF | PosM/8 | MedStop$ | MedCostR | CostBasis |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: | :---: | ---: | ---: | :---: |
| V4_MULTI_PLAYBOOK_5M | +12.02R | -5.75R | +1.04R | -9.99R | +0.44R | -1.04R | +14.97R | +24.33R | 377 (184/193/0) | 1.87 | 48.8% | 43.8–53.8% | +36.02R | +36.02R | +0.096R | 1.19 | 1.19 | 20.23R | -2.68R/0.97 | +38.70R/1.43 | 5/8 | $7.58 | 0.072 | $0.57 |
| C3b_GATES_DR88 | +9.64R | +1.37R | -2.26R | -9.31R | +0.40R | -3.07R | +10.44R | +29.25R | 348 (169/179/0) | 1.72 | 48.6% | 43.4–53.8% | +36.46R | +36.46R | +0.105R | 1.20 | 1.20 | 27.66R | -0.56R/0.99 | +37.02R/1.45 | 5/8 | $7.14 | 0.074 | $0.57 |
| V5_MICRO_SCALP_1M | +0.16R | +11.91R | +3.78R | -0.70R | -4.36R | -0.49R | +0.87R | +0.60R | 64 (32/32/0) | 0.32 | 50.0% | 38.1–61.9% | +11.77R | +11.77R | +0.184R | 1.39 | 1.39 | 7.40R | +15.15R/2.26 | -3.38R/0.82 | 5/8 | $3.58 | 0.120 | $0.57 |
| C3b_GATES_DR88 | +9.67R | +1.12R | -1.04R | -8.01R | +1.55R | -1.63R | +10.55R | +30.59R | 353 (174/179/0) | 1.75 | 49.3% | 44.1–54.5% | +42.80R | +42.80R | +0.121R | 1.24 | 1.24 | 23.81R | +1.74R/1.02 | +41.06R/1.49 | 5/8 | $7.07 | 0.053 | $0.40 |
| C3b_GATES_DR88 | +9.74R | +1.19R | -0.87R | -8.00R | +1.53R | -1.79R | +10.54R | +29.56R | 354 (174/180/0) | 1.75 | 49.2% | 44.0–54.3% | +41.90R | +41.90R | +0.118R | 1.23 | 1.23 | 23.81R | +2.06R/1.02 | +39.84R/1.47 | 5/8 | $7.00 | 0.035 | $0.25 |

### 3.2 Key Rows — Gautam Jha (`PDH/PDL`), Turning Point (`15m`), & StockGuru (`BB+RSI`)

*(Full 50+ row matrices are preserved in `docs/V5_1_GAUTAM_STOCKGURU_REPORT.md` and `data/audit/v51-ablation-results.json`.)*

| Config | Trades (W/L/BE) | WR% | NetR ExOut | ExpR | PF ExOut | MaxDD R | H1 R/PF | H2 R/PF | PosM/8 | MedStop$ | MedCostR | Cost |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `G_1M_PDL_3R_RAW` | 129 (32/96/1) | 24.8% | -0.01R | +0.000R | 1.00 | 20.00R | -2.01R/0.96 | +2.00R/1.04 | 5/8 | $4.43 | 0.120 | $0.57 |
| `G_1M_PDL_3R_RAW_025` | 129 (34/94/1) | 26.4% | +8.01R | +0.062R | 1.09 | 15.00R | -2.01R/0.96 | +10.02R/1.21 | 5/8 | $4.27 | 0.057 | $0.25 |
| `G_1M_SESS_2R_RAW` | 494 (165/328/1) | 33.4% | -2.47R | -0.005R | 0.99 | 29.83R | +5.36R/1.03 | -7.83R/0.95 | 3/8 | $4.56 | 0.117 | $0.57 |
| `G_5M_PDL_150` | 80 (25/55/0) | 31.3% | -17.62R | -0.220R | 0.68 | 29.50R | -3.62R/0.84 | -14.00R/0.56 | 3/8 | $8.51 | 0.065 | $0.57 |
| `G_5M_PDL_300` | 80 (14/65/1) | 17.5% | -35.36R | -0.442R | 0.46 | 44.86R | -13.48R/0.52 | -21.88R/0.41 | 2/8 | $8.51 | 0.065 | $0.57 |
| `G_5M_SESS_200_MIN18_025` | 227 (79/146/2) | 34.8% | +9.17R | +0.040R | 1.06 | 21.80R | -1.29R/0.98 | +10.46R/1.17 | 4/8 | $11.56 | 0.021 | $0.25 |
| `G_15M_PDL_300` | 69 (15/53/1) | 21.7% | -26.72R | -0.387R | 0.47 | 36.33R | -14.09R/0.34 | -12.63R/0.57 | 1/8 | $16.26 | 0.034 | $0.57 |
| `G_15M_SESS_150` | 243 (95/147/1) | 39.1% | -12.63R | -0.052R | 0.91 | 27.59R | -6.76R/0.90 | -5.87R/0.92 | 5/8 | $14.10 | 0.040 | $0.57 |
| `G_1H_PDL_OPP` | 30 (12/18/0) | 40.0% | +0.71R | +0.024R | 1.04 | 8.88R | -0.74R/0.87 | +1.45R/1.14 | 2/8 | $26.66 | 0.021 | $0.57 |
| **`G_1H_PDL_OPP_H1_STRICT`** | **9 (5/4/0)** | **55.6%** | **+7.91R** | **+0.879R** | **3.19** | **2.48R** | **+1.82R/4.02** | **+6.09R/3.03** | **4/8** | **$18.42** | **0.030** | **$0.57** |
| `TP_Z05_2_00` | 23 (10/13/0) | 43.5% | +4.46R | +0.194R | 1.36 | 4.54R | +5.33R/2.01 | -0.87R/0.88 | 3/8 | $14.99 | 0.037 | $0.57 |
| `TP_Z30_3_00` | 98 (17/80/0) | 17.5% | -43.00R | -0.443R | 0.45 | 43.48R | -17.70R/0.42 | -25.30R/0.47 | 2/8 | $13.66 | 0.041 | $0.57 |
| `SG_1M_RCL_1_00_NOH1` | 2030 (802/1228/0) | 39.5% | -426.33R | -0.210R | 0.65 | 431.34R | -144.27R/0.74 | -282.06R/0.58 | 1/8 | $2.49 | 0.203 | $0.57 |
| `SG_1M_BRK_1_00_NOH1` | 2889 (1309/1579/1) | 45.3% | -271.96R | -0.094R | 0.83 | 277.95R | -151.41R/0.81 | -120.55R/0.84 | 0/8 | $5.01 | 0.107 | $0.57 |
| `SG_5M_BRK_1_50_H1` | 327 (127/199/1) | 38.8% | -13.50R | -0.041R | 0.93 | 31.92R | -24.42R/0.77 | +10.92R/1.12 | 4/8 | $10.78 | 0.051 | $0.57 |
| `SG_5M_RCL_1_50_H1` | 189 (74/114/0) | 39.4% | -7.68R | -0.041R | 0.93 | 21.01R | +4.33R/1.08 | -12.01R/0.80 | 2/8 | $7.08 | 0.077 | $0.57 |
| `SG_5M_RCL_1_50_H1_025` | 189 (78/110/0) | 41.5% | +2.54R | +0.014R | 1.02 | 16.32R | +9.43R/1.18 | -6.88R/0.88 | 3/8 | $6.92 | 0.035 | $0.25 |

### 3.3 Matrix 4 — `V5.1_COMBINED` (Verified Zero Cap Breaches)

| Combined Config | Trades | WR% | NetR ExOut | PF | H1 R/PF | H2 R/PF | PosM/8 | BN N | BN WR% | BN NetR | MaxOpen Obs | PeakRisk Obs |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `C3b_PLUS_TOP_GAUTAM_1SLOT` (`$0.57`) | 365 | 47.7% | +35.03R | 1.18 | -3.29R/0.97 | +38.33R/1.43 | 4/8 | 17 | 29.4% | -1.43R | **1** | **1.00x** |
| `C3b_PLUS_TOP_GAUTAM_2SLOT_025R` (`$0.57`) | 377 | 47.7% | +36.08R | 1.20 | -1.30R/0.99 | +37.38R/1.44 | 5/8 | 17 | 29.4% | -0.36R | **2** | **1.25x** |
| `C3b_PLUS_TOP_GAUTAM_040_2SLOT` (`$0.40`) | 382 | 48.4% | +42.47R | 1.23 | +1.01R/1.01 | +41.46R/1.48 | 5/8 | 17 | 29.4% | -0.33R | **2** | **1.25x** |
| `C3b_PLUS_TOP_GAUTAM_025_2SLOT` (`$0.25`) | 383 | 48.3% | +41.61R | 1.23 | +1.34R/1.01 | +40.27R/1.47 | 5/8 | 17 | 29.4% | -0.30R | **2** | **1.25x** |
| `V5_PLUS_TOP_GAUTAM_2SLOT` (`$0.57`) | 94 | 46.8% | +11.95R | 1.35 | +14.96R/2.11 | -3.02R/0.86 | 4/8 | 25 | 36.0% | -0.33R | **2** | **1.25x** |
| `C3b_PLUS_GAUTAM_AND_TP_2SLOT` (`$0.57`) | 399 | 47.6% | +37.44R | 1.20 | +0.03R/1.00 | +37.41R/1.43 | 4/8 | 28 | 28.6% | -1.03R | **2** | **1.25x** |
| `C3b_PLUS_SG_QUARANTINED_2SLOT` (`$0.57`) | 513 | 45.5% | +34.49R | 1.17 | +0.47R/1.00 | +34.02R/1.35 | 4/8 | 143 | 38.0% | -2.51R | **2** | **1.25x** |

---

## 4. Deep Forensic Analysis — **EXACTLY WHY WE LOSE**

Every single number below comes directly from running **`C3b_GATES_DR88` (`348` real closed trades, `+36.46R`, `169W / 179L`)** and the `V5.1` strategies across the real `285,956`-bar 2026 dataset.

### Loss Cause #1 — **Two Missing Opt-In Flags Inside `C3b_GATES_DR88` Cost `-12.13R` Directly**
Inspecting `OPT_IN_V44_PROFILES.C3B_GATES_DR88.overrides` in `src/core/production-profiles.ts:382-402`:
- **`enabledPlaybooks` is `undefined`**, which silently lets **`SESSION_BOS_CONTINUATION` (P2)** trade!
  - `SESSION_BOS_CONTINUATION`: **18 trades, `4W / 14L` (`22.2% WR`), `-9.13R`, `PF 0.35`!**
  - Lost in **both** halves: **H1 `-2.48R` (`3W/6L`)** AND **H2 `-6.65R` (`1W/8L`, `11.1% WR`!)** — both LONG (`-3.53R`) and SHORT (`-5.60R`).
- **`enableNewsBlackout` is `undefined`**, so the verified 32-event 2026 FOMC/NFP/CPI calendar was **NOT blocking entries**!
  - Trades inside `±30m` of verified US CPI releases: **3 trades, `0W / 3L` (`0.0% WR`), `-3.00R`!**
- **Total silent config bleed: `-12.13R` (~33% of total net profit!).**

### Loss Cause #2 — **London Session Chop (`07:00–11:59 UTC`) & `NY_LATE` (`16:00–20:59 UTC`)**

| UTC Window | Trades | W / L | WR% | Net R | Exp R | PF | Diagnosis |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **`NY_CORE (12–15Z)`** | 112 | 64 / 48 | **57.1%** | **+31.44R** | **+0.281R** | **1.66** | **86% of total desk profit!** |
| **`ASIA (00–06Z)`** | 28 | 15 / 13 | **53.6%** | **+6.66R** | +0.238R | **1.51** | Clean directional moves |
| **`LONDON (07–11Z)`** | **188** | 82 / 106 | 43.6% | +0.97R | +0.005R | 1.01 | **54% of all trades, zero edge!** |
| **`NY_LATE (16–20Z)`** | 20 | 8 / 12 | 40.0% | **-2.61R** | -0.130R | **0.78** | Late-day fade / liquidity dry-up |

Gold in 2026 experienced heavy two-way stop-hunts during London pre-NY positioning (`07–11Z`). Over half the desk's risk budget was consumed there for `+0.97R` total.

### Loss Cause #3 — **April 2026 (`-9.31R`) Was Almost Entirely London Chop + Grade A**
April 2026 autopsy inside `C3b_GATES_DR88` (`39` trades, `-9.31R`):
- **By Hour:** `LONDON (07–11Z)` went **`24t, 5W/19L (20.8% WR), -12.75R`** vs **`NY_CORE (12–15Z)` `8t, 5W/3L (62.5% WR), +3.65R`** and `NY_LATE` `3t, +1.38R`.
- **By Grade:** **`Grade A` went `6t, 0W/6L (0.0% WR), -6.00R`**, `A+` went `29t, -6.03R`, and `B` went `4t, 3W/1L (+2.72R)`.
- **By Playbook:** `RANGE_SWEEP_REVERSION` `-4.85R`, `TREND_VALUE_PULLBACK` `-2.85R`, `SESSION_BOS_CONTINUATION` `-1.61R`.
- **By Direction:** `SHORT` `-7.95R` (`7W/17L`, `29.2% WR`), `LONG` `-1.36R` (`6W/9L`).

### Loss Cause #4 — **Entering Into Opposing Liquidity Walls (`softMagnetWarning`)**

| Path Clearance | Trades | W / L | WR% | Net R | Exp R | PF |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`CLEAN_PATH`** | 256 | 131 / 125 | **51.2%** | **+40.09R** | **+0.157R** | **1.32** |
| **`SOFT_MAGNET_WARN`** | 92 | 38 / 54 | **41.3%** | **-3.63R** | **-0.039R** | **0.93** |

When a signal fires directly into a nearby unmitigated HTF/session liquidity wall, price bounces off the wall into our SL before reaching `+1.25R`. Earlier in `V4.4` (7 months), tightening `hardOpposingWallDistNetR` (`0.65R`–`0.80R`) turned all 7 months positive (`PF 1.50–1.53`).

### Loss Cause #5 — **Grade `A` Scoring Defect (`-12.69R` Across 8 Months)**

| Grade | Trades | W / L | WR% | Net R | Exp R | PF |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`A`** | 47 | 15 / 32 | **31.9%** | **-12.69R** | **-0.270R** | **0.60** |
| **`A+`** | 278 | 138 / 140 | 49.6% | **+36.66R** | +0.132R | 1.26 |
| **`B`** | 23 | 16 / 7 | **69.6%** | **+12.49R** | **+0.543R** | **2.78** |

`Grade A` is inverted — in `V4.4` (`docs/V4_4_DEEP_AUDIT_AND_ABLATION_REPORT.md` Section 3), blocking `wall < 0.8R` + overextended `EMA20 > 1.45 ATR` transformed `Grade A` from **`-7.69R (PF 0.72)`** to **`+8.97R (PF 1.90)`** (`+16.66R` swing!).

### Loss Cause #6 — **H1 vs H2 Regime Flip & `LONG` Weakness**

| Half | Playbook / Dir | Trades | W / L | WR% | Net R |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **H1 (`Jan–Apr`)** | `TREND_VALUE_PULLBACK` | 78 | 30 / 48 | 38.5% | **-7.71R** |
| **H1 (`Jan–Apr`)** | `RANGE_SWEEP_REVERSION` | 85 | 43 / 42 | 50.6% | +9.63R |
| **H1 (`Jan–Apr`)** | `LONG` | 91 | 36 / 55 | 39.6% | **-9.86R** |
| **H1 (`Jan–Apr`)** | `SHORT` | 81 | 40 / 41 | 49.4% | +9.30R |
| **H2 (`Sep–Dec`)** | `TREND_VALUE_PULLBACK` | 95 | 54 / 41 | **56.8%** | **+29.23R** |
| **H2 (`Sep–Dec`)** | `RANGE_SWEEP_REVERSION` | 72 | 38 / 34 | 52.8% | +14.44R |
| **H2 (`Sep–Dec`)** | `LONG` | 79 | 40 / 39 | 50.6% | +13.04R |
| **H2 (`Sep–Dec`)** | `SHORT` | 97 | 53 / 44 | 54.6% | +23.98R |

Across all 8 months: **`SHORT` = `+33.28R` (`52.2% WR`, `PF 1.39`)** vs **`LONG` = `+3.18R` (`44.7% WR`, `PF 1.03`)**. In the violent H1 2026 rally/reversal regime (`$4,400 -> $5,150 -> $4,400`), chasing pullbacks long stopped out repeatedly.

### Loss Cause #7 — **Round-Trip Broker Cost Drag (`28.12R` Paid on `C3b`)**
- Under `FINAGE_STRESS ($0.57/oz)`, **`C3b` paid `28.12R` in transaction costs** across `348` trades (`0.081R/trade` mean).
- On `$5–$10` stops (`204` trades — our **biggest bucket**!), performance was only **`45.1% WR, +6.02R`** — vs `<$5` (`+15.72R`, `54.8% WR`) and `$10–$18` (`+13.24R`, `53.1% WR`).
- On `StockGuru 1m` (`$2.49` median stop), `MedCostR` exploded to **`0.203`** — spread literally took **20% of 1R on every single trade**, turning `2,030` trades into **`-426.33R`**!
- Moving `C3b` from `$0.57/oz` to `$0.40/oz` immediately recovers **`+6.34R`** (`+36.46R -> +42.80R`) and turns `H1` positive (`-0.56R -> +1.74R`).

### Loss Cause #8 — **Full-Loss Give-Backs (No Partial / No Profit Lock on Fixed `1.25R`)**
Out of **`179` losing trades** in `C3b_GATES_DR88`:
- **`35` losers (`19.6%`)** reached **`>= +0.75R` profit** before reversing to full `-1.00R` SL.
- **`20` losers (`11.2%`)** reached **`>= +1.00R` profit** before reversing to full `-1.00R` SL (`-20.0R` swung straight from near-TP to full loss!).

### Loss Cause #9 — **Why Gautam Jha (`5m/15m`) & Turning Point Lost Standalone**
- **Counter-trend HTF fights:** On `G_1H_PDL_OPP`, **`21` of `30` trades fought the causal `1H` EMA20/50 trend**! Filtering out opposing `1H` bias flipped it from **`+0.71R (PF 1.04)`** to **`+7.91R (PF 3.19)`** on the remaining `9` aligned trades.
- **Stop-break chasing after expansion:** On `5m` and `15m`, waiting for a strong reclaim candle AND entering on its high/low break puts the entry far from the sweep extreme — requiring `2R–3R` continuation (`G_5M_PDL_300`: `17.5% WR, -35.36R`; `G_15M_PDL_300`: `21.7% WR, -26.72R`).
- **Wide Turning Point zones (`±3.0%`):** `±3.0%` on `$4,500` gold is a `$135/oz` band — random noise, not a weekly level (`TP_Z30_3_00`: `-43.00R`, `PF 0.45`). Only the tight `±0.5%` zone with `2R` target showed gross promise (`TP_Z05_2_00`: `+4.46R`, `PF 1.36`).
- **Overlap hurts combined portfolios:** Even with zero cap violations, Gautam's non-overlapping brand-new trades went `29.4% WR (-1.43R)` against `C3b` because `C3b` already captures the best clean sweep-reclaim entries.

### Loss Cause #10 — **Why StockGuru (`BB + RSI`) Lost Almost Everywhere**
- **Indicator lag + extreme overtrading:** `1,366–2,889` trades on `1m` means buying extended volatility spikes right before mean-reversion (or fading runaway trends with tight `$2.49` stops into `0.203` costR).
- **No structural liquidity anchor:** Bollinger Bands know nothing about `PDH/PDL`, `ASIA/LONDON` sweeps, or opposing walls. Even on `5m` with `H1` trend alignment at `$0.57`, **all 12 `5m` configs lost money** (`-7.68R` to `-62.13R`). Only lowering costs to `$0.25` pushed `SG_5M_RCL_1_50_H1` barely above breakeven (`+2.54R`, `PF 1.02`, `H2 -6.88R`).

---

## 5. `MedCostR` Comparison Across All Timeframes (`FINAGE_STRESS $0.57/oz`)

| Config | Trades | MedStop$ | MedStopPct | MedCostR | NetR ExOut | PF ExOut | Spread Drag |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| `V4_MULTI_PLAYBOOK_5M` | 377 | $7.58 | 0.176% | 0.072 | +36.02R | 1.19 | OK (`<=0.12`) |
| `C3b_GATES_DR88` | 348 | $7.14 | 0.164% | 0.074 | +36.46R | 1.20 | OK (`<=0.12`) |
| `V5_MICRO_SCALP_1M` | 64 | $3.58 | 0.084% | 0.120 | +11.77R | 1.39 | Borderline (`LIMIT $0.47`) |
| `G_1M_PDL_3R_RAW` | 129 | $4.43 | 0.098% | 0.120 | -0.01R | 1.00 | Borderline |
| `G_5M_PDL_300` | 80 | $8.51 | 0.206% | 0.065 | -35.36R | 0.46 | OK (`<=0.12`) |
| `G_15M_PDL_300` | 69 | $16.26 | 0.384% | 0.034 | -26.72R | 0.47 | OK (`<=0.12`) |
| `G_1H_PDL_300` | 42 | $29.49 | 0.712% | 0.019 | -5.44R | 0.73 | OK (`<=0.12`) |
| `TP_Z05_2_00` | 23 | $14.99 | 0.330% | 0.037 | +4.46R | 1.36 | OK (`<=0.12`) |
| `SG_1M_RCL_1_00_NOH1` | 2030 | $2.49 | ~0.058% | **0.203** | **-426.33R** | 0.65 | **SEVERE SPREAD TRAP** |
| `SG_1M_BRK_1_50_NOH1` | 2413 | $5.05 | 0.116% | 0.106 | -201.16R | 0.87 | OK (`<=0.12`) |
| `SG_5M_BRK_1_50_NOH1` | 586 | $11.04 | 0.250% | 0.050 | -62.13R | 0.83 | OK (`<=0.12`) |

*(Note: Because 2026 Gold traded at `$4,000–$5,150/oz`, `1m` stops averaged `$4.43` instead of 2022–2024's `$1.30–$1.80`, making `G_1M` costR `0.120` instead of `0.44` — while `SG_1M_RCL` still hit `0.203`.)*

---

## 6. Promotion Gate Verdicts & Audit Fixes Completed

### 6.1 Promotion Gates (`V5.1`)
Criteria: `PF >= 1.35` ExOut at `$0.57` (or `>= 1.55` at `$0.25`), `H1 > 0` AND `H2 > 0`, `>= 5/8` positive months, April `>= -4.0R`, `MedCostR <= 0.12`.

- `G_1H_PDL_OPP` → **`QUARANTINE_RESEARCH`** (FAIL PF, H1, PosM)
- `G_1H_PDL_OPP_H1_STRICT` → **`QUARANTINE_RESEARCH`** (PASS PF `3.19`, H1 `+1.82R`, H2 `+6.09R`, Apr `+1.63R`, MedCostR `0.030`; FAIL PosM `4/8`, small `N=9`)
- `TP_Z05_2_00` → **`QUARANTINE_RESEARCH`** (PASS PF `1.36`, H1 `+5.33R`, Apr `-1.67R`, MedCostR `0.037`; FAIL H2 `-0.87R`, PosM `3/8`)
- `SG_5M_RCL_1_50_H1` → **`QUARANTINE_RESEARCH`** (FAIL PF `0.93`, H2 `-12.01R`, PosM `2/8`)

### 6.2 Key Bugs Caught & Fixed During Audits
1. **`combineTradeStreams` early-overlap bug (`src/core/strategies/sim-utils.ts`):** Candidates opening *before* a base trade and staying open into it bypassed `1SLOT`/`2SLOT` limits. Fixed by reserving base trades first and enforcing sweep-line peak concurrency & peak risk across each candidate's full `[fillTime, exitTime)`. Verified by regression test and `MaxOpen Obs` / `PeakRisk Obs` columns.
2. **Median rounding bug (`src/cli/ablate-v51.ts`):** Replaced 2-decimal `computeMedian` with exact unrounded `exactMedian` so `MedStopPct` and `MedCostR` print true precision (`0.176%`, `0.072`, `0.021`).
3. **`usedWeekDir` misleading name (`src/core/strategies/gautam-turning-point.ts`):** Renamed to `usedDayDir` to match per-UTC-day deduplication.
4. **Silent `V4 -> V1` warning, `opposingWallDistNetR` parity, cache-overwrite guard, `exOutagePortfolioSummary`, & 32-event verified 2026 macro news calendar:** All completed and verified in `V4.4`.

---

## 7. Prioritized Next Improvements (Ranked by Real R Impact)

1. **Fix the two missing flags in an opt-in `C3c` preset (never overwrite `V4`/`C3b`):** Explicitly set `enabledPlaybooks: ["TREND_VALUE_PULLBACK", "RANGE_SWEEP_REVERSION"]` (removes P2 `-9.13R`) and `enableNewsBlackout: true` (removes CPI `-3.00R`). Combined direct bleed eliminated: **`-12.13R`**.
2. **Block opposing liquidity walls (`hardOpposingWallDistNetR: 0.65–0.80`) & fix `Grade A` defect:** Targets `SOFT_MAGNET_WARN (-3.63R)` and `Grade A (-12.69R)`. Re-verify across all **8 months including April 2026**.
3. **Test `NY_CORE + ASIA` vs London (`07–11Z`) tightening out-of-sample:** Do NOT blindly delete London without a walk-forward check, but `LONDON` (`188t, +0.97R, Apr -12.75R`) is clearly the #1 drag on consistency and drawdown.
4. **Test partial/BE management for the `20` losers that hit `>= +1.00R` MFE first** (strictly next-bar BE, zero same-bar fantasy) and compare directly against `FIXED_1_25` across all 8 months.
5. **Continue paper-tracking `G_1H_PDL_OPP_H1_STRICT` forward** until `N >= 30` (it is the only `V5.1` module positive in both H1 and H2 at `$0.57` with `MedCostR 0.030`). Leave **StockGuru BB+RSI** quarantined and OFF.
6. **Keep broker execution cost near Raw ECN (`$0.25–$0.40/oz`):** Recovers `~+6R` over `8` months versus `$0.57/oz` stress assumptions.

---

## 8. Companion Reports & Data Artifacts

- `docs/V5_1_GAUTAM_STOCKGURU_REPORT.md` — Full 5-matrix `V5.1` tables (every row, all 25 columns)
- `data/audit/v51-ablation-results.json` — Machine-readable `V5.1` JSON results
- `docs/V4_4_DEEP_AUDIT_AND_ABLATION_REPORT.md` — Complete `V4.4` 7-month audit, Phase 0 fixes, & 32-row trade diff
- `data/audit/v44-ablation-results.json` — Machine-readable `V4.4` JSON results
- `data/v42-2026-cache.sqlite` — `285,956` real Finage `XAUUSD` 1m bars
- `data/news-blackouts.json` — `32` verified 2026 FOMC/NFP/CPI events
