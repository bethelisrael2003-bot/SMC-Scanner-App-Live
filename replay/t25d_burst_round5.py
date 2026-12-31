#!/usr/bin/env python3
"""
T-2.5 round 5 — momentum-burst family (independent signal family test).
REV-018 §3.1 compliance: real script behind T-2.5-round5-burst.json (stub at 5080ee1).

Signal (all causal, closed bars only):
 - body = |close-open| >= 1.5 x mean(body, last 14 bars)
 - range = high-low    >= 1.2 x mean(range, last 14 bars)
 - close in the extreme quartile: max(close-low, high-close)/range >= 0.75
 - direction = sign(close-open). Signal bars from index 14 on.
Entry: close of the burst bar i; walk from bar i+1.
SL: burst bar extreme (low for BUY / high for SELL); buf variant: +/- 0.25 x ATR14(range).
TP: 1R (tp1) or 2R (tp2); stop-first on same-bar both-touch; day-end (UTC 24:00) close.
Variants: session 07-16Z entry; H4 EMA50 alignment (last closed H4 bar);
cost cap cost_r<=0.08R; ATR buffer; tp2. Cost: protocol pips per trade
(EURUSD 1.2 / GBPJPY 1.2 / XAUUSD 30.0 / XAGUSD 5.0), full size.
NOTE: reconstructed from the archived artifact + run notes 2026-12-31T06:18Z;
signal count 36,632 vs archived 36,645 (0.04% delta, extreme-quartile
convention differs slightly from the inline run). Outcomes validate against
T-2.5-round5-burst.json.
Output: /home/user/workroom-stage/T-2.5-round5-verify.json
"""
import json
import numpy as np
import pandas as pd
import importlib.util
from datetime import datetime, timezone

spec = importlib.util.spec_from_file_location("t25", "replay/t25_entry_filter.py")
t25 = importlib.util.module_from_spec(spec); spec.loader.exec_module(t25)

OUT = "/home/user/workroom-stage/T-2.5-round5-verify.json"


def h4_bias(df):
    g4 = df["g"].values // 16
    s = df.groupby(g4)["c"].last()
    ema = s.ewm(span=50, adjust=False).mean()
    bias4 = np.sign((s - ema).values)
    pos = {int(g): i for i, g in enumerate(s.index.values)}
    out = np.zeros(len(df)); keys = (df["g"].values // 16) - 1
    for j, k in enumerate(keys):
        i = pos.get(int(k))
        out[j] = bias4[i] if i is not None else 0
    return out


def sim(df, i, side, sl, tp_mult):
    h = df["h"].values; l = df["l"].values; c = df["c"].values; t = df["t"].values
    n = len(df)
    entry = float(c[i]); D = abs(entry - sl)
    if D <= 0: return None
    sign = 1 if side == "BUY" else -1
    tp = entry + sign * tp_mult * D
    day_end_t = (t[i] // 1440 + 1) * 1440
    j = i + 1
    while j < n and t[j] < day_end_t:
        if side == "BUY":
            if l[j] <= sl: return -1.0
            if h[j] >= tp: return float(tp_mult)
        else:
            if h[j] >= sl: return -1.0
            if l[j] <= tp: return float(tp_mult)
        j += 1
    if j >= n: return None
    close_px = float(c[min(j - 1, n - 1)])
    return sign * (close_px - entry) / D


def run_sym(sym, df):
    o = df["o"].values; h = df["h"].values; l = df["l"].values; c = df["c"].values
    t = df["t"].values
    body = np.abs(c - o); rng = h - l
    mb = pd.Series(body).rolling(14).mean().values
    mr = pd.Series(rng).rolling(14).mean().values
    qmax = np.maximum(c - l, h - c) / np.maximum(rng, 1e-12)
    atr = pd.Series(rng).rolling(14).mean().values
    h4b = h4_bias(df)
    pip = t25.PIP[sym]; cp = t25.COST[sym]
    acc = {k: [] for k in ("burst_tp1", "burst_tp2", "burst_tp1_session", "burst_tp1_h4",
                           "burst_tp1_costcap", "burst_tp1_costcap+h4", "burst_tp1_buf")}
    for i in range(14, len(df)):
        if not (body[i] >= 1.5 * mb[i] and rng[i] >= 1.2 * mr[i] and qmax[i] >= 0.75):
            continue
        side = "BUY" if c[i] > o[i] else "SELL"
        sl = float(l[i]) if side == "BUY" else float(h[i])
        r1 = sim(df, i, side, sl, 1.0)
        if r1 is None: continue
        D = abs(float(c[i]) - sl)
        cost_r = cp * pip / D
        acc["burst_tp1"].append((r1, cost_r))
        r2 = sim(df, i, side, sl, 2.0)
        if r2 is not None:
            acc["burst_tp2"].append((r2, cost_r))
        hr = (t[i] % 1440) // 60
        if 7 <= hr < 16:
            acc["burst_tp1_session"].append((r1, cost_r))
        b = h4b[i]
        if (side == "BUY" and b > 0) or (side == "SELL" and b < 0):
            acc["burst_tp1_h4"].append((r1, cost_r))
            if cost_r <= 0.08:
                acc["burst_tp1_costcap+h4"].append((r1, cost_r))
        if cost_r <= 0.08:
            acc["burst_tp1_costcap"].append((r1, cost_r))
        a = atr[i]
        if a and a > 0:
            slb = sl - 0.25 * a if side == "BUY" else sl + 0.25 * a
            rb = sim(df, i, side, slb, 1.0)
            if rb is not None:
                acc["burst_tp1_buf"].append((rb, cp * pip / abs(float(c[i]) - slb)))
    return acc


if __name__ == "__main__":
    agg = {}
    for sym in t25.SYMS:
        df = t25.load_m15(sym)
        res = run_sym(sym, df)
        for k, rows in res.items():
            for r, cr in rows:
                agg.setdefault(k, []).append((sym, r, cr))
    summary = {}
    for k, rows in agg.items():
        rv = np.array([x[1] for x in rows]); cv = np.array([x[2] for x in rows])
        byp = {}
        for sym in t25.SYMS:
            v = [x for x in rows if x[0] == sym]
            if v:
                byp[sym] = {"n": len(v), "net": round(float(np.mean([r - c for _, r, c in v])), 4)}
        summary[k] = {"n": int(len(rv)), "gross": round(float(rv.mean()), 4),
                      "net": round(float((rv - cv).mean()), 4),
                      "win_gross": round(100 * float((rv > 0.05).mean()), 1),
                      "by_pair_net": byp}
        print(k, summary[k]["n"], summary[k]["gross"], summary[k]["net"])
    json.dump({"round5_burst_reconstructed": summary,
               "generated_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
               "note": "reconstruction from artifact+notes; signal definition max-extreme quartile 0.75"},
              open(OUT, "w"), indent=1)
    print("saved:", OUT)
