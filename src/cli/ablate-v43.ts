/**
 * V4.3_PRECISION Multi-Month Causal Ablation & Strict Gate Verifier.
 *
 * Evaluates all 10 independent single-cluster tests + Phase 0 reconciliation
 * against frozen C3b_GATES_DR88 on real cached 2026 Finage XAUUSD 1m bars
 * (`data/v42-2026-cache.sqlite`). Optional `--fetch-eurusd` caches real
 * EURUSD 1m bars for cross-asset USD-impulse testing (never synthetic).
 *
 * Flags:
 *   --part=a       Clusters 1–5 + C3b baseline + Phase 0 reconciliation
 *   --part=b       Clusters 6–10 + Cost sensitivity + Track A/B Gate Verdict
 *   --cluster=N    Run only single cluster N (1..10) plus C3b baseline
 *   --fetch-eurusd Fetch missing real EURUSD 1m bars from Finage into cache
 *   --write-report Write /docs/V4_3_ABLATION_REPORT.md
 *
 * Usage:
 *   npm run ablate:v43
 *   npm run ablate:v43 -- --part=a
 *   npm run ablate:v43 -- --part=b --write-report
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { StrategyEngine } from "../core/engine";
import { getLatestAtr } from "../core/indicators";
import {
  CausalPortfolioRiskManager,
  classifyTradeRiskTier,
  isDossierAdmittedByPolicy,
} from "../core/portfolio-risk";
import { isXauMarketClosedUtc } from "../core/regime-gate";
import { resolveEffectiveMinNetRR } from "../core/scalp-v2";
import {
  checkForcedFlatExit,
  computeMaxDrawdownR,
  computeWilson95,
  countMissingEligibleBetween,
  evaluateActiveBarPhysics,
  getLatestConfirmedSwingStop,
  resolveV4ExitConfig,
  type MutableActivePosState,
} from "../core/sim-helpers";
import { estimateRoundTripCost } from "../core/sweep-trigger";
import {
  MODE_PROFILES,
  resolveCostModelForPreset,
  type AutoApprovePolicy,
  type Candle,
  type CostPreset,
  type ExitReason,
  type Instrument,
  type PortfolioRiskSizingMode,
  type RiskTier,
  type SetupGrade,
  type StrategyExperimentConfig,
  type TradeDossier,
} from "../core/types";
import { WARMUP_DAYS_BY_MODE } from "../core/validation-splits";
import { shiftIsoDateDays } from "../data/finage-rest";
import { loadLocalEnv } from "../lib/env";

const INSTRUMENT: Instrument = "XAUUSD";
const MODE = "SCALP" as const;
const WARMUP_DAYS = WARMUP_DAYS_BY_MODE.SCALP;
const OUTAGE_GAP_MINS = 60;
const INITIAL_EQUITY = 10_000;

const TARGET_MONTHS = [
  { id: "2026-01", startIso: "2026-01-01", endIso: "2026-01-31" },
  { id: "2026-02", startIso: "2026-02-01", endIso: "2026-02-28" },
  { id: "2026-03", startIso: "2026-03-01", endIso: "2026-03-31" },
  { id: "2026-09", startIso: "2026-09-01", endIso: "2026-09-30" },
  { id: "2026-10", startIso: "2026-10-01", endIso: "2026-10-31" },
  { id: "2026-11", startIso: "2026-11-01", endIso: "2026-11-30" },
  { id: "2026-12", startIso: "2026-12-01", endIso: "2026-12-26" },
] as const;

const C3B_BASE: StrategyExperimentConfig = {
  scalpModel: "V4_MULTI_PLAYBOOK_5M",
  costPreset: "FINAGE_STRESS",
  enablePsychologyGuards: true,
  dailyRolloverFlatUtcHour: 20,
  dailyRolloverFlatUtcMinute: 30,
  fridayWeekendFlatUtcHour: 19,
  fridayWeekendFlatUtcMinute: 30,
  maxMissing1mInLast60m: 15,
  maxStopPctOfPrice: 0.007,
  trendLongMaxDrPos: 0.88,
  trendMinBodyRatio: 0.35,
  blockWrongSideRangeFade: true,
  htfTideMode: "OFF",
  burstFilterEnabled: false,
  autoApprovePolicy: "AUTO_A_PLUS_A",
};

interface SimTrade {
  monthId: string;
  dossierId: string;
  signalTime: number;
  fillTime: number;
  exitTime: number;
  direction: "LONG" | "SHORT";
  playbookId: string;
  magnetSwept: string;
  session: string;
  setupGrade: SetupGrade | undefined;
  riskTier: RiskTier;
  effectiveRiskPct: number;
  netR: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  exitReason?: ExitReason;
  crossedOutage: boolean;
  entryType: "MARKET" | "LIMIT";
  wideStopRecovered?: boolean;
  adrUsedPct: number;
}

interface SummaryMetrics {
  trades: number;
  wins: number;
  losses: number;
  breakevens: number;
  winRatePct: number;
  wilsonLow: number;
  wilsonHigh: number;
  expR: number;
  netR: number;
  pf: number;
  maxDdR: number;
  posMonths: number;
  monthCount: number;
  nonCompReturnPct: number;
  nonCompMaxDdPct: number;
  compReturnPct: number;
  compMaxDdPct: number;
  limitPlaced: number;
  limitFilled: number;
  limitFillPct: number;
}

interface ConfigResult {
  label: string;
  cluster: string;
  overrides: StrategyExperimentConfig;
  enforcePolicy: boolean;
  trades: SimTrade[];
  raw: SummaryMetrics;
  exOutage: SummaryMetrics;
  monthNetR: Record<string, number>;
  blockedCounts: Record<string, number>;
  limitPlaced: number;
  limitFilled: number;
  multiSlotAdmitted: number;
}

interface ActiveSlot extends MutableActivePosState {
  riskUsd: number;
  riskPct: number;
  triggerAtr: number;
  fillIdx: number;
  tier: RiskTier;
}

function openCacheDb(): Database.Database {
  const dbPath = path.join(process.cwd(), "data", "v42-2026-cache.sqlite");
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS candles_cache (
      instrument TEXT NOT NULL,
      time INTEGER NOT NULL,
      open REAL NOT NULL,
      high REAL NOT NULL,
      low REAL NOT NULL,
      close REAL NOT NULL,
      volume REAL NOT NULL,
      PRIMARY KEY (instrument, time)
    );
  `);
  return db;
}

function loadBars(db: Database.Database, instrument: string, fromMs: number, toMs: number): Candle[] {
  return db
    .prepare(
      `SELECT time, open, high, low, close, volume
       FROM candles_cache
       WHERE instrument = ? AND time >= ? AND time <= ?
       ORDER BY time ASC`
    )
    .all(instrument, fromMs, toMs) as Candle[];
}

async function fetchEurusdForActiveMonths(db: Database.Database, apiKey: string): Promise<number> {
  if (!apiKey) {
    console.log("[EURUSD] No FINAGE_API_KEY in env — skipping fetch.");
    return 0;
  }
  const insertStmt = db.prepare(`
    INSERT OR REPLACE INTO candles_cache (instrument, time, open, high, low, close, volume)
    VALUES ('EURUSD', @time, @open, @high, @low, @close, @volume)
  `);
  const upsertTx = db.transaction((rows: Candle[]) => {
    for (const r of rows) insertStmt.run(r);
  });

  let fetchedTotal = 0;
  for (const m of TARGET_MONTHS) {
    const startMs = Date.parse(`${m.startIso}T00:00:00Z`);
    const endMs = Date.parse(`${m.endIso}T00:00:00Z`) + 86_400_000 - 1;
    const existing = db
      .prepare(`SELECT COUNT(*) AS c FROM candles_cache WHERE instrument='EURUSD' AND time >= ? AND time <= ?`)
      .get(startMs, endMs) as { c: number };
    if (existing.c >= 15_000) {
      console.log(`[EURUSD] ${m.id}: already cached (${existing.c} bars)`);
      continue;
    }

    let cursor: string = m.startIso;
    let monthAdded = 0;
    while (cursor <= m.endIso) {
      const chunkEnd = shiftIsoDateDays(cursor, 4) <= m.endIso ? shiftIsoDateDays(cursor, 4) : m.endIso;
      const apiEnd = shiftIsoDateDays(chunkEnd, 1);
      const url = `https://api.finage.co.uk/agg/forex/EURUSD/1/minute/${cursor}/${apiEnd}?apikey=${encodeURIComponent(apiKey)}&limit=50000&sort=asc`;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
        if (res.ok) {
          const json = (await res.json()) as { results?: { t: number; o: number; h: number; l: number; c: number; v?: number }[] };
          const bars: Candle[] = [];
          const lo = Date.parse(`${cursor}T00:00:00Z`);
          const hi = Date.parse(`${chunkEnd}T00:00:00Z`) + 86_400_000 - 1;
          for (const row of json.results ?? []) {
            const t = row.t > 0 && row.t < 1e12 ? row.t * 1000 : row.t;
            if (t < lo || t > hi || !Number.isFinite(row.c)) continue;
            bars.push({
              time: t,
              open: Number(row.o),
              high: Number(row.h),
              low: Number(row.l),
              close: Number(row.c),
              volume: Number(row.v ?? 0),
            });
          }
          upsertTx(bars);
          monthAdded += bars.length;
          fetchedTotal += bars.length;
        } else {
          console.log(`[EURUSD] ${cursor}..${chunkEnd} HTTP ${res.status}`);
        }
      } catch (err) {
        console.log(`[EURUSD] ${cursor}..${chunkEnd} err: ${(err as Error).message}`);
      }
      cursor = shiftIsoDateDays(chunkEnd, 1);
      await new Promise((r) => setTimeout(r, 150));
    }
    console.log(`[EURUSD] ${m.id}: fetched ${monthAdded} bars`);
  }
  return fetchedTotal;
}

/**
 * Builds a strictly causal EURUSD 15m USD-impulse lookup from real cached 1m bars.
 * If EURUSD rises sharply (USD falls), SHORT XAU is opposing. If EURUSD drops sharply (USD rallies), LONG XAU is opposing.
 */
