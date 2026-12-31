/**
 * T-1.4 INSTRUMENTATION — pure, unit-testable telemetry logic (no I/O).
 * Born from REV-001 §T-1.4 acceptance criteria:
 *   (i)   exclusive LAST-FAIL reason counters per pair for the CONFLUENCE engine
 *         (each scan counted exactly once, under the single check that bound last)
 *   (ii)  JSONL decision-log record builder: ts_utc, pair, score breakdown, grade,
 *         reason code, would-be entry/SL/TP1-3, equity fetched, risk$ target,
 *         lot inputs (multiplier, stop distance), guard-outcome bitfield,
 *         data-quality stamp (feed/candle age, 429 flag), kill-zone/session state
 *   (iii) per-position MFE/MAE running fields (R units vs entry stop distance)
 *   (iv)  feed-quality counters persisted across restarts (state merge helpers)
 *   (v)   tiny-stop flag (log-only) for stop distance below floor
 *
 * Callers pass values in; persistence and file appends live in server.ts.
 */

export const T14_SCHEMA = "t14-1";

// ── (i) exclusive last-fail reason counters ─────────────────────────────────
// Ordered terminal-reason catalog for the confluence engine. First match wins:
// the reason returned is the LAST binding check in the decision tree.
export const T14_REASONS = [
  "BUFFERING",           // insufficient candle history
  "MARKET_CLOSED",       // weekend / holiday lock
  "DIRECTIONAL_CONFLICT",
  "NEWS_LOCKOUT",
  "ENTRY_MISSED",        // anti-chase drift
  "NO_SETUP",            // engine evaluated, no qualifying setup (grade WAIT)
  "GRADE_BELOW_A",       // B+ setup not executable by rule
  "EXECUTED",            // order placed
  "EXEC_BLOCKED",        // execution attempted but blocked (dup/breaker/lot/etc.)
  "RR_GATE",             // REV-052 §2.2: 2R structure gate skip (owner 1:2 directive) — no order attempted
] as const;
export type T14Reason = (typeof T14_REASONS)[number];

const REASON_RULES: Array<{ code: T14Reason; re: RegExp }> = [
  { code: "BUFFERING", re: /buffering|insufficient.*(history|data)/i },
  { code: "MARKET_CLOSED", re: /market closed|weekend|holiday/i },
  { code: "DIRECTIONAL_CONFLICT", re: /directional conflict/i },
  { code: "NEWS_LOCKOUT", re: /news lockout/i },
  { code: "ENTRY_MISSED", re: /entry missed|anti-chase|moved.*past planned entry/i },
  { code: "NO_SETUP", re: /waiting for dedicated setup|no forced trades|monitoring/i },
];

export function classifyTerminalReason(grade: string, reasoning: string): T14Reason {
  for (const r of REASON_RULES) if (r.re.test(reasoning || "")) return r.code;
  if (grade === "A+" || grade === "A") return "EXECUTED"; // caller may override to EXEC_BLOCKED
  if (grade === "B+") return "GRADE_BELOW_A";
  return "NO_SETUP";
}

export interface T14Counters {
  schema: string;
  since: string;
  /** exclusive terminal-reason counters per pair: pair -> reason -> count */
  lastFail: Record<string, Record<string, number>>;
  /** grade histogram per pair */
  grades: Record<string, Record<string, number>>;
  /** feed-quality counters (persisted) */
  feedQuality: {
    scans: number;
    http429: number;
    fetchRetries: number;
    dataGuardFail: { h1: number; m15: number; h4: number; h1Stale: number };
    lastFeedAgeSec: number | null;
  };
  /** tiny-stop flags (log-only, log-only per REV-001) */
  tinyStop: { count: number; byPair: Record<string, number>; last: any };
  /** exec-block reasons (log-only, REV-041 stage-7): counts by reason + last */
  execBlock: { count: number; byReason: Record<string, number>; last: any };
  /** REV-064 T-3.3b: post-fill TP amend attempts/outcomes (log-only, visible in /api/health) */
  tpAmend: { attempts: number; changed: number; failures: number; skippedBadSl: number; last: any };
  /** decision log */
  logStats: { lines: number; bytes: number; lastTs: string | null };
  /** restart provenance */
  boots: number;
  bootLog: string[];
}

export function emptyT14Counters(nowIso: string): T14Counters {
  return {
    schema: T14_SCHEMA,
    since: nowIso,
    lastFail: {},
    grades: {},
    feedQuality: { scans: 0, http429: 0, fetchRetries: 0, dataGuardFail: { h1: 0, m15: 0, h4: 0, h1Stale: 0 }, lastFeedAgeSec: null },
    tinyStop: { count: 0, byPair: {}, last: null },
    execBlock: { count: 0, byReason: {}, last: null },
    tpAmend: { attempts: 0, changed: 0, failures: 0, skippedBadSl: 0, last: null },
    logStats: { lines: 0, bytes: 0, lastTs: null },
    boots: 0,
    bootLog: [],
  };
}

