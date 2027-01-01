# PHASE 10A — Regression & Prefix-Invariance Test Results

**Overall Suite Status:** **`PASS` (21/21 Positive Causal Tests + 1/1 Negative Control Leak Detection + Mandatory Feb 18 Trade Proof)**  
**Source Data:** `data/audit/eight-month-diagnosis/02_RAW_1M_CANDLES.csv` (`332,703` verified unique real 1m candles, `0` duplicates, `0` post-`2026-12-29` bars).  
**Evidence CSV:** `data/audit/phase10a/04_PREFIX_INVARIANCE_TESTS.csv` (`22` rows).

---

## 1. Mandatory Real Trade Regression Proof — `DOS_XAUUSD_SCALP_SHORT_1771416600000`

### Trade Identity & Execution (Causal Production Engine)
| Field | Value |
|---|---|
| **Trade ID** | `DOS_XAUUSD_SCALP_SHORT_1771416600000` |
| **Segment** | `SEG_2026_JAN_APR` (`2025-12-08` to `2026-04-30`) |
| **Decision Time (UTC)** | `2026-02-18T12:15:00.000Z` |
| **Fill Time / Price** | `2026-02-18T12:15:00.000Z` / **`4921.87`** |
| **Stop Loss** | **`4927.80`** |
| **Exit Time / Reason / Net R** | `2026-02-18T12:17:00.000Z` / **`SL`** / **`-1.00R`** |
| **Prior Confirmed H1 Swing High** | **`4941.82450`** (confirmed strictly at `2026-02-18T10:00:00.000Z`) |
| **Actual Engine `htfBias` / `mcH1Direction`** | **`NEUTRAL_RANGE`** / **`null`** *(production did NOT see future H1 breakout)* |

### Raw 1-Minute Candle Timeline Proof (`2026-02-18` UTC)
| UTC Minute | Open | High | Low | Close | Event / Proof |
|---|---:|---:|---:|---:|---|
| `12:00:00Z` | `4912.98677` | `4917.42652` | `4912.35897` | `4917.42652` | Start of developing H1 bar (`12:00..13:00Z`) |
| `12:14:00Z` | `4921.95960` | `4923.75343` | `4921.64298` | `4921.82899` | Final closed 1m bar **before** decision |
| **`12:15:00Z`** | `4921.86699` | `4923.86524` | `4921.86699` | `4922.57755` | **SHORT FILL (`4921.87`)** — price `19.95` **below** `4941.82450` |
| `12:16:00Z` | `4922.54628` | `4923.82857` | `4922.54628` | `4923.38928` | Active hold |
| **`12:17:00Z`** | `4923.89714` | **`4927.95649`** | `4923.89714` | `4927.95649` | **SL HIT (`4927.80`, `-1.00R`)** — still `13.87` below swing high |
| `12:56:00Z` | `4936.20795` | `4938.16410` | `4936.20795` | `4938.16186` | 39m after SL — still below swing high |
| `12:57:00Z` | `4938.22343` | `4939.06006` | `4936.37291` | `4939.06006` | 40m after SL — still below swing high |
| **`12:58:00Z`** | `4939.19253` | **`4941.94534`** | `4938.59970` | `4941.38876` | **FIRST HIGH > `4941.82450`** (**43m after entry**) |
| **`12:59:00Z`** | `4941.31688` | **`4946.81308`** | `4940.80946` | **`4942.32821`** | **FIRST CLOSE > `4941.82450`** (**44m after entry**) |
| **`13:00:00Z`** | `4942.71161` | `4949.35901` | `4942.71161` | `4949.11684` | **H1 `12:00..13:00Z` bar closes & confirms `BULL_BOS`** (**45m after entry**) |

