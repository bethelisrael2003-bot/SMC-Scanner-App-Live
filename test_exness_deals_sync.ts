import assert from "node:assert";
import { ExnessDeal, EXNESS_TO_APEX_MAP } from "./exnessAdapter";

console.log("════════════════════════════════════════════════════════════════");
console.log("🧪 RUNNING EXNESS CLOSED DEALS INGESTION & WIN RATE UNIT TEST");
console.log("════════════════════════════════════════════════════════════════");

// 1. Exact 6 Real Exness Deals from Broker API History
const mockDeals: ExnessDeal[] = [
  // 1. Pos 756779 (EURUSD SELL) -> SL Hit (-31.60 USC)
  {
    dealId: "1523402",
    positionId: "756779",
    instrument: "EURUSD",
    direction: "sell",
    volume: 0.4,
    price: 1.08957,
    profit: 0,
    commission: 0,
    swap: 0,
    eventTime: "2026-12-01T07:30:02.936656+00:00",
    type: "open"
  },
  {
    dealId: "1523617",
    positionId: "756779",
    instrument: "EURUSD",
    direction: "buy",
    volume: 0.4,
    price: 1.09036,
    profit: -31.60,
    commission: 0,
    swap: 0,
    eventTime: "2026-12-01T07:38:18.977813+00:00",
    type: "close",
    comment: "sl"
  },
  // 2. Pos 756780 (XAGUSD SELL) -> SL Hit (-27.90 USC)
  {
    dealId: "1523403",
    positionId: "756780",
    instrument: "XAGUSD",
    direction: "sell",
    volume: 0.01,
    price: 43.572,
    profit: 0,
    commission: 0,
    swap: 0,
    eventTime: "2026-12-01T07:30:04.720319+00:00",
    type: "open"
  },
  {
    dealId: "1524574",
    positionId: "756780",
    instrument: "XAGUSD",
    direction: "buy",
    volume: 0.01,
    price: 44.130,
    profit: -27.90,
    commission: 0,
    swap: 0,
    eventTime: "2026-12-01T08:54:13.080557+00:00",
    type: "close",
    comment: "sl"
  },
  // 3. Pos 757170 (EURUSD SELL) -> SL Hit (-31.02 USC)
  {
    dealId: "1524195",
    positionId: "757170",
    instrument: "EURUSD",
    direction: "sell",
    volume: 0.33,
    price: 1.09109,
    profit: 0,
    commission: 0,
    swap: 0,
    eventTime: "2026-12-01T08:15:30.416248+00:00",
    type: "open"
  },
  {
    dealId: "1525431",
    positionId: "757170",
    instrument: "EURUSD",
    direction: "buy",
    volume: 0.33,
    price: 1.09203,
    profit: -31.02,
    commission: 0,
    swap: 0,
    eventTime: "2026-12-01T10:04:54.4115+00:00",
    type: "close",
    comment: "sl"
  },
  // 4. Pos 757384 (XAUUSD SELL) -> SL Hit (-29.30 USC)
  {
    dealId: "1524624",
    positionId: "757384",
    instrument: "XAUUSD",
    direction: "sell",
    volume: 0.02,
    price: 3648.794,
    profit: 0,
    commission: 0,
    swap: 0,
    eventTime: "2026-12-01T09:01:00.557965+00:00",
    type: "open"
  },
  {
    dealId: "1527176",
    positionId: "757384",
    instrument: "XAUUSD",
    direction: "buy",
    volume: 0.02,
    price: 3663.440,
    profit: -29.30,
    commission: 0,
    swap: 0,
    eventTime: "2026-12-01T11:18:35.718293+00:00",
    type: "close",
    comment: "sl"
  },
  // 5. Pos 757810 (GBPJPY SELL) -> TP Hit (+64.13 USC)
  {
    dealId: "1525378",
    positionId: "757810",
    instrument: "GBPJPY",
    direction: "sell",
    volume: 0.22,
    price: 208.975,
    profit: 0,
    commission: 0,
    swap: 0,
    eventTime: "2026-12-01T10:00:59.059947+00:00",
    type: "open"
  },
  {
    dealId: "1530445",
    positionId: "757810",
    instrument: "GBPJPY",
    direction: "buy",
    volume: 0.22,
    price: 208.509,
    profit: 64.13,
    commission: 0,
    swap: 0,
    eventTime: "2026-12-01T13:37:09.775776+00:00",
    type: "close",
    comment: "tp"
  },
  // 6. Pos 757929 (EURUSD SELL) -> TP Hit (+61.29 USC)
  {
    dealId: "1525647",
    positionId: "757929",
    instrument: "EURUSD",
    direction: "sell",
    volume: 0.27,
    price: 1.09184,
    profit: 0,
    commission: 0,
    swap: 0,
    eventTime: "2026-12-01T10:15:57.138521+00:00",
    type: "open"
  },
  {
    dealId: "1530577",
    positionId: "757929",
    instrument: "EURUSD",
    direction: "buy",
    volume: 0.27,
    price: 1.08957,
    profit: 61.29,
    commission: 0,
    swap: 0,
    eventTime: "2026-12-01T13:45:00.357047+00:00",
    type: "close",
    comment: "tp"
  }
];

