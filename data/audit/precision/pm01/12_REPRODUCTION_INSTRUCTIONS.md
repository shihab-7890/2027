# PM-01 reproduction instructions

Run these commands from the repository root with project dependencies installed:

```sh
node --import tsx --test tests/precision-pm01.test.ts
npx tsx scripts/run-precision-research.ts
npx tsc --noEmit --incremental false
```

Expected PM-01 results: 12 tests pass; the smoke runner prints `NO_TRADE`, `PRECISION_STRATEGY_NOT_CONFIGURED`, and `signals: 0`; TypeScript exits successfully. `npm test` runs the full existing suite; current environment has eight pre-existing failures documented in `04_MODE_ISOLATION_TESTS.md` and the manifest.

Regenerate the research manifest and `FINAGE_PRECISION_PM01_COMPLETE.zip` with:

```sh
python3 scripts/package-precision-pm01.py
```

The package builder reruns the PM-01 checks, full suite, and ZIP/hash validation. It reads the B0/E02 canonical caches for packaging and does not load any reserved candles. No API credentials are needed.
