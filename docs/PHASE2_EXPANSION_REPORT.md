# PHASE 2 — `V4_5_PHASE1_A_PLUS_ONLY` Finalization & Horizontal Signal Expansion Report

- **Dataset:** `data/v42-2026-cache.sqlite` (8 real Finage XAUUSD months: `2026-01, 02, 03, 04, 09, 10, 11, 12`, `24d` warmup each, `285,956` cached 1m bars)
- **Splits:** `H1 = Jan–Apr 2026`, `H2 = Sep–Dec 2026`
- **Sunday-stub PDH/PDL audit (`gautam-sweep.ts`):** `39 / 39` short (`< 6h`) Sunday reopen sessions skipped so Monday keeps Friday's full-day `PDH/PDL`.
- **Runtime:** 160.4s

## Part A — `V4_5_PHASE1_A_PLUS_ONLY` Refinements (`$0.57 / $0.40 / $0.25`, `DST_ET`, `OPT_HIGH_ATR_EXP`, DD Protection)

| Config | ExO T | WR% [95% CI] | NetR | PF | MaxDD | H1 R | H2 R | Pos/Red | WorstMo | Jan | Feb | Mar | Apr | Sep | Oct | Nov | Dec |
| :--- | ---: | :--- | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `V4_5_A_PLUS ($0.57)` | 272 | 51.8% [45.9–57.7] | +43.96 | 1.34 | 12.52 | +4.09 | +39.87 | 7/1 | -8.01 | +8.20 | +1.57 | +2.33 | -8.01 | +4.79 | +8.22 | +6.52 | +20.34 |
| `V4_5_A_PLUS ($0.40)` | 277 | 51.6% [45.8–57.5] | +43.81 | 1.33 | 13.39 | +2.26 | +41.55 | 7/1 | -8.99 | +8.24 | +1.58 | +1.43 | -8.99 | +3.90 | +8.25 | +6.53 | +22.87 |
| `V4_5_A_PLUS ($0.25)` | 279 | 51.3% [45.4–57.1] | +41.67 | 1.31 | 14.59 | +1.06 | +40.61 | 7/1 | -8.95 | +8.24 | +1.59 | +0.18 | -8.95 | +3.87 | +7.30 | +6.53 | +22.91 |
| `V4_5_A_PLUS + DST_ET ($0.57)` | 272 | 51.5% [45.5–57.4] | +41.49 | 1.32 | 12.52 | +3.99 | +37.50 | 7/1 | -7.63 | +8.20 | +1.09 | +2.33 | -7.63 | +4.79 | +6.59 | +6.52 | +19.60 |
| `V4_5_A_PLUS + DST_ET ($0.25)` | 279 | 50.9% [45.1–56.7] | +39.40 | 1.29 | 14.59 | +0.99 | +38.41 | 7/1 | -8.56 | +8.24 | +1.13 | +0.18 | -8.56 | +3.87 | +5.80 | +6.53 | +22.21 |
| `V4_5_A_PLUS + HIGH_ATR_EXP (0.75x)` | 277 | 52.7% [46.8–58.5] | +48.77 | 1.37 | 12.18 | +7.88 | +40.89 | 7/1 | -7.03 | +9.14 | +3.44 | +2.33 | -7.03 | +4.79 | +8.22 | +6.52 | +21.36 |
| `V4_5_A_PLUS + HIGH_ATR_EXP (1.0x)` | 277 | 52.7% [46.8–58.5] | +50.37 | 1.38 | 12.18 | +9.14 | +41.23 | 7/1 | -6.70 | +9.45 | +4.06 | +2.33 | -6.70 | +4.79 | +8.22 | +6.52 | +21.70 |
| `V4_5_A_PLUS + MTD_LADDER_SOFT` | 272 | 51.8% [45.9–57.7] | +44.09 | 1.36 | 9.77 | +4.22 | +39.87 | 7/1 | -6.74 | +8.20 | +1.09 | +1.68 | -6.74 | +4.79 | +8.22 | +6.52 | +20.34 |
| `V4_5_A_PLUS + MTD_LADDER_SOFT ($0.25)` | 279 | 51.3% [45.4–57.1] | +40.67 | 1.33 | 13.74 | +0.06 | +40.61 | 6/2 | -6.92 | +8.24 | +1.11 | -2.37 | -6.92 | +3.87 | +7.30 | +6.53 | +22.91 |
| `V4_5_A_PLUS + HIGH_VOL_STOP_018` | 144 | 53.5% [45.3–61.4] | +28.52 | 1.43 | 5.66 | +6.43 | +22.09 | 8/0 | +0.04 | +0.04 | +1.38 | +4.73 | +0.28 | +1.58 | +6.68 | +2.95 | +10.88 |
| `V4_5_A_PLUS + STOP_018_COSTR10` | 227 | 50.2% [43.8–56.7] | +28.40 | 1.25 | 13.05 | +3.35 | +25.05 | 7/1 | -8.64 | +8.19 | +1.59 | +2.21 | -8.64 | +1.21 | +14.55 | +1.46 | +7.83 |

