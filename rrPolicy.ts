/**
 * rrPolicy.ts — OWNER DIRECTIVE 2026-12-31: "every trade should be at least 1:2".
 * Owner picked "both": (a) anchor the broker take-profit at >= 2R from the ACTUAL
 * fill, and (b) skip setups whose own structure cannot support a 2R target.
 *
 * Pure functions only — no IO — so the policy is exhaustively unit-testable.
 *
 * Background: today's live fill (deal 977658) had TP1 at a structural level that
 * became 1.001R after fill drift (entry anchored to a price, never re-derived from
 * the fill), and the broker TP is placed for the FULL volume (the 2.5R runner never
 * existed on the real account). December record: 82/83 closed trades planned < 2R.
 */

export const MIN_RR_FLOOR = 2.0;

export type RrDirection = "BUY" | "SELL";

/**
 * Anchor the take-profit at >= 2R from the ACTUAL fill price.
 * Never tightens an existing target that is already >= 2R; never reverses it.
 */
export function anchorTpAtMinRr(params: {
  direction: RrDirection;
  entry: number;
  sl: number;
  structuralTp?: number | null;
  minRr?: number;
  precision?: number;
}): { tp: number; rr: number; note: string } {
  const { direction, entry, sl } = params;
  const minRr = params.minRr ?? MIN_RR_FLOOR;
  const precision = params.precision ?? 5;
  const risk = Math.abs(entry - sl);
  if (!(risk > 0)) return { tp: params.structuralTp ?? entry, rr: 0, note: "no-risk" };

  const floorTp = direction === "BUY" ? entry + minRr * risk : entry - minRr * risk;
  const st = typeof params.structuralTp === "number" && params.structuralTp > 0 ? params.structuralTp : null;

  if (st === null) {
    return { tp: round(floorTp, precision), rr: minRr, note: "floor (no structural TP given)" };
  }
  const stRr = (direction === "BUY" ? st - entry : entry - st) / risk;
  if (stRr >= minRr - 1e-9) {
    return { tp: round(st, precision), rr: round(stRr, 2), note: "structural TP already >= floor" };
  }
  return { tp: round(floorTp, precision), rr: minRr, note: `floor applied (structural TP was ${stRr.toFixed(2)}R)` };
}

/**
 * (b) Does the setup's own structure support a 2R target?
 * `ceiling` is the structural level the engine believes price can reach
 * (e.g. prior-day R1/R2 pivot or the 20-bar liquidity extreme).
 * A setup passes when the ceiling is at least minRr * risk away from entry.
 */
export function structuralRrCheck(params: {
  direction: RrDirection;
  entry: number;
  sl: number;
  ceiling?: number | null;
  minRr?: number;
}): { ok: boolean; achievableRr: number | null; reason: string } {
  const { direction, entry, sl } = params;
  const minRr = params.minRr ?? MIN_RR_FLOOR;
  const risk = Math.abs(entry - sl);
  if (!(risk > 0)) return { ok: false, achievableRr: null, reason: "invalid risk distance" };
  const c = params.ceiling;
  if (typeof c !== "number" || !(c > 0)) {
    return { ok: false, achievableRr: null, reason: "no structural ceiling available" };
  }
  const favorable = direction === "BUY" ? c - entry : entry - c;
  const achievableRr = favorable / risk;
  if (achievableRr < minRr - 1e-9) {
    return {
      ok: false,
      achievableRr: round(achievableRr, 2),
      reason: `structure supports only ${achievableRr.toFixed(2)}R (< ${minRr.toFixed(1)}R floor)`,
    };
  }
  return { ok: true, achievableRr: round(achievableRr, 2), reason: `structure supports ${achievableRr.toFixed(2)}R` };
}

/**
 * Break-even trigger level at +1R (so a trade that reaches 1R cannot turn into a
 * loss on its way to the 2R target). Returns the price at which SL moves to BE.
 */
export function breakEvenTriggerPrice(params: { direction: RrDirection; entry: number; sl: number; atR?: number }): number | null {
  const { direction, entry, sl } = params;
  const risk = Math.abs(entry - sl);
  if (!(risk > 0)) return null;
  const atR = params.atR ?? 1.0;
  return direction === "BUY" ? entry + atR * risk : entry - atR * risk;
}

/** Realized R multiple of an exit price vs entry/SL. */
export function realizedR(direction: RrDirection, entry: number, sl: number, exit: number): number {
  const risk = Math.abs(entry - sl);
  if (!(risk > 0)) return 0;
  return direction === "BUY" ? (exit - entry) / risk : (entry - exit) / risk;
}

function round(v: number, p: number): number {
  const f = Math.pow(10, p);
  return Math.round(v * f) / f;
}
