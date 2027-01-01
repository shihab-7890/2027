# PM-03R2 reproduction

From the repository root, run:

python3 scripts/package-precision-pm03r2.py

The command runs the scoped acquisition test, PM-03 loader tests, PM-02A protection tests, PM-01 isolation tests, TypeScript compilation, the no-candle Precision smoke, and the fail-closed PM-03R2 preflight. It then generates SHA256SUMS and builds/verifies the completion archive.

It does not inspect credential values, call Finage, read market data, or run strategy experiments. Its fetch callbacks are synthetic test fixtures. The real amendment remains inactive.
