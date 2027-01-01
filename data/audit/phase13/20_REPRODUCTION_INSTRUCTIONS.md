# Reproduction instructions

This package reproduces the blocked-data audit, not a validation replay.

1. Verify `18_RESEARCH_MANIFEST.json` hashes and the input fingerprints listed there.
2. Run `python3 scripts/build-phase13-blocked-package.py` from the repository root to regenerate the reports, manifest, and ZIP. The script does not load candle rows or execute strategies.
3. Baseline cache source files are included in the archive where present. The exact previously documented parity result is `05_BASELINE_PARITY.md`; `data/audit/phase12b/01_BASELINE_PARITY.md` and Phase Step 4 report are the provenance artifacts.
4. Do not run the eight-month replay as Phase 13 validation. Fresh data and independently certified month provenance are prerequisites. Existing network credentials are not part of this package.
5. To verify the archive: `unzip -t FINAGE_PHASE13_INDEPENDENT_VALIDATION.zip`, then compare `SHA256SUMS.txt` entries.
