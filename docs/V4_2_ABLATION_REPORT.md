# V4.2_PRO_DESK Multi-Month Causal Ablation Report

**Data Source:** Real Finage `1m` `XAUUSD` candles cached in `data/v42-2026-cache.sqlite` (zero synthetic fallbacks, `0` failed chunks).
- **Block A (`2025-12-08..2026-03-31`):** `112,558` bars (`24d` warmup for `2026-01`, plus `2026-01`, `2026-02`, `2026-03`)
- **Block B (`2026-08-08..2026-12-26`):** `138,366` bars (`24d` warmup for `2026-09`, plus `2026-09`, `2026-10`, `2026-11`, `2026-12`)
- **Total Canonical `1m` Bars:** `250,924`

## Cluster 1: Baseline `V4_MULTI_PLAYBOOK_5M` (`FINAGE_STRESS`)

| Config | Jan | Feb | Mar | Sep | Oct | Nov | Dec | Trades (W/L/BE) | FullW% / Pos% | Net R | PF | MaxDD R/% | Ret% | Ovrnt |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| C1_BASE_V4 | +11.70R | -3.83R | +4.38R | +8.61R | -4.79R | +10.79R | +24.00R | 313 (158/155/0) | 50.5% / 50.5% | **+50.86R** | 1.33 | 12.17R / 3.02% | +13.4% | 6 |

## Cluster 2: Hard Intraday Safety & Data-Gap Shield

| Config | Jan | Feb | Mar | Sep | Oct | Nov | Dec | Trades (W/L/BE) | FullW% / Pos% | Net R | PF | MaxDD R/% | Ret% | Ovrnt |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| C2a_SAFETY | +10.94R | -4.00R | +4.38R | +14.33R | -6.62R | +10.79R | +24.00R | 313 (158/154/1) | 48.9% / 50.8% | **+53.82R** | 1.35 | 14.00R / 3.47% | +14.2% | 1 |
| C2b_SAFETY_MAXSTOP_0.7% | +10.94R | -2.02R | +4.35R | +14.33R | -6.62R | +10.79R | +24.00R | 310 (158/152/0) | 49.4% / 51.0% | **+55.77R** | 1.37 | 14.00R / 3.47% | +14.8% | 1 |

*Diagnostics:* `dataGapBlocks=0`, overnight/weekend holds dropped `6 -> 1`. The single remaining flagged hold was a real Finage feed outage (`2026-09-10T11:15:00Z -> 2026-09-11T20:01:00Z`, `1966m`), immediately closed on the very first returning bar by `WEEKEND_FLAT` (`+6.73R`).

## Cluster 3: 3 Surgical Setup-Quality Gates

| Config | Jan | Feb | Mar | Sep | Oct | Nov | Dec | Trades (W/L/BE) | FullW% / Pos% | Net R | PF | MaxDD R/% | Ret% | Ovrnt |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| C3a_GATES_DR85 | +11.85R | +1.38R | +3.81R | +4.72R | -3.08R | +10.44R | +29.24R | 300 (155/145/0) | 50.0% / 51.7% | **+58.36R** | 1.40 | 13.07R / 3.24% | +15.6% | 1 |
| C3b_GATES_DR88 | +9.63R | +1.38R | +5.35R | +7.34R | -3.08R | +10.44R | +29.24R | 303 (157/146/0) | 50.2% / 51.8% | **+60.30R** | 1.41 | 11.70R / 2.89% | +16.1% | 1 |

## Cluster 4: Top-Down `4H` Macro Tide Filter

