/** Sealed, chronological 1m replay for the two predeclared journal ablations. */
import fs from "node:fs";
import path from "node:path";
import { analyzeMergedCandlesStartToEnd } from "../src/core/range-analyzer";
import { resolveScalpProfile } from "../src/core/production-profiles";
import { computeAtr, computeMetrics, RESEARCH_COST_MODELS, RESEARCH_MONTHS, SEALED_CUTOFF_MS } from "../src/core/research-strategies";
import { TF_MS, type Candle, type TradeDossier } from "../src/core/types";
import { isXauMarketClosedUtc } from "../src/core/regime-gate";
import { buildSegments, loadRawCandles } from "./auto-loop-eval";

type Profile = "B0" | "E02" | "E02_SUPPRESS" | "E02_NO_LMP1" | "E02_NO_LMP1_NO_LOWVOL";
type Cost = "ZERO_COST" | "STRESS_COST";
type Filled = { id: string; fillTimeMs: number; netR: number; month: string; outcome: string };
const OUT = path.resolve("data/audit/12m-journal");
const months = [...RESEARCH_MONTHS];

function lowVolAt(bars: readonly Candle[]): (time: number) => boolean {
  const completed: { at: number; atr: number }[] = [];
  const m5: Candle[] = [];
  let cur: Candle | null = null;
  let bucket = -1;
  const flush = (at: number) => {
    if (!cur) return;
    m5.push(cur);
    const i = m5.length - 1;
    const atr = computeAtr(m5.slice(Math.max(0, i - 14), i + 1), 14);
    completed.push({ at, atr });
  };
  for (const b of bars) {
    if (b.time >= SEALED_CUTOFF_MS) throw new Error("SEALED_DATA_VIOLATION");
    if (isXauMarketClosedUtc(b.time, b)) continue;
    const next = Math.floor(b.time / 300_000) * 300_000;
    if (cur && next !== bucket) { flush(Math.max(bucket + 300_000, cur.time + 60_000)); cur = null; }
    if (!cur) { bucket = next; cur = { ...b, time: next }; }
    else { cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close; cur.volume += b.volume; }
  }
  // A prefix ending exactly at the M5 close must expose that completed bar.
  if (cur && bars.length > 0 && bars[bars.length - 1].time + 60_000 >= bucket + 300_000) {
    flush(Math.max(bucket + 300_000, cur.time + 60_000));
  }
  return (time: number) => {
    let lo = 0, hi = completed.length - 1, i = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (completed[mid].at <= time) { i = mid; lo = mid + 1; } else hi = mid - 1; }
    if (i < 20) return false;
    const start = Math.max(0, i - 100);
    let rank = 0;
    for (let j = start; j < i; j++) if (completed[j].atr <= completed[i].atr) rank++;
    return rank / (i - start) < 0.33;
  };
}

function peak2h(times: number[]): number {
  const sorted = [...times].sort((a, b) => a - b);
  let left = 0, peak = 0;
  for (let right = 0; right < sorted.length; right++) {
    while (sorted[right] - sorted[left] > 7_200_000) left++;
    peak = Math.max(peak, right - left + 1);
  }
  return peak;
}

