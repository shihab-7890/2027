# Reserved data protection

Reserve boundary: `2026-12-30T00:00:00Z`, exclusive. The only candle archive used is the Phase 12 verified 332,703-row CSV whose maximum timestamp was checked below this boundary. No database archive, external market source, runtime app or connector was queried. Phase 12.5 tests read local reference outputs and synthetic recorder events only. `run_checks.py` asserts the last candle timestamp is earlier than the reserve. `execution_recorder.normalize` rejects every session, decision, fill or exit timestamp at or after the boundary.

The paper recorder has no broker client or network code. It writes only to a caller-selected local JSONL path. No prospective collection or Phase 13 evaluation has started.