| Config | Jan | Feb | Mar | Sep | Oct | Nov | Dec | Trades (W/L/BE) | FullW% / Pos% | Net R | PF | MaxDD R/% | Ret% | Ovrnt | Blocked |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| C4a_TIDE_OFF | +9.63R | +1.38R | +5.35R | +7.34R | -3.08R | +10.44R | +29.24R | 303 (157/146/0) | 50.2% / 51.8% | **+60.30R** | 1.41 | 11.70R / 2.89% | +16.1% | 1 | 0 |
| C4b_TIDE_ASYM_BEAR | +9.63R | +1.38R | +4.20R | +6.64R | -4.27R | +8.88R | +29.24R | 292 (150/142/0) | 49.7% / 51.4% | **+55.69R** | 1.39 | 11.70R / 2.89% | +14.8% | 1 | 32 |
| C4c_TIDE_SYMMETRIC | +3.02R | +1.38R | +2.96R | +6.64R | -4.27R | +7.67R | +28.09R | 285 (142/143/0) | 48.4% / 49.8% | **+45.48R** | 1.32 | 11.77R / 2.91% | +11.9% | 1 | 48 |
| C4d_TIDE_ASYM+TREND | +9.63R | +1.02R | +4.81R | +3.76R | -0.14R | +8.55R | +25.44R | 275 (142/133/0) | 49.5% / 51.6% | **+53.06R** | 1.40 | 12.06R / 2.98% | +14.0% | 1 | 87 |
| C4e_TIDE_SYM+TREND | +2.67R | -0.32R | +3.57R | +3.76R | -0.14R | +8.05R | +22.46R | 259 (129/130/0) | 47.9% / 49.8% | **+40.04R** | 1.31 | 13.40R / 3.30% | +10.4% | 1 | 118 |

## Cluster 5: Pay-Yourself-First Exits

| Config | Jan | Feb | Mar | Sep | Oct | Nov | Dec | Trades (W/L/BE) | FullW% / Pos% | Net R | PF | MaxDD R/% | Ret% | Ovrnt |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| C5_FIXED_1_25 | +9.63R | +1.38R | +5.35R | +4.46R | -3.08R | +10.44R | +29.24R | 301 (155/146/0) | 49.8% / 51.5% | **+57.42R** | 1.39 | 11.70R / 2.89% | +15.3% | 1 |
| C5_BE_PROTECT_0_95R | +6.94R | -2.22R | +8.50R | +8.98R | +0.92R | +4.30R | +25.33R | 323 (142/138/43) | 43.3% / 57.3% | **+52.76R** | 1.38 | 10.74R / 2.66% | +13.9% | 1 |
| C5_BE_PROTECT_0_90R | +5.72R | -2.17R | +8.50R | +7.53R | -2.51R | +4.30R | +25.18R | 324 (137/138/49) | 41.7% / 57.4% | **+46.56R** | 1.34 | 14.17R / 3.49% | +12.2% | 1 |
| C5_SPLIT_50_1_0R_2_25R | +7.47R | +3.67R | +3.71R | +3.24R | -6.04R | +5.92R | +24.67R | 310 (169/141/0) | 27.7% / 54.5% | **+42.64R** | 1.30 | 16.43R / 4.05% | +11.1% | 1 |
| C5_SPLIT_60_0_90R_2_0R | +6.55R | +2.05R | +6.00R | +11.55R | -2.19R | +3.94R | +20.65R | 321 (186/135/0) | 30.2% / 57.9% | **+48.56R** | 1.36 | 9.61R / 2.38% | +12.8% | 1 |

## Cluster 6: Adaptive Burst Filter (`v42BurstMode`)

| Config | Jan | Feb | Mar | Sep | Oct | Nov | Dec | Trades (W/L/BE) | FullW% / Pos% | Net R | PF | MaxDD R/% | Ret% | Ovrnt |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| C6a_BURST_OFF | +6.55R | +2.05R | +6.00R | +11.55R | -2.19R | +3.94R | +20.65R | 321 (186/135/0) | 30.2% / 57.9% | **+48.56R** | 1.36 | 9.61R / 2.38% | +12.8% | 1 |
| C6b_BURST_V42_ON | +6.56R | -1.57R | +5.02R | +10.69R | -2.59R | +3.39R | +18.32R | 312 (176/136/0) | 30.1% / 56.4% | **+39.82R** | 1.29 | 10.47R / 2.59% | +10.3% | 1 |

