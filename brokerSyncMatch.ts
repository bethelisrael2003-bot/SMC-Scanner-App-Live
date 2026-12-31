/**
 * brokerSyncMatch.ts — pure matching + dedupe predicates for the LOCAL LEDGER ↔
 * EXNESS BROKER reconciliation (REV-051 defect #2 fix, 2026-12-31).
 *
 * Context: on the first live fill (deal 977658, XAU/USD BUY 0.01) the broker-sync
 * matcher compared `trade.direction.toLowerCase() === p.direction` ('buy' vs the
 * snapshot's 'BUY') → false, so a LIVE position was treated as "dropped from open
 * positions", and a fallback deal lookup with NO positionId requirement matched an
 * OLD December deal (position 879020, 2026-12-18) → phantom "Closed - WIN" rows
 * with a fake close price/time (rrGained 6.09), and stats inflated by every tick.
 *
 * These functions are pure (no IO) so they can be unit-tested exhaustively.
 */

/** Normalize a direction/side token of any case/padding to 'buy' | 'sell' | null. */
export function normDir(d: unknown): "buy" | "sell" | null {
  if (typeof d !== "string") return null;
  const s = d.trim().toLowerCase();
  if (s === "buy" || s === "b" || s === "long") return "buy";
  if (s === "sell" || s === "s" || s === "short") return "sell";
  return null;
}

/** Does an Exness open position (snapshot row) belong to this local trade? */
export function exnessPositionMatchesTrade(
  pos: { instrument?: unknown; direction?: unknown },
  tradeDir: string,
  cleanExnInst: string
): boolean {
  if (!pos) return false;
  const inst = String(pos.instrument ?? "").replace(/c$/i, "");
  const instMatches = inst === cleanExnInst || String(pos.instrument ?? "") === cleanExnInst;
  const dirMatches = normDir(tradeDir) !== null && normDir(tradeDir) === normDir(pos.direction);
  return instMatches && dirMatches;
}

/**
 * Find the Exness OPEN position (snapshot row) that corresponds to this local
 * trade. Identity first (positionId === dealReference), then a case-insensitive
 * instrument+direction match. Returns undefined when the trade is truly not open.
 */
export function findExnessOpenPosition<
  T extends { positionId?: unknown; instrument?: unknown; direction?: unknown }
>(
  positions: T[],
  trade: { dealReference?: unknown; direction?: unknown },
  cleanExnInst: string
): T | undefined {
  if (!Array.isArray(positions) || positions.length === 0) return undefined;
  const ref = String(trade.dealReference ?? "").trim();
  if (ref) {
    const byId = positions.find((p) => String(p.positionId ?? "") === ref);
    if (byId) return byId;
  }
  return positions.find((p) => exnessPositionMatchesTrade(p, String(trade.direction ?? ""), cleanExnInst));
}

/** Does a Capital.com position (epic + direction) belong to this local trade? */
export function capitalPositionMatchesTrade(
  epic: string | undefined,
  dir: string | undefined,
  tradePair: string,
  tradeDir: string,
  matcher: (tradePair: string, epic: string) => boolean
): boolean {
  if (!epic) return false;
  return matcher(tradePair, epic) && normDir(tradeDir) !== null && normDir(tradeDir) === normDir(dir);
}

/**
 * Scope the deals-history fallback to the trade's own position identity.
 *
 * REV-051 §2.2: when a targetPosId exists, ONLY deals of that position may ever
 * be used to finalize the trade. An instrument-only match may only be used when
 * NO position id is known AND the caller has proven there is no ID to wait for —
 * i.e. never on the modern flow where dealReference is always set.
 */
export function findExitDealForTrade(
  deals: Array<{ positionId?: unknown; dealId?: unknown; instrument?: unknown; profit?: unknown; type?: unknown }>,
  targetPosId: string,
  cleanInst: string
): any | undefined {
  const wantId = String(targetPosId ?? "").trim();
  if (wantId) {
    return deals.find(
      (d) =>
        (String(d.positionId ?? "") === wantId || String(d.dealId ?? "") === wantId) &&
        isExitDeal(d)
    );
  }
  return undefined; // position id always known on the live flow ⇒ no instrument-only latch
}

/**
 * An EXIT deal is one that actually closes (or reduces) the position: type 'close'
 * or a non-zero profit. The position's own ENTRY deal shares the same positionId
 * on Exness and MUST NEVER serve as exit evidence — on 2026-12-31 the restored row
 * was re-closed at the entry price/time from its own entry deal (degenerate
 * "Closed - WIN", closePrice == entryPrice, rrGained 0, stats 84/46).
 */
