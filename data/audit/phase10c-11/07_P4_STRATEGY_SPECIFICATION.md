# P4 specification and result

The complete frozen lifecycle is in `02_RESEARCH_RULES_FROZEN.md`; implementation is `p4-standalone.ts`. Six completed M15 bars form a frozen compression zone. Two completed M5 bars establish breakout and acceptance before the first eligible M1 open. Stop lies beyond the opposite zone edge with ATR buffer; target is 1.25R. H1 confirmed opposing structure, session, gap, risk, cooldown, daily guard, and one-position checks apply.

Earlier C2 and V7 S3 were breakout-retest systems. Phase 08 RAW_ECN C2 had 958 trades, 40.0% WR, -19.99R; V7 S3 had 1,333 trades, 41.0% WR, -106.28R. P4 tests immediate accepted expansion after compression instead of retest. It is a different trigger lifecycle, but the result is a supply failure.

Result: 0 qualified signals, 0 fills, 0 new opportunities and 0 overlaps. Prequalification failures: {"EXPIRED": 21, "NO_ACCEPTANCE": 28, "SESSION": 130, "STOP_WIDTH": 27}. No thresholds were relaxed after seeing zero. All P4 combinations are therefore numerically identical to their corresponding non-P4 arms. The P4 trade ledger has a header and zero data rows.
