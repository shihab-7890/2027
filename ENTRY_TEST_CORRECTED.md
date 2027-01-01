# Finage Desk — Corrected Entry Comparison (`C1` Normal vs Early `1m` `P1`)

**Date:** 2026-12-31  
**Question:** Does the previously registered early `1m` `P1` trigger improve accuracy when **all normal `C1` protections remain in force**?  
**Runner:** `scripts/entry-test-corrected.ts` (isolated; `0` files modified in `src/`)  
**Separate Output Folder:** `data/audit/entry-test-corrected/` (`entry-test-corrected-joined.csv`, `entry-test-corrected-results.json`)  
**Costs:** Zero spread, zero fees, zero slippage throughout (runtime asserted; `costPreset` and `signalGateReferenceCostPreset` stripped)  
**Data:** `data/phase02b-candles.sqlite` — same `647` eligible UTC days (`2024: 260`, `2025_H1: 128`, `2026: 259`), `24`-day warmups excluded, `0` rows after `2026-12-30`

---

## 1. Strategy IDs Recorded Separately

| Role | Strategy ID | Source / Note |
| :--- | :--- | :--- |
| Browser default | `V4_5_COMPOUNDER` | `src/components/DeskDashboard.tsx:358` |
| API default (when `scalpVariant` omitted) | `V4_MULTI_PLAYBOOK_5M` | `src/core/production-profiles.ts:557` |
| Research control (`Arm A`, early switch disabled) | `C1_SELECTIVE_LIQUIDITY` | Canonical zero-cost `C1`, exact parity verified |
| Treatment (`Arm B`, early switch enabled) | `C1_SELECTIVE_LIQUIDITY` + `EARLY_P1_1M` | Same `C1` gates, magnets, `DeskPsychology`, approvals, burst filter, fill revalidation & SL-first physics |

All production code, defaults, UI, risk limits, `P3` logic, `V7`, `C1_MANAGED_EXIT`, and prior evidence files (`TRADER_DIAGNOSIS_FINAL_REPORT.md`, `data/audit/trader-diagnosis-*`, `scripts/trader-diagnosis-study.ts`) remain completely unchanged.

---

## 2. Canonical Parity Verification & Explaining `1,209` vs `1,212`

### Trade-by-Trade Parity (`Arm A` vs Canonical Direct Engine)
- **Status:** **`EXACT_TRADE_BY_TRADE_PARITY`**
- `2024`: canonical **`515`**, `Arm A` **`515`**, mismatches **`0`**
- `2025_H1`: canonical **`227`**, `Arm A` **`227`**, mismatches **`0`**
- `2026`: canonical **`467`**, `Arm A` **`467`**, mismatches **`0`**
- **Total:** canonical **`1,209`** (`+95.04R`), `Arm A` **`1,209`** (`+95.04R`), **mismatches = `0`** on `dossierId`, `fillTime`, `exitTime`, `fillPrice`, `exitPrice`, `simStatus`, and `netR`.

### Exact Reconciliation of Previous Replay (`1,212`) vs Canonical (`1,209`)
The previous `scripts/trader-diagnosis-study.ts` replay did not apply canonical `Fill-time Net R:R >= 0.95` open revalidation (`src/core/range-analyzer.ts:1051-1060`). That accounts for **100%** of the `3`-trade difference:

- **5 trades filled in prior `Arm A` (`1,212`) but rejected `UNFILLED` by canonical (`Fill-time Net R:R < 0.95`):**
  1. `DOS_XAUUSD_SCALP_LONG_1729094700000` (`2024-10-16T16:10:00.000Z`, `gap=0.78`, `fillNetRR=0.70 < 0.95`, prior `+0.705R`)
  2. `DOS_XAUUSD_SCALP_LONG_1732798200000` (`2024-11-28T12:55:00.000Z`, `gap=0.2986`, `fillNetRR=0.87 < 0.95`, prior `-1.00R`)
  3. `DOS_XAUUSD_SCALP_SHORT_1734537600000` (`2024-12-18T16:05:00.000Z`, `gap=0.1834`, `fillNetRR=0.94 < 0.95`, prior `-1.00R`)
  4. `DOS_XAUUSD_SCALP_SHORT_1781002800000` (`2026-06-09T11:05:00.000Z`, `gap=0.7337`, `fillNetRR=0.91 < 0.95`, prior `-1.00R`)
  5. `DOS_XAUUSD_SCALP_LONG_1785150300000` (`2026-07-27T11:10:00.000Z`, `gap=0.8717`, `fillNetRR=0.91 < 0.95`, prior `-1.00R`)
