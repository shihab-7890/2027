# PHASE 02B — Final Report: Real Historical Data Recovery, Baseline Reconstruction & Execution Validation

- **Date:** `2026-12-30`
- **Pipeline / Data Classification:** **`A. READY_FOR_PHASE_03`** *(both `XAUUSD` and `BTCUSD` real Finage `1m` archives recovered, validated, and replayed cleanly with zero blockers)*
- **Strategy Readiness Verdict (Separate from Pipeline):** **NOT READY FOR LIVE CAPITAL** *(multi-year OOS `XAUUSD` and `BTCUSD` results expose severe fragility — Phase 03 research is mandatory before any real deployment)*

---

## 1. Executive Summary

Phase 02B resolved every data and baseline blocker left after Phase 02:

1. **Baseline Reference Error Corrected & Guarded:** `PHASE_02_BEFORE_AFTER.csv:8` erroneously listed `313_trades_phase01_ref` (which belongs to `1H_DONCHIAN_20`: `313t, +19.96R, PF 1.10`). Verified directly against `PHASE_01_BASELINE.json` and `data/audit/phase3-ckpt/p3_12m_compounder_RAW_ECN.json`, the true Phase 01 `V4_5_COMPOUNDER` reference is **`430` trades (`212W / 217L / 1BE`), `49.3%` WR, `+61.61R` weighted (`+64.10R` unweighted), `PF 1.32`, `MaxDD 15.65R`**. Historical Phase 02 files were preserved untouched and protected by `tests/phase2b-baseline-guard.test.ts` (`4/4` PASS).
2. **Real Finage `1m` Historical Data Recovered (`1,485,730` canonical bars, `0` failed chunks, `0` duplicates, `0` invalid OHLC):**
   - `XAUUSD`: **`938,984`** unique `1m` bars covering `2024` (`93.89%`), `2025 H1` (`94.28%`), and `2026` through `2026-12-29` (`97.47%`) + `24d` warmup windows.
   - `BTCUSD`: **`546,746`** unique `1m` bars covering `2026` through `2026-12-29` (`97.77%`) + `24d` warmup. *(Earlier HTTP 502 was caused solely by tiny `?limit=5` probes; `4-day` chunks with `limit=10000` returned HTTP 200 on `97/97` chunks.)*
   - Stored in unpruned `data/phase02b-candles.sqlite` (`104 MB`) because `ThinDeskStore.upsertCandles()` prunes bars older than 105 days.
3. **Isolated Pre-Phase-02 vs Phase-02 Real Replay Completed:**
   - Pre-Phase-02 snapshot (`.phase02-snapshot/`) matched **`425 / 430` (`98.8%`)** Phase 01 checkpoint trades on fresh Finage 2026 data (`435t, +59.19R` weighted, `PF 1.30`, `MaxDD 15.65R`).
   - Phase 02 corrected engine (causal `autoApprovePolicy`, zero pending-trade contamination) **unblocked `+43` net trades (`478t` vs `435t`)** that went **`18W / 25L` (`41.9%` WR)** — lowering weighted Net R from **`+59.19R` to `+53.00R` (`-6.19R`)** and increasing MaxDD from **`15.65R` to `18.99R`**.
   - Key insight for Phase 03: unapproved `PENDING` trades were *accidentally* acting as an anti-cluster spacing filter.
4. **True Out-of-Sample & Cross-Market Reality Check:**
   - `XAUUSD 2026` is profitable (`+53.00R`), **but `2026-12` alone contributed `+20.67R` (`39%` of the year)**.
   - `XAUUSD 2025 H1` (`RAW_ECN`) fell to **`+8.06R`, `42.1%` WR, `PF 1.08`**.
   - `XAUUSD 2024` (`RAW_ECN`) **LOST `-27.64R`, `39.1%` WR, `PF 0.89`, `MaxDD 33.35R`**.
   - `BTCUSD 2026` (`BTC_V4_SCALP_LAB`) **LOST `-70.73R` (`RAW_ECN`, `35.7%` WR, `PF 0.74`, `MaxDD 81.76R`, `avgCostR = 0.1794`)** and **`-23.87R` (`FINAGE_STRESS`, `36.1%` WR, `PF 0.76`, `avgCostR = 0.2016`)** — `11/12` red months, crushed by transaction costs relative to tight `5m` stops.

---

## 2. Corrected Baseline & Multi-Year Comparison Table

