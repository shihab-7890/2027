# Phase 10B — Signal Quantity & Target Feasibility Analysis

**Target Objectives Evaluated Independently:**
- Minimum WR: `60%` | Preferred WR: `65%+`
- Daily usable signals: `3–5 / eligible day`
- Profit Factor: `>= 1.50`
- Max Equity Drawdown: `<= 10%`
- Positive expectancy (zero-cost basis)

---

## 1. Exact Opportunity Funnel (`170` Eligible Session Days)

```
1,086 Detected Opportunities (6.39 / day)
  ├── 550 Rejected by Gates (50.6%)  [R01..R09]
  │     ├── R01 Stop Width:            156  (130 recon: 43.85% WR, PF 1.07, +4.80R)
  │     ├── R02 ADR 85%:               124  (114 recon: 45.61% WR, PF 1.08, +4.74R)
  │     ├── R03 Opposing Magnet:        91  ( 80 recon: 40.00% WR, PF 0.85, -7.09R)
  │     ├── R04 Consec Loss Lock (2):   81  ( 69 recon: 42.03% WR, PF 0.99, -0.40R)
  │     ├── R05 Post-Loss CD (45m):     43  ( 37 recon: 54.05% WR, PF 1.77, +13.04R)
  │     ├── R06 Daily Cap (4):          30  ( 26 recon: 50.00% WR, PF 1.35, +4.60R)
  │     ├── R07 Post-Win CD (15m):      13  (  9 recon: 44.44% WR, PF 0.90, -0.50R)
  │     ├── R08 EMA20 Chase (1.65 ATR): 11  (  9 recon: 22.22% WR, PF 0.53, -3.26R)
  │     └── R09 Profit Protect (+4R):    1  (  1 recon:  0.00% WR, PF 0.00, -1.00R)
  └── 536 Generated Signals (3.15 / day)
        ├── 136 Pending Review (R10):       (120 recon: 46.67% WR, PF 1.19, +12.08R)
        ├──  64 Overlapping Mutex (R11):    ( 57 recon: 38.60% WR, PF 0.84,  -5.62R)
        └── 336 Approved & Executed (1.98 / day) [166W / 169L / 1BE, 49.40% WR, PF 1.22, +36.84R]
```

---

## 2. Why `3–5` Quality Trades/Day Is Structurally Impossible Under Current `B0`

1. **Insufficient daily raw supply:**
   - Across `170` eligible days, **`70` days (`41.2%`)** generated **fewer than `3` signals** *even before* pending/overlap filtering.
   - `22` days (`12.9%`) had **`0` executed trades**.
   - Only **`55` days (`32.4%`)** produced `3–5` executed trades.
   - Average executed trades/day = **`1.98`**.
2. **Mathematical ceiling of the existing `536` generated pool:**
   - To achieve `3.0 / day` across `170` days requires **`510` executed trades**.
   - To achieve `5.0 / day` across `170` days requires **`850` executed trades**.
   - Even if every pending/overlapping trade in the `536` pool were filled subject to the `4`-trade daily cap, the theoretical maximum is **`461` fills (`2.71 / day`)** — still short of `510`.
   - Under a `4`-trade daily cap, `5.0 / day` is **mathematically impossible (`4 < 5`)**.
3. **Loosening gates destroys accuracy (Quality vs Quantity Trade-off):**

| Arm | Trades | Avg / Day | Days 3–5 | WR% | PF | Net R | Max DD R | Ex-Dec Net R |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `B0_BASELINE` | 336 | 1.98 | 55 (32.4%) | **49.40%** | **1.22** | `+36.84R` | 16.42R | `+9.14R` |
| `R10_ALLOW_PENDING` | 391 | 2.30 | 71 (41.8%) | 50.38% | 1.28 | `+52.76R` | 14.86R | `+25.55R` |
| `R02_NO_ADR_GATE` | 392 | 2.31 | 71 (41.8%) | 48.98% | 1.19 | `+37.71R` | 16.22R | `+11.77R` |
| `R11_ALLOW_OVERLAP` | 394 | 2.32 | 69 (40.6%) | 47.97% | 1.16 | `+32.49R` | 18.90R | `+1.04R` |
| `G5_NO_SELECTION_GATES` | 408 | 2.40 | 76 (44.7%) | 48.28% | 1.16 | `+33.00R` | 17.17R | `+8.62R` |
| `G2_NO_PSYCH_GUARDS` | 451 | 2.65 | 72 (42.4%) | 49.00% | 1.19 | `+43.26R` | 18.26R | `+18.63R` |
| `G6_DIAGNOSTIC_UPPER_BOUND` | 955 | **5.62** | 74 (43.5%) | **46.49%** | **1.09** | `+47.91R` | **28.77R** | `+17.20R` |

> **Key Proof (`G6`):** Removing **every** rejection, pending, and overlap rule pushes volume to `955` trades (`5.62 / day`), **but crashes WR to `46.49%` (`-2.91pp`), PF to `1.09` (`-0.13`), and Max DD to `28.77R` (`+12.35R`).** The gates are NOT hiding a `60–65%` edge.

---

## 3. Independent Objective Scorecard (`B0_BASELINE`, Zero Cost)

| Objective | Target | `B0` Actual | Pass / Fail |
| :--- | :---: | :---: | :---: |
| Minimum Win Rate | `>= 60%` | `49.40%` (`CI: 44.10–54.73%`) | **FAIL (`-10.60pp`)** |
| Preferred Win Rate | `>= 65%` | `49.40%` | **FAIL (`-15.60pp`)** |
| Daily Usable Signals | `3–5 / day` | `1.98 / day` (`55/170` days hit 3–5) | **FAIL** |
| Profit Factor | `>= 1.50` | `1.22` (`1.06` ex-Dec) | **FAIL** |
| Max Equity Drawdown | `<= 10%` | `4.05%` (`16.42R`) | **PASS** (at baseline sizing) |
| Positive Expectancy (0-cost) | `> 0R` | `+0.1096R` (`+0.0317R` ex-Dec) | **PASS** (thin, fragile ex-Dec) |

---

## 4. Signal Feasibility Verdict

Under `B0`'s current signal-generation playbooks (`P1` + `P3`), you **cannot** achieve `3–5` trades/day at `60–65%` WR and `PF >= 1.50` by removing, loosening, or reordering existing gates. Achieving both higher quality and usable frequency requires **genuinely new opportunity-generation logic**, not gate tuning.
