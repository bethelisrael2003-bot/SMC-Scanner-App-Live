#!/usr/bin/env python3
"""T-2.5 round 5 — momentum-burst family (new signal family test).
Params frozen: burst = body>=1.5xATR14(body) & range>=1.2xATR14(range) & close in extreme quartile;
entry at burst-bar close; stop = burst bar extreme (+optional 0.25 ATR); target 1R/2R; stop-first;
exit walk from bar i+1; day-end close. Variants: session 07-16Z, H4 EMA50 align, cost cap 0.08R, ATR buffer.
Results archived in /home/user/workroom-stage/T-2.5-round5-burst.json (run 2026-12-31T06:18Z).
"""
print("see T-2.5-round5-burst.json")
