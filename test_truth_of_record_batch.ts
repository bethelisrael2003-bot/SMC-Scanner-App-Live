/**
 * test_truth_of_record_batch.ts — QA D3 + D4 + D6 + D15 (REV-069 §5 item 2, REV-078 §6).
 *
 *  D3  a 0-profit close without `type` must NOT be typed "open"
 *  D4  a missing direction must NOT default to "buy"
 *  D6  logTradeClose must read the pending rule through the TTL-checked getter
 *  D15 test_live_exness_demo must require an explicit opt-in (RUN_LIVE_DEMO_TEST=1 AND EXN_IS_DEMO=true)
 */
import * as fs from "node:fs";
import { normalizeExnessDeal } from "./exnessAdapter";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, extra = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
}

const src = fs.readFileSync("./exnessAdapter.ts", "utf-8");
const loggerSrc = fs.readFileSync("./tradeEventLogger.ts", "utf-8");
const demoTest = fs.readFileSync("./test_live_exness_demo.ts", "utf-8");

// ── D3 — zero-profit close without type ─────────────────────────────────────
{
  // the incident shape: profit 0, no type, close-shaped comment → must be "close"
  const be = normalizeExnessDeal({ deal_id: "d1", position_id: "p1", instrument: "EURUSD", side: "sell", volume: 0.01, price: 1.1, profit: 0, comment: "sl", reason: "stop_loss" });
  check("D3-1 zero-profit close with close-shaped comment/reason → type 'close' (was 'open')", be.type === "close", `got ${be.type}`);

  // profit 0, no type, NO close-shaped evidence → "unknown", never "open"
  const bare = normalizeExnessDeal({ deal_id: "d2", position_id: "p2", instrument: "EURUSD", side: "sell", volume: 0.01, price: 1.1, profit: 0 });
  check("D3-2 zero-profit, no type, no close clue → 'unknown' (never 'open')", bare.type === "unknown", `got ${bare.type}`);

  // explicit type always wins
  const explicit = normalizeExnessDeal({ deal_id: "d3", type: "open", position_id: "p3", instrument: "EURUSD", side: "buy", volume: 0.01, price: 1.1, profit: 0 });
  check("D3-3 explicit type 'open' preserved", explicit.type === "open", `got ${explicit.type}`);

  // non-zero profit still a close
  const win = normalizeExnessDeal({ deal_id: "d4", position_id: "p4", instrument: "EURUSD", side: "sell", volume: 0.01, price: 1.1, profit: 12.5 });
  check("D3-4 non-zero profit without type → 'close'", win.type === "close", `got ${win.type}`);

  check("D3-5 the old `profitVal !== 0 ? \"close\" : \"open\"` inference is gone", !/profitVal !== 0 \? "close" : "open"/.test(src));
}

// ── D4 — missing direction never defaults to "buy" ──────────────────────────
{
  const noDir = normalizeExnessDeal({ deal_id: "d5", position_id: "p5", instrument: "EURUSD", volume: 0.01, price: 1.1, profit: 0, type: "open" });
  check("D4-1 missing direction → 'unknown' (was 'buy')", noDir.direction === "unknown", `got ${noDir.direction}`);

  const sell = normalizeExnessDeal({ deal_id: "d6", position_id: "p6", instrument: "EURUSD", side: "SELL", volume: 0.01, price: 1.1, profit: 0, type: "open" });
  check("D4-2 explicit SELL preserved (lowercased)", sell.direction === "sell", `got ${sell.direction}`);

  const buy = normalizeExnessDeal({ deal_id: "d7", position_id: "p7", instrument: "EURUSD", direction: "buy", volume: 0.01, price: 1.1, profit: 0, type: "open" });
  check("D4-3 explicit BUY preserved", buy.direction === "buy", `got ${buy.direction}`);

  check("D4-4 the old `|| \"buy\"` default is gone from the deal mapper", !/dealObj\.side \|\| "buy"/.test(src));
}

// ── D6 — logTradeClose reads the pending rule through the TTL getter ────────
{
  const i = loggerSrc.indexOf("logTradeClose(");
  const seg = loggerSrc.slice(i, i + 1500);
  check("D6-1 logTradeClose no longer reads pendingActionMap directly", !/pendingActionMap\.get\(String\(input\.tradeIdOrRef\)\)/.test(seg));
  check("D6-2 logTradeClose uses the TTL-checked getPendingClose getter", /this\.getPendingClose\(String\(input\.tradeIdOrRef\)\)/.test(seg));
  check("D6-3 effectiveClosedBy falls back via the TTL-checked action", /pendingRuleAction \|\| "BROKER_EXECUTION:UNKNOWN"/.test(seg));
  check("D6-4 getPendingClose enforces the TTL (PENDING_ACTION_TTL_MS)", /PENDING_ACTION_TTL_MS/.test(loggerSrc));
}

// ── D15 — live demo test is fail-closed opt-in ──────────────────────────────
{
  check("D15-1 opt-in guard present (RUN_LIVE_DEMO_TEST)", demoTest.includes("RUN_LIVE_DEMO_TEST"));
  check("D15-2 guard also requires EXN_IS_DEMO === 'true'", demoTest.includes('EXN_IS_DEMO === "true"'));
  check("D15-3 direct execution is wrapped in the guard", /if \(!optIn \|\| !demoOnly\)/.test(demoTest));
  check("D15-4 skip exits with a clear message (no order placed without opt-in)", demoTest.includes("[SKIPPED] test_live_exness_demo is credential-gated"));
}

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
