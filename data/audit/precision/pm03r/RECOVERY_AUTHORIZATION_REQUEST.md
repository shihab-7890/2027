# Recovery authorization request — bounded development-only Finage M1 export

This request is for review after disposition of the PM-03R integrity incident. It does not authorize a request by itself.

## Requested source and purpose

- Provider: existing Finage integration only.
- Instrument/resolution: XAUUSD M1.
- Purpose: isolated development research under `DEVELOPMENT_ONLY_NOT_INDEPENDENTLY_VALIDATED`.
- Access method: separate provider-bounded UTC exports, one segment at a time, with explicit exclusive end boundaries and response timestamps validated before data is released to features.
- New provider: none.
- Reserved-period data: none requested.

## Exact requested intervals

All intervals are UTC, start inclusive and end exclusive, matching the currently verified PM-02A policy:

| Segment | Start inclusive | End exclusive |
|---|---|---|
| 2025-01/02 | 2025-01-01T00:00:00Z | 2025-03-01T00:00:00Z |
| 2026-01 through 04 | 2026-01-01T00:00:00Z | 2026-05-01T00:00:00Z |
| 2026-08 | 2026-08-01T00:00:00Z | 2026-09-01T00:00:00Z |
| 2026-12 development slice | 2026-12-01T00:00:00Z | 2026-12-30T00:00:00Z |

The existing exclusive cutoff remains `2026-12-30T00:00:00Z`. May, June, September and October 2026, July and November unless separately authorized, and all post-cutoff data remain excluded.

## Decisions needed

1. Confirm that the existing Finage account/plan permits historical XAUUSD M1 retrieval for only these exact ranges.
2. Confirm any API charge, rate limit, or plan impact; the amount is currently unknown. No paid call should occur until this is clear.
3. Explicitly authorize bounded external retrieval under the existing PM-02A policy or provide a reviewed replacement authorization manifest. Do not alter the cutoff or contaminated classifications.
4. Approve separate immutable segment files and a manifest containing provider, request boundaries, acquisition time, response validation, row/byte counts, schema, and hashes.
5. Approve a trusted reviewer for the new provenance and data-readiness gate before research outcomes are examined.

If these decisions are not approved, no data request is made and PM-03 remains blocked. Existing unverified audit copies are not proposed as a substitute.
