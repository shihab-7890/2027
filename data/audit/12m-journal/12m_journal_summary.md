# 12-Month Manual Trading Journal Summary (2026)

> **HONEST DATA COVERAGE AUDIT (Local Repo — No Synthetic Data):**
> - Source file: `data/audit/phase10c-11/source-data/02_RAW_1M_CANDLES.csv` (SHA-256 `321c6cf67f9069d617472ff498224846a827031f6925f0b706a3d4f8676ffe80`; no `data/finage-desk.sqlite` exists in checkout).
> - Sealed cutoff enforced: strictly `< 2026-12-30T00:00:00Z`.
> - **6 of 12 evaluation months present in full** (`2026-01`, `2026-02`, `2026-03`, `2026-04`, `2026-08`, `2026-12`).
> - **2 warmup-only partial months** (`2026-07` from Jul 8, `2026-11` from Nov 8 — no preceding 24-day warmup, not evaluated).
> - **4 months completely missing from local store** (`2026-05`, `2026-06`, `2026-09`, `2026-10`).

## 1. Monthly Coverage & Performance Table (Primary: `E02`)
| Month | Status | Signals | Max 2h | Fills (S) | WR% (S) | ZERO_COST R | STRESS_COST R | Cost Drag/Fill | Max DD% | #1 Loss Reason |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 2026-01 | FULL_EVAL | 60 | 3 | 42 | 54.8% | +13.40R | +9.42R | -0.095R | 1.20% | LOSS_IMMEDIATE_BLOWOUT (-10.06R) |
| 2026-02 | FULL_EVAL | 66 | 4 | 49 | 46.9% | +6.16R | +4.85R | -0.027R | 1.24% | LOSS_IMMEDIATE_BLOWOUT (-14.00R) |
| 2026-03 | FULL_EVAL | 61 | 3 | 39 | 46.2% | +1.27R | +1.07R | -0.005R | 2.96% | LOSS_IMMEDIATE_BLOWOUT (-11.00R) |
| 2026-04 | FULL_EVAL | 58 | 3 | 38 | 34.2% | -9.84R | -9.00R | 0.022R | 3.51% | LOSS_IMMEDIATE_BLOWOUT (-17.00R) |
| 2026-05 | MISSING | - | - | - | - | - | - | - | - | MISSING |
| 2026-06 | MISSING | - | - | - | - | - | - | - | - | MISSING |
| 2026-07 | WARMUP_ONLY | - | - | - | - | - | - | - | - | WARMUP_ONLY |
| 2026-08 | FULL_EVAL | 74 | 4 | 53 | 52.8% | +10.90R | +7.64R | -0.062R | 1.46% | LOSS_IMMEDIATE_BLOWOUT (-15.00R) |
| 2026-09 | MISSING | - | - | - | - | - | - | - | - | MISSING |
| 2026-10 | MISSING | - | - | - | - | - | - | - | - | MISSING |
| 2026-11 | WARMUP_ONLY | - | - | - | - | - | - | - | - | WARMUP_ONLY |
| 2026-12 | FULL_EVAL | 82 | 5 | 46 | 67.4% | +31.51R | +22.91R | -0.187R | 0.91% | LOSS_IMMEDIATE_BLOWOUT (-7.00R) |
| **6M Available Total** | **6 FULL** | **401** | **5** | **267** | **50.94%** | **+53.40R** | **+36.89R** | **-0.062R** | **4.09%** | `LOSS_IMMEDIATE_BLOWOUT` |
| **5M Ex-Dec Total** | **5 FULL** | **319** | **4** | **221** | **47.51%** | **+21.89R** | **+13.98R** | **-0.036R** | **4.09%** | - |

### Profile Parity Comparison (Same 6 Available 2026 Months)
| Profile | ZERO Fills | ZERO_COST R | STRESS Fills | STRESS WR% | STRESS PF | STRESS_COST R | STRESS DD% |
|---|---:|---:|---:|---:|---:|---:|---:|
| **E02 (Primary Journal)** | 279 | +53.40R | 267 | 50.94% | 1.29 | +36.89R | 4.09% |
| **B0 (`V4_5_COMPOUNDER`)** | 258 | +43.22R | 251 | 50.20% | 1.25 | +30.60R | 4.09% |
| **EXP-002 (`OM_MIN_STOP_1_5`)** | 61 | +14.77R | 62 | 51.61% | 1.31 | +9.17R | 1.43% |

> **Note:** `19` trades filled under `ZERO_COST` were skipped/displaced under `STRESS_COST` due to fill-time cost/RR gating and downstream cooldown/state changes.

