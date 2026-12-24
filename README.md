# Finage Desk — 4-Layer Trading Co-Pilot (Next.js 16)

A lean, event-driven trading co-pilot for **Gold (`XAUUSD`)** and **Bitcoin (`BTCUSD`)** built in **Next.js 16 (App Router + TypeScript + Tailwind CSS v4)** around the **Finage API**.

It replaces heavy multi-module state persistence with one **100% pure in-memory strategy core** (`src/core/`) shared identically between a fast offline backtester and a live co-pilot dashboard.

---

## Architecture Overview

1. **Layer 1 — Market Clock & Regime Gate (`src/core/regime-gate.ts`)**
   - Blocks `XAUUSD` outside London Open (`07:00–10:30 UTC`) and NY Overlap (`12:30–16:30 UTC`).
   - Blocks high-impact USD macro news (`+/- 30 min` around actual decision time, shared across live & backtest via `data/news-blackouts.json`).
   - Blocks dead chop (`ATR ratio < 0.72`, `1.10` BTC weekends) and news panic spikes (`ATR ratio > 2.85`).
2. **Layer 2 — Narrative & Magnet Map (`src/core/magnets.ts`)**
   - Tracks at most **6 active obvious liquidity pools**: `PDH/PDL`, `ASIA_HIGH/LOW` (finalized sharp at `07:00 UTC`), `LONDON_HIGH/LOW` (finalized sharp at `13:00 UTC`), and latest causal alternating `4H` swings (`p+2` confirmation).
   - Automatically retires magnets decisively closed beyond `1.0 setup ATR`.
3. **Layer 3 — Single Trigger & Net Cost Math (`src/core/sweep-trigger.ts`)**
   - **Scalp Profile:** Context `4h/1h` → Setup `15m` → Trigger `5m` (min Net R:R `1:1.8`)
   - **Swing Profile:** Context `1d/4h` → Setup `1h` → Trigger `15m` (min Net R:R `1:2.0`)
   - Strict zero-gap setup & confirmation integrity, pre-sweep micro-structure shift detection, timestamp-based slot expiry (gaps never extend expiry), and dynamic cost deduction (`XAUUSD` fixed + `BTCUSD` percentage fees/slippage).
4. **Layer 4 — Human Veto Desk (`src/components/DossierInbox.tsx` + `src/notify/telegram.ts`)**
   - Pushes A+ Trade Dossiers to the Next.js chart UI (SSE) and optional HTML-formatted Telegram bot with inline Approve/Veto buttons that stamp the outcome cleanly after tap.
   - Persists rolling 14-day candles, dossiers, and full-table SQLite journal stats (`< 10 MB`).

---

## Requirements

- **Node.js `>= 20.9.0`** (required for Next.js 16)

## Quick Start (Zero API Key Needed for Demo)

```bash
npm install
npm run typecheck
npm run backtest:demo
npm run dev
```

Open `http://localhost:3000`. Without `FINAGE_API_KEY`, the app boots in **Demo Simulation Mode** with realistic Gold & Bitcoin candles so you can test the chart, magnets, Human Veto inbox, and fast backtester immediately.

---

## Stage 1: Real 2-Year Finage Backtest (Run Before Live Trading)

1. Copy `.env.example` to `.env.local` and set `FINAGE_API_KEY` (and optional `ACCOUNT_EQUITY_USD`, `SCALP_RISK_PCT`, `SWING_RISK_PCT`). Both Next.js and CLI scripts read `.env.local` automatically.
2. Download 2 years of canonical closed 1-minute candles **once** (resume-safe, 3x retry, atomic write):
   ```bash
   npm run download:history
   ```
   Saves `data/xauusd_1m.jsonl.gz` and `data/btcusd_1m.jsonl.gz` (~20–40 MB total).
3. Run the fast cost-adjusted backtest (67/33 independent In-Sample vs. Out-of-Sample compounding, SL-before-TP, gap-through-stop, and hourly UTC loss autopsy):
   ```bash
   npx tsx src/cli/backtest.ts --instrument=XAUUSD --mode=SCALP --costMult=1.0
   npx tsx src/cli/backtest.ts --instrument=XAUUSD --mode=SCALP --costMult=1.5
   npx tsx src/cli/backtest.ts --instrument=BTCUSD --mode=SCALP --costMult=1.0
   ```

---

## Live Mode with Finage WebSockets & Telegram Veto Bot

Add these to `.env.local`:
```env
FINAGE_API_KEY=your_api_key
FINAGE_WS_FOREX_URL=wss://your-forex-subdomain.finage.ws:port/?token=your_socket_key
FINAGE_WS_CRYPTO_URL=wss://your-crypto-subdomain.finage.ws:port/?token=your_socket_key
TELEGRAM_BOT_TOKEN=optional_bot_token
TELEGRAM_CHAT_ID=optional_chat_id
TELEGRAM_WEBHOOK_SECRET=optional_secret
```

- When WebSocket URLs are set, `FinageLiveAdapter` streams live ticks, flushes completed 1m bars even during quiet tape, and automatically backfills missed minutes via REST on reconnect.
- When WebSocket URLs are omitted while `FINAGE_API_KEY` is present, it falls back cleanly to delta-only 1-minute Finage REST polling.
- Point your Telegram bot webhook to `https://<your-domain>/api/telegram/webhook` with header secret `TELEGRAM_WEBHOOK_SECRET`.
