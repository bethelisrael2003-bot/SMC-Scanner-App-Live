# APEX Smart Money Concepts (SMC) — Strategy & Execution Guide

## 1. Core Methodology: Smart Money Concepts (SMC)

The APEX trading engine does not rely on lagging retail indicators (RSI, MACD, Moving Average crossovers). Instead, it automates institutional order-flow principles popularized by ICT (Inner Circle Trader) and Smart Money Concepts:

### 1.1 Structural Concepts
* **Fair Value Gap (FVG):** A 3-candle imbalance pattern where Candle 1's extreme does not overlap with Candle 3's extreme. This leaves an unfilled liquidity vacuum that institutions frequently retest before continuation.
* **Order Block (OB):** The final counter-trend candle before an aggressive, market-displacing structural move. Validated only when followed by an imbalance (FVG) and structural break.
* **Break of Structure (BOS):** When price breaks and closes beyond an existing swing high or low in the direction of the dominant trend.
* **Change of Character (CHoCH):** The first indication of potential trend reversal when price breaks and closes against the prevailing trend structure.
* **Liquidity Sweeps (Buy-Side / Sell-Side Liquidity):** Institutional stop runs above equal highs or below equal lows that capture liquidity before reversing price back into value.

---

## 2. The 6 Automated Strategy Engines

### 2.1 Precision Engine (`precisionEngine.ts`)
* **Timeframes:** M15 (Structure) + M5/M1 (Execution & Entry Refinement).
* **Logic:**
  1. Identifies Higher Timeframe (HTF) market structure bias (BOS vs CHoCH).
  2. Pinpoints premium vs discount zones using 50% Fibonacci equilibrium.
  3. Locates unmitigated order blocks nested within valid FVGs.
  4. Requires a lower timeframe micro-sweep or displacement before triggering an entry.
* **Target Instruments:** EUR/USD, GBP/JPY, XAU/USD, XAG/USD.

### 2.2 Classic SMC Setup (`classicSetup.ts`)
* **Timeframes:** M15 / H1.
* **Logic:**
  1. Detects clear swing highs and swing lows.
  2. Waits for liquidity capture (sweep of Asian or London session extremes).
  3. Enters on mitigation retest of the originating order block.
  4. SL placed 1 pip beyond the structural invalidation point.
  5. TP1 placed at opposing liquidity pool (minimum 2.0R).

### 2.3 Asian Breakout Strategy (`asianBreakout.ts`)
* **Session Window:** 00:00 – 07:00 UTC (Tokyo session).
* **Logic:**
  1. Maps the high and low boundaries of the consolidated Asian range.
  2. During the London Open (07:00 – 09:00 UTC), monitors for strong displacement candle bodies closing outside the Asian range.
  3. Enters in the direction of the breakout with stops tucked behind the consolidation midpoint.

### 2.4 Asian Fade Strategy (`asianFade.ts`)
* **Session Window:** London Open (07:00 – 09:00 UTC).
* **Logic:**
  1. Contrarian mean-reversion setup.
  2. If London Open spikes through the Asian high or low by `< 15-20 pips` and immediately prints an engulfing rejection candle back inside the range (Liquidity Grab / Judas Swing), the engine initiates a fade back to the Asian Range Equilibrium (50%).

### 2.5 Momentum Pause Retest (MPR) (`momentumPauseRetest.ts`)
* **Logic:**
  1. Identifies explosive multi-candle momentum expansions.
  2. Detects the first single-candle consolidation pause (indecision doji or inside bar).
  3. Enters on the retest of the pause candle's high/low, riding institutional continuation.

### 2.6 Trend Sweep Engine (`trendSweep.ts`) & Aggressive SMC (`aggressiveSmcEngine.ts`)
* **Logic:**
  1. Scans high-momentum trending environments.
  2. Executes upon aggressive micro-sweeps of internal liquidity during high-volume New York session overlap.

---

## 3. Risk Management & Parity Sizing Rules

### 3.1 Flat Risk Parity Sizing ($25 USD / 36 USC Cent Model)
The engine strictly rejects percentage-based compounding that leads to ruin during drawdowns. Every trade is allocated a strict flat risk budget:
* **USD Accounts:** Maximum **$25.00 USD** all-in risk per trade.
* **Standard Cent Accounts:** Maximum **36.00 USC** ($0.36 USD) all-in risk per trade.

### 3.2 Dynamic Contract Normalization
The engine calculates exact lot sizes using live exchange rates and broker instrument contract sizes:

