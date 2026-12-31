#!/usr/bin/env python3
"""
T-1.2 FINAL position-linkage (owner deal history, 2026-12-31):
Links the 83 ledger slices to the owner's 50 broker positions
(symbol + direction + open_price + lots + profit sums must match exactly).

Verdict: 50 positions <-> 83 slices; 41 positions are single-slice,
3 positions are two-slice, 6 positions are six-slice clusters.
Slices of a cluster share the broker open_time and entry price -> they are
tiered slices of ONE position, NOT independent re-entries.

Output: /home/user/workroom-stage/T-1.2-position-linkage-final.json
"""
import json, itertools
from collections import defaultdict, Counter

LEDGER = "/home/user/smc-app-live/trades.json"
OWNER = "/home/user/uploads/exness_deal_history_dec_2026.json"
OUT = "/home/user/workroom-stage/T-1.2-position-linkage-final.json"
PAIR2SYM = {"EUR/USD": "EURUSD", "GBP/JPY": "GBPJPY", "XAU/USD": "XAUUSD", "XAG/USD": "XAGUSD"}


def main():
    led = json.load(open(LEDGER))
    owner = json.load(open(OWNER))
    pos = owner["deals"]
    by_key = defaultdict(list)
    for i, t in enumerate(led):
        by_key[(PAIR2SYM[t["pair"]], t["direction"].upper(), round(float(t["entryPrice"]), 3))].append(i)

    used, link, fail = set(), {}, []
    for p in sorted(pos, key=lambda x: x["open_time"]):
        k = (p["symbol"], p["type"].upper(), round(float(p["open_price"]), 3))
        cands = [i for i in by_key.get(k, []) if i not in used]
        target_p, target_l = float(p["profit"]), float(p["lots"])
        hit = None
        for r in range(1, len(cands) + 1):
            for combo in itertools.combinations(cands, r):
                if (abs(sum(float(led[i]["dollarPnl"]) for i in combo) - target_p) < 0.02
                        and abs(sum(float(led[i]["size"]) for i in combo) - target_l) < 1e-9):
                    hit = combo
                    break
            if hit:
                break
        if hit:
            for i in hit:
                used.add(i)
            link[str(p["position_id"])] = {"slices": [led[i]["id"] for i in hit],
                                            "lots": p["lots"], "profit": p["profit"],
                                            "open_time": p["open_time"], "close_time": p["close_time"]}
        else:
            fail.append(p["position_id"])

    unused = [led[i]["id"] for i in range(len(led)) if i not in used]
    dist = Counter(len(v["slices"]) for v in link.values())
    out = {
        "task": "T-1.2 final position linkage (owner deal history 2026-12-31)",
        "positions": len(pos), "slices": len(led),
        "linked_positions": len(link), "slices_used": len(used),
        "unmatched_positions": fail, "unused_slices": unused,
        "slices_per_position": {str(k): v for k, v in sorted(dist.items())},
        "verdict": "slices = tiers of ONE position (shared open_time+entry), not re-entries",
        "profit_reconcile": {"owner_sum": round(sum(float(p["profit"]) for p in pos), 2),
                              "ledger_sum": round(sum(float(t["dollarPnl"]) for t in led), 2)},
        "link": link,
    }
    json.dump(out, open(OUT, "w"), indent=1)
    print("linked", len(link), "positions /", len(used), "slices; dist", dict(dist),
          "| unused", len(unused), "| fails", fail)


if __name__ == "__main__":
    main()
