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
  // REV-053 §3 (frozen mechanics): TP is placed EXACTLY at entry ± minRr × risk
  // (R = post-fill, post-GUARD-5-widening SL distance). Deterministic by design:
  // because the structure gate guarantees a declared ≥2R ceiling exists above the
  // entry, the 2R level sits at-or-below the nearest qualifying structure level.
  // `structuralTp` is accepted only for logging the old plan — never for placement.
  const { direction, entry, sl } = params;
  const minRr = params.minRr ?? MIN_RR_FLOOR;
  const precision = params.precision ?? 5;
  const risk = Math.abs(entry - sl);
  if (!(risk > 0)) return { tp: entry, rr: 0, note: "no-risk" };

  const tpExact = direction === "BUY" ? entry + minRr * risk : entry - minRr * risk;
  const st = typeof params.structuralTp === "number" && params.structuralTp > 0 ? params.structuralTp : null;
  const stNote = st === null
    ? "no prior TP"
    : `prior TP was ${(((direction === "BUY" ? st - entry : entry - st) / risk)).toFixed(2)}R`;
  return { tp: round(tpExact, precision), rr: minRr, note: `exact ${minRr.toFixed(1)}R placement (${stNote})` };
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

/**
 * REV-056 §2 — POST-FILL TP COMPENSATION.
 *
 * The pre-order anchor (anchorTpAtMinRr) is computed from the signal-time quote.
 * The broker fills at a slightly different price (slippage) and, for SELL, the
 * TP goes through spreadOffset — so the TP that was exactly 2.0R from the
 * ANCHOR price can land below 2.0R from the ACTUAL fill.
 * Live example (2026-12-31, EUR/USD deal 978955): anchored from 1.05777 →
 * TP 1.06155; fill was 1.05783 → realized TP distance 1.908R (−9% of R).
 *
 * This function takes the ACTUAL fill and the TP already placed, and returns
 * the corrected TP when the realized distance is short of the floor.
 *  - never tightens a target that already realises >= minRr;
 *  - never reverses the target side;
 *  - tolerance: half a tick (so 1.99995R at 5dp is treated as 2.0R — no churn);
 *  - returns changed=false when no amendment is needed.
 */
export function compensateTpForFill(params: {
  direction: RrDirection;
  fill: number;
  sl: number;
  placedTp: number;
  minRr?: number;
  precision?: number;
  /** price search tolerance; default half of the precision tick */
  tol?: number;
}): { tp: number; realizedRr: number; changed: boolean; note: string } {
  const { direction, fill, sl, placedTp } = params;
  const minRr = params.minRr ?? MIN_RR_FLOOR;
  const precision = params.precision ?? 5;
  const tick = Math.pow(10, -precision);
  const tol = params.tol ?? tick / 2;
  const risk = Math.abs(fill - sl);
  if (!(risk > 0) || !Number.isFinite(placedTp) || !(placedTp > 0)) {
    return { tp: placedTp, realizedRr: 0, changed: false, note: "invalid-input" };
  }
  const realized = direction === "BUY" ? (placedTp - fill) / risk : (fill - placedTp) / risk;
  if (realized >= minRr - tol / risk) {
    return { tp: placedTp, realizedRr: round(realized, 3), changed: false, note: `already ${realized.toFixed(3)}R >= ${minRr.toFixed(1)}R` };
  }
  const corrected = round(direction === "BUY" ? fill + minRr * risk : fill - minRr * risk, precision);
  return {
    tp: corrected,
    realizedRr: round(realized, 3),
    changed: true,
    note: `fill-relative ${realized.toFixed(3)}R < ${minRr.toFixed(1)}R → TP ${placedTp} → ${corrected}`,
  };
}

function round(v: number, p: number): number {
  const f = Math.pow(10, p);
  return Math.round(v * f) / f;
}

// ── REV-052 §2.2: ONE declared, frozen causal ceiling set ──────────────────
// BUY  → prior COMPLETED day D1 pivots R1 = 2P − L, R2 = P + (H − L)
// SELL → prior COMPLETED day D1 pivots S1 = 2P − H, S2 = P − (H − L)
//        where P = (H + L + C) / 3 of that day
// PLUS the prior-20-completed-H1-bars extreme (high for BUY, low for SELL).
// The gate passes iff ANY declared level sits at or beyond entry ± minRr·risk.
export interface RrBar { high: number; low: number; close: number; time?: string | number }

export interface DeclaredCeiling {
  ceiling: number | null;
  label: string;
  levels: Array<{ label: string; price: number }>;
}

