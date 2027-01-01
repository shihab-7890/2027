# FINAGE DESK — PHASE 09 FINAL REPORT
## Risk & Trade Management Research | `XAUUSD` `SCALP`

**Report Generated:** `2026-12-31T10:01:13.812Z` (study run) / verified clean build  
**Frozen Registry:** `data/audit/phase09-registry.json` (`frozenAtIso: 2026-12-31T09:56:00.000Z`, frozen prior to outcome analysis)  
**Primary Archive:** `data/phase02b-candles.sqlite` (`68,579,328` bytes, `939,369` canonical `XAUUSD` 1m bars, `647` eligible UTC days, SHA-256 `ffad092fb3977f9550c53d9445c628220d6c5cced093584da285101438cc574c`)  
**Evaluation Windows:** `2024` (`2024-01-01`–`2024-12-31`), `2025_H1` (`2025-01-01`–`2025-06-30`), `2026` (`2026-01-01`–`2026-12-29`), each with `24` warmup days  
**Forward Reserve:** Strictly after `2026-12-30` (untouched; reserved for Phase 10)  

---

## 1. FINAL VERDICTS

| Dimension | Verdict | Basis |
|---|---|---|
| **ENGINEERING** | **`PASS_ZERO_REGRESSION`** | Exact `B0` and `C1` baseline parity reproduced; zero production strategy/UI mutations; `C1_MANAGED_EXIT` isolated as pure causal research-only module (`src/core/managed-exit.ts`, `defaultEnabled: false`); `157/157` unit tests, `8/8` heap tests, `19/19` verify checks (`46` core files clean), build & `tsc --noEmit` green. |
| **STRATEGY** | **`C. NO_RELIABLE_IMPROVEMENT`** | `C1_MANAGED_EXIT` slightly raises win rate (`+1.9 pp` primary `MODERATE_LIVE`: `44.0% → 45.9%`) but severely degrades net profitability, expectancy, Profit Factor, and drawdown across **all 3 cost presets** in **both** matched-entry and full chronological portfolio replays. Paired day-block bootstrap 95% CIs are strictly negative (`[-55.34R, -15.94R]` matched; `[-73.69R, -31.91R]` portfolio; `p(cand ≤ C1) = 1.0000`). |

---

## 2. FROZEN BASELINE PARITY (`MODERATE_LIVE`, `$0.40/oz`)

Zero production strategies, entry rules, indicators, SL formulas, risk sizing, session/macro guards, execution assumptions, `BTCUSD`, `SWING`, or UI defaults were altered in Phase 09. `V7_PRICE_ACTION_PRECISION` remains disabled (`EXPERIMENTAL_PAPER`).

| Strategy | Trades | W / L / BE | WR (Wilson 95%) | Net R | Expectancy | PF | MaxDD (R / Equity %) | Phase 08 Parity |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| **`B0` (`V4_5_COMPOUNDER`)** | `1,156` | `502 / 653 / 1` | `43.4%` `[40.6–46.3%]` | **`+0.47R`** | `0.000R` | `1.00` | `70.28R / 16.28%` | **EXACT** |
| **`C1` (`C1_SELECTIVE_LIQUIDITY`)** | `1,077` | `474 / 602 / 1` | `44.0%` `[41.1–47.0%]` | **`+14.44R`** | `+0.013R` | `1.02` | `65.82R / 15.34%` | **EXACT** |

---

## 3. PHASE 08 REPORTING DISCREPANCY RECONCILIATION (READ-ONLY)

All four Phase 08 reporting discrepancies were reconciled read-only without changing any strategy code:

1. **`C2 minus C1` (`-59.23R` aggregate vs `-52.45R` Section 9):**
   - `C2` (`BreakoutRetestEngine`) has no `06:30–17:30 UTC` gate and executed **`14` trades on non-eligible UTC days**, totaling **`-6.78R`**.
   - Exact identity: `-59.23R - (-6.78R) = -52.45R` (`0.00R` unexplained).
