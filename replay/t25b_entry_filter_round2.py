#!/usr/bin/env python3
"""
T-2.5 round 2 — additional CAUSAL entry filters on the sweep+MSS framework.

New filters (all computed from closed bars only):
 - HTF bias: H4 EMA50 of closes; at M15 bar t the bias uses the LAST CLOSED H4 bar
   (floor(t/240)-1). BUY only if H4 close > EMA50; SELL only if < EMA50.
 - Tight kill zone: 07:00-09:00 or 13:00-15:00 UTC for the ENTRY bar.
 - Sweep depth: |pivot - sweep extreme| >= 0.10 * ATR14(M15) at the sweep bar.
 - Weekday filter: skip Fridays.
 - Causal FVG: 3-bar gap confirmed at close of bar i+1; limit fills at bar j in
   [i+2, i+1+FVG_VALID] on touch; ALSO require MSS confirmed by close of bar j-1
   (strictly before the fill bar) -> no future info.
Exit: TP1 first-touch (full), SL sweep extreme, stop-first, day-end close.
"""
import json
import numpy as np
import pandas as pd
import importlib.util
from datetime import datetime, timezone

spec = importlib.util.spec_from_file_location("t25", "replay/t25_entry_filter.py")
t25 = importlib.util.module_from_spec(spec); spec.loader.exec_module(t25)

OUT = "/home/user/workroom-stage/T-2.5-round2.json"


def h4_bias(df):
    """EMA50 on H4 closes; bias at M15 time t = sign(last closed H4 close - EMA50)."""
    g4 = df["g"].values // 16  # M15 group //16 = H4 group (4 bars/hour * 4 hours)
    s = df.groupby(g4)["c"].last()
    ema = s.ewm(span=50, adjust=False).mean()
    bias4 = np.sign((s - ema).values)
    idx4 = s.index.values
    pos = {int(g): i for i, g in enumerate(idx4)}
    out = np.zeros(len(df))
    g4m15 = df["g"].values // 16
    keys = g4m15 - 1  # last closed H4
    for j, k in enumerate(keys):
        i = pos.get(int(k))
        out[j] = bias4[i] if i is not None else 0
    return out


def atr14(df):
    tr = np.maximum(df["h"].values - df["l"].values, 0)
    return pd.Series(tr).rolling(14).mean().values