| Strategy / Instrument | Window | Cost Preset | Trades | W / L / BE | WR% (`95% CI`) | Gross R | Net R (Unwt) | Net R (Weighted) | PF | MaxDD R | Max Eq DD (`0.25%`) |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `V4_5_COMPOUNDER` (Phase 01 Ref) | `2026-01-01..12-26` | `RAW_ECN` | `430` | `212/217/1` | `49.3%` `[44.6–54.0]` | — | `+64.10R` | **`+61.61R`** | `1.32` | `15.65R` | — |
| `1H_DONCHIAN_20` (Separated Ref) | `2026-01-01..12-26` | `RAW_ECN` | `313` | `111/202/0` | `35.5%` `[30.4–40.9]` | — | `+19.96R` | `+19.96R` | `1.10` | `19.00R` | — |
| `V4_5_COMPOUNDER` (Pre-P02 Snapshot) | `2026-01-01..12-26` | `RAW_ECN` | `435` | `213/221/1` | `49.0%` | — | `+61.08R` | **`+59.19R`** | `1.30` | `15.65R` | — |
| **`V4_5_COMPOUNDER` (Phase 02 Corrected)** | `2026-01-01..12-26` | `RAW_ECN` | **`478`** | `231/246/1` | **`48.3%`** `[43.9–52.8]` | `+70.27R` | `+60.40R` | **`+53.00R`** | **`1.25`** | **`18.99R`** | `4.68%` |
| `V4_5_COMPOUNDER` (Phase 02 Corrected) | `2026-01-01..12-26` | `FINAGE_STRESS` | `483` | `232/250/1` | `48.0%` `[43.6–52.5]` | `+51.84R` | — | `+29.35R` | `1.14` | `23.96R` | `5.85%` |
| `V4_5_COMPOUNDER` (Full to Dec 29) | `2026-01-01..12-29` | `RAW_ECN` | `481` | `233/247/1` | `48.4%` `[44.0–52.9]` | `+71.97R` | — | **`+54.64R`** | `1.26` | `18.99R` | `4.68%` |
| `V4_5_COMPOUNDER` (OOS `2025 H1`) | `2025-01-01..06-30` | `RAW_ECN` | `221` | `93/128/0` | **`42.1%`** `[35.8–48.7]` | `+13.39R` | — | **`+8.06R`** | `1.08` | `15.96R` | `3.92%` |
| `V4_5_COMPOUNDER` (OOS `2024 Full`) | `2024-01-01..12-31` | `RAW_ECN` | `453` | `177/276/0` | **`39.1%`** `[34.7–43.6]` | `+2.51R` | — | **`-27.64R`** | **`0.89`** | **`33.35R`** | `8.14%` |
| `BTC_V4_SCALP_LAB` (`BTCUSD:SCALP`) | `2026-01-01..12-29` | `RAW_ECN` | `420` | `150/270/0` | **`35.7%`** `[31.3–40.4]` | `-5.81R` | `-70.73R` | **`-70.73R`** | **`0.74`** | **`81.76R`** | `18.59%` |
| `BTC_V4_SCALP_LAB` (`BTCUSD:SCALP`) | `2026-01-01..12-29` | `FINAGE_STRESS` | `155` | `56/99/0` | `36.1%` `[29.0–43.9]` | `+3.51R` | `-23.87R` | **`-23.87R`** | `0.76` | `25.56R` | `6.25%` |

*\*Full exact figures for every row, including `MODERATE_LIVE`, `V4_MULTI_PLAYBOOK_5M`, `V4_5_ALL_WEATHER`, and `1H_DONCHIAN_20`, are in `PHASE_02B_BEFORE_AFTER.csv`, `PHASE_02B_COST_COMPARISON.csv`, and `PHASE_02B_CORRECTED_BASELINE.json`.*

---

## 3. Forensic Highlights for Phase 03 Research

### 3.1 `XAUUSD 2026` Monthly Breakdown (`RAW_ECN`, `8` Green / `4` Red Months)
- **Green:** `Jan +7.64R`, `Feb +5.81R`, `May +5.57R`, `Aug +9.32R`, `Sep +8.61R`, `Oct +6.32R`, `Nov +6.72R`, `Dec +20.67R (65.0% WR)`
- **Red:** `Mar -1.65R`, `Apr -6.43R`, `Jun -3.44R`, `Jul -6.14R`
- **Playbook Split (`XAUUSD 2026`):**
  - `TREND_VALUE_PULLBACK`: `273` trades, `134` wins (`49.1%` WR), `+33.22R`
  - `RANGE_SWEEP_REVERSION`: `205` trades, `97` wins (`47.3%` WR), `+19.78R`

