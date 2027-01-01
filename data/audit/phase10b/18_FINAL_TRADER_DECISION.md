# Phase 10B — Final Trader Decision & Consolidated Research Verdict

**Project:** Finage Desk | **Instrument:** `XAUUSD` | **Mode:** `SCALP`  
**Frozen Baseline:** `V4_5_COMPOUNDER` (`B0`) | **Costs:** `ZERO_COST`  
**Archive:** `170` eligible session days (`332,703` real 1m bars, `< 2026-12-30`)  
**Non-target 22 months:** `UNVERIFIED_SQLITE_MISSING`  
**Production Code Modified:** `NO` (`src/core/*`, UI, risk limits, DB untouched)

---

## 1. Consolidated Experiment Table (All 33 Unique Runs: `05` + `06` CSVs)

| Experiment ID | Group | Description | Trades | W / L / BE | WR% | ΔWR | PF | Net R | ΔR | Max DD R | Ex-Dec R | Avg/d | 3–5d | Orig W Pres/Lost | Boot `p` | BH `p` | Verdict |
| :--- | :--- | :--- | ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | ---: | :--- |
| `B0_BASELINE` | BASELINE | Frozen `V4_5_COMPOUNDER` | 336 | 166/169/1 | 49.40% | 0.00 | 1.22 | +36.84R | 0.00 | 16.42 | +9.14 | 1.98 | 55 | 166/0 | 1.000 | 1.000 | `KEEP` |
| `R01_NO_STOP_WIDTH` | SINGLE | Disable Stop Width | 340 | 169/170/1 | 49.71% | +0.31 | 1.23 | +38.83R | +1.99 | 15.39 | +11.13 | 2.00 | 55 | 163/3 | 0.559 | 1.000 | `REJECT` |
| `R02_NO_ADR_GATE` | SINGLE | Disable ADR 85% Gate | 392 | 192/199/1 | 48.98% | -0.42 | 1.19 | +37.71R | +0.87 | 16.22 | +11.77 | 2.31 | 71 | 164/2 | 0.927 | 1.000 | `REJECT` |
| `R03_NO_OPPOSING_MAGNET` | SINGLE | Disable Opposing Magnet | 344 | 169/174/1 | 49.13% | -0.27 | 1.21 | +36.39R | -0.45 | **21.52** | +7.25 | 2.02 | 57 | 158/8 | 0.931 | 1.000 | `REJECT` |
| `R04_NO_CONSEC_LOSS_LOCK` | SINGLE | Disable 2-Loss Tilt Lock | 340 | 167/172/1 | 49.12% | -0.28 | 1.21 | +35.05R | -1.79 | 15.21 | +7.35 | 2.00 | 55 | 166/0 | 0.472 | 1.000 | `DIAGNOSTIC_ONLY` |
| `R05_NO_POST_LOSS_COOLDOWN` | SINGLE | Disable 45m Loss CD | 352 | 175/176/1 | 49.72% | +0.32 | 1.23 | +40.68R | +3.84 | 15.11 | +12.98 | 2.07 | 62 | 161/5 | 0.607 | 1.000 | `REJECT` |
| `R06_NO_DAILY_TRADE_CAP` | SINGLE | Disable Daily Cap (4) | 340 | 168/171/1 | 49.41% | +0.01 | 1.22 | +37.25R | +0.41 | 16.42 | +10.38 | 2.00 | 54 | 166/0 | 0.785 | 1.000 | `DIAGNOSTIC_ONLY` |
| `R07_NO_POST_WIN_COOLDOWN` | SINGLE | Disable 15m Win CD | 341 | 169/171/1 | 49.56% | +0.16 | 1.23 | +38.48R | +1.64 | 17.42 | +9.55 | 2.01 | 56 | 164/2 | 0.545 | 1.000 | `REJECT` |
| `R08_NO_EMA_CHASE` | SINGLE | Disable EMA20 Chase | 338 | 165/172/1 | 48.82% | -0.58 | 1.19 | +32.62R | **-4.22** | 16.42 | +8.14 | 1.99 | 56 | 165/1 | 0.103 | 1.000 | `REJECT` |
| `R09_NO_DAILY_PROFIT_PROTECT` | SINGLE | Disable +4R Protect | 337 | 166/170/1 | 49.26% | -0.14 | 1.21 | +35.84R | -1.00 | 16.42 | +9.14 | 1.98 | 55 | 166/0 | 0.724 | 1.000 | `DIAGNOSTIC_ONLY` |
| `R10_ALLOW_PENDING` | SINGLE | Approve Pending Signals | 391 | 197/192/2 | **50.38%** | +0.98 | **1.28** | **+52.76R** | **+15.92** | **14.86** | **+25.55** | 2.30 | 71 | 150/16 | 0.158 | 1.000 | `REJECT` *(lead)* |
| `R11_ALLOW_OVERLAP` | SINGLE | Allow Overlapping Pos | 394 | 189/204/1 | 47.97% | -1.43 | 1.16 | +32.49R | **-4.35** | 18.90 | **+1.04** | 2.32 | 69 | 166/0 | 0.606 | 1.000 | `REJECT` |
| `ABCD_0111` | ABCD | OFF: ADR | 392 | 192/199/1 | 48.98% | -0.42 | 1.19 | +37.71R | +0.87 | 16.22 | +11.77 | 2.31 | 71 | 164/2 | 0.927 | 1.000 | `REJECT` |
| `ABCD_1011` | ABCD | OFF: STOP | 340 | 169/170/1 | 49.71% | +0.31 | 1.23 | +38.83R | +1.99 | 15.39 | +11.13 | 2.00 | 55 | 163/3 | 0.559 | 1.000 | `REJECT` |
| `ABCD_0011` | ABCD | OFF: ADR+STOP | 394 | 192/201/1 | 48.73% | -0.67 | 1.17 | +34.94R | -1.90 | 15.16 | +9.00 | 2.32 | 70 | 161/5 | 0.831 | 1.000 | `REJECT` |
| `ABCD_1101` | ABCD | OFF: MAG | 344 | 169/174/1 | 49.13% | -0.27 | 1.21 | +36.39R | -0.45 | 21.52 | +7.25 | 2.02 | 57 | 158/8 | 0.931 | 1.000 | `REJECT` |
| `ABCD_0101` | ABCD | OFF: ADR+MAG | 402 | 196/205/1 | 48.76% | -0.64 | 1.18 | +37.50R | +0.66 | 17.83 | +12.12 | 2.36 | 73 | 156/10 | 0.977 | 1.000 | `REJECT` |
| `ABCD_1001` | ABCD | OFF: STOP+MAG | 349 | 173/175/1 | 49.57% | +0.17 | 1.23 | +39.66R | +2.82 | 19.75 | +10.52 | 2.05 | 59 | 153/13 | 0.755 | 1.000 | `REJECT` |
| `ABCD_0001` | ABCD | OFF: ADR+STOP+MAG | 406 | 197/208/1 | 48.52% | -0.88 | 1.17 | +35.01R | -1.83 | 17.17 | +9.63 | 2.39 | 75 | 151/15 | 0.879 | 1.000 | `REJECT` |
| `ABCD_1110` | ABCD | OFF: EMA | 338 | 165/172/1 | 48.82% | -0.58 | 1.19 | +32.62R | -4.22 | 16.42 | +8.14 | 1.99 | 56 | 165/1 | 0.103 | 1.000 | `REJECT` |
| `ABCD_0110` | ABCD | OFF: ADR+EMA | 394 | 191/202/1 | 48.48% | -0.92 | 1.17 | +33.49R | -3.35 | 16.22 | +10.77 | 2.32 | 72 | 163/3 | 0.697 | 1.000 | `REJECT` |
| `ABCD_1010` | ABCD | OFF: STOP+EMA | 342 | 168/173/1 | 49.12% | -0.28 | 1.20 | +34.60R | -2.24 | 15.40 | +10.12 | 2.01 | 56 | 161/5 | 0.602 | 1.000 | `REJECT` |
| `ABCD_0010` | ABCD | OFF: ADR+STOP+EMA | 396 | 191/204/1 | 48.23% | -1.17 | 1.15 | +30.71R | -6.13 | 15.16 | +7.99 | 2.33 | 71 | 159/7 | 0.509 | 1.000 | `REJECT` |
| `ABCD_1100` | ABCD | OFF: MAG+EMA | 346 | 169/176/1 | 48.84% | -0.56 | 1.20 | +34.39R | -2.45 | 21.52 | +6.25 | 2.04 | 58 | 158/8 | 0.724 | 1.000 | `REJECT` |
| `ABCD_0100` | ABCD | OFF: ADR+MAG+EMA | 404 | 196/207/1 | 48.51% | -0.89 | 1.17 | +35.50R | -1.34 | 17.83 | +11.12 | 2.38 | 74 | 156/10 | 0.895 | 1.000 | `REJECT` |
| `ABCD_1000` | ABCD | OFF: STOP+MAG+EMA | 351 | 173/177/1 | 49.29% | -0.11 | 1.21 | +37.65R | +0.81 | 19.76 | +9.51 | 2.06 | 60 | 152/14 | 0.956 | 1.000 | `REJECT` |
| `ABCD_0000` | ABCD | OFF: ADR+STOP+MAG+EMA | 408 | 197/210/1 | 48.28% | -1.12 | 1.16 | +33.00R | -3.84 | 17.17 | +8.62 | 2.40 | 76 | 150/16 | 0.750 | 1.000 | `REJECT` |
| `G1_NO_COOLDOWNS` | GROUP | R05+R07 OFF | 356 | 178/177/1 | 50.00% | +0.60 | 1.25 | +43.49R | +6.65 | 16.11 | +14.56 | 2.09 | 63 | 160/6 | 0.424 | 1.000 | `REJECT` |
| `G2_NO_PSYCH_GUARDS` | GROUP | Psych OFF (DD-2R kept) | 451 | 221/229/1 | 49.00% | -0.40 | 1.19 | +43.26R | +6.42 | 18.26 | +18.63 | 2.65 | 72 | 161/5 | 0.600 | 1.000 | `DIAGNOSTIC_ONLY` |
| `G3_PENDING_RELAXED` | GROUP | R10 OFF | 391 | 197/192/2 | 50.38% | +0.98 | 1.28 | +52.76R | +15.92 | 14.86 | +25.55 | 2.30 | 71 | 150/16 | 0.158 | 1.000 | `REJECT` |
| `G4_OVERLAP_RELAXED` | GROUP | R11 OFF | 394 | 189/204/1 | 47.97% | -1.43 | 1.16 | +32.49R | -4.35 | 18.90 | +1.04 | 2.32 | 69 | 166/0 | 0.606 | 1.000 | `REJECT` |
| `G5_NO_SELECTION_GATES` | GROUP | A+B+C+D OFF | 408 | 197/210/1 | 48.28% | -1.12 | 1.16 | +33.00R | -3.84 | 17.17 | +8.62 | 2.40 | 76 | 150/16 | 0.750 | 1.000 | `REJECT` |
| `G6_DIAGNOSTIC_UPPER_BOUND` | GROUP | ALL OFF (Upper Bound) | 955 | 444/509/2 | **46.49%** | **-2.91** | **1.09** | +47.91R | +11.07 | **28.77** | +17.20 | **5.62** | 74 | 162/4 | 0.678 | 1.000 | `DIAGNOSTIC_ONLY` |

