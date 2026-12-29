# Finage Desk Co-Pilot — Complete Codebase Guide

> **Master Single-File Reference** for `finage-desk-nextjs` (`v1.1.0`)  
> **Updated:** 2026-12-28 (Post-Phase 5 + Read-Only Code Reality Audit)  
> **Purpose:** Explains the entire project in one place — architecture, folder/file map, execution flows, pure strategy engine, simulator physics, cost models, SQLite schema, API endpoints, UI components, CLI research scripts, test suite, verified Phase 3/5 results, and known bugs to fix before Jan 4, 2027 live forward testing.

---

## 1. What This Application Is

**Finage Desk Co-Pilot** is a local-first, event-driven **Next.js 16 + React 19 + TypeScript + SQLite** trading research and decision-support desk for **XAUUSD (Gold)** and **BTCUSD (Bitcoin)**.

- **Core design:** A **4-Layer Human-Desk Architecture** that fetches real `1m` market data from Finage REST (or deterministic synthetic demo candles), streams closed bars into a pure TypeScript engine, simulates fills/exits with strict causal physics, stores trade dossiers in SQLite, and presents an approval/veto inbox with live risk guardrails.
- **No auto-trading execution:** The app generates trade dossiers, audits historical/paper performance, logs human veto decisions (`APPROVED` / `VETOED` / `PENDING`), and reconciles real broker fills imported via CSV or manual entry.
- **Pure core invariant:** Everything inside `src/core/` is pure TypeScript — zero `next/*`, `react`, `better-sqlite3`, `ws`, `node:*`, `fetch`, or `process.env` imports.

### Tech Stack (`package.json`)
- **Framework:** Next.js `^16.5.3`, React `^19.2.0`, TypeScript `^5.8.3`
- **Styling:** Tailwind CSS `^4.3.5` (`@tailwindcss/postcss`)
- **Database:** `better-sqlite3` `^13.2.0` (WAL mode, `WITHOUT ROWID` candle cache, streaming `stmt.iterate()`)
- **Charting & Icons:** `lightweight-charts` `^5.4.0`, `lucide-react` `^1.96.0`
- **Streaming / Scripts:** `ws` `^8.18.1`, `tsx` `^4.23.16`
- **Node Engine:** `>=20.9.0`

---

## 2. Environment Variables (`.env.example`)

| Variable | Purpose |
| :--- | :--- |
| `FINAGE_API_KEY` | Finage REST/WS API key (server-side only; never exposed to browser). If unset and no local cache exists, app falls back to deterministic demo candles. |
| `FINAGE_WS_FOREX_URL` | Optional Finage forex WebSocket endpoint (for `src/data/finage-ws.ts`). |
| `FINAGE_WS_CRYPTO_URL` | Optional Finage crypto WebSocket endpoint (for `src/data/finage-ws.ts`). |
| `DESK_SQLITE_PATH` | Optional override for SQLite database path. |
| `ACCOUNT_EQUITY_USD` | Account size used for lot/risk sizing in backtests & dossiers. |
| `SCALP_RISK_PCT` | Per-trade risk % for `SCALP` mode. |
| `SWING_RISK_PCT` | Per-trade risk % for `SWING` mode. |
| `TELEGRAM_BOT_TOKEN` | Optional Telegram bot token for notifications/webhook. |
| `TELEGRAM_CHAT_ID` | Optional Telegram chat ID destination. |
| `TELEGRAM_WEBHOOK_SECRET` | Secret token validating `POST /api/telegram/webhook`. |

---

## 3. Complete Repository Structure & File Directory

### Root Files
| File / Folder | Role |
| :--- | :--- |
| `package.json` | Dependencies and all npm scripts (`dev`, `build`, `lint`, `verify`, ablation CLIs). |
| `next.config.ts` | Next.js configuration. |
| `tsconfig.json` | TypeScript compiler configuration. |
| `postcss.config.mjs` | Tailwind v4 PostCSS config. |
| `AGENTS.md` | Auto-generated Next.js 16 agent rules marker. |
| `README.md` | Project overview & quickstart instructions. |
| `.env.example` | Required/optional env var keys (no secrets). |
| `data/` | Local SQLite DB(s), Finage `.jsonl.gz` archives, audit checkpoints, news blackout JSON. |
| `docs/` | All generated markdown reports, audits, and this master guide. |
| `scripts/verify-system.ts` | End-to-end system verification runner (`npm run verify`). |
| `tests/` | 12 unit/integration test files covering Phases 1–5, burst filter, UI helpers, V4.2–V5.1. |

### `src/app/` (Pages & App Shell)
| File | Role |
| :--- | :--- |
| `src/app/layout.tsx` | Root HTML layout & metadata. |
| `src/app/globals.css` | Tailwind CSS v4 global stylesheet. |
| `src/app/page.tsx` | Main page rendering `DeskDashboard`. |
| `src/app/loading.tsx` | Route loading fallback. |
| `src/app/error.tsx` | Route error boundary. |

