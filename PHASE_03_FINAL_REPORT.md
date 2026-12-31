# PHASE 03 — FINAL REPORT: Trading Intelligence, Market Behaviour & Entry Precision Implementation

**Generated:** 2026-12-30  
**Dataset:** `data/phase02b-candles.sqlite` (XAUUSD `1m` unpruned archive — `2024`, `2025 H1`, `2026` through `2026-12-29`, `24d` warmup per window)  
**Machine-Readable Results:** `data/audit/phase3-intel-results.json`  
**Trial Registry:** `data/audit/phase3-intel-registry.json`  
**Classification:** **`B. PARTIAL_IMPROVEMENT_FOUND`**

---

## 1. Executive Verdict

**Classification: `B. PARTIAL_IMPROVEMENT_FOUND` — Retain `V4_5_COMPOUNDER` as the production default; keep `V5_MARKET_INTELLIGENCE` (`B7`) strictly opt-in / experimental and disabled by default.**

Phase 03 implemented and evaluated five isolated, strictly causal, zero-new-indicator trading-intelligence mechanisms (`B1` Market Behaviour Routing, `B2` Liquidity-Trap Validation, `B3` Confirmed Entry E1, `B4` Retest Limit Entry E2, `B5` Structural Stop S1, and `B6` Structural Re-entry Control) on top of the exact corrected Phase 02B `V4_5_COMPOUNDER` baseline (`B0`).

- **`B0` reproduced `PHASE_02B_CORRECTED_BASELINE.json` to the exact decimal across all three windows** (`2024`: 453t, `-27.64R`; `2025 H1`: 221t, `+8.06R`; `2026`: 481t, `+54.64R`).
- **Only `B2` (Liquidity-Trap Validation) passed as a partial, cost-resilient improvement**, becoming the active component of frozen **`B7`** (`liquidityTrapMode: "STRICT"`, `marketBehaviourMode: "SHADOW"`).
- **Combined across `2024 + 2025 H1 + 2026`**, `B7` lifted:
  - `RAW_ECN` net R: **`+35.07R` → `+36.99R` (`+1.92R`)** with **9.5% fewer trades** (`1,155` → `1,045`) and higher WR (`43.5%` → `44.0%`).
  - `MODERATE_LIVE` net R: **`+0.02R` → `+8.07R` (`+8.05R`)**.
  - `FINAGE_STRESS` net R: **`-31.18R` → `-24.31R` (`+6.87R`)**.
  - `2026` favorable regime: **`+54.64R` (PF `1.26`, MaxDD `18.99R`) → `+61.11R` (PF `1.30`, MaxDD `11.89R`, `-37.4%` drawdown)**, improving **`ex-Dec-2026`** from **`+32.33R` → `+44.20R` (`+11.87R`)**.
  - `2024` adverse regime: **`-27.64R` (MaxDD `33.35R`) → `-24.85R` (MaxDD `29.32R`)**.
  - Bootstrap `P(Exp <= 0)`: **`17.65%` → `14.70%`**; DSR (`M=1/25/100`): **`0.8384/0.1543/0.0601` → `0.8538/0.1701/0.0681`**.
- **Why NOT promoted to default (`B`, not `A`):** `B7` slipped on `2025 H1` (`+8.06R` → `+0.73R`, PF `1.08` → `1.01`), still loses heavily in `2024` (`-24.85R`), remains negative under `FINAGE_STRESS` (`-24.31R`), and does not clear statistical significance (`P(Exp <= 0) = 14.70%`, DSR `M=25 = 0.1701`). Furthermore, `2024`, `2025 H1`, and `2026` were previously examined in Phase 02B and are **not** untouched blind holdouts.

---

## 2. Implemented Improvements

All Phase 03 core modules live under `src/core/` as 100% pure TypeScript (zero `next/*`, `react`, `better-sqlite3`, `ws`, `node:*`, `fetch`, or `process.env` imports), verified by `npm run verify` Check `[1/10]`. Zero new indicators (no RSI/MACD/Bollinger/Supertrend/new MAs), zero ML, zero external APIs, and zero extra npm packages were introduced.

1. **Market Behaviour Classifier (`src/core/market-behaviour.ts` — `B1`)**
   - Pure closed-bar 9-state structural classifier: `FRESH_TREND`, `HEALTHY_CONTINUATION`, `MATURE_EXTENDED`, `WEAKENING_TREND`, `BALANCED_RANGE`, `VOLATILITY_COMPRESSION`, `DIRECTIONAL_EXPANSION`, `FAILED_BREAKOUT`, `TRANSITIONAL_CONFLICT`.
   - Uses `extractConfirmedSwings()` (`left=2, right=2` strictly causal), `computeMarketBehaviourEvidence()`, and `isPlaybookCompatibleWithBehaviour()` for `ROUTING` mode vs zero-side-effect `SHADOW` telemetry.
2. **Liquidity-Trap Lifecycle Validator (`src/core/liquidity-trap.ts` — `B2`)**
   - Pure causal `evaluateLiquidityTrap()` tracking level lifecycle states: `FRESH_LEVEL`, `TESTED`, `PENETRATED`, `RECLAIMED_SWEEP`, `FAILED_BREAKOUT`, `ACCEPTED_BREAKOUT`, `CONSUMED`, plus rejection quality (`WEAK_REJECTION`, `STRONG_REJECTION`, `NEUTRAL`), prior test count, closes beyond, penetration depth (ATR), and opposing fresh wall room.
   - In `STRICT` mode: blocks weak/consumed/accepted-breakout reversion fades and blocks continuations firing directly into an opposing fresh liquidity wall inside `0.50R`.
3. **Structural Re-entry Control (`src/core/reentry-control.ts` — `B6`)**
   - Pure causal `buildStructuralOpportunityId()` + `StructuralReentryLedger` distinguishing `GENUINE_NEW_OPPORTUNITY`, `DUPLICATE_SIGNAL`, `SAME_FAILED_THESIS`, `FRESH_CONTINUATION`, `NEW_CONFIRMED_REVERSAL`, and `NEW_INDEPENDENT_LIQUIDITY_EVENT`.
   - Strictly isolates pending, rejected, and vetoed signals: the ledger mutates **only** via `recordApprovedFill()` and `recordApprovedClose()` after actual fills/closes.
