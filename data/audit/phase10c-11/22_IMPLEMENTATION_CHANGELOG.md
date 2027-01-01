# Implementation changelog

- Copied `src/core` into isolated `research-core`; production code, frontend, API, configuration and database were untouched.
- Added one research-only `researchAdmission` callback in the copied `range-analyzer` to vary policy at decision close while preserving chronology, risk guards, fill physics and position mutex.
- Added `research-runner.ts` for 12 fixed arms with raw-input checksum, four original continuous replay segments, checkpoints, progress and memory reporting.
- Added `p4-standalone.ts`, causal context classifier, unfitted shadow score script, replay validator and prefix/future-mutation test.
- Corrected the Phase 10B isolated timing inconsistency in new research by relying on the canonical replay fill logic. Phase 10B files were not modified.
- Reproduction: `npx tsx data/audit/phase10c-11/p4-standalone.ts`; `npx tsx data/audit/phase10c-11/research-runner.ts`; `npx tsx data/audit/phase10c-11/context-analysis.ts`; `npx tsx data/audit/phase10c-11/no-lookahead.test.ts`; `python3 data/audit/phase10c-11/score-shadow.py`; `python3 data/audit/phase10c-11/validate.py`; `python3 data/audit/phase10c-11/finalize.py`.
