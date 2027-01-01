# Frozen reference parity

Authorized inputs only, strict cutoff `<2026-12-30T00:00:00Z`.

| Reference | Expected | Reproduced | Status |
|---|---:|---:|---|
| B0 trades / wins / Net R | 336 / 166 / +36.84R | 336 / 166 / +36.84R | PASS |
| E02 trades / wins / Net R | 366 / 185 / +48.88R | 366 / 185 / +48.88R | PASS |
| OM entries / scored | 87 / 86 | 87 / 86 | PASS |
| OM wins / losses / unknown | 50 / 36 / 1 | 50 / 36 / 1 | PASS |
| OM gross WR / R / PF | 58.14% / +25.77R / 1.72 | 58.14% / +25.77R / 1.72 | PASS |

Phase 12 research input has 332,703 raw M1 bars; its max timestamp is before the reserved boundary. These are reference backtest results, not live profitability evidence. B0/E02 were run with the existing Phase 10C results and Opening Momentum was recomputed by Phase 12's frozen reconstruction.
