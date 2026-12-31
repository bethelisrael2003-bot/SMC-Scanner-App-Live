/**
 * test_qa_batch_d5_d7_d8_d9.ts — QA defect batch: D5 (partial-close residual),
 * D7 (stopDistance float artifact), D8 (cent-suffixed spec double division),
 * D9 (GUARD 4 dedupe label). Runtime + static assertions; no DB, no creds, no network.
 *
 * Specs: QA-001 (17-defect report) — D5 Medium-High, D7/D8/D9 Medium.
 */
import * as fs from "node:fs";
import { ExnessBrokerAdapter, evaluateExnessRisk, EXNESS_INSTRUMENT_SPECS } from "./exnessAdapter";
import { roundStopDistance } from "./tradeEventLogger";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, extra = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
}

const adapterSrc = fs.readFileSync("./exnessAdapter.ts", "utf-8");
const loggerSrc = fs.readFileSync("./tradeEventLogger.ts", "utf-8");
const serverSrc = fs.readFileSync("./server.ts", "utf-8");

// ── D8: cent-suffixed specs are not divided twice ────────────────────────────
check("D8-1 static: cent-suffix detection present in evaluateExnessRisk",
  adapterSrc.includes("isCentSuffixedInstrument") && adapterSrc.includes("QA D8"));
// XAUUSDc spec is 1 oz/lot; with isCentAccount=true the old code divided to 0.01 oz → 100x over-size.
const r8a = evaluateExnessRisk("XAUUSDc", 2400.0, 2399.0, 25, undefined, undefined, 0, true);
check("D8-2 XAUUSDc cent-account contractSize stays 1 oz (was 0.01)", r8a.contractSize === 1, `got ${r8a.contractSize}`);
check("D8-3 XAUUSDc riskPerLot = stopDist x 1 oz (not x 0.01)", Math.abs(r8a.riskPerLotUsd - 1.0) < 1e-9, `got ${r8a.riskPerLotUsd}`);
const r8b = evaluateExnessRisk("XAGUSDc", 43.113, 43.67, 25, undefined, undefined, 0, true);
check("D8-4 XAGUSDc cent-account contractSize stays 50 oz", r8b.contractSize === 50, `got ${r8b.contractSize}`);
// Standard spec on a cent account must STILL get the 100x cent adjustment (no regression).
const r8c = evaluateExnessRisk("XAUUSD", 2400.0, 2399.0, 25, undefined, undefined, 0, true);
check("D8-5 standard XAUUSD on cent account still divides to 1 oz (unchanged path)", r8c.contractSize === 1, `got ${r8c.contractSize}`);
const r8d = evaluateExnessRisk("EURUSD", 1.10000, 1.09500, 25, undefined, undefined, 0, true);
check("D8-6 standard EURUSD on cent account still divides to 1,000 (unchanged path)", r8d.contractSize === 1000, `got ${r8d.contractSize}`);
check("D8-7 spec table untouched: EURUSDc 1000 / XAUUSDc 1 / XAGUSDc 50",
  EXNESS_INSTRUMENT_SPECS.EURUSDc.contractSize === 1000 && EXNESS_INSTRUMENT_SPECS.XAUUSDc.contractSize === 1 && EXNESS_INSTRUMENT_SPECS.XAGUSDc.contractSize === 50);

// ── D7: stopDistance rounded to point size at recording time ─────────────────
check("D7-1 1.10000/1.09000 records exactly 0.01 (no float artifact)",
  roundStopDistance(1.10000, 1.09000) === 0.01, `got ${roundStopDistance(1.10000, 1.09000)}`);
check("D7-2 raw float artifact is real without rounding",
  Math.abs(1.1 - 1.09) === 0.010000000000000009 || Math.abs(1.1 - 1.09) > 0.01);
