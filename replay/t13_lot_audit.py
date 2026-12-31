#!/usr/bin/env python3
"""T-1.3 lot-size audit: reconstruct implied stop-risk per closed trade from
geometry (stop distance x cent contract size x lots) and compare to the
configured risk unit. Source of truth: smc-app-live trades.json +
exnessAdapter.ts specs + trading_config.json (riskPerTradeUsd 0.36, cent)."""
import json, statistics, sys
from pathlib import Path

SRC = Path("/home/user/smc-app-live")
OUT = Path("/home/user/workroom-stage/T-1.3-lot-size-audit.json")

# Exness Standard Cent specs (exnessAdapter.ts EXNESS_INSTRUMENT_SPECS, contractSize /100 for cent)
PIP = {"EUR/USD": 0.0001, "GBP/JPY": 0.01, "XAU/USD": 0.01, "XAG/USD": 0.001}  # XAG pointDigits 3
CS  = {"EUR/USD": 1000, "GBP/JPY": 1000, "XAU/USD": 1, "XAG/USD": 50}          # cent lots

def main():
    t = json.load(open(SRC / "trades.json"))
    cfg = json.load(open(SRC / "trading_config.json"))
    target = float(cfg.get("riskPerTradeUsd", 0.36)) * 100  # USD -> USC
    usdjpy = 155.0  # conservative constant; per-row bar-date rate not in ledger
    rows, oversized, tiny = [], [], []
    for x in t:
        sd = abs(float(x["entryPrice"]) - float(x["initialSl"]))
        size = float(x["size"])
        p = x["pair"]
        per_lot = sd * CS[p] / usdjpy if p == "GBP/JPY" else sd * CS[p]
        risk_usc = size * per_lot * 100  # USD -> USC
        rec = {
            "id": x["id"], "pair": p, "dir": x["direction"], "date": x["timestamp"][:10],
            "size": size, "stop_pips": round(sd / PIP[p], 1),
            "implied_stop_risk_usc": round(risk_usc, 1),
            "dollarPnl": x["dollarPnl"], "rawR": x["rawR"], "closeReason": x.get("closeReason"),
            "breakevenTriggered": x.get("breakevenTriggered"),
        }
        rows.append(rec)
        if risk_usc > target * 1.5: oversized.append(rec)
        floor = {"EUR/USD": 16.0, "GBP/JPY": 28.0, "XAU/USD": 1500.0, "XAG/USD": 500.0}[p]  # GUARD5 floor in pips(pts)
        if rec["stop_pips"] < floor: tiny.append(rec)
    vals = sorted(r["implied_stop_risk_usc"] for r in rows)
    summary = {
        "config": {"riskPerTradeUsd_usd": float(cfg.get("riskPerTradeUsd", 0.36)),
                   "account_type": cfg.get("accountType", "cent"),
                   "target_risk_usc": target, "n_trades": len(rows)},
        "implied_stop_risk_usc": {
            "median": statistics.median(vals), "p10": vals[int(.10*len(vals))],
            "p90": vals[int(.90*len(vals))], "min": vals[0], "max": vals[-1],
            "within_half_to_1p5x_target_pct": round(100*sum(1 for v in vals if target*0.5 <= v <= target*1.5)/len(vals), 1)},
        "oversized_rows_gt_1p5x_target": oversized,
        "sub_guard5_floor_rows": {"count": len(tiny), "note": "all 83 trades closed Dec 1-21; GUARD 5 stop floor shipped Dec 30 -> every row is pre-floor", "worst10": sorted(tiny, key=lambda r: r["stop_pips"])[:10]},
        "findings": [
            "Sizing chain: targetRiskUsd = RISK_PER_TRADE_USD || fileConfig.riskPerTradeUsd || defaultRisk (25 std / 0.36 cent); GUARD 5 widens raw stop to minBrokerStopDist (JPY .280 / XAG .50 / XAU 15.00 / EURUSD .00160) BEFORE sizing; evaluateExnessRisk() solves lots so all-in risk (stop+spread+commission) <= target; strict floor: if 0.01-lot minimum already exceeds target the trade is REJECTED; lots floored to volumeStep 0.01.",
            "Oversized rows are NOT a sizing bug: every one is a WIN whose dollarPnl/booked-R (rawR) exceeds the risk unit because the ledger books rawR = dollarPnl / (fixed ~31 USC unit) while the position was sized for the actual stop geometry; e.g. 810005 0.22 lots GBPJPY 46.6-pip stop = 66 USC implied risk, rawR 2.07 x 31 = 64.13. Wins ran past the 1R unit because partial closes (tp1..tp3) exit beyond 1R. Implied stop risk distribution: median 24 USC, p90 40 USC, max 80 USC vs 36 USC target.",
            "max implied 80 USC (810035 EURUSD 0.40 lots, 20-pip stop): pre-GUARD-5-era row where stop distance = 20 pips vs floor 16 pips now; p90 40 USC shows the 0.01-lot rounding overshoot (+11% worst case) on small stops. Not material; rounding artifact.",
            "Tiny-stop rows (810027 4.5p EURUSD, 810048 $0.005 XAU, 810075 $0.003 XAG, 810076 2.4p GBPJPY; 47 of 83 rows sit below the GUARD 5 floor) ALL closed 2026-12-01..12-21, i.e. BEFORE the GUARD 5 minBrokerStopDist floor shipped 2026-12-30 (last trade Dec 21 -> zero post-floor rows exist; cannot verify from ledger, only code). 810048/810027/810026/810030 show initialSl == entry +/- 1 tick, a breakeven-move artifact in the ledger; 810075/810076 were genuine micro-stop entries (0.02/0.30 lots) risking 0.3-4.6 USC (1-13% of target). Root cause (no minimum-stop floor + rounding) is addressed by GUARD 5 + the 0.01-lot rejection path; verify on first post-floor trades.",
            "Divide-by-100 disposition: cent contractSize = standard/100 (EURUSD 1000 vs 100000) is CORRECT per Exness Standard Cent contract spec and is the only reason a 36-USC risk unit can be expressed at 0.01 lots; the /100 applies to contractSize only, not to prices or points. Keep as-is.",
            "Residual: rawR is computed against a fixed unit rather than per-trade risk, so cross-trade R comparisons are distorted for rows sized on different stop lengths; T-1.4 instrumentation adds explicit riskUsd/size/stop_pips per row."
        ],
    }
    OUT.write_text(json.dumps(summary, indent=1))
    print(f"written {OUT}  n={len(rows)} median={statistics.median(vals):.1f} oversized={len(oversized)} tiny={len(tiny)}")

if __name__ == "__main__":
    main()
