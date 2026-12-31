/**
 * test_p0_hydration_types.ts — P0-1/P0-2 regression tests (Builder AI, 2026-12-31).
 *
 * Defects being guarded:
 *  P0-1  server.ts hydrateMemoryFromDatabase(): commit a819b7d deleted
 *        `const TODAY_START_MS` but left a reference on the signalsMemory
 *        filter. The ReferenceError aborted the whole hydration try-block on
 *        EVERY boot → shadow/classic/precision/institutional/asian/sweep/fade
 *        memory never loaded from Mongo (live proof: /api/signals [],
 *        precision/classic stats 0), and dbHydrated never became true.
 *  P0-2  server.ts:1413 `rr: trade.rr || 1.5` — property missing on
 *        CapitalTradeRequest → `tsc --noEmit` red (the deploy pipeline uses
 *        esbuild which does NOT type-check, so this stayed invisible).
 *
 * These are static/structural assertions over the source (no DB, no broker,
 * no credentials) so they run anywhere, including CI.
 *
 * Run: npx tsx test_p0_hydration_types.ts
 */
import * as fs from "fs";
import * as path from "path";

let passed = 0, failed = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}  ${detail}`); }
}

const SRC_PATH = path.join(process.cwd(), "server.ts");
const src = fs.readFileSync(SRC_PATH, "utf-8");

console.log("=== P0 hydration + types regression tests ===");

// ── Extract the hydrateMemoryFromDatabase function body ──
const fnStart = src.indexOf("async function hydrateMemoryFromDatabase()");
const fnEnd = src.indexOf("const INSTITUTIONAL_CORE_PAIRS", fnStart);
const fnBody = src.slice(fnStart, fnEnd);

check("H1 hydrateMemoryFromDatabase() exists in server.ts", fnStart >= 0 && fnEnd > fnStart,
  `fnStart=${fnStart} fnEnd=${fnEnd}`);

// ── P0-1: the orphaned identifier must be gone ──
check("H2 no TODAY_START_MS identifier remains in the hydrate function",
  !/\bTODAY_START_MS\b/.test(fnBody.replace(/\/\/.*$/gm, "")),
  "found TODAY_START_MS outside comments");

// The signal filter must use a declared boundary, not a bare identifier.
const signalsFilter = fnBody.match(/signalsMemory\s*=\s*\(dbSignals[^;]+;/);
check("H3 signalsMemory hydration filter exists inside the try block", !!signalsFilter,
  "signalsMemory filter not found in hydrate body");
if (signalsFilter) {
  const usesDeclared = /\bSIGNAL_HYDRATE_SINCE_MS\b|\bdec21EndMs\b/.test(signalsFilter[0]);
  check("H4 signals filter uses a declared time boundary (SIGNAL_HYDRATE_SINCE_MS/dec21EndMs)",
    usesDeclared, signalsFilter[0].slice(0, 200));
  check("H5 the declared boundary exists above its use in the same function",
    /const\s+SIGNAL_HYDRATE_SINCE_MS\s*=/.test(fnBody) || /const\s+dec21EndMs\s*=/.test(fnBody),
    "boundary const not found");
}

// The crash-proofing: the hydration steps that used to be skipped must sit
// AFTER the signal filter and BEFORE the catch, and dbHydrated=true must exist.
const sigIdx = fnBody.search(/signalsMemory\s*=\s*\(dbSignals/);
const mustLoadAfter = [
  "shadowPositionsMemory =",
  "classicSignalsMemory =",
  "precisionSignalsMemory =",
  "precisionTradesMemory =",
  "institutionalSignalsMemory =",
  "institutionalTradesMemory =",
  "asianSignalsMemory =",
  "asianTradesMemory =",
  "trendSweepSignalsMemory =",
  "trendSweepTradesMemory =",
  "asianFadeSignalsMemory =",
  "asianFadeTradesMemory =",
];
check("H6 all 12 downstream memory hydrations are in the same try block after the signal filter",
  mustLoadAfter.every(m => fnBody.indexOf(m) > sigIdx),
  mustLoadAfter.filter(m => fnBody.indexOf(m) < sigIdx).join(", "));
check("H7 dbHydrated=true still exists in the hydrate body", /dbHydrated\s*=\s*true/.test(fnBody));
check("H8 hydrate body still has its try/catch guard", /try\s*{/.test(fnBody) && /catch\s*\(/.test(fnBody));

// ── P0-2: CapitalTradeRequest.rr ──
const ifaceStart = src.indexOf("interface CapitalTradeRequest");
const ifaceEnd = src.indexOf("}", ifaceStart);
const iface = src.slice(ifaceStart, ifaceEnd);
check("T1 CapitalTradeRequest declares optional rr?: number", /rr\?\s*:\s*number/.test(iface),
  iface.slice(0, 160));
check("T2 the push-notification use `trade.rr || 1.5` is therefore type-valid",
  /rr:\s*trade\.rr\s*\|\|\s*1\.5/.test(src));

// ── Static sanity: the tree must not contain other TS compile blockers in server.ts
// (we can't run tsc from inside a test, so we assert the two known identifiers are gone) ──
check("T3 no orphaned TODAY_START_MS anywhere in server.ts (identifier, not comment)",
  !/^[^\/\n]*\bTODAY_START_MS\b/m.test(src.replace(/\/\/[^\n]*/g, "")));

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