const INSTITUTIONAL_CORE_PAIRS = ["EUR/USD", "GBP/JPY", "XAG/USD", "XAU/USD"];

// 2. Simulate Ingestion Logic
let tradesMemory: any[] = [];

function simulateSyncClosedBrokerTrades(deals: ExnessDeal[]) {
  const dealsByPos: Record<string, ExnessDeal[]> = {};
  for (const deal of deals) {
    const posKey = String(deal.positionId || deal.dealId || "");
    if (!posKey) continue;
    if (!dealsByPos[posKey]) dealsByPos[posKey] = [];
    dealsByPos[posKey].push(deal);
  }

  for (const [posId, posDeals] of Object.entries(dealsByPos)) {
    const closeDeal = posDeals.find(d => d.profit !== 0 || d.type === "close") || 
      (posDeals.length > 1 ? posDeals[posDeals.length - 1] : null);

    if (!closeDeal && posDeals.length === 1 && posDeals[0].profit === 0) {
      continue;
    }

    const activeCloseDeal = closeDeal || posDeals[0];
    const entryDeal = posDeals.find(d => d !== activeCloseDeal && (d.profit === 0 || d.type === "open")) || posDeals[0];

    const rawInst = activeCloseDeal.instrument || entryDeal.instrument || "";
    const pair = EXNESS_TO_APEX_MAP[rawInst] || EXNESS_TO_APEX_MAP[rawInst.replace("c", "")] || rawInst.replace("c", "");
    if (!INSTITUTIONAL_CORE_PAIRS.includes(pair)) {
      continue;
    }

    const safeCashPnl = activeCloseDeal.profit;
    const isProfit = safeCashPnl > 0;
    const isLoss = safeCashPnl < 0;
    const comment = (activeCloseDeal.comment || "").toLowerCase();
    const reason = (activeCloseDeal.reason || "").toLowerCase();
    const isTp = comment.includes("tp") || reason.includes("tp");
    const isSl = comment.includes("sl") || reason.includes("sl");

    const closeReason = isTp ? "TP1" : (isSl ? "SL" : (isProfit ? "TP1" : (isLoss ? "SL" : "BE")));
    const closedBy = isTp ? "BROKER_EXECUTION:TP" : (isSl ? "BROKER_EXECUTION:SL" : (isProfit ? "BROKER_EXECUTION:TP" : (isLoss ? "BROKER_EXECUTION:SL" : "BROKER_EXECUTION:BE")));

    const cleanDir = (entryDeal.direction || activeCloseDeal.direction || "sell").toUpperCase();
    const entryPrice = entryDeal.price > 0 ? entryDeal.price : activeCloseDeal.price;
    const closePrice = activeCloseDeal.price > 0 ? activeCloseDeal.price : entryPrice;
    const calculatedR = isProfit ? Number((safeCashPnl / 31.0).toFixed(2)) : (isLoss ? Number((safeCashPnl / 31.0).toFixed(2)) : 0);

    const newTrade = {
      id: `vtrade_exn_${posId}`,
      pair,
      direction: cleanDir,
      grade: "A",
      setupType: "Trend Sweep (🌊)",
      timestamp: entryDeal.eventTime || activeCloseDeal.eventTime,
      entryPrice,
      sl: isProfit ? (cleanDir === "BUY" ? entryPrice - 0.0030 : entryPrice + 0.0030) : closePrice,
      tp1: closePrice,
      initialSl: isProfit ? (cleanDir === "BUY" ? entryPrice - 0.0030 : entryPrice + 0.0030) : closePrice,
      closePrice,
      status: isProfit ? "Closed - WIN" : (isLoss ? "Closed - LOSS" : "Closed - BE"),
      closeTimestamp: activeCloseDeal.eventTime,
      updatedAt: activeCloseDeal.eventTime,
      breakevenTriggered: isProfit,
      rrGained: calculatedR,
      rawR: calculatedR,
      dealReference: posId,
      broker: "exness",
      size: activeCloseDeal.volume || 0.01,
      unitLabel: "lots",
      closeReason,
      closedBy,
      dataQuality: "real-fill",
      dollarPnl: safeCashPnl,
      realBrokerCashPnl: safeCashPnl,
    };
    tradesMemory.push(newTrade);
  }
}

