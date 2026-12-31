# PHASE 01 — COMPLETE FORENSIC TRADING SYSTEM AUDIT (DIAGNOSTIC ONLY)

- **Audit Date:** `2026-12-30`
- **Mode:** **STRICTLY DIAGNOSTIC / READ-ONLY** — Zero edits made to `src/`, `tests/`, `data/`, UI, risk rules, execution rules, or production thresholds.
- **Reference Baseline Frozen:** `V4_5_COMPOUNDER` (`PHASE_01_BASELINE.json`, `70` source/config files SHA-256 hashed, `52` dataset/audit files fingerprinted).
- **Generated Deliverables:**
  - `PHASE_01_FORENSIC_AUDIT.md` (this report)
  - `PHASE_01_TRADE_ANALYSIS.csv` (`430` `V4_5_COMPOUNDER` trades across full `2026`, enriched with `C3b_GATES_DR88` / `CSV` / `Phase 1` forensic columns)
  - `PHASE_01_REJECTION_ANALYSIS.csv` (`17` audited gate/policy/cap/news rejection & paired-delta rows)
  - `PHASE_01_BASELINE.json` (hashes, fingerprints, configs, profiles, cost models, test status, trial registry)
  - `scripts/phase1-forensic-audit.ts` (isolated diagnostic generator)

---

## Executive Verdict

| Target Objective | Measured Baseline (`V4_5_COMPOUNDER`, `2026` 12M `RAW_ECN`) | Gap vs. Target | Honest Feasibility Assessment |
| :--- | :---: | :---: | :--- |
| **Win Rate `>= 70%`** | **`49.3%`** (`95%` Wilson `[44.6%–54.0%]`; DEV 8M `52.6%`, May–Aug `43.6%`) | **`-20.7 pts`** | **NOT feasible on current `1.25R–1.35R` structure without redesigning target/edge.** Even score `95–100` peaks at `58.3%–59.5%`. Only small sub-buckets hit `70%+` (`P3_RANGE_DR24_HIGH`: `71.4%`, `n=35`; `Grade B`: `70.0%`, `n=20`), far too thin alone. |
| **Signal Density `3–5 / day`** | **`1.67 / day`** (`430` trades / `257` weekdays; `0` days with `5+` trades; `maxDailyTrades=4`) | **`-1.33 to -3.33 / day`** | **Structurally capped today.** Requires both real `BTCUSD` history (second uncorrelated instrument) and genuinely independent playbooks — NOT loosening filters on XAU `5m`. |
| **Positive Net Expectancy** | **`+0.143R/trade`** weighted (`+61.61R`, `PF 1.32`, `P(Exp<=0)=0.35%` full 12M) | **MET** (fragile in summer: `+0.007R` May–Aug) | **MET on full 12M, barely breakeven in summer choppy regime (`May–Aug +1.14R`, `PF 1.02`).** |
| **Profit Factor `>= 2.0`** | **`1.32`** weighted (`1.30` unweighted; `DEV 8M`: `1.50`; `May–Aug`: `1.02`) | **`-0.68`** | **Major gap.** Best single robust sub-segment (`score 90–94`, `n=69–80`) reaches `PF 1.69–1.91`. |
| **Max Portfolio DD `<= 10%`** | **`15.65R`** (`DEV 8M`: `8.80R`; `May–Aug`: `12.38R`) | At **`0.50%`/trade = `7.83%`** (MET); at **`1.0%`/trade = `15.65%`** (EXCEEDED) | **Depends strictly on risk-per-trade.** At `0.50%` risk/R, `15.65R` = **`7.8%` DD** (`<= 10%`). At `1.0%`/trade, it exceeds `10%`. |

**Bottom line:** Current evidence proves a **real, cost-adjusted positive edge on XAUUSD (`+61.61R`, `PF 1.32` at `$0.25/oz`)**, NOT a `70% WR / PF 2.0 / 3–5 signals/day` system. Closing the gap requires **fixing 3 real simulation/parity bugs first**, **importing missing `2024`, `2025 H1`, and `BTCUSD` raw `1m` datasets**, and then **evaluating genuinely structural improvements** (not curve-fitting thresholds onto `2026`).

---

## 1. Existing System Architecture & What Actually Runs

### 1.1 Exact End-to-End Execution Pipeline (`Fetch & Analyze` Button)

