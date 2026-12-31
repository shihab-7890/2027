# PHASE 02 — COST MODEL DIVERGENCE & LIVE SPREAD AUDIT

**Generated:** 2026-12-30T14:54:48.586Z

## 1. Modeled Cost Presets (`XAUUSD`)
| Preset | Spread ($/oz) | Commission ($/oz) | Slippage/Side ($/oz) | Round-Trip ($/oz) | Entry Embedded | Remaining Exit |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `RAW_ECN` | 0.14 | 0.07 | 0.02 | **0.25** | 0.09 | 0.16 |
| `MODERATE_LIVE` | 0.23 | 0.07 | 0.05 | **0.40** | 0.165 | 0.235 |
| `FINAGE_STRESS` (`DEFAULT_COSTS`) | 0.30 | 0.07 | 0.10 | **0.57** | 0.25 | 0.32 |

Verified by unit test (`tests/phase2-engineering-repair.test.ts`): `entryEmbeddedCost + remainingExitCost === roundTripCost` exactly for both `RAW_ECN` and `FINAGE_STRESS` (zero double-counting).

## 2. Why Decoupled Trade Counts Diverged (`272 / 271 / 269`)
1. **Fixed Latent Leak (`src/core/v4-playbook-engine.ts:1346–1360`):** Inside `wideStopLimitRecovery`, `recMinStop` previously multiplied by `recCost.roundTripCost` (active execution cost) instead of `gateCostModel`. Now computes `recGateCost = gateCostModel ? estimateRoundTripCost(..., gateCostModel, undefined, "LIMIT") : recCost` and derives both `recMinStop` and `gateRoundTripCost` from `recGateCost`.
2. **Primary Structural Execution Divergence (Layer C/D in `src/core/range-analyzer.ts`):** Even when signal-gate checks use `gateCostModel`, `MARKET_NEXT_OPEN` fill price embeds the **active** execution preset's `entryEmbeddedCost` (`$0.09` vs `$0.165` vs `$0.25`). That shifts `fillPrice`, `plannedRisk`, and `plannedReward`, which slightly shifts `TP1` / `BE` / SL hit timing on borderline 1m bars. Any exit-time shift can alter `lastTradeExitTime`, `cooldown`, `tradesToday`, `dailyPnlR`, or `consecutiveLosses` downstream — producing tiny path-dependent count differences (`272 / 271 / 269`) that are **real execution-physics effects**, not gate leaks.
3. **Report Cost Label Defect (Fixed):** `src/core/report-builder.ts:897` previously printed `Deterministic DEFAULT_COSTS[instrument]` even under `RAW_ECN` or `MODERATE_LIVE`. Now prints the exact active `costPreset` and `effectiveConfigFingerprint`.

## 3. Live Spread Discrepancy (`~$1.39–$2.00` vs Modeled `$0.25` Raw ECN)
- Live read-only probe of `https://api.finage.co.uk/last/forex/XAUUSD` during Phase 02 returned:
  - **HTTP 200**
  - **bid:** `3548.6742`
  - **ask:** `3550.0690`
  - **spread:** **`$1.3948/oz`**
  - **timestamp:** `1798641961081`
- **Root Cause:** Finage's `/last/forex/XAUUSD` endpoint exposes an indicative retail/aggregator quote spread (~5.5x wider than institutional Raw ECN broker spreads of `$0.14–$0.25/oz`). It should **never** be equated to broker ECN execution costs without live broker fill reconciliation.

## 4. Half-Spread Overlap in `reconcileLiveFills`
- Because `matched.entryPrice` in simulated reference trades already embeds `~0.5 * matched.spread`, summing `brokerSpreadUsd + (brokerFillPrice - matched.entryPrice)` overlaps by `~0.5 * max(0, brokerSpreadUsd - matched.spread)`.
- **Non-breaking fix applied in `src/core/phase4-reconciliation.ts`:** Preserved legacy `entrySlippageUsd` and `allInCostUsdPerOz` contract (verified against `tests/phase4-reconciliation.test.ts`) while exposing `estimatedSpreadOverlapUsd` and `adjustedAllInCostUsdPerOz` whenever `brokerSpreadUsd > matched.spread`.
