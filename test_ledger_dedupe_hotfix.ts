/**
 * test_ledger_dedupe_hotfix.ts — HOTFIX 2026-12-31 regression tests (Builder AI).
 *
 * Live incident (post-deploy boot 9, 15:27Z): /api/performance/stats returned
 * 184 rows for 89 unique ids — every closed row ×2 (84 ids) and vtrade_exn_977658
 * ×12 with conflicting content (a 12-18 close, a 10:46 open snapshot, and the
 * true 14:02 TP close). Root cause: saveTrades() fired deleteMany({}) +
 * insertMany() in an UNAWAITED async IIFE; overlapping saves interleaved as
 * delete, delete, insert, insert → both snapshots persisted. The P0 hydration
 * fix (3c37f53) re-enabled those call paths and unmasked the race.
 *
 * These tests are pure/static (no DB, no broker, no credentials):
 *  D1–D6  dedupeTradesById / dedupeAudit (winner selection, order, audit)
 *  O1–O4  collapseOpenAliases (4 Open rows → 2, OPID alias only, no false merges)
 *  S1–S3  server.ts static wiring (import, serialized writer, hydrate heal)
 *
 * Run: npx tsx test_ledger_dedupe_hotfix.ts
 */
import * as fs from "fs";
import * as path from "path";
import { dedupeTradesById, dedupeAudit, rowEvidenceScore, collapseOpenAliases } from "./tradeIdentityDedupe";

