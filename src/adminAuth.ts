// Admin secret handling for the app.
// The secret is typed once on the device and kept in localStorage. It is NEVER baked into the
// JS bundle (the bundle is public). Backend endpoints that move money or expose account data
// require it as an `x-admin-secret` header.
const KEY = "apex_admin_secret";

export function getAdminSecret(): string {
  try { return localStorage.getItem(KEY) || ""; } catch { return ""; }
}

export function setAdminSecret(secret: string): void {
  try { localStorage.setItem(KEY, secret.trim()); } catch { /* storage unavailable */ }
}

export function clearAdminSecret(): void {
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
}

/** Ask for the secret if we don't have one yet. Returns "" if the user cancels. */
export function ensureAdminSecret(): string {
  let secret = getAdminSecret();
  if (!secret && typeof window !== "undefined") {
    secret = (window.prompt("Enter admin secret to control trading:") || "").trim();
    if (secret) setAdminSecret(secret);
  }
  return secret;
}

export function adminHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const secret = getAdminSecret();
  return secret ? { ...extra, "x-admin-secret": secret } : { ...extra };
}

/** fetch() that adds the admin header, prompts once if none is saved, and clears a rejected secret. */
export async function adminFetch(url: string, init: RequestInit = {}, promptIfMissing = true): Promise<Response> {
  if (promptIfMissing) ensureAdminSecret();
  const res = await fetch(url, {
    ...init,
    headers: adminHeaders((init.headers as Record<string, string>) || {}),
  });
  if (res.status === 401) clearAdminSecret(); // wrong/expired secret: ask again next time
  return res;
}
