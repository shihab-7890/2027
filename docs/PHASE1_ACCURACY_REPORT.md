# PHASE 1 — In-Place Accuracy Upgrade & Per-Fetch Heap Purge Report

- **Dataset:** `data/v42-2026-cache.sqlite` (8 real Finage XAUUSD months: `2026-01, 02, 03, 04, 09, 10, 11, 12`, `24d` warmup each, `285,956` total cached 1m bars)
- **Splits:** `H1 = Jan–Apr 2026`, `H2 = Sep–Dec 2026`
- **Baselines preserved untouched:** `V4_MULTI_PLAYBOOK_5M` and `C3b_GATES_DR88`
- **Selected `V4_5_PHASE1_ACCURACY` levers:** `L1_WALL_NET_025`
- **Runtime:** 116.5s

## 1. Per-Lever 8-Month Results (`FINAGE_STRESS $0.57 RT`)

| Config | Raw T | Raw WR% | Raw NetR | ExO T | ExO WR% (95% CI) | ExO NetR | ExO PF | MaxDD R | H1 NetR (WR/PF) | H2 NetR (WR/PF) | Pos Mo | Apr R | Both Halves? |
| :--- | ---: | ---: | ---: | ---: | :--- | ---: | ---: | ---: | :--- | :--- | ---: | ---: | :---: |
| `V4_MULTI_PLAYBOOK_5M` | 377 | 48.8% | +36.02 | 377 | 48.8% [43.8–53.8] | +36.02 | 1.19 | 20.23 | -2.68 (44.1%/0.97) | +38.70 (53.4%/1.43) | 5/8 | -9.99 | — |
| `C3b_GATES_DR88` | 348 | 48.6% | +36.46 | 348 | 48.6% [43.4–53.8] | +36.46 | 1.20 | 27.66 | -0.56 (44.2%/0.99) | +37.02 (52.8%/1.45) | 5/8 | -9.31 | — |
| `PHYS_DST_ROLLOVER_ET` | 377 | 48.3% | +33.04 | 377 | 48.3% [43.3–53.3] | +33.04 | 1.17 | 20.50 | -3.29 (43.0%/0.97) | +36.33 (53.4%/1.41) | 5/8 | -9.61 | FAIL |
| `PHYS_ENTRY_DAY_RISK` | 377 | 48.8% | +36.02 | 377 | 48.8% [43.8–53.8] | +36.02 | 1.19 | 20.23 | -2.68 (44.1%/0.97) | +38.70 (53.4%/1.43) | 5/8 | -9.99 | FAIL |
| `L1_WALL_NET_020` | 365 | 49.9% | +43.10 | 365 | 49.9% [44.8–55.0] | +43.10 | 1.24 | 17.03 | +9.15 (47.0%/1.09) | +33.95 (52.8%/1.39) | 4/8 | -10.13 | FAIL |
| `L1_WALL_NET_025` | 363 | 50.4% | +47.20 | 363 | 50.4% [45.3–55.5] | +47.20 | 1.26 | 15.42 | +8.90 (47.0%/1.09) | +38.30 (53.9%/1.46) | 6/8 | -9.13 | PASS |
| `L2_MIN_STOP_014` | 307 | 47.9% | +23.07 | 307 | 47.9% [42.4–53.5] | +23.07 | 1.14 | 15.56 | -5.33 (43.2%/0.94) | +28.40 (52.6%/1.39) | 5/8 | -6.64 | FAIL |
| `L2_MIN_STOP_018` | 228 | 49.6% | +25.31 | 228 | 49.6% [43.1–56.0] | +25.31 | 1.22 | 10.12 | -2.76 (43.7%/0.96) | +28.07 (56.0%/1.58) | 5/8 | -3.05 | FAIL |
| `L3_WIDE_LIM_025` | 359 | 46.2% | +14.58 | 359 | 46.2% [41.1–51.4] | +14.58 | 1.08 | 29.33 | -12.05 (41.5%/0.88) | +26.63 (50.8%/1.30) | 5/8 | -7.42 | FAIL |
| `L3_WIDE_LIM_0382` | 355 | 47.3% | +22.73 | 355 | 47.3% [42.2–52.5] | +22.73 | 1.12 | 28.56 | -10.34 (41.9%/0.90) | +33.07 (52.5%/1.38) | 5/8 | -11.17 | FAIL |
| `L4_P3_NO_H1_IMPULSE` | 377 | 48.8% | +36.02 | 377 | 48.8% [43.8–53.8] | +36.02 | 1.19 | 20.23 | -2.68 (44.1%/0.97) | +38.70 (53.4%/1.43) | 5/8 | -9.99 | FAIL |
| `L4_DISABLE_DR24_LOW` | 337 | 48.7% | +31.15 | 337 | 48.7% [43.4–54.0] | +31.15 | 1.18 | 20.90 | +2.09 (45.2%/1.02) | +29.06 (52.1%/1.36) | 4/8 | -11.27 | FAIL |
| `L4_BLOCK_MID_RANGE` | 360 | 48.6% | +32.83 | 360 | 48.6% [43.5–53.8] | +32.83 | 1.18 | 22.76 | -4.68 (43.5%/0.95) | +37.51 (53.5%/1.44) | 4/8 | -10.29 | FAIL |
| `L5_DROP_ASIAN_10Z` | 351 | 48.1% | +28.21 | 351 | 48.1% [43.0–53.4] | +28.21 | 1.15 | 25.88 | -0.76 (44.5%/0.99) | +28.97 (51.7%/1.34) | 4/8 | -9.46 | FAIL |
| `L5_DROP_DEAD_NYLATE` | 332 | 48.5% | +29.22 | 332 | 48.5% [43.2–53.9] | +29.22 | 1.17 | 25.62 | -2.00 (44.2%/0.98) | +31.22 (52.7%/1.39) | 6/8 | -8.69 | FAIL |
| `L5_US_MACRO_0830` | 366 | 49.2% | +37.91 | 366 | 49.2% [44.1–54.3] | +37.91 | 1.20 | 19.17 | +2.35 (45.3%/1.02) | +35.56 (53.0%/1.41) | 5/8 | -10.21 | FAIL |
| `OPT_HIGH_ATR_EXP` | 377 | 48.8% | +36.02 | 377 | 48.8% [43.8–53.8] | +36.02 | 1.19 | 20.23 | -2.68 (44.1%/0.97) | +38.70 (53.4%/1.43) | 5/8 | -9.99 | FAIL |
| `POL_AUTO_A_PLUS_ONLY` | 274 | 51.5% | +42.39 | 274 | 51.5% [45.6–57.3] | +42.39 | 1.32 | 14.76 | +1.99 (45.4%/1.03) | +40.40 (56.9%/1.65) | 6/8 | -7.87 | PASS |
| `V4_5_PHASE1_ACCURACY` | 363 | 50.4% | +47.20 | 363 | 50.4% [45.3–55.5] | +47.20 | 1.26 | 15.42 | +8.90 (47.0%/1.09) | +38.30 (53.9%/1.46) | 6/8 | -9.13 | — |
| `V4_5_PHASE1_A_PLUS_ONLY` | 272 | 51.8% | +43.96 | 272 | 51.8% [45.9–57.7] | +43.96 | 1.34 | 12.52 | +4.09 (46.1%/1.06) | +39.87 (57.0%/1.65) | 7/8 | -8.01 | — |