1. **Market Data & Validation:** `DeskDashboard.tsx:477` → `POST /api/analyze` (`src/app/api/analyze/route.ts:12–205`) → `deskRuntime.analyze()` (`src/server/runtime.ts:340–746`) → `fetchMergedFinageRange(..., streamToStoreOnly: true)` (`src/data/finage-rest.ts:499–722`). Validates monotonic UTC bar-open timestamps, dedups, rejects HTTP 400/401/403/404 retries, caches per-day gaps (`SKIPPED_GAPPIER_REFETCH`), persists to SQLite `candles_cache` (`src/db/store.ts:255–272`). Warmup = `24d` (`SCALP`) / `10d` (`SWING`).
2. **Streaming & MTF Aggregation:** `store.iterateCandlesInRange()` (`stmt.iterate()` inside `try/finally`) → `analyzeStreamedCandlesStartToEnd()` (`src/core/range-analyzer.ts:629–1346`) → `StrategyEngine.onClosed1mCandle()` (`src/core/engine.ts:291–968`) → `MtfRingAggregator` (`src/core/ring-buffer.ts:107–194`). Strictly closed-bar HTF emission (`5m/15m/1h/4h/1d`) — **zero lookahead**.
3. **Layer 1 — Regime & Macro News:** `classifyExecutionRegime()` (`src/core/v4-playbook-engine.ts:175–260`) runs on **every closed `1m` bar** (`engine.ts:404–413`). Classifies `TREND_BULL`, `TREND_BEAR`, `CLEAN_RANGE`, or `UNTRADEABLE_NOISE`, checks XAU session window (`06:30–17:30Z`), weekend/Friday cutoff, and US macro blackout (`src/core/macro-calendar.ts`: 32 2026 + 5 Jan 2027 events; XAUUSD only).
4. **Layer 2 — Structure & Liquidity:** `MagnetMap` (`src/core/magnets.ts`: PDH/PDL, Asia/London/NY highs & lows, H4/D1 swings), `SessionVwapTracker`, rolling `ADR10`, daily level sweep counts, and `magnetLossStreaks`.
5. **Layer 3 — Setup Detection & Confirmation:** `evaluateV4MultiPlaybookSetup()` (`src/core/v4-playbook-engine.ts:995–2231`) runs on closed trigger TF (`5m` SCALP / `15m` SWING). Active playbooks in `V4_5_COMPOUNDER`: `TREND_VALUE_PULLBACK` (**P1**: sweep/FVG/wick pullback to EMA20) and `RANGE_SWEEP_REVERSION` (**P3**: sweep & reclaim of upper/lower magnet or DR24 boundary). **P2** (`SESSION_BOS_CONTINUATION`) and `P2_SESSION_BOS_RETEST` are disabled in `V4_5_COMPOUNDER` (enabled only in BTC/experimental profiles). Applies `hardOpposingWallDistNetR: 0.25` at fixed `FINAGE_STRESS` reference cost (`$0.57/oz`), stop bounds, and `MARKET_NEXT_OPEN` / `LIMIT` entry logic.
6. **Layer 3.5 — Confidence Scoring:** `scoreTradeConviction()` (`src/core/conviction.ts:64–380`): 6-pillar 100-point rubric (`MTF 30`, `Value Zone 20`, `Inducement 15`, `Candle/Entry 15`, `Target Realism 10`, `Psych/Regime 10`). Grades: `A+ >= 80`, `A >= 65`, `B >= 45`, `C < 45`. Safety Cap B triggers on counter-HTF, `netRR > 2.55`, `atrRatio > 1.65`, or non-CALM; `allowHighAtrExpansion` rescues `A+` (`score >= 80`, `1.65 < ATR <= 2.20`, `CALM`) at `0.75x` risk (`HIGH_VOL_A_PLUS`).
7. **Layer 4 — Risk, Execution & Exits:** `DeskPsychologyTracker` (`src/core/psychology-guard.ts`): `maxConsecutiveLosses=2`, `dailyMaxLossR=2.0`, `maxDailyTrades=4` (UI default; configurable `2/3/4`), `postLossCooldown=45m`, `postWinCooldown=15m`. Execution (`range-analyzer.ts:878–1187` & `sim-helpers.ts:399–699`): adverse embedded cost on fill, DST-exact `America/New_York` rollover flat (`16:30 ET` / Fri `15:30 ET`), SL evaluated strictly before TP1/TP, adverse open-gap fills.
8. **Approval & Reporting:** `store.applyAutoTriage()` runs **post-simulation** (`runtime.ts:649`), applying `AUTO_A_PLUS_PLUS_HIGH_ATR`! Reports via `report-builder.ts` (`md`/`json`/`csv`) and UI via `DeskDashboard.tsx` (`weightedApprovedSummary` = `0.75x` High-ATR × `MtdDrawdownLadder`).

### 1.2 Active vs. Inactive Strategies Inventory

| Strategy / Profile | Exists in Repo? | Status | Active Playbooks | Runs on `Fetch & Analyze`? |
| :--- | :---: | :--- | :--- | :---: |
| **`V4_5_COMPOUNDER`** | YES (`production-profiles.ts:606`) | `V4_VALIDATED` (Phase 3 finalist) | `P1` + `P3` (`5m`), `wall>=0.25R`, `A+` & High-ATR | **YES (UI default)** |
| `V4_MULTI_PLAYBOOK_5M` | YES (`production-profiles.ts:50`) | `V4_VALIDATED` (frozen baseline) | `P1` + `P3` (`5m`) | Only if selected **OR via `Scan Full Desk` / `/api/backtest`** |
| `V4_5_PHASE1_ACCURACY` / `A_PLUS_ONLY` | YES (`production-profiles.ts:524`) | Opt-in Phase 1 presets | `P1` + `P3` (`5m`), `wall>=0.25R` | Only if selected |
| `C3B_GATES_DR88` / `V44_STRICT_WF` / `COMBO_V44` | YES (`production-profiles.ts`) | Opt-in V4.4 presets | `P1` + `P3` (+ `P2_RETEST` in `COMBO_V44`) | Research / CLI only |
| `V4_5_ALL_WEATHER` | YES (`production-profiles.ts:624`) | **`RETIRED_OVERFIT_HOLDOUT`** | Same as `COMPOUNDER` + `0.18%` stop floor | Selectable (retired) |
| **`V4_7_ACCURACY_STRUCT`** | **NO** | **NOT FOUND IN REPO** | — | NO |
| **`V4_7_ACCURACY_SNIPER`** | **NO** | **NOT FOUND IN REPO** | — | NO |
| `BTCUSD:SCALP` / `BTCUSD:SWING` | YES (`production-profiles.ts:94,117`) | `EXPERIMENTAL_PAPER` | `SCALP`: `P1+P2`; `SWING`: `P2` | Only if `BTCUSD` selected (no historical BTC cache on disk) |
| `XAUUSD:SWING` (`V4_MULTI_PLAYBOOK_15M`) | YES (`production-profiles.ts:71`) | `CAUTIOUS_PAPER` | `P3` (`1h→15m`) | Only if `SWING` mode selected |
| `SWING_V5_RECOVERED` | YES (`production-profiles.ts:571`) | **`RETIRED_RESEARCH_ONLY`** | `1h→15m` sweep (`-12.81R` @ `$0.57`+swap) | Research only |
| `V4_1_MULTI_PLAYBOOK_5M`, `V5_MICRO_SCALP_1M`, `HIGH_WR_15M_*`, `SCALP_V2`, `EXTERNAL_SWEEP_V1` | YES | Legacy / Experimental / Retired | Various | Optional / legacy comparison |
| `gautam-sweep.ts`, `gautam-turning-point.ts`, `research/stockguru-bb-rsi.ts` | YES (`src/core/strategies/`) | `RESEARCH_EXPERIMENTAL` / Quarantined | Isolated research | NO (never mixed into core engine) |

