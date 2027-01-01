# Baseline parity

Independent Phase 13 baseline rerun: NOT RUN because validation data eligibility failed and the user directs against unnecessary repeated historical replay. Existing canonical Phase 12B/Step 4 parity artifact is included and references the current frozen baselines.

| Strategy | STRESS_COST fills | Accuracy | PF | Net R | Max DD | Evidence status |
|---|---:|---:|---:|---:|---:|---|
| B0 | 318 | 46.23% | 1.06 | +10.57R | 5.26% | Existing canonical eight-month reference |
| E02 | 342 | 47.08% | 1.10 | +17.67R | 5.08% | Existing canonical eight-month reference |
| E02_NO_LMP1 | 315 | 48.89% | 1.18 | +29.23R | 5.45% | Existing canonical eight-month reference; previously failed Jan–Feb 2025 gate |

Existing report says B0 fill identity/time/R parity passed at ZERO_COST and STRESS_COST and E02 matched its 342-fill canonical cache. It also reports exact 267/267 pairing with the original 2026 journal. These are development-period references, not Phase 13 results. `suppressOverlappingSignals` parity is documented as exact in Phase Step 4 (342 fills before/after); no new replay was run. The checkout has B0 and E02 canonical caches, but no standalone E02_NO_LMP1 trade cache for either cost; this is an unresolved packaging limitation and no repeat historical replay was run after the independent-data stop. See included report and scripts for reproduction provenance.