/** record an exec-block reason (log-only observability, REV-041 stage-7). */
export function recordExecBlock(c: T14Counters, pair: string, reason: string, iso: string, grade?: string): void {
  const r = (reason || "unknown").slice(0, 160);
  if (!c.execBlock) (c as any).execBlock = { count: 0, byReason: {}, last: null };
  const key = `${pair} | ${r}`;
  c.execBlock.byReason[key] = (c.execBlock.byReason[key] || 0) + 1;
  c.execBlock.count++;
  c.execBlock.last = { ts: iso, pair, grade: grade || null, reason: r };
}

/** REV-064 T-3.3b / SEC-002 §2(ii): visible post-fill TP-amend counter (log-only). */
export function recordTpAmend(
  c: T14Counters,
  outcome: "attempt" | "changed" | "failure" | "skipped_bad_sl",
  detail: { pair?: string; positionId?: string | null; ts?: string; note?: string } = {}
): void {
  if (!c.tpAmend) (c as any).tpAmend = { attempts: 0, changed: 0, failures: 0, skippedBadSl: 0, last: null };
  if (outcome === "attempt") c.tpAmend.attempts++;
  else if (outcome === "changed") c.tpAmend.changed++;
  else if (outcome === "failure") c.tpAmend.failures++;
  else if (outcome === "skipped_bad_sl") c.tpAmend.skippedBadSl++;
  c.tpAmend.last = {
    ts: detail.ts || new Date().toISOString(),
    pair: detail.pair || null,
    positionId: detail.positionId || null,
    outcome,
    note: (detail.note || "").slice(0, 200) || null,
  };
}

/** record one scan outcome: exactly one reason bucket per scan (exclusive). */
export function recordScan(c: T14Counters, pair: string, grade: string, reason: T14Reason): void {
  const pf = (c.lastFail[pair] ||= {});
  pf[reason] = (pf[reason] || 0) + 1;
  const pg = (c.grades[pair] ||= {});
  pg[grade || "-"] = (pg[grade || "-"] || 0) + 1;
  c.feedQuality.scans++;
}

// ── (ii) decision-log record builder ────────────────────────────────────────
export interface GuardBits {
  dataGuardFail: boolean;   // feed incoherent/stale at decision
  sessionOff: boolean;      // outside session window
  newsLockout: boolean;
  entryMissed: boolean;
  breakerFreeze: boolean;
  openPositionSkip: boolean;
  cooldownSkip: boolean;
  dupSetupSkip: boolean;
}

export function guardBitfield(g: Partial<GuardBits>): number {
  const order: Array<keyof GuardBits> = ["dataGuardFail", "sessionOff", "newsLockout", "entryMissed", "breakerFreeze", "openPositionSkip", "cooldownSkip", "dupSetupSkip"];
  let bits = 0;
  order.forEach((k, i) => { if (g[k]) bits |= 1 << i; });
  return bits;
}

export interface DecisionRecordInput {
  ts_utc: string;
  pair: string;
  confluence: any;               // return object of analyzePairConfluence (subset used)
  reasonCode: T14Reason;
  equityFetched: number | null;  // live equity in account currency (USC)
  riskTargetUsd: number | null;  // $ target after 1% cap
  lotInputs: { multiplier?: number | null; stopDistPips?: number | null; structCeiling?: number | null; structCeilingLabel?: string | null; plannedRR?: number | null; rrGate?: string | null; gateRisk?: number | null; anchorRisk?: number | null; divergencePct?: number | null } ;
  guards: Partial<GuardBits>;
  dataQuality: { feedAgeSec?: number | null; http429?: boolean; staleFlag?: boolean };
  session: string;
  killZone: boolean;
  warmup: boolean;
  wouldBe: { entry?: number | null; sl?: number | null; tp?: Array<number | null> } | null;
  equityEvaluationSkipped?: boolean;
}

