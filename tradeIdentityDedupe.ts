/**
 * HOTFIX 2026-12-31 — ledger duplicate-id heal (write-race sequela).
 *
 * Incident: after boot 9 (deploy 5f77896) /api/performance/stats returned 184 rows
 * for 89 unique ids — every closed row ×2 (84 ids) and vtrade_exn_977658 ×12 with
 * CONFLICTING content (a 12-18 close, a 10:46 open snapshot and the true 14:02 TP
 * close). Root cause: saveTrades() fired `deleteMany({})` + `insertMany()` in an
 * unawaited async IIFE, so two overlapping saves interleaved (delete, delete,
 * insert, insert) and BOTH snapshots persisted. The P0 hydration fix (3c37f53)
 * re-enabled the call paths that overlap (startup sync vs background cycle vs
 * executeDemoTrade) and unmasked it.
 *
 * This module is pure (no DB, no IO) so the heal is unit-testable:
 *   dedupeTradesById()  — keep ONE row per id, best-evidence winner
 *   dedupeAudit()       — report what was dropped (log-only audit trail)
 */

export interface DedupeAudit {
  dropped: number;
  duplicateIds: string[];
  kept: number;
  winners: Array<{ id: string; copies: number; winnerStatus: string; winnerCloseTimestamp: string | null; reason: string }>;
}

/** Evidence score: prefer the row that carries the most authoritative data. */
export function rowEvidenceScore(t: any): number {
  let s = 0;
  if (t && t.dealReference) s += 4;
  if (t && t.broker) s += 2;
  if (t && t.dataQuality === "real-fill") s += 2;
  if (t && t.closedBy) s += 1;
  if (t && t.closePrice) s += 1;
  if (t && (t.realBrokerCashPnl !== undefined && t.realBrokerCashPnl !== null)) s += 1;
  if (t && String(t.status || "").startsWith("Closed")) s += 1;
  return s;
}

function tsOf(t: any): number {
  const v = t && (t.updatedAt || t.closeTimestamp || t.timestamp);
  const ms = new Date(String(v || "")).getTime();
  return isFinite(ms) ? ms : 0;
}

/** A live row always outranks an audit-only (voided) copy of the same id. */
function liveRank(t: any): number {
  return t && t.voided ? 0 : 1;
}

function pickWinner(copies: any[]): any {
  if (copies.length === 1) return copies[0];
  return copies.slice().sort((a, b) => {
    const dv = liveRank(b) - liveRank(a);
    if (dv !== 0) return dv;
    const ds = rowEvidenceScore(b) - rowEvidenceScore(a);
    if (ds !== 0) return ds;
    const dt = tsOf(b) - tsOf(a);
    if (dt !== 0) return dt;
    return String(a.id || "").localeCompare(String(b.id || ""));
  })[0];
}

/**
 * Keep exactly one row per `id` (order-preserving: first occurrence position wins).
 * Rows without an id are passed through untouched (filtered elsewhere).
 */
export function dedupeTradesById<T extends { id?: unknown }>(trades: T[]): T[] {
  if (!Array.isArray(trades)) return [];
  const byId = new Map<string, T[]>();
  const order: Array<{ key: string; raw?: T }> = [];
  for (const t of trades) {
    const id = t && t.id !== undefined && t.id !== null ? String((t as any).id) : "";
    if (!id) {
      order.push({ key: "", raw: t });
      continue;
    }
    if (!byId.has(id)) order.push({ key: id });
    const arr = byId.get(id);
    if (arr) arr.push(t); else byId.set(id, [t]);
  }
  const out: T[] = [];
  for (const o of order) {
    if (!o.key) {
      if (o.raw !== undefined) out.push(o.raw);
      continue;
    }
    out.push(pickWinner(byId.get(o.key) || []));
  }
  return out;
}

/** Audit view of what dedupeTradesById would drop. Log-only, never mutates. */
export function dedupeAudit(trades: any[]): DedupeAudit {
  const byId = new Map<string, any[]>();
  for (const t of trades || []) {
    const id = t && t.id !== undefined && t.id !== null ? String(t.id) : "";
    if (!id) continue;
    const arr = byId.get(id);
    if (arr) arr.push(t); else byId.set(id, [t]);
  }
  const audit: DedupeAudit = { dropped: 0, duplicateIds: [], kept: 0, winners: [] };
  for (const [id, copies] of byId.entries()) {
    audit.kept++;
    if (copies.length > 1) {
      audit.dropped += copies.length - 1;
      audit.duplicateIds.push(id);
      const w = pickWinner(copies);
      audit.winners.push({
        id,
        copies: copies.length,
        winnerStatus: String(w && w.status),
        winnerCloseTimestamp: w && w.closeTimestamp ? String(w.closeTimestamp) : null,
        reason: `evidence=${rowEvidenceScore(w)},live=${liveRank(w)}`,
      });
    }
  }
  return audit;
}

