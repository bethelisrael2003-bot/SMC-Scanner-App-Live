#!/usr/bin/env python3
"""
T-2.7 — P6-over-83 rerun harness (READY, waiting for the owner raw-deals JSON).

Input: owner raw-deals export (JSON). Accepted shapes:
  - JSON array of deals  [ {...}, ... ]
  - {"deals": [...]} or {"data": [...]} or {"result": [...]}
Each deal: positionId, instrument, direction ("buy"/"sell"), price, eventTime (ISO8601),
type ("open"/"close"/other). Same schema as T-1.2-broker-deals-fixture-6pos.json.

Steps:
 1. Parse deals; group opens by positionId -> real open price + real open eventTime.
 2. Match each ledger trade (trades.json) by (symbol, direction, entryPrice within eps)
    — same key as T-1.2 (LINKED_EXACT_4OF4 convention); when several positions share
    a key, assign in order of eventTime to ledger rows in order of ledger timestamp
    (deterministic), and flag any ambiguity.
 3. P6 causal replay from the REAL open minute:
      entry bar = floor(eventTime to minute);
      exit walk from that bar to end of that UTC day on Dukascopy M1 BID+ASK
      (BUY exits on BID, SELL on ASK); stop-first; WIN=TP1 touched first, LOSS=SL first,
      OPEN=neither by day end.
 4. Report: matched/n (binding >=90% bar), per-pair, per-row, mismatch causes.
 5. Bonus: offsets — |mid_exness - mid_duka| at the open minute for every matched row
    (extends T-2.2 from n=12 events to n=~83).

Usage: python3 replay/t27_p6_rerun.py /path/to/raw-deals.json
"""
import json, sys, datetime as dt
import numpy as np

DATA = "/home/user/smc-replay/replay/data"
SEED = "/home/user/smc-app-live/trades.json"
OUT = "/home/user/workroom-stage/T-2.7-p6-rerun-83.json"
PAIR2SYM = {"EUR/USD": "EURUSD", "GBP/JPY": "GBPJPY", "XAU/USD": "XAUUSD", "XAG/USD": "XAGUSD"}
PIP = {"EURUSD": 0.0001, "GBPJPY": 0.01, "XAUUSD": 0.01, "XAGUSD": 0.01}


def load_deals(path):
    d = json.load(open(path))
    if isinstance(d, dict):
        for k in ("deals", "data", "result", "items"):
            if isinstance(d.get(k), list):
                d = d[k]; break
        else:
            d = [d]
    return d


def parse_opens(deals):
    """positionId -> list of open deals sorted by eventTime."""
    out = {}
    for x in deals:
        t = str(x.get("type", "")).lower()
        if t not in ("open", "0", "buy", "sell"):
            # keep only opening deals; close deals also have direction but type=close
            if t != "open":
                continue
        pid = x.get("positionId")
        if pid is None: continue
        out.setdefault(str(pid), []).append(x)
    for pid in out:
        out[pid].sort(key=lambda z: z.get("eventTime", ""))
    return out


def norm_sym(inst):
    s = str(inst).upper().replace("/", "").replace("_", "").replace("-", "")
    for k in ("EURUSD", "GBPJPY", "XAUUSD", "XAGUSD"):
        if k in s: return k
    return None


def match_rows(seed, opens):
    """match ledger rows to position opens; returns list of (trade, deal, ambiguous_count)."""
    keys = {}
    for pid, dl in opens.items():
        for d in dl:
            sym = norm_sym(d.get("instrument"))
            dr = "BUY" if str(d.get("direction", "")).lower() in ("buy", "0") else "SELL"
            key = (sym, dr, round(float(d["price"]), 3))
            keys.setdefault(key, []).append((pid, d))
    used = set()
    rows = []
    for t in sorted(seed, key=lambda z: z["timestamp"]):
        sym = PAIR2SYM[t["pair"]]
        key = (sym, t["direction"], round(float(t["entryPrice"]), 3))
        cands = [c for c in keys.get(key, []) if c[0] not in used]
        ambiguity = len(cands) - 1
        if cands:
            pid, d = cands[0]
            used.add(pid)
            rows.append((t, d, max(0, ambiguity)))
    return rows


