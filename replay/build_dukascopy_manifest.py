#!/usr/bin/env python3
"""
T-2.1 manifest builder: merge monthly chunks per symbol/side into final npz files,
compute coverage, gap inventory, SHA-256 hashes, and write the manifest JSON.

Gap accounting: minutes with no bar are expected on weekends / market closures.
We report (a) total missing minutes vs calendar span, (b) missing minutes INSIDE
the expected trading week (Sun 21:00 UTC - Fri 21:00 UTC) split into runs,
biggest runs listed, and (c) per-month counts.
"""
import os, json, hashlib, datetime as dt
import numpy as np

BASE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(BASE, "data")
OUT = os.path.join(BASE, "dukascopy_manifest.json")

SYMBOLS = ["EURUSD", "GBPJPY", "XAUUSD", "XAGUSD"]
SIDES = ["bid", "ask"]

def sha256_file(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

def ts_to_iso(minutes):
    return dt.datetime.fromtimestamp(minutes * 60, tz=dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

def in_expected_week(minutes):
    """Sun 21:00 UTC through Fri 21:00 UTC (typical FX open window)."""
    d = dt.datetime.fromtimestamp(minutes * 60, tz=dt.timezone.utc)
    wd = d.weekday()  # Mon=0..Sun=6
    h = d.hour
    if wd == 6:  # Sunday
        return h >= 21
    if wd == 5:  # Saturday
        return False
    if wd == 4:  # Friday
        return h < 21
    return True

def classify_gap(sym, n_missing, first_in, last_in):
    """Classify an in-week missing run: structural (daily break / holiday) vs unexplained."""
    d0 = dt.datetime.fromtimestamp(first_in * 60, tz=dt.timezone.utc)
    d1 = dt.datetime.fromtimestamp(last_in * 60, tz=dt.timezone.utc)
    # metals daily break: 60-62 min starting ~21:59 UTC
    # metals daily break: 60-62 min. Last bar before gap is at 20:59 or 21:59 UTC, so the
    # first MISSING minute (d0) is 21:00 or 22:00 UTC (the break shifts 1h with DST).
    if sym in ("XAUUSD", "XAGUSD") and 58 <= n_missing <= 62 and d0.hour in (21, 22) and d0.minute <= 10:
        return "metals_daily_break"
    # holiday-scale closure: > 8h missing inside the week
    if n_missing >= 480:
        return "holiday_or_market_closure"
    # FX daily rollover: short gaps near 20:55-22:10 UTC
    if sym in ("EURUSD", "GBPJPY") and n_missing <= 15 and ((d0.hour == 21) or (d0.hour == 20 and d0.minute >= 50) or (d0.hour == 22 and d0.minute <= 10)):
        return "fx_daily_rollover"
    return "unexplained"

def gap_stats(ts, sym="EURUSD"):
    """ts sorted int64 minutes. Returns gap inventory."""
    diffs = np.diff(ts)
    total_span = int(ts[-1] - ts[0])
    missing_total = int(total_span - (len(ts) - 1))

    # missing runs inside expected trading week
    runs = []
    cur_start = None
    for i, d in enumerate(diffs):
        if d > 1:
            s = int(ts[i] + 1); e = int(ts[i + 1] - 1)
            # clip to expected-week minutes
            n_in = 0
            first_in = None; last_in = None
            for m in range(s, min(e, s + 20000) + 1):
                if in_expected_week(m):
                    n_in += 1
                    if first_in is None: first_in = m
                    last_in = m
            if n_in > 0:
                runs.append((n_in, first_in, last_in))
    runs.sort(key=lambda r: -r[0])
    missing_in_week = sum(r[0] for r in runs)
    cls_totals = {}
    for n, a, b in runs:
        c = classify_gap(sym, int(n), a, b)
        cls_totals[c] = cls_totals.get(c, 0) + int(n)
    unexplained_runs = [(n, a, b) for n, a, b in runs if classify_gap(sym, int(n), a, b) == "unexplained"]
    return {
        "span_minutes": total_span,
        "bars": int(len(ts)),
        "missing_minutes_calendar": missing_total,
        "missing_minutes_in_expected_week": int(missing_in_week),
        "gap_runs_in_week": len(runs),
        "missing_minutes_by_class": cls_totals,
        "unexplained_runs": len(unexplained_runs),
        "unexplained_missing_minutes": int(sum(r[0] for r in unexplained_runs)),
        "top_gaps": [
            {"missing_minutes": int(n), "from": ts_to_iso(a), "to": ts_to_iso(b), "class": classify_gap(sym, int(n), a, b)} for n, a, b in runs[:10]
        ],
        "top_unexplained_gaps": [
            {"missing_minutes": int(n), "from": ts_to_iso(a), "to": ts_to_iso(b)} for n, a, b in sorted(unexplained_runs, key=lambda r: -r[0])[:10]
        ],
    }

def main():
    manifest = {
        "task": "T-2.1 Dukascopy M1 manifest",
        "generated_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "spec": {
            "source": "Dukascopy public datafeed (tick-derived M1 candles)",
            "tool": "dukascopy-python 7.0.0 (PyPI), data feed API version=1",
            "endpoint": "https://datafeed.dukascopy.com/datafeed/",
            "interval": "M1",
            "sides": "BID + ASK (dual-side)",
            "requested_range_utc": ["2024-01-01T00:00:00Z", "2026-12-21T23:59:59Z"],
            "symbols_requested": SYMBOLS,
            "aggregation_rule": "M15/H1/H4/D1 aggregated inside the harness from M1 (single source of truth)",
            "storage": "repo replay/data/*.npz (arrays ts[min since epoch UTC], o,h,l,c,v float64)",
            "excluded_from_repo": "yes - manifest in ARTIFACTS"
        },
        "symbols": {},
    }

    for sym in SYMBOLS:
        entry = {"sides": {}}
        for side in SIDES:
            key = f"{sym}_{side}"
            chunks = sorted(
                f for f in os.listdir(DATA)
                if f.startswith(f"_chunk_{key}_") and f.endswith(".npz")
            )
            if not chunks:
                entry["sides"][side] = {"error": "no chunks"}
                continue
            arrs = {"ts": [], "o": [], "h": [], "l": [], "c": [], "v": []}
            n_months = 0
            for f in chunks:
                z = np.load(os.path.join(DATA, f))
                for k in arrs:
                    arrs[k].append(z[k])
                n_months += 1
            ts = np.concatenate(arrs["ts"]); o = np.concatenate(arrs["o"]); h = np.concatenate(arrs["h"])
            l = np.concatenate(arrs["l"]); c = np.concatenate(arrs["c"]); v = np.concatenate(arrs["v"])
            # sort + dedupe by ts (keep last)
            order = np.argsort(ts, kind="stable")
            ts, o, h, l, c, v = ts[order], o[order], h[order], l[order], c[order], v[order]
            keep = np.concatenate(([True], ts[1:] != ts[:-1]))
            ts, o, h, l, c, v = ts[keep], o[keep], h[keep], l[keep], c[keep], v[keep]
            outfn = os.path.join(DATA, f"{sym}_M1_{side}.npz")
            np.savez_compressed(outfn, ts=ts, o=o, h=h, l=l, c=c, v=v)
            g = gap_stats(ts, sym)
            entry["sides"][side] = {
                "file": os.path.relpath(outfn, BASE),
                "sha256": sha256_file(outfn),
                "size_bytes": os.path.getsize(outfn),
                "rows": int(len(ts)),
                "first_ts_utc": ts_to_iso(int(ts[0])),
                "last_ts_utc": ts_to_iso(int(ts[-1])),
                "months_merged": n_months,
                "duplicates_removed": int(len(ts) - int(keep.sum())),
                "gaps": g,
                "price_range": {"min_low": float(np.min(l)), "max_high": float(np.max(h))},
            }
        # cross-side summary
        try:
            b = entry["sides"]["bid"]; a = entry["sides"]["ask"]
            entry["rows_bid_vs_ask"] = [b["rows"], a["rows"]]
            if b.get("rows") and a.get("rows"):
                entry["first_last_match"] = (b["first_ts_utc"] == a["first_ts_utc"] and b["last_ts_utc"] == a["last_ts_utc"])
        except Exception:
            pass
        manifest["symbols"][sym] = entry

    json.dump(manifest, open(OUT, "w"), indent=1)
    print("manifest written:", OUT)

if __name__ == "__main__":
    main()
