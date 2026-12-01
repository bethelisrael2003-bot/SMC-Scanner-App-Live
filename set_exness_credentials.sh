#!/usr/bin/env bash
set -e

if [ "$#" -lt 3 ]; then
  echo "Usage: bash set_exness_credentials.sh <API_KEY> <PRIVATE_KEY> <ACCOUNT_ID> [demo|real]   (default: demo)"
  echo "Example for Real Account:"
  echo "  bash set_exness_credentials.sh 'exnsk-...' 'privkey_hex...' '12345678' real"
  exit 1
fi

API_KEY="$1"
PRIVATE_KEY="$2"
ACCOUNT_ID="$3"
MODE="${4:-demo}"

IS_DEMO="false"
if [ "$MODE" = "demo" ]; then
  IS_DEMO="true"
fi

cat << EOF > /home/user/smc-app-live/.env
EXN_API_KEY="${API_KEY}"
EXN_PRIVATE_KEY="${PRIVATE_KEY}"
EXN_ACCOUNT_ID="${ACCOUNT_ID}"
EXN_DISCOVERY_BASE_URL="https://api.exness-api.com"
EXN_IS_DEMO=${IS_DEMO}
NODE_ENV=production
PORT=3000
VITE_API_URL=http://localhost:3000
EOF

chmod 600 /home/user/smc-app-live/.env
echo "✅ Real/Demo credentials securely written to /home/user/smc-app-live/.env (mode 600, gitignored)"
echo "🚀 Environment configured for: Exness ${MODE^^} Account #${ACCOUNT_ID} (EXN_IS_DEMO=${IS_DEMO})"
