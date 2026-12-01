# APEX SMC Institutional Trading Engine — REST API Reference

All requests to the backend must be made via HTTPS to:
`https://smc-scanner-backend.onrender.com` (or `http://localhost:3000` during local development).

---

## 1. Authentication & Security Headers

### 1.1 Security Headers (Automatic)
Every response includes hardened HTTP headers enforced by `helmet`:
* `Strict-Transport-Security: max-age=31536000; includeSubDomains`
* `X-Content-Type-Options: nosniff`
* `X-Frame-Options: SAMEORIGIN`
* `Content-Security-Policy`: Restricts scripts, charts, and websockets to authorized endpoints.

### 1.2 Rate Limiting Headers
Protected endpoints include standard IETF rate limit headers:
* `ratelimit-limit`: Maximum allowed requests within the time window.
* `ratelimit-remaining`: Requests remaining before throttling.
* `ratelimit-reset`: Seconds until the rate limit window resets.

### 1.3 Admin Authentication
Administrative endpoints require one of the following:
* Header: `x-admin-secret: <ADMIN_SECRET>`
* Header: `Authorization: Bearer <ADMIN_SECRET>`
* Query Parameter: `?secret=<ADMIN_SECRET>`

---

## 2. Health & System Status Endpoints

### `GET /health` / `GET /api/health`
Checks server vitality and returns operational status.

* **Response (HTTP 200 OK):**
```json
{
  "status": "healthy",
  "service": "smc-scanner-backend",
  "version": "1.0.0",
  "timestamp": "2026-06-15T22:30:00.000Z",
  "uptime": 14238.45
}
```

### `GET /api/server/time`
Returns synchronized UTC time for candle alignment and session boundary calculation.

* **Response (HTTP 200 OK):**
```json
{
  "utcTime": "2026-06-15T22:30:00.000Z",
  "epochMs": 1796164200000,
  "timezone": "UTC"
}
```

### `GET /api/broker/status`
Returns real-time account metrics, active broker designation, balance, equity, and open positions.

* **Response (HTTP 200 OK):**
```json
{
  "autoTradingEnabled": true,
  "broker": "Exness Real Account (Standard Cent)",
  "primaryBroker": "Exness Direct API (Real Account)",
  "activeBroker": "exness",
  "tradingMode": "real",
  "isDemo": false,
  "accountType": "cent",
  "balance": 1205.6,
  "equity": 1205.6,
  "startingDeposit": 1200,
  "usedMargin": 0,
  "available": 1205.6,
  "profitLoss": 0,
  "openPositionsCount": 0,
  "openPositions": [],
  "maxConcurrent": 3,
  "maxPreciousMetalsConcurrent": 1,
  "activePairs": ["EUR/USD", "GBP/JPY", "XAG/USD", "XAU/USD"]
}
```

---

## 3. Market Data Endpoints

### `GET /api/pair-overview`
Returns live Bid, Ask, Spread, 24h change, and session status for all tracked instruments.

* **Response (HTTP 200 OK):**
```json
{
  "pairs": [
    {
      "pair": "EUR/USD",
      "bid": 1.09245,
      "ask": 1.09255,
      "spread": 1.0,
      "status": "active"
    },
    {
      "pair": "GBP/JPY",
      "bid": 210.450,
      "ask": 210.472,
      "spread": 2.2,
      "status": "active"
    },
    {
      "pair": "XAU/USD",
      "bid": 2385.50,
      "ask": 2385.75,
      "spread": 2.5,
      "status": "active"
    },
    {
      "pair": "XAG/USD",
      "bid": 30.850,
      "ask": 30.875,
      "spread": 2.5,
      "status": "active"
    }
  ]
}
```

### `GET /api/candles/:pair/:timeframe`
Returns historical OHLC candlestick bars for technical analysis and chart rendering.
* **Path Parameters:**
  * `pair`: Valid currency/metal (`EURUSD`, `GBPJPY`, `XAUUSD`, `XAGUSD`, or slash-separated).
  * `timeframe`: `M1`, `M5`, `M15`, `M30`, `H1`, `H4`, `D1`.
* **Query Parameters:**
  * `limit` (optional): Number of candles (default: 100, max: 500).

* **Response (HTTP 200 OK):**
```json
[
  {
    "t": 1796163300,
    "o": 1.09210,
    "h": 1.09260,
    "l": 1.09195,
    "c": 1.09245,
    "v": 845
  }
]
```

---

## 4. Trading Signals & Historical Analytics

### `GET /api/signals`
Returns recent algorithmic market structure signals and setup detections.

### `GET /api/trades`
Returns the active and historical trade logs with detailed R:R outcome metrics.

### `GET /api/performance/stats`
Returns aggregated win rate, total closed trades, profit factor, and net profit.

* **Response (HTTP 200 OK):**
```json
{
  "winRate": 33.3,
  "winLossText": "33.3% (2W / 4L)",
  "totalClosed": 6,
  "totalWins": 2,
  "totalLosses": 4,
  "netRealizedPnl": 5.60,
  "profitFactor": 1.42
}
```

### `GET /api/equity-curve`
Returns chronological balance & equity points for portfolio visualization.

### `GET /api/breakeven/log`
Returns auditable history of trades where Stop Loss was advanced to Breakeven (+1.0R).

### `GET /api/staleness/log`
Returns trades closed due to momentum timeout or stall-out rules.

---

## 5. Precision Scanner Endpoints

### `GET /api/precision/scan/status`
Read-only endpoint returning the latest scanner execution status and detected setups.
* **Rate Limit:** Unrestricted.

### `POST /api/precision/scan/execute`
Triggers an immediate multi-timeframe precision market scan across all pairs.
* **Rate Limit:** **Max 5 requests per 10 minutes** (`precisionScanLimiter`).
* **Response (HTTP 200 OK):**
```json
{
  "status": "success",
  "message": "Scan complete",
  "timestamp": "2026-06-15T22:35:00.000Z",
  "setupsDetected": 1
}
```

---

## 6. Broker Operations (Position Lifecycle Hooks)

### `POST /api/broker/close-position` (Alias: `/api/capital/close-position`)
Closes an open market position directly on the broker.
* **Body:**
```json
{
  "dealId": "pos_1796165117936"
}
```
* **Response (HTTP 200 OK):**
```json
{
  "success": true,
  "message": "Position closed successfully on broker."
}
```

### `POST /api/broker/update-stop` (Alias: `/api/capital/update-stop`)
Amends the Stop Loss and/or Take Profit on an open position.
* **Body:**
```json
{
  "dealId": "pos_1796165117936",
  "newStopLevel": 1.09250,
  "profitLevel": 1.09800,
  "instrument": "EURUSD"
}
```
* **Response (HTTP 200 OK):**
```json
{
  "success": true,
  "message": "Stop order updated on broker."
}
```

---

## 7. Administrative & Push Notification Endpoints

### `GET /api/admin/system-logs`
Returns runtime backend audit logs.
* **Protected:** Requires `x-admin-secret` or `Authorization: Bearer <secret>`.
* **Rate Limit:** Blocked after 20 invalid attempts (`adminLimiter`).

### `POST /api/push/register`
Registers a mobile device for FCM / APNS trade alerts.
* **Rate Limit:** **Max 30 registrations per hour** per IP (`deviceRegisterLimiter`).
* **Body:**
```json
{
  "token": "dK9s_F7s8a9df-8a7sdf..."
}
```
* **Validation:** Token must strictly match `/^[A-Za-z0-9_:-]+$/` and be 10–255 characters.
