# APEX Institutional SMC Trading Engine — Architecture Specification

## 1. System Overview

The **APEX Smart Money Concepts (SMC) Institutional Trading System** is an enterprise-grade algorithmic execution and market scanning engine. Built in TypeScript with Node.js 20+ and Express, the platform bridges quantitative price action methodologies (Fair Value Gaps, Liquidity Sweeps, Order Blocks, Market Structure Shifts) with direct broker connectivity via the **Exness OpenAPI v1.0.2** using asymmetric Ed25519 cryptographic signing.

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

---

## 2. Directory Structure & Key Components

```
/
├── server.ts                       # Express application entry, routes, background cycle, engine hooks
├── exnessAdapter.ts                # Exness OpenAPI adapter, Ed25519 signature generator, order execution
├── tradeEventLogger.ts             # Auditable trade event logging, JSON append-only store
├── precisionEngine.ts              # Multi-timeframe institutional SMC scanner
├── classicSetup.ts                 # Order block & mitigation setup engine
├── asianBreakout.ts                # Asian session high/low breakout strategy
├── asianFade.ts                    # Asian range sweep & mean reversion strategy
├── momentumPauseRetest.ts          # Institutional trend pullback strategy (MPR)
├── trendSweep.ts                   # Liquidity sweep in prevailing trend
├── aggressiveSmcEngine.ts          # High-probability fast-execution SMC engine
├── test_position_lifecycle.ts      # Unit tests for BE sync, Friday flattener, and news cutoffs
├── test_exness_migration.ts        # 22-test acceptance suite for Exness broker migration
├── test_exness_deals_sync.ts       # Closed deals reconciliation & win rate test
├── test_broker_analytics_separation.ts # Data isolation test between Exness & Capital.com
├── package.json                    # Node dependencies and build scripts
├── render.yaml                     # Render Infrastructure as Code configuration
└── dist/                           # Compiled production bundles
```

---

## 3. Asymmetric Cryptographic Authentication (Ed25519)

All communications with the **Exness Direct OpenAPI** use asymmetric Ed25519 cryptographic signatures conforming to **RFC 8032**. Unlike MT4/MT5 bridge solutions, this connects server-to-server with sub-50ms latency.

### 3.1 Header Specification
Every authenticated HTTP request to Exness transmits:
* `EXN-API-KEY`: Public API key identifier.
* `EXN-TIMESTAMP`: Millisecond Unix timestamp (`Date.now()`).
* `EXN-SIGN`: Base64-encoded Ed25519 signature of the `EXN-DATA` string.
* `EXN-DATA`: Canonical payload constructed as:
  ```
  EXN-DATA = ${METHOD}${PATH_WITH_QUERY}${TIMESTAMP}${BODY_SHA256}
  ```
  * `METHOD`: Upper-case HTTP verb (`GET`, `POST`, `PATCH`, `DELETE`).
  * `PATH_WITH_QUERY`: Exact URI with percent-encoded query parameters matching transmitted request.
  * `TIMESTAMP`: Identical to `EXN-TIMESTAMP`.
  * `BODY_SHA256`: Hexadecimal SHA-256 hash of the request body (or empty string SHA-256 for parameterless requests).

### 3.2 Dynamic Gateway Discovery
The adapter automatically queries `https://gateway.exness-api.com/v1/auth/access-points` during initialization and caches the optimal geographical endpoint in memory with fallback failover.

---

## 4. Background Execution Cycle & Position Watcher

The core engine executes an asynchronous 1-minute background loop (`runBackgroundCycle()`) inside `server.ts`:

1. **Spread-Aware Tick Evaluation:**
   * BUY positions evaluate exits against live **Bid** (price achieved when selling).
   * SELL positions evaluate exits against live **Ask** (price required to buy back).
2. **Breakeven Defense Trigger (+1.0R):**
   * When price moves in favor of the trade by at least `1.0 * slDist`, `trade.breakevenTriggered` becomes `true`.
   * The stop is verified against the instrument's **minimum broker stop distance** (freeze level).
   * An atomic order amendment is sent to Exness via `exnessAdapter.updatePositionStop()`.
3. **Friday 20:00 UTC Weekend Auto-Flattener:**
   * Every Friday at 20:00 UTC (60 minutes before market close at 21:00 UTC), all active positions are closed at market via `exnessAdapter.closePosition()`.
   * Completely mitigates weekend gap risk and eliminates 3x triple-rollover financing fees.
4. **Pre-News Auto-Protection Flattener:**
   * Evaluates proximity of high-impact macroeconomic events via ForexFactory RSS feeds.
   * If an event is `< 15 minutes` away:
     * Profitable trades (`>= 0.5R`): Stop loss immediately locked to Breakeven on Exness.
     * Stagnant or negative trades (`< 0.3R`): Closed immediately at market via `exnessAdapter.closePosition()` to prevent catastrophic slippage.
5. **Closed Deals Ingestion & Reconciliation:**
   * Polls `getDealsHistory(100)` from Exness to record actual broker execution fills, slippage, and net realized cent profits.

---

## 5. Security & Perimeter Hardening

The application is hardened against malicious traffic, denial of service, and injection attacks:

* **Helmet Suite:** Enforces HTTP Strict Transport Security (`maxAge: 31536000`), Content Security Policy with chart/websocket exceptions, and prevents MIME-type sniffing.
* **CORS Allowlist:** Dynamically matches origin headers against approved domains:
  * `https://smc-scanner-frontend.vercel.app`
  * `http://localhost:5173`, `http://localhost:3000`
  * Capacitor Mobile App origins (`capacitor://localhost`, `http://localhost`)
  * Internal server-to-server requests (empty origin allowed).
* **Smart Mode Rate Limiters:**
  * `adminLimiter`: Max 20 failed attempts per 15 minutes before IP block; instantly bypasses for authenticated requests bearing a valid `ADMIN_SECRET`.
  * `cronLimiter`: Max 50 requests per 5 minutes to accommodate external Uptime pings.
  * `deviceRegisterLimiter`: Max 30 push device registrations per hour with token regex validation (`/^[A-Za-z0-9_:-]+$/`).
  * `precisionScanLimiter`: Max 5 manual scans per 10 minutes on `POST /api/precision/scan/execute` to protect CPU resources.
