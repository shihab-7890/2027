# Phase 5 Launch Polish — Daily Cadence Cap & Macro News Blackout Audit (2026)

- **Generated At:** 2026-12-28T17:16:20.643Z
- **Engine:** `V4_5_COMPOUNDER` (frozen — defaults NOT modified)
- **Data Mode:** `CHECKPOINT_COUNTERFACTUAL (data/audit/phase3-ckpt/p3_12m_compounder_RAW_ECN.json)`
- **Macro Calendar Covered:** `32` official 2026 US events (BLS NFP, BLS CPI, FOMC; `-20m/+20m` standard, `-20m/+60m` FOMC) + `5` Jan 2027 live events (NFP Jan 8, CPI Jan 13, MLK Jr. Day early halt Jan 18, FOMC Jan 27, GDP/PCE Jan 28).
- **Trading Days Evaluated (Weekdays Jan 1 – Dec 26, 2026):** `257`
- **Transparency Note:** `data/v42-2026-cache.sqlite` is not present in this workspace, so this audit ran as an exact counterfactual filter over the frozen 430-trade Phase 3 `V4_5_COMPOUNDER` `RAW_ECN` checkpoint (zero downstream slot-backfill). Note: Original Phase 3 full bar-by-bar `FINAGE_STRESS` run produced 433t, +40.34R, PF 1.21, MaxDD 19.02R (3-trade timing shift vs. exact $0.32/oz counterfactual on the 430-trade RAW_ECN stream).

## 1. 12-Month Results (Ex-Outage >60m, Weighted R = 0.75x High-ATR × MTD_LADDER_SOFT)

### 1A. RAW_ECN ($0.25/oz Round-Trip)

| Variant | Trades | Tr/Day | Day Dist (0 / 1 / 2 / 3+ %) | WR% [95% Wilson] | Weighted NetR | Exp R | PF | MaxDD R | Calmar | Pos/Red Mo | Worst Mo |
| :--- | ---: | ---: | :---: | :---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: |
| `BASE_CAP4_NEWS_OFF` | 430 | 1.67 | 16.0% / 28.4% / 31.9% / 23.7% | 49.3% [44.6–54.0%] | **+61.61R** | +0.143R | 1.32 | 15.65R | 3.94 | 9 / 3 | 2026-07 (-6.49R) |
| `CAP3_NEWS_OFF` | 420 | 1.63 | 16.0% / 28.4% / 31.9% / 23.7% | 49.8% [45.0–54.5%] | **+63.50R** | +0.151R | 1.34 | 13.98R | 4.54 | 9 / 3 | 2026-04 (-6.17R) |
| `CAP2_NEWS_OFF` | 359 | 1.40 | 16.0% / 28.4% / 55.6% / 0.0% | 49.3% [44.2–54.5%] | **+51.13R** | +0.142R | 1.31 | 14.40R | 3.55 | 9 / 3 | 2026-07 (-7.03R) |
| `CAP4_NEWS_ON` | 428 | 1.67 | 16.0% / 28.4% / 32.7% / 23.0% | 49.5% [44.8–54.3%] | **+63.61R** | +0.149R | 1.34 | 15.65R | 4.06 | 9 / 3 | 2026-07 (-6.49R) |
| `CAP3_NEWS_ON` | 418 | 1.63 | 16.0% / 28.4% / 32.7% / 23.0% | 50.0% [45.2–54.8%] | **+65.50R** | +0.157R | 1.36 | 13.98R | 4.69 | 9 / 3 | 2026-04 (-6.17R) |
| `CAP2_NEWS_ON` | 359 | 1.40 | 16.0% / 28.4% / 55.6% / 0.0% | 49.3% [44.2–54.5%] | **+51.07R** | +0.142R | 1.31 | 14.40R | 3.55 | 9 / 3 | 2026-07 (-7.03R) |

### 1B. FINAGE_STRESS ($0.57/oz Round-Trip)

| Variant | Trades | Tr/Day | Day Dist (0 / 1 / 2 / 3+ %) | WR% [95% Wilson] | Weighted NetR | Exp R | PF | MaxDD R | Calmar | Pos/Red Mo | Worst Mo |
| :--- | ---: | ---: | :---: | :---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: |
| `BASE_CAP4_NEWS_OFF` | 430 | 1.67 | 16.0% / 28.4% / 31.9% / 23.7% | 49.3% [44.6–54.0%] | **+41.61R** | +0.097R | 1.22 | 18.96R | 2.19 | 9 / 3 | 2026-07 (-7.41R) |
| `CAP3_NEWS_OFF` | 420 | 1.63 | 16.0% / 28.4% / 31.9% / 23.7% | 49.8% [45.0–54.5%] | **+44.19R** | +0.105R | 1.24 | 16.96R | 2.61 | 9 / 3 | 2026-07 (-6.91R) |
| `CAP2_NEWS_OFF` | 359 | 1.40 | 16.0% / 28.4% / 55.6% / 0.0% | 49.3% [44.2–54.5%] | **+31.49R** | +0.088R | 1.20 | 20.67R | 1.52 | 8 / 4 | 2026-07 (-7.47R) |
| `CAP4_NEWS_ON` | 428 | 1.67 | 16.0% / 28.4% / 32.7% / 23.0% | 49.5% [44.8–54.3%] | **+43.61R** | +0.102R | 1.23 | 18.96R | 2.30 | 9 / 3 | 2026-07 (-7.41R) |
| `CAP3_NEWS_ON` | 418 | 1.63 | 16.0% / 28.4% / 32.7% / 23.0% | 50.0% [45.2–54.8%] | **+46.19R** | +0.111R | 1.25 | 16.96R | 2.72 | 9 / 3 | 2026-07 (-6.91R) |
| `CAP2_NEWS_ON` | 359 | 1.40 | 16.0% / 28.4% / 55.6% / 0.0% | 49.3% [44.2–54.5%] | **+31.43R** | +0.088R | 1.20 | 20.67R | 1.52 | 8 / 4 | 2026-07 (-7.47R) |

