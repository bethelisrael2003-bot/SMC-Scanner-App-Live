/**
 * test_d11_replay_fixture_mechanism.ts — D11: manifest-keyed replay fixtures
 * (REV-076 §3, SEC-013 §5, REV-078 §5) — mechanism assertions.
 *
 * Policy: the T-2.1 Dukascopy M1 dataset (8 npz, ~115.4MB) is NEVER committed.
 * Fixtures live in git-ignored replay/data/, are fetched over HTTPS only, and
 * must match replay/data-manifest.json (size + SHA-256, fail-closed) before
 * any G3 harness run. No credentials in the download step.
 *
 * Static assertions against the shipped files; no network, no DB, no creds.
 */
import * as fs from "node:fs";
import { execSync } from "node:child_process";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, extra = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
}

const manifest = JSON.parse(fs.readFileSync("./replay/data-manifest.json", "utf-8"));
const fetchSrc = fs.readFileSync("./scripts/fetch-replay-data.sh", "utf-8");
const verifySrc = fs.readFileSync("./scripts/verify-replay-data.sh", "utf-8");
const gitignore = fs.readFileSync("./.gitignore", "utf-8");

// ── manifest integrity ──────────────────────────────────────────────────────
const files = manifest.files || [];
check("D11-1 manifest lists exactly the 8 T-2.1 fixtures", files.length === 8, `got ${files.length}`);
const names = files.map((f: any) => f.file).join(",");
check(
  "D11-2 manifest covers EURUSD/GBPJPY/XAUUSD/XAGUSD bid+ask",
  ["EURUSD", "GBPJPY", "XAUUSD", "XAGUSD"].every((s) => names.includes(`${s}_M1_bid`) && names.includes(`${s}_M1_ask`)),
);
check(
  "D11-3 every entry has 64-hex sha256 + positive size_bytes + rows",
  files.every((f: any) => /^[0-9a-f]{64}$/.test(f.sha256) && f.size_bytes > 0 && f.rows > 0),
);
const total = files.reduce((a: number, f: any) => a + f.size_bytes, 0);
check("D11-4 manifest total is the T-2.1 115409340 bytes", total === 115409340, `got ${total}`);

// ── fixtures never committed ────────────────────────────────────────────────
check("D11-5 replay/data/ is git-ignored", /^replay\/data\/$/m.test(gitignore));
let tracked = "";
try { tracked = execSync("git ls-files replay/data | tr -d '\\n'", { encoding: "utf-8" }); } catch { tracked = ""; }
check("D11-6 no replay/data fixture is tracked in git", tracked.trim() === "", tracked.slice(0, 80));
let treeHasNpz = "";
try { treeHasNpz = execSync("git ls-files | grep -c '\\.npz$' || true", { encoding: "utf-8" }).trim(); } catch { treeHasNpz = "0"; }
check("D11-7 repo tree contains zero .npz files", treeHasNpz === "0", treeHasNpz);

// ── fetch script: HTTPS-only, manifest-keyed, credential-free, fail-closed ──
check("D11-8 fetch refuses non-https base URLs", /https:\/\/\*\)/.test(fetchSrc) && /must be https/.test(fetchSrc));
check("D11-9 fetch forces TLS (--proto =https, --tlsv1.2)", fetchSrc.includes("--proto") && fetchSrc.includes("=https") && fetchSrc.includes("--tlsv1.2"));
check("D11-10 fetch iterates the manifest (never hardcoded URLs)", fetchSrc.includes("data-manifest.json") && fetchSrc.includes("for f in m[\"files\"]"));
check("D11-11 fetch carries no credentials (no token/secret/password/api-key reads)", !/token|secret|password|api[-_]?key|Authorization/i.test(fetchSrc));
check("D11-12 fetch fails when BASE_URL is unset (exit 2, no silent skip)", fetchSrc.includes("REPLAY_DATA_BASE_URL is not set") && /exit 2/.test(fetchSrc));
check("D11-13 fetch ends by running the verifier (fail-closed chain)", /bash scripts\/verify-replay-data\.sh\s*$/m.test(fetchSrc.trim().split("\n").slice(-3).join("\n")) || fetchSrc.trim().endsWith("bash scripts/verify-replay-data.sh"));

// ── verify script: size + SHA-256 against manifest, exit 1 on any gap ───────
check("D11-14 verify checks size AND sha256 per file", verifySrc.includes("size != f[\"size_bytes\"]") && verifySrc.includes("digest != f[\"sha256\"]"));
check("D11-15 verify exits 1 on missing/mismatch (fail-closed)", /sys\.exit\(1\)/.test(verifySrc) && verifySrc.includes("FAIL — "));
check("D11-16 verify fails if manifest is absent or not 8 files", verifySrc.includes("data-manifest.json missing") && verifySrc.includes("expected 8"));
check("D11-17 verify needs no network (no curl/wget in verify script)", !/curl|wget/.test(verifySrc.replace(/^#.*$/gm, "")));

console.log(`\ntest_d11_replay_fixture_mechanism: ${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
