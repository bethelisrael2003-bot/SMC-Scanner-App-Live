/**
 * test_d1_sim_mode_read_fallback.ts — QA D1 (HIGH): simulation fallback completeness.
 *
 * openMarketPosition()/closePosition()/getDealsHistory() already simulated without
 * credentials while getSnapshot()/getAccount() threw ("Exness credentials are incomplete
 * or invalid"), blocking the mandated zero-credential test environment. QA-001 D1.
 *
 * Contract: in simulation mode both readers return coherent SIMULATED state flagged
 * isSimulated:true. In live mode (simulation off, creds missing) they still THROW —
 * fail-closed is unchanged. Server-side live guards reject simulated snapshots.
 */
import * as fs from "node:fs";
import { ExnessBrokerAdapter } from "./exnessAdapter";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, extra = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
}

const adapterSrc = fs.readFileSync("./exnessAdapter.ts", "utf-8");
const serverSrc = fs.readFileSync("./server.ts", "utf-8");

(async () => {
  // ── simulation mode (no credentials) ──────────────────────────────────────
  const a: any = new ExnessBrokerAdapter({ isDemo: true, isCent: true } as any);
  check("D1-0 adapter is in simulation mode without credentials", a.getIsSimulationMode() === true);

  const snap0 = await a.getSnapshot();
  check("D1-1 getSnapshot() no longer throws without credentials", !!snap0 && Array.isArray(snap0.positions));
  check("D1-2 sim snapshot is flagged isSimulated:true", snap0.isSimulated === true);
  check("D1-3 sim snapshot is coherent (balance = 1200 seed on cent, equity >= balance)",
    snap0.accountState.balance === 1200 && snap0.accountState.equity === 1200 && snap0.accountState.usedMargin === 0);

  const acct0 = await a.getAccount();
  check("D1-4 getAccount() no longer throws without credentials", !!acct0 && typeof acct0.balance === "number");
  check("D1-5 sim account is flagged isSimulated:true and currency USC (cent)", acct0.isSimulated === true && acct0.currency === "USC");
  check("D1-6 sim account leverage/balance coherent (1:2000, 1200)", acct0.leverage === "1:2000" && acct0.balance === 1200);

  // open a sim position → it must appear in the snapshot
  await a.openMarketPosition({ instrument: "EURUSD", side: "buy", volume: 0.10, stopLossPrice: 1.05588, takeProfitPrice: 1.06155, referencePrice: 1.05783 } as any);
  const snap1 = await a.getSnapshot();
  check("D1-7 sim position appears in the snapshot", snap1.positions.length === 1 && snap1.positions[0].instrument === "EURUSD");
  check("D1-8 snapshot positions carry isSimulated:true", snap1.positions[0].isSimulated === true);
  check("D1-9 getSnapshot returns the live sim position list (not a copy that drifts)",
    snap1.positions[0].positionId === a.simPositions[0].positionId);

  // ── live mode (simulation off, no creds) must still throw ─────────────────
  a.setSimulationMode(false);
  let threwSnap = false, threwAcct = false;
  try { await a.getSnapshot(); } catch (e: any) { threwSnap = /credentials are incomplete/i.test(String(e?.message)); }
  try { await a.getAccount(); } catch (e: any) { threwAcct = /credentials are incomplete/i.test(String(e?.message)); }
  check("D1-10 live mode getSnapshot() without creds STILL throws (fail-closed kept)", threwSnap);
  check("D1-11 live mode getAccount() without creds STILL throws (fail-closed kept)", threwAcct);

  // ── static: order of checks + server-side guards ──────────────────────────
  const snapFnIdx = adapterSrc.indexOf("public async getSnapshot(");
  const snapBody = adapterSrc.slice(snapFnIdx, snapFnIdx + 1400);
  check("D1-12 getSnapshot sim branch runs BEFORE the credential throw",
    snapBody.indexOf("if (this.isSimulationMode)") > -1 && snapBody.indexOf("if (this.isSimulationMode)") < snapBody.indexOf("credentials are incomplete"));
  const acctFnIdx = adapterSrc.indexOf("public async getAccount(");
  const acctBody = adapterSrc.slice(acctFnIdx, acctFnIdx + 2200);
  check("D1-13 getAccount sim branch runs BEFORE the credential throw",
    acctBody.indexOf("if (this.isSimulationMode)") > -1 && acctBody.indexOf("if (this.isSimulationMode)") < acctBody.indexOf("credentials are incomplete"));
  check("D1-14 server GUARD 1 rejects simulated snapshots fail-closed",
    serverSrc.includes("snapshot is SIMULATED") && serverSrc.includes("Fail-closed: broker positions unavailable (simulated)"));
  check("D1-15 getLiveEquityUSC returns null on simulated account readings",
    serverSrc.includes("QA D1") && /if \(\(acct as any\)\?\.isSimulated\) return null;/.test(serverSrc));

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})();
