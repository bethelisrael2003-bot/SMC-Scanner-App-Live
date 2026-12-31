#!/usr/bin/env python3
"""
T-2.4 convention restatement (REV-018 §3.2): policies (a)/(b)/(c) gross+net
recomputed with exits starting from the bar AFTER the entry bar (entry-bar-
inclusive is the archived convention).

Everything else identical to replay/t24_exit_policies.py:
 - same 83 ledger signals; same 2 degenerate rows excluded; same day slices
   (anchor 00:00Z, sensitivity 08:00Z); causal entry-touch on the anchor day;
 - exits on passive side (BUY -> bid, SELL -> ask); stop-first same-bar;
 - (a) full hold to 2R; (b) 50% at TP1 (+1R), stop->entry, remainder to 2R;
   (c) 50% at TP1, remainder trails 0.5D behind running extreme, floor entry;
 - costs: protocol (EURUSD 1.2 / GBPJPY 1.2 / XAUUSD 30 / XAGUSD 5 pips) x0.5 /
   x1.0 / x1.5 and audit scenario (GBPJPY 1.9 / XAUUSD 53.7), charged as
   cost_r = cost_pips * pip / D on full size.
Output: /home/user/workroom-stage/T-2.4-convention-restatement.json
"""
import json
import datetime as dt
import importlib.util
import numpy as np

spec = importlib.util.spec_from_file_location("t24", "replay/t24_exit_policies.py")
t24 = importlib.util.module_from_spec(spec)
spec.loader.exec_module(t24)

OUT = "/home/user/workroom-stage/T-2.4-convention-restatement.json"


def sim_nextbar(t, policy, anchor_hour=0):
    """exits walk from the bar AFTER the entry bar (eb+1)."""
    sym = t24.PAIR2SYM[t["pair"]]
    b, a, ts, i0, i1 = t24.day_slice(sym, t["timestamp"], anchor_hour)
    e, sl, tp1 = float(t["entryPrice"]), float(t["initialSl"]), float(t["tp1"])
    direction = t["direction"]
    eb = t24.entry_bar(b, a, i0, i1, direction, e)
    if eb is None:
        return None
    D = abs(e - sl)
    if D <= 0:
        return None
    sign = 1 if direction == "BUY" else -1
    hi = (b["h"] if direction == "BUY" else a["h"])[eb + 1:i1]
    lo = (b["l"] if direction == "BUY" else a["l"])[eb + 1:i1]
    cl = (b["c"] if direction == "BUY" else a["c"])[eb + 1:i1]
    n = len(lo)
    if n == 0:
        return None

    def hit_sl(i, level):
        return (lo[i] <= level) if direction == "BUY" else (hi[i] >= level)

    def hit_tp(i, level):
        return (hi[i] >= level) if direction == "BUY" else (lo[i] <= level)

    tp2 = e + sign * 2 * D
    if policy in ("a_full_2R", "d_single_2R"):
        for i in range(n):
            if hit_sl(i, sl): return -1.0
            if hit_tp(i, tp2): return 2.0
        return sign * (cl[n - 1] - e) / D
    if policy == "b_half_BE":
        for i in range(n):
            if hit_sl(i, sl): return -1.0
            if hit_tp(i, tp1):
                rem = None
                for j in range(i + 1, n):
                    if hit_sl(j, e): rem = 0.0; break
                    if hit_tp(j, tp2): rem = 2.0; break
                if rem is None:
                    rem = sign * (cl[n - 1] - e) / D
                return 0.5 * 1.0 + 0.5 * rem
        return sign * (cl[n - 1] - e) / D
    if policy == "c_half_trail":
        for i in range(n):
            if hit_sl(i, sl): return -1.0
            if hit_tp(i, tp1):
                extreme = hi[i] if direction == "BUY" else lo[i]
                stop = max(e, extreme - 0.5 * D) if direction == "BUY" else min(e, extreme + 0.5 * D)
                rem = None
                for j in range(i + 1, n):
                    if hit_sl(j, stop): rem = sign * (stop - e) / D; break
                    ex_j = hi[j] if direction == "BUY" else lo[j]
                    if direction == "BUY":
                        extreme = max(extreme, ex_j); stop = max(stop, max(e, extreme - 0.5 * D))
                    else:
                        extreme = min(extreme, ex_j); stop = min(stop, min(e, extreme + 0.5 * D))
                if rem is None:
                    rem = sign * (cl[n - 1] - e) / D
                return 0.5 * 1.0 + 0.5 * rem
        return sign * (cl[n - 1] - e) / D
    return None


def summarize(policy, anchor_hour=0):
    out = []
    for t in t24.seed:
        if t24.is_degenerate(t):
            continue
        r = sim_nextbar(t, policy, anchor_hour)
        if r is None:
            continue
        out.append((t, r))
    return out


if __name__ == "__main__":
    result = {"task": "T-2.4 convention restatement — exits from bar after entry (REV-018 §3.2)",
              "generated_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
              "note": "archived T-2.4 was entry-bar-inclusive; this restates a/b/c under next-bar exits"}
    for anchor, tag in ((0, "anchor00Z"), (8, "anchor08Z")):
        pol_res = {}
        for policy in ("a_full_2R", "b_half_BE", "c_half_trail"):
            rs = summarize(policy, anchor)
            rv = [r for _, r in rs]
            pol_res[policy] = {
                "n": len(rs), "mean_r": round(float(np.mean(rv)), 4),
                "sum_r": round(float(np.sum(rv)), 3),
                "win_rate_pct": round(100 * sum(1 for x in rv if x > 0.05) / len(rv), 1),
                "median_r": round(float(np.median(rv)), 3),
                "p10": round(float(np.percentile(rv, 10)), 3),
                "p90": round(float(np.percentile(rv, 90)), 3)}
            print(tag, policy, json.dumps(pol_res[policy]))
        result[f"policies_{tag}"] = pol_res
    # cost sensitivity at anchor 0
    cost_tab = {}
    rss = {p: summarize(p, 0) for p in ("a_full_2R", "b_half_BE", "c_half_trail")}
    for scen, costs, mult in (("protocol_x0.5", t24.COST_PROTOCOL, 0.5), ("protocol_x1.0", t24.COST_PROTOCOL, 1.0),
                              ("protocol_x1.5", t24.COST_PROTOCOL, 1.5), ("audit_scenario", t24.COST_AUDIT, 1.0)):
        for pol, rs in rss.items():
            rv = []
            for t, r in rs:
                sym = t24.PAIR2SYM[t["pair"]]
                D = abs(float(t["entryPrice"]) - float(t["initialSl"]))
                rv.append(r - (costs[sym] * mult * t24.PIP[sym]) / D)
            cost_tab.setdefault(scen, {})[pol] = {
                "mean_r_net": round(float(np.mean(rv)), 4),
                "sum_r_net": round(float(np.sum(rv)), 3),
                "win_pct": round(100 * sum(1 for x in rv if x > 0.05) / len(rv), 1)}
        print(scen, json.dumps(cost_tab[scen]))
    result["cost_sensitivity_anchor00Z"] = cost_tab
    json.dump(result, open(OUT, "w"), indent=1)
    print("saved:", OUT)
