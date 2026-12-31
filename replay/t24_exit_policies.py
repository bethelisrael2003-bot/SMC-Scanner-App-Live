#!/usr/bin/env python3
"""
T-2.4 — cost model (±50% + gold/GBPJPY upward scenario) + exit-policy experiment
on the Dec tape, same signals (ledger entry/SL/TP1 geometry), Dukascopy M1 BID+ASK.

Policies (per plan Phase-1.1):
  (a) full hold to 2R          : 1 unit, target = entry +- 2*D, stop = SL
  (b) 50% at TP1 + BE remainder: half at +1R (TP1); stop -> entry; remainder to 2R
  (c) 50% at TP1 + trail rem.  : half at +1R; remainder trails 0.5*D behind the
                                 running favourable extreme (never below entry), no instant BE
  (d) single target 2R         : identical to (a) by definition -> reported once, noted

Rules: causal entry-touch (anchor 00:00Z = P1; sensitivity with 08:00Z = P4);
stop-first on same-bar ties; day-end -> mark to last close; costs charged in
geometry-R: cost_R = cost_pips*pip / D, full round-turn on full size.

Cost scenarios:
  protocol floor: EURUSD 1.2p, GBPJPY 1.2p, XAUUSD 30p, XAGUSD 5p (x0.5 / x1.0 / x1.5)
  audit scenario: GBPJPY 1.9p and XAUUSD 53.7p (T-2.2 Dukascopy medians), others protocol

MFE table: per trade, max favourable / adverse excursion in R from the entry bar to
day end; P(reach 2R | reached 1R), P(reach 1.5R | reached 1R) etc.

Outputs: /home/user/workroom-stage/T-2.4-exit-policies.json
"""
import json, datetime as dt
from collections import Counter
import numpy as np

DATA = "/home/user/smc-replay/replay/data"
OUT = "/home/user/workroom-stage/T-2.4-exit-policies.json"
PAIR2SYM = {"EUR/USD": "EURUSD", "GBP/JPY": "GBPJPY", "XAU/USD": "XAUUSD", "XAG/USD": "XAGUSD"}
PIP = {"EURUSD": 0.0001, "GBPJPY": 0.01, "XAUUSD": 0.01, "XAGUSD": 0.01}
COST_PROTOCOL = {"EURUSD": 1.2, "GBPJPY": 1.2, "XAUUSD": 30.0, "XAGUSD": 5.0}
COST_AUDIT = {"EURUSD": 1.2, "GBPJPY": 1.9, "XAUUSD": 53.7, "XAGUSD": 5.0}  # T-2.2 median spreads

seed = json.load(open("/home/user/smc-app-live/trades.json"))
tape = {s: {"b": np.load(f"{DATA}/{s}_M1_bid.npz"), "a": np.load(f"{DATA}/{s}_M1_ask.npz")} for s in PIP}



def is_degenerate(t):
    """rows whose stop distance is smaller than the protocol round-turn cost
    (cost_R > 1R) are degenerate for cost/R analysis: 810048 (XAUSL 0.005) and
    810075 (XAGSL 0.003). Excluded from main summaries; reported separately."""
    sym = PAIR2SYM[t["pair"]]
    D = abs(float(t["entryPrice"]) - float(t["initialSl"]))
    if D <= 0: return True
    return (COST_PROTOCOL[sym] * PIP[sym]) / D > 1.0


