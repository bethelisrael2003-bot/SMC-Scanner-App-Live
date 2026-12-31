#!/usr/bin/env bash
# ── D11 replay-fixture fetch (manifest-keyed, HTTPS only, fail-closed) ───────
# Fetches the T-2.1 Dukascopy M1 fixtures into replay/data/ ONLY from a trusted
# HTTPS source, then verifies SIZE + SHA-256 against replay/data-manifest.json
# before any harness may use them (REV-076 §3 · SEC-013 §5 · REV-078 §5).
#
# Fixtures are git-ignored and must never be committed (replay/data/).
# No credentials are read, written, or sent by this script.
#
# Source resolution (first that is set):
#   REPLAY_DATA_BASE_URL — base URL (https://) where the 8 npz files are hosted
#                          (expected paths: <base>/EURUSD_M1_bid.npz ...)
# Or: copy the 8 files manually into replay/data/ from the verified
#     ARTIFACTS archive and run scripts/verify-replay-data.sh.
#
# Usage:
#   REPLAY_DATA_BASE_URL="https://host/path" bash scripts/fetch-replay-data.sh
#   bash scripts/verify-replay-data.sh
set -u
cd "$(dirname "$0")/.." || exit 1

if [ -z "${REPLAY_DATA_BASE_URL:-}" ]; then
  echo "[fetch-replay-data] REPLAY_DATA_BASE_URL is not set."
  echo "  Set it to an https:// base URL hosting the 8 manifest files, e.g."
  echo "    REPLAY_DATA_BASE_URL=https://example.org/apex-fixtures bash scripts/fetch-replay-data.sh"
  echo "  or copy the 8 .npz files from the ARTIFACTS bundle into replay/data/ and run"
  echo "    bash scripts/verify-replay-data.sh"
  exit 2
fi

case "$REPLAY_DATA_BASE_URL" in
  https://*) : ;;
  *) echo "[fetch-replay-data] FAIL: base URL must be https:// (got: $REPLAY_DATA_BASE_URL)"; exit 1 ;;
esac

mkdir -p replay/data

python3 - <<'PY' || exit 1
import json, os, subprocess, sys

base = os.environ["REPLAY_DATA_BASE_URL"].rstrip("/")
m = json.load(open("replay/data-manifest.json"))
for f in m["files"]:
    name = os.path.basename(f["file"])
    dest = os.path.join("replay", "data", name)
    url = f"{base}/{name}"
    print(f"[fetch-replay-data] GET {url} -> {dest}")
    r = subprocess.run(["curl", "-fsSL", "--proto", "=https", "--tlsv1.2", "-o", dest, url])
    if r.returncode != 0:
        print(f"[fetch-replay-data] FAIL downloading {url} (curl exit {r.returncode})")
        sys.exit(1)
    print(f"  saved {dest} ({os.path.getsize(dest)} bytes)")
PY
rc=$?
if [ $rc -ne 0 ]; then exit $rc; fi

# Fail-closed verification: size + SHA-256 against the manifest.
bash scripts/verify-replay-data.sh