---

## 2. Baseline Freeze & Test Suite Status

- **Version Control:** **NOT A GIT REPOSITORY** (`.git` absent) — full SHA-256 baseline recorded in **`PHASE_01_BASELINE.json`** across **`70` source/config files** and **`52` data/audit files**.
- **`npm run lint` (`tsc --noEmit`):** **PASS** (exit `0`).
- **`npm run verify` (`scripts/verify-system.ts`):** **PASS — `19/19` checks** in `73,941 ms`.
- **Unit Tests (default `npx tsx --test tests/*.test.ts src/lib/desk-run-utils.test.ts`):** **`80/81 PASS, 1 FAIL`**
  - Failure: `tests/phase1-accuracy-heap.test.ts:461` (`Expected Cycle 5 - Cycle 2 heap delta < 15 MB, got 20.78 MB`) because Node was invoked without `--expose-gc`.
- **Unit Tests (`node --expose-gc --import tsx --test tests/phase1-accuracy-heap.test.ts`):** **`8/8 PASS`** (`81/81` effective pass with GC enabled).

---

## 3. Dataset Availability & Reproduction Integrity

### What IS Present & Reproduced
| Dataset / Checkpoint | Period & Split | Trades | Exact Measured Performance |
| :--- | :--- | :---: | :--- |
| **`V4_5_COMPOUNDER` (`p3_12m_compounder_RAW_ECN.json`)** | Full 12M `2026` (`$0.25/oz` weighted) | **`430`** | `212W/217L/1BE`, **`49.3%` WR** `[44.6–54.0]`, **`+61.61R`**, **`PF 1.32`**, **`MaxDD 15.65R`** (`+64.10R` unweighted) |
| ↳ `DEV_8M` (`2026-01..04, 09..12`) | DEV split | `274` | `144W/129L/1BE`, **`52.6%` WR** `[46.6–58.4]`, **`+60.47R`**, **`PF 1.50`**, **`MaxDD 8.80R`** |
| ↳ `PREV_HOLDOUT_MAY_AUG` (`2026-05..08`, **already opened in Phase 3**) | Former holdout | `156` | `68W/88L/0BE`, **`43.6%` WR** `[36.0–51.4]`, **`+1.14R`**, **`PF 1.02`**, **`MaxDD 12.38R`** |
| `V4_MULTI_PLAYBOOK_5M` (`p3_12m_v4_legacy_RAW_ECN.json`) | Full 12M `2026` (`$0.25`) | `589` | `286W/303L`, `48.6%` WR, `+51.90R`, `PF 1.17`, `MaxDD 24.15R` |
| `V4_MULTI_PLAYBOOK_5M` (`phase1-ckpt`, `$0.57`) | DEV 8M `2026` (incl. Apr) | `377` | `184W/193L`, `48.8%` WR, `+36.02R`, `PF 1.19`, `MaxDD 20.23R` |
| `V4_5_PHASE1_A_PLUS_ONLY` (`phase1-ckpt`, `$0.57`) | DEV 8M `2026` (incl. Apr) | `272` | `141W/131L`, `51.8%` WR, `+43.96R`, `PF 1.34`, `MaxDD 12.52R` |
| `C3b_GATES_DR88` (`v44-parts/reconcile.json`, `$0.57`) | DEV 7M `2026` (ex-Apr) | `301` | `155W/146L`, `51.5%` WR, `+57.42R`, `PF 1.39`, `MaxDD 11.70R` |
| `V4_5_ALL_WEATHER` (`p3_12m_all_weather_RAW_ECN.json`) | Full 12M `2026` (`$0.25`) | `211` | `105W/105L/1BE`, `49.8%` WR, `+27.65R`, `PF 1.28`, `MaxDD 13.82R` (`-6.96R` May–Aug) |
| `1H_DONCHIAN_20` (`p3_12m_donchian20_RAW_ECN.json`) | Full 12M `2026` (`$0.25`) | `313` | `111W/202L`, `35.5%` WR, `+19.96R`, `PF 1.10`, `MaxDD 19.00R` *(note: Phase 3 MD Ex-Outage reported `308t / +15.96R` — checkpoint includes 5 extra raw rows)* |
| `SWING_V5_RECOVERED` (`B_SWING_RAW.json`) | DEV 8M `2026` (`$0.25`) | `30` | `6W/24L`, `20.0%` WR, `-9.53R`, `PF 0.61`, `MaxDD 15.88R` |

### Unavailable Datasets & Missing Evidence (Honestly Disclosed)
- **`data/v42-2026-cache.sqlite` (raw `1m` XAUUSD SQLite cache):** **ABSENT** in this workspace.
- **`2024` XAUUSD dataset:** **NOT PRESENT.**
- **`2025 H1` XAUUSD dataset:** **NOT PRESENT.**
- **`BTCUSD` historical `1m` dataset (`btcusd_1m.jsonl.gz` / SQLite):** **NOT PRESENT.**
- **`data/xauusd_1m.jsonl.gz`:** **NOT PRESENT.**
- **`FINAGE_API_KEY`:** Unset in `process.env` (`.env.local` exists locally; never read or printed).
- **Untouched holdout:** **`2026-05..08` was already opened in Phase 3** (`docs/PHASE3_BLIND_HOLDOUT_REPORT.md`); zero untouched holdout remains in the available `2026` files.
- **CSV Join Coverage (`PHASE_01_TRADE_ANALYSIS.csv`, `430` rows):** `185` trades matched rich `C3b_GATES_DR88` + CSV (`mfeR`, `maeR`, `ema20DistAtr`, `dealingRangePos`, `opposingWallDistNetR`, `bodyRatio`, `adrUsedPct`, `convictionScore`), `89` matched `Phase 1` checkpoints only (`setupGrade`, `convictionScore`, `playbookId`, `magnetKind`, `exitReason`), `156` (`May–Aug`) have `P3_COMPOUNDER_ONLY` fields (`UNKNOWN` for unavailable rich fields — zero fabrication).