4. **Opt-In Engine & Entry/Stop Hooks (`src/core/v4-playbook-engine.ts`, `src/core/engine.ts`, `src/core/range-analyzer.ts`)**
   - Exported `checkConfirmedEntryE1()` (`B3`, 1-bar causal wait via `pendingE1Wait` without looking ahead), `RETEST_E2` passive structural limit entry (`B4`, original TP never shrunk), and `STRUCTURAL_S1` invalidation stop (`B5`, constant monetary risk, TP never shrunk, capped at `3.0x ATR`).
   - Added bounded `candidateOppKeys` (max `16`), `reentryLedger`, optional `opportunityId` forwarding on the 3 `engine.notifyTradeOpened` / `notifyTradeClosed` call sites in `src/core/range-analyzer.ts`, and read-only `getReentryLedgerSize()`.
   - **Zero-drift guarantee:** When Phase 03 flags are omitted / `"OFF"` / `"LEGACY"`, none of the new branches execute.
5. **Isolated Experimental Profile & Minimal UI Exposure**
   - Registered `OPT_IN_PHASE3_INTEL_PROFILES.V5_MARKET_INTELLIGENCE` (`status: "EXPERIMENTAL_PAPER"`, default disabled, frozen to `B7`: `marketBehaviourMode: "SHADOW"`, `liquidityTrapMode: "STRICT"`, `entryTimingMode: "LEGACY"`, `structuralStopMode: "LEGACY"`, `reentryControlMode: "OFF"`).
   - Added allowlist entry in `src/core/config-resolver.ts` and `src/app/api/analyze/route.ts`, optional selector option in `src/components/DeskDashboard.tsx`, and conditional `d.phase3Decision` explanation block in `src/components/DossierInbox.tsx`.

---

## 3. Changed Files

**New Pure Core Modules:**
- `src/core/market-behaviour.ts`
- `src/core/liquidity-trap.ts`
- `src/core/reentry-control.ts`

**Modified Core / API / UI Files (Strictly Opt-In; Zero Default Changes):**
- `src/core/types.ts` — `V5_MARKET_INTELLIGENCE` union literal, Phase 03 types, optional `StrategyExperimentConfig` flags, optional `phase3Decision` on `TradeDossier` & `CandidateAuditRecord`.
- `src/core/v4-playbook-engine.ts` — `isV4MultiPlaybookModel()` includes `V5_MARKET_INTELLIGENCE`, exported `checkConfirmedEntryE1()`, opt-in `B1`–`B6` hooks.
- `src/core/engine.ts` — `TF_MS` import, `StructuralReentryLedger`, bounded `candidateOppKeys`, causal `pendingE1Wait`, optional `opportunityId` on fill/close hooks.
- `src/core/range-analyzer.ts` — forwarded `d.phase3Decision?.opportunityId` to `engine.notifyTradeOpened` / `notifyTradeClosed`.
- `src/core/production-profiles.ts` — added `OPT_IN_PHASE3_INTEL_PROFILES.V5_MARKET_INTELLIGENCE` & `resolveScalpProfile()` branch.
- `src/core/config-resolver.ts` — added `"V5_MARKET_INTELLIGENCE"` to `VALID_SCALP_VARIANTS`.
- `src/app/api/analyze/route.ts` — added `"V5_MARKET_INTELLIGENCE"` to `scalpVariant` allowlist.
- `src/components/DeskDashboard.tsx` — added `{ id: "V5_MARKET_INTELLIGENCE", label: "V5 Market Intel (Exp)" }` option.
- `src/components/DossierInbox.tsx` — conditional compact `d.phase3Decision` explanation block.

**New Tests, Runner & Artifacts:**
- `tests/phase3-market-intelligence.test.ts` (11 tests: `P3-01`–`P3-11`)
- `scripts/phase3-run-experiments.ts` (checkpointed runner + analyzer)
- `data/audit/phase3-intel-registry.json`
- `data/audit/phase3-intel-results.json`
- `PHASE_03_FINAL_REPORT.md` (this file)

**Untouched Guarantees Verified:**
- `PRODUCTION_PROFILES["XAUUSD:SCALP"]` and `V4_5_COMPOUNDER` remain untouched as production defaults.
- All prior `PHASE_01_*`, `PHASE_02_*`, `PHASE_02B_*`, pre-existing `data/audit/*`, and `.phase02-snapshot/` files were preserved intact.

---

## 4. Experiment Definitions & Pre-Registration Discipline

Pre-registered in `data/audit/phase3-intel-registry.json` (`2026-12-30T16:25:00Z`) **before** implementing or running `B1`–`B7`, with zero post-hoc threshold tuning.

| ID | Name | Config Override | Hypothesis |
| :--- | :--- | :--- | :--- |
| **`B0`** | `FROZEN_V4_5_COMPOUNDER` | `{}` | Exact corrected Phase 02B baseline control (`autoApprovePolicy: "AUTO_A_PLUS_PLUS_HIGH_ATR"`, `MtdDrawdownLadder`, High-ATR `0.75x`). |
| **`B1`** | `MARKET_BEHAVIOUR_ROUTING` | `{ marketBehaviourMode: "ROUTING" }` | 9-state causal routing stops fades in directional/chop states and stops trend entries in mature/weakening states. |
| **`B2`** | `LIQUIDITY_TRAP_VALIDATION` | `{ liquidityTrapMode: "STRICT" }` | Lifecycle/rejection validation filters weak/consumed/accepted-breakout fades and continuations into tight opposing fresh walls. |
| **`B3`** | `CONFIRMED_ENTRY_E1` | `{ entryTimingMode: "CONFIRMED_E1" }` | Causal micro-structure confirmation (favorable close `>=65%/<=35%`, adverse wick `<=35%`, prior-bar break or 2-bar reclaim, max 1-bar wait). |
| **`B4`** | `RETEST_ENTRY_E2` | `{ entryTimingMode: "RETEST_E2" }` | Passive LIMIT retest (midpoint / FVG / reclaimed boundary, 3-bar 15m expiry, TP never shrunk) improves cost-adjusted R. |
| **`B5`** | `STRUCTURAL_STOP_S1` | `{ structuralStopMode: "STRUCTURAL_S1" }` | Stop beyond confirmed swing/sweep extreme + `0.55x ATR` (cap `3.0x ATR`, constant monetary risk, TP never shrunk, min `1.00` net RR). |
| **`B6`** | `STRUCTURAL_REENTRY_CONTROL` | `{ reentryControlMode: "STRUCTURAL" }` | Opportunity-ID ledger blocks duplicate signals & same failed thesis post-SL while isolating pending/vetoed trades. |
| **`B7`** | `COMBINED_SUPPORTED_CANDIDATE` | `{ marketBehaviourMode: "SHADOW", liquidityTrapMode: "STRICT" }` | Frozen strictly after `B1`–`B6`: retains only `B2` active + `B1` zero-side-effect shadow telemetry. |

