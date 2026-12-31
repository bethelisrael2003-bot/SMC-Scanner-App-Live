/**
 * readAuth.ts — SEC-002 read-auth (SEC-H1) redaction helpers.
 *
 * Three read tiers for unauthenticated callers:
 *   · public  — uptime + aggregate counters only (no account ids, no row detail, no internals)
 *   · detail  — row-level trade/signal detail: admin-token required, otherwise redacted rows
 *   · admin   — full payload
 *
 * Pure functions (no I/O) so both the server and the test suite exercise the same code.
 */

/** Last-4 mask for account identifiers (SEC-002 H1 remediation: redact accountId). */
export function maskAccountId(id: unknown): string | null {
  const s = String(id ?? "").trim();
  if (!s) return null;
  return s.length <= 4 ? "****" : `****${s.slice(-4)}`;
}

/** Allow-list redaction for a trade row on unauthenticated reads: aggregates stay,
 *  identifiers/levels/broker refs go (positions with SL/TP = front-running, SEC-H1). */
export function redactTradeRow(t: any): any {
  if (!t || typeof t !== "object") return t;
  const ALLOW = [
    "id", "pair", "direction", "status", "grade", "session", "setupType",
    "timestamp", "closeTimestamp", "closedBy",
    "rrGained", "rawR", "dollarPnl", "realBrokerCashPnl", "dataQuality",
    "result", "outcome", "source", "broker",
  ];
  const out: any = {};
  for (const k of ALLOW) if (t[k] !== undefined) out[k] = t[k];
  if (out.id !== undefined) out.id = String(out.id).replace(/\d{4,}/g, "****");
  return out;
}

/** Redact a signal row on unauthenticated reads (entry/SL/TP levels stripped; shape kept). */
export function redactSignalRow(s: any): any {
  if (!s || typeof s !== "object") return s;
  const ALLOW = ["id", "pair", "direction", "grade", "timestamp", "expiresAt", "session", "passed", "outcome", "expired", "bonuses"];
  const out: any = {};
  for (const k of ALLOW) if (s[k] !== undefined) out[k] = s[k];
  if (out.id !== undefined) out.id = String(out.id).replace(/\d{4,}/g, "****");
  return out;
}

/** Public /api/health tier: uptime + aggregate counters only. */
export function publicHealthPayload(full: any): any {
  const t = full?.trades || {};
  const s = full?.signals || {};
  return {
    ok: true,
    timestamp: full?.timestamp,
    session: full?.session,
    public: true,
    trades: { total: t.total, open: t.open },
    signals: { total: s.total, active: s.active, expired: s.expired },
    telemetry: { boots: (full?.telemetry || {}).boots, schema: (full?.telemetry || {}).schema },
    marketDataCache: full?.marketDataCache,
    adminOnly: ["config", "signals.recent", "trades.openDetails", "gates", "telemetry(except boots/schema)", "build", "logs"],
  };
}

/** Redact the open-positions list for unauthenticated /api/broker/status callers:
 *  the existence/count may stay public, but entry/SL/TP levels and deal ids go. */
export function redactPositionRow(p: any): any {
  if (!p || typeof p !== "object") return p;
  const out: any = {};
  for (const k of ["pair", "instrument", "direction", "volume", "size", "upl", "floatingPnl", "status"]) {
    if (p[k] !== undefined) out[k] = p[k];
  }
  out.levelsRedacted = true;
  return out;
}

/** Minimal unauthenticated credentials-status shape: configured or not — nothing else. */
export function publicCredentialsStatus(creds: any): any {
  return {
    status: creds?.configured ? "CONFIGURED" : "MISSING_CREDENTIALS",
    message: creds?.configured
      ? "Broker credentials are configured (detail requires admin authentication)."
      : "Exness credentials not configured in environment variables.",
  };
}