### `src/app/api/` (All 16 API Routes)
| Route | Methods / Purpose |
| :--- | :--- |
| `/api/analyze` | Primary analysis endpoint. Validates `instrument`, `mode`, `days`/`startDate`–`endDate`, `source`, `forceRefresh`, `scalpVariant`, `costPreset`, `enableMacroNewsBlackout`, `maxDailyTrades`, `autoApprovePolicy`. Runs `deskRuntime.analyze()`, strips heavy `candidates`/`signalPhysics`, calls `purgeTransientHeap()` in `finally`. |
| `/api/desk-scan` | Scans all 4 `(instrument, mode)` profiles together via `deskRuntime.deskScan()`. *(Known bug: currently drops `scalpVariant`, `costPreset`, `enableMacroNewsBlackout`, `maxDailyTrades`.)* |
| `/api/candles` | Returns cached timeframe candles, EMA series, and engine snapshot from runtime memory (zero Finage calls). |
| `/api/status` | Returns runtime health, heap MB, cached instrument bar counts, local archive info, and SQLite journal stats (including `mtdPnlR` / `mtdLadderTier`). |
| `/api/dossiers` | Lists persisted trade dossiers, simulated outcomes, and journal stats. |
| `/api/dossiers/[id]/decision` | Saves human `APPROVED` / `VETOED` decision via `store.updateDecisionLocked()`. Returns **HTTP `409`** if already settled or `nowMs >= sim_exit_time`. |
| `/api/dossiers/[id]/outcome` | Logs manual paper trade outcome (`WIN`/`LOSS`/`BREAKEVEN`, `realizedR`). |
| `/api/dossiers/auto-triage` | Applies `AutoApprovePolicy` to pending dossiers in SQLite. |
| `/api/dossiers/cleanup` | Cleans stale dossiers outside active run (`KEEP_RUN_SIGNALS`), clears all dossiers (`CLEAR_ALL_DOSSIERS`), or resets dossiers + candle cache (`FULL_RESET`). |
| `/api/report` | Generates downloadable deep report (`md`, `json`, or `csv`) for an `(instrument, mode)` run. |
| `/api/report/download` | Alternate report download route. |
| `/api/backtest` | Stage 1 fast in-memory backtester (`runFastBacktest`). Reads local `.jsonl.gz` archive if present, else synthetic demo. *(Known mismatch: ignores UI Phase 3/5 preset selectors.)* |
| `/api/archive/download` | Triggers background download of historical Finage `.jsonl.gz` archive (`src/server/archive-job.ts`). |
| `/api/reconcile/fills` | Phase 4 live broker fill reconciliation (`GET`/`POST`/`DELETE`) backed by SQLite `live_fills` table. Accepts CSV import or manual fill form. |
| `/api/shadow-reconcile` | Legacy MT5 shadow fill reconciliation endpoint (`mt5_shadow_fills`). |
| `/api/telegram/webhook` | Incoming Telegram webhook handler (validated with `TELEGRAM_WEBHOOK_SECRET`). |

### `src/components/` (6 React UI Components)
| File | Role |
| :--- | :--- |
| `DeskDashboard.tsx` | Main trading desk workspace (~3,055 lines): sticky Guardrails Bar (`News Guard`, `MTD`, `Risk x`, `Mem Purge ON`), strategy/cost/news/cap controls, `Fetch & Analyze`, `Scan Full Desk`, run metrics (`All` vs `Approved` vs `Risk-Weighted`), cleanup/reset controls, report downloads, and layout hosting chart/inbox/panels. Default UI state: `V4_5_COMPOUNDER`, `RAW_ECN`, `enableMacroNewsBlackout: true`, `maxDailyTrades: 4`, `AUTO_A_PLUS_PLUS_HIGH_ATR`, `markersFilter: "APPROVED_ONLY"`. |
| `PriceChart.tsx` | `lightweight-charts` v5 candlestick chart with EMA20/EMA50 overlays, SL/TP/Entry price lines, clickable signal markers (compact mode on mobile/zoom-out), and `ResizeObserver` cleanup. |
| `DossierInbox.tsx` | Filterable trade signal inbox showing Grade (`A+`/`A`/`B`), `riskTier`, playbook ID, conviction breakdown, and `Approve`/`Veto`/outcome controls. |
| `TradeThesisCard.tsx` | Detailed human-readable thesis view for the selected trade dossier. |
| `BacktestPanel.tsx` | UI for Stage 1 Fast Backtester (`/api/backtest`) with equity curve SVG, cost multiplier, archive status badge, and trade log toggle. |
| `ShadowReconcilePanel.tsx` | UI for Phase 4 live fill reconciliation (`/api/reconcile/fills`): CSV upload/paste, manual broker fill entry, drift verdict badge (`ON_MODEL` / `WARN_DRIFT` / `SAMPLE_SMALL`), and fill list with delete. |