function buildUsdImpulseLookup(
  eurBars: readonly Candle[],
  atrMult: number
): ((barTimeMs: number, xauDirection: "LONG" | "SHORT") => boolean) | undefined {
  if (eurBars.length < 500) return undefined;
  // Build completed 15m bars -> lookup by closed time
  const m15: { closeTime: number; open: number; close: number; high: number; low: number }[] = [];
  let curBucket = -1;
  let bOpen = 0;
  let bHigh = -Infinity;
  let bLow = Infinity;
  let bClose = 0;
  for (const b of eurBars) {
    const bucket = Math.floor(b.time / 900_000) * 900_000;
    if (bucket !== curBucket) {
      if (curBucket >= 0) {
        m15.push({ closeTime: curBucket + 900_000, open: bOpen, close: bClose, high: bHigh, low: bLow });
      }
      curBucket = bucket;
      bOpen = b.open;
      bHigh = b.high;
      bLow = b.low;
      bClose = b.close;
    } else {
      if (b.high > bHigh) bHigh = b.high;
      if (b.low < bLow) bLow = b.low;
      bClose = b.close;
    }
  }
  if (curBucket >= 0) {
    m15.push({ closeTime: curBucket + 900_000, open: bOpen, close: bClose, high: bHigh, low: bLow });
  }
  // Precompute rolling 14-bar ATR and 15m directional impulse ratio
  const impulse = new Float64Array(m15.length); // + = EURUSD bull (USD weak), - = EURUSD bear (USD strong)
  const closeTimes = new Float64Array(m15.length);
  let trSum = 0;
  for (let i = 0; i < m15.length; i++) {
    closeTimes[i] = m15[i].closeTime;
    const prevClose = i > 0 ? m15[i - 1].close : m15[i].open;
    const tr = Math.max(
      m15[i].high - m15[i].low,
      Math.abs(m15[i].high - prevClose),
      Math.abs(m15[i].low - prevClose)
    );
    if (i < 14) {
      trSum += tr;
    } else {
      trSum = trSum * (13 / 14) + tr;
      const atr = trSum / 14;
      if (atr > 0) {
        impulse[i] = (m15[i].close - m15[i].open) / atr;
      }
    }
  }

  return (barTimeMs: number, xauDirection: "LONG" | "SHORT"): boolean => {
    // Find latest closed 15m EURUSD bar with closeTime <= barTimeMs + 60_000
    const targetMs = barTimeMs + 60_000;
    let lo = 0;
    let hi = closeTimes.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (closeTimes[mid] <= targetMs) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (idx < 14 || targetMs - closeTimes[idx] > 45 * 60_000) return false;
    const z = impulse[idx];
    if (xauDirection === "LONG" && z <= -atrMult) return true; // USD surging against Gold LONG
    if (xauDirection === "SHORT" && z >= atrMult) return true; // USD dumping against Gold SHORT
    return false;
  };
}

