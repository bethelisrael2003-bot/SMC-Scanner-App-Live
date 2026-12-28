import {
  evaluateKronosTrajectory,
  normalizeAndQuantizeSeries,
  computeAtr,
  type KronosCandle
} from "./kronosEngine";

function assert(condition: boolean, msg: string) {
  if (!condition) {
    throw new Error(`[FAIL] ${msg}`);
  }
}

console.log("=== RUNNING KRONOS QUANT VALIDATOR TEST SUITE ===");

// 1. Synthesize 50 candles of strong bullish expansion
const bullishCandles: KronosCandle[] = [];
let basePrice = 1.0700;
for (let i = 0; i < 50; i++) {
  const o = basePrice;
  const c = o + 0.0008; // Strong green candle
  const h = c + 0.0002;
  const l = o - 0.0001;
  bullishCandles.push({ open: o, high: h, low: l, close: c, time: i });
  basePrice = c;
}

const pipSize = 0.0001;
const bullTrajectory = evaluateKronosTrajectory("EUR/USD", bullishCandles, pipSize, 40);
assert(bullTrajectory !== null, "Bullish trajectory should not be null");
console.log(`[TEST 1] Bullish Regime: ${bullTrajectory?.macroRegime}, Confidence: ${bullTrajectory?.aiConfidence}%, Projected Drift: +${bullTrajectory?.projectedDrift12BarsPips} pips`);
assert(bullTrajectory!.macroRegime === "STRONG_BULL" || bullTrajectory!.macroRegime === "BULL", "Regime must be BULL");

// Test alignment with BUY candidate
const buyValidation = bullTrajectory!.alignmentWith("BUY", 16.0, 24.0);
console.log(`[TEST 2] BUY Validation Verdict: ${buyValidation.verdict}, Conviction: ${buyValidation.aiConvictionScore}`);
assert(buyValidation.verdict === "ALIGNED", "BUY must align with Bullish Kronos trajectory");
assert(buyValidation.riskModifier >= 1.0, "Aligned buy must have full risk modifier");

// Test conflict with SELL candidate
const sellValidation = bullTrajectory!.alignmentWith("SELL", 16.0, 24.0);
console.log(`[TEST 3] SELL Validation Verdict: ${sellValidation.verdict}, Reasons:`, sellValidation.reasons);
assert(sellValidation.verdict === "OPPOSED", "SELL must be OPPOSED to Bullish Kronos trajectory");
assert(sellValidation.riskModifier === 0.0, "Opposed sell risk modifier must be 0.0");

// 2. Synthesize bearish breakdown
const bearishCandles: KronosCandle[] = [];
basePrice = 206.50;
for (let i = 0; i < 50; i++) {
  const o = basePrice;
  const c = o - 0.25; // Strong red candle
  const h = o + 0.05;
  const l = c - 0.05;
  bearishCandles.push({ open: o, high: h, low: l, close: c, time: i });
  basePrice = c;
}

const jpyPip = 0.01;
const bearTrajectory = evaluateKronosTrajectory("GBP/JPY", bearishCandles, jpyPip, 40);
assert(bearTrajectory !== null, "Bearish trajectory should not be null");
console.log(`[TEST 4] Bearish Regime: ${bearTrajectory?.macroRegime}, Confidence: ${bearTrajectory?.aiConfidence}%, Projected Drift: ${bearTrajectory?.projectedDrift12BarsPips} pips`);
assert(bearTrajectory!.macroRegime === "STRONG_BEAR" || bearTrajectory!.macroRegime === "BEAR", "Regime must be BEAR");

const bearSellVal = bearTrajectory!.alignmentWith("SELL", 28.0, 42.0);
assert(bearSellVal.verdict === "ALIGNED", "SELL must align with Bearish Kronos trajectory");
console.log(`[TEST 5] Bearish SELL Validation: ${bearSellVal.verdict} (Risk Modifier: ${bearSellVal.riskModifier})`);

console.log("=== ALL KRONOS TESTS PASSED (100% SUCCESS) ===");
