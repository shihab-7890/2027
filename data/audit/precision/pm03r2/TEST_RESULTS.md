# PM-03R2 test results

Final deterministic verification from the packaging run:

| Command | Result |
|---|---|
| node --import tsx --test tests/precision-pm03r2-acquisition.test.ts | 11 passed, 0 failed |
| node --import tsx --test tests/precision-pm03-loader.test.ts | 6 passed, 0 failed |
| node --import tsx --test tests/precision-pm02a-protection.test.ts | 17 passed, 0 failed |
| node --import tsx --test tests/precision-pm01.test.ts | 12 passed, 0 failed |
| npx tsc --noEmit --incremental false | PASS |
| npx tsx scripts/run-precision-research.ts | PASS; NO_TRADE, zero signals |
| npx tsx scripts/run-precision-pm03r2-preflight.ts | PASS; blocked before provider request, zero calls |

Focused regression suites total 46 passing tests. The PM-03R2 suite uses synthetic metadata and stub fetchers only. No Finage request was made.

The broader project suite was not run. PM-02A previously documented four SQLite native-load failures on the host GLIBC and four missing legacy baseline artifacts. Those historical blockers were not modified.

The full PM-01 test source and its historical cache inputs are not included in this archive because they embed prior outcome assertions. PM-01 was run in the repository and its passing result is recorded above. Other included tests are PM-03R2 acquisition-gate, PM-03 loader, and PM-02A protection tests.
