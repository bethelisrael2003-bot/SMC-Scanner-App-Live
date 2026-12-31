#!/usr/bin/env python3
"""
T-2.5 round 3 — V7-family (causal FVG entry) extension: deep-limit, ATR buffer,
H4 bias, TP2 — reproduced under the corrected convention (WALK FROM bar after
the fill bar; stop-first on same-bar both-touch; day-end close).

REV-018 §3.1 compliance: this is the real script behind T-2.5-round3.json
(previously a stub, commit aa1d8c3). Definitions:
 - Signals: liquidity sweep of a confirmed pivot + displacement (t25.build_signals),
   MSS confirmed within 8 bars (t25.mss_confirm_bar / mss_ok).
 - Entry (V7 causal FVG): gap between high[i-1] and low[i+1] (BUY) / low[i-1] and
   high[i+1] (SELL); limit at the gap edge; fills only from bar j where MSS was
   confirmed at or before j-1 (no future info); valid 6 bars.
 - deep50: limit moved to the 50% midpoint of the gap (deeper = better price,
   smaller D, fewer fills).
 - buff0.3atr / buff0.5atr: SL = sweep extreme buffered by 0.3 / 0.5 x ATR14(range)
   at the sweep bar.
 - bias: H4 EMA50 of H4 closes (last CLOSED H4 bar); trade only with bias.
 - tp2: target 2R (else 1R first-touch). Stop-first. Day-end close.
 - Costs: protocol pips (EURUSD 1.2 / GBPJPY 1.2 / XAUUSD 30.0 / XAGUSD 5.0)
   charged as cost_r = cost_pips * pip / D; net = gross - cost_r.
Output: /home/user/workroom-stage/T-2.5-round3.json (compare vs round-3 artifact).
"""
import json
import numpy as np
import pandas as pd
import importlib.util
from datetime import datetime, timezone

spec = importlib.util.spec_from_file_location("t25", "replay/t25_entry_filter.py")
t25 = importlib.util.module_from_spec(spec); spec.loader.exec_module(t25)

OUT = "/home/user/workroom-stage/T-2.5-round3-verify.json"
FVG_VALID = 6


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


def atr14(df):
    tr = np.maximum(df["h"].values - df["l"].values, 0)
    return pd.Series(tr).rolling(14).mean().values


def fvg_fill(s, h, l, c, m, n, deep):
    """causal FVG fill; returns (fill_bar, entry_price, gap_edge) or None."""
    i = s["i"]; side = s["side"]; k = i + 1
    if k + 1 >= n:
        return None
    if side == "BUY":
        if not (l[k] > h[i - 1]):
            return None
        edge = float(l[k]); deep_px = edge - deep * (edge - float(h[i - 1]))
        limit = deep_px
        for j in range(k + 1, min(k + 1 + FVG_VALID, n)):
            if m <= j - 1 and l[j] <= limit:
                return j, limit, edge
    else:
        if not (h[k] < l[i - 1]):
            return None
        edge = float(h[k]); deep_px = edge + deep * (float(l[i - 1]) - edge)
        limit = deep_px
        for j in range(k + 1, min(k + 1 + FVG_VALID, n)):
            if m <= j - 1 and h[j] >= limit:
                return j, limit, edge
    return None


