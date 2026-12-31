/**
 * D18 (REV-088) — balance truth-of-record helpers.
 *
 * SEC-002 read-auth (boot 15) made the anonymous /api/capital/status tier redacted:
 * balance / equity / startingDeposit are absent for anonymous callers (admin-only).
 * Before this fix the UI silently substituted the 1,200 starting deposit for the live
 * balance (`capitalStatus?.balance ?? 1200.00`) and rendered it as if it were real.
 *
 * Rule: treat "hidden" as hidden — NEVER substitute a plausible number for a missing
 * balance. Every money display must render an explicit hidden state instead.
 */

export const BALANCE_HIDDEN_LABEL = "Hidden — owner login required";
export const BALANCE_HIDDEN_SHORT = "Hidden";
export const BALANCE_HIDDEN_NOTE = "Aggregate counts remain public · log in as owner for balances";

export interface BalanceStatusLike {
  redacted?: boolean;
  balance?: number | null;
  equity?: number | null;
  startingDeposit?: number | null;
  profitLoss?: number | null;
  accountId?: string | null;
}

/** True when the status payload carries no real balance (redacted anon tier, or not yet loaded). */
export function isBalanceHidden(status: BalanceStatusLike | null | undefined): boolean {
  if (!status) return true;
  if (status.redacted === true) return true;
  return typeof status.balance !== "number" || !isFinite(status.balance);
}

/** True when the payload exposes a real numeric balance. */
export function hasLiveBalance(status: BalanceStatusLike | null | undefined): boolean {
  return !isBalanceHidden(status);
}

/**
 * Safe delta text for money chips: returns null when hidden so the caller renders the
 * hidden state instead of a fabricated number.
 */
export function safeDelta(value: number | null | undefined): number | null {
  return typeof value === "number" && isFinite(value) ? value : null;
}
