import type { Direction, Instrument, PlaybookId } from "./types";

export interface ArbitratorTradeCandidate {
  id: string;
  instrument: Instrument;
  direction: Direction;
  playbookId: PlaybookId;
  signalTimeMs: number;
  fillTimeMs: number;
  exitTimeMs: number;
  netR: number;
  weightedNetR: number;
  grossR: number;
  costR: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  sourcePriority: number; // Lower = higher deterministic priority (never uses future outcome!)
}

export interface ArbitratorConfig {
  maxDailyTradesTotal: number;
  maxOpenPositionsPerInstrument: number;
  maxTotalOpenPositions: number;
  dailyLossLimitR?: number;
  dailyProfitLimitR?: number | null;
  duplicateWindowMs?: number;
  conflictWindowMs?: number;
  riskPctPerTrade?: number;
}

export interface ArbitrationCounts {
  totalDetected: number;
  uniqueQualified: number;
  approved: number;
  executed: number;
  blockedByDuplicate: number;
  blockedByConflict: number;
  blockedByOverlap: number;
  blockedByDailyCap: number;
  blockedByPortfolioLimits: number;
  blockedByDailyRiskLock: number;
  simultaneousCrossInstrumentTrades: number;
}

export interface DailySignalDistribution {
  eligibleDays: number;
  days0: number;
  days1: number;
  days2: number;
  days3: number;
  days4: number;
  days5Plus: number;
  pct3Plus: number;
  pct5Plus: number;
  profitableDays: number;
  pctProfitableDays: number;
  meanPerDay: number;
}

export interface ArbitrationResult {
  executed: ArbitratorTradeCandidate[];
  counts: ArbitrationCounts;
  rejected: { id: string; instrument: Instrument; reason: string }[];
  dailyExecDistribution: DailySignalDistribution;
  dailyUniqueSignalDistribution: DailySignalDistribution;
  maxSimultaneousOpen: number;
}

const DAY_MS = 86_400_000;

function toUtcDayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function buildDailySignalDistribution(
  dayCounts: Map<string, number>,
  dayNetR: Map<string, number>,
  eligibleDayKeys: readonly string[]
): DailySignalDistribution {
  const n = eligibleDayKeys.length;
  let days0 = 0;
  let days1 = 0;
  let days2 = 0;
  let days3 = 0;
  let days4 = 0;
  let days5Plus = 0;
  let total = 0;
  let profitableDays = 0;

  for (const dk of eligibleDayKeys) {
    const c = dayCounts.get(dk) ?? 0;
    total += c;
    if (c === 0) days0 += 1;
    else if (c === 1) days1 += 1;
    else if (c === 2) days2 += 1;
    else if (c === 3) days3 += 1;
    else if (c === 4) days4 += 1;
    else days5Plus += 1;

    if ((dayNetR.get(dk) ?? 0) > 0) profitableDays += 1;
  }

  return {
    eligibleDays: n,
    days0,
    days1,
    days2,
    days3,
    days4,
    days5Plus,
    pct3Plus: n > 0 ? Number((((days3 + days4 + days5Plus) / n) * 100).toFixed(2)) : 0,
    pct5Plus: n > 0 ? Number(((days5Plus / n) * 100).toFixed(2)) : 0,
    profitableDays,
    pctProfitableDays: n > 0 ? Number(((profitableDays / n) * 100).toFixed(2)) : 0,
    meanPerDay: n > 0 ? Number((total / n).toFixed(3)) : 0,
  };
}

/**
 * Computes Pearson correlation between two instruments' daily return maps over common days.
 */