## 2. Loss Autopsy Roll-Up (Ranked Biggest Leak → Smallest)
| Rank | Loss Tag | Count | Stress R Lost | Share of Losses | Avg SL ($) | Avg Cost Drag (R) |
|---:|---|---:|---:|---:|---:|---:|
| 1 | `LOSS_IMMEDIATE_BLOWOUT` | 74 | -74.06R | 56.5% | $9.73 | 0.07R |
| 2 | `LOSS_COUNTER_HTF_TREND` | 23 | -23.02R | 17.6% | $9.63 | 0.07R |
| 3 | `LOSS_NEAR_MISS_REVERSAL` | 17 | -17.00R | 13.0% | $9.71 | 0.07R |
| 4 | `LOSS_COST_FLIPPED` | 8 | -8.00R | 6.1% | $4.52 | 0.12R |
| 5 | `LOSS_BURST_CHOP_REENTRY` | 6 | -6.00R | 4.6% | $12.24 | 0.06R |
| 6 | `LOSS_FORCED_OR_TIME` | 3 | -0.83R | 2.3% | $28.35 | 0.02R |

## 3. Win Profile Roll-Up
- **Total wins (STRESS):** 136 / 267 (50.94%)
- **Avg win R (STRESS):** +1.22R
- **Median MFE (all wins):** +1.38R | **Avg profit giveback (all trades):** 0.78R
- **Win tags:** WIN_CLEAN_DIRECT=46 | WIN_DEEP_HEAT_RECOVERY=44 | WIN_HIGH_COST_SURVIVOR=18 | WIN_STANDARD=28

### Best & Worst Session × Setup Pockets (STRESS_COST)
| Pocket | Fills | W/L | WR% | Stress R |
|---|---:|---:|---:|---:|
| NY_OPEN_OVERLAP × P1 | 36 | 26/10 | 72.2% | +21.05R |
| LONDON_OPEN × P1 | 37 | 21/16 | 56.8% | +9.48R |
| NY_OPEN_OVERLAP × P3 | 54 | 27/27 | 50.0% | +6.72R |
| LONDON_OPEN × P3 | 37 | 19/18 | 51.4% | +6.35R |
| LONDON_MID × P3 | 27 | 15/12 | 55.6% | +6.30R |
| ASIAN × P3 | 9 | 6/3 | 66.7% | +4.36R |
| NY_LATE × P1 | 12 | 6/6 | 50.0% | +2.02R |
| NY_LATE × P3 | 7 | 2/5 | 28.6% | -2.47R |
| ASIAN × P1 | 11 | 3/8 | 27.3% | -4.21R |
| LONDON_MID × P1 | 37 | 11/26 | 29.7% | -12.71R |

## 4. Top 5 Worst 2-Hour Signal Bursts of 2026
(Total burst episodes ≥3 signals in 2h: **36**, combined Stress R: **+19.37R**)

| Burst | Window (UTC) | Signals | Filled / Pend / Ovlp | ZERO R | STRESS R | Setups |
|---|---|---:|---|---:|---:|---|
| B001 | 2026-01-06T06:55Z → 2026-01-06T07:50Z | 3 | 1/0/2 | -1.00R | -1.00R | P1_LONG |
| B008 | 2026-03-04T13:20Z → 2026-03-04T15:05Z | 3 | 1/2/0 | -1.00R | -1.00R | P3_SHORT|P3_LONG |
| B009 | 2026-03-10T06:40Z → 2026-03-10T08:10Z | 3 | 1/2/0 | -1.00R | -1.00R | P1_LONG |
| B018 | 2026-04-16T08:45Z → 2026-04-16T09:45Z | 3 | 1/0/2 | -1.00R | -1.00R | P3_LONG |
| B020 | 2026-08-03T14:40Z → 2026-08-03T15:30Z | 3 | 1/0/2 | -1.00R | -1.00R | P1_SHORT |

## 5. Checklist Handoff — Top 3 Data-Backed Leaks to Fix Next
1. **`LOSS_IMMEDIATE_BLOWOUT` (74 trades, -74.06R):** More than half of all losers never even reach +0.50R — focus on entry location / regime edge rather than trailing stops.
2. **`LOSS_COUNTER_HTF_TREND` (23 trades, -23.02R):** Second-largest leak; inspect exact timestamps in [master_trade_journal_2026.csv](master_trade_journal_2026.csv).
3. **`LOSS_NEAR_MISS_REVERSAL` (17 trades, -17.00R):** Third-largest leak; pair with real live bid/ask quotes to verify whether actual spread matches `RAW_ECN` ($0.25/oz) vs `FINAGE_STRESS` ($0.57/oz) — gap between `ZERO_COST` (+53.40R) and `STRESS_COST` (+36.89R) is **-16.51R** across 267 fills!
