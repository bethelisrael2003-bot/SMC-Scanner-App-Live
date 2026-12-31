#!/usr/bin/env python3
"""
T-2.7 — P6-over-83 binding rerun harness (REV-026 specs; READY for owner raw-deals JSON).

REV-026 §2 binding-run specs implemented:
 1. Convention: PRIMARY verdict = exits walk from the bar AFTER the broker open minute
    (next-bar, standing convention REV-018). Inclusive walk dual-reported; both shown.
 2. Matching: key = (symbol, direction, entry±eps, volume) when deals carry volume
    (confirmed field name `volume` on the 6-pos fixture); deterministic eventTime order.
    Readout over (a) all matched non-BE and (b) unambiguous subset (ambiguity==0).
 3. OPEN reporting: positions unresolved before UTC day-end = mismatch with cause
    `open_at_day_end` (day bound kept; no extension using broker close times).
    Count reported explicitly; flagged material if > 2.
 4. BE rows excluded from binding n; matched_rows reported over all 83.
 5. Schema validation: loud failure on missing required deal fields (no silent mis-parse).

Steps:
 1. Parse deals; group opens by positionId -> real open price + real open eventTime.
 2. Match each ledger trade (trades.json) by key; several positions sharing a key are
    assigned in eventTime order to ledger rows in timestamp order, ambiguity flagged.
 3. P6 causal replay from the REAL open minute: entry bar = floor(eventTime); walk
    from the next bar (primary) to UTC day-end on Dukascopy M1 BID+ASK
    (BUY exits on BID, SELL on ASK); stop-first; WIN=TP1 first, LOSS=SL first,
    OPEN=neither by day end.
 4. Report: matched/n, P6 % over (a)/(b), per-pair, mismatches w/ cause, OPEN count.
 5. Bonus: offsets |mid_exness - mid_duka| at the open minute per matched row.

Usage: python3 replay/t27_p6_rerun.py /path/to/raw-deals.json
"""
import json, sys, datetime as dt
import numpy as np

DATA = "/home/user/smc-replay/replay/data"
SEED = "/home/user/smc-app-live/trades.json"
OUT = "/home/user/workroom-stage/T-2.7-p6-rerun-83.json"
PAIR2SYM = {"EUR/USD": "EURUSD", "GBP/JPY": "GBPJPY", "XAU/USD": "XAUUSD", "XAG/USD": "XAGUSD"}
PIP = {"EURUSD": 0.0001, "GBPJPY": 0.01, "XAUUSD": 0.01, "XAGUSD": 0.01}
REQUIRED_DEAL_FIELDS = ("positionId", "instrument", "direction", "price", "eventTime", "type")


def load_deals(path):
    d = json.load(open(path))
    if isinstance(d, dict):
        for k in ("deals", "data", "result", "items"):
            if isinstance(d.get(k), list):
                d = d[k]; break
        else:
            d = [d]
    if not isinstance(d, list) or not d:
        raise SystemExit("SCHEMA ERROR: no deal list found in input")
    return d


def validate_schema(deals):
    """loud schema validation (REV-026 §2 run 2): fail on missing keys, report field inventory."""
    missing = {f: 0 for f in REQUIRED_DEAL_FIELDS}
    for x in deals:
        for f in REQUIRED_DEAL_FIELDS:
            if f not in x or x.get(f) in (None, ""):
                missing[f] += 1
    bad = {k: v for k, v in missing.items() if v}
    if bad:
        raise SystemExit(f"SCHEMA ERROR: required deal fields missing in {len(deals)} deals: {bad}")
    has_vol = sum(1 for x in deals if "volume" in x and x.get("volume") is not None)
    return {"deals": len(deals), "volume_present": has_vol,
            "volume_usable_in_key": has_vol == len(deals),
            "keys_sample": sorted(deals[0].keys())}


def parse_opens(deals):
    """positionId -> list of open deals sorted by eventTime (type in {open,buy,sell})."""
    out = {}
    types_seen = {}
    for x in deals:
        t = str(x.get("type", "")).strip().lower()
        types_seen[t] = types_seen.get(t, 0) + 1
        is_open = t in ("open", "buy", "sell", "0")
        if not is_open:
            continue
        pid = str(x.get("positionId"))
        out.setdefault(pid, []).append(x)
    for pid in out:
        out[pid].sort(key=lambda z: str(z.get("eventTime", "")))
    return out, types_seen


def norm_sym(inst):
    s = str(inst).upper().replace("/", "").replace("_", "").replace("-", "")
    for k in ("EURUSD", "GBPJPY", "XAUUSD", "XAGUSD"):
        if k in s: return k
    return None


def deal_uid(pid, d):
    """identity of an OPEN deal: dealId when present (Exness standard; required so
    that sibling slices of one position — sharing positionId — can each match)."""
    did = d.get("dealId") or d.get("deal_id")
    return str(did) if did else str(pid)


def match_rows(seed, opens, use_volume):
    """match ledger rows to position opens; returns [(trade, deal, ambiguity)]."""
    keys = {}
    for pid, dl in opens.items():
        for d in dl:
            sym = norm_sym(d.get("instrument"))
            dr = "BUY" if str(d.get("direction", "")).lower() in ("buy", "0") else "SELL"
            if use_volume:
                key = (sym, dr, round(float(d["price"]), 3), round(float(d.get("volume", 0)), 2))
            else:
                key = (sym, dr, round(float(d["price"]), 3))
            keys.setdefault(key, []).append((pid, d))
    used = set()
    rows = []
    unmatched = []
    for t in sorted(seed, key=lambda z: z["timestamp"]):
        sym = PAIR2SYM[t["pair"]]
        if use_volume:
            key = (sym, t["direction"], round(float(t["entryPrice"]), 3), round(float(t["size"]), 2))
        else:
            key = (sym, t["direction"], round(float(t["entryPrice"]), 3))
        cands = [c for c in keys.get(key, []) if deal_uid(c[0], c[1]) not in used]
        if not cands:
            unmatched.append({"id": t["id"], "pair": t["pair"], "key": str(key)})
            continue
        pid, d = cands[0]
        used.add(deal_uid(pid, d))
        rows.append((t, d, max(0, len(cands) - 1)))
    return rows, unmatched