### `OPT_HIGH_ATR_EXP` Added Trades Inside `AUTO_A_PLUS_ONLY` (`1.65x–2.20x` ATR, `0.75x` Risk)
- **Total added:** `5` trades (`5W / 0L`, `100.0%` WR, weighted `+4.81R`)
- **H1 added:** `4t` (`4W / 0L`, `100.0%` WR, 1x `+5.05R`)
- **H2 added:** `1t` (`1W / 0L`, `100.0%` WR, 1x `+1.36R`)

## Part B — `SWING_V5_RECOVERED` (`1H -> 15m`, 8 Months)

| Config | ExO T (Tr/Mo) | WR% [95% CI] | NetR | PF | MaxDD | H1 R | H2 R | Pos Mo | Swap Drag | MedStop$ | MedStop% | MedCostR | Promo? |
| :--- | ---: | :--- | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | ---: | ---: | :---: |
| `SWING_V5_RECOVERED ($0.57 NoSwap)` | 30 (3.8/mo) | 16.7% [7.3–33.6] | -12.33 | 0.51 | 16.25 | -3.25 | -9.08 | 2/8 | +0.00R | $19.68 | 0.446% | 0.023 | — |
| `SWING_V5_RECOVERED ($0.57+Swap)` | 30 (3.8/mo) | 16.7% [7.3–33.6] | -12.81 | 0.49 | 16.70 | -3.65 | -9.17 | 2/8 | +0.48R | $19.68 | 0.446% | 0.023 | FAIL |
| `SWING_V5_RECOVERED ($0.25+Swap)` | 30 (3.8/mo) | 20.0% [9.5–37.3] | -9.53 | 0.61 | 15.88 | -0.53 | -9.00 | 3/8 | +0.46R | $19.60 | 0.444% | 0.012 | FAIL |

- **Monthly Pearson correlation with `V4_5_PHASE1_A_PLUS_ONLY`:** `0.127`
- **Promotion gate check (`SWING_V5_RECOVERED`):** `{"passed":false,"pfBar":false,"bothHalves":false,"monthsBar":false,"costBar":true}`

## Part C — Patched `src/core/strategies/gautam-sweep.ts` Multi-TF & `MedCostR` Matrix

Evaluated `96` configurations across `1m / 5m / 15m / 1h`, `PDH_PDL_ONLY / PDH_PDL_PLUS_SESSIONS`, `FIXED_1_25 / FIXED_2_00 / FIXED_3_00 / SCALED_50_25_25`, and `minStopPctOfPrice: null | 0.0014 | 0.0018` (`maxStopPctOfPrice: 0.0070`, `hardOpposingWallDistNetR: 0.25`, `maxBarsToTriggerCandle: 8`, Sunday-stub fix ON).

### Top 2 Configs Per Timeframe (`FINAGE_STRESS $0.57` vs `RAW_ECN $0.25`)