### `src/server/` (Orchestration & Background Jobs)
| File | Role |
| :--- | :--- |
| `runtime.ts` | Singleton `OnDemandDeskRuntime` (stored on `globalThis`). Handles input validation, Finage streaming fetch (`streamToStoreOnly: true`), demo fallback, `analyzeStreamedCandlesStartToEnd`, dossier/physics persistence, auto-triage, `computePortfolioSummary` + `computeWeightedPortfolioSummary`, `purgeTransientHeap()` (`store.shrinkMemory()`), `deskScan()`, and 4-key in-memory cache (`candlesByTf`, `emaByTf`, `signals`, `candidates`, `signalPhysics`). |
| `archive-job.ts` | Background historical `.jsonl.gz` archive downloader with bounded `setTimeout` pacing delays. |

### `src/db/` (SQLite Storage Layer)
| File | Role |
| :--- | :--- |
| `store.ts` | Manages SQLite schema, WAL mode, `shrinkMemory()`, `upsertCandles`, streaming `iterateCandlesInRange`, dossier CRUD, `updateDecisionLocked` (pre-exit HTTP 409 lock), `applyAutoTriage`, `getHumanVetoScorecard`, `getMtdPnlSummary`, `pruneProfileDossiersOutsideRun`, `mt5_shadow_fills`, and `live_fills`. |

### `src/data/` (Data Connectors & Synthetic Generator)
| File | Role |
| :--- | :--- |
| `finage-rest.ts` | Dynamic 5-day chunk planner (`buildDynamicFinageChunks`), retry with exponential backoff (max 3 attempts; non-retryable on 400/401/403/404), gap-aware cache reuse, `streamToStoreOnly` chunk flushing, and canonical `1m` merge/dedup. |
| `finage-ws.ts` | Optional WebSocket client helper for live Finage ticks (not wired to React UI polling). |
| `demo-generator.ts` | Deterministic synthetic `1m` OHLCV generator for offline/demo runs without a Finage key. |
| `pilot-loader.ts` | Helper for loading pilot/local dataset files. |

### `src/lib/` & `src/notify/`
| File | Role |
| :--- | :--- |
| `src/lib/env.ts` | Typed environment config readers (`getRiskEnvConfig`, etc.). |
| `src/lib/archives.ts` | Local `.jsonl.gz` archive inspection helpers. |
| `src/lib/news.ts` | Loader for `data/news-blackouts.json` (used when legacy `enableNewsBlackout` is set). |
| `src/lib/desk-run-utils.ts` | Pure UI/state helpers (`profileRunKey`, `replaceProfileDossiers`, `mergeDossiersById`, `collectActiveRunKeepIds`). |
| `src/lib/desk-run-utils.test.ts` | Unit tests for `desk-run-utils.ts`. |
| `src/notify/telegram.ts` | Telegram Bot API notification sender. |

### `src/core/` (All 34 Pure Core Modules + `strategies/`)
Zero Node/Next/React/SQLite/env imports allowed.

**Engine & Pipeline**
| File | Role |
| :--- | :--- |
| `types.ts` | Central TypeScript contracts: `Candle`, `Timeframe`, `Instrument`, `TradingMode`, `TradeDossier`, `CandidateAuditRecord`, `StrategyExperimentConfig`, `CostModel`, `DEFAULT_COSTS`, `XAU_COST_PRESETS`, `resolveCostModelForPreset`, `AutoApprovePolicy`, `ScalpModel`. |
| `ring-buffer.ts` | `MtfRingAggregator`: strictly closed-bar aggregation from `1m` → `5m`/`15m`/`1h`/`4h`/`1d`. Guarantees zero lookahead (never emits unclosed HTF bars). |
| `engine.ts` | `StrategyEngine`: coordinates Layer 1 (regime/session/news), Layer 2 (magnets/VWAP/ADR/sweep state), Layer 3 (routes to V4 / V4.1 / V5 / High-WR / legacy sweep engine), and Layer 4 (`DeskPsychologyTracker` + dossier emission). |
| `range-analyzer.ts` | Core bar-by-bar simulator (`analyzeStreamedCandlesStartToEnd` & `analyzeMergedCandlesStartToEnd`): streams `1m` bars, manages pending orders (`MARKET_NEXT_OPEN` / `LIMIT`), active trade physics, forced flats, overlap tracking (`SKIPPED_WHILE_BUSY`), counterfactual `standaloneOutcome` simulation (3-day / `4,320`-bar cap), and chart window slicing (`1m` capped at `1,500`, HTF uncapped for eval window). |
| `sim-helpers.ts` | Pure physics & stats: `evaluateActiveBarPhysics` (SL before TP, adverse gap fills, TP1→BE at bar end), `getNewYorkLocalTime` & `checkForcedFlatExit` (DST-exact `America/New_York` Fri 15:30 ET / daily 16:30 ET flatting), `computeWilson95`, `computeMaxDrawdownR`, `countMissingEligibleBetween`. |
| `backtest-runner.ts` | Fast in-memory backtester used by `/api/backtest` and `src/cli/backtest.ts`. |
| `report-builder.ts` | Builds deep audit reports in Markdown, JSON, and CSV (includes burst audit, veto scorecard, weighted summary). |
| `production-profiles.ts` | Registry of frozen production profiles (`PRODUCTION_PROFILES`) plus opt-in Phase 1/2/3 presets (`OPT_IN_PHASE1_PROFILES`, `OPT_IN_PHASE2_PROFILES`, `OPT_IN_PHASE3_PROFILES`) and `resolveScalpProfile()`. |
| `validation-splits.ts` | Shared walk-forward / DEV / OOS split definitions and `WARMUP_DAYS_BY_MODE`. |

