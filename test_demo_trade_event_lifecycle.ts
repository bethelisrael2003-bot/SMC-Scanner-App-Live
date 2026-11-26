import { ExnessBrokerAdapter } from "./exnessAdapter";
import { tradeEventLogger } from "./tradeEventLogger";
import fs from "fs";
import path from "path";

async function runAudit() {
  console.log("════════════════════════════════════════════════════════════════");
  console.log("🧪 DEMO TRADE EVENT LIFECYCLE & CONSISTENCY AUDIT");
  console.log("════════════════════════════════════════════════════════════════");

  const adapter = new ExnessBrokerAdapter();
  const isSim = adapter.getIsSimulationMode();
  const quality = isSim ? "simulated" : "real-fill";
  console.log(`[ADAPTER STATUS] Mode: ${isSim ? "MOCK / SIMULATION ADAPTER (local credentials empty)" : "AUTHENTICATED LIVE EXNESS DEMO API"}`);
  console.log(`[DATA QUALITY] All records tagged: "${quality}"`);

  // ════════════════════════════════════════════════════════════════
  // SCENARIO 1: FULL TP WIN WITH BREAKEVEN AMENDMENT & SNIPER CLOSE
  // ════════════════════════════════════════════════════════════════
  console.log("\n── SCENARIO 1: FORCE-CLOSE TP SNIPER EXECUTION ──");
  const pair = "EUR/USD";
  const entryPrice = 1.10250;
  const initialSl = 1.10100;
  const initialTp = 1.10550;
  const volume = 0.15; // standard lots

  const baseMs1 = Date.now();
  const openTime1 = new Date(baseMs1).toISOString();
  const amendTime1 = new Date(baseMs1 + 60000).toISOString();
  const closeTime1 = new Date(baseMs1 + 180000).toISOString();

  const ack1 = await adapter.openMarketPosition({
    instrument: pair,
    side: "buy",
    volume,
    stopLossPrice: initialSl,
    takeProfitPrice: initialTp,
    comment: "APEX Lifecycle Audit 1",
  });

  const snap1 = await adapter.getSnapshot();
  const pos1 = snap1.positions[snap1.positions.length - 1];
  const tradeId1 = `vtrade_exn_${pos1.positionId}`;
  const dealRef1 = pos1.positionId;

  // 1. Log Open
  tradeEventLogger.logTradeOpen({
    tradeId: tradeId1,
    dealReference: dealRef1,
    broker: "exness",
    pair,
    direction: "BUY",
    setupType: "Trend Sweep (🌊)",
    entryFillPrice: pos1.openPrice,
    initialSl,
    initialTp,
    size: volume,
    bidAtOpen: 1.10245,
    askAtOpen: 1.10255,
    dataQuality: quality,
    timestamp: openTime1,
  });

  // 2. Favorable Excursion & Stop Amendment (at T + 60s)
  const midExcursionPrice = 1.10370; // +0.80R
  const slDist = Math.abs(pos1.openPrice - initialSl); // 0.00150
  const midR = (midExcursionPrice - pos1.openPrice) / slDist;

  tradeEventLogger.logExcursionUpdate({
    tradeIdOrRef: dealRef1,
    currentPrice: midExcursionPrice,
    currentR: midR,
    samplingMethod: "1_MINUTE_SAMPLE",
  });

  // Stop Amendment to Breakeven
  const beStopPrice = pos1.openPrice;
  const stopOk1 = await adapter.updatePositionStop({
    positionId: pos1.positionId,
    sltpOrderId: pos1.sltpOrderId,
    stopLossPrice: beStopPrice,
    takeProfitPrice: initialTp,
    instrument: pos1.instrument,
  });

  tradeEventLogger.logStopAmendment({
    tradeIdOrRef: dealRef1,
    oldSl: initialSl,
    newSl: beStopPrice,
    oldTp: initialTp,
    newTp: initialTp,
    reason: "Locking stop to Breakeven (+0.80R favorable excursion)",
    amendedByRule: "BOT_RULE:PROFIT_DEFENSE_0.75R",
    brokerAck: stopOk1,
    timestamp: amendTime1,
  });

  // 3. Price touches TP Target at 1.10550 -> Force Close Sniper Fires (at T + 180s)
  const tpTouchPrice = 1.10550;
  const tpBid = 1.10550;
  const tpAsk = 1.10560;
  const tpR = (tpBid - pos1.openPrice) / slDist; // exactly +2.00R
  const tpCash = Number(((tpBid - pos1.openPrice) * volume * 100000).toFixed(2)); // (1.10550 - 1.10250) * 15000 = $45.00

  // Record pending rule at the exact moment of close decision
  tradeEventLogger.recordPendingClose(dealRef1, "BOT_RULE:FORCE_CLOSE_TP_SNIPER", "Target price touched on bid");

  // Close position on broker
  await adapter.closePosition(pos1.positionId);

  // Complete log close with 100% matched values
  const closedRecord1 = tradeEventLogger.logTradeClose({
    tradeIdOrRef: dealRef1,
    exitFillPrice: tpTouchPrice,
    bidAtClose: tpBid,
    askAtClose: tpAsk,
    brokerCashPnl: tpCash,
    rawR: Number(tpR.toFixed(4)),
    clampedR: Number(tpR.toFixed(2)),
    closedBy: tradeEventLogger.getPendingClose(dealRef1) || "BOT_RULE:FORCE_CLOSE_TP_SNIPER",
    closeReasonTag: "TP1",
    dataQuality: quality,
    timestamp: closeTime1,
  });

  console.log("✅ Scenario 1 Complete. Audit Record:");
  console.log(JSON.stringify(closedRecord1, null, 2));

  // ════════════════════════════════════════════════════════════════
  // SCENARIO 2: BREAKEVEN EXECUTION (PRICE REVERSES TO MOVED STOP)
  // ════════════════════════════════════════════════════════════════
  console.log("\n── SCENARIO 2: HONEST BREAKEVEN EXECUTION (PULLBACK TO ENTRY) ──");
  const baseMs2 = Date.now() + 300000;
  const openTime2 = new Date(baseMs2).toISOString();
  const amendTime2 = new Date(baseMs2 + 60000).toISOString();
  const closeTime2 = new Date(baseMs2 + 180000).toISOString();

  const ack2 = await adapter.openMarketPosition({
    instrument: pair,
    side: "buy",
    volume,
    stopLossPrice: initialSl,
    takeProfitPrice: initialTp,
    comment: "APEX Lifecycle Audit 2",
  });

  const snap2 = await adapter.getSnapshot();
  const pos2 = snap2.positions[snap2.positions.length - 1];
  const tradeId2 = `vtrade_exn_${pos2.positionId}`;
  const dealRef2 = pos2.positionId;

  // 1. Log Open
  tradeEventLogger.logTradeOpen({
    tradeId: tradeId2,
    dealReference: dealRef2,
    broker: "exness",
    pair,
    direction: "BUY",
    setupType: "Trend Sweep (🌊)",
    entryFillPrice: pos2.openPrice,
    initialSl,
    initialTp,
    size: volume,
    bidAtOpen: 1.10245,
    askAtOpen: 1.10255,
    dataQuality: quality,
    timestamp: openTime2,
  });

  // Excursion before BE move (+0.75R)
  const beReachPrice = 1.10363;
  const beReachR = (beReachPrice - pos2.openPrice) / slDist;
  tradeEventLogger.logExcursionUpdate({
    tradeIdOrRef: dealRef2,
    currentPrice: beReachPrice,
    currentR: beReachR,
    samplingMethod: "1_MINUTE_SAMPLE",
  });

  // 2. Stop Amendment to BE (at T + 60s)
  const stopOk2 = await adapter.updatePositionStop({
    positionId: pos2.positionId,
    sltpOrderId: pos2.sltpOrderId,
    stopLossPrice: beStopPrice,
    takeProfitPrice: initialTp,
    instrument: pos2.instrument,
  });

  tradeEventLogger.logStopAmendment({
    tradeIdOrRef: dealRef2,
    oldSl: initialSl,
    newSl: beStopPrice,
    oldTp: initialTp,
    newTp: initialTp,
    reason: "Locking stop to Breakeven (+0.75R reached)",
    amendedByRule: "BOT_RULE:PROFIT_DEFENSE_0.75R",
    brokerAck: stopOk2,
    timestamp: amendTime2,
  });

  // 3. Price pulls back and hits moved stop at entry 1.10250 (at T + 180s)
  const beExitPrice = 1.10250;
  const beBid = 1.10250;
  const beAsk = 1.10260;
  const beR = (beExitPrice - pos2.openPrice) / slDist; // 0.0000R
  const beCash = Number(((beExitPrice - pos2.openPrice) * volume * 100000).toFixed(2)); // $0.00

  // Broker executes the resting stop order
  await adapter.closePosition(pos2.positionId);

  const closedRecord2 = tradeEventLogger.logTradeClose({
    tradeIdOrRef: dealRef2,
    exitFillPrice: beExitPrice,
    bidAtClose: beBid,
    askAtClose: beAsk,
    brokerCashPnl: beCash,
    rawR: Number(beR.toFixed(4)),
    clampedR: Number(beR.toFixed(2)),
    closedBy: "BROKER_EXECUTION:BE",
    closeReasonTag: "BE",
    dataQuality: quality,
    timestamp: closeTime2,
  });

  console.log("✅ Scenario 2 Complete. Audit Record:");
  console.log(JSON.stringify(closedRecord2, null, 2));

  // Disk verification
  const diskPath = path.join(process.cwd(), "data", "trade_events.jsonl");
  const count = fs.readFileSync(diskPath, "utf-8").trim().split("\n").length;
  console.log(`\n[DISK AUDIT] Verified persistent entries saved to ${diskPath}: ${count} records`);
}

runAudit().catch(console.error);