| Config | TF | ExO T (Tr/Mo) | WR% | $0.57 NetR | $0.57 PF | H1 R | H2 R | Pos Mo | $0.25 NetR | $0.25 PF | MedStop$ | MedStop% | MedCostR | Corr | Pass? |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| `G_1m_PD+S_SCALED_50_25_25_NOFLR` | 1m | 483 (60.4/mo) | 45.3% | +24.77 | 1.09 | +31.42 | -6.64 | 5/8 | +57.27 | 1.23 | $4.50 | 0.105% | 0.118 | -0.249 | FAIL |
| `G_1m_PD+S_FIXED_3_00_NOFLR` | 1m | 482 (60.3/mo) | 26.8% | +23.01 | 1.07 | +21.62 | +1.39 | 5/8 | +47.39 | 1.14 | $4.52 | 0.106% | 0.118 | -0.352 | FAIL |
| `G_5m_PD+S_FIXED_3_00_NOFLR` | 5m | 325 (40.6/mo) | 28.3% | +10.72 | 1.05 | -1.64 | +12.36 | 5/8 | +16.68 | 1.07 | $8.52 | 0.193% | 0.065 | 0.775 | FAIL |
| `G_5m_PD_SCALED_50_25_25_FLR18bp` | 5m | 74 (9.3/mo) | 44.6% | -1.00 | 0.98 | -2.75 | +1.75 | 3/8 | +3.71 | 1.09 | $11.54 | 0.275% | 0.048 | 0.821 | FAIL |
| `G_15m_PD+S_SCALED_50_25_25_NOFLR` | 15m | 218 (27.3/mo) | 43.1% | -3.06 | 0.97 | -5.28 | +2.22 | 4/8 | -1.25 | 0.99 | $13.50 | 0.312% | 0.041 | 0.628 | FAIL |
| `G_15m_PD+S_FIXED_1_25_NOFLR` | 15m | 243 (30.4/mo) | 43.6% | -5.22 | 0.96 | -12.43 | +7.21 | 5/8 | +1.99 | 1.02 | $13.71 | 0.315% | 0.041 | 0.736 | FAIL |
| `G_1h_PD_FIXED_2_00_NOFLR` | 1h | 19 (2.4/mo) | 36.8% | +0.50 | 1.04 | +1.78 | -1.27 | 4/8 | +0.56 | 1.05 | $18.33 | 0.439% | 0.031 | 0.33 | FAIL |
| `G_1h_PD_FIXED_2_00_FLR14bp` | 1h | 19 (2.4/mo) | 36.8% | +0.50 | 1.04 | +1.78 | -1.27 | 4/8 | +0.56 | 1.05 | $18.33 | 0.439% | 0.031 | 0.33 | FAIL |

### Passing Gautam Modules (`N >= 8`, All 4 Promotion Gates Met): `0`

No Gautam configuration cleared all 4 gates simultaneously with `N >= 8`. Showing top 10 overall by `$0.57` Ex-Outage Net R:

| Config | ExO T | WR% | $0.57 NetR | $0.57 PF | H1 R | H2 R | Pos Mo | $0.25 PF | MedStop$ | MedCostR |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | ---: |
| `G_1m_PD+S_SCALED_50_25_25_NOFLR` | 483 | 45.3% | +24.77 | 1.09 | +31.42 | -6.64 | 5/8 | 1.23 | $4.50 | 0.118 |
| `G_1m_PD+S_FIXED_3_00_NOFLR` | 482 | 26.8% | +23.01 | 1.07 | +21.62 | +1.39 | 5/8 | 1.14 | $4.52 | 0.118 |
| `G_1m_PD+S_FIXED_1_25_NOFLR` | 489 | 46.2% | +18.41 | 1.07 | +19.43 | -1.02 | 5/8 | 1.17 | $4.53 | 0.117 |
| `G_1m_PD+S_FIXED_2_00_NOFLR` | 486 | 34.8% | +16.62 | 1.05 | +25.62 | -9.00 | 4/8 | 1.11 | $4.52 | 0.118 |
| `G_1m_PD_FIXED_3_00_FLR14bp` | 110 | 29.1% | +14.83 | 1.19 | +16.66 | -1.83 | 5/8 | 1.01 | $7.69 | 0.071 |
| `G_1m_PD_FIXED_2_00_FLR14bp` | 110 | 37.3% | +11.84 | 1.17 | +16.66 | -4.82 | 4/8 | 1.09 | $7.69 | 0.071 |
| `G_5m_PD+S_FIXED_3_00_NOFLR` | 325 | 28.3% | +10.72 | 1.05 | -1.64 | +12.36 | 5/8 | 1.07 | $8.52 | 0.065 |
| `G_1m_PD_FIXED_1_25_FLR18bp` | 90 | 50.0% | +10.64 | 1.24 | -3.35 | +14.00 | 5/8 | 1.49 | $9.14 | 0.060 |
| `G_1m_PD_SCALED_50_25_25_FLR18bp` | 90 | 50.0% | +8.85 | 1.20 | -4.03 | +12.88 | 4/8 | 1.44 | $9.14 | 0.060 |
| `G_1m_PD_FIXED_2_00_NOFLR` | 121 | 35.5% | +8.16 | 1.11 | -2.01 | +10.17 | 4/8 | 1.15 | $4.51 | 0.118 |

