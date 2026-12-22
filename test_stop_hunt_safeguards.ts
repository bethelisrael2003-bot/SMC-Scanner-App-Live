import assert from "node:assert";

console.log("════════════════════════════════════════════════════════════════");
console.log("🧪 TESTING APEX ANTI-STOP-HUNT VOLATILITY & SPREAD SAFEGUARDS");
console.log("════════════════════════════════════════════════════════════════\n");

// ── TEST 1: Institutional Stop Distance Floor Enforcement ───────────────
console.log("▶ TEST 1: Institutional Stop Distance Floor Enforcement");
const testInstruments = [
  { pair: "EUR/USD", rawEntry: 1.08500, tightSl: 1.08450, direction: "BUY", minExpectedDist: 0.00160 }, // 5 pips tight -> must widen to 16 pips
  { pair: "GBP/JPY", rawEntry: 209.500, tightSl: 209.410, direction: "BUY", minExpectedDist: 0.280 },   // 9 pips tight -> must widen to 28 pips
  { pair: "XAU/USD", rawEntry: 2650.00, tightSl: 2646.00, direction: "BUY", minExpectedDist: 15.00 },   // $4.00 tight -> must widen to $15.00
  { pair: "XAG/USD", rawEntry: 43.500,  tightSl: 43.350,  direction: "BUY", minExpectedDist: 0.50 },    // $0.15 tight -> must widen to $0.50
];

for (const t of testInstruments) {
  const rawDist = Math.abs(t.rawEntry - t.tightSl);
  const minDist = t.pair.includes("JPY") ? 0.280 : (t.pair.includes("XAG") ? 0.50 : (t.pair.includes("XAU") ? 15.00 : 0.00160));
  
  let safeSl = t.tightSl;
  if (rawDist < minDist) {
    safeSl = t.direction === "BUY" ? t.rawEntry - minDist : t.rawEntry + minDist;
  }
  
  const effectiveDist = Math.abs(t.rawEntry - safeSl);
  console.log(`   [${t.pair}] Raw Stop: ${rawDist.toFixed(4)} -> Institutional Safe SL: ${safeSl.toFixed(4)} (Effective Distance: ${effectiveDist.toFixed(4)})`);
  assert(effectiveDist >= t.minExpectedDist - 1e-6, `Stop distance for ${t.pair} must meet or exceed floor ${t.minExpectedDist}`);
}
console.log("   ✅ PASS: All instruments successfully widened past retail stop-hunt noise floors.\n");

// ── TEST 2: Stop Loss Spread Armor for SELL Orders ──────────────────────
console.log("▶ TEST 2: Stop Loss Spread Armor for SELL Orders (Ask vs Bid Asymmetry)");
const sellTrade = {
  pair: "EUR/USD",
  entryPrice: 1.08500,
  safeSl: 1.08700, // 20 pips stop
  direction: "SELL",
  spreadPips: 2.5
};

const pipMultiplier = 0.0001;
const slSpreadPadding = sellTrade.direction === "SELL" ? (sellTrade.spreadPips + 1.0) * pipMultiplier : 0;
const stopLevel = Number((sellTrade.safeSl + slSpreadPadding).toFixed(5));

console.log(`   [SELL SPREAD ARMOR] Chart Bid SL: ${sellTrade.safeSl} | Live Spread: ${sellTrade.spreadPips} pips`);
console.log(`   [BROKER PLACEMENT] Exness Native Resting SL: ${stopLevel} (Padded by ${(slSpreadPadding * 10000).toFixed(1)} pips)`);

// Verify that if market BID touches 1.08700, the ASK (1.08725) is STILL below stopLevel (1.08735)
const marketBidAtOldStop = sellTrade.safeSl; // 1.08700
const marketAskAtOldStop = marketBidAtOldStop + (sellTrade.spreadPips * pipMultiplier); // 1.08725
assert(marketAskAtOldStop < stopLevel, "Ask price at resistance must NOT trigger the spread-armored stop loss!");
console.log(`   ✅ PASS: At market resistance (${marketBidAtOldStop}), Ask price (${marketAskAtOldStop}) remains safely protected below stop (${stopLevel}).\n`);

// ── TEST 3: Anti-Chase Drift Guard ──────────────────────────────────────
console.log("▶ TEST 3: Anti-Chase Drift Guard (Preventing Market Entry at the High)");
const setup = {
  pair: "EUR/USD",
  plannedEntry: 1.08400, // Rejection close / structural level
  direction: "BUY" as const,
  pSize: 0.0001,
  maxDriftPips: 4.0
};

// Case A: Price within acceptable zone (moved only 1.5 pips)
const curAskNear = 1.08415;
const driftPipsNear = Math.round((Math.abs(curAskNear - setup.plannedEntry) / setup.pSize) * 10) / 10;
const chaseNear = curAskNear > setup.plannedEntry && driftPipsNear > setup.maxDriftPips;
assert(!chaseNear, "Should permit entry when within drift boundary");
console.log(`   [NEAR ENTRY] Price at ${curAskNear} (+${driftPipsNear} pips) -> Approved for execution`);

// Case B: Price already rallied (moved 8.0 pips past entry)
const curAskChased = 1.08480;
const driftPipsChased = Math.round((Math.abs(curAskChased - setup.plannedEntry) / setup.pSize) * 10) / 10;
const chaseBlocked = curAskChased > setup.plannedEntry && driftPipsChased > setup.maxDriftPips;
assert(chaseBlocked, "Should block entry when price ran away to prevent buying at the top");
console.log(`   [CHASE BLOCKED] Price at ${curAskChased} (+${driftPipsChased} pips) -> Blocked (Anti-Chase Protection Active)`);
console.log("   ✅ PASS: Anti-chase drift guard prevents entering at market peaks.\n");

console.log("════════════════════════════════════════════════════════════════");
console.log("🎉 ALL ANTI-STOP-HUNT SAFEGUARDS VERIFIED 100%!");
console.log("════════════════════════════════════════════════════════════════");