---

## 4. Winning & Losing Trade Forensics

### 4.1 Cost Drag (`V4_5_COMPOUNDER`, 12M `RAW_ECN`, Unweighted)
- **Gross R (sum `netR + costR`):** **`+79.48R`**
- **Total Modeled Friction (`costR`):** **`-15.38R`** (`19.3%` of gross edge eaten even at `$0.25/oz` Raw ECN!)
- **Net Unweighted R:** **`+64.10R`** (Weighted: **`+61.61R`**)
- At `$0.57/oz` (`FINAGE_STRESS`), Phase 3 measured **`+40.34R`** (`-21.27R` worse than `$0.25/oz`!).

### 4.2 Measurable Failure Modes (`C3b_GATES_DR88`, `301` Rich Trades, 7M DEV ex-Apr)
| Diagnostic Dimension | Bucket | `n` | `W / L` | WR% (`95%` Wilson) | Net R | PF | MaxDD R |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Opposing Wall Distance** | **`< 0.25R`** | `32` | `13/19` | `40.6%` `[25.5–57.7]` | **`-2.09R`** | **`0.89`** | `12.87R` |
| | `0.25–0.50R` | `22` | `12/10` | `54.5%` `[34.7–73.1]` | `+6.25R` | `1.63` | `4.00R` |
| | **`0.50–0.80R`** | `20` | `5/15` | **`25.0%`** `[11.2–46.9]` | **`-8.50R`** | **`0.43`** | `10.54R` |
| | **`>= 0.80R`** | `203` | `111/92` | **`54.7%`** `[47.8–61.4]` | **`+53.90R`** | **`1.59`** | `11.00R` |
| | `NO_WALL` | `24` | `14/10` | `58.3%` `[38.8–75.5]` | `+7.85R` | `1.78` | `3.00R` |
| **EMA20 Extension** | `< 0 ATR` (discount pullback) | `133` | `72/61` | `54.1%` `[45.7–62.4]` | `+34.23R` | `1.56` | `8.75R` |
| | `0.0–0.6 ATR` | `60` | `32/28` | `53.3%` `[40.9–65.4]` | `+14.02R` | `1.50` | `8.53R` |
| | `0.6–1.2 ATR` | `80` | `42/38` | `52.5%` `[41.7–63.1]` | `+16.17R` | `1.42` | `8.98R` |
| | **`>= 1.2 ATR` (late chase)** | `28` | `9/19` | **`32.1%`** `[17.9–50.7]` | **`-7.00R`** | **`0.63`** | `8.54R` |
| **ADR Exhaustion** | `< 35%` | `128` | `64/64` | `50.0%` `[41.5–58.5]` | `+21.70R` | `1.34` | `8.84R` |
| | `35–60%` | `100` | `55/45` | `55.0%` `[45.2–64.4]` | `+25.75R` | `1.57` | `10.66R` |
| | **`60–80%`** | `65` | `30/35` | `46.2%` `[34.6–58.1]` | **`+3.87R`** | **`1.11`** | `10.60R` |
| | `>= 80%` (tiny `n`) | `8` | `6/2` | `75.0%` `[40.9–92.8]` | `+6.10R` | `4.05` | `1.00R` |
| **Magnet / Trigger** | **`P3_RANGE_DR24_HIGH`** | `35` | `25/10` | **`71.4%`** `[55.0–83.7]` | **`+27.28R`** | **`3.73`** | `2.00R` |
| | `P1_SWEEP_EMA20_PULLBACK` | `69` | `37/32` | `53.6%` `[42.0–64.9]` | `+16.91R` | `1.53` | `6.65R` |
| | `P1_FVG_EMA20_PULLBACK` | `67` | `33/34` | `49.3%` `[37.6–60.9]` | `+9.43R` | `1.28` | `9.83R` |
| | `P3_RANGE_DR24_LOW` | `51` | `24/27` | **`47.1%`** `[34.0–60.5]` | **`+2.68R`** | **`1.10`** | `12.50R` |
| | `P1_WICK_EMA20_PULLBACK` | `15` | `7/8` | `46.7%` `[24.8–69.9]` | `+1.16R` | `1.15` | `3.61R` |
| | `P3_RANGE_LONDON_HIGH` | `14` | `6/8` | **`42.9%`** `[21.4–67.4]` | **`-0.45R`** | **`0.94`** | `4.68R` |
| | **`P2_SCALP_SESSION_BOS`** | `12` | `2/10` | **`16.7%`** `[4.7–44.8]` | **`-7.53R`** | **`0.25`** | `8.87R` |
| | `P3_RANGE_PDH` | `3` | `0/3` | `0.0%` `[0.0–56.1]` | `-3.00R` | `0.00` | `3.00R` |
| **Repeat Entries (`V4_5_COMPOUNDER`, 12M)** | First trade of day/dir | `314` | `148/165/1` | `47.1%` | `+32.12R` | `1.22` | `16.97R` |
| | Repeat same-dir `<= 4h` | `116` | `64/52` | **`55.2%`** | **`+29.49R`** | **`1.65`** | **`5.26R`** |

