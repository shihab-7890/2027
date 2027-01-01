import WebSocket from "ws";
import { fetchFinage1mChunk, fetchLiveSpread } from "./finage-rest";
import type { Candle, Instrument } from "../core/types";

export interface LiveFeedCallbacks {
  onClosed1m: (instrument: Instrument, candle: Candle, liveSpread?: number) => void;
  onTick?: (instrument: Instrument, price: number, spread?: number) => void;
  onStatus?: (instrument: Instrument, status: string) => void;
}

interface MinuteBuilder {
  minuteStart: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  latestSpread?: number;
}

/**
 * Dual-Mode Finage Live Adapter:
 *  - Uses WebSockets when FINAGE_WS_FOREX_URL / FINAGE_WS_CRYPTO_URL are configured
 *  - Automatically backfills missed closed 1m bars via REST on WebSocket reconnect
 *  - Flushes completed 1m buckets promptly even if no tick arrives on the next minute
 *  - Automatically falls back to delta-only 1-minute REST polling when only FINAGE_API_KEY is set
 */
export class FinageLiveAdapter {
  private sockets = new Map<Instrument, WebSocket>();
  private builders = new Map<Instrument, MinuteBuilder>();
  private pollTimers = new Map<Instrument, NodeJS.Timeout>();
  private reconnectTimers = new Map<Instrument, NodeJS.Timeout>();
  private lastEmittedTs = new Map<Instrument, number>();
  private inFlightPoll = new Set<Instrument>();
  private hasConnectedOnce = new Set<Instrument>();
  private flushTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    private readonly apiKey: string,
    private readonly wsUrls: Partial<Record<Instrument, string>>,
    private readonly callbacks: LiveFeedCallbacks
  ) {}

  start(instrument: Instrument, initialLastTime = 0): void {
    if (initialLastTime > 0) {
      this.lastEmittedTs.set(instrument, initialLastTime);
    }

    const wsUrl = this.wsUrls[instrument];
    if (wsUrl) {
      this.ensureFlushTimer();
      this.connectWebSocket(instrument, wsUrl, 1000);
    } else if (this.apiKey) {
      this.startRestPolling(instrument);
    } else {
      this.callbacks.onStatus?.(instrument, "NO_API_KEY");
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();
    for (const ws of this.sockets.values()) {
      ws.close();
    }
    this.sockets.clear();
    for (const timer of this.pollTimers.values()) {
      clearInterval(timer);
    }
    this.pollTimers.clear();
  }

  private emitIfNewer(instrument: Instrument, candle: Candle, liveSpread?: number): void {
    const last = this.lastEmittedTs.get(instrument) ?? 0;
    if (candle.time <= last) return;
    this.lastEmittedTs.set(instrument, candle.time);
    this.callbacks.onClosed1m(instrument, candle, liveSpread);
  }

  private ensureFlushTimer(): void {
    if (this.flushTimer) return;
    this.flushTimer = setInterval(() => {
      if (this.stopped) return;
      const now = Date.now();
      for (const [instrument, cur] of this.builders.entries()) {
        // Flush completed 1m bar 2 seconds after minute boundary even during quiet tape
        if (now >= cur.minuteStart + 62_000) {
          this.builders.delete(instrument);
          this.emitIfNewer(
            instrument,
            {
              time: cur.minuteStart,
              open: cur.open,
              high: cur.high,
              low: cur.low,
              close: cur.close,
              volume: cur.volume,
            },
            cur.latestSpread
          );
        }
      }
    }, 2000);
  }

  private async backfillDeltaFromRest(instrument: Instrument): Promise<void> {
    if (!this.apiKey || this.inFlightPoll.has(instrument)) return;
    this.inFlightPoll.add(instrument);
    try {
      const now = Date.now();
      const lastSeen = this.lastEmittedTs.get(instrument) ?? now - 2 * 60 * 60_000;
      const fromDate = new Date(Math.max(0, lastSeen - 120_000)).toISOString().slice(0, 10);
      const today = new Date(now).toISOString().slice(0, 10);

      const [bars, quote] = await Promise.all([
        fetchFinage1mChunk(instrument, fromDate, today, this.apiKey),
        fetchLiveSpread(instrument, this.apiKey),
      ]);

      const currentMinute = Math.floor(Date.now() / 60_000) * 60_000;
      for (const bar of bars) {
        if (bar.time < currentMinute) {
          this.emitIfNewer(instrument, bar, quote?.spread);
        }
      }
    } finally {
      this.inFlightPoll.delete(instrument);
    }
  }

  private connectWebSocket(instrument: Instrument, url: string, backoffMs: number): void {
    if (this.stopped) return;
    this.callbacks.onStatus?.(instrument, "CONNECTING_WS");
    const ws = new WebSocket(url);
    this.sockets.set(instrument, ws);

    let subscribedAfterAck = false;
    const sendSubscribe = () => {
      const symbol = instrument === "XAUUSD" ? "XAU/USD" : "BTCUSD";
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ action: "subscribe", symbols: symbol }));
      }
    };

    ws.on("open", () => {
      const isReconnect = this.hasConnectedOnce.has(instrument);
      this.hasConnectedOnce.add(instrument);
      subscribedAfterAck = false;
      this.callbacks.onStatus?.(instrument, "LIVE_WS");
      sendSubscribe();

      // Backfill any missed closed minutes during disconnect
      if (isReconnect) {
        void this.backfillDeltaFromRest(instrument).catch(() => undefined);
      }
    });

    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as {
          status_code?: number;
          message?: string;
          a?: number | string;
          b?: number | string;
          p?: number | string;
          q?: number | string;
          t?: number | string;
        };

        // Handle Finage adapter status/auth handshake frames cleanly
        if (typeof msg.status_code === "number") {
          if (msg.status_code === 401 || msg.status_code === 403) {
            this.callbacks.onStatus?.(instrument, "WS_AUTH_ERROR");
            return;
          }
          if (
            msg.status_code === 200 &&
            typeof msg.message === "string" &&
            /connected/i.test(msg.message) &&
            !subscribedAfterAck
          ) {
            subscribedAfterAck = true;
            sendSubscribe();
          }
          return;
        }

        const rawTs = Number(msg.t);
        const ts =
          Number.isFinite(rawTs) && rawTs > 0
            ? rawTs < 1e12
              ? rawTs * 1000
              : rawTs
            : Date.now();

        let price: number | null = null;
        let spread: number | undefined;

        const ask = msg.a !== undefined ? Number(msg.a) : Number.NaN;
        const bid = msg.b !== undefined ? Number(msg.b) : Number.NaN;
        const tradePrice = msg.p !== undefined ? Number(msg.p) : Number.NaN;

        if (Number.isFinite(ask) && Number.isFinite(bid) && ask >= bid && bid > 0) {
          price = (ask + bid) / 2;
          spread = Number((ask - bid).toFixed(4));
        } else if (Number.isFinite(tradePrice) && tradePrice > 0) {
          price = tradePrice;
        }
        if (price === null) return;

        const qty = msg.q !== undefined && Number.isFinite(Number(msg.q)) ? Number(msg.q) : 1;
        this.callbacks.onTick?.(instrument, price, spread);
        this.ingestTick(instrument, price, qty, ts, spread);
      } catch {
        // Ignore heartbeat/status frames
      }
    });

    ws.on("close", () => {
      if (this.stopped) return;
      this.callbacks.onStatus?.(instrument, "RECONNECTING_WS");
      const nextBackoff = Math.min(30_000, backoffMs * 2);
      const timer = setTimeout(() => {
        this.reconnectTimers.delete(instrument);
        this.connectWebSocket(instrument, url, nextBackoff);
      }, backoffMs);
      this.reconnectTimers.set(instrument, timer);
    });

    ws.on("error", () => {
      ws.close();
    });
  }

  private ingestTick(
    instrument: Instrument,
    price: number,
    vol: number,
    ts: number,
    spread?: number
  ): void {
    const minuteStart = Math.floor(ts / 60_000) * 60_000;
    const cur = this.builders.get(instrument);

    if (!cur) {
      this.builders.set(instrument, {
        minuteStart,
        open: price,
        high: price,
        low: price,
        close: price,
        volume: vol,
        latestSpread: spread,
      });
      return;
    }

    if (minuteStart > cur.minuteStart) {
      this.emitIfNewer(
        instrument,
        {
          time: cur.minuteStart,
          open: cur.open,
          high: cur.high,
          low: cur.low,
          close: cur.close,
          volume: cur.volume,
        },
        cur.latestSpread
      );
      this.builders.set(instrument, {
        minuteStart,
        open: price,
        high: price,
        low: price,
        close: price,
        volume: vol,
        latestSpread: spread,
      });
    } else if (minuteStart === cur.minuteStart) {
      cur.high = Math.max(cur.high, price);
      cur.low = Math.min(cur.low, price);
      cur.close = price;
      cur.volume += vol;
      if (spread !== undefined) cur.latestSpread = spread;
    }
  }

  private startRestPolling(instrument: Instrument): void {
    this.callbacks.onStatus?.(instrument, "LIVE_REST_POLL");
    const poll = async () => {
      if (this.stopped) return;
      try {
        await this.backfillDeltaFromRest(instrument);
        this.callbacks.onStatus?.(instrument, "LIVE_REST_POLL");
      } catch {
        this.callbacks.onStatus?.(instrument, "REST_POLL_RETRY");
      }
    };

    void poll();
    const timer = setInterval(() => void poll(), 60_000);
    this.pollTimers.set(instrument, timer);
  }
}