---

## 2. Exact Answers to All 14 Required Trader Questions (Simple Hinglish)

1. **Kya Phase 10B baseline Phase 10A / 8-month data se 100% match hua?**  
   Haan, **100.00% exact match**. `170` eligible session days, `1,086` detected (`550` rejected + `536` generated), `136` pending, `64` overlap, aur `336` executed trades (`166W/169L/1BE`, `49.40%` WR, `PF 1.22`, `+36.84R`, `Max DD 16.42R`). Sab `550/550` rejected IDs old CSV se exact match hue.

2. **Kya pura `B0` system genuinely `60–65%` accuracy de sakta hai agar gates hata dein?**  
   Nahi. `G6` (saare gates + pending + overlap OFF) mein `955` trades (`5.62/day`) par win rate **girkar `46.49%`** (`-2.91pp`), PF **`1.09`**, aur DD **`28.77R`** ho gaya. Gates koi `60–65%` hidden edge nahi rok rahe.

3. **Kaunse rejection rules genuinely protective hain (helpful)?**  
   - **`R08` (EMA20 Chase 1.65 ATR):** Isolated `22.22%` WR (`-3.26R`); hatane se **saare 8/8 `{A,B,C}` pairs** mein Net R gira (`-4.22R` alone).  
   - **`R11` (Overlap Mutex):** Isolated `38.60%` WR (`-5.62R`); hatane se WR `47.97%`, DD `18.90R`, ex-Dec `+1.04R` (`-8.10R`!).  
   - **`R03` (Opposing Magnet):** Isolated `40.00%` WR (`-7.09R`); hatane se DD **`+5.10R`** badhkar `21.52R` hua.  
   - **`R04` (2-Loss Tilt Lock):** Isolated `42.03%` WR (`-0.40R`); hatane se `-1.79R` hua.