check("D7-3 JPY pair rounds to 3dp (210.5-210.2 = 0.3 exact)", roundStopDistance(210.5, 210.2, "GBP/JPY") === 0.3);
check("D7-4 XAU rounds to 2dp (2400.0-2399.8 = 0.2 exact)", roundStopDistance(2400.0, 2399.8, "XAU/USD") === 0.2);
check("D7-5 XAG rounds to 3dp (43.67-43.113 = 0.557 exact)", roundStopDistance(43.67, 43.113, "XAG/USD") === 0.557);
check("D7-6 static: logTradeOpen uses roundStopDistance (not raw Math.abs)",
  /stopDistance = roundStopDistance\(/.test(loggerSrc) && !/stopDistance = Math\.abs\(input\.entryFillPrice/.test(loggerSrc));
check("D7-7 helper is exported for tests", /export function roundStopDistance/.test(loggerSrc));

// ── D5: partial close must not leave a sub-minimum (0-lot) residual ──────────
(async () => {
  const a: any = new ExnessBrokerAdapter({ isDemo: true, isCent: true } as any);
  check("D5-0 adapter is in simulation mode (no creds)", a.getIsSimulationMode() === true);
  await a.openMarketPosition({
    instrument: "EURUSD", side: "buy", volume: 0.10,
    stopLossPrice: 1.05588, takeProfitPrice: 1.06155, referencePrice: 1.05783,
  } as any);
  const pos = a.simPositions[0];
  check("D5-1 sim position opened at 0.10 lots", !!pos && pos.volume === 0.10, `vol=${pos?.volume}`);
  const pid = pos.positionId;

  // The QA-001 reproduction: closing 0.099 of 0.10 left a 0-lot residual and returned true.
  const dealsBefore = a.simDeals.length;
  const r1 = await a.closePosition(pid, 0.099);
  check("D5-2 close 0.099 of 0.10 is REJECTED (residual 0.001 < volumeMin 0.01)", r1 === false);
  check("D5-3 rejected close leaves volume untouched at 0.10", a.simPositions[0]?.volume === 0.10, `vol=${a.simPositions[0]?.volume}`);
  check("D5-4 rejected close pushes no deal", a.simDeals.length === dealsBefore);

  const r2 = await a.closePosition(pid, 0.005);
  check("D5-5 close volume off the 0.01 step grid is REJECTED", r2 === false);

  const r3 = await a.closePosition(pid, 0.05);
  check("D5-6 valid partial close 0.05 succeeds", r3 === true);
  check("D5-7 residual is 0.05 (>= volumeMin)", a.simPositions[0]?.volume === 0.05, `vol=${a.simPositions[0]?.volume}`);

  const r4 = await a.closePosition(pid, 0.05);
  check("D5-8 closing the remainder (0.05 of 0.05) fully closes the position", r4 === true && a.simPositions.length === 0);

  // ── D9: GUARD 4 label no longer claims the in-memory Set persists ──────────
  check("D9-1 the overstated label is gone", !serverSrc.includes("Setup Hash Deduplication (Persisted Across Restarts)"));
  check("D9-2 label corrected to session Set + persisted history scan",
    serverSrc.includes("GUARD 4: Setup Hash Deduplication (session Set + persisted history scan)"));
  check("D9-3 D9 comment states the Set is in-memory only (resets on restart)",
    serverSrc.includes("QA D9") && serverSrc.includes("IN-MEMORY ONLY") && serverSrc.includes("resets on every restart"));
  check("D9-4 comment names the persisted layer (history scan reads Mongo-hydrated tradesMemory)",
    serverSrc.includes("Mongo-hydrated") && serverSrc.includes("isDuplicateSetupInHistory") === false
      ? serverSrc.includes("history scan below reads Mongo-hydrated tradesMemory")
      : serverSrc.includes("history scan below reads Mongo-hydrated tradesMemory"));
  check("D9-5 the history-scan duplicate check itself is still present (behaviour unchanged)",
    serverSrc.includes("hasTodayDuplicateInHistory") && serverSrc.includes("executedTradeHashes.has(setupHash) || hasTodayDuplicateInHistory"));

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})();
