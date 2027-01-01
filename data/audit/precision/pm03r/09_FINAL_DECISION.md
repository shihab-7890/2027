# Final decision

## R-F — RESEARCH_INTEGRITY_FAILURE

A broad source-code search during PM-03R printed historical performance lines, including references to periods classified as reserved by PM-02A. This breached PM-03R's instruction not to print reserved outcome artifacts. The affected research stopped immediately. No market-data files were opened and no provider request was made.

Separately, the existing authorization policy prohibits external data retrieval, and no trusted partition index or separately authorized development segment was established. These unresolved blockers prevent a safe research resumption even apart from the integrity stop.

### Required next action

1. Review and disposition the PM-03R search-output incident.
2. Resolve the explicit bounded-data acquisition request in `RECOVERY_AUTHORIZATION_REQUEST.md`, including provider-plan permission and any cost.
3. If approved, acquire only the exact policy-listed development ranges as separate immutable segments; do not access reserved, July/November, or post-cutoff periods.
4. Re-establish a reviewed data-readiness gate and rerun integration tests before any PM-03 outcome analysis.

No independent validation or PM-04 work is authorized. Production Precision remains unconfigured; no live execution occurred.