- **2 downstream trades executed ONLY in canonical (unblocked because the prior losers stayed `UNFILLED`):**
  1. `DOS_XAUUSD_SCALP_LONG_1732803900000` (`2024-11-28T14:30:00.000Z`, `LOSS`, `-1.00R`)
  2. `DOS_XAUUSD_SCALP_SHORT_1734538800000` (`2024-12-18T16:25:00.000Z`, `WIN`, `+1.27R`)
- `2025_H1`: **`0`** differences (`227` vs `227`).
- Check: `1,212 − 5 + 2 = 1,209`.

---

## 3. Shared Causal Protections, Lookahead Check & Missing Intervals

### Lookahead Truncation & One-Position-Per-Opportunity
- Input candles truncated strictly to `time < decisionTimeMs` and re-run through the exact same arm loop: **`12/12 EXACT_MATCH`** (`6` `Arm A` `CONTROL_P1` + `3` `Arm B` `EARLY_ONLY` + `3` `Arm B` `REPLACED_SAME_BUCKET`, `2` per window).
- Duplicate opportunities inside either arm: **`Arm A = 0`, `Arm B = 0`**.
- Censored/gap counts: `Arm A` crossed data gap **`6/1,209`** (`0.50%`), gapped through stop **`10/1,209`** (`0.83%`); `Arm B` crossed data gap **`7/1,492`** (`0.47%`), gapped through stop **`8/1,492`** (`0.54%`); `OPEN_AT_END`: `0` in both arms.
- Missing `1m` session bars (`06:30–17:30 UTC`): `2024: 1,635 / 171,600`, `2025_H1: 1,243 / 84,480`, `2026: 2,271 / 170,940` (**`5,149 / 427,020 = 1.21%`**).

### `Arm B` Early `1m` `P1` Gate Audit (Full `C1` Protections Applied)
- Early `1m` triggers firing inside non-closing minutes (`0–3` of `5m` bucket): **`2,824`**
  - Missing essential pre-bucket input: **`0`**
  - Macro news blackout: **`0`**
  - `2`-bar (`10m`) signal cooldown: **`258`**
  - Stop bounds `[0.75, 2.40] ATR`: **`160`**
  - Hard opposing wall `< 0.25R`: **`174`**
  - Major daily wall (`PDH`/`PDL < 0.65R`): **`58`**
  - **`DeskPsychologyTracker` (ADR exhaustion / climax / daily loss / cap / cooldowns): `1,166`**
  - Conviction / approval policy (`AUTO_A_PLUS_PLUS_HIGH_ATR`): **`30`**
  - Burst filter: **`0`**
  - Active position overlap (`OVERLAP_INFO`): **`309`**
  - Emitted: **`1,008`** | Approved: **`978`** | Unfilled at open revalidation: **`6`** | **Filled: `663`**
  - Genuinely zero opposing magnets in engine (`earlyUnmappedOpposingAllowed`, same policy as `C1`): **`168`**
  - Normal `5m` `P1` retained after an early skip: **`32`**
- Note on unclosed `5m` candle fields: `DeskPsychology` climax check and `P4` `bodyRatio` in `Arm B` use the strictly causal **closed partial `5m` bar** built solely from completed `1m` bars `[0..j]` inside the bucket (zero future bars). No essential input required the unfinished future minutes.

---

## 4. Corrected Entry Comparison (`Arm A` vs `Arm B`, Zero-Cost)

### Overall (`647` Eligible UTC Days)