## Part D — Combined Portfolio Audit & UI Preset Status

- **Passing horizontal modules combined with `V4_5_PHASE1_A_PLUS_ONLY`:** **None** (portfolio remains pure `V4_5_PHASE1_A_PLUS_ONLY`)
- **Concurrency rules:** `maxOpenPositions = 2`, `maxCombinedRiskMult = 1.5`, dedup `30m / 0.25 ATR`.
- **Brand-new non-overlapping signals added (`$0.57`):** `0` (total accepted added: `0`, dup blocked: `0`, max-open blocked: `0`)
- **UI Preset Selector:** Exposed `V4_5_PHASE1_A_PLUS_ONLY` (`V4.5 A+ Wall 0.25 (7/8 Mo)`) and `V4_5_PHASE1_ACCURACY` (`V4.5 Wall 0.25 (All)`) in `DeskDashboard.tsx`, `/api/analyze`, `runtime.ts`, and `resolveScalpProfile()` while keeping default `PRODUCTION_PROFILES["XAUUSD:SCALP"]` frozen on `V4_MULTI_PLAYBOOK_5M`.

| Portfolio | ExO T (Tr/Mo) | WR% | NetR | PF | MaxDD | Calmar | Pos/Red | WorstMo | Jan | Feb | Mar | Apr | Sep | Oct | Nov | Dec |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `V4_5_A_PLUS ($0.57)` | 272 (34/mo) | 51.8% | +43.96 | 1.34 | 12.52 | 3.51 | 7/1 | -8.01 | +8.20 | +1.57 | +2.33 | -8.01 | +4.79 | +8.22 | +6.52 | +20.34 |
| `V4_5_A_PLUS + MTD_LADDER ($0.57)` | 272 (34/mo) | 51.8% | +44.09 | 1.36 | 9.77 | 4.51 | 7/1 | -6.74 | +8.20 | +1.09 | +1.68 | -6.74 | +4.79 | +8.22 | +6.52 | +20.34 |
| `COMBINED ($0.57)` | 272 (34/mo) | 51.8% | +43.96 | 1.34 | 12.52 | 3.51 | 7/1 | -8.01 | +8.20 | +1.57 | +2.33 | -8.01 | +4.79 | +8.22 | +6.52 | +20.34 |
| `COMBINED + MTD_LADDER ($0.57)` | 272 (34/mo) | 51.8% | +44.09 | 1.36 | 9.77 | 4.51 | 7/1 | -6.74 | +8.20 | +1.09 | +1.68 | -6.74 | +4.79 | +8.22 | +6.52 | +20.34 |
| `COMBINED ($0.25)` | 279 (34.9/mo) | 51.3% | +41.67 | 1.31 | 14.59 | 2.86 | 7/1 | -8.95 | +8.24 | +1.59 | +0.18 | -8.95 | +3.87 | +7.30 | +6.53 | +22.91 |

### Monthly Pearson Correlation Matrix (`$0.57` Ex-Outage)

- `V4_5_A_PLUS` vs `SWING_V5_RECOVERED`: `0.127`
- `V4_5_A_PLUS` vs `G_1m_PD+S_SCALED_50_25_25_NOFLR`: `-0.249`
- `SWING_V5_RECOVERED` vs `G_1m_PD+S_SCALED_50_25_25_NOFLR`: `0.376`
