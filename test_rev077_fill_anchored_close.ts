/**
 * test_rev077_fill_anchored_close.ts — REV-077 (urgent, 2026-12-31): fill-anchored close rule
 * + QA D2 entry-path wrong-side guard.
 *
 * Incident evidence (live, 979442): row false-Closed on a TP1 PRICE TOUCH (42.28) with pnl=0
 * and no closeType while the broker position (TP 41.94) was fully OPEN. Rule: a broker-linked
 * row may flip Closed ONLY on a broker deal/fill event — never on price-touch inference.
 * The engine must also SELF-HEAL a falsely-closed row back to Open when broker truth says
 * the position is still open.
 *
 * These are static + behavioural assertions against the shipped source; no DB, no creds.
 */
import * as fs from "node:fs";
import { slIsValidForDirection } from "./rrPolicy";
import { ExnessBrokerAdapter } from "./exnessAdapter";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, extra = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${extra ? " — " + extra : ""}`); }
}

const src = fs.readFileSync("./server.ts", "utf-8");
const adapterSrc = fs.readFileSync("./exnessAdapter.ts", "utf-8");

// ── A. Fill-anchored close rule — the WIN/LOSS price-touch block must not resolve broker-linked rows ──
{
  const idx = src.indexOf("WIN & LOSS conditions checking");
  check("A1 WIN/LOSS block found", idx > 0);
  const block = src.slice(idx, idx + 6000);
  const gateIdx = block.indexOf("REV-077 FILL-ANCHORED CLOSE RULE");
  check("A2 fill-anchored gate present inside the WIN/LOSS block", gateIdx > 0);
  check("A3 gate covers broker-linked rows (isTradeOnBroker || dealReference || isLiveOnBroker)",
    /isTradeOnBroker \|\| trade\.dealReference \|\| trade\.isLiveOnBroker/.test(block));
  check("A4 price-touch resolution is suppressed (resolved = false)", /resolved = false;\s*outcomeStatus = null;/.test(block));
  check("A5 divergence is logged with [T-3.3b DIVERGENCE]", block.includes("[T-3.3b DIVERGENCE]"));
  check("A6 the gate sits BEFORE the honest-close accounting block",
    block.indexOf("REV-077 FILL-ANCHORED CLOSE RULE") < block.indexOf("HONEST CLOSE ACCOUNTING"));
}

// ── B. Self-heal: a Closed row whose broker position is still OPEN reverts to Open ──
{
  check("B1 self-heal pass present (REV-077 §3)", src.includes("REV-077 §3 SELF-HEAL"));
  check("B2 heal logs [TRADES HEAL] REV-077", src.includes("[TRADES HEAL] REV-077"));
  check("B3 heal only reverts when broker position id still open", /positionIds\.has\(ref\)/.test(src));
  check("B4 heal requires zero realized cash (a real close would have non-zero cash)", /realBrokerCashPnl/.test(src.slice(src.indexOf("REV-077 §3 SELF-HEAL"), src.indexOf("REV-077 §3 SELF-HEAL") + 3000)));
  check("B5 heal marks the row phantomCloseReverted", src.includes("phantomCloseReverted = true"));
  check("B6 heal resets close fields and status to Open", /t\.status = "Open";/.test(src));
}

// ── C. QA D2 — wrong-side stop guard on the ENTRY path, both directions, pre-sign ──
{
  check("C1 exnessAdapter imports slIsValidForDirection", /import \{ slIsValidForDirection \} from "\.\/rrPolicy"/.test(adapterSrc));
  check("C2 D2 guard present in openMarketPosition", adapterSrc.includes("QA D2 wrong-side stop guard"));
  const ompIdx = adapterSrc.indexOf("public async openMarketPosition");
  const ompBody = adapterSrc.slice(ompIdx, ompIdx + 6000);
  check("C3 guard runs BEFORE the simulation/real submission branch (within openMarketPosition)",
    ompIdx > 0 && ompBody.includes("QA D2 wrong-side stop guard") &&
    ompBody.indexOf("QA D2 wrong-side stop guard") < ompBody.indexOf("if (this.isSimulationMode) {"));
  check("C4 BUY+SL above entry is rejected by the shared guard", slIsValidForDirection("BUY", 1.05783, 1.06).ok === false);
  check("C5 BUY+SL below entry passes", slIsValidForDirection("BUY", 1.05783, 1.05588).ok === true);
  check("C6 SELL+SL below entry is rejected", slIsValidForDirection("SELL", 43.113, 42.5).ok === false);
  check("C7 SELL+SL above entry passes", slIsValidForDirection("SELL", 43.113, 43.67).ok === true);
  check("C8 TP side check present (BUY tp > ref; SELL tp < ref)", adapterSrc.includes("wrong-side TP guard"));
}

// ── D. Behavioural: the adapter throws pre-sign on a wrong-side stop (simulation mode, no broker) ──
(async () => {
  const a = new ExnessBrokerAdapter({ isDemo: true, isCent: true } as any);
  let threwBUY = false, threwSELL = false, okBUY = false;
  try {
    await a.openMarketPosition({ instrument: "EURUSD", side: "buy", volume: 0.01, stopLossPrice: 1.06, takeProfitPrice: 1.07, referencePrice: 1.05783 } as any);
  } catch (e: any) { threwBUY = /D2 wrong-side stop guard/.test(String(e.message)); }
  try {
    await a.openMarketPosition({ instrument: "XAGUSD", side: "sell", volume: 0.01, stopLossPrice: 42.5, takeProfitPrice: 41.0, referencePrice: 43.113 } as any);
  } catch (e: any) { threwSELL = /D2 wrong-side stop guard/.test(String(e.message)); }
  // correct-side order must pass the guard and reach simulation
  try {
    const ack = await a.openMarketPosition({ instrument: "EURUSD", side: "buy", volume: 0.01, stopLossPrice: 1.05588, takeProfitPrice: 1.06155, referencePrice: 1.05783 } as any);
    okBUY = Boolean(ack && ack.operationId);
  } catch (e: any) { okBUY = false; console.log("    (okBUY err: " + String(e.message).slice(0, 120) + ")"); }
  check("D1 BUY w/ SL above entry throws pre-sign (adapter level)", threwBUY);
  check("D2 SELL w/ SL below entry throws pre-sign (adapter level)", threwSELL);
  check("D3 correct-side order passes the guard (simulation ack)", okBUY);

  console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})();
