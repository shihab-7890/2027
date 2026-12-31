# PHASE 02 — CONFIGURATION PARITY AUDIT & REPAIR

**Generated:** 2026-12-30T14:54:48.586Z  
**Shared Resolver:** `src/core/config-resolver.ts` (100% pure TypeScript; zero Node/Next/React/DB/env/fetch imports)

## Summary
All runtime entry points now resolve configuration through `resolveEffectiveDeskConfig()` with strict input validation, instrument-specific separation, and a deterministic canonical JSON + FNV-1a configuration fingerprint (`cfg-xxxxxxxxxxxxxxxx`).

## Entry Point Parity Matrix

| Entry Point | Before Phase 02 | After Phase 02 | Config Fingerprint Returned |
| :--- | :--- | :--- | :---: |
| `/api/analyze` → `runtime.analyze()` | Used manual override spreading; omitted causal `autoApprovePolicy` inside 1m sim loop | Uses `resolveEffectiveDeskConfig()`; enforces causal `autoApprovePolicy` inside 1m loop | YES (`strategyProfile.effectiveConfigFingerprint`) |
| `/api/desk-scan` → `runtime.deskScan()` | Dropped `scalpVariant`, `costPreset`, `enableMacroNewsBlackout`, `maxDailyTrades`; omitted `weightedApprovedSummary` | Validates & forwards all controls; includes `weightedApprovedSummary` & `effectiveConfigFingerprint` per profile | YES |
| `/api/backtest` | Hardcoded `getProductionProfile().overrides` (always frozen `V4_MULTI_PLAYBOOK_5M`) | Uses `resolveEffectiveDeskConfig()` + causal `autoApprovePolicy` | YES |
| `src/components/DeskDashboard.tsx` | `handleDeskScan` and `<BacktestPanel />` omitted active overrides | Both forward `scalpVariant`, `costPreset`, `enableMacroNewsBlackout`, `maxDailyTrades`, `autoApprovePolicy` | Displayed in BacktestPanel |
| `src/components/BacktestPanel.tsx` | Sent only `instrument`, `mode`, `costMultiplier`, `days` | Accepts & forwards all active overrides and renders `[costPreset • cfg-...]` | YES |
| `src/cli/backtest.ts` | Accepted only `--instrument`, `--mode`, `--costMult`, `--days` | Supports `--scalpVariant=`, `--costPreset=`, `--news=on|off`, `--maxDailyTrades=`, `--policy=`, `--baseline` | Printed to stdout |
| `src/core/report-builder.ts` | Hardcoded `DEFAULT_COSTS[instrument]` | Displays actual resolved `costPreset`, round-trip cost basis, `effectiveConfigFingerprint`, and `pipelineCounts` | YES |

## Instrument-Specific Separation
- **Frozen Production Default (`XAUUSD:SCALP`):** `V4_MULTI_PLAYBOOK_5M` (fingerprint `cfg-7db9296e6fd05d48`) remains unchanged.
- **Reference Compounder Profile (`V4_5_COMPOUNDER` + `RAW_ECN` + News ON + Cap 4 + `AUTO_A_PLUS_PLUS_HIGH_ATR`):** fingerprint `cfg-2806f7bb115b9a8e`.
- **BTCUSD Macro News Isolation:** `enableMacroNewsBlackout: true` on `BTCUSD` is explicitly normalized to `false` with warning `"BTCUSD ignores XAUUSD US macro news blackout (24/7 crypto market separation enforced)."` (fingerprint `cfg-d294cf95daabe597`).
- **Invalid Config Rejection:** Unknown instruments, modes, cost presets, scalp variants, non-integer/out-of-range `maxDailyTrades`, invalid `costMultiplier`, or inverted date ranges return explicit validation errors instead of silently falling back.