$$\text{Pip Value} = \frac{\text{Contract Size} \times \text{Tick Size}}{\text{Exchange Rate}}$$

$$\text{Permitted Lots} = \left\lfloor \frac{\text{Target Risk (e.g. \$25.00)}}{\text{Stop Distance} \times \text{Pip Value} + \text{Est Spread Cost}} \right\rfloor_{\text{step } 0.01}$$

* **Strict Floor Rule:** Position volume is strictly floored to the broker's `volume_step` (`0.01`). It is never rounded up, ensuring that risk **never exceeds** the risk ceiling.
* **Trade Rejection Safeguard:** If a wide structural stop results in a 0.01 lot position whose all-in risk exceeds the target budget, the trade is rejected immediately with an explicit audit log.

### 3.3 Exposure & Concurrency Guardrails
* **Session-Aware Frequency Cap (Guard 1B):** Maximum **1 trade per pair per major session window** (London: 07:00–12:00 UTC / 08:00–13:00 WAT; New York: 12:00–20:00 UTC / 13:00–21:00 WAT). Enforces an overall daily ceiling of **2 trades per pair per day** (at most 1 in London, 1 in New York).
* **Global Max Open Positions:** Maximum **3** concurrent open trades across the portfolio.
* **Precious Metals Exposure Cap:** Maximum **1** concurrent precious metal trade (`XAU/USD` or `XAG/USD`) to prevent overconcentration in dollar-denominated metals.
* **Correlation Guard:** Rejects simultaneous positions in highly correlated pairs if direction duplicates risk.
* **Daily Drawdown Circuit Breaker (Guard 0D):** Maximum **2 losses per day across the entire portfolio**. Halts all new entries immediately if 2 losses are incurred.

---

## 4. Live In-Flight Position Lifecycle Management

Unlike retail systems that leave trades unmonitored until stop out or profit target, APEX features active in-flight broker synchronization:

```
[ ENTRY FILLED ] ────► Initial SL & TP attached atomically via Exness OpenAPI
       │
       ▼
[ SPREAD-AWARE PRICE MONITORING ]
       │  (BUY evaluated at live Bid; SELL evaluated at live Ask)
       │
       ├─► [ Price Hits +1.0R ] ────► SL moved to Breakeven on Exness Broker
       │                              (Verified against Broker Freeze Levels)
       │
       ├─► [ News < 15m Away ]
       │    ├─► If Trade >= +0.5R ──► SL moved to Breakeven on Exness Broker
       │    └─► If Trade < +0.3R  ──► Immediate Market Close (Avoids Slippage)
       │
       ├─► [ Friday 20:00 UTC ] ───► Auto-Flatten All Positions at Market
       │                              (Avoids Weekend Gaps & 3x Rollover Fees)
       │
       ▼
[ TRADE CLOSED ] ────────► Historical closed deal ingested from Exness
                           (Accurate Net Realized USC recorded to database)
```

### 4.1 Breakeven Defense (+1.0R)
* When unrealized profit reaches `+1.0R` ($\text{checkPrice} - \text{entryPrice} \ge \text{slDist}$):
  * Node updates in-memory trade state.
  * Calculates instrument freeze-level floor (`minBrokerStopDist`):
    * `EUR/USD`: 8 pips (`0.0008`)
    * `GBP/JPY`: 15 pips (`0.15`)
    * `XAU/USD`: $3.00
    * `XAG/USD`: $0.25
  * Applies a 5% safety buffer if price is within freeze distance:
    $$\text{brokerStopPrice} = \text{checkPrice} - (\text{minBrokerStopDist} \times 1.05)$$
  * Sends an atomic order amendment to Exness via `exnessAdapter.updatePositionStop()`.

### 4.2 Friday 20:00 UTC Weekend Auto-Flattener
* Every Friday at 20:00 UTC (60 minutes prior to the 21:00 UTC market close), the engine iterates all open positions.
* Issues `exnessAdapter.closePosition(positionId)` to close all trades at market.
* Protects the trading account against unexpected weekend geopolitical gaps and eliminates triple-swap financing charges.

### 4.3 High-Impact Macroeconomic Pre-News Auto-Protection
* The engine queries the economic calendar 15 minutes before high-impact events (NFP, CPI, FOMC, Rate Decisions).
* **If in profit ($\ge 0.5R$):** Advances Stop Loss to Breakeven to guarantee risk-free continuation.
* **If stagnant or negative ($< 0.3R$):** Closes the trade at market immediately to prevent catastrophic gap slippage.
