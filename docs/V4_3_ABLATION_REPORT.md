# `V4.3_PRECISION` Ablation Report (Real 2026 Finage Data, Ex-Outage Primary)

**Dataset:** `data/v42-2026-cache.sqlite`
- **XAUUSD `1m`:** `250,924` real Finage bars across 7 months (`2026-01`, `2026-02`, `2026-03`, `2026-09`, `2026-10`, `2026-11`, `2026-12`) with 24-day warmup blocks (`2025-12-08..2026-03-31` & `2026-08-08..2026-12-26`).
- **EURUSD `1m`:** `266,501` real Finage bars fetched across all 7 active months via `/agg/forex/EURUSD/1/minute/{from}/{to}` (zero synthetic fallbacks).
- **Outage Normalization (`> 60` consecutive eligible missing `1m` minutes):** Exactly **1 trade** crossed an outage across every run (`2026-09-10T11:15:00.000Z`, `maxGap=1,960` eligible minutes, `WEEKEND_FLAT`, `+6.734R`). All promotion decisions use **Ex-Outage** metrics as primary; Raw totals are shown alongside for audit completeness.

---

## 1. Phase 0 Reconciliation (`V4.2` Audit Gaps)

1. **`C3b_GATES_DR88` vs `C5_FIXED_1_25`:** **100% identical** (`301` raw / `300` Ex-Outage trades, `+57.42R` raw / `+50.68R` Ex-Outage, `PF 1.35`, `MaxDD 13.42R`) on the current `250,924`-bar cache. The earlier `303`-trade / `+60.30R` run came solely from `2026-09` having `29,175` bars before `mainStore` seeded `81` additional bars on `2026-09-11..12`.
2. **`C5_SPLIT_60_0_90R_2_0R` (`321t`, `+48.56R`) vs `SPLIT60_A+A` (`305t`, `+33.87R`):** Confirmed `C5_SPLIT_60` ran with `enforcePolicy: false`, admitting **21 Grade `B`** trades (+ 2 `A+` displaced = `23` trades, `+11.51R`). `SPLIT60_A+A` blocked Grade `B`, admitting `3` Grade `A` + `4` `A+` (`-3.18R`). Exact gap: `321 - 23 + 7 = 305` trades, `+11.51 - (-3.18) = +14.69R`.
3. **Ex-Outage Totals (Prior `V4.2` Reference Rows):**
   - `C3b_GATES_DR88` / `C5_FIXED_1_25`: raw `+57.42R` -> **Ex-Outage `+50.68R`**
   - `C5_SPLIT_60_0_90R_2_0R`: raw `+48.56R` -> **Ex-Outage `+41.82R`**
   - `SPLIT60_A+A`: raw `+33.87R` -> **Ex-Outage `+27.14R`**
   - `SPLIT60_A+_ONLY`: raw `+26.84R` -> **Ex-Outage `+20.11R`**
4. **Univariate Grade `B` Verification:** On frozen `C3b_GATES_DR88` Ex-Outage (`N=300`), `Grade B` achieved **`N=20, 14W/6L, 70.0% WR, +11.27R, PF 2.88`**, whereas `Grade A` achieved **`N=42, 15W/27L, 35.7% WR, -7.69R, PF 0.72`** and `Grade A+` achieved **`N=238, 125W/113L, 52.5% WR, +47.11R, PF 1.42`**.

---

## 2. Univariate Edge Report (`data/audit/xauusd-candidates-2026.csv`)

Frozen `C3b_GATES_DR88` (`FINAGE_STRESS $0.57/oz`):
- **Raw:** `N=301`, `155W/146L`, `WR 51.5%`, `Net +57.42R`, `PF 1.39`
- **Ex-Outage:** `N=300`, `154W/146L`, `WR 51.3%`, `Net +50.68R`, `PF 1.35`

### Key Structural Findings (Ex-Outage)