| Metric | `Arm A` (`C1` Normal) | `Arm B` (`C1` + Early `1m` `P1`) | Delta (`B − A`) |
| :--- | ---: | ---: | ---: |
| Executed trades (`W / L / F`) | `1,209` (`584 / 624 / 1`) | `1,492` (`722 / 769 / 1`) | `+283` |
| **Win Rate (`W / closed incl. flats`)** | **`48.30%`** (`584/1,209`, CI `[45.50, 51.12]`) | **`48.39%`** (`722/1,492`, CI `[45.86, 50.93]`) | **`+0.09 pp`** |
| **Paired 95% Day-Block Bootstrap CI (`ΔWR`)** | — | — | **`[-7.90 pp, +7.78 pp]`** |
| **Full TP Rate (`TP / closed incl. flats`)** | **`47.56%`** (`575/1,209`, CI `[44.76, 50.38]`) | **`47.72%`** (`712/1,492`, CI `[45.20, 50.26]`) | **`+0.16 pp`** |
| **Paired 95% Day-Block Bootstrap CI (`ΔFullTP`)** | — | — | **`[-7.56 pp, +8.35 pp]`** |
| Net R / Expectancy / PF | `+95.04R` / `+0.0786R` / `1.15` | `+118.22R` / `+0.0792R` / `1.15` | `+23.18R` / `+0.0006R` / `0.00` |
| Max Drawdown (`R` / Equity%) | `17.01R` / `4.23%` | **`24.05R` / `5.87%`** | **`+7.04R` worse** |
| Approvals (`per day`) | `1,447` (`2.24/d`) | `1,977` (`3.06/d`) | `+530` |
| Executions per day (`>4/day`) | `1.87/d` (`0`) | `2.31/d` (`0`) | `+0.44/d` |
| Zero-trade days | `74/647` (`11.44%`) | `47/647` (`7.26%`) | `-27` |
| Days with `3–5` approvals / `3–4` executions | `242` / `174` | `311` / `272` | `+69` / `+98` |
| Status totals (`emitted / unfilled / overlap`) | `1,788 / 346 / 233` | `2,279 / 312 / 475` | `+491 / -34 / +242` |

### By Window

| Window | Arm | `n` (`W / L / F`) | WR (`exact`) | Full TP (`exact`) | Net R / PF / MaxDD | Approvals / Fills/d | `0d` / `3–5 App` / `3–4 Exec` |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `2024` (`260d`) | `A` | `515` (`236 / 279 / 0`) | `45.83%` (`236/515`) | `44.85%` (`231/515`) | `+9.08R` / `1.03` / `17.01R` | `621` / `1.98` | `24` / `108` / `77` |
| `2024` (`260d`) | `B` | `640` (`304 / 336 / 0`) | `47.50%` (`304/640`) | `46.56%` (`298/640`) | `+37.77R` / `1.11` / `13.80R` | `852` / `2.46` | `12` / `129` / `120` |
| `2025_H1` (`128d`) | `A` | `227` (`104 / 123 / 0`) | `45.81%` (`104/227`) | `45.37%` (`103/227`) | `+6.68R` / `1.05` / `15.20R` | `258` / `1.77` | `12` / `41` / `26` |
| `2025_H1` (`128d`) | `B` | `277` (`126 / 151 / 0`) | **`45.49%`** (`126/277`) | **`44.77%`** (`124/277`) | `+4.00R` / `1.03` / **`21.08R`** | `368` / `2.16` | `9` / `59` / `43` |
| `2026` (`259d`) | `A` | `467` (`244 / 222 / 1`) | `52.25%` (`244/467`) | `51.61%` (`241/467`) | `+79.28R` / `1.36` / `12.34R` | `568` / `1.80` | `38` / `93` / `71` |
| `2026` (`259d`) | `B` | `575` (`292 / 282 / 1`) | **`50.78%`** (`292/575`) | **`50.43%`** (`290/575`) | `+76.45R` / `1.27` / **`24.05R`** | `757` / `2.22` | `26` / `123` / `109` |

`Arm B` fell in **both** `2025_H1` (`-0.32 pp`, MaxDD `15.20R → 21.08R`) and `2026` (`-1.47 pp`, MaxDD `12.34R → 24.05R`)!

---

## 5. Stable Setup-ID Breakdown & Prior Run Reconciliation

Stable setup key (independent of fill time): `${bucketStartMs}_${direction}_${playbookId}`.

### Prior Uncorrected Run Reconciliation (`data/audit/trader-diagnosis-trades.csv`)
The prior run reported `552` "lost" `Arm A` trades, `148` deduplications, and `1,100` early-only entries. Exact ID overlap proves:
- **`552` ID-based lost = `148` (`SAME_OPP_ENTERED_EARLIER`, deduplicated!) + `404` genuinely blocked (`309` `P1` + `95` `P3`).**
- **`1,248` early executed in prior `Arm B` = `148` (same bucket as `Arm A`) + `1,100` (`earlyOnly`, bucket absent from `Arm A`).**
- Check: `660` unchanged + `148` same-bucket earlier + `404` baseline-only = `1,212` (`Arm A`); `660 + 148 + 1,100 = 1,908` (`Arm B`).

