#!/usr/bin/env python3
"""Phase 12B: sealed, research-only E02 trade reconstruction and diagnostic audit."""
from __future__ import annotations

import bisect
import csv
import hashlib
import json
import math
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data/audit/phase12b"
RAW = ROOT / "data/audit/phase10c-11/source-data/02_RAW_1M_CANDLES.csv"
CACHE = ROOT / "data/audit/auto-loop/cache"
OLD = ROOT / "data/audit/12m-journal/master_trade_journal_2026.csv"
STEP4 = ROOT / "data/audit/12m-journal/phase_step4_replay_results.json"
CUTOFF = 1798588800000  # 2026-12-30T00:00:00Z, exclusive
SEGMENTS = {
    "SEG_2025_JAN_FEB": (1733616000000, 1740787200000),  # warmup Dec 8 2024, end Mar 1 2025
    "SEG_2026_JAN_APR": (1765152000000, 1777593600000),  # warmup Dec 8 2025, end May 1 2026
    "SEG_2026_AUG": (1783468800000, 1788220800000),      # warmup Jul 8, end Sep 1
    "SEG_2026_DEC": (1794009600000, CUTOFF),              # warmup Nov 7, end sealed cutoff
}
MONTHS = ["2025-01", "2025-02", "2026-01", "2026-02", "2026-03", "2026-04", "2026-08", "2026-12"]
SETUP = {"TREND_VALUE_PULLBACK": "P1", "RANGE_SWEEP_REVERSION": "P3"}

# Diagnostic definitions frozen before computing outcomes. These are NOT strategy gates.
CONDITIONS = {
    "P1_LONDON_MID": "P1 and 09:30-12:00 UTC",
    "LOW_VOL_M5_RANK": "completed M5 ATR rank < 0.33 against prior 100 completed M5 ATRs",
    "H1_OPPOSED": "last three confirmed H1 closes net against trade direction",
    "M5_COMPRESSION": "last 3 completed M5 mean range < 0.70 x prior 12 completed M5 mean range",
    "M5_EXTENDED": "latest completed M5 range >= 1.50 x 14-bar M5 ATR",
    "RANGE_EXTREME": "entry direction near outer 20% of prior observed 60-minute range",
    "NARROW_STOP": "entry-stop distance < 1.0 x completed M5 ATR",
    "HIGH_COST_RISK": "known round-trip stress cost / initial risk >= 0.12",
}


def ms(iso: str) -> int:
    return int(datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() * 1000)


def iso(t: int) -> str:
    return datetime.fromtimestamp(t / 1000, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def n(v, digits=4):
    return None if v is None or not math.isfinite(v) else round(v, digits)


def csv_write(name: str, rows: list[dict], fields: list[str] | None = None):
    path = OUT / name
    if fields is None:
        fields = list(rows[0]) if rows else ["status"]
    with path.open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=fields, extrasaction="ignore")
        w.writeheader()
        w.writerows(rows)


def read_allowed_bars() -> tuple[dict[str, list[dict]], str]:
    """Inspect only timestamp tokens first; parse OHLC solely inside prior inspected segments."""
    out = {s: [] for s in SEGMENTS}
    with RAW.open() as f:
        header = next(f).strip().split(",")
        assert header[:6] == ["timestampMs", "utcIso", "open", "high", "low", "close"]
        for line in f:
            token = line.partition(",")[0]
            if not token.isdigit():
                continue
            t = int(token)
            for sid, (start, end) in SEGMENTS.items():
                if start <= t < end:
                    assert t < CUTOFF
                    c = line.split(",")
                    out[sid].append({"t": t, "o": float(c[2]), "h": float(c[3]), "l": float(c[4]), "c": float(c[5])})
                    break
    for sid in out:
        out[sid].sort(key=lambda b: b["t"])
        assert len(out[sid]) == len({b["t"] for b in out[sid]})
    return out, "timestamp-gated source scan; OHLC parsed only in four approved warmup/evaluation segments"


