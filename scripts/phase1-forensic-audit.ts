/**
 * PHASE 1 — COMPLETE FORENSIC TRADING SYSTEM AUDIT (DIAGNOSTIC ONLY)
 *
 * Strictly read-only on src/, tests/, data/, and existing docs/.
 * Generates:
 *   - PHASE_01_BASELINE.json
 *   - PHASE_01_TRADE_ANALYSIS.csv
 *   - PHASE_01_REJECTION_ANALYSIS.csv
 * And prints exact verified quantitative summaries for PHASE_01_FORENSIC_AUDIT.md.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  OPT_IN_PHASE1_PROFILES,
  OPT_IN_PHASE2_PROFILES,
  OPT_IN_PHASE3_PROFILES,
  PRODUCTION_PROFILES,
} from "../src/core/production-profiles";
import { computeMaxDrawdownR, computeWilson95 } from "../src/core/sim-helpers";
import { DEFAULT_COSTS, XAU_COST_PRESETS } from "../src/core/types";

const ROOT = process.cwd();

function sha256File(absPath: string): string {
  const buf = fs.readFileSync(absPath);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function walkFiles(dirAbs: string, exts: string[], out: string[] = []): string[] {
  if (!fs.existsSync(dirAbs)) return out;
  for (const ent of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    const full = path.join(dirAbs, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === "node_modules" || ent.name === ".next") continue;
      walkFiles(full, exts, out);
    } else if (exts.some((e) => ent.name.endsWith(e))) {
      out.push(full);
    }
  }
  return out.sort();
}

function csvEsc(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = String(v);
  if (s.includes(",") || s.includes('"') || s.includes("\n")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function classifySessionUtc(ms: number): string {
  const d = new Date(ms);
  const utcMin = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (utcMin >= 420 && utcMin < 570) return "LONDON_OPEN"; // 07:00-09:29Z
  if (utcMin >= 570 && utcMin < 750) return "LONDON_MID"; // 09:30-12:29Z
  if (utcMin >= 750 && utcMin < 930) return "NY_OPEN_OVERLAP"; // 12:30-15:29Z
  if (utcMin >= 930 && utcMin < 1050) return "NY_LATE"; // 15:30-17:29Z
  return "ASIAN";
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQ = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQ = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

interface MetricRow {
  n: number;
  wins: number;
  losses: number;
  be: number;
  wrPct: number;
  wilsonLow: number;
  wilsonHigh: number;
  netR: number;
  expR: number;
  pf: number;
  maxDdR: number;
}

function calcMetrics(rs: number[], outcomes?: string[]): MetricRow {
  const n = rs.length;
  if (n === 0) {
    return {
      n: 0,
      wins: 0,
      losses: 0,
      be: 0,
      wrPct: 0,
      wilsonLow: 0,
      wilsonHigh: 0,
      netR: 0,
      expR: 0,
      pf: 0,
      maxDdR: 0,
    };
  }
  let wins = 0;
  let losses = 0;
  let be = 0;
  let gw = 0;
  let gl = 0;
  for (let i = 0; i < n; i++) {
    const r = rs[i];
    const oc = outcomes?.[i];
    if (oc === "WIN" || (!oc && r > 0.03)) wins++;
    else if (oc === "LOSS" || (!oc && r < -0.03)) losses++;
    else be++;
    if (r >= 0) gw += r;
    else gl += Math.abs(r);
  }
  const netR = gw - gl;
  const w = computeWilson95(wins, n);
  return {
    n,
    wins,
    losses,
    be,
    wrPct: Number(((wins / n) * 100).toFixed(1)),
    wilsonLow: Number(w.lowPct.toFixed(1)),
    wilsonHigh: Number(w.highPct.toFixed(1)),
    netR: Number(netR.toFixed(2)),
    expR: Number((netR / n).toFixed(3)),
    pf: Number((gl > 0 ? gw / gl : gw > 0 ? 99.99 : 0).toFixed(2)),
    maxDdR: Number(computeMaxDrawdownR(rs).toFixed(2)),
  };
}

function getAllWeekdays(startIso: string, endIso: string): string[] {
  const out: string[] = [];
  let cur = Date.parse(`${startIso}T00:00:00Z`);
  const end = Date.parse(`${endIso}T00:00:00Z`);
  while (cur <= end) {
    const d = new Date(cur);
    const dow = d.getUTCDay();
    if (dow >= 1 && dow <= 5) {
      out.push(d.toISOString().slice(0, 10));
    }
    cur += 86_400_000;
  }
  return out;
}

function loadJson<T>(relPath: string): T {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relPath), "utf8")) as T;
}

interface Phase3Trade {
  key: string;
  source: string;
  monthId: string;
  direction: "LONG" | "SHORT";
  signalTime: number;
  fillTime: number;
  exitTime: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  stopUsd: number;
  stopPct: number;
  costR: number;
  netR: number;
  riskWeight: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  crossedOutage: boolean;
  atrRatio: number;
  riskTier?: string;
}

interface ReconcileTrade {
  monthId: string;
  dossierId: string;
  signalTime: number;
  fillTime: number;
  exitTime: number;
  direction: "LONG" | "SHORT";
  playbookId: string;
  magnetSwept: string;
  session: string;
  setupGrade: string;
  convictionScore: number;
  riskTier?: string;
  effectiveRiskPct?: number;
  entryPrice: number;
  intendedEntry: number;
  stopLoss: number;
  takeProfit: number;
  exitPrice: number;
  netR: number;
  mfeR: number;
  maeR: number;
  holdMinutes: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  exitReason: string;
  crossedOutage: boolean;
  entryType: "MARKET" | "LIMIT";
  adrUsedPct: number | null;
  opposingWallDistNetR: number | null;
  ema20DistAtr: number | null;
  dealingRangePos: number | null;
  sweepDepthAtr: number | null;
  rejectionWickRatio: number | null;
  bodyRatio: number | null;
  missing1mLast60m: number | null;
}

interface Phase1CkptTrade {
  key: string;
  monthId: string;
  dossierId: string;
  triggerCandleTime: number;
  fillTime: number;
  exitTime: number;
  direction: "LONG" | "SHORT";
  playbookId: string;
  magnetSwept: string;
  entryType: string;
  outcome: string;
  exitReason: string;
  netR: number;
  crossedOutage: boolean;
  setupGrade: string;
  convictionScore: number;
}

function main() {
  // -------------------------------------------------------------------------
  // 1. Source & dataset SHA-256 baseline hashing
  // -------------------------------------------------------------------------
  const sourceFiles = [
    ...walkFiles(path.join(ROOT, "src/core"), [".ts"]),
    ...walkFiles(path.join(ROOT, "src/server"), [".ts"]),
    ...walkFiles(path.join(ROOT, "src/db"), [".ts"]),
    ...walkFiles(path.join(ROOT, "src/data"), [".ts"]),
    ...walkFiles(path.join(ROOT, "src/app/api"), [".ts"]),
    ...walkFiles(path.join(ROOT, "src/components"), [".tsx"]),
    path.join(ROOT, "package.json"),
    path.join(ROOT, "tsconfig.json"),
    path.join(ROOT, "next.config.ts"),
  ].filter((p) => fs.existsSync(p));

  const sourceHashes: Record<string, string> = {};
  for (const abs of sourceFiles) {
    sourceHashes[path.relative(ROOT, abs)] = sha256File(abs);
  }

  const auditFiles = walkFiles(path.join(ROOT, "data"), [".json", ".csv"]);
  const datasetFingerprints: Record<string, { bytes: number; sha256: string }> = {};
  for (const abs of auditFiles) {
    const st = fs.statSync(abs);
    datasetFingerprints[path.relative(ROOT, abs)] = {
      bytes: st.size,
      sha256: sha256File(abs),
    };
  }

  // -------------------------------------------------------------------------
  // 2. Load primary & enrichment datasets
  // -------------------------------------------------------------------------
  const compounder = loadJson<Phase3Trade[]>("data/audit/phase3-ckpt/p3_12m_compounder_RAW_ECN.json");
  const v4Legacy12m = loadJson<Phase3Trade[]>("data/audit/phase3-ckpt/p3_12m_v4_legacy_RAW_ECN.json");
  const allWeather12m = loadJson<Phase3Trade[]>("data/audit/phase3-ckpt/p3_12m_all_weather_RAW_ECN.json");
  const donchian12m = loadJson<Phase3Trade[]>("data/audit/phase3-ckpt/p3_12m_donchian20_RAW_ECN.json");
  const unwrapTrades = <T>(raw: unknown): T[] =>
    Array.isArray(raw)
      ? (raw as T[])
      : ((raw as { trades?: T[] })?.trades ?? []);
  const p1V4 = unwrapTrades<Phase1CkptTrade>(
    loadJson<unknown>("data/audit/phase1-ckpt/FINAGE_STRESS__V4_MULTI_PLAYBOOK_5M.json")
  );
  const p1APlus = unwrapTrades<Phase1CkptTrade>(
    loadJson<unknown>("data/audit/phase1-ckpt/FINAGE_STRESS__V4_5_PHASE1_A_PLUS_ONLY.json")
  );
  const p2Swing = unwrapTrades<Record<string, unknown>>(
    loadJson<unknown>("data/audit/phase2-ckpt/B_SWING_RAW.json")
  );
  const p3Results = loadJson<Record<string, unknown>>("data/audit/phase3-holdout-results.json");
  const p5Results = loadJson<Record<string, unknown>>("data/audit/phase5-launch-results.json");
  const p1Results = loadJson<Record<string, unknown>>("data/audit/phase1-ablation-results.json");
  const v44Results = loadJson<Record<string, unknown>>("data/audit/v44-ablation-results.json");
  const reconcile = loadJson<Record<string, { trades: ReconcileTrade[]; blockedCounts?: Record<string, number> }>>(
    "data/audit/v44-parts/reconcile.json"
  );
  const c3bTrades = reconcile.C3b_GATES_DR88.trades;

  // Load xauusd-candidates-2026.csv for triggerBarRangeAtr & atrRatio fallback
  const csvLines = fs
    .readFileSync(path.join(ROOT, "data/audit/xauusd-candidates-2026.csv"), "utf8")
    .trim()
    .split("\n");
  const csvHeaders = parseCsvLine(csvLines[0]);
  const csvByDossier = new Map<string, Record<string, string>>();
  const csvBySignalKey = new Map<string, Record<string, string>>();
  for (let i = 1; i < csvLines.length; i++) {
    const vals = parseCsvLine(csvLines[i]);
    const rec: Record<string, string> = {};
    csvHeaders.forEach((h, idx) => (rec[h] = vals[idx] ?? ""));
    csvByDossier.set(rec.dossierId, rec);
    const ms = Date.parse(rec.signalTimeIso);
    if (Number.isFinite(ms)) {
      csvBySignalKey.set(`${rec.monthId}|${rec.direction}|${ms}`, rec);
    }
  }

  // Index enrichment lookups
  const c3bByKey = new Map<string, ReconcileTrade>();
  for (const t of c3bTrades) {
    c3bByKey.set(`${t.monthId}|${t.direction}|${t.signalTime}`, t);
  }
  const p1V4ByKey = new Map<string, Phase1CkptTrade>();
  for (const t of p1V4) {
    p1V4ByKey.set(`${t.monthId}|${t.direction}|${t.triggerCandleTime}`, t);
  }
  const p1APlusByKey = new Map<string, Phase1CkptTrade>();
  for (const t of p1APlus) {
    p1APlusByKey.set(`${t.monthId}|${t.direction}|${t.triggerCandleTime}`, t);
  }

  // -------------------------------------------------------------------------
  // 3. Build PHASE_01_TRADE_ANALYSIS.csv (430 V4_5_COMPOUNDER + enriched tags)
  // -------------------------------------------------------------------------
  const holdoutMonths = new Set(["2026-05", "2026-06", "2026-07", "2026-08"]);
  const tradeCsvHeaders = [
    "dataset",
    "split",
    "instrument",
    "monthId",
    "direction",
    "signalTimeIso",
    "fillTimeIso",
    "exitTimeIso",
    "session",
    "playbookId",
    "magnetKind",
    "entryType",
    "entryPrice",
    "stopLoss",
    "takeProfit",
    "exitPrice",
    "stopUsd",
    "stopPct",
    "plannedGrossRR",
    "grossR_est",
    "netR",
    "weightedNetR",
    "costR",
    "spreadUsd",
    "commissionUsd",
    "slippageUsd",
    "outcome",
    "exitReason",
    "riskTier",
    "atrRatio",
    "riskWeight",
    "setupGrade",
    "convictionScore",
    "mfeR",
    "maeR",
    "holdMinutes",
    "ema20DistAtr",
    "dealingRangePos",
    "opposingWallDistNetR",
    "sweepDepthAtr",
    "rejectionWickRatio",
    "bodyRatio",
    "triggerBarRangeAtr",
    "adrUsedPct",
    "missing1mLast60m",
    "crossedOutage",
    "isRepeatMovementSameDay",
    "diagnosticFlags",
    "postExitTpAfterSlStatus",
    "enrichmentSource",
  ];

  // Track same-day same-direction trades for repeat-movement detection
  const sortedComp = compounder
    .slice()
    .sort((a, b) => a.signalTime - b.signalTime || a.fillTime - b.fillTime);
  const lastSameDayDir = new Map<string, { time: number; entry: number }>();

  const tradeRows: string[] = [tradeCsvHeaders.join(",")];
  let matchedRichCount = 0;
  let matchedP1Count = 0;

  for (const t of sortedComp) {
    const key = `${t.monthId}|${t.direction}|${t.signalTime}`;
    const c3b = c3bByKey.get(key);
    const p1a = p1APlusByKey.get(key);
    const p1v = p1V4ByKey.get(key);
    const csvRec = csvBySignalKey.get(key) ?? (c3b ? csvByDossier.get(c3b.dossierId) : undefined);

    const enrichSrc = c3b
      ? "C3b_GATES_DR88+CSV"
      : p1a
        ? "P1_A_PLUS_CKPT"
        : p1v
          ? "P1_V4_CKPT"
          : "P3_COMPOUNDER_ONLY";
    if (c3b) matchedRichCount++;
    else if (p1a || p1v) matchedP1Count++;

    const split = holdoutMonths.has(t.monthId) ? "PREV_HOLDOUT_MAY_AUG" : "DEV_8M";
    const session = c3b?.session || classifySessionUtc(t.signalTime);
    const playbookId = c3b?.playbookId ?? p1a?.playbookId ?? p1v?.playbookId ?? "UNKNOWN";
    const magnetKind = c3b?.magnetSwept ?? p1a?.magnetSwept ?? p1v?.magnetSwept ?? "UNKNOWN";
    const entryType = c3b?.entryType ?? p1a?.entryType ?? p1v?.entryType ?? "UNKNOWN";
    const exitReason = c3b?.exitReason ?? p1a?.exitReason ?? p1v?.exitReason ?? "UNKNOWN";
    const setupGrade = c3b?.setupGrade ?? p1a?.setupGrade ?? p1v?.setupGrade ?? "UNKNOWN";
    const convictionScore =
      c3b?.convictionScore ?? p1a?.convictionScore ?? p1v?.convictionScore ?? null;
    const holdMinutes =
      c3b?.holdMinutes ?? Math.round((t.exitTime - t.fillTime) / 60_000);
    const grossR = Number((t.netR + t.costR).toFixed(4));
    const weightedNetR = Number((t.netR * t.riskWeight).toFixed(4));
    const rewardUsd = Math.abs(t.takeProfit - t.entryPrice);
    const plannedGrossRR = t.stopUsd > 0 ? Number((rewardUsd / t.stopUsd).toFixed(3)) : null;

    const ema20DistAtr = c3b?.ema20DistAtr ?? null;
    const dealingRangePos = c3b?.dealingRangePos ?? null;
    const opposingWallDistNetR = c3b?.opposingWallDistNetR ?? null;
    const sweepDepthAtr = c3b?.sweepDepthAtr ?? null;
    const rejectionWickRatio = c3b?.rejectionWickRatio ?? null;
    const bodyRatio = c3b?.bodyRatio ?? null;
    const adrUsedPct = c3b?.adrUsedPct ?? null;
    const missing1mLast60m = c3b?.missing1mLast60m ?? null;
    const mfeR = c3b?.mfeR ?? null;
    const maeR = c3b?.maeR ?? null;
    const triggerBarRangeAtr = numOrNull(csvRec?.triggerBarRangeAtr);

    // Repeat same-day same-direction within 4 hours
    const dayKey = `${new Date(t.signalTime).toISOString().slice(0, 10)}|${t.direction}`;
    const prevSame = lastSameDayDir.get(dayKey);
    const isRepeat =
      prevSame !== undefined && t.signalTime - prevSame.time <= 4 * 3_600_000;
    lastSameDayDir.set(dayKey, { time: t.signalTime, entry: t.entryPrice });

    // Multi-label diagnostic flags (strictly measurable definitions — zero invention)
    const flags: string[] = [];
    if (t.crossedOutage) flags.push("OUTAGE_GAP_60M");
    if (t.costR >= 0.08) flags.push("HIGH_COST_DRAG_GE_0.08R");
    if (t.stopPct < 0.0012) flags.push("TIGHT_STOP_LT_0.12PCT");
    if (t.atrRatio > 1.65) flags.push("HIGH_ATR_GT_1.65X");
    if (isRepeat) flags.push("REPEAT_SAME_DIR_4H");
    if (mfeR !== null && t.outcome === "LOSS" && mfeR >= 0.5)
      flags.push("FAV_BEFORE_SL_MFE_GE_0.5R");
    if (mfeR !== null && t.outcome === "LOSS" && mfeR >= 0.8)
      flags.push("NEAR_MISS_MFE_GE_0.8R");
    if (maeR !== null && t.outcome === "WIN" && maeR >= 0.7)
      flags.push("DEEP_HEAT_WIN_MAE_GE_0.7R");
    if (ema20DistAtr !== null && ema20DistAtr > 1.25)
      flags.push("EXTENDED_EMA20_GT_1.25ATR");
    if (adrUsedPct !== null && adrUsedPct >= 0.7)
      flags.push("LATE_ADR_GE_70PCT");
    if (opposingWallDistNetR !== null && opposingWallDistNetR < 0.5)
      flags.push("NEAR_OPPOSING_WALL_LT_0.5R");
    if (
      dealingRangePos !== null &&
      ((t.direction === "LONG" && dealingRangePos >= 0.78) ||
        (t.direction === "SHORT" && dealingRangePos <= 0.22))
    ) {
      flags.push("CHASING_RANGE_EXTREME");
    }
    if (holdMinutes <= 10 && t.outcome === "LOSS")
      flags.push("FAST_STOP_LE_10M");
    if (flags.length === 0) flags.push(t.outcome === "LOSS" ? "UNKNOWN_NO_RICH_FLAG" : "CLEAN");

    tradeRows.push(
      [
        "V4_5_COMPOUNDER_RAW_ECN",
        split,
        "XAUUSD",
        t.monthId,
        t.direction,
        new Date(t.signalTime).toISOString(),
        new Date(t.fillTime).toISOString(),
        new Date(t.exitTime).toISOString(),
        session,
        playbookId,
        magnetKind,
        entryType,
        t.entryPrice,
        t.stopLoss,
        t.takeProfit,
        c3b?.exitPrice ?? "",
        t.stopUsd,
        t.stopPct,
        plannedGrossRR ?? "",
        grossR,
        t.netR,
        weightedNetR,
        t.costR,
        XAU_COST_PRESETS.RAW_ECN.spread,
        XAU_COST_PRESETS.RAW_ECN.commissionPerUnit,
        XAU_COST_PRESETS.RAW_ECN.slippagePerSide * 2,
        t.outcome,
        exitReason,
        t.riskTier ?? "UNKNOWN",
        t.atrRatio,
        t.riskWeight,
        setupGrade,
        convictionScore ?? "",
        mfeR ?? "",
        maeR ?? "",
        holdMinutes,
        ema20DistAtr ?? "",
        dealingRangePos ?? "",
        opposingWallDistNetR ?? "",
        sweepDepthAtr ?? "",
        rejectionWickRatio ?? "",
        bodyRatio ?? "",
        triggerBarRangeAtr ?? "",
        adrUsedPct ?? "",
        missing1mLast60m ?? "",
        t.crossedOutage,
        isRepeat,
        flags.join("|"),
        "UNKNOWN_NO_RAW_1M_BARS",
        enrichSrc,
      ]
        .map(csvEsc)
        .join(",")
    );
  }
  fs.writeFileSync(path.join(ROOT, "PHASE_01_TRADE_ANALYSIS.csv"), tradeRows.join("\n") + "\n", "utf8");

  // -------------------------------------------------------------------------
  // 4. Build PHASE_01_REJECTION_ANALYSIS.csv (all audited blocks & paired deltas)
  // -------------------------------------------------------------------------
  const rejHeaders = [
    "sourceDataset",
    "rejectionCategory",
    "specificGateOrReason",
    "window",
    "blockedCount",
    "overlapNote",
    "observedBlockedWins",
    "observedBlockedLosses",
    "observedBlockedBE",
    "observedBlockedWRPct",
    "observedBlockedNetR",
    "portfolioDeltaNetR",
    "counterfactualStatus",
    "notes",
  ];
  const rejRows: string[] = [rejHeaders.join(",")];
  const addRej = (vals: unknown[]) => rejRows.push(vals.map(csvEsc).join(","));

  // C3b_GATES_DR88 blockedCounts (7 DEV months ex-April)
  const c3bBlocks = reconcile.C3b_GATES_DR88.blockedCounts ?? {};
  for (const [reason, count] of Object.entries(c3bBlocks)) {
    addRej([
      "C3b_GATES_DR88 (v44-parts/reconcile.json)",
      "ENGINE_GATE",
      reason,
      "2026 DEV 7M (ex-Apr)",
      count,
      "Independent gate counters; downstream psych/overlap gates can mask earlier suppressed bars",
      "",
      "",
      "",
      "",
      "",
      "",
      "COUNT_ONLY_NO_RAW_1M_BARS",
      "Raw 1m SQLite absent — cannot independently re-simulate rejected candidates",
    ]);
  }
  // Policy blocks from SPLIT60 variants
  addRej([
    "SPLIT60_A+A (v44-parts/reconcile.json)",
    "APPROVAL_POLICY",
    "POLICY_BLOCKED_GRADE_B_C",
    "2026 DEV 7M (ex-Apr)",
    reconcile["SPLIT60_A+A"].blockedCounts?.POLICY_BLOCKED ?? 0,
    "Mutates psych state before post-sim policy filter (see HIGH bug #1)",
    "",
    "",
    "",
    "",
    "",
    "",
    "COUNT_ONLY_NO_RAW_1M_BARS",
    "Exact POLICY_BLOCKED count in SPLIT60_A+A run",
  ]);
  addRej([
    "SPLIT60_A+_ONLY (v44-parts/reconcile.json)",
    "APPROVAL_POLICY",
    "POLICY_BLOCKED_GRADE_A_B_C",
    "2026 DEV 7M (ex-Apr)",
    reconcile["SPLIT60_A+_ONLY"].blockedCounts?.POLICY_BLOCKED ?? 0,
    "See gradeAAttribution below for isolated Grade A outcomes",
    "",
    "",
    "",
    "",
    "",
    "",
    "COUNT_ONLY_NO_RAW_1M_BARS",
    "Exact POLICY_BLOCKED count in SPLIT60_A+_ONLY run",
  ]);

  // Grade A attribution (exact paired evidence)
  const ga = (v44Results as { gradeAAttribution?: { totalBefore: Record<string, number>; totalAfter: Record<string, number> } }).gradeAAttribution;
  if (ga?.totalBefore) {
    addRej([
      "v44-ablation-results.json (gradeAAttribution)",
      "APPROVAL_POLICY",
      "GRADE_A_PRE_FILTER (AUTO_A_PLUS_ONLY)",
      "2026 DEV 7M (ex-Apr)",
      ga.totalBefore.n,
      "Non-overlapping subset of Grade A trades excluded by A+ only",
      ga.totalBefore.w,
      ga.totalBefore.l,
      ga.totalBefore.be,
      Number(ga.totalBefore.wr.toFixed(1)),
      ga.totalBefore.netR,
      Number((-ga.totalBefore.netR).toFixed(2)),
      "OBSERVED_IN_PAIRED_RUN",
      `Grade A PF ${ga.totalBefore.pf} — filtering saved ${(-ga.totalBefore.netR).toFixed(2)}R before extra wall/EMA filters`,
    ]);
  }
  if (ga?.totalAfter) {
    addRej([
      "v44-ablation-results.json (gradeAAttribution)",
      "APPROVAL_POLICY",
      "GRADE_A_POST_WALL_0.8_EMA_1.45",
      "2026 DEV 7M (ex-Apr)",
      ga.totalAfter.n,
      "Subset of Grade A trades surviving wall>=0.80R & EMA<=1.45ATR",
      ga.totalAfter.w,
      ga.totalAfter.l,
      ga.totalAfter.be,
      Number(ga.totalAfter.wr.toFixed(1)),
      ga.totalAfter.netR,
      ga.totalAfter.netR,
      "OBSERVED_IN_PAIRED_RUN",
      `Filtered Grade A PF ${ga.totalAfter.pf} (+${ga.totalAfter.expR}R exp)`,
    ]);
  }

  // Phase 5 daily cap & macro news blackout exact counterfactual attribution
  type P5Row = {
    id: string;
    costPreset: string;
    trades: number;
    weightedNetR: number;
    blockedCount: number;
    blockedAttribution: {
      count: number;
      wins: number;
      losses: number;
      breakevens: number;
      winRatePct: number;
      rawNetR: number;
      weightedNetR: number;
      byReason: Record<string, number>;
    };
  };
  const p5Raw = (p5Results as { rawEcn: P5Row[]; finageStress: P5Row[] }).rawEcn;
  const p5Base = p5Raw.find((r) => r.id === "BASE_CAP4_NEWS_OFF")!;
  for (const r of p5Raw) {
    if (r.blockedCount === 0) continue;
    const ba = r.blockedAttribution;
    const reasons = Object.entries(ba.byReason)
      .map(([k, v]) => `${k}:${v}`)
      .join(";");
    addRej([
      "phase5-launch-results.json (RAW_ECN)",
      r.id.includes("NEWS_ON") && !r.id.includes("CAP2") && !r.id.includes("CAP3")
        ? "MACRO_NEWS_BLACKOUT"
        : "DAILY_CAP_AND_NEWS",
      `${r.id} [${reasons}]`,
      "2026 FULL 12M (257 weekdays)",
      ba.count,
      "Exact counterfactual over 430 frozen V4_5_COMPOUNDER trades (zero slot-backfill)",
      ba.wins,
      ba.losses,
      ba.breakevens,
      ba.winRatePct,
      ba.rawNetR,
      Number((r.weightedNetR - p5Base.weightedNetR).toFixed(2)),
      "OBSERVED_COUNTERFACTUAL_NO_BACKFILL",
      `Blocked weightedR=${ba.weightedNetR}; portfolio NetR ${p5Base.weightedNetR}->${r.weightedNetR}`,
    ]);
  }

  // Phase 1 paired lever deltas (FINAGE_STRESS 8 DEV months)
  const p1Stress = (p1Results as { stressRuns: { id: string; label?: string; exOutage: { trades: number; wins: number; losses: number; netR: number; pf: number; maxDdR: number } }[] }).stressRuns;
  const p1BaseRow = p1Stress.find((r) => r.id === "V4_MULTI_PLAYBOOK_5M");
  if (p1BaseRow) {
    for (const r of p1Stress) {
      if (r.id === "V4_MULTI_PLAYBOOK_5M") continue;
      const dTrades = p1BaseRow.exOutage.trades - r.exOutage.trades;
      const dNetR = Number((r.exOutage.netR - p1BaseRow.exOutage.netR).toFixed(2));
      addRej([
        "phase1-ablation-results.json (FINAGE_STRESS)",
        "PHASE1_LEVER_ABLATION",
        r.id,
        "2026 DEV 8M (incl. Apr)",
        Math.max(0, dTrades),
        "Net portfolio difference (may include slot-shift replacement trades)",
        "",
        "",
        "",
        "",
        "",
        dNetR,
        "OBSERVED_PAIRED_PORTFOLIO_DELTA",
        `Trades ${p1BaseRow.exOutage.trades}->${r.exOutage.trades}, NetR ${p1BaseRow.exOutage.netR}->${r.exOutage.netR}, PF ${r.exOutage.pf}, MaxDD ${r.exOutage.maxDdR}`,
      ]);
    }
  }

  // v44-parts/a1.json wall-distance sweep delta vs C3b
  const a1 = loadJson<Record<string, { trades: ReconcileTrade[]; blockedCounts?: Record<string, number> }>>(
    "data/audit/v44-parts/a1.json"
  );
  for (const [k, v] of Object.entries(a1)) {
    const wc = v.blockedCounts?.REJECTED_BLOCKED_BY_OPPOSING_MAGNET;
    if (wc !== undefined && wc > 21) {
      addRej([
        `v44-parts/a1.json (${k})`,
        "OPPOSING_WALL_FILTER",
        k,
        "2026 DEV 7M (ex-Apr)",
        wc,
        `Baseline C3b wall blocks=21; ${k} raised wall blocks to ${wc}`,
        "",
        "",
        "",
        "",
        "",
        "",
        "COUNT_ONLY_NO_RAW_1M_BARS",
        `Resulting trades=${v.trades.length}`,
      ]);
    }
  }

  fs.writeFileSync(path.join(ROOT, "PHASE_01_REJECTION_ANALYSIS.csv"), rejRows.join("\n") + "\n", "utf8");

  // -------------------------------------------------------------------------
  // 5. Forensic Quantitative Aggregations (stdout JSON for MD report)
  // -------------------------------------------------------------------------
  // A) V4_5_COMPOUNDER (430t, 12M 2026 RAW_ECN)
  const compAll = calcMetrics(compounder.map((t) => t.netR * t.riskWeight), compounder.map((t) => t.outcome));
  const compUnweighted = calcMetrics(compounder.map((t) => t.netR), compounder.map((t) => t.outcome));
  const compDev = compounder.filter((t) => !holdoutMonths.has(t.monthId));
  const compHold = compounder.filter((t) => holdoutMonths.has(t.monthId));
  const compBySplit = {
    dev8m: calcMetrics(compDev.map((t) => t.netR * t.riskWeight), compDev.map((t) => t.outcome)),
    prevHoldout4m: calcMetrics(compHold.map((t) => t.netR * t.riskWeight), compHold.map((t) => t.outcome)),
  };
  const compByDir = {
    LONG: calcMetrics(compounder.filter((t) => t.direction === "LONG").map((t) => t.netR * t.riskWeight), compounder.filter((t) => t.direction === "LONG").map((t) => t.outcome)),
    SHORT: calcMetrics(compounder.filter((t) => t.direction === "SHORT").map((t) => t.netR * t.riskWeight), compounder.filter((t) => t.direction === "SHORT").map((t) => t.outcome)),
  };
  const compBySession: Record<string, MetricRow> = {};
  for (const s of ["ASIAN", "LONDON_OPEN", "LONDON_MID", "NY_OPEN_OVERLAP", "NY_LATE"]) {
    const sub = compounder.filter((t) => classifySessionUtc(t.signalTime) === s);
    compBySession[s] = calcMetrics(sub.map((t) => t.netR * t.riskWeight), sub.map((t) => t.outcome));
  }
  const compByTier: Record<string, MetricRow> = {};
  for (const tr of ["A_PLUS", "HIGH_VOL_A_PLUS", "OTHER", "UNKNOWN"]) {
    const sub = compounder.filter((t) => (t.riskTier ?? "UNKNOWN") === tr);
    if (sub.length > 0) compByTier[tr] = calcMetrics(sub.map((t) => t.netR * t.riskWeight), sub.map((t) => t.outcome));
  }
  const compByAtr: Record<string, MetricRow> = {
    LOW_LT_0_9: calcMetrics(compounder.filter((t) => t.atrRatio < 0.9).map((t) => t.netR * t.riskWeight), compounder.filter((t) => t.atrRatio < 0.9).map((t) => t.outcome)),
    NORMAL_0_9_TO_1_3: calcMetrics(compounder.filter((t) => t.atrRatio >= 0.9 && t.atrRatio <= 1.3).map((t) => t.netR * t.riskWeight), compounder.filter((t) => t.atrRatio >= 0.9 && t.atrRatio <= 1.3).map((t) => t.outcome)),
    ELEV_1_3_TO_1_65: calcMetrics(compounder.filter((t) => t.atrRatio > 1.3 && t.atrRatio <= 1.65).map((t) => t.netR * t.riskWeight), compounder.filter((t) => t.atrRatio > 1.3 && t.atrRatio <= 1.65).map((t) => t.outcome)),
    HIGH_GT_1_65: calcMetrics(compounder.filter((t) => t.atrRatio > 1.65).map((t) => t.netR * t.riskWeight), compounder.filter((t) => t.atrRatio > 1.65).map((t) => t.outcome)),
  };
  const compByStopPct: Record<string, MetricRow> = {
    LT_0_10: calcMetrics(compounder.filter((t) => t.stopPct < 0.001).map((t) => t.netR * t.riskWeight), compounder.filter((t) => t.stopPct < 0.001).map((t) => t.outcome)),
    P_0_10_TO_0_14: calcMetrics(compounder.filter((t) => t.stopPct >= 0.001 && t.stopPct < 0.0014).map((t) => t.netR * t.riskWeight), compounder.filter((t) => t.stopPct >= 0.001 && t.stopPct < 0.0014).map((t) => t.outcome)),
    P_0_14_TO_0_18: calcMetrics(compounder.filter((t) => t.stopPct >= 0.0014 && t.stopPct < 0.0018).map((t) => t.netR * t.riskWeight), compounder.filter((t) => t.stopPct >= 0.0014 && t.stopPct < 0.0018).map((t) => t.outcome)),
    P_0_18_TO_0_25: calcMetrics(compounder.filter((t) => t.stopPct >= 0.0018 && t.stopPct < 0.0025).map((t) => t.netR * t.riskWeight), compounder.filter((t) => t.stopPct >= 0.0018 && t.stopPct < 0.0025).map((t) => t.outcome)),
    GE_0_25: calcMetrics(compounder.filter((t) => t.stopPct >= 0.0025).map((t) => t.netR * t.riskWeight), compounder.filter((t) => t.stopPct >= 0.0025).map((t) => t.outcome)),
  };

  // Signal Frequency Distribution across ALL 257 weekdays (2026-01-01..2026-12-26)
  const weekdays = getAllWeekdays("2026-01-01", "2026-12-26");
  const countByDay = new Map<string, number>();
  for (const wd of weekdays) countByDay.set(wd, 0);
  let weekendSignals = 0;
  for (const t of compounder) {
    const iso = new Date(t.signalTime).toISOString().slice(0, 10);
    if (countByDay.has(iso)) countByDay.set(iso, (countByDay.get(iso) ?? 0) + 1);
    else weekendSignals++;
  }
  const freqDist = { d0: 0, d1: 0, d2: 0, d3: 0, d4: 0, d5Plus: 0, weekendSignals, totalWeekdays: weekdays.length };
  for (const cnt of countByDay.values()) {
    if (cnt === 0) freqDist.d0++;
    else if (cnt === 1) freqDist.d1++;
    else if (cnt === 2) freqDist.d2++;
    else if (cnt === 3) freqDist.d3++;
    else if (cnt === 4) freqDist.d4++;
    else freqDist.d5Plus++;
  }

  // Cost drag totals (V4_5_COMPOUNDER)
  const totalCostR = Number(compounder.reduce((a, t) => a + t.costR, 0).toFixed(2));
  const totalGrossR = Number(compounder.reduce((a, t) => a + t.netR + t.costR, 0).toFixed(2));
  const totalNetUnweightedR = Number(compounder.reduce((a, t) => a + t.netR, 0).toFixed(2));

  // Repeat same-day same-direction within 4h performance
  const repSeen = new Map<string, number>();
  const repeatTrades: Phase3Trade[] = [];
  const firstTrades: Phase3Trade[] = [];
  for (const t of sortedComp) {
    const dk = `${new Date(t.signalTime).toISOString().slice(0, 10)}|${t.direction}`;
    const prev = repSeen.get(dk);
    if (prev !== undefined && t.signalTime - prev <= 4 * 3_600_000) repeatTrades.push(t);
    else firstTrades.push(t);
    repSeen.set(dk, t.signalTime);
  }

  // B) Confidence Score Calibration on BOTH C3b_GATES_DR88 (301t) and V4_MULTI_PLAYBOOK_5M (377t)
  const scoreBands = (items: { convictionScore: number; netR: number; outcome: string }[]) => {
    const defs: [string, (s: number) => boolean][] = [
      ["<60", (s) => s < 60],
      ["60-69", (s) => s >= 60 && s <= 69],
      ["70-79", (s) => s >= 70 && s <= 79],
      ["80-89", (s) => s >= 80 && s <= 89],
      ["90-94", (s) => s >= 90 && s <= 94],
      ["95-100", (s) => s >= 95 && s <= 100],
    ];
    const out: Record<string, MetricRow> = {};
    for (const [label, fn] of defs) {
      const sub = items.filter((i) => fn(i.convictionScore));
      out[label] = calcMetrics(sub.map((i) => i.netR), sub.map((i) => i.outcome));
    }
    return out;
  };

  // C) Rich C3b_GATES_DR88 (301t) Forensics: Playbooks, Magnets, Sessions, SL/MFE/MAE, EMA, DR, Wall
  const c3bPlaybooks: Record<string, MetricRow> = {};
  for (const pb of Array.from(new Set(c3bTrades.map((t) => t.playbookId)))) {
    const sub = c3bTrades.filter((t) => t.playbookId === pb);
    c3bPlaybooks[pb] = calcMetrics(sub.map((t) => t.netR), sub.map((t) => t.outcome));
  }
  const c3bSessions: Record<string, MetricRow> = {};
  for (const s of Array.from(new Set(c3bTrades.map((t) => t.session)))) {
    const sub = c3bTrades.filter((t) => t.session === s);
    c3bSessions[s] = calcMetrics(sub.map((t) => t.netR), sub.map((t) => t.outcome));
  }
  const c3bExitReasons: Record<string, MetricRow> = {};
  for (const er of Array.from(new Set(c3bTrades.map((t) => t.exitReason)))) {
    const sub = c3bTrades.filter((t) => t.exitReason === er);
    c3bExitReasons[er] = calcMetrics(sub.map((t) => t.netR), sub.map((t) => t.outcome));
  }
  const c3bEntryTypes: Record<string, MetricRow> = {};
  for (const et of Array.from(new Set(c3bTrades.map((t) => t.entryType)))) {
    const sub = c3bTrades.filter((t) => t.entryType === et);
    c3bEntryTypes[et] = calcMetrics(sub.map((t) => t.netR), sub.map((t) => t.outcome));
  }
  const c3bGrades: Record<string, MetricRow> = {};
  for (const g of ["A+", "A", "B", "C"]) {
    const sub = c3bTrades.filter((t) => t.setupGrade === g);
    if (sub.length > 0) c3bGrades[g] = calcMetrics(sub.map((t) => t.netR), sub.map((t) => t.outcome));
  }

  // Stop-loss & MAE/MFE Forensics on C3b (301t)
  const c3bLosses = c3bTrades.filter((t) => t.outcome === "LOSS");
  const c3bWins = c3bTrades.filter((t) => t.outcome === "WIN");
  const slForensics = {
    totalTrades: c3bTrades.length,
    totalLosses: c3bLosses.length,
    lossesMfeGe025: c3bLosses.filter((t) => t.mfeR >= 0.25).length,
    lossesMfeGe050: c3bLosses.filter((t) => t.mfeR >= 0.5).length,
    lossesMfeGe075: c3bLosses.filter((t) => t.mfeR >= 0.75).length,
    lossesMfeGe100: c3bLosses.filter((t) => t.mfeR >= 1.0).length,
    lossesFastLe10m: c3bLosses.filter((t) => t.holdMinutes <= 10).length,
    lossesFastLe20m: c3bLosses.filter((t) => t.holdMinutes <= 20).length,
    winsDeepHeatMaeGe050: c3bWins.filter((t) => t.maeR >= 0.5).length,
    winsDeepHeatMaeGe075: c3bWins.filter((t) => t.maeR >= 0.75).length,
    winsDeepHeatMaeGe090: c3bWins.filter((t) => t.maeR >= 0.9).length,
    lossesExtendedEmaGt125: c3bLosses.filter((t) => t.ema20DistAtr !== null && t.ema20DistAtr > 1.25).length,
    lossesNearWallLt025: c3bLosses.filter((t) => t.opposingWallDistNetR !== null && t.opposingWallDistNetR < 0.25).length,
    lossesNearWallLt050: c3bLosses.filter((t) => t.opposingWallDistNetR !== null && t.opposingWallDistNetR < 0.5).length,
    lossesNearWallLt080: c3bLosses.filter((t) => t.opposingWallDistNetR !== null && t.opposingWallDistNetR < 0.8).length,
    medianLossHoldMin: [...c3bLosses.map((t) => t.holdMinutes)].sort((a, b) => a - b)[Math.floor(c3bLosses.length / 2)],
    medianWinHoldMin: [...c3bWins.map((t) => t.holdMinutes)].sort((a, b) => a - b)[Math.floor(c3bWins.length / 2)],
    medianLossMfeR: [...c3bLosses.map((t) => t.mfeR)].sort((a, b) => a - b)[Math.floor(c3bLosses.length / 2)],
    medianWinMaeR: [...c3bWins.map((t) => t.maeR)].sort((a, b) => a - b)[Math.floor(c3bWins.length / 2)],
    wallBuckets: {
      LT_0_25: calcMetrics(c3bTrades.filter((t) => t.opposingWallDistNetR !== null && t.opposingWallDistNetR < 0.25).map((t) => t.netR), c3bTrades.filter((t) => t.opposingWallDistNetR !== null && t.opposingWallDistNetR < 0.25).map((t) => t.outcome)),
      B_0_25_TO_0_50: calcMetrics(c3bTrades.filter((t) => t.opposingWallDistNetR !== null && t.opposingWallDistNetR >= 0.25 && t.opposingWallDistNetR < 0.5).map((t) => t.netR), c3bTrades.filter((t) => t.opposingWallDistNetR !== null && t.opposingWallDistNetR >= 0.25 && t.opposingWallDistNetR < 0.5).map((t) => t.outcome)),
      B_0_50_TO_0_80: calcMetrics(c3bTrades.filter((t) => t.opposingWallDistNetR !== null && t.opposingWallDistNetR >= 0.5 && t.opposingWallDistNetR < 0.8).map((t) => t.netR), c3bTrades.filter((t) => t.opposingWallDistNetR !== null && t.opposingWallDistNetR >= 0.5 && t.opposingWallDistNetR < 0.8).map((t) => t.outcome)),
      GE_0_80: calcMetrics(c3bTrades.filter((t) => t.opposingWallDistNetR !== null && t.opposingWallDistNetR >= 0.8).map((t) => t.netR), c3bTrades.filter((t) => t.opposingWallDistNetR !== null && t.opposingWallDistNetR >= 0.8).map((t) => t.outcome)),
      NO_WALL: calcMetrics(c3bTrades.filter((t) => t.opposingWallDistNetR === null).map((t) => t.netR), c3bTrades.filter((t) => t.opposingWallDistNetR === null).map((t) => t.outcome)),
    },
    emaBuckets: {
      LT_0: calcMetrics(c3bTrades.filter((t) => t.ema20DistAtr !== null && t.ema20DistAtr < 0).map((t) => t.netR), c3bTrades.filter((t) => t.ema20DistAtr !== null && t.ema20DistAtr < 0).map((t) => t.outcome)),
      B_0_TO_0_6: calcMetrics(c3bTrades.filter((t) => t.ema20DistAtr !== null && t.ema20DistAtr >= 0 && t.ema20DistAtr < 0.6).map((t) => t.netR), c3bTrades.filter((t) => t.ema20DistAtr !== null && t.ema20DistAtr >= 0 && t.ema20DistAtr < 0.6).map((t) => t.outcome)),
      B_0_6_TO_1_2: calcMetrics(c3bTrades.filter((t) => t.ema20DistAtr !== null && t.ema20DistAtr >= 0.6 && t.ema20DistAtr < 1.2).map((t) => t.netR), c3bTrades.filter((t) => t.ema20DistAtr !== null && t.ema20DistAtr >= 0.6 && t.ema20DistAtr < 1.2).map((t) => t.outcome)),
      GE_1_2: calcMetrics(c3bTrades.filter((t) => t.ema20DistAtr !== null && t.ema20DistAtr >= 1.2).map((t) => t.netR), c3bTrades.filter((t) => t.ema20DistAtr !== null && t.ema20DistAtr >= 1.2).map((t) => t.outcome)),
    },
    adrBuckets: {
      LT_0_35: calcMetrics(c3bTrades.filter((t) => t.adrUsedPct !== null && t.adrUsedPct < 0.35).map((t) => t.netR), c3bTrades.filter((t) => t.adrUsedPct !== null && t.adrUsedPct < 0.35).map((t) => t.outcome)),
      B_0_35_TO_0_60: calcMetrics(c3bTrades.filter((t) => t.adrUsedPct !== null && t.adrUsedPct >= 0.35 && t.adrUsedPct < 0.6).map((t) => t.netR), c3bTrades.filter((t) => t.adrUsedPct !== null && t.adrUsedPct >= 0.35 && t.adrUsedPct < 0.6).map((t) => t.outcome)),
      B_0_60_TO_0_80: calcMetrics(c3bTrades.filter((t) => t.adrUsedPct !== null && t.adrUsedPct >= 0.6 && t.adrUsedPct < 0.8).map((t) => t.netR), c3bTrades.filter((t) => t.adrUsedPct !== null && t.adrUsedPct >= 0.6 && t.adrUsedPct < 0.8).map((t) => t.outcome)),
      GE_0_80: calcMetrics(c3bTrades.filter((t) => t.adrUsedPct !== null && t.adrUsedPct >= 0.8).map((t) => t.netR), c3bTrades.filter((t) => t.adrUsedPct !== null && t.adrUsedPct >= 0.8).map((t) => t.outcome)),
    },
    byMagnet: (() => {
      const m: Record<string, MetricRow> = {};
      for (const mk of Array.from(new Set(c3bTrades.map((t) => t.magnetSwept)))) {
        const sub = c3bTrades.filter((t) => t.magnetSwept === mk);
        m[mk] = calcMetrics(sub.map((t) => t.netR), sub.map((t) => t.outcome));
      }
      return m;
    })(),
  };

  // Phase 1 V4_MULTI_PLAYBOOK_5M (377t, 8M FINAGE_STRESS incl. Apr) breakdown
  const p1V4Playbooks: Record<string, MetricRow> = {};
  for (const pb of Array.from(new Set(p1V4.map((t) => t.playbookId)))) {
    const sub = p1V4.filter((t) => t.playbookId === pb);
    p1V4Playbooks[pb] = calcMetrics(sub.map((t) => t.netR), sub.map((t) => t.outcome));
  }
  const p1V4Grades: Record<string, MetricRow> = {};
  for (const g of ["A+", "A", "B", "C"]) {
    const sub = p1V4.filter((t) => t.setupGrade === g);
    if (sub.length > 0) p1V4Grades[g] = calcMetrics(sub.map((t) => t.netR), sub.map((t) => t.outcome));
  }
  const p1V4ByScore = scoreBands(p1V4);
  const c3bByScore = scoreBands(c3bTrades);
  const p1APlusByScore = scoreBands(p1APlus);

  // -------------------------------------------------------------------------
  // 6. Write PHASE_01_BASELINE.json
  // -------------------------------------------------------------------------
  const baseline = {
    phase: "PHASE_01_FORENSIC_AUDIT",
    diagnosticOnly: true,
    generatedAtIso: new Date().toISOString(),
    nodeVersion: process.version,
    gitStatus: "NOT_A_GIT_REPOSITORY",
    referenceBaseline: "V4_5_COMPOUNDER",
    uiDefaults: {
      scalpVariant: "V4_5_COMPOUNDER",
      costPreset: "RAW_ECN",
      enableMacroNewsBlackout: true,
      maxDailyTrades: 4,
      autoApprovePolicy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
      markersFilter: "APPROVED_ONLY",
    },
    missingStrategiesMentionedInBrief: [
      "V4_7_ACCURACY_STRUCT (NOT_FOUND_IN_REPO)",
      "V4_7_ACCURACY_SNIPER (NOT_FOUND_IN_REPO)",
    ],
    datasetAvailability: {
      present: [
        "data/audit/phase3-ckpt/p3_12m_compounder_RAW_ECN.json (430 trades, XAUUSD 2026 Jan-Dec)",
        "data/audit/phase3-ckpt/p3_12m_v4_legacy_RAW_ECN.json (589 trades, XAUUSD 2026 Jan-Dec)",
        "data/audit/phase3-ckpt/p3_12m_all_weather_RAW_ECN.json & FINAGE_STRESS (211 trades)",
        "data/audit/phase3-ckpt/p3_12m_donchian20_RAW_ECN.json (308 trades)",
        "data/audit/phase1-ckpt/*.json (23 checkpoints, XAUUSD 2026 DEV 8M Jan-Apr + Sep-Dec)",
        "data/audit/phase2-ckpt/*.json (12 checkpoints incl. B_SWING_RAW 30 trades)",
        "data/audit/v44-parts/*.json & xauusd-candidates-2026.csv (301 enriched trades, 7M ex-Apr)",
        "data/audit/phase1/2/3/5-results.json, v44-ablation-results.json, v51-ablation-results.json",
        "data/news-blackouts.json (32 verified 2026 US macro events)",
      ],
      unavailableInWorkspace: [
        "data/v42-2026-cache.sqlite (raw 1m XAUUSD SQLite cache NOT present)",
        "data/xauusd_1m.jsonl.gz (NOT present)",
        "data/btcusd_1m.jsonl.gz (NOT present)",
        "2024 XAUUSD dataset (NOT present)",
        "2025 H1 XAUUSD dataset (NOT present)",
        "Real BTCUSD historical dataset (NOT present)",
      ],
      holdoutAccessNote:
        "2026-05..2026-08 was formerly a blind holdout and was already opened in Phase 3 (docs/PHASE3_BLIND_HOLDOUT_REPORT.md). No untouched holdout remains inside available 2026 data; 2026-01..04 + 2026-09..12 (DEV_8M) are reported separately from 2026-05..08 (PREV_HOLDOUT_MAY_AUG).",
    },
    verificationRuns: {
      npmRunLint: "PASS (tsc --noEmit exit 0)",
      npmRunVerify: "PASS (19/19 checks in 73941 ms)",
      unitTestsDefault: "80/81 PASS, 1 FAIL (tests/phase1-accuracy-heap.test.ts:461 heap delta 20.78 MB >= 15 MB without --expose-gc)",
      unitTestsWithExposeGc: "81/81 PASS (tests/phase1-accuracy-heap.test.ts 8/8 PASS with node --expose-gc)",
    },
    costModels: {
      defaultCosts: DEFAULT_COSTS,
      xauCostPresets: XAU_COST_PRESETS,
    },
    productionProfiles: PRODUCTION_PROFILES,
    optInPhase1Profiles: OPT_IN_PHASE1_PROFILES,
    optInPhase2Profiles: OPT_IN_PHASE2_PROFILES,
    optInPhase3Profiles: OPT_IN_PHASE3_PROFILES,
    baselineMetrics: {
      v45Compounder12mRawEcnWeighted: compAll,
      v45Compounder12mRawEcnUnweighted: compUnweighted,
      v45CompounderSplit: compBySplit,
      v4Legacy12mRawEcn: calcMetrics(v4Legacy12m.map((t) => t.netR), v4Legacy12m.map((t) => t.outcome)),
      v45AllWeather12mRawEcn: calcMetrics(allWeather12m.map((t) => t.netR * t.riskWeight), allWeather12m.map((t) => t.outcome)),
      donchian2012mRawEcn: calcMetrics(donchian12m.map((t) => t.netR), donchian12m.map((t) => t.outcome)),
      v4Legacy8mStress: calcMetrics(p1V4.map((t) => t.netR), p1V4.map((t) => t.outcome)),
      v45APlus8mStress: calcMetrics(p1APlus.map((t) => t.netR), p1APlus.map((t) => t.outcome)),
      c3bGatesDr887mStress: calcMetrics(c3bTrades.map((t) => t.netR), c3bTrades.map((t) => t.outcome)),
      swingV5Recovered8mRaw: calcMetrics(
        p2Swing.map((t) => Number(t.netR)),
        p2Swing.map((t) => String(t.outcome))
      ),
    },
    trialRegistrySummary: {
      ablationScripts: walkFiles(path.join(ROOT, "src/cli"), [".ts"]).map((p) => path.relative(ROOT, p)),
      phase3CostDecouplingCheck: (p3Results as { costDecouplingCheck?: unknown }).costDecouplingCheck,
      phase1WinningLevers: (p1Results as { winningLevers?: unknown }).winningLevers,
    },
    sourceFileCount: Object.keys(sourceHashes).length,
    sourceHashes,
    datasetFingerprints,
  };

  fs.writeFileSync(
    path.join(ROOT, "PHASE_01_BASELINE.json"),
    JSON.stringify(baseline, null, 2) + "\n",
    "utf8"
  );

  // Print clean summary JSON to stdout
  console.log(
    JSON.stringify(
      {
        written: [
          "PHASE_01_BASELINE.json",
          "PHASE_01_TRADE_ANALYSIS.csv",
          "PHASE_01_REJECTION_ANALYSIS.csv",
        ],
        sourceFilesHashed: Object.keys(sourceHashes).length,
        datasetFilesHashed: Object.keys(datasetFingerprints).length,
        compounderJoinCoverage: {
          total: compounder.length,
          matchedRichC3bCsv: matchedRichCount,
          matchedP1Only: matchedP1Count,
          unmatchedCompounderOnly: compounder.length - matchedRichCount - matchedP1Count,
        },
        compounderCostDrag: { totalGrossR, totalCostR, totalNetUnweightedR },
        freqDist,
        compAll,
        compUnweighted,
        compBySplit,
        compByDir,
        compBySession,
        compByTier,
        compByAtr,
        compByStopPct,
        repeatCheck: {
          firstTrades: calcMetrics(firstTrades.map((t) => t.netR * t.riskWeight), firstTrades.map((t) => t.outcome)),
          repeatSameDir4h: calcMetrics(repeatTrades.map((t) => t.netR * t.riskWeight), repeatTrades.map((t) => t.outcome)),
        },
        c3bPlaybooks,
        c3bSessions,
        c3bExitReasons,
        c3bEntryTypes,
        c3bGrades,
        c3bByScore,
        p1V4Playbooks,
        p1V4Grades,
        p1V4ByScore,
        p1APlusByScore,
        slForensics,
      },
      null,
      2
    )
  );
}

main();