### Corrected Run Classification (`data/audit/entry-test-corrected/entry-test-corrected-joined.csv`)
- `UNCHANGED`: **`805`**
- `SAME_OPP_ENTERED_EARLIER`: **`120`** (`12` `L→W`, `1` `W→L`)
- `BASELINE_ONLY` (displaced/blocked): **`284`** (`219` `P1` + `65` `P3`; **`122` winners lost**)
- `EARLY_ONLY`: **`543`** (+ **`24`** `NORMAL_B_ONLY`; **`249` wins gained from new entries**)
- Check: `805 + 120 + 284 = 1,209` (`Arm A`); `805 + 120 + 543 + 24 = 1,492` (`Arm B`).

---

## 6. Why `P1` Scores of `90+` Underperformed (Control Run `Arm A`, `n = 741`)

In `scoreTradeConviction` (`src/core/conviction.ts`), **3 of the 6 pillars are completely constant** on every `C1` `P1` trade:
- `P1 (MTF Alignment)`: always **`30.00`**
- `P3 (Inducement/Trap)`: always **`15.00`**
- `P5 (Target Realism)`: always **`10.00`** (`1.25R <= 1.85R`)
- `P6 (Psych & Regime)`: nearly identical (`8.27` `<90` vs `8.41` `90+`)

**ONLY three fields actually distinguish `P1 90+` from `P1 < 90`:** `P2` (value zone), `P4` (candle body ratio), and `convPen` (soft opposing wall `-8` penalty).

### Overall, Direction & Window Decomposition

| Group | `n` (`W / L`) | WR (`95% CI`) | Net R | Avg Score | `P2` | `P4` | `P6` | `convPen` | Avg Body | Avg EMA |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `ALL <90` | `382` (`198/184`) | **`51.8%`** (`[46.8, 56.8]`) | `+59.13R` | `84.74` | `14.28` | `10.28` | `8.27` | `-3.10` | `0.59` | `0.86` |
| `ALL 90+` | `359` (`165/194`) | **`46.0%`** (`[40.9, 51.1]`) | `+9.56R` | `93.98` | `18.64` | `12.58` | `8.41` | `-0.65` | `0.66` | `0.53` |
| `LONG <90` | `226` (`112/114`) | `49.6%` (`[43.1, 56.0]`) | `+23.66R` | `84.72` | `14.05` | `10.25` | `8.36` | `-2.94` | `0.58` | `0.87` |
| `LONG 90+` | `192` (`88/104`) | `45.8%` (`[38.9, 52.9]`) | `+5.24R` | `93.69` | `18.25` | `12.72` | `8.38` | `-0.67` | `0.67` | `0.54` |
| `SHORT <90` | `156` (`86/70`) | `55.1%` (`[47.3, 62.7]`) | `+35.47R` | `84.77` | `14.62` | `10.33` | `8.15` | `-3.33` | `0.59` | `0.85` |
| `SHORT 90+` | `167` (`77/90`) | `46.1%` (`[38.7, 53.7]`) | `+4.32R` | `94.32` | `19.09` | `12.42` | `8.44` | `-0.62` | `0.66` | `0.52` |
| `2024 <90` | `168` (`86/82`) | `51.2%` (`[43.7, 58.6]`) | `+22.08R` | `84.64` | `14.48` | `10.07` | `8.24` | `-3.14` | `0.58` | `0.86` |
| `2024 90+` | `147` (`66/81`) | `44.9%` (`[37.1, 53.0]`) | `+0.55R` | `94.03` | `18.59` | `12.71` | `8.33` | `-0.60` | `0.68` | `0.55` |
| `2025_H1 <90` | `68` (`34/34`) | `50.0%` (`[38.4, 61.6]`) | `+8.36R` | `84.19` | `13.65` | `10.01` | `8.59` | `-3.06` | `0.59` | `0.92` |
| `2025_H1 90+` | `59` (`22/37`) | `37.3%` (`[26.1, 50.1]`) | `-9.64R` | `93.88` | `18.64` | `12.83` | `8.36` | `-0.95` | `0.67` | `0.48` |
| `2026 <90` | `146` (`78/68`) | `53.4%` (`[45.4, 61.3]`) | `+28.69R` | `85.11` | `14.36` | `10.65` | `8.17` | `-3.07` | `0.59` | `0.83` |
| `2026 90+` | `153` (`77/76`) | `50.3%` (`[42.5, 58.1]`) | `+18.65R` | `93.97` | `18.69` | `12.36` | `8.50` | `-0.58` | `0.65` | `0.54` |

### By Session (`P1 <90` vs `90+`)

