# Causal tests

`npx tsx data/audit/phase10c-11/no-lookahead.test.ts` passed eight comparisons: four decision times, each with a prefix-truncated and a future-OHLC-mutated raw M1 stream. Regime label, direction, body ratio, efficiency and latest eligible M5 timestamp were identical. `validate.py` checked every trade's decision <= fill <= exit, all fill times before 2026-12-30, unique trade IDs per arm, daily cap <=4, no overlapping positions, total ledger counts, monthly and daily Net R reconciliation. `npm run typecheck` passed. These checks do not prove all strategy logic error-free; they cover the stated timing and accounting invariants.

The canonical M1 fill loop uses the open at or after confirmation close. M1 high/low/close can affect exit only after entry. P4 zone boundaries are frozen before breakout evaluation. No outcome appears in an admission callback. Baseline and R10 parity is an additional regression check.
