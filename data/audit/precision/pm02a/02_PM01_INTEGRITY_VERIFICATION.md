# PM-01 integrity verification

## Packaged hashes and working-tree comparison

- Archive: `FINAGE_PRECISION_PM01_COMPLETE.zip`
- Archive SHA-256: `77f7a64ccb8eac93e095f78b93ec8b138eac4f976a70bc3af621ba7ee59663f9`
- PM-01 manifest SHA-256: `4a5b51110924666d62a2d7e4c8f1149b909d0d1b1ec951f9f5e69506612fd418`
- PM-01-only patch SHA-256: `cbc74888cbfb24c3292ff6ab859d694b1592c99cddb3e89d687a075592e42daa`
- ZIP CRC: PASS. `SHA256SUMS.txt`: 40 entries, zero archive hash failures, zero corresponding working-tree mismatches.

Every packaged PM-01 implementation, test, report, baseline cache and dependency checked against its working-tree path had the same hash. The current tree additionally contains PM-02A authorization code, tests and audit files; these are later additions and are not PM-01 archive mismatches. No Classic production file was changed by PM-01 or PM-02A.

## Reproduced PM-01 verification

- `node --import tsx --test tests/precision-pm01.test.ts`: exit 0, 12 passed.
- `npx tsc --noEmit --incremental false`: exit 0.
- `npx tsx scripts/run-precision-research.ts`: exit 0; `NO_TRADE`, `PRECISION_STRATEGY_NOT_CONFIGURED`, zero signals.

## Eight historical full-suite failures

The reported failures were investigated and their failing cases rerun in isolation:

- Four SQLite-dependent tests fail loading `better-sqlite3`: the installed native binary requires `GLIBC_2.33`; this host has GLIBC 2.31. Reproduced in the streaming/heap test, two `ThinDeskStore` tests, and the Phase 4 reconciliation store test.
- Four Phase 02B baseline-guard tests fail with `ENOENT` for `PHASE_01_BASELINE.json` and `PHASE_02_BEFORE_AFTER.csv`; both files are absent from the checkout.

Focused reproductions (each exited 1, as expected for the blocker):

```sh
node --import tsx --test --test-name-pattern='Streaming vs array byte-for-byte parity' tests/phase1-accuracy-heap.test.ts
node --import tsx --test --test-name-pattern='stamps causal decidedAt|computes MTD summary' tests/phase2-engineering-repair.test.ts
node --import tsx --test --test-name-pattern='Pre-exit lock blocks post-exit hindsight edits' tests/phase4-reconciliation.test.ts
node --import tsx --test tests/phase2b-baseline-guard.test.ts
```

The errors are real full-suite blockers, not declared irrelevant. They occur in the native dependency and legacy baseline prerequisites. PM-01’s diff does not touch those tests, `src/db/store.ts`, those files, package dependencies or Classic runtime. PM-02A did not repair Classic production code. Current typecheck and both Precision test suites pass independently.
