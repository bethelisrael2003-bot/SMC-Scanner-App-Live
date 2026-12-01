# Apex SMC Scanner: Exness Standard Cent Account ($10 / 1,000 USC) Setup Guide

This document details the configuration and operational setup for running the Apex SMC Scanner on an **Exness Standard Cent (USC)** account with a **$10 USD deposit**.

---

## 1. Why Standard Cent for a $10 Deposit?

On a Standard USD account, the minimum trade volume (0.01 standard lots) creates a 15% to 100% risk per trade on EUR/USD and Gold, making account liquidation inevitable during normal pullbacks.

On an **Exness Standard Cent Account**:
- **Deposit Display:** A $10 deposit is converted to **1,000.00 USC** (US Cents).
- **Contract Sizes:** 1 Cent Lot = 1,000 units (100x smaller than a standard lot of 100,000 units).
- **Risk per Trade:** Flat 3% risk parity = **30.0 USC ($0.30 USD)** per setup.
- **Minimum Volume:** 0.01 cent lots (10 units).
- **All Core Pairs Tradable:** You can trade EUR/USD, GBP/JPY, Gold (XAUUSDc), and Silver (XAGUSDc) with zero risk of blow-up.

---

## 2. Active Configuration in GitHub: `trading_config.json`

The committed `trading_config.json` in the root of the repository is set to:

```json
{
  "tradingMode": "real",
  "broker": "exness",
  "accountType": "cent",
  "isDemo": false,
  "accountCurrency": "USC",
  "depositAmountUsd": 10.0,
  "depositAmountCents": 1000.0,
  "riskPerTradeUsd": 0.30,
  "targetRiskCents": 30.0,
  "riskPercent": 3.0,
  "disableCapitalSync": true,
  "purgeHistoricalDemoLogs": true,
  "resetTradeStatsToZero": true,
  "liveTradingStartTimestamp": "2026-12-01T00:00:00Z",
  "autoTradingEnabled": true,
  "comment": "Exness Real Standard Cent Account Configuration ($10.00 USD / 1,000 USC). Flat 3% risk parity (30 cents / $0.30 USD per trade) across EUR/USD, GBP/JPY, Gold, and Silver."
}
```

---

## 3. Risk Parity Sizing Matrix (Cent Lots at 30 Cents Risk)

| Instrument | Exness Cent Symbol | Contract Size | Typical Stop Loss | Calculated Lot Size | Stop Loss Dollar Risk | Risk % of $10 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **EUR/USD** | `EURUSDc` | 1,000 units | 15.0 pips | **0.18 – 0.20 Cent Lots** | ~27 – 30 USC ($0.27–$0.30) | **~3.0%** |
| **GBP/JPY** | `GBPJPYc` | 1,000 units | 25.0 pips | **0.12 – 0.14 Cent Lots** | ~26 – 29 USC ($0.26–$0.29) | **~2.8%** |
| **Gold** | `XAUUSDc` | 1 troy oz | $10.00 stop | **0.03 Cent Lots** | 30.0 USC ($0.30) | **3.0%** |
| **Silver** | `XAGUSDc` | 50 troy oz | $0.30 stop | **0.02 Cent Lots** | 30.0 USC ($0.30) | **3.0%** |

*Notice:* Every setup risks between **$0.26 and $0.30 USD** (26 to 30 cents), ensuring mathematical risk parity across all asset classes.

---

## 4. How to Create and Connect Your Exness Standard Cent Account

### Step 1: Open Standard Cent Account on Exness
1. Log in to your **[Exness Personal Area](https://my.exness.com/)**.
2. Click **Open New Account**.
3. Under **Real Accounts**, select **Standard Cent** (MT5 recommended).
4. Choose Currency: **USC (US Cent)**.
5. Set Leverage: **1:2000** (or Unlimited).
6. Create an account trading password.
7. Deposit **$10 USD** (it will appear as **1,000.00 USC** in your balance).

### Step 2: Create API Credentials
1. In Exness Personal Area, go to **Settings** -> **API Keys**.
2. Generate an API Key for your Standard Cent Account.
3. Save your **API Key** (`exnsk-...`) and your **Private Key** (128 hex characters or PEM).
4. Note your **Account Number** (e.g. `12345678`).

### Step 3: Configure Environment on Render
In your **Render Dashboard** -> **`smc-scanner-backend`** -> **Environment**:

| Variable Name | Value | Description |
| :--- | :--- | :--- |
| `EXN_API_KEY` | `exnsk-...` | Your Exness API Key |
| `EXN_PRIVATE_KEY` | `...` | Your Ed25519 Private Key |
| `EXN_ACCOUNT_ID` | `...` | Your Standard Cent Account Number |
| `EXN_ACCOUNT_TYPE` | `cent` | Sets account type to Standard Cent |
| `EXN_IS_DEMO` | `false` | Real account execution mode |
| `TRADING_MODE` | `real` | Real live trading |
| `RISK_PER_TRADE_USD`| `0.30` | 30 cents (3% risk parity) |
| `EXN_DISCOVERY_BASE_URL` | `https://api.exness-api.com` | Exness Gateway |

Click **Save Changes**. Render will automatically redeploy and connect to your Standard Cent account.

---

## 5. Security & Verification

1. **Verify Credentials & Cent Mode:**
   ```bash
   curl -s "https://smc-scanner-backend.onrender.com/api/broker/credentials-status"
   ```
   Should report:
   ```json
   {
     "status": "CONFIGURED",
     "isDemo": false,
     "isCent": true,
     "accountType": "cent",
     "message": "Exness Real Account credentials detected and loaded into adapter."
   }
   ```

2. **Verify Performance Baseline (Reading Zero):**
   ```bash
   curl -s "https://smc-scanner-backend.onrender.com/api/performance/stats"
   ```
   Returns `0.0% (0W / 0L)` with 0 trades.