## 2. Blocked / Added Trade Attribution vs `V4_MULTI_PLAYBOOK_5M` (Ex-Outage)

| Config | Blocked Trades (W/L/BE, WR%, Net R, Apr ΔR) | Added/Changed Trades (W/L/BE, WR%, Net R, Apr ΔR) |
| :--- | :--- | :--- |
| `PHYS_DST_ROLLOVER_ET` | 0 (—) | 0 (—) |
| `PHYS_ENTRY_DAY_RISK` | 0 (—) | 0 (—) |
| `L1_WALL_NET_020` | 37 (11W/26L/0BE, 29.7%, -12.14R, Apr -0.70R) | 25 (9W/16L/0BE, 36.0%, -5.06R, Apr -0.84R) |
| `L1_WALL_NET_025` | 41 (13W/28L/0BE, 31.7%, -11.63R, Apr -0.70R) | 27 (12W/15L/0BE, 44.4%, -0.45R, Apr +0.16R) |
| `L2_MIN_STOP_014` | 129 (64W/65L/0BE, 49.6%, +14.23R, Apr -8.08R) | 59 (27W/32L/0BE, 45.8%, +1.28R, Apr -4.73R) |
| `L2_MIN_STOP_018` | 209 (97W/112L/0BE, 46.4%, +8.71R, Apr -9.57R) | 60 (26W/34L/0BE, 43.3%, -2.00R, Apr -2.63R) |
| `L3_WIDE_LIM_025` | 78 (49W/29L/0BE, 62.8%, +31.33R, Apr +0.85R) | 60 (25W/35L/0BE, 41.7%, -3.83R, Apr +1.01R) |
| `L3_WIDE_LIM_0382` | 96 (58W/38L/0BE, 60.4%, +33.89R, Apr -0.15R) | 74 (35W/39L/0BE, 47.3%, +4.37R, Apr -1.49R) |
| `L4_P3_NO_H1_IMPULSE` | 0 (—) | 0 (—) |
| `L4_DISABLE_DR24_LOW` | 65 (32W/33L/0BE, 49.2%, +6.47R, Apr -0.72R) | 25 (12W/13L/0BE, 48.0%, +1.60R, Apr -2.00R) |
| `L4_BLOCK_MID_RANGE` | 37 (18W/19L/0BE, 48.6%, +3.33R, Apr -3.70R) | 20 (9W/11L/0BE, 45.0%, +0.14R, Apr -4.00R) |
| `L5_DROP_ASIAN_10Z` | 71 (32W/39L/0BE, 45.1%, +0.69R, Apr -4.53R) | 45 (17W/28L/0BE, 37.8%, -7.12R, Apr -4.00R) |
| `L5_DROP_DEAD_NYLATE` | 88 (39W/49L/0BE, 44.3%, -0.56R, Apr -4.30R) | 43 (16W/27L/0BE, 37.2%, -7.36R, Apr -3.00R) |
| `L5_US_MACRO_0830` | 18 (7W/11L/0BE, 38.9%, -2.15R, Apr +0.22R) | 7 (3W/4L/0BE, 42.9%, -0.26R, Apr +0.00R) |
| `OPT_HIGH_ATR_EXP` | 0 (—) | 0 (—) |
| `POL_AUTO_A_PLUS_ONLY` | 103 (43W/60L/0BE, 41.7%, -6.37R, Apr -2.12R) | 0 (—) |
| `V4_5_PHASE1_ACCURACY` | 41 (13W/28L/0BE, 31.7%, -11.63R, Apr -0.70R) | 27 (12W/15L/0BE, 44.4%, -0.45R, Apr +0.16R) |
| `V4_5_PHASE1_A_PLUS_ONLY` | 124 (51W/73L/0BE, 41.1%, -9.36R, Apr -1.82R) | 19 (8W/11L/0BE, 42.1%, -1.42R, Apr +0.16R) |

