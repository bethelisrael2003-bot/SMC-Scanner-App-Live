import assert from "node:assert";

interface TestVirtualTrade {
  id: string;
  pair: string;
  direction: "BUY" | "SELL";
  entryPrice: number;
  sl: number;
  initialSl: number;
  tp1: number;
  status: "Open" | "Closed - WIN" | "Closed - LOSS";
  rrGained: number;
  closeReason?: string;
  nearSlTested?: boolean;
  nearTpReached?: boolean;
  peakProgressToTp?: number;
}

function simulatePriceTick(trade: TestVirtualTrade, checkPrice: number): { action: "NONE" | "CLOSED"; reason?: string; rr?: number } {
  const slDist = Math.abs(trade.entryPrice - trade.initialSl);
  const currentR = slDist > 0
    ? Number(((trade.direction === "BUY" ? (checkPrice - trade.entryPrice) : (trade.entryPrice - checkPrice)) / slDist).toFixed(4))
    : 0;

  // 1. THE ESCAPE HATCH: Arm on deep MAE (<= -0.75R)
  if (!trade.nearSlTested && currentR <= -0.75) {
    trade.nearSlTested = true;
  }

  // 2. THE ESCAPE HATCH: Trigger on relief bounce back to entry / small profit (>= +0.05R)
  if (trade.nearSlTested && currentR >= 0.05) {
    trade.status = currentR >= 0 ? "Closed - WIN" : "Closed - LOSS";
    trade.rrGained = Number(currentR.toFixed(2));
    trade.closeReason = "ESCAPE_HATCH_SCRATCH";
    return { action: "CLOSED", reason: trade.closeReason, rr: trade.rrGained };
  }

  // 3. THE PROXIMITY LOCK: Detect >= 80% progress to TP & lock on reversal (<= 70%)
  const tpDist = Math.abs(trade.tp1 - trade.entryPrice);
  if (tpDist > 0) {
    const currentProgressToTp = Number(((trade.direction === "BUY"
      ? (checkPrice - trade.entryPrice) / tpDist
      : (trade.entryPrice - checkPrice) / tpDist)).toFixed(4));

    if (currentProgressToTp >= 0.80) {
      trade.nearTpReached = true;
      trade.peakProgressToTp = Math.max(trade.peakProgressToTp || 0, currentProgressToTp);
    }

    if (trade.nearTpReached && currentProgressToTp <= 0.70) {
      trade.status = "Closed - WIN";
      trade.rrGained = Number(currentR.toFixed(2));
      trade.closeReason = "PROXIMITY_LOCK_WIN";
      return { action: "CLOSED", reason: trade.closeReason, rr: trade.rrGained };
    }
  }

  // 4. Standard hard TP and SL checks
  if (trade.direction === "BUY") {
    if (checkPrice <= trade.sl) {
      trade.status = "Closed - LOSS";
      trade.rrGained = -1.0;
      trade.closeReason = "SL";
      return { action: "CLOSED", reason: "SL", rr: -1.0 };
    }
    if (checkPrice >= trade.tp1) {
      trade.status = "Closed - WIN";
      trade.rrGained = Number(((trade.tp1 - trade.entryPrice) / slDist).toFixed(2));
      trade.closeReason = "TP1";
      return { action: "CLOSED", reason: "TP1", rr: trade.rrGained };
    }
  } else {
    if (checkPrice >= trade.sl) {
      trade.status = "Closed - LOSS";
      trade.rrGained = -1.0;
      trade.closeReason = "SL";
      return { action: "CLOSED", reason: "SL", rr: -1.0 };
    }
    if (checkPrice <= trade.tp1) {
      trade.status = "Closed - WIN";
      trade.rrGained = Number(((trade.entryPrice - trade.tp1) / slDist).toFixed(2));
      trade.closeReason = "TP1";
      return { action: "CLOSED", reason: "TP1", rr: trade.rrGained };
    }
  }

  return { action: "NONE" };
}