/* ─────────────────────────────────────────────────────────────────────────────
 * CROSS-FORM ALIAS COLLAPSE (same incident family).
 *
 * Live state after boot 9: FOUR Open rows for TWO broker positions —
 *   vtrade_exn_978955 (EUR/USD 1.05783)  + vtrade_exn_397026313598140416 (EUR/USD 1.05777)
 *   vtrade_exn_979442 (XAG/USD 43.113)   + vtrade_exn_397037886794366976 (XAG/USD 43.07)
 * AND one closed cross-form duplicate:
 *   vtrade_exn_977658 (XAU/USD, true 14:02 TP close, rr 0.62, cash 19.1)
 *   vtrade_exn_396977399905910784 (XAU/USD, stale 12-18 phantom close, rr 6.24, cash 193.44)
 * The 18-digit ACK-operationId form is a content alias of the broker-positionId form
 * (short numeric; the known GOOD rows have 6-digit ids). The deployed
 * repairOpenRowAliases() (badbd62) cannot void these here: `isContentAlias` needs
 * `size` on both rows and `voided` to persist, and mongoose strict-mode stripped both
 * because tradeSchema had not yet declared those fields.
 *
 * Detection (pure, field-tolerant — survives stripped size/voided):
 *   alias form  = id matches /^vtrade_exn_\d{15,}$/ AND a same-pair/direction
 *                 broker-position row exists (id 1-12 digits) with the SAME entry
 *                 (≤0.5%) and timestamp within 2 min.
 *   survivor    = the broker-position-anchored row (never aligned to the 18-digit form).
 * This touches ONLY 18-digit-id rows, so two genuinely separate positions are never merged.
 * ──────────────────────────────────────────────────────────────────────────── */

export interface OpenAliasCollapse {
  dropped: Array<{ id: string; survivor: string; pair: string; status: string; entryPrice: unknown }>;
  kept: string[];
}

const POSITION_ID_FORM = /^vtrade_exn_\d{1,12}$/;
const OPID_FORM = /^vtrade_exn_\d{15,}$/;

function isAnchoredOpen(t: any): boolean {
  return POSITION_ID_FORM.test(String(t?.id || "")) || !OPID_FORM.test(String(t?.id || ""));
}

function entryClose(a: any, b: any): boolean {
  const ea = Number(a?.entryPrice), eb = Number(b?.entryPrice);
  if (!Number.isFinite(ea) || !Number.isFinite(eb) || ea <= 0 || eb <= 0) return false;
  return Math.abs(ea - eb) / Math.max(ea, eb) <= 0.005; // 0.5%
}

function tsClose(a: any, b: any): boolean {
  const ta = new Date(String(a?.timestamp ?? "")).getTime();
  const tb = new Date(String(b?.timestamp ?? "")).getTime();
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return true; // tolerate missing ts
  return Math.abs(ta - tb) <= 120_000; // 2 minutes
}

/**
 * Collapse cross-form duplicate rows (18-digit ACK-opId aliases) for the same
 * pair+direction when a broker-position-anchored sibling exists. Covers BOTH Open
 * and Closed rows. Pure; returns the trades array with alias rows removed (audit in
 * the returned object). Never merges two rows that are both broker-position-anchored.
 */
export function collapseOpenAliases<T extends { id?: unknown }>(trades: T[]): { trades: T[]; audit: OpenAliasCollapse } {
  const audit: OpenAliasCollapse = { dropped: [], kept: [] };
  if (!Array.isArray(trades)) return { trades: [], audit };
  const dropIdx = new Set<number>();

  // Index broker-position-anchored rows by pair|direction for sibling lookup.
  const anchoredByKey = new Map<string, number[]>();
  trades.forEach((t: any, i) => {
    if (!t || t.voided) return;
    if (!POSITION_ID_FORM.test(String(t.id || ""))) return;
    const key = `${String(t.pair)}|${String(t.direction)}`;
    const g = anchoredByKey.get(key);
    if (g) g.push(i); else anchoredByKey.set(key, [i]);
  });

  // Walk every 18-digit alias row and try to match a same-position sibling.
  trades.forEach((t: any, i) => {
    if (!t || t.voided) return;
    if (!OPID_FORM.test(String(t.id || ""))) return;
    const key = `${String(t.pair)}|${String(t.direction)}`;
    const sibIdx = anchoredByKey.get(key) || [];
    let match = -1;
    for (const j of sibIdx) {
      const s: any = trades[j];
      if (entryClose(t, s) && tsClose(t, s)) { match = j; break; }
    }
    if (match < 0) return; // no sibling → leave alone (could be a genuine position)
    const s: any = trades[match];
    dropIdx.add(i);
    audit.dropped.push({ id: String(t.id), survivor: String(s.id), pair: String(t.pair), status: String(t.status), entryPrice: t.entryPrice });
    audit.kept.push(String(s.id));
  });

  const out = trades.filter((_t, i) => !dropIdx.has(i));
  return { trades: out, audit };
}

/* ─────────────────────────────────────────────────────────────────────────────
 * SERIALIZED WRITER (REV-070 §2 item 1 — the race fix, extracted for testing).
 *
 * The incident: saveTrades fired deleteMany({}) + insertMany(all) fire-and-forget,
 * unserialized. Overlapping saves interleaved delete,delete,insert,insert → 2× rows.
 * createSerializedWriter() chains every save so they run strictly one at a time;
 * the writer always persists the LATEST snapshot the reader returns.
 *
 * Deterministic in tests: callers may pass a write() that resolves after N ticks.
 * ──────────────────────────────────────────────────────────────────────────── */

export type PersistFn<T> = (snapshot: T[]) => Promise<void>;

export interface SerializedWriter<T> {
  /** Queue a save. Saves run strictly in order; each gets the snapshot at run time. */
  save(getSnapshot: () => T[]): Promise<void>;
  /** Resolves when every queued save has finished (test helper / graceful shutdown). */
  drain(): Promise<void>;
}

export function createSerializedWriter<T>(persist: PersistFn<T>): SerializedWriter<T> {
  let chain: Promise<void> = Promise.resolve();
  return {
    save(getSnapshot: () => T[]): Promise<void> {
      chain = chain.then(async () => {
        const snapshot = getSnapshot();
        await persist(snapshot);
      }).catch(() => { /* persist errors never break the chain */ });
      return chain;
    },
    drain(): Promise<void> {
      return chain;
    },
  };
}