*(Key insight: **repeat same-direction trades within 4h actually OUTPERFORM first trades** — `+29.49R`, `PF 1.65`, `55.2%` WR vs `47.1%` WR! Do NOT blindly block repeat momentum entries without re-testing.)*

---

## 5. Stop-Loss Forensics (`C3b_GATES_DR88`, `301` Trades / `146` Losses)

| Diagnostic Metric | Count | % of Losses (or Wins) | Notes |
| :--- | :---: | :---: | :--- |
| **Moved favorably `>= 0.25R` before SL** | `78 / 146` | **`53.4%`** | Median losing trade `MFE = 0.31R`. |
| **Moved favorably `>= 0.50R` before SL** | `50 / 146` | **`34.2%`** | Over 1 in 3 losers reached `+0.50R` first. |
| **Moved favorably `>= 0.75R` before SL** | `25 / 146` | **`17.1%`** | Meaningful near-miss reversal population. |
| **Moved favorably `>= 1.00R` before SL** | `16 / 146` | **`11.0%`** | Hit `+1.0R` before reversing to full `-1.0R` SL. |
| **Fast stop-outs (`<= 10 min`)** | `30 / 146` | **`20.5%`** | `63 / 146` (**`43.2%`**) stopped within `20 min`; median loss hold `25m` vs win hold `32m`. |
| **Winning trades enduring deep heat (`MAE >= 0.50R`)** | `56 / 155` | **`36.1%`** | `16` winners (`10.3%`) took `>= 0.75R` MAE; `8` (`5.2%`) took `>= 0.90R` MAE. Tightening SL blindly kills real winners! |
| **Losses entering extended (`EMA20 > 1.25 ATR`)** | `15 / 146` | **`10.3%`** | Extension bucket `>= 1.2 ATR` has `PF 0.63` (`-7.00R`). |
| **Losses near opposing wall `< 0.80R`** | `44 / 146` | **`30.1%`** | `<0.25R`: `19` losses (`-2.09R`); `<0.50R`: `29` losses; `<0.80R`: `44` losses. |
| **Post-exit "SL hit before price later reached TP"** | **`UNKNOWN`** | **`UNKNOWN`** | **`UNKNOWN_NO_RAW_1M_BARS`:** `data/v42-2026-cache.sqlite` is absent, so post-exit bars cannot be inspected without inventing trajectories. |

---

## 6. Missed Opportunity & Rejection Audit (`PHASE_01_REJECTION_ANALYSIS.csv`)

1. **Engine Gate Counts (`C3b_GATES_DR88`, 7M DEV ex-Apr — `504` recorded blocks vs `301` filled trades):**
   - `BLOCKED_BY_PSYCHOLOGY_GUARD`: **`314`** (`62.3%` of all engine blocks — tilt lock, daily loss, daily cap, cooldowns, ADR/extension/Friday guards).
   - `REJECTED_STOP_TOO_WIDE`: **`108`** (`21.4%`).
   - `REJECTED_SETUP_QUALITY_GATE`: **`61`** (`12.1%`).
   - `REJECTED_BLOCKED_BY_OPPOSING_MAGNET`: **`21`** (`4.2%`).
   - *Limitation:* Raw `1m` bars are absent, so independent hypothetical outcomes of those `504` blocked setups are marked `COUNT_ONLY_NO_RAW_1M_BARS` (zero fabricated R).
2. **Policy / Grade A Attribution (Exact Paired Evidence — `v44-ablation-results.json`):**
   - `SPLIT60_A+A` blocked **`33`** (`B`/`C`); `SPLIT60_A+_ONLY` blocked **`114`** (`A`/`B`/`C`).
   - All **42 Grade A trades** lost money: `15W/27L` (**`35.7%` WR**, **`-7.69R`**, **`PF 0.72`**) — dropping Grade A saved **`+7.69R`**.
   - Keeping only Grade A trades with `wall >= 0.80R` & `EMA <= 1.45 ATR` left `25` trades: `15W/10L` (**`60.0%` WR**, **`+8.97R`**, **`PF 1.90`**).
3. **Phase 5 Daily Cap & Macro News Blackout Counterfactual (`V4_5_COMPOUNDER`, 12M `RAW_ECN`, zero slot-backfill):**
   - `CAP4_NEWS_ON`: blocked **`2`** CPI trades (`0W/2L`, **`-2.00R`**) → portfolio improved `+61.61R → +63.61R` (`PF 1.34`).
   - `CAP3_NEWS_OFF`: blocked **`10`** trades (`3W/7L`, `30.0%` WR, **`-3.14R`**) → portfolio improved **`+61.61R → +63.50R`** (`MaxDD 15.65R → 13.98R`).
   - `CAP3_NEWS_ON`: blocked **`12`** trades (`3W/9L`, `25.0%` WR, **`-5.14R`**) → **`+65.50R`**, `PF 1.36`, `MaxDD 13.98R`, `Calmar 4.69`.
   - `CAP2_NEWS_ON`: blocked **`71`** trades (`35W/35L/1BE`, `49.3%` WR, **`+8.86R`**) → **HURT portfolio** (`+61.61R → +51.07R`).
4. **Confirmed Bug Contaminating Rejections (`HIGH`):** `autoApprovePolicy` runs **post-simulation** (`range-analyzer.ts:978, 1031–1046, 1122–1187`, `ablate-phase3.ts:401`). Ignored `PENDING` Grade A/B trades mutate `tradesToday`, `dailyPnlR`, `consecutiveLosses`, cooldowns, and mark later `A+` setups as `SKIPPED_WHILE_BUSY`.

---

## 7. Confidence Score Calibration (IS Higher Score Truly Better?)

