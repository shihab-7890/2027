import { TF_MS, type Candle, type Timeframe } from "./types";

const DERIVED_TFS: Timeframe[] = ["5m", "15m", "1h", "4h", "1d"];

export class FixedRingBuffer<T> {
  private readonly items: T[] = [];
  constructor(private readonly maxSize = 500) {}

  push(item: T): void {
    this.items.push(item);
    if (this.items.length > this.maxSize) {
      this.items.shift();
    }
  }

  getAll(): readonly T[] {
    return this.items;
  }

  latest(): T | null {
    return this.items.length > 0 ? this.items[this.items.length - 1] : null;
  }

  length(): number {
    return this.items.length;
  }
}

interface BucketAccumulator {
  bucketStart: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  count: number;
  expectedCount: number;
}

export interface ClosedCandleEvents {
  closed: Partial<Record<Timeframe, Candle>>;
}

function isValidCandle(bar: Candle): boolean {
  return (
    Number.isFinite(bar.time) &&
    Number.isFinite(bar.open) &&
    Number.isFinite(bar.high) &&
    Number.isFinite(bar.low) &&
    Number.isFinite(bar.close) &&
    bar.high >= bar.low &&
    bar.high >= Math.max(bar.open, bar.close) &&
    bar.low <= Math.min(bar.open, bar.close)
  );
}

/**
 * Checks whether a candle meets the minimum constituent-minute completeness threshold.
 * At default minBarCompleteness >= 1.0, preserves exact strict `!bar.hasGap` behavior.
 * At < 1.0 (e.g. 0.80), permits missing interior minutes up to the ratio while still
 * rejecting buckets that lost their closing final minute (`missingFinalMinute`).
 */
export function isBarQualityAcceptable(bar: Candle, minBarCompleteness = 1.0): boolean {
  if (minBarCompleteness >= 1.0) {
    return !bar.hasGap;
  }
  if (bar.missingFinalMinute) {
    return false;
  }
  const ratio = bar.completeness ?? (bar.hasGap ? 0 : 1);
  return ratio + 1e-9 >= minBarCompleteness;
}

/**
 * Fixed-memory multi-timeframe candle aggregator.
 * Holds strictly at most `maxBarsPerTf` (default 500) closed candles per timeframe.
 * Never fabricates or forward-fills missing minutes; flags `hasGap` when bars are missing.
 */
export class MtfRingAggregator {
  private readonly buffers: Record<Timeframe, FixedRingBuffer<Candle>>;
  private readonly activeBuckets: Partial<Record<Timeframe, BucketAccumulator>> = {};
  private last1mTime = -1;

  constructor(private readonly maxBarsPerTf = 500) {
    this.buffers = {
      "1m": new FixedRingBuffer<Candle>(maxBarsPerTf),
      "5m": new FixedRingBuffer<Candle>(maxBarsPerTf),
      "15m": new FixedRingBuffer<Candle>(maxBarsPerTf),
      "1h": new FixedRingBuffer<Candle>(maxBarsPerTf),
      "4h": new FixedRingBuffer<Candle>(maxBarsPerTf),
      "1d": new FixedRingBuffer<Candle>(maxBarsPerTf),
    };
  }

  getCandles(tf: Timeframe): readonly Candle[] {
    return this.buffers[tf].getAll();
  }

  getLatest(tf: Timeframe): Candle | null {
    return this.buffers[tf].latest();
  }

  /**
   * Ingest one closed canonical 1-minute candle in strict chronological order.
   * Returns any timeframes whose buckets finalized on this tick.
   */
  ingest1m(bar: Candle): ClosedCandleEvents {
    const closed: Partial<Record<Timeframe, Candle>> = {};

    // Guard against malformed, out-of-order, or duplicate timestamps
    if (!isValidCandle(bar) || bar.time <= this.last1mTime) {
      return { closed };
    }
    this.last1mTime = bar.time;

    const safeBar: Candle = Number.isFinite(bar.volume) ? bar : { ...bar, volume: 0 };

    this.buffers["1m"].push(safeBar);
    closed["1m"] = safeBar;
    bar = safeBar;

    for (const tf of DERIVED_TFS) {
      const span = TF_MS[tf];
      const bucketStart = Math.floor(bar.time / span) * span;
      const expectedCount = span / TF_MS["1m"];
      const acc = this.activeBuckets[tf];

      if (!acc) {
        this.activeBuckets[tf] = {
          bucketStart,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
          count: 1,
          expectedCount,
        };
      } else if (bucketStart > acc.bucketStart) {
        // Finalize prior bucket causally when a newer bucket begins
        const finalized: Candle = {
          time: acc.bucketStart,
          open: acc.open,
          high: acc.high,
          low: acc.low,
          close: acc.close,
          volume: acc.volume,
          hasGap: acc.count < acc.expectedCount,
          completeness: acc.expectedCount > 0 ? acc.count / acc.expectedCount : 1,
          missingFinalMinute: true,
        };
        this.buffers[tf].push(finalized);
        closed[tf] = finalized;

        this.activeBuckets[tf] = {
          bucketStart,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
          count: 1,
          expectedCount,
        };
      } else {
        acc.high = Math.max(acc.high, bar.high);
        acc.low = Math.min(acc.low, bar.low);
        acc.close = bar.close;
        acc.volume += bar.volume;
        acc.count += 1;
      }

      // Also finalize cleanly if this 1m bar is the exact last minute of the bucket
      const cur = this.activeBuckets[tf];
      if (cur && bar.time + TF_MS["1m"] === cur.bucketStart + span) {
        const finalized: Candle = {
          time: cur.bucketStart,
          open: cur.open,
          high: cur.high,
          low: cur.low,
          close: cur.close,
          volume: cur.volume,
          hasGap: cur.count < cur.expectedCount,
          completeness: cur.expectedCount > 0 ? cur.count / cur.expectedCount : 1,
          missingFinalMinute: false,
        };
        this.buffers[tf].push(finalized);
        closed[tf] = finalized;
        delete this.activeBuckets[tf];
      }
    }

    return { closed };
  }
}
