# APEX SMC Trading System — Deployment & Operations Runbook

## 1. System Requirements & Prerequisites

* **Runtime:** Node.js 20.x or higher (LTS recommended)
* **Package Manager:** npm 10.x or higher
* **Primary Cloud Infrastructure:** Render (Web Service for Backend) + Vercel (Static Web Frontend)
* **Mobile Runtime:** Capacitor 6 / Android SDK 34+

---

## 2. Environment Variables Configuration

Copy `.env.example` to `.env` and configure the following parameters:

| Variable | Type | Description | Default / Example |
| :--- | :--- | :--- | :--- |
| `PORT` | Number | HTTP listener port for Express backend | `3000` |
| `EXN_API_KEY` | String | Exness OpenAPI public key | Configured in broker portal |
| `EXN_PRIVATE_KEY` | String | Ed25519 private key (128-char hex or PEM format) | Asymmetric private key |
| `EXN_ACCOUNT_ID` | String | Exness Standard Cent or Demo account number | `11001126925` |
| `EXN_IS_DEMO` | Boolean | Toggles between Demo and Real live execution | `false` (Real Standard Cent) |
| `EXN_SERVER` | String | Exness trading cluster designation | `real` / `trial` |
| `EXN_CENT_MODE` | Boolean | Enables USC cent multiplier (1 USD = 100 USC) | `true` |
| `ADMIN_SECRET` | String | Secret key for administrative and log endpoints | Strong random string |
| `CORS_ORIGIN` | String | Permitted cross-origin domain | `https://smc-scanner-frontend.vercel.app` |
| `CAPITAL_API_KEY` | String | Legacy Capital.com key (Optional / Read-Only) | Legacy archival |
| `DISABLE_CAPITAL_SYNC` | Boolean | Disables legacy Capital.com background polls | `true` |

> ⚠️ **Security Warning:** Never commit `.env` or API credentials to git. The `.gitignore` file enforces exclusion of sensitive environment files and private keys.

---

## 3. Local Installation & Verification

```bash
# 1. Clone repository
git clone git@github.com:bethelisrael2003-bot/SMC-Scanner-App-Live.git
cd SMC-Scanner-App-Live

# 2. Install dependencies
npm install

# 3. Build production bundles
npm run build

# 4. Run automated test suites
# Position Lifecycle & In-Flight Management (BE sync, Friday flattener, News auto-protect)
npx tsx test_position_lifecycle.ts

# Closed Deals Reconciliation (Win rate, realized cent profit)
npx tsx test_exness_deals_sync.ts

# Exness Migration & Cryptographic Signing Suite (22 Acceptance Tests)
npx tsx test_exness_migration.ts

# Broker Data Separation Audit (Exness vs Capital.com Isolation)
npx tsx test_broker_analytics_separation.ts
```

---

## 4. Production Cloud Deployment

### 4.1 Backend (Render Web Service)
1. Link GitHub repository `bethelisrael2003-bot/SMC-Scanner-App-Live` on Render.
2. Configure build and start commands:
   * **Build Command:** `npm install && npm run build`
   * **Start Command:** `node dist/server.cjs`
   * **Instance Type:** Starter (Node.js 20 LTS)
3. Set Environment Variables in Render Dashboard (`EXN_API_KEY`, `EXN_PRIVATE_KEY`, `EXN_ACCOUNT_ID`, `EXN_IS_DEMO`, `ADMIN_SECRET`).
4. Enable Health Check Path: `/health` (Expected response: HTTP 200).

### 4.2 Frontend (Vercel)
1. Import repository on Vercel.
2. Framework Preset: **Vite**.
3. Build Settings:
   * **Build Command:** `vite build`
   * **Output Directory:** `dist`
4. Set Environment Variable:
   * `VITE_API_URL`: `https://smc-scanner-backend.onrender.com`

---

## 5. Operations & Incident Response

### 5.1 Broker Freeze Level & Minimum Stop Rejections
* **Symptom:** Stop amendment rejected with `HTTP 400 - Invalid stops`.
* **Resolution:** The engine includes automatic dynamic freeze level clamping:
  $$\text{brokerStopPrice} = \text{checkPrice} \pm (\text{minBrokerStopDist} \times 1.05)$$
  If a manual amendment fails, verify that the proposed stop is at least 8 pips away from current market price for EUR/USD, 15 pips for GBP/JPY, and $3.00 for XAU/USD.

### 5.2 Rate Limit Recovery (Smart Mode)
* If an administrator IP is temporarily blocked by `adminLimiter` after failed attempts:
  * Passing `x-admin-secret: <ADMIN_SECRET>` in headers immediately bypasses the limiter.
  * The block resets automatically after 15 minutes.

### 5.3 Friday Auto-Flatten Verification
* At 20:00 UTC every Friday, check `/api/broker/status` to ensure `openPositionsCount` is `0`.
* If any manual order remains open, invoke `POST /api/broker/close-position` with the `dealId`.