def sim_p6(t, open_iso):
    sym = PAIR2SYM[t["pair"]]
    b = np.load(f"{DATA}/{sym}_M1_bid.npz"); a = np.load(f"{DATA}/{sym}_M1_ask.npz")
    ts = b["ts"]
    m = int(dt.datetime.fromisoformat(open_iso.replace("Z", "+00:00")).timestamp()) // 60
    day_end = (m // 1440) * 1440 + 1439
    i0 = int(np.searchsorted(ts, m)); i1 = int(np.searchsorted(ts, day_end, "right"))
    if i1 <= i0: return "NO_DATA", None, None
    e, sl, tp = float(t["entryPrice"]), float(t["initialSl"]), float(t["tp1"])
    if t["direction"] == "BUY":
        slh = b["l"][i0:i1] <= sl; tph = b["h"][i0:i1] >= tp
    else:
        slh = a["h"][i0:i1] >= sl; tph = a["l"][i0:i1] <= tp
    isl = int(np.argmax(slh)) if slh.any() else None
    itp = int(np.argmax(tph)) if tph.any() else None
    out = "LOSS" if (isl is not None and (itp is None or isl <= itp)) else ("WIN" if itp is not None else "OPEN")
    return out, isl, itp


def ledger_class(t):
    s = t["status"]
    return "WIN" if "WIN" in s else ("LOSS" if "LOSS" in s else "BE")


def run(raw_deals_path):
    seed = json.load(open(SEED))
    deals = load_deals(raw_deals_path)
    opens = parse_opens(deals)
    rows = match_rows(seed, opens)
    res = {"task": "T-2.7 P6-over-83 rerun", "generated_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
           "input": raw_deals_path, "deals_total": len(deals), "positions_with_opens": len(opens),
           "matched_rows": len(rows), "of_rows": len(seed)}
    per, mism = {}, []
    ok = n = 0
    offsets = {}
    for t, d, amb in rows:
        led = ledger_class(t)
        if led == "BE": continue
        n += 1
        out, isl, itp = sim_p6(t, d["eventTime"])
        match = (out == led)
        ok += match
        per.setdefault(t["pair"], [0, 0]); per[t["pair"]][1] += 1; per[t["pair"]][0] += match
        if not match:
            mism.append({"id": t["id"], "pair": t["pair"], "ledger": led, "sim": out,
                         "open_utc": d["eventTime"], "price": d["price"], "sl_idx": isl, "tp_idx": itp})
        # offset: exness open price vs Dukascopy mid at that minute
        sym = PAIR2SYM[t["pair"]]
        b = np.load(f"{DATA}/{sym}_M1_bid.npz"); a = np.load(f"{DATA}/{sym}_M1_ask.npz")
        ts = b["ts"]; m = int(dt.datetime.fromisoformat(d["eventTime"].replace("Z", "+00:00")).timestamp()) // 60
        i = int(np.searchsorted(ts, m))
        if i < len(ts) and abs(int(ts[i]) - m) <= 2:
            mid = (float(b["c"][i]) + float(a["c"][i])) / 2
            off = abs(float(d["price"]) - mid) / PIP[sym]
            offsets.setdefault(t["pair"], []).append(round(off, 3))
    res["p6"] = {"matched": ok, "n": n, "pct": round(100 * ok / n, 1) if n else None,
                 "binding_ge_90": (ok / n >= 0.90) if n else None,
                 "per_pair": {k: f"{v[0]}/{v[1]}" for k, v in per.items()},
                 "mismatches": mism}
    res["offsets_open_by_pair"] = {k: {"n": len(v), "median_pips": round(float(np.median(v)), 2),
                                       "max_pips": round(float(max(v)), 2)} for k, v in offsets.items()}
    json.dump(res, open(OUT, "w"), indent=1)
    print(json.dumps({k: v for k, v in res.items() if k != "p6"}, indent=1)[:800])
    print("P6:", json.dumps({k: v for k, v in res["p6"].items() if k != "mismatches"}))
    for mm in res["p6"]["mismatches"][:15]: print("  mismatch:", mm)
    print("saved:", OUT)


if __name__ == "__main__":
    p = sys.argv[1] if len(sys.argv) > 1 else "/home/user/workroom-stage/T-1.2-broker-deals-fixture-6pos.json"
    run(p)
