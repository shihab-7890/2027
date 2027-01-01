import { computeWilderAtrSeries, estimateRoundTripCost } from "./indicators";
import { isXauMarketClosedUtc } from "./regime-gate";
import { countMissingEligibleBetween } from "./sim-helpers";
import type { Candle, CostModel, Direction, Instrument } from "./types";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const lo = sorted[base];
  const hi = sorted[Math.min(sorted.length - 1, base + 1)];
  return lo + rest * (hi - lo);
}

/** Standard normal CDF via Abramowitz & Stegun rational approximation (error < 7.5e-8). */
export function normalCdf(x: number): number {
  if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const erf = 1 - (((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t) * Math.exp(-z * z);
  return 0.5 * (1 + sign * erf);
}

/** Inverse standard normal CDF (Beasley-Springer-Moro / Acklam approximation). */
export function normalInvCdf(p: number): number {
  const clamped = Math.min(1 - 1e-12, Math.max(1e-12, p));
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.38357751867269e2, -3.066479806614716e1, 2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
    -2.549732539343734, 4.374664141464968, 2.938163982698783,
  ];
  const d = [
    7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416,
  ];
  const plow = 0.02425;
  const phigh = 1 - plow;
  if (clamped < plow) {
    const q = Math.sqrt(-2 * Math.log(clamped));
    return (
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  if (clamped > phigh) {
    const q = Math.sqrt(-2 * Math.log(1 - clamped));
    return -(
      (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
    );
  }
  const q = clamped - 0.5;
  const r = q * q;
  return (
    ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
  );
}

export interface BootstrapStats {
  runs: number;
  blockLength: number;
  pExpLeZero: number;
  expMean: number;
  expCi95Low: number;
  expCi95High: number;
  pfCi95Low: number;
  pfCi95High: number;
}

/**
 * Pure Politis-Romano Stationary Block Bootstrap (geometric block length with mean `blockLength`).
 * Deterministic via seeded mulberry32 PRNG.
 */
export function runStationaryBlockBootstrap(
  returns: readonly number[],
  runs = 10_000,
  blockLength = 5,
  seed = 20260508
): BootstrapStats {
  const n = returns.length;
  if (n === 0) {
    return {
      runs,
      blockLength,
      pExpLeZero: 1,
      expMean: 0,
      expCi95Low: 0,
      expCi95High: 0,
      pfCi95Low: 0,
      pfCi95High: 0,
    };
  }
  const rand = mulberry32(seed);
  const pNewBlock = Math.min(1, Math.max(1e-6, 1 / Math.max(1, blockLength)));
  const exps = new Array<number>(runs);
  const pfs = new Array<number>(runs);
  let nonPosCount = 0;

  for (let r = 0; r < runs; r++) {
    let idx = Math.floor(rand() * n);
    let sum = 0;
    let pos = 0;
    let neg = 0;
    for (let i = 0; i < n; i++) {
      const v = returns[idx];
      sum += v;
      if (v >= 0) pos += v;
      else neg += -v;
      if (rand() < pNewBlock) {
        idx = Math.floor(rand() * n);
      } else {
        idx += 1;
        if (idx >= n) idx = 0;
      }
    }
    const exp = sum / n;
    exps[r] = exp;
    pfs[r] = neg > 0 ? pos / neg : pos > 0 ? 10 : 0;
    if (exp <= 0) nonPosCount += 1;
  }

  exps.sort((a, b) => a - b);
  pfs.sort((a, b) => a - b);
  const meanExp = returns.reduce((acc, v) => acc + v, 0) / n;

  return {
    runs,
    blockLength,
    pExpLeZero: Number((nonPosCount / runs).toFixed(4)),
    expMean: Number(meanExp.toFixed(4)),
    expCi95Low: Number(quantile(exps, 0.025).toFixed(4)),
    expCi95High: Number(quantile(exps, 0.975).toFixed(4)),
    pfCi95Low: Number(quantile(pfs, 0.025).toFixed(2)),
    pfCi95High: Number(quantile(pfs, 0.975).toFixed(2)),
  };
}

export interface DeflatedSharpeResult {
  observedSrPerTrade: number;
  skew: number;
  excessKurtosis: number;
  n: number;
  dsrByM: Record<number, number>;
}

/**
 * Bailey & Lopez de Prado (2014) Deflated Sharpe Ratio (DSR) evaluated on per-trade R returns.
 * Uses expected max Sharpe under `M` independent trials with Euler-Mascheroni adjustment:
 *   SR0(M) = sqrt(varSR) * ((1 - gamma) * Phi^-1(1 - 1/M) + gamma * Phi^-1(1 - 1/(M*e)))
 * where for benchmark testing we use the standard cross-trial variance proxy `1 / (n - 1)` when M > 1.
 */
export function computeDeflatedSharpeRatio(
  returns: readonly number[],
  trialCounts: readonly number[] = [1, 25, 100]
): DeflatedSharpeResult {
  const n = returns.length;
  const dsrByM: Record<number, number> = {};
  if (n < 3) {
    for (const m of trialCounts) dsrByM[m] = 0;
    return { observedSrPerTrade: 0, skew: 0, excessKurtosis: 0, n, dsrByM };
  }

  let mean = 0;
  for (let i = 0; i < n; i++) mean += returns[i];
  mean /= n;

  let m2 = 0;
  let m3 = 0;
  let m4 = 0;
  for (let i = 0; i < n; i++) {
    const d = returns[i] - mean;
    const d2 = d * d;
    m2 += d2;
    m3 += d2 * d;
    m4 += d2 * d2;
  }
  const variance = m2 / (n - 1);
  const std = Math.sqrt(Math.max(variance, 1e-12));
  const sr = mean / std;
  const skew = (m3 / n) / Math.pow(std, 3);
  const excessKurt = (m4 / n) / Math.pow(std, 4) - 3;
  const rawKurt = excessKurt + 3;

  // Variance of estimated SR adjusted for skewness and non-normality
  const srSeDenom = Math.max(
    1e-6,
    1 - skew * sr + ((rawKurt - 1) / 4) * sr * sr
  );
  const srStdErr = Math.sqrt(srSeDenom / Math.max(1, n - 1));
  const gamma = 0.5772156649015329;
  const e = Math.E;
  // Cross-trial SR std proxy under zero true edge (Bailey & Lopez de Prado Eq. 8)
  const crossTrialSrStd = 1 / Math.sqrt(Math.max(1, n - 1));

  for (const m of trialCounts) {
    const sr0 =
      m <= 1
        ? 0
        : crossTrialSrStd *
          ((1 - gamma) * normalInvCdf(1 - 1 / m) +
            gamma * normalInvCdf(1 - 1 / (m * e)));
    const z = (sr - sr0) / Math.max(srStdErr, 1e-9);
    dsrByM[m] = Number(normalCdf(z).toFixed(4));
  }

  return {
    observedSrPerTrade: Number(sr.toFixed(4)),
    skew: Number(skew.toFixed(3)),
    excessKurtosis: Number(excessKurt.toFixed(3)),
    n,
    dsrByM,
  };
}

export interface DonchianTrade {
  direction: Direction;
  signalTime: number;
  fillTime: number;
  exitTime: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  exitPrice: number;
  netR: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  crossedOutage: boolean;
  stopUsd: number;
  stopPct: number;
  costR: number;
}

const ONE_HOUR_MS = 3_600_000;

/**
 * Pure causal dumb baseline: 1H Donchian(20) breakout, 1.5x ATR14(1H) stop, 2.0R take profit.
 * - Strictly closed 1H bars only (`bar.high > max(prev 20 highs)` or `bar.low < min(prev 20 lows)`).
 * - Fills at next eligible closed 1m bar open after the 1H bar closes.
 * - Worst-case SL evaluated before TP on every 1m bar.
 * - Single concurrent open position; exact cost model charged once.
 */
export function runDonchian20Breakout1h(params: {
  instrument: Instrument;
  bars1m: readonly Candle[];
  costs: CostModel;
  evalStartMs: number;
  evalEndMs: number;
  lookback?: number;
  atrMult?: number;
  targetR?: number;
}): DonchianTrade[] {
  const {
    instrument,
    bars1m,
    costs,
    evalStartMs,
    evalEndMs,
    lookback = 20,
    atrMult = 1.5,
    targetR = 2.0,
  } = params;

  // Build closed 1H bars causally
  const bars1h: Candle[] = [];
  let cur: Candle | null = null;
  let curBucket = -1;
  for (let i = 0; i < bars1m.length; i++) {
    const b = bars1m[i];
    if (instrument === "XAUUSD" && isXauMarketClosedUtc(b.time, b)) continue;
    const bucket = Math.floor(b.time / ONE_HOUR_MS) * ONE_HOUR_MS;
    if (bucket !== curBucket) {
      if (cur) bars1h.push(cur);
      curBucket = bucket;
      cur = {
        time: bucket,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      };
    } else if (cur) {
      if (b.high > cur.high) cur.high = b.high;
      if (b.low < cur.low) cur.low = b.low;
      cur.close = b.close;
      cur.volume += b.volume;
    }
  }
  if (cur) bars1h.push(cur);

  const atr1h = computeWilderAtrSeries(bars1h, 14);
  const trades: DonchianTrade[] = [];
  let busyUntilMs = -1;

  // Helper binary search into bars1m
  const findFirstAtOrAfter = (ms: number): number => {
    let lo = 0;
    let hi = bars1m.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (bars1m[mid].time < ms) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  for (let i = Math.max(lookback, 15); i < bars1h.length; i++) {
    const bar = bars1h[i];
    const barCloseMs = bar.time + ONE_HOUR_MS;
    if (barCloseMs < evalStartMs || barCloseMs > evalEndMs) continue;
    if (barCloseMs <= busyUntilMs) continue;

    const atr = atr1h[i];
    if (atr === null || !Number.isFinite(atr) || atr <= 0) continue;

    let maxHigh = -Infinity;
    let minLow = Infinity;
    for (let k = i - lookback; k < i; k++) {
      if (bars1h[k].high > maxHigh) maxHigh = bars1h[k].high;
      if (bars1h[k].low < minLow) minLow = bars1h[k].low;
    }

    let direction: Direction | null = null;
    if (bar.close > maxHigh) direction = "LONG";
    else if (bar.close < minLow) direction = "SHORT";
    if (!direction) continue;

    const fillIdxStart = findFirstAtOrAfter(barCloseMs);
    if (fillIdxStart >= bars1m.length) continue;
    const fillBar = bars1m[fillIdxStart];
    if (fillBar.time > evalEndMs || fillBar.time > barCloseMs + 2 * ONE_HOUR_MS) continue;

    const fc = estimateRoundTripCost(instrument, fillBar.open, costs, undefined, "MARKET");
    const entryPrice =
      direction === "LONG"
        ? fillBar.open + fc.entryEmbeddedCost
        : fillBar.open - fc.entryEmbeddedCost;
    const stopDist = atrMult * atr;
    const stopLoss = direction === "LONG" ? entryPrice - stopDist : entryPrice + stopDist;
    const plannedRisk = stopDist + fc.remainingExitCost;
    const grossTargetDist = targetR * plannedRisk + fc.remainingExitCost;
    const takeProfit =
      direction === "LONG" ? entryPrice + grossTargetDist : entryPrice - grossTargetDist;

    let crossedOutage = false;
    let lastTime = fillBar.time;
    let closed = false;
    let exitPrice = fillBar.close;
    let exitTime = fillBar.time;
    let netR = 0;

    for (let k = fillIdxStart; k < bars1m.length; k++) {
      const b = bars1m[k];
      if (b.time > evalEndMs) break;
      if (instrument === "XAUUSD" && isXauMarketClosedUtc(b.time, b)) continue;
      if (b.time > lastTime) {
        const gap = countMissingEligibleBetween(instrument, lastTime, b.time);
        if (gap > 60) crossedOutage = true;
      }
      lastTime = b.time;

      const hitSl = direction === "LONG" ? b.low <= stopLoss : b.high >= stopLoss;
      if (hitSl) {
        const gapped =
          direction === "LONG" ? b.open < stopLoss : b.open > stopLoss;
        exitPrice = gapped ? b.open : stopLoss;
        exitTime = b.time;
        const grossMove = direction === "LONG" ? exitPrice - entryPrice : entryPrice - exitPrice;
        netR = (grossMove - fc.remainingExitCost) / plannedRisk;
        closed = true;
        break;
      }
      const hitTp = direction === "LONG" ? b.high >= takeProfit : b.low <= takeProfit;
      if (hitTp) {
        exitPrice = takeProfit;
        exitTime = b.time;
        const grossMove = direction === "LONG" ? exitPrice - entryPrice : entryPrice - exitPrice;
        netR = (grossMove - fc.remainingExitCost) / plannedRisk;
        closed = true;
        break;
      }
    }

    if (!closed) continue;

    busyUntilMs = exitTime;
    const outcome: "WIN" | "LOSS" | "BREAKEVEN" =
      netR > 0.03 ? "WIN" : netR < -0.03 ? "LOSS" : "BREAKEVEN";
    trades.push({
      direction,
      signalTime: barCloseMs,
      fillTime: fillBar.time,
      exitTime,
      entryPrice: Number(entryPrice.toFixed(2)),
      stopLoss: Number(stopLoss.toFixed(2)),
      takeProfit: Number(takeProfit.toFixed(2)),
      exitPrice: Number(exitPrice.toFixed(2)),
      netR: Number(netR.toFixed(4)),
      outcome,
      crossedOutage,
      stopUsd: Number(stopDist.toFixed(2)),
      stopPct: Number((stopDist / entryPrice).toFixed(6)),
      costR: Number((fc.roundTripCost / plannedRisk).toFixed(4)),
    });
  }

  return trades;
}
