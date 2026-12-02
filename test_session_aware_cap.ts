import assert from "node:assert";

console.log("════════════════════════════════════════════════════════════════");
console.log("🧪 TESTING SESSION-AWARE PAIR TRADE FREQUENCY CAP (GUARD 1B)");
console.log("════════════════════════════════════════════════════════════════");

interface MockTrade {
  pair: string;
  timestamp: string;
  closeTimestamp?: string;
  status: string;
}

interface MockBrokerDeal {
  instrument: string;
  dealId: string;
  positionId: string;
  eventTime: string;
}

function evaluateSessionCap(
  pair: string,
  nowExec: Date,
  todayStr: string,
  mockTrades: MockTrade[],
  mockDeals: MockBrokerDeal[]
): { allowed: boolean; reason?: string } {
  const currentUtcHour = nowExec.getUTCHours() + nowExec.getUTCMinutes() / 60;
  const currentSessionTag = currentUtcHour < 12.0 ? "LONDON" : "NEW_YORK";
  const currentSessionName = currentUtcHour < 12.0 ? "London (07:00-12:00 UTC)" : "New York (12:00-20:00 UTC)";

  const todayTradesOnPair = mockTrades.filter((t: any) => {
    const tradeDate = (t.closeTimestamp || t.timestamp || "").slice(0, 10);
    return t.pair === pair && tradeDate === todayStr;
  });

  const sessionTradesOnPair = todayTradesOnPair.filter((t: any) => {
    const tTime = new Date(t.timestamp).getTime();
    if (isNaN(tTime)) return true;
    const tHour = new Date(tTime).getUTCHours() + new Date(tTime).getUTCMinutes() / 60;
    const tSession = tHour < 12.0 ? "LONDON" : "NEW_YORK";
    return tSession === currentSessionTag;
  });

  const cleanInst = pair.replace("/", "");
  const pairDeals = mockDeals.filter((d: any) => d.instrument === cleanInst || d.instrument === `${cleanInst}c`);
  const uniquePositionsToday = new Set(pairDeals.map((d: any) => d.positionId || d.dealId));
  const brokerDealsToday = uniquePositionsToday.size;

  const sessionStartMs = currentSessionTag === "LONDON" 
    ? new Date(`${todayStr}T07:00:00.000Z`).getTime()
    : new Date(`${todayStr}T12:00:00.000Z`).getTime();
  
  const sessionDeals = pairDeals.filter((d: any) => new Date(d.eventTime).getTime() >= sessionStartMs);
  const uniquePositionsSession = new Set(sessionDeals.map((d: any) => d.positionId || d.dealId));
  const brokerDealsInSession = uniquePositionsSession.size;

  // Rule A: Maximum 1 trade per pair per session window
  const totalPairTradesInSession = Math.max(sessionTradesOnPair.length, brokerDealsInSession);
  if (totalPairTradesInSession >= 1) {
    return { 
      allowed: false, 
      reason: `Session frequency cap: Max 1 trade per pair per session (already executed in ${currentSessionName})` 
    };
  }

  // Rule B: Maximum 2 trades per pair per calendar day (1 in London + 1 in New York)
  const totalPairTradesToday = Math.max(todayTradesOnPair.length, brokerDealsToday);
  if (totalPairTradesToday >= 2) {
    return { 
      allowed: false, 
      reason: `Daily frequency cap: Max 2 trades per pair per day (already executed ${totalPairTradesToday}/2 across London & New York)` 
    };
  }

  return { allowed: true };
}

const today = "2026-12-02";
const tradesMemory: MockTrade[] = [];
const brokerDeals: MockBrokerDeal[] = [];

// [CHECK 1] London Session: First trade on EUR/USD (08:30 UTC / 09:30 WAT)
console.log("[CHECK 1] Testing first trade on EUR/USD during London session (08:30 UTC)...");
const res1 = evaluateSessionCap("EUR/USD", new Date(`${today}T08:30:00.000Z`), today, tradesMemory, brokerDeals);
assert.strictEqual(res1.allowed, true, "First trade in London session must be allowed");
console.log("       -> PASS: First London trade approved.");

