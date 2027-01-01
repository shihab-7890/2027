# Mode isolation and verification results

Command: `node --import tsx --test tests/precision-pm01.test.ts`

Result: 12 tests passed, 0 failed.

| Requested property | Verification |
|---|---|
| Classic remains default / existing behavior preserved | Asserts exact current default profile and explicit compounder resolution. |
| Precision initializes independently | Creates its own engine and immutable state. |
| Unconfigured Precision emits zero signals | Asserts `NO_TRADE`, explicit reason, null signal ID, null setup/request and zero signal/trade metrics. |
| Classic state cannot alter Precision state | Precision accepts no Classic state type; test keeps a Classic-like state independent while Precision reducers create new state values. |
| Precision state cannot alter Classic state | No shared reference or Classic importer exists; reducers are immutable. |
| Daily counters independent | Precision trade updates only its own daily trade/loss fields. |
| Cooldowns independent | Precision cooldown update leaves prior and Classic-like states unchanged. |
| Positions independent | Precision trade creates namespaced Precision position/history records only. |
| Historical ID collision prevention | New IDs use distinct `PRECISION:` namespace; historic IDs are `DOS_...`. |
| Execution order invariant | Two separate Precision instances produce identical per-instance output when evaluated in either interleaving. |
| Classic baseline parity | Canonical B0 cache fills/outcomes/R are asserted against supplied references. |

Typecheck command: `npx tsc --noEmit` — PASS. Full existing suite command `npm test`: the earlier run before expanding PM-01 coverage had 162 tests, 154 passed, 8 failed. Four failures cannot load installed `better-sqlite3` because the environment lacks required `GLIBC_2.33`; four legacy baseline-guard assertions require `PHASE_01_BASELINE.json` and `PHASE_02_BEFORE_AFTER.csv`, absent from this checkout. A final full-suite count is recorded in `10_RESEARCH_MANIFEST.json`. No production backtest replay or strategy experiment was run. These tests establish namespace isolation at the PM-01 API boundary; they do not claim account-level live portfolio isolation, which does not yet exist.