def sim_p6(t, open_iso, next_bar=True):
    """P6 causal replay. next_bar=True (PRIMARY): walk starts at the bar AFTER the
    open minute (REV-018 convention). False = inclusive (dual report)."""
    sym = PAIR2SYM[t["pair"]]
    b = np.load(f"{DATA}/{sym}_M1_bid.npz"); a = np.load(f"{DATA}/{sym}_M1_ask.npz")
    ts = b["ts"]
    m = int(dt.datetime.fromisoformat(open_iso.replace("Z", "+00:00")).timestamp()) // 60
    day_end = (m // 1440) * 1440 + 1439
    i0 = int(np.searchsorted(ts, m)) + (1 if next_bar else 0)
    i1 = int(np.searchsorted(ts, day_end, "right"))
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
    schema = validate_schema(deals)
    opens, types_seen = parse_opens(deals)
    use_volume = schema["volume_usable_in_key"]
    rows, unmatched = match_rows(seed, opens, use_volume)
    res = {"task": "T-2.7 P6-over-83 binding rerun (REV-026 specs)",
           "generated_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
           "input": raw_deals_path, "deals_total": len(deals), "deal_types": types_seen,
           "schema_validation": schema, "positions_with_opens": len(opens),
           "matched_rows": len(rows), "of_rows": len(seed), "unmatched_rows": unmatched,
           "matching_key": "symbol+dir+entry±0.001+volume" if use_volume else "symbol+dir+entry±0.001 (no volume)"}

    offset_cache = {}
    def offset_pips(t, open_iso, price):
        sym = PAIR2SYM[t["pair"]]
        key = (sym, open_iso[:16])
        if key in offset_cache: return offset_cache[key]
        b = np.load(f"{DATA}/{sym}_M1_bid.npz"); a = np.load(f"{DATA}/{sym}_M1_ask.npz")
        ts = b["ts"]; m = int(dt.datetime.fromisoformat(open_iso.replace("Z", "+00:00")).timestamp()) // 60
        i = int(np.searchsorted(ts, m))
        if i < len(ts) and abs(int(ts[i]) - m) <= 2:
            mid = (float(b["c"][i]) + float(a["c"][i])) / 2
            v = round(abs(float(price) - mid) / PIP[sym], 3)
        else:
            v = None
        offset_cache[key] = v
        return v

    def evaluate(next_bar):
        ok = n = 0
        amb_ok = amb_n = 0
        opens_cnt = 0
        per, mism = {}, []
        for t, d, amb in rows:
            led = ledger_class(t)
            if led == "BE": continue
            n += 1
            out, isl, itp = sim_p6(t, d["eventTime"], next_bar=next_bar)
            match = (out == led)
            ok += match
            per.setdefault(t["pair"], [0, 0]); per[t["pair"]][1] += 1; per[t["pair"]][0] += match
            if amb == 0:
                amb_n += 1; amb_ok += match
            if out == "OPEN": opens_cnt += 1
            if not match:
                cause = "open_at_day_end" if out == "OPEN" else f"sim_{out}_vs_ledger_{led}"
                mism.append({"id": t["id"], "pair": t["pair"], "ledger": led, "sim": out,
                             "cause": cause, "open_utc": d["eventTime"], "price": d["price"],
                             "ambiguity": amb, "sl_idx": isl, "tp_idx": itp})
        return {"matched": ok, "n": n, "pct": round(100 * ok / n, 1) if n else None,
                "binding_ge_90": (ok / n >= 0.90) if n else None,
                "unambiguous": {"matched": amb_ok, "n": amb_n,
                                "pct": round(100 * amb_ok / amb_n, 1) if amb_n else None,
                                "binding_ge_90": (amb_ok / amb_n >= 0.90) if amb_n else None},
                "open_at_day_end": opens_cnt, "open_material_gt2": opens_cnt > 2,
                "per_pair": {k: f"{v[0]}/{v[1]}" for k, v in per.items()}, "mismatches": mism}

    res["p6_primary_nextbar"] = evaluate(True)
    res["p6_inclusive_dual"] = evaluate(False)

    offsets = {}
    for t, d, amb in rows:
        v = offset_pips(t, d["eventTime"], d["price"])
        if v is not None:
            offsets.setdefault(t["pair"], []).append(v)
    res["offsets_open_by_pair"] = {k: {"n": len(v), "median_pips": round(float(np.median(v)), 2),
                                       "max_pips": round(float(max(v)), 2)} for k, v in offsets.items()}
    json.dump(res, open(OUT, "w"), indent=1)
    print("schema:", json.dumps(schema))
    print("matched:", res["matched_rows"], "/", res["of_rows"], "| key:", res["matching_key"])
    for tag in ("p6_primary_nextbar", "p6_inclusive_dual"):
        r = res[tag]
        print(tag, "->", r["matched"], "/", r["n"], f"= {r['pct']}%", "| unamb:", r["unambiguous"]["matched"], "/", r["unambiguous"]["n"],
              "| OPEN:", r["open_at_day_end"], "| binding>=90:", r["binding_ge_90"])
    print("saved:", OUT)


if __name__ == "__main__":
    p = sys.argv[1] if len(sys.argv) > 1 else "/home/user/workroom-stage/T-1.2-broker-deals-fixture-6pos.json"
    run(p)
