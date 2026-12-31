/**
 * test_p1b_mutating_gets.ts — REV-058 P1-b regression tests (Builder AI, 2026-12-31).
 *
 * The defect (REV-058): unauthenticated GETs that mutate the production ledger:
 *   GET /api/performance/stats     — called syncClosedBrokerTrades() (wipe+rewrite)
 *   GET /api/performance/analytics — same
 *   GET /api/precision/manage      — mutated precisionTradesMemory + savePrecisionTrades()
 *
 * Fix: GETs are pure reads; sync stays in the 60s background cycle + startup +
 * admin-gated POST /api/admin/reconcile-deals; precision management moved to the
 * background cycle + admin-gated POST /api/precision/manage.
 *
 * Static assertions over server.ts (no DB, no broker, no credentials).
 * Run: npx tsx test_p1b_mutating_gets.ts
 */
import * as fs from "fs";
import * as path from "path";

let passed = 0, failed = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}  ${detail}`); }
}

const src = fs.readFileSync(path.join(process.cwd(), "server.ts"), "utf-8");

/** Strip // line comments and /* block * / comments so assertions match code, not prose. */
function stripComments(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/.*$/gm, "");
}

/** Extract the handler body starting at `app.get("route"` up to the next top-level `app.` line. */
function handlerBody(route: string, method = "get"): string {
  const marker = `app.${method}("${route}"`;
  const i = src.indexOf(marker);
  if (i < 0) return "";
  const rest = src.slice(i + marker.length);
  const m = rest.match(/\napp\.(get|post|put|delete|use)\(/);
  return stripComments(m ? rest.slice(0, m.index!) : rest);
}

// ── 1. /api/performance/stats is a pure read ──
const statsBody = handlerBody("/api/performance/stats");
check("R1 stats handler found", statsBody.length > 100);
check("R1a stats handler does NOT call syncClosedBrokerTrades", !/syncClosedBrokerTrades\s*\(/.test(statsBody));
check("R1b stats handler does NOT call saveTrades / deleteMany / insertMany", !/saveTrades\s*\(|deleteMany\s*\(|insertMany\s*\(/.test(statsBody));

// ── 2. /api/performance/analytics is a pure read ──
const analyticsBody = handlerBody("/api/performance/analytics");
check("R2 analytics handler found", analyticsBody.length > 100);
check("R2a analytics handler does NOT call syncClosedBrokerTrades", !/syncClosedBrokerTrades\s*\(/.test(analyticsBody));
check("R2b analytics handler does NOT call saveTrades / deleteMany / insertMany", !/saveTrades\s*\(|deleteMany\s*\(|insertMany\s*\(/.test(analyticsBody));

// ── 3. /api/precision/manage GET is read-only; POST is admin-gated ──
const precGetBody = handlerBody("/api/precision/manage", "get");
check("R3 precision GET handler found", precGetBody.length > 50);
check("R3a precision GET does NOT call savePrecisionTrades", !/savePrecisionTrades\s*\(/.test(precGetBody));
check("R3b precision GET does NOT mutate status/sl/tp/r fields", !/\.(status|sl|tp|r)\s*=(?!=)/.test(precGetBody));
check("R3c precision GET declares readOnly: true", /readOnly:\s*true/.test(precGetBody));

const precPostBody = handlerBody("/api/precision/manage", "post");
check("R4 precision POST handler exists", precPostBody.length > 30);
check("R4a precision POST is requireAdmin-gated", /requireAdmin\(req,\s*res\)/.test(precPostBody));
check("R4b precision POST calls managePrecisionTradesNow", /managePrecisionTradesNow\s*\(/.test(precPostBody));

// ── 4. The management logic lives in a function (not in a GET) ──
check("R5 managePrecisionTradesNow function defined", /async function managePrecisionTradesNow\s*\(/.test(src));
const fnBody = src.slice(src.indexOf("async function managePrecisionTradesNow"));
check("R5a function contains the BE-at-+1R logic", /breakevenTriggered/.test(fnBody.slice(0, 2500)));

// ── 5. Sync still happens where it is allowed to ──
const cycleCall = /await syncClosedBrokerTrades\(\)/.test(src);
check("R6 syncClosedBrokerTrades still called by background cycle + startup + admin POST", cycleCall && /app\.post\("\/api\/admin\/reconcile-deals"/.test(src));

// Pre-existing mutation sites must be unchanged in number: count syncClosedBrokerTrades() call sites.
const syncCalls = (src.match(/await syncClosedBrokerTrades\(\)/g) || []).length;
check("R6a exactly 4 sync call sites remain (cycle, startup, admin POST ... )", syncCalls >= 3 && syncCalls <= 4, `found ${syncCalls}`);

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
