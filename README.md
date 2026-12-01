# APEX Smart Money Concepts (SMC) Institutional Trading System

<div align="center">

[![Build Status](https://img.shields.io/badge/build-passing-brightgreen?style=flat-square)](https://github.com/bethelisrael2003-bot/SMC-Scanner-App-Live)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0+-blue?style=flat-square&logo=typescript)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-20.x%20LTS-green?style=flat-square&logo=node.js)](https://nodejs.org/)
[![Exness Direct API](https://img.shields.io/badge/Broker-Exness%20OpenAPI%20v1.0.2-gold?style=flat-square)](https://www.exness-api.com/)
[![Security](https://img.shields.io/badge/Security-Helmet%20%7C%20Ed25519%20%7C%20Rate--Limited-red?style=flat-square)](https://github.com/bethelisrael2003-bot/SMC-Scanner-App-Live)
[![License](https://img.shields.io/badge/license-MIT-purple?style=flat-square)](LICENSE)

**An institutional-grade algorithmic execution engine and real-time market structure scanner.**  
Automating Smart Money Concepts (SMC) and ICT methodology with direct **Exness OpenAPI** connectivity, Ed25519 cryptographic signing, spread-aware risk management, and active in-flight position lifecycle synchronization.

[Architecture](docs/ARCHITECTURE.md) • [Strategy Guide](docs/STRATEGY_GUIDE.md) • [API Reference](docs/API_REFERENCE.md) • [Deployment Runbook](docs/DEPLOYMENT_OPERATIONS.md)

</div>

---

## 🌟 Key Capabilities

* ⚡ **Direct Broker Integration (Zero MT4/MT5 Bridges):** Communicates directly with the official **Exness OpenAPI v1.0.2** using asymmetric **Ed25519 (RFC 8032)** signed requests with sub-50ms execution latency.
* 🛡️ **Active In-Flight Position Lifecycle Management:**
  * **Breakeven Defense Trigger (+1.0R):** Automatically advances broker stop losses to breakeven once price reaches +1.0R, with dynamic freeze-level clamping to prevent order rejection.
  * **Friday 20:00 UTC Weekend Auto-Flattener:** Closes all open positions 60 minutes prior to Friday market close, eliminating weekend gap risk and 3x rollover fees.
  * **Pre-News Auto-Protection Flattener:** Scans high-impact macroeconomic events (NFP, CPI, FOMC) 15 minutes ahead; moves profitable trades ($\ge 0.5R$) to breakeven and market-closes stagnant trades ($< 0.3R$).
* 📊 **Spread-Aware Pricing:** BUY trades close at **Bid**; SELL trades close at **Ask**. Never assumes artificial mid-market fills.
* 🎯 **Strict Risk Parity Model ($25 USD / 36 USC Cent Model):** Floors position sizes to 0.01 lot steps so all-in risk (stop distance + spread friction) **never exceeds** the strict risk budget.
* 🔒 **Hardened Perimeter & Security:** Layered "Smart Mode" rate limiting, Helmet HTTP security suite (HSTS, CSP), and whitelist-restricted CORS.
* 📱 **Multi-Platform UI:** High-performance Vite + React 18 dashboard with Lightweight-Charts, paired with a Capacitor Android native app for push notifications.

---

## 🏛️ System Architecture

```
┌────────────────────────────────────────────────────────────────────────┐
│                          PRESENTATION LAYER                           │
│  ┌──────────────────────────────┐    ┌──────────────────────────────┐  │
│  │   Vite + React 18 Web App    │    │    Capacitor Mobile (APK)    │  │
│  │  (Tailwind, Lightweight-     │    │   (Android Native Wrapper,   │  │
│  │   Charts, Live WebSocket)    │    │      FCM Push Alerts)        │  │
│  └──────────────┬───────────────┘    └──────────────┬───────────────┘  │
└─────────────────┼───────────────────────────────────┼──────────────────┘
                  │ HTTPS / WSS                       │
┌─────────────────▼───────────────────────────────────▼──────────────────┐
│                     API GATEWAY & HARDENING LAYER                     │
│  ┌──────────────────────────────────────────────────────────────────┐  │
│  │ Express 4 Backend (Render Web Service)                           │  │
│  │  • Helmet Security Suite (HSTS, CSP, X-Frame-Options)            │  │
│  │  • Origin-Restricted CORS Whitelist (Vercel, Localhost, Mobile)   │  │
│  │  • "Smart Mode" Layered Rate Limiters:                           │  │
│  │    - Admin Limiter (20 failed attempts/15m with secret bypass)   │  │
│  │    - Cron Limiter (50 requests/5m for monitoring heartbeats)     │  │
│  │    - Device Registration Limiter (30 reg/1h with token regex)    │  │
│  │    - Precision Scanner Limiter (5 scans/10m compute protection)  │  │
│  └──────────────────────────────────┬───────────────────────────────┘  │
└─────────────────────────────────────┼──────────────────────────────────┘
                                      │
┌─────────────────────────────────────▼──────────────────────────────────┐
│                   CORE TRADING & ANALYTICS ENGINE                      │
│  ┌──────────────────────────────┐    ┌──────────────────────────────┐  │
│  │   Multi-Strategy Scanner     │    │   Position Lifecycle Watcher │  │
│  │  • Precision Engine (M1-H4)  │    │  • 1-Minute Engine Heartbeat │  │
│  │  • Classic SMC Setup         │    │  • Spread-Aware Price Check  │  │
│  │  • Asian Breakout & Fade     │    │  • +1.0R Breakeven Trigger   │  │
│  │  • Momentum Pause Retest     │    │  • Freeze-Level Safety Buffer│  │
│  │  • Trend Sweep & Aggressive  │    │  • Friday 20:00 Flattener    │  │
│  └──────────────┬───────────────┘    │  • Pre-News High Impact Exit │  │
│                 │                    └──────────────┬───────────────┘  │
│                 ▼                                   ▼                  │
│  ┌──────────────────────────────────────────────────────────────────┐  │
│  │ Risk Management & Capital Allocation                             │  │
│  │  • Institutional $25 USD / 36 USC Cent Model                     │  │
│  │  • Dynamic JPY/USD Pip Rate Sizing & Contract Normalization      │  │
│  │  • Exposure Guard: Max 3 Concurrent Trades, Max 1 Precious Metal │  │
│  └──────────────────────────────────┬───────────────────────────────┘  │
└─────────────────────────────────────┼──────────────────────────────────┘
                                      │
┌─────────────────────────────────────▼──────────────────────────────────┐
│                    BROKER INTEGRATION & AUDIT LAYER                    │
│  ┌──────────────────────────────────────────────────────────────────┐  │
│  │ Exness Direct Broker Adapter (Primary Execution)                 │  │
│  │  • Native Ed25519 Request Signing (RFC 8032 via EXN-* Headers)   │  │
│  │  • Dynamic Gateway Discovery & Access Point Caching              │  │
│  │  • Real-Time Snapshot Polling (Positions, Orders, Equity)        │  │
│  │  • Atomic SL/TP Order Binding & Market DELETE Closures           │  │
│  │  • Closed Deals Ingestion & Net Cent Reconciliation              │  │
│  ├──────────────────────────────────────────────────────────────────┤  │
│  │ Legacy Capital.com Adapter (Archived / Read-Only Defense Mode)   │  │
│  │  • Complete Data Separation (Strict Prefix vtrade_cap_ / exn_)   │  │
│  │  • Zero New Orders Transmitted                                   │  │
│  └──────────────────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────────────────┘
```

For complete architectural specifications, see **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

---

## 📈 Supported Instruments & Specifications

| Instrument | Asset Class | Contract Size | Point Digits | Min Lot | Min Broker Stop Distance (Freeze Level) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **EUR/USD** | Major Forex | 100,000 | 5 | 0.01 | 8 pips (`0.0008`) |
| **GBP/JPY** | JPY Cross | 100,000 | 3 | 0.01 | 15 pips (`0.150`) |
| **XAU/USD** | Gold Spot | 100 oz | 2 | 0.01 | $3.00 (`3.00`) |
| **XAG/USD** | Silver Spot | 5,000 oz | 3 | 0.01 | $0.25 (`0.250`) |

---

## 🧠 Algorithmic Strategy Suite

1. **Precision Engine (`precisionEngine.ts`):** Multi-timeframe institutional scanner combining H4/H1 structural trend bias with M15/M5 order block and FVG mitigation entries.
2. **Classic SMC Setup (`classicSetup.ts`):** Session high/low liquidity sweep capture followed by mitigation retest of the originating order block.
3. **Asian Breakout Strategy (`asianBreakout.ts`):** High-momentum London Open expansion breaking out of Tokyo session consolidation.
4. **Asian Fade Strategy (`asianFade.ts`):** Mean-reversion setup fading failed London Open liquidity grabs back to the Asian Range Equilibrium (50%).
5. **Momentum Pause Retest (`momentumPauseRetest.ts`):** Institutional continuation entries taking advantage of single-candle resting pauses in strong trends.
6. **Trend Sweep Engine (`trendSweep.ts`):** Trend-following liquidity capture targeting internal range stops during high-volume sessions.

For detailed trading rules, formulas, and parameters, see **[docs/STRATEGY_GUIDE.md](docs/STRATEGY_GUIDE.md)**.

---

## 🔒 Security & Perimeter Hardening

* **Smart Mode Rate Limiters:**
  * `adminLimiter`: Max 20 failed attempts per 15 minutes before IP block; instantly bypasses for authenticated requests bearing a valid `ADMIN_SECRET`.
  * `cronLimiter`: Max 50 requests per 5 minutes to accommodate external Uptime pings.
  * `deviceRegisterLimiter`: Max 30 push device registrations per hour with token regex validation (`/^[A-Za-z0-9_:-]+$/`).
  * `precisionScanLimiter`: Max 5 manual scans per 10 minutes on `POST /api/precision/scan/execute` to protect CPU resources.
* **CORS Origin Whitelist:** Restricts cross-origin requests to approved domains (`smc-scanner-frontend.vercel.app`, local ports, Capacitor apps) while rejecting unauthorized origins.
* **Helmet Security Suite:** Enforces HTTP Strict Transport Security (`maxAge: 31536000`), Content Security Policy with chart/websocket exceptions, and prevents MIME-type sniffing.

---

## 🚀 REST API Overview

The backend exposes 25 verified production endpoints under `https://smc-scanner-backend.onrender.com`:

| Category | Endpoint | Method | Description |
| :--- | :--- | :--- | :--- |
| **Health** | `/health` / `/api/health` | `GET` | Health check and server uptime |
| **System** | `/api/server/time` | `GET` | Server UTC timestamp for candle alignment |
| **Broker** | `/api/broker/status` | `GET` | Real-time balance, equity, and open positions |
| **Market** | `/api/pair-overview` | `GET` | Live bid, ask, and spread across all pairs |
| **Market** | `/api/candles/:pair/:tf` | `GET` | Historical OHLC candles (M1 to D1) |
| **Trading** | `/api/signals` | `GET` | Live and recent structural signals |
| **Trading** | `/api/trades` | `GET` | Complete open and historical trade ledger |
| **Analytics** | `/api/performance/stats` | `GET` | Win rate, profit factor, net PnL |
| **Analytics** | `/api/equity-curve` | `GET` | Chronological equity curve data points |
| **Analytics** | `/api/breakeven/log` | `GET` | Auditable history of +1.0R stop advancements |
| **Scanner** | `/api/precision/scan/status` | `GET` | Precision engine status (unrestricted) |
| **Scanner** | `/api/precision/scan/execute` | `POST` | Execute manual scan (Rate limited: 5 / 10m) |
| **Lifecycle** | `/api/broker/close-position` | `POST` | Close position immediately at market |
| **Lifecycle** | `/api/broker/update-stop` | `POST` | Amend Stop Loss / Take Profit order |
| **Admin** | `/api/admin/system-logs` | `GET` | Protected runtime system log access |
| **Push** | `/api/push/register` | `POST` | Register device token (Rate limited: 30 / 1h) |

For request/response schemas, payloads, and status codes, see **[docs/API_REFERENCE.md](docs/API_REFERENCE.md)**.

---

## 🛠️ Quickstart & Local Development

### Prerequisites
* Node.js 20.x or higher
* npm 10.x or higher

### Installation
```bash
# Clone the repository
git clone git@github.com:bethelisrael2003-bot/SMC-Scanner-App-Live.git
cd SMC-Scanner-App-Live

# Install dependencies
npm install

# Configure environment variables
cp .env.example .env

# Build production bundles
npm run build

# Start local server
npm run dev
```

### Running Test Suites
```bash
# 1. In-Flight Position Lifecycle & Broker Sync Suite
npx tsx test_position_lifecycle.ts

# 2. Exness Closed Deals & Win Rate Reconciliation Suite
npx tsx test_exness_deals_sync.ts

# 3. Exness OpenAPI Migration Suite (22 Acceptance Tests)
npx tsx test_exness_migration.ts

# 4. Broker Data Separation & Historical Integrity Suite
npx tsx test_broker_analytics_separation.ts
```

For complete deployment guides for Render and Vercel, see **[docs/DEPLOYMENT_OPERATIONS.md](docs/DEPLOYMENT_OPERATIONS.md)**.

---

## 📚 Documentation Index

* **[Architecture Specification](docs/ARCHITECTURE.md)** — Architectural diagrams, cryptographic signing (Ed25519), and state persistence.
* **[Strategy & Execution Guide](docs/STRATEGY_GUIDE.md)** — SMC methodology, 6 algorithmic engines, risk parity formulas, and in-flight lifecycle management.
* **[REST API Reference](docs/API_REFERENCE.md)** — Comprehensive documentation of all 25 production endpoints with payloads.
* **[Deployment & Operations Runbook](docs/DEPLOYMENT_OPERATIONS.md)** — Environment setup, build processes, and operational incident response.
* **[Final Migration Acceptance Report](docs/FINAL_ACCEPTANCE_REPORT_EXNESS_MIGRATION.md)** — 22-test acceptance report verifying the Exness OpenAPI transition.

---

## ⚖️ License & Risk Disclaimer

Distributed under the MIT License. See `LICENSE` for details.

**Risk Disclaimer:** Trading forex, precious metals, and CFDs carries a high level of risk and may not be suitable for all investors. Algorithmic execution systems require rigorous risk management and paper trading before deploying capital.
