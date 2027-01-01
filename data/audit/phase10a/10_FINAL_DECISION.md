# PHASE 10A — Final Decision & Executive Summary

## **`FINAL STATUS: PARTIAL`**

### Why `PARTIAL` (and NOT `PASS`)
Per Phase 10A rules (*"Do not declare PASS if required verification is incomplete"*):
- **100% VERIFIED (`PASS` on all available data):**
  - Full source-code audit of `MtfRingAggregator`, `engine.ts`, `v4-playbook-engine.ts`, `structure.ts`, `indicators.ts`, `market-context.ts`, `conviction.ts`, `psychology-guard.ts`, `sim-helpers.ts`, `range-analyzer.ts`, `backtest-runner.ts`, `magnets.ts`, `server/runtime.ts`, and `app/api/analyze/route.ts`.
  - Complete causal replay, trade-for-trade parity check, timestamp leakage audit, and corrected diagnosis across **all 8 target months (`332,703` verified real 1m candles, `336` executed trades, zero cost)**.
  - **Mandatory real trade regression test (`DOS_XAUUSD_SCALP_SHORT_1771416600000`)** proven minute-by-minute from raw 1m candles.
  - **`21 / 21` prefix-truncation tests + `5 / 5` future-mutation tests + `1 / 1` negative control** passed.
  - **`BUG-01` patched cleanly** in `scripts/eight-month-diagnosis.ts` and type-checked (`tsc --noEmit` exit `0`).
- **BLOCKED / UNVERIFIED (`22` non-target months):**
  - `data/phase02b-candles.sqlite` is **absent** in this sandbox snapshot (`data/finage-desk.sqlite` contains `0` cached candles).
  - Therefore, the remaining **22 non-target months** (`2024-01..12`, `2025-03..06`, `2026-05..07`, `2026-09..11`, representing `962` of the prior `1,298` trades) are honestly marked **`UNVERIFIED_SQLITE_MISSING`** in `05_BEFORE_AFTER_MONTHLY.csv` and cannot have their label-level `H1`/`M15`/`H4`/`D1` corrections re-run until the full SQLite archive is mounted.

---

## Mandatory Executive Summary Answers (Section 11)

1. **Does actual signal generation contain look-ahead leakage?**  
   **`NO`** — verified across source code inspection and `21 / 21` physical prefix-truncation tests + `5 / 5` future-data mutation tests on `V4_5_COMPOUNDER` (`B0`).
2. **Does the backtest execution engine contain look-ahead leakage?**  
   **`NO`** — `backtest-runner.ts` invokes the identical `StrategyEngine.onClosed1mCandle()`, and `range-analyzer.ts` enforces `eligibleFromMs: bar.time + 1` (strictly next-open fills).
3. **Does live analysis contain look-ahead leakage?**  
   **`NO`** — `src/server/runtime.ts` and `src/app/api/analyze/route.ts` invoke the exact same causal `analyzeStreamedCandlesStartToEnd` / `analyzeMergedCandlesStartToEnd` + `annotateSignalsWithMarketContextStream`.
4. **Did the reporting script contain look-ahead leakage?**  
   **`YES` (`BUG-01`, `CASE_A_REPORTING_ONLY`)** — `scripts/eight-month-diagnosis.ts` (`findBarIdxBefore()`, lines 132–139, called at 505–509) exposed developing future `15m`/`1h`/`4h`/`1d` bars in **`336 / 336` (100%)** of 8-month diagnostic rows (`210 / 336` direct snapshot labels changed; `184 / 336` vs saved `04_PRE_ENTRY_MARKET_CONTEXT.csv`). **Fixed in Phase 10A.** *(Low-severity metadata note `BUG-02` in `src/core/magnets.ts:135-149` stores pivot open time in `createdAt` metadata, with `0` trading decisions affected.)*
5. **Was the bug fixed?**  
   **`YES`** — `scripts/eight-month-diagnosis.ts` now uses `CausalClosedBar` + `findLastClosedBarIdxCausal()` (`actualCloseTime <= decisionTime && availableAt <= decisionTime`) and asserts `p.confirmedAt <= decisionTime` in `classifySwingStruct()`.