### Burst Filter Precision Audit (`C6b_BURST_V42_ON`)
- Total signals evaluated: `352` | Visible: `346` | Hidden: `6`
- Hidden closed: `6` | Wins (Missed Winners): `4` | Losses (Avoided Losers): `2` | BE: `0`
- Hidden Total Net R: `+0.91R` | Hidden Expectancy R: `+0.15R`
- Breakdown: `HIDDEN_SAME_ZONE_REPEAT: 4`, `HIDDEN_LOW_QUALITY_BURST: 2`

## Clusters 7 & 8: Conviction Triage, Tiered Sizing (+ DD Brake) & Cost Sensitivity

| Variant | Jan | Feb | Mar | Sep | Oct | Nov | Dec | Trades (W/L/BE) | Net R | PF | MaxDD R | TIERED_0_75 Ret% / DD% |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| SPLIT60_A+A (`FINAGE_STRESS`) | +2.87R | +1.13R | +4.20R | +7.57R | -3.09R | +2.61R | +18.58R | 305 (170/135/0) | +33.87R | 1.25 | 10.66R | +18.9% / 6.57% |
| SPLIT60_A+_ONLY (`FINAGE_STRESS`) | +0.40R | -3.89R | +2.78R | +10.58R | -3.29R | +1.42R | +18.84R | 280 (155/125/0) | +26.84R | 1.21 | 11.60R | +13.3% / 7.44% |
| SPLIT60_A++HIATR (`FINAGE_STRESS`) | +0.96R | -3.89R | +2.78R | +12.21R | -3.29R | +1.42R | +20.30R | 284 (159/125/0) | +30.49R | 1.24 | 11.60R | +14.4% / 7.44% |
| FIXED125_A++HIATR (`FINAGE_STRESS`) | +3.70R | -0.07R | +2.41R | +10.40R | -1.76R | +6.28R | +29.94R | 265 (136/129/0) | +50.91R | 1.39 | 12.23R | +31.6% / 7.70% |
| SPLIT60_A++HIATR (`MODERATE_LIVE`) | +1.89R | -3.27R | +4.35R | +13.14R | +0.76R | +1.30R | +23.55R | 288 (166/122/0) | +41.72R | 1.34 | 11.03R | +24.8% / 7.12% |
| SPLIT60_A++HIATR (`RAW_ECN`) | +2.75R | -2.46R | +4.40R | +16.29R | +1.72R | +0.59R | +25.02R | 290 (170/120/0) | +48.32R | 1.40 | 11.02R | +30.6% / 7.12% |

## Acceptance Gate Verdict: **NOT PROMOTED**

`V4_MULTI_PLAYBOOK_5M` remains untouched as the production default and regression benchmark.
- [FAIL] Profit Factor `>= 1.75` (best observed: `1.41` at `FINAGE_STRESS`, `1.40` at `RAW_ECN`)
- [FAIL] Max DD `<= 6.50R` (best observed: `9.61R` on `C5_SPLIT_60`, `10.66R` on `SPLIT60_A+A`)
- [PARTIAL] Positive months `>= 85% (6/7)`: `PASS` on `C3b`, `C5_SPLIT_60`, `SPLIT60_A+A` (`6/7`); `FAIL` on `A+_ONLY` / `A++HIATR` (`5/7`)
- [PARTIAL] Feb `>= -1.50R`: `PASS` on `C3b` (`+1.38R`), `SPLIT60_A+A` (`+1.13R`), `FIXED125_A++HIATR` (`-0.07R`); `FAIL` on `SPLIT60_A++HIATR` (`-3.89R`)
- [PASS] Mar `>= -1.50R` (`+2.41R` to `+6.00R`)
- [PARTIAL] Max DD `<= 7.0% @ TIERED_0_75`: `PASS` on `SPLIT60_A+A` (`6.57%`); `FAIL` on `A++HIATR` (`7.44%`/`7.70%`)
- [NOTE] Overnight/Weekend holds: `6 -> 1` (remaining `1` was a real Finage outage `2026-09-10T11:15Z -> 2026-09-11T20:01Z`, immediately flattened by `WEEKEND_FLAT` on the first returning bar)
- [PASS/BORDERLINE] Burst Filter Hidden Exp R `<= +0.15R` (`+0.15R`, though `BURST_OFF` beat `BURST_V42_ON` by `+8.74R`)
