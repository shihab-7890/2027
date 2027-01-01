# Baseline parity

Eight mandatory months; 170 eligible days; raw archive SHA-256 `321c6cf67f9069d617472ff498224846a827031f6925f0b706a3d4f8676ffe80`. The copied production core replays `V4_5_COMPOUNDER` with zero spread, commission, slippage, fees and signal-gate costs. B0 matches all Phase 10B headline counts: 1,086 detected, 550 rejected, 536 signals, 136 pending, 64 overlaps, 336 fills, 166 wins, 169 losses, 1 breakeven, 49.40% WR, PF 1.22, +36.84R, 4.05% equity drawdown and 1.98 fills per eligible day.

R10 parity also holds: 391 fills, 197 wins, 192 losses, 2 breakevens, 50.38% WR, PF 1.28, +52.76R. The baseline and R10 checkpoints include every trade ID. All 12 arms use independent chronological replay state, except E06 is P4 standalone with zero qualifying candidates and E07/E08/E10 are exact no-op P4 combinations, replayed independently. E00 was checked with strict assertions before reports were emitted.

The original SQLite archive for the optional 2024 and full 2025/2026 periods is absent. This package evaluates only the verified mandatory eight months. No post-2026-12-29 candle was loaded.