| Session | `<90` (`n`, `W`, WR, Net R) | `90+` (`n`, `W`, WR, Net R) | Status |
| :--- | :--- | :--- | :--- |
| `ASIAN` | `38`, `20`, `52.6%`, `+6.58R` | `40`, `18`, `45.0%`, `+0.36R` | `<90` higher |
| `LONDON_MID` | `140`, `65`, `46.4%`, `+5.62R` | `118`, `49`, `41.5%`, `-8.68R` | `<90` higher |
| `LONDON_OPEN` | `91`, `47`, `51.6%`, `+14.25R` | `89`, `43`, `48.3%`, `+7.15R` | `<90` higher |
| `NY_OPEN_OVERLAP` | `88`, `54`, `61.4%`, `+31.08R` | `86`, `40`, `46.5%`, `+2.31R` | `<90` higher |
| `NY_LATE` | `25`, `12`, `48.0%`, `+1.60R` | `26`, `15`, **`57.7%`**, `+8.42R` | **Reversed (unproven)** |

### Isolated Component Sub-Splits (Strict Honesty Check)
- **`P4` candle body ratio (non-monotonic — unproven as a standalone rule):**
  - `body >= 0.70`: `111/257` = **`43.2%`** (`-7.32R`, CI `[37.3, 49.3]`)
  - `body 0.60–0.69`: `82/143` = **`57.3%`** (`+38.03R`, CI `[49.2, 65.2]`)
  - `body < 0.60`: `170/341` = **`49.9%`** (`+37.98R`, CI `[44.6, 55.1]`)
- **`P2` value zone (`20` vs `<20`):** `200/414` = `48.3%` vs `163/327` = `49.8%` (**unproven / flat**)
- **`convPen` soft wall (`-8` vs `0`):** `86/177` = `48.6%` vs `277/564` = `49.1%` (**unproven / flat**)
- **`ADR <= 65%` vs `> 65%`:** `262/542` = `48.3%` vs `101/199` = `50.8%` (**unproven / flat**)

### One Matched Winner (`<90`) vs Loser (`90+`) — Same Day (`2026-07-10`), `40m` Apart, Same Direction & Session
- **Winner (`Score 82`):** `DOS_XAUUSD_SCALP_SHORT_1783689300000` (`4102.47 / SL 4108.15 / TP 4095.66`, **`+1.20R`**, `8` bars, `MFE 2.12R`, `MAE 0.06R`). Pillars: `P1=30, P2=12 (DR 24.2%, EMA 0.31), P3=15, P4=5 (body 0.382), P5=10, P6=10, pen=0`.
- **Loser (`Score 98`):** `DOS_XAUUSD_SCALP_SHORT_1783691700000` (`4099.93 / SL 4107.28 / TP 4090.70`, **`-1.00R`**, `22` bars, `MFE 0.29R`, `MAE 1.00R`). Pillars: `P1=30, P2=20 (DR 56.5%, EMA 0.08), P3=15, P4=13 (body 0.684), P5=10, P6=10, pen=0`.

---

## 7. Target Scorecard & Final Decision

- **Reliable historical improvement criteria (`ΔWR` & `ΔFullTP` lower 95% CI > 0 AND no reduction in approvals/executions):** **FAIL** (`ΔWR` CI **`[-7.90, +7.78 pp]`**, `ΔFullTP` CI **`[-7.56, +8.35 pp]`**).
- **60% Accuracy Target:** **FAIL** (`Arm A: 48.30%`, `Arm B: 48.39%` — both ~`11.6 pp` short).
- **3–5 Opportunities/Day Target:** **PARTIAL** (`Arm B` raised approvals `2.24 → 3.06/d` and executions `1.87 → 2.31/d`, but added zero accuracy and pushed MaxDD from **`17.01R` to `24.05R`**).

# **निर्णय: बंद रखें (`DISABLE / NO RELIABLE IMPROVEMENT`)**

पूरी `C1` सुरक्षा लागू करने और `1,209/1,209` exact trade-by-trade parity के बाद भी early `1m` `P1` एंट्री ने win rate (`48.30% → 48.39%`, `+0.09 pp`, 95% CI `[-7.90, +7.78]`) या full TP rate (`47.56% → 47.72%`, `+0.16 pp`, 95% CI `[-7.56, +8.35]`) में कोई भरोसेमंद सुधार नहीं दिया, बल्कि **`2025_H1` और `2026` दोनों में WR गिरा** और Max Drawdown **`17.01R` से बढ़कर `24.05R`** हो गया। Early `1m` `P1` route को **disabled** रखें और यहीं रुकें — कोई deployment या नया experiment न करें।