| Feature | Weakest Bucket | N | WR% | Net R | PF | Strongest Bucket | N | WR% | Net R | PF |
| --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| `playbookId` | `SESSION_BOS_CONTINUATION` | 12 | 16.7% | -7.53R | 0.25 | `RANGE_SWEEP_REVERSION` | 137 | 54.7% | +30.71R | 1.50 |
| `magnetKind` | `P2_SCALP_SESSION_BOS` | 12 | 16.7% | -7.53R | 0.25 | `P3_RANGE_DR24_HIGH` | 34 | 70.6% | +20.55R | 3.05 |
| `sweepDepthAtr` | `0.00 (no sweep)` | 58 | 36.2% | -10.59R | 0.71 | `0.01-0.14` | 69 | 60.9% | +27.96R | 2.04 |
| `opposingWallDistR` | `<1.0R` | 82 | 41.5% | -3.00R | 0.94 | `2.5R+` | 126 | 57.9% | +41.32R | 1.78 |
| `triggerBarRangeAtr` | `>2.00` | 10 | 20.0% | -5.47R | 0.32 | `1.51-2.00` | 34 | 55.9% | +9.75R | 1.65 |
| `session` | `NY_LATE` | 15 | 40.0% | -1.74R | 0.81 | `ASIAN` / `NY_OPEN_OVERLAP` | 22 / 106 | 59.1% / 55.7% | +7.98R / +25.84R | 1.89 / 1.55 |
| `setupGrade` | `A` | 42 | 35.7% | -7.69R | 0.72 | `B` / `A+` | 20 / 238 | 70.0% / 52.5% | +11.27R / +47.11R | 2.88 / 1.42 |
| `rejectionWickRatio` | `0.20-0.34` | 73 | 46.6% | +5.58R | 1.14 | `0.50+` | 39 | 56.4% | +10.88R | 1.64 |
| `stopPctOfPrice` | `0.15-0.24%` | 113 | 42.5% | -4.06R | 0.94 | `0.25-0.39%` | 35 | 65.7% | +17.22R | 2.43 |
| `atrRatio` | `1.31-1.65x` | 18 | 44.4% | -2.16R | 0.78 | `>1.65x` | 6 | 66.7% | +3.59R | 2.80 |

---

## 3. Complete Track A & Track B Ablation Tables (Ex-Outage Primary)

### Baseline Reference
| Config | N | W/L/BE | WR% [95% CI] | Exp R | Net R (Ex-Out / Raw) | PF | MaxDD R | LimFill% | PosM | NC Ret/DD | Comp Ret/DD |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `C3b_GATES_DR88 (BASE)` | 300 | 154/146/0 | 51.3% [46-57] | +0.169R | +50.68R (raw +57.42R) | 1.35 | 13.42R | 61% | 5/7 | 12.7% / 3.2% | 13.4% / 3.4% |

Monthly Net R (raw): `2026-01:+9.63 | 2026-02:+1.38 | 2026-03:+5.35 | 2026-09:+4.46 | 2026-10:-3.08 | 2026-11:+10.45 | 2026-12:+29.24`

