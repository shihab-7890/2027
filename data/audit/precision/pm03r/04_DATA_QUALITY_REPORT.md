# Data quality report

**Status: NOT MEASURED — no market-value source passed authorization and partition verification.** No source CSV, SQLite store, or provider response was opened during PM-03R.

| Check | Result |
|---|---|
| Genuine M1 rows and usable research days | Not established for a safely authorized segment |
| Tick or historical bid/ask quotes | Not established |
| UTC timestamps, order, duplicates, missing bars, closures | Not inspected |
| OHLC validity, price precision, abnormal records | Not inspected |
| M3, M5, M15, H1, H4, daily support | Not established; no aggregation run |
| Missing/rejected record counts | Not measured |

The prior manifest fingerprint for the mixed M1 CSV does not prove safe partitions. Audit copies and snapshots found by filename were not treated as authorized data. No quality or performance conclusion can be drawn from their names.