**Strategy & Signal Engines**
| File | Role |
| :--- | :--- |
| `v4-playbook-engine.ts` | **Primary production router** (`V4_MULTI_PLAYBOOK_5M`, `V4_MULTI_PLAYBOOK_15M`, `V4_5_COMPOUNDER`, `V4_5_ALL_WEATHER`, etc.). Contains Layer 1 `classifyExecutionRegime`, `TREND_VALUE_PULLBACK` (P1), `SESSION_BOS_CONTINUATION` (P2), `P2_SESSION_BOS_RETEST`, `RANGE_SWEEP_REVERSION` (P3), `hardOpposingWallDistNetR`, `signalGateReferenceCostPreset` cost decoupling, stop floor checks, `wideStopLimitRecovery`, `wideBarLimitRetracePct`, and `disableP1Wick`. |
| `v4-1-engine.ts` | Alternate V4.1 multi-playbook engine (experimental). |
| `v5-micro-engine.ts` | V5 precision micro-scalp engine (`V5PoiTracker`, experimental). |
| `high-wr-engine.ts` | Earlier 15m high-win-rate engine (retained for parity/ablations). |
| `scalp-v2.ts` | Earlier Scalp V2 experiment module. |
| `sweep-trigger.ts` | Legacy external sweep trigger engine. |
| `strategies/sim-utils.ts` | Closed-bar resampling and strategy simulation helpers. |
| `strategies/gautam-sweep.ts` | Isolated Gautam Jha PDH/PDL sweep reversal module (`GAUTAM_SWEEP_STATUS = "RESEARCH_EXPERIMENTAL"`). |
| `strategies/gautam-turning-point.ts` | Companion turning-point variant research module. |
| `strategies/research/stockguru-bb-rsi.ts` | Isolated StockGuru Bollinger Bands + RSI `5m` research module. |

**Risk, Conviction, Market Context & Guardrails**
| File | Role |
| :--- | :--- |
| `indicators.ts` | EMA, ATR, rolling ADR10, candle geometry helpers. |
| `structure.ts` | Market bias, dealing range, structure/displacement helpers. |
| `magnets.ts` | `MagnetMap`: tracks PDH/PDL, session highs/lows (Asia/London/NY), H4/D1 magnets, mitigation & retirement. |
| `vwap.ts` | `SessionVwapTracker`: session VWAP and deviation bands. |
| `regime.ts` & `regime-gate.ts` | Session classification, XAU market-closed detection (`isXauMarketClosedUtc`), ATR ratio volatility gate, weekend/rollover checks. |
| `htfTide.ts` | Optional higher-timeframe tide filter. |
| `divergence.ts` | Intermarket/momentum divergence helpers. |
| `participation.ts` | Volume/bar-participation quality checks. |
| `lbma-guard.ts` | Optional LBMA fix window guard. |
| `news-blackout.ts` | External JSON event blackout checker (`data/news-blackouts.json`). |
| `macro-calendar.ts` | Built-in pure US macro news blackout calendar: **32 official 2026 events** (NFP, CPI, FOMC; `-20m/+20m` standard, `-20m/+60m` FOMC) + **5 Jan 2027 events** (NFP Jan 8, CPI Jan 13, MLK Jr. Day Jan 18, FOMC Jan 27, GDP/PCE Jan 28). |
| `conviction.ts` | Conviction scorer & grade assignment (`A+` / `A` / `B`), including `allowHighAtrExpansion` (`1.65 < atrVal <= 2.2`, `finalScore >= 80`, `CALM`). |
| `psychology-guard.ts` | `DeskPsychologyTracker`: tilt lock (2 consecutive losses), daily max loss (`2.0R`), daily trade cap (`2/3/4`), daily profit stop (`4.0R` scalp / `3.5R` swing), post-loss cooldown (`45m`), post-win cooldown (`15m`), ADR exhaustion, EMA20 extension, Friday cutoff. |
| `burst-filter.ts` | Adaptive burst filter auditing missed winners vs avoided losers. |
| `portfolio-risk.ts` | `classifyTradeRiskTier` (`HIGH_VOL_A_PLUS`, etc.), `isDossierAdmittedByPolicy`, `computePortfolioSummary`, `computeWeightedPortfolioSummary`, and `MtdDrawdownLadder` (UTC exit month, hysteresis: drops to `0.75x`/`0.50x`/`0.25x` in drawdown, recovers to `1.0x` only above `-2.0R`). |
| `trade-thesis.ts` | Converts dossiers into structured `TradeThesisModel` cards for the UI. |
| `phase3-stats.ts` | `runDonchian20Breakout1h` benchmark, `runStationaryBlockBootstrap` (10,000 runs, block length `b=5`), and `computeDeflatedSharpeRatio` (`DSR` for `M=1, 25, 100`). |
| `phase4-reconciliation.ts` | Live broker fill CSV parser, exact-ID / `±5m` nearest-match reconciliation (`reconcileLiveFills`), rolling drift summary, and `computeMtdLadderMultiplier`. |

