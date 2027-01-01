# PM-03R recovery summary

## Primary verdict: R-F — RESEARCH_INTEGRITY_FAILURE

PM-03R did not recover or load market data and did not resume PM-03 experiments. The original PM-03 archive was independently checked at the reported SHA-256 and its ZIP CRC passed.

### Recovery paths

- **Path A — existing development-only data:** metadata identifies the original mixed M1 export and audit copies/snapshots. No separate segment was established as explicitly authorized with sufficient source lineage. Filenames alone do not establish authorization. No candle values were opened.
- **Path B — existing trusted index:** no trusted byte-range or file-partition index was found in the reviewed inventory. PM-03 records no trusted index fingerprint for the mixed export.
- **Path C — bounded provider export:** the repository contains Finage historical range-fetch code, but PM-02A policy sets `externalRetrievalAuthorized` to `false`. No request was made; API cost and current plan permissions were not established.
- **Path D — explicit authorization:** a precise request is recorded in `RECOVERY_AUTHORIZATION_REQUEST.md` for only the existing policy-listed development ranges.

### Integrity stop

During metadata/source discovery, a broad source-code search printed historical performance lines; some referenced periods PM-02A classifies as reserved. Those values were not copied into research outputs, used for tuning, or reproduced here. The search output itself breached PM-03R's instruction not to print reserved outcome artifacts. The affected research stopped immediately. No raw market-data file was opened, no provider was contacted, and no PM-03R strategy experiment ran.

This incident supersedes a simple data-readiness failure for the primary verdict. It does not reverse contamination classifications and does not make any period independently validated.