### Side-by-Side Original (Buggy) vs Corrected (Causal) Snapshots at `12:15:00Z`
| Timeframe | Original Legacy Snapshot (`findBarIdxBefore`) | Corrected Causal Snapshot (`findLastClosedBarIdxCausal`) | Leak Proof |
|---|---|---|---|
| **`H1`** | Bar `12:00..13:00Z` (avail `13:00Z`)<br>OHLC `4912.99 / 4946.81 / 4912.36 / 4942.33`<br>**`BULL / BULL_BOS / NONE`** | Bar `11:00..12:00Z` (avail `12:00Z`)<br>OHLC `4914.55 / 4917.56 / 4906.59 / 4912.90`<br>**`BULL / NONE / NONE`** | **PROVEN LEAK FIXED:** `13:00Z` `BULL_BOS` removed at `12:15Z`. |
| **`M15`** | Bar `12:00..12:15Z` (avail `12:15Z`)<br>`BEAR / NONE / BULL_CHOCH` | Bar `12:00..12:15Z` (avail `12:15Z`)<br>`BEAR / NONE / BULL_CHOCH` | Exact boundary closed — identical. |
| **`H4`** | Bar `12:00..16:00Z` (avail `16:00Z`)<br>`BEAR / NONE / NONE` | Bar `08:00..12:00Z` (avail `12:00Z`)<br>`BEAR / NONE / NONE` | **Future H4 bar removed** (`3h45m` future OHLC leaked before). |
| **`D1`** | Bar `00:00..00:00Z` (Feb 18, avail Feb 19 `00:00Z`)<br>`BULL / NONE / NONE` | Bar `00:00..00:00Z` (Feb 17, avail Feb 18 `00:00Z`)<br>**`BULL / NONE / BEAR_CHOCH`** | **Future D1 bar removed** (hiding prior-day `BEAR_CHOCH`!). |

---

## 2. Method A vs Method B Prefix-Truncation & Future-Mutation Tests

Tested across **all 4 continuous segments** covering **every scenario type**:
- `P1_LONG`, `P1_SHORT`, `P3_LONG`, `P3_SHORT`, `MID_HOUR_NON_15M_ALIGNED`, plus `MANDATORY_FEB18_1215_TRADE`.
- **Method A (Full Segment + Strict Causal Selection):** Runs full segment and selects closed bars with `actualCloseTime <= T && availableAt <= T`.
- **Method B (Physical Truncation):** Physically drops every raw 1m candle where `bar.time + 60_000 > T` before running `StrategyEngine`, `annotateSignalsWithMarketContextStream`, `MtfRingAggregator`, and `classifySwingStruct`.
- **Future-Data Mutation Test (5 scenarios including `DOS_XAUUSD_SCALP_SHORT_1771416600000`):** Corrupts raw 1m candle OHLC strictly after `T` and verifies **zero change** in signals, market context, and causal structure labels.

| Test Suite | Tests Run | Passed | Result |
|---|---:|---:|---|
| **Positive Causal Invariance (`engineTruncationMatch`)** | `21` | `21` | **`PASS`** (`5m/15m/1h/4h/1d` exact match) |
| **Positive Causal Invariance (`marketContextMatch`)** | `21` | `21` | **`PASS`** |
| **Positive Causal Invariance (`diagCausalStructureMatch`)** | `21` | `21` | **`PASS`** |
| **Future-Data Mutation Tests** | `5` | `5` | **`PASS`** (zero perturbation) |
| **Mandatory Feb 18 Trade (`112` signals compared up to `12:15Z`)** | `1` | `1` | **`PASS`** (`5m:OK\|15m:OK\|1h:OK\|4h:OK\|1d:OK`) |
| **Negative Control (`NEGATIVE_CONTROL_LEGACY_FIND_BEFORE`)** | `1` | `1` | **`FAIL_AS_EXPECTED_LEAK_DETECTED`** (`1h_legacyFull=BULL/BULL_BOS/NONE` vs `1h_trunc=BULL/NONE/NONE`) |

---

## 3. Code Compilation Check

- `scripts/eight-month-diagnosis.ts` patched with `CausalClosedBar`, `findLastClosedBarIdxCausal()`, and `decisionTimeMs` assertions in `classifySwingStruct()`.
- `npx tsc --noEmit --target es2022 --module esnext --moduleResolution bundler --esModuleInterop --skipLibCheck scripts/eight-month-diagnosis.ts`: **`EXIT 0` (zero errors).**
- Zero edits made to `src/core/*`, `src/server/*`, strategies, indicators, thresholds, SL/TP, or risk limits.
