# Proposed Phase 13 prospective protocol — owner approval required

**Status:** Draft only. Do not start until owner approval. Phase 12 verdict C remains binding; this protocol does not claim a trading edge.

## Strategies and hypotheses

- B0: frozen `V4_5_COMPOUNDER` reference, version ID and config hash in `01_SYSTEM_FREEZE_MANIFEST.json`.
- E02: frozen Phase 10C selective P3 LONG pending reference; same entry/exit and baseline protections, own ledger.
- OM: frozen London and New York 15 minute Opening Momentum rules reproduced in Phase 12. Do not change anchor, candle sequence, stop, 1.25R target or 60 minute maximum hold.

## Sessions and observations

Log every eligible XAUUSD session, including zero-signal sessions, rejected signals, order rejections, partial fills, unknown exits and missing data. Keep each strategy's event stream and attribution separate. Only one prospective evaluation clock starts after written approval and a declared start timestamp. No historical tuning or early stopping.

## Costs and outcomes

Use observed bid/ask at decision and fill, actual entry/exit fill, broker commission, slippage, financing and latency. Normalize USD PnL and per-ounce cost; calculate R from frozen initial risk. Estimated costs remain separately labeled. If any realized cost component is unavailable, mark net outcome UNKNOWN and do not assign zero cost. Reject or retain the session only by predeclared data quality rules applied without outcome knowledge.

## Sample and endpoint

The proposed minimum is 100 scored OM trades. This is an owner-review proposal, not a sufficient powered sample by itself: near 60% WR, 100 trades gives a rough 95% Wilson half-width of about 9.6 percentage points. A 60% lower confidence bound would need a much larger sample if true WR is only modestly above 60%; exact power must be specified before launch. Set one fixed endpoint by both a calendar date and maximum eligible sessions after owner approval. No peeking-based extension.

## Metrics and acceptance criteria

Report each strategy separately and combined portfolio only if the allocation rule is frozen beforehand: net PF >=1.50 after observed costs; monthly WR >=60%; positive expectancy excluding December 2026 and all future December months; max equity drawdown <=10%. Phase 12 monthly WR >=60% is statistically severe and may reject a genuinely positive strategy because monthly samples are small. Keep it as supplied, but flag for explicit owner approval; do not silently soften. Also report confidence intervals and per-month denominators. Drawdown is peak-to-trough on chronological net equity using the frozen sizing rule; state both percent and R.

## Invalidation/rejection

Any strategy version/hash drift, reserve contamination, missingness handled as zero, cost components silently imputed, duplicate order request, month below the frozen criterion, net PF below 1.50, nonpositive ex-December expectancy, or drawdown above 10% rejects the preregistered acceptance. A safety/data-integrity stop may halt collection but cannot trigger favorable early stopping. No parameter changes after start; any new version requires a new owner-approved protocol and fresh data.