### `src/cli/` (20 Research, Ablation & Utility Scripts)
- **Data / Utility:** `download-history.ts`, `fetch-v51-cache.ts`, `export-features.ts`, `backtest.ts`, `baseline-report.ts`
- **Historical Ablations:** `phase3-ablations.ts`, `ablate-phase4.ts`, `validate-phase5.ts`, `ablate-scalp-v2.ts`, `ablate-high-wr.ts`, `ablate-v4.ts`, `ablate-v42.ts`, `ablate-v43.ts`, `ablate-v44.ts`, `ablate-v5.ts`, `ablate-v51.ts`
- **Current V4.5 Phase 1–5 Ablations:** `ablate-phase1.ts`, `ablate-phase2.ts`, `ablate-phase3.ts` (note: lives here, NOT under `scripts/`), `ablate-phase5.ts`

### `tests/` (12 Test Files + `scripts/verify-system.ts`)
- `burst-filter.test.ts`, `desk-ui-helpers.test.ts`, `v42-pro-desk.test.ts`, `v43-precision.test.ts`, `v44-scalp-master.test.ts`, `v5-upgrade.test.ts`, `v51-gautam-stockguru.test.ts`
- `phase1-accuracy-heap.test.ts`, `phase2-expansion.test.ts`, `phase3-holdout.test.ts`, `phase4-reconciliation.test.ts`, `phase5-launch-polish.test.ts`

---

## 4. End-to-End Runtime Flow

```text
[DeskDashboard.tsx] (V4_5_COMPOUNDER | RAW_ECN | News Guard ON | Cap 4/day | A+ & High-ATR)
        │
        ▼ POST /api/analyze  (aborts previous in-flight request)
[src/app/api/analyze/route.ts]  (validates inputs, finally: purgeTransientHeap)
        │
        ▼
[src/server/runtime.ts → OnDemandDeskRuntime.analyze()]
  1. purgeTransientHeap()
  2. Warmup window: 24d SCALP / 10d SWING
  3. fetchMergedFinageRange(..., streamToStoreOnly: true) -> store.upsertCandles()
     (or demoBarsForRun if no key / DEMO source)
  4. Resolve profile via resolveScalpProfile() + merge enableMacroNewsBlackout & maxDailyTrades
  5. analyzeStreamedCandlesStartToEnd() [SQLite stmt.iterate() in try/finally]
        │
        ▼
[src/core/engine.ts → StrategyEngine.onClosed1mCandle()]
  - MtfRingAggregator (strictly closed 5m/15m/1h/4h/1d bars — zero lookahead)
  - Layer 1: classifyExecutionRegime() on every closed 1m bar (session, ATR, US macro news)
  - Layer 2: MagnetMap updates, SessionVWAP, rolling ADR10, daily level sweep counts
  - Layer 3: evaluateV4MultiPlaybookSetup() on closed trigger TF (5m SCALP / 15m SWING)
  - Layer 4: conviction.ts grading + DeskPsychologyTracker gating + dossier emission
        │
        ▼
[src/core/range-analyzer.ts] (conservative bar-by-bar physics)
  - MARKET_NEXT_OPEN / LIMIT fills + adverse entryEmbeddedCost
  - Forced flats (DST-exact Fri 15:30 ET, daily 16:30 ET)
  - SL checked strictly before TP1/TP (gap-through-SL fills at adverse open)
  - TP1 moves SL to BE starting on next 1m bar
  - Counterfactual standaloneOutcome simulation (max 4,320 bars = 3 trading days)
        │
        ▼
[src/db/store.ts]
  - Prune stale unlogged dossiers outside run (when cleanOldRecords !== false)
  - Save dossiers & simulated physics
  - store.applyAutoTriage()
  - Compute portfolioSummary, approvedPortfolioSummary, weightedApprovedSummary
  - Cache run in 4-key globalThis map, strip heavy arrays from JSON, purgeTransientHeap()
```

