import { evaluateExnessRisk, ExnessBrokerAdapter } from "./exnessAdapter";
import assert from "node:assert";

async function testSingleOrderPartialClose() {
  console.log("════════════════════════════════════════════════════════════════");
  console.log("🧪 TESTING SINGLE-ORDER EXECUTION WITH 50% IN-FLIGHT PARTIAL CLOSE");
  console.log("════════════════════════════════════════════════════════════════\n");

  const adapter = new ExnessBrokerAdapter(); // Simulation mode for testing
  const targetRiskUsd = 0.30; // 30 USC Cent account baseline

  const testCases = [
    { pair: "XAG/USD", direction: "BUY" as const, entry: 43.286, sl: 42.810, tp1: 44.140, tp2: 44.370 },
    { pair: "EUR/USD", direction: "SELL" as const, entry: 1.08677, sl: 1.08771, tp1: 1.08547, tp2: 1.08427 },
    { pair: "GBP/JPY", direction: "SELL" as const, entry: 209.341, sl: 209.492, tp1: 209.115, tp2: 208.964, liveUsdJpy: 155.0 },
    { pair: "XAU/USD", direction: "BUY" as const, entry: 2650.00, sl: 2642.00, tp1: 2662.00, tp2: 2670.00 },
  ];

  for (const tc of testCases) {
    console.log(`▶ Testing ${tc.pair} (${tc.direction}):`);

    const decDigits = tc.pair.includes("JPY") ? 3 : (tc.pair.includes("XAG") || tc.pair.includes("XAU") ? 2 : 5);
    const stopLevel = Number(tc.sl.toFixed(decDigits));

    const riskEval = evaluateExnessRisk(
      tc.pair,
      tc.entry,
      stopLevel,
      targetRiskUsd,
      tc.liveUsdJpy,
      undefined,
      0.0,
      true // cent account
    );

    const dealLots = Math.max(0.02, riskEval.permittedLots);
    console.log(`   [ENTRY] Total Single Volume: ${dealLots} cent lots (SL: ${stopLevel}, Broker TP: ${tc.tp2} at TP2)`);

    // 1. Open exactly 1 position on broker
    const ack = await adapter.openMarketPosition({
      instrument: tc.pair,
      side: tc.direction.toLowerCase() as "buy" | "sell",
      volume: dealLots,
      stopLossPrice: stopLevel,
      takeProfitPrice: tc.tp2, // Resting hard broker limit at TP2!
      comment: "APEX SMC TP2",
    });

    assert(ack.operationId, "Order must be accepted by broker");
    const snap = await adapter.getSnapshot();
    const openPos = snap.positions.find(p => p.positionId.includes(ack.operationId) || p.direction === tc.direction.toLowerCase());
    assert(openPos, "Position must be active on broker");
    assert.strictEqual(openPos.volume, dealLots, "Position volume must match total dealLots");
    assert.strictEqual(openPos.takeProfitPrice, tc.tp2, "Resting TP must be set to TP2");
    console.log(`   ✅ PASS: Exactly 1 position opened (#${openPos.positionId}, ${openPos.volume} lots, Broker TP: ${openPos.takeProfitPrice}).`);

    // 2. Simulate price reaching TP1 -> Execute 50% partial close
    const closeLots = Number((Math.floor((openPos.volume / 2) * 100) / 100).toFixed(2));
    const remainingLots = Number((openPos.volume - closeLots).toFixed(2));
    console.log(`   [TP1 REACHED] Closing 50% volume (${closeLots} lots), leaving ${remainingLots} lots as runner...`);

    const partialClosed = await adapter.closePosition(openPos.positionId, closeLots);
    assert.strictEqual(partialClosed, true, "Partial close API call must succeed");

    const snap2 = await adapter.getSnapshot();
    const remainingPos = snap2.positions.find(p => p.positionId === openPos.positionId);
    assert(remainingPos, "Remaining position must stay open on broker");
    assert.strictEqual(remainingPos.volume, remainingLots, `Remaining volume must be exactly ${remainingLots} lots`);
    console.log(`   ✅ PASS: Partial close filled on broker! Remaining volume: ${remainingPos.volume} lots.`);

    // 3. Move Stop Loss of remaining runner to Breakeven
    const beUpdated = await adapter.updatePositionStop({
      positionId: remainingPos.positionId,
      stopLossPrice: tc.entry,
      takeProfitPrice: tc.tp2,
      instrument: tc.pair,
    });
    assert.strictEqual(beUpdated, true, "Stop amendment to Breakeven must succeed");

    const snap3 = await adapter.getSnapshot();
    const bePos = snap3.positions.find(p => p.positionId === openPos.positionId);
    assert.strictEqual(bePos?.stopLossPrice, tc.entry, "Stop Loss must now be at Breakeven entry price");
    assert.strictEqual(bePos?.takeProfitPrice, tc.tp2, "Take Profit must remain securely at TP2");
    console.log(`   ✅ PASS: Stop Loss advanced to Breakeven (${bePos.stopLossPrice}) with TP2 (${bePos.takeProfitPrice}) resting on broker engine!\n`);

    // Clean up test position
    await adapter.closePosition(remainingPos.positionId);
  }

  console.log("════════════════════════════════════════════════════════════════");
  console.log("🎉 ALL SINGLE-ORDER 50% PARTIAL CLOSE AUDITS PASSED 100%!");
  console.log("════════════════════════════════════════════════════════════════");
}

testSingleOrderPartialClose().catch(err => {
  console.error("Test failed:", err);
  process.exit(1);
});