def day_slice(sym, ts_str, anchor_hour=0):
    b = tape[sym]["b"]; a = tape[sym]["a"]; ts = b["ts"]
    d0 = dt.datetime.fromisoformat(ts_str.replace("Z", "+00:00")).replace(hour=0, minute=0, second=0, microsecond=0)
    i0 = int(np.searchsorted(ts, int(d0.timestamp()) // 60 + anchor_hour * 60))
    i1 = int(np.searchsorted(ts, int(d0.timestamp()) // 60 + 1439, "right"))
    return b, a, ts, i0, i1


def entry_bar(b, a, i0, i1, direction, entry):
    if i1 <= i0: return None
    hit = (a["l"][i0:i1] <= entry) if direction == "BUY" else (b["h"][i0:i1] >= entry)
    if not hit.any(): return None
    return i0 + int(np.argmax(hit))


# DEAD CODE — superseded by sim_policy_clean (REV-018 §2.7 / REV-030 §2).
# Provenance only; contains an undefined `half_done_since` reference and MUST NOT be called.
# Every script (restatement included) runs sim_policy_clean.
def sim_policy(t, policy, anchor_hour=0):
    """returns R (geometry units, before costs) or None if no entry."""
    sym = PAIR2SYM[t["pair"]]
    b, a, ts, i0, i1 = day_slice(sym, t["timestamp"], anchor_hour)
    e, sl, tp1 = float(t["entryPrice"]), float(t["initialSl"]), float(t["tp1"])
    direction = t["direction"]
    eb = entry_bar(b, a, i0, i1, direction, e)
    if eb is None: return None
    D = abs(e - sl)
    if D <= 0: return None
    sign = 1 if direction == "BUY" else -1
    # price accessors: exits on passive side (BUY->BID, SELL->ASK)
    px_h = b["h"] if direction == "BUY" else a["h"]   # favourable extreme side
    px_l = b["l"] if direction == "BUY" else a["l"]
    lo = px_l[eb:i1]; hi = px_h[eb:i1]
    n = len(lo)
    if policy == "a_full_2R":
        tp2 = e + sign * 2 * D
        for i in range(n):
            hit_sl = (lo[i] <= sl) if direction == "BUY" else (hi[i] >= sl)
            hit_tp = (hi[i] >= tp2) if direction == "BUY" else (lo[i] <= tp2)
            if hit_sl: return -1.0
            if hit_tp: return 2.0
        close = (b["c"][eb + n - 1] if direction == "BUY" else a["c"][eb + n - 1])
        return sign * (close - e) / D
    if policy == "b_half_BE":
        tp2 = e + sign * 2 * D
        half_done = False; be_stop = sl; rem_hit_be = None
        for i in range(n):
            # pre-TP1 phase
            if not half_done:
                hit_sl = (lo[i] <= sl) if direction == "BUY" else (hi[i] >= sl)
                hit_tp1 = (hi[i] >= tp1) if direction == "BUY" else (lo[i] <= tp1)
                if hit_sl: return -1.0                       # stop-first
                if hit_tp1: half_done = True; be_stop = e    # stop -> entry for remainder
                else: continue
            # remainder phase (start from this bar for BE check? entry bar of TP1: assume TP1 filled, then BE only from next bars to avoid same-bar artifacts)
            if half_done and i > 0 and half_done_since < i:
                pass
            if half_done:
                # from the bar after TP1 hit, evaluate BE stop vs TP2, stop-first
                j = i
                break
        # simpler linear pass for the remainder
        if not half_done:
            close = (b["c"][eb + n - 1] if direction == "BUY" else a["c"][eb + n - 1])
            return sign * (close - e) / D
        # find index where TP1 first hit (redo cleanly below)
        return None
    return None


def sim_policy_clean(t, policy, anchor_hour=0):
    """clean single-pass implementations."""
    sym = PAIR2SYM[t["pair"]]
    b, a, ts, i0, i1 = day_slice(sym, t["timestamp"], anchor_hour)
    e, sl, tp1 = float(t["entryPrice"]), float(t["initialSl"]), float(t["tp1"])
    direction = t["direction"]
    eb = entry_bar(b, a, i0, i1, direction, e)
    if eb is None: return None
    D = abs(e - sl)
    if D <= 0: return None
    sign = 1 if direction == "BUY" else -1
    hi = (b["h"] if direction == "BUY" else a["h"])[eb:i1]
    lo = (b["l"] if direction == "BUY" else a["l"])[eb:i1]
    cl = (b["c"] if direction == "BUY" else a["c"])[eb:i1]
    n = len(lo)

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
        # phase 1: until TP1 or SL
        for i in range(n):
            if hit_sl(i, sl): return -1.0
            if hit_tp(i, tp1):
                # half banked at +1R; remainder stop -> entry, target tp2 (same-bar after TP1: start next bar)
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
                # half banked; remainder trails 0.5*D behind running extreme, floor at entry
                extreme = hi[i] if direction == "BUY" else lo[i]
                stop = max(e, extreme - 0.5 * D) if direction == "BUY" else min(e, extreme + 0.5 * D)
                rem = None
                for j in range(i + 1, n):
                    if hit_sl(j, stop): rem = sign * (stop - e) / D; break
                    # update extreme and stop after checking stop (conservative: stop uses previous extreme)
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


def mfe_table(trade_subset, anchor_hour=0):
    rows = []
    for t in trade_subset:
        if is_degenerate(t): continue
        sym = PAIR2SYM[t["pair"]]
        b, a, ts, i0, i1 = day_slice(sym, t["timestamp"], anchor_hour)
        e, sl = float(t["entryPrice"]), float(t["initialSl"])
        direction = t["direction"]
        eb = entry_bar(b, a, i0, i1, direction, e)
        if eb is None: continue
        D = abs(e - sl)
        if D <= 0: continue
        sign = 1 if direction == "BUY" else -1
        hi = (b["h"] if direction == "BUY" else a["h"])[eb:i1]
        lo = (b["l"] if direction == "BUY" else a["l"])[eb:i1]
        mfe = sign * ((hi.max() if direction == "BUY" else lo.min()) - e) / D
        mae = sign * ((lo.min() if direction == "BUY" else hi.max()) - e) / D  # negative = adverse
        rows.append({"id": t["id"], "pair": t["pair"], "mfe_r": round(float(mfe), 3), "mae_r": round(float(mae), 3)})
    return rows


def summarize(policy, anchor_hour=0):
    out = []
    for t in seed:
        if is_degenerate(t): continue
        r = sim_policy_clean(t, policy, anchor_hour)
        if r is None: continue
        out.append((t, r))
    return out


if __name__ == "__main__":
    degenerate = [{"id": t["id"], "pair": t["pair"], "D": abs(float(t["entryPrice"]) - float(t["initialSl"])), "status": t["status"]} for t in seed if is_degenerate(t)]
    result = {"degenerate_rows_excluded": degenerate, "task": "T-2.4 exit policies + cost model", "generated_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
              "anchor": "00:00Z entry-touch (P1); sensitivity 08:00Z (P4)",
              "note_d_eq_a": "policy (d) single target 2R is identical to (a) full hold to 2R by definition — reported once"}

    # ---- MFE table (anchor 0 and 8) ----
    for anchor, tag in ((0, "anchor00Z"), (8, "anchor08Z")):
        mfe = mfe_table(seed, anchor)
        n = len(mfe)
        reach1 = [m for m in mfe if m["mfe_r"] >= 1.0]
        reach15 = [m for m in mfe if m["mfe_r"] >= 1.5]
        reach2 = [m for m in mfe if m["mfe_r"] >= 2.0]
        cond2 = [m for m in reach1 if m["mfe_r"] >= 2.0]
        cond15 = [m for m in reach1 if m["mfe_r"] >= 1.5]
        result[f"mfe_{tag}"] = {
            "n": n,
            "reach_1R": len(reach1), "reach_1.5R": len(reach15), "reach_2R": len(reach2),
            "p_2R_given_1R_pct": round(100 * len(cond2) / len(reach1), 1) if reach1 else None,
            "p_1.5R_given_1R_pct": round(100 * len(cond15) / len(reach1), 1) if reach1 else None,
            "median_mfe_r": round(float(np.median([m["mfe_r"] for m in mfe])), 3),
            "median_mae_r": round(float(np.median([m["mae_r"] for m in mfe])), 3),
            "rows_sample": mfe[:5],
        }
        print(tag, json.dumps({k: v for k, v in result[f"mfe_{tag}"].items() if k != "rows_sample"}))

    # ---- policies ----
    C = "abc"
    for anchor, tag in ((0, "anchor00Z"), (8, "anchor08Z")):
        pol_res = {}
        for policy in ("a_full_2R", "b_half_BE", "c_half_trail"):
            rs = summarize(policy, anchor)
            if not rs:
                pol_res[policy] = {"n": 0}; continue
            rvals = [r for _, r in rs]
            pol_res[policy] = {
                "n": len(rs),
                "mean_r": round(float(np.mean(rvals)), 4),
                "sum_r": round(float(np.sum(rvals)), 3),
                "win_rate_pct": round(100 * sum(1 for x in rvals if x > 0.05) / len(rvals), 1),
                "median_r": round(float(np.median(rvals)), 3),
                "p10": round(float(np.percentile(rvals, 10)), 3),
                "p90": round(float(np.percentile(rvals, 90)), 3),
            }
        result[f"policies_{tag}"] = pol_res
        print(tag, json.dumps(pol_res))

    # ---- cost sensitivity (anchor 0; geometry-R, costs on full size) ----
    cost_tab = {}
    rs_a = summarize("a_full_2R", 0)
    rs_b = summarize("b_half_BE", 0)
    rs_c = summarize("c_half_trail", 0)
    for scen_name, costs, mult in (("protocol_x0.5", COST_PROTOCOL, 0.5), ("protocol_x1.0", COST_PROTOCOL, 1.0),
                                   ("protocol_x1.5", COST_PROTOCOL, 1.5), ("audit_scenario", COST_AUDIT, 1.0)):
        for pol, rs in (("a_full_2R", rs_a), ("b_half_BE", rs_b), ("c_half_trail", rs_c)):
            rv = []
            for t, r in rs:
                sym = PAIR2SYM[t["pair"]]
                D = abs(float(t["entryPrice"]) - float(t["initialSl"]))
                cost_r = (costs[sym] * mult * PIP[sym]) / D if D > 0 else 0.0
                rv.append(r - cost_r)
            cost_tab.setdefault(scen_name, {})[pol] = {
                "mean_r_net": round(float(np.mean(rv)), 4), "sum_r_net": round(float(np.sum(rv)), 3),
                "win_pct": round(100 * sum(1 for x in rv if x > 0.05) / len(rv), 1)}
        print(scen_name, json.dumps(cost_tab[scen_name]))
    result["cost_sensitivity_anchor00Z"] = cost_tab

    # per-pair means for the best policy at x1.0 protocol
    byp = {}
    for t, r in rs_a:
        byp.setdefault(t["pair"], []).append(r)
    result["per_pair_mean_r_a"] = {k: round(float(np.mean(v)), 3) for k, v in byp.items()}
    byp2 = {}
    for t, r in rs_b:
        byp2.setdefault(t["pair"], []).append(r)
    result["per_pair_mean_r_b"] = {k: round(float(np.mean(v)), 3) for k, v in byp2.items()}
    byp3 = {}
    for t, r in rs_c:
        byp3.setdefault(t["pair"], []).append(r)
    result["per_pair_mean_r_c"] = {k: round(float(np.mean(v)), 3) for k, v in byp3.items()}

    json.dump(result, open(OUT, "w"), indent=1)
    print("saved:", OUT)
