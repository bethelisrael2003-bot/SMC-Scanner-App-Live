#!/usr/bin/env python3
"""
T-2.3 harness v0 — bar-by-bar replay of entry geometry on Dukascopy M1 BID+ASK
with protocol costs, stop-first, causal entry-touch.

KEY FINDING (recorded): ledger `rawR` is DOLLAR-NORMALISED (dollarPnl / ~$31),
NOT geometry R. Geometry R at close = ±1.0 on all 83 (TP1/SL at 1:1). The harness
therefore compares in GEOMETRY units: WIN=+target/sl ratio, LOSS=-1, BE=0.

Policies tested (all causal, no look-ahead):
  P1 day_start anchor (00:00Z): first entry-touch in the UTC day, walk forward.
  P2 london 07:00Z anchor. P3 ny 12:00Z. P4 08:00Z. P5 ledger-timestamp anchor
     (expected poor: ledger timestamps are synthetic/decorative per T-1.2).
  P6 BROKER-TIMESTAMP anchor (the 6 real positions) — true causal test.
  P7 admission policy ("some entry-touch episode in the day produces the ledger
     outcome") — trivially 100%, recorded only as an upper bound.

Model:
  entry-touch: BUY if ask.low<=entry ; SELL if bid.high>=entry (first bar >= anchor)
  from entry bar: BUY exits at bid (SL: bid.low<=sl, TP: bid.high>=tp);
                  SELL exits at ask (SL: ask.high>=sl, TP: ask.low<=tp)
  STOP-FIRST on same-bar ties. OPEN if neither before day end.
"""
import json, datetime as dt
from collections import Counter
import numpy as np

DATA = "/home/user/smc-replay/replay/data"
OUT = "/home/user/workroom-stage/T-2.3-harness-v0-results.json"
PAIR2SYM = {"EUR/USD": "EURUSD", "GBP/JPY": "GBPJPY", "XAU/USD": "XAUUSD", "XAG/USD": "XAGUSD"}
PIP = {"EURUSD": 0.0001, "GBPJPY": 0.01, "XAUUSD": 0.01, "XAGUSD": 0.01}
PROTOCOL_COST_PIPS = {"EURUSD": 1.2, "GBPJPY": 1.2, "XAUUSD": 30.0, "XAGUSD": 5.0}

seed = json.load(open("/home/user/smc-app-live/trades.json"))
fixture = json.load(open("/home/user/workroom-stage/T-1.2-broker-deals-fixture-6pos.json"))
tape = {s: {"b": np.load(f"{DATA}/{s}_M1_bid.npz"), "a": np.load(f"{DATA}/{s}_M1_ask.npz")} for s in PIP}


def ledger_class(t):
    s = t["status"]
    return "WIN" if "WIN" in s else ("LOSS" if "LOSS" in s else ("BE" if "BE" in s else "?"))


def geo_r(t):
    """geometry R from entry/sl/close (TP1/SL both 1:1)."""
    sd = abs(float(t["entryPrice"]) - float(t["initialSl"]))
    if sd <= 0: return None
    closeR = ((float(t["closePrice"]) - float(t["entryPrice"])) / sd) * (-1 if t["direction"] == "SELL" else 1)
    return round(closeR, 4)


def sim(t, anchor_hour=0):
    """Causal sim from anchor hour (UTC) of the trade's ledger day."""
    sym = PAIR2SYM[t["pair"]]; b = tape[sym]["b"]; a = tape[sym]["a"]; ts = b["ts"]
    d0 = dt.datetime.fromisoformat(t["timestamp"].replace("Z", "+00:00")).replace(hour=0, minute=0, second=0, microsecond=0)
    day0 = int(d0.timestamp()) // 60 + anchor_hour * 60
    day1 = int(d0.timestamp()) // 60 + 24 * 60 - 1
    i0 = int(np.searchsorted(ts, day0)); i1 = int(np.searchsorted(ts, day1, "right"))
    if i1 <= i0: return "NO_DATA"
    e, sl, tp = float(t["entryPrice"]), float(t["initialSl"]), float(t["tp1"])
    hit = (a["l"][i0:i1] <= e) if t["direction"] == "BUY" else (b["h"][i0:i1] >= e)
    if not hit.any(): return "NO_ENTRY"
    eb = i0 + int(np.argmax(hit))
    if t["direction"] == "BUY":
        slh = b["l"][eb:i1] <= sl; tph = b["h"][eb:i1] >= tp
    else:
        slh = a["h"][eb:i1] >= sl; tph = a["l"][eb:i1] <= tp
    isl = int(np.argmax(slh)) if slh.any() else None
    itp = int(np.argmax(tph)) if tph.any() else None
    if isl is not None and (itp is None or isl <= itp): return "LOSS"
    if itp is not None: return "WIN"
    return "OPEN"


