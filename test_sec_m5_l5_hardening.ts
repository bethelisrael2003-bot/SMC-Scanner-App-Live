/**
 * test_sec_m5_l5_hardening.ts — opportunistic SEC-002 hardening (post seat-complete):
 *
 *   SEC-M5 subset:
 *     · AndroidManifest allowBackup="false"  (WebView localStorage holds the admin secret;
 *       adb backup / auto-restore could copy it off-device)
 *     · capacitor.config.ts cleartext: false (the remote URL is https; cleartext TLS
 *       downgrade must not be permitted)
 *
 *   SEC-L5:
 *     · set_exness_credentials.sh must NOT read credentials from argv ($1/$2/$3) —
 *       argv is exposed to shell history and `ps`. It reads env or stdin instead.
 *
 * Run: npx tsx test_sec_m5_l5_hardening.ts
 */
import * as fs from "node:fs";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, extra = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
}

const manifest = fs.readFileSync("android/app/src/main/AndroidManifest.xml", "utf-8");
const cap = fs.readFileSync("capacitor.config.ts", "utf-8");
const script = fs.readFileSync("set_exness_credentials.sh", "utf-8");

// ── SEC-M5: Android hardening subset ─────────────────────────────────────────
check("M5-1 AndroidManifest allowBackup=\"false\"", /android:allowBackup="false"/.test(manifest));
check("M5-2 no allowBackup=\"true\" left in the manifest", !/android:allowBackup="true"/.test(manifest));
check("M5-3 capacitor.config.ts cleartext: false", /cleartext:\s*false/.test(cap));
check("M5-4 capacitor.config.ts no cleartext: true left", !/cleartext:\s*true/.test(cap));
check("M5-5 remote server.url is https (the reason cleartext can be off)", /url:\s*'https:\/\//.test(cap));

// ── SEC-L5: no secrets via argv ──────────────────────────────────────────────
check("L5-1 script does not read credentials from positional args", !/API_KEY="\$1"/.test(script) && !/PRIVATE_KEY="\$2"/.test(script) && !/ACCOUNT_ID="\$3"/.test(script));
check("L5-2 script reads EXN_API_KEY from env with ${VAR:-} guard", script.includes("${EXN_API_KEY:-}"));
check("L5-3 private key prompt is silent (read -s)", /read -r -s -p/.test(script));
check("L5-4 usage text no longer shows a secrets-on-command-line example", !/bash set_exness_credentials\.sh 'exnsk/.test(script));
check("L5-5 umask 077 before writing the .env", script.includes("umask 077"));
check("L5-6 .env still chmod 600", script.includes("chmod 600"));

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
process.exit(failed === 0 ? 0 : 1);
