/**
 * T-1.4 INSTRUMENTATION — unit tests (REV-001 §T-1.4 acceptance):
 *  1. exclusive last-fail counters: each scan counted exactly once
 *  2. terminal-reason classifier maps engine reasons correctly
 *  3. decision record carries every required schema field
 *  4. MFE/MAE excursion math (BUY + SELL symmetric)
 *  5. counters survive restart (merge preserves counts, boots++, since kept)
 *  6. tiny-stop flag fires below GUARD-5 floors only
 *  7. guard bitfield is injective on single bits
 *
 * Run: npx tsx test_t14_instrumentation.ts
 */
import {
  T14_SCHEMA,
  classifyTerminalReason,
  recordScan,
  emptyT14Counters,
  buildDecisionRecord,
  guardBitfield,
  initExcursion,
  updateExcursion,
  finalizeExcursion,
  mergeT14Counters,
  isTinyStop,
  flagTinyStop,
  recordExecBlock,
} from "./decisionTelemetry";

let passed = 0, failed = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}  ${detail}`); }
}

console.log("=== T-1.4 instrumentation tests ===");

// 1. exclusivity
{
  const c = emptyT14Counters("2026-12-31T00:00:00Z");
  recordScan(c, "EUR/USD", "WAIT", "NO_SETUP");
  recordScan(c, "EUR/USD", "A", "EXECUTED");
  recordScan(c, "EUR/USD", "WAIT", "NO_SETUP");
  recordScan(c, "GBP/JPY", "WAIT", "MARKET_CLOSED");
  const s1 = Object.values(c.lastFail["EUR/USD"]).reduce((a, b) => a + b, 0);
  check("1a EU exclusive total == 3 scans", s1 === 3, `${s1}`);
  check("1b EU NO_SETUP bucket == 2", c.lastFail["EUR/USD"]["NO_SETUP"] === 2);
  check("1c grades histogram EU: WAIT=2, A=1", c.grades["EUR/USD"]["WAIT"] === 2 && c.grades["EUR/USD"]["A"] === 1);
  check("1d feedQuality.scans counts all", c.feedQuality.scans === 4);
  check("1e GB pair only MARKET_CLOSED", Object.keys(c.lastFail["GBP/JPY"]).length === 1);
}

// 2. classifier
{
  check("2a buffering", classifyTerminalReason("WAIT", "STATUS: Candlestick history buffering. Waiting for market feed.") === "BUFFERING");
  check("2b market closed", classifyTerminalReason("WAIT", "MARKET CLOSED: Weekend.") === "MARKET_CLOSED");
  check("2c conflict", classifyTerminalReason("WAIT", "Directional Conflict: Models indicate opposing bias") === "DIRECTIONAL_CONFLICT");
  check("2d news", classifyTerminalReason("WAIT", "NEWS LOCKOUT ACTIVE: High-impact USD event") === "NEWS_LOCKOUT");
  check("2e entry missed", classifyTerminalReason("WAIT", "TRADE IN PROGRESS / ENTRY MISSED: Price moved +8 pips past planned entry") === "ENTRY_MISSED");
  check("2f no setup", classifyTerminalReason("WAIT", "STATUS: WAITING FOR DEDICATED SETUP (35% Confluence Score). Primary model is monitoring") === "NO_SETUP");
  check("2g B+ grade", classifyTerminalReason("B+", "GRADE B+ SECONDARY CONFLUENCE") === "GRADE_BELOW_A");
  check("2h A grade executed", classifyTerminalReason("A", "GRADE A DEDICATED SETUP") === "EXECUTED");
}

// 3. record schema
{
  const rec: any = buildDecisionRecord({
    ts_utc: "2026-12-31T06:30:00Z", pair: "EUR/USD",
    confluence: { confluenceGrade: "A", score: 77, direction: "BUY", entryPrice: 1.0865, sl: 1.0849, tp1: 1.0881, tp2: 1.0897, tp3: null, lotSize: 0.12, cashRisk: 0.36, slPips: 16.0, scoreBreakdown: { trend: 20, sweep: 15, session: 10, displacement: 12, risk: 20, bonus: 0, total: 77 } },
    reasonCode: "EXECUTED", equityFetched: 898.96, riskTargetUsd: 0.36,
    lotInputs: { multiplier: 0.05, stopDistPips: 16 }, guards: { sessionOff: true }, dataQuality: { feedAgeSec: 41, http429: false, staleFlag: false },
    session: "LONDON", killZone: true, warmup: false, wouldBe: null,
  });
  const req = ["schema", "ts_utc", "pair", "score_breakdown", "grade", "reason_code", "would_be", "equity_fetched", "risk_target_usd", "lot_inputs", "guard_bitfield", "data_quality", "session", "kill_zone", "warmup"];
  check("3a all required top-level keys", req.every(k => k in rec), JSON.stringify(Object.keys(rec)));
  check("3b score breakdown passes through", rec.score_breakdown.total === 77 && rec.score_breakdown.trend === 20);
  check("3c would_be defaults from confluence", rec.would_be.entry === 1.0865 && rec.would_be.tp[0] === 1.0881 && rec.would_be.tp[2] === null);
  check("3d lot inputs", rec.lot_inputs.stop_dist_pips === 16 && rec.lot_inputs.lot === 0.12);
  check("3e guard bitfield sessionOff=bit1", rec.guard_bitfield === 2);
  check("3f data quality stamp", rec.data_quality.feed_age_sec === 41 && rec.data_quality.http429 === false);
}

// 4. excursion math
{
  const e = initExcursion("EUR/USD", "BUY", 1.1000, 1.0950, "t0"); // D = 0.0050
  const e2 = updateExcursion(e, 1.1100, 1.0970, "t1");             // +2R fav, -0.6R adv
  const e3 = updateExcursion(e2, 1.1060, 1.0900, "t2");            // -2R adv
  check("4a BUY mfe 2.0", Math.abs(e2.mfeR - 2.0) < 1e-9, `${e2.mfeR}`);
  check("4b BUY mae -0.6", Math.abs(e2.maeR + 0.6) < 1e-9, `${e2.maeR}`);
  check("4c mfe never decreases", Math.abs(e3.mfeR - e2.mfeR) < 1e-9);
  check("4d mae running min", Math.abs(e3.maeR + 2.0) < 1e-9, `${e3.maeR}`);
  check("4e bars counted", e3.bars === 2);
  const s = initExcursion("XAU/USD", "SELL", 3700, 3715, "t0");   // D = 15
  const s2 = updateExcursion(s, 3720, 3655, "t1");                // fav = (3700-3655)/15 = 3R ; adv = (3700-3720)/15 = -1.333
  check("4f SELL mfe 3.0", Math.abs(s2.mfeR - 3.0) < 1e-9, `${s2.mfeR}`);
  check("4g SELL mae -1.333", Math.abs(s2.maeR + 1.3333333) < 1e-5, `${s2.maeR}`);
  const fin = finalizeExcursion(e3);
  check("4h finalize rounds", fin.mfeR === 2 && fin.maeR === -2 && fin.bars === 2);
}

// 5. restart merge
{
  const c = emptyT14Counters("2026-12-31T00:00:00Z");
  recordScan(c, "EUR/USD", "WAIT", "NO_SETUP");
  c.feedQuality.http429 += 3;
  c.tinyStop.count += 1;
  const fresh = emptyT14Counters("2026-12-31T12:00:00Z");
  const merged = mergeT14Counters(fresh, JSON.parse(JSON.stringify(c)), "2026-12-31T12:00:00Z");
  check("5a counters survive", merged.lastFail["EUR/USD"]["NO_SETUP"] === 1);
  check("5b feed counters survive", merged.feedQuality.http429 === 3);
  check("5c tiny-stop survives", merged.tinyStop.count === 1);
  check("5d boots increments", merged.boots === 1);
  check("5e since preserved from persisted doc", merged.since === "2026-12-31T00:00:00Z");
  check("5f bootLog appended", merged.bootLog[merged.bootLog.length - 1] === "2026-12-31T12:00:00Z");
  const bad = mergeT14Counters(emptyT14Counters("x"), { schema: "other" }, "x");
  check("5g schema mismatch => fresh boot", bad.boots === 1 && Object.keys(bad.lastFail).length === 0);
}

// 6. tiny-stop flag
{
  const c = emptyT14Counters("t");
  check("6a EURUSD 4.5 < 16 => tiny", isTinyStop("EURUSD", 4.5) === true);
  check("6b EURUSD 16 => not tiny", isTinyStop("EURUSD", 16) === false);
  check("6c XAGUSD 3.0 < 50 => tiny", isTinyStop("XAGUSD", 3.0) === true);
  check("6d XAUUSD 0.5pt < 1500 => tiny", isTinyStop("XAUUSD", 0.5) === true);
  check("6e unknown pair never tiny", isTinyStop("USDTRY", 1.0) === false);
  const fired = flagTinyStop(c, "EURUSD", 4.5, "t", { trade: "x" });
  check("6f flag increments", fired === true && c.tinyStop.count === 1 && c.tinyStop.byPair["EURUSD"] === 1);
  const notfired = flagTinyStop(c, "EURUSD", 20, "t");
  check("6g no flag above floor", notfired === false && c.tinyStop.count === 1);
}

// 7. bitfield injectivity
{
  const bits = ["dataGuardFail", "sessionOff", "newsLockout", "entryMissed", "breakerFreeze", "openPositionSkip", "cooldownSkip", "dupSetupSkip"] as const;
  const vals = bits.map(k => guardBitfield({ [k]: true }));
  check("7a single bits all distinct", new Set(vals).size === 8, JSON.stringify(vals));
  check("7b combined ORs", guardBitfield({ dataGuardFail: true, newsLockout: true }) === (1 | 4));
  check("7c none = 0", guardBitfield({}) === 0);
}

// 8. exec-block reason observability (REV-041 stage-7)
{
  const c = emptyT14Counters("t");
  check("8a empty execBlock initialized", c.execBlock.count === 0 && c.execBlock.last === null);
  recordExecBlock(c, "GBP/JPY", "Spread Armor: GBP/JPY live spread (6.0p) exceeds max safe threshold (9.0p).", "2026-12-31T08:16:00Z", "A");
  recordExecBlock(c, "GBP/JPY", "Spread Armor: GBP/JPY live spread (6.0p) exceeds max safe threshold (9.0p).", "2026-12-31T08:17:00Z", "A");
  recordExecBlock(c, "GBP/JPY", "Duplicate setup already executed today", "2026-12-31T08:18:00Z", "A");
  check("8b count increments per block", c.execBlock.count === 3);
  check("8c reasons aggregated", Object.keys(c.execBlock.byReason).length === 2);
  check("8d last captures ts/pair/grade/reason", c.execBlock.last.pair === "GBP/JPY" && c.execBlock.last.reason.includes("Duplicate") && c.execBlock.last.grade === "A" && c.execBlock.last.ts === "2026-12-31T08:18:00Z");
  const legacy: any = JSON.parse(JSON.stringify(c)); delete legacy.execBlock;
  const m1 = mergeT14Counters(emptyT14Counters("n"), legacy, "2026-12-31T09:00:00Z");
  check("8e legacy doc without execBlock => zero-default", m1.execBlock && m1.execBlock.count === 0);
  const m2 = mergeT14Counters(emptyT14Counters("n"), c, "2026-12-31T09:00:00Z");
  check("8f execBlock survives restart merge", m2.execBlock.count === 3 && m2.execBlock.last.pair === "GBP/JPY");
}

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
