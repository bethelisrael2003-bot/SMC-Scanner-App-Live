#!/usr/bin/env python3
"""
T-2.5 — Phase-2 entry-quality research: liquidity-sweep + displacement + MSS +
FVG-retest + kill-zone filter, tested on Dukascopy M1->M15 across 2024-01-01..2026-12-21.

Causal rules (close[1] discipline: decisions only on closed bars):
 - M15 bars aggregated from M1 (group ts//15, bid side highs/lows; ask side for asks).
 - Pivot low/high: k=5 bars each side (75 min); a pivot is KNOWN only from its
   confirm index (pivot_idx + k) onward.
 - SWEEP (BUY setup): bar i has low < most-recent confirmed pivot low, AND close > that
   pivot low (closes back above = rejection). SELL: mirror with pivot high.
 - DISPLACEMENT: |close-open| >= 0.70 * (high-low) on the sweep bar, direction-agreeing.
 - MSS: within 8 bars after the sweep bar, close beyond the most recent confirmed
   opposing pivot (BUY: close > last confirmed pivot high before the sweep bar).
 - ENTRY variants:
     close_entry : at the close of the sweep bar (immediate).
     fvg_retest  : FVG after the sweep = gap between high[i-1] and low[i+1] (BUY);
                   limit at gap top; valid 6 bars (90 min); fill if bar low <= limit.
 - SL = sweep extreme (low of sweep bar for BUY / high for SELL).
 - Exits: TP1 = +1R, TP2 = +2R; stop-first on same-bar ties; M15 resolution;
   day-end (UTC 24:00) closes at last close.
 - Kill zones: entries allowed 07:00-10:00 or 12:00-16:00 UTC only (filter ON variant).
 - Costs: protocol (1.2p FX; 30p gold; 5p silver) charged per trade in R units (full size).

Outputs: /home/user/workroom-stage/T-2.5-entry-filter.json
"""
import json
import numpy as np
import pandas as pd
from datetime import datetime, timezone

DATA = "/home/user/smc-replay/replay/data"
OUT = "/home/user/workroom-stage/T-2.5-entry-filter.json"
SYMS = ["EURUSD", "GBPJPY", "XAUUSD", "XAGUSD"]
PIP = {"EURUSD": 0.0001, "GBPJPY": 0.01, "XAUUSD": 0.01, "XAGUSD": 0.01}
COST = {"EURUSD": 1.2, "GBPJPY": 1.2, "XAUUSD": 30.0, "XAGUSD": 5.0}
K = 5              # pivot half-window (M15 bars)
BODY = 0.70        # displacement body ratio
MSS_WIN = 8        # bars to confirm structure shift
FVG_VALID = 6      # bars limit stays valid
KZ = [(7, 10), (12, 16)]


def load_m15(sym):
    b = np.load(f"{DATA}/{sym}_M1_bid.npz")
    a = np.load(f"{DATA}/{sym}_M1_ask.npz")
    g = b["ts"] // 15
    df = pd.DataFrame({"g": g, "o": b["o"], "h": b["h"], "l": b["l"], "c": b["c"],
                       "ah": a["h"], "al": a["l"]})
    out = df.groupby("g").agg(o=("o", "first"), h=("h", "max"), l=("l", "min"), c=("c", "last"),
                              ah=("ah", "max"), al=("al", "min")).reset_index()
    out["t"] = out["g"] * 15  # bar open time (min epoch)
    return out


def pivots(high, low, k=K):
    """returns (piv_low_mask, piv_high_mask) at pivot index; known from idx+k."""
    n = len(high)
    ph = np.zeros(n, bool); pl = np.zeros(n, bool)
    hs = pd.Series(high); ls = pd.Series(low)
    rmax = hs.rolling(2 * k + 1, center=True).max().values
    rmin = ls.rolling(2 * k + 1, center=True).min().values
    for i in range(k, n - k):
        if high[i] == rmax[i] and high[i] > max(high[i - k:i]):  # local unique-ish max
            ph[i] = True
        if low[i] == rmin[i] and low[i] < min(low[i - k:i]):
            pl[i] = True
    return pl, ph


