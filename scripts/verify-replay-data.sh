#!/usr/bin/env bash
# ── D11 replay-fixture verification (fail-closed, no network) ────────────────
# Verifies replay/data/*.npz against replay/data-manifest.json (T-2.1 Dukascopy M1,
# 8 files, SHA-256 each). Every check must pass before any G3 harness run:
#   · file exists, size matches, SHA-256 matches the manifest byte-for-byte.
# Fixtures are NEVER committed (replay/data/ is git-ignored): see fetch-replay-data.sh.
# Usage: bash scripts/verify-replay-data.sh
# Exit: 0 = all verified, 1 = missing/mismatch (fail-closed).
set -u
cd "$(dirname "$0")/.." || exit 1

if ! command -v python3 >/dev/null 2>&1; then
  echo "[verify-replay-data] python3 required" >&2
  exit 1
fi

python3 - <<'PY'
import hashlib, json, os, sys

manifest_path = "replay/data-manifest.json"
if not os.path.exists(manifest_path):
    print("[verify-replay-data] FAIL: replay/data-manifest.json missing")
    sys.exit(1)
m = json.load(open(manifest_path))
files = m.get("files") or []
if len(files) != 8:
    print(f"[verify-replay-data] FAIL: manifest has {len(files)} files, expected 8")
    sys.exit(1)

ok = 0
bad = 0
for f in files:
    path = f["file"]
    if not os.path.exists(path):
        # also accept the file living under replay/ directly (file entries are "data/X.npz")
        alt = os.path.join("replay", path)
        if os.path.exists(alt):
            path = alt
        else:
            print(f"  MISSING  {path}")
            bad += 1
            continue
    size = os.path.getsize(path)
    if size != f["size_bytes"]:
        print(f"  SIZE MISMATCH  {path}: {size} != {f['size_bytes']}")
        bad += 1
        continue
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    digest = h.hexdigest()
    if digest != f["sha256"]:
        print(f"  SHA256 MISMATCH  {path}: {digest[:16]}... != {f['sha256'][:16]}...")
        bad += 1
        continue
    ok += 1
    print(f"  OK  {path}  ({size} bytes, sha256 {digest[:16]}...)")

if bad:
    print(f"\n[verify-replay-data] FAIL — {ok}/8 verified, {bad} missing/mismatch. Fixtures must be re-fetched (scripts/fetch-replay-data.sh).")
    sys.exit(1)
print(f"\n[verify-replay-data] PASS — 8/8 fixtures verified against the T-2.1 manifest.")
sys.exit(0)
PY