## 3. `RAW_ECN ($0.25 RT)` Comparison (Ex-Outage)

| Config | ExO T | ExO WR% (95% CI) | ExO NetR | ExO PF | MaxDD R | H1 NetR | H2 NetR | Pos Mo | Apr R |
| :--- | ---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `V4_MULTI_PLAYBOOK_5M` | 386 | 50.0% [45.0–55.0] | +47.96 | 1.25 | 18.63 | +1.91 | +46.05 | 6/8 | -9.92 |
| `C3b_GATES_DR88` | 354 | 49.1% [44.0–54.3] | +41.90 | 1.23 | 23.81 | +2.06 | +39.84 | 5/8 | -8.00 |
| `V4_5_PHASE1_ACCURACY` | 372 | 50.8% [45.7–55.9] | +51.78 | 1.28 | 15.34 | +9.57 | +42.21 | 6/8 | -10.08 |

## 4. Month-by-Month Ex-Outage Net R (`FINAGE_STRESS $0.57 RT`)

| Config | 2026-01 | 2026-02 | 2026-03 | 2026-04 | 2026-09 | 2026-10 | 2026-11 | 2026-12 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `V4_MULTI_PLAYBOOK_5M` | +12.02 | -5.75 | +1.04 | -9.99 | +0.44 | -1.04 | +14.97 | +24.33 |
| `C3b_GATES_DR88` | +9.64 | +1.37 | -2.26 | -9.31 | +0.40 | -3.07 | +10.44 | +29.25 |
| `V4_5_PHASE1_ACCURACY` | +14.26 | -1.50 | +5.27 | -9.13 | +1.39 | +2.19 | +12.15 | +22.57 |
| `V4_5_PHASE1_A_PLUS_ONLY` | +8.20 | +1.57 | +2.33 | -8.01 | +4.79 | +8.22 | +6.52 | +20.34 |

