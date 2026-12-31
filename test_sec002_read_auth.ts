/**
 * test_sec002_read_auth.ts — SEC-002 read-auth (SEC-H1 + SEC-H2): unauthenticated
 * reads are redacted to aggregates; anonymous GETs are write-free (de-mutate).
 *
 * Static assertions against server.ts + runtime assertions on the readAuth helpers.
 * No network, no DB, no credentials needed.
 */
import * as fs from "node:fs";
import { maskAccountId, redactTradeRow, redactSignalRow, publicHealthPayload, redactPositionRow, publicCredentialsStatus } from "./readAuth";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, extra = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
}

const src = fs.readFileSync("./server.ts", "utf-8");

// ── helpers: redaction behaviour ─────────────────────────────────────────────
check("S1 maskAccountId shows only last 4", maskAccountId("11001126925") === "****6925");
check("S2 maskAccountId handles short ids", maskAccountId("12") === "****");
check("S3 redactTradeRow strips entry/sl/tp/deal refs", (() => {
  const r = redactTradeRow({ id: "vtrade_exn_979442", pair: "XAG/USD", direction: "SELL", status: "Closed - WIN", entryPrice: 43.113, sl: 43.67, tp1: 41.94, dealReference: "abc", rrGained: 1.38, dollarPnl: 42.8 });
  return r.pair === "XAG/USD" && r.rrGained === 1.38 && r.entryPrice === undefined && r.sl === undefined && r.tp1 === undefined && r.dealReference === undefined && !String(r.id).includes("979442");
})());
check("S4 redactSignalRow strips entry/sl/tp levels", (() => {
  const r = redactSignalRow({ id: "signal_123456_XAGUSD", pair: "XAG/USD", direction: "SELL", grade: "A", entryPrice: 43.1, sl: 43.6, tp1: 42.0, timestamp: "t", expired: false });
  return r.pair === "XAG/USD" && r.direction === "SELL" && r.entryPrice === undefined && r.sl === undefined && r.tp1 === undefined && !String(r.id).includes("123456");
})());
check("S5 publicHealthPayload exposes aggregates only", (() => {
  const pub = publicHealthPayload({
    timestamp: "t", session: "LATE_NY",
    trades: { total: 86, open: 0, openDetails: [{ pair: "X", entry: 1 }] },
    signals: { total: 1, active: 0, expired: 1, recent: [{ pair: "X" }] },
    telemetry: { boots: 13, schema: "t14-1", lastFail: { a: 1 }, decisionLog: { path: "/x" } },
    config: { volatilityThreshold: 0.65 }, gates: { scansTotal: 1 }, build: { mpr: "x" },
    marketDataCache: { hits: 1 },
  });
  return pub.public === true && pub.trades.total === 86 && pub.trades.open === 0 && pub.config === undefined
    && pub.gates === undefined && pub.build === undefined && pub.telemetry.lastFail === undefined
    && pub.signals.recent === undefined && pub.trades.openDetails === undefined
    && pub.telemetry.boots === 13 && Array.isArray(pub.adminOnly);
})());
check("S6 redactPositionRow strips entry/sl/tp and deal ids", (() => {
  const r = redactPositionRow({ dealId: "979442", pair: "XAG/USD", direction: "SELL", volume: 0.01, entry: 43.113, sl: 43.67, tp: 41.94, upl: 43 });
  return r.pair === "XAG/USD" && r.upl === 43 && r.entry === undefined && r.sl === undefined && r.tp === undefined && r.dealId === undefined && r.levelsRedacted === true;
})());
check("S7 publicCredentialsStatus reveals only configured/not", (() => {
  const r = publicCredentialsStatus({ configured: true, hasApiKey: true, hasPrivateKey: true, hasAccountId: true, isDemo: false, discoveryBaseUrl: "https://x" });
  return r.status === "CONFIGURED" && r.isDemo === undefined && r.hasApiKey === undefined && r.tradingMode === undefined && r.discoveryBaseUrl === undefined;
})());

