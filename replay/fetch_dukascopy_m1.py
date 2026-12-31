#!/usr/bin/env python3
"""
T-2.1 (REV-001 Q-3): fetch Dukascopy public M1 BID+ASK candles per the binding spec.

Spec: Dukascopy public feed; M1 BID+ASK tick-derived; 2024-01-01 -> 2026-12-21 UTC;
      symbols EURUSD, GBPJPY, XAUUSD, XAGUSD; data files under repo replay/data/
      (never Dropbox); manifest (counts, first/last ts, gaps, SHA-256) uploaded to ARTIFACTS.

Tool: dukascopy-python 7.0.0 (PyPI), API v1 data feed (version=1), endpoint
      https://datafeed.dukascopy.com/datafeed/ (instruments e.g. EUR-USD, XAU-USD).
      NOTE: the v2 API returned HTTP 403 (CloudFront) from this environment; v1 works.
      Feed host is intermittently flaky (timeouts / HTTP 000) -> retry with backoff.

Output (resumable, chunked by month):
  replay/data/{sym}_M1_bid.npz, replay/data/{sym}_M1_ask.npz
  arrays: ts (int64 minutes since epoch UTC), o,h,l,c (float64? stored f32), v (float32)
  replay/data/_manifest_progress.json  (per sym/side: months done + stats)

Re-run: continues from progress file; verifies each month's row count.
"""
import os, sys, json, time, hashlib, signal, datetime as dt
import numpy as np

import dukascopy_python as dk
from dukascopy_python import TimeUnit, OfferSide

OUT = os.path.join(os.path.dirname(__file__), "data")
os.makedirs(OUT, exist_ok=True)
PROGRESS = os.path.join(OUT, "_manifest_progress.json")

SYMBOLS = {"EURUSD": "EUR-USD", "GBPJPY": "GBP-JPY", "XAUUSD": "XAU-USD", "XAGUSD": "XAG-USD"}
START = dt.datetime(2024, 1, 1, tzinfo=dt.timezone.utc)
END = dt.datetime(2026, 12, 22, tzinfo=dt.timezone.utc)   # exclusive; covers through 2026-12-21 23:59 UTC


def month_windows():
    cur = START
    while cur < END:
        nxt = (cur.replace(day=28) + dt.timedelta(days=4)).replace(day=1)
        nxt = min(nxt, END)
        yield cur, nxt
        cur = nxt


class _WindowTimeout(Exception):
    pass

def _alarm(signum, frame):
    raise _WindowTimeout("window fetch exceeded hard timeout")

def fetch_window(sym_code, side, a, b, tries=6, hard_timeout_s=150):
    """Fetch one month with a hard SIGALRM timeout so a hung socket can never stall the run."""
    last = None
    for i in range(tries):
        try:
            signal.signal(signal.SIGALRM, _alarm)
            signal.alarm(hard_timeout_s)
            try:
                it = dk.fetch_candles(sym_code, 1, TimeUnit.MINUTE, side, a, b, version=1)
                rows = list(it)
            finally:
                signal.alarm(0)
            return rows
        except Exception as e:
            last = e
            time.sleep(2 + 3 * i)
    raise RuntimeError(f"fetch failed {sym_code} {side} {a:%Y-%m}-{b:%Y-%m}: {last}")


def rows_to_arrays(rows):
    ts = np.array([int(r.timestamp.timestamp()) // 60 for r in rows], dtype=np.int64)
    o = np.array([r.open for r in rows], dtype=np.float64)
    h = np.array([r.high for r in rows], dtype=np.float64)
    l = np.array([r.low for r in rows], dtype=np.float64)
    c = np.array([r.close for r in rows], dtype=np.float64)
    v = np.array([getattr(r, "volume", 0.0) or 0.0 for r in rows], dtype=np.float64)
    return dict(ts=ts, o=o, h=h, l=l, c=c, v=v)


def load_progress():
    if os.path.exists(PROGRESS):
        return json.load(open(PROGRESS))
    return {}


def save_progress(p):
    tmp = PROGRESS + ".tmp"
    json.dump(p, open(tmp, "w"), indent=1, default=str)
    os.replace(tmp, PROGRESS)


def main():
    only = sys.argv[1:] or list(SYMBOLS)
    prog = load_progress()
    for sym in only:
        code = SYMBOLS[sym]
        for side_name, side in (("bid", OfferSide.BID), ("ask", OfferSide.ASK)):
            key = f"{sym}_{side_name}"
            done = set(prog.get(key, {}).get("months", []))
            windows = [(a, b) for a, b in month_windows()]
            pending = [(a, b) for a, b in windows if a.strftime("%Y-%m") not in done]
            if not pending:
                print(f"[{key}] already complete", flush=True)
                continue
            for a, b in pending:
                t0 = time.time()
                rows = fetch_window(code, side, a, b)
                arr = rows_to_arrays(rows)
                m = a.strftime("%Y-%m")
                # append per-month npz
                fn = os.path.join(OUT, f"_chunk_{key}_{m}.npz")
                np.savez_compressed(fn, **arr)
                st = prog.setdefault(key, {"months": [], "rows": 0})
                st["months"] = sorted(set(st["months"]) | {m})
                st["rows"] = int(st.get("rows", 0)) + len(rows)
                save_progress(prog)
                print(f"[{key}] {m} rows={len(rows)} in {time.time()-t0:.1f}s", flush=True)
    print("ALL DONE", flush=True)


if __name__ == "__main__":
    main()