function run(profile: Profile, cost: Cost, segments: ReturnType<typeof buildSegments>["segments"]) {
  const base = resolveScalpProfile("XAUUSD", "V4_5_COMPOUNDER").overrides;
  const overrides = { ...base, suppressOverlappingSignals: profile !== "B0" && profile !== "E02" };
  delete overrides.costPreset;
  delete overrides.signalGateReferenceCostPreset;
  const trades: Filled[] = [];
  const actionableTimes: number[] = [];
  let suppressedOverlap = 0, suppressedRisk = 0, suppressedPending = 0, leaked = 0;
  const signatures: { id: string; t: number; playbook: string; session: string; decision: string }[] = [];
  for (const seg of segments) {
    const lowVol = profile === "E02_NO_LMP1_NO_LOWVOL" ? lowVolAt(seg.bars) : null;
    const result = analyzeMergedCandlesStartToEnd({
      instrument: "XAUUSD", mode: "SCALP", candles1m: seg.bars,
      analysisStartMs: seg.startMs, analysisEndMs: seg.endMs,
      riskPctOverride: 0.25, costModel: RESEARCH_COST_MODELS[cost],
      strategyOverrides: overrides, autoApprovePolicy: base.autoApprovePolicy,
      researchAdmission: profile === "B0" ? undefined : (d: TradeDossier, t: number, admitted: boolean) => {
        const e02 = admitted || (d.deskRecommendation !== "AUTO_VETO" && d.setupGrade !== "C" && d.playbookId === "RANGE_SWEEP_REVERSION" && d.direction === "LONG");
        if (!e02) return false;
        if (profile === "E02_NO_LMP1" || profile === "E02_NO_LMP1_NO_LOWVOL") {
          const utcMinute = new Date(t).getUTCHours() * 60 + new Date(t).getUTCMinutes();
          if (d.playbookId === "TREND_VALUE_PULLBACK" && utcMinute >= 570 && utcMinute < 720) return false;
          if (lowVol?.(t)) return false;
        }
        return true;
      },
    });
    const phys = new Map(result.signalPhysics.map((p) => [p.dossierId, p]));
    for (const d of result.signals) {
      const t = d.triggerCandleTime + TF_MS[d.triggerTimeframe];
      if (t < seg.startMs || t > seg.endMs || !months.includes(new Date(t).toISOString().slice(0, 7) as typeof RESEARCH_MONTHS[number])) continue;
      signatures.push({ id: d.id, t, playbook: d.playbookId ?? "", session: d.session, decision: d.decision });
      if (d.deskStatus === "APPROVED" && !d.alertSuppressed) actionableTimes.push(t);
      if (d.deskStatus === "OVERLAP_INFO" || d.decision === "PENDING") leaked++;
      const p = phys.get(d.id);
      if (!p || !["WIN", "LOSS", "BREAKEVEN"].includes(p.simStatus) || p.fillTime == null || p.netR == null) continue;
      trades.push({ id: d.id, fillTimeMs: p.fillTime, netR: p.netR, month: new Date(p.fillTime).toISOString().slice(0, 7), outcome: p.simStatus });
    }
    for (const d of result.suppressedSignals ?? []) {
      if (d.visibilityReason === "SUPPRESSED_OPEN_POSITION") suppressedOverlap++;
      else if (d.visibilityReason === "SUPPRESSED_RISK_LOCK") suppressedRisk++;
      else if (d.visibilityReason === "PENDING_HUMAN_REVIEW") suppressedPending++;
    }
  }
  trades.sort((a,b) => a.fillTimeMs - b.fillTimeMs || a.id.localeCompare(b.id));
  return { trades, actionableTimes, signatures, suppressedOverlap, suppressedRisk, suppressedPending, leaked, max2h: peak2h(actionableTimes), feedPeak2h: peak2h(signatures.map(s => s.t)) };
}

function metrics(trades: Filled[], days: string[]) {
  let gp = 0, gl = 0, eq = 100, peak = 100, dd = 0;
  for (const tr of trades) { if (tr.netR > 0) gp += tr.netR; else gl -= tr.netR; eq *= 1 + tr.netR * 0.0025; peak = Math.max(peak, eq); dd = Math.max(dd, 100 * (peak - eq) / peak); }
  return { fills: trades.length, fillsPerDay: trades.length / days.length, wrPct: 100 * trades.filter(t => t.netR > 0).length / trades.length, pf: gp / gl, totalR: trades.reduce((s,t) => s + t.netR, 0), maxDdPct: dd };
}

