import { extractAlternatingSwings, findConfirmedPivots } from "./indicators";
import type { Candle, Instrument, MagnetKind, MagnetLevel, MarketBias } from "./types";

interface SessionRange {
  dayKey: string;
  high: number;
  low: number;
  finalized: boolean;
  finalizedAt: number;
}

const MAGNET_PRIORITY: Record<MagnetKind, number> = {
  PDH: 4,
  PDL: 4,
  H4_SWING_HIGH: 3,
  H4_SWING_LOW: 3,
  LONDON_HIGH: 2,
  LONDON_LOW: 2,
  ASIA_HIGH: 1,
  ASIA_LOW: 1,
};

/**
 * LAYER 2: Narrative & Magnet Map.
 * Tracks strictly the 4-6 obvious liquidity pools where stops actually rest:
 *  - PDH / PDL (Previous Day High / Low)
 *  - Asian Session H / L (00:00 - 06:59 UTC, finalized sharp at 07:00 UTC)
 *  - London Session H / L (07:00 - 12:59 UTC, finalized sharp at 13:00 UTC)
 *  - Latest confirmed 4H Structural Swing High / Low
 */
export class MagnetMap {
  private readonly levels = new Map<MagnetKind, MagnetLevel>();
  private asiaTracker: SessionRange | null = null;
  private londonTracker: SessionRange | null = null;

  constructor(private readonly instrument: Instrument) {}

  private utcDayKey(ts: number): string {
    return new Date(ts).toISOString().slice(0, 10);
  }

  private upsertLevel(kind: MagnetKind, side: "HIGH" | "LOW", price: number, time: number): void {
    const existing = this.levels.get(kind);
    if (existing && Math.abs(existing.price - price) < 1e-8 && existing.createdAt === time) {
      return;
    }
    this.levels.set(kind, {
      id: `${this.instrument}_${kind}_${time}`,
      instrument: this.instrument,
      kind,
      side,
      price,
      createdAt: time,
      mitigated: false,
    });
  }

  /**
   * Update intraday Asian (00:00-06:59 UTC) and London (07:00-12:59 UTC) session magnets causally.
   */
  on15mClose(bar: Candle): void {
    const d = new Date(bar.time);
    const hour = d.getUTCHours();
    const minute = d.getUTCMinutes();
    const dayKey = this.utcDayKey(bar.time);
    const barCloseTime = bar.time + 15 * 60_000;

    // Asian session tracking (00:00 - 06:59 UTC)
    if (hour >= 0 && hour < 7) {
      if (!this.asiaTracker || this.asiaTracker.dayKey !== dayKey) {
        this.asiaTracker = {
          dayKey,
          high: bar.high,
          low: bar.low,
          finalized: false,
          finalizedAt: barCloseTime,
        };
      } else {
        this.asiaTracker.high = Math.max(this.asiaTracker.high, bar.high);
        this.asiaTracker.low = Math.min(this.asiaTracker.low, bar.low);
      }

      // Finalize right at 07:00:00 UTC when the 06:45-06:59 candle closes
      if (hour === 6 && minute === 45 && !this.asiaTracker.finalized) {
        this.asiaTracker.finalized = true;
        this.asiaTracker.finalizedAt = barCloseTime;
        this.upsertLevel("ASIA_HIGH", "HIGH", this.asiaTracker.high, barCloseTime);
        this.upsertLevel("ASIA_LOW", "LOW", this.asiaTracker.low, barCloseTime);
      }
    } else if (this.asiaTracker && !this.asiaTracker.finalized) {
      // Fallback if 06:45 bar was missing due to data gap
      this.asiaTracker.finalized = true;
      this.asiaTracker.finalizedAt = bar.time;
      this.upsertLevel("ASIA_HIGH", "HIGH", this.asiaTracker.high, bar.time);
      this.upsertLevel("ASIA_LOW", "LOW", this.asiaTracker.low, bar.time);
    }

    // London session tracking (07:00 - 12:59 UTC)
    if (hour >= 7 && hour < 13) {
      if (!this.londonTracker || this.londonTracker.dayKey !== dayKey) {
        this.londonTracker = {
          dayKey,
          high: bar.high,
          low: bar.low,
          finalized: false,
          finalizedAt: barCloseTime,
        };
      } else {
        this.londonTracker.high = Math.max(this.londonTracker.high, bar.high);
        this.londonTracker.low = Math.min(this.londonTracker.low, bar.low);
      }

      // Finalize right at 13:00:00 UTC when the 12:45-12:59 candle closes
      if (hour === 12 && minute === 45 && !this.londonTracker.finalized) {
        this.londonTracker.finalized = true;
        this.londonTracker.finalizedAt = barCloseTime;
        this.upsertLevel("LONDON_HIGH", "HIGH", this.londonTracker.high, barCloseTime);
        this.upsertLevel("LONDON_LOW", "LOW", this.londonTracker.low, barCloseTime);
      }
    } else if (this.londonTracker && !this.londonTracker.finalized) {
      // Fallback if 12:45 bar was missing due to data gap
      this.londonTracker.finalized = true;
      this.londonTracker.finalizedAt = bar.time;
      this.upsertLevel("LONDON_HIGH", "HIGH", this.londonTracker.high, bar.time);
      this.upsertLevel("LONDON_LOW", "LOW", this.londonTracker.low, bar.time);
    }
  }