4. **Kaunse rules profitable trades rok rahe the, aur kya unhe hatana sahi hai?**  
   Isolated view mein `R05` (`54.05%` WR, `+13.04R`), `R06` (`50.0%`, `+4.60R`), aur `R10` (`46.67%`, `+12.08R`) positive lage. Lekin real chronological engine mein slot displacement aur cooldown interactions ke baad **ek bhi rule FDR (`bhAdjP = 1.000`) pass nahi hua**: `R05` sirf `+3.84R` (`p=0.607`), `R06` `+0.41R` (`p=0.785`). Isliye abhi koi gate hatana justified nahi hai.

5. **`R10` (Pending Review) ko approve karne ka kya result nikla?**  
   Ye sabse strong exploratory lead nikla: `391` trades (`197W/192L/2BE`), **`50.38%` WR (`+0.98pp`), `PF 1.28`, `+52.76R` (`+15.92R`), DD `14.86R` (`-1.56R`), ex-Dec `+25.55R`**. Par **statistically prove nahi hua**: raw `p = 0.158`, BH `p = 1.000`, `4/8` months jeeta / `4/8` haara (`2025-01`, `2026-02`, `2026-04`, `2026-12` mein lose), `16` original winners displace hue, aur upper CI (`55.31%`) bhi `60%` se neeche hai. Status: **Unverified Exploratory Lead — `REJECT` for production.**

