/**
 * test_sec002_remainder_m1_m3_h3.ts — SEC-002 remainder batch:
 *   M1 — cron trigger fails closed when no secret is configured; CRON_SECRET separated
 *        from ADMIN_SECRET (cron header no longer unlocks admin routes when distinct).
 *   M3 — brute-force limiter on EVERY admin-gated route (not only /api/admin/*).
 *   H3 — server bundle + source maps are never served over HTTP; no sourcemap build.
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
const pkg = JSON.parse(fs.readFileSync("./package.json", "utf-8"));

// ── M1: cron fail-closed + secret separation ────────────────────────────────
check("M1-1 cron handler no longer opens when unconfigured (no silent `if (configuredSecret)` wrap)",
  !src.includes("if (configuredSecret) {\n    if (!providedSecret || !secretMatches(providedSecret)) {"));
check("M1-2 cron returns 503 fail-closed when no secret configured",
  src.includes('Cron trigger unavailable: no cron/admin secret configured on the server.') && /if \(!configuredSecret\) \{[\s\S]{0,200}status\(503\)/.test(src));
check("M1-3 cron compares against CRON_SECRET itself via secretMatchesValue",
  /const configuredSecret = CRON_SECRET \|\| process\.env\.ADMIN_SECRET \|\| "";/.test(src) && src.includes("secretMatchesValue(providedSecret, configuredSecret)"));
check("M1-4 CRON_SECRET separation constants exist",
  src.includes('const CRON_SECRET = process.env.CRON_SECRET || "";') && src.includes("const CRON_SECRET_IS_DISTINCT = Boolean(CRON_SECRET && ADMIN_SECRET && CRON_SECRET !== ADMIN_SECRET);"));
check("M1-5 cron header only counts as admin when secrets are NOT distinct",
  src.includes("function cronHeaderIsAdmin(): boolean") && /return !CRON_SECRET_IS_DISTINCT;/.test(src));
check("M1-6 requireAdmin gates the cron header on cronHeaderIsAdmin()",
  src.includes('(cronHeaderIsAdmin() && req.headers["x-cron-secret"])'));
check("M1-7 isAdminRequest gates the cron header on cronHeaderIsAdmin()",
  /isAdminRequest[\s\S]{0,400}cronHeaderIsAdmin\(\) \? req\.headers\?\.\["x-cron-secret"\]/.test(src));
check("M1-8 isAdminRead gates the cron header on cronHeaderIsAdmin()",
  /function isAdminRead[\s\S]{0,500}cronHeaderIsAdmin\(\) \? req\.headers\?\.\["x-cron-secret"\]/.test(src));
check("M1-9 adminLimiter skip gates the cron header on cronHeaderIsAdmin()",
  /const adminLimiter = rateLimit\(\{[\s\S]{0,700}cronHeaderIsAdmin\(\) && req\.headers\["x-cron-secret"\]/.test(src));
check("M1-10 legacy single-secret deployments still work (ADMIN_SECRET falls back to CRON_SECRET)",
  src.includes('const ADMIN_SECRET = process.env.ADMIN_SECRET || process.env.CRON_SECRET || "";'));
check("M1-11 secretMatchesValue is timing-safe (sha256 + timingSafeEqual)",
  /function secretMatchesValue[\s\S]{0,400}timingSafeEqual/.test(src));

// ── M3: limiter on every admin-gated route ──────────────────────────────────
const limIdx = src.indexOf("app.use([");
const limBlock = src.slice(limIdx, limIdx + 700);
check("M3-1 limiter mounted on the non-/api/admin admin routes", limIdx > 0 && limBlock.includes("], adminLimiter);"));
for (const r of ["/api/test-push", "/api/performance/enter", "/api/performance/clear", "/api/trade-events", "/api/broker/raw-deals", "/api/performance/restore", "/api/precision/manage", "/api/broker/verify-live", "/api/capital/toggle-auto", "/api/broker/toggle-auto", "/api/capital/close-position", "/api/broker/close-position", "/api/capital/update-stop", "/api/broker/update-stop"]) {
  check(`M3-2 limiter covers ${r}`, limBlock.includes(r));
}
check("M3-3 the limiter block sits AFTER express.json() (body secret visible to skip fn)",
  src.indexOf("app.use(express.json())") < limIdx);
check("M3-4 limiter block sits BEFORE the first gated route",
  limIdx < src.indexOf('app.post("/api/test-push"') && limIdx < src.indexOf('app.post(["/api/capital/toggle-auto", "/api/broker/toggle-auto"]'));
check("M3-5 correct-secret requests are skipped (never blocked) — skip fn still present", (() => {
  const i = src.indexOf("const adminLimiter = rateLimit({");
  if (i < 0) return false;
  const block = src.slice(i, src.indexOf("});", i));
  return block.includes("skip: (req) => {") && block.includes("return secretMatches(provided);");
})());
check("M3-6 /api/admin/ limiter mount still present", src.includes('app.use("/api/admin/", adminLimiter);'));

// ── H3: bundle + source maps never served ───────────────────────────────────
check("H3-1 static guard blocks /server.cjs, /server.cjs.map and *.map before express.static",
  /p === "\/server\.cjs" \|\| p === "\/server\.cjs\.map" \|\| p\.endsWith\("\.map"\)/.test(src) && src.indexOf('p.endsWith(".map")') < src.indexOf("app.use(express.static(distPath));"));
check("H3-2 blocked requests get 404", /if \(p === "\/server\.cjs"[\s\S]{0,200}status\(404\)/.test(src));
check("H3-3 guard runs in production static branch only (same scope as express.static)", (() => {
  const i = src.indexOf("app.use(express.static(distPath));");
  const guard = src.indexOf('p === "/server.cjs"');
  return i > 0 && guard > 0 && Math.abs(i - guard) < 1200;
})());
check("H3-4 production build no longer emits a sourcemap for the server bundle",
  !/--sourcemap/.test(pkg.scripts.build) && /esbuild server\.ts --bundle --platform=node --format=cjs --packages=external --outfile=dist\/server\.cjs/.test(pkg.scripts.build));

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