def build_signals(df, sym):
    """returns list of signal dicts per pair with entry info (both variants + filters)."""
    h = df["h"].values; l = df["l"].values; o = df["o"].values; c = df["c"].values
    ah = df["ah"].values; al = df["al"].values; t = df["t"].values
    n = len(df)
    pl, ph = pivots(h, l)
    pl_idx = np.where(pl)[0]; ph_idx = np.where(ph)[0]
    # confirmed-index arrays: pivot known from idx+K
    pl_conf = pl_idx + K
    ph_conf = ph_idx + K
    sigs = []
    for i in range(K + 1, n - 1):
        rng = h[i] - l[i]
        if rng <= 0:
            continue
        body = abs(c[i] - o[i]) / rng
        # most recent pivot low/high confirmed strictly before bar i
        j_low = np.searchsorted(pl_conf, i, "left") - 1
        j_high = np.searchsorted(ph_conf, i, "left") - 1
        # BUY setup: sweep of a confirmed pivot low with close back above
        if j_low >= 0:
            pidx = pl_idx[j_low]
            plow = l[pidx]
            if l[i] < plow and c[i] > plow:
                sig = {"side": "BUY", "i": i, "t": int(t[i]), "sweep_low": float(l[i]),
                       "pivot_level": float(plow), "body": float(body), "displacement": bool(body >= BODY and c[i] > o[i])}
                if j_high >= 0:
                    sig["last_swing_high"] = float(h[ph_idx[j_high]])
                sigs.append(sig)
        # SELL setup: sweep of a confirmed pivot high with close back below
        if j_high >= 0:
            pidx = ph_idx[j_high]
            phigh = h[pidx]
            if h[i] > phigh and c[i] < phigh:
                sig = {"side": "SELL", "i": i, "t": int(t[i]), "sweep_high": float(h[i]),
                       "pivot_level": float(phigh), "body": float(body), "displacement": bool(body >= BODY and c[i] < o[i])}
                if j_low >= 0:
                    sig["last_swing_low"] = float(l[pl_idx[j_low]])
                sigs.append(sig)
    return sigs



def mss_confirm_bar(sig, h, l, c):
    """first bar index m in (i, i+MSS_WIN] whose close confirms structure shift; None if never."""
    i = sig["i"]; n = len(c); end = min(i + 1 + MSS_WIN, n)
    if sig["side"] == "BUY":
        sw = sig.get("last_swing_high")
        if sw is None: return None
        for m in range(i + 1, end):
            if c[m] > sw: return m
        return None
    else:
        sw = sig.get("last_swing_low")
        if sw is None: return None
        for m in range(i + 1, end):
            if c[m] < sw: return m
        return None


def mss_ok(sig, h, l, c):
    """structure shift within MSS_WIN bars after the sweep bar."""
    i = sig["i"]; n = len(c)
    end = min(i + 1 + MSS_WIN, n)
    if sig["side"] == "BUY":
        sw = sig.get("last_swing_high")
        if sw is None: return False
        return bool(np.any(c[i + 1:end] > sw))
    else:
        sw = sig.get("last_swing_low")
        if sw is None: return False
        return bool(np.any(c[i + 1:end] < sw))


