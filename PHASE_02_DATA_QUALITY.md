# PHASE 02 — HISTORICAL DATA AVAILABILITY & QUALITY REPORT

**Generated:** 2026-12-30T14:54:48.586Z

## Local Dataset Inventory
| Asset / Path | Present | Details | Status |
| :--- | :---: | :--- | :--- |
| `data/finage-desk.sqlite` | YES | `candles_cache: 0`, `dossiers: 0`, `mt5_shadow_fills: 0`, `live_fills: 0` | EMPTY |
| `data/audit/*` (52 Phase 01 files) | YES | SHA-256 verified: **52/52 unchanged**, `0` diffs | INTACT |
| `data/news-blackouts.json` | YES | Macro blackout calendar file (3.5 KB) | INTACT |
| `data/xauusd_1m.jsonl.gz` | NO | Missing locally | BLOCKED |
| `data/btcusd_1m.jsonl.gz` | NO | Missing locally | BLOCKED |

## Minimal Read-Only Finage API Probes (1-day / last-quote only; key redacted)
| Probe | HTTP Status | Observed Response | Implication |
| :--- | :---: | :--- | :--- |
| `/agg/forex/XAUUSD/1/minute/2026-01-05/2026-01-05?limit=5` | **200** | `results=1369`, `firstTs=1767571200000`, `totalResults=1369` | XAUUSD 1m endpoint is reachable (full multi-year download NOT performed to avoid paid quota/holdout exposure) |
| `/agg/crypto/BTCUSD/1/minute/2026-01-05/2026-01-05?limit=5` | **502** | non-JSON error body (122 bytes) | BTCUSD historical 1m endpoint unavailable from current API probe |
| `/last/forex/XAUUSD` | **200** | `bid=3548.6742`, `ask=3550.069`, `spread=1.3948` | Indicative Finage feed spread is `$1.3948/oz` (not Raw ECN) |

## Blocker Summary (Why Raw Replays Are Explicitly Marked `BLOCKED`)
- Zero local raw `1m` candle histories exist in `data/finage-desk.sqlite` or `data/*.jsonl.gz`.
- `BTCUSD` historical 1m endpoint returned **HTTP 502**.
- Phase 02 strictly prohibits fabricating/interpolating candles, incurring paid charges, opening untouched holdout datasets, or copying Phase 01 summary metrics as corrected results.
- Therefore, all raw historical corrected baseline metrics in `PHASE_02_CORRECTED_BASELINE.json` and `PHASE_02_BEFORE_AFTER.csv` are truthfully recorded as `null` / `BLOCKED`, and the overall acceptance classification is **`B. ENGINEERING_COMPLETE_DATA_BLOCKED`**.