function computeSummary(
  trades: readonly SimTrade[],
  monthCount: number,
  limitPlaced: number,
  limitFilled: number
): SummaryMetrics {
  let wins = 0;
  let losses = 0;
  let breakevens = 0;
  let gw = 0;
  let gl = 0;
  const byMonth = new Map<string, number>();

  let ncEq = INITIAL_EQUITY;
  let ncPeak = INITIAL_EQUITY;
  let ncMaxDd = 0;
  let cEq = INITIAL_EQUITY;
  let cPeak = INITIAL_EQUITY;
  let cMaxDd = 0;

  for (const t of trades) {
    if (t.outcome === "WIN") wins += 1;
    else if (t.outcome === "LOSS") losses += 1;
    else breakevens += 1;
    if (t.netR >= 0) gw += t.netR;
    else gl += Math.abs(t.netR);
    byMonth.set(t.monthId, (byMonth.get(t.monthId) ?? 0) + t.netR);

    ncEq += INITIAL_EQUITY * (t.effectiveRiskPct / 100) * t.netR;
    if (ncEq > ncPeak) ncPeak = ncEq;
    const ncDd = ncPeak > 0 ? ((ncPeak - ncEq) / ncPeak) * 100 : 0;
    if (ncDd > ncMaxDd) ncMaxDd = ncDd;

    cEq += cEq * (t.effectiveRiskPct / 100) * t.netR;
    if (cEq > cPeak) cPeak = cEq;
    const cDd = cPeak > 0 ? ((cPeak - cEq) / cPeak) * 100 : 0;
    if (cDd > cMaxDd) cMaxDd = cDd;
  }

  const netR = gw - gl;
  const w95 = computeWilson95(wins, trades.length);
  const posMonths = Array.from(byMonth.values()).filter((v) => v > 0).length;

  return {
    trades: trades.length,
    wins,
    losses,
    breakevens,
    winRatePct: trades.length > 0 ? Number(((wins / trades.length) * 100).toFixed(1)) : 0,
    wilsonLow: w95.lowPct,
    wilsonHigh: w95.highPct,
    expR: trades.length > 0 ? Number((netR / trades.length).toFixed(3)) : 0,
    netR: Number(netR.toFixed(2)),
    pf: gl > 0 ? Number((gw / gl).toFixed(2)) : gw > 0 ? 99 : 0,
    maxDdR: computeMaxDrawdownR(trades.map((t) => t.netR)),
    posMonths,
    monthCount,
    nonCompReturnPct: Number((((ncEq - INITIAL_EQUITY) / INITIAL_EQUITY) * 100).toFixed(2)),
    nonCompMaxDdPct: Number(ncMaxDd.toFixed(2)),
    compReturnPct: Number((((cEq - INITIAL_EQUITY) / INITIAL_EQUITY) * 100).toFixed(2)),
    compMaxDdPct: Number(cMaxDd.toFixed(2)),
    limitPlaced,
    limitFilled,
    limitFillPct: limitPlaced > 0 ? Number(((limitFilled / limitPlaced) * 100).toFixed(1)) : 100,
  };
}

function maxEligibleGapDuringHold(fillMs: number, exitMs: number, bars: readonly Candle[], startIdx: number): number {
  let maxGap = 0;
  let prev = fillMs;
  for (let i = startIdx; i < bars.length; i++) {
    const t = bars[i].time;
    if (t <= fillMs) {
      prev = t;
      continue;
    }
    if (t > exitMs) break;
    if (isXauMarketClosedUtc(t, bars[i])) continue;
    const g = countMissingEligibleBetween(INSTRUMENT, prev, t);
    if (g > maxGap) maxGap = g;
    prev = t;
  }
  return maxGap;
}

