# PM-03 test results

Commands and actual results from the packaging run:

| Command | Result |
|---|---|
| `node --import tsx --test tests/precision-pm03-loader.test.ts` | 6 passed, 0 failed |
| `node --import tsx --test tests/precision-pm02a-protection.test.ts` | 17 passed, 0 failed |
| `node --import tsx --test tests/precision-pm01.test.ts` | 12 passed, 0 failed |
| `npx tsc --noEmit --incremental false` | PASS |
| `npx tsx scripts/run-precision-research.ts` | PASS; `NO_TRADE`, `PRECISION_STRATEGY_NOT_CONFIGURED`, zero signals |
| `npx tsx scripts/run-precision-pm03.ts` | PASS; `BLOCKED_BEFORE_MARKET_DATA_READ`, zero reader invocations |

Combined focused suites: 35 passed, 0 failed. The PM-03 loader tests cover the configured mixed-source gate, contaminated-request denial, missing trusted index, a synthetic allowlisted byte-range path, index tampering, and cross-segment warmup. The synthetic reader returns a sentinel and receives no market values.

Not run: Stage A behavior analysis; P01/P02/P03 strategy implementations; E01/E02/E03 simulator; primary/sensitivity matrix; full project suite. PM-03 stopped before market-value access. PM-02A documents eight prior broader-suite blockers: four SQLite native-load failures on GLIBC 2.31 versus required 2.33 and four missing legacy baseline artifacts. PM-03 did not modify Classic to address them.