function barTimeMs(t: string | number | undefined): number | null {
  if (t === undefined || t === null) return null;
  if (typeof t === "number") return t < 1e12 ? t * 1000 : t;
  const ms = new Date(t).getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function declaredCeilings(params: {
  direction: RrDirection;
  entry: number;
  d1?: RrBar[];
  h1?: RrBar[];
  nowMs?: number;
}): DeclaredCeiling {
  const { direction, entry } = params;
  const levels: Array<{ label: string; price: number }> = [];

  // 1) prior-day D1 pivots — skip the still-forming bar (today).
  const d1 = params.d1 || [];
  if (d1.length >= 2) {
    let idx = d1.length - 1;
    const last = d1[idx];
    const nowMs = params.nowMs ?? Date.now();
    const lt = barTimeMs(last.time);
    const isToday = lt !== null && new Date(lt).toISOString().slice(0, 10) === new Date(nowMs).toISOString().slice(0, 10);
    if (lt === null || isToday) idx -= 1; // forming bar (or unknown time) → use the completed day before it
    if (idx >= 0) {
      const b = d1[idx];
      const P = (b.high + b.low + b.close) / 3;
      if (direction === "BUY") {
        levels.push({ label: "D1_R1", price: 2 * P - b.low });
        levels.push({ label: "D1_R2", price: P + (b.high - b.low) });
      } else {
        levels.push({ label: "D1_S1", price: 2 * P - b.high });
        levels.push({ label: "D1_S2", price: P - (b.high - b.low) });
      }
    }
  }

  // 2) prior-20 completed H1 bars extreme (drop the last/forming bar).
  const h1 = params.h1 || [];
  if (h1.length >= 2) {
    const completed = h1.slice(0, -1).slice(-20);
    if (completed.length > 0) {
      if (direction === "BUY") {
        levels.push({ label: "H1_20_HIGH", price: Math.max(...completed.map((b) => b.high)) });
      } else {
        levels.push({ label: "H1_20_LOW", price: Math.min(...completed.map((b) => b.low)) });
      }
    }
  }

  // ceiling = the FURTHEST declared level in the favorable direction beyond entry.
  const fav = levels.filter((l) => (direction === "BUY" ? l.price > entry : l.price < entry));
  if (fav.length === 0) return { ceiling: null, label: "none", levels };
  const best = fav.reduce((a, b) => (direction === "BUY" ? (b.price > a.price ? b : a) : (b.price < a.price ? b : a)));
  return { ceiling: round(best.price, 5), label: best.label, levels };
}

// ── REV-064 T-3.3b (log-only): Gate-R vs Anchor-R divergence ────────────────
// The 2R structure gate computes risk from the SETUP sl; the TP anchor computes
// risk from the post-GUARD-5 `safeSl`. When GUARD-5 widens the stop the two R
// bases differ: divergence = anchorRisk / gateRisk. Log-only — no behaviour change.
export interface RrDivergence {
  gate_risk: number | null;
  anchor_risk: number | null;
  divergence_pct: number | null; // (anchor/gate − 1) × 100; 0 when equal
  widened: boolean;
  note: string;
}

export function computeRrDivergence(params: {
  direction: "BUY" | "SELL";
  entry: number;
  gateSl: number;
  anchorSl: number;
}): RrDivergence {
  const { direction, entry, gateSl, anchorSl } = params;
  const risk = (sl: number) => {
    const d = direction === "BUY" ? entry - sl : sl - entry;
    return Number.isFinite(d) && d > 0 ? Number(d.toFixed(8)) : null;
  };
  const gate_risk = risk(gateSl);
  const anchor_risk = risk(anchorSl);
  if (gate_risk === null || anchor_risk === null) {
    return { gate_risk, anchor_risk, divergence_pct: null, widened: false, note: "invalid risk basis (sl on wrong side of entry)" };
  }
  if (anchor_risk < gate_risk) {
    return { gate_risk, anchor_risk, divergence_pct: 0, widened: false, note: "anchor risk <= gate risk (no widening)" };
  }
  if (Math.abs(anchor_risk - gate_risk) < 1e-12) {
    return { gate_risk, anchor_risk, divergence_pct: 0, widened: false, note: "gate risk == anchor risk (no divergence)" };
  }
  const pct = Number((((anchor_risk / gate_risk) - 1) * 100).toFixed(2));
  return {
    gate_risk,
    anchor_risk,
    divergence_pct: pct,
    widened: true,
    note: `GUARD-5 widened stop: anchor risk is ${(anchor_risk / gate_risk).toFixed(2)}× gate risk (+${pct}%) — anchor TP sits at ${((anchor_risk / gate_risk) * 100).toFixed(0)}% of gate R`,
  };
}

// ── REV-064 F-1a extension: SL side-assertion before any TP/SL amend ────────
// Defense-in-depth: before updatePositionStop is called, the SL being re-sent
// must be > 0 and strictly on the correct side of the fill (BUY: sl < fill;
// SELL: sl > fill). An inverted or zero stop must block the amend, never ship.
export function slIsValidForDirection(
  direction: "BUY" | "SELL",
  fill: number,
  sl: number
): { ok: boolean; reason: string } {
  if (!Number.isFinite(fill) || fill <= 0) return { ok: false, reason: "invalid fill" };
  if (!Number.isFinite(sl) || sl <= 0) return { ok: false, reason: "sl must be > 0" };
  if (direction === "BUY" && !(sl < fill)) return { ok: false, reason: `BUY sl ${sl} not below fill ${fill}` };
  if (direction === "SELL" && !(sl > fill)) return { ok: false, reason: `SELL sl ${sl} not above fill ${fill}` };
  return { ok: true, reason: "ok" };
}