| Score Band | `C3b_GATES_DR88` (7M ex-Apr, `n=301`) | `V4_MULTI_PLAYBOOK_5M` (8M DEV, `n=377`) | `V4_5_A_PLUS` (8M DEV, `n=272`) |
| :--- | :--- | :--- | :--- |
| **`< 60`** | `6t` (`83.3%` WR, `+5.14R`, `PF 6.14`) *tiny `n`* | `11t` (`54.5%` WR, `+2.23R`, `PF 1.45`) *tiny `n`* | `0t` |
| **`60–69`** | `15t` (`53.3%` WR, `+2.27R`, `PF 1.32`) | `29t` (`48.3%` WR, `+2.54R`, `PF 1.17`) | `0t` |
| **`70–79`** | **`38t` (`36.8%` WR, `-5.66R`, `PF 0.76`)** | **`57t` (`31.6%` WR, `-16.55R`, `PF 0.58`)** | `0t` |
| **`80–89`** | **`142t` (`50.0%` WR, `+25.10R`, `PF 1.35`, DD `11.66R`)** | **`165t` (`46.7%` WR, `+7.53R`, `PF 1.09`, DD `26.08R`)** | **`156t` (`47.4%` WR, `+9.20R`, `PF 1.11`, DD `16.84R`)** |
| **`90–94`** | **`69t` (`59.4%` WR, `+25.61R`, `PF 1.91`, DD `5.77R`)** | **`78t` (`60.3%` WR, `+27.84R`, `PF 1.90`, DD `5.76R`)** | **`80t` (`57.5%` WR, `+23.58R`, `PF 1.69`, DD `5.76R`)** |
| **`95–100`** | `31t` (`51.6%` WR, `+4.95R`, `PF 1.33`, DD `6.53R`) | **`37t` (`59.5%` WR, `+12.43R`, `PF 1.83`, DD `3.00R`)** | **`36t` (`58.3%` WR, `+11.18R`, `PF 1.75`, DD `3.77R`)** |

**Calibration Verdict — NON-MONOTONIC (Inverted Middle Trap!):**
- **`70–79` is a massive poison hole** (`31.6%–36.8%` WR, `-16.55R` in V4, `PF 0.58`) — worse than **`< 60` / `60–69`**! Why? Because `Grade B` (often **capped down** solely for `ATR > 1.65x`, NOT bad setup quality!) went **`21W/11L` (`65.6%` WR, `+15.16R`, `PF 2.38`)** in V4 and **`14W/6L` (`70.0%` WR, `+11.27R`, `PF 2.88`)** in `C3b`!
- **`90–100` genuinely dominates `80–89`:** Across `V4_5_A_PLUS`, `90–100` (`n=116`) delivered **`57.8%` WR, `+34.76R`, `PF ~1.71`**, while `80–89` (`n=156`) delivered only **`47.4%` WR, `+9.20R`, `PF 1.11`, `MaxDD 16.84R`**!

---

## 8. Signal Frequency Analysis (`V4_5_COMPOUNDER`, All `257` Eligible Weekdays of `2026`)

| Daily Count | Days | % of All `257` Weekdays |
| :---: | :---: | :---: |
| **`0` signals/day** | **`41`** | **`16.0%`** |
| **`1` signal/day** | `73` | `28.4%` |
| **`2` signals/day** | `82` | `31.9%` |
| **`3` signals/day** | `51` | `19.8%` |
| **`4` signals/day** | `10` | `3.9%` |
| **`5+` signals/day** | **`0`** | **`0.0%`** |

- **Closed trades/day:** **`1.67`** (`430 / 257`). *(Raw setups/day and pre-policy confirmed/approved counts across full 12M require the missing raw `1m` SQLite cache; `C3b` recorded `301` filled + `504` blocked = `~805` evaluated triggers over 7M DEV ≈ `~5.3/day` raw candidates before gating.)*
- **Reconciling `maxDailyTrades = 4` vs. `3–5/day` target:** Even with `maxDailyTrades = 4`, **`5+` occurs `0%` of the time** and `4` occurs only **`3.9%`** (`10` days). `V4_5_COMPOUNDER` hits `3–4` signals/day on only **`23.7%`** of weekdays — so raising `cap` to `5+` alone will NOT deliver `3–5/day`. Reaching `3–5/day` safely requires **adding BTCUSD** (uncorrelated 24/7 venue) after importing real BTC history.

---

## 9. Market Condition Breakdown