6. **Kya `A/B/C/D` (ADR, StopWidth, Magnet, EMA Chase) ke kisi combination ne system ko improve kiya?**  
   Nahi. Saare `16` combinations fail hue (`bhAdjP = 1.000`). Best numerical combo `ABCD_1001` (STOP+MAG OFF) sirf `+2.82R` (`p = 0.755`) tha, par DD `16.42R` se badhkar `19.75R` ho gaya aur positive months `6/8` se girkar `4/8` ho gaye.

7. **Conviction score (`0–100`) kyu kaam nahi kar raha?**  
   Score ka **bada hissa hardcoded constant hai**: `P1` mein `p1Mtf(30)+p3Trap(15)+p5Target(10) = 55/100` constant, `P3` mein `26+15+10 = 51/100` constant. Actual winners aur losers ka average score practically same hai (`P1`: `89.1` vs `89.2`; `P3`: `88.6` vs `88.1`) — zero predictive separation.

8. **Winners aur losers mein entry se pehle kya real farq tha?**  
   Pre-entry features almost identical the (`trigBodyRatio` `0.591 vs 0.598`, `rejWickRatio` `0.270 vs 0.278`, `adrUsedPct` `40.5% vs 37.9%`). Notable splits: `TREND_BULL/BEAR` (`P1`) **`52.1%` WR (`+31.85R`)** vs `CLEAN_RANGE` (`P3`) **`45.9%` WR (`+4.99R`)**; `m15Align=CONSOLIDATION` `55.0%` vs `AGAINST` `42.2%`; `ASIAN` `59.3%`, `NY_OPEN_OVERLAP` `52.7%`, `LONDON_OPEN` `50.6%` vs `LONDON_MID` `43.2%`, `NY_LATE` `42.9%`. (`eqHighs`/`eqLows` sample `n=16` each hai — sirf exploratory.)

