# Research integrity check

## Scope controls

- Existing aggregate reports, registered experiment definitions, frozen research code and decision documents were used.
- Reserved market observations at or after `2026-12-30T00:00:00Z` were not accessed or inspected for availability/content.
- No new historical winner/loser analysis, backtest, replay, parameter sweep, threshold sweep, or strategy optimization was run.
- B0, E02 and Opening Momentum were not modified. Production files and behavior were not changed.
- No broker integration, execution adapter, live order, paper-trading initiation, frontend, dashboard, or strategy implementation occurred.
- Phase 12.5 blockers are marked **DEFERRED, NOT RESOLVED**.
- Inventory rows preserve `UNKNOWN` where source aggregates do not report a field. Phase 02's 96-cell family is grouped because the available report does not carry per-cell IDs in its published table.
- Registry records include repeated controls and cost arms so the count is an evidence-record count, not a count of independent mechanisms. See the overlap register.

## Counts and reproduction

- Experiment registry rows: 126 (including one Phase 02 row representing 96 configurations; one Phase 12.5 engineering gate record; repeated controls/cost arms remain visible).
- New backtests/replays: 0.
- New historical outcome mining: 0.
- New parameter optimization: 0.
- Candidate hypotheses passing all gates: 0.

Rebuild the Phase 12.6 outputs and archive from already generated reports:

```bash
python3 data/audit/phase12_6/build_phase12_6_package.py
```

Check the ZIP container without running research:

```bash
unzip -t FINAGE_PHASE12_6_COMPLETE_RESEARCH.zip
sha256sum FINAGE_PHASE12_6_COMPLETE_RESEARCH.zip
```

The manifest lists hashes for every packaged output except itself and the archive (self-referential hashes are not embedded). The archive hash can be recorded externally alongside the delivered file.
