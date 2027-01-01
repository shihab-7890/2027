# Classic baseline verification

No Classic production code was changed. `PRODUCTION_PROFILES["XAUUSD:SCALP"]` continues to resolve to `V4_MULTI_PLAYBOOK_5M`, and explicit `V4_5_COMPOUNDER` resolution remains available. The PM-01 test reads the existing canonical B0 caches and verifies the requested eight-month references:

| Cache | Fills | Wins | Losses | Breakevens | Net R |
|---|---:|---:|---:|---:|---:|
| B0 ZERO_COST | 336 | 166 | 169 | 1 | +36.84R |
| B0 STRESS_COST | 318 | not asserted in this cache check | not asserted in this cache check | not asserted in this cache check | +10.57R |

Source-reported maximum drawdown for B0 STRESS_COST remains 5.26%. Cache identities are from the same sealed development source fingerprint `321c6cf67f9069d617472ff498224846a827031f6925f0b706a3d4f8676ffe80`. Phase Step 4 previously reported fresh B0 fill ID/time/net-R parity against canonical caches under both costs. PM-01 did not rerun the candle replay or alter the stored results.

Current root `npx tsc --noEmit` passed. The project’s existing uncommitted Classic research changes remain present and were not modified by PM-01.