export function isExitDeal(d: { profit?: unknown; type?: unknown } | undefined): boolean {
  if (!d) return false;
  const type = String((d as any).type ?? "").toLowerCase();
  if (type === "close" || type === "close_by" || type === "stop_out") return true;
  const p = Number((d as any).profit);
  return Number.isFinite(p) && p !== 0;
}

/**
 * A matched deal is only a valid EXIT evidence for this trade when it belongs
 * to the same position. Guards against the exact 2026-12-31 phantom-close.
 */
export function dealBelongsToPosition(
  deal: { positionId?: unknown; dealId?: unknown } | undefined,
  targetPosId: string
): boolean {
  if (!deal) return false;
  const wantId = String(targetPosId ?? "").trim();
  if (!wantId) return false;
  return String(deal.positionId ?? "") === wantId || String(deal.dealId ?? "") === wantId;
}

/**
 * Dedupe predicate for ingested records: one local row per broker position id.
 * A record id embeds the broker position (vtrade_exn_<posId>) or carries it in
 * dealReference; "twin" tickets are the same the SAME position — never a second row.
 */
export function findExistingTradeForPosition<T extends { id?: unknown; dealReference?: unknown; timestamp?: unknown }>(
  trades: T[],
  posId: string,
  opts?: { closedOnly?: boolean }
): T | undefined {
  const wantId = String(posId ?? "").trim();
  if (!wantId) return undefined;
  return trades.find((t) => {
    const ref = String(t.dealReference ?? "");
    const id = String(t.id ?? "");
    if (ref !== wantId && !id.endsWith(wantId)) return false;
    if (opts?.closedOnly) return String((t as any).status ?? "").startsWith("Closed");
    return true;
  });
}

/** A closed-close record whose closeTimestamp predates the trade's own timestamp is impossible. */
export function isPhantomCloseFor(
  trade: { closeTimestamp?: unknown; timestamp?: unknown; closePrice?: unknown; entryPrice?: unknown },
  closeTsMs: number
): boolean {
  const openMs = new Date(String(trade.timestamp ?? "")).getTime();
  const closeMs = Number.isFinite(closeTsMs)
    ? closeTsMs
    : new Date(String(trade.closeTimestamp ?? "")).getTime();
  if (!Number.isFinite(openMs) || !Number.isFinite(closeMs)) return false;
  if (closeMs < openMs) return true; // closed before it existed
  // REV-053 §2.1 degenerate close: same-millisecond "close" at the entry price —
  // the position's own entry deal was used as exit evidence (rrGained 0 "Closed - WIN").
  if (closeMs === openMs) {
    const cp = Number(trade.closePrice);
    const ep = Number(trade.entryPrice);
    if (Number.isFinite(cp) && Number.isFinite(ep) && Math.abs(cp - ep) < 1e-9) return true;
  }
  return false;
}

/**
 * REV-051 §2.4 — phantom-close repair.
 *
 * A "Closed" row whose closeTimestamp predates its own open timestamp is
 * IMPOSSIBLE (it cannot have closed before it existed). When the broker shows a
 * matching position still OPEN, such a row is a phantom close of a live trade:
 *  - if a sibling Open row already represents that broker position → void the phantom;
 *  - else → restore the row to Open using the broker position's real levels.
 * Every change carries explicit audit fields (voided/voidReason/voidEvidence) —
 * history is annotated, never silently rewritten.
 */
export interface PhantomRepairAudit {
  voidedIds: string[];
  restoredIds: string[];
  details: Array<Record<string, unknown>>;
}

/** Canonical position key for a local row: dealReference when set, else the
 * reference embedded in the record id (vtrade_exn_<posId> / vtrade_exn_<dealId>). */
export function posKeyOf(t: any): string {
  const ref = String(t?.dealReference ?? "").trim();
  if (ref) return ref;
  const id = String(t?.id ?? "");
  const m = id.match(/^vtrade_exn_(.+)$/);
  if (m) return m[1];
  return id;
}