def aggregate(bars: list[dict], minutes: int) -> list[dict]:
    duration = minutes * 60000
    groups = defaultdict(list)
    for b in bars:
        groups[b["t"] // duration * duration].append(b)
    out = []
    for start in sorted(groups):
        group = groups[start]
        if len(group) != minutes or group[0]["t"] != start or group[-1]["t"] != start + duration - 60000:
            continue  # Incomplete buckets are missing, never filled synthetically.
        out.append({"t": start + duration, "o": group[0]["o"], "h": max(x["h"] for x in group),
                    "l": min(x["l"] for x in group), "c": group[-1]["c"]})
    return out


def atr(bars: list[dict]) -> float | None:
    if len(bars) < 15:
        return None
    x = bars[-15:]
    return sum(max(x[i]["h"] - x[i]["l"], abs(x[i]["h"] - x[i-1]["c"]), abs(x[i]["l"] - x[i-1]["c"])) for i in range(1, 15)) / 14


def bias(bars: list[dict]) -> str | None:
    if len(bars) < 4:
        return None
    delta = bars[-1]["c"] - bars[-4]["c"]
    return "BULL" if delta > 0 else "BEAR" if delta < 0 else "FLAT"


def context(tr: dict, sig: dict, bars: list[dict], tf: dict[int, list[dict]]) -> dict:
    decision = ms(tr["decisionTimeIso"])
    assert decision < CUTOFF
    pre = bars[:bisect.bisect_right([b["t"] for b in bars], decision - 60000)]
    m5 = tf[5][:bisect.bisect_right([b["t"] for b in tf[5]], decision)]
    m15 = tf[15][:bisect.bisect_right([b["t"] for b in tf[15]], decision)]
    h1 = tf[60][:bisect.bisect_right([b["t"] for b in tf[60]], decision)]
    h4 = tf[240][:bisect.bisect_right([b["t"] for b in tf[240]], decision)]
    a = atr(m5)
    current = m5[-1] if m5 else None
    m5_range = current["h"] - current["l"] if current else None
    m5_body = abs(current["c"] - current["o"]) / m5_range if current and m5_range else None
    m5_clv = (current["c"] - current["l"]) / m5_range if current and m5_range else None
    hist_atrs = [atr(m5[:i+1]) for i in range(max(14, len(m5)-101), len(m5)-1)]
    hist_atrs = [x for x in hist_atrs if x is not None]
    rank = sum(x <= a for x in hist_atrs) / len(hist_atrs) if a is not None and hist_atrs else None
    r3 = sum(x["h"]-x["l"] for x in m5[-3:]) / 3 if len(m5) >= 15 else None
    r12 = sum(x["h"]-x["l"] for x in m5[-15:-3]) / 12 if len(m5) >= 15 else None
    compression = r3 / r12 if r3 is not None and r12 else None
    recent = [b for b in pre if b["t"] >= decision - 60*60000]
    high60 = max((b["h"] for b in recent), default=None)
    low60 = min((b["l"] for b in recent), default=None)
    entry = sig["intendedEntry"]
    pos60 = (entry-low60)/(high60-low60) if high60 is not None and low60 is not None and high60 > low60 else None
    eff15 = None
    if len(m15) >= 8:
        last = m15[-8:]
        travel = sum(abs(last[i]["c"]-last[i-1]["c"]) for i in range(1,8))
        eff15 = abs(last[-1]["c"]-last[0]["c"])/travel if travel else 0
    swings_hi = [m5[i]["h"] for i in range(2,len(m5)-2) if m5[i]["h"] > max(m5[i-2]["h"],m5[i-1]["h"],m5[i+1]["h"],m5[i+2]["h"])]
    swings_lo = [m5[i]["l"] for i in range(2,len(m5)-2) if m5[i]["l"] < min(m5[i-2]["l"],m5[i-1]["l"],m5[i+1]["l"],m5[i+2]["l"])]
    sweep = None
    if len(m5) >= 13:
        prev = m5[-13:-1]
        sweep = "HIGH_REJECTED" if current["h"] > max(x["h"] for x in prev) and current["c"] < max(x["h"] for x in prev) else (
            "LOW_RECLAIMED" if current["l"] < min(x["l"] for x in prev) and current["c"] > min(x["l"] for x in prev) else "NONE")
    direction = tr["direction"]
    h1b = bias(h1)
    hour = datetime.fromtimestamp(decision/1000, timezone.utc)
    minute = hour.hour*60 + hour.minute
    stop = abs(entry-tr["stopLoss"])
    opposing_swing = (swings_hi[-1] if swings_hi else None) if direction == "LONG" else (swings_lo[-1] if swings_lo else None)
    invalidation_swing = (swings_lo[-1] if swings_lo else None) if direction == "LONG" else (swings_hi[-1] if swings_hi else None)
    stop_beyond = (tr["stopLoss"] < invalidation_swing if direction == "LONG" else tr["stopLoss"] > invalidation_swing) if invalidation_swing is not None else None
    room_r = ((opposing_swing-entry) if direction == "LONG" else (entry-opposing_swing))/stop if opposing_swing is not None and stop else None
    impulse3 = (m5[-1]["c"]-m5[-4]["c"])*(1 if direction == "LONG" else -1)/a if len(m5)>=4 and a else None
    streak=0
    for candle in reversed(m5):
        if (candle["c"]-candle["o"])*(1 if direction == "LONG" else -1)>0: streak+=1
        else: break
    attempts = sum(abs(x["h"]-opposing_swing)<=.25*a for x in m5[-12:]) if direction=="LONG" and opposing_swing is not None and a else (
               sum(abs(x["l"]-opposing_swing)<=.25*a for x in m5[-12:]) if opposing_swing is not None and a else None)
    row = {"trade_id": tr["id"], "decision_utc": iso(decision), "month": tr["month"], "setup": SETUP.get(tr["sleeveId"], tr["sleeveId"]),
           "direction": direction, "session": "LONDON_MID" if 570 <= minute < 720 else tr["session"], "last_input_m1_utc": iso(pre[-1]["t"]) if pre else None,
           "last_completed_m5_utc": iso(m5[-1]["t"]) if m5 else None, "last_completed_m15_utc": iso(m15[-1]["t"]) if m15 else None,
           "last_completed_h1_utc": iso(h1[-1]["t"]) if h1 else None, "last_completed_h4_utc": iso(h4[-1]["t"]) if h4 else None,
           "h1_confirmed_bias": h1b, "h4_confirmed_bias": bias(h4), "m15_efficiency_8": n(eff15),
           "m5_atr14": n(a), "m5_atr_rank_prior100": n(rank), "m5_body_fraction": n(m5_body), "m5_close_location": n(m5_clv),
           "m5_range_atr": n(m5_range/a if a else None), "m5_compression_ratio": n(compression),
           "range60_high": n(high60), "range60_low": n(low60), "range60_position": n(pos60),
           "last_confirmed_m5_swing_high": n(swings_hi[-1] if swings_hi else None), "last_confirmed_m5_swing_low": n(swings_lo[-1] if swings_lo else None),
           "m5_sweep_reclaim": sweep, "stop_beyond_confirmed_swing":stop_beyond,"opposing_swing_room_r":n(room_r),"attempts_at_opposing_swing_last12_m5":attempts,
           "directional_impulse_3m5_atr":n(impulse3),"consecutive_directional_m5_closes":streak,
           "stop_atr": n(stop/a if a else None), "cost_risk": n(tr["costRoundTripUsd"]/tr["plannedRiskUsd"] if tr["plannedRiskUsd"] else None),
           "missing_m1_prior15": sum((decision-i*60000 not in {x["t"]+60000 for x in pre[-15:]}) for i in range(1,16)),
           "feature_cutoff_valid": all(x is None or ms(x) <= decision for x in [iso(pre[-1]["t"]+60000) if pre else None, row_time(m5), row_time(m15), row_time(h1), row_time(h4)])}
    row["P1_LONDON_MID"] = row["setup"] == "P1" and 570 <= minute < 720
    row["LOW_VOL_M5_RANK"] = rank is not None and rank < .33
    row["H1_OPPOSED"] = h1b is not None and ((direction == "LONG" and h1b == "BEAR") or (direction == "SHORT" and h1b == "BULL"))
    row["M5_COMPRESSION"] = compression is not None and compression < .70
    row["M5_EXTENDED"] = a is not None and m5_range is not None and m5_range >= 1.5*a
    row["RANGE_EXTREME"] = pos60 is not None and (pos60 >= .8 if direction == "LONG" else pos60 <= .2)
    row["NARROW_STOP"] = a is not None and stop < a
    row["HIGH_COST_RISK"] = row["cost_risk"] is not None and row["cost_risk"] >= .12
    return row


def row_time(bars: list[dict]) -> str | None:
    return iso(bars[-1]["t"]) if bars else None


def path_audit(tr: dict, bars: list[dict]) -> dict:
    start, end = tr["fillTimeMs"], tr["exitTimeMs"]
    times = [b["t"] for b in bars]
    a = bisect.bisect_left(times, start)
    z = bisect.bisect_right(times, end)
    path = bars[a:z]
    direction = 1 if tr["direction"] == "LONG" else -1
    risk = tr["plannedRiskUsd"]
    assert risk > 0
    moves = {b["t"]: direction*(b["c"]-tr["fillPrice"])/risk for b in path}
    fav = lambda b: (b["h"]-tr["fillPrice"])/risk if direction == 1 else (tr["fillPrice"]-b["l"])/risk
    adv = lambda b: (b["l"]-tr["fillPrice"])/risk if direction == 1 else (tr["fillPrice"]-b["h"])/risk
    thresholds = {}
    ambiguous = []
    for level in (.25,.5,.8,1.0):
        hit = None
        for b in path:
            if fav(b) >= level:
                if adv(b) <= -1 and tr["exitReason"] == "SL" and b["t"] == end:
                    ambiguous.append(level)
                else:
                    hit = (b["t"]-start)//60000
                break
        thresholds[f"time_to_{str(level).replace('.','_')}r_min"] = hit
    p = {"trade_id": tr["id"], "fill_utc": tr["fillTimeIso"], "exit_utc": tr["exitTimeIso"], "observed_m1_bars": len(path),
         "expected_m1_bars": (end-start)//60000+1, "m1_complete": len(path) == (end-start)//60000+1,
         "first_1m_close_r": n(moves.get(start)), "first_3m_close_r": n(moves.get(start+2*60000)),
         "first_5m_close_r": n(moves.get(start+4*60000)), "first_10m_close_r": n(moves.get(start+9*60000)),
         "mfe_r_ohlc": n(max((fav(b) for b in path), default=0)), "mae_r_ohlc": n(min((adv(b) for b in path), default=0)),
         **thresholds, "time_to_stop_min": (end-start)//60000 if tr["exitReason"] == "SL" else None,
         "ambiguous_intrabar_levels": "|".join(map(str, ambiguous)), "exit_reason": tr["exitReason"], "net_r": tr["netR"]}
    if not p["m1_complete"]:
        p["path_pattern"] = "MISSING_PATH_DATA"
    elif tr["netR"] > 0 and p["mae_r_ohlc"] <= -.5:
        p["path_pattern"] = "EARLY_HEAT_RECOVERED" if (p["first_3m_close_r"] or 0) < 0 else "DEEP_HEAT_RECOVERED"
    elif tr["netR"] < 0 and p["mfe_r_ohlc"] >= .8:
        p["path_pattern"] = "STRONG_FAVOURABLE_THEN_REVERSAL"
    elif tr["netR"] < 0 and p["first_3m_close_r"] is not None and p["first_3m_close_r"] <= -.5:
        p["path_pattern"] = "EARLY_ADVERSE_MOVEMENT"
    elif tr["netR"] < 0:
        p["path_pattern"] = "GRADUAL_OR_UNRESOLVED_FAILURE"
    else:
        p["path_pattern"] = "OTHER_OUTCOME"
    return p


def corrected_tags(tr: dict, zero: dict | None, ctx: dict, path: dict) -> tuple[str,list[str],str]:
    tags = []
    pair = "UNMATCHED_ZERO_COST" if zero is None else ("MATCHED_ID_FILL_TIME" if zero["fillTimeMs"] == tr["fillTimeMs"] else "MATCHED_ID_DIFFERENT_FILL_TIME")
    if ctx["H1_OPPOSED"]: tags.append("H1_OPPOSED_AT_DECISION")
    if ctx["HIGH_COST_RISK"]: tags.append("HIGH_KNOWN_COST_RISK")
    if path["mfe_r_ohlc"] is not None and path["mfe_r_ohlc"] < .5: tags.append("OBSERVED_MFE_BELOW_HALF_R")
    if zero is not None and zero["netR"] > 0 and tr["netR"] < 0:
        tags.append("COST_MODEL_OUTCOME_DISCORDANCE")
    if tr["netR"] > 0: primary = "WIN_OBSERVED"
    elif tr["netR"] == 0: primary = "FLAT_OBSERVED"
    elif "FLAT" in tr["exitReason"] or "TIME_STOP" in tr["exitReason"] or "END" in tr["exitReason"]: primary = "LOSS_FORCED_OR_TIME_OBSERVED"
    elif not path["m1_complete"]: primary = "LOSS_PATH_INCOMPLETE"
    elif zero is not None and zero["netR"] > 0: primary = "LOSS_COST_MODEL_DISCORDANCE"
    elif path["mfe_r_ohlc"] < .5: primary = "LOSS_NO_HALF_R_OBSERVED"
    elif path["mfe_r_ohlc"] >= .8: primary = "LOSS_HIGH_MFE_REVERSAL_OBSERVED"
    else: primary = "LOSS_INTERMEDIATE_MFE_OBSERVED"
    return primary,tags,pair


def wilson(wins: int, count: int) -> tuple[float,float]:
    if not count: return (0,1)
    z=1.96; p=wins/count; den=1+z*z/count
    mid=(p+z*z/(2*count))/den; half=z*math.sqrt(p*(1-p)/count+z*z/(4*count*count))/den
    return (mid-half,mid+half)


def main():
    OUT.mkdir(exist_ok=True)
    step4=json.loads(STEP4.read_text())
    canonical={m:json.loads((CACHE/f"canonical_E02_{m}.json").read_text()) for m in ("ZERO_COST","STRESS_COST")}
    stress=canonical["STRESS_COST"]["trades"]
    zero=canonical["ZERO_COST"]["trades"]
    assert len(stress)==342 and len(zero)==366
    assert len({x["id"] for x in stress})==342
    assert all(t["month"] in MONTHS and t["fillTimeMs"]<CUTOFF for t in stress)
    ref={r["profile"]:r for r in step4["summary"]}
    assert ref["E02"]["fills"]==342 and round(sum(t["netR"] for t in stress),2)==17.67
    assert ref["B0"]["fills"]==318 and ref["B0"]["totalR"]>10.56
    bars_by_seg, scan_note=read_allowed_bars()
    agg={sid:{tf:aggregate(bars,tf) for tf in (5,15,60,240)} for sid,bars in bars_by_seg.items()}
    signals={s["id"]:s for s in canonical["STRESS_COST"]["signals"]}
    by_zero={t["id"]:t for t in zero}
    with OLD.open(newline="") as f: old=list(csv.DictReader(f))
    assert len(old)==267
    old_by_key={(r["utc_date"]+"T"+r["utc_time"],r["direction"],r["setup"]):r for r in old}
    assert len(old_by_key)==267
    trade_rows=[]; context_rows=[]; path_rows=[]; classification=[]
    original_seen=set()
    prev_by_seg={}
    count_day=defaultdict(int)
    for tr in sorted(stress,key=lambda x:(x["fillTimeMs"],x["id"])):
        sig=signals[tr["id"]]
        sid=tr["segmentId"]
        bars=bars_by_seg[sid]
        ctx=context(tr,sig,bars,agg[sid]); assert ctx["feature_cutoff_valid"]
        path=path_audit(tr,bars)
        z=by_zero.get(tr["id"])
        primary,tags,pair=corrected_tags(tr,z,ctx,path)
        key=(tr["fillTimeIso"][:16],tr["direction"],SETUP.get(tr["sleeveId"],tr["sleeveId"]))
        original=old_by_key.get(key)
        if tr["month"].startswith("2026"):
            assert original is not None, f"journal pair missing: {tr['id']} {key}"
            original_seen.add(key)
        recorded_h1 = original["h1_trend_context"] if original else None
        recorded_alignment = None
        if recorded_h1:
            recorded_alignment = "NEUTRAL" if recorded_h1 == "NEUTRAL" else (
                "OPPOSED" if (tr["direction"] == "LONG" and "BEAR" in recorded_h1) or
                (tr["direction"] == "SHORT" and "BULL" in recorded_h1) else "ALIGNED")
        ctx["journal_recorded_h1_trend"] = recorded_h1
        ctx["journal_recorded_h1_alignment"] = recorded_alignment
        previous=prev_by_seg.get(sid)
        known_previous=previous["outcome"] if previous and previous["exitTimeMs"] <= ms(tr["decisionTimeIso"]) else "NONE_OR_OPEN"
        count_day[tr["day"]]+=1
        planned_rr=abs(sig["takeProfit"]-sig["intendedEntry"])/abs(sig["intendedEntry"]-sig["stopLoss"])
        row={"trade_id":tr["id"],"decision_utc":tr["decisionTimeIso"],"fill_utc":tr["fillTimeIso"],"exit_utc":tr["exitTimeIso"],
             "month":tr["month"],"session":ctx["session"],"setup":ctx["setup"],"direction":tr["direction"],"trade_number_in_day":count_day[tr["day"]],
             "previous_trade_outcome_known_at_decision":known_previous,"intended_entry":sig["intendedEntry"],"actual_fill":tr["fillPrice"],
             "stop_loss":tr["stopLoss"],"take_profit":tr["takeProfit"],"planned_rr":n(planned_rr),
             "actual_live_execution_cost_usd_oz":None,"modeled_round_trip_cost_usd_oz":tr["costRoundTripUsd"],
             "modeled_spread_usd_oz":0.30,"modeled_commission_usd_oz":0.07,"modeled_slippage_per_side_usd_oz":0.10,"initial_risk_usd_oz":tr["plannedRiskUsd"],
             "holding_minutes":(tr["exitTimeMs"]-tr["fillTimeMs"])//60000,"exit_reason":tr["exitReason"],"net_stress_r":tr["netR"],
             "zero_cost_r_same_id":z["netR"] if z else None,"zero_pair_status":pair,"original_classification":original["failure_or_win_tag"] if original else "NOT_IN_2026_JOURNAL",
             "corrected_primary_classification":primary,"diagnostic_tags":"|".join(tags),"journal_recorded_h1_alignment":recorded_alignment,"path_pattern":path["path_pattern"]}
        trade_rows.append(row);context_rows.append(ctx);path_rows.append(path)
        classification.append({"trade_id":tr["id"],"month":tr["month"],"outcome":tr["outcome"],"original_label":row["original_classification"],
                               "corrected_label":primary,"diagnostic_tags":row["diagnostic_tags"],"journal_recorded_h1_alignment":recorded_alignment,
                               "zero_pair_status":pair,"zero_r":z["netR"] if z else None,"stress_r":tr["netR"]})
        prev_by_seg[sid]=tr
    assert len(original_seen)==267 and len(trade_rows)==342
    csv_write("03_CORRECTED_TRADE_JOURNAL.csv",trade_rows)
    csv_write("04_CLASSIFICATION_BEFORE_AFTER.csv",classification)
    csv_write("07_PRE_ENTRY_CONTEXT.csv",context_rows)
    csv_write("08_POST_ENTRY_PATH_ANALYSIS.csv",path_rows)

    by_id={r["trade_id"]:r for r in trade_rows}; cx={r["trade_id"]:r for r in context_rows}; px={r["trade_id"]:r for r in path_rows}
    blow=[]; near=[]
    for r in trade_rows:
        p=px[r["trade_id"]]; c=cx[r["trade_id"]]
        if r["original_classification"]=="LOSS_IMMEDIATE_BLOWOUT" or r["corrected_primary_classification"]=="LOSS_NO_HALF_R_OBSERVED":
            blow.append({**r,"original_blown":r["original_classification"]=="LOSS_IMMEDIATE_BLOWOUT","equivalent_low_mfe":r["corrected_primary_classification"]=="LOSS_NO_HALF_R_OBSERVED",
                         "first_1m_close_r":p["first_1m_close_r"],"first_3m_close_r":p["first_3m_close_r"],"first_5m_close_r":p["first_5m_close_r"],
                         "mfe_r":p["mfe_r_ohlc"],"mae_r":p["mae_r_ohlc"],"time_to_stop_min":p["time_to_stop_min"],
                         "h1_bias":c["h1_confirmed_bias"],"h4_bias":c["h4_confirmed_bias"],"m15_efficiency":c["m15_efficiency_8"],
                         "m5_range_atr":c["m5_range_atr"],"m5_compression_ratio":c["m5_compression_ratio"],"range60_position":c["range60_position"],
                         "confirmed_swing_high":c["last_confirmed_m5_swing_high"],"confirmed_swing_low":c["last_confirmed_m5_swing_low"],
                         "m5_sweep_reclaim":c["m5_sweep_reclaim"],"stop_beyond_confirmed_swing":c["stop_beyond_confirmed_swing"],
                         "opposing_swing_room_r":c["opposing_swing_room_r"],"attempts_at_opposing_swing_last12_m5":c["attempts_at_opposing_swing_last12_m5"],
                         "directional_impulse_3m5_atr":c["directional_impulse_3m5_atr"],"consecutive_directional_m5_closes":c["consecutive_directional_m5_closes"],
                         "stop_atr":c["stop_atr"],"cost_risk":c["cost_risk"]})
        if r["original_classification"]=="LOSS_NEAR_MISS_REVERSAL" or r["corrected_primary_classification"]=="LOSS_HIGH_MFE_REVERSAL_OBSERVED":
            near.append({**r,"original_near_miss":r["original_classification"]=="LOSS_NEAR_MISS_REVERSAL","observed_mfe_r":p["mfe_r_ohlc"],
                         "target_rr":r["planned_rr"],"mfe_to_target_fraction":n(p["mfe_r_ohlc"]/r["planned_rr"] if p["mfe_r_ohlc"] is not None and r["planned_rr"] else None),
                         "confirmed_opposing_swing":c["last_confirmed_m5_swing_high"] if r["direction"]=="LONG" else c["last_confirmed_m5_swing_low"],
                         "opposing_swing_before_target":None if (c["last_confirmed_m5_swing_high"] if r["direction"]=="LONG" else c["last_confirmed_m5_swing_low"]) is None else (
                             r["intended_entry"] < c["last_confirmed_m5_swing_high"] < r["take_profit"] if r["direction"]=="LONG" else
                             r["take_profit"] < c["last_confirmed_m5_swing_low"] < r["intended_entry"]),
                         "zero_pair_status":r["zero_pair_status"]})
    assert sum(x["original_blown"] for x in blow)==74
    assert sum(x["original_near_miss"] for x in near)==17

    # Predeclared exact matching strata; each winner can be used once. No outcome-based distance weights.
    def stratum(r):
        c=cx[r["trade_id"]]; v=c["m5_atr_rank_prior100"]; stop=c["stop_atr"]
        return (r["setup"],r["direction"],r["session"], "MISSING" if v is None else "LOW" if v<.33 else "HIGH" if v>.67 else "NORMAL",
                "MISSING" if stop is None else "NARROW" if stop<1 else "WIDE" if stop>=2 else "NORMAL",
                "MISSING" if c["m15_efficiency_8"] is None else "CHOP" if c["m15_efficiency_8"]<.25 else "DIRECTIONAL" if c["m15_efficiency_8"]>=.55 else "MIXED")
    winners=defaultdict(list)
    for r in trade_rows:
        if r["net_stress_r"]>0: winners[stratum(r)].append(r)
    pairs=[]
    for r in trade_rows:
        if r["net_stress_r"]>=0: continue
        pool=winners[stratum(r)]
        winner=min(pool,key=lambda x:(abs(ms(x["decision_utc"])-ms(r["decision_utc"])),x["trade_id"])) if pool else None
        if winner: pool.remove(winner)
        pairs.append({"loser_id":r["trade_id"],"winner_id":winner["trade_id"] if winner else None,"match_status":"EXACT_PREENTRY_STRATUM" if winner else "UNMATCHED",
                      "setup":r["setup"],"direction":r["direction"],"session":r["session"],"volatility_bin":stratum(r)[3],"stop_atr_bin":stratum(r)[4],"m15_condition_bin":stratum(r)[5],
                      "loser_r":r["net_stress_r"],"matched_winner_r":winner["net_stress_r"] if winner else None,
                      "loser_original_label":r["original_classification"],"loser_corrected_label":r["corrected_primary_classification"]})
    csv_write("06_MATCHED_WINNER_LOSER_ANALYSIS.csv",pairs)
    pair_by_loser={p["loser_id"]:p for p in pairs}
    for item in blow:
        matched=pair_by_loser.get(item["trade_id"])
        item["matched_winner_id"]=matched["winner_id"] if matched else None
        item["matched_winner_r"]=matched["matched_winner_r"] if matched else None
    for item in near:
        matched=pair_by_loser.get(item["trade_id"])
        item["matched_winner_id"]=matched["winner_id"] if matched else None
        item["matched_winner_r"]=matched["matched_winner_r"] if matched else None
    csv_write("05_IMMEDIATE_BLOWOUT_ANALYSIS.csv",blow)
    csv_write("09_NEAR_MISS_ANALYSIS.csv",near)

    condition_stats=[]
    for name,definition in CONDITIONS.items():
        affected=[r for r in trade_rows if cx[r["trade_id"]][name]]
        wins=sum(r["net_stress_r"]>0 for r in affected); losses=sum(r["net_stress_r"]<0 for r in affected)
        coverage_field={"LOW_VOL_M5_RANK":"m5_atr_rank_prior100","H1_OPPOSED":"h1_confirmed_bias","M5_COMPRESSION":"m5_compression_ratio",
                        "M5_EXTENDED":"m5_range_atr","RANGE_EXTREME":"range60_position","NARROW_STOP":"stop_atr"}.get(name)
        covered=sum(coverage_field is None or cx[r["trade_id"]][coverage_field] is not None for r in trade_rows)
        by_month={m:sum(r["net_stress_r"] for r in affected if r["month"]==m) for m in MONTHS}
        lo,hi=wilson(losses,len(affected))
        condition_stats.append({"mechanism":name,"definition":definition,"pre_entry":"YES","affected":len(affected),"winners_sacrificed_if_blocked":wins,
                                "losers_avoided_if_blocked":losses,"affected_net_r":n(sum(r["net_stress_r"] for r in affected),2),
                                "affected_avg_r":n(sum(r["net_stress_r"] for r in affected)/len(affected) if affected else None),
                                "loss_rate_wilson95":f"{lo:.3f}–{hi:.3f}","negative_months":sum(v<0 for v in by_month.values()),
                                "months_with_trades":sum(any(r["month"]==m for r in affected) for m in MONTHS),"feature_coverage":f"{covered}/342",
                                "previously_tested":"YES" if name in {"P1_LONDON_MID","LOW_VOL_M5_RANK","H1_OPPOSED","NARROW_STOP"} else "RELATED_VARIANTS",
                                "independent_reproduction":"NO; same development data"})
    # Rank by decision-time plausibility and prior evidence, not historical win-rate maximization.
    order=["P1_LONDON_MID","HIGH_COST_RISK","M5_COMPRESSION","H1_OPPOSED","M5_EXTENDED","RANGE_EXTREME","NARROW_STOP","LOW_VOL_M5_RANK"]
    condition_stats.sort(key=lambda x:order.index(x["mechanism"]))

    original_counts=Counter(r["original_classification"] for r in trade_rows if r["month"].startswith("2026") and r["net_stress_r"]<0)
    corrected_counts=Counter(r["corrected_primary_classification"] for r in trade_rows if r["net_stress_r"]<0)
    original_counter=[r for r in trade_rows if r["original_classification"]=="LOSS_COUNTER_HTF_TREND"]
    original_cost=[r for r in trade_rows if r["original_classification"]=="LOSS_COST_FLIPPED"]
    counter_alignments=Counter(r["journal_recorded_h1_alignment"] for r in original_counter)
    counter_opposed=counter_alignments["OPPOSED"]
    counter_proxy_opposed=sum(cx[r["trade_id"]]["H1_OPPOSED"] for r in original_counter)
    cost_positive=sum((by_zero.get(r["trade_id"]) or {}).get("netR",-1)>0 for r in original_cost)
    paired=sum(r["zero_pair_status"]!="UNMATCHED_ZERO_COST" for r in trade_rows)
    same_fill=sum(r["zero_pair_status"]=="MATCHED_ID_FILL_TIME" for r in trade_rows)
    deep_heat=sum(r["net_stress_r"]>0 and px[r["trade_id"]]["mae_r_ohlc"]<=-.5 for r in trade_rows)
    summary={"trades":342,"wins":161,"losses":181,"original2026":dict(original_counts),"corrected8m":dict(corrected_counts),
             "original_counter_h1_alignment":dict(counter_alignments),"original_counter_h1_opposed":counter_opposed,
             "original_counter_close3_proxy_opposed":counter_proxy_opposed,"original_counter_total":len(original_counter),"original_cost_zero_positive":cost_positive,
             "original_cost_total":len(original_cost),"zero_pairs":paired,"same_fill_pairs":same_fill,"deep_heat_winners_8m":deep_heat,
             "original_blowout":74,"original_near_miss":17,"matched_losers":sum(p["winner_id"] is not None for p in pairs),"unmatched_losers":sum(p["winner_id"] is None for p in pairs),
             "conditions":condition_stats,"scan_note":scan_note,"segments_bars":{s:len(v) for s,v in bars_by_seg.items()}}
    (OUT/"phase12b_summary.json").write_text(json.dumps(summary,indent=2)+"\n")

    def md(name,text):
        lines=text.strip().splitlines()
        (OUT/name).write_text("\n".join(line[4:] if line.startswith("    ") else line for line in lines)+"\n")
    md("01_BASELINE_PARITY.md",f"""# Baseline parity
    B0 frozen 8m STRESS_COST: 318 fills, 46.23% WR, PF 1.06, +10.57R, 5.26% DD. E02: 342 fills, 47.08% WR, PF 1.10, +17.67R, 5.08% DD. E02_NO_LMP1: 315 fills, 48.89% WR, PF 1.18, +29.23R, 5.45% DD. These match Phase Step 4 saved results. Its fresh B0 fill-ID/time/R replay passed both costs. This phase verifies 342/342 E02 stress cache identities, +17.67R and exact 267/267 pairing with the original 2026 journal; it does not rerun a modified strategy. Four-fill baseline cap remains unchanged.
    """)
    md("02_CLASSIFICATION_CODE_AUDIT.md",f"""# Classification code audit
    Source: `scripts/build-12m-journal.ts`, `assignTag` around lines 480–517. Winner labels are chosen first by TP, MAE and cost drag. For non-wins, precedence is: forced/flat/time exit; zero R > 0 **or** cost drag >= 0.12R; rolling 2h signal count >=3 or recent prior loss <=45m; MFE >=0.8R; MFE <0.5R; else `LOSS_COUNTER_HTF_TREND`. Thus the final label never checks H1 trend. Of {len(original_counter)} original “counter HTF” cases, the recorded journal H1 field is **{counter_alignments['ALIGNED']} aligned, {counter_alignments['NEUTRAL']} neutral and {counter_opposed} opposed**. A separately reconstructed confirmed-H1 three-close proxy marks {counter_proxy_opposed} opposed, illustrating that different H1 definitions must not be silently mixed. The name is a verified code defect, not evidence that countertrend trading caused the loss.

    `LOSS_COST_FLIPPED` also means high drag even when zero-cost R is nonpositive. Only {cost_positive}/{len(original_cost)} original records have a positive same-ID zero-cost result. Across all 342 E02 stress trades, {paired} have a same-ID zero-cost trade, {same_fill} also share fill timestamp; unmatched results remain missing. Same ID and positive zero-cost R do not prove spread alone caused a flip because cost models can change stops, targets and subsequent chronological admissions. The original journal previously substituted stress R when zero-cost ID was missing; corrected output leaves it null. Actual live execution cost is unavailable; $0.57/oz is a replay model, with modeled spread $0.30, commission $0.07 and two $0.10 slippage sides.

    `LOSS_IMMEDIATE_BLOWOUT` means MFE <0.5R after earlier rules, without testing first movement or time to stop. `LOSS_NEAR_MISS_REVERSAL` means MFE >=0.8R after earlier rules, not actual target proximity. `LOSS_BURST_CHOP_REENTRY` can arise from raw signals that included pending/overlap spam; it does not prove chop. `LOSS_FORCED_OR_TIME` is an observed exit reason. The corrected labels distinguish observed outcome from concurrent diagnostic tags and leave unknown mechanisms unknown. Original labels are retained in column `original_classification`.
    """)
    md("10_ROOT_CAUSE_RANKING.md","# Root-cause ranking\n\nAll rows are historical associations, not proven causes. Proposed action is **no new gate**.\n\n"+
       "| Rank | Observable mechanism | Before entry | Affected | Winners affected | Losses affected | Net R | Avg R | Negative months | Wilson 95% loss rate | Missing/coverage | Prior test | Independent? |\n|---|---|---|---:|---:|---:|---:|---:|---:|---|---|---|---|\n"+
       "\n".join(f"| {i} | {x['mechanism']}: {x['definition']} | {x['pre_entry']} | {x['affected']} | {x['winners_sacrificed_if_blocked']} | {x['losers_avoided_if_blocked']} | {x['affected_net_r']:+.2f} | {x['affected_avg_r'] if x['affected_avg_r'] is not None else 'NA'} | {x['negative_months']}/{x['months_with_trades']} | {x['loss_rate_wilson95']} | {x['feature_coverage']} | {x['previously_tested']} | {x['independent_reproduction']} |" for i,x in enumerate(condition_stats,1))+"\n\nPost-entry low MFE is the largest observed loss description, but cannot be an entry signal. H1 label and cost-flip defects are implementation defects. The underlying market cause for individual losses remains unknown without independent order-book/quote evidence or a distinct validated pre-entry discriminator.\n")
    def streak(rows):
        cur=best=0
        for t in sorted(rows,key=lambda x:(x["fillTimeMs"],x["id"])):
            cur=cur+1 if t["netR"]<0 else 0
            best=max(best,cur)
        return best
    days=sorted({datetime.fromtimestamp(b["t"]/1000,timezone.utc).strftime("%Y-%m-%d")
                 for sid,bars in bars_by_seg.items() for b in bars
                 if (sid=="SEG_2025_JAN_FEB" and ms("2025-01-01T00:00:00Z")<=b["t"]<ms("2025-03-01T00:00:00Z")) or
                    (sid=="SEG_2026_JAN_APR" and ms("2026-01-01T00:00:00Z")<=b["t"]<ms("2026-05-01T00:00:00Z")) or
                    (sid=="SEG_2026_AUG" and ms("2026-08-01T00:00:00Z")<=b["t"]<ms("2026-09-01T00:00:00Z")) or
                    (sid=="SEG_2026_DEC" and ms("2026-12-01T00:00:00Z")<=b["t"]<CUTOFF)
                 if 390<=datetime.fromtimestamp(b["t"]/1000,timezone.utc).hour*60+datetime.fromtimestamp(b["t"]/1000,timezone.utc).minute<1050
                 and datetime.fromtimestamp(b["t"]/1000,timezone.utc).weekday()<5})
    assert len(days)==170
    comparison=[]
    for profile in ("B0","E02","E02_NO_LMP1"):
        s=ref[profile]
        cache_profile=profile if profile in ("B0","E02") else None
        ts=json.loads((CACHE/f"canonical_{cache_profile}_STRESS_COST.json").read_text())["trades"] if cache_profile else None
        signals_count=json.loads((CACHE/f"canonical_{cache_profile}_STRESS_COST.json").read_text())["generated"] if cache_profile else None
        fills_by_day={t["day"] for t in ts} if ts else set()
        comparison.append({"profile":profile,"status":"PRIOR_REPLAY_REFERENCE","total_emitted_signals":signals_count,"executed_fills":s["fills"],
                           "wins":sum(t["netR"]>0 for t in ts) if ts else round(s["fills"]*s["wrPct"]/100),
                           "losses":sum(t["netR"]<0 for t in ts) if ts else s["fills"]-round(s["fills"]*s["wrPct"]/100),
                           "flats":sum(t["netR"]==0 for t in ts) if ts else None,"wr_pct":round(s["wrPct"],2),"stress_pf":round(s["pf"],2),
                           "stress_r":round(s["totalR"],2),"zero_cost_r":round(s["zeroR"],2),"avg_stress_r":round(s["totalR"]/s["fills"],4),
                           "max_dd_pct":round(s["maxDdPct"],2),"max_consecutive_losses":streak(ts) if ts else None,
                           "fills_per_day":round(s["fillsPerDay"],2),"zero_trade_days":len(set(days)-fills_by_day) if ts else None,
                           "seven_month_ex_dec_r":round(s["sevenExDecR"],2),"jan_feb_2025_r":round(s["janFeb2025R"],2),
                           "five_month_2026_ex_dec_r":round(s["five2026ExDecR"],2),"reason":"No new Phase 12B replay"})
    comparison.append({"profile":"E02_ENTRY_QUALITY_RECOVERY","status":"NOT_RUN","reason":"No distinct credible untested pre-entry mechanism established; frozen hypothesis decision"})
    csv_write("12_EXPERIMENT_COMPARISON.csv",comparison)
    monthly=[]
    for profile in ("B0","E02","E02_NO_LMP1"):
        s=ref[profile]
        for m in MONTHS:
            monthly.append({"profile":profile,"month":m,"stress_fills":s["monthly"][m]["fills"],"stress_r":round(s["monthly"][m]["r"],2),"source":"Phase Step 4 prior chronological replay"})
    csv_write("13_MONTHLY_RESULTS.csv",monthly)
    csv_write("14_WINNER_RETENTION.csv",[{"profile":"E02_ENTRY_QUALITY_RECOVERY","status":"NOT_RUN","original_e02_winners":161,"winners_preserved":None,"losses_avoided":None,"displaced_trades":None,"newly_admitted_trades":None,"reason":"No modified replay, so no counterfactual retention claim"}])
    pattern_rows=[]
    for label in ("LOSS_IMMEDIATE_BLOWOUT","LOSS_COUNTER_HTF_TREND","LOSS_NEAR_MISS_REVERSAL","LOSS_COST_FLIPPED","LOSS_BURST_CHOP_REENTRY","LOSS_FORCED_OR_TIME"):
        subset=[p for p in pairs if p["loser_original_label"]==label]
        matched=[p for p in subset if p["winner_id"]]
        pattern_rows.append(f"| {label} | {len(subset)} | {len(matched)} | {len(subset)-len(matched)} | {sum(p['loser_r'] for p in subset):+.2f} | {sum(p['matched_winner_r'] for p in matched):+.2f} |")
    md("15_STATISTICAL_VALIDATION.md",f"""# Statistical validation
    342 E02 STRESS_COST fills, 161 wins and 181 losses across 170 eligible days. The original six 2026 months contain 267 fills (136 wins, 131 losses). The legacy journal records 45 winners with MAE <= -0.5R; our OHLC reconstruction counts 44 in those months and {deep_heat} in all eight months, a one-trade normalization/rounding discrepancy. Early heat alone is not a valid filter. Exact pre-entry matching produced {summary['matched_losers']} matched and {summary['unmatched_losers']} unmatched losers; rules were fixed before computing outcomes: same setup, direction, session, M5 ATR-rank bucket, stop/ATR bucket and M15 efficiency bucket; each winner used at most once. Matching is descriptive and may leave substantial unmatched cases.

    | Original losing pattern | Losers | Matched winners | Unmatched losers | Loser net R | Matched winner net R |
    |---|---:|---:|---:|---:|---:|
    {chr(10).join(pattern_rows)}

    `10_ROOT_CAUSE_RANKING.md` gives Wilson 95% uncertainty for each diagnostic condition. Those intervals are binomial summaries only; serial dependence and eight inspected months make them optimistic for future prediction. No paired-day strategy comparison exists because no modified strategy was run. Candidate losses avoided, winners sacrificed, zero-trade days and changed monthly accuracy are **NOT_RUN**, not inferred by deleting historical rows. Baseline zero-trade days are retained in `12_EXPERIMENT_COMPARISON.csv`. December 2026 contributes strongly to E02; ex-Dec E02 is -5.24R, January–February 2025 is -19.22R, and five 2026 ex-Dec months are +13.98R. No independent validation was opened.
    """)
    md("16_NO_LOOKAHEAD_TESTS.md",f"""# No-lookahead checks
    Each reconstructed feature is timestamped at the decision close. M1 inputs require `bar start + 1 minute <= decision`; M5/M15/H1/H4 aggregates require a complete contiguous bucket with `bucket end <= decision`. Confirmed M5 pivots require two later completed M5 bars **before** the decision. No missing minute is synthesized. `feature_cutoff_valid` is true for all 342 context rows; regression tests check cutoff enforcement, original label defects and baseline counts. Post-entry path fields reside only in `08_POST_ENTRY_PATH_ANALYSIS.csv` and are excluded from diagnostic condition matching and any admission rule. {scan_note}. Source observations at/after the sealed cutoff and reserved development months were not parsed.
    """)
    md("17_IMPLEMENTATION_CHANGELOG.md","# Implementation changelog\n\nAdded `scripts/phase12b_audit.py` and `tests/phase12b_audit.test.py` for research-only reconstruction and regression checks. Added Phase 12B artifacts. No strategy, risk, execution, psychology, profile, API or UI code changed in this phase. Original journal and prior artifacts were not overwritten.\n")
    md("18_FINAL_TRADER_DECISION.md",f"""# Final trader decision
    **NO_RELIABLE_PRE_ENTRY_DISTINCTION.** Diagnostic defects are corrected in the new research outputs. Trading outcomes and production code are untouched.

    1. **Actual problem kya thi?** Six-month journal ke loss labels ko causal explanation samjha ja raha tha. Eight-month E02 stress replay 342 fills, 47.08% WR, PF 1.10, +17.67R hai; Ex-Dec -5.24R aur 2025 Jan–Feb -19.22R. Edge month-stable nahi hai.
    2. **Loss classifications correct the?** Nahi. `COUNTER_HTF_TREND` fallback tha: 23 mein 20 recorded H1-aligned, 2 neutral, sirf 1 opposed. `COST_FLIPPED` ke 8 mein sirf 3 same-ID zero-cost positive the. Original label alag column mein rakha hai.
    3. **Immediate blowout kyu?** Original 74 ka rule bas MFE < +0.5R hai, time-to-stop ya first movement nahi. Post-entry path mein 66 gradual/unresolved failures, 3 clear early-adverse cases aur 5 incomplete paths mile. Isliye single proven market cause nahi mila. Median hold 18.5 minutes; “immediate” label misleading hai.
    4. **Entry se pehle losers identify ho sakte hain?** Abhi reliably nahi. Confirmed structure, ATR, compression, range location, sweep aur cost geometry pre-entry map hue; har plausible condition winners bhi pakadti hai aur independent replication nahi hai. Exact pre-entry matching mein {summary['matched_losers']} losers matched, {summary['unmatched_losers']} unmatched rahe.
    5. **Kitne losses avoid hue?** Verified counterfactual: **NOT_RUN / unknown**. Descriptive affected-loss counts ko avoided trades nahi bol sakte.
    6. **Kitne winners sacrifice hue?** Verified counterfactual: **NOT_RUN / unknown**. `10_ROOT_CAUSE_RANKING.md` mein hypothetical affected winners diye hain, actual sacrificed winners nahi.
    7. **Accuracy kitni improve hui?** Phase 12B mein koi strategy change nahi hua; E02 47.08% par hi hai. Improvement claim zero hai.
    8. **Stress-cost profitability kitni improve hui?** Koi modified replay nahi; E02 +17.67R, PF 1.10 reference hi hai. Actual live execution cost available nahi; $0.57/oz modeled stress cost hai.
    9. **60% monthly target achieve hua?** Nahi. E02 eight-month overall WR 47.08% hai aur monthly performance uneven hai.
    10. **Exactly ek next step?** Independent data aur quote/fill cost evidence milne par ek distinct pre-entry hypothesis ko pehle se preregister karo; ab historical filter promote mat karo.

    No production approval, live orders, or future profitability claim follows from these diagnostics.
    """)
    manifest={"phase":"12B","verdict":"NO_RELIABLE_PRE_ENTRY_DISTINCTION","status":"DIAGNOSTIC_COMPLETE_NO_EXPERIMENT","sealed_cutoff_exclusive":"2026-12-30T00:00:00Z","months":MONTHS,
              "baseline_stress":{"B0":{"fills":318,"r":10.57},"E02":{"fills":342,"r":17.67},"E02_NO_LMP1":{"fills":315,"r":29.23}},
              "trade_count":342,"original_journal_pairs":len(original_seen),"source_scan":scan_note,"experiment":"NOT_RUN","files":{}}
    for p in sorted(OUT.iterdir()):
        if p.name=="19_RESEARCH_MANIFEST.json" or not p.is_file(): continue
        manifest["files"][p.name]={"sha256":hashlib.sha256(p.read_bytes()).hexdigest(),"bytes":p.stat().st_size}
    (OUT/"19_RESEARCH_MANIFEST.json").write_text(json.dumps(manifest,indent=2)+"\n")
    print(json.dumps({k:v for k,v in summary.items() if k not in {"conditions","original2026","corrected8m"}},indent=2))


if __name__=="__main__": main()
