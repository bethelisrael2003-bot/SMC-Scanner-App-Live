import assert from "node:assert";
import { ExnessDeal, EXNESS_TO_APEX_MAP } from "./exnessAdapter";

console.log("════════════════════════════════════════════════════════════════");
console.log("🧪 RUNNING EXNESS CLOSED DEALS INGESTION & WIN RATE UNIT TEST");
console.log("════════════════════════════════════════════════════════════════");

// 1. Mock 3 Exness Closed Deals from Today
const mockDeals: ExnessDeal[] = [
  // Deal 1: EUR/USD SELL (loss -31.60 USC)
  {
    dealId: "deal_757384_in",
    positionId: "757384",
    instrument: "EURUSDc",
    direction: "sell",
    volume: 0.05,
    price: 1.16010,
    profit: 0,
    commission: 0,
    swap: 0,
    eventTime: "2026-12-01T08:30:00Z",
    type: "open"
  },
  {
    dealId: "deal_757384_out",
    positionId: "757384",
    instrument: "EURUSDc",
    direction: "buy",
    volume: 0.05,
    price: 1.16075,
    profit: -31.60,
    commission: 0,
    swap: 0,
    eventTime: "2026-12-01T09:15:00Z",
    type: "close",
    comment: "sl hit"
  },
  // Deal 2: GBP/JPY BUY (win +21.40 USC)
  {
    dealId: "deal_757810_in",
    positionId: "757810",
    instrument: "GBPJPYc",
    direction: "buy",
    volume: 0.04,
    price: 210.450,
    profit: 0,
    commission: 0,
    swap: 0,
    eventTime: "2026-12-01T10:00:00Z",
    type: "open"
  },
  {
    dealId: "deal_757810_out",
    positionId: "757810",
    instrument: "GBPJPYc",
    direction: "sell",
    volume: 0.04,
    price: 210.820,
    profit: 21.40,
    commission: 0,
    swap: 0,
    eventTime: "2026-12-01T11:20:00Z",
    type: "close",
    comment: "tp1 reached"
  },
  // Deal 3: XAU/USD BUY (win +15.80 USC)
  {
    dealId: "deal_757929_in",
    positionId: "757929",
    instrument: "XAUUSDc",
    direction: "buy",
    volume: 0.01,
    price: 2650.00,
    profit: 0,
    commission: 0,
    swap: 0,
    eventTime: "2026-12-01T12:00:00Z",
    type: "open"
  },
  {
    dealId: "deal_757929_out",
    positionId: "757929",
    instrument: "XAUUSDc",
    direction: "sell",
    volume: 0.01,
    price: 2655.00,
    profit: 15.80,
    commission: 0,
    swap: 0,
    eventTime: "2026-12-01T13:45:00Z",
    type: "close",
    comment: "tp1 hit"
  }
];

const INSTITUTIONAL_CORE_PAIRS = ["EUR/USD", "GBP/JPY", "XAG/USD", "XAU/USD"];