| Slice | Dataset | `n` | `W / L / BE` | WR% | Net R | PF | MaxDD R |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Direction: `LONG`** | `COMPOUNDER` 12M | `208` | `98/109/1` | `47.1%` | `+22.57R` | `1.23` | `15.27R` |
| **Direction: `SHORT`** | `COMPOUNDER` 12M | `222` | `114/108/0` | **`51.4%`** | **`+39.03R`** | **`1.42`** | `12.22R` |
| **Session: `LONDON_OPEN` (`07:00–09:29Z`)** | `COMPOUNDER` 12M | `131` | `71/60` | **`54.2%`** | **`+32.92R`** | **`1.62`** | `8.31R` |
| **Session: `NY_OPEN_OVERLAP` (`12:30–15:29Z`)** | `COMPOUNDER` 12M | `105` | `53/52` | `50.5%` | `+15.18R` | `1.32` | `11.52R` |
| **Session: `ASIAN` (`06:30–06:59Z`)** | `COMPOUNDER` 12M | `38` | `20/18` | `52.6%` | `+9.02R` | `1.55` | `3.00R` |
| **Session: `LONDON_MID` (`09:30–12:29Z`)** | `COMPOUNDER` 12M | `123` | `55/68` | **`44.7%`** | `+5.65R` | **`1.10`** | `7.99R` |
| **Session: `NY_LATE` (`15:30–17:29Z`)** | `COMPOUNDER` 12M | `33` | `13/19/1` | **`39.4%`** | **`-1.15R`** | **`0.93`** | `4.29R` |
| **ATR `< 0.90x`** | `COMPOUNDER` 12M | `73` | `35/38` | `47.9%` | `+8.66R` | `1.25` | `6.03R` |
| **ATR `0.90–1.30x`** | `COMPOUNDER` 12M | `326` | `162/164` | `49.7%` | `+51.15R` | `1.35` | `15.06R` |
| **ATR `1.30–1.65x`** | `COMPOUNDER` 12M | `25` | `10/14/1` | **`40.0%`** | **`-1.65R`** | **`0.86`** | `6.36R` |
| **ATR `> 1.65x` (`HIGH_VOL_A_PLUS`)** | `COMPOUNDER` 12M | `6` | `5/1` | `83.3%` | `+3.46R` | `5.61` | `0.75R` *(tiny `n`)* |
| **Stop% `< 0.10%`** | `COMPOUNDER` 12M | `36` | `21/15` | `58.3%` | `+13.54R` | `2.04` | `4.00R` |
| **Stop% `0.10–0.14%`** | `COMPOUNDER` 12M | `121` | `61/60` | `50.4%` | `+21.49R` | `1.41` | `12.85R` |
| **Stop% `0.14–0.18%`** | `COMPOUNDER` 12M | `107` | `47/60` | **`43.9%`** | `+5.44R` | **`1.10`** | `11.35R` |
| **Stop% `0.18–0.25%`** | `COMPOUNDER` 12M | `98` | `52/46` | `53.1%` | `+18.04R` | `1.44` | `5.44R` |
| **Stop% `>= 0.25%`** | `COMPOUNDER` 12M | `68` | `31/36/1` | `45.6%` | `+3.10R` | `1.10` | `10.99R` |
| **Playbook: `P1` (`TREND_VALUE_PULLBACK`)** | `C3b` 7M / `V4` 8M | `151` / `203` | `77/74` / `97/106` | `51.0%` / `47.8%` | `+27.50R` / `+13.85R` | `1.37` / `1.13` | `13.24R` / `22.02R` |
| **Playbook: `P3` (`RANGE_SWEEP_REVERSION`)** | `C3b` 7M / `V4` 8M | `138` / `174` | `76/62` / `87/87` | **`55.1%` / `50.0%`** | **`+37.44R` / `+22.17R`** | **`1.60` / `1.25`** | `8.55R` / `19.78R` |
| **Playbook: `P2` (`SESSION_BOS_CONTINUATION`)** | `C3b` 7M | `12` | `2/10` | **`16.7%`** | **`-7.53R`** | **`0.25`** | `8.87R` |
| **`XAUUSD` vs `BTCUSD`** | `BTCUSD` | **`0`** | — | — | **UNAVAILABLE** | — | No BTC history on disk |

---

## 10. Top 10 Measurable Problems (Ranked by Impact)

1. **Severe Regime Fragility (`May–Aug` vs `DEV 8M`):** `V4_5_COMPOUNDER` dropped from **`52.6%` WR (`PF 1.50`, `+60.47R`)** in `DEV 8M` to **`43.6%` WR (`PF 1.02`, `+1.14R`, DD `12.38R`)** in `May–Aug 2026`.
2. **`score 80–89` & `70–79` Drag + Inverted `Grade B` Cap:** `70–79` lost **`-16.55R` (`PF 0.58`)** in V4; `80–89` (`n=156` in `A+`) earned only **`+9.20R` (`PF 1.11`, DD `16.84R`)**, whereas **`90–100`** (`n=116`) delivered **`+34.76R` (`PF ~1.71`)**! Meanwhile `Grade B` (Cap B due to ATR > 1.65x) made **`+15.16R` (`PF 2.38`)**.
3. **Missing Multi-Year & Multi-Asset Data (`2024`, `2025 H1`, `BTCUSD`, raw `1m` SQLite):** Zero ability to test `BTCUSD`, verify `2024–2025` regimes, run post-exit SL-to-TP forensics, or re-simulate the `504` blocked candidates.
4. **Confirmed Bug — Post-Sim Policy Mutates Risk State (`HIGH`):** Ignored `PENDING` Grade A/B trades corrupt tilt locks, cooldowns, daily caps, and `SKIPPED_WHILE_BUSY` (`range-analyzer.ts:978, 1031–1046, 1122–1187`).
5. **Opposing Wall Zone `0.50–0.80R` & `<0.25R` Bleed (`C3b`):** `0.50–0.80R` went **`5W/15L` (`-8.50R`, `PF 0.43`)**, `<0.25R` went **`-2.09R` (`PF 0.89`)** — versus `>= 0.80R` at **`+53.90R` (`PF 1.59`)**.
6. **Weak Sessions (`LONDON_MID` & `NY_LATE`):** `156` trades (`36%` of volume!) produced only **`+4.50R`** combined (`NY_LATE`: **`-1.15R`, `PF 0.93`**; `LONDON_MID`: **`+5.65R`, `PF 1.10`**) vs `LONDON_OPEN` **`+32.92R` (`PF 1.62`)**.
7. **Friction & Cost Sensitivity:** Even at `$0.25/oz` Raw ECN, costs ate **`15.38R` (`19.3%` of `+79.48R` gross)**; at `$0.57/oz`, net profit fell **`-21.27R`**. Plus `costDecouplingCheck` returned **`false`** (`272t vs 271t vs 269t`) — `entryEmbeddedCost` still slightly shifts downstream fills.
8. **Chasing Late Extensions (`EMA20 >= 1.2 ATR`):** `28` trades went **`9W/19L` (`32.1%` WR, `-7.00R`, `PF 0.63`)**.
9. **Confirmed Bug — `desk-scan` & `/api/backtest` Bypass Phase 3/5 (`HIGH`/`MEDIUM`):** `Scan Full Desk` silently reverts to `V4_MULTI_PLAYBOOK_5M` + `$0.57` + News Guard OFF (`api/desk-scan/route.ts:97–105`, `runtime.ts:752–799`).
10. **Stop/Target Reversal Tension (`34.2%` of Losses Hit `+0.50R` First; `36.1%` of Winners Take `>=0.50R` MAE):** `16` losses hit `+1.00R` before stopping out, yet tightening SL blindly threatens `56` winning trades (`16` with `MAE >= 0.75R`).