function evaluateConfig(params: {
  label: string;
  cluster: string;
  overrides: StrategyExperimentConfig;
  enforcePolicy: boolean;
  monthBars: Map<string, { bars: Candle[]; startMs: number; endMs: number }>;
  usdLookup?: (barTimeMs: number, direction: "LONG" | "SHORT") => boolean;
}): ConfigResult {
  const { label, cluster, overrides, enforcePolicy, monthBars, usdLookup } = params;
  const costPreset: CostPreset = overrides.costPreset ?? "FINAGE_STRESS";
  const costs = resolveCostModelForPreset(INSTRUMENT, costPreset);
  const profile = MODE_PROFILES[MODE];
  const effectiveMinNetRR = resolveEffectiveMinNetRR(MODE, overrides);
  const resolvedExit = resolveV4ExitConfig(overrides);
  const maxSlots = overrides.maxOpenPositions ?? 1;
  const policy: AutoApprovePolicy = overrides.autoApprovePolicy ?? "AUTO_A_PLUS_A";
  const sizingMode: PortfolioRiskSizingMode = overrides.portfolioRiskSizingMode ?? "FLAT_0_25";

  const riskMgr = new CausalPortfolioRiskManager({
    initialEquityUsd: INITIAL_EQUITY,
    sizingMode,
    enableDrawdownBrake: overrides.enableDrawdownBrake,
    gradeARiskMult: overrides.gradeARiskMult,
  });

  const allTrades: SimTrade[] = [];
  const monthNetR: Record<string, number> = {};
  const blockedCounts: Record<string, number> = {};
  let totalLimitPlaced = 0;
  let totalLimitFilled = 0;
  let multiSlotAdmitted = 0;

  for (const m of TARGET_MONTHS) {
    const pack = monthBars.get(m.id);
    if (!pack || pack.bars.length < 500) continue;
    const { bars, startMs, endMs } = pack;
    let mNet = 0;

    const engine = new StrategyEngine({
      instrument: INSTRUMENT,
      mode: MODE,
      costModel: costs,
      regimeConfig: { newsEvents: [] },
      strategyOverrides: overrides,
      usdImpulseLookup: usdLookup,
      onCandidateResolved: (rec) => {
        if (rec.resolvedAt >= startMs && rec.resolvedAt <= endMs && rec.status !== "CONFIRMED_SIGNAL") {
          blockedCounts[rec.status] = (blockedCounts[rec.status] ?? 0) + 1;
        }
      },
    });

    const pendingOrders: {
      dossier: TradeDossier;
      expiresAt: number;
      maxAdverseGap: number;
      triggerAtr: number;
      isSlot2: boolean;
    }[] = [];
    const activeSlots: ActiveSlot[] = [];

    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i];
      if (bar.time > endMs) break;
      if (isXauMarketClosedUtc(bar.time, bar)) continue;
      if (bar.time < startMs) {
        engine.onClosed1mCandle(bar);
        continue;
      }

      const justFilledIdx = new Set<ActiveSlot>();

      // STEP 1: Process pending orders
      for (let p = pendingOrders.length - 1; p >= 0; p--) {
        if (activeSlots.length >= maxSlots) break;
        const po = pendingOrders[p];
        const forcedFlat = checkForcedFlatExit(INSTRUMENT, bar.time, overrides);
        if (bar.time > po.expiresAt || forcedFlat !== null) {
          pendingOrders.splice(p, 1);
          continue;
        }
        const d = po.dossier;
        const isLimit = (d.entryType ?? "MARKET") === "LIMIT";
        let fillPrice: number | null = null;
        let remCost = 0;
        let plannedRisk = 0;

        if (isLimit) {
          const touched = d.direction === "LONG" ? bar.low <= d.intendedEntry : bar.high >= d.intendedEntry;
          const gapSl = d.direction === "LONG" ? bar.open <= d.stopLoss : bar.open >= d.stopLoss;
          const missedTp =
            d.direction === "LONG"
              ? bar.open >= d.takeProfit || (!touched && bar.high >= d.takeProfit)
              : bar.open <= d.takeProfit || (!touched && bar.low <= d.takeProfit);
          if (gapSl || missedTp) {
            pendingOrders.splice(p, 1);
            continue;
          }
          if (!touched) continue;
          const fc = estimateRoundTripCost(INSTRUMENT, d.intendedEntry, costs, undefined, "LIMIT");
          fillPrice =
            d.direction === "LONG"
              ? d.intendedEntry + fc.entryEmbeddedCost
              : d.intendedEntry - fc.entryEmbeddedCost;
          remCost = fc.remainingExitCost;
        } else {
          const fc = estimateRoundTripCost(INSTRUMENT, bar.open, costs, undefined, "MARKET");
          fillPrice =
            d.direction === "LONG" ? bar.open + fc.entryEmbeddedCost : bar.open - fc.entryEmbeddedCost;
          remCost = fc.remainingExitCost;
          const advGap = d.direction === "LONG" ? bar.open - d.intendedEntry : d.intendedEntry - bar.open;
          const gapSl = d.direction === "LONG" ? fillPrice <= d.stopLoss : fillPrice >= d.stopLoss;
          const gapTp = d.direction === "LONG" ? fillPrice >= d.takeProfit : fillPrice <= d.takeProfit;
          if (gapSl || gapTp || advGap > po.maxAdverseGap) {
            pendingOrders.splice(p, 1);
            continue;
          }
        }

        const rawRisk = d.direction === "LONG" ? fillPrice - d.stopLoss : d.stopLoss - fillPrice;
        const rawRew = d.direction === "LONG" ? d.takeProfit - fillPrice : fillPrice - d.takeProfit;
        plannedRisk = rawRisk + remCost;
        const actualNetRR = plannedRisk > 0 ? (rawRew - remCost) / plannedRisk : 0;
        const minReq = d.wideStopRecovered ? Math.max(effectiveMinNetRR, 1.25) : effectiveMinNetRR;
        if (plannedRisk <= 0 || actualNetRR < minReq) {
          pendingOrders.splice(p, 1);
          continue;
        }

        const tier = classifyTradeRiskTier(d);
        let { riskUsd, riskPct } = riskMgr.getRiskUsd(tier);
        if (riskPct <= 0) {
          pendingOrders.splice(p, 1);
          continue;
        }
        // Cap combined open risk for slot #2 at <= 1.25x base risk
        if (po.isSlot2 && activeSlots.length >= 1) {
          const baseRiskPct = riskMgr.getEffectiveRiskPct("A_PLUS").riskPct;
          const openRiskPct = activeSlots.reduce((acc, s) => acc + s.riskPct, 0);
          const remainingBudget = Math.max(0, 1.25 * baseRiskPct - openRiskPct);
          if (remainingBudget <= 0) {
            pendingOrders.splice(p, 1);
            continue;
          }
          if (riskPct > remainingBudget) {
            const scale = remainingBudget / riskPct;
            riskPct = Number(remainingBudget.toFixed(4));
            riskUsd *= scale;
          }
          multiSlotAdmitted += 1;
        }

        if (isLimit) totalLimitFilled += 1;
        const slot: ActiveSlot = {
          dossier: d,
          fillTime: bar.time,
          fillIdx: i,
          entryPrice: fillPrice,
          stopLoss: d.stopLoss,
          takeProfit: d.takeProfit,
          riskUsd,
          riskPct,
          tier,
          remainingCostPerUnit: remCost,
          plannedRiskPerUnit: plannedRisk,
          mfeR: 0,
          maeR: 0,
          barsHeld: 0,
          lastSeenBarTime: bar.time,
          tp1Price: d.tp1Price,
          tp1Fraction: d.tp1Fraction,
          runnerBeOffsetR: d.runnerBeOffsetR,
          beProtectStopOffsetR: resolvedExit.beProtectStopOffsetR,
          triggerAtr: po.triggerAtr,
        };
        if (isLimit) justFilledIdx.add(slot);
        activeSlots.push(slot);
        engine.notifyTradeOpened(bar.time);
        pendingOrders.splice(p, 1);
      }

      // STEP 2: Evaluate all active slots
      for (let s = activeSlots.length - 1; s >= 0; s--) {
        const slot = activeSlots[s];
        const confirmedSwingStop =
          resolvedExit.swingTrailMinMfeR !== undefined
            ? getLatestConfirmedSwingStop({
                candles: engine.getCandles(slot.dossier.triggerTimeframe),
                direction: slot.dossier.direction,
                atr: slot.triggerAtr,
                tickSize: costs.tickSize,
              })
            : undefined;

        const stepRes = evaluateActiveBarPhysics({
          instrument: INSTRUMENT,
          pos: slot,
          bar,
          justFilledLimitOnThisBar: justFilledIdx.has(slot),
          tickSize: costs.tickSize,
          breakevenAtR: resolvedExit.breakevenAtR,
          strategyOverrides: overrides,
          confirmedSwingStop,
        });

        if (stepRes.closed && stepRes.netR !== undefined) {
          const d = slot.dossier;
          const gap = maxEligibleGapDuringHold(slot.fillTime, bar.time, bars, slot.fillIdx);
          const trade: SimTrade = {
            monthId: m.id,
            dossierId: d.id,
            signalTime: d.triggerCandleTime,
            fillTime: slot.fillTime,
            exitTime: bar.time,
            direction: d.direction,
            playbookId: d.playbookId ?? d.setupArchetype ?? "UNKNOWN",
            magnetSwept: d.magnetSwept,
            session: d.session,
            setupGrade: d.setupGrade,
            riskTier: slot.tier,
            effectiveRiskPct: slot.riskPct,
            netR: Number(stepRes.netR.toFixed(3)),
            outcome: stepRes.outcome ?? "LOSS",
            exitReason: stepRes.exitReason,
            crossedOutage: gap > OUTAGE_GAP_MINS,
            entryType: d.entryType ?? "MARKET",
            wideStopRecovered: d.wideStopRecovered,
            adrUsedPct: d.psychologyContext?.adrUsedPct ?? 0,
          };
          allTrades.push(trade);
          mNet += trade.netR;
          riskMgr.recordClosedTrade({ riskUsd: slot.riskUsd, netR: stepRes.netR });
          engine.notifyTradeClosed(bar.time, trade.outcome, stepRes.netR, {
            magnetPrice: d.magnetPrice,
            magnetKind: d.magnetSwept,
            direction: d.direction,
            atr: slot.triggerAtr,
          });
          activeSlots.splice(s, 1);
        }
      }

      // STEP 3: Feed bar to engine
      const dossier = engine.onClosed1mCandle(bar);
      if (dossier && dossier.triggerCandleTime >= startMs && dossier.triggerCandleTime <= endMs) {
        if (enforcePolicy && !isDossierAdmittedByPolicy(dossier, policy)) {
          blockedCounts["POLICY_BLOCKED"] = (blockedCounts["POLICY_BLOCKED"] ?? 0) + 1;
          continue;
        }
        const totalCommitted = activeSlots.length + pendingOrders.length;
        if (totalCommitted >= maxSlots) continue;

        let isSlot2 = false;
        if (maxSlots === 2 && activeSlots.length === 1) {
          const s1 = activeSlots[0];
          const atr15 = getLatestAtr(engine.getCandles("15m"), 14) ?? s1.triggerAtr;
          const s1RiskReduced = s1.mfeR >= 0.9 || Boolean(s1.breakevenMoved);
          const diffPlaybook = (dossier.playbookId ?? "") !== (s1.dossier.playbookId ?? "");
          const sameMagnet = Math.abs(dossier.magnetPrice - s1.dossier.magnetPrice) <= 0.6 * atr15;
          const isQualifiedAPlus = dossier.setupGrade === "A+" && !dossier.magnetSwept.startsWith("P1_FVG");
          if ((!s1RiskReduced && !diffPlaybook) || sameMagnet || !isQualifiedAPlus) {
            blockedCounts["MULTI_SLOT_FILTERED"] = (blockedCounts["MULTI_SLOT_FILTERED"] ?? 0) + 1;
            continue;
          }
          isSlot2 = true;
        } else if (activeSlots.length > 0 || pendingOrders.length > 0) {
          continue;
        }

        const trigAtr = getLatestAtr(engine.getCandles(dossier.triggerTimeframe), 14) ?? 1;
        const isLimit = (dossier.entryType ?? "MARKET") === "LIMIT";
        if (isLimit) totalLimitPlaced += 1;
        const expiryMin = isLimit
          ? dossier.limitExpiryMinutes ?? profile.entryExpiryMinutes
          : profile.entryExpiryMinutes;
        pendingOrders.push({
          dossier,
          expiresAt: bar.time + expiryMin * 60_000,
          maxAdverseGap: 0.35 * trigAtr,
          triggerAtr: trigAtr,
          isSlot2,
        });
      }
    }

    monthNetR[m.id] = Number(mNet.toFixed(2));
  }

  const monthCount = Object.keys(monthNetR).length;
  const exOutageTrades = allTrades.filter((t) => !t.crossedOutage);
  return {
    label,
    cluster,
    overrides,
    enforcePolicy,
    trades: allTrades,
    raw: computeSummary(allTrades, monthCount, totalLimitPlaced, totalLimitFilled),
    exOutage: computeSummary(exOutageTrades, monthCount, totalLimitPlaced, totalLimitFilled),
    monthNetR,
    blockedCounts,
    limitPlaced: totalLimitPlaced,
    limitFilled: totalLimitFilled,
    multiSlotAdmitted,
  };
}