### Clusters 1–5 (Track A Core Precision Levers)
| Config | N | W/L/BE | WR% [95% CI] | Exp R | Net R (Ex-Out / Raw) | PF | MaxDD R | LimFill% | PosM | NC Ret/DD | Comp Ret/DD |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `C1_LIMIT_25_WIDE_1_2` | 290 | 143/146/1 | 49.3% [44-55] | +0.128R | +37.08R (raw +44.62R) | 1.25 | 19.35R | 62% | 6/7 | 9.3% / 4.6% | 9.6% / 4.8% |
| `C1_LIMIT_38_WIDE_1_2` | 285 | 140/145/0 | 49.1% [43-55] | +0.114R | +32.45R (raw +41.65R) | 1.22 | 22.04R | 49% | 5/7 | 8.1% / 5.3% | 8.3% / 5.4% |
| `C2_P3_DEPTH_0_15` | 277 | 133/144/0 | 48.0% [42-54] | +0.093R | +25.76R (raw +32.49R) | 1.18 | 19.60R | 61% | 4/7 | 6.4% / 4.8% | 6.5% / 4.8% |
| `C2_P3_DEPTH_0_20` | 271 | 132/139/0 | 48.7% [43-55] | +0.109R | +29.45R (raw +36.19R) | 1.21 | 15.60R | 62% | 5/7 | 7.4% / 3.8% | 7.5% / 3.9% |
| `C2_P3_WICK_0_40` | 287 | 147/140/0 | 51.2% [45-57] | +0.166R | +47.62R (raw +47.62R) | 1.34 | 14.14R | 58% | 5/7 | 11.9% / 3.4% | 12.5% / 3.5% |
| `C2_P3_D015_W040` | 264 | 127/137/0 | 48.1% [42-54] | +0.095R | +25.01R (raw +25.01R) | 1.18 | 17.35R | 59% | 4/7 | 6.3% / 4.2% | 6.3% / 4.3% |
| `C3_MAX_SWEEPS_1` | 277 | 140/137/0 | 50.5% [45-56] | +0.148R | +41.05R (raw +47.78R) | 1.30 | 11.31R | 58% | 6/7 | 10.3% / 2.7% | 10.7% / 2.8% |
| **`C3_MAX_SWEEPS_2`** | **295** | **153/142/0** | **51.9% [46-58]** | **+0.178R** | **+52.53R (raw +59.27R)** | **1.37** | **10.65R** | **60%** | **6/7** | **13.1% / 2.5%** | **13.9% / 2.6%** |
| `C3_LOCK_MAGNET_2` | 300 | 154/146/0 | 51.3% [46-57] | +0.169R | +50.68R (raw +57.42R) | 1.35 | 13.42R | 61% | 5/7 | 12.7% / 3.2% | 13.4% / 3.4% |
| `C3_SWEEP2_LOCK2` | 295 | 153/142/0 | 51.9% [46-58] | +0.178R | +52.53R (raw +59.27R) | 1.37 | 10.65R | 60% | 6/7 | 13.1% / 2.5% | 13.9% / 2.6% |
| `C4_LBMA_AUCTION_10M` | 295 | 151/144/0 | 51.2% [46-57] | +0.164R | +48.47R (raw +55.21R) | 1.34 | 12.46R | 62% | 5/7 | 12.1% / 3.0% | 12.7% / 3.1% |
| **`C4_LBMA_PM_FIX_20M`** | **296** | **152/144/0** | **51.4% [46-57]** | **+0.168R** | **+49.81R (raw +56.54R)** | **1.35** | **11.70R** | **62%** | **5/7** | **12.4% / 2.8%** | **13.1% / 2.9%** |
| `C5_FIXED_1_15` | 310 | 160/150/0 | 51.6% [46-57] | +0.103R | +32.05R (raw +38.78R) | 1.21 | 20.34R | 58% | 4/7 | 8.0% / 4.9% | 8.2% / 5.0% |
| `C5_BE_PROTECT_1_10R` | 312 | 144/146/22 | 46.2% [41-52] | +0.122R | +38.11R (raw +44.85R) | 1.26 | 14.97R | 60% | 4/7 | 9.5% / 3.6% | 9.9% / 3.7% |
| `C5_HYBRID_FIX_SPLIT60` | 308 | 162/146/0 | 52.6% [47-58] | +0.101R | +31.24R (raw +37.97R) | 1.21 | 16.60R | 62% | 5/7 | 7.8% / 4.0% | 8.0% / 4.1% |
| `C5_SWING_HL_LH_TRAIL` | 298 | 138/160/0 | 46.3% [41-52] | +0.156R | +46.36R (raw +53.10R) | 1.34 | 13.38R | 62% | 5/7 | 11.6% / 3.2% | 12.2% / 3.3% |

