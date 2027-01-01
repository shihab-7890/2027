"""Regression checks for the research-only Phase 12B diagnosis."""
import csv
import json
import unittest
from pathlib import Path

from scripts.phase12b_audit import ROOT, CUTOFF, SEGMENTS, aggregate, context, corrected_tags, ms


class Phase12BAuditTests(unittest.TestCase):
    def test_countertrend_is_not_a_fallback(self):
        trade = {"netR": -1.0, "exitReason": "SL", "fillTimeMs": 10}
        ctx = {"H1_OPPOSED": False, "HIGH_COST_RISK": False}
        path = {"m1_complete": True, "mfe_r_ohlc": .63}
        primary, tags, pair = corrected_tags(trade, None, ctx, path)
        self.assertEqual(primary, "LOSS_INTERMEDIATE_MFE_OBSERVED")
        self.assertNotIn("H1_OPPOSED_AT_DECISION", tags)
        self.assertEqual(pair, "UNMATCHED_ZERO_COST")

    def test_high_cost_drag_alone_is_not_a_cost_flip(self):
        trade = {"netR": -1.0, "exitReason": "SL", "fillTimeMs": 10}
        ctx = {"H1_OPPOSED": False, "HIGH_COST_RISK": True}
        path = {"m1_complete": True, "mfe_r_ohlc": .10}
        primary, tags, _ = corrected_tags(trade, {"netR": -1.0, "fillTimeMs": 10}, ctx, path)
        self.assertEqual(primary, "LOSS_NO_HALF_R_OBSERVED")
        self.assertIn("HIGH_KNOWN_COST_RISK", tags)
        self.assertNotIn("COST_MODEL_OUTCOME_DISCORDANCE", tags)

    def test_cost_model_discordance_requires_same_id_positive_zero(self):
        trade = {"netR": -1.0, "exitReason": "SL", "fillTimeMs": 10}
        ctx = {"H1_OPPOSED": False, "HIGH_COST_RISK": False}
        path = {"m1_complete": True, "mfe_r_ohlc": .60}
        primary, tags, pair = corrected_tags(trade, {"netR": .30, "fillTimeMs": 10}, ctx, path)
        self.assertEqual(primary, "LOSS_COST_MODEL_DISCORDANCE")
        self.assertIn("COST_MODEL_OUTCOME_DISCORDANCE", tags)
        self.assertEqual(pair, "MATCHED_ID_FILL_TIME")

    def test_completed_buckets_and_decision_cutoff(self):
        start = ms("2026-01-05T12:00:00Z")
        bars = [{"t": start+i*60000, "o":100+i, "h":101+i, "l":99+i, "c":100.5+i} for i in range(11)]
        m5 = aggregate(bars, 5)
        self.assertEqual(len(m5), 2)
        self.assertEqual(m5[0]["t"], start+5*60000)
        self.assertEqual(m5[1]["t"], start+10*60000)
        tr = {"id":"test", "decisionTimeIso":"2026-01-05T12:05:00.000Z", "direction":"LONG", "stopLoss":98,
              "plannedRiskUsd":2, "costRoundTripUsd":.57, "month":"2026-01", "sleeveId":"TREND_VALUE_PULLBACK", "session":"NY_OPEN_OVERLAP"}
        sig = {"intendedEntry":100}
        out = context(tr,sig,bars,{5:m5,15:[],60:[],240:[]})
        self.assertEqual(out["last_completed_m5_utc"], "2026-01-05T12:05:00.000Z")
        self.assertTrue(out["feature_cutoff_valid"])

    def test_artifact_parity_and_original_labels(self):
        out = ROOT / "data/audit/phase12b"
        summary = json.loads((out/"phase12b_summary.json").read_text())
        self.assertEqual((summary["trades"],summary["wins"],summary["losses"]),(342,161,181))
        self.assertEqual(summary["original_counter_h1_alignment"], {"ALIGNED":20,"NEUTRAL":2,"OPPOSED":1})
        self.assertEqual(summary["original_cost_zero_positive"],3)
        self.assertEqual(summary["original_blowout"],74)
        self.assertEqual(summary["original_near_miss"],17)
        with (out/"07_PRE_ENTRY_CONTEXT.csv").open(newline="") as f:
            rows=list(csv.DictReader(f))
        self.assertEqual(len(rows),342)
        self.assertTrue(all(r["feature_cutoff_valid"]=="True" for r in rows))
        self.assertTrue(all(ms(r["decision_utc"])<CUTOFF for r in rows))
        with (out/"03_CORRECTED_TRADE_JOURNAL.csv").open(newline="") as f:
            trades=list(csv.DictReader(f))
        self.assertEqual(len({r["trade_id"] for r in trades}),342)
        self.assertEqual(sum(r["original_classification"]!="NOT_IN_2026_JOURNAL" for r in trades),267)

    def test_cached_baseline_parity_against_frozen_step4(self):
        saved = json.loads((ROOT/"data/audit/12m-journal/phase_step4_replay_results.json").read_text())
        self.assertEqual(saved["baselineParity"], "PASS")
        by_profile = {r["profile"]: r for r in saved["summary"]}
        for profile in ("B0", "E02"):
            for cost, key in (("ZERO_COST", "zeroR"), ("STRESS_COST", "totalR")):
                cache = json.loads((ROOT/f"data/audit/auto-loop/cache/canonical_{profile}_{cost}.json").read_text())
                trades = cache["trades"]
                self.assertEqual(len({t["id"] for t in trades}), len(trades))
                self.assertEqual(round(sum(t["netR"] for t in trades), 2), round(by_profile[profile][key], 2))
                if cost == "STRESS_COST":
                    self.assertEqual(len(trades), by_profile[profile]["fills"])


if __name__ == "__main__":
    unittest.main()