**Data Hygiene Disclosure:** All three windows (`2024_FULL`: `2024-01-01`–`2024-12-31`, adverse; `2025_H1`: `2025-01-01`–`2025-06-30`, mixed; `2026_FULL`: `2026-01-01`–`2026-12-29`, favorable) were previously examined during Phase 02B. **None are claimed as untouched blind holdouts.**

**Baseline Parity Note:** `B0` matched `PHASE_02B_CORRECTED_BASELINE.json` exactly (`2024`: `453t, 177W/276L, 39.1%, -27.64R, PF 0.89, DD 33.35R`; `2025 H1`: `221t, 93W/128L, 42.1%, +8.06R, PF 1.08, DD 15.96R`; `2026` through `2026-12-29`: `481t, 233W/247L/1BE, 48.4%, +54.64R, PF 1.26, DD 18.99R`).

---

## 5. `B0` vs Every Variant (`B1`–`B7`) — Combined 3-Window Summary

| Variant | Trades (`RAW_ECN`) | W / L | WR | Total `RAW_ECN` | Total `MOD_LIVE` | Total `FIN_STRESS` | `P(Exp<=0)` | Bootstrap 95% CI | DSR (`M=1 / 25 / 100`) | Decision |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **`B0` Control** | 1,155 | 503 / 651 | 43.5% | `+35.07R` | `+0.02R` | `-31.18R` | 17.65% | `[-0.0305, +0.0966]` | `0.8384 / 0.1543 / 0.0601` | Control |
| **`B1` Routing** | 570 | 245 / 325 | 43.0% | `+16.56R` | `-2.68R` | `-21.44R` | 28.15% | `[-0.0761, +0.1458]` | `0.7350 / 0.0842 / 0.0279` | Reject (over-filtered `50.6%`) |
| **`B2` Liquidity** | **1,045** | **460 / 584** | **44.0%** | **`+36.99R`** | **`+8.07R`** | **`-24.31R`** | **14.70%** | `[-0.0328, +0.1059]` | **`0.8538 / 0.1701 / 0.0681`** | **Retain (Partial)** |
| **`B3` Entry E1** | 738 | 319 / 418 | 43.2% | `+18.50R` | `-7.21R` | `-30.32R` | 27.15% | `[-0.0525, +0.0982]` | `0.7342 / 0.0840 / 0.0278` | Reject (regime split) |
| **`B4` Retest E2** | 1,017 | 329 / 688 | 32.4% | `-56.60R` | `-82.31R` | `-102.98R` | 95.10% | `[-0.1210, +0.0098]` | `0.0682 / 0.0003 / 0.0000` | Reject (adverse selection) |
| **`B5` Stop S1** | 1,075 | 483 / 591 | 44.9% | `+10.58R` | `-17.18R` | `-44.08R` | 36.30% | `[-0.0474, +0.0736]` | `0.6255 / 0.0465 / 0.0134` | Reject (R:R compression) |
| **`B6` Re-entry** | 1,154 | 502 / 651 | 43.5% | `+34.03R` | `-0.87R` | `-31.94R` | 18.60% | `[-0.0319, +0.0989]` | `0.8314 / 0.1477 / 0.0568` | Near-neutral |
| **`B7` (`B2+B1s`)** | **1,045** | **460 / 584** | **44.0%** | **`+36.99R`** | **`+8.07R`** | **`-24.31R`** | **14.70%** | `[-0.0328, +0.1059]` | **`0.8538 / 0.1701 / 0.0681`** | **Frozen B7 (=B2)** |

---

## 6. Year-Wise Performance (`RAW_ECN`)