---

## 11. Confirmed Bugs vs. Research Hypotheses

| Classification | Item | Evidence |
| :--- | :--- | :--- |
| **CONFIRMED BUG** | Unapproved `PENDING` trades mutate live tilt/cooldown/cap/overlap | `range-analyzer.ts:978, 1031–1046, 1122–1187`, `ablate-phase3.ts:401` |
| **CONFIRMED BUG** | `Scan Full Desk` drops `scalpVariant`/`costPreset`/`enableMacroNewsBlackout`/`maxDailyTrades` | `DeskDashboard.tsx:620–633`, `api/desk-scan/route.ts:97–105`, `runtime.ts:752–799` |
| **CONFIRMED BUG** | `signalGateReferenceCostPreset` does **NOT** guarantee identical trade IDs (`false`, `272/271/269`) | `phase3-holdout-results.json` (`costDecouplingCheck`) |
| **CONFIRMED BUG** | Sticky bar `MTD` / `Risk` lacks hysteresis, uses ET `created_at`, and sums unweighted R | `store.ts:897–933` vs `portfolio-risk.ts:251–293` |
| **CONFIRMED BUG** | Report MD header hardcodes `DEFAULT_COSTS` label even when `RAW_ECN` active | `report-builder.ts:897` |
| **CONFIRMED BUG** | `tests/phase1-accuracy-heap.test.ts:461` fails without `--expose-gc` (`20.78 MB >= 15 MB`) | Verified in this audit (`80/81` vs `81/81` with `--expose-gc`) |
| **RESEARCH HYPOTHESIS** | Tightening `score >= 90` or recalibrating `80–89` pillar weights | Needs out-of-sample test on `2024` / `2025 H1` (avoid overfitting `2026`) |
| **RESEARCH HYPOTHESIS** | Restricting `LONDON_MID` / `NY_LATE` or raising `hardOpposingWallDistNetR` to `0.80R` | Looks strong in `C3b` 7M, **must** be checked on `May–Aug` + `2024–2025` |
| **RESEARCH HYPOTHESIS** | Partial exit / BE protection after `+0.80R–+1.00R` MFE | `16–25` near-miss losses vs cost of choking winners — test on raw `1m` bars |
| **RESEARCH HYPOTHESIS** | Adding `BTCUSD` `5m` scalp engine for `3–5` uncorrelated signals/day | Untested — zero real BTC historical data available |

---

## 12. Existing Strengths to Preserve (Do NOT Break)

1. **Zero-lookahead closed-bar MTF aggregation** (`MtfRingAggregator`, `ring-buffer.ts:107–194`).
2. **Conservative execution physics** (SL before TP, adverse gap fills, DST-exact `America/New_York` rollover/weekend flats).
3. **Pure core separation** (`src/core/` 34/34 files clean, verified by `npm run verify [1/10]`).
4. **Strong structural anchors:** `LONDON_OPEN` (`+32.92R`, `PF 1.62`), `P3_RANGE_DR24_HIGH` (`71.4%` WR, `PF 3.73`), `opposingWallDistNetR >= 0.80R` (`+53.90R`, `PF 1.59`), `score 90–100` (`57.8%` WR, `PF ~1.71`), and `RAW_ECN` execution (`+21.27R` over `$0.57`).
5. **Streaming Finage architecture** (`streamToStoreOnly: true` + `stmt.iterate()` + `shrinkMemory()`).
6. **Verified US macro calendar** (`32` 2026 + `5` Jan 2027 events) blocking CPI losers (`-2.00R`).

---

## 13. Recommended Phase 2 Priorities (In Exact Order)

1. **Fix Confirmed Engineering Bugs First** (zero strategy tuning):
   - Isolate unapproved `PENDING` trades from psychology/overlap mutation (re-baseline `V4_5_COMPOUNDER` immediately after).
   - Forward Phase 3/5 settings into `desk-scan` (and align `/api/backtest`, sticky bar `MTD`, and MD cost label).
   - Audit why `costDecouplingCheck` diverged `272→271→269` (embedded fill price shift + `wideStopLimitRecovery`).
2. **Acquire Missing Raw Data** (`data/v42-2026-cache.sqlite`, `2024`, `2025 H1`, and `BTCUSD` `1m` history) so post-exit SL forensics, blocked-candidate counterfactuals, and true multi-year walk-forward splits exist.
3. **Recalibrate Conviction Scoring & Remove Poison Sub-Regimes** *only on fresh DEV splits* (`2024–2025 H1`), keeping `2026` as verification:
   - Fix the `70–79` / `Grade B` ATR-cap inversion and inspect `80–89` vs `90–100`.
   - Test `EMA20 <= 1.2 ATR`, `NY_LATE` / `LONDON_MID` quality gates, and `opposingWallDistNetR` (`0.25R` vs `0.50R` vs `0.80R`).
   - Test `CAP3_NEWS_ON` (already `+65.50R`, `MaxDD 13.98R` in Phase 5 counterfactual).
4. **Build Genuine Signal Density via Uncorrelated `BTCUSD` Playbooks** (once real BTC history is loaded) rather than lowering Gold signal quality.
5. **Set Portfolio Risk Sizing Honestly:** At `0.50%`/trade (`V4_5_COMPOUNDER`), `15.65R` DD = **`7.8%` (`<= 10%`)**. Never risk `1.0%`/trade while `MaxDD` sits at `15.65R`.

---

*Phase 1 diagnostic complete. No production strategy logic, thresholds, risk rules, UI, or historical datasets were modified.*