function formatDeltaTrades(base: ConfigResult, cand: ConfigResult): string {
  const baseIds = new Set(base.trades.map((t) => t.dossierId));
  const added = cand.trades.filter((t) => !baseIds.has(t.dossierId) && !t.crossedOutage);
  if (added.length === 0) return "0 added";
  let gw = 0;
  let gl = 0;
  const byMonth = new Map<string, number>();
  for (const t of added) {
    if (t.netR >= 0) gw += t.netR;
    else gl += Math.abs(t.netR);
    byMonth.set(t.monthId, (byMonth.get(t.monthId) ?? 0) + t.netR);
  }
  const pf = gl > 0 ? gw / gl : gw > 0 ? 99 : 0;
  const posM = Array.from(byMonth.values()).filter((v) => v > 0).length;
  const mCount = byMonth.size;
  const net = gw - gl;
  return `${added.length} added | Net ${net >= 0 ? "+" : ""}${net.toFixed(2)}R | PF ${pf.toFixed(2)} | PosM ${posM}/${mCount} (${mCount > 0 ? ((posM / mCount) * 100).toFixed(0) : 0}%)`;
}

function printRow(r: ConfigResult): string {
  const e = r.exOutage;
  const rw = r.raw;
  return `| ${r.label} | ${e.trades} | ${e.wins}/${e.losses}/${e.breakevens} | ${e.winRatePct.toFixed(1)}% [${e.wilsonLow.toFixed(0)}-${e.wilsonHigh.toFixed(0)}] | ${e.expR >= 0 ? "+" : ""}${e.expR.toFixed(3)}R | ${e.netR >= 0 ? "+" : ""}${e.netR.toFixed(2)}R (raw ${rw.netR >= 0 ? "+" : ""}${rw.netR.toFixed(2)}R) | ${e.pf.toFixed(2)} | ${e.maxDdR.toFixed(2)}R | ${e.limitFillPct.toFixed(0)}% | ${e.posMonths}/${e.monthCount} | ${e.nonCompReturnPct.toFixed(1)}% / ${e.nonCompMaxDdPct.toFixed(1)}% | ${e.compReturnPct.toFixed(1)}% / ${e.compMaxDdPct.toFixed(1)}% |`;
}

