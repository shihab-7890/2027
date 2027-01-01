# PHASE 10A — Full Pipeline Future Candle Leakage Audit

**Project:** Finage Desk  
**Instrument / Mode:** `XAUUSD` / `SCALP`  
**Primary Strategy Audited:** `V4_5_COMPOUNDER` (`B0` — actual browser default)  
**Execution Cost Mode:** Strict **ZERO-COST** (`spread=0, commission=0, slippage=0, fee%=0`)  
**Audit Date:** 2026-12-31  
**Data Archive Available in Sandbox:** `data/audit/eight-month-diagnosis/02_RAW_1M_CANDLES.csv` (`332,703` verified unique 1m bars, `SHA-256: 321c6cf67f90...`, covering all 8 target months + 24-day warmups, strictly `< 2026-12-30T00:00:00.000Z`).  
**Unavailable Archive:** `data/phase02b-candles.sqlite` is **ABSENT** in this sandbox snapshot (`data/finage-desk.sqlite` exists with `0` rows in `candles_cache`). The remaining 22 non-target months (`2024-01..12`, `2025-03..06`, `2026-05..07`, `2026-09..11`) are honestly marked `UNVERIFIED_SQLITE_MISSING`.

---

## Executive Audit Result

- **Confirmed Reporting-Only Look-Ahead Bug (`BUG-01`, `CASE_A_REPORTING_ONLY`):** `scripts/eight-month-diagnosis.ts` (`findBarIdxBefore()`, lines 132–139, called at lines 505–509) compared `bar.openTime < confirmCloseMs` instead of `actualCloseTime <= decisionTime && availableAt <= decisionTime`. This exposed the completed future OHLC of developing `15m`, `1h`, `4h`, and `1d` candles in **all `336 / 336` (100%)** 8-month diagnostic context rows (changing at least one timeframe label in **`210 / 336` (`62.5%`)** direct comparisons and **`184 / 336` (`54.8%`)** vs the previously saved `04_PRE_ENTRY_MARKET_CONTEXT.csv`). **Patched in Phase 10A.**
- **Low-Severity Metadata Note (`BUG-02`, zero trading impact):** `src/core/magnets.ts` (`MagnetMap.on4hClose()`, lines 135–149) stores the pivot bar's open timestamp (`swings[i].time`) in the `createdAt` metadata field rather than the confirmation close timestamp (`candles[p+2].time + 4h`). Because `findConfirmedPivots()` enforces `p + 2 <= len - 1` and `engine.ts:533` invokes `on4hClose()` exclusively inside `if (closed["4h"])`, **zero trading decisions are affected**. Left unchanged per Case A policy.
- **Production Signal Generation, Execution, Indicators, Conviction, Psychology Guard, Risk, and Live API:** **CLEAN — NO LOOK-AHEAD LEAKAGE FOUND.** Confirmed by both line-by-line source inspection and `21 / 21` physical prefix-truncation & future-data mutation invariance tests (`04_PREFIX_INVARIANCE_TESTS.csv`).

---

## Layer-by-Layer Audit (A–G)

| Layer | File(s) & Function(s) | Key Lines | Causal Verification | Status |
|---|---|---|---|---|
| **A. Multi-Timeframe Candle Aggregation** | `src/core/ring-buffer.ts` (`MtfRingAggregator.ingest1m`) | finalized bucket close emit | Only emits completed buckets when the final 1m bar of a bucket closes or when a newer bucket arrives (`missingFinalMinute: true`). Never mutates or exposes developing HTF OHLC in closed arrays. | **CLEAN** |
| **B. Core Strategy Engine** | `src/core/engine.ts` (`onClosed1mCandle`) | 495–1150 | Processes closed 1m bars sequentially; updates `currentDayHigh`/`currentDayLow` incrementally; dispatches `5m`/`15m`/`1h`/`4h`/`1d` handlers strictly inside `if (closed[tf])`; `missing1mLast60m` scans strictly `<= bar.time`. | **CLEAN** |
| **B. Playbooks & Structure** | `src/core/v4-playbook-engine.ts`, `src/core/structure.ts` | regime, ATR, dealing range, sweep, opposing wall | Operate exclusively on closed TF candle slices passed from `StrategyEngine`. | **CLEAN** |
| **C. Indicators & Pivots** | `src/core/indicators.ts` (`getLatestAtr`, `getLatestEma`, `findConfirmedPivots`, `computeRollingAdr`) | 194, 276 | `findConfirmedPivots` enforces `p <= len - 3` (right-bar confirmation closed); `computeRollingAdr` reads strictly prior completed `1d` bars. | **CLEAN** |
| **C. Market Context Shadow Layer** | `src/core/market-context.ts` (`findCausalConfirmedPivots`, `annotateSignalsWithMarketContextStream`) | 1601–1650 | `confirmedAt = candles[p + rightBars].time + span`. Stream annotator ingests 1m bars sequentially and evaluates strictly at `decisionCloseMs <= barCloseMs`. | **CLEAN** |
| **D. Conviction & Psychology Guard** | `src/core/conviction.ts` (`scoreTradeConviction`), `src/core/psychology-guard.ts` (`DeskPsychologyTracker`) | decision-time pure scoring & rolling state | Consume only finalized decision-time attributes and previously closed trade outcomes. | **CLEAN** |
| **E. Execution, Stops & Backtest** | `src/core/range-analyzer.ts`, `src/core/sim-helpers.ts` (`getLatestConfirmedSwingStop`), `src/core/backtest-runner.ts` | 1356, 313, 468 | `eligibleFromMs: bar.time + 1` enforces next-open fills strictly after trigger close; `getLatestConfirmedSwingStop` stops at `cs.length - 1 - right`; `backtest-runner.ts` calls the exact same `engine.onClosed1mCandle(bar)`. | **CLEAN** |
| **F. Magnet Metadata** | `src/core/magnets.ts` (`MagnetMap.on4hClose`) | 135–149 | Stores pivot open time in `createdAt` metadata, though invocation (`engine.ts:533`) is strictly gated behind closed 4H bar + `p+2` confirmation. **0 trading decisions affected.** | **LOW METADATA (`BUG-02`)** |
| **G. Reporting & Diagnosis Script** | `scripts/eight-month-diagnosis.ts` (`findBarIdxBefore`) | 132–139, 505–509 (original) | Compared `bar.time < confirmCloseMs` (open time vs close time), pulling in unclosed developing `15m`/`1h`/`4h`/`1d` candles with completed future OHLC. **Fixed in Phase 10A.** | **CONFIRMED & FIXED (`BUG-01`)** |
| **G. Live Server / API Parity** | `src/server/runtime.ts`, `src/app/api/analyze/route.ts` | 593–637 | Invoke the identical `analyzeStreamedCandlesStartToEnd` / `analyzeMergedCandlesStartToEnd` + `annotateSignalsWithMarketContextStream` pipeline. | **CLEAN** |