export function computeDailyReturnCorrelation(
  mapA: Map<string, number>,
  mapB: Map<string, number>,
  commonDays: readonly string[]
): { correlation: number | null; days: number; bothActiveDays: number } {
  const n = commonDays.length;
  if (n < 3) return { correlation: null, days: n, bothActiveDays: 0 };
  let sumA = 0;
  let sumB = 0;
  let bothActiveDays = 0;
  const xs: number[] = [];
  const ys: number[] = [];
  for (const dk of commonDays) {
    const a = mapA.get(dk) ?? 0;
    const b = mapB.get(dk) ?? 0;
    if (a !== 0 && b !== 0) bothActiveDays += 1;
    xs.push(a);
    ys.push(b);
    sumA += a;
    sumB += b;
  }
  const meanA = sumA / n;
  const meanB = sumB / n;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < n; i++) {
    const da = xs[i] - meanA;
    const db = ys[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const den = Math.sqrt(denA * denB);
  if (den <= 1e-12) return { correlation: 0, days: n, bothActiveDays };
  return {
    correlation: Number((num / den).toFixed(4)),
    days: n,
    bothActiveDays,
  };
}

/**
 * Generates inclusive UTC calendar day keys (and optionally weekday-only keys).
 */
export function listUtcDayKeys(
  startIso: string,
  endIso: string,
  weekdaysOnly: boolean
): string[] {
  const out: string[] = [];
  const startMs = Date.parse(`${startIso}T00:00:00Z`);
  const endMs = Date.parse(`${endIso}T00:00:00Z`);
  for (let t = startMs; t <= endMs; t += DAY_MS) {
    const dow = new Date(t).getUTCDay();
    if (weekdaysOnly && (dow === 0 || dow === 6)) continue;
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/**
 * Deterministic chronological portfolio arbitrator (zero future lookahead).
 * Strictly sorts candidates by (signalTimeMs, sourcePriority, id), never by profitability.
 * Tracks duplicate same-instrument/same-direction opportunities, directional conflicts,
 * active exposure overlap, daily trade caps, and daily loss/profit limits separately.
 */
export function arbitratePortfolioCandidates(
  candidates: readonly ArbitratorTradeCandidate[],
  config: ArbitratorConfig,
  eligibleDayKeys: readonly string[]
): ArbitrationResult {
  const dupWin = config.duplicateWindowMs ?? 30 * 60_000;
  const conflictWin = config.conflictWindowMs ?? 15 * 60_000;
  const dailyLossLim = config.dailyLossLimitR ?? 2.0;

  // Strictly causal sort: timestamp -> deterministic priority -> lexical id
  const sorted = [...candidates].sort((a, b) => {
    if (a.signalTimeMs !== b.signalTimeMs) return a.signalTimeMs - b.signalTimeMs;
    if (a.sourcePriority !== b.sourcePriority) return a.sourcePriority - b.sourcePriority;
    return a.id.localeCompare(b.id);
  });

  const activePositions: ArbitratorTradeCandidate[] = [];
  const executed: ArbitratorTradeCandidate[] = [];
  const rejected: { id: string; instrument: Instrument; reason: string }[] = [];
  const lastUniqueByInstDir = new Map<string, number>();
  const lastAcceptedByInst = new Map<string, { timeMs: number; direction: Direction }>();
  const tradesByDay = new Map<string, number>();
  const realizedRByDay = new Map<string, number>();
  const uniqueSignalsByDay = new Map<string, number>();
  const execSignalsByDay = new Map<string, number>();
  const closedSet = new Set<string>();

  const counts: ArbitrationCounts = {
    totalDetected: sorted.length,
    uniqueQualified: 0,
    approved: 0,
    executed: 0,
    blockedByDuplicate: 0,
    blockedByConflict: 0,
    blockedByOverlap: 0,
    blockedByDailyCap: 0,
    blockedByPortfolioLimits: 0,
    blockedByDailyRiskLock: 0,
    simultaneousCrossInstrumentTrades: 0,
  };
  let maxSimultaneousOpen = 0;

  const flushClosed = (atTimeMs: number): void => {
    for (let i = activePositions.length - 1; i >= 0; i--) {
      const p = activePositions[i];
      if (p.exitTimeMs <= atTimeMs) {
        if (!closedSet.has(p.id)) {
          closedSet.add(p.id);
          const dk = toUtcDayKey(p.fillTimeMs);
          realizedRByDay.set(dk, (realizedRByDay.get(dk) ?? 0) + p.weightedNetR);
        }
        activePositions.splice(i, 1);
      }
    }
  };

  for (const cand of sorted) {
    flushClosed(cand.signalTimeMs);
    const dk = toUtcDayKey(cand.signalTimeMs);

    // 1. Same-instrument & same-direction duplicate suppression
    const dupKey = `${cand.instrument}:${cand.direction}`;
    const prevSame = lastUniqueByInstDir.get(dupKey);
    if (prevSame !== undefined && cand.signalTimeMs - prevSame < dupWin) {
      counts.blockedByDuplicate += 1;
      rejected.push({ id: cand.id, instrument: cand.instrument, reason: "DUPLICATE_SAME_DIR" });
      continue;
    }

    // 2. Same-instrument opposite-direction conflict suppression
    const prevAny = lastAcceptedByInst.get(cand.instrument);
    if (
      prevAny !== undefined &&
      prevAny.direction !== cand.direction &&
      cand.signalTimeMs - prevAny.timeMs < conflictWin
    ) {
      counts.blockedByConflict += 1;
      rejected.push({ id: cand.id, instrument: cand.instrument, reason: "DIRECTIONAL_CONFLICT" });
      continue;
    }

    // Unique qualified opportunity (distinct from duplicates/conflicts)
    counts.uniqueQualified += 1;
    lastUniqueByInstDir.set(dupKey, cand.signalTimeMs);
    uniqueSignalsByDay.set(dk, (uniqueSignalsByDay.get(dk) ?? 0) + 1);

    // 3. Daily risk lock (closed PnL on entry UTC day <= -dailyLossLim or >= dailyProfitLimitR)
    const dayR = realizedRByDay.get(dk) ?? 0;
    if (dayR <= -dailyLossLim) {
      counts.blockedByDailyRiskLock += 1;
      counts.blockedByPortfolioLimits += 1;
      rejected.push({ id: cand.id, instrument: cand.instrument, reason: "DAILY_LOSS_LOCK" });
      continue;
    }
    if (
      config.dailyProfitLimitR !== undefined &&
      config.dailyProfitLimitR !== null &&
      dayR >= config.dailyProfitLimitR
    ) {
      counts.blockedByDailyRiskLock += 1;
      counts.blockedByPortfolioLimits += 1;
      rejected.push({ id: cand.id, instrument: cand.instrument, reason: "DAILY_PROFIT_LOCK" });
      continue;
    }

    // 4. Daily trade cap (production cap 4 preserved)
    const usedToday = tradesByDay.get(dk) ?? 0;
    if (usedToday >= config.maxDailyTradesTotal) {
      counts.blockedByDailyCap += 1;
      counts.blockedByPortfolioLimits += 1;
      rejected.push({ id: cand.id, instrument: cand.instrument, reason: "MAX_DAILY_TRADES" });
      continue;
    }

    // 5. Overlap / active position exposure checks
    const sameInstOpen = activePositions.filter((p) => p.instrument === cand.instrument).length;
    if (
      sameInstOpen >= config.maxOpenPositionsPerInstrument ||
      activePositions.length >= config.maxTotalOpenPositions
    ) {
      counts.blockedByOverlap += 1;
      counts.blockedByPortfolioLimits += 1;
      rejected.push({ id: cand.id, instrument: cand.instrument, reason: "ACTIVE_POSITION_OVERLAP" });
      continue;
    }

    // Approve & execute
    counts.approved += 1;
    counts.executed += 1;
    lastAcceptedByInst.set(cand.instrument, {
      timeMs: cand.signalTimeMs,
      direction: cand.direction,
    });
    tradesByDay.set(dk, usedToday + 1);
    execSignalsByDay.set(dk, (execSignalsByDay.get(dk) ?? 0) + 1);

    if (activePositions.some((p) => p.instrument !== cand.instrument)) {
      counts.simultaneousCrossInstrumentTrades += 1;
    }
    activePositions.push(cand);
    if (activePositions.length > maxSimultaneousOpen) {
      maxSimultaneousOpen = activePositions.length;
    }
    executed.push(cand);
  }

  // Flush any remaining open positions at end of window
  flushClosed(Number.MAX_SAFE_INTEGER);

  const emptyR = new Map<string, number>();
  return {
    executed,
    counts,
    rejected,
    dailyExecDistribution: buildDailySignalDistribution(
      execSignalsByDay,
      realizedRByDay,
      eligibleDayKeys
    ),
    dailyUniqueSignalDistribution: buildDailySignalDistribution(
      uniqueSignalsByDay,
      emptyR,
      eligibleDayKeys
    ),
    maxSimultaneousOpen,
  };
}