2. **`C2` daily cap > 4 (`5+: 2`):**
   - Two UTC dates executed 5 trades:
     - `2024-08-01` (`01:20Z, 04:50Z, 11:45Z, 18:45Z, 22:25Z`, net `+0.01R`)
     - `2026-11-18` (`04:35Z, 06:40Z, 07:30Z, 11:35Z, 20:15Z`, net `-2.51R`)
   - Root cause: `src/core/engine.ts:523` (`isC2Engine` bypasses `DeskPsychologyTracker`'s `maxDailyTrades: 4` check).
3. **`V7` `1,977` unique valid candidates (`2024: 858`, `2025_H1: 387`, `2026: 732`):**
   - Warmup-only candidates (`bar.time < windowStartMs`, counted by the funnel before window slicing): **`159`** (`51 + 53 + 55`).
   - In-window unique valid candidates: **`1,818`** (`807 + 334 + 677`).
   - Mutually exclusive disposition: **`1,163`** executed & closed + **`348`** risk-blocked (`missedRisk`) + **`306`** busy-position skipped (`skippedBusy`) = **`1,817`**, leaving **`1`** residual candidate (all window final signal timestamps are well before window close: `2024-12-31T15:25Z` w/ `506m` left, `2025-06-30T17:10Z` w/ `409m` left, `2026-12-29T13:10Z` w/ `649m` left).
4. **5m candle open vs confirmation close timestamp semantics:**
   - `B0`, `C1`, `V4`, `V5`: `dossier.triggerCandleTime` stores the **5m bar OPEN**; `range-analyzer.ts` (`lines 300, 328, 1244, 1476`) fills strictly at `bar.time >= triggerCandleTime + 300_000` (zero lookahead; matches `TTE = 5.0m`).
   - `V7`: `V7SignalCandidate.signalTimeMs` already stores the **5m bar CLOSE** (`lastM5.time + 300_000`; matches `TTE = 0.0m`).
   - **Read-only defect identified in `C2` (`src/core/engine.ts:307`):** `buildC2Dossier` sets `triggerCandleTime: sig.signalTimeMs` (already a 5m close), so `range-analyzer.ts` adds an extra `+300_000` ms (`+5m` fill delay, explaining `C2 TTE = 5.0m`). Left untouched in Phase 09 per strict freeze.

---

## 4. `C1` TRADE BEHAVIOUR DIAGNOSTICS (`MODERATE_LIVE`, `n = 1,077`)

### 4.1 Overall Losing-Trade Excursion (`602` Losses)

| Metric | Value |
|---|---|
| Total Trades (`W / L / BE`) | `1,077` (`474 / 602 / 1`) |
| Win Rate / Net R | `44.0%` / `+14.44R` |
| **Losers reaching `+0.25R` net** | **`278` (`46.2%`)** |
| **Losers reaching `+0.50R` net** | **`162` (`26.9%`)** |
| **Losers reaching `+0.75R` net** | **`82` (`13.6%`)** |
| **Losers reaching `+1.00R` net** | **`32` (`5.3%`)** |
| **Losers reaching `+1.25R` net** | **`2` (`0.3%`)** |
| Avg MFE / Avg MAE (all trades) | `0.90R` / `0.80R` |
| Avg / Median MFE surrendered (losers) | `0.41R` / `0.32R` |
| Avg time to `+0.25R` fav / Avg time to SL (losers) | `12.4m` / `43.9m` |
| Avg cost-to-risk ratio | `8.9%` |
| Avg immediate adverse 1m / 5m (all) | `0.16R` / `0.31R` |
| Avg immediate adverse 5m (losers) | `0.37R` |
| Losers hitting opposing liquidity before TP | `27` |
| Losers structurally invalidated before SL | `577` |

**Core Diagnostic Finding:** Only **`32` of `602` (`5.3%`)** losing `C1` trades ever reached `+1.00R` net before reversing to stop-loss. Therefore, a partial-take/BE-protection rule anchored at `+1.00R` has a mathematically tiny rescue ceiling (`≤ 32` losers), while exposing **hundreds of eventual winners** to normal retracements back to breakeven (`+0.50R` realized instead of full target) and capping runners at `1.25R` blended.

### 4.2 Breakdown by Playbook, Direction, Session & Window (`MODERATE_LIVE`)

| Segment | n | W / L | WR | Net R | Losers ≥ +0.25R | ≥ +0.50R | ≥ +0.75R | ≥ +1.00R | ≥ +1.25R | Avg/Med MFE (L) | tFav / tSL (m) | Cost/Risk | Adv5m (All/L) | Opp / Inv (L) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Playbook** | | | | | | | | | | | | | | |
| `TREND_VALUE_PULLBACK` | `621` | `277 / 344` | `44.6%` | `+14.86R` | `165 (48.0%)` | `94 (27.3%)` | `51 (14.8%)` | `19 (5.5%)` | `0 (0.0%)` | `0.41 / 0.34R` | `13.6 / 47.5` | `8.8%` | `0.29 / 0.34R` | `18 / 336` |
| `RANGE_SWEEP_REVERSION` | `456` | `197 / 258` | `43.2%` | `-0.42R` | `113 (43.8%)` | `68 (26.4%)` | `31 (12.0%)` | `13 (5.0%)` | `2 (0.8%)` | `0.41 / 0.29R` | `10.6 / 39.3` | `9.1%` | `0.34 / 0.41R` | `9 / 241` |
| **Direction** | | | | | | | | | | | | | | |
| `LONG` (BUY) | `576` | `250 / 325` | `43.4%` | `+0.10R` | `143 (44.0%)` | `87 (26.8%)` | `45 (13.8%)` | `14 (4.3%)` | `2 (0.6%)` | `0.40 / 0.29R` | `13.0 / 44.5` | `9.3%` | `0.32 / 0.38R` | `14 / 306` |
| `SHORT` (SELL) | `501` | `224 / 277` | `44.7%` | `+14.34R` | `135 (48.7%)` | `75 (27.1%)` | `37 (13.4%)` | `18 (6.5%)` | `0 (0.0%)` | `0.42 / 0.34R` | `11.8 / 43.3` | `8.5%` | `0.31 / 0.36R` | `13 / 271` |
| **Session** | | | | | | | | | | | | | | |
| `ASIAN` | `99` | `44 / 55` | `44.4%` | `+4.00R` | `26 (47.3%)` | `14 (25.5%)` | `9 (16.4%)` | `3 (5.5%)` | `0 (0.0%)` | `0.42 / 0.35R` | `10.0 / 46.5` | `9.9%` | `0.27 / 0.32R` | `1 / 54` |
| `LONDON_OPEN` | `251` | `117 / 134` | `46.6%` | `+21.95R` | `55 (41.0%)` | `34 (25.4%)` | `19 (14.2%)` | `6 (4.5%)` | `0 (0.0%)` | `0.39 / 0.28R` | `12.7 / 45.7` | `9.5%` | `0.29 / 0.34R` | `9 / 130` |
| `LONDON_MID` | `327` | `140 / 187` | `42.8%` | `-1.91R` | `92 (49.2%)` | `53 (28.3%)` | `21 (11.2%)` | `10 (5.3%)` | `0 (0.0%)` | `0.42 / 0.36R` | `14.4 / 43.8` | `9.9%` | `0.29 / 0.34R` | `6 / 183` |
| `NY_OPEN_OVERLAP` | `339` | `149 / 189` | `44.0%` | `-2.51R` | `89 (47.1%)` | `51 (27.0%)` | `27 (14.3%)` | `12 (6.3%)` | `2 (1.1%)` | `0.42 / 0.31R` | `10.9 / 39.5` | `7.4%` | `0.36 / 0.44R` | `10 / 175` |
| `NY_LATE` | `61` | `24 / 37` | `39.3%` | `-7.09R` | `16 (43.2%)` | `10 (27.0%)` | `6 (16.2%)` | `1 (2.7%)` | `0 (0.0%)` | `0.40 / 0.31R` | `12.6 / 56.9` | `8.3%` | `0.31 / 0.41R` | `1 / 35` |
| **Window** | | | | | | | | | | | | | | |
| `2024` | `426` | `164 / 262` | `38.5%` | `-46.46R` | `110 (42.0%)` | `65 (24.8%)` | `33 (12.6%)` | `14 (5.3%)` | `2 (0.8%)` | `0.42 / 0.31R` | `11.7 / 46.5` | `12.3%` | `0.30 / 0.35R` | `11 / 253` |
| `2025_H1` | `205` | `86 / 119` | `42.0%` | `-4.25R` | `61 (51.3%)` | `35 (29.4%)` | `17 (14.3%)` | `6 (5.0%)` | `0 (0.0%)` | `0.43 / 0.36R` | `16.1 / 44.1` | `9.4%` | `0.33 / 0.40R` | `4 / 115` |
| `2026` | `446` | `224 / 221` | `50.2%` | `+65.15R` | `107 (48.4%)` | `62 (28.1%)` | `32 (14.5%)` | `12 (5.4%)` | `0 (0.0%)` | `0.39 / 0.29R` | `11.0 / 40.9` | `5.5%` | `0.31 / 0.39R` | `12 / 209` |

*(Note: `LONG` has `1` breakeven trade in `NY_OPEN_OVERLAP` / `2026`, so `W+L+BE = 1,077`.)*

---

## 5. FROZEN EXPERIMENT SPECIFICATION (`C1_MANAGED_EXIT`)

Single predefined causal rule (no sweeps, no additional variants, no new entry filters), frozen in `data/audit/phase09-registry.json` and implemented in `src/core/managed-exit.ts`:

- **Entry Eligibility (strictly causal at confirmation/entry decision time):**
  - `MarketContextShadowTracker` snapshot yields a mapped opposing target (`UNMAPPED` is **not** eligible) excluding trigger level (by ID / within `0.20 × atr15m`), excluding `INVALIDATED`/`CONSUMED`, respecting direction & role.
  - Corrected opposing net space `≥ 1.50R`.
  - Original target net R:R within `[1.00R, 1.50R]` inclusive.
- **When Eligible:**
  - **Leg 1 (50%):** Take profit at `+1.00R` net (`fill ± [1.00 × (stopDist + rtCost) + rtCost]`).
  - **Breakeven Stop:** Move remaining 50% stop to cost-adjusted breakeven (`fill ± rtCost`) **strictly on the next 1m candle** (never same-bar TP1+BE).
  - **Leg 2 (50%):** Take profit at `+1.50R` net (`fill ± [1.50 × (stopDist + rtCost) + rtCost]`).
  - **Cost Accounting:** Each 50% leg pays exactly `0.5 × roundTripCost` (zero double-charging); combined `netR = 0.5 × leg1NetR + 0.5 × leg2NetR` over original full risk.
  - **Counting & Classification:** Both partial legs count as **1 trade**. `WIN` if `netR > +0.02`; `LOSS` if `netR < -0.02`; `BREAKEVEN` otherwise. **TP1 alone never auto-classifies as a win.**
- **When Not Eligible:** Exact original `C1` exit logic (`100%` TP, SL, or forced exit).
- **Execution Physics:** Conservative SL-before-TP/TP1 on every 1m bar; adverse gaps beyond active stop fill at bar open; favorable gaps fill conservatively at target price; DST rollover and Friday weekend flat rules preserved.

---

## 6. PERFORMANCE RESULTS: MATCHED-ENTRY (`A`) & CHRONOLOGICAL PORTFOLIO (`B`)

### 6.1 Combined Results Across All 3 Cost Presets (`647` Eligible UTC Days)

| Preset & Strategy | n | W / L / BE | WR (Wilson 95%) | Net R | Exp R | PF | AvgW / AvgL | MaxDD (R / Eq%) | MCL | t/d | 0d / 3+ / >4 | Pos/Neg Mo | Ex-Dec-2026 (n / WR / NetR / PF) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **`RAW_ECN` (`$0.25/oz`)** | | | | | | | | | | | | | |
| `B0` | `1,153` | `501/651/1` | `43.5% [40.6–46.3]` | `+41.63R` | `+0.036R` | `1.06` | `1.38/-1.00` | `48.84R / 11.69%` | `11` | `1.78` | `78/154/0` | `16/14` | `1,111 / 42.6% / +17.97R / 1.03` |
| `C1` | `1,076` | `474/601/1` | `44.1% [41.1–47.0]` | `+53.42R` | `+0.050R` | `1.09` | `1.38/-1.00` | `45.45R / 10.93%` | `10` | `1.66` | `93/131/0` | `15/15` | `1,035 / 43.2% / +31.84R / 1.05` |
| **`C1_MANAGED_MATCHED`** | `1,076` | `506/569/1` | `47.0% [44.1–50.0]` | **`+15.29R`** | `+0.014R` | `1.03` | `1.15/-1.00` | `54.81R / 12.96%` | `9` | `1.66` | `93/131/0` | `17/13` | `1,035 / 46.2% / -2.69R / 1.00` |
| **`C1_MANAGED_PORTFOLIO`** | `1,070` | `503/566/1` | `47.0% [44.0–50.0]` | **`+4.42R`** | `+0.004R` | `1.01` | `1.13/-1.00` | `56.82R / 13.39%` | `9` | `1.65` | `93/126/0` | `16/13` | `1,029 / 46.2% / -13.18R / 0.98` |
| **`MODERATE_LIVE` (`$0.40/oz`, PRIMARY)** | | | | | | | | | | | | | |
| `B0` | `1,156` | `502/653/1` | `43.4% [40.6–46.3]` | `+0.47R` | `0.000R` | `1.00` | `1.30/-1.00` | `70.28R / 16.28%` | `11` | `1.79` | `78/154/0` | `14/16` | `1,114 / 42.5% / -21.58R / 0.97` |
| `C1` | `1,077` | `474/602/1` | `44.0% [41.1–47.0]` | `+14.44R` | `+0.013R` | `1.02` | `1.30/-1.00` | `65.82R / 15.34%` | `10` | `1.66` | `93/131/0` | `13/17` | `1,036 / 43.1% / -5.65R / 0.99` |
| **`C1_MANAGED_MATCHED`** | `1,077` | `494/582/1` | `45.9% [42.9–48.9]` | **`-21.63R`** | `-0.020R` | `0.96` | `1.13/-1.00` | `75.45R / 17.34%` | `9` | `1.66` | `93/131/0` | `14/16` | `1,036 / 45.0% / -36.29R / 0.94` |
| **`C1_MANAGED_PORTFOLIO`** | `1,071` | `492/578/1` | `45.9% [43.0–48.9]` | **`-38.35R`** | `-0.036R` | `0.93` | `1.09/-1.00` | `81.83R / 18.64%` | `9` | `1.66` | `93/128/0` | `13/17` | `1,031 / 45.1% / -51.33R / 0.91` |
| **`FINAGE_STRESS` (`$0.57/oz`)** | | | | | | | | | | | | | |
| `B0` | `1,159` | `502/655/2` | `43.3% [40.5–46.2]` | `-42.93R` | `-0.037R` | `0.93` | `1.21/-1.00` | `92.27R / 20.75%` | `11` | `1.79` | `78/154/0` | `14/16` | `1,115 / 42.4% / -63.29R / 0.90` |
| `C1` | `1,078` | `473/603/2` | `43.9% [40.9–46.9]` | `-26.30R` | `-0.024R` | `0.96` | `1.21/-1.00` | `87.28R / 19.75%` | `10` | `1.67` | `93/131/0` | `13/17` | `1,036 / 43.1% / -43.80R / 0.93` |
| **`C1_MANAGED_MATCHED`** | `1,078` | `483/593/2` | `44.8% [41.9–47.8]` | **`-64.35R`** | `-0.060R` | `0.89` | `1.09/-1.00` | `100.65R / 22.43%` | `9` | `1.67` | `93/131/0` | `13/17` | `1,036 / 44.0% / -76.69R / 0.87` |
| **`C1_MANAGED_PORTFOLIO`** | `1,070` | `480/589/1` | `44.9% [41.9–47.9]` | **`-89.46R`** | `-0.084R` | `0.85` | `1.03/-1.00` | `119.11R / 25.97%` | `9` | `1.65` | `93/129/0` | `13/17` | `1,029 / 44.1% / -99.81R / 0.83` |

### 6.2 Per-Window Breakdown (`2024`, `2025_H1`, `2026`)

| Preset & Strategy | `2024` (n / WR / NetR / PF / DD%) | `2025_H1` (n / WR / NetR / PF / DD%) | `2026` (n / WR / NetR / PF / DD%) |
|---|---|---|---|
| `RAW_ECN` — `B0` | `455 / 38.7% / -27.02R / 0.90 / 8.48%` | `221 / 42.1% / +4.59R / 1.04 / 5.41%` | `477 / 48.6% / +64.06R / 1.26 / 3.69%` |
| `RAW_ECN` — `C1` | `426 / 38.5% / -27.61R / 0.89 / 8.26%` | `205 / 42.0% / +3.44R / 1.03 / 4.44%` | `445 / 50.3% / +77.59R / 1.35 / 2.95%` |
| `RAW_ECN` — `MATCHED` | `426 / 42.0% / -36.33R / 0.85 / 10.47%` | `205 / 45.9% / -4.63R / 0.96 / 4.42%` | `445 / 52.4% / +56.26R / 1.27 / 2.82%` |
| `RAW_ECN` — `PORTFOLIO` | `424 / 42.5% / -37.87R / 0.84 / 10.73%` | `205 / 45.9% / -6.23R / 0.94 / 4.45%` | `441 / 51.9% / +48.52R / 1.23 / 2.83%` |
| **`MODERATE_LIVE`** — `B0` | `455 / 38.7% / -47.27R / 0.83 / 12.63%` | `222 / 42.3% / -2.46R / 0.98 / 5.62%` | `479 / 48.4% / +50.20R / 1.20 / 4.47%` |
| **`MODERATE_LIVE`** — `C1` | `426 / 38.5% / -46.46R / 0.82 / 12.16%` | `205 / 42.0% / -4.25R / 0.96 / 4.67%` | `446 / 50.2% / +65.15R / 1.30 / 3.09%` |
| **`MODERATE_LIVE`** — `MATCHED` | `426 / 40.6% / -55.05R / 0.78 / 14.02%` | `205 / 44.4% / -9.42R / 0.92 / 4.49%` | `446 / 51.6% / +42.85R / 1.20 / 3.09%` |
| **`MODERATE_LIVE`** — `PORTFOLIO` | `423 / 41.1% / -60.69R / 0.76 / 15.08%` | `205 / 44.4% / -12.31R / 0.89 / 4.59%` | `443 / 51.2% / +34.65R / 1.16 / 3.56%` |
| `FINAGE_STRESS` — `B0` | `455 / 38.5% / -68.07R / 0.76 / 16.70%` | `223 / 42.2% / -12.23R / 0.90 / 5.86%` | `481 / 48.4% / +37.37R / 1.15 / 5.32%` |
| `FINAGE_STRESS` — `C1` | `426 / 38.3% / -65.85R / 0.75 / 16.13%` | `205 / 42.0% / -12.21R / 0.90 / 4.92%` | `447 / 50.1% / +51.76R / 1.23 / 3.33%` |
| `FINAGE_STRESS` — `MATCHED` | `426 / 39.2% / -75.49R / 0.71 / 18.11%` | `205 / 42.9% / -20.54R / 0.82 / 5.64%` | `447 / 51.0% / +31.68R / 1.15 / 3.49%` |
| `FINAGE_STRESS` — `PORTFOLIO` | `422 / 39.6% / -86.43R / 0.66 / 20.14%` | `204 / 43.1% / -23.83R / 0.79 / 6.37%` | `444 / 50.7% / +20.81R / 1.10 / 4.54%` |

`C1_MANAGED_EXIT` underperformed `C1` in **every single window** (`2024`, `2025_H1`, and `2026`) under **every single cost preset**.

### 6.3 Monthly Consistency (`MODERATE_LIVE`, `30` Months)

- `C1_MANAGED_MATCHED` vs `C1`: **`11` months better / `19` months worse / `0` tied**
- `C1_MANAGED_PORTFOLIO` vs `C1`: **`6` months better / `24` months worse / `0` tied**
- Worst relative months (`MODERATE_LIVE` `MATCHED` / `PORTFOLIO` delta vs `C1`): `2026-12` (`-5.43R / -7.11R`), `2026-08` (`-5.03R / -6.86R`), `2026-05` (`-4.20R / -4.52R`), `2026-10` (`-3.81R / -3.23R`).
- Best relative month: `2024-11` (`+3.14R / +2.36R`).

---

## 7. PAIRED DAY-BLOCK BOOTSTRAP & CONVERSION MATRICES

### 7.1 Paired Day-Block Bootstrap (`C1_MANAGED_EXIT` minus `C1`, `2,000` Resamples, Seed `4209`)

| Comparison | Total ΔNetR | Mean Δ/Day | 95% CI Total ΔNetR | `p(cand ≤ C1)` | Days Better / Worse / Tied |
|---|---:|---:|---:|---:|---:|
| `MATCHED` vs `C1` (`RAW_ECN`) | **`-38.13R`** | `-0.0589R` | **`[-61.20R, -14.50R]`** | `0.9990` | `39 / 212 / 396` |
| `PORTFOLIO` vs `C1` (`RAW_ECN`) | **`-49.00R`** | `-0.0757R` | **`[-73.47R, -24.49R]`** | `1.0000` | `43 / 320 / 284` |
| **`MATCHED` vs `C1` (`MODERATE_LIVE`)** | **`-36.07R`** | `-0.0557R` | **`[-55.34R, -15.94R]`** | **`1.0000`** | `37 / 199 / 411` |
| **`PORTFOLIO` vs `C1` (`MODERATE_LIVE`)** | **`-52.79R`** | `-0.0816R` | **`[-73.69R, -31.91R]`** | **`1.0000`** | `43 / 315 / 289` |
| `MATCHED` vs `C1` (`FINAGE_STRESS`) | **`-38.05R`** | `-0.0588R` | **`[-54.23R, -22.62R]`** | `1.0000` | `83 / 127 / 437` |
| `PORTFOLIO` vs `C1` (`FINAGE_STRESS`) | **`-63.16R`** | `-0.0976R` | **`[-80.78R, -45.90R]`** | `1.0000` | `74 / 277 / 296` |

### 7.2 Eligibility & Trade Conversion Matrix

| Metric | `RAW_ECN` | `MODERATE_LIVE` | `FINAGE_STRESS` |
|---|---:|---:|---:|
| Eligible / Ineligible | `618 / 458` | **`607 / 470`** | `572 / 506` |
| Ineligible: `OPPOSING_SPACE_BELOW_1_50R` | `356` | `394` | `419` |
| Ineligible: `OPPOSING_UNMAPPED` | `70` | `70` | `70` |
| Ineligible: `ORIG_TP_ABOVE_1_50R` | `32` | `6` | `4` |
| Ineligible: `ORIG_TP_BELOW_1_00R` | `0` | `0` | `13` |
| Managed Exits: `SL` / `TP` | `565 / 187` | `578 / 197` | `589 / 216` |
| Managed Exits: `TP1_TP2` / `TP1_BE` | `206 / 97` | **`193 / 87`** | `166 / 84` |
| Managed Exits: `TP1_FORCED_FLAT` / `ROLLOVER_FLAT` / `WEEKEND_FLAT` / `TP1_GAP_SL` | `7 / 9 / 5 / 0` | `7 / 10 / 5 / 0` | `5 / 11 / 7 / 0` |
| `winToLoss` / `lossToWin` | `0 / 32` | **`0 / 20`** | `0 / 10` |
| `winToBe` / `lossToBe` | `0 / 0` | `0 / 0` | `0 / 0` |
| `winToWinImproved` / **`winToWinReduced`** | `9 / 270` | **`24 / 243`** | `88 / 134` |
| **Sum ΔNetR on Eligible Trades** | **`-38.13R`** | **`-36.07R`** | **`-38.05R`** |

*(Exact accounting check: `MODERATE_LIVE` `14.44R - 36.07R = -21.63R`!)*

---

## 8. PIPELINE COUNTS & SIGNAL PRESERVATION (`MODERATE_LIVE` PORTFOLIO)

| Pipeline Stage | `RAW_ECN` | `MODERATE_LIVE` | `FINAGE_STRESS` |
|---|---:|---:|---:|
| Detected Candidates | `4,294` | `4,294` | `4,294` |
| Emitted Signals | `1,634` | `1,635` | `1,636` |
| Approved Signals | `1,079` | `1,080` | `1,081` |
| Original `C1` Executed | `1,076` | `1,077` | `1,078` |
| Managed Portfolio Executed | `1,070` | **`1,071`** | `1,070` |
| Risk-Blocked / Busy-Skipped / Unfilled | `5 / 4 / 0` | `4 / 5 / 0` | `5 / 6 / 0` |
| **Retained / Lost / Gained** | `1,067 / 9 / 3` | **`1,068 / 9 / 3`** | `1,067 / 11 / 3` |

### Exact Lost (`9`) & Gained (`3`) Signals (`MODERATE_LIVE`, `data/audit/phase09-signal-preservation.csv`)

| Signal ID | Window | Fill Time (UTC) | Dir | Playbook | Status | Cause | Orig NetR | New NetR |
|---|---|---|---|---|---|---|---|---|
| `DOS_XAUUSD_SCALP_LONG_1714125000000` | `2024` | `2024-04-26T09:55Z` | `LONG` | `TREND_VALUE_PULLBACK` | `LOST` | `POST_WIN_COOLDOWN_10M` | `-1.00R` | — |
| `DOS_XAUUSD_SCALP_LONG_1722248400000` | `2024` | `2024-07-29T10:25Z` | `LONG` | `TREND_VALUE_PULLBACK` | `LOST` | `SKIPPED_BUSY_EXTENDED_HOLD` | `-1.00R` | — |
| `DOS_XAUUSD_SCALP_LONG_1731079200000` | `2024` | `2024-11-08T15:25Z` | `LONG` | `RANGE_SWEEP_REVERSION` | `LOST` | `DAILY_MAX_LOSS_LOCK` | `-0.15R` | — |
| `DOS_XAUUSD_SCALP_SHORT_1734435600000` | `2024` | `2024-12-17T11:45Z` | `SHORT` | `TREND_VALUE_PULLBACK` | `LOST` | `SKIPPED_BUSY_EXTENDED_HOLD` | `-1.00R` | — |
| `DOS_XAUUSD_SCALP_LONG_1787573100000` | `2026` | `2026-08-24T12:10Z` | `LONG` | `TREND_VALUE_PULLBACK` | `LOST` | `DAILY_MAX_LOSS_LOCK` | `+1.26R` | — |
| `DOS_XAUUSD_SCALP_SHORT_1791552600000` | `2026` | `2026-10-09T13:35Z` | `SHORT` | `RANGE_SWEEP_REVERSION` | `LOST` | `POST_WIN_COOLDOWN_10M` | `-1.00R` | — |
| `DOS_XAUUSD_SCALP_SHORT_1793694900000` | `2026` | `2026-11-03T08:40Z` | `SHORT` | `TREND_VALUE_PULLBACK` | `LOST` | `SKIPPED_BUSY_EXTENDED_HOLD` | `+1.26R` | — |
| `DOS_XAUUSD_SCALP_LONG_1795432800000` | `2026` | `2026-11-23T11:25Z` | `LONG` | `TREND_VALUE_PULLBACK` | `LOST` | `SKIPPED_BUSY_EXTENDED_HOLD` | `-1.00R` | — |
| `DOS_XAUUSD_SCALP_LONG_1796209800000` | `2026` | `2026-12-02T11:15Z` | `LONG` | `TREND_VALUE_PULLBACK` | `LOST` | `SKIPPED_BUSY_EXTENDED_HOLD` | `+1.47R` | — |
| `DOS_XAUUSD_SCALP_LONG_1729094700000` | `2024` | `2024-10-16T16:10Z` | `LONG` | `RANGE_SWEEP_REVERSION` | `GAINED` | `UNBLOCKED_BY_CHANGED_EXIT_PATH` | — | `+0.8702R` |
| `DOS_XAUUSD_SCALP_SHORT_1781002800000` | `2026` | `2026-06-09T11:05Z` | `SHORT` | `RANGE_SWEEP_REVERSION` | `GAINED` | `UNBLOCKED_BY_CHANGED_EXIT_PATH` | — | `-1.00R` |
| `DOS_XAUUSD_SCALP_LONG_1785150300000` | `2026` | `2026-07-27T11:10Z` | `LONG` | `TREND_VALUE_PULLBACK` | `GAINED` | `UNBLOCKED_BY_CHANGED_EXIT_PATH` | — | `-1.00R` |

Portfolio replay additionally compounded the loss by `-16.72R` relative to matched-entry (`-38.35R` vs `-21.63R`), because holding the second 50% leg to `+1.50R` or BE extended occupancy (skipping 5 trades, including two winners at `+1.26R` and `+1.47R`) and altered cooldown/daily-lock sequencing.

---

## 9. ACCEPTANCE / REJECTION CRITERIA & TARGETS SCORECARD

| Criterion / Target | `C1` (`MODERATE_LIVE`) | `C1_MANAGED_MATCHED` | `C1_MANAGED_PORTFOLIO` | Status |
|---|---:|---:|---:|---|
| Positive expectancy all 3 cost presets | No (`FINAGE_STRESS: -0.024R`) | No (`-0.020R / -0.060R`) | No (`-0.036R / -0.084R`) | **FAIL** |
| Lower bound 95% CI ΔNetR > 0 | ref | `-55.34R` (upper `-15.94R`) | `-73.69R` (upper `-31.91R`) | **FAIL** |
| Win Rate ≥ `60%` (preferred `65%+`) | `44.0%` | `45.9%` | `45.9%` | **FAIL** |
| Daily quality opportunities `3–5` | `1.66/d` | `1.66/d` | `1.66/d` | **FAIL** |
| Profit Factor ≥ `1.50` | `1.02` | `0.96` | `0.93` | **FAIL** |
| Max Equity Drawdown ≤ `10.0%` | `15.34%` | `17.34%` | `18.64%` | **FAIL** |
| Non-deterioration: trade count | `1,077` | `1,077` | `1,071` (`-6`) | **FAIL** (Portfolio) |
| Non-deterioration: expectancy / PF | `+0.013R / 1.02` | `-0.020R / 0.96` | `-0.036R / 0.93` | **FAIL** |
| Non-deterioration: drawdown | `15.34%` | `17.34%` (`+2.00 pp`) | `18.64%` (`+3.30 pp`) | **FAIL** |
| Zero lookahead / realistic fills | Verified | Verified | Verified | **PASS** |

---

## 10. VERIFICATION SUMMARY & ARTIFACTS

| Check | Result |
|---|---|
| `npm test` | **PASS** — `157/157` tests (`19` suites, incl. `6/6` in `tests/phase9-managed-exit.test.ts`, `0` fail) |
| `npm run test:heap` | **PASS** — `8/8` tests (`5`-cycle `30d` streaming heap stabilization `< 15 MB`) |
| `npm run verify` | **PASS** — `19/19` checks (`46` files clean in Core Purity Scan incl. `src/core/managed-exit.ts`) |
| `compile_applet` (`next build`) | **PASS** — Build succeeded |
| `lint_applet` (`tsc --noEmit`) | **PASS** — `0` errors |

*One minor TypeScript-only assertion fix (`as unknown as Record<string, unknown>`) was applied in `scripts/phase9-run-study.ts` lines 907 and 920 to satisfy strict `tsc --noEmit`; runtime output and strategy logic are unchanged.*

**Phase 09 Artifacts:**
- `data/audit/phase09-registry.json` (frozen experiment spec)
- `src/core/managed-exit.ts` (pure causal research-only managed-exit engine)
- `tests/phase9-managed-exit.test.ts` (6/6 unit tests)
- `scripts/phase9-run-study.ts` (3-window parallel study runner + merger)
- `data/audit/phase09-results.json`
- `data/audit/phase09-trade-comparison.csv`
- `data/audit/phase09-signal-preservation.csv`
- `PHASE_09_FINAL_REPORT.md` (this report)

Temp cache files (`data/audit/phase09-win-*.json`) were removed after merging.

---

## 11. RECOMMENDATION

- **Reject `C1_MANAGED_EXIT` for production.** Keep it strictly research-only and disabled (`defaultEnabled: false`).
- Keep `V7_PRICE_ACTION_PRECISION` disabled (`EXPERIMENTAL_PAPER`).
- **Do not deploy** and **do not start Phase 10 automatically.** The post-`2026-12-30` forward reserve remains completely untouched.
- Any future Phase 10 work should recognize the empirical ceiling revealed by this diagnostic: on existing `C1` entries, only `5.3%` of losers reach `+1.00R` before stopping out, so post-entry partial-profit exit management at `+1.00R` cannot turn a ~`44%` WR stream into a `60%+` WR / `1.50` PF strategy.