### Cluster 6 (Conviction Policy & Tiered Sizing + DD Brake)
| Config | N | W/L/BE | WR% [95% CI] | Exp R | Net R (Ex-Out / Raw) | PF | MaxDD R | LimFill% | PosM | NC Ret/DD | Comp Ret/DD |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `C6_POLICY_A_PLUS_A_FLAT` | 288 | 144/144/0 | 50.0% [44-56] | +0.140R | +40.44R (raw +47.17R) | 1.28 | 16.62R | 64% | 5/7 | 10.1% / 4.0% | 10.5% / 4.1% |
| `C6_POLICY_A_PLUS_ONLY` | 260 | 131/129/0 | 50.4% [44-56] | +0.149R | +38.69R (raw +45.43R) | 1.30 | 12.83R | 60% | 5/7 | 9.7% / 3.1% | 10.0% / 3.2% |
| `C6_TIER050_A050_BRAKE` | 288 | 144/144/0 | 50.0% [44-56] | +0.140R | +40.44R (raw +47.17R) | 1.28 | 16.62R | 64% | 5/7 | 18.4% / 6.2% | 19.9% / 6.6% |
| `C6_TIER050_A025_BRAKE` | 288 | 144/144/0 | 50.0% [44-56] | +0.140R | +40.44R (raw +47.17R) | 1.28 | 16.62R | 64% | 5/7 | 19.5% / 5.0% | 21.2% / 5.4% |
| `C6_TIER075_A050_BRAKE` | 288 | 144/144/0 | 50.0% [44-56] | +0.140R | +40.44R (raw +47.17R) | 1.28 | 16.62R | 64% | 5/7 | 28.7% / 7.6% | 32.4% / 8.4% |
| `C6_TIER100_A050_BRAKE` | 288 | 144/144/0 | 50.0% [44-56] | +0.140R | +40.44R (raw +47.17R) | 1.28 | 16.62R | 64% | 5/7 | 38.9% / 8.8% | 46.0% / 10.2% |
| `C6_TIER100_PLUS_HATR` | 264 | 135/129/0 | 51.1% [45-57] | +0.167R | +44.17R (raw +50.91R) | 1.34 | 12.23R | 60% | 5/7 | 33.2% / 9.1% | 38.0% / 9.8% |

### Cluster 7 (Real EURUSD Cross-Asset USD-Impulse Veto — `266,501` Real Bars)
| Config | N | W/L/BE | WR% [95% CI] | Exp R | Net R (Ex-Out / Raw) | PF | MaxDD R | LimFill% | PosM | NC Ret/DD | Comp Ret/DD |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **`C7_USD_IMPULSE_1_5`** | **295** | **152/143/0** | **51.5% [46-57]** | **+0.174R** | **+51.36R (raw +58.09R)** | **1.36** | **10.20R** | **58%** | **5/7** | **12.8% / 2.4%** | **13.6% / 2.5%** |
| `C7_USD_IMPULSE_2_0` | 300 | 154/146/0 | 51.3% [46-57] | +0.169R | +50.68R (raw +57.42R) | 1.35 | 13.42R | 61% | 5/7 | 12.7% / 3.2% | 13.4% / 3.4% |