let passed = 0, failed = 0;
function check(name: string, cond: boolean, detail = "") {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}  ${detail}`); }
}

// ── D1: exact ×2 duplicate collapse (the 810083 shape) ──────────────────────
{
  const a = { id: "vtrade_exn_810083", pair: "XAG/USD", status: "Closed - LOSS", entryPrice: 42.727, closePrice: 42.46, rrGained: -0.86, closeTimestamp: "2026-12-21T11:41:00.000Z", realBrokerCashPnl: -26.66, dollarPnl: -26.66, dataQuality: "real-fill" };
  const b = { ...a };
  const out = dedupeTradesById([a, b]);
  check("D1 ×2 duplicate collapses to ONE row", out.length === 1 && out[0].id === "vtrade_exn_810083");
  const audit = dedupeAudit([a, b]);
  check("D1b audit names the duplicate id and dropped count", audit.dropped === 1 && audit.duplicateIds.includes("vtrade_exn_810083"));
}

// ── D2: 12-copy conflicting 977658 shape — evidence wins ────────────────────
{
  const ghost = { id: "vtrade_exn_977658", pair: "XAU/USD", status: "Closed - WIN", entryPrice: 3555.195, closePrice: 3671.572, rrGained: 6.09, closeTimestamp: "2026-12-18T07:30:28.654059+00:00", realBrokerCashPnl: 188.79 };
  const openSnap = { id: "vtrade_exn_977658", pair: "XAU/USD", status: "Closed - WIN", entryPrice: 3555.195, closePrice: 3555.195, rrGained: 0, closeTimestamp: "2026-12-31T10:46:27.624404+00:00", realBrokerCashPnl: 0 };
  const real = { id: "vtrade_exn_977658", pair: "XAU/USD", status: "Closed - WIN", entryPrice: 3555.195, closePrice: 3574.32, rrGained: 0.62, closeTimestamp: "2026-12-31T14:02:07.062411+00:00", realBrokerCashPnl: 19.1, dealReference: "977658", broker: "exness", closedBy: "BROKER_EXECUTION:TP", dataQuality: "real-fill" };
  const copies = [...Array(8).fill(ghost), ...Array(2).fill(openSnap), real, { ...real, dealReference: undefined }];
  const out = dedupeTradesById(copies as any[]);
  check("D2 ×12 conflicting copies collapse to ONE row", out.length === 1);
  check("D2b winner is the real 14:02 TP close (evidence + dealReference/broker/closedBy)", out[0].closePrice === 3574.32 && out[0].dealReference === "977658" && out[0].closeTimestamp === "2026-12-31T14:02:07.062411+00:00");
  const audit = dedupeAudit(copies as any[]);
  check("D2c audit reports 11 dropped over 1 duplicate id", audit.dropped === 11 && audit.duplicateIds.length === 1 && audit.winners[0].copies === 12);
}

// ── D3: evidence score ordering is stable ───────────────────────────────────
{
  const rich = { id: "x", dealReference: "1", broker: "exness", dataQuality: "real-fill", closedBy: "TP", closePrice: 1, realBrokerCashPnl: 1, status: "Closed - WIN" };
  const bare = { id: "x", status: "Closed - WIN" };
  check("D3 evidence score prefers the fully-populated row", rowEvidenceScore(rich) > rowEvidenceScore(bare));
}

// ── D4: live row outranks an audit-only voided copy of same id ──────────────
{
  const liveRow = { id: "vtrade_exn_1", status: "Closed - WIN", closePrice: 2, closeTimestamp: "2026-12-31T14:00:00Z" };
  const voided = { id: "vtrade_exn_1", status: "Closed - WIN", voided: true, voidReason: "AUDIT", dealReference: "1", broker: "exness", dataQuality: "real-fill", closedBy: "SL", closePrice: 1, realBrokerCashPnl: 1, closeTimestamp: "2026-12-30T00:00:00Z" };
  const out = dedupeTradesById([voided, liveRow] as any[]);
  check("D4 live row outranks audit-only voided copy", out.length === 1 && !out[0].voided);
}

// ── D5: order preserving, unique rows untouched ──────────────────────────────
{
  const rows = [
    { id: "b", pair: "EUR/USD" }, { id: "a", pair: "EUR/USD" }, { id: "b", pair: "EUR/USD" }, { id: "c", pair: "EUR/USD" },
  ];
  const out = dedupeTradesById(rows as any[]);
  check("D5 order preserved + unique rows untouched (b,a,c)", out.map((r: any) => r.id).join(",") === "b,a,c");
}

// ── D6: id-less rows pass through, empty input safe ─────────────────────────
{
  const out = dedupeTradesById([{ pair: "EUR/USD" }, { id: "z" }] as any[]);
  check("D6 id-less rows pass through; empty input returns []", out.length === 2 && dedupeTradesById([]).length === 0);
}

// ── O1: the LIVE 4-Open-rows → 2 shape collapses correctly ─────────────────
{
  const rows: any[] = [
    { id: "vtrade_exn_397037886794366976", pair: "XAG/USD", direction: "SELL", status: "Open", entryPrice: 43.07, timestamp: "2026-12-31T14:46:49.03Z", sl: 43.67 },
    { id: "vtrade_exn_979442", pair: "XAG/USD", direction: "SELL", status: "Open", entryPrice: 43.113, timestamp: "2026-12-31T14:46:48.82Z", sl: 43.67 },
    { id: "vtrade_exn_397026313598140416", pair: "EUR/USD", direction: "BUY", status: "Open", entryPrice: 1.05777, timestamp: "2026-12-31T14:00:49.74Z", sl: 1.05588 },
    { id: "vtrade_exn_978955", pair: "EUR/USD", direction: "BUY", status: "Open", entryPrice: 1.05783, timestamp: "2026-12-31T14:00:49.55Z", sl: 1.05588 },
  ];
  const { trades, audit } = collapseOpenAliases(rows);
  const ids = trades.map((t: any) => t.id);
  check("O1 4 Open rows → 2 (one per broker position)", trades.length === 2);
  check("O1b survivors are the broker-position-anchored rows", ids.includes("vtrade_exn_978955") && ids.includes("vtrade_exn_979442"));
  check("O1c audit names both dropped ACK-opId rows", audit.dropped.length === 2 && audit.dropped.every((d) => /^vtrade_exn_\d{15,}$/.test(d.id)));
}

// ── O1d: the LIVE closed cross-form alias collapses (396977…→977658) ────────
{
  const rows: any[] = [
    { id: "vtrade_exn_396977399905910784", pair: "XAU/USD", direction: "BUY", status: "Closed - WIN", entryPrice: 3554.8, timestamp: "2026-12-31T10:46:27.770Z", closePrice: 3671.572, rrGained: 6.24, realBrokerCashPnl: 193.44, closeTimestamp: "2026-12-18T07:30:28.65Z" },
    { id: "vtrade_exn_977658", pair: "XAU/USD", direction: "BUY", status: "Closed - WIN", entryPrice: 3555.195, timestamp: "2026-12-31T10:46:27.624404+00:00", closePrice: 3574.32, rrGained: 0.62, realBrokerCashPnl: 19.1, closeTimestamp: "2026-12-31T14:02:07.06Z" },
  ];
  const { trades, audit } = collapseOpenAliases(rows);
  check("O1d closed ACK-opId alias collapses to the broker-position row", trades.length === 1 && trades[0].id === "vtrade_exn_977658");
  check("O1e survivor keeps its true 14:02 TP close (not the phantom 12-18 close)", trades[0].closePrice === 3574.32 && trades[0].rrGained === 0.62);
  check("O1f audit records status of the dropped alias row", audit.dropped[0].status === "Closed - WIN" && audit.dropped[0].survivor === "vtrade_exn_977658");
}

// ── O2: two REAL positions same pair/direction both stay (no false merge) ───
{
  const rows: any[] = [
    { id: "vtrade_exn_978955", pair: "EUR/USD", direction: "BUY", status: "Open", entryPrice: 1.05783, timestamp: "2026-12-31T14:00:49Z" },
    { id: "vtrade_exn_978956", pair: "EUR/USD", direction: "BUY", status: "Open", entryPrice: 1.05801, timestamp: "2026-12-31T14:05:00Z" },
  ];
  const { trades } = collapseOpenAliases(rows);
  check("O2 two real broker positions are never merged", trades.length === 2);
}

// ── O3: alias far apart in entry price stays (tolerance guard) ──────────────
{
  const rows: any[] = [
    { id: "vtrade_exn_978955", pair: "EUR/USD", direction: "BUY", status: "Open", entryPrice: 1.05783, timestamp: "2026-12-31T14:00:49Z" },
    { id: "vtrade_exn_397026313598140416", pair: "EUR/USD", direction: "BUY", status: "Open", entryPrice: 1.06500, timestamp: "2026-12-31T14:00:49Z" },
  ];
  const { trades, audit } = collapseOpenAliases(rows);
  check("O3 0.67% apart entry is NOT collapsed (0.5% tolerance)", trades.length === 2 && audit.dropped.length === 0);
}

// ── O4: opposite direction same pair stays ──────────────────────────────────
{
  const rows: any[] = [
    { id: "vtrade_exn_978955", pair: "EUR/USD", direction: "BUY", status: "Open", entryPrice: 1.05783, timestamp: "2026-12-31T14:00:49Z" },
    { id: "vtrade_exn_397026313598140416", pair: "EUR/USD", direction: "SELL", status: "Open", entryPrice: 1.05783, timestamp: "2026-12-31T14:00:49Z" },
  ];
  const { trades } = collapseOpenAliases(rows);
  check("O4 hedge (BUY+SELL same pair) never collapsed", trades.length === 2);
}

// ── S1–S3: server.ts static wiring ──────────────────────────────────────────
{
  const src = fs.readFileSync(path.join(process.cwd(), "server.ts"), "utf-8");
  check("S1 server.ts imports the dedupe module", /from "\.\/tradeIdentityDedupe"/.test(src));
  check("S2 saveTrades is a serialized single writer (tradesWriteChain)", /let tradesWriteChain: Promise<void>/.test(src) && /tradesWriteChain = tradesWriteChain\.then/.test(src));
  check("S3 hydrate heals duplicate ids + persists heal", /\[TRADES DEDUPE HEAL\]/.test(src) && /__tradesHealPending/.test(src));
  // the old fire-and-forget IIFE must be gone from saveTrades
  const sStart = src.indexOf("function saveTrades(");
  const sEnd = src.indexOf("\nfunction ", sStart + 10);
  const saveFn = src.slice(sStart, sEnd > sStart ? sEnd : sStart + 2200);
  const chainIdx = saveFn.indexOf("tradesWriteChain = tradesWriteChain.then(async () => {");
  const delIdx = saveFn.indexOf("await Trade.deleteMany({})");
  check("S4 deleteMany/insertMany runs inside the serialized chain (not a fire-and-forget IIFE)", chainIdx >= 0 && delIdx > chainIdx);
  check("S4b old bare `if (isDbReady()) { (async () =>` shape is gone", !/if \(isDbReady\(\)\) \{\s*\n\s*\(async \(\) => \{/.test(saveFn));
  check("S5 saveTrades dedupes by id on every save", /const deduped = dedupeTradesById\(filtered\)/.test(saveFn));
  check("S6 hydrate runs collapseOpenAliases", /collapseOpenAliases\(dedupedDbTrades/.test(src));
}

console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
