# Leakage and protection risk register

| Risk | Evidence/status | Mitigation or remaining issue |
|---|---|---|
| Direct historical period reuse | Confirmed for all four candidates | Exclude all from future independent evaluation permanently. |
| Outcome distribution reuse / repeated holdout inspection | Phase 3 report preserves month-level and full-year outcome analysis | Do not re-open the candidate outcome artifacts; require prospective untouched data. |
| Classic P1/P3 and E02 dependence | Existing development and loss research is extensive; separate Precision namespace does not cure data reuse | PM-02B features/labels must not consume Classic signal/admission/outcome fields. |
| Future pivots/future bars | Known research risk, no PM-02 discovery run | Freeze completed-bar timestamps and prefix checks before future feature code. |
| Outcome-derived features | Protection helper removes caller-declared outcome keys | Caller-provided denylist can be incomplete; freeze schema and test every outcome field. |
| Full-dataset normalization | No PM-02 transforms executed | Require train/normalization fit only on allowed development data; no full-sample scaling. |
| Chronological split leakage | Candidate months previously served distinct development/holdout roles | No retrospective relabeling of these periods; use future data split prospectively. |
| Overlapping windows/double counting | PM-02 protocol has unresolved exact overlap/refractory definitions | Freeze one event ID and merge/drop rules before outcome labels. |
| Cross-segment warmup | Old data has 24-day monthly warmups; exact source lineage is missing | Authorization helper requires one segment and matching warmup segment ID; exact source-range continuity still needs preflight. |
| Duplicate candles/overlapping exports | Same eight-month fingerprint appears at multiple paths; candidate historical export absent | Hash and timestamp reconciliation required before any future data load. |
| Favorable month selection/survivorship | Many prior candidate variants and holdout reports exist | Include all eligible session denominators, ordinary and failed windows, and preregister fixed endpoint. |
| Audit incident: reserved outcome output | Broad `rg` search emitted reserved outcomes from a historical results JSON | PM-02A fails gate. Stop; do not repeat search or use these periods. No OHLC rows were loaded. |
| Authorization helper bypass | Helper is research-only and not wired into every repository loader | PM-02B cannot start until every data access path calls the verified gate before reading. |
| Manifest integrity trust root | Embedded SHA-256 detects accidental modification but is not a signature; a writer able to alter policy can recompute it | Future authorization requires externally anchored reviewed hash/commit and explicit approval. |
| Prefix test scope | Synthetic tests prove helper filters rows after decision; not a complete feature pipeline replay | A later full pipeline needs independent prefix replay and future-column mutation tests. |