6. **Did verified trade count, WR, PF, or Net R change?**  
   **`NO`** (on the 8 verified months, `n = 336`, zero cost):
   - Executed: **`336 → 336`** (`0` added, `0` removed, `0` entry/SL/TP/outcome changes)
   - Wins / Losses / BE: **`166 / 169 / 1`** (unchanged)
   - Win Rate: **`49.40% → 49.40%`** (`95% CI: 44.10%–54.73%`)
   - Profit Factor: **`1.22 → 1.22`**
   - Net R: **`+36.84R → +36.84R`** (`+0.1096R / trade`)
   - Remaining 22 months (`962` trades): **`UNVERIFIED_SQLITE_MISSING`**
7. **Did the mandatory `2026-02-18T12:15Z` trade regression test pass?**  
   **`YES`** — `DOS_XAUUSD_SCALP_SHORT_1771416600000` (entry `4921.87`, SL `4927.80` hit at `12:17Z`, `-1.00R`). Raw 1m candles prove `4941.82450` was first crossed at **`12:58Z`**, closed above at **`12:59Z`**, and H1 `BULL_BOS` confirmed at **`13:00Z`**. Corrected snapshot at `12:15Z` shows `11:00..12:00Z` H1 bar (`BULL / NONE / NONE`), while negative control caught the leaked `12:00..13:00Z` H1 bar (`BULL / BULL_BOS / NONE`).
8. **Did prefix-truncation and future-mutation tests pass?**  
   **`YES`** — `21 / 21` positive truncation tests (`engine`, `marketContext`, `diagCausalStructure` across all 5 TFs) + `5 / 5` future-mutation tests passed; `1 / 1` negative control correctly detected the legacy leak.
9. **Which previous diagnosis conclusions remain valid?**  
   - Production `B0` outcomes on 8m (`49.40%`, `+36.84R`, `PF 1.22`) are valid.
   - `B0` cannot reach `60–65%` WR through threshold tuning of its existing features.
   - `P1` hardcodes `55 / 100` constant conviction points (`30 + 15 + 10`, zero variance).
   - `2026-12` (`70.83%`, `+27.70R`) is a broad favorable outlier (`p=0.0013` vs other 7m), while `2025-02` (`33.33%`, `-9.13R`) and `2026-04` (`35.14%`, `-7.65R`) are drawdown months.
10. **Which previous conclusions changed or must NOT be relied on?**  
    - **"`04_PRE_ENTRY_MARKET_CONTEXT.csv` had no lookahead": REJECTED** (`336/336` leaked future HTF bars in reporting layer).
    - **"Causal `H1=AGAINST` beats `H1=WITH` monotonically in both `P1` and `P3`": CHANGED / UNVERIFIED.** In 8m corrected data, the gap shrank (`+9.06pp → +6.96pp`, `p=0.3608` NS), **`P3` lost its monotonic order** (`WITH` flipped `-0.82R → +3.14R` and beat `CONSOL`), and `2026-04` went `0/6` on `H1=AGAINST`. Re-run fixed `scripts/eight-month-diagnosis.ts` on full `data/phase02b-candles.sqlite` before relying on any 30-month `H1` alignment claim.
    - **"`P1 <90` consistently beats `P1 >=90`": WEAKENED** (`-2.99pp`, `p=0.6806`; `>=90` beat `<90` in `5/8` months).
    - **"`P3 SHORT` consistently lagged `P3 LONG`": NOT OBSERVED IN 8M** (`P3 SHORT 47.69% / +5.32R` vs `P3 LONG 44.44% / -0.33R`).

---

## Stop Rule & Required Next Step (If Authorized Later)

- **STOPPED** cleanly at end of Phase 10A as instructed — no strategy changes, no indicator/filter optimization, no new research phase, no live deployment, and forward reserve (`>= 2026-12-30`) remains untouched.
- To upgrade status from **`PARTIAL`** to **`PASS`**, mount the original `data/phase02b-candles.sqlite` archive and re-run the now-fixed `scripts/eight-month-diagnosis.ts` across all 30 months (zero changes to `src/`).