| Variant | Window | `n` (`sig/d`) | W / L / BE | WR (Wilson 95% CI) | Unwt R | Wt Net R | Exp R | PF | MaxDD R (Eq%) | Avg Cost R | Green/Red Mo | Zero-Sig Days | `exBestMonth` | `exOutageNetR` (`n`) |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`B0`** | `2024` | 453 (1.73) | 177/276/0 | 39.1% (34.69–43.64) | -22.52R | -27.64R | -0.061 | 0.89 | 33.35R (8.14%) | 0.0856 | 3 / 9 | 35 | -31.26R (`2024-08`) | -26.65R (450) |
| **`B0`** | `2025 H1` | 221 (1.71) | 93/128/0 | 42.1% (35.76–48.67) | +4.56R | +8.06R | +0.036 | 1.08 | 15.96R (3.92%) | 0.0646 | 3 / 3 | 13 | -9.92R (`2025-03`) | +8.06R (221) |
| **`B0`** | `2026` | 481 (1.86) | 233/247/1 | 48.4% (44.00–52.90) | +62.04R | +54.64R | +0.114 | 1.26 | 18.99R (4.68%) | 0.0365 | 8 / 4 | 33 | +32.33R (`2026-12`) | +54.64R (481) |
| **`B1`** | `2024` | 232 (0.89) | 87/145/0 | 37.5% (31.52–43.89) | -21.35R | -16.38R | -0.071 | 0.88 | 25.81R (6.28%) | 0.0870 | 2 / 10 | 105 | -24.74R (`2024-07`) | -16.39R (230) |
| **`B1`** | `2025 H1` | 109 (0.84) | 47/62/0 | 43.1% (34.21–52.49) | +4.84R | +4.67R | +0.043 | 1.09 | 17.14R (4.20%) | 0.0650 | 2 / 4 | 52 | -9.12R (`2025-04`) | +4.67R (109) |
| **`B1`** | `2026` | 229 (0.88) | 111/118/0 | 48.5% (42.08–54.92) | +27.90R | +28.27R | +0.123 | 1.25 | 13.17R (3.27%) | 0.0370 | 8 / 4 | 105 | +15.51R (`2026-12`) | +28.27R (229) |
| **`B2`** | `2024` | 410 (1.56) | 161/249/0 | 39.3% (34.66–44.07) | -17.55R | -24.85R | -0.061 | 0.89 | 29.32R (7.20%) | 0.0856 | 2 / 10 | 48 | -30.71R (`2024-08`) | -23.86R (407) |
| **`B2`** | `2025 H1` | 199 (1.54) | 82/117/0 | 41.2% (34.60–48.15) | -0.22R | +0.73R | +0.004 | 1.01 | 16.17R (3.97%) | 0.0641 | 3 / 3 | 16 | -8.09R (`2025-03`) | +0.73R (199) |
| **`B2`** | `2026` | 436 (1.68) | 217/218/1 | 49.8% (45.10–54.45) | +70.19R | +61.11R | +0.140 | 1.30 | 11.89R (2.94%) | 0.0368 | 8 / 4 | 41 | +44.20R (`2026-12`) | +61.11R (436) |
| **`B3`** | `2024` | 285 (1.09) | 115/170/0 | 40.4% (34.82–46.14) | -4.55R | -5.58R | -0.020 | 0.96 | 17.99R (4.43%) | 0.0810 | 4 / 8 | 78 | -12.37R (`2024-01`) | -5.59R (283) |
| **`B3`** | `2025 H1` | 139 (1.08) | 64/75/0 | 46.0% (37.98–54.32) | +15.53R | +14.93R | +0.107 | 1.21 | 9.13R (2.27%) | 0.0593 | 5 / 1 | 40 | +3.47R (`2025-04`) | +14.93R (139) |
| **`B3`** | `2026` | 314 (1.21) | 140/173/1 | 44.6% (39.19–50.12) | +9.75R | +9.15R | +0.029 | 1.06 | 16.69R (4.13%) | 0.0331 | 7 / 5 | 70 | +1.18R (`2026-12`) | +9.15R (314) |
| **`B4`** | `2024` | 428 (1.63) | 131/297/0 | 30.6% (26.43–35.13) | -44.77R | -43.59R | -0.102 | 0.81 | 48.72R (11.61%) | 0.0994 | 2 / 10 | 36 | -51.69R (`2024-04`) | -43.59R (428) |
| **`B4`** | `2025 H1` | 192 (1.49) | 62/130/0 | 32.3% (26.08–39.20) | -4.18R | +2.16R | +0.011 | 1.02 | 18.31R (4.49%) | 0.0724 | 4 / 2 | 21 | -7.69R (`2025-01`) | +2.16R (192) |
| **`B4`** | `2026` | 397 (1.53) | 136/261/0 | 34.3% (29.76–39.06) | -7.97R | -15.18R | -0.038 | 0.93 | 26.56R (6.53%) | 0.0402 | 4 / 8 | 35 | -21.66R (`2026-01`) | -15.18R (397) |
| **`B5`** | `2024` | 412 (1.57) | 172/240/0 | 41.7% (37.08–46.56) | -13.77R | -21.01R | -0.051 | 0.90 | 29.56R (7.19%) | 0.0769 | 3 / 9 | 41 | -30.25R (`2024-09`) | -20.18R (409) |
| **`B5`** | `2025 H1` | 209 (1.62) | 90/119/0 | 43.1% (36.53–49.84) | -2.65R | +2.75R | +0.013 | 1.03 | 12.56R (3.10%) | 0.0574 | 3 / 3 | 18 | -12.69R (`2025-03`) | +2.75R (209) |
| **`B5`** | `2026` | 454 (1.75) | 221/232/1 | 48.7% (44.11–53.27) | +32.97R | +28.83R | +0.064 | 1.14 | 22.98R (5.62%) | 0.0319 | 7 / 5 | 38 | +11.22R (`2026-12`) | +28.83R (454) |
| **`B6`** | `2024` | 452 (1.73) | 176/276/0 | 38.9% (34.55–43.51) | -24.06R | -28.68R | -0.063 | 0.88 | 32.85R (8.02%) | 0.0856 | 3 / 9 | 35 | -32.30R (`2024-08`) | -27.69R (449) |
| **`B6`** | `2025 H1` | 221 (1.71) | 93/128/0 | 42.1% (35.76–48.67) | +4.56R | +8.06R | +0.036 | 1.08 | 15.96R (3.92%) | 0.0646 | 3 / 3 | 13 | -9.92R (`2025-03`) | +8.06R (221) |
| **`B6`** | `2026` | 481 (1.86) | 233/247/1 | 48.4% (44.00–52.90) | +62.04R | +54.64R | +0.114 | 1.26 | 18.99R (4.68%) | 0.0365 | 8 / 4 | 33 | +32.33R (`2026-12`) | +54.64R (481) |
| **`B7`** | `2024` | 410 (1.56) | 161/249/0 | 39.3% (34.66–44.07) | -17.55R | -24.85R | -0.061 | 0.89 | 29.32R (7.20%) | 0.0856 | 2 / 10 | 48 | -30.71R (`2024-08`) | -23.86R (407) |
| **`B7`** | `2025 H1` | 199 (1.54) | 82/117/0 | 41.2% (34.60–48.15) | -0.22R | +0.73R | +0.004 | 1.01 | 16.17R (3.97%) | 0.0641 | 3 / 3 | 16 | -8.09R (`2025-03`) | +0.73R (199) |
| **`B7`** | `2026` | 436 (1.68) | 217/218/1 | 49.8% (45.10–54.45) | +70.19R | +61.11R | +0.140 | 1.30 | 11.89R (2.94%) | 0.0368 | 8 / 4 | 41 | +44.20R (`2026-12`) | +61.11R (436) |

---

## 7. Month-Wise Performance (`B0` vs `B7`, `RAW_ECN` Weighted Net R)

