#!/usr/bin/env python3
"""
Expand the owner deal history (50 positions) into the 83-slice deal list needed
by the T-2.7 harness: each ledger slice gets its position's REAL broker open
time (position-level open_time) + entry price + volume.

Output: /home/user/workroom-stage/T-1.2-owner-raw-deals-dec-83slices.json (shaped
as a deal list for replay/t27_p6_rerun.py: keys positionId, instrument,
direction, price, volume, eventTime, type).

Deterministic 1:1 expansion: ledger order + linkage map from
T-1.2-position-linkage-final.json (50/50 matched, 83/83 slices assigned).
"""
import json

LEDGER = "/home/user/smc-app-live/trades.json"
OWNER = "/home/user/uploads/exness_deal_history_dec_2026.json"
LINK = "/home/user/workroom-stage/T-1.2-position-linkage-final.json"
OUT = "/home/user/workroom-stage/T-1.2-owner-raw-deals-dec-83slices.json"
PAIR2SYM = {"EUR/USD": "EURUSD", "GBP/JPY": "GBPJPY", "XAU/USD": "XAUUSD", "XAG/USD": "XAGUSD"}


def main():
    led = json.load(open(LEDGER))
    art = json.load(open(LINK))
    pos = {str(p["position_id"]): p for p in json.load(open(OWNER))["deals"]}
    ledmap = {t["id"]: t for t in led}

    out = []
    for pid, v in art["link"].items():
        p = pos[pid]
        event = p["open_time"].replace(" ", "T")  # UTC, no Z suffix needed by harness
        for sid in v["slices"]:
            t = ledmap[sid]
            out.append({
                "positionId": pid,
                "dealId": sid,
                "instrument": PAIR2SYM[t["pair"]],
                "direction": "buy" if t["direction"].upper() == "BUY" else "sell",
                "price": float(t["entryPrice"]),
                "volume": float(t["size"]),
                "eventTime": event,
                "type": "open",
            })
    # harness expects a deal list (or {"deals": [...]})
    json.dump({"deals": out, "note": "T-1.2 expansion: 83 ledger slices with real broker position open_time"},
              open(OUT, "w"), indent=1)
    print("wrote", OUT, "n =", len(out))


if __name__ == "__main__":
    main()
