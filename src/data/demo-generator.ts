import type { Candle, Instrument } from "../core/types";

/**
 * Deterministic seeded PRNG (Mulberry32) so demo runs & backtests are reproducible.
 */
function mulberry32(seed: number): () => number {
  let t = seed;
  return () => {
    t += 0x6d2b79f5;
    let x = Math.imul(t ^ (t >>> 15), 1 | t);
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates realistic multi-day 1-minute OHLCV data with authentic London/NY session volatility
 * and periodic liquidity sweeps so the user can test the full architecture immediately
 * before entering a Finage API key.
 */
export function generateRealisticDemoCandles(
  instrument: Instrument,
  days = 45,
  endTimeMs = Date.now()
): Candle[] {
  const seed = instrument === "XAUUSD" ? 20261223 : 900142;
  const rand = mulberry32(seed);

  const totalMinutes = days * 1440;
  const alignedEnd = Math.floor(endTimeMs / 60_000) * 60_000;
  const startMs = alignedEnd - totalMinutes * 60_000;

  let price = instrument === "XAUUSD" ? 2645.0 : 94500.0;
  const baseVol = instrument === "XAUUSD" ? 0.65 : 32.0;
  const tick = 0.01;
  let trendPhase = 0;

  const candles: Candle[] = [];

  for (let i = 0; i < totalMinutes; i++) {
    const t = startMs + i * 60_000;
    const d = new Date(t);
    const day = d.getUTCDay();
    const hour = d.getUTCHours();

    // Skip weekend closed hours for Gold
    if (instrument === "XAUUSD" && (day === 6 || (day === 0 && hour < 22))) {
      continue;
    }

    // Session-weighted volatility (higher during London Open & NY Overlap)
    let sessionMult = 0.65;
    if (hour >= 7 && hour < 10) sessionMult = 1.35;
    else if (hour >= 12 && hour < 17) sessionMult = 1.65;
    else if (hour >= 0 && hour < 4 && instrument === "BTCUSD") sessionMult = 1.15;

    // Periodic institutional stop-hunt / mean-reversion wave
    if (i % 180 === 0) {
      trendPhase = (rand() - 0.5) * 0.35;
    }

    const noise = (rand() - 0.5) * 2 * baseVol * sessionMult;
    const spike = rand() < 0.025 ? (rand() - 0.5) * 5.2 * baseVol * sessionMult : 0;

    const open = Math.round(price / tick) * tick;
    const close = Math.max(10, Math.round((open + trendPhase * baseVol + noise) / tick) * tick);
    const wickUp = Math.abs((rand() * 0.9 + (spike > 0 ? Math.abs(spike) / baseVol : 0)) * baseVol * sessionMult);
    const wickDown = Math.abs((rand() * 0.9 + (spike < 0 ? Math.abs(spike) / baseVol : 0)) * baseVol * sessionMult);

    const high = Math.round((Math.max(open, close) + wickUp) / tick) * tick;
    const low = Math.max(1, Math.round((Math.min(open, close) - wickDown) / tick) * tick);

    candles.push({
      time: t,
      open,
      high,
      low,
      close,
      volume: Math.round(50 + rand() * 250 * sessionMult),
    });

    price = close;
  }

  return candles;
}
