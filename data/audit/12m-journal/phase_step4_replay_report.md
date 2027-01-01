# Phase Step 4 — sealed chronological replay

**Verdict: PART1_ONLY_STRATEGY_UNCHANGED.** The profile registry was left unchanged. This is research evidence from the eight available months, with the missing 2026 months still unseen.

## Reproducibility and controls

- Input: sealed 1m CSV SHA256 `321c6cf67f9069d617472ff498224846a827031f6925f0b706a3d4f8676ffe80`; 170 eligible days across 2025-01, 2025-02, 2026-01, 2026-02, 2026-03, 2026-04, 2026-08, 2026-12. The loader rejects any candle at or after `2026-12-30T00:00:00Z`.
- Fresh `src/core/range-analyzer.ts` chronological 1m replay for each profile and cost. Existing strategy physics include cooldown, one position/pending order at a time, daily psychology breaker and four fills/day cap. No static trade deletion or threshold search was used.
- Flag-off B0 fill ID, fill time and net R parity against the saved canonical B0 cache: **PASS** under both cost modes. Root TypeScript `npm run typecheck`: **PASS**. The incomplete archived `phase12_5/frozen-snapshot` is excluded from the root typecheck; its files were untouched.
- Candidate zero-lookahead prefix replay: `E02_NO_LMP1` **PASS** (10/10); `E02_NO_LMP1_NO_LOWVOL` **PASS** (10/10). 

## Part 1 — signal feed suppression

E02 emitted-feed maximum in a rolling two hours: **5 before → 2 after** across all eight months. Pending/overlap records in the emitted feed: **165 → 0**. The new separate audit list records 111 open-position/pending-order suppressions, 0 risk-lock suppressions and 54 pending-review suppressions. Filled E02 trades remain 342 before and after, confirming later eligible signals still execute. The approved-only rolling maximum was 2 before and 2 after; the five-signal bursts were contaminated by pending/overlap records.

Suppression is off by default for frozen B0. The analyzer now routes suppressed dossiers to `suppressedSignals`, and runtime/report JSON preserve that audit separately from the actionable signal list and SQLite signal history. Code files modified for Part 1: `src/core/types.ts`, `src/core/range-analyzer.ts`, `src/server/runtime.ts`, `src/core/report-builder.ts`.

## Eight-month replay

Stress cost is $0.57/oz round trip. R and PF use the full chronological fill stream. Drawdown compounds each fill at 0.25% risk.

| Profile | Fills | Fills/day | WR% | Stress PF | ZERO_COST R | STRESS_COST R | 7M Ex-Dec Stress R | 2025 Jan–Feb Stress R | 2026 5M Ex-Dec Stress R | Max DD% |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| B0 | 318 | 1.87 | 46.23 | 1.06 | +36.84 | +10.57 | -9.79 | -20.03 | +10.24 | 5.26 |
| E02 | 342 | 2.01 | 47.08 | 1.10 | +48.88 | +17.67 | -5.24 | -19.22 | +13.98 | 5.08 |
| E02_SUPPRESS | 342 | 2.01 | 47.08 | 1.10 | +48.88 | +17.67 | -5.24 | -19.22 | +13.98 | 5.08 |
| E02_NO_LMP1 | 315 | 1.85 | 48.89 | 1.18 | +56.94 | +29.23 | +8.22 | -21.04 | +29.26 | 5.45 |
| E02_NO_LMP1_NO_LOWVOL | 271 | 1.59 | 47.97 | 1.14 | +42.03 | +19.42 | +3.69 | -19.36 | +23.05 | 5.55 |

`E02_SUPPRESS` is the Part 1 parity check. `E02_NO_LMP1` blocks journal-bucket 09:30–12:00 UTC P1 only; London Mid P3 remains eligible. `E02_NO_LMP1_NO_LOWVOL` adds the journal's causal rank rule: current completed M5 ATR below the 33rd percentile of the prior 100 completed M5 ATRs. It uses no later bar. The optional single-slot E02 plus OM portfolio was not run because the base `E02_NO_LMP1` failed the keep gate.

## Month-by-month STRESS_COST: E02 versus best total-R ablation

Best total-R ablation: `E02_NO_LMP1` (still fails the keep gate).

| Month | E02 fills | E02 Stress R | E02_NO_LMP1 fills | E02_NO_LMP1 Stress R |
|---|---:|---:|---:|---:|
| 2025-01 | 38 | -4.62 | 32 | -7.45 |
| 2025-02 | 37 | -14.60 | 36 | -13.59 |
| 2026-01 | 42 | +9.42 | 39 | +12.42 |
| 2026-02 | 49 | +4.85 | 48 | +5.75 |
| 2026-03 | 39 | +1.07 | 37 | +1.10 |
| 2026-04 | 38 | -9.00 | 35 | -3.89 |
| 2026-08 | 53 | +7.64 | 49 | +13.88 |
| 2026-12 | 46 | +22.91 | 39 | +21.01 |

## Keep gate

The Ex-Dec improvement check below treats a gain above 2R as material; both ablations exceed it. The 2025 and drawdown limits are exact stated gates.

| Candidate | Causality | 8M R > E02 | Stress PF > E02 | 7M material gain | 2025 Jan–Feb no degradation | DD ≤ 5.5% |
|---|---|---|---|---|---|---|
| E02_NO_LMP1 | PASS | PASS | PASS | PASS | FAIL | PASS |
| E02_NO_LMP1_NO_LOWVOL | PASS | PASS | PASS | PASS | FAIL | FAIL |

`E02_NO_LMP1` improves full-sample Stress R by +11.56R and Ex-Dec by +13.46R, but its 2025 Jan–Feb result falls by 1.82R. The combined ablation also degrades 2025 Jan–Feb by 0.14R and breaches the drawdown cap by 0.05 percentage points. No strategy candidate qualifies, so `src/core/production-profiles.ts` remains unchanged.

Artifacts: `phase_step4_replay_results.json` and this report. Replay implementation: `scripts/phase-step4-replay.ts`. The journal script type annotation and root `tsconfig.json` exclusion were also adjusted to make the project typecheck pass.
