/**
 * test_p2_snapshot_cache.ts — REV-066 P2 (F-A) + P2-b (F-B) pure-refactor verification.
 *
 * P2  — runBackgroundCycle fetches the Exness snapshot ONCE per cycle (was up to 6
 *       sequential fetches), shares it with every block, falls back per block on null.
 * P2-b — /api/broker/status computes through a 7s TTL cache (was an uncached broker
 *       round-trip per request); auth tiering stays PER REQUEST (admin full payload,
 *       anonymous redacted aggregate — served from the same cache).
 *
 * Static assertions against the shipped source; no network, no DB, no credentials.
 */
import * as fs from "node:fs";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, extra = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
}

const src = fs.readFileSync("./server.ts", "utf-8");

// ── slice runBackgroundCycle ────────────────────────────────────────────────
const cycleStart = src.indexOf("async function runBackgroundCycle() {");
function matchingBrace(s: string, from: number): number {
  let depth = 0;
  for (let k = from; k < s.length; k++) {
    if (s[k] === "{") depth++;
    else if (s[k] === "}") { depth--; if (depth === 0) return k; }
  }
  return -1;
}
const cycleEnd = matchingBrace(src, src.indexOf("{", cycleStart));
const cycle = src.slice(cycleStart, cycleEnd + 1);

// P2: exactly ONE real getSnapshot call in the cycle (the top-of-cycle fetch);
// the 6 former per-block sites now use the shared getter.
const directCalls = (cycle.match(/exnessAdapter\.getSnapshot\(\)/g) || []).length;
// Exactly TWO direct calls: the top-of-cycle fetch + the null-coalescing fallback INSIDE the
// shared getter (only evaluated when the top fetch failed). Before P2: 6 per-block calls.
check("P2-1 exactly two direct getSnapshot() calls in the cycle (top fetch + getter fallback)", directCalls === 2, `found ${directCalls}`);
check("P2-2 the single direct call is the top-of-cycle fetch assignment",
  /let cycleExnSnapshot[\s\S]{0,120}try \{\s*cycleExnSnapshot = await exnessAdapter\.getSnapshot\(\);/.test(cycle));
check("P2-3 shared getter uses null-coalescing fallback (per-block fetch only when top fetch failed)",
  cycle.includes("const exnSnapshotForBlock = async () => cycleExnSnapshot ?? exnessAdapter.getSnapshot().catch(() => ({ positions: [] as any[] }));"));
// 5 awaited sites + 1 inside Promise.all (broker sync) = 6 call sites
check("P2-4 all six former per-block sites now read the shared snapshot", (cycle.match(/exnSnapshotForBlock\(\)/g) || []).length === 6,
  `found ${(cycle.match(/exnSnapshotForBlock\(\)/g) || []).length}`);
check("P2-5 broker-sync Promise.all uses the shared getter", /Promise\.all\(\[\s*getCapitalOpenPositions\(\)\.catch\(\(\) => \[\]\),\s*exnSnapshotForBlock\(\)\s*\]\)/.test(cycle));
check("P2-6 a failed top fetch is logged and non-fatal (warn, not throw)",
  /catch \(snapErr: any\) \{\s*console\.warn\("\[BACKGROUND ENGINE\] P2 cycle snapshot fetch failed/.test(cycle));
check("P2-7 top-of-cycle fetch happens BEFORE the first block (step 0 sync)",
  cycle.indexOf("cycleExnSnapshot = await") < cycle.indexOf("await syncClosedBrokerTrades()"));
check("P2-8 no leftover per-block catch in the repair/alias/heal sites that would hide the shared snapshot",
  !cycle.includes('exnSnapRepair = await exnessAdapter.getSnapshot()') && !cycle.includes('healSnap = await exnessAdapter.getSnapshot()'));

// ── P2-b: status TTL cache ──────────────────────────────────────────────────
const fnStart = src.indexOf("async function computeBrokerStatusPayload(): Promise<any> {");
const fnEnd = matchingBrace(src, src.indexOf("{", fnStart));
const fnBody = src.slice(fnStart, fnEnd + 1);
check("P2b-1 compute function extracted (pure payload computation)", fnStart > 0 && fnBody.trim().endsWith("}"));
check("P2b-2 compute function contains the broker reads", fnBody.includes("exnessAdapter.getSnapshot()") && fnBody.includes("exnessAdapter.getAccount()"));
check("P2b-3 compute function has no res/req/isAdminRead references (pure)", !/\bres\.|req\.|isAdminRead/.test(fnBody));
check("P2b-4 cache constants exist: 7s TTL + module-level cache",
  src.includes("const BROKER_STATUS_TTL_MS = 7000;") && src.includes("let brokerStatusCache: { at: number; payload: any } | null = null;"));
check("P2b-5 TTL is within the 5–10s REV-066 window", /BROKER_STATUS_TTL_MS = (5000|6000|7000|8000|9000|10000);/.test(src));
check("P2b-6 route serves from cache when warm, recomputes and stores otherwise", (() => {
  const ri = src.indexOf('app.get(["/api/capital/status", "/api/broker/status"]');
  const rs = src.slice(ri, ri + 900);
  return rs.includes("(Date.now() - brokerStatusCache.at) < BROKER_STATUS_TTL_MS") && rs.includes("fullStatus = brokerStatusCache.payload;") && rs.includes("fullStatus = await computeBrokerStatusPayload();") && rs.includes("brokerStatusCache = { at: Date.now(), payload: fullStatus };");
})());
check("P2b-7 auth tiering is PER REQUEST after the cache (isAdminRead once, full vs redacted)", (() => {
  const ri = src.indexOf('app.get(["/api/capital/status", "/api/broker/status"]');
  const rs = src.slice(ri, ri + 1200);
  return rs.includes("const isAdmin = isAdminRead(req);") && rs.includes("res.json(fullStatus);") && rs.includes("redacted: true");
})());
check("P2b-8 the old uncached flow is gone (no getSnapshot directly inside the route handler)", (() => {
  const ri = src.indexOf('app.get(["/api/capital/status", "/api/broker/status"]');
  const routeSlice = src.slice(ri, src.indexOf("});", ri));
  return !routeSlice.includes("exnessAdapter.getSnapshot()") && !routeSlice.includes("exnessAdapter.getAccount()");
})());
check("P2b-9 the status route is still the single handler for both a/c statuses", /app\.get\(\["\/api\/capital\/status", "\/api\/broker\/status"\]/.test(src));
check("P2b-10 cache stores the full payload (redaction applied only on output, never cached redacted)",
  !/brokerStatusCache = \{ at: Date\.now\(\), payload: (?!fullStatus)/.test(src));

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
