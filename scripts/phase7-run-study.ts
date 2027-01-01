import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { annotateSignalsWithMarketContextStream } from "../src/core/market-context";
import { resolveScalpProfile } from "../src/core/production-profiles";
import { analyzeMergedCandlesStartToEnd } from "../src/core/range-analyzer";
import { computeWilson95 } from "../src/core/sim-helpers";
import {
  resolveCostModelForPreset,
  type Candle,
  type CostPreset,
  type TradeDossier,
  type TradeMarketContextAssessment,
} from "../src/core/types";

const ARCHIVE_PATH = path.join(process.cwd(), "data", "phase02b-candles.sqlite");
const OUT_PATH = path.join(process.cwd(), "data", "audit", "phase07-results.json");
const DAY_MS = 86_400_000;
const WARMUP_DAYS = 24;

const WINDOWS = [
  { id: "2024", startIso: "2024-01-01", endIso: "2024-12-31" },
  { id: "2025_H1", startIso: "2025-01-01", endIso: "2025-06-30" },
  { id: "2026", startIso: "2026-01-01", endIso: "2026-12-29" },
] as const;

const COST_PRESETS: CostPreset[] = ["RAW_ECN", "MODERATE_LIVE", "FINAGE_STRESS"];
const PROFILES = ["V4_5_COMPOUNDER", "C1_SELECTIVE_LIQUIDITY"] as const;

interface EnrichedTrade {
  profileId: string;
  costPreset: CostPreset;
  windowId: string;
  id: string;
  direction: "LONG" | "SHORT";
  playbookId: string;
  triggerTimeIso: string;
  entry: number;
  sl: number;
  tp: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  netR: number;
  maeR: number;
  mfeR: number;
  ctx: TradeMarketContextAssessment;
}

interface GroupStats {
  label: string;
  n: number;
  wins: number;
  losses: number;
  be: number;
  wrPct: number;
  wilsonLowPct: number;
  wilsonHighPct: number;
  netR: number;
  expR: number;
  pf: number;
  avgMaeR: number;
  avgMfeR: number;
  byYear: Record<string, { n: number; wins: number; wrPct: number; netR: number }>;
}

