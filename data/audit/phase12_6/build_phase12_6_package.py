#!/usr/bin/env python3
"""Build the one-time Phase 12.6 evidence audit package from existing reports.

This script reads only prior aggregate reports, registries, and decision files.
It does not read market-data files or execute a strategy, replay, or test.
"""
from __future__ import annotations

import csv
import hashlib
import json
import re
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
OUT = ROOT / "data/audit/phase12_6"
ZIP_PATH = ROOT / "FINAGE_PHASE12_6_COMPLETE_RESEARCH.zip"
UNKNOWN = "UNKNOWN"

def sha(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()

def fmt(v):
    if v is None or v == "":
        return UNKNOWN
    return str(v)

def number(v):
    if v is None or v == "":
        return UNKNOWN
    return str(v)

FIELDS = [
    "experiment_id", "source_phase", "experiment_type", "original_hypothesis",
    "trading_mechanism", "market_context", "entry_conditions", "direction_logic",
    "exit_conditions", "filters_parameters", "dataset_period", "sample_size",
    "reported_wr", "reported_pf", "cost_assumptions", "reported_expectancy",
    "reported_drawdown", "monthly_consistency", "original_decision",
    "rejection_reason", "evidence_source", "repeat_status",
]
rows = []

def add(id, phase, hypothesis, mechanism="UNKNOWN", context="XAUUSD SCALP",
        entry="UNKNOWN", direction="UNKNOWN", exit="UNKNOWN", params="UNKNOWN",
        period="UNKNOWN", n="UNKNOWN", wr="UNKNOWN", pf="UNKNOWN", costs="UNKNOWN",
        expectancy="UNKNOWN", dd="UNKNOWN", months="UNKNOWN", decision="UNKNOWN",
        reason="UNKNOWN", source="UNKNOWN", repeat="UNKNOWN", kind="strategy experiment"):
    rows.append(dict(zip(FIELDS, [
        id, phase, kind, hypothesis, mechanism, context, entry, direction, exit, params,
        period, fmt(n), fmt(wr), fmt(pf), costs, fmt(expectancy), fmt(dd), fmt(months),
        decision, reason, source, repeat,
    ])))

# Phase 01: extract each named configuration from the existing aggregate report.
p1 = ROOT / "docs/PHASE1_ACCURACY_REPORT.md"
in_table = False
p1index = 0
for line in p1.read_text().splitlines():
    if line.startswith("| Config | Raw T |"):
        in_table = True
        continue
    if in_table and (not line.startswith("|") or set(line.replace("|", "").replace(":", "").replace("-", "").strip()) == set()):
        if line.startswith("|") and "---" in line:
            continue
        if not line.startswith("|"):
            break
    if not in_table or not line.startswith("|") or "---" in line:
        continue
    c = [x.strip() for x in line.strip().strip("|").split("|")]
    if len(c) < 14:
        continue
    p1index += 1
    label = re.sub(r"`", "", c[0])
    add(
        f"P01-{p1index:02d}", "Phase 01", f"{label}; test of baseline, guard, entry, or risk lever.",
        mechanism=label, entry="Existing V4-family opportunity admission; exact rule as named in config.",
        direction="Existing playbook direction logic", exit="Existing 1.25R structural exit; exact source config retained in Phase 01 report.",
        params=label, period="2026-01..04 and 2026-09..12; 8 inspected months",
        n=c[4], wr=c[5], pf=c[7], costs="FINAGE_STRESS $0.57/oz round trip",
        expectancy=(f"{float(c[6].replace('+','').replace('R',''))/float(c[4]):.4f}R/trade" if c[4].isdigit() else UNKNOWN),
        dd=c[8], months=c[11], decision=c[13],
        reason="Joint accuracy/PF/robustness objective not achieved; Phase 01 source marks PASS/FAIL only for its local promotion gate.",
        source="docs/PHASE1_ACCURACY_REPORT.md; data/audit/phase1-ablation-results.json",
        repeat="Repeated/cost and later phase comparisons exist for V4.5, A+ and selected guards.")

# Phase 02: 11 listed cost/guard runs, swing test, 96-cell parameter family, and portfolio check.
p2 = json.loads((ROOT / "data/audit/phase2-expansion-results.json").read_text())
for i, item in enumerate(p2.get("partA", []), 1):
    m = item.get("exOutage", item.get("raw", {}))
    add(f"P02-A{i:02d}", "Phase 02", item.get("label", "UNKNOWN"), mechanism=item.get("group", "V4.5 A+ configuration"),
        entry="V4.5 A+ admission with the named change", params=item.get("label", UNKNOWN),
        period="2026-01..04 and 2026-09..12; 8 inspected months", n=m.get("trades"), wr=m.get("winRatePct"),
        pf=m.get("pf"), costs=item.get("costPreset", UNKNOWN), expectancy=m.get("expR"), dd=m.get("maxDdR"),
        months=f"{m.get('posMonths', UNKNOWN)} positive / {m.get('redMonths', UNKNOWN)} negative",
        decision="FAIL/diagnostic; no configuration meets all promotion gates", reason="Promotion gates jointly fail; parameter results are development-only.",
        source="docs/PHASE2_EXPANSION_REPORT.md; data/audit/phase2-expansion-results.json",
        repeat="Several controls/configs repeat Phase 01 V4.5/A+ levers.")
pb = p2.get("partB", {})
sw = pb.get("stressNoSwap", pb.get("stress", {}))
if isinstance(sw, dict):
    m = sw.get("exOutage", sw.get("metrics", sw))
    add("P02-SWING-V5", "Phase 02", "Recovered 1H→15m swing setup and swap sensitivity.",
        mechanism="Swing continuation/reversal playbook", context="XAUUSD SWING", entry="1H context, 15m setup",
        exit="UNKNOWN", params="SWING_V5_RECOVERED; no-swap and swap variants", period="2026 eight inspected months",
        n=m.get("trades"), wr=m.get("winRatePct"), pf=m.get("pf"), costs="FINAGE_STRESS and RAW_ECN variants",
        expectancy=m.get("expR"), dd=m.get("maxDdR"), months="2/8 to 3/8 positive in reported variants",
        decision="REJECT/FAIL", reason="PF, both-half, and monthly gates fail; thin sample.",
        source="docs/PHASE2_EXPANSION_REPORT.md; data/audit/phase2-expansion-results.json", repeat="No later swing validation authorized.")
pc = p2.get("partC", {})
add("P02-GAUTAM-96-CELL", "Phase 02", "Fixed multi-timeframe swing/stop/target sweep of Gautam sweep module.",
    mechanism="Session-level liquidity sweep", context="XAUUSD SCALP/SWING", entry="PDH/PDL with optional session levels",
    direction="Fade confirmed sweep", exit="Fixed 1.25R/2R/3R or scaled targets; no trailing",
    params="96 configurations across 1m/5m/15m/1h, level set, target mode, min stop; grouped because source has no per-cell IDs in the report",
    period="2026 eight inspected months", n="96 configurations; per-config sample UNKNOWN", costs="$0.57 and $0.25 sensitivity",
    months="No configuration passed all 4 promotion gates with N>=8", decision="REJECT all for promotion",
    reason="0/96 configurations met all promotion gates; exact per-cell metrics/IDs are not present in the report artifact.",
    source="docs/PHASE2_EXPANSION_REPORT.md; data/audit/phase2-expansion-results.json",
    repeat="Sweep is already broad; do not reopen thresholds without new independent evidence.", kind="grouped parameter-sweep family")
add("P02-PORTFOLIO", "Phase 02", "Combine only passing horizontal modules with the V4.5 A+ scalp.",
    mechanism="Portfolio / concurrency arbitration", context="XAUUSD multi-setup", entry="Module signals plus common concurrency rules",
    exit="Underlying strategy exits", params="No independently passing module; max two open positions and combined-risk cap",
    period="2026 eight inspected months", n="0 incremental accepted signals", costs="FINAGE_STRESS $0.57 and RAW_ECN $0.25",
    decision="NO ADDED MODULE", reason="No passing independent module; combined portfolio equals the base strategy.",
    source="docs/PHASE2_EXPANSION_REPORT.md; data/audit/phase2-expansion-results.json", repeat="Repeats prior module tests.", kind="portfolio comparison")

# Phase 03: registered variants and existing aggregate cross-cost summaries.
p3reg = json.loads((ROOT / "data/audit/phase3-intel-registry.json").read_text())
p3res = json.loads((ROOT / "data/audit/phase3-intel-results.json").read_text())
for v in p3reg.get("variants", []):
    vid = v["id"]
    a = p3res.get("variants", {}).get(vid, {}).get("agg", {})
    decision = {"B0": "REFERENCE", "B1": "NOT RETAINED", "B2": "RETAINED IN B7/C1; not validated prospective", "B3": "REJECT", "B4": "REJECT", "B5": "REJECT", "B6": "NO MATERIAL IMPACT", "B7": "PARTIAL; development only"}.get(vid, UNKNOWN)
    add(f"P03-{vid}", "Phase 03", v.get("hypothesis", UNKNOWN), mechanism=v.get("name", UNKNOWN),
        entry="Existing XAUUSD V4.5 dossiers; specific change per frozen registry", params=json.dumps(v.get("overrides", {}), sort_keys=True),
        period="2024; 2025 H1; 2026 through 2026-12-29 (all previously inspected)", n=a.get("rawTotalN"),
        wr=a.get("rawTotalWrPct"), pf=UNKNOWN, costs="RAW_ECN / MODERATE_LIVE / FINAGE_STRESS; aggregate net R by tier reported",
        expectancy=UNKNOWN, dd=UNKNOWN, months="Not fully available by variant in concise aggregate", decision=decision,
        reason="B1/B3/B4/B5 were not retained; B6 negligible; B2 partial and B7 is the frozen combination, not prospective proof." if vid != "B0" else "Baseline reference.",
        source="data/audit/phase3-intel-registry.json; data/audit/phase3-intel-results.json",
        repeat="B2/B7 recur as C1 in later phases; B1 recurs in shadow/regime work.")

# Phase 04 registered XAU/BTC mechanisms and portfolios.
p4reg = json.loads((ROOT / "data/audit/phase4-registry.json").read_text())
p4 = json.loads((ROOT / "data/audit/phase4-results.json").read_text())
for e in p4reg.get("experiments", []):
    eid = e.get("id", UNKNOWN)
    label = e.get("name", eid)
    raw = p4.get("byPreset", {}).get("RAW_ECN", {}).get(eid, {})
    add(f"P04-{eid}", "Phase 04", e.get("hypothesis", label), mechanism=label,
        context="XAUUSD SCALP; BTCUSD is included for C3/C6", entry="Frozen Phase 04 registry; see source definition",
        params=json.dumps(e, sort_keys=True)[:900], period="2024; 2025 H1; 2026 through 2026-12-29",
        n=raw.get("trades", raw.get("n")), wr=raw.get("wrPct"), pf=raw.get("pf"), costs="RAW_ECN / MODERATE_LIVE / FINAGE_STRESS",
        expectancy=raw.get("expectancyR"), dd=raw.get("maxDdR"), months=UNKNOWN,
        decision={"C1":"Partial improvement; later carried as comparison","C2":"Reject symmetric breakout-retest","C3":"Reject/asset scope only","C4":"No robust advantage","C5":"No robust advantage","C6":"Research only; cross-asset cadence result"}.get(eid, UNKNOWN),
        reason="No result in this experiment establishes the SCALP accuracy/PF objective; C2 and C3 are not a validated XAU setup." if eid != "C1" else "Partial historical improvement, not independent forward validation.",
        source="data/audit/phase4-registry.json; data/audit/phase4-results.json; CURRENT_SYSTEM_COMPLETE_AUDIT.md",
        repeat="C2 breakout-retest repeated as Phase 08 S3/V7 and contrasted with Phase 11 P4.")

# Phase 05 registered calibration experiments.
p5reg = json.loads((ROOT / "data/audit/phase5-registry.json").read_text())
p5res = json.loads((ROOT / "data/audit/phase5-results.json").read_text())
for e in p5reg.get("experiments", []):
    eid = e.get("id", UNKNOWN)
    descr = e.get("hypothesis", e.get("name", json.dumps(e, sort_keys=True)))
    models = p5res.get("byPreset", {}).get("RAW_ECN", {}).get("models", {})
    m = models.get(eid, {}) if isinstance(models, dict) else {}
    add(f"P05-{eid}", "Phase 05", descr, mechanism=eid, entry="C1 dossiers; calibration/admission as registered",
        params=json.dumps(e, sort_keys=True)[:800], period="2024; 2025 H1; 2026 through 2026-12-29",
        n=m.get("trades", m.get("n")), wr=m.get("wrPct"), pf=m.get("pf", m.get("profitFactor")),
        costs="RAW_ECN / MODERATE_LIVE / FINAGE_STRESS", expectancy=m.get("expectancyR", m.get("netR")),
        dd=m.get("maxDdR"), months=UNKNOWN,
        decision={"D1":"Exact C1 parity; no added effect", "D2":"Reject for robustness/cost", "D3":"Reject", "D4":"Quarantined same-data selection"}.get(eid, UNKNOWN),
        reason="Calibration/selection did not produce robust cost- and holdout-supported improvement.",
        source="data/audit/phase5-registry.json; data/audit/phase5-results.json; CURRENT_SYSTEM_COMPLETE_AUDIT.md",
        repeat="Probability/score filtering reappears in Phase 10/11 shadow score and E05.")

# Phase 07 pre-registered diagnostics, not additional strategy executions.
p7 = json.loads((ROOT / "data/audit/phase07-registry.json").read_text())
for h in p7.get("preRegisteredHypotheses", []):
    hid = h.get("id", UNKNOWN)
    add(f"P07-{hid}", "Phase 07", h.get("hypothesis", hid), mechanism=hid,
        entry="Pre-entry feature grouping of already executed B0/C1 trades", direction="Existing trade direction",
        period="2024; 2025 H1; 2026 through 2026-12-29; previously inspected",
        decision="Descriptive evidence only; no standalone causal gate approved",
        reason="Phase 07 reports feature-conditioned outcomes; they do not establish intervention-level causal improvement.",
        source="data/audit/phase07-registry.json; data/audit/phase07-results.json",
        repeat="Market state/location themes recur in Phases 08, 10C/11, and 12.", kind="registered diagnostic hypothesis")

# Phase 08: eight fixed comparison profiles; use already generated RAW_ECN aggregate rows.
p8reg = json.loads((ROOT / "data/audit/phase08-registry.json").read_text())
p8 = json.loads((ROOT / "data/audit/phase08-results.json").read_text())
profile_ids = ["B0", "C1", "S1", "S2", "S3", "V7", "C1_PLUS_V7", "C2"]
prof_desc = {
    "B0":"Frozen V4.5 reference", "C1":"Selective liquidity reference",
    "S1":"Tested-level trend pullback", "S2":"Liquidity sweep / failed-breakout reversal",
    "S3":"Confirmed breakout-retest continuation", "V7":"S1 + S2 price-action precision",
    "C1_PLUS_V7":"Portfolio combination of C1 and V7", "C2":"Existing breakout-retest continuation reference",
}
for pid in profile_ids:
    m = p8.get("metricsMatrix", {}).get(f"{pid}__RAW_ECN", {})
    add(f"P08-{pid}", "Phase 08", prof_desc[pid], mechanism=prof_desc[pid],
        entry="Frozen profile in Phase 08 registry", direction="Rule-dependent LONG/SHORT", exit="Frozen 1.25R/structural exit per profile",
        params=prof_desc[pid], period="2024; 2025 H1; 2026 through 2026-12-29; 647 eligible days",
        n=m.get("totalTrades"), wr=m.get("wrPct"), pf=m.get("pf"), costs="RAW_ECN; parallel MODERATE_LIVE and FINAGE_STRESS rows",
        expectancy=m.get("expR"), dd=m.get("maxDdR"), months=UNKNOWN,
        decision="REFERENCE" if pid in ("B0","C1","C2") else "REJECT / NO ROBUST PROMOTION",
        reason="The tested price-action variants did not show a robust objective-clearing edge; S3 and C2 are same-family breakout-retest mechanisms.",
        source="data/audit/phase08-registry.json; data/audit/phase08-results.json; data/audit/phase10c-11/07_P4_STRATEGY_SPECIFICATION.md",
        repeat="S3 duplicates C2 in mechanism; V7 overlaps C1 and S1/S2; P4 is a different trigger lifecycle but yielded zero signals.")

# Phase 09: four strategy arms x three cost tiers, as reported aggregate comparisons.
p9 = json.loads((ROOT / "data/audit/phase09-results.json").read_text())
for preset in ("RAW_ECN", "MODERATE_LIVE", "FINAGE_STRESS"):
    for model in ("B0", "C1", "C1_MANAGED_MATCHED", "C1_MANAGED_PORTFOLIO"):
        key = f"{model}__{preset}"
        m = p9.get("summaries", {}).get(key, {})
        add(f"P09-{key}", "Phase 09", f"{model} management comparison under {preset}.",
            mechanism="Managed-exit / chronological trade-management variant" if "MANAGED" in model else "Reference",
            entry="Existing B0 or C1 signal rules", exit="Managed exit or portfolio chronology for managed arms",
            params=key, period="2024; 2025 H1; 2026 through 2026-12-29; 647 eligible days",
            n=m.get("wins", 0) + m.get("losses", 0) if m else UNKNOWN, wr=m.get("wrPct"), pf=m.get("pf"),
            costs=preset, expectancy=UNKNOWN, dd=m.get("maxDdR"), months=UNKNOWN,
            decision="Reference" if model in ("B0","C1") else "REJECT managed exit",
            reason="Managed matched and portfolio exits reduce net results / worsen drawdown, especially at higher costs; no objective-clearing result.",
            source="data/audit/phase09-registry.json; data/audit/phase09-results.json",
            repeat="Trade-management variants were not independently revalidated after Phase 09.")

# Phase 10B: 33 unique arms across its two already-generated experiment tables.
p10b = {}
for rel in ("data/audit/phase10b/05_INDIVIDUAL_RULE_TESTS.csv", "data/audit/phase10b/06_COMBINED_RULE_TESTS.csv"):
    with (ROOT / rel).open(newline="") as f:
        for x in csv.DictReader(f):
            p10b[x["experimentId"]] = (x, rel)
for eid, (x, src) in p10b.items():
    base = eid == "B0_BASELINE"
    add(f"P10B-{eid}", "Phase 10B", x.get("ruleTested", UNKNOWN), mechanism=x.get("group", UNKNOWN),
        entry=x.get("ruleTested", UNKNOWN), params=x.get("factors", UNKNOWN),
        period="170 eligible session days; eight inspected development months, before reserve boundary",
        n=x.get("executedTrades"), wr=x.get("winRatePct"), pf=x.get("profitFactor"), costs="ZERO_COST research replay",
        expectancy=x.get("expectancyR"), dd=x.get("maxDdEqPct"), months=x.get("positiveMonths"),
        decision=x.get("finalVerdict", UNKNOWN), reason=("Frozen baseline, not a candidate." if base else "No multiple-comparison-adjusted objective-clearing improvement; broad loosening misses accuracy/frequency goals."),
        source=src + "; data/audit/phase10b/18_FINAL_TRADER_DECISION.md",
        repeat="R10 pending approval is directly repeated by E01; daily gate and pending/overlap variants recur in Phase 10C/11.")

# Phase 10C/11: E00-E11 unique arms; no duplicate rows for individual report views.
p10c = ROOT / "data/audit/phase10c-11/10_ALL_EXPERIMENT_COMPARISON.csv"
with p10c.open(newline="") as f:
    for x in csv.DictReader(f):
        eid = x["experimentId"]
        hypotheses = {
            "E00":"Frozen B0 admission control.", "E01":"Approve every non-vetoed pending dossier (Phase 10B R10).",
            "E02":"Approve only pending P3 RANGE_SWEEP_REVERSION LONG dossiers.",
            "E03":"Approve pending dossiers except P3 LONG.",
            "E04":"Frozen market-regime route for P1/P3.", "E05":"Frozen M5 entry-quality and target-room gate.",
            "E06":"P4 compression to accepted expansion; direct break/hold without retest.",
            "E07":"Execution-timing correction / baseline parity arm.", "E08":"Selective P3 LONG arm after timing correction.",
            "E09":"Combined research arm; see frozen rules and report.", "E10":"Combined research arm; see frozen rules and report.",
            "E11":"Combined research arm; see frozen rules and report.",
        }
        decision = "REFERENCE" if eid in ("E00", "E07") else ("PARTIAL IMPROVEMENT; CI crosses zero; no promotion" if eid in ("E02", "E08") else "REJECT / NO QUALIFIED SIGNALS" if eid == "E06" else "REJECT / NO OBJECTIVE-CLEARING EDGE")
        add(f"P10C11-{eid}", "Phase 10C/11", hypotheses.get(eid, UNKNOWN), mechanism=eid,
            entry="Frozen dossier/market/entry rule from 02_RESEARCH_RULES_FROZEN.md", params=eid,
            period="Eight inspected development months; 170 eligible days; no untouched validation",
            n=x.get("trades"), wr=x.get("wrPct"), pf=x.get("profitFactor"), costs="ZERO_COST historical replay",
            expectancy=x.get("averageR"), dd=x.get("maxEquityDrawdownPct"), months=x.get("positiveMonths"),
            decision=decision, reason="E02/E08 paired interval crosses zero (Phase 10C/11 decision); E04/E05 reduce performance/supply; E06 has zero qualified opportunities; E09-E11 do not justify promotion.",
            source="data/audit/phase10c-11/10_ALL_EXPERIMENT_COMPARISON.csv; 02_RESEARCH_RULES_FROZEN.md; 17_STATISTICAL_VALIDATION.md; 20_FINAL_TRADER_DECISION.md",
            repeat="E01 repeats Phase 10B R10; E04/E05 repeat regimes and entry-quality concepts; E06 is distinct lifecycle but has no supply.")

# Phase 12: one setup reconstruction and the prior-hour alignment subgroup check.
add("P12-OPENING-MOMENTUM", "Phase 12", "A frozen London/New York opening-direction confirmation can provide an independent XAUUSD scalp setup.",
    mechanism="Opening-session momentum / directional confirmation", entry="Completed opening interval direction, frozen 15m reconstruction; exact reconstruction in Phase 12 research.py",
    direction="Trade in the opening interval direction", exit="Fixed 1.25R target; stop at opening structure; strict missing-data handling",
    params="Frozen reconstruction; 87 entries, 86 scored, 1 unknown", period="Eight inspected development months / 170 eligible session days",
    n=86, wr="58.14% gross", pf="1.72 gross; 1.38 at $0.25/oz; 1.03 at $0.57/oz",
    costs="Gross and two static cost sensitivities; true observed execution costs unavailable",
    expectancy="+25.77R gross", dd=UNKNOWN,
    months="Multiple months below 60%; January and August 2026 gross R negative",
    decision="FROZEN_AWAITING_VALIDATION; no production promotion",
    reason="Not a newly unexplored mechanism; fails required gross 60% and cost-adjusted PF 1.50 on development evidence; independent validation cost recorder is not ready.",
    source="data/audit/phase12/12_OPENING_MOMENTUM_RECONSTRUCTION.csv; 15_TRADER_ROOT_CAUSE_REPORT.md; 16_NEXT_HYPOTHESIS.md; 18_FINAL_DECISION.md",
    repeat="Phase 12 reconstruction exists; prior-hour and session subgroup filters were also examined.")
add("P12-PRIOR60-ALIGNMENT", "Phase 12", "Prior-hour directional alignment improves opening-session outcome selection.",
    mechanism="Prior-hour direction filter", entry="Prior 60-minute price direction aligned/opposed to opening setup", direction="Aligned with prior hour",
    params="Descriptive recheck only; no threshold selection", period="Same eight inspected development months",
    n="70 complete: 28 aligned (16 wins), 42 opposed (25 wins); 17 incomplete",
    wr="57.14% aligned / 59.52% opposed", pf=UNKNOWN, costs="UNKNOWN", expectancy=UNKNOWN, dd=UNKNOWN,
    decision="REJECT AS A FILTER; descriptive counts only",
    reason="No reliable pre-entry difference; incomplete population and no independent prospective lift.",
    source="data/audit/phase12/opening-prior60.csv; data/audit/phase12/13_FAILED_RESEARCH_REGISTER.md; 18_FINAL_DECISION.md",
    repeat="Previous exploratory alignment grouping was rechecked in Phase 12.", kind="filter hypothesis / descriptive contrast")

# Phase 12.5: engineering verification is inventoried but is not an edge experiment.
add("P12_5-EXECUTION-RECORDER", "Phase 12.5", "Validate cost/quote/order/fill evidence capture before forward validation.",
    mechanism="Synthetic execution-recorder fixture and readiness audit", context="Engineering readiness, not a trading setup",
    entry="No trades; synthetic fixtures only", direction="N/A", exit="N/A", params="Synthetic recorder component passed; end-to-end paper source not connected",
    period="Engineering audit; no market observations", n="N/A", wr="N/A", pf="N/A", costs="Observed broker costs unavailable",
    expectancy="N/A", dd="N/A", months="N/A", decision="B. ENGINEERING_REMEDIATION_REQUIRED; DEFERRED, NOT RESOLVED",
    reason="Observed quotes/spreads, broker lifecycle, commissions/financing, frozen config events, stale quote detection are not connected.",
    source="data/audit/phase12_5/06_COST_ACCOUNTING_VALIDATION.md; 08_PAPER_TRADING_READINESS.md; 13_FINAL_READINESS_DECISION.md",
    repeat="No forward trading/validation was initiated.", kind="engineering evidence gate")

assert len(rows) == 126, f"inventory count changed unexpectedly: {len(rows)}"

OUT.mkdir(parents=True, exist_ok=True)
with (OUT / "02_COMPLETE_EXPERIMENT_REGISTRY.csv").open("w", newline="") as f:
    w = csv.DictWriter(f, fieldnames=FIELDS)
    w.writeheader(); w.writerows(rows)

objectives = """# Original objectives verification

## Result

**Core SCALP objectives verified: YES. Daily-frequency provenance has a material historical conflict and is reported separately.** Scope is XAUUSD SCALP. This audit does not extend the objective to swing or add another instrument.

| Objective | Current Phase 12.6 criterion | Historical evidence / status |
|---|---:|---|
| Instrument and scope | XAUUSD SCALP | Confirmed in Phase 10B, 10C/11, and Phase 12 records. Swing and cross-asset results exist in earlier phases but do not widen this scope. |
| Minimum monthly win rate | >=60% | Phase 10B documents >=60% overall win rate; Phase 12.6 now asks for monthly >=60%. Historical monthly values are below 60% in multiple months. The strict monthly wording is current here and is not silently attributed to all early phases. |
| Preferred win rate | >=65% | Phase 10B explicitly states preferred >=65%. Not met by B0, E02, or Opening Momentum. |
| Net profit factor | >=1.50 | Explicit Phase 10B target. B0=1.22 and E02=1.27 at zero cost; Opening Momentum is 1.72 gross but 1.38 at $0.25/oz and 1.03 at $0.57/oz. |
| Maximum drawdown | <=10% | Explicit Phase 10B target. B0/E02 stay under this in the short eight-month replay (4.05%/4.00%); this is not long-horizon validation. Older Phase 08 baseline was 11.69% at RAW_ECN. |
| Expectancy | Positive | Explicit Phase 10B target on zero-cost basis. B0/E02 have positive aggregate development R, but costs and monthly robustness remain. |
| Ex-December expectancy | Positive | Evaluated and later elevated in Phase 12 criteria. B0 +9.14R; E02 +17.37R in Phase 10C/11; Opening Momentum does not have a demonstrated robust cost-adjusted ex-December result. |
| Minimum daily trades | 0 | Stated by the current Phase 12.6 brief. Earlier Phase 10B calls this 3–5 daily usable signals, so no earlier owner-approved source was found confirming the zero minimum. |
| Preferred daily trades | 1–2 | Stated by the current Phase 12.6 brief. Conflicts with Phase 10B's “3–5 / eligible day” signal target, which is explicitly labeled an independently evaluated target, not documented owner approval. |
| Maximum daily trades | 3 | Current Phase 12.6 brief. Earlier backtests use a 4-fill cap. This is a documented specification change/conflict, not evidence that the old 4-cap meets the current maximum. |
| Forced trading | Prohibited | Explicit current owner instruction; consistent with prior reports warning against forcing daily fills. |

## Objective conflict and interpretation

The durable quality targets (win rate, PF, drawdown, positive expectancy) are supported by Phase 10B and later decision documents. The frequency target is inconsistent across records: Phase 10B evaluated 3–5 signals/day and used a 4-trade cap; this Phase 12.6 request sets 0 minimum, 1–2 preferred, 3 maximum. Phase 10B calls its target an evaluated objective but does not identify it as an owner-approved acceptance decision. The latest explicit owner instruction is applied for this audit, and the older target is preserved in the registry as a conflict. No gate relaxation or frequency-based setup was authorized.

The Phase 12 metrics are historical development results, not prospective validation. Phase 12 decided **C. NO_RELIABLE_PRE_ENTRY_DIFFERENCE**. Phase 12.5 decided **B. ENGINEERING_REMEDIATION_REQUIRED**, with blockers deferred but unresolved.
"""
(OUT / "01_ORIGINAL_OBJECTIVES_VERIFICATION.md").write_text(objectives)

coverage = [
    ["Trend Continuation","Trend structure / P1 Trend Value Pullback","P1 repeated in baseline, Phase 01-12","TESTED_AND_REJECTED","B0/E02 under 60% WR, PF below 1.50; varying market periods; no new holdout","Phase 10B/10C/11; Phase 12 baseline verification"],
    ["Trend Continuation","Pullback continuation / entry timing","B3 confirmed entry, B4 retest, S1/S3/V7, E05","TESTED_AND_INCONCLUSIVE","B3/B4/S1/S3 failed or lacked robust improvement; E05 47.98% WR / PF1.16","Phase 03; Phase 08; Phase 10C/11"],
    ["Trend Continuation","Breakout continuation / directional alignment","C2, S3, H1; E04 regime route; P4 accepted breakout","TESTED_AND_REJECTED","C2 and S3 overlap and failed; E04 reduced supply/performance; P4 had zero qualified signals","Phase 04; Phase 07/08; Phase 10C/11"],
    ["Trend Continuation","Momentum continuation","C2/C3 and P1 directional regime work","PARTIALLY_RESEARCHED","C3 is BTC-specific/out of current scope; no independent XAU momentum edge was established","Phase 04; CURRENT_SYSTEM_COMPLETE_AUDIT.md"],
    ["Trend Continuation","Entry location and timing","L1 wall distance, M5 confirmation, target room, score diagnostics","TESTED_AND_INCONCLUSIVE","Several rule variants and E05 tested; no stable pre-entry separation or target-level edge","Phase 01; Phase 03; Phase 10C/11; Phase 12"],
    ["Liquidity Reversal","Liquidity sweeps / P3 range sweep reversion","P3 baseline; B2 liquidity lifecycle; S2 sweep/failed breakout","TESTED_AND_INCONCLUSIVE","B2 had partial development improvement; P3 weak/inconsistent; no prospective validation","Phase 03/04/08/10C/11"],
    ["Liquidity Reversal","Failed breakout and reversal confirmation","B2/B3; C2; S2/S3; P4","TESTED_AND_REJECTED","C2/S3 rejected; P4 distinct accepted-expansion lifecycle had 0 qualified signals; no causal winning setup validated","Phase 03/04/08/10C/11"],
    ["Liquidity Reversal","Range extremes / rejection and reclaim","H2/H3/H5; B2; P3; S2","PARTIALLY_RESEARCHED","Feature states were analyzed; only B2 retained in partial candidate; no repeatable out-of-sample edge","Phase 03; Phase 07; Phase 08"],
    ["Opening Momentum","London opening momentum","Frozen Opening Momentum reconstruction; session subgroup comparisons","FROZEN_AWAITING_VALIDATION","Gross WR58.14%, PF1.72; cost PF1.38 at $0.25/oz and 1.03 at $0.57/oz; fails current thresholds","Phase 12 files 06/12/15/16/18"],
    ["Opening Momentum","New York opening momentum","Same frozen OM reconstruction, session splits","FROZEN_AWAITING_VALIDATION","Session splits are descriptive and unstable; no subgroup promotion; cost capture remains unverified","Phase 12/12.5"],
    ["Opening Momentum","Initial range expansion / directional confirmation","OM plus P4 compression-to-accepted-expansion","TESTED_AND_INCONCLUSIVE","OM needs independent forward validation; P4 yielded 0 signals under frozen rules","Phase 12; Phase 10C/11 P4"],
    ["Opening Momentum","Prior-hour directional alignment","Prior 60m alignment over Opening Momentum","TESTED_AND_REJECTED","16 aligned vs 25 opposed among 58 complete; 17 incomplete; no reliable edge. Not a new setup.","Phase 12 opening-prior60.csv and failed-research register"],
    ["Cross-pillar","Directional prediction accuracy","No independent forecast-label experiment identified","INSUFFICIENT_EVIDENCE","Trade WR is not directional forecast accuracy; no independent calibration/accuracy measure in audited records","Phase 01-12 summary evidence"],
    ["Cross-pillar","Untested mechanisms","No phase records support a genuinely unexplored, sufficiently specified mechanism","INSUFFICIENT_EVIDENCE","Absence of a named test is not evidence of a new edge; no candidate passes G8 with current authorized measurement","Phase 01-12.5 records"],
]
with (OUT / "03_RESEARCH_COVERAGE_MATRIX.csv").open("w", newline="") as f:
    w = csv.writer(f); w.writerow(["pillar","mechanism","coverage","classification","evidence_and_limit","source"]); w.writerows(coverage)

rejected = [
    ["R01","Broad B0 gate removal / all-pending approval","Phase 10B R10; Phase 10C E01","REJECTED FOR PROMOTION","50.38% WR, PF1.28; BH adjusted p=1.000; only 4/8 months improved; 16 original winners displaced.","Independent later evidence would need pre-registered forward fills and lower confidence bound above frozen target; no historical replay."],
    ["R02","Selective P3 LONG pending approval","Phase 10C E02/E08","INCONCLUSIVE; DO NOT PROMOTE","50.55% WR, PF1.27; paired 95% delta-R CI [-1.04,+26.23] crosses zero; poor months persist.","Independent chronological validation with fixed rules, costs, and sufficient sample; no subgroup tuning."],
    ["R03","Opposing-level / magnet filters or removal","Phase 01 L1; Phase 10B R03 and combined gates","TESTED; NO NEW VARIANT","Multiple wall-distance values and opposing-magnet removal tested; removal worsened DD in Phase 10B.","Only reconsider after independent evidence that a distinct causal lifecycle rule adds net value, not a renamed distance threshold."],
    ["R04","M5 breakout confirmation / early-entry wait","Phase 03 B3; Phase 08 S3; Phase 10C P4","REJECTED / ZERO SUPPLY","B3 and S3 weak; P4's separate immediate accepted-break lifecycle produced zero qualified signals.","A new market mechanism must differ in event lifecycle and show an observable pre-entry event on untouched authorized data."],
    ["R05","Breakout-retest continuation","Phase 04 C2; Phase 08 S3/C2; V7","REJECTED / DUPLICATE FAMILY","C2 and S3 share breakout-retest structure; poor XAU results and high sample loss.","Would require independent data plus a materially different mechanism; changing timeframe or threshold is insufficient."],
    ["R06","Prior-hour direction filter on opening setups","Earlier exploratory filter and Phase 12 descriptive check","REJECTED","16 aligned / 25 opposed / 17 incomplete; no stable predictive separation.","Independent prospective lift with complete data and preregistered definition; not another historical subgroup comparison."],
    ["R07","Session-only subgroup promotion","Phase 10B/12 session analysis","REJECTED AS A FILTER","Session results are descriptive and unstable; no multiple-testing-controlled independent result.","Need a causal pre-entry mechanism fixed before unseen observations, with all eligible sessions retained in denominator."],
    ["R08","Winner-vs-loser pre-entry feature selection","Phase 10B, Phase 11 shadow score, Phase 12 context analysis","REJECTED AS A MINING LOOP","Phase 11 shadow score AUC 0.49; Phase 12 found no reliable stable pre-entry difference.","No new historical outcome mining; only independent preregistered prospective forecast assessment could reopen."],
    ["R09","Trade-frequency relaxation / daily cap removal","Phase 10B R02/R06/G6; Phase 10C third/fourth trade descriptions","REJECTED","G6 reaches 5.62/day but falls to 46.49% WR, PF1.09 and 28.77R DD; no forcing justified.","Only a distinct independent opportunity mechanism; do not force a minimum count or repeat cap sweeps."],
    ["R10","First-two-trades-only restrictions","No separately registered arm located","INSUFFICIENT EVIDENCE; PROHIBITED REPEAT","No exact independent test definition or result located; frequency restrictions are not a new setup.","Do not reconsider without source evidence of a fixed causal rule and prospective independent validation."],
    ["R11","Opening Momentum session filters","Phase 12 session and prior-hour checks","REJECTED / NO FILTER","The unfiltered frozen setup is below 60% gross and cost PF; session filtering was not shown robust.","Forward validation of frozen full setup first; no session subgroup selection."],
    ["R12","Opening Momentum itself","Phase 12 frozen reconstruction","FROZEN; AWAIT VALIDATION","Distinct mechanism, but already explored on development data; gross WR58.14%, realistic-cost PF below 1.50.","Phase 12.5 cost/evidence blockers must be resolved and independent authorized observations must accrue; do not launch collection in this phase."],
    ["R13","Market regime routing","Phase 03 B1; Phase 10C E04","REJECTED","B1 overfiltered; E04 73 trades, 46.58% WR, PF1.09, +3.62R; supply and performance lower.","No rerun based on different thresholds; would require a new observable mechanism and independent data."],
    ["R14","Entry-quality / confidence gate","Phase 03 B3; Phase 05 D1-D3; Phase 10C E05 and shadow score","REJECTED","Entry gate E05 248 trades, 47.98% WR, PF1.16; score AUC0.49; calibration did not create robust edge.","No outcome-driven score thresholds; independent calibration and forward sample required for any new model."],
    ["R15","Structural limit retest / stop widening","Phase 03 B4/B5; Phase 01 L3/L2","REJECTED","B4 severe adverse selection; B5 compressed R:R; prior variants failed objective.","Only new independent entry/exit mechanism and evidence can reopen; not a parameter retune."],
    ["R16","Structural re-entry control","Phase 03 B6","NO MATERIAL IMPACT","B6 near baseline without robust improvement.","Need new evidence of distinct opportunity identity and causal incremental benefit, not a replay of same IDs."],
    ["R17","Probability calibration / directional shrinkage","Phase 05 D1-D4","REJECTED / QUARANTINED","D1 exact C1 parity; D2/D3 fail cost/robustness; D4 in-sample selected C2 short quarantined.","Fresh untouched labels and predeclared calibration only; no retraining/tuning on inspected outcomes."],
    ["R18","Managed exits / portfolio close logic","Phase 09 matched and chronological managed-exit arms","REJECTED","Managed arms had lower net returns and worse cost-sensitive drawdown than controls.","Reconsider only after independent fill/quote evidence; do not infer path causality from OHLC correlations."],
]
with (OUT / "04_REJECTED_HYPOTHESES_REGISTER.csv").open("w", newline="") as f:
    w = csv.writer(f); w.writerow(["id","hypothesis_or_direction","source_and_aliases","status","historical_evidence","evidence_required_before_reconsideration"]); w.writerows(rejected)

overlap = """# Duplication and overlap audit

The registry uses mechanism and source IDs to identify repeated work. The labels below group experiments that test the same underlying lever. A changed threshold, timeframe, or name does not create an independent setup.

| Mechanism family | Evidence trail | Overlap finding | Frozen status |
|---|---|---|---|
| Selective pending approval | Phase 10B R10; Phase 10C E01/E02/E03; E02 carried as development lead | R10 and E01 are direct repeats; E02/E03 partition the same pending pool | No promotion; E02 interval crosses zero |
| Opposing levels and magnets | Phase 01 L1 levels; Phase 10B R03 and ABCD combinations; B0/C1 opposing-wall rules | Same distance/obstacle family across names and thresholds | Prior tests only; no new threshold sweep |
| M5 confirmation and breakout | Phase 03 B3; Phase 04 C2; Phase 08 S3/V7; Phase 10C P4 | B3/S3/C2 overlap on breakout confirmation/retest; P4 is distinct lifecycle but has zero supply | Do not reopen B3/C2/S3 by renaming; P4 remains rejected for no supply |
| First-two-trades restriction | No separately registered exact experiment found; daily cap and later-trade summaries are not equivalent | Not demonstrated as a standalone rule; proposed restriction would be a frequency filter | Insufficient evidence; do not test during this gate |
| Prior-hour alignment | Earlier exploratory grouping plus Phase 12 `opening-prior60.csv` | Same direction-alignment filter | Rejected descriptively; 16/28 aligned vs 25/42 opposed, 17 incomplete |
| Winner/loser pre-entry separation | Phase 10B winner/loser file; Phase 11 shadow score; Phase 12 features | Repeated post-hoc feature comparisons, not independent hypotheses | AUC 0.49 in Phase 11; no new mining authorized |
| Session-specific selection | Phase 10B/11 session reports; Phase 12 London/NY OM splits | Multiple observed session subgroups and filters | Descriptive only; no stable prospective claim |
| Opening Momentum filters | Phase 12 prior-hour and session analyses | Reuses same opening population and subgroup axes | No filter promoted; frozen OM only awaits independent validation |
| Trade-frequency restrictions | Phase 10B R02/R06/G6 and Phase 10C trade-order descriptions | Gate relaxation and trade-order grouping overlap on volume, not setup mechanism | G6 degrades accuracy/PF/DD; frequency must not be forced |
| Regime / entry score | Phase 03 B1; Phase 05 D1-D3; Phase 10C E04/E05/shadow score | Same routing and entry-quality ideas recur under new IDs | Rejected/inconclusive; shadow AUC 0.49 |
| Breakout retest and liquidity reversal | Phase 03 B2/B4; Phase 04 C2; Phase 08 S2/S3; Phase 10C P4 | B2/S2 revisit sweep/reclaim; C2/S3 revisit breakout-retest; P4 tests accepted expansion without retest | Existing coverage is sufficient to reject another renamed version |

## Prohibited-repeat registry

See `04_REJECTED_HYPOTHESES_REGISTER.csv`. The listed evidence requirements are conjunctive with the Phase 12.6 candidate gates. They do not authorize new historical replay or a fresh strategy phase. Any reconsideration would require new independent evidence, a fixed pre-entry mechanism, and a separately authorized process after the Phase 12.5 evidence blockers are resolved.

## Counts

The direction register contains 18 entries: 13 explicit rejected/quarantined directions and 5 no-advance records (inconclusive, no new variant, evidence gap, frozen validation item, or no material impact). The overlap audit identifies 11 mechanism families. R10 and R12 are evidence-gap/frozen-validation items, not findings of a profitable rejected setup.
"""
(OUT / "05_DUPLICATION_AND_OVERLAP_AUDIT.md").write_text(overlap)

gaps = """# Accuracy goal gap analysis

Evidence is limited to existing aggregate reports. This phase performed no new winner/loser mining and no directional-accuracy calculation.

| Dimension | Existing evidence | Current status |
|---|---|---|
| Directional prediction accuracy | Trade win rate and signal outcomes are reported; an independently labeled direction forecast score/calibration is not. Phase 11 shadow AUC was 0.49 but is a score-ranking result, not a general forecast accuracy claim. | **Evidence gap. Do not equate WR with directional prediction accuracy.** |
| Entry quality | E05 entry-quality gate: 248 trades, 47.98% WR, PF 1.16, +20.33R. Phase 12 found no stable pre-entry winner/loser separation. | **Unmet**; no robust causal improvement demonstrated. |
| Trade outcome win rate | B0 49.40%; E02 50.55%; OM 58.14% gross. Multiple months under 60%; OM does not attain 60% gross. | **Unmet**, including current stricter monthly goal. |
| Risk/reward efficiency | B0 PF1.22 and E02 PF1.27 at zero cost on Phase 10C/11. | **Unmet** versus PF>=1.50. Positive total R does not clear PF. |
| Cost-adjusted expectancy | OM PF 1.38 at $0.25/oz and 1.03 at $0.57/oz; true observed costs are not available. Phase 12.5 cost recorder did not pass end-to-end readiness. | **Unverified and below target in sensitivity analysis.** |
| Monthly robustness | Phase 10B B0 positive ex-Dec +9.14R but only 4/8 months in older comparison; Phase 12 OM has several months below 60%, with Jan/Aug 2026 negative gross R. | **Unmet/unstable**; development months are not validation months. |
| Drawdown control | B0 4.05%, E02 4.00% in eight-month replay; older Phase 08 baseline 11.69% at RAW_ECN. | **Short sample under 10%; long-period robustness not established.** |
| Opportunity frequency | Current goal: 0 min, preferred 1–2/day, max3. B0 avg1.98/day and E02 2.15/day in eight-month replay; OM 0.51 scored/day. Older Phase 10B target was 3–5/day, conflicting with current prompt and its own 4/day cap. | **Current B0/E02 average is within preference but maximum/day and per-month details require current objective version; OM is low frequency. No forced trading.** |

## What the evidence does and does not explain

- **Rejected mechanism:** broad pending approval, regime routing, entry-quality gating, breakout-retest, and several entry/stop variants did not clear their stated objective gates.
- **Insufficient or inconclusive evidence:** selective P3 LONG pending is a partial development result with a paired interval crossing zero; Phase 07 context studies are descriptive; no independent directional accuracy result exists.
- **Unvalidated hypothesis:** the frozen Opening Momentum pattern is distinct and repeatable in reconstruction, but remains below gross accuracy and cost-adjusted PF goals and has no independent forward observations.
- **Measurement limitation:** end-to-end observed costs, stale quotes, broker fill lifecycle, commissions/financing and config version capture are unresolved Phase 12.5 blockers.
- **Genuinely missing mechanism:** none is supported by the reviewed evidence as a fully specified and independent candidate. An untested parameter cell is not a new mechanism.

No causal explanation is inferred from historical subgroup correlations. These records cannot establish that the unresolved cost and robustness problems will be solved by another filter.
"""
(OUT / "06_ACCURACY_GOAL_GAP_ANALYSIS.md").write_text(gaps)

feasibility = """# Independent hypothesis feasibility

## Candidate screen

No genuinely unexplored setup mechanism was identified. The only distinct, explicit pre-entry setup in the recent research is the frozen Opening Momentum reconstruction. Phase 12 already tested it on inspected development months and proposed one future validation. It is therefore an existing frozen validation item, not a new Phase 12.6 research direction.

### Opening Momentum (screened, not recommended for a new phase)

- **Market rationale:** opening-session expansion may reveal early directional acceptance in XAUUSD.
- **Objective fit:** directly in SCALP scope and can be evaluated against the current win-rate, PF, drawdown, expectancy, and non-forced-frequency goals.
- **Distinctness:** a defined opening interval direction setup, distinct from B0/E02 P1 trend pullback and P3 range sweep. It is not distinct from its own Phase 12 reconstruction, which already used the available development evidence.
- **Observable conditions:** first 15 observed M1 bars after the London 08:00 local or New York 08:30 local anchor. LONG requires the minute-0 open below the closes at minutes 5, 10, and 15 in sequence; SHORT requires the reverse. Missing bars produce an incomplete/unknown observation, not a synthetic signal.
- **Direction:** follow that strictly ordered opening move.
- **Entry/exit:** decision at minute 15; entry is minute 16 open. Stop is the minimum low (LONG) or maximum high (SHORT) over minutes 11–15. Target is 1.25 times entry risk. If neither is hit, score at minute 75 open. When stop and target touch in one unresolved M1 bar, stop is prioritized. These are the existing reconstruction rules, not a new implementation.
- **Observed characteristics:** 87 entries, 86 scored, 50 wins, 36 losses, one unknown; 58.14% gross WR, PF1.72 gross, +25.77R gross; PF1.38 at $0.25/oz and PF1.03 at $0.57/oz. Multiple months under 60%; January/August 2026 negative gross R. About 0.51 scored entries per eligible day.
- **Potential failure conditions:** opening direction does not persist, costs consume gross edge, session sample is unstable, missing bars bias entries, or a month falls below target. These are risks, not inferred causes.
- **Falsification conditions already proposed in Phase 12:** any prospective month below 60% WR, aggregate PF below 1.50 after costs, nonpositive ex-December expectancy, or drawdown above 10%.
- **Required data:** untouched chronological observations, complete quotes/spreads, fill lifecycle, fees/financing, frozen strategy/config IDs, stale-data state, and enough observations for the frozen interval estimates.
- **Estimated research effort:** UNKNOWN in prior records; Phase 12.5 blockers make it not currently executable as an evidence-quality test.
- **Overlap risk:** prior-hour alignment, session-specific filters, and opening-momentum filters have already been checked descriptively and must not be added or selected.
- **Complement potential:** could be a separate frozen setup alongside B0/E02 only after independent evidence; no portfolio or production claim is supported now.

## Gate disposition

See `08_CANDIDATE_APPROVAL_GATES.csv`. Novelty relative to the whole research history is not established, and G8 fails because no sufficient authorized independent sample and credible observed-cost measurement path is available. A high gross PF cannot compensate for that failure.

**Independent candidates: 0 newly unexplored. Candidate passing all mandatory gates: 0. Recommended hypothesis: NONE.**
"""
(OUT / "07_INDEPENDENT_HYPOTHESIS_FEASIBILITY.md").write_text(feasibility)

gate_rows = [
    ["Opening Momentum validation item","G1 — Novelty","FAIL for a new direction","Already reconstructed and evaluated in Phase 12; it is frozen awaiting validation, not an unexplored mechanism."],
    ["Opening Momentum validation item","G2 — Relevance","PASS","Direct XAUUSD SCALP opportunity and evaluated against accuracy/quality goals."],
    ["Opening Momentum validation item","G3 — Causality","PASS","Frozen Phase 12 reconstruction uses completed opening information before entry; no-lookahead work is documented."],
    ["Opening Momentum validation item","G4 — Testability","PASS","Deterministic fixed rule, 1.25R target and stated invalidation criteria exist in Phase 12 proposal."],
    ["Opening Momentum validation item","G5 — Independence","PASS WITH LIMIT","Distinct from P1/P3; however, subgroup filters overlap prior-hour/session checks and are excluded."],
    ["Opening Momentum validation item","G6 — Data integrity","PASS","This audit used pre-boundary aggregates only and can exclude reserved observations."],
    ["Opening Momentum validation item","G7 — Research discipline","PASS WITH LIMIT","Phase 12 proposed a single fixed validation and rejection criteria; current cost/forward blockers prevent execution."],
    ["Opening Momentum validation item","G8 — Feasibility","FAIL","No sufficient authorized independent observations and no end-to-end observed execution-cost/quote/fill measurement path; Phase 12.5 blockers are unresolved."],
]
with (OUT / "08_CANDIDATE_APPROVAL_GATES.csv").open("w", newline="") as f:
    w = csv.writer(f); w.writerow(["candidate","gate","result","evidence"]); w.writerows(gate_rows)

protocol = """# Proposed next experiment protocol

## NOT AUTHORIZED

No candidate passes all eight mandatory gates. No future research protocol is approved or proposed for execution by Phase 12.6. Phase 12's frozen Opening Momentum proposal remains a historical note only; Phase 12.5 execution evidence blockers are deferred and unresolved. This file does not authorize Phase 13, data collection, paper trading, replay, or implementation.

Any later owner-authorized validation would need to use a separate approval and preregistration after the cost recorder, quote freshness, fill/commission/financing observations, and frozen configuration identifiers are available. No dataset window, sample count, test budget, or new metric is set here because G8 fails and assigning one would imply an authorized protocol.
"""
(OUT / "09_PROPOSED_NEXT_EXPERIMENT_PROTOCOL.md").write_text(protocol)

integrity = """# Research integrity check

## Scope controls

- Existing aggregate reports, registered experiment definitions, frozen research code and decision documents were used.
- Reserved market observations at or after `2026-12-30T00:00:00Z` were not accessed or inspected for availability/content.
- No new historical winner/loser analysis, backtest, replay, parameter sweep, threshold sweep, or strategy optimization was run.
- B0, E02 and Opening Momentum were not modified. Production files and behavior were not changed.
- No broker integration, execution adapter, live order, paper-trading initiation, frontend, dashboard, or strategy implementation occurred.
- Phase 12.5 blockers are marked **DEFERRED, NOT RESOLVED**.
- Inventory rows preserve `UNKNOWN` where source aggregates do not report a field. Phase 02's 96-cell family is grouped because the available report does not carry per-cell IDs in its published table.
- Registry records include repeated controls and cost arms so the count is an evidence-record count, not a count of independent mechanisms. See the overlap register.

## Counts and reproduction

- Experiment registry rows: 126 (including one Phase 02 row representing 96 configurations; one Phase 12.5 engineering gate record; repeated controls/cost arms remain visible).
- New backtests/replays: 0.
- New historical outcome mining: 0.
- New parameter optimization: 0.
- Candidate hypotheses passing all gates: 0.

Rebuild the Phase 12.6 outputs and archive from already generated reports:

```bash
python3 data/audit/phase12_6/build_phase12_6_package.py
```

Check the ZIP container without running research:

```bash
unzip -t FINAGE_PHASE12_6_COMPLETE_RESEARCH.zip
sha256sum FINAGE_PHASE12_6_COMPLETE_RESEARCH.zip
```

The manifest lists hashes for every packaged output except itself and the archive (self-referential hashes are not embedded). The archive hash can be recorded externally alongside the delivered file.
"""
(OUT / "10_RESEARCH_INTEGRITY_CHECK.md").write_text(integrity)

final = """# Final research decision

## Decision

**B. NO_JUSTIFIED_NEW_RESEARCH_DIRECTION**

No genuinely unexplored mechanism passes all mandatory candidate gates. The research history covers trend pullbacks and continuation, liquidity sweep/reversal, breakout/retest and accepted expansion, session and opening behavior, pending/frequency policy, entry quality, and regime routing. The most distinct existing setup is the Phase 12 Opening Momentum reconstruction. It is already tested on development observations, misses the 60% gross WR target, falls to PF1.38 at $0.25/oz and PF1.03 at $0.57/oz, and cannot be independently validated while Phase 12.5 quote/cost/fill evidence blockers remain unresolved.

## Required owner report

| Item | Result |
|---|---|
| Original objectives verified | YES for core quality targets; daily-frequency history conflict documented in `01`. |
| Historical experiments inventoried | 126 registry records; one record groups a documented 96-configuration Phase 02 sweep. Repeated controls/cost arms are retained and identified. |
| Rejected / non-advanced directions identified | 18 grouped entries in `04`: 13 explicit reject/quarantine statuses and 5 inconclusive, no-impact, evidence-gap, or frozen-validation statuses. |
| Duplicate research directions identified | 11 mechanism families in `05`. |
| Genuinely independent new candidates | 0. |
| Candidates passing every gate | 0. |
| Recommended hypothesis | NONE. |
| Accuracy improved during this phase | NO — NOT TESTED. |
| New backtests executed | 0. |
| Parameter optimization performed | NO. |
| Strategy logic changed | NO. |
| Production behavior changed | NO. |
| Broker integration performed | NO. |
| Reserved data accessed | NO. |
| Phase 13 initiated | NO. |
| Phase 12.5 engineering blockers | DEFERRED, NOT RESOLVED. |
| Final decision | B. NO_JUSTIFIED_NEW_RESEARCH_DIRECTION. |

## Exact next action

Stop historical strategy research and wait for sufficient independent validation data. The Phase 12.5 decision prohibits beginning forward collection until its measurement blockers are resolved and reviewed. This Phase 12.6 package does not initiate that remediation, data collection, Phase 13, or another research phase.

## Evidence

The frozen B0/E02/Opening Momentum figures match the binding Phase 12.6 references. Phase 12 decided **C. NO_RELIABLE_PRE_ENTRY_DIFFERENCE**; Phase 12.5 decided **B. ENGINEERING_REMEDIATION_REQUIRED** and explicitly states the cost/fill evidence path is not end-to-end ready. Phase 10C/11's E02 paired interval crosses zero and BH-adjusted p=0.1439; Phase 11 regime and entry gates do not improve results; P4 had zero qualifying signals. Phase 12's Opening Momentum reconstruction is below the gross 60% WR goal and below cost-adjusted PF1.50 at both specified cost levels.

Reproduction and archive integrity commands are in `10_RESEARCH_INTEGRITY_CHECK.md`. Await explicit owner approval before any work beyond this audit.
"""
(OUT / "11_FINAL_RESEARCH_DECISION.md").write_text(final)

# Hash source references without copying any source data into the package.
source_refs = [
    "CURRENT_SYSTEM_COMPLETE_AUDIT.md", "docs/PHASE1_ACCURACY_REPORT.md", "docs/PHASE2_EXPANSION_REPORT.md",
    "data/audit/phase1-ablation-results.json", "data/audit/phase2-expansion-results.json",
    "data/audit/phase3-intel-registry.json", "data/audit/phase3-intel-results.json",
    "data/audit/phase4-registry.json", "data/audit/phase4-results.json",
    "data/audit/phase5-registry.json", "data/audit/phase5-results.json",
    "data/audit/phase07-registry.json", "data/audit/phase07-results.json",
    "data/audit/phase08-registry.json", "data/audit/phase08-results.json",
    "data/audit/phase09-registry.json", "data/audit/phase09-results.json",
    "data/audit/phase10b/05_INDIVIDUAL_RULE_TESTS.csv", "data/audit/phase10b/06_COMBINED_RULE_TESTS.csv",
    "data/audit/phase10b/17_SIGNAL_FEASIBILITY.md", "data/audit/phase10b/18_FINAL_TRADER_DECISION.md",
    "data/audit/phase10c-11/02_RESEARCH_RULES_FROZEN.md", "data/audit/phase10c-11/10_ALL_EXPERIMENT_COMPARISON.csv",
    "data/audit/phase10c-11/17_STATISTICAL_VALIDATION.md", "data/audit/phase10c-11/20_FINAL_TRADER_DECISION.md",
    "data/audit/phase10c-11/07_P4_STRATEGY_SPECIFICATION.md",
    "data/audit/phase12/12_OPENING_MOMENTUM_RECONSTRUCTION.csv", "data/audit/phase12/13_FAILED_RESEARCH_REGISTER.md",
    "data/audit/phase12/15_TRADER_ROOT_CAUSE_REPORT.md", "data/audit/phase12/16_NEXT_HYPOTHESIS.md",
    "data/audit/phase12/18_FINAL_DECISION.md", "data/audit/phase12/opening-prior60.csv",
    "data/audit/phase12/research.py", "data/audit/phase12/14_NO_LOOKAHEAD_TESTS.md",
    "data/audit/phase12_5/06_COST_ACCOUNTING_VALIDATION.md", "data/audit/phase12_5/08_PAPER_TRADING_READINESS.md",
    "data/audit/phase12_5/13_FINAL_READINESS_DECISION.md",
]
manifest_path = OUT / "12_RESEARCH_MANIFEST.json"
out_names = [
    "01_ORIGINAL_OBJECTIVES_VERIFICATION.md", "02_COMPLETE_EXPERIMENT_REGISTRY.csv",
    "03_RESEARCH_COVERAGE_MATRIX.csv", "04_REJECTED_HYPOTHESES_REGISTER.csv",
    "05_DUPLICATION_AND_OVERLAP_AUDIT.md", "06_ACCURACY_GOAL_GAP_ANALYSIS.md",
    "07_INDEPENDENT_HYPOTHESIS_FEASIBILITY.md", "08_CANDIDATE_APPROVAL_GATES.csv",
    "09_PROPOSED_NEXT_EXPERIMENT_PROTOCOL.md", "10_RESEARCH_INTEGRITY_CHECK.md",
    "11_FINAL_RESEARCH_DECISION.md",
]
manifest = {
    "phase": "FINAGE_PHASE_12_6",
    "decision": "B. NO_JUSTIFIED_NEW_RESEARCH_DIRECTION",
    "created_from": "existing authorized research aggregates and decision records only",
    "reserve_boundary_utc": "2026-12-30T00:00:00Z",
    "reserved_data_accessed": False,
    "new_backtests_or_replays": 0,
    "new_historical_outcome_mining": 0,
    "parameter_optimization": False,
    "strategy_or_production_changes": False,
    "phase_13_initiated": False,
    "phase_12_5_blockers": "DEFERRED, NOT RESOLVED",
    "experiment_registry_records": len(rows),
    "phase02_grouped_configuration_cells": 96,
    "rejected_direction_register_rows": len(rejected),
    "explicit_rejected_or_quarantined_directions": 13,
    "other_no_advance_or_evidence_gap_directions": 5,
    "overlap_mechanism_families": 11,
    "new_independent_candidates": 0,
    "candidates_passing_all_gates": 0,
    "archive": "FINAGE_PHASE12_6_COMPLETE_RESEARCH.zip",
    "source_references": [
        {"path": p, "sha256": sha(ROOT / p)} for p in source_refs if (ROOT / p).is_file()
    ],
    "packaged_outputs": [
        {"path": f"data/audit/phase12_6/{name}", "sha256": sha(OUT / name)} for name in out_names
    ] + [{"path": "data/audit/phase12_6/build_phase12_6_package.py", "sha256": sha(Path(__file__))}],
    "manifest_hash_note": "This manifest omits its own hash and the ZIP hash to avoid self-reference; compute archive SHA-256 externally.",
    "package_contents": out_names + ["12_RESEARCH_MANIFEST.json", "build_phase12_6_package.py"],
}
manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")

package_files = [OUT / n for n in out_names] + [manifest_path, Path(__file__).resolve()]
with zipfile.ZipFile(ZIP_PATH, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for p in package_files:
        arc = str(p.relative_to(ROOT))
        z.write(p, arc)

print(f"Phase 12.6 outputs written: {len(out_names) + 1} deliverables + audit script")
print(f"Experiment registry records: {len(rows)}")
print(f"Rejected-direction register entries: {len(rejected)}")
print(f"Overlap families: 11")
print(f"ZIP: {ZIP_PATH}")
print(f"ZIP SHA-256: {sha(ZIP_PATH)}")