def sim_core(sig, df, entry, start, sl, h4b, atr, use_bias, tight_kz, min_depth, no_fri):
    h = df["h"].values; l = df["l"].values; c = df["c"].values; t = df["t"].values
    n = len(df); side = sig["side"]
    hr = (t[start] % 1440) // 60
    if tight_kz and not ((7 <= hr < 9) or (13 <= hr < 15)):
        return None
    if use_bias:
        b = h4b[start]
        if side == "BUY" and b <= 0: return None
        if side == "SELL" and b >= 0: return None
    if min_depth:
        dep = abs(sig["pivot_level"] - (sig["sweep_low"] if side == "BUY" else sig["sweep_high"]))
        a = atr[sig["i"]]
        if not (a and a > 0 and dep >= min_depth * a): return None
    if no_fri:
        dow = (t[start] // 1440 + 4) % 7  # 1970-01-01 was Thursday(4=Sun-based) -> Monday=0
        if dow == 4: return None  # Friday
    D = abs(entry - sl)
    if D <= 0: return None
    if side == "BUY" and entry <= sl: return None
    if side == "SELL" and entry >= sl: return None
    sign = 1 if side == "BUY" else -1
    tp1 = entry + sign * D
    day_end_t = (t[start] // 1440 + 1) * 1440
    j = start
    while j < n and t[j] < day_end_t:
        if side == "BUY":
            if l[j] <= sl: return -1.0
            if h[j] >= tp1: return 1.0
        else:
            if h[j] >= sl: return -1.0
            if l[j] <= tp1: return 1.0
        j += 1
    if j >= n: return None
    close_px = float(c[min(j - 1, n - 1)])
    return sign * (close_px - entry) / D


def run_variants(sym, df, sigs, h4b, atr):
    h = df["h"].values; l = df["l"].values; c = df["c"].values
    variants = {
        "V0_base_mss": dict(use_bias=False, tight_kz=False, min_depth=0, no_fri=False),
        "V1_htf_bias": dict(use_bias=True, tight_kz=False, min_depth=0, no_fri=False),
        "V2_tight_kz": dict(use_bias=False, tight_kz=True, min_depth=0, no_fri=False),
        "V3_depth": dict(use_bias=False, tight_kz=False, min_depth=0.10, no_fri=False),
        "V4_bias+tightkz": dict(use_bias=True, tight_kz=True, min_depth=0, no_fri=False),
        "V5_bias+depth": dict(use_bias=True, tight_kz=False, min_depth=0.10, no_fri=False),
        "V6_no_friday": dict(use_bias=False, tight_kz=False, min_depth=0, no_fri=True),
    }
    res = {k: [] for k in variants}
    for s in sigs:
        if not s["displacement"] or not t25.mss_ok(s, h, l, c): continue
        m = t25.mss_confirm_bar(s, h, l, c)
        if m is None: continue
        entry = float(c[m]); start = m + 1
        sl = s["sweep_low"] if s["side"] == "BUY" else s["sweep_high"]
        for name, kw in variants.items():
            r = sim_core(s, df, entry, start, sl, h4b, atr, **kw)
            if r is not None:
                res[name].append((s["t"], r))
    return res


def causal_fvg(sym, df, sigs, h4b, atr):
    """causal FVG fill requiring MSS confirmed strictly before the fill bar."""
    h = df["h"].values; l = df["l"].values; c = df["c"].values; t = df["t"].values
    n = len(df)
    rows = []
    for s in sigs:
        if not s["displacement"] or not t25.mss_ok(s, h, l, c): continue
        i = s["i"]; side = s["side"]
        m = t25.mss_confirm_bar(s, h, l, c)
        if m is None: continue
        k = i + 1
        if k + 1 >= n: continue
        if side == "BUY":
            if not (l[k] > h[i - 1]): continue
            edge = float(l[k])
            fill = None
            for j in range(k + 1, min(k + 1 + 6, n)):
                if m <= j - 1 and l[j] <= edge:
                    fill = j; break
        else:
            if not (h[k] < l[i - 1]): continue
            edge = float(h[k])
            fill = None
            for j in range(k + 1, min(k + 1 + 6, n)):
                if m <= j - 1 and h[j] >= edge:
                    fill = j; break
        if fill is None: continue
        sl = s["sweep_low"] if side == "BUY" else s["sweep_high"]
        r = sim_core(s, df, edge, fill, sl, h4b, atr, use_bias=False, tight_kz=False, min_depth=0, no_fri=False)
        if r is not None:
            rows.append((int(t[fill]), r))
    return rows


if __name__ == "__main__":
    out = {"task": "T-2.5 round 2 causal filters", "generated_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}
    agg = {}
    for sym in t25.SYMS:
        df = t25.load_m15(sym)
        sigs = t25.build_signals(df, sym)
        h4b = h4_bias(df)
        atr = atr14(df)
        res = run_variants(sym, df, sigs, h4b, atr)
        fvg = causal_fvg(sym, df, sigs, h4b, atr)
        res["V7_causal_fvg"] = fvg
        for name, rows in res.items():
            for tt, r in rows:
                agg.setdefault(name, []).append((sym, tt, r))
            if rows:
                rv = [r for _, r in rows]
                print(f"{sym} {name}: n={len(rv)} mean={round(float(np.mean(rv)),4)} win={round(100*float(np.mean(np.array(rv)>0.05)),1)}%")
    summary = {}
    for name, rows in agg.items():
        rv = np.array([r for _, _, r in rows])
        yr = {}
        for sym, tt, r in rows:
            y = datetime.fromtimestamp(tt * 60, tz=timezone.utc).year
            yr.setdefault(y, []).append(r)
        per_pair = {}
        for sym in t25.SYMS:
            v = [r for s, _, r in rows if s == sym]
            if v: per_pair[sym] = {"n": len(v), "mean_r": round(float(np.mean(v)), 4)}
        summary[name] = {"n": len(rv), "mean_r": round(float(rv.mean()), 4), "sum_r": round(float(rv.sum()), 2),
                         "win_pct": round(100 * float((rv > 0.05).mean()), 1),
                         "by_year": {str(k): round(float(np.mean(v)), 4) for k, v in sorted(yr.items())},
                         "by_pair": per_pair}
        print(name, json.dumps(summary[name]))
    out["summary"] = summary
    json.dump(out, open(OUT, "w"), indent=1)
    print("saved:", OUT)