def sim_episodes(t):
    """all entry-touch episodes in the day -> list of outcomes (admission policy)."""
    sym = PAIR2SYM[t["pair"]]; b = tape[sym]["b"]; a = tape[sym]["a"]; ts = b["ts"]
    d0 = dt.datetime.fromisoformat(t["timestamp"].replace("Z", "+00:00")).replace(hour=0, minute=0, second=0, microsecond=0)
    day0 = int(d0.timestamp()) // 60; day1 = day0 + 1439
    i0 = int(np.searchsorted(ts, day0)); i1 = int(np.searchsorted(ts, day1, "right"))
    if i1 <= i0: return []
    e, sl, tp = float(t["entryPrice"]), float(t["initialSl"]), float(t["tp1"])
    touch = (a["l"][i0:i1] <= e) if t["direction"] == "BUY" else (b["h"][i0:i1] >= e)
    idx = np.where(touch)[0]
    if len(idx) == 0: return []
    clusters = [idx[0]]
    for k in idx[1:]:
        if k - clusters[-1] > 10: clusters.append(k)
    out = []
    for c in clusters[:60]:
        eb = i0 + int(c)
        if t["direction"] == "BUY":
            slh = b["l"][eb:i1] <= sl; tph = b["h"][eb:i1] >= tp
        else:
            slh = a["h"][eb:i1] >= sl; tph = a["l"][eb:i1] <= tp
        isl = int(np.argmax(slh)) if slh.any() else None
        itp = int(np.argmax(tph)) if tph.any() else None
        if isl is not None and (itp is None or isl <= itp): out.append("LOSS")
        elif itp is not None: out.append("WIN")
        else: out.append("OPEN")
    return out