function assertBaseline(trades: Filled[], cost: Cost) {
  const file = path.resolve(`data/audit/auto-loop/cache/canonical_B0_${cost}.json`);
  const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { trades: Filled[] };
  const expected = saved.trades.map(t => `${t.id}|${t.fillTimeMs}|${t.netR}`).sort();
  const actual = trades.map(t => `${t.id}|${t.fillTimeMs}|${t.netR}`).sort();
  if (JSON.stringify(expected) !== JSON.stringify(actual)) throw new Error(`B0_PARITY_FAIL_${cost}: expected=${expected.length}, actual=${actual.length}`);
}

async function main() {
  const { bars, sha256 } = loadRawCandles();
  const { segments, allDays } = buildSegments(bars);
  const profiles: Profile[] = ["B0", "E02", "E02_SUPPRESS", "E02_NO_LMP1", "E02_NO_LMP1_NO_LOWVOL"];
  const results: Record<string, ReturnType<typeof run>> = {};
  for (const profile of profiles) for (const cost of ["ZERO_COST", "STRESS_COST"] as Cost[]) {
    console.log(`Running ${profile} ${cost}`, new Date().toISOString());
    const result = run(profile, cost, segments);
    if (profile === "B0") assertBaseline(result.trades, cost);
    results[`${profile}_${cost}`] = result;
  }
  // Prefix replay tests that an emitted decision survives removal of every later candle.
  const causality: Record<string, { passed: boolean; tested: number; failures: string[] }> = {};
  for (const profile of ["E02_NO_LMP1", "E02_NO_LMP1_NO_LOWVOL"] as Profile[]) {
    const full = results[`${profile}_ZERO_COST`];
    const approved = full.signatures.filter(s => s.decision === "APPROVED");
    const chosen = Array.from({ length: 10 }, (_, i) => approved[Math.floor((i + 0.5) * approved.length / 10)]).filter(Boolean);
    const failures: string[] = [];
    for (const sig of chosen) {
      const seg = segments.find(s => sig.t >= s.startMs && sig.t <= s.endMs);
      if (!seg) { failures.push(`${sig.id}: segment absent`); continue; }
      const prefix = seg.bars.filter(b => b.time + 60_000 <= sig.t);
      const got = run(profile, "ZERO_COST", [{ ...seg, bars: prefix, endMs: sig.t }]).signatures.find(s => s.id === sig.id && s.t === sig.t);
      if (JSON.stringify(got) !== JSON.stringify(sig)) failures.push(`${sig.id}: prefix decision differs`);
    }
    causality[profile] = { passed: chosen.length === 10 && failures.length === 0, tested: chosen.length, failures };
    console.log(`Causality ${profile}`, causality[profile]);
  }
  const summary = profiles.map(profile => {
    const stress = results[`${profile}_STRESS_COST`];
    const zero = results[`${profile}_ZERO_COST`];
    const m = metrics(stress.trades, allDays);
    const select = (monthsWanted: string[]) => stress.trades.filter(t => monthsWanted.includes(t.month)).reduce((s,t) => s + t.netR, 0);
    return { profile, ...m, zeroR: metrics(zero.trades, allDays).totalR,
      sevenExDecR: select(months.filter(m => m !== "2026-12")), janFeb2025R: select(["2025-01", "2025-02"]), five2026ExDecR: select(["2026-01", "2026-02", "2026-03", "2026-04", "2026-08"]),
      max2h: stress.max2h, feedPeak2h: stress.feedPeak2h, leaked: stress.leaked, suppressedOverlap: stress.suppressedOverlap, suppressedRisk: stress.suppressedRisk, suppressedPending: stress.suppressedPending,
      monthly: Object.fromEntries(months.map(month => [month, { fills: stress.trades.filter(t => t.month === month).length, r: select([month]) }])) };
  });
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "phase_step4_replay_results.json"), JSON.stringify({ sha256, days: allDays.length, baselineParity: "PASS", causality, summary }, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}
main().catch(e => { console.error(e); process.exitCode = 1; });