---

## 5. SQLite Database Schema (`src/db/store.ts`)

| Table | Primary Key / Indexes | Purpose |
| :--- | :--- | :--- |
| `candles_cache` (`WITHOUT ROWID`) | `PK (instrument, time)` | Cached `1m` OHLCV bars (`time` = bar OPEN Unix ms UTC). |
| `dossiers` | `PK (id)`, `idx_dossiers_created`, `idx_dossiers_decision_outcome` | Trade dossiers with `decision` (`PENDING`/`APPROVED`/`VETOED`), `decision_note`, `decided_at`, manual `outcome`/`realized_r`, `payload_json`, plus migrated simulation columns (`sim_status`, `sim_net_r`, `sim_fill_time`, `sim_exit_time`, `sim_fill_price`, `sim_exit_price`, `sim_mfe_r`, `sim_mae_r`, `sim_bars_held`, `sim_overlap_skipped`, `sim_note`). |
| `mt5_shadow_fills` | `PK (id)`, `idx_mt5_shadow_fill_time` | Legacy MT5 shadow reconciliation fills. |
| `live_fills` | `PK (id)`, `idx_live_fills_time` | Phase 4 imported broker fills (`status`, `fill_time`, `exit_time`, `broker_fill_price`, `broker_exit_price`, spread/commission/swap/slippage USD, `broker_net_r`, `lot_size`, `notes`). |

---

## 6. Cost Models & Strategy Profiles

### XAUUSD Cost Presets (`src/core/types.ts:815–833`)
| Preset | Spread | Commission | Slippage (×2 sides) | Round-Trip Cost |
| :--- | :---: | :---: | :---: | :---: |
| **`RAW_ECN`** | `$0.14` | `$0.07` | `$0.04` (`$0.02`/side) | **`$0.25/oz`** |
| **`MODERATE_LIVE`** | `$0.23` | `$0.07` | `$0.10` (`$0.05`/side) | **`$0.40/oz`** |
| **`FINAGE_STRESS`** (`DEFAULT_COSTS`) | `$0.30` | `$0.07` | `$0.20` (`$0.10`/side) | **`$0.57/oz`** |

For `BTCUSD`, `resolveCostModelForPreset()` scales `DEFAULT_COSTS.BTCUSD` (`$12` spread, `0.06%` taker / `0.02%` maker, `0.03%` slippage/side) by `0.5x` (`RAW_ECN`), `0.75x` (`MODERATE_LIVE`), or `1.0x` (`FINAGE_STRESS`).

### Production & Opt-In Profiles (`src/core/production-profiles.ts`)
| Profile | Status | Key Settings |
| :--- | :--- | :--- |
| **`XAUUSD:SCALP` (`V4_MULTI_PLAYBOOK_5M`)** | `V4_VALIDATED` (frozen baseline) | `P1 + P3`, `MARKET_NEXT_OPEN`, `1.25R` target, `minBarCompleteness: 0.80`, soft magnet warning, Psychology v4. |
| **`XAUUSD:SWING` (`V4_MULTI_PLAYBOOK_15M`)** | `CAUTIOUS_PAPER` | `P3`, `HYBRID_CHASE_CAP`, `1.60R` target. |
| **`BTCUSD:SCALP`** | `EXPERIMENTAL_PAPER` | `P1 + P2`, `HYBRID_CHASE_CAP`, `1.35R` target. |
| **`BTCUSD:SWING`** | `EXPERIMENTAL_PAPER` | `P2`, `MARKET_NEXT_OPEN`, `1.50R` target. |
| **`V4_5_PHASE1_ACCURACY`** | Opt-in (`promotionCriteriaPassed`) | Baseline + `hardOpposingWallDistNetR: 0.25` + `signalGateReferenceCostPreset: "FINAGE_STRESS"`. |
| **`V4_5_PHASE1_A_PLUS_ONLY`** | Opt-in (`promotionCriteriaPassed`) | Phase 1 Accuracy + `AUTO_A_PLUS_ONLY`. |
| **`V4_5_COMPOUNDER`** *(UI default)* | `V4_VALIDATED` (Phase 3 winner) | Phase 1 + `AUTO_A_PLUS_PLUS_HIGH_ATR` + `dstRolloverFlatEt: true` + `useEntryDayKeyRisk: true` + `mtdSoftLadder: true` + `allowHighAtrExpansion: true` + `highVolAtrRiskMult: 0.75`. |
| **`V4_5_ALL_WEATHER`** | `RETIRED_OVERFIT_HOLDOUT` | Same as `COMPOUNDER` + `highVolMinStopPctOfPrice: 0.0018` (failed blind May–Aug holdout). |
| **`SWING_V5_RECOVERED`** | `RETIRED_RESEARCH_ONLY` | Failed Phase 2 (`-12.81R` @ `$0.57`+swap). |
| **`gautam-sweep.ts`** | `RESEARCH_EXPERIMENTAL` | Isolated Gautam PDH/PDL sweep study (not active in core desk). |