## 2. Blocked Trades Attribution

### 2A. RAW_ECN ($0.25/oz)

| Variant | Blocked | W / L / BE | Blocked WR% | Blocked Raw NetR | Blocked ATR-Weighted R | Breakdown |
| :--- | ---: | :---: | ---: | ---: | ---: | :--- |
| `BASE_CAP4_NEWS_OFF` | 0 | 0/0/0 | 0.0% | +0.00R | +0.00R | — |
| `CAP3_NEWS_OFF` | 10 | 3/7/0 | 30.0% | -3.14R | -3.14R | CAP_3_EXCEEDED: 10 |
| `CAP2_NEWS_OFF` | 71 | 35/35/1 | 49.3% | +8.80R | +8.70R | CAP_2_EXCEEDED: 71 |
| `CAP4_NEWS_ON` | 2 | 0/2/0 | 0.0% | -2.00R | -2.00R | NEWS_CPI: 2 |
| `CAP3_NEWS_ON` | 12 | 3/9/0 | 25.0% | -5.14R | -5.14R | CAP_3_EXCEEDED: 10, NEWS_CPI: 2 |
| `CAP2_NEWS_ON` | 71 | 35/35/1 | 49.3% | +8.86R | +8.76R | CAP_2_EXCEEDED: 69, NEWS_CPI: 2 |

### 2B. FINAGE_STRESS ($0.57/oz)

| Variant | Blocked | W / L / BE | Blocked WR% | Blocked Raw NetR | Blocked ATR-Weighted R | Breakdown |
| :--- | ---: | :---: | ---: | ---: | ---: | :--- |
| `BASE_CAP4_NEWS_OFF` | 0 | 0/0/0 | 0.0% | +0.00R | +0.00R | — |
| `CAP3_NEWS_OFF` | 10 | 3/7/0 | 30.0% | -3.52R | -3.52R | CAP_3_EXCEEDED: 10 |
| `CAP2_NEWS_OFF` | 71 | 35/35/1 | 49.3% | +5.92R | +5.83R | CAP_2_EXCEEDED: 71 |
| `CAP4_NEWS_ON` | 2 | 0/2/0 | 0.0% | -2.00R | -2.00R | NEWS_CPI: 2 |
| `CAP3_NEWS_ON` | 12 | 3/9/0 | 25.0% | -5.52R | -5.52R | CAP_3_EXCEEDED: 10, NEWS_CPI: 2 |
| `CAP2_NEWS_ON` | 71 | 35/35/1 | 49.3% | +5.97R | +5.88R | CAP_2_EXCEEDED: 69, NEWS_CPI: 2 |

## 3. Monthly Weighted Net R (RAW_ECN $0.25/oz)

| Variant | Jan | Feb | Mar | Apr | May | Jun | Jul | Aug | Sep | Oct | Nov | Dec |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `BASE_CAP4_NEWS_OFF` | +11.15 | +3.85 | +2.82 | -6.17 | +1.63 | -3.17 | -6.49 | +9.16 | +8.61 | +9.14 | +8.39 | +22.67 |
| `CAP3_NEWS_OFF` | +11.15 | +4.60 | +2.82 | -6.17 | +2.63 | -2.67 | -5.99 | +5.30 | +8.61 | +10.14 | +9.39 | +23.67 |
| `CAP2_NEWS_OFF` | +11.63 | +4.88 | -2.75 | -5.88 | +3.37 | +1.39 | -7.03 | +11.18 | +5.88 | +5.94 | +7.53 | +14.98 |
| `CAP4_NEWS_ON` | +12.15 | +4.85 | +2.82 | -6.17 | +1.63 | -3.17 | -6.49 | +9.16 | +8.61 | +9.14 | +8.39 | +22.67 |
| `CAP3_NEWS_ON` | +12.15 | +5.60 | +2.82 | -6.17 | +2.63 | -2.67 | -5.99 | +5.30 | +8.61 | +10.14 | +9.39 | +23.67 |
| `CAP2_NEWS_ON` | +11.57 | +4.88 | -2.75 | -5.88 | +3.37 | +1.39 | -7.03 | +11.18 | +5.88 | +5.94 | +7.53 | +14.98 |

