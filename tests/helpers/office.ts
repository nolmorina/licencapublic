/**
 * How tests reach the Chamber office API (/api/issuer/*): as the "system" actor, with
 * SERVICE_TOKEN. The office has no interactive sign-in for tests: set SERVICE_TOKEN (at least 32
 * random characters) in .env, restart the app, and run the tests on the same machine (the token is
 * accepted from a loopback Host only).
 *
 *   const res = await officeFetch(`/api/issuer/licences?issuer=oik`);
 *   const res = await officeFetch(`/api/issuer/licences/${id}/events?issuer=oik`, { method: "POST", body });
 *
 * Every office request must name its chamber: `?issuer=` on the URL, or `issuer` in an issue body
 * (and the same issuer in every row of a batch).
 */
export const OFFICE_APP = (process.env.TEST_APP_URL ?? "http://localhost:23000").replace(/\/+$/, "");

export class OfficeTokenMissing extends Error {
  constructor() {
    super(
      "SERVICE_TOKEN is not set (or shorter than 32 characters). Tests that write go through the Chamber office API as the " +
      "\"system\" actor: put SERVICE_TOKEN=<random, e.g. `openssl rand -hex 32`> in .env, restart the app (npm run dev), " +
      "and run the tests on the same machine.",
    );
    this.name = "OfficeTokenMissing";
  }
}

export function serviceToken(): string {
  const token = process.env.SERVICE_TOKEN ?? "";
  if (token.length < 32) throw new OfficeTokenMissing();
  return token;
}

/** Headers for an office request as the system actor. */
export function officeHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${serviceToken()}`, ...extra };
}

/** fetch() against the running app's office API as the system actor. `path` starts with /api/issuer. */
export async function officeFetch(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Response> {
  const res = await fetch(`${OFFICE_APP}${path}`, {
    method: init.method ?? "GET",
    cache: "no-store",
    headers: officeHeaders({ ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}), ...init.headers }),
    body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body),
  });
  if (res.status === 401) {
    const body = await res.clone().json().catch(() => null) as { error?: string } | null;
    if (body?.error === "unauthorised")
      throw new Error("The app refused SERVICE_TOKEN: it is not set in the app's .env, differs from the tests' value, or the app was not restarted after setting it.");
  }
  return res;
}