| Month | `B0` (`n`, W/L, wtR) | `B7` (`n`, W/L, wtR) | `Δ` (`B7 - B0`) |
| :--- | :---: | :---: | :---: |
| `2024-01` | 32 (12/20) `-3.69R` | 30 (10/20) `-5.75R` | `-2.06R` |
| `2024-02` | 15 (4/11) `-4.36R` | 15 (4/11) `-4.36R` | `0.00R` |
| `2024-03` | 37 (15/22) `-2.29R` | 35 (14/21) `-2.26R` | `+0.03R` |
| `2024-04` | 43 (18/25) `-0.08R` | 38 (16/22) `-0.20R` | `-0.12R` |
| `2024-05` | 38 (13/25) `-6.16R` | 37 (13/24) `-5.66R` | `+0.50R` |
| `2024-06` | 37 (13/24) `-4.82R` | 33 (13/20) `-2.13R` | `+2.69R` |
| `2024-07` | 50 (21/29) `+1.70R` | 44 (18/26) `+0.49R` | `-1.21R` |
| `2024-08` | 40 (19/21) `+3.65R` | 35 (17/18) `+5.86R` | `+2.21R` |
| `2024-09` | 37 (18/19) `+2.53R` | 35 (15/20) `-2.48R` | `-5.01R` |
| `2024-10` | 41 (14/27) `-6.14R` | 33 (13/20) `-1.92R` | `+4.22R` |
| `2024-11` | 48 (19/29) `-1.13R` | 44 (17/27) `-2.09R` | `-0.96R` |
| `2024-12` | 35 (11/24) `-6.69R` | 31 (11/20) `-4.24R` | `+2.45R` |
| `2025-01` | 36 (13/23) `-4.47R` | 33 (13/20) `-3.02R` | `+1.45R` |
| `2025-02` | 31 (8/23) `-7.66R` | 31 (8/23) `-7.66R` | `0.00R` |
| `2025-03` | 38 (23/15) `+17.98R` | 30 (16/14) `+8.82R` | `-9.16R` |
| `2025-04` | 36 (18/18) `+5.94R` | 32 (16/16) `+5.19R` | `-0.75R` |
| `2025-05` | 39 (18/21) `+3.13R` | 34 (16/18) `+3.80R` | `+0.67R` |
| `2025-06` | 41 (13/28) `-6.80R` | 39 (13/26) `-6.35R` | `+0.45R` |
| `2026-01` | 39 (20/19) `+7.65R` | 34 (17/17) `+5.68R` | `-1.97R` |
| `2026-02` | 47 (22/24) `+5.81R` | 42 (19/22) `+3.77R` | `-2.04R` |
| `2026-03` | 35 (16/19) `-1.61R` | 31 (15/16) `-0.08R` | `+1.53R` |
| `2026-04` | 36 (13/23) `-6.44R` | 32 (13/19) `-3.19R` | `+3.25R` |
| `2026-05` | 34 (17/17) `+5.57R` | 32 (17/15) `+8.04R` | `+2.47R` |
| `2026-06` | 43 (18/25) `-3.42R` | 40 (18/22) `-0.33R` | `+3.09R` |
| `2026-07` | 43 (16/27) `-6.13R` | 39 (15/24) `-5.70R` | `+0.43R` |
| `2026-08` | 50 (26/24) `+9.32R` | 43 (23/20) `+9.48R` | `+0.16R` |
| `2026-09` | 29 (16/13) `+8.61R` | 29 (17/12) `+11.58R` | `+2.97R` |
| `2026-10` | 46 (23/23) `+6.32R` | 42 (22/20) `+8.00R` | `+1.68R` |
| `2026-11` | 36 (18/18) `+6.72R` | 31 (16/15) `+7.03R` | `+0.31R` |
| `2026-12` | 43 (28/15) `+22.31R` | 41 (25/16) `+16.91R` | `-5.40R` |

- **Key Diagnostic (`ex-Dec-2026`):** `B7` improved **9 of 12 months in 2026** (every month `Mar–Nov` consecutively) and lifted `2026` excluding the outlier December surge from **`+32.33R` → `+44.20R` (`+11.87R`)**.
- **2025 H1 Drag:** Nearly the entire `2025 H1` giveback (`-7.33R`) occurred in one single month (`2025-03`: `+17.98R` → `+8.82R`, `-9.16R`).

---

## 8. Playbook-Wise Performance (`B0` vs `B7`, `RAW_ECN`)

| Window | Playbook | `B0` (`n`, W/L, wtR, PF) | `B7` (`n`, W/L, wtR, PF) | `Δ wtR` |
| :--- | :--- | :---: | :---: | :---: |
| `2024` | `RANGE_SWEEP_REVERSION` | 222 (81/141) `-26.79R` (PF `0.78`) | 195 (71/124) `-29.03R` (PF `0.74`) | `-2.24R` |
| `2024` | `TREND_VALUE_PULLBACK` | 231 (96/135) `-0.68R` (PF `0.99`) | 215 (90/125) `+4.28R` (PF `1.04`) | `+4.96R` |
| `2025 H1` | `RANGE_SWEEP_REVERSION` | 116 (51/65) `+13.03R` (PF `1.27`) | 100 (44/56) `+8.46R` (PF `1.19`) | `-4.57R` |
| `2025 H1` | `TREND_VALUE_PULLBACK` | 105 (42/63) `-4.93R` (PF `0.90`) | 99 (38/61) `-7.71R` (PF `0.84`) | `-2.78R` |
| `2026` | `RANGE_SWEEP_REVERSION` | 206 (98/107) `+21.23R` (PF `1.23`) | **170 (89/80) `+37.23R` (PF `1.49`)** | **`+16.00R`** |
| `2026` | `TREND_VALUE_PULLBACK` | 275 (135/140) `+33.51R` (PF `1.28`) | 266 (128/138) `+23.96R` (PF `1.18`) | `-9.55R` |

**`B7` Rejection Breakdown (Active `P3_B2` Reasons Across Windows):**
- `2024`: `Continuation blocked: opposing l`: **53**; `Range fade blocked`: `ASI` **69**, `DR2` **29**, `LON` **20**, `PDH` **13**, `PDL` **7**, `H4_` **2**, `extreme brea` **2** (total `195` P3_B2 vetoes).
- `2025 H1`: `Continuation blocked: opposing l`: **16**; `Range fade blocked`: `ASI` **29**, `DR2` **22**, `LON` **16**, `PDH` **3**, `PDL` **2** (total `88`).
- `2026`: `Continuation blocked: opposing l`: **55**; `Range fade blocked`: `LON` **56**, `ASI` **49**, `DR2` **38**, `PDH` **5**, `PDL` **4** (total `207`).

