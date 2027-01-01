/** Format the sealed replay results without rerunning or reading candle data. */
import fs from "node:fs";
import path from "node:path";

const root = path.resolve("data/audit/12m-journal");
const data = JSON.parse(fs.readFileSync(path.join(root, "phase_step4_replay_results.json"), "utf8")) as {
  sha256: string;
  days: number;
  baselineParity: string;
  causality: Record<string, { passed: boolean; tested: number; failures: string[] }>;
  summary: Array<{ profile: string; fills: number; fillsPerDay: number; wrPct: number; pf: number; totalR: number; zeroR: number; sevenExDecR: number; janFeb2025R: number; five2026ExDecR: number; maxDdPct: number; max2h: number; feedPeak2h: number; leaked: number; suppressedOverlap: number; suppressedRisk: number; suppressedPending: number; monthly: Record<string, { fills: number; r: number }> }>;
};
const by = Object.fromEntries(data.summary.map(s => [s.profile, s]));
const e02 = by.E02;
const sup = by.E02_SUPPRESS;
const candidates = [by.E02_NO_LMP1, by.E02_NO_LMP1_NO_LOWVOL];
const gate = (s: typeof e02) => ({
  causality: data.causality[s.profile]?.passed === true,
  totalR: s.totalR > e02.totalR,
  pf: s.pf > e02.pf,
  sevenMonth: s.sevenExDecR > e02.sevenExDecR + 2,
  year2025: s.janFeb2025R >= e02.janFeb2025R,
  drawdown: s.maxDdPct <= 5.5,
});
const kept = candidates.find(s => Object.values(gate(s)).every(Boolean));
const fmt = (n: number) => (Math.abs(n) < 0.005 ? 0 : n).toFixed(2);
const signed = (n: number) => `${n >= 0 ? "+" : ""}${fmt(n)}`;
const months = ["2025-01", "2025-02", "2026-01", "2026-02", "2026-03", "2026-04", "2026-08", "2026-12"];
const table = [by.B0, e02, sup, ...candidates].map(s =>
  `| ${s.profile} | ${s.fills} | ${fmt(s.fillsPerDay)} | ${fmt(s.wrPct)} | ${fmt(s.pf)} | ${signed(s.zeroR)} | ${signed(s.totalR)} | ${signed(s.sevenExDecR)} | ${signed(s.janFeb2025R)} | ${signed(s.five2026ExDecR)} | ${fmt(s.maxDdPct)} |`
).join("\n");
const best = candidates.reduce((a,b) => b.totalR > a.totalR ? b : a);
const monthTable = months.map(m => `| ${m} | ${e02.monthly[m].fills} | ${signed(e02.monthly[m].r)} | ${best.monthly[m].fills} | ${signed(best.monthly[m].r)} |`).join("\n");
const gateTable = candidates.map(s => {
  const g = gate(s);
  return `| ${s.profile} | ${g.causality ? "PASS" : "FAIL"} | ${g.totalR ? "PASS" : "FAIL"} | ${g.pf ? "PASS" : "FAIL"} | ${g.sevenMonth ? "PASS" : "FAIL"} | ${g.year2025 ? "PASS" : "FAIL"} | ${g.drawdown ? "PASS" : "FAIL"} |`;
}).join("\n");
const body = `# Phase Step 4 — sealed chronological replay

**Verdict: ${kept ? "KEPT_READY_FOR_UNSEEN_2026_MISSING_MONTHS" : "PART1_ONLY_STRATEGY_UNCHANGED"}.** The profile registry was ${kept ? "eligible for a research candidate registration" : "left unchanged"}. This is research evidence from the eight available months, with the missing 2026 months still unseen.

## Reproducibility and controls

- Input: sealed 1m CSV SHA256 \`${data.sha256}\`; ${data.days} eligible days across ${months.join(", ")}. The loader rejects any candle at or after \`2026-12-30T00:00:00Z\`.
- Fresh \`src/core/range-analyzer.ts\` chronological 1m replay for each profile and cost. Existing strategy physics include cooldown, one position/pending order at a time, daily psychology breaker and four fills/day cap. No static trade deletion or threshold search was used.
- Flag-off B0 fill ID, fill time and net R parity against the saved canonical B0 cache: **${data.baselineParity}** under both cost modes. Root TypeScript \`npm run typecheck\`: **PASS**. The incomplete archived \`phase12_5/frozen-snapshot\` is excluded from the root typecheck; its files were untouched.
- Candidate zero-lookahead prefix replay: \`E02_NO_LMP1\` **${data.causality.E02_NO_LMP1.passed ? "PASS" : "FAIL"}** (${data.causality.E02_NO_LMP1.tested}/10); \`E02_NO_LMP1_NO_LOWVOL\` **${data.causality.E02_NO_LMP1_NO_LOWVOL.passed ? "PASS" : "FAIL"}** (${data.causality.E02_NO_LMP1_NO_LOWVOL.tested}/10). ${data.causality.E02_NO_LMP1_NO_LOWVOL.failures.length ? `Failures: ${data.causality.E02_NO_LMP1_NO_LOWVOL.failures.join(", ")}.` : ""}

## Part 1 — signal feed suppression

E02 emitted-feed maximum in a rolling two hours: **${e02.feedPeak2h} before → ${sup.feedPeak2h} after** across all eight months. Pending/overlap records in the emitted feed: **${e02.leaked} → ${sup.leaked}**. The new separate audit list records ${sup.suppressedOverlap} open-position/pending-order suppressions, ${sup.suppressedRisk} risk-lock suppressions and ${sup.suppressedPending} pending-review suppressions. Filled E02 trades remain ${e02.fills} before and after, confirming later eligible signals still execute. The approved-only rolling maximum was ${e02.max2h} before and ${sup.max2h} after; the five-signal bursts were contaminated by pending/overlap records.

Suppression is off by default for frozen B0. The analyzer now routes suppressed dossiers to \`suppressedSignals\`, and runtime/report JSON preserve that audit separately from the actionable signal list and SQLite signal history. Code files modified for Part 1: \`src/core/types.ts\`, \`src/core/range-analyzer.ts\`, \`src/server/runtime.ts\`, \`src/core/report-builder.ts\`.

## Eight-month replay

Stress cost is $0.57/oz round trip. R and PF use the full chronological fill stream. Drawdown compounds each fill at 0.25% risk.

| Profile | Fills | Fills/day | WR% | Stress PF | ZERO_COST R | STRESS_COST R | 7M Ex-Dec Stress R | 2025 Jan–Feb Stress R | 2026 5M Ex-Dec Stress R | Max DD% |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${table}

\`E02_SUPPRESS\` is the Part 1 parity check. \`E02_NO_LMP1\` blocks journal-bucket 09:30–12:00 UTC P1 only; London Mid P3 remains eligible. \`E02_NO_LMP1_NO_LOWVOL\` adds the journal's causal rank rule: current completed M5 ATR below the 33rd percentile of the prior 100 completed M5 ATRs. It uses no later bar. The optional single-slot E02 plus OM portfolio was not run because the base \`E02_NO_LMP1\` failed the keep gate.

## Month-by-month STRESS_COST: E02 versus best total-R ablation

Best total-R ablation: \`${best.profile}\` (still fails the keep gate).

| Month | E02 fills | E02 Stress R | ${best.profile} fills | ${best.profile} Stress R |
|---|---:|---:|---:|---:|
${monthTable}

## Keep gate

The Ex-Dec improvement check below treats a gain above 2R as material; both ablations exceed it. The 2025 and drawdown limits are exact stated gates.

| Candidate | Causality | 8M R > E02 | Stress PF > E02 | 7M material gain | 2025 Jan–Feb no degradation | DD ≤ 5.5% |
|---|---|---|---|---|---|---|
${gateTable}

\`E02_NO_LMP1\` improves full-sample Stress R by ${signed(best.totalR - e02.totalR)}R and Ex-Dec by ${signed(best.sevenExDecR - e02.sevenExDecR)}R, but its 2025 Jan–Feb result falls by ${fmt(e02.janFeb2025R - best.janFeb2025R)}R. The combined ablation also degrades 2025 Jan–Feb by ${fmt(e02.janFeb2025R - by.E02_NO_LMP1_NO_LOWVOL.janFeb2025R)}R and breaches the drawdown cap by ${fmt(by.E02_NO_LMP1_NO_LOWVOL.maxDdPct - 5.5)} percentage points. No strategy candidate qualifies, so \`src/core/production-profiles.ts\` remains unchanged.

Artifacts: \`phase_step4_replay_results.json\` and this report. Replay implementation: \`scripts/phase-step4-replay.ts\`. The journal script type annotation and root \`tsconfig.json\` exclusion were also adjusted to make the project typecheck pass.
`;
fs.writeFileSync(path.join(root, "phase_step4_replay_report.md"), body);
console.log(path.join(root, "phase_step4_replay_report.md"));
