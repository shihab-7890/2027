# PM-03 reproduction

From the repository root, run:

```sh
python3 scripts/package-precision-pm03.py
```

The command reruns the PM-03 loader, PM-02A protection, and PM-01 isolation suites; runs TypeScript compilation; runs the Precision no-candle smoke and PM-03 data-gate command; writes `PM03_CHANGES.patch` and `SHA256SUMS.txt`; then creates and verifies `FINAGE_PRECISION_PM03_COMPLETE.zip`.

It does not open the mixed M1 CSV, query the unavailable SQLite source, retrieve external data, or run strategy experiments. Its market-data reader remains unreachable because the configured source has no trusted partition-index fingerprint. The test-only range path uses synthetic metadata and returns a sentinel string.

The package command expects the repository's existing dependencies and the two PM-01 B0 cache files used by the already-existing PM-01 regression test. It does not include `node_modules`.