export function buildDecisionRecord(inp: DecisionRecordInput): any {
  const c = inp.confluence || {};
  const sb = c.scoreBreakdown || {};
  return {
    schema: T14_SCHEMA,
    ts_utc: inp.ts_utc,
    pair: inp.pair,
    score_breakdown: { trend: sb.trend ?? null, sweep: sb.sweep ?? null, session: sb.session ?? null, displacement: sb.displacement ?? null, risk: sb.risk ?? null, bonus: sb.bonus ?? null, total: sb.total ?? c.score ?? null },
    grade: c.confluenceGrade || "-",
    reason_code: inp.reasonCode,
    would_be: inp.wouldBe || { entry: c.entryPrice ?? null, sl: c.sl ?? null, tp: [c.tp1 ?? null, c.tp2 ?? null, c.tp3 ?? null] },
    equity_fetched: inp.equityFetched ?? null,
    risk_target_usd: inp.riskTargetUsd ?? null,
    lot_inputs: { multiplier: inp.lotInputs.multiplier ?? null, stop_dist_pips: inp.lotInputs.stopDistPips ?? null, lot: c.lotSize ?? null, cash_risk: c.cashRisk ?? null, sl_pips: c.slPips ?? null, struct_ceiling: inp.lotInputs.structCeiling ?? null, struct_ceiling_label: inp.lotInputs.structCeilingLabel ?? null, planned_rr: inp.lotInputs.plannedRR ?? null, rr_gate: inp.lotInputs.rrGate ?? null, gate_risk: inp.lotInputs.gateRisk ?? null, anchor_risk: inp.lotInputs.anchorRisk ?? null, divergence_pct: inp.lotInputs.divergencePct ?? null },
    guard_bitfield: guardBitfield(inp.guards),
    data_quality: { feed_age_sec: inp.dataQuality.feedAgeSec ?? null, http429: !!inp.dataQuality.http429, stale: !!inp.dataQuality.staleFlag },
    session: inp.session,
    kill_zone: inp.killZone,
    warmup: inp.warmup,
    direction: c.direction ?? null,
  };
}

// ── (iii) per-position MFE/MAE running fields ───────────────────────────────
export interface Excursion {
  pair: string;
  direction: "BUY" | "SELL";
  entry: number;
  sl: number;
  mfeR: number;   // max favourable excursion in R (>= 0)
  maeR: number;   // max adverse excursion in R (<= 0)
  bars: number;
  lastPrice: number | null;
  updatedIso: string;
}

export function initExcursion(pair: string, direction: "BUY" | "SELL", entry: number, sl: number, iso: string): Excursion {
  return { pair, direction, entry, sl, mfeR: 0, maeR: 0, bars: 0, lastPrice: null, updatedIso: iso };
}

/** update running MFE/MAE with one quote/bar (h,l). R = price distance / D. */
export function updateExcursion(e: Excursion, h: number, l: number, iso: string): Excursion {
  const D = Math.abs(e.entry - e.sl);
  if (!(D > 0)) return e;
  const sign = e.direction === "BUY" ? 1 : -1;
  const favPx = e.direction === "BUY" ? h : l;
  const advPx = e.direction === "BUY" ? l : h;
  const fav = (sign * (favPx - e.entry)) / D;
  const adv = (sign * (advPx - e.entry)) / D;
  return {
    ...e,
    mfeR: Math.max(e.mfeR, fav),
    maeR: Math.min(e.maeR, adv),
    bars: e.bars + 1,
    lastPrice: e.direction === "BUY" ? l : h,
    updatedIso: iso,
  };
}

export function finalizeExcursion(e: Excursion): { pair: string; mfeR: number; maeR: number; bars: number } {
  return { pair: e.pair, mfeR: Math.round(e.mfeR * 1000) / 1000, maeR: Math.round(e.maeR * 1000) / 1000, bars: e.bars };
}

// ── (iv) restart persistence: merge-loaded state ────────────────────────────
/** merge a persisted T14Counters doc into a fresh one so counters survive restarts. */
export function mergeT14Counters(fresh: T14Counters, loaded: any, bootIso: string): T14Counters {
  if (!loaded || loaded.schema !== T14_SCHEMA) {
    fresh.boots = 1; fresh.bootLog.push(bootIso);
    return fresh;
  }
  const out: T14Counters = JSON.parse(JSON.stringify(loaded));
  out.boots = (loaded.boots || 0) + 1;
  out.bootLog = [...(loaded.bootLog || []), bootIso].slice(-5);
  // never lose the original `since`
  out.since = loaded.since || fresh.since;
  if (!out.execBlock) out.execBlock = { count: 0, byReason: {}, last: null };
  if (!out.tpAmend) out.tpAmend = { attempts: 0, changed: 0, failures: 0, skippedBadSl: 0, last: null };
  return out;
}

// ── (v) tiny-stop flag (log-only) ───────────────────────────────────────────
/** GUARD 5 floors in PIPS per pair (EURUSD 16, GBPJPY 28, XAUUSD 1500 pts, XAGUSD 50 pts) */
export const T14_STOP_FLOOR_PIPS: Record<string, number> = { EURUSD: 16, GBPJPY: 28, XAUUSD: 1500, XAGUSD: 50 };
export function isTinyStop(pairKey: string, stopPips: number): boolean {
  const floor = T14_STOP_FLOOR_PIPS[pairKey];
  if (floor === undefined) return false;
  return stopPips > 0 && stopPips < floor;
}
export function flagTinyStop(c: T14Counters, pairKey: string, stopPips: number, iso: string, extra: any = {}): boolean {
  if (!isTinyStop(pairKey, stopPips)) return false;
  c.tinyStop.count++;
  c.tinyStop.byPair[pairKey] = (c.tinyStop.byPair[pairKey] || 0) + 1;
  c.tinyStop.last = { ts: iso, pair: pairKey, stop_pips: stopPips, ...extra };
  return true;
}
