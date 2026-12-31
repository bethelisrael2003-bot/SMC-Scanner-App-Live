#!/usr/bin/env bash
# SEC-L5: secrets are NEVER accepted as command-line arguments (argv is visible in
# shell history and the process list via `ps`). Provide them via environment
# variables or interactively on stdin instead:
#
#   EXN_API_KEY=... EXN_PRIVATE_KEY=... EXN_ACCOUNT_ID=... bash set_exness_credentials.sh [demo|real]
#   # or: bash set_exness_credentials.sh   (prompts; secrets are not echoed)
set -e

MODE="${1:-demo}"
IS_DEMO="false"
if [ "$MODE" = "demo" ]; then
  IS_DEMO="true"
fi

if [ -z "${EXN_API_KEY:-}" ]; then
  read -r -p "Exness API key: " EXN_API_KEY
fi
if [ -z "${EXN_PRIVATE_KEY:-}" ]; then
  read -r -s -p "Exness private key (hidden): " EXN_PRIVATE_KEY
  echo
fi
if [ -z "${EXN_ACCOUNT_ID:-}" ]; then
  read -r -p "Exness account id: " EXN_ACCOUNT_ID
fi

if [ -z "$EXN_API_KEY" ] || [ -z "$EXN_PRIVATE_KEY" ] || [ -z "$EXN_ACCOUNT_ID" ]; then
  echo "ERROR: API key, private key and account id are all required (env or stdin)." >&2
  echo "Usage: EXN_API_KEY=... EXN_PRIVATE_KEY=... EXN_ACCOUNT_ID=... bash set_exness_credentials.sh [demo|real]" >&2
  exit 1
fi

umask 077
cat << EOF > /home/user/smc-app-live/.env
EXN_API_KEY="${EXN_API_KEY}"
EXN_PRIVATE_KEY="${EXN_PRIVATE_KEY}"
EXN_ACCOUNT_ID="${EXN_ACCOUNT_ID}"
EXN_DISCOVERY_BASE_URL="https://api.exness-api.com"
EXN_IS_DEMO=${IS_DEMO}
NODE_ENV=production
PORT=3000
VITE_API_URL=http://localhost:3000
EOF

chmod 600 /home/user/smc-app-live/.env
echo "✅ Real/Demo credentials securely written to /home/user/smc-app-live/.env (mode 600, gitignored)"
echo "🚀 Environment configured for: Exness ${MODE^^} Account #${EXN_ACCOUNT_ID} (EXN_IS_DEMO=${IS_DEMO})"
