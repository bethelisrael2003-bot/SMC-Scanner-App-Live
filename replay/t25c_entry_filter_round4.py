#!/usr/bin/env python3
"""
T-2.5 round 4 — limit-entry variants + cost-efficiency filter, on the
mss_confirm base (V0), corrected convention (walk from fill+1; stop-first;
day-end close; protocol cost per trade).

REV-018 §3.1 compliance: real script behind T-2.5-round4.json (stub at aa1d8c3).

Variants:
 - V0_mss_confirm      : entry at MSS-confirm bar close c[m]; walk from m+1.
 - V8_limit_retest     : limit order at the sweep-bar close c[i]; fills only on
                         bars j in [m+1, m+4] (4-bar window after MSS confirm);
                         entry must be on the correct side of SL.
 - V9_limit_mid_to_sl  : limit at the midpoint of (entry_mss, SL); same 4-bar window.
 - V10_cost_filtered   : V0 rows with cost_r <= 0.08 (cost drag seen at entry).
Cost: protocol pips (EURUSD 1.2 / GBPJPY 1.2 / XAUUSD 30.0 / XAGUSD 5.0);
cost_r = cost_pips * pip / D, charged full size.
Output: /home/user/workroom-stage/T-2.5-round4-verify.json
"""
import json
import numpy as np
import importlib.util
from datetime import datetime, timezone

spec = importlib.util.spec_from_file_location("t25", "replay/t25_entry_filter.py")
t25 = importlib.util.module_from_spec(spec); spec.loader.exec_module(t25)

OUT = "/home/user/workroom-stage/T-2.5-round4-verify.json"
WIN = 4  # limit valid window: bars m+1 .. m+WIN inclusive


def sim(side, df, fill, entry, sl):
    """walk from fill+1; stop-first; TP 1R; day-end close. gross R or None."""
    h = df["h"].values; l = df["l"].values; c = df["c"].values; t = df["t"].values
    n = len(df)
    D = abs(entry - sl)
    if D <= 0: return None
    sign = 1 if side == "BUY" else -1
    if sign * (entry - sl) <= 0: return None
    tp = entry + sign * D
    day_end_t = (t[fill] // 1440 + 1) * 1440
    j = fill + 1
    while j < n and t[j] < day_end_t:
        if side == "BUY":
            if l[j] <= sl: return -1.0
            if h[j] >= tp: return 1.0
        else:
            if h[j] >= sl: return -1.0
            if l[j] <= tp: return 1.0
        j += 1
    if j >= n: return None
    close_px = float(c[min(j - 1, n - 1)])
    return sign * (close_px - entry) / D


def run_sym(sym, df, sigs):
    h = df["h"].values; l = df["l"].values; c = df["c"].values
    n = len(df); pip = t25.PIP[sym]; cp = t25.COST[sym]
    out = {"V0_mss_confirm": [], "V8_limit_retest": [], "V9_limit_mid_to_sl": []}
    for s in sigs:
        if not s["displacement"] or not t25.mss_ok(s, h, l, c):
            continue
        m = t25.mss_confirm_bar(s, h, l, c)
        if m is None:
            continue
        side = s["side"]; sl = s["sweep_low"] if side == "BUY" else s["sweep_high"]
        em = float(c[m])
        # V0
        r = sim(side, df, m, em, sl)
        if r is not None:
            out["V0_mss_confirm"].append((r, cp * pip / abs(em - sl)))
        # V8: limit at sweep-bar close
        lim = float(c[s["i"]])
        if (side == "BUY" and lim > sl) or (side == "SELL" and lim < sl):
            for j in range(m + 1, min(m + 1 + WIN, n)):
                if (side == "BUY" and l[j] <= lim) or (side == "SELL" and h[j] >= lim):
                    r2 = sim(side, df, j, lim, sl)
                    if r2 is not None:
                        out["V8_limit_retest"].append((r2, cp * pip / abs(lim - sl)))
                    break
        # V9: limit at midpoint
        mid = (em + sl) / 2
        for j in range(m + 1, min(m + 1 + WIN, n)):
            if (side == "BUY" and l[j] <= mid) or (side == "SELL" and h[j] >= mid):
                r3 = sim(side, df, j, mid, sl)
                if r3 is not None:
                    out["V9_limit_mid_to_sl"].append((r3, cp * pip / abs(mid - sl)))
                break
    return out


if __name__ == "__main__":
    agg = {}
    for sym in t25.SYMS:
        df = t25.load_m15(sym)
        sigs = t25.build_signals(df, sym)
        res = run_sym(sym, df, sigs)
        for k, rows in res.items():
            agg.setdefault(k, []).extend(rows)
    agg["V10_cost_filtered(<=0.08)"] = [x for x in agg["V0_mss_confirm"] if x[1] <= 0.08]
    summary = {}
    for k, rows in agg.items():
        rv = np.array([x[0] for x in rows]); cv = np.array([x[1] for x in rows])
        summary[k] = {
            "n": int(len(rv)),
            "gross": round(float(rv.mean()), 4),
            "net": round(float((rv - cv).mean()), 4),
            "win_gross": round(100 * float((rv > 0.05).mean()), 1),
            "median_cost_r": round(float(np.median(cv)), 4),
        }
        print(k, json.dumps(summary[k]))
    json.dump({"variants": summary,
               "generated_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
               "window_bars": WIN, "convention": "walk from fill+1; stop-first; day-end; protocol cost"},
              open(OUT, "w"), indent=1)
    print("saved:", OUT)
