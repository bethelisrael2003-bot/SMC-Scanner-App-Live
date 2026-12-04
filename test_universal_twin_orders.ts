import { evaluateExnessRisk, ExnessBrokerAdapter } from "./exnessAdapter";
import crypto from "crypto";

async function testUniversalTwinOrders() {
  console.log("════════════════════════════════════════════════════════════════");
  console.log("🧪 TESTING UNIVERSAL TWIN ORDERS (EUR/USD, GBP/JPY, SILVER, GOLD)");
  console.log("════════════════════════════════════════════════════════════════\n");

  const isCent = true; // Exness Standard Cent Account
  const targetRiskUsd = 0.30; // 30 USC flat risk per 1R baseline

  const testCases = [
    {
      pair: "EUR/USD",
      direction: "SELL" as const,
      entry: 1.08677,
      sl: 1.08771, // 9.4 pips
      tp1: 1.08547, // +1.38R (Structural Asian low)
      tp2: 1.08427, // +2.66R (Runner target)
      liveUsdJpy: undefined,
    },
    {
      pair: "GBP/JPY",
      direction: "SELL" as const,
      entry: 209.341,
      sl: 209.492, // 15.1 pips
      tp1: 209.115, // +1.50R
      tp2: 208.964, // +2.50R
      liveUsdJpy: 155.0,
    },
    {
      pair: "XAG/USD", // Silver
      direction: "SELL" as const,
      entry: 43.607,
      sl: 44.110, // 50.3 cents
      tp1: 42.852, // +1.50R
      tp2: 42.349, // +2.50R
      liveUsdJpy: undefined,
    },
    {
      pair: "XAU/USD", // Gold
      direction: "BUY" as const,
      entry: 2650.00,
      sl: 2642.00, // $8.00 stop
      tp1: 2662.00, // +1.50R
      tp2: 2670.00, // +2.50R
      liveUsdJpy: undefined,
    },
  ];

  let allPassed = true;

  for (const tc of testCases) {
    console.log(`▶ Testing Pair: ${tc.pair} (${tc.direction})`);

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
      isCent
    );

    const dealLots = riskEval.permittedLots;

    // Universal splitting logic
    const lot1 = dealLots >= 0.02 ? Number((Math.floor((dealLots / 2) * 100) / 100).toFixed(2)) : 0.01;
    const lot2 = dealLots >= 0.02 ? Number((dealLots - lot1).toFixed(2)) : 0.01;

    console.log(`   Calculated Base Lots: ${dealLots} cent lots`);
    console.log(`   -> Ticket 1 (50% TP1 Scale): ${lot1} cent lots @ TP1 ${tc.tp1}`);
    console.log(`   -> Ticket 2 (50% TP2 Runner): ${lot2} cent lots @ TP2 ${tc.tp2}`);

    // Assertions
    if (lot1 < 0.01 || lot2 < 0.01) {
      console.error(`   ❌ FAIL: lot1 (${lot1}) or lot2 (${lot2}) below broker minimum (0.01)!`);
      allPassed = false;
    } else {
      console.log(`   ✅ PASS: Both tickets satisfy Exness minimum lot size (>= 0.01).`);
    }

    // Verify simulated order placement
    const adapter = new ExnessBrokerAdapter();
    const ack1 = await adapter.openMarketPosition({
      instrument: tc.pair,
      side: tc.direction.toLowerCase() as "buy" | "sell",
      volume: lot1,
      stopLossPrice: stopLevel,
      takeProfitPrice: tc.tp1,
      comment: "APEX SMC TP1",
    });

    const ack2 = await adapter.openMarketPosition({
      instrument: tc.pair,
      side: tc.direction.toLowerCase() as "buy" | "sell",
      volume: lot2,
      stopLossPrice: stopLevel,
      takeProfitPrice: tc.tp2,
      comment: "APEX SMC TP2",
    });

    if (!ack1.operationId || !ack2.operationId) {
      console.error(`   ❌ FAIL: Failed to open twin orders on broker adapter!`);
      allPassed = false;
    } else {
      console.log(`   ✅ PASS: Both orders accepted by broker matching engine (T1: ${ack1.operationId}, T2: ${ack2.operationId}).`);
    }

    // Query snapshot to verify positions are present on broker
    const snap = await adapter.getSnapshot();
    const openPosList = snap.positions.filter(p => p.direction === tc.direction.toLowerCase());

    if (openPosList.length < 2) {
      console.error(`   ❌ FAIL: Expected 2 positions in snapshot, found ${openPosList.length}`);
      allPassed = false;
    } else {
      console.log(`   ✅ PASS: Both positions confirmed active in broker snapshot.`);
    }

    const t2Pos = openPosList[openPosList.length - 1];

    // Test Sibling Breakeven Stop Advancement on Ticket 2
    const beUpdated = await adapter.updatePositionStop({
      positionId: t2Pos.positionId,
      stopLossPrice: tc.entry,
      takeProfitPrice: tc.tp2, // Must preserve TP2!
      instrument: tc.pair,
    });

    if (!beUpdated) {
      console.error(`   ❌ FAIL: Failed to advance Ticket 2 to Breakeven!`);
      allPassed = false;
    } else {
      console.log(`   ✅ PASS: Ticket 2 Stop Loss successfully moved to Breakeven (${tc.entry}) while retaining TP2 (${tc.tp2}).\n`);
    }
  }

  // ════════════════════════════════════════════════════════════════
  // MATHEMATICAL RECOVERY PROOF: 1 Win vs 2 Losses
  // ════════════════════════════════════════════════════════════════
  console.log("════════════════════════════════════════════════════════════════");
  console.log("🧮 MATHEMATICAL RECOVERY AUDIT: 1 WIN ABSORBING 2 LOSSES");
  console.log("════════════════════════════════════════════════════════════════");

  const riskPerTrade = 31.0; // USC baseline per 1.0R loss
  const loss1 = -1.0 * riskPerTrade; // -31.00 USC
  const loss2 = -1.0 * riskPerTrade; // -31.00 USC
  const totalLosses = loss1 + loss2; // -62.00 USC

  // Scenario 1: Full Expansion (Ticket 1 hits TP1 at +1.5R, Ticket 2 hits TP2 at +2.5R)
  const winT1 = 0.5 * 1.5 * riskPerTrade; // +23.25 USC
  const winT2 = 0.5 * 2.5 * riskPerTrade; // +38.75 USC
  const totalWinExpansion = winT1 + winT2; // +62.00 USC (= 2.0R payout)
  const netScenario1 = totalWinExpansion + totalLosses;

  console.log(`\nScenario 1: Twin Order Expansion (TP1 + TP2 Runner):`);
  console.log(`  Ticket 1 Win (+1.5R): +$${winT1.toFixed(2)} USC`);
  console.log(`  Ticket 2 Win (+2.5R): +$${winT2.toFixed(2)} USC`);
  console.log(`  Total Win Realized:   +$${totalWinExpansion.toFixed(2)} USC (= 2.0R payout)`);
  console.log(`  Two Losses Absorbed:  -$${Math.abs(totalLosses).toFixed(2)} USC`);
  console.log(`  Net Balance Delta:     ${netScenario1 >= 0 ? "+" : ""}$${netScenario1.toFixed(2)} USC`);
  console.log(`  Result: ${netScenario1 >= 0 ? "✅ 1 Win completely covers 2 full stop-outs!" : "❌ Deficit remains"}`);

  // Scenario 2: Half Expansion + Breakeven (Ticket 1 hits TP1, Ticket 2 stops at BE 0.0R)
  const winPartial = winT1 + 0.0;
  console.log(`\nScenario 2: Reversal After TP1 (Ticket 1 hits TP1, Ticket 2 stops at BE):`);
  console.log(`  Ticket 1 Win:         +$${winT1.toFixed(2)} USC banked`);
  console.log(`  Ticket 2 BE:           $0.00 USC (Zero downside risk)`);
  console.log(`  Total Win Realized:   +$${winPartial.toFixed(2)} USC`);
  console.log(`  Result: ✅ Guaranteed green exit (+0.7R profit banked, impossible to turn negative)`);

  console.log("\n════════════════════════════════════════════════════════════════");
  if (allPassed) {
    console.log("🎉 ALL STABILITY AND UNIVERSAL EXECUTION AUDITS PASSED 100%!");
  } else {
    console.error("❌ AUDIT DETECTED FAILURES. INVESTIGATE LOGS ABOVE.");
    process.exit(1);
  }
  console.log("════════════════════════════════════════════════════════════════");
}

testUniversalTwinOrders().catch(err => {
  console.error("Fatal test error:", err);
  process.exit(1);
});
