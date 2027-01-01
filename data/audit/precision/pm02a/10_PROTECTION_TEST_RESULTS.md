# PM-02A protection tests

Command: `node --import tsx --test tests/precision-pm02a-protection.test.ts`

Result: **17 passed, 0 failed**. Fixtures are synthetic timestamped scalar rows and policy objects; no XAU candle values or reserved market data were used.

| # | Check | Result |
|---:|---|---|
| 1 | Reserved data rejected before loader callback | PASS |
| 2 | Unknown provenance rejected | PASS |
| 3 | Contaminated period rejected | PASS |
| 4 | Unavailable period rejected | PASS |
| 5 | Unauthorized period rejected | PASS |
| 6 | Exclusive cutoff enforced | PASS |
| 7 | Mixed authorization inputs rejected | PASS |
| 8 | Cross-boundary warmup rejected | PASS |
| 9 | Segment bridging rejected | PASS |
| 10 | Future feature timestamp rejected | PASS |
| 11 | Outcome columns removed before feature callback | PASS |
| 12 | Prefix-invariance helper check | PASS |
| 13 | Future-row mutation does not affect a prefix feature | PASS |
| 14 | Missing provenance fails closed | PASS |
| 15 | Modified authorization manifest hash rejected | PASS |
| 16 | Precision state remains separate from Classic-like fixture | PASS |
| 17 | Precision emits zero signals and no execution request | PASS |

Also reproduced:

- PM-01 Precision suite: `node --import tsx --test tests/precision-pm01.test.ts` — 12 passed.
- TypeScript: `npx tsc --noEmit --incremental false` — PASS.
- No-candle smoke: `npx tsx scripts/run-precision-research.ts` — PASS, `NO_TRADE`, zero signals.
- The four prior SQLite/GLIBC-dependent failures and four missing-baseline-artifact failures were isolated and reproduced; details are in `02_PM01_INTEGRITY_VERIFICATION.md`.

Limit: authorization is enforced only when a research loader calls `authorizeBeforeLoad`. It is not a filesystem sandbox or signature service. The PM-02B data pipeline must be fully wired to the verified policy before any data read.