**Actionable Research Insight:** In `2026`, `B2` range-fade trap filtering delivered a **`+16.00R` surge** (`PF 1.23` → `1.49`) on `RANGE_SWEEP_REVERSION`, while the separate `0.50R` opposing fresh-wall veto inside `B2` cost `TREND_VALUE_PULLBACK` **`-9.55R`**. Isolating range-fade trap validation *without* the `0.50R` continuation wall veto is the clearest next isolated hypothesis for a future phase.

---

## 9. Entry & Stop-Loss Analysis (`B0`, `B3`, `B4`, `B5`, `B7`, `RAW_ECN`)

Pre-existing baseline forensic truth: **100% of `B0` trades (`1,155 / 1,155`) executed as `entry_type=MARKET` and `setup_grade=A+` (`AUTO_A_PLUS_PLUS_HIGH_ATR`).** Median hold duration: `B0` `38m / 28m / 29m` vs `B7` `37.5m / 27m / 29m`.

| Variant | Window | Unfilled Orders | `avgWinR` | `avgLossR` | Post-Stop TP Hits (`% of losses`) | Key Mechanism Effect |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **`B0`** | `2024 / 2025H1 / 2026` | 197 / 94 / 190 | `1.430 / 1.417 / 1.322` | `-0.999 / -0.994 / -0.996` | `103 (37.3%) / 55 (43.0%) / 111 (44.9%)` | Baseline MARKET reference. |
| **`B3`** | `2024 / 2025H1 / 2026` | 151 / 54 / 152 | `1.431 / 1.403 / 1.297` | `-0.995 / -0.990 / -0.993` | `57 (33.5%) / 24 (32.0%) / 76 (43.9%)` | Cut post-stop TP in 2024–25H1, crushed 2026 (`+54.64R`→`+9.15R`). |
| **`B4`** | `2024 / 2025H1 / 2026` | **297 / 148 / 334** | **`1.926 / 2.015 / 1.862`** | `-1.000 / -0.993 / -1.001` | `113 (38.0%) / 55 (42.3%) / 104 (39.8%)` | Higher payoff per win, **catastrophic adverse selection**: winners ran without filling, losers retraced into limits (`32.4%` WR). |
| **`B5`** | `2024 / 2025H1 / 2026` | 208 / 94 / 182 | **`1.307 / 1.285 / 1.193`** | `-0.994 / -0.994 / -0.995` | `82 (34.2%) / 52 (43.7%) / 98 (42.2%)` | Raised WR (`43.5%`→`44.9%`), **compressed R:R payoff** with unchanged TP (`2026`: `+54.64R`→`+28.83R`). |
| **`B7`** | `2024 / 2025H1 / 2026` | **123 / 57 / 99** | `1.435 / 1.415 / 1.323` | `-0.998 / -0.994 / -0.995` | `91 (36.5%) / 50 (42.7%) / 94 (43.1%)` | Slightly better post-stop TP rate in every window; preserved payoff geometry. |

---

## 10. Avoided Losses vs Missed Winners (Paired Day-Level vs `B0`, `RAW_ECN`)

| Variant | Better Days | Worse Days | Tied Days | Avoided Losses (`R`) | Missed Winners (`R`) | `lossToWin` / `winToLoss` | New Trades (`W/L`, netR) | Net `Δ` vs `B0` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`B1`** | 234 | 249 | 86 | 406 (`349.06R`) | 322 (`370.69R`) | `0 / 0` | 144 (64/80, `+10.83R`) | `-18.51R` |
| **`B2`** | **114** | **99** | **356** | **91 (`77.00R`)** | **69 (`84.47R`)** | `0 / 0` | **50 (26/24, `+12.19R`)** | **`+1.92R`** |
| **`B3`** | 206 | 205 | 158 | 310 (`263.07R`) | 242 (`285.30R`) | `0 / 0` | 135 (58/77, `+2.71R`) | `-16.57R` |
| **`B4`** | 234 | 264 | 97 | 229 (`198.30R`) | 295 (`341.29R`) | `5 / 1` | 386 (116/270, `-39.69R`) | `-91.67R` |
| **`B5`** | 130 | 314 | 130 | 115 (`98.84R`) | 89 (`106.67R`) | `9 / 0` | 124 (60/64, `+10.21R`) | `-24.49R` |
| **`B6`** | 2 | 1 | 566 | 0 (`0.00R`) | 1 (`1.54R`) | `0 / 0` | 0 (0/0, `0.00R`) | `-1.04R` |
| **`B7`** | **114** | **99** | **356** | **91 (`77.00R`)** | **69 (`84.47R`)** | `0 / 0` | **50 (26/24, `+12.19R`)** | **`+1.92R`** |

Note how `B7` (`B2`) succeeded: although the `69` directly missed winners slightly outweighed the `91` avoided losses (`-7.47R`), blocking poor setups freed capacity and psychology headroom for `50` higher-expectancy subsequent trades (`26W / 24L`, **`+12.19R`**), lifting net R by `+1.92R` and delivering `114` better days vs `99` worse days.

---

## 11. Cost Sensitivity (`RAW_ECN` / `MODERATE_LIVE` / `FINAGE_STRESS`)

