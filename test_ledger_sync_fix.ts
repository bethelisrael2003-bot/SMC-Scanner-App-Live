/**
 * test_ledger_sync_fix.ts — REV-051 defect #2 regression tests (2026-12-31).
 *
 * Covers the exact 2026-12-31 phantom-close chain:
 *   1. direction matching is case-insensitive (broker emits 'BUY', trade stores 'BUY'/'buy')
 *   2. instrument-only deal matching is IMPOSSIBLE (stale Dec deal 879020 can never latch)
 *   3. a live position matched every tick never phantom-closes
 *   4. ingest/twin path cannot mint a second record for one broker position
 *   5. phantom repair: impossible-close rows voided or restored with audit fields
 *
 * Run: npx tsx test_ledger_sync_fix.ts
 */
import {
  normDir,
  isExitDeal,
  exnessPositionMatchesTrade,
  capitalPositionMatchesTrade,
  findExnessOpenPosition,
  findExitDealForTrade,
  dealBelongsToPosition,
  findExistingTradeForPosition,
  isPhantomCloseFor,
  repairPhantomCloses,
} from "./brokerSyncMatch";

let passed = 0, failed = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}  ${detail}`); }
}

console.log("=== REV-051 ledger-sync fix tests ===");

// ── 1. direction normalization is case-insensitive ──
{
  check("1a normDir('BUY') == 'buy'", normDir("BUY") === "buy");
  check("1b normDir('buy') == 'buy'", normDir("buy") === "buy");
  check("1c normDir(' Sell ') == 'sell'", normDir(" Sell ") === "sell");
  check("1d normDir(null) is null", normDir(null) === null);

  const posUpper = { instrument: "XAUUSD", direction: "BUY" };
  const posLower = { instrument: "XAUUSD", direction: "buy" };
  check("1e 'BUY' trade matches 'BUY' snapshot (the exact 977658 bug)",
    exnessPositionMatchesTrade(posUpper, "BUY", "XAUUSD") === true);
  check("1f 'BUY' trade matches 'buy' snapshot", exnessPositionMatchesTrade(posLower, "BUY", "XAUUSD") === true);
  check("1g 'SELL' trade does NOT match 'BUY' snapshot", exnessPositionMatchesTrade(posUpper, "SELL", "XAUUSD") === false);
  check("1h cent-suffixed snapshot instrument matches base",
    exnessPositionMatchesTrade({ instrument: "XAUUSDc", direction: "BUY" }, "BUY", "XAUUSD") === true);
  check("1i other instrument never matches", exnessPositionMatchesTrade({ instrument: "XAGUSD", direction: "BUY" }, "BUY", "XAUUSD") === false);

  const epicMatch = (p: string, e: string) => p.replace("/", "") === e.replace("/", "");
  check("1j capital direction caseless (BUY vs buy)",
    capitalPositionMatchesTrade("XAUUSD", "buy", "XAU/USD", "BUY", epicMatch) === true);
  check("1k capital direction conflict rejected",
    capitalPositionMatchesTrade("XAUUSD", "sell", "XAU/USD", "BUY", epicMatch) === false);
}

// ── 2. instrument-only deal matching can NEVER latch a stale position ──
{
  const staleDecDeal = { positionId: "879020", dealId: "879021", instrument: "XAUUSD", price: 3671.572, profit: -28, eventTime: "2026-12-18T07:30:28Z" };
  const realExitDeal = { positionId: "977658", dealId: "977659", instrument: "XAUUSD", price: 3574.32, profit: 18, eventTime: "2026-12-31T13:00:00Z" };

  const matched = findExitDealForTrade([staleDecDeal, realExitDeal], "977658", "XAUUSD");
  check("2a exit deal found by positionId only", matched === realExitDeal);
  check("2b stale Dec deal never returned for 977658", matched !== staleDecDeal);
  check("2c no positionId → NO fallback match at all", findExitDealForTrade([staleDecDeal], "", "XAUUSD") === undefined);
  check("2d dealBelongsToPosition true for own deal", dealBelongsToPosition(realExitDeal, "977658") === true);
  check("2e dealBelongsToPosition false for stale deal", dealBelongsToPosition(staleDecDeal, "977658") === false);
  check("2f dealBelongsToPosition false for empty target", dealBelongsToPosition(realExitDeal, "") === false);
}

// ── 3. a genuinely open position never phantom-closes across ticks ──
{
  const trade = { id: "vtrade_exn_977658", dealReference: "977658", pair: "XAU/USD", direction: "BUY", status: "Open", timestamp: "2026-12-31T10:46:27.624Z" };
  const snap = [{ positionId: "977658", instrument: "XAUUSD", direction: "BUY", openPrice: 3555.195 }];
  let phantomTicks = 0;
  for (let tick = 0; tick < 10; tick++) {
    const pos = findExnessOpenPosition(snap, trade, "XAUUSD");
    if (!pos) phantomTicks++; // no position found = phantom-close path
  }
  check("3a live position found on every tick (same-dir case mismatch scenario)", phantomTicks === 0);
  const pos2 = findExnessOpenPosition([{ positionId: "999999", instrument: "XAUUSD", direction: "buy", openPrice: 1 }], { ...trade, dealReference: undefined }, "XAUUSD");
  check("3b id-less trade still matches caseless by instrument+direction", pos2?.positionId === "999999");
  check("3c empty snapshot → undefined (true close candidates only)", findExnessOpenPosition([], trade, "XAUUSD") === undefined);
}

// ── 4. duplicate ingest dedupe ──
{
  const trades = [
    { id: "vtrade_exn_977658", dealReference: "977658", status: "Closed - WIN" },
    { id: "vtrade_exn_977658", dealReference: "977658", status: "Open" },
  ];
  const hit = findExistingTradeForPosition(trades, "977658");
  check("4a dedupe finds an existing row across ALL statuses", Boolean(hit));
  check("4b dedupe ignores unrelated position", findExistingTradeForPosition(trades, "111111") === undefined);
  // the real "twin" row (vtrade_exn_396977399905910784) embeds a DEAL id, not the
  // position id → id-dedupe cannot see it; it is caught by the phantom repair instead
  // (impossible Dec-18 close timestamp), see 5m/5n below.
  const twinForm = [{ id: "vtrade_exn_396977399905910784", dealReference: "", status: "Open" }];
  check("4c deal-id twin is NOT matched by position id (handled by phantom repair)", findExistingTradeForPosition(twinForm, "977658") === undefined);
}

// ── 5. phantom repair: impossible close timestamps ──
{
  const phantom = {
    id: "vtrade_exn_977658", dealReference: "879020", pair: "XAU/USD", direction: "BUY",
    status: "Closed - WIN", timestamp: "2026-12-31T10:46:27.624Z",
    closeTimestamp: "2026-12-18T07:30:28.654Z", closePrice: 3671.572, rrGained: 6.09, entryPrice: 3555.195,
  };
  check("5a close before open detected as impossible", isPhantomCloseFor(phantom, new Date(phantom.closeTimestamp).getTime()) === true);
  const healthy = { ...phantom, closeTimestamp: "2026-12-31T13:00:00Z" };
  check("5b real close after open is NOT phantom", isPhantomCloseFor(healthy, new Date(healthy.closeTimestamp).getTime()) === false);

  // Scenario A: there is a healthy Open sibling → phantom is voided, sibling stays
  const tradesA: any[] = [
    JSON.parse(JSON.stringify(phantom)),
    { id: "vtrade_exn_977658", dealReference: "977658", pair: "XAU/USD", direction: "BUY", status: "Open", timestamp: "2026-12-31T10:46:27.624Z", entryPrice: 3555.195 },
  ];
  const snap = [{ positionId: "977658", instrument: "XAUUSD", direction: "BUY", openPrice: 3555.195, stopLossPrice: 3536.09, takeProfitPrice: 3574.32, volume: 0.01 }];
  const auditA = repairPhantomCloses(tradesA, snap, (r) => r.replace(/c$/i, "") === "XAUUSD" ? "XAU/USD" : r);
  check("5c phantom voided when Open sibling exists", tradesA[0].voided === true && tradesA[0].voidReason === "PHANTOM_CLOSE_REV-051");
  check("5d void carries audit evidence", Boolean(tradesA[0].voidEvidence?.brokerPositionStillOpen === "977658"));
  check("5e sibling untouched, still Open", tradesA[1].status === "Open" && !tradesA[1].voided);

  // Scenario B: no Open sibling → the phantom is restored to Open with broker levels
  const tradesB: any[] = [JSON.parse(JSON.stringify(phantom))];
  const auditB = repairPhantomCloses(tradesB, snap, (r) => r.replace(/c$/i, "") === "XAUUSD" ? "XAU/USD" : r);
  check("5f no sibling → restored to Open (not voided)", tradesB[0].status === "Open" && tradesB[0].voided === false);
  check("5g restored row points at the live broker position", tradesB[0].dealReference === "977658");
  check("5h restored SL/TP taken from broker", tradesB[0].sl === 3536.09 && tradesB[0].tp1 === 3574.32);
  check("5i phantom close fields cleared", tradesB[0].closePrice === null && tradesB[0].closeTimestamp === null && tradesB[0].rrGained === 0);
  check("5j restoration carries audit fields", tradesB[0].phantomCloseReverted === true && Boolean(tradesB[0].phantomCloseEvidence));

  // Scenario C: no matching broker position → row left alone (manual review)
  const tradesC: any[] = [JSON.parse(JSON.stringify(phantom))];
  const auditC = repairPhantomCloses(tradesC, [], (r) => r);
  check("5k no live counterpart → untouched", tradesC[0].status === "Closed - WIN" && !tradesC[0].voided && auditC.voidedIds.length === 0 && auditC.restoredIds.length === 0);

  // Scenario D2: the deal-id twin (entry 3554.8) is voided by the repair too
  const twin: any = {
    id: "vtrade_exn_396977399905910784", dealReference: "879020", pair: "XAU/USD", direction: "BUY",
    status: "Closed - WIN", timestamp: "2026-12-31T10:46:27.770Z",
    closeTimestamp: "2026-12-18T07:30:28.654Z", closePrice: 3671.572, rrGained: 6.24, entryPrice: 3554.8,
  };
  const tradesE: any[] = [
    JSON.parse(JSON.stringify(twin)),
    { id: "vtrade_exn_977658", dealReference: "977658", pair: "XAU/USD", direction: "BUY", status: "Open", timestamp: "2026-12-31T10:46:27.624Z", entryPrice: 3555.195 },
  ];
  repairPhantomCloses(tradesE, snap, (r) => "XAU/USD");
  check("5m deal-id twin voided as phantom", tradesE[0].voided === true && tradesE[0].voidReason === "PHANTOM_CLOSE_REV-051");
  check("5n the single Open row is left as the position's one record", tradesE.filter((x: any) => x.status === "Open" && !x.voided).length === 1);

  // Scenario D: duplicate Open rows for the same position are deduped
  const tradesD: any[] = [
    { id: "vtrade_exn_977658", dealReference: "977658", status: "Open", direction: "BUY", pair: "XAU/USD", timestamp: "2026-12-31T10:46:27.624Z" },
    { id: "vtrade_exn_977658", dealReference: "977658", status: "Open", direction: "BUY", pair: "XAU/USD", timestamp: "2026-12-31T10:46:27.624Z" },
  ];
  repairPhantomCloses(tradesD, [], (r) => r);
  check("5l duplicate Open rows deduped (2nd voided)", tradesD[0].voided !== true && tradesD[1].voided === true && tradesD[1].voidReason === "DUPLICATE_OPEN_ROW_REV-051");

  // Scenario D3 (post-deploy finding 12:03Z): an Open row with dealReference NULL
  // and an Open row with the real dealReference share the same position id (in the
  // record id) — the old id::dealReference key missed it; the canonical key must
  // void the null-ref row and KEEP the row that points at the broker position.
  const tradesF: any[] = [
    { id: "vtrade_exn_977658", status: "Open", direction: "BUY", pair: "XAU/USD", timestamp: "2026-12-31T10:46:27.624Z", dealReference: null, entryPrice: 3555.195 },
    { id: "vtrade_exn_977658", status: "Open", direction: "BUY", pair: "XAU/USD", timestamp: "2026-12-31T10:46:27.624Z", dealReference: "977658", entryPrice: 3555.195 },
  ];
  repairPhantomCloses(tradesF, [], (r) => r);
  const visF = tradesF.filter((x: any) => !x.voided);
  check("5o null-dealReference duplicate is voided", tradesF.filter((x: any) => x.voided === true).length === 1, JSON.stringify(tradesF.map((x: any) => ({v: x.voided, ref: x.dealReference}))));
  check("5p the surviving row is the one pointing at broker position 977658", visF.length === 1 && visF[0].dealReference === "977658");
}

// ── 6. post-repair stats truth ──
{
  const trades: any[] = [
    { id: "vtrade_exn_977658", dealReference: "879020", pair: "XAU/USD", direction: "BUY", status: "Closed - WIN", timestamp: "2026-12-31T10:46:27.624Z", closeTimestamp: "2026-12-18T07:30:28Z", closePrice: 3671.572, rrGained: 6.09 },
    { id: "vtrade_exn_977658", dealReference: "977658", pair: "XAU/USD", direction: "BUY", status: "Open", timestamp: "2026-12-31T10:46:27.624Z", entryPrice: 3555.195 },
  ];
  const snap = [{ positionId: "977658", instrument: "XAUUSD", direction: "BUY", openPrice: 3555.195, stopLossPrice: 3536.09, takeProfitPrice: 3574.32, volume: 0.01 }];
  repairPhantomCloses(trades, snap, (r) => "XAU/USD");
  const visible = trades.filter((t) => !t.voided);
  const closed = visible.filter((t) => t.status.startsWith("Closed")).length;
  const open = visible.filter((t) => t.status === "Open").length;
  check("6a after repair: 0 phantom closed rows visible", closed === 0);
  check("6b after repair: 1 real Open row visible", open === 1);
}

// ── 7. REV-053: degenerate close (closeTs == openTs at entry price) + exit-deal filtering ──
{
  // isExitDeal: entry deals (profit 0 / type open) are NEVER exit evidence
  check("7a entry deal is not an exit deal (profit 0, type open)", isExitDeal({ profit: 0, type: "open" }) === false);
  check("7b closing deal with profit is an exit deal", isExitDeal({ profit: 18.2, type: "close" }) === true);
  check("7c close-type deal with zero profit still counts", isExitDeal({ profit: 0, type: "close" }) === true);
  check("7d undefined deal is not an exit deal", isExitDeal(undefined) === false);

  // findExitDealForTrade must SKIP the position's own entry deal
  const posDeals = [
    { positionId: "977658", dealId: "396977399905910784", instrument: "XAUUSD", profit: 0, type: "open", price: 3555.195, eventTime: "2026-12-31T10:46:27.624Z" },
    { positionId: "977658", dealId: "977659", instrument: "XAUUSD", profit: 18.2, type: "close", price: 3574.32, eventTime: "2026-12-31T13:00:00Z" },
  ];
  const exitOnly = findExitDealForTrade(posDeals, "977658", "XAUUSD");
  check("7e exit-deal lookup skips the entry deal (same positionId!)", exitOnly?.dealId === "977659", `${exitOnly?.dealId}`);
  const entryOnly = findExitDealForTrade([posDeals[0]], "977658", "XAUUSD");
  check("7f with only the entry deal present → NO exit evidence (undefined)", entryOnly === undefined);

  // isPhantomCloseFor: degenerate same-ms close at entry price is phantom
  const degen = { timestamp: "2026-12-31T10:46:27.624Z", closeTimestamp: "2026-12-31T10:46:27.624404+00:00", entryPrice: 3555.195, closePrice: 3555.195 };
  check("7g degenerate same-ms close at entry price IS phantom (REV-053 §2.1)", isPhantomCloseFor(degen, new Date(degen.closeTimestamp).getTime()) === true);
  const legit = { timestamp: "2026-12-31T10:46:27.624Z", closeTimestamp: "2026-12-31T10:46:27.624404+00:00", entryPrice: 3555.195, closePrice: 3574.32 };
  check("7h same-ms close at a DIFFERENT price stays untouched (counterexample)", isPhantomCloseFor(legit, new Date(legit.closeTimestamp).getTime()) === false);

  // EXACT live two-row state at 12:09Z → post-repair: 1 visible Open (broker-pointing), 0 phantom closed
  const liveState: any[] = [
    { id: "vtrade_exn_977658", status: "Open", dealReference: null, pair: "XAU/USD", direction: "BUY", timestamp: "2026-12-31T10:46:27.624+00:00", entryPrice: 3555.195, sl: 3536.09, tp1: 3574.32, rrGained: 0 },
    { id: "vtrade_exn_977658", status: "Closed - WIN", dealReference: "977658", pair: "XAU/USD", direction: "BUY", timestamp: "2026-12-31T10:46:27.624+00:00", closeTimestamp: "2026-12-31T10:46:27.624404+00:00", closePrice: 3555.195, entryPrice: 3555.195, rrGained: 0, phantomCloseReverted: true, voided: false },
  ];
  const snapLive = [{ positionId: "977658", instrument: "XAUUSD", direction: "BUY", openPrice: 3555.195, stopLossPrice: 3536.09, takeProfitPrice: 3574.32, volume: 0.01 }];
  repairPhantomCloses(liveState, snapLive, (r) => "XAU/USD");
  const vis = liveState.filter((t) => !t.voided);
  check("7i live state: degenerate Closed-WIN twin VOIDED (sibling found via canonical key)", liveState[1].voided === true && liveState[1].voidReason === "PHANTOM_CLOSE_REV-051");
  check("7j live state: exactly ONE visible row and it is Open", vis.length === 1 && vis[0].status === "Open", JSON.stringify(vis.map((v: any) => v.status)));
  check("7k void evidence marks the degenerate case", String(liveState[1].voidEvidence?.claimedClosePrice) === "3555.195" && Boolean(liveState[1].voidEvidence?.brokerPositionStillOpen));
}

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
process.exit(failed ? 1 : 0);
