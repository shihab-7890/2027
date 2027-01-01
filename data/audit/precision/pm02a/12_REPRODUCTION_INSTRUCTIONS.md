# PM-02A reproduction instructions

From repository root, run:

```sh
node --import tsx --test tests/precision-pm02a-protection.test.ts
node --import tsx --test tests/precision-pm01.test.ts
npx tsc --noEmit --incremental false
npx tsx scripts/run-precision-research.ts
python3 scripts/package-precision-pm02a.py
```

The first four commands use synthetic fixtures or the B0 canonical caches and the no-candle Precision smoke. The package command verifies PM-01 ZIP hashes, recomputes the authorization policy fingerprint, rebuilds PM-02A SHA256SUMS, packages the evidence and checks the resulting ZIP. It does not load OHLC files, request data or run strategy research.

To reproduce the previously reported environment blockers only, the manifest lists focused `node --test --test-name-pattern` commands for the SQLite tests and the Phase 02B guard file. They fail for GLIBC 2.31 vs the binary’s 2.33 requirement and absent baseline files as documented. Do not rerun or search candidate outcome artifacts.
