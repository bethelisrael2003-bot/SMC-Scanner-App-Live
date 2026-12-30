/**
 * T-1.5 (REV-007 §4): boot-pin fix policy — pure, unit-testable.
 *
 * The hard-coded Dec 1–21 array (authoritativeTrades.ts) becomes SEED-IF-EMPTY ONLY:
 *  - if the DB already has Dec-window rows, they are authoritative and preserved
 *    byte-for-byte (seed is NOT inserted, nothing is deleted);
 *  - if the DB Dec window is empty, the seed array is inserted once;
 *  - subsequent boots never duplicate rows because the window is no longer empty.
 */

export const DEC_WINDOW_START_ISO = "2026-12-01T00:00:00Z";
export const DEC_WINDOW_END_ISO = "2026-12-21T23:59:59Z";

const START_MS = new Date(DEC_WINDOW_START_ISO).getTime();
const END_MS = new Date(DEC_WINDOW_END_ISO).getTime();

export function isDecWindowTimestamp(ts: string | undefined | null): boolean {
  const ms = new Date(ts || 0).getTime();
  return isFinite(ms) && ms >= START_MS && ms <= END_MS;
}

export function isDecWindowRow(t: any): boolean {
  if (!t || !t.id) return false;
  if (String(t.id).startsWith("vtrade_seed")) return false;
  return isDecWindowTimestamp(t.timestamp);
}

export interface DecWindowBootPlan {
  source: "db" | "seed";
  decRows: any[];
  seedInsertNeeded: boolean;
}

/**
 * Decide which Dec-window rows feed memory at boot.
 * @param dbTrades rows read from Mongo (any window)
 * @param seedTrades the hard-coded seed array
 */
export function planDecWindowBoot(dbTrades: any[], seedTrades: any[]): DecWindowBootPlan {
  const dbDec = (dbTrades || []).filter(isDecWindowRow);
  if (dbDec.length > 0) {
    return { source: "db", decRows: dbDec, seedInsertNeeded: false };
  }
  return { source: "seed", decRows: [...(seedTrades || [])], seedInsertNeeded: true };
}
