#!/usr/bin/env python3
"""
T-2.2 feed validation (REV-001 T-2.2; REV-007 §2 binding rule: price-presence only,
never ledger timestamp order — ledger timestamps are synthetic).

Outputs JSON + markdown to /home/user/workroom-stage/.
Components:
 (i)   Dec ledger entries' price-in-bar hit rate per pair (entry / SL / TP1 inside
       Dukascopy M1 ranges): both date-level envelope and nominal 60-min window.
 (ii)  Exness<->Dukascopy offset stats for the 6 broker-timestamped positions
       (real event times from the Dec-1 deal fixture); per-pair medians where n>=1.
 (iii) spread audit: dual-side M1 (ask.c - bid.c) distribution by session and symbol
       vs protocol costs (1.2 pips FX; $0.30 gold; $0.05 silver as protocol-pip equivalents).
"""
import json, datetime as dt, statistics as st
import numpy as np

DATA = "/home/user/smc-replay/replay/data"
OUT = "/home/user/workroom-stage"
PIP = {"EURUSD": 0.0001, "GBPJPY": 0.01, "XAUUSD": 0.01, "XAGUSD": 0.01}
PAIR2SYM = {"EUR/USD": "EURUSD", "GBP/JPY": "GBPJPY", "XAU/USD": "XAUUSD", "XAG/USD": "XAGUSD"}
PROTOCOL_PIPS = {"EURUSD": 1.2, "GBPJPY": 1.2, "XAUUSD": 30.0, "XAGUSD": 5.0}

seed = json.load(open("/home/user/smc-app-live/trades.json"))

# ---- load M1 (bid/ask) per symbol ----
tape = {}
for sym in PIP:
    zb = np.load(f"{DATA}/{sym}_M1_bid.npz"); za = np.load(f"{DATA}/{sym}_M1_ask.npz")
    tape[sym] = {"b": zb, "a": za}
    assert (zb["ts"] == za["ts"]).all(), f"bid/ask ts mismatch {sym}"

def ts_of(d): return int(d.timestamp()) // 60

def window_stats(sym, t0m, t1m):
    """min low / max high of BID within [t0m, t1m] minutes (inclusive)"""
    ts = tape[sym]["b"]["ts"]
    i0 = np.searchsorted(ts, t0m, "left"); i1 = np.searchsorted(ts, t1m, "right")
    if i1 <= i0: return None
    lo = float(np.min(tape[sym]["b"]["l"][i0:i1])); hi = float(np.max(tape[sym]["b"]["h"][i0:i1]))
    return lo, hi, int(i1 - i0)

# ---- (i) price-in-bar hit rates ----
res_i = {}
mismatch_list = []
for sym in PIP:
    rows = [t for t in seed if PAIR2SYM.get(t["pair"]) == sym]
    n = len(rows)
    hit_entry_day = hit_entry_win = hit_sl_day = hit_tp_day = hit_all3_day = 0
    for t in rows:
        d = dt.datetime.fromisoformat(t["timestamp"].replace("Z", "+00:00"))
        d0 = d.replace(hour=0, minute=0, second=0, microsecond=0)
        d1 = d0 + dt.timedelta(days=1) - dt.timedelta(minutes=1)
        ws = window_stats(sym, ts_of(d0), ts_of(d1))
        e, sl, tp = float(t["entryPrice"]), float(t["initialSl"]), float(t["tp1"])
        if ws:
            lo, hi, _ = ws
            in_e = lo <= e <= hi; in_sl = lo <= sl <= hi; in_tp = lo <= tp <= hi
            hit_entry_day += in_e; hit_sl_day += in_sl; hit_tp_day += in_tp
            hit_all3_day += (in_e and in_sl and in_tp)
            if not in_e:
                mismatch_list.append({"trade": t["id"], "pair": t["pair"], "check": "entry_not_in_day_range",
                                      "entry": e, "day_range": [lo, hi], "date": t["timestamp"][:10]})
        # nominal 60-min window [timestamp, closeTimestamp]
        t0 = dt.datetime.fromisoformat(t["timestamp"].replace("Z", "+00:00"))
        t1 = dt.datetime.fromisoformat(t["closeTimestamp"].replace("Z", "+00:00"))
        wn = window_stats(sym, ts_of(t0), ts_of(t1))
        if wn:
            lo2, hi2, _ = wn
            hit_entry_win += (lo2 <= e <= hi2)
    res_i[sym] = {
        "n": n,
        "entry_in_day_range": hit_entry_day, "entry_in_day_range_pct": round(100*hit_entry_day/n, 1),
        "sl_in_day_range_pct": round(100*hit_sl_day/n, 1),
        "tp1_in_day_range_pct": round(100*hit_tp_day/n, 1),
        "all3_in_day_range_pct": round(100*hit_all3_day/n, 1),
        "entry_in_nominal_60min_window_pct": round(100*hit_entry_win/n, 1),
    }