// 2. Simulate Ingestion Logic
let tradesMemory: any[] = []; // Empty on restart!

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

    const isProfit = (activeCloseDeal.profit || 0) >= 0;
    const comment = (activeCloseDeal.comment || "").toLowerCase();
    const reason = (activeCloseDeal.reason || "").toLowerCase();
    const isTp = comment.includes("tp") || reason.includes("tp") || comment.includes("take_profit") || reason.includes("take_profit");
    const isSl = comment.includes("sl") || reason.includes("sl") || comment.includes("stop_loss") || reason.includes("stop_loss");

    const closeReason = isTp ? "TP1" : isSl ? "SL" : (isProfit ? "TP1" : "SL");
    const closedBy = isTp ? "BROKER_EXECUTION:TP" : isSl ? "BROKER_EXECUTION:SL" : (isProfit ? "BROKER_EXECUTION:TP" : "BROKER_EXECUTION:SL");

    let existingTrade = tradesMemory.find((t: any) => 
      t.dealReference === posId || 
      t.dealReference === activeCloseDeal.dealId || 
      String(t.id).includes(posId) ||
      String(t.id).includes(activeCloseDeal.dealId)
    );

    if (existingTrade) {
      existingTrade.dealReference = posId;
      existingTrade.closePrice = activeCloseDeal.price;
      existingTrade.closeTimestamp = activeCloseDeal.eventTime;
      existingTrade.realBrokerCashPnl = activeCloseDeal.profit;
      existingTrade.dollarPnl = activeCloseDeal.profit;
      existingTrade.dataQuality = "real-fill";
      existingTrade.status = isProfit ? "Closed - WIN" : "Closed - LOSS";
      existingTrade.closeReason = closeReason;
      existingTrade.closedBy = closedBy;
      existingTrade.rrGained = isProfit ? 1.0 : -1.0;
    } else {
      const cleanDir = (entryDeal.direction || activeCloseDeal.direction || "sell").toUpperCase();
      const entryPrice = entryDeal !== activeCloseDeal && entryDeal.price > 0 ? entryDeal.price : activeCloseDeal.price;
      const closePrice = activeCloseDeal.price;

      const newTrade = {
        id: `vtrade_exn_${posId}`,
        pair,
        direction: cleanDir,
        grade: "A",
        setupType: "Trend Sweep (🌊)",
        timestamp: entryDeal.eventTime || activeCloseDeal.eventTime,
        entryPrice,
        sl: entryPrice,
        tp1: closePrice,
        initialSl: entryPrice,
        closePrice,
        status: isProfit ? "Closed - WIN" : "Closed - LOSS",
        closeTimestamp: activeCloseDeal.eventTime,
        updatedAt: activeCloseDeal.eventTime,
        breakevenTriggered: isProfit,
        rrGained: isProfit ? 1.0 : -1.0,
        rawR: isProfit ? 1.0 : -1.0,
        dealReference: posId,
        broker: "exness",
        size: activeCloseDeal.volume || 0.01,
        unitLabel: "lots",
        closeReason,
        closedBy,
        dataQuality: "real-fill",
        dollarPnl: activeCloseDeal.profit,
        realBrokerCashPnl: activeCloseDeal.profit,
      };
      tradesMemory.push(newTrade);
    }
  }
}

// Run the sync
simulateSyncClosedBrokerTrades(mockDeals);

// 3. Assertions
console.log(`[CHECK 1] Ingested Trades Count: ${tradesMemory.length}`);
assert.strictEqual(tradesMemory.length, 3, "All 3 closed broker positions must be auto-ingested");

console.log("[CHECK 2] Verifying Data Quality and Fill Attributes...");
for (const t of tradesMemory) {
  assert.strictEqual(t.dataQuality, "real-fill", "Data quality must be real-fill");
  assert.strictEqual(t.broker, "exness", "Broker must be exness");
  assert(t.status.startsWith("Closed"), "Status must be Closed");
}

console.log("[CHECK 3] Verifying Performance Stats Calculation...");
// Performance stats cleanTrades filter
const cleanTrades = tradesMemory.filter((t: any) => 
  t.dataQuality !== "flagged-corrupt" && 
  t.dataQuality !== "corrupt" && 
  t.dataQuality !== "stale-feed" && 
  t.dataQuality !== "inverted-era"
);

assert.strictEqual(cleanTrades.length, 3, "cleanTrades must include all 3 real-fill trades");

const closedTrades = cleanTrades.filter((t) => t.status && t.status.startsWith("Closed"));
const totalClosed = closedTrades.length;
const totalWins = closedTrades.filter((t) => t.status === "Closed - WIN").length;
const totalLosses = closedTrades.filter((t) => t.status === "Closed - LOSS").length;
const winRate = totalClosed > 0 ? Number(((totalWins / totalClosed) * 100).toFixed(1)) : 0;

console.log(`[RESULT] Total Closed: ${totalClosed}, Wins: ${totalWins}, Losses: ${totalLosses}, Win Rate: ${winRate}%`);
assert.strictEqual(totalClosed, 3, "Total closed trades must be 3");
assert.strictEqual(totalWins, 2, "Total wins must be 2");
assert.strictEqual(totalLosses, 1, "Total losses must be 1");
assert.strictEqual(winRate, 66.7, "Win rate must be 66.7%");

console.log("[CHECK 4] Verifying Net Balance and PnL Sum...");
const netPnl = tradesMemory.reduce((sum, t) => sum + (t.dollarPnl || 0), 0);
console.log(`[RESULT] Net Realized Profit: ${netPnl.toFixed(2)} USC (starting from 1200 USC -> ${1200 + netPnl} USC)`);
assert.strictEqual(Number(netPnl.toFixed(2)), 5.60, "Net profit must equal +5.60 USC");

console.log("════════════════════════════════════════════════════════════════");
console.log("✅ ALL TESTS PASSED: Exness closed deals ingested, win rate = 66.7% (2W / 1L)!");
console.log("════════════════════════════════════════════════════════════════");