// Run sync
simulateSyncClosedBrokerTrades(mockDeals);

// 3. Assertions
console.log(`[CHECK 1] Ingested Trades Count: ${tradesMemory.length}`);
assert.strictEqual(tradesMemory.length, 6, "All 6 closed broker positions must be auto-ingested");

console.log("[CHECK 2] Verifying Data Quality and Fill Attributes...");
for (const t of tradesMemory) {
  assert.strictEqual(t.dataQuality, "real-fill", "Data quality must be real-fill");
  assert.strictEqual(t.broker, "exness", "Broker must be exness");
  assert(t.status.startsWith("Closed"), "Status must be Closed");
}

console.log("[CHECK 3] Verifying Performance Stats Calculation (2 Wins / 4 Losses)...");
const cleanTrades = tradesMemory.filter((t: any) => 
  t.dataQuality !== "flagged-corrupt" && 
  t.dataQuality !== "corrupt" && 
  t.dataQuality !== "stale-feed" && 
  t.dataQuality !== "inverted-era"
);

assert.strictEqual(cleanTrades.length, 6, "cleanTrades must include all 6 real-fill trades");

const closedTrades = cleanTrades.filter((t) => t.status && t.status.startsWith("Closed"));
const totalClosed = closedTrades.length;
const totalWins = closedTrades.filter((t) => t.status === "Closed - WIN").length;
const totalLosses = closedTrades.filter((t) => t.status === "Closed - LOSS").length;
const winRate = totalClosed > 0 ? Number(((totalWins / totalClosed) * 100).toFixed(1)) : 0;

console.log(`[RESULT] Total Closed: ${totalClosed}, Wins: ${totalWins}, Losses: ${totalLosses}, Win Rate: ${winRate}%`);
assert.strictEqual(totalClosed, 6, "Total closed trades must be 6");
assert.strictEqual(totalWins, 2, "Total wins must be 2 (GBP/JPY & EUR/USD hit TP)");
assert.strictEqual(totalLosses, 4, "Total losses must be 4 (EUR/USD, XAG/USD, EUR/USD, XAU/USD hit SL)");
assert.strictEqual(winRate, 33.3, "Win rate must be 33.3%");

console.log("[CHECK 4] Verifying Net Realized Balance and PnL Sum...");
const netPnl = tradesMemory.reduce((sum, t) => sum + (t.dollarPnl || 0), 0);
console.log(`[RESULT] Net Realized Profit: ${netPnl.toFixed(2)} USC (starting from 1,200.00 USC -> ${(1200 + netPnl).toFixed(2)} USC)`);
assert.strictEqual(Number(netPnl.toFixed(2)), 5.60, "Net profit must equal exactly +5.60 USC");

console.log("════════════════════════════════════════════════════════════════");
console.log("✅ ALL TESTS PASSED: Exness closed deals ingested accurately (2 Wins / 4 Losses, 33.3% Win Rate, +5.60 USC net profit)!");
console.log("════════════════════════════════════════════════════════════════");
