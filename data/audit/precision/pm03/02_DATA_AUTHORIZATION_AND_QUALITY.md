# Data authorization and quality

## Authorization

- Policy: `data/audit/precision/pm02a/09_DATA_AUTHORIZATION_POLICY.json`.
- Policy integrity fingerprint: `afcf7afff4ce415e322fd2a9bd93099c5f7ef141103afa956e73a9a5f0d511b7` (verified by the PM-02A protection suite and exercised by the PM-03 loader tests).
- Exclusive cutoff: `2026-12-30T00:00:00Z`; unchanged.
- Policy-listed development periods: 2025-01, 2025-02, 2026-01 through 2026-04, 2026-08, and 2026-12-01 through 2026-12-29. These were authorized by policy but **none were loaded**.
- 2026-05, 2026-06, 2026-09, and 2026-10 remain contaminated. July, November, post-cutoff periods, and external replacement retrieval remain unauthorized.
- PM-03 purpose: development research only. No independent validation was authorized.

## Source inventory and access

| Item | Existing metadata | PM-03 handling |
|---|---|---|
| XAUUSD M1 export | `data/audit/phase10c-11/source-data/02_RAW_1M_CANDLES.csv`; manifest fingerprint `321c6cf67f9069d617472ff498224846a827031f6925f0b706a3d4f8676ffe80`; manifest reports 33,017,885 bytes and 332,703 rows | Identified from existing manifest only; file was not opened or parsed |
| Partition index | No verified byte-range index or allowlisted index fingerprint in PM-02A | Missing; current loader rejects before invoking a reader |
| Historical SQLite source | `data/v42-2026-cache.sqlite` reported unavailable in PM-02A | Not queried |
| Tick/quote | Not established in the PM-02A source inventory | Availability and historical bid/ask behavior unverified |
| M3, M5, M15, H1, H4, daily | No independently authorized, safely partitioned input established for PM-03 | Not derived or analyzed |

The export is described by prior manifests as a flat file with selected periods and warmup slices. Reading the file and filtering by timestamp afterward is prohibited by the PM-03 protocol. A source fingerprint alone does not identify safe byte ranges, prove that a range contains only an authorized segment, or protect against an untrusted index. The configured PM-03 source therefore has `trustedPartitionIndexSha256: null` and fails closed.

## Loader boundary and evidence

`src/core/precision/pm03-loader.ts` is the PM-03 read boundary. It calls `authorizeBeforeLoad` before checking the trusted partition index and before calling `readByteRange`. `scripts/run-precision-pm03.ts` uses that boundary with the actual configured source; absent index results in `PRECISION_PARTITION_INDEX_UNAVAILABLE`, with zero reader invocations. A supplied index for the current source also fails because no trusted index fingerprint exists. Contaminated requests fail authorization before the reader callback.

Tests of a synthetic source and synthetic index exercise the bounded-range path and reject changed hashes and cross-segment warmup. These tests use metadata and a sentinel callback result, never candle values. The boundary is application-level loader enforcement, not a filesystem sandbox and not a control over arbitrary external processes.

## Quality checks

No timestamps or OHLC values were inspected. Ordering, duplicate rows, gaps, OHLC validity, precision, session coverage, news windows, volume semantics, and source consistency therefore remain unmeasured. Bid/ask observations, spread distributions, commissions, latency, slippage, partial-fill behavior, and stop-gap execution costs are unavailable. Credible scalping simulation is unsupported until safely partitioned data and defensible execution-cost evidence are supplied.