| Variant | `2024` (`MOD` / `STR`) | `2025 H1` (`MOD` / `STR`) | `2026` (`MOD` / `STR`) | 3-Window Total (`RAW` / `MOD` / `STR`) |
| :--- | :---: | :---: | :---: | :---: |
| **`B0`** | `-45.27R (0.81)` / `-59.52R (0.74)` | `+3.92R (1.04)` / `-2.41R (0.97)` | `+41.38R (1.19)` / `+30.75R (1.14)` | `+35.07R` / `+0.02R` / `-31.18R` |
| **`B1`** | `-25.84R (0.80)` / `-35.02R (0.73)` | `+0.98R (1.02)` / `-2.09R (0.96)` | `+22.18R (1.20)` / `+15.66R (1.14)` | `+16.56R` / `-2.68R` / `-21.44R` |
| **`B2`** | **`-39.86R (0.82)` / `-54.12R (0.75)`** | `-3.60R (0.96)` / `-8.74R (0.90)` | **`+51.54R (1.25)` / `+38.54R (1.19)`** | **`+36.99R` / `+8.07R` / `-24.31R`** |
| **`B3`** | `-18.29R (0.88)` / `-30.02R (0.80)` | `+7.51R (1.11)` / `+3.13R (1.05)` | `+3.57R (1.02)` / `-3.42R (0.98)` | `+18.50R` / `-7.21R` / `-30.32R` |
| **`B4`** | `-56.95R (0.74)` / `-65.43R (0.69)` | `-4.10R (0.96)` / `-10.18R (0.90)` | `-21.26R (0.90)` / `-27.37R (0.87)` | `-56.60R` / `-82.31R` / `-102.98R` |
| **`B5`** | `-35.49R (0.83)` / `-46.82R (0.76)` | `-2.40R (0.97)` / `-7.40R (0.92)` | `+20.72R (1.10)` / `+10.14R (1.05)` | `+10.58R` / `-17.18R` / `-44.08R` |
| **`B6`** | `-46.16R (0.80)` / `-60.28R (0.73)` | `+3.92R (1.04)` / `-2.41R (0.97)` | `+41.38R (1.19)` / `+30.75R (1.14)` | `+34.03R` / `-0.87R` / `-31.94R` |
| **`B7`** | **`-39.86R (0.82)` / `-54.12R (0.75)`** | `-3.60R (0.96)` / `-8.74R (0.90)` | **`+51.54R (1.25)` / `+38.54R (1.19)`** | **`+36.99R` / `+8.07R` / `-24.31R`** |

Cost drag dominates `2024` (`avgCostR` `0.0856R` on `RAW_ECN`, `0.1299R` on `MODERATE_LIVE`, `0.1749R` on `FINAGE_STRESS`) vs `2026` (`0.0365R`–`0.0796R`). `B7` widens its advantage over `B0` as costs rise (`+1.92R` on `RAW_ECN` → `+8.05R` on `MODERATE_LIVE` → `+6.87R` on `FINAGE_STRESS`) because it eliminates lower-expectancy trades rather than adding turnover.

---

## 12. Statistical Confidence & Score Calibration

- **Stationary Block Bootstrap** (`2,000` draws, block `10`, seed `42`):
  - `B0`: `P(Exp <= 0) = 17.65%`, 95% CI `[-0.0305R, +0.0966R]`.
  - `B7`: `P(Exp <= 0) = 14.70%`, 95% CI `[-0.0328R, +0.1059R]`.
  - Both 95% CIs still cross zero; Phase 03 has **not** achieved `<5%` probability of non-positive expectancy across combined regimes.
- **Deflated Sharpe Ratio (DSR):**
  - `B0`: `M=1: 0.8384`, `M=25: 0.1543`, `M=100: 0.0601`.
  - `B7`: `M=1: 0.8538`, `M=25: 0.1701`, `M=100: 0.0681`.
- **Conviction Score Calibration (Score ≠ Win Probability):**
  - `80–84`: `B0` 267t (`43.1%`, `+4.66R`) vs `B7` 217t (`45.6%`, `+13.46R`).
  - `85–89`: `B0` 398t (`45.7%`, `+23.21R`) vs `B7` 365t (`45.5%`, `+22.34R`).
  - **`90–94`:** `B0` 342t (`41.5%`, **`-2.06R`**) vs `B7` 313t (`41.5%`, **`-5.48R`**) — **inverted relative to `80–89`**.
  - `95–100`: `B0` 148t (`43.2%`, `+9.47R`) vs `B7` 150t (`43.3%`, `+6.84R`).
  - This confirms the internal conviction score must **not** be interpreted as calibrated win probability.
- **Shadow Telemetry Breakdowns on `B7` (`RAW_ECN`, `n=1,045`):**
  - **Market Behaviour (`SHADOW`):** `BALANCED_RANGE` `143t (68/75, +23.85R)`; `MATURE_EXTENDED` `120t (55/65, +7.56R)`; `DIRECTIONAL_EXPANSION` `21t (11/10, +3.85R)`; `FAILED_BREAKOUT` `241t (105/136, +3.51R)`; `VOLATILITY_COMPRESSION` `25t (12/13, +2.69R)`; `HEALTHY_CONTINUATION` `167t (70/97, +0.53R)`; `WEAKENING_TREND` `167t (71/95, -0.36R)`; `FRESH_TREND` `9t (3/6, -0.80R)`; **`TRANSITIONAL_CONFLICT` `152t (65/87, -3.68R)`** (the only meaningfully negative state).
  - **Liquidity State:** `RECLAIMED_SWEEP|STRONG_REJECTION` `437t (+14.13R)`; `CONSUMED|STRONG_REJECTION` `562t (+13.43R)`; `FAILED_BREAKOUT|STRONG_REJECTION` `19t (+6.81R)`; `CONSUMED|NEUTRAL` `17t (+5.70R)`; `RECLAIMED_SWEEP|NEUTRAL` `10t (-2.87R)`.
  - **Session (`B0` → `B7`):** `LONDON_OPEN` `281t/+13.35R` → **`242t/+27.74R`**; `LONDON_MID` `346t/+1.43R` → **`320t/+7.85R`**; `ASIAN` `102t/+11.48R` → `96t/+9.09R`; `NY_OPEN_OVERLAP` `361t/+12.04R` → `329t/-1.97R`; `NY_LATE` `65t/-3.00R` → `58t/-5.52R`.
  - **Direction (`B0` → `B7`):** `LONG` `619t/+18.93R` → `558t/+7.83R`; `SHORT` `536t/+16.41R` → **`487t/+29.37R`**.

---

## 13. Failed Experiments & Root Causes

