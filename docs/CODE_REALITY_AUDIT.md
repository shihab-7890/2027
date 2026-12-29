# Deep Code Reality Audit (Read-Only)

- **Audit Date:** 2026-12-28
- **Scope:** Strictly read-only trace of what **actually executes** in the current repository state (post-Phase 5) across UI → API → Runtime → SQLite/Finage → Pure Core Engine → Ablation Script (`src/cli/ablate-phase3.ts`).
- **Code Edits Made:** **None** (0 source/test/config files modified).
- **Note on Script Path:** `scripts/ablate-phase3.ts` does not exist; the Phase 3 ablation script lives at `src/cli/ablate-phase3.ts` (and `/scripts` contains only `verify-system.ts`).

---

## 1. End-to-End Runtime Flow, Loops & Memory Audit

### 1.1 Exact Call Chain (UI Click → Rendered Signals)

1. **UI defaults (`src/components/DeskDashboard.tsx:357–362`):**
   - `scalpVariant = "V4_5_COMPOUNDER"` (`:357`)
   - `costPreset = "RAW_ECN"` (`:358`)
   - `enableMacroNewsBlackout = true` (`:359`)
   - `maxDailyTrades = 4` (`:360`)
   - `autoApprovePolicy = "AUTO_A_PLUS_PLUS_HIGH_ATR"` (`:361–362`)
   - `markersFilter = "APPROVED_ONLY"` (`:363`)
2. **Primary button (`Fetch & Analyze`):** `DeskDashboard.tsx:477–612` (`handleFetchAndAnalyze`)
   - Aborts any prior in-flight request via `analyzeAbortRef.current?.abort()` (`:484`).
   - Sends `POST /api/analyze` (`:533–538`) forwarding `scalpVariant`, `costPreset`, `enableMacroNewsBlackout`, and `maxDailyTrades` only when `targetMode === "SCALP"` (`:516–518, :527–529`).
3. **API handler:** `src/app/api/analyze/route.ts:12–205`
   - Validates inputs including `scalpVariant`, `costPreset`, `enableMacroNewsBlackout` (defaults `undefined`), `maxDailyTrades` (`2 | 3 | 4`), and `autoApprovePolicy`.
   - Calls `getDeskRuntime().analyze(...)` (`:177–194`) and runs `purgeTransientHeap()` in `finally` (`:203`).
4. **Runtime orchestrator:** `src/server/runtime.ts:340–746` (`OnDemandDeskRuntime.analyze`)
   - Calls `this.purgeTransientHeap()` at entry (`:344`) and in `finally` (`:744`).
   - Warmup: `warmupDays = mode === "SCALP" ? 24 : 10` (`:347`).
   - Finage path: calls `fetchMergedFinageRange(..., streamToStoreOnly: true)` (`:466–478` → `src/data/finage-rest.ts:499–722`), persisting each chunk via `store.upsertCandles` (`src/db/store.ts:255–272`) and immediately clearing chunk arrays.
   - Demo path: generates `demoBarsForRun` array (`:507–510`), then nulls it (`:598, :743`).
   - Resolves `strategyOverrides` via `resolveScalpProfile` + merges `enableMacroNewsBlackout` (`:541–543`) and `maxDailyTrades` (`:544–546`).
   - Streams closed `1m` bars from SQLite into `analyzeStreamedCandlesStartToEnd` (`:571–586` → `src/core/range-analyzer.ts:629–1346`).
5. **Streaming core simulation:** `src/core/range-analyzer.ts:629–1346`
   - Iterates `stmt.iterate()` wrapped in `try { ... } finally { iterator.return(); }` (`:721–1198`).
   - Feeds every bar to `StrategyEngine.onClosed1mCandle` (`src/core/engine.ts:291–968`).
   - Evaluates Layer 1 (`classifyExecutionRegime` on every closed `1m` bar at `engine.ts:404–413`) and Layer 3 (`evaluateV4MultiPlaybookSetup` on closed trigger TF at `engine.ts:571+`).
   - Simulates pending orders, active bar physics, forced flats, and notifies `engine.notifyTradeOpened` / `engine.notifyTradeClosed`.
   - Runs counterfactual `standaloneOutcome` simulation (`range-analyzer.ts:1281–1306`) with cursor cleanup in `try/finally` and a `4_320`-bar (3 trading days) slice cap.
