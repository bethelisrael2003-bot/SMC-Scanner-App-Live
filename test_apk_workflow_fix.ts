/**
 * test_apk_workflow_fix.ts — APK workflow FAILURE root-cause fix + SEC-L4 hardening.
 *
 * Root cause (all 15+ runs since #252 failed with exit code 126 at "Build Release APK"):
 *   android/gradlew was committed as mode 100644 (not executable) — ./gradlew cannot execute.
 * Fix: gradlew mode 100755 (+ chmod +x belt-and-braces in the workflow).
 * Hardening (SEC-002 SEC-L4 / REV-064 advisory):
 *   · actions pinned by full commit SHA (checkout v4, setup-node v4, setup-java v5,
 *     softprops/action-gh-release v2) in BOTH workflows
 *   · top-level permissions: contents: read; write scope only on the APK job that uploads
 *   · npm ci (lockfile-pinned) instead of npm install in both workflows
 */
import * as fs from "node:fs";
import { execSync } from "node:child_process";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, extra = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
}

const apk = fs.readFileSync(".github/workflows/build-apk.yml", "utf-8");
const ci = fs.readFileSync(".github/workflows/ci.yml", "utf-8");

// ── root cause: gradlew executable in the git tree ──────────────────────────
let lsMode = "";
try { lsMode = execSync("git ls-files -s android/gradlew", { encoding: "utf-8" }).trim(); } catch {}
check("APK-1 android/gradlew is staged executable in git (mode 100755)", lsMode.startsWith("100755"), lsMode.slice(0, 20));
check("APK-2 workflow applies chmod +x as belt-and-braces before ./gradlew", apk.includes("chmod +x android/gradlew"));
check("APK-3 ./gradlew assembleRelease invoked from android/ (unchanged)", /cd android && \.\/gradlew assembleRelease/.test(apk));

// ── pinning: full-SHA actions in BOTH workflows ─────────────────────────────
const sha = /@[0-9a-f]{40} # v\d+/;
for (const [wf, name, re] of [
  [apk, "checkout", /actions\/checkout@[0-9a-f]{40} # v4/],
  [apk, "setup-node", /actions\/setup-node@[0-9a-f]{40} # v4/],
  [apk, "setup-java", /actions\/setup-java@[0-9a-f]{40} # v5/],
  [apk, "action-gh-release", /softprops\/action-gh-release@[0-9a-f]{40} # v2/],
  [ci, "checkout", /actions\/checkout@[0-9a-f]{40} # v4/],
  [ci, "setup-node", /actions\/setup-node@[0-9a-f]{40} # v4/],
] as Array<[string, string, RegExp]>) {
  check(`APK-4 ${name} pinned to a full 40-char SHA (${re.source.includes("apk") ? "apk" : "workflows"})`, re.test(wf));
}
check("APK-5 no unpinned uses: remain in either workflow (except local/comment lines)",
  !/uses: [^#\n]+@v\d+(\s|$)/m.test(apk) && !/uses: [^#\n]+@v\d+(\s|$)/m.test(ci));

// ── permissions: least privilege ────────────────────────────────────────────
check("APK-6 workflow-level permissions are contents: read (no top-level write)", /permissions:\n  contents: read/.test(apk));
check("APK-7 write scope is granted only on the build job (needed for the release upload)", apk.includes("    permissions:\n      contents: write"));
check("APK-8 CI workflow remains contents: read", /permissions:\n  contents: read/.test(ci));
check("APK-9 no pull_request_target in any workflow", !apk.includes("pull_request_target") && !ci.includes("pull_request_target"));

// ── npm ci ──────────────────────────────────────────────────────────────────
check("APK-10 APK workflow installs with npm ci (lockfile-pinned)", apk.includes("npm ci --no-audit --no-fund"));
check("APK-11 CI workflow installs with npm ci (lockfile-pinned)", ci.includes("npm ci --no-audit --no-fund"));
check("APK-12 no bare `npm install` remains in either workflow", !/run: npm install\s*$/m.test(apk) && !/run: npm install\s*$/m.test(ci));

// ── the rest of the APK workflow still intact ───────────────────────────────
check("APK-13 build steps intact: frontend build → cap sync → gradle",
  apk.indexOf("npm run build") < apk.indexOf("npx cap sync android") && apk.indexOf("npx cap sync android") < apk.indexOf("./gradlew assembleRelease"));
check("APK-14 keystore-password fail-closed step still present", apk.includes("ANDROID_KEYSTORE_PASSWORD") && apk.includes("exit 1"));
check("APK-15 release upload still targets the two APK paths", apk.includes("app-release.apk") && apk.includes("smc-scanner-v4.2.apk"));
check("APK-16 Node 22 / Java 21 runtime pins intact", apk.includes("node-version: '22'") && apk.includes("java-version: '21'"));

// ── follow-up root cause (run #268 exit 1): host-specific java home in gradle.properties ──
const gprops = fs.readFileSync("android/gradle.properties", "utf-8");
check("APK-17 gradle.properties has NO active org.gradle.java.home (local-machine path breaks CI)", !/^org\.gradle\.java\.home=/m.test(gprops));
check("APK-18 gradle.properties keeps the JVM memory flags + AndroidX", gprops.includes("org.gradle.jvmargs=") && gprops.includes("android.useAndroidX=true"));

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