function round(v: number, dp = 2): number {
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

function loadCandles(db: Database.Database, startMs: number, endMs: number): Candle[] {
  const rows = db
    .prepare(
      `SELECT time, open, high, low, close, volume FROM candles_cache
       WHERE instrument = 'XAUUSD' AND time >= ? AND time <= ?
       ORDER BY time ASC`
    )
    .all(startMs, endMs) as Candle[];
  return rows.map((r) => ({ ...r, completeness: 1 }));
}

function summarizeGroup(label: string, trades: EnrichedTrade[]): GroupStats {
  const n = trades.length;
  const wins = trades.filter((t) => t.outcome === "WIN").length;
  const losses = trades.filter((t) => t.outcome === "LOSS").length;
  const be = trades.filter((t) => t.outcome === "BREAKEVEN").length;
  const netR = round(trades.reduce((s, t) => s + t.netR, 0), 2);
  const gp = trades.filter((t) => t.netR > 0).reduce((s, t) => s + t.netR, 0);
  const gl = Math.abs(trades.filter((t) => t.netR < 0).reduce((s, t) => s + t.netR, 0));
  const pf = gl > 0 ? round(gp / gl, 2) : gp > 0 ? 99 : 0;
  const ci = computeWilson95(wins, n);
  const byYear: GroupStats["byYear"] = {};
  for (const w of WINDOWS) {
    const sub = trades.filter((t) => t.windowId === w.id);
    const sw = sub.filter((t) => t.outcome === "WIN").length;
    byYear[w.id] = {
      n: sub.length,
      wins: sw,
      wrPct: sub.length > 0 ? round((sw / sub.length) * 100, 1) : 0,
      netR: round(sub.reduce((s, t) => s + t.netR, 0), 2),
    };
  }
  return {
    label,
    n,
    wins,
    losses,
    be,
    wrPct: n > 0 ? round((wins / n) * 100, 1) : 0,
    wilsonLowPct: round(ci.lowPct, 1),
    wilsonHighPct: round(ci.highPct, 1),
    netR,
    expR: n > 0 ? round(netR / n, 3) : 0,
    pf,
    avgMaeR: n > 0 ? round(trades.reduce((s, t) => s + t.maeR, 0) / n, 2) : 0,
    avgMfeR: n > 0 ? round(trades.reduce((s, t) => s + t.mfeR, 0) / n, 2) : 0,
    byYear,
  };
}

function groupBy(trades: EnrichedTrade[], fn: (t: EnrichedTrade) => string): GroupStats[] {
  const m = new Map<string, EnrichedTrade[]>();
  for (const t of trades) {
    const k = fn(t);
    const arr = m.get(k);
    if (arr) arr.push(t);
    else m.set(k, [t]);
  }
  return [...m.entries()]
    .map(([k, arr]) => summarizeGroup(k, arr))
    .sort((a, b) => b.n - a.n);
}

function computeBreakdowns(trades: EnrichedTrade[]) {
  return {
    overall: summarizeGroup("ALL", trades),
    htfAlignment: groupBy(trades, (t) => t.ctx.htfAlignment),
    marketCondition: groupBy(trades, (t) => t.ctx.marketCondition),
    srProximity: groupBy(trades, (t) => {
      const supD = t.ctx.nearestSupport?.distanceAtr;
      const resD = t.ctx.nearestResistance?.distanceAtr;
      const nearSup = supD !== null && supD !== undefined && supD <= 0.45;
      const nearRes = resD !== null && resD !== undefined && resD <= 0.45;
      if (nearSup && nearRes) return "BETWEEN_NEAR_SR";
      if (nearSup) return "NEAR_SUPPORT_<=0.45ATR";
      if (nearRes) return "NEAR_RESISTANCE_<=0.45ATR";
      return "AWAY_FROM_SR";
    }),
    levelFreshVsTested: groupBy(trades, (t) => {
      const kl = t.ctx.keyTradingLevel;
      if (!kl) return "NO_KEY_LEVEL";
      if (kl.lifecycle === "FRESH") return "FRESH";
      if (kl.lifecycle === "TESTED") return "TESTED";
      if (kl.lifecycle === "RECLAIMED" || kl.lifecycle === "SWEPT") return "SWEPT_OR_RECLAIMED";
      if (kl.lifecycle === "BROKEN" || kl.lifecycle === "RETESTED") return "BROKEN_OR_RETESTED";
      return kl.lifecycle;
    }),
    liquidityStatus: groupBy(trades, (t) => t.ctx.liquidityStatus),
    rejectionStrength: groupBy(trades, (t) => t.ctx.m5Reaction.reactionStrength),
    pullbackVsOverextended: groupBy(trades, (t) => {
      if (t.ctx.chasingMove) return "OVEREXTENDED_CHASING";
      if (
        t.ctx.entryLocation === "TREND_PULLBACK" ||
        t.ctx.secondaryLocationTags.includes("TREND_PULLBACK")
      ) {
        return "TREND_PULLBACK";
      }
      return "OTHER_LOCATION";
    }),
    boundaryVsEquilibrium: groupBy(trades, (t) => {
      const tags = [t.ctx.entryLocation, ...t.ctx.secondaryLocationTags];
      if (tags.includes("RANGE_BOUNDARY")) return "RANGE_BOUNDARY";
      if (tags.includes("MIDDLE_OF_RANGE") || tags.includes("EQUILIBRIUM")) return "EQUILIBRIUM_MIDDLE";
      if (tags.includes("PREMIUM")) return "PREMIUM";
      if (tags.includes("DISCOUNT")) return "DISCOUNT";
      return "OTHER";
    }),
    targetSpaceR: groupBy(trades, (t) => {
      const r = t.ctx.availableTradingSpaceR;
      if (r === null) return "UNMAPPED";
      if (r < 0.5) return "<0.50R";
      if (r < 1.0) return "0.50-0.99R";
      if (r < 1.5) return "1.00-1.49R";
      return ">=1.50R";
    }),
    direction: groupBy(trades, (t) => (t.direction === "LONG" ? "BUY" : "SELL")),
    playbook: groupBy(trades, (t) => t.playbookId),
    costToRiskWarning: groupBy(trades, (t) =>
      t.ctx.costToRiskRatio > 0.11 ? "COST_>11%" : t.ctx.costToRiskRatio >= 0.07 ? "COST_7-11%" : "COST_<7%"
    ),
    shadowWarnings: (() => {
      const codes = [
        "CONFLICTING_HTF_STRUCTURE",
        "UNCLEAR_DIRECTION",
        "MIDDLE_OF_RANGE_ENTRY",
        "LATE_OVEREXTENDED_ENTRY",
        "INSUFFICIENT_ROOM_TO_OPPOSING",
        "WEAK_REJECTION",
        "UNCONFIRMED_BREAKOUT",
        "CONSUMED_LIQUIDITY",
        "EXCESSIVE_COST_TO_RISK",
        "INSUFFICIENT_HISTORY",
      ];
      return codes.map((c) =>
        summarizeGroup(
          c,
          trades.filter((t) => t.ctx.warnings.includes(c as never))
        )
      );
    })(),
  };
}

function runWindow(win: (typeof WINDOWS)[number]): EnrichedTrade[] {
  const db = new Database(ARCHIVE_PATH, { readonly: true });
  const trades: EnrichedTrade[] = [];
  const startMs = Date.parse(`${win.startIso}T00:00:00Z`);
  const endMs = Date.parse(`${win.endIso}T23:59:59.999Z`);
  const warmupStartMs = startMs - WARMUP_DAYS * DAY_MS;
  console.log(`[P7] Loading XAUUSD ${win.id} (${win.startIso}..${win.endIso})...`);
  const candles = loadCandles(db, warmupStartMs, endMs);
  console.log(`[P7] Loaded ${candles.length.toLocaleString()} 1m bars.`);
  db.close();

  for (const profileId of PROFILES) {
    for (const costPreset of COST_PRESETS) {
      const t0 = Date.now();
      const prof = resolveScalpProfile("XAUUSD", profileId);
      const costModel = resolveCostModelForPreset("XAUUSD", costPreset);
      const analysis = analyzeMergedCandlesStartToEnd({
        instrument: "XAUUSD",
        mode: "SCALP",
        candles1m: candles,
        analysisStartMs: startMs,
        analysisEndMs: endMs,
        costModel,
        strategyOverrides: { ...prof.overrides, costPreset },
        autoApprovePolicy: prof.overrides.autoApprovePolicy ?? "AUTO_A_PLUS_PLUS_HIGH_ATR",
      });

      const { assessmentsById } = annotateSignalsWithMarketContextStream({
        instrument: "XAUUSD",
        candles1m: candles,
        dossiers: analysis.signals,
      });

      const physById = new Map(analysis.signalPhysics.map((p) => [p.dossierId, p]));
      let closedCount = 0;
      for (const s of analysis.signals as TradeDossier[]) {
        const p = physById.get(s.id);
        const ctx = assessmentsById.get(s.id);
        if (!p || !ctx || p.overlapSkipped || p.netR === null) continue;
        if (p.fillTime === null || p.exitTime === null) continue;
        if (p.simStatus !== "WIN" && p.simStatus !== "LOSS" && p.simStatus !== "BREAKEVEN") continue;
        closedCount += 1;
        trades.push({
          profileId,
          costPreset,
          windowId: win.id,
          id: s.id,
          direction: s.direction,
          playbookId: s.playbookId ?? "UNKNOWN",
          triggerTimeIso: new Date(s.triggerCandleTime).toISOString(),
          entry: s.intendedEntry,
          sl: s.stopLoss,
          tp: s.takeProfit,
          outcome: p.simStatus,
          netR: round(p.netR, 4),
          maeR: round(p.maeR, 2),
          mfeR: round(p.mfeR, 2),
          ctx,
        });
      }
      console.log(
        `[P7] ${win.id} ${profileId} ${costPreset}: closed=${closedCount} (${((Date.now() - t0) / 1000).toFixed(1)}s)`
      );
    }
  }
  return trades;
}

function windowCachePath(winId: string): string {
  return path.join(process.cwd(), "data", "audit", `phase07-win-${winId}.json`);
}

function main(): void {
  const started = Date.now();
  const args = process.argv.slice(2);
  const winArg = args.find((a) => a.startsWith("--window="))?.split("=")[1] ?? null;
  const mergeOnly = args.includes("--merge");

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });

  if (winArg) {
    const win = WINDOWS.find((w) => w.id === winArg);
    if (!win) throw new Error(`Unknown window: ${winArg}`);
    const trades = runWindow(win);
    const cacheFile = windowCachePath(win.id);
    fs.writeFileSync(cacheFile, JSON.stringify({ windowId: win.id, trades }));
    console.log(`[P7] Cached ${trades.length} trades -> ${cacheFile} in ${round((Date.now() - started) / 1000, 1)}s`);
    return;
  }

  let allTrades: EnrichedTrade[] = [];
  if (mergeOnly) {
    for (const win of WINDOWS) {
      const cacheFile = windowCachePath(win.id);
      if (!fs.existsSync(cacheFile)) throw new Error(`Missing cache file: ${cacheFile}`);
      const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as { trades: EnrichedTrade[] };
      allTrades = allTrades.concat(parsed.trades);
    }
  } else {
    for (const win of WINDOWS) {
      const trades = runWindow(win);
      allTrades = allTrades.concat(trades);
    }
  }

  const resultsByProfileCost: Record<string, ReturnType<typeof computeBreakdowns>> = {};
  for (const profileId of PROFILES) {
    for (const costPreset of COST_PRESETS) {
      const sub = allTrades.filter((t) => t.profileId === profileId && t.costPreset === costPreset);
      resultsByProfileCost[`${profileId}__${costPreset}`] = computeBreakdowns(sub);
    }
  }

  // Pick 3 concrete verified trade examples from C1 RAW_ECN 2026: winning BUY, winning SELL, losing trade
  const c1Raw26 = allTrades.filter(
    (t) => t.profileId === "C1_SELECTIVE_LIQUIDITY" && t.costPreset === "RAW_ECN" && t.windowId === "2026"
  );
  const exBuyWin = c1Raw26.find((t) => t.direction === "LONG" && t.outcome === "WIN") ?? null;
  const exSellWin = c1Raw26.find((t) => t.direction === "SHORT" && t.outcome === "WIN") ?? null;
  const exLoss = c1Raw26.find((t) => t.outcome === "LOSS") ?? null;

  const payload = {
    generatedAtIso: new Date().toISOString(),
    durationSec: round((Date.now() - started) / 1000, 1),
    archive: "data/phase02b-candles.sqlite",
    windows: WINDOWS,
    profiles: PROFILES,
    costPresets: COST_PRESETS,
    resultsByProfileCost,
    examples: {
      winningBuy: exBuyWin,
      winningSell: exSellWin,
      losingTrade: exLoss,
    },
  };

  fs.writeFileSync(OUT_PATH, JSON.stringify(payload, null, 2));
  console.log(`[P7] Saved ${OUT_PATH} (${allTrades.length} enriched trades) in ${payload.durationSec}s`);
}

main();
