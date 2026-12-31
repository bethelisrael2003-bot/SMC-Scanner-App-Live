/**
 * test_kill_switch.ts — REV-062 §45 kill switch (flatten-all + disable auto, admin-gated).
 *
 * Static assertions against the shipped source (no network, no DB, no credentials).
 * Verifies the safety properties:
 *   · admin-gated + rate-limited (limiter aliases in the M3 mount)
 *   · two-step confirm ("FLATTEN_ALL") — a bare POST cannot fire the flatten
 *   · auto-trading switched OFF BEFORE any close call (gate blocks new entries mid-flatten)
 *   · every Exness position closed via exnessAdapter.closePosition, Capital via closeCapitalPosition
 *   · re-entrancy guard (409), independent per-position error handling, post-flatten count
 *   · audit row persisted (GateStat "kill-switch-audit", bounded to 20 events)
 */
import * as fs from "node:fs";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, extra = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
}

const src = fs.readFileSync("./server.ts", "utf-8");
const marker = 'app.post(["/api/admin/kill-switch", "/api/capital/kill-switch", "/api/broker/kill-switch"]';
const start = src.indexOf(marker);
check("KS-1 route registered on all three paths (/api/admin/, /api/capital/, /api/broker/)", start > 0);
// Extract the handler body (to its closing "});" via brace scan from the route start).
let body = "";
if (start > 0) {
  let depth = 0, i = src.indexOf("{", start), end = -1;
  for (let k = i; k < src.length; k++) {
    if (src[k] === "{") depth++;
    else if (src[k] === "}") { depth--; if (depth === 0) { end = k; break; } }
  }
  body = src.slice(start, end + 1);
}

check("KS-2 admin-gated: requireAdmin is the FIRST statement", /\)\s*=>\s*\{\s*if \(!requireAdmin\(req, res\)\) return;/.test(body));
check("KS-3 two-step confirm constant is FLATTEN_ALL", src.includes('const KILL_SWITCH_CONFIRM = "FLATTEN_ALL";'));
check("KS-4 confirm mismatch → 400 (bare POST cannot fire the flatten)",
  /req\.body\?\.confirm !== KILL_SWITCH_CONFIRM\)\s*\{\s*return res\.status\(400\)/.test(body));
check("KS-5 re-entrancy guard → 409 while a flatten is running",
  /if \(killSwitchInFlight\)\s*\{\s*return res\.status\(409\)/.test(body) && body.includes("killSwitchInFlight = false;"));
check("KS-6 auto-trading OFF is set BEFORE the first close call (no new entries mid-flatten)", (() => {
  const off = body.indexOf("autoTradingEnabled = false;");
  const firstClose = body.indexOf("closePosition(");
  return off > 0 && firstClose > 0 && off < firstClose;
})());
check("KS-7 auto-trading OFF is persisted (local mirror + Mongo authoritative)",
  body.includes("saveAutoTradingState(false);") && body.includes("await persistAutoTradingStateMongo(false);"));
check("KS-8 Exness flatten loops snapshot positions via exnessAdapter.closePosition",
  /getSnapshot\(\)[\s\S]{0,600}exnessAdapter\.closePosition\(pid\)/.test(body));
check("KS-9 simulation positions are covered (venue exness-sim; QA D1 fallback path)",
  body.includes('p.isSimulated ? "exness-sim" : "exness"'));
check("KS-10 Capital flatten uses closeCapitalPosition(dealId) and only when sync active",
  body.includes("!activeTradingConfig.disableCapitalSync && CAPITAL_API_KEY") && body.includes("closeCapitalPosition(dealId)"));
check("KS-11 per-position close failures are recorded, not thrown (closed[] vs failed[] independent)",
  body.includes("closed.push(") && body.includes("failed.push(") && /catch \(e: any\)/.test(body));
check("KS-12 response reports per-position results + post-flatten verification count",
  body.includes("remainingExnessPositions") && /res\.json\(\{[\s\S]{0,400}closed, failed, remainingExnessPositions/.test(body));
check("KS-13 success flag is false when any close failed", body.includes("success: failed.length === 0"));
check("KS-14 audit row persisted to GateStat kill-switch-audit, bounded to 20 events",
  body.includes('GateStat.findById("kill-switch-audit")') && body.includes(".slice(-19)") && body.includes('GateStat.findByIdAndUpdate("kill-switch-audit"'));
check("KS-15 audit records who/when/what: startedAt, completedAt, autoTradingWasEnabled, counts",
  body.includes("autoTradingWasEnabled: wasEnabled") && body.includes("closedCount: closed.length") && body.includes("failedCount: failed.length"));
check("KS-16 in-flight guard is cleared in finally (no stuck switch after an exception)",
  /finally\s*\{\s*killSwitchInFlight = false;/.test(body));
check("KS-17 limiter covers the two non-/api/admin aliases (M3 mount)", (() => {
  const li = src.indexOf("app.use([");
  const block = src.slice(li, src.indexOf("], adminLimiter);", li));
  return block.includes('"/api/capital/kill-switch"') && block.includes('"/api/broker/kill-switch"');
})());
check("KS-18 route sits AFTER the M3 limiter mount (so the limiter applies)",
  src.indexOf("], adminLimiter);") < start && src.indexOf("], adminLimiter);") > 0);

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