async function runTests() {
  console.log("════════════════════════════════════════════════════════════════");
  console.log("🧪 AUDITING ESCAPE HATCH & PROXIMITY LOCK EXIT ENGINE");
  console.log("════════════════════════════════════════════════════════════════\n");

  // TEST 1: Escape Hatch rescues a near-death trade that would have suffered a -1.00R loss
  console.log("▶ TEST 1: Escape Hatch (Near-SL Relief Bailout)");
  const trade1: TestVirtualTrade = {
    id: "trade_1",
    pair: "EUR/USD",
    direction: "BUY",
    entryPrice: 1.08000,
    sl: 1.07800, // 20 pips risk (1R = 20 pips)
    initialSl: 1.07800,
    tp1: 1.08400, // +2R
    status: "Open",
    rrGained: 0,
    nearSlTested: false,
    nearTpReached: false,
  };

  // Price drops deep to 1.07840 (-16 pips = -0.80R)
  simulatePriceTick(trade1, 1.07840);
  assert.strictEqual(trade1.nearSlTested, true, "Escape Hatch must be armed after -0.80R adverse excursion");
  console.log("   ✓ Armed successfully at -0.80R MAE (within 20% of SL)");

  // Price relief-bounces back to entry + 1 pip (1.08010 = +0.05R)
  const res1 = simulatePriceTick(trade1, 1.08010);
  assert.strictEqual(res1.action, "CLOSED");
  assert.strictEqual(res1.reason, "ESCAPE_HATCH_SCRATCH");
  assert.strictEqual(trade1.status, "Closed - WIN");
  console.log(`   ✓ Triggered relief exit: Scratched at +${trade1.rrGained}R, avoiding rollover SL!\n`);

  // TEST 2: Proximity Lock banks a winning trade that gets within 85% of TP and reverses
  console.log("▶ TEST 2: Proximity Lock (Near-TP Reversal Exhaustion Exit)");
  const trade2: TestVirtualTrade = {
    id: "trade_2",
    pair: "GBP/JPY",
    direction: "SELL",
    entryPrice: 200.000,
    sl: 200.500, // 50 pips risk
    initialSl: 200.500,
    tp1: 199.000, // 100 pips reward = 2.0R
    status: "Open",
    rrGained: 0,
    nearSlTested: false,
    nearTpReached: false,
  };

  // Price plunges in favor to 199.150 (85 pips into a 100-pip target = 85% progress to TP, +1.70R)
  simulatePriceTick(trade2, 199.150);
  assert.strictEqual(trade2.nearTpReached, true, "Proximity Lock must arm at 85% progress");
  console.log(`   ✓ Proximity lock armed at ${(trade2.peakProgressToTp! * 100).toFixed(0)}% of TP (+1.70R)`);

  // Price begins to reverse, pulling back to 199.350 (65 pips progress = 65% of TP, crossed below 70%)
  const res2 = simulatePriceTick(trade2, 199.350);
  assert.strictEqual(res2.action, "CLOSED");
  assert.strictEqual(res2.reason, "PROXIMITY_LOCK_WIN");
  assert.strictEqual(trade2.status, "Closed - WIN");
  console.log(`   ✓ Locked in profit on reversal: Banked +${trade2.rrGained}R (+1.30R), preventing full bleed-back!\n`);

  // TEST 3: Retest Breathing Room (No premature Breakeven stop-out)
  console.log("▶ TEST 3: Retest Breathing Room (Breakeven Removed)");
  const trade3: TestVirtualTrade = {
    id: "trade_3",
    pair: "XAU/USD",
    direction: "BUY",
    entryPrice: 2650.00,
    sl: 2640.00, // $10 risk
    initialSl: 2640.00,
    tp1: 2670.00, // $20 target = 2.0R
    status: "Open",
    rrGained: 0,
    nearSlTested: false,
    nearTpReached: false,
  };

  // Price moves to +1.0R (2660.00)
  simulatePriceTick(trade3, 2660.00);
  console.log("   ✓ Price reaches +1.0R. (No Breakeven stop moved, setup breathes)");

  // Price pulls back to 2651.00 (+0.10R - under old rules this would have been stopped at 0R BE)
  const res3a = simulatePriceTick(trade3, 2651.00);
  assert.strictEqual(res3a.action, "NONE", "Trade must remain open during ordinary retest");
  console.log("   ✓ Survived retest pullback to 2651.00 without being prematurely scratched");

  // Price expands to full TP1 (2670.00)
  const res3b = simulatePriceTick(trade3, 2670.00);
  assert.strictEqual(res3b.action, "CLOSED");
  assert.strictEqual(res3b.reason, "TP1");
  assert.strictEqual(trade3.rrGained, 2.0);
  console.log("   ✓ Reached 100% full Take Profit (+2.00R win on full size)!\n");

  console.log("════════════════════════════════════════════════════════════════");
  console.log("🎉 ALL EXIT ENGINE CHECKS PASSED 100%!");
  console.log("════════════════════════════════════════════════════════════════");
}

runTests().catch(err => {
  console.error("Test failed:", err);
  process.exit(1);
});