- **`B1` (`MARKET_BEHAVIOUR_ROUTING`) — Rejected (`+16.56R`, `-18.51R` vs `B0`):** Hard routing discarded **`50.6%`** of the sample (`1,155` → `570` trades, cutting zero-signal days from `35/13/33` to `105/52/105`) and discarded positive-expectancy states (notably `MATURE_EXTENDED` `+7.56R` and `FAILED_BREAKOUT` `+3.51R` as revealed by `B7` shadow telemetry). Only `TRANSITIONAL_CONFLICT` (`-3.68R`) was clearly negative.
- **`B3` (`CONFIRMED_ENTRY_E1`) — Rejected (`+18.50R`, `-16.57R` vs `B0`):** Classic regime split. Waiting for extra candle confirmation helped choppy `2024` (`-27.64R` → `-5.58R`) and `2025 H1` (`+8.06R` → `+14.93R`, PF `1.21`), but lagged impulsive `2026` moves catastrophically (`+54.64R` → **`+9.15R`**, `-45.49R`).
- **`B4` (`RETEST_ENTRY_E2`) — Rejected (`-56.60R`, `-91.67R` vs `B0`):** Severe textbook adverse selection. Passive limits raised average win payoff (`~1.86–2.02R`), but `779` orders went unfilled (`297/148/334`) because true momentum winners ran away without retesting while losers retraced directly through entry into SL (`32.4%` WR, `P(Exp <= 0) = 95.10%`).
- **`B5` (`STRUCTURAL_STOP_S1`) — Rejected (`+10.58R`, `-24.49R` vs `B0`):** Wider structural stops lifted WR (`43.5%` → `44.9%`) and flipped 9 losses to wins with zero wins flipped to losses, **but** keeping TP unshrunk compressed `avgWinR` (`1.322` → `1.193` in 2026; `1.430` → `1.307` in 2024), erasing `25.81R` in `2026`.
- **`B6` (`STRUCTURAL_REENTRY_CONTROL`) — Near-Neutral (`+34.03R`, `-1.04R` vs `B0`):** `566/569` days were bit-identical to `B0`; existing desk cooldown/psychology guards already prevented nearly all duplicate re-entries. `B6` blocked only 1 trade in 2024 (a `+1.54R` winner).

---

## 14. Build, Test & Determinism Status

All checks ran cleanly **after** the final edit to `src/core/production-profiles.ts`:

| Check | Command | Result |
| :--- | :--- | :--- |
| TypeScript Lint | `npm run lint` / `lint_applet` | **PASS** (`tsc --noEmit`, 0 errors) |
| Full Unit & Regression Suite | `npm test` | **PASS** (`113 / 113` pass, `0` fail, `11` suites, `18.4s`) — includes all `11` Phase 03 causality & isolation tests (`P3-01`–`P3-11`) |
| Streaming Parity & Heap Stability | `npm run test:heap` | **PASS** (`8 / 8` pass, `0` fail, `<15 MB` 5-cycle delta) |
| System Verification Suite | `npm run verify` | **PASS** (`19 / 19` checks pass; `38` pure core files clean) |
| Production Build | `compile_applet` | **PASS** (Next.js production build succeeded) |

**Exact Determinism Digests (`B7 === B2` bit-for-bit across all 9 runs):**
- `2024 | RAW_ECN`: `52cd0138380ca548` (`match=true`)
- `2024 | MODERATE_LIVE`: `bba10c912959a822` (`match=true`)
- `2024 | FINAGE_STRESS`: `1c289f7a2ceabbb4` (`match=true`)
- `2025_H1 | RAW_ECN`: `9cd0fa9c0eb66828` (`match=true`)
- `2025_H1 | MODERATE_LIVE`: `12a57d768006249c` (`match=true`)
- `2025_H1 | FINAGE_STRESS`: `480364f22b058d69` (`match=true`)
- `2026 | RAW_ECN`: `334663c37f34c0eb` (`match=true`)
- `2026 | MODERATE_LIVE`: `caec3ed7cb9ff9f5` (`match=true`)
- `2026 | FINAGE_STRESS`: `e3ca7132ae047ab4` (`match=true`)

Scratch checkpoints in `/tmp/p3-ckpt/` were cleaned up after verifying `data/audit/phase3-intel-results.json`.

---

## 15. Recommended Retained Improvements

- **Retain strictly as opt-in experimental (`V5_MARKET_INTELLIGENCE`, `status: "EXPERIMENTAL_PAPER"`, default disabled):**
  - `liquidityTrapMode: "STRICT"` (`B2`)
  - `marketBehaviourMode: "SHADOW"` (`B1` observation-only, zero side effects)
- **Keep `V4_5_COMPOUNDER` and `PRODUCTION_PROFILES["XAUUSD:SCALP"]` unchanged as defaults.**
- **Suggested Future Research Note (do NOT execute in Phase 03):**
  1. Test `B2` range-fade trap validation **without** the `0.50R` continuation opposing-wall veto (since `RANGE_SWEEP_REVERSION` gained `+16.00R` in `2026` while `TREND_VALUE_PULLBACK` gave back `-9.55R`).
  2. Test a narrow `TRANSITIONAL_CONFLICT`-only veto (the sole meaningfully negative shadow behaviour state at `-3.68R`, rather than `B1`'s broad 51% filter).
  3. Recalibrate conviction score pillars so score rank aligns with realized expectancy (fixing the inverted `90–94` band).
  4. Validate any candidate strictly on **future, untouched forward paper-trading data** before promotion.

---

## 16. Gap Remaining Toward Final Long-Term Objectives

| Long-Term Objective | Current `B7` (`V5_MARKET_INTELLIGENCE`) | Gap Remaining |
| :--- | :---: | :--- |
| **Win Rate `>= 70%`** | `44.0%` combined (`39.3%`–`49.8%`) | **`-26.0 pp`** (structural breakout/reversion R:R payoff engine, not a 70% scalp WR engine) |
| **Profit Factor `>= 2.0`** | `1.01`–`1.30` (`2024: 0.89`) | **`-0.70` to `-1.11`** |
| **Signals / Eligible Day (`3–5`)** | `1.54`–`1.68` (`2024`–`2026`) | **`-1.3` to `-3.5` / day** (single XAUUSD scalp engine) |
| **Positive Net Expectancy (Cost-Stressed)** | `RAW +36.99R`, `MOD +8.07R`, **`FIN_STRESS -24.31R`** | Negative under `FINAGE_STRESS` and `2024` (`-24.85R` even at `RAW_ECN`) |
| **Max Equity Drawdown `<= 10%`** | `2.94%` (`2026`), `3.97%` (`2025 H1`), `7.20%` (`2024` `RAW_ECN`) | **Met on `RAW_ECN`**; exceeds `10%` in `2024` under `MOD` (`10.32%`) and `STR` (`13.26%`) |
| **Statistical Significance (`P(Exp<=0) < 5%`)** | `14.70%` (DSR `M=25`: `0.1701`) | Needs genuine cross-regime edge + untouched forward out-of-sample holdout |
| **Cross-Regime Consistency** | Strong `2026`, flat `2025 H1`, losing `2024` | Regime sensitivity & `2024` cost drag remain unresolved |