# ---- (ii) offset stats from real broker-timestamped positions ----
deals = json.load(open("/home/user/workroom-stage/T-1.2-broker-deals-fixture-6pos.json"))
bypos = {}
for x in deals: bypos.setdefault(x["positionId"], []).append(x)
offsets = []
for pos, ds in bypos.items():
    op = [x for x in ds if x["type"] == "open"][0]; cl = [x for x in ds if x["type"] == "close"][0]
    sym = {"EURUSD": "EURUSD", "XAGUSD": "XAGUSD", "XAUUSD": "XAUUSD", "GBPJPY": "GBPJPY"}[op["instrument"]]
    for label, ev in (("open", op), ("close", cl)):
        d = dt.datetime.fromisoformat(ev["eventTime"].replace("+00:00", "+00:00"))
        m = ts_of(d)
        zb, za = tape[sym]["b"], tape[sym]["a"]
        i = np.searchsorted(zb["ts"], m)
        if i >= len(zb["ts"]): continue
        # exact minute present?
        exact = int(zb["ts"][i]) == m
        if not exact: continue
        # broker side: opening sell = bid? For offset, compare to mid of duk bid/ask at that minute
        mid = (float(zb["c"][i]) + float(za["c"][i])) / 2.0
        off_pips = (float(ev["price"]) - mid) / PIP[sym]
        offsets.append({"position": pos, "sym": sym, "ev": label,
                        "broker_px": float(ev["price"]), "duka_mid": round(mid, 6),
                        "offset_pips": round(off_pips, 2), "minute": d.strftime("%Y-%m-%dT%H:%MZ")})
off_by_sym = {}
for o in offsets:
    off_by_sym.setdefault(o["sym"], []).append(o["offset_pips"])
res_ii = {"n_events_matched": len(offsets),
          "note": "only the 6 broker-timestamped Dec-1 positions have real event times; ledger timestamps are synthetic so per-pair offset stats over all 83 rows are not computable until owner raw-deals export lands",
          "per_symbol": {k: {"n": len(v), "median_abs_pips": round(st.median([abs(x) for x in v]), 2),
                             "max_abs_pips": round(max(abs(x) for x in v), 2)} for k, v in off_by_sym.items()},
          "events": offsets}

# ---- (iii) spread audit ----
sessions = [("asia_00_07", 0, 7), ("london_07_12", 7, 12), ("ny_12_21", 12, 21), ("rollover_21_24", 21, 24)]
res_iii = {}
for sym in PIP:
    zb, za = tape[sym]["b"], tape[sym]["a"]
    sp = (za["c"] - zb["c"]) / PIP[sym]  # pips
    hour = (zb["ts"] // 60) % 24
    rec = {"overall": {"median_pips": round(float(np.median(sp)), 2), "p90": round(float(np.percentile(sp, 90)), 2),
                       "p95": round(float(np.percentile(sp, 95)), 2), "mean": round(float(np.mean(sp)), 2)},
           "protocol_pips": PROTOCOL_PIPS[sym], "sessions": {}}
    for name, h0, h1 in sessions:
        mask = (hour >= h0) & (hour < h1)
        s2 = sp[mask]
        if len(s2) == 0: continue
        rec["sessions"][name] = {"n": int(len(s2)), "median_pips": round(float(np.median(s2)), 2),
                                 "p90": round(float(np.percentile(s2, 90)), 2),
                                 "share_le_protocol_pct": round(float(100*np.mean(s2 <= PROTOCOL_PIPS[sym])), 1)}
    res_iii[sym] = rec

out = {
    "task": "T-2.2 feed validation",
    "generated_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "binding_rule": "REV-007 §2: ledger timestamps are synthetic -> validation is price-presence, never timestamp order",
    "i_price_in_bar": res_i,
    "i_mismatches_sample": mismatch_list[:40],
    "i_mismatch_count": len(mismatch_list),
    "ii_offset_stats": res_ii,
    "iii_spread_audit": res_iii,
}
json.dump(out, open(f"{OUT}/T-2.2-feed-validation.json", "w"), indent=1)

print("=== (i) price-in-bar ===")
for sym, r in res_i.items(): print(sym, r)
print("=== (ii) offsets (Dec-1 6 positions) ===")
print(json.dumps(res_ii["per_symbol"])); print("events:", len(offsets))
print("=== (iii) spread ===")
for sym, r in res_iii.items():
    print(sym, "overall", r["overall"], "| sessions:", {k: (v["median_pips"], v["share_le_protocol_pct"]) for k, v in r["sessions"].items()})