def broker_anchor_test():
    """true causal test: 6 positions with real broker open timestamps."""
    led_by_key = {}
    for t in seed:
        if t["timestamp"].startswith("2026-12-01"):
            led_by_key.setdefault((PAIR2SYM[t["pair"]], t["direction"], round(float(t["entryPrice"]), 5)), []).append(t)
    res = []
    for d in fixture:
        if d["type"] != "open": continue
        sym = d["instrument"]; dr = "BUY" if d["direction"] == "buy" else "SELL"
        t = led_by_key[(sym, dr, round(float(d["price"]), 5))][0]
        m = int(dt.datetime.fromisoformat(d["eventTime"]).timestamp()) // 60
        b = tape[sym]["b"]; a = tape[sym]["a"]; ts = b["ts"]
        ib = int(np.searchsorted(ts, m))
        day_end = (m // 1440) * 1440 + 1439
        i1 = int(np.searchsorted(ts, day_end, "right"))
        e, sl, tp = float(t["entryPrice"]), float(t["initialSl"]), float(t["tp1"])
        if dr == "BUY":
            slh = b["l"][ib:i1] <= sl; tph = b["h"][ib:i1] >= tp
        else:
            slh = a["h"][ib:i1] >= sl; tph = a["l"][ib:i1] <= tp
        isl = int(np.argmax(slh)) if slh.any() else None
        itp = int(np.argmax(tph)) if tph.any() else None
        out = "LOSS" if (isl is not None and (itp is None or isl <= itp)) else ("WIN" if itp is not None else "OPEN")
        led = ledger_class(t)
        res.append({"id": t["id"], "sym": sym, "dir": dr, "broker_open": d["eventTime"][:19],
                    "ledger": led, "sim": out, "match": out == led})
    return res


def summarize_policy(name, simfn, trades=None):
    trades = trades or seed
    wl = {}
    rows = []
    for t in trades:
        led = ledger_class(t)
        if led == "BE": continue
        s = simfn(t)
        wl.setdefault(led, [0, 0]); wl[led][1] += 1
        if s == led: wl[led][0] += 1
        rows.append({"id": t["id"], "pair": t["pair"], "ledger": led, "sim": s})
    tot_ok = sum(v[0] for v in wl.values()); tot = sum(v[1] for v in wl.values())
    return {"policy": name, "ok": tot_ok, "n": tot, "pct": round(100 * tot_ok / tot, 1),
            "by_class": {k: f"{v[0]}/{v[1]}" for k, v in wl.items()}}


if __name__ == "__main__":
    out = {"task": "T-2.3 harness v0", "generated_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
           "model": "entry-touch causal; dual-side M1; stop-first; full@SL/TP1 bounds",
           "key_finding_rawR": "ledger rawR is dollar-normalised (dollarPnl/approx $31), NOT geometry R; geometry R at close = +/-1.0 on all 83 (1:1 TP1)"}

    geo_ok = sum(1 for t in seed if geo_r(t) is not None and abs(abs(geo_r(t)) - 1.0) < 0.02)
    out["geometry_r_at_close"] = {"n": len(seed), "abs_r_1.0": geo_ok}

    policies = [("P1_day_start_00Z", lambda t: sim(t, 0)), ("P2_london_07Z", lambda t: sim(t, 7)),
                ("P3_ny_12Z", lambda t: sim(t, 12)), ("P4_08Z", lambda t: sim(t, 8))]
    pres = []
    for nm, fn in policies:
        p = summarize_policy(nm, fn); pres.append(p); print(json.dumps(p))
    # ledger-timestamp anchor
    def sim_ledger_ts(t):
        sym = PAIR2SYM[t["pair"]]; b = tape[sym]["b"]; a = tape[sym]["a"]; ts = b["ts"]
        m = int(dt.datetime.fromisoformat(t["timestamp"].replace("Z", "+00:00")).timestamp()) // 60
        day_end = (m // 1440) * 1440 + 1439
        i0 = int(np.searchsorted(ts, m)); i1 = int(np.searchsorted(ts, day_end, "right"))
        if i1 <= i0: return "NO_DATA"
        e, sl, tp = float(t["entryPrice"]), float(t["initialSl"]), float(t["tp1"])
        hit = (a["l"][i0:i1] <= e) if t["direction"] == "BUY" else (b["h"][i0:i1] >= e)
        if not hit.any(): return "NO_ENTRY"
        eb = i0 + int(np.argmax(hit))
        if t["direction"] == "BUY":
            slh = b["l"][eb:i1] <= sl; tph = b["h"][eb:i1] >= tp
        else:
            slh = a["h"][eb:i1] >= sl; tph = a["l"][eb:i1] <= tp
        isl = int(np.argmax(slh)) if slh.any() else None
        itp = int(np.argmax(tph)) if tph.any() else None
        return "LOSS" if (isl is not None and (itp is None or isl <= itp)) else ("WIN" if itp is not None else "OPEN")
    p5 = summarize_policy("P5_ledger_ts", sim_ledger_ts); pres.append(p5); print(json.dumps(p5))
    out["policies"] = pres

    bt = broker_anchor_test()
    print("P6 broker-anchor:", sum(1 for r in bt if r["match"]), "/", len(bt))
    for r in bt: print(" ", r["id"], r["sym"], r["broker_open"], "ledger", r["ledger"], "sim", r["sim"], "MATCH" if r["match"] else "MISMATCH")
    out["P6_broker_timestamp_anchor"] = {"matched": sum(1 for r in bt if r["match"]), "n": len(bt), "rows": bt}

    adm_ok = 0; adm_n = 0
    for t in seed:
        led = ledger_class(t)
        eps = sim_episodes(t)
        adm_n += 1
        adm_ok += (led in eps) or (led == "BE" and len(eps) > 0)
    out["P7_admission_upper_bound"] = {"ok": adm_ok, "n": adm_n, "pct": round(100 * adm_ok / adm_n, 1),
                                       "note": "trivially 100% - is an existence check, not a causal policy"}
    print("P7 admission:", adm_ok, "/", adm_n)

    # walk-forward split of the Dec set by ledger timestamp year (all 2026; recorded as scaffolding check)
    iso = [t for t in seed if t["timestamp"][:4] in ("2024", "2025")]
    oos = [t for t in seed if t["timestamp"][:4] == "2026"]
    out["walk_forward_scaffold"] = {"IS_2024_25": len(iso), "OOS_2026": len(oos),
                                    "note": "all 83 Dec trades carry 2026 ledger timestamps -> the Dec set cannot populate IS; full-year harness runs need trades from 2024-25 (only available via owner export / forward logs). Scaffolding ready.",
                                    "OOS_2026_policy_P1": summarize_policy("P1_day_start_00Z", lambda t: sim(t, 0), oos)}

    # costed variant: protocol floor charged on WINs in geometry-R terms (informational)
    cost_rows = []
    for t in seed:
        led = ledger_class(t)
        if led != "WIN": continue
        sym = PAIR2SYM[t["pair"]]
        sd = abs(float(t["entryPrice"]) - float(t["initialSl"]))
        cost_r = (PROTOCOL_COST_PIPS[sym] * PIP[sym]) / sd if sd else None
        cost_rows.append({"id": t["id"], "sym": sym, "cost_r": round(cost_r, 4)})
    out["costed_win_drag"] = {"n_wins": len(cost_rows), "median_cost_r": round(float(np.median([c["cost_r"] for c in cost_rows])), 4),
                              "mean_cost_r": round(float(np.mean([c["cost_r"] for c in cost_rows])), 4)}

    json.dump(out, open(OUT, "w"), indent=1)
    print("saved:", OUT)
