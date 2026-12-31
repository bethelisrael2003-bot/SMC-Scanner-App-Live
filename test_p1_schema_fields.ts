/**
 * test_p1_schema_fields.ts — P1 ledger persistence hardening (Builder AI, 2026-12-31).
 *
 * Root defect proven live: mongoose strict mode DROPS any field not declared in
 * tradeSchema. Evidence: of 84 closed rows only 1 (closed after last boot) had
 * dealReference; brokerBreakdown counted the same 83 exness rows in the capital
 * bucket too (`!t.broker || t.broker === "capital"` matched broker=undefined).
 *
 * These are static assertions over server.ts (no DB, no broker, no credentials):
 *   S1  every VirtualTrade field is declared in tradeSchema
 *   S2  repair/audit fields are declared (voided, voidReason, voidEvidence, ...)
 *   S3  a runtime mongoose round-trip keeps the fields (via child process)
 *   S4  hydrate self-heal backfills broker from the id prefix
 *
 * Run: npx tsx test_p1_schema_fields.ts
 */
import * as fs from "fs";
import * as path from "path";
import { execFileSync } from "child_process";

let passed = 0, failed = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}  ${detail}`); }
}

const src = fs.readFileSync(path.join(process.cwd(), "server.ts"), "utf-8");

// ── extract tradeSchema field names ──
const schemaStart = src.indexOf("const tradeSchema = new mongoose.Schema({");
const schemaEnd = src.indexOf("}, { minimize: false });", schemaStart);
const schemaBlock = src.slice(schemaStart, schemaEnd);
const schemaFields = new Set<string>();
for (const m of schemaBlock.matchAll(/^\s{2}(\w+):/gm)) schemaFields.add(m[1]);

// ── extract VirtualTrade fields ──
const vtStart = src.indexOf("interface VirtualTrade {");
const vtEnd = src.indexOf("}", src.indexOf("peakProgressToTp?: number;", vtStart));
const vtBlock = src.slice(vtStart, vtEnd);
const vtFields = new Set<string>();
for (const m of vtBlock.matchAll(/^\s{2}(\w+)\??:/gm)) vtFields.add(m[1]);

// S1 — every VirtualTrade field declared in tradeSchema
const missing = [...vtFields].filter((f) => !schemaFields.has(f)).sort();
check(`S1 all ${vtFields.size} VirtualTrade fields declared in tradeSchema`, missing.length === 0, `missing: ${missing.join(", ")}`);

// S2 — repair/audit fields declared
const auditFields = ["voided", "voidReason", "voidedAt", "voidEvidence", "identityResolvedFrom", "phantomCloseReverted", "missingBrokerTicks"];
const auditMissing = auditFields.filter((f) => !schemaFields.has(f));
check("S2 all repair/audit fields declared (voided/voidReason/voidEvidence/...)", auditMissing.length === 0, `missing: ${auditMissing.join(", ")}`);

// S2b — the fields that PROVED to be stripped are now declared
for (const f of ["dealReference", "broker", "size", "realBrokerCashPnl", "rawR", "closedBy", "isLiveOnBroker"]) {
  check(`S2b ${f} declared in tradeSchema`, schemaFields.has(f));
}

// S3 — runtime mongoose round-trip: fields survive toObject()
try {
  const js = `
const mongoose = require("mongoose");
const src = require("fs").readFileSync("server.ts", "utf-8");
const i = src.indexOf("const tradeSchema = new mongoose.Schema({");
const j = src.indexOf("}, { minimize: false });", i) + "}, { minimize: false });".length;
const block = src.slice(i, j).replace("const tradeSchema = new mongoose.Schema(", "globalThis.tradeSchema = new (mongoose.Schema)(");
eval(block);
const tradeSchema = globalThis.tradeSchema;
const Trade = mongoose.models.T || mongoose.model("T", tradeSchema);
const row = { id: "vtrade_exn_978955", pair: "EUR/USD", direction: "BUY", status: "Open", timestamp: "x",
  entryPrice: 1.05, sl: 1.04, tp1: 1.07, initialSl: 1.04, updatedAt: "x", breakevenTriggered: false, rrGained: 0,
  dealReference: "978955", broker: "exness", size: 0.04, realBrokerCashPnl: 5.6, rawR: 1.9,
  voided: true, voidReason: "DUPLICATE_OPEN_ROW_REV-056", identityResolvedFrom: { oldId: "x" } };
const obj = new Trade(row).toObject();
const lost = Object.keys(row).filter((k) => !(k in obj));
console.log(JSON.stringify(lost));
`;
  const out = execFileSync("node", ["-e", js], { cwd: process.cwd(), encoding: "utf-8" }).trim();
  const lost = JSON.parse(out.split("\n").pop() || "[]");
  check("S3 mongoose round-trip keeps all previously-stripped fields", Array.isArray(lost) && lost.length === 0, `still stripped: ${JSON.stringify(lost)}`);
} catch (e: any) {
  check("S3 mongoose round-trip keeps all previously-stripped fields", false, String(e?.message || e).slice(0, 200));
}

// S4 — hydrate self-heal present
check("S4 hydrate heals broker from id prefix (vtrade_exn_ → exness)", src.includes('[P1 SCHEMA HEAL]') && src.includes('id.startsWith("vtrade_exn_")'));
check("S4b hydrate heals dealReference from id when missing", /if \(!t\.dealReference\)/.test(src) && src.includes("vtrade_(?:exn|cap)_(.+)"));

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
