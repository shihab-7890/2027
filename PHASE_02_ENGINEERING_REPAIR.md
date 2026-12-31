# PHASE 02 — ENGINEERING CORRECTION, EXECUTION INTEGRITY & BASELINE RECONSTRUCTION

**Generated:** 2026-12-30T14:54:48.586Z  
**Final Acceptance Classification:** **`B. ENGINEERING_COMPLETE_DATA_BLOCKED`**

## 1. Executive Summary
Every confirmed Phase 01 engineering defect has been repaired cleanly in place, verified with 98/98 unit/integration/heap tests, 19/19 system verification checks, zero TypeScript errors, and a clean production Next.js build. **Zero strategy entry rules, indicator formulas, ATR thresholds, SL/TP formulas, session clocks, or production strategy defaults were modified.** All 52 original `data/audit/*` files remain SHA-256 verified unchanged.

Raw historical multi-year baseline reconstruction (`XAUUSD` 2024/2025/2026 and `BTCUSD`) is truthfully classified as **`BLOCKED`** because `data/finage-desk.sqlite` contains 0 cached 1m bars, the `BTCUSD` Finage 1m endpoint probe returned HTTP 502, and bulk paid/holdout pulls are excluded by scope.

## 2. Defects Fixed & Verified
| Defect | Root Cause Fixed | Key Files | Status |
| :--- | :--- | :--- | :---: |
| Pending trade state contamination | `range-analyzer.ts`, `backtest-runner.ts`, and `ablate-phase3.ts` now gate `pendingOrder` causally using `isDossierAdmittedByPolicy()` at signal close; unapproved `PENDING` / `AUTO_VETO` signals run only in isolated `standaloneOutcome` counterfactuals | `src/core/range-analyzer.ts`, `src/core/backtest-runner.ts`, `src/cli/ablate-phase3.ts`, `src/server/runtime.ts` | **PASS** |
| Delayed manual approval causality | Added causal `manualApprovals` queue so approved `PENDING` signals never retroactively enter before `approvalTimeMs` and expire cleanly if past window | `src/core/range-analyzer.ts` | **PASS** |
| Configuration parity across entry points | Added pure `src/core/config-resolver.ts` with strict validation, BTCUSD/XAUUSD macro news separation, and canonical FNV-1a fingerprint; wired through `analyze`, `desk-scan`, `backtest`, CLI, UI, and reports | `src/core/config-resolver.ts`, `src/server/runtime.ts`, `src/app/api/desk-scan/route.ts`, `src/app/api/backtest/route.ts`, `src/cli/backtest.ts`, `src/components/DeskDashboard.tsx`, `src/components/BacktestPanel.tsx` | **PASS** |
| `wideStopLimitRecovery` cost-decoupling leak | `recMinStop` now uses `gateCostModel` instead of active execution cost preset | `src/core/v4-playbook-engine.ts` | **PASS** |
| Half-spread overlap in live fill reconciliation | Preserved legacy fields and exposed `estimatedSpreadOverlapUsd` + `adjustedAllInCostUsdPerOz` | `src/core/phase4-reconciliation.ts` | **PASS** |
| Wall-clock `decidedAt` on auto-triage | `applyAutoTriage` now stamps causal `triggerCandleTime + TF_MS[triggerTimeframe]` | `src/db/store.ts` | **PASS** |
| MTD summary UTC/hysteresis/weighting/isolation | `getMtdPnlSummary` now buckets by UTC exit month, replays `MtdDrawdownLadder` chronologically with hysteresis, applies High-ATR `0.75x` weighting, and exposes `liveOnly` replay isolation | `src/db/store.ts` | **PASS** |
| Hardcoded report cost basis label | `buildDeepReportMarkdown` now emits actual `costPreset`, `effectiveConfigFingerprint`, and explicit `pipelineCounts` denominators | `src/core/report-builder.ts` | **PASS** |
| Test runner heap GC reliability | Added `test`, `test:unit`, `test:heap` scripts using `node --expose-gc --import tsx --test` with untouched `< 15 MB` threshold | `package.json` | **PASS** |

## 3. Documented Inherited Behaviors (Not Altered by Scope Rules)
- **Overnight `useEntryDayKeyRisk: true` (`src/core/psychology-guard.ts:118–142`):** Preserved as designed; attributes PnL/streak to entry day key and intentionally skips charging prior day's counter if closed after rollover.
- **Frozen Production Profile:** `PRODUCTION_PROFILES["XAUUSD:SCALP"]` stays on `V4_MULTI_PLAYBOOK_5M`. `V4_5_COMPOUNDER` remains preserved as reference.
- **Live Spread vs Raw ECN:** Live Finage `/last/forex/XAUUSD` returned `$1.3948/oz` indicative spread (see `PHASE_02_COST_DIVERGENCE.md`).

## 4. Acceptance Checklist
- [x] **PASS** — Pending/vetoed trade state contamination eliminated & unit-tested
- [x] **PASS** — Shared config resolver + parity across API, CLI, Desk-Scan, BacktestPanel, and Reports
- [x] **PASS** — `wideStopLimitRecovery` cost-decoupling leak fixed
- [x] **PASS** — UTC exit-month MTD hysteresis + High-ATR weighting + replay isolation implemented
- [x] **PASS** — `tsc --noEmit` (0 errors), `npm test` (98/98), `npm run verify` (19/19), `next build` (PASS)
- [x] **PASS** — All 52 `data/audit/*` SHA-256 hashes unchanged; rollback snapshot intact in `.phase02-snapshot/`
- [ ] **BLOCKED** — Raw historical 2024/2025/2026 XAUUSD & BTCUSD 1m replay reconstruction (see `PHASE_02_DATA_QUALITY.md`)

## 5. Companion Deliverables
1. `PHASE_02_ENGINEERING_REPAIR.md`
2. `PHASE_02_CORRECTED_BASELINE.json`
3. `PHASE_02_BEFORE_AFTER.csv`
4. `PHASE_02_SIGNAL_DIFF.csv`
5. `PHASE_02_CONFIGURATION_PARITY.md`
6. `PHASE_02_COST_DIVERGENCE.md`
7. `PHASE_02_DATA_QUALITY.md`
8. `PHASE_02_TEST_RESULTS.md`
9. `PHASE_02_CHANGED_FILES.md`
