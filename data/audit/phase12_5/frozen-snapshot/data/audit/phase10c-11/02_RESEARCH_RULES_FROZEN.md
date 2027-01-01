# Frozen Phase 10C–11 research rules

Frozen before the new replay run. Input is the verified eight-month one-minute CSV; no future reserve or external data is used. All fills use the copied production `range-analyzer` loop. Zero costs; baseline risk, stop, target, cooldown, daily loss limit, four-fill cap, and one-position rule remain active.

## Pending approval arms

- E00: Original `V4_5_COMPOUNDER` admission policy.
- E01: Approve every non-vetoed pending P1/P3 dossier, as Phase 10B R10.
- E02: Approve a pending dossier only if `playbookId=RANGE_SWEEP_REVERSION` and `direction=LONG`.
- E03: Approve a pending dossier only if it is **not** `RANGE_SWEEP_REVERSION/LONG`.
- Approval occurs at the dossier decision close and cannot react to later prices or outcomes. All other baseline protections remain enforced by the replay engine.

## Market regime shadow hypothesis

Use only completed M15 and M5 bars at the decision time. Classify expansion by last M5 range >= 1.5 times the median of the prior 20 M5 ranges, body fraction >= 0.6, and close beyond the prior 6 M5 extreme. Classify compression when the last 6 completed M15 ranges have median <= 0.7 times the preceding 20 median and their total high-low span <= 2 times the preceding median range. Otherwise classify ordered trend when the last 8 M15 closes have directional efficiency >= 0.55 and directional net move >= 2 preceding median ranges; balance when efficiency <= 0.25; else choppy. A failed expansion is a close back inside a previously frozen six-M15 zone on the next completed M5 after breakout. These are shadow labels first. One fixed routing policy: P1 allowed in ordered trends or expansion aligned with direction; P3 allowed in balance/compression or failed expansion against breakout direction. This policy is an experiment, not a production gate. The trend/continuation thesis fails if its routed portfolio has worse paired day results or loses an excessive share of baseline winners.

## Entry quality hypothesis

For an existing dossier, require at decision close: valid stop/target geometry, M5 body fraction >= 0.5 in the trade direction, close in the directional outer 35% of the M5 range, and planned target room at the intended entry >= 1.15R. The canonical fill engine independently rechecks reward/risk at the actual next open. If the decision-time evidence is absent, reject the dossier. No delayed entry is claimed by this policy. This deliberately avoids repeating Phase 03, Phase 08, or early-entry confirmation/retest rules. It fails if the paired improvement is not robust or winner displacement dominates avoided losses. Stop and target remain the baseline structural levels.

## P4 compression to accepted expansion

Before any breakout, freeze a six-completed-M15 consolidation zone if its median M15 range is <= 0.7 of the preceding 20 median, at least four of the six bars overlap their neighbor by >= 50% of the smaller range, and total zone span <= 2 preceding median ranges. Overlapping qualifying six-bar windows count as one zone event; the earliest window wins. The first subsequent completed M5 candle must close outside the frozen boundary by >= 0.1 times the preceding 14-M5 ATR, have body >= 60% of range, and close in the outer 25% in its direction. The next completed M5 must hold outside the zone; wick-only breaks and close back inside invalidate. Long above zone, short below. Stop beyond opposite edge with 0.1 ATR buffer; target 1.25R, requiring room before confirmed opposing H1 structure. Fill on first eligible M1 open at or after confirmation close, subject to original gap, risk, daily and one-position protections. Event expires after 30 minutes or zone reentry, with one entry per frozen zone. This is a direct accepted-break strategy with a pre-frozen compression zone; earlier C2 and V7 S3 required breakout and retest. A duplicate signal is one within 15 minutes and same direction as a P1/P3 dossier. The hypothesis fails if incremental fills do not add positive R under portfolio constraints.

## Shadow scorecard

Eight separate pre-entry components, each 0–2, total 0–16. (1) Regime: 2 when P1 aligns with a trend regime or P3 is in a range, 1 for neutral, else 0. (2) Confirmed H1/M15 structure: 2 when both align, 1 when one aligns, else 0. (3) Liquidity location: 2 for an explicitly swept magnet, 1 for a named magnet, else 0. (4) M5 acceptance: 2 when trigger body ratio >= 0.7, 1 when >= 0.5, else 0. (5) Entry extension: 2 when EMA distance <= 0.5 ATR, 1 when <= 1.0, else 0. (6) Invalidation: 2 when stop distance is between 0.5 and 1.5 M5 ATR, 1 when <= 2.4 ATR, else 0. (7) Opposing space: 2 when nearest known opposing session boundary is farther than target, 1 when no boundary is available, else 0. (8) Reward/risk: 2 for actual fill RR >= 1.3, 1 for >= 1.15, else 0. Use only information available by decision/fill open; score remains observational. Evaluate unweighted score; no fitting or outcome-driven threshold changes.

All selected months are development data. No Phase 12 validation claim is permitted.