def sim(sig, df, fill, entry, sl, tp_mult):
    """walk from fill+1; stop-first; day-end close. returns gross R or None."""
    h = df["h"].values; l = df["l"].values; c = df["c"].values; t = df["t"].values
    n = len(df); side = sig["side"]
    D = abs(entry - sl)
    if D <= 0: return None
    if side == "BUY" and entry <= sl: return None
    if side == "SELL" and entry >= sl: return None
    sign = 1 if side == "BUY" else -1
    tp = entry + sign * tp_mult * D
    day_end_t = (t[fill] // 1440 + 1) * 1440
    j = fill + 1
    while j < n and t[j] < day_end_t:
        if side == "BUY":
            if l[j] <= sl: return -1.0
            if h[j] >= tp: return float(tp_mult)
        else:
            if h[j] >= sl: return -1.0
            if l[j] <= tp: return float(tp_mult)
        j += 1
    if j >= n:
        return None
    close_px = float(c[min(j - 1, n - 1)])
    return sign * (close_px - entry) / D


VARIANTS = {
    "V7_base":        dict(deep=0.0,  buf=0.0, bias=False, tp=1.0),
    "V7_deep50":      dict(deep=0.5,  buf=0.0, bias=False, tp=1.0),
    "V7_buff0.3atr":  dict(deep=0.0,  buf=0.3, bias=False, tp=1.0),
    "V7_buff0.5atr":  dict(deep=0.0,  buf=0.5, bias=False, tp=1.0),
    "V7_bias":        dict(deep=0.0,  buf=0.0, bias=True,  tp=1.0),
    "V7_tp2":         dict(deep=0.0,  buf=0.0, bias=False, tp=2.0),
    "V7_deep+bias":   dict(deep=0.5,  buf=0.0, bias=True,  tp=1.0),
    "V7_buff0.3+tp2": dict(deep=0.0,  buf=0.3, bias=False, tp=2.0),
}


def run(sym, df, sigs, h4b, atr):
    h = df["h"].values; l = df["l"].values; c = df["c"].values
    n = len(df)
    pip = t25.PIP[sym]; cost_pips = t25.COST[sym]
    acc = {k: [] for k in VARIANTS}   # (gross, cost_r, D_pips, t_fill)

    for s in sigs:
        if not s["displacement"] or not t25.mss_ok(s, h, l, c):
            continue
        m = t25.mss_confirm_bar(s, h, l, c)
        if m is None:
            continue
        side = s["side"]
        for name, kw in VARIANTS.items():
            fl = fvg_fill(s, h, l, c, m, n, kw["deep"])
            if fl is None:
                continue
            fill, entry, _ = fl
            if kw["bias"]:
                b = h4b[fill]
                if side == "BUY" and b <= 0: continue
                if side == "SELL" and b >= 0: continue
            sl = s["sweep_low"] if side == "BUY" else s["sweep_high"]
            if kw["buf"]:
                a = atr[s["i"]]
                if not (a and a > 0): continue
                sl = sl - kw["buf"] * a if side == "BUY" else sl + kw["buf"] * a
            r = sim(s, df, fill, entry, sl, kw["tp"])
            if r is None:
                continue
            D = abs(entry - sl)
            cost_r = cost_pips * pip / D
            acc[name].append((r, cost_r, D / pip, int(df["t"].values[fill])))
    return acc


if __name__ == "__main__":
    agg = {}
    for sym in t25.SYMS:
        df = t25.load_m15(sym)
        sigs = t25.build_signals(df, sym)
        h4b = h4_bias(df)
        atr = atr14(df)
        acc = run(sym, df, sigs, h4b, atr)
        for name, rows in acc.items():
            for r, cost_r, dpips, tf in rows:
                agg.setdefault(name, []).append((r, cost_r, dpips))
            if rows:
                rv = [x[0] for x in rows]
                print(f"{sym} {name:16s} n={len(rv):4d} gross={np.mean(rv):+.4f}")
    summary = {}
    for name, rows in agg.items():
        rv = np.array([x[0] for x in rows]); cv = np.array([x[1] for x in rows]); dv = np.array([x[2] for x in rows])
        summary[name] = {
            "n": int(len(rv)),
            "gross": round(float(rv.mean()), 4),
            "net": round(float((rv - cv).mean()), 4),
            "win_gross": round(100 * float((rv > 0.05).mean()), 1),
            "median_D_pips": round(float(np.median(dv)), 1),
            "median_cost_r": round(float(np.median(cv)), 4),
        }
        print(name, json.dumps(summary[name]))
    json.dump({"variants": summary,
               "generated_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
               "convention": "walk from fill+1; stop-first; day-end close; protocol cost per trade"},
              open(OUT, "w"), indent=1)
    print("saved:", OUT)