9. **Entry timing aur early price behavior se kya pata chala?**  
   Winners pehle hi minute se follow-through dete hain (`1m +0.119R, 5m +0.249R, 15m +0.638R, 30m +0.965R`). Losers start se hi weak/flat rehte hain (`1m -0.058R, 5m -0.133R, 15m -0.368R`). **`103/169` (`60.9%`)** losers kabhi `+0.50R` tak bhi nahi pahunche; sirf **`18/169` (`10.7%`)** ne `+1.00R` dekha SL se pehle.

10. **Kya SL bahut tight tha (stop-out then TP)?**  
    `167` SL exits mein se **`119` (`71.3%`)** same session mein baad mein TP hit karte hain — **LEKIN `162/167` (`97.0%`)** SL ke baad aur zyada against bhi jaate hain! Iske alawa `50/166` (`30.1%`) winners bhi `-0.50R` tak dip karke jeete. Matlab blind SL widening justified nahi hai; asli dikkat weak follow-through / entry quality hai.

11. **`P1` (`TREND_VALUE_PULLBACK`) aur `P3` (`RANGE_SWEEP_REVERSION`) kaisa perform kar rahe hain?**  
    - **`P1`:** `190` trades (`99W/91L`), **`52.11%` WR, `+31.85R`** (`LONG +20.00R`, `SHORT +11.85R`). Heavy swings: `2026-04 SHORT` `28.57%` (`-5.14R`), `2026-12 SHORT` `71.43%` (`+11.72R`).  
    - **`P3`:** `146` trades (`67W/78L/1BE`), **`45.89%` WR, `+4.99R`** (`LONG -0.33R`, `SHORT +5.32R`). Severe drag: `2025-02 LONG` **`10.00%` WR (`1W/9L, -7.81R`)**.

12. **Market regimes aur volatility ka kya impact hai?**  
    - `TREND_BULL`: `52.14%` (`PF 1.36, +20.00R`) | `TREND_BEAR`: `52.05%` (`PF 1.35, +11.85R`) | `CLEAN_RANGE`: `45.89%` (`PF 1.06, +4.99R, DD 15.43R`).  
    - `LOW_ATR (<0.9)`: `55.10%` (`PF 1.54, +11.95R`) | `NORMAL_ATR (0.9–1.3)`: `49.61%` (`+27.82R`) | `ELEVATED_ATR (1.3–1.65)`: **`32.00%` (`PF 0.60, -6.36R`)**.

13. **Kya `3–5` quality signals/day current `B0` se realistic hain?**  
    Nahi. `170` days mein **`70` days (`41.2%`)** par `<3` raw signals hi generate hue, aur average executed **`1.98/day`** hai (`55` days par 3–5). Daily `4`-trade cap ke andar theoretical max bhi `461` fills (`2.71/day`) hai — `3/day` (`510`) aur `5/day` (`850`) dono structurally impossible hain.

14. **Dec 2026 ke bina system ki asli strength kya hai?**  
    Dec 2026 akela **`+27.70R` (`75.2%` of total profit, `70.83%` WR)** laaya. Dec 2026 hata dein to remaining 7 months (`288` trades) sirf **`45.83%` WR, `PF 1.06`, `+9.14R`** hain — razor-thin edge jo real trading costs ke baad break-even/negative ho sakta hai.

---

## 3. FINAL DECISION (EXACTLY ONE SELECTED)

> ### **`D. NEW OPPORTUNITY LOGIC REQUIRED`**

- **Why `D`:** Existing `B0` gates protect against bad trades (`R08`, `R11`, `R03`, `R04`) rather than blocking a `60–65%` edge (`G6` proves WR drops to `46.49%` when gates are removed). Conviction scoring is mostly constant (`51–55%`), ex-Dec edge is thin (`45.83%` WR, `PF 1.06`), `P3` range sweeps contribute weak/unstable expectancy (`45.89%` WR), and daily supply (`1.98/day`) cannot reach `3–5/day` even at the theoretical ceiling.  
- **Exploratory footnote (NOT approved for production):** `R10_ALLOW_PENDING` (`+15.92R`, `p = 0.158`, `bh = 1.000`, `4/8` months improved) is logged solely as an unverified observation to inform any future independent strategy research.  
- **Action taken on production code:** **NONE.** `B0` remains frozen and unchanged. Research stops here cleanly.