---

## 7. Verified 2026 Performance Summary (Phase 3 Blind Holdout & Phase 5 Audit)

### Phase 3 — Full 12-Month 2026 (`Jan–Dec`, Ex-Outage `>60m`, `src/cli/ablate-phase3.ts`)
| Profile | Cost | Trades | WR% | Net R | PF | MaxDD R | Calmar | Pos/Red Mo | `P(Exp<=0)` | `DSR (M=25 / 100)` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`V4_5_COMPOUNDER`** | `$0.25` | `430` | `49.3%` | **`+61.61R`** | **`1.32`** | **`15.65R`** | **`3.94`** | **`9/3`** | **`0.35%`** | **`0.781 / 0.594`** |
| `V4_5_COMPOUNDER` | `$0.57` | `433` | `49.2%` | `+40.34R` | `1.21` | `19.02R` | `2.12` | `9/3` | `2.77%` | `0.463 / 0.265` |
| `V4_MULTI_PLAYBOOK_5M` | `$0.25` | `589` | `48.6%` | `+51.90R` | `1.17` | `24.15R` | `2.15` | `8/4` | `2.45%` | `0.462 / 0.264` |
| `V4_5_ALL_WEATHER` | `$0.25` | `211` | `49.8%` | `+27.65R` | `1.28` | `13.82R` | `2.00` | `10/2` | `4.21%` | `0.400 / 0.215` |
| `1H_DONCHIAN_20` (benchmark) | `$0.25` | `308` | `35.1%` | `+15.96R` | `1.08` | `19.00R` | `0.84` | `6/6` | `24.69%` | `0.084 / 0.028` |

*Blind `May–Aug 2026` holdout (`$0.25`):* `V4_5_COMPOUNDER` **`+1.14R`** (`PF 1.02`) vs `V4_5_ALL_WEATHER` **`-6.96R`** (`PF 0.79`, retired as overfit — its `0.18%` stop floor fired on `94.1%–100.0%` of dev bars).

### Phase 5 — Daily Cap & Macro News Blackout Counterfactual (`RAW_ECN $0.25/oz`, `docs/PHASE5_LAUNCH_POLISH_REPORT.md`)
| Variant | Trades | Tr/Day | WR% | Weighted Net R | PF | MaxDD R | Calmar | Pos/Red Mo |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `BASE_CAP4_NEWS_OFF` | `430` | `1.67` | `49.3%` | `+61.61R` | `1.32` | `15.65R` | `3.94` | `9/3` |
| `CAP4_NEWS_ON` | `428` | `1.67` | `49.5%` | `+63.61R` | `1.34` | `15.65R` | `4.06` | `9/3` |
| **`CAP3_NEWS_ON`** | `418` | `1.63` | **`50.0%`** | **`+65.50R`** | **`1.36`** | **`13.98R`** | **`4.69`** | `9/3` |
| `CAP2_NEWS_ON` | `359` | `1.40` | `49.3%` | `+51.07R` | `1.31` | `14.40R` | `3.55` | `9/3` |

*(Counterfactual over frozen 430-trade checkpoint without downstream slot-backfill; `NEWS_CPI` blocked 2 losers `-2.00R`, `CAP_3` blocked 10 trades `3W/7L -3.14R`.)*

---

## 8. Causal Integrity & Simulator Physics Guarantees (Verified)

1. **Zero HTF Lookahead:** `MtfRingAggregator` (`src/core/ring-buffer.ts:107–194`) only emits a candle after the bucket closes or a newer bucket begins (`missingFinalMinute: true`).
2. **Conservative Fills:** Next-open market fills embed adverse spread/commission/slippage. Gaps past SL/TP or `adverseGap > 0.35 * triggerAtr` are rejected.
3. **SL-Before-TP Tie-Breaking:** `evaluateActiveBarPhysics` (`src/core/sim-helpers.ts:399–699`) always checks forced flats and SL before TP1/TP; gap-through-SL fills at adverse `bar.open`. TP1 moves SL to BE at bar end (effective next `1m` bar).
4. **DST-Exact Rollover Flatting:** Uses `Intl.DateTimeFormat("America/New_York", { hourCycle: "h23" })` — Friday `>= 15:30 ET` (`WEEKEND_FLAT`), Mon–Thu `16:30–17:59 ET` (`ROLLOVER_FLAT`).
5. **Streaming Heap Discipline:** `streamToStoreOnly: true` + `stmt.iterate()` wrapped in `try/finally` + `store.shrinkMemory()` (`purgeTransientHeap()`).
6. **Bounded Loops & No Polling Leaks:** Zero WebSockets; both `DeskDashboard.tsx` intervals are cleaned up properly; Finage retry loop caps at 3 attempts.

---

## 9. Known Bugs & Mismatches (From Read-Only Code Reality Audit)