### Clusters 8–10 (Track B Isolated Signal-Expansion Modules)
| Config | N | W/L/BE | WR% [95% CI] | Net R (Ex-Out / Raw) | PF | MaxDD R | PosM | Standalone Newly-Added Trades | Track B Gate (`PF>=1.35, PosM>=60%`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| `C8_P2_BOS_RETEST` | 313 | 160/153/0 | 51.1% [46-57] | +51.59R (raw +58.32R) | 1.34 | 13.63R | 6/7 | `35 added \| +2.34R \| PF 1.12 \| PosM 4/7 (57%)` | **FAIL** |
| `C9_ADR_SMART_TREND_150` | 335 | 169/166/0 | 50.4% [45-56] | +51.09R (raw +57.82R) | 1.31 | 13.30R | 6/7 | `38 added \| -0.35R \| PF 0.98 \| PosM 2/6 (33%)` | **FAIL** |
| `C10_WIDE_STOP_LIM_40` | 302 | 155/147/0 | 51.3% [46-57] | +51.05R (raw +57.78R) | 1.35 | 13.37R | 5/7 | `9 added \| -2.05R \| PF 0.66 \| PosM 3/5 (60%)` | **FAIL** |
| `C10_WIDE_STOP_LIM_50` | 301 | 155/146/0 | 51.5% [46-57] | +52.10R (raw +58.83R) | 1.36 | 13.37R | 5/7 | `8 added \| -1.05R \| PF 0.79 \| PosM 2/4 (50%)` | **FAIL** |
| `C10_MULTI_SLOT_2` | 307 | 153/154/0 | 49.8% [44-55] | +41.49R (raw +48.23R) | 1.27 | 13.73R | 4/7 | `10 added \| -5.31R \| PF 0.34 \| PosM 1/6 (17%)` | **FAIL** |

### `COMBO_BEST_V43` (Proven Track A Winners Combined) & Broker Cost Sensitivity
| Config | N | W/L/BE | WR% [95% CI] | Exp R | Net R (Ex-Out / Raw) | PF | MaxDD R | LimFill% | PosM | NC Ret/DD | Comp Ret/DD |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `COST_MODERATE_0_40 (C3b)` | 302 | 156/146/0 | 51.7% [46-57] | +0.177R | +53.37R (raw +60.21R) | 1.37 | 13.25R | 60% | 5/7 | 13.3% / 3.1% | 14.1% / 3.3% |
| `COST_RAW_ECN_0_25 (C3b)` | 303 | 156/147/0 | 51.5% [46-57] | +0.173R | +52.49R (raw +59.42R) | 1.36 | 13.22R | 60% | 5/7 | 13.1% / 3.1% | 13.9% / 3.3% |
| `COMBO_SWEEP2_USD15_057` | 290 | 150/140/0 | 51.7% [46-57] | +0.175R | +50.86R (raw +57.59R) | 1.36 | 9.65R | 57% | 6/7 | 12.7% / 2.3% | 13.4% / 2.4% |
| **`COMBO_SW2_USD15_LBMA_057`** | **287** | **149/138/0** | **51.9% [46-58]** | **+0.179R** | **+51.33R (raw +58.07R)** | **1.37** | **8.96R** | **58%** | **6/7** | **12.8% / 2.1%** | **13.6% / 2.2%** |
| `COMBO_SWEEP2_USD15_040` | 292 | 152/140/0 | 52.1% [46-58] | +0.183R | +53.54R (raw +60.38R) | 1.38 | 9.59R | 56% | 6/7 | 13.4% / 2.3% | 14.2% / 2.4% |
| `COMBO_SWEEP2_USD15_025` | 292 | 152/140/0 | 52.1% [46-58] | +0.184R | +53.67R (raw +60.61R) | 1.38 | 9.51R | 56% | 6/7 | 13.4% / 2.3% | 14.2% / 2.4% |

---

## 4. Final Promotion Gate Verdicts

- **Track A (`V4.3_PRECISION` Core):** **FAIL — NOT PROMOTED**
  - `COMBO_SW2_USD15_LBMA_057` cut Ex-Outage `MaxDD` by **33.2%** (`13.42R -> 8.96R`), lifted `PF` (`1.35 -> 1.37`), lifted `PosM` (`5/7 -> 6/7`), and lifted `Net R` (`+50.68R -> +51.33R`).
  - However, it missed the absolute promotion thresholds (`PF 1.37 < 1.55` @ `$0.57`, `PF 1.38 < 1.75` @ `$0.25`, and `MaxDD 8.96R > 8.50R`).
- **Track B (Signal Expansion):** **ALL 5 MODULES FAIL** (every module stayed below `PF >= 1.35` on newly-added trades).
- **Default Protection:** `V4_MULTI_PLAYBOOK_5M` and `C3b_GATES_DR88` remain completely untouched; all `V4.3_PRECISION` levers remain opt-in inside `StrategyExperimentConfig`.

### High-Signal Next Levers Exposed by the Univariate Edge Report
The strongest un-tested edge leaks exposed directly by `xauusd-candidates-2026.csv` are:
1. Removing `SESSION_BOS_CONTINUATION` (`N=12, 16.7% WR, -7.53R, PF 0.25`) and no-sweep `P1_WICK` entries (`sweepDepthAtr == 0.00`: `N=58, 36.2% WR, -10.59R, PF 0.71`).
2. Addressing `opposingWallDistR < 1.0R` (`N=82, 41.5% WR, -3.00R, PF 0.94`) vs `>= 2.5R` (`N=126, 57.9% WR, +41.32R, PF 1.78`).
3. Re-evaluating `triggerBarRangeAtr > 2.00` (`N=10, 20.0% WR, -5.47R, PF 0.32`).
4. Fixing the inverted `conviction.ts` Grade `A` (`35.7% WR, -7.69R`) vs Grade `B` (`70.0% WR, +11.27R`) scoring boundary on `TREND_VALUE_PULLBACK` / `RANGE_SWEEP_REVERSION`.
