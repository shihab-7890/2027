# Phase 13 data inventory

Audit timestamp: 2027-01-01T10:00:14Z. Scope is XAUUSD SCALP. No market candle values were read by this package builder.

| Store | Finding | Evidence / fingerprint |
|---|---|---|
| SQLite | No SQLite database in the checkout | Prior 12-month inventory explicitly says `data/finage-desk.sqlite` does not exist |
| Canonical Finage M1 archive | Present, but only the eight documented evaluation months plus partial warmups | `data/audit/phase10c-11/source-data/02_RAW_1M_CANDLES.csv` SHA-256 `321c6cf67f9069d617472ff498224846a827031f6925f0b706a3d4f8676ffe80`; expected prior fingerprint `321c6cf67f9069d617472ff498224846a827031f6925f0b706a3d4f8676ffe80` |
| Historical exports | Existing M1 exports are copies of the same sealed source; not candidate-month coverage | Phase 10C/11 and Phase 12 source-data paths share the source fingerprint |
| Candidate month M1 coverage | No canonical complete M1 data established for May, June, September, or October 2026 | Phase 12-month inventory lists all four as missing |
| Research archives | Extensive prior phases and experiment registry exist | `phase12_6/02_COMPLETE_EXPERIMENT_REGISTRY.csv` SHA-256 `a571b32d1a9c8f84109d41471a312477eea596d77f8257a429b8a2d3364bda65` |
| Downloaded datasets | No separate candidate-month download proven in this checkout | No provenance manifest or data file found for these month segments |

The sealed cutoff remains exclusive: `2026-12-30T00:00:00Z`. No retrieval was attempted: eligibility failed before data recovery, and the existing inventory states the four months are missing. Credentials and API access were not inspected or used.
