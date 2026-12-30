/**
 * C-V1 (REV-002): auto-trading state resolution — pure, unit-testable.
 *
 * Precedence (highest first):
 *   1. mongo  — persisted runtime state (authoritative; survives restarts/redeploys)
 *   2. file   — auto_trading_state.json in the repo (SEED ONLY, used when no mongo record exists)
 *   3. env    — AUTO_TRADING_DEFAULT
 *   4. config — trading_config.json autoTradingEnabled fallback
 *
 * Rationale: a committed seed file must never silently re-assert a stale value
 * over a later runtime toggle. Once the runtime writes a record to Mongo, that
 * record wins on every subsequent boot.
 */

export type AutoStateSource = "mongo" | "file" | "env" | "config";

export interface AutoStateInputs {
  mongoRecord: { enabled: boolean; updatedAt?: string } | null;
  envDefault: string | undefined;          // raw env value, e.g. "true" / "false" / undefined
  fileState: { enabled: boolean } | null;  // parsed auto_trading_state.json, null if absent/unreadable
  configFallback: boolean;
}

export interface AutoStateResolution {
  enabled: boolean;
  source: AutoStateSource;
  detail: string;   // human-readable, for the loud boot log line
}

export function resolveAutoTradingState(i: AutoStateInputs): AutoStateResolution {
  if (i.mongoRecord && typeof i.mongoRecord.enabled === "boolean") {
    return {
      enabled: i.mongoRecord.enabled,
      source: "mongo",
      detail: `mongo runtime record${i.mongoRecord.updatedAt ? ` (updatedAt ${i.mongoRecord.updatedAt})` : ""}`,
    };
  }
  if (i.fileState && typeof i.fileState.enabled === "boolean") {
    return { enabled: i.fileState.enabled, source: "file", detail: "auto_trading_state.json seed (no mongo record yet)" };
  }
  if (i.envDefault !== undefined) {
    return { enabled: i.envDefault === "true", source: "env", detail: "AUTO_TRADING_DEFAULT" };
  }
  return { enabled: i.configFallback, source: "config", detail: "trading_config.json fallback" };
}

/** The single loud boot log line demanded by C-V1 (names source AND value). */
export function formatBootLog(r: AutoStateResolution): string {
  return `[AUTO-TRADING] Startup state: ${r.enabled ? "ON" : "OFF"} (source: ${r.source} — ${r.detail})`;
}


/**
 * F1 (REV-005): boot-window gate — orders may only execute once the authoritative
 * state has been resolved (Mongo re-check after DB connect). At module load the
 * server starts with autoTradingEnabled=false + autoStateResolved=false, so no
 * early background cycle can act on a stale pre-DB seed value.
 */
export const BOOT_DEFAULT_ENABLED = false;
export function canExecuteOrders(state: { resolved: boolean; enabled: boolean }): boolean {
  return state.resolved === true && state.enabled === true;
}