### 3.2 Post-Stop Loss Trajectories (Strictly Diagnostic — Zero Lookahead)
- **`XAUUSD 2026` (`RAW_ECN`):** **`110 / 246` (`44.7%`)** losing trades hit their **original Take-Profit within 4 hours after stopping out** — massive stop-placement / volatility-buffer diagnostic signal for Phase 03.
- **`BTCUSD 2026` (`RAW_ECN`):** **`72 / 270` (`26.7%`)** losing trades hit original TP within 4 hours; execution cost drag (`avgCostR = 0.1794–0.2016`) destroyed edge (`grossR = -5.81R` RAW / `+3.51R` STRESS).

### 3.3 Rejection & Overlap Pipeline (`PHASE_02B_REJECTION_FORENSICS.csv`, `661` rows)
- **`XAUUSD 2026` (`RAW_ECN`):** `182` `PENDING_NOT_AUTO_ADMITTED`, `106` `OVERLAP_SKIPPED`, `2` `UNFILLED_LIMIT`.
- **`BTCUSD 2026` (`RAW_ECN`):** `315` `OVERLAP_SKIPPED`, `35` `UNFILLED_LIMIT`, `20` `PENDING_NOT_AUTO_ADMITTED`, `1` `OPEN_AT_END`.

### 3.4 Signal Diff Summary (Pre-Phase-02 Snapshot vs Corrected Phase 02, `XAUUSD 2026`)
- `UNCHANGED_EXEC`: `429`
- `UNCHANGED_NON_EXEC`: `263`
- `NEWLY_GENERATED_AND_EXEC`: `31`
- `NEWLY_EXEC_WAS_BLOCKED_OR_OVERLAP`: `18`
- `ONLY_IN_AFTER_NON_EXEC`: `26`
- `REMOVED_BY_PENDING_CONTAMINATION_FIX`: `5`
- `ONLY_IN_BEFORE_NON_EXEC`: `3`
- `REMOVED_FROM_EXEC_NOW_BLOCKED_OR_OVERLAP`: `1`

### 3.5 Cost-Preset Trade-Count Variance Explained (`478` vs `481` vs `483`)
Verified trade-by-trade on `2026-09-14`: TP prices were identical (`4319.15`, `4303.86`, `4282.49`). Lower `RAW_ECN` costs pushed 3 wins to `+4.04R` (tripping the `+4.0R` daily profit lock and skipping the `15:40Z` loser), while `FINAGE_STRESS` totaled `+3.71R` (admitting the `15:40Z` `-1.00R` loser). Zero bug in `signalGateReferenceCostPreset`.

---

## 4. PASS / FAIL / BLOCKED Gate Matrix

| Gate | Status | Evidence |
| :--- | :---: | :--- |
| Baseline reference error (`313` vs `430`) corrected & guarded | **PASS** | `tests/phase2b-baseline-guard.test.ts` (`4/4`) |
| `XAUUSD` real `1m` recovery (`2024`, `2025 H1`, `2026`) | **PASS** | `938,984` bars, `199/199` OK, `0` errors |
| `BTCUSD` real `1m` recovery (`2026`) & 502 resolved | **PASS** | `546,746` bars, `97/97` OK, `0` errors |
| Pre-Phase-02 vs Phase-02 isolated real replay | **PASS** | `425/430` P01 overlap; `+43t / -6.19R` impact isolated |
| Multi-cost validation (`RAW_ECN`, `MODERATE_LIVE`, `FINAGE_STRESS`) | **PASS** | `PHASE_02B_COST_COMPARISON.csv` (`13` rows) |
| Determinism & engine parity (`RangeAnalyzer === runFastBacktest`) | **PASS** | `e412c3f705ad8939` exact; `62t 37W/25L` exact |
| Regression suite (`lint`, `test`, `test:heap`, `verify`, `build`) | **PASS** | `102/102`, `8/8`, `19/19`, build OK |
| `11 / 11` deliverables written; prior artifacts untouched | **PASS** | `PHASE_01_*`, `PHASE_02_*`, `data/audit/*` intact |

## 5. Final Classification

# **`A. READY_FOR_PHASE_03`**

The engineering pipeline, cost accounting, determinism, config parity, and multi-year/multi-asset real historical dataset are now trustworthy and verified. Phase 03 may proceed immediately using `PHASE_02B_TRADE_FORENSICS.csv` and `PHASE_02B_REJECTION_FORENSICS.csv` to investigate genuine regime/stop-structure/cost-efficiency improvements across `XAUUSD` (`2024`, `2025 H1`, `2026`) and `BTCUSD` (`2026`).