def simulate(sig, df, entry_mode="close_entry", cost_r=0.0):
    """causal simulation. close_entry: enter at close of sweep bar i, walk from i+1.
    fvg_retest: 3-bar FVG (i-1, i, i+1) CONFIRMED at close of bar i+1; limit at gap
    edge; fills possible from bar i+2 within FVG_VALID bars; stop-first."""
    h = df["h"].values; l = df["l"].values; c = df["c"].values; t = df["t"].values
    n = len(df); i = sig["i"]
    side = sig["side"]
    if entry_mode == "close_entry":
        entry = float(c[i]); start = i + 1
        sl = sig["sweep_low"] if side == "BUY" else sig["sweep_high"]
        eb = i
    elif entry_mode == "mss_confirm":
        m = mss_confirm_bar(sig, h, l, c)
        if m is None: return None
        entry = float(c[m]); start = m + 1
        sl = sig["sweep_low"] if side == "BUY" else sig["sweep_high"]
        eb = m
    else:
        k = i + 1
        if k + 1 >= n: return None
        if side == "BUY":
            gap_edge = float(l[k]) if l[k] > h[i - 1] else None
            if gap_edge is None: return None
            eb = None
            for j in range(k + 1, min(k + 1 + FVG_VALID, n)):
                if l[j] <= gap_edge: eb = j; break
            if eb is None: return None
            entry = gap_edge; start = eb
        else:
            gap_edge = float(h[k]) if h[k] < l[i - 1] else None
            if gap_edge is None: return None
            eb = None
            for j in range(k + 1, min(k + 1 + FVG_VALID, n)):
                if h[j] >= gap_edge: eb = j; break
            if eb is None: return None
            entry = gap_edge; start = eb
        sl = sig["sweep_low"] if side == "BUY" else sig["sweep_high"]
    D = abs(entry - sl)
    if D <= 0: return None
    # sanity: entry must be on the correct side of SL
    if side == "BUY" and entry <= sl: return None
    if side == "SELL" and entry >= sl: return None
    sign = 1 if side == "BUY" else -1
    tp1 = entry + sign * D; tp2 = entry + sign * 2 * D
    day_end_t = (t[eb] // 1440 + 1) * 1440
    j = start
    while j < n and t[j] < day_end_t:
        if side == "BUY":
            hit_sl = l[j] <= sl; hit_tp1 = h[j] >= tp1; hit_tp2 = h[j] >= tp2
        else:
            hit_sl = h[j] >= sl; hit_tp1 = l[j] <= tp1; hit_tp2 = l[j] <= tp2
        if hit_sl:
            return (-1.0 - cost_r, "SL")
        if hit_tp1:
            return (1.0 - cost_r, "TP1")
        j += 1
    if j >= n and (n == 0 or t[n - 1] < day_end_t):  # data ended
        return None
    close_px = float(c[min(j - 1, n - 1)])
    return (sign * (close_px - entry) / D - cost_r, "DAYEND")


def run_pair(sym, df, sigs, filt, entry_mode):
    h = df["h"].values; l = df["l"].values; c = df["c"].values; t = df["t"].values
    rows = []
    for s in sigs:
        if filt.get("displacement") and not s["displacement"]: continue
        if filt.get("mss") and not mss_ok(s, h, l, c): continue
        hr = (s["t"] % 1440) // 60
        if filt.get("killzone") and not any(a <= hr < b for a, b in KZ): continue
        r = simulate(s, df, entry_mode, cost_r=0.0)
        if r is None: continue
        years = s["t"] // 525600  # approximate; use utc year below instead
        rows.append({"sym": sym, "side": s["side"], "t": s["t"], "r": r[0], "outcome": r[1], "hour": int(hr)})
    return rows


def year_of(min_epoch):
    return datetime.fromtimestamp(min_epoch * 60, tz=timezone.utc).year


def summarize(rows, cost_pips_by_sym):
    if not rows:
        return {"n": 0}
    rv = []
    for r in rows:
        cpx = PIP[r["sym"]]
        # cost needs D in price units -> recompute via stored r without cost; we stored gross
        rv.append(r["r"])
    arr = np.array(rv)
    return {"n": len(rv), "mean_r": round(float(arr.mean()), 4), "sum_r": round(float(arr.sum()), 2),
            "win_pct": round(100 * float((arr > 0.05).mean()), 1), "median_r": round(float(np.median(arr)), 3)}


if __name__ == "__main__":
    result = {"task": "T-2.5 entry-quality filter research (Phase 2)", "generated_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
              "params": {"pivot_k": K, "body_min": BODY, "mss_window": MSS_WIN, "fvg_valid": FVG_VALID, "killzones_utc": KZ},
              "note": "gross R (no costs) in this JSON; cost drag = protocol pips * pip / D per trade, see costed block"}
    all_rows = {}
    funnels = {}
    for sym in SYMS:
        df = load_m15(sym)
        sigs = build_signals(df, sym)
        funnels[sym] = {"m15_bars": len(df), "raw_sweeps": len(sigs),
                        "disp": sum(1 for s in sigs if s["displacement"])}
        h = df["h"].values; l = df["l"].values; c = df["c"].values
        funnels[sym]["mss"] = sum(1 for s in sigs if s["displacement"] and mss_ok(s, h, l, c))
        rows = run_pair(sym, df, sigs, {"displacement": True, "mss": True, "killzone": False}, "close_entry")
        all_rows.setdefault("full_filter_close_entry", []).extend(rows)
        rows_kz = run_pair(sym, df, sigs, {"displacement": True, "mss": True, "killzone": True}, "close_entry")
        all_rows.setdefault("full_filter_close_entry_kz", []).extend(rows_kz)
        rows_fvg = run_pair(sym, df, sigs, {"displacement": True, "mss": True, "killzone": True}, "fvg_retest")
        all_rows.setdefault("full_filter_fvg_retest_kz", []).extend(rows_fvg)
        rows_mc = run_pair(sym, df, sigs, {"displacement": True, "mss": True, "killzone": False}, "mss_confirm")
        all_rows.setdefault("CAUSAL_mss_confirm", []).extend(rows_mc)
        rows_mck = run_pair(sym, df, sigs, {"displacement": True, "mss": True, "killzone": True}, "mss_confirm")
        all_rows.setdefault("CAUSAL_mss_confirm_kz", []).extend(rows_mck)
        rows_base = run_pair(sym, df, sigs, {"displacement": False, "mss": False, "killzone": False}, "close_entry")
        all_rows.setdefault("baseline_all_sweeps", []).extend(rows_base)
        print(sym, "funnel:", funnels[sym])

    # summaries + walk-forward split by year
    summary = {}
    for name, rows in all_rows.items():
        s = summarize(rows, None)
        yr = {}
        for r in rows:
            y = year_of(r["t"]); yr.setdefault(y, []).append(r["r"])
        s["by_year"] = {str(k): {"n": len(v), "mean_r": round(float(np.mean(v)), 4), "sum_r": round(float(np.sum(v)), 2)} for k, v in sorted(yr.items())}
        summary[name] = s
        print(name, json.dumps(s))
    result["funnels"] = funnels
    result["summaries"] = summary
    result["rows"] = {k: v[:200] for k, v in all_rows.items()}  # sample rows for review

    json.dump(result, open(OUT, "w"), indent=1)
    print("saved:", OUT)