---

## Quantified Scope of `BUG-01` (8 Verified Months, `n = 336`)

### 1. Future-Bar Exposure Rate (`03_TIMESTAMP_VERIFICATION.csv`)
| Timeframe | Trades With Future Unclosed Bar Exposed | Exposure % | Direct Label Changed (Legacy vs Causal Replay) | Label Changed vs Saved Old CSV |
|---|---:|---:|---:|---:|
| **`M5`** | `0 / 336` | `0.0%` | `0` | `0` |
| **`M15`** | `229 / 336` | `68.2%` | `59` | `59` |
| **`H1`** | `311 / 336` | `92.6%` | `78` (`47` state, `40` BOS/CHoCH) | `78` |
| **`H4`** | `328 / 336` | `97.6%` | `82` (`52` state) | `52` |
| **`D1`** | `335 / 336` | `99.7%` | `81` (`39` state) | `43` |
| **Any TF** | **`336 / 336`** | **`100.0%`** | **`210 / 336` (`62.5%`)** | **`184 / 336` (`54.8%`)** |

*Note:* Missing-final-minute `availableAt > actualCloseTime` gap leakage occurred on **`0 / 336`** trades.

### 2. Why `210` vs `184` Differ
- **`210 / 336`** compares the full legacy `findBarIdxBefore` structure snapshot (`state`, `bos`, `choch` across all 5 TFs) directly against the causal `findLastClosedBarIdxCausal` snapshot within the same replay.
- **`184 / 336`** (matching `06_TRADE_DIFFERENCES.csv`) compares specifically the columns persisted in the earlier `04_PRE_ENTRY_MARKET_CONTEXT.csv` (`m5Struct`, `m15Struct`, `h1Struct`, `h1Bos`, `h1Choch`, `m15Bos`, `m15Choch`, `h4Struct`, `d1Struct`, omitting `h4`/`d1` BOS/CHoCH).

---

## Correction Policy Applied: `CASE_A_REPORTING_ONLY`

1. **`src/core/*`, `src/server/*`, `src/app/api/analyze/*`, strategies, indicators, thresholds, SL/TP, risk limits, UI, and database:** **UNTOUCHED** — production behavior is verified causal and preserved identically (`336/336` trades, `0` entry/SL/TP/outcome changes).
2. **`scripts/eight-month-diagnosis.ts`:** Fixed surgically:
   - Added `CausalClosedBar { candle, actualCloseTime, availableAt }` tracking inside `computeCanonicalTfs()`.
   - Replaced `findBarIdxBefore()` with `findLastClosedBarIdxCausal()`, requiring `b.actualCloseTime <= decisionTimeMs && b.availableAt <= decisionTimeMs`.
   - Updated `classifySwingStruct()` to assert no unclosed bar exists (`c.time + TF_MS[tf] <= decisionTimeMs`) and filter confirmed pivots by `p.confirmedAt <= decisionTimeMs`.
   - Verified with `tsc --noEmit` (`exit 0`, zero errors).
3. **Prior `data/audit/eight-month-diagnosis/` files:** Left completely intact as frozen historical artifacts for full before/after traceability.

---

## Limitations & Unverified Scope

- `data/phase02b-candles.sqlite` is not present in this sandbox snapshot, so **22 of the 30 historical months** cannot be re-replayed for label-level correction here. They are marked `UNVERIFIED_SQLITE_MISSING` in `05_BEFORE_AFTER_MONTHLY.csv`.
- No forward data (`>= 2026-12-30T00:00:00.000Z`) was accessed or modified.