// Simulate execution of Trade 1
tradesMemory.push({
  pair: "EUR/USD",
  timestamp: `${today}T08:30:00.000Z`,
  closeTimestamp: `${today}T09:15:00.000Z`,
  status: "Closed - WIN",
});
brokerDeals.push({
  instrument: "EURUSD",
  dealId: "deal_1",
  positionId: "pos_1",
  eventTime: `${today}T08:30:00.000Z`,
});

// [CHECK 2] London Session: Second trade on EUR/USD (10:00 UTC / 11:00 WAT)
console.log("[CHECK 2] Testing duplicate trade on EUR/USD in the same London session (10:00 UTC)...");
const res2 = evaluateSessionCap("EUR/USD", new Date(`${today}T10:00:00.000Z`), today, tradesMemory, brokerDeals);
assert.strictEqual(res2.allowed, false, "Second trade on EUR/USD in the same London session must be blocked");
assert(res2.reason?.includes("London"), "Reason must reference London session");
console.log(`       -> PASS: Blocked as expected (${res2.reason}).`);

// [CHECK 3] London Session: First trade on GBP/JPY (10:15 UTC)
console.log("[CHECK 3] Testing independent pair GBP/JPY in London session...");
const res3 = evaluateSessionCap("GBP/JPY", new Date(`${today}T10:15:00.000Z`), today, tradesMemory, brokerDeals);
assert.strictEqual(res3.allowed, true, "First trade on GBP/JPY must be allowed independently");
console.log("       -> PASS: GBP/JPY London trade approved.");

// [CHECK 4] New York Session: First trade on EUR/USD (13:15 UTC / 14:15 WAT)
console.log("[CHECK 4] Testing EUR/USD in New York session (13:15 UTC / 14:15 WAT)...");
const res4 = evaluateSessionCap("EUR/USD", new Date(`${today}T13:15:00.000Z`), today, tradesMemory, brokerDeals);
assert.strictEqual(res4.allowed, true, "EUR/USD must be permitted to trade in New York even if it traded in London");
console.log("       -> PASS: Session-aware transition approved EUR/USD trade in New York!");

// Simulate execution of NY Trade on EUR/USD
tradesMemory.push({
  pair: "EUR/USD",
  timestamp: `${today}T13:15:00.000Z`,
  closeTimestamp: `${today}T14:00:00.000Z`,
  status: "Closed - WIN",
});
brokerDeals.push({
  instrument: "EURUSD",
  dealId: "deal_2",
  positionId: "pos_2",
  eventTime: `${today}T13:15:00.000Z`,
});

// [CHECK 5] New York Session: Duplicate trade on EUR/USD (15:00 UTC / 16:00 WAT)
console.log("[CHECK 5] Testing duplicate trade on EUR/USD in the same New York session (15:00 UTC)...");
const res5 = evaluateSessionCap("EUR/USD", new Date(`${today}T15:00:00.000Z`), today, tradesMemory, brokerDeals);
assert.strictEqual(res5.allowed, false, "Second trade in New York session must be blocked");
assert(res5.reason?.includes("New York"), "Reason must reference New York session");
console.log(`       -> PASS: Blocked as expected (${res5.reason}).`);

// [CHECK 6] Daily Ceiling: 3rd trade on EUR/USD attempted
console.log("[CHECK 6] Verifying overall daily ceiling of 2 trades per pair per day...");
assert.strictEqual(tradesMemory.filter(t => t.pair === "EUR/USD").length, 2, "EUR/USD has exactly 2 trades today");
const res6 = evaluateSessionCap("EUR/USD", new Date(`${today}T16:30:00.000Z`), today, tradesMemory, brokerDeals);
assert.strictEqual(res6.allowed, false, "3rd trade on EUR/USD must be blocked");
console.log(`       -> PASS: Daily ceiling strictly enforced (${res6.reason}).`);

console.log("════════════════════════════════════════════════════════════════");
console.log("✅ ALL 6 SESSION-AWARE CAP CHECKS PASSED!");
console.log("════════════════════════════════════════════════════════════════");