Full line-by-line report: `docs/CODE_REALITY_AUDIT.md`.

### `HIGH` (Fix Before Live Jan 4, 2027 Forward Test)
1. **Unapproved `PENDING` (Grade A/B) trades mutate live risk state** (`src/core/range-analyzer.ts:978, 1031–1046, 1122–1187`, `src/cli/ablate-phase3.ts:401`): `autoApprovePolicy` is applied post-simulation, so trades you never take still increment `tradesToday`, `dailyPnlR`, `consecutiveLosses` (tilt lock), cooldowns, `magnetLossStreaks`, `burstFilter`, and mark later `A+` signals as `SKIPPED_WHILE_BUSY`.
2. **`Scan Full Desk` silently drops Phase 3/5 settings** (`DeskDashboard.tsx:620–633`, `src/app/api/desk-scan/route.ts:13–21, 97–105`, `src/server/runtime.ts:752–799`): runs frozen `V4_MULTI_PLAYBOOK_5M`, `$0.57`, News Guard OFF, and Cap 4/day.

### `MEDIUM`
3. **Sticky Guardrails Bar `MTD` & `Risk` multiplier disagrees with `MtdDrawdownLadder`** (`src/db/store.ts:897–933` vs `src/core/portfolio-risk.ts:251–293`): raw unweighted R, ET `created_at` month, and no hysteresis.
4. **Markdown report header hardcodes `DEFAULT_COSTS`** even when `RAW_ECN` (`$0.25`) is active (`src/core/report-builder.ts:897`).
5. **Minor cost-decoupling leak in `wideStopLimitRecovery`** (`src/core/v4-playbook-engine.ts:1339–1362`): uses active `costs` instead of `gateCostModel` (inactive in `COMPOUNDER`).
6. **Shadow reconcile half-spread double-count risk & silent `listDossiers(1000)` cap** (`src/core/phase4-reconciliation.ts:450–468`, `src/app/api/reconcile/fills/route.ts:17`).
7. **Stage 1 Fast Backtester ignores UI model/cost/news/cap selections** (`src/app/api/backtest/route.ts:69–80`).
8. **Uncapped HTF arrays (`5m`–`1d`) retained in 4-key runtime cache** (`src/server/runtime.ts:307`, `src/core/range-analyzer.ts:255–260`).

### `LOW`
9. Historical auto-triage stamps wall-clock `decidedAt` (`src/db/store.ts:467, 521–597`).
10. Legacy SQLite rows keep old `riskTier: "OTHER"` (`src/core/portfolio-risk.ts:18–20`); new runs are fixed (`v4-playbook-engine.ts:2117`).
11. Overnight closes skip daily loss/tilt counters when `useEntryDayKeyRisk: true` (`src/core/psychology-guard.ts:118–142`).
12. `enableMacroNewsBlackout` intentionally skips `BTCUSD` (`src/core/v4-playbook-engine.ts:236–259`).
13. `cleanOldRecords` defaults to `true` on `/api/analyze`, pruning older unlogged dossiers (`src/server/runtime.ts:602–606`).

---

## 10. Common Commands (`package.json`)

```bash
npm run dev              # Start Next.js dev server on port 3000
npm run lint             # TypeScript typecheck (tsc --noEmit)
npm run check            # Typecheck + production build
npm run verify           # Run full system verification suite (scripts/verify-system.ts)
npm run backtest:demo    # Fast CLI backtest on synthetic demo data
npm run ablate:phase1    # Phase 1 accuracy + heap ablation
npm run ablate:phase2    # Phase 2 expansion ablation
npm run ablate:phase3    # Phase 3 cost-decoupling + blind May–Aug holdout
npm run ablate:phase5    # Phase 5 daily cap + macro news blackout audit
```

---

## 11. Other Documentation Files in `docs/`

| File | Contents |
| :--- | :--- |
| `docs/COMPLETE_CODEBASE_GUIDE.md` | **This master single-file reference.** |
| `docs/CODE_REALITY_AUDIT.md` | Line-by-line read-only audit with exact `file:line` citations. |
| `docs/PHASE1_ACCURACY_REPORT.md` | Phase 1 accuracy levers & memory purge report. |
| `docs/PHASE2_EXPANSION_REPORT.md` | Phase 2 expansion & retirement report. |
| `docs/PHASE3_BLIND_HOLDOUT_REPORT.md` | Blind May–Aug 2026 holdout, bootstrap & DSR report. |
| `docs/PHASE5_LAUNCH_POLISH_REPORT.md` | Daily cap (`2/3/4`) & macro news blackout counterfactual report. |
| `docs/COMPLETE_SYSTEM_AND_LOSS_ANALYSIS.md` | Historical system architecture & loss analysis. |
| `docs/V4_2_*`, `V4_3_*`, `V4_4_*`, `V5_1_*` | Earlier phase ablation & strategy reports. |