  onDailyClose(dayBar: Candle): void {
    const closeTime = dayBar.time + 24 * 60 * 60_000;
    this.upsertLevel("PDH", "HIGH", dayBar.high, closeTime);
    this.upsertLevel("PDL", "LOW", dayBar.low, closeTime);
  }

  on4hClose(h4Candles: readonly Candle[]): void {
    const swings = extractAlternatingSwings(findConfirmedPivots(h4Candles));
    for (let i = swings.length - 1; i >= 0; i--) {
      if (swings[i].type === "HIGH") {
        this.upsertLevel("H4_SWING_HIGH", "HIGH", swings[i].price, swings[i].time);
        break;
      }
    }
    for (let i = swings.length - 1; i >= 0; i--) {
      if (swings[i].type === "LOW") {
        this.upsertLevel("H4_SWING_LOW", "LOW", swings[i].price, swings[i].time);
        break;
      }
    }
  }

  markMitigated(levelId: string, dedupTolerance = 0): void {
    let target: MagnetLevel | null = null;
    for (const lvl of this.levels.values()) {
      if (lvl.id === levelId) {
        lvl.mitigated = true;
        target = lvl;
        break;
      }
    }
    if (target && dedupTolerance > 0) {
      for (const lvl of this.levels.values()) {
        if (
          !lvl.mitigated &&
          lvl.side === target.side &&
          Math.abs(lvl.price - target.price) <= dedupTolerance
        ) {
          lvl.mitigated = true;
        }
      }
    }
  }

  /**
   * Retires magnets decisively broken by > 1.0 setup ATR close (cannot qualify for a 2-bar sweep).
   * Prevents blown-through levels from staying alive as stale ghost magnets.
   */
  retireConsumed(setupBar: Candle, setupAtr: number | null, protectLevelId?: string): void {
    if (!setupAtr || setupAtr <= 0) return;
    for (const lvl of this.levels.values()) {
      if (lvl.mitigated || lvl.id === protectLevelId) continue;
      if (lvl.side === "HIGH" && setupBar.close > lvl.price + setupAtr) {
        lvl.mitigated = true;
      } else if (lvl.side === "LOW" && setupBar.close < lvl.price - setupAtr) {
        lvl.mitigated = true;
      }
    }
  }

  /**
   * Returns at most 6 active (unmitigated) magnets closest to current price.
   * When dedupTolerance > 0, collapses co-located same-side levels within dedupTolerance,
   * retaining highest priority: PDH/PDL > H4_SWING > LONDON > ASIA.
   */
  getActiveMagnets(referencePrice?: number, dedupTolerance = 0): MagnetLevel[] {
    let active = Array.from(this.levels.values()).filter((l) => !l.mitigated);

    if (dedupTolerance > 0 && active.length > 1) {
      const byPriority = [...active].sort((a, b) => {
        const pDiff = MAGNET_PRIORITY[b.kind] - MAGNET_PRIORITY[a.kind];
        if (pDiff !== 0) return pDiff;
        return b.createdAt - a.createdAt;
      });
      const kept: MagnetLevel[] = [];
      for (const cand of byPriority) {
        const dup = kept.some(
          (k) => k.side === cand.side && Math.abs(k.price - cand.price) <= dedupTolerance
        );
        if (!dup) kept.push(cand);
      }
      active = kept;
    }

    if (referencePrice === undefined || active.length <= 6) {
      return active.sort((a, b) => b.price - a.price);
    }
    return active
      .sort((a, b) => Math.abs(a.price - referencePrice) - Math.abs(b.price - referencePrice))
      .slice(0, 6)
      .sort((a, b) => b.price - a.price);
  }
}

/**
 * Simple directional narrative derived from causal alternating Context-TF swings.
 */
export function computeMarketBias(contextCandles: readonly Candle[]): MarketBias {
  const swings = extractAlternatingSwings(findConfirmedPivots(contextCandles));
  const highs = swings.filter((p) => p.type === "HIGH");
  const lows = swings.filter((p) => p.type === "LOW");

  if (highs.length < 2 || lows.length < 2) return "NEUTRAL_RANGE";

  const lastHigh = highs[highs.length - 1];
  const prevHigh = highs[highs.length - 2];
  const lastLow = lows[lows.length - 1];
  const prevLow = lows[lows.length - 2];
  const latestClose = contextCandles[contextCandles.length - 1]?.close ?? lastHigh.price;

  const hh = lastHigh.price > prevHigh.price;
  const hl = lastLow.price > prevLow.price;
  const lh = lastHigh.price < prevHigh.price;
  const ll = lastLow.price < prevLow.price;

  if ((hh && hl) || (hl && latestClose > lastHigh.price)) return "BULLISH_DRAW";
  if ((lh && ll) || (lh && latestClose < lastLow.price)) return "BEARISH_DRAW";
  return "NEUTRAL_RANGE";
}
