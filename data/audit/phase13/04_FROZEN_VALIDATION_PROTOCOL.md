# Frozen validation protocol — blocked before execution

Protocol creation timestamp: 2027-01-01T10:00:14Z (UTC). Status: FROZEN / VALIDATION NOT STARTED.

## Frozen scope
- Strategies: B0 (`V4_5_COMPOUNDER`), E02 (existing selective P3 LONG admission), E02_NO_LMP1 (existing research candidate). No variants.
- Candidate months: 2026-05, 2026-06, 2026-09, 2026-10. None eligible unseen; see `02_DATA_INDEPENDENCE_AUDIT.md`.
- Segment A: May–June; Segment B: September–October. No bridge across segments.
- Warmup: canonical replay's established 24-day warmup where source exists; no partial warmup accepted.
- Costs: ZERO_COST and existing STRESS_COST ($0.57/oz round trip); no empirical broker scenario without recorded fills/quotes.
- Execution: canonical sequential M1 replay, next eligible M1 open, original stop/target, guards, constraints and four-fill cap. No production changes.
- Risk: frozen 0.25% per trade as recorded by the canonical replay. No proposed three-trade cap.
- Statistics: Wilson 95% WR intervals; paired-day returns; time-aware block bootstrap for expectancy; month omission and concentration checks. Minimum 100 trades overall, 20 per month; smaller samples insufficient.
- Acceptance: as supplied by the user; both economic viability and original 60% objective reported separately. No threshold changes.
- Stop conditions: data independence failure, source integrity failure, fingerprint mismatch, configuration drift, or causal replay defect. Stop now because independence and data availability fail.

## State and fingerprints
- Git commit: `cd9041cf3e0402b1622c708939b69d6994151ab4`
- Working tree at protocol freeze: dirty; porcelain status SHA-256 `ce2a74b952d55ca286fb028137ea9441f95bc559e4a83a408bfaf6bbb0a57dc6`; full status captured in the package manifest.
- Frozen strategy source hashes are recorded in `18_RESEARCH_MANIFEST.json`; prior freeze manifest SHA-256 `a911e6404e755a65da596f449427ce8020deb3289b8a0a8052b7afd2f8d615b2`.
- Canonical source fingerprint: `321c6cf67f9069d617472ff498224846a827031f6925f0b706a3d4f8676ffe80` (prior archive fingerprint `321c6cf67f9069d617472ff498224846a827031f6925f0b706a3d4f8676ffe80`).
- Validation data fingerprint: unavailable.

Protocol frozen before any Phase 13 validation replay. No validation replay was started.
