/**
 * T-1.1 SAFETY GUARDS — pure, unit-testable sizing & breaker logic
 * Born from REV-001 (2026-12-30) gate conditions C3-1..C3-3 and P-5 carve-outs.
 *
 * Rules implemented here (no I/O — callers pass values in):
 *  - R-1  Constant fractional risk per POSITION, capped at INTERIM_RISK_CAP_PCT (1.0%).
 *         The old grade-tiered 4% / 6% risk config is retired: any larger request is clamped.
 *  - R-2  Sizing uses LIVE EQUITY supplied by the broker; if equity is missing/invalid the
 *         caller must fail closed (nowhere to fall back to a hard-coded number).
 *  - R-3  Min-lot feasibility: if the minimum lot (0.01) at the structural stop would risk
 *         more than the capped budget, the trade is SKIPPED and a reason code is returned
 *         (never rounded up).
 *  - R-4  Daily-loss breaker: freeze new entries for the session when realized losses today
 *         reach -3R (risk units) OR 2 consecutive full-stop positions, whichever first.
 *         Statuses come from closed-trade records: WIN / LOSS / BE.
 */

export const INTERIM_RISK_CAP_PCT = 1.0;   // C3-3: pre-pilot safety cap, per POSITION
export const EQUITY_MAX_PLAUSIBLE_MOVE = 0.05; // REV-004: 5% max equity move between fetches with 0 open positions
export const MIN_LOT = 0.01;                // Exness Standard Cent minimum volume
export const DAILY_MAX_LOSS_R = 3.0;        // freeze at -3R realized in the UTC day
export const DAILY_MAX_CONSEC_LOSSES = 2;   // or 2 consecutive full-stop positions
export const DAILY_MAX_LOSSES = 2;           // legacy GUARD 0D folded in (R4): max 2 losses per UTC day, any order

export interface SizingInput {
  equity: number | null | undefined;  // live equity in account currency (USC on cent accounts)
  /** per-0.01-lot value of 1 pip in account currency (USC) */
  pipValuePer001Lot: number;
  /** stop distance in pips (>= 0) */
  slPips: number;
  /** requested risk percent (may be > cap; will be clamped) */
  requestedRiskPct?: number;
}

export interface SizingResult {
  ok: boolean;
  reason?:
    | "EQUITY_UNAVAILABLE"
    | "INVALID_STOP"
    | "MIN_LOT_RISK_EXCEEDS_CAP"
    | "NON_POSITIVE_SIZE";
  riskPctUsed: number;       // clamped risk percent actually applied
  cashRisk: number;          // target risk in account currency after clamp
  lotSize: number;           // lots to trade (0 when skipped)
  minLotRisk: number;        // what 0.01 lot would risk at this stop (account currency)
  reasonDetail?: string;
}

/**
 * R-1..R-3: position sizing with fail-closed equity, 1% cap and min-lot skip.
 * NOTE: equity must be the LIVE broker value (USC on the cent account); there is no fallback.
 */
/* F3 (REV-005): NOTE — since aad48e9+ this function is a TEST ORACLE ONLY. The single
 * production sizing source is evaluateExnessRisk() in exnessAdapter.ts (verified: all-in
 * min-volume breach => rejected, lots floored never rounded up). server.ts no longer calls
 * this; parity between the two is asserted in test_t11_safety_patch.ts (cases 9a/9b). */