6. **Persistence, triage & summaries (`src/server/runtime.ts:602–715`):**
   - If `cleanOldRecords` (defaults `true`), prunes older dossiers outside the current run (`:602–606`, preserving manually settled outcomes).
   - Saves dossiers, simulated physics, and runs `store.applyAutoTriage` (`:638–650`).
   - Computes `portfolioSummary`, `approvedPortfolioSummary`, and `weightedApprovedSummary` (`:656–672`).
   - Caches full run object in `this.cache.set(profileKey, run)` (`:709`) and returns JSON stripping `candidates` & `signalPhysics` (`:711`).
7. **Alternative path — `Scan Full Desk (XAU + BTC)`:** `DeskDashboard.tsx:614–693` → `src/app/api/desk-scan/route.ts:12–114` → `src/server/runtime.ts:752–799`
   - **Silently drops `scalpVariant`, `costPreset`, `enableMacroNewsBlackout`, and `maxDailyTrades` (see Bug #2 below).**
8. **Alternative path — `Stage 1 Fast Backtester`:** `BacktestPanel.tsx:88–108` → `src/app/api/backtest/route.ts:14–92`
   - Always runs `getProductionProfile(instrument, mode).overrides` (frozen `V4_MULTI_PLAYBOOK_5M`) and ignores dashboard selector overrides (see Bug #7 below).

### 1.2 Loops, Timers, Sockets & Retry Safety

| Location | Mechanism | Bounded / Cleanup | Verdict |
| :--- | :--- | :--- | :--- |
| `src/components/DeskDashboard.tsx:391` | `window.setInterval(syncNow, 30_000)` | Cleared in effect cleanup (`:393`) + aborts active fetch (`:394`). Only updates `clientNowMs`. | SAFE |
| `src/components/DeskDashboard.tsx:499` | `window.setInterval(..., 500)` | Elapsed timer during `Fetch & Analyze`; cleared in `finally` (`:605`). | SAFE |
| `src/components/PriceChart.tsx:335–466` | `ResizeObserver` + chart subscriptions | `observer.disconnect()`, `unsubscribeClick`, `unsubscribeVisibleTimeRangeChange`, `chart.remove()` (`:454–465`). | SAFE |
| `src/components/BacktestPanel.tsx:69–84` | Mount-only `fetch("/api/status")` | Guarded with `active = false` cleanup; no polling. | SAFE |
| `src/components/ShadowReconcilePanel.tsx:64–67` | Mount-only `fetch("/api/reconcile/fills")` | Runs once on mount; no polling. | SAFE |
| `src/data/finage-rest.ts:299–308` | `buildDynamicFinageChunks` | Advances `cursor = nextEnd + 86_400_000`. Terminates strictly. | SAFE |
| `src/data/finage-rest.ts:477–488` | `fetchChunkWithBackoff` | Bounded `attempt <= MAX_RETRY_ATTEMPTS` (3); non-retryable on HTTP 400/401/403/404 (`:321–331`). | SAFE |
| `src/data/finage-rest.ts:523–672` | Chunk loop | Bounded `for (i = 0; i < chunks.length; i++)`; `authFailed` halts further API calls. | SAFE |
| `src/server/archive-job.ts:115, 258` | `setTimeout` pacing delays | Archive download pacing only. | SAFE |
| WebSockets | None | Zero `new WebSocket` instances in `src/components/` or `src/server/`. | SAFE |

### 1.3 Memory & Cache Retention Reality

- `streamToStoreOnly: true` is genuinely active in `runtime.ts:474`, and `purgeTransientHeap()` calls `store.shrinkMemory()` (`db.pragma("shrink_memory")`, `src/db/store.ts:145–151`).
- **Residual memory retention (`MEDIUM`):** `OnDemandDeskRuntime.cache` (`runtime.ts:307`, `globalThis` singleton `:1271–1278`) retains full `candlesByTf` (1m capped at `1_500`, while `5m/15m/1h/4h/1d` are uncapped for the eval window at `range-analyzer.ts:255–260`), `emaByTf`, `signals`, `candidates`, and `signalPhysics` for up to 4 `(instrument, mode)` keys until overwritten or reset. `DeskDashboard.tsx` also holds the full `candlesByTf` payload in React state.

---

## 2. Causal Integrity & Simulator Physics

- **Closed-bar HTF aggregation (zero lookahead):** All candle timestamps are bar **OPEN** UTC ms (`src/core/types.ts:36`). `MtfRingAggregator.ingest1m` (`src/core/ring-buffer.ts:107–194`) only appends a derived `5m/15m/1h/4h/1d` candle when either a newer bucket begins (`bucketStart > acc.bucketStart`, `:139–153`, marking `missingFinalMinute: true`) or the exact final minute completes (`bar.time + 60_000 === cur.bucketStart + span`, `:175–189`). Future unclosed minutes cannot be read.
- **Entry fills (`src/core/range-analyzer.ts:878–980`):** `MARKET_NEXT_OPEN` fills at the next closed `1m` open (`>= triggerCandleTime + TF_MS[triggerTf]`) plus adverse `entryEmbeddedCost` (`+` LONG, `-` SHORT). Rejects gaps through SL/TP, `adverseGap > 0.35 * triggerAtr`, `plannedRisk <= 0`, or `gateNetRR < effectiveMinNetRR`.
- **Stop-before-TP & gap physics (`src/core/sim-helpers.ts:399–699`):**
  - Forced flats (`:453–504`) and time stops (`:507–560`) check adverse gap-through-stop at open first.
  - SL is evaluated strictly before TP1/TP (`:563–603`); SL always wins intra-bar ties and fills at adverse `bar.open` when gapped past SL (`:567–573`).
  - TP1 moves SL to BE at bar end (`:607–631`) so BE applies starting on the next `1m` bar.
  - Full TP (`:634–651`) cannot fire on the limit fill bar or the same bar as TP1.
- **DST rollover (`src/core/sim-helpers.ts:81–104, 218–231`):** Uses `Intl.DateTimeFormat` with `America/New_York` (`h23`, safely normalized via `% 24` at `:94`). Friday `>= 15:30 ET` → `WEEKEND_FLAT`; non-Saturday `16:30–17:59 ET` → `ROLLOVER_FLAT`. Exact across both EST and EDT.
- **Macro news blackout timing (`src/core/engine.ts:404–413, 571–605` & `src/core/v4-playbook-engine.ts:236–254`):** Evaluated per closed `1m` bar for `XAUUSD` inside `classifyExecutionRegime`. Note: BTCUSD intentionally bypasses `enableMacroNewsBlackout` (`v4-playbook-engine.ts:255–259`).
- **Overnight close accounting (`src/core/psychology-guard.ts:118–142`):** With `useEntryDayKeyRisk: true`, an overnight close (`exitDayKey > entryDayKey`) skips charging either day's `dailyPnlR` or `consecutiveLosses` (`:133–135`). Intentional for morning isolation, but means overnight losses do not trip tilt lock or daily drawdown lock.

---

## 3. Feature Reality Matrix

| Feature / Flag | Live UI / API | Ablation Script (`src/cli/ablate-phase3.ts`) | Exact `file:line` | Verdict |
| :--- | :--- | :--- | :--- | :--- |
| `V4_5_COMPOUNDER` preset | Default in `/api/analyze` UI; **DROPPED in `desk-scan` & `/api/backtest`** | Runs via `OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER` | `DeskDashboard.tsx:357`, `runtime.ts:535–546, 752–799`, `api/backtest/route.ts:69`, `ablate-phase3.ts:727–729` | **BUGGY** (`desk-scan` & `/api/backtest` bypass it) |
| `costPreset: "RAW_ECN"` (`$0.25/oz`) | Active in `/api/analyze` & UI; **DROPPED in `desk-scan`**; **mislabelled in MD report header** | Active via `resolveCostModelForPreset` | `DeskDashboard.tsx:358`, `runtime.ts:752–799`, `report-builder.ts:897`, `ablate-phase3.ts:383, 875` | **BUGGY** (mislabelled in report; dropped in `desk-scan`) |
| `hardOpposingWallDistNetR: 0.25` | Active in `v4-playbook-engine.ts` | Active via `OPT_IN_PHASE1/3_PROFILES` | `v4-playbook-engine.ts:1728–1750`, `production-profiles.ts:540, 614` | **ACTIVE_BOTH** |
| `signalGateReferenceCostPreset: "FINAGE_STRESS"` | Active for initial stop/wall/netRR gates & fill revalidation; **minor bug in wide-stop recovery `recMinStop`** | Tested in Part 1 parity check | `range-analyzer.ts:656–661`, `v4-playbook-engine.ts:1265–1271, 1339–1362` | **BUGGY** (minor: `recMinStop` uses active `costs` instead of `gateCostModel`) |
| `allowHighAtrExpansion: true` + `riskTier` telemetry | **Fixed** (`!isP1Wick` bypasses when enabled; `portfolio-risk.ts` matches); **legacy SQLite rows keep old `"OTHER"`** | Active via `COMPOUNDER` overrides | `conviction.ts:318–321`, `v4-playbook-engine.ts:2115–2117`, `portfolio-risk.ts:18–39` | **ACTIVE_BOTH** (fixed post-Phase 5; stale rows not migrated) |
| `highVolAtrRiskMult: 0.75` | Active in `weightedApprovedSummary` (`/api/analyze` + UI + report); **NOT applied to sticky bar `MTD` or `desk-scan`** | Applied in `runCoreEngineTrades` | `runtime.ts:665–672`, `DeskDashboard.tsx:2664–2677`, `store.ts:897–933`, `ablate-phase3.ts:414–416` | **BUGGY** (sticky bar `MTD` & `desk-scan` unweighted) |
| `mtdSoftLadder: true` | Active in `weightedApprovedSummary` (with hysteresis); **sticky bar `store.getMtdPnlSummary()` lacks hysteresis, buckets by `created_at` ET instead of exit UTC, and sums raw unweighted R** | Applied via `applyMtdSoftLadder` (UTC exit month + hysteresis) | `portfolio-risk.ts:251–293`, `store.ts:897–933`, `phase4-reconciliation.ts:117–126`, `ablate-phase3.ts:346–364` | **BUGGY** (divergent calculation between live sticky bar vs report/ablation) |
| `enableMacroNewsBlackout: true` | Active in `/api/analyze` & UI for `XAUUSD` only; **DROPPED in `desk-scan` & `/api/backtest`** | **Not set in `ablate-phase3.ts`** (tested separately in `ablate-phase5.ts`) | `DeskDashboard.tsx:359`, `engine.ts:572–605`, `v4-playbook-engine.ts:236–254`, `runtime.ts:752–799` | **ACTIVE_BOTH** (Phase 5 only; `ablate-phase3` did not include it) |
| `maxDailyTrades` (`2 | 3 | 4`) | Active in `/api/analyze` → `getV4PsychologyConfig` → `DeskPsychologyTracker`; **DROPPED in `desk-scan`** | Default `4` (`V4_SCALP_PSYCHOLOGY_CONFIG`); Phase 5 ablates `2/3/4` | `DeskDashboard.tsx:360`, `engine.ts:148–152`, `v4-playbook-engine.ts:49, 94–95`, `psychology-guard.ts:283` | **ACTIVE_BOTH** (dropped in `desk-scan`) |
| `AUTO_A_PLUS_PLUS_HIGH_ATR` gating vs risk state | Applied **post-simulation** in `store.applyAutoTriage`; **unapproved `PENDING` trades mutate live tilt lock, cooldowns, daily cap & `SKIPPED_WHILE_BUSY`** | Applied **post-simulation** (`if (!isDossierAdmittedByPolicy) continue`) | `range-analyzer.ts:978, 1031–1046, 1122–1187`, `runtime.ts:649`, `ablate-phase3.ts:401` | **BUGGY** (identical bug in BOTH live & ablation!) |
| `streamToStoreOnly` + `purgeTransientHeap()` | Active in `/api/analyze` & `desk-scan` | Active in Part 3A fetch only; `loadMonthSlices` loads full month + 24d into RAM | `runtime.ts:321–344, 474, 744`, `finage-rest.ts:499–722`, `ablate-phase3.ts:217, 627` | **ACTIVE_BOTH** |
| `highVolMinStopPctOfPrice: 0.0018` | Inactive unless `V4_5_ALL_WEATHER` manually chosen | Tested & retired after May–Aug holdout | `production-profiles.ts:640`, `v4-playbook-engine.ts:1286–1308`, `ablate-phase3.ts:757` | **ACTIVE_BOTH** (retired by holdout) |
| `wideStopLimitRecovery` | Wired in engine (`OFF` in `COMPOUNDER`) | Not enabled in `COMPOUNDER` | `v4-playbook-engine.ts:1321–1367` | **ACTIVE_BOTH** (minor cost-decoupling leak inside block) |
| `wideBarLimitRetracePct` | Wired in engine (`undefined` in `COMPOUNDER`) | Not enabled in `COMPOUNDER` | `v4-playbook-engine.ts:1175–1202` | **ACTIVE_BOTH** (opt-in only) |
| `disableP1Wick` | Wired in `v4-playbook-engine.ts` (`false` in `COMPOUNDER`) & `v4-1-engine.ts` | Used in `ablate-v44.ts`, not `COMPOUNDER` | `v4-playbook-engine.ts:1554–1561`, `production-profiles.ts:299` | **ACTIVE_BOTH** (opt-in only) |
| Pre-exit decision lock (HTTP `409`) | Active on `POST /api/dossiers/[id]/decision`; `applyAutoTriage` bypasses lock & stamps wall-clock `decidedAt` | N/A | `api/dossiers/[id]/decision/route.ts:30–43`, `store.ts:467, 482–515, 521–597` | **BUGGY** (minor: historical `decidedAt > exitTime`) |
| Live Fill Reconciliation (`POST /api/reconcile/fills`) | Persists to SQLite `live_fills`; exact ID or `±5m` nearest match; **potential half-spread double-count + silent 1000-dossier cap** | N/A | `api/reconcile/fills/route.ts:17, 70–192`, `phase4-reconciliation.ts:429–468` | **BUGGY** (minor accounting & truncation) |

---

## 4. Bugs, Silent Mismatches & Loop Risks (Ranked by Severity)

### CRITICAL
- *None found* for infinite loops, future-bar lookahead, memory leaks on Finage chunk fetches, or SL-vs-TP tie-break inversions.

### HIGH
1. **Unapproved (`PENDING`) Grade A/B trades mutate live risk state & block real `A+` setups (`src/core/range-analyzer.ts:978, 1031–1046, 1122–1187`, `src/server/runtime.ts:649`, `src/cli/ablate-phase3.ts:401`).**
   - The simulator never checks `autoApprovePolicy`, `setupGrade`, or `deskRecommendation` before setting `pendingOrder`, calling `engine.notifyTradeOpened` (`:978`), marking concurrent `A+` setups as `OVERLAP_INFO` / `SKIPPED_WHILE_BUSY` (`:1122, :1164–1187`), or calling `engine.notifyTradeClosed` (`:1031–1046`).
   - Consequences: A `PENDING` Grade A/B signal you never trade can increment `tradesToday` (tripping `maxDailyTrades`), add to `dailyPnlR` / `consecutiveLosses` (tripping the 2-loss tilt lock), start 45m/15m cooldowns, poison `magnetLossStreaks` (`engine.ts:199–208`), and trigger `burstFilter.recordClosedOutcome` (`range-analyzer.ts:1038`).
   - **Important nuance:** `ablate-phase3.ts:401` also filters `isDossierAdmittedByPolicy` *after* simulation — so historical Phase 3 metrics share the exact same behavior (not a live-vs-backtest mismatch, **but** a real mismatch between simulated psychology lockouts and a human trading only `AUTO_A_PLUS_PLUS_HIGH_ATR` setups).

2. **`Scan Full Desk (XAU + BTC)` silently drops all Phase 3/5 settings (`src/components/DeskDashboard.tsx:620–633`, `src/app/api/desk-scan/route.ts:13–21, 97–105`, `src/server/runtime.ts:752–799`).**
   - `deskScan()` never accepts or forwards `scalpVariant`, `costPreset`, `enableMacroNewsBlackout`, or `maxDailyTrades`.
   - Clicking **Scan Full Desk** silently runs frozen `V4_MULTI_PLAYBOOK_5M` at `DEFAULT_COSTS` (`$0.57/oz` stress for XAU), `News Guard OFF`, and `Cap 4/day`, and omits `weightedApprovedSummary` from `DeskScanProfileRunMeta` (`DeskDashboard.tsx:252–273`).

### MEDIUM
3. **Sticky Guardrails Bar `MTD` & `Risk` multiplier disagrees with `weightedApprovedSummary` and `ablate-phase3.ts` (`src/db/store.ts:897–933`, `src/core/phase4-reconciliation.ts:117–126`, `src/core/portfolio-risk.ts:251–293`).**
   - `store.getMtdPnlSummary()` sums **raw unweighted** `realized_r` / `sim_net_r` (no `0.75x` High-ATR scaling, no causal throttling of prior trades).
   - It buckets by `created_at` ET month (`store.ts:922`) instead of exit timestamp UTC month (`MtdDrawdownLadder` in `portfolio-risk.ts:264–292`).
   - It computes the multiplier without hysteresis (`phase4-reconciliation.ts:117–126`), jumping back to `1.0x` at `-2.99R` instead of waiting for recovery above `-2.0R` like `MtdDrawdownLadder`.

4. **Markdown Report header hardcodes `DEFAULT_COSTS` label even when `RAW_ECN` (`$0.25/oz`) is active (`src/core/report-builder.ts:897`).**
   - Line 897 prints ``Deterministic `DEFAULT_COSTS[${meta.instrument}]` `` regardless of the selected `costPreset`, creating misleading audit trail headers.

5. **Cost-decoupling leak inside `wideStopLimitRecovery` (`src/core/v4-playbook-engine.ts:1339–1362`).**
   - `recCost` is computed from active `costs` (plus `liveSpread`), and `recMinStop` (`:1346–1349`) uses `recCost.roundTripCost` instead of `gateCostModel`, even when `signalGateReferenceCostPreset` is set. Inactive for `V4_5_COMPOUNDER` (where recovery is `OFF`), but active for any profile enabling `wideStopLimitRecovery`.

6. **Shadow Reconciliation half-spread double-count risk & silent truncation (`src/core/phase4-reconciliation.ts:450–468`, `src/app/api/reconcile/fills/route.ts:17`).**
   - `entrySlippageUsd` compares `brokerFillPrice` vs `matched.entryPrice` (`o?.fillPrice ?? d.intendedEntry`), which already embeds simulated `entryEmbeddedCost`. `allInCostUsdPerOz` then adds `brokerSpreadUsd + brokerCommissionUsd + brokerSwapUsd + Math.max(0, entrySlippageUsd)` — potentially double-counting half-spread.
   - `buildSimRefs` caps at `store.listDossiers(1000)` (`fills` at `500`), silently missing older matches once >1,000 dossiers exist.

7. **Stage 1 Fast Backtester ignores dashboard model/cost/news/cap selections (`src/components/BacktestPanel.tsx:92–96`, `src/app/api/backtest/route.ts:69–80`).**
   - Always runs `getProductionProfile(instrument, mode).overrides` (frozen `V4_MULTI_PLAYBOOK_5M`) rather than `V4_5_COMPOUNDER` + `RAW_ECN` + macro blackout.

8. **Retained in-memory cache of uncapped HTF arrays (`src/server/runtime.ts:307, 709`, `src/core/range-analyzer.ts:255–260`).**
   - Not a leak (fixed 4-key map), but `5m/15m/1h/4h/1d` arrays remain cached per `(instrument, mode)` until overwritten or reset.

### LOW
9. **Historical auto-triage stamps wall-clock `decidedAt` (`src/db/store.ts:467, 521–597`).**
   - `applyAutoTriage` calls `this.updateDecision` (bypassing `updateDecisionLocked`), writing `decidedAt = Date.now()` on backtested dossiers, so `decidedAt > exitTime` in exported reports.
10. **Legacy SQLite rows retain stale `riskTier: "OTHER"` (`src/core/portfolio-risk.ts:18–20`).**
    - Newly evaluated `V4_5_COMPOUNDER` runs are fixed (`v4-playbook-engine.ts:2117`, `portfolio-risk.ts:33–39`), but pre-Phase-5 persisted rows return `dossier.riskTier` early without re-classifying.
11. **Overnight closes skip daily loss/tilt counters (`src/core/psychology-guard.ts:118–142`).**
    - When `useEntryDayKeyRisk: true` and `exitDayKey > entryDayKey`, the trade does not increment either day's `dailyPnlR` or `consecutiveLosses`.
12. **`enableMacroNewsBlackout` intentionally skips `BTCUSD` (`src/core/v4-playbook-engine.ts:236–259`).**
    - Reasonable for US gold liquidity news, worth keeping explicit in UI tooltips.
13. **`cleanOldRecords` defaults to `true` (`src/server/runtime.ts:602–606`).**
    - Running a short 14D `Fetch & Analyze` silently prunes unlogged dossiers outside that run window.

---

## 5. Verdict — Safe for Jan 4, 2027 Forward Testing?

**Conditional NO — fix 3 targeted mismatches before trusting live Monday signals on Jan 4, 2027:**

1. **Must fix #1 (Risk-State Isolation, `HIGH`):** Stop unapproved `PENDING` / Grade A–B signals from mutating `tradesToday`, `dailyPnlR`, `consecutiveLosses` (tilt lock), cooldowns, and `SKIPPED_WHILE_BUSY` when running `AUTO_A_PLUS_PLUS_HIGH_ATR` — otherwise ignored setups can silently lock out real `A+` entries. *(Note: re-verify Phase 3 baseline numbers after fixing because `ablate-phase3.ts` inherits this same simulation behavior.)*
2. **Must fix #2 (`desk-scan` parity, `HIGH`):** Forward `scalpVariant`, `costPreset`, `enableMacroNewsBlackout`, and `maxDailyTrades` into `/api/desk-scan` and `deskRuntime.deskScan()` (or disable/warn on the **Scan Full Desk** button) so clicking it doesn't silently switch back to frozen `V4_MULTI_PLAYBOOK_5M` + `$0.57` + News Guard OFF.
3. **Must fix #3 (Live MTD & Cost Label Honesty, `MEDIUM`):** Align `store.getMtdPnlSummary()` with `MtdDrawdownLadder` (weighted R, UTC exit month, hysteresis) and print the active `costPreset` instead of hardcoded `DEFAULT_COSTS` in `report-builder.ts:897`.

**What IS genuinely sound right now:**
- Zero lookahead / future-bar leaks (`MtfRingAggregator` is strictly closed-bar).
- Simulator execution physics are conservative and DST-exact (SL-before-TP, adverse gap fills, `America/New_York` 15:30/16:30 ET flatting).
- Streaming Finage fetches (`streamToStoreOnly: true` + `purgeTransientHeap()` + `stmt.iterate()` `finally` cleanup) are properly bounded with zero WebSockets or runaway React polling loops.
- Single-profile **Fetch & Analyze** on `XAUUSD:SCALP` genuinely executes `V4_5_COMPOUNDER` + `RAW_ECN` (`$0.25/oz`) + `hardOpposingWallDistNetR: 0.25` + `enableMacroNewsBlackout: true` + `maxDailyTrades` + fixed `HIGH_VOL_A_PLUS` `riskTier` telemetry.
