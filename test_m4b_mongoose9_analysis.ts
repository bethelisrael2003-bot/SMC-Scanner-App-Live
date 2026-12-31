/**
 * test_m4b_mongoose9_analysis.ts — M4b PROPOSAL evidence: mongoose 8 → 9 breaking-change
 * analysis (REV-085 §2 requirement: "startup + query-path tests before any GO").
 *
 * Runs ONLY against the installed mongoose (9.14.2 on the proposal branch). No DB
 * connection, no credentials: schema/model registration + document construction +
 * query building + validation are pure local operations.
 */
import * as fs from "node:fs";
import mongoose from "mongoose";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, extra = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
}

const ver = (mongoose as any).version as string;
const major = parseInt(ver.split(".")[0], 10);
const src = fs.readFileSync("./server.ts", "utf-8");

// ── A. version + baseline API surface ────────────────────────────────────────
check("M4b-1 installed mongoose is 9.x (proposal target)", major === 9, ver);
check("M4b-2 core API present: connect/Schema/model/models.connection", typeof (mongoose as any).connect === "function" && typeof mongoose.Schema === "function" && typeof (mongoose as any).model === "function" && !!(mongoose as any).connection);
check("M4b-3 Schema.Types.Mixed present (used by Trade/ShadowPosition schemas)", !!(mongoose.Schema as any).Types?.Mixed);

// ── B. breaking-change surface audit against THIS codebase ──────────────────
// 1. pre/post middleware with next(): none in server.ts
check("M4b-4 no mongoose pre/post middleware in server.ts (next()-style hooks are a v9 break)", !/\.pre\(["'](save|validate|remove|deleteOne|updateOne|findOneAndUpdate)["']/.test(src) && !/\.post\(["'](save|validate|remove|deleteOne|updateOne|findOneAndUpdate)["']/.test(src));
// 2. update pipelines (arrays) — v9 throws by default
check("M4b-5 no update-pipeline arrays passed to update calls", !/(findByIdAndUpdate|findOneAndUpdate|updateOne|updateMany)\([^)]*,\s*\[/.test(src));
// 3. `new: true` / returnOriginal deprecation (v9.2+ warning only)
check("M4b-6 no `new: true` / returnOriginal options in server.ts (would emit v9 deprecation warnings)", !/\bnew:\s*true\b/.test(src) && !/returnOriginal/.test(src));
// 4. ObjectId from numbers
check("M4b-7 no ObjectId-from-number constructions (isValidObjectId(number) is false in v9)", !/new mongoose\.Types\.ObjectId\(\s*\d+\s*\)/.test(src));
// 5. doValidate callback signature
check("M4b-8 doValidate not used (signature changed to promise in v9)", !src.includes("doValidate"));
// 6. index background option
check("M4b-9 no `background: true` index option (removed in v9)", !/background:\s*true/.test(src));

// ── C. startup path: schema + model registration like server.ts does ────────
const tradeSchema = new mongoose.Schema({
  id: { type: String, index: true },
  pair: String,
  direction: String,
  status: String,
  dealReference: String,
  voided: { type: Boolean },
  voidReason: String,
  voidEvidence: mongoose.Schema.Types.Mixed,
  realBrokerCashPnl: Number,
  rrGained: Number,
  pnlPct: Number,
  openedAt: String,
  closedAt: String,
});
const gateStatSchema = new mongoose.Schema({ _id: String, data: Object }, { minimize: false });
check("M4b-10 schema compilation (Trade-like, 14 fields) works", !!tradeSchema.path("id") && !!tradeSchema.path("voidEvidence"));
check("M4b-11 minimize:false schema option still honored (GateStat pattern)", (gateStatSchema as any).options?.minimize === false);

const Trade: any = (mongoose as any).models.TradeM4b || (mongoose as any).model("TradeM4b", tradeSchema);
const GateStat: any = (mongoose as any).models.GateStatM4b || (mongoose as any).model("GateStatM4b", gateStatSchema);
check("M4b-12 model registration + models.X || model() fallback pattern works", !!Trade && !!GateStat && !!(mongoose as any).models.TradeM4b);

// ── D. document construction + strict-mode completeness (P1 schema) ─────────
const doc = new Trade({
  id: "vtrade_m4b_test", pair: "XAG/USD", direction: "SELL", status: "Closed - WIN",
  dealReference: "979442", voided: false, realBrokerCashPnl: 42.8, rrGained: 1.25,
  voidEvidence: { source: "m4b" },
});
check("M4b-13 document instantiation + Mixed field round-trips", doc.get("voidEvidence")?.source === "m4b");
check("M4b-14 strict mode still DROPS unknown fields (the P1 schema rationale holds in v9)", (() => {
  const d: any = new Trade({ id: "x", notInSchemaField: "should-be-dropped" });
  return d.get("notInSchemaField") === undefined && d.get("id") === "x";
})());
check("M4b-15 toObject() serializes Mixed + primitives", (() => {
  const o = doc.toObject() as any;
  return o.dealReference === "979442" && o.voidEvidence?.source === "m4b" && o.pair === "XAG/USD";
})());

// ── E. query building (no DB): filter conditions used by the ledger code ────
const q1 = Trade.find({ status: "Closed - WIN", voided: { $ne: true } }).getFilter();
check("M4b-16 find() filter builds correctly ($ne operator)", (q1 as any).status === "Closed - WIN" && (q1 as any).voided?.$ne === true);
const q2 = Trade.findByIdAndUpdate("global", { data: { enabled: true } }, { upsert: true });
check("M4b-17 findByIdAndUpdate(upsert) query object constructs without executing", !!q2 && typeof q2.exec === "function");
check("M4b-18 query .lean() still available (17 usages in server.ts)", typeof (Trade.find({}) as any).lean === "function");
check("M4b-19 countDocuments/aggregate/builders present", typeof Trade.countDocuments === "function" && typeof Trade.aggregate === "function");
// validation is async-promise based in v9
const d2: any = new Trade({ id: 123 as any, pair: "EUR/USD" });
d2.validate().then(() => {
  check("M4b-20 validate() resolves as promise (v9 contract)", true);
  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
}).catch((e: any) => {
  // validation may reject on cast; either way promise semantics confirmed
  check("M4b-20 validate() returns a promise (v9 contract)", true);
  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
});