export function sizePositionLiveEquity(input: SizingInput): SizingResult {
  const equity = input.equity;
  if (equity === null || equity === undefined || !isFinite(equity) || equity <= 0) {
    return {
      ok: false, reason: "EQUITY_UNAVAILABLE", reasonDetail: "live equity missing/invalid — fail closed",
      riskPctUsed: 0, cashRisk: 0, lotSize: 0, minLotRisk: 0,
    };
  }
  const pv = input.pipValuePer001Lot;
  const slPips = input.slPips;
  if (!isFinite(pv) || pv <= 0 || !isFinite(slPips) || slPips <= 0) {
    return {
      ok: false, reason: "INVALID_STOP", reasonDetail: `pipValue=${pv} slPips=${slPips}`,
      riskPctUsed: 0, cashRisk: 0, lotSize: 0, minLotRisk: 0,
    };
  }

  const requested = input.requestedRiskPct && isFinite(input.requestedRiskPct) && input.requestedRiskPct > 0
    ? input.requestedRiskPct : INTERIM_RISK_CAP_PCT;
  const riskPctUsed = Math.min(requested, INTERIM_RISK_CAP_PCT);   // C3-3 clamp
  const cashRisk = Math.round(equity * (riskPctUsed / 100) * 100) / 100;

  // What the MINIMUM lot would risk at this stop (per-position risk at 0.01 lot):
  const minLotRisk = Math.round((slPips * pv) * 100) / 100;       // pip value is quoted per 0.01 lot
  if (minLotRisk > cashRisk) {
    return {
      ok: false, reason: "MIN_LOT_RISK_EXCEEDS_CAP", riskPctUsed, cashRisk, lotSize: 0, minLotRisk,
      reasonDetail: `0.01 lot risks ${minLotRisk} vs budget ${cashRisk} (${riskPctUsed}% of ${equity}) — SKIP (never round up)`,
    };
  }

  // lots in units of 0.01 (pipValuePer001Lot is per 0.01 lot)
  const steps = Math.floor(cashRisk / minLotRisk);               // number of 0.01-lot steps
  const lotSize = Math.round(steps * MIN_LOT * 100) / 100;        // 0.01 * steps
  if (lotSize < MIN_LOT) {
    return {
      ok: false, reason: "NON_POSITIVE_SIZE", riskPctUsed, cashRisk, lotSize: 0, minLotRisk,
      reasonDetail: `computed lots ${lotSize} < min lot ${MIN_LOT}`,
    };
  }
  return { ok: true, riskPctUsed, cashRisk, lotSize, minLotRisk };
}

export type ClosedOutcome = "WIN" | "LOSS" | "BE";

/**
 * R-4: daily-loss breaker.
 * @param todaysClosed outcomes of positions closed in the current UTC day (chronological order).
 * @returns frozen=true when new entries must be blocked for the rest of the session.
 */
export function dailyLossBreaker(todaysClosed: ClosedOutcome[]): {
  frozen: boolean;
  realizedLossR: number;       // negative R total (losses only, BE=0, wins excluded from the -3R stop)
  consecutiveFullStops: number; // trailing run of LOSS outcomes
  lossCount: number;            // total LOSS outcomes today (legacy GUARD 0D rule folded in, R4)
  reason?: "LOSS_R_LIMIT" | "CONSECUTIVE_STOPS" | "LOSS_COUNT";
} {
  let lossR = 0;
  let lossCount = 0;
  for (const o of todaysClosed) {
    if (o === "LOSS") { lossR += -1; lossCount++; }   // a full-stop position is -1R by definition of R
  }
  // trailing consecutive full stops (from the most recent backwards)
  let consec = 0;
  for (let i = todaysClosed.length - 1; i >= 0; i--) {
    if (todaysClosed[i] === "LOSS") consec++;
    else break;
  }
  if (lossR <= -DAILY_MAX_LOSS_R) {
    return { frozen: true, realizedLossR: lossR, consecutiveFullStops: consec, lossCount, reason: "LOSS_R_LIMIT" };
  }
  if (consec >= DAILY_MAX_CONSEC_LOSSES) {
    return { frozen: true, realizedLossR: lossR, consecutiveFullStops: consec, lossCount, reason: "CONSECUTIVE_STOPS" };
  }
  if (lossCount >= DAILY_MAX_LOSSES) {
    // R4: the legacy GUARD 0D "max 2 losses/day" rule, folded into the single evaluation
    return { frozen: true, realizedLossR: lossR, consecutiveFullStops: consec, lossCount, reason: "LOSS_COUNT" };
  }
  return { frozen: false, realizedLossR: lossR, consecutiveFullStops: consec, lossCount };
}


/**
 * REV-004 addendum (equity input integrity): a live-equity reading is only usable for
 * sizing if it is plausible versus the last accepted reading. A move larger than
 * EQUITY_MAX_PLAUSIBLE_MOVE (5%) with NO open positions is treated as a fetch fault
 * (observed 22:02:40 UTC flap: 898.96 -> 1200.00 startingDeposit -> 898.96 = +33.5%,
 * 0 positions). With open exposure, larger moves are normal floating PnL.
 * No prior baseline (first fetch after boot) => accept and set the baseline.
 */
export function isEquityPlausible(
  lastAccepted: number | null,
  candidate: number,
  openPositions: number | null
): boolean {
  if (!isFinite(candidate) || candidate <= 0) return false;
  if (lastAccepted === null || lastAccepted <= 0) return true;
  const move = Math.abs(candidate - lastAccepted) / lastAccepted;
  if (move <= EQUITY_MAX_PLAUSIBLE_MOVE) return true;
  // Big move: only plausible with verified open exposure; unknown position count => reject (fail-closed)
  return openPositions !== null && openPositions > 0;
}