export function repairPhantomCloses(
  trades: any[],
  brokerOpenPositions: Array<{ positionId?: unknown; instrument?: unknown; direction?: unknown; openPrice?: unknown; stopLossPrice?: unknown; takeProfitPrice?: unknown; volume?: unknown; createTime?: unknown }>,
  instToPair: (rawInst: string) => string
): PhantomRepairAudit {
  const audit: PhantomRepairAudit = { voidedIds: [], restoredIds: [], details: [] };
  const nowIso = new Date().toISOString();

  for (const t of trades) {
    if (!t || typeof t.status !== "string" || !t.status.startsWith("Closed")) continue;
    if (t.voided) continue;
    const closeMs = new Date(String(t.closeTimestamp ?? "")).getTime();
    if (!Number.isFinite(closeMs) || !isPhantomCloseFor(t, closeMs)) continue;

    // Impossible close timestamp → does a matching broker position exist, still OPEN?
    const dir = normDir(t.direction);
    const pos = brokerOpenPositions.find((p) => {
      const pDir = normDir(p.direction);
      if (!pDir || pDir !== dir) return false;
      return instToPair(String(p.instrument ?? "")) === String(t.pair ?? "");
    });
    if (!pos) continue; // no live counterpart → leave for manual review

    // Is there already a healthy Open sibling for this broker position?
    // REV-053 §2.2: sibling detection by CANONICAL key (dealReference, else the
    // id-embedded reference) — the null-ref Open row still serves as the sibling.
    const posId = String(pos.positionId ?? "");
    const openSibling = trades.find(
      (o) => o !== t && String(o?.status ?? "") === "Open" && !o?.voided &&
        (String(o?.dealReference ?? "") === posId || posKeyOf(o) === posId)
    );

    if (openSibling) {
      t.voided = true;
      t.voidReason = "PHANTOM_CLOSE_REV-051";
      t.voidedAt = nowIso;
      t.voidEvidence = {
        claimedClose: t.closeTimestamp, claimedClosePrice: t.closePrice,
        claimedDealReference: t.dealReference, openTimestamp: t.timestamp,
        brokerPositionStillOpen: posId,
      };
      audit.voidedIds.push(String(t.id));
      audit.details.push({ id: t.id, action: "voided", posId });
    } else {
      // Restore this row as the single Open representative of the live position.
      t.status = "Open";
      t.dealReference = posId;
      t.entryPrice = Number(pos.openPrice ?? t.entryPrice);
      t.sl = Number(pos.stopLossPrice ?? t.sl);
      t.tp1 = Number(pos.takeProfitPrice ?? t.tp1);
      t.tp2 = Number(pos.takeProfitPrice ?? t.tp2);
      t.tp3 = Number(pos.takeProfitPrice ?? t.tp3);
      t.initialSl = Number(pos.stopLossPrice ?? t.initialSl ?? t.sl);
      t.size = Number(pos.volume ?? t.size ?? 0.01);
      t.closePrice = null;
      t.closeTimestamp = null;
      t.rrGained = 0;
      t.rawR = 0;
      t.closeReason = null;
      t.closedBy = null;
      t.voided = false;
      t.phantomCloseReverted = true;
      t.phantomCloseRevertedAt = nowIso;
      t.phantomCloseEvidence = {
        claimedClose: closeMs ? new Date(closeMs).toISOString() : null,
        claimedClosePrice: t.closePrice, claimedDealReference: t.dealReference,
        brokerPositionId: posId,
      };
      t.updatedAt = nowIso;
      audit.restoredIds.push(String(t.id));
      audit.details.push({ id: t.id, action: "restored-open", posId });
    }
  }

  // Dedupe OPEN rows for the same broker position — never two rows for one position.
  // Canonical key = the position identity: dealReference when set, else the id's
  // embedded reference (vtrade_exn_<posId> / vtrade_exn_<dealId>). The earlier
  // `id::dealReference` key missed a pre-deploy row whose dealReference was null.
  // Keep the BEST row per position: one carrying the broker's position id wins.
  const openByKey = new Map<string, any[]>();
  for (const t of trades) {
    if (!t || t.status !== "Open" || t.voided) continue;
    const k = posKeyOf(t);
    if (!openByKey.has(k)) openByKey.set(k, []);
    openByKey.get(k)!.push(t);
  }
  for (const [k, rows] of openByKey.entries()) {
    if (rows.length < 2) continue;
    rows.sort((a, b) => {
      const ar = String(a.dealReference ?? "") === k ? 1 : 0;
      const br = String(b.dealReference ?? "") === k ? 1 : 0;
      if (ar !== br) return br - ar; // prefer the row pointing at the broker position
      const av = a.phantomCloseReverted ? 1 : 0;
      const bv = b.phantomCloseReverted ? 1 : 0;
      return bv - av;
    });
    for (const extra of rows.slice(1)) {
      extra.voided = true;
      extra.voidReason = "DUPLICATE_OPEN_ROW_REV-051";
      extra.voidedAt = nowIso;
      extra.voidEvidence = { duplicateOf: rows[0].id, positionKey: k };
      audit.voidedIds.push(String(extra.id));
      audit.details.push({ id: extra.id, action: "voided-duplicate-open", positionKey: k });
    }
  }

  return audit;
}