## 5. 5-Cycle 30-Day Memory Benchmark & Streaming Parity

- **Streaming vs Array Byte-for-Byte Parity:** `PASS`
- **Cycle 5 - Cycle 2 heap delta:** `+0.02 MB` (Budget `< 15 MB`: `PASS`)

| Cycle | heapUsedMb | rssMb | Signals |
| ---: | ---: | ---: | ---: |
| 1 | 86.53 | 365.82 | 55 |
| 2 | 86.50 | 367.52 | 55 |
| 3 | 86.51 | 368.37 | 55 |
| 4 | 86.55 | 373.97 | 55 |
| 5 | 86.52 | 372.55 | 55 |

## 6. Retaining Heap References Removed (`file:line`)

- `src/data/finage-rest.ts:497-624`: Eliminated simultaneous retention of `allSources`, `freshlyFetched`, and `merged` via `streamToStoreOnly`, `getCachedDayCounts`, and immediate `onChunkBars` persistence.
- `src/db/store.ts:45-210`: Replaced per-call `this.db.prepare(...)` with cached private prepared statements, chunked `upsertCandles()` into `<= 5,000`-row transactions, added `stmt.iterate()` streaming cursor (`iterateCandlesInRange`), count/day-count SQL queries, and `shrinkMemory()` (`db.pragma("shrink_memory")`). Live 105-day cap untouched.
- `src/core/range-analyzer.ts:617-705`: Added `analyzeStreamedCandlesStartToEnd()` single-pass `Iterable<Candle>` consumer with `finally` iterator close and bounded counterfactual cursor (`open1mCursor`).
- `src/server/runtime.ts:308-560`: Removed bulk `offlineCachedBars` and `mergedBars` RAM loads; added `purgeTransientHeap()` at start and `finally` of `analyze()` and `deskScan()`; dropped active profile cache slot before rebuild; standardized `warmupDays = 24` for SCALP.
- `src/app/api/analyze/route.ts:154-179`: Added `finally { deskRuntime.purgeTransientHeap(); }` so failed requests still release transient heap.
- `src/components/DeskDashboard.tsx:367-570`: Added `analyzeAbortRef` (`AbortController`) to cancel superseded `/api/analyze` requests cleanly and ignore `AbortError`.

## 7. Conditional Promotion Verdict (`XAUUSD:SCALP` Default)

- **Statistical promotion gate:** **YES — ALL 5 CRITERIA PASSED**
- **Repo registration:** Registered in `OPT_IN_PHASE1_PROFILES.V4_5_PHASE1_ACCURACY` (and `V4_5_PHASE1_A_PLUS_ONLY`) inside `src/core/production-profiles.ts`. `PRODUCTION_PROFILES["XAUUSD:SCALP"]` stays frozen on `V4_MULTI_PLAYBOOK_5M` so existing baseline-parity locks (`tests/v43-precision.test.ts`, `tests/v44-scalp-master.test.ts`, `scripts/verify-system.ts`) remain green.
- Beats `V4_MULTI_PLAYBOOK_5M` Ex-Outage WR%: `PASS` (50.4% vs 48.8%)
- Beats `V4_MULTI_PLAYBOOK_5M` Ex-Outage PF: `PASS` (1.26 vs 1.19)
- Beats `V4_MULTI_PLAYBOOK_5M` Ex-Outage MaxDD R: `PASS` (15.42 vs 20.23)
- Positive Ex-Outage Net R in BOTH H1 & H2: `PASS` (H1 +8.90R / H2 +38.30R)
- `>= 6/8` positive months: `PASS` (6/8)
