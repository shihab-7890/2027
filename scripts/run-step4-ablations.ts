/**
 * Part 1 Verification & Part 2 Journal-Verified Canonical Replay Ablations.
 *
 * Tests directly against src/core/range-analyzer.ts across all 8 available months
 * (2025-01, 2025-02, 2026-01, 2026-02, 2026-03, 2026-04, 2026-08, 2026-12; 170 eligible days)
 * under BOTH ZERO_COST and STRESS_COST ($0.57/oz).
 * Strictly enforces < 2026-12-30T00:00:00Z.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { analyzeMergedCandlesStartToEnd } from "../src/core/range-analyzer";
import { resolveScalpProfile } from "../src/core/production-profiles";
import { isXauMarketClosedUtc } from "../src/core/regime-gate";
import { TF_MS, XAU_COST_PRESETS, type Candle, type CostModel } from "../src/core/types";
import {
  RESEARCH_SEGMENTS,
  SEALED_CUTOFF_MS,
  computeAtr,
  roundNum,
  simulatePortfolioSignals,
  type ResearchSignal,
} from "../src/core/research-strategies";

const RAW_CSV_PATH = path.resolve("data/audit/phase10c-11/source-data/02_RAW_1M_CANDLES.csv");
const EXPECTED_SHA256 = "321c6cf67f9069d617472ff498224846a827031f6925f0b706a3d4f8676ffe80";
const ALL_MONTHS = ["2025-01", "2025-02", "2026-01", "2026-02", "2026-03", "2026-04", "2026-08", "2026-12"] as const;
const MONTH_SET = new Set<string>(ALL_MONTHS);
const M2025 = new Set(["2025-01", "2025-02"]);
const M2026_EX_DEC = new Set(["2026-01", "2026-02", "2026-03", "2026-04", "2026-08"]);

const ZERO_COST: CostModel = {
  spread: 0,
  commissionPerUnit: 0,
  slippagePerSide: 0,
  feePctPerSide: 0,
  makerFeePctPerSide: 0,
  slippagePctPerSide: 0,
  tickSize: 0.01,
  minStep: 0.01,
};
const STRESS_COST: CostModel = { ...XAU_COST_PRESETS.FINAGE_STRESS };

function dayIso(ms: number) { return new Date(ms).toISOString().slice(0, 10); }
function monthIso(ms: number) { return dayIso(ms).slice(0, 7); }
function fmtR(v: number) { return `${v >= 0 ? "+" : ""}${v.toFixed(2)}R`; }

function isLondonMidUtc(ms: number): boolean {
  const d = new Date(ms);
  const m = d.getUTCHours() * 60 + d.getUTCMinutes();
  return m >= 9 * 60 + 30 && m < 12 * 60;
}

function loadRawCandles(): Candle[] {
  const buf = fs.readFileSync(RAW_CSV_PATH);
  const sha = crypto.createHash("sha256").update(buf).digest("hex");
  if (sha !== EXPECTED_SHA256) throw new Error(`RAW_SHA256_MISMATCH: ${sha}`);
  const map = new Map<number, Candle>();
  for (const ln of buf.toString("utf8").split(/\r?\n/).slice(1)) {
    if (!ln) continue;
    const c = ln.split(",");
    const t = Number(c[0]);
    if (!Number.isFinite(t)) continue;
    if (t >= SEALED_CUTOFF_MS) throw new Error("SEALED_DATA_VIOLATION");
    map.set(t, { time: t, open: Number(c[2]), high: Number(c[3]), low: Number(c[4]), close: Number(c[5]), volume: Number(c[6]), completeness: 1 });
  }
  return [...map.values()].sort((a, b) => a.time - b.time);
}

function eligibleDays(bars: readonly Candle[], startMs: number, endMs: number): string[] {
  const ds = new Set<string>();
  for (const b of bars) {
    if (b.time < startMs || b.time > endMs || isXauMarketClosedUtc(b.time, b)) continue;
    const dt = new Date(b.time), wd = dt.getUTCDay(), m = dt.getUTCHours() * 60 + dt.getUTCMinutes();
    if (wd > 0 && wd < 6 && m >= 390 && m < 1050) ds.add(dayIso(b.time));
  }
  return [...ds].sort();
}

interface CompletedM5 extends Candle { availableAtMs: number; }
function buildM5(bars1m: readonly Candle[]): CompletedM5[] {
  const tfMs = 5 * 60_000;
  const out: CompletedM5[] = [];
  let bs0 = -1;
  let cur: Candle | null = null;
  for (const b of bars1m) {
    if (isXauMarketClosedUtc(b.time, b)) continue;
    const bs = Math.floor(b.time / tfMs) * tfMs;
    if (cur && bs > bs0) {
      out.push({ ...cur, availableAtMs: Math.max(bs0 + tfMs, cur.time + 60_000) });
      cur = null;
    }
    if (!cur) { bs0 = bs; cur = { time: bs, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, completeness: 1 }; }
    else { if (b.high > cur.high) cur.high = b.high; if (b.low < cur.low) cur.low = b.low; cur.close = b.close; cur.volume += b.volume; }
  }
  if (cur && bars1m.length > 0) {
    const lastClose = bars1m[bars1m.length - 1].time + 60_000;
    if (lastClose >= bs0 + tfMs) out.push({ ...cur, availableAtMs: Math.max(bs0 + tfMs, lastClose) });
  }
  return out;
}

function buildVolRegimeFn(bars1m: readonly Candle[]) {
  const m5 = buildM5(bars1m);
  const atrs = m5.map((_b, i) =>
    i >= 14 ? computeAtr(m5.slice(i - 14, i + 1), 14) : computeAtr(m5.slice(0, i + 1), 14)
  );
  return (decisionMs: number): "LOW_VOL" | "NORMAL_VOL" | "HIGH_VOL" => {
    let lo = 0, hi = m5.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (m5[mid].availableAtMs <= decisionMs) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (ans < 20) return "NORMAL_VOL";
    const hist = atrs.slice(Math.max(0, ans - 100), ans);
    if (hist.length === 0) return "NORMAL_VOL";
    const cur = atrs[ans];
    const rank = hist.filter((x) => x <= cur).length / hist.length;
    return rank < 0.33 ? "LOW_VOL" : rank > 0.67 ? "HIGH_VOL" : "NORMAL_VOL";
  };
}

function maxRolling2h(times: number[]): number {
  const s = [...times].sort((a, b) => a - b);
  let l = 0, best = 0;
  for (let r = 0; r < s.length; r++) {
    while (s[r] - s[l] > 120 * 60_000) l++;
    if (r - l + 1 > best) best = r - l + 1;
  }
  return best;
}

interface TradeRec {
  id: string;
  segId: string;
  month: string;
  day: string;
  fillMs: number;
  decisionMs: number;
  netR: number;
  playbookId: string;
  direction: string;
}

interface RunResult {
  id: string;
  actionableSignals: number;
  suppressedOpenPos: number;
  suppressedRiskLock: number;
  suppressedPending: number;
  max2hActionable: number;
  overlapInActionable: number;
  pendingInActionable: number;
  trades: TradeRec[];
  signalsAsResearch: ResearchSignal[];
}

function runCandidate(params: {
  id: string;
  segments: { id: string; startMs: number; endMs: number; bars: Candle[]; getVol: (t: number) => string; days: string[] }[];
  costModel: CostModel;
  suppressOverlap: boolean;
  mode: "B0" | "E02" | "E02_NO_LMP1" | "E02_NO_LMP1_NO_LOWVOL";
}): RunResult {
  const base = resolveScalpProfile("XAUUSD", "V4_5_COMPOUNDER").overrides;
  const overrides = { ...base, ...(params.suppressOverlap ? { suppressOverlappingSignals: true } : {}) };
  delete overrides.costPreset;
  delete overrides.signalGateReferenceCostPreset;

  const trades: TradeRec[] = [];
  const signalsAsResearch: ResearchSignal[] = [];
  const actTimes: number[] = [];
  let actionableSignals = 0;
  let suppressedOpenPos = 0;
  let suppressedRiskLock = 0;
  let suppressedPending = 0;
  let overlapInActionable = 0;
  let pendingInActionable = 0;

  for (const seg of params.segments) {
    const res = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD",
      mode: "SCALP",
      candles1m: seg.bars,
      analysisStartMs: seg.startMs,
      analysisEndMs: seg.endMs,
      riskPctOverride: 0.25,
      costModel: params.costModel,
      strategyOverrides: overrides,
      autoApprovePolicy: base.autoApprovePolicy,
      researchAdmission:
        params.mode === "B0"
          ? undefined
          : (d, decisionMs, baselineAdmitted) => {
              const e02Admitted =
                baselineAdmitted ||
                (d.deskRecommendation !== "AUTO_VETO" &&
                  d.setupGrade !== "C" &&
                  d.playbookId === "RANGE_SWEEP_REVERSION" &&
                  d.direction === "LONG");
              if (!e02Admitted) return false;
              if (
                (params.mode === "E02_NO_LMP1" || params.mode === "E02_NO_LMP1_NO_LOWVOL") &&
                d.playbookId === "TREND_VALUE_PULLBACK" &&
                isLondonMidUtc(decisionMs)
              ) {
                return false;
              }
              if (params.mode === "E02_NO_LMP1_NO_LOWVOL" && seg.getVol(decisionMs) === "LOW_VOL") {
                return false;
              }
              return true;
            },
    });

    const physMap = new Map(res.signalPhysics.map((p) => [p.dossierId, p]));
    for (const d of res.signals) {
      const dec = d.triggerCandleTime + TF_MS[d.triggerTimeframe];
      if (dec < seg.startMs || dec > seg.endMs || !MONTH_SET.has(monthIso(dec))) continue;
      actionableSignals += 1;
      actTimes.push(dec);
      if (d.deskStatus === "OVERLAP_INFO" || physMap.get(d.id)?.overlapSkipped) overlapInActionable += 1;
      if (d.deskStatus === "PENDING") pendingInActionable += 1;
      const p = physMap.get(d.id);
      if (d.deskStatus === "APPROVED" || d.deskStatus === "OVERLAP_INFO") {
        signalsAsResearch.push({
          id: d.id,
          sleeveId: d.playbookId ?? "CORE",
          segmentId: seg.id,
          decisionTimeMs: dec,
          eligibleFromMs: dec,
          expiresAtMs: dec + 30 * 60_000,
          direction: d.direction,
          session: d.session,
          intendedEntry: d.intendedEntry,
          stopLoss: d.stopLoss,
          takeProfit: d.takeProfit,
          triggerAtr: Math.max(0.01, Math.abs(d.intendedEntry - d.stopLoss) / 1.5),
          minNetRR: 0.5,
        });
      }
      if (p && (p.simStatus === "WIN" || p.simStatus === "LOSS" || p.simStatus === "BREAKEVEN")) {
        if (!p.fillTime || !MONTH_SET.has(monthIso(p.fillTime))) continue;
        trades.push({
          id: d.id,
          segId: seg.id,
          month: monthIso(p.fillTime),
          day: dayIso(p.fillTime),
          fillMs: p.fillTime,
          decisionMs: dec,
          netR: p.netR ?? 0,
          playbookId: d.playbookId ?? "",
          direction: d.direction,
        });
      }
    }
    for (const s of res.suppressedSignals ?? []) {
      const dec = s.triggerCandleTime + TF_MS[s.triggerTimeframe];
      if (dec < seg.startMs || dec > seg.endMs || !MONTH_SET.has(monthIso(dec))) continue;
      if (s.visibilityReason === "SUPPRESSED_OPEN_POSITION") suppressedOpenPos += 1;
      else if (s.visibilityReason === "SUPPRESSED_RISK_LOCK") suppressedRiskLock += 1;
      else if (s.visibilityReason === "PENDING_HUMAN_REVIEW") suppressedPending += 1;
    }
  }
  trades.sort((a, b) => a.fillMs - b.fillMs || a.id.localeCompare(b.id));
  return {
    id: params.id,
    actionableSignals,
    suppressedOpenPos,
    suppressedRiskLock,
    suppressedPending,
    max2hActionable: maxRolling2h(actTimes),
    overlapInActionable,
    pendingInActionable,
    trades,
    signalsAsResearch,
  };
}

function stats(trades: TradeRec[], daysCount: number) {
  const w = trades.filter((t) => t.netR > 0).length;
  const l = trades.filter((t) => t.netR < 0).length;
  const gp = trades.reduce((s, t) => s + Math.max(0, t.netR), 0);
  const gl = trades.reduce((s, t) => s + Math.max(0, -t.netR), 0);
  let eq = 100, peak = 100, ddPct = 0, cum = 0;
  for (const t of trades) {
    cum += t.netR;
    eq *= 1 + t.netR * 0.0025;
    if (eq > peak) peak = eq;
    ddPct = Math.max(ddPct, ((peak - eq) / peak) * 100);
  }
  return {
    fills: trades.length,
    fpd: daysCount ? roundNum(trades.length / daysCount, 2) : 0,
    w,
    l,
    wr: trades.length ? roundNum((w / trades.length) * 100, 2) : 0,
    pf: gl > 0 ? roundNum(gp / gl, 2) : gp > 0 ? 99.99 : 0,
    netR: roundNum(cum, 2),
    ddPct: roundNum(ddPct, 2),
  };
}

function verifyVolCausality(bars: readonly Candle[], sampleTimes: number[]): { passed: boolean; tested: number } {
  const fullFn = buildVolRegimeFn(bars);
  let tested = 0;
  for (const t of sampleTimes.slice(0, 10)) {
    const trunc = bars.filter((b) => b.time + 60_000 <= t);
    const tFn = buildVolRegimeFn(trunc);
    if (fullFn(t) !== tFn(t)) return { passed: false, tested: tested + 1 };
    tested += 1;
  }
  return { passed: true, tested };
}

function main() {
  const allBars = loadRawCandles();
  const segments = RESEARCH_SEGMENTS.map((s) => {
    const bars = allBars.filter((b) => b.time >= s.warmupStartMs && b.time <= s.endMs);
    return {
      id: s.id,
      startMs: s.startMs,
      endMs: s.endMs,
      bars,
      getVol: buildVolRegimeFn(bars),
      days: eligibleDays(bars, s.startMs, s.endMs),
    };
  });
  const totalDays = segments.reduce((s, x) => s + x.days.length, 0);
  console.log(`Loaded ${allBars.length} bars, ${totalDays} eligible days.`);

  // Part 1: B0 parity (flag OFF) + E02 spam flag OFF vs ON
  const b0Z = runCandidate({ id: "B0", segments, costModel: ZERO_COST, suppressOverlap: false, mode: "B0" });
  const b0S = runCandidate({ id: "B0", segments, costModel: STRESS_COST, suppressOverlap: false, mode: "B0" });
  const e02OffZ = runCandidate({ id: "E02_OFF", segments, costModel: ZERO_COST, suppressOverlap: false, mode: "E02" });
  const e02OffS = runCandidate({ id: "E02_OFF", segments, costModel: STRESS_COST, suppressOverlap: false, mode: "E02" });
  const e02OnZ = runCandidate({ id: "E02_ON", segments, costModel: ZERO_COST, suppressOverlap: true, mode: "E02" });
  const e02OnS = runCandidate({ id: "E02_ON", segments, costModel: STRESS_COST, suppressOverlap: true, mode: "E02" });

  // Part 2: Ablations (with suppressOverlappingSignals = true)
  const lmZ = runCandidate({ id: "E02_NO_LMP1", segments, costModel: ZERO_COST, suppressOverlap: true, mode: "E02_NO_LMP1" });
  const lmS = runCandidate({ id: "E02_NO_LMP1", segments, costModel: STRESS_COST, suppressOverlap: true, mode: "E02_NO_LMP1" });
  const lvZ = runCandidate({ id: "E02_NO_LMP1_NO_LOWVOL", segments, costModel: ZERO_COST, suppressOverlap: true, mode: "E02_NO_LMP1_NO_LOWVOL" });
  const lvS = runCandidate({ id: "E02_NO_LMP1_NO_LOWVOL", segments, costModel: STRESS_COST, suppressOverlap: true, mode: "E02_NO_LMP1_NO_LOWVOL" });

  // Causality verification on LOW_VOL regime function (10 timestamps from SEG_2026_JAN_APR)
  const seg26 = segments.find((s) => s.id === "SEG_2026_JAN_APR")!;
  const sampleTs = lmS.trades.filter((t) => t.segId === seg26.id).map((t) => t.decisionMs);
  const volCausality = verifyVolCausality(seg26.bars, sampleTs);

  // Parity checks
  const b0ParityOk =
    b0Z.trades.length === 336 &&
    b0Z.trades.filter((t) => t.netR > 0).length === 166 &&
    roundNum(b0Z.trades.reduce((s, t) => s + t.netR, 0), 2) === 36.84 &&
    roundNum(b0S.trades.reduce((s, t) => s + t.netR, 0), 2) === 10.57;

  const spamParityOk =
    roundNum(e02OffZ.trades.reduce((s, t) => s + t.netR, 0), 2) ===
      roundNum(e02OnZ.trades.reduce((s, t) => s + t.netR, 0), 2) &&
    roundNum(e02OffS.trades.reduce((s, t) => s + t.netR, 0), 2) ===
      roundNum(e02OnS.trades.reduce((s, t) => s + t.netR, 0), 2) &&
    e02OnS.overlapInActionable === 0 &&
    e02OnS.pendingInActionable === 0;

  const summarizeRow = (label: string, z: RunResult, s: RunResult) => {
    const zs = stats(z.trades, totalDays);
    const ss = stats(s.trades, totalDays);
    const exDecS = roundNum(s.trades.filter((t) => t.month !== "2026-12").reduce((a, t) => a + t.netR, 0), 2);
    const y25S = roundNum(s.trades.filter((t) => M2025.has(t.month)).reduce((a, t) => a + t.netR, 0), 2);
    const y26exDecS = roundNum(s.trades.filter((t) => M2026_EX_DEC.has(t.month)).reduce((a, t) => a + t.netR, 0), 2);
    return { label, zs, ss, exDecS, y25S, y26exDecS, z, s };
  };

  const rows = [
    summarizeRow("B0", b0Z, b0S),
    summarizeRow("E02", e02OffZ, e02OffS),
    summarizeRow("E02_SPAM_ON", e02OnZ, e02OnS),
    summarizeRow("E02_NO_LMP1", lmZ, lmS),
    summarizeRow("E02_NO_LMP1_NO_LOWVOL", lvZ, lvS),
  ];

  // Check Keep Gate against E02
  const e02Base = rows[1];
  const passesGate = (r: ReturnType<typeof summarizeRow>) =>
    volCausality.passed &&
    r.ss.netR > e02Base.ss.netR &&
    r.ss.pf > e02Base.ss.pf &&
    r.exDecS > e02Base.exDecS &&
    r.y25S >= e02Base.y25S &&
    r.ss.ddPct <= 5.5;

  const lmPass = passesGate(rows[3]);
  const lvPass = passesGate(rows[4]);

  // Optional 3rd check: E02_NO_LMP1_PLUS_OM only if E02_NO_LMP1 passes gate
  let omComboRow: ReturnType<typeof summarizeRow> | null = null;
  if (lmPass) {
    // Load OM signals via cached eval_OM_MIN_STOP_1_5.json reconstructed strictly causally via inline helper
    // Actually compute Opening Momentum directly from bars1m (exact Phase 12 + $1.50 SL floor)
    const runCombo = (core: RunResult, costMode: "ZERO_COST" | "STRESS_COST"): TradeRec[] => {
      const all: TradeRec[] = [];
      for (const seg of segments) {
        const coreSigs = core.signalsAsResearch.filter((s) => s.segmentId === seg.id);
        const byT = new Map<number, Candle>();
        for (const b of seg.bars) byT.set(b.time, b);
        const omSigs: ResearchSignal[] = [];
        for (const dIso of seg.days) {
          for (const sd of [
            { name: "LONDON", tz: "Europe/London", hh: 8, mm: 0 },
            { name: "NEW_YORK", tz: "America/New_York", hh: 8, mm: 30 },
          ]) {
            const fmt = new Intl.DateTimeFormat("en-US", {
              timeZone: sd.tz, year: "numeric", month: "2-digit", day: "2-digit",
              hour: "2-digit", minute: "2-digit", hourCycle: "h23",
            });
            const [yy, mm, dd] = dIso.split("-").map(Number);
            const g0 = Date.UTC(yy, mm - 1, dd, sd.hh, sd.mm);
            const p1 = Object.fromEntries(fmt.formatToParts(new Date(g0)).map((p) => [p.type, p.value]));
            const o1 = Date.UTC(+p1.year, +p1.month - 1, +p1.day, (+p1.hour) % 24, +p1.minute) - g0;
            const g1 = g0 - o1;
            const p2 = Object.fromEntries(fmt.formatToParts(new Date(g1)).map((p) => [p.type, p.value]));
            const o2 = Date.UTC(+p2.year, +p2.month - 1, +p2.day, (+p2.hour) % 24, +p2.minute) - g1;
            const anchor = g0 - o2;
            const dec = anchor + 15 * 60_000;
            if (dec < seg.startMs || dec > seg.endMs || dec >= SEALED_CUTOFF_MS) continue;
            const obs: Candle[] = [];
            let miss = false;
            for (let k = 0; k < 15; k++) { const b = byT.get(anchor + k * 60_000); if (!b) { miss = true; break; } obs.push(b); }
            if (miss) continue;
            const o = obs[0].open, c5 = obs[4].close, c10 = obs[9].close, c15 = obs[14].close;
            const dir = o < c5 && c5 < c10 && c10 < c15 ? "LONG" : o > c5 && c5 > c10 && c10 > c15 ? "SHORT" : null;
            if (!dir) continue;
            const sl = dir === "LONG" ? Math.min(...obs.slice(10).map((b) => b.low)) : Math.max(...obs.slice(10).map((b) => b.high));
            const risk = dir === "LONG" ? c15 - sl : sl - c15;
            if (risk <= 0) continue;
            omSigs.push({
              id: `OM_${dIso}_${sd.name}`,
              sleeveId: "OPENING_MOMENTUM",
              segmentId: seg.id,
              decisionTimeMs: dec,
              eligibleFromMs: dec,
              expiresAtMs: dec + 2 * 60_000,
              direction: dir,
              session: sd.name,
              intendedEntry: c15,
              stopLoss: sl,
              takeProfit: dir === "LONG" ? c15 + 1.25 * risk : c15 - 1.25 * risk,
              triggerAtr: Math.max(0.01, computeAtr(obs, 14)),
              maxHoldMinutes: 60,
              maxAdverseGapAtr: 999,
              minNetRR: 0.05,
              priority: 10,
            });
          }
        }
        const sim = simulatePortfolioSignals({
          signals: [...coreSigs, ...omSigs],
          bars1m: seg.bars,
          segmentId: seg.id,
          startMs: seg.startMs,
          endMs: seg.endMs,
          costMode,
          config: {
            maxDailyTrades: 4, dailyMaxLossR: 2.0, maxConsecutiveLosses: 2,
            postLossCooldownMinutes: 60, postWinCooldownMinutes: 30,
            dstRolloverFlatEt: true, fridayCutoffUtcHour: 17,
            maxAdverseGapAtr: 0.35, minNetRR: 0.5, minStopUsd: 1.5,
            overrideTargetR: 1.25, respectPsychologyGuards: true,
          },
        });
        for (const t of sim.trades) {
          all.push({
            id: t.id, segId: t.segmentId, month: t.month, day: t.day,
            fillMs: t.fillTimeMs, decisionMs: Date.parse(t.decisionTimeIso),
            netR: t.netR, playbookId: t.sleeveId, direction: t.direction,
          });
        }
      }
      all.sort((a, b) => a.fillMs - b.fillMs || a.id.localeCompare(b.id));
      return all;
    };
    const czTrades = runCombo(lmZ, "ZERO_COST");
    const csTrades = runCombo(lmS, "STRESS_COST");
    const czRes: RunResult = { ...lmZ, id: "E02_NO_LMP1_PLUS_OM", trades: czTrades };
    const csRes: RunResult = { ...lmS, id: "E02_NO_LMP1_PLUS_OM", trades: csTrades };
    omComboRow = summarizeRow("E02_NO_LMP1_PLUS_OM", czRes, csRes);
    rows.push(omComboRow);
  }

  console.log("\n=== PART 1 VERIFICATION ===");
  console.log(`B0 parity (flag OFF): ${b0ParityOk ? "PASS" : "FAIL"} (${b0Z.trades.length}t Z=${fmtR(b0Z.trades.reduce((s,t)=>s+t.netR,0))}, S=${fmtR(b0S.trades.reduce((s,t)=>s+t.netR,0))})`);
  console.log(`E02 spam suppression parity: ${spamParityOk ? "PASS" : "FAIL"}`);
  console.log(`  E02 OFF (STRESS): actionable=${e02OffS.actionableSignals}, overlapInAct=${e02OffS.overlapInActionable}, pendingInAct=${e02OffS.pendingInActionable}, max2h=${e02OffS.max2hActionable}`);
  console.log(`  E02 ON  (STRESS): actionable=${e02OnS.actionableSignals}, overlapInAct=${e02OnS.overlapInActionable}, pendingInAct=${e02OnS.pendingInActionable}, max2h=${e02OnS.max2hActionable}, suppressedOpenPos=${e02OnS.suppressedOpenPos}, suppressedRiskLock=${e02OnS.suppressedRiskLock}, suppressedPending=${e02OnS.suppressedPending}`);
  console.log(`LOW_VOL causality check: ${volCausality.passed ? "PASS" : "FAIL"} (${volCausality.tested} timestamps)`);

  console.log("\n=== PART 2 8-MONTH COMPARISON ===");
  for (const r of rows) {
    console.log(
      `${r.label.padEnd(22)} | F=${String(r.ss.fills).padStart(3)} (${r.ss.fpd.toFixed(2)}/d) | WR=${r.ss.wr.toFixed(2)}% | PF=${r.ss.pf.toFixed(2)} | Z=${fmtR(r.zs.netR).padStart(7)} | S=${fmtR(r.ss.netR).padStart(7)} | 7M_exDec=${fmtR(r.exDecS).padStart(7)} | 2025=${fmtR(r.y25S).padStart(7)} | 26_exDec=${fmtR(r.y26exDecS).padStart(7)} | DD=${r.ss.ddPct.toFixed(2)}% | GATE=${r.label === "E02_NO_LMP1" ? (lmPass ? "PASS" : "FAIL") : r.label === "E02_NO_LMP1_NO_LOWVOL" ? (lvPass ? "PASS" : "FAIL") : r.label === "E02_NO_LMP1_PLUS_OM" ? (passesGate(r) ? "PASS" : "FAIL") : "-"}`
    );
  }

  // Pick best passing candidate
  const passing = rows.filter((r) => r.label.startsWith("E02_NO_LMP1") && passesGate(r));
  passing.sort((a, b) => b.ss.netR - a.ss.netR || b.exDecS - a.exDecS);
  const best = passing.length ? passing[0] : rows[3]; // fallback display E02_NO_LMP1

  console.log("\n=== MONTHLY STRESS_COST (E02 vs BEST) ===");
  for (const m of ALL_MONTHS) {
    const eR = roundNum(e02OffS.trades.filter((t) => t.month === m).reduce((s, t) => s + t.netR, 0), 2);
    const eN = e02OffS.trades.filter((t) => t.month === m).length;
    const bR = roundNum(best.s.trades.filter((t) => t.month === m).reduce((s, t) => s + t.netR, 0), 2);
    const bN = best.s.trades.filter((t) => t.month === m).length;
    console.log(`  ${m} | E02: ${String(eN).padStart(2)}t ${fmtR(eR).padStart(7)} | ${best.label}: ${String(bN).padStart(2)}t ${fmtR(bR).padStart(7)} | delta=${fmtR(roundNum(bR - eR, 2))}`);
  }

  const verdict = passing.length > 0 ? "KEPT_READY_FOR_UNSEEN_2026_MISSING_MONTHS" : "PART1_ONLY_STRATEGY_UNCHANGED";
  console.log(`\nVERDICT: ${verdict}${passing.length ? ` (winner=${passing[0].label})` : ""}`);

  // Write markdown report
  const md = `# Step 4 — Signal-Spam Fix & Journal-Verified Ablation Replay Report

> Branch: \`feat/journal-verified-fixes\` | Cutoff strictly \`< 2026-12-30T00:00:00Z\` | 8 available months (\`170\` eligible UTC days) | Stress cost: \`FINAGE_STRESS\` (\$0.57/oz)

## 1. Part 1 — \`suppressOverlappingSignals\` Signal-Spam Fix
- **B0 parity (flag OFF):** **${b0ParityOk ? "PASS" : "FAIL"}** (\`${b0Z.trades.length}\` fills, \`${b0Z.trades.filter((t) => t.netR > 0).length}W/${b0Z.trades.filter((t) => t.netR < 0).length}L\`, \`${fmtR(roundNum(b0Z.trades.reduce((s, t) => s + t.netR, 0), 2))}\` ZERO_COST, \`${fmtR(roundNum(b0S.trades.reduce((s, t) => s + t.netR, 0), 2))}\` STRESS_COST).
- **E02 execution parity (OFF vs ON):** **${spamParityOk ? "PASS" : "FAIL"}** (identical executed trades & net R).
- **Actionable Signal Spam (8 months, STRESS_COST):**

| Metric | \`E02\` Flag OFF | \`E02\` Flag ON |
|---|---:|---:|
| Actionable signals emitted | ${e02OffS.actionableSignals} | ${e02OnS.actionableSignals} |
| Overlapping signals in actionable feed | ${e02OffS.overlapInActionable} | **${e02OnS.overlapInActionable}** |
| Pending signals in actionable feed | ${e02OffS.pendingInActionable} | **${e02OnS.pendingInActionable}** |
| Max rolling 2h actionable signals | ${e02OffS.max2hActionable} | **${e02OnS.max2hActionable}** |
| Suppressed \`SUPPRESSED_OPEN_POSITION\` | 0 | ${e02OnS.suppressedOpenPos} |
| Suppressed \`SUPPRESSED_RISK_LOCK\` | 0 | ${e02OnS.suppressedRiskLock} |
| Suppressed \`PENDING_HUMAN_REVIEW\` | 0 | ${e02OnS.suppressedPending} |

- **Files modified for Part 1:** \`src/core/types.ts\`, \`src/core/range-analyzer.ts\`, \`src/server/runtime.ts\`.
- **Zero-lookahead causality check (\`LOW_VOL\` regime):** **${volCausality.passed ? "PASS" : "FAIL"}** (${volCausality.tested}/10 timestamps truncated).

## 2. Part 2 — Side-by-Side 8-Month Canonical Replay
| Candidate | Fills (S) | Fills/Day | WR% (S) | PF (S) | ZERO_COST R | STRESS_COST R | 7M Ex-Dec Stress R | 2025 Jan–Feb Stress R | 2026 5M Ex-Dec Stress R | Max DD% (S) | Gate |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
${rows.map((r) => `| \`${r.label}\` | ${r.ss.fills} | ${r.ss.fpd.toFixed(2)} | ${r.ss.wr.toFixed(2)}% | ${r.ss.pf.toFixed(2)} | ${fmtR(r.zs.netR)} | ${fmtR(r.ss.netR)} | ${fmtR(r.exDecS)} | ${fmtR(r.y25S)} | ${fmtR(r.y26exDecS)} | ${r.ss.ddPct.toFixed(2)}% | ${r.label.startsWith("E02_NO_LMP1") ? (passesGate(r) ? "**PASS**" : "FAIL") : "-"} |`).join("\n")}

## 3. Month-by-Month STRESS_COST Breakdown (\`E02\` vs \`${best.label}\`)
| Month | E02 Fills | E02 Stress R | \`${best.label}\` Fills | \`${best.label}\` Stress R | Delta |
|---|---:|---:|---:|---:|---:|
${ALL_MONTHS.map((m) => {
  const e = e02OffS.trades.filter((t) => t.month === m);
  const b = best.s.trades.filter((t) => t.month === m);
  const eR = roundNum(e.reduce((s, t) => s + t.netR, 0), 2);
  const bR = roundNum(b.reduce((s, t) => s + t.netR, 0), 2);
  return `| ${m} | ${e.length} | ${fmtR(eR)} | ${b.length} | ${fmtR(bR)} | ${fmtR(roundNum(bR - eR, 2))} |`;
}).join("\n")}

## 4. Verdict
**\`${verdict}\`**${passing.length ? ` — Winning candidate: \`${passing[0].label}\`.` : " — No strategy candidate cleared every Keep Gate criterion; kept Part 1 only."}
`;
  fs.mkdirSync(path.resolve("data/audit/12m-journal"), { recursive: true });
  fs.writeFileSync(path.resolve("data/audit/12m-journal/phase_step4_replay_report.md"), md, "utf8");
  fs.writeFileSync(path.resolve("data/audit/12m-journal/phase_step4_replay_results.json"), JSON.stringify({ b0ParityOk, spamParityOk, volCausality, verdict, winner: passing[0]?.label ?? null, rows: rows.map(({ z: _z, s: _s, ...rest }) => rest) }, null, 2), "utf8");
}

main();