const TABLE_HDR =
  `| Config | N | W/L/BE | WR% [95% CI] | Exp R | Net R (Ex-Out / Raw) | PF | MaxDD R | LimFill% | PosM | NC Ret/DD | Comp Ret/DD |\n` +
  `| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`;

async function main() {
  loadLocalEnv();
  const args = process.argv.slice(2);
  const partArg = args.find((a) => a.startsWith("--part="))?.split("=")[1];
  const clusterArg = args.find((a) => a.startsWith("--cluster="))?.split("=")[1];
  const doFetchEur = args.includes("--fetch-eurusd");
  const writeReport = args.includes("--write-report");

  const db = openCacheDb();
  if (doFetchEur) {
    await fetchEurusdForActiveMonths(db, process.env.FINAGE_API_KEY?.trim() ?? "");
  }

  const monthBars = new Map<string, { bars: Candle[]; startMs: number; endMs: number }>();
  for (const m of TARGET_MONTHS) {
    const startMs = Date.parse(`${m.startIso}T00:00:00Z`);
    const endMs = Date.parse(`${m.endIso}T00:00:00Z`) + 86_400_000 - 1;
    const warmStartMs = startMs - WARMUP_DAYS * 86_400_000;
    const bars = loadBars(db, INSTRUMENT, warmStartMs, endMs);
    if (bars.length >= 500) {
      monthBars.set(m.id, { bars, startMs, endMs });
    }
  }

  const eurBars = loadBars(
    db,
    "EURUSD",
    Date.parse("2026-01-01T00:00:00Z"),
    Date.parse("2026-12-27T00:00:00Z")
  );
  db.close();

  const shouldRun = (cNum: number): boolean => {
    if (clusterArg) return clusterArg === String(cNum);
    if (partArg === "a") return cNum >= 1 && cNum <= 5;
    if (partArg === "b") return cNum >= 6 && cNum <= 10;
    return true;
  };

  const outLines: string[] = [];
  const log = (s: string) => {
    console.log(s);
    outLines.push(s);
  };

  log(`# V4.3_PRECISION Ablation Report (Ex-Outage Primary)`);
  log(`Cached XAUUSD months loaded: ${monthBars.size} | Cached EURUSD 1m bars: ${eurBars.length}\n`);

  const c3b = evaluateConfig({
    label: "C3b_GATES_DR88 (BASE)",
    cluster: "BASE",
    overrides: C3B_BASE,
    enforcePolicy: false,
    monthBars,
  });

  log(`## Baseline Reference`);
  log(TABLE_HDR);
  log(printRow(c3b));
  log(`Monthly Net R (raw): ${Object.entries(c3b.monthNetR).map(([k, v]) => `${k}:${v >= 0 ? "+" : ""}${v}`).join(" | ")}\n`);

  const results: ConfigResult[] = [c3b];

  const runCluster = (title: string, configs: { label: string; cluster: string; overrides: StrategyExperimentConfig; enforcePolicy?: boolean; usdLookup?: (t: number, d: "LONG" | "SHORT") => boolean }[], showAddedDelta = false) => {
    log(`## ${title}`);
    log(TABLE_HDR);
    for (const cfg of configs) {
      const r = evaluateConfig({
        label: cfg.label,
        cluster: cfg.cluster,
        overrides: cfg.overrides,
        enforcePolicy: cfg.enforcePolicy ?? false,
        monthBars,
        usdLookup: cfg.usdLookup,
      });
      results.push(r);
      log(printRow(r));
      if (showAddedDelta) {
        log(`  -> Standalone newly-added: ${formatDeltaTrades(c3b, r)}`);
      }
    }
    log("");
  };

  if (shouldRun(1)) {
    runCluster("Cluster 1: Hybrid Entry Execution", [
      { label: "C1_LIMIT_25_WIDE_1_2", cluster: "C1", overrides: { ...C3B_BASE, hybridEntryMode: "LIMIT_25_ON_WIDE_1_2" } },
      { label: "C1_LIMIT_38_WIDE_1_2", cluster: "C1", overrides: { ...C3B_BASE, hybridEntryMode: "LIMIT_38_ON_WIDE_1_2" } },
    ]);
  }

  if (shouldRun(2)) {
    runCluster("Cluster 2: P3 Range Sweep Depth & Rejection Wick", [
      { label: "C2_P3_DEPTH_0_15", cluster: "C2", overrides: { ...C3B_BASE, p3MinSweepDepthAtr: 0.15 } },
      { label: "C2_P3_DEPTH_0_20", cluster: "C2", overrides: { ...C3B_BASE, p3MinSweepDepthAtr: 0.2 } },
      { label: "C2_P3_WICK_0_40", cluster: "C2", overrides: { ...C3B_BASE, p3MinRejectionWickRatio: 0.4 } },
      { label: "C2_P3_D015_W040", cluster: "C2", overrides: { ...C3B_BASE, p3MinSweepDepthAtr: 0.15, p3MinRejectionWickRatio: 0.4 } },
    ]);
  }

  if (shouldRun(3)) {
    runCluster("Cluster 3: Level Exhaustion & Magnet Loss Streak Lock", [
      { label: "C3_MAX_SWEEPS_1", cluster: "C3", overrides: { ...C3B_BASE, maxSweepsPerLevelPerSession: 1 } },
      { label: "C3_MAX_SWEEPS_2", cluster: "C3", overrides: { ...C3B_BASE, maxSweepsPerLevelPerSession: 2 } },
      { label: "C3_LOCK_MAGNET_2", cluster: "C3", overrides: { ...C3B_BASE, lockMagnetAfterConsecutiveLosses: 2 } },
      { label: "C3_SWEEP2_LOCK2", cluster: "C3", overrides: { ...C3B_BASE, maxSweepsPerLevelPerSession: 2, lockMagnetAfterConsecutiveLosses: 2 } },
    ]);
  }

  if (shouldRun(4)) {
    runCluster("Cluster 4: LBMA Auction Fix Guard (GMT/BST + UK Bank Holidays)", [
      { label: "C4_LBMA_AUCTION_10M", cluster: "C4", overrides: { ...C3B_BASE, lbmaFixGuard: "SKIP_AUCTION_10M" } },
      { label: "C4_LBMA_PM_FIX_20M", cluster: "C4", overrides: { ...C3B_BASE, lbmaFixGuard: "SKIP_PM_FIX_20M" } },
    ]);
  }

  if (shouldRun(5)) {
    runCluster("Cluster 5: Exit Architecture (Pay-Yourself-First vs Hybrid vs Trail)", [
      { label: "C5_FIXED_1_15", cluster: "C5", overrides: { ...C3B_BASE, exitModel: "FIXED_1_15" } },
      { label: "C5_BE_PROTECT_1_10R", cluster: "C5", overrides: { ...C3B_BASE, exitModel: "BE_PROTECT_1_10R" } },
      { label: "C5_HYBRID_FIX_SPLIT60", cluster: "C5", overrides: { ...C3B_BASE, exitModel: "HYBRID_TREND_FIX_RANGE_SPLIT60" } },
      { label: "C5_SWING_HL_LH_TRAIL", cluster: "C5", overrides: { ...C3B_BASE, exitModel: "SWING_HL_LH_TRAIL" } },
    ]);
  }

  if (shouldRun(6)) {
    runCluster("Cluster 6: Conviction Policy & Tiered Sizing + DD Brake", [
      { label: "C6_POLICY_A_PLUS_A_FLAT", cluster: "C6", overrides: { ...C3B_BASE, portfolioRiskSizingMode: "FLAT_0_25" }, enforcePolicy: true },
      { label: "C6_POLICY_A_PLUS_ONLY", cluster: "C6", overrides: { ...C3B_BASE, autoApprovePolicy: "AUTO_A_PLUS_ONLY", portfolioRiskSizingMode: "FLAT_0_25" }, enforcePolicy: true },
      { label: "C6_TIER050_A050_BRAKE", cluster: "C6", overrides: { ...C3B_BASE, portfolioRiskSizingMode: "TIERED_0_50", gradeARiskMult: 0.5, enableDrawdownBrake: true }, enforcePolicy: true },
      { label: "C6_TIER050_A025_BRAKE", cluster: "C6", overrides: { ...C3B_BASE, portfolioRiskSizingMode: "TIERED_0_50", gradeARiskMult: 0.25, enableDrawdownBrake: true }, enforcePolicy: true },
      { label: "C6_TIER075_A050_BRAKE", cluster: "C6", overrides: { ...C3B_BASE, portfolioRiskSizingMode: "TIERED_0_75", gradeARiskMult: 0.5, enableDrawdownBrake: true }, enforcePolicy: true },
      { label: "C6_TIER100_A050_BRAKE", cluster: "C6", overrides: { ...C3B_BASE, portfolioRiskSizingMode: "TIERED_1_00", gradeARiskMult: 0.5, enableDrawdownBrake: true }, enforcePolicy: true },
      { label: "C6_TIER100_PLUS_HATR", cluster: "C6", overrides: { ...C3B_BASE, autoApprovePolicy: "AUTO_A_PLUS_PLUS_HIGH_ATR", portfolioRiskSizingMode: "TIERED_1_00", gradeARiskMult: 0.5, enableDrawdownBrake: true }, enforcePolicy: true },
    ]);
  }

  if (shouldRun(7)) {
    const lk15 = buildUsdImpulseLookup(eurBars, 1.5);
    const lk20 = buildUsdImpulseLookup(eurBars, 2.0);
    if (lk15 && lk20) {
      runCluster("Cluster 7: Real EURUSD Cross-Asset USD-Impulse Veto", [
        { label: "C7_USD_IMPULSE_1_5", cluster: "C7", overrides: { ...C3B_BASE, usdImpulseVeto: true, usdImpulseAtrMult: 1.5 }, usdLookup: lk15 },
        { label: "C7_USD_IMPULSE_2_0", cluster: "C7", overrides: { ...C3B_BASE, usdImpulseVeto: true, usdImpulseAtrMult: 2.0 }, usdLookup: lk20 },
      ]);
    } else {
      log(`## Cluster 7: Real EURUSD Cross-Asset USD-Impulse Veto\nSkipped (EURUSD cache has ${eurBars.length} bars; re-run with --fetch-eurusd).\n`);
    }
  }

  if (shouldRun(8)) {
    runCluster(
      "Cluster 8 (Track B): P2_SESSION_BOS_RETEST Signal Expansion",
      [
        {
          label: "C8_P2_BOS_RETEST",
          cluster: "C8",
          overrides: {
            ...C3B_BASE,
            enabledPlaybooks: [
              "TREND_VALUE_PULLBACK",
              "SESSION_BOS_CONTINUATION",
              "RANGE_SWEEP_REVERSION",
              "P2_SESSION_BOS_RETEST",
            ],
          },
        },
      ],
      true
    );
  }

  if (shouldRun(9)) {
    runCluster(
      "Cluster 9 (Track B): SMART_TREND_150 ADR Policy",
      [
        {
          label: "C9_ADR_SMART_TREND_150",
          cluster: "C9",
          overrides: { ...C3B_BASE, adrPolicy: "SMART_TREND_150" },
        },
      ],
      true
    );
  }

  if (shouldRun(10)) {
    runCluster(
      "Cluster 10 (Track B): Wide-Stop Limit Recovery & Controlled Multi-Slot (2)",
      [
        {
          label: "C10_WIDE_STOP_LIM_40",
          cluster: "C10",
          overrides: { ...C3B_BASE, wideStopLimitRecovery: "LIMIT_40_PCT" },
        },
        {
          label: "C10_WIDE_STOP_LIM_50",
          cluster: "C10",
          overrides: { ...C3B_BASE, wideStopLimitRecovery: "LIMIT_50_PCT" },
        },
        {
          label: "C10_MULTI_SLOT_2",
          cluster: "C10",
          overrides: { ...C3B_BASE, maxOpenPositions: 2 },
        },
      ],
      true
    );
  }

  if (args.includes("--combo")) {
    const lk15 = buildUsdImpulseLookup(eurBars, 1.5);
    runCluster("COMBO_BEST_V43 (Proven Track A Winners Combined)", [
      {
        label: "COMBO_SWEEP2_USD15_057",
        cluster: "COMBO",
        overrides: {
          ...C3B_BASE,
          maxSweepsPerLevelPerSession: 2,
          usdImpulseVeto: true,
          usdImpulseAtrMult: 1.5,
          costPreset: "FINAGE_STRESS",
        },
        usdLookup: lk15,
      },
      {
        label: "COMBO_SW2_USD15_LBMA_057",
        cluster: "COMBO",
        overrides: {
          ...C3B_BASE,
          maxSweepsPerLevelPerSession: 2,
          usdImpulseVeto: true,
          usdImpulseAtrMult: 1.5,
          lbmaFixGuard: "SKIP_PM_FIX_20M",
          costPreset: "FINAGE_STRESS",
        },
        usdLookup: lk15,
      },
      {
        label: "COMBO_SWEEP2_USD15_040",
        cluster: "COMBO",
        overrides: {
          ...C3B_BASE,
          maxSweepsPerLevelPerSession: 2,
          usdImpulseVeto: true,
          usdImpulseAtrMult: 1.5,
          costPreset: "MODERATE_LIVE",
        },
        usdLookup: lk15,
      },
      {
        label: "COMBO_SWEEP2_USD15_025",
        cluster: "COMBO",
        overrides: {
          ...C3B_BASE,
          maxSweepsPerLevelPerSession: 2,
          usdImpulseVeto: true,
          usdImpulseAtrMult: 1.5,
          costPreset: "RAW_ECN",
        },
        usdLookup: lk15,
      },
    ]);
  }

  // Cost sensitivity comparison on C3b across broker-grounded presets
  if (!args.includes("--combo") && (!partArg || partArg === "b")) {
    runCluster("Cost Sensitivity (C3b_GATES_DR88 across Broker Cost Presets)", [
      { label: "COST_MODERATE_0_40", cluster: "COST", overrides: { ...C3B_BASE, costPreset: "MODERATE_LIVE" } },
      { label: "COST_RAW_ECN_0_25", cluster: "COST", overrides: { ...C3B_BASE, costPreset: "RAW_ECN" } },
    ]);

    // Check strict Track A gates on best Track A candidate
    const trackA = results.filter((r) => ["C1", "C2", "C3", "C4", "C5", "C6", "C7"].includes(r.cluster));
    const passingA = trackA.filter(
      (r) =>
        r.exOutage.pf > c3b.exOutage.pf &&
        r.exOutage.maxDdR < c3b.exOutage.maxDdR &&
        r.exOutage.posMonths >= 6 &&
        r.exOutage.maxDdR <= 8.5 &&
        r.exOutage.pf >= 1.55
    );
    log(`## Strict Track A Promotion Gate Verdict (vs C3b Ex-Outage PF=${c3b.exOutage.pf.toFixed(2)}, MaxDD=${c3b.exOutage.maxDdR.toFixed(2)}R)`);
    if (passingA.length > 0) {
      log(`**PASS:** ${passingA.map((x) => `${x.label} (PF ${x.exOutage.pf.toFixed(2)}, MaxDD ${x.exOutage.maxDdR.toFixed(2)}R, PosM ${x.exOutage.posMonths}/${x.exOutage.monthCount})`).join("; ")}`);
    } else {
      const best = [...trackA].sort((a, b) => b.exOutage.pf - a.exOutage.pf)[0];
      log(
        `**FAIL — NO PROMOTION:** 0 single-cluster Track A candidates cleared all gates simultaneously. Best PF: ${best ? `${best.label} (PF ${best.exOutage.pf.toFixed(2)}, MaxDD ${best.exOutage.maxDdR.toFixed(2)}R, PosM ${best.exOutage.posMonths}/${best.exOutage.monthCount})` : "N/A"}.`
      );
    }
  }

  if (writeReport) {
    const reportPath = path.join(process.cwd(), "docs", "V4_3_ABLATION_REPORT.md");
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, outLines.join("\n") + "\n", "utf8");
    console.log(`\nSaved report to ${reportPath}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