// ── server wiring: H1 tiers ─────────────────────────────────────────────────
const healthIdx = src.indexOf('app.get("/api/health"');
const healthBody = src.slice(healthIdx, healthIdx + 600);
check("S8 /api/health computes healthIsAdmin and tiers the payload", healthBody.includes("const healthIsAdmin = isAdminRead(req);") && src.includes("res.json(publicHealthPayload(fullHealthPayload))"));
check("S9 /api/health full detail is admin-gated (public branch otherwise)", /if \(healthIsAdmin\) \{\s*res\.json\(fullHealthPayload\);\s*\} else \{\s*res\.json\(publicHealthPayload\(fullHealthPayload\)\);/.test(src));
const statusIdx = src.indexOf('app.get(["/api/capital/status", "/api/broker/status"], async (req, res) => {');
const nextRoute = src.indexOf('app.get("/api/broker/credentials-status"');
const statusBody = src.slice(statusIdx, nextRoute > statusIdx ? nextRoute : statusIdx + 20000);
check("S10 /api/broker/status is admin-tiered with masked accountId for anon", statusBody.includes("const isAdmin = isAdminRead(req);") && statusBody.includes("maskAccountId(fullStatus.accountId)") && statusBody.includes("redactPositionRow"));
check("S11 /api/broker/status anon payload omits balances/cooldowns", (() => {
  const anon = statusBody.slice(statusBody.indexOf("} else {\n      res.json({"));
  return anon.indexOf("balance,") === -1 && anon.indexOf("equity,") === -1 && anon.includes("openPositionsCount: fullStatus.openPositionsCount");
})());
const credIdx = src.indexOf('app.get("/api/broker/credentials-status"');
const credBody = src.slice(credIdx, credIdx + 700);
check("S12 credentials-status anon → publicCredentialsStatus; full only admin", credBody.includes("if (!isAdminRead(req)) {\n    return res.json(publicCredentialsStatus(creds));"));
const statsIdx = src.indexOf('app.get("/api/performance/stats"');
const statsBody = src.slice(statsIdx, statsIdx + 19000);
check("S13 stats rows redacted for anon (allow-list) and detailRedacted flag set", statsBody.includes(".map(redactTradeRow)") && statsBody.includes("detailRedacted: !isAdminRead(req)"));
const sigIdx = src.indexOf('app.get("/api/signals"');
const sigBody = src.slice(sigIdx, sigIdx + 900);
check("S14 /api/signals redacts levels for anon", sigBody.includes("isAdminRead(req) ? tagged : tagged.map(redactSignalRow)"));

// ── server wiring: H2 de-mutate ─────────────────────────────────────────────
const scanIdx = src.indexOf('app.get("/api/scan"');
const scanBody = src.slice(scanIdx, scanIdx + 1200);
check("S15 anon /api/scan is cache-only (no scan, no writes, no push)", scanBody.includes("const scanIsAdmin = isAdminRead(req);") && scanBody.includes("cacheOnly: true"), scanBody.slice(0, 200));
check("S16 anon /api/scan never reaches recordSignalIfNeeded (early return)", (() => {
  const anonBlock = scanBody.slice(scanBody.indexOf("if (!scanIsAdmin) {"), scanBody.indexOf("const force = req.query"));
  return anonBlock.length > 0 && !anonBlock.includes("recordSignalIfNeeded") && anonBlock.includes("return res.json");
})());
check("S17 admin /api/scan keeps force + recordSignalIfNeeded path", scanBody.includes('const force = req.query.force === "true";') && src.indexOf("recordSignalIfNeeded(sig, currentSession)") > scanIdx);
const confIdx = src.indexOf('app.get("/api/confluence/scan"');
const confBody = src.slice(confIdx, confIdx + 700);
check("S18 confluence scan cache bypass (force) is admin-only", confBody.includes("const confAdmin = isAdminRead(req);") && confBody.includes('const force = confAdmin && req.query.force === "true";'));
check("S19 confluence scan balance override is admin-only", confBody.includes("(confAdmin ? Number(req.query.balance) : 0)"));
const confPairIdx = src.indexOf('app.get("/api/confluence/:pair"');
const confPairBody = src.slice(confPairIdx, confPairIdx + 500);
check("S20 confluence :pair balance override is admin-only", confPairBody.includes("(isAdminRead(req) ? Number(req.query.balance) : 0)"));

// ── helper placement / no regressions ───────────────────────────────────────
check("S21 isAdminRead uses the fail-closed secretMatches (same gate as requireAdmin)", (() => {
  const i = src.indexOf("function isAdminRead(req: any): boolean");
  if (i < 0) return false;
  const body = src.slice(i, i + 500);
  return body.includes("return secretMatches(provided);");
})());
check("S22 requireAdmin body-secret path unchanged (POST admin actions still work)", src.includes("|| (req.body && req.body.adminSecret)"));
check("S23 P1-b still holds: no syncClosedBrokerTrades CALL in stats/analytics handlers", (() => {
  const strip = (s: string) => s.replace(/\/\/.*$/gm, "");
  const call = /syncClosedBrokerTrades\(\s*\)/;
  const s1 = strip(statsBody.slice(0, 1200));
  const anaIdx = src.indexOf('app.get("/api/performance/analytics"');
  const s2 = strip(src.slice(anaIdx, anaIdx + 900));
  return !call.test(s1) && !call.test(s2);
})());

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
