/**
 * Drives the office's route handlers in-process (no server): builds Requests with a loopback Host
 * and a cookie jar, and walks a staff account through its sign-in. For the unit tests that run
 * against the throwaway database of ./staff-db.
 */
import { totpCode } from "@/lib/server/auth/crypto";

export type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;

export interface Client {
  cookie: string;
  call: (handler: Handler, method: string, path: string, body?: unknown, params?: Record<string, string>, headers?: Record<string, string>) => Promise<{ status: number; json: Record<string, unknown>; text: string }>;
}

let clients = 0;

/** A browser: its own cookie jar and its own client address (X-Forwarded-For), as the per-client limit sees it. */
export function client(): Client {
  clients += 1;
  const address = `10.0.${Math.floor(clients / 250)}.${clients % 250}`;
  const c: Client = {
    cookie: "",
    async call(handler, method, path, body, params = {}, headers = {}) {
      const request = new Request(`http://localhost:3000${path}`, {
        method,
        headers: {
          host: "localhost:3000",
          "x-forwarded-for": address,
          ...(c.cookie ? { cookie: c.cookie } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const res = await handler(request, { params: Promise.resolve(params) });
      for (const set of res.headers.getSetCookie()) {
        const [pair] = set.split(";");
        if (pair.startsWith("licenca_staff=")) c.cookie = pair === "licenca_staff=" ? "" : pair;
      }
      const text = await res.text();
      let json: Record<string, unknown> = {};
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        json = {};
      }
      return { status: res.status, json, text };
    },
  };
  return c;
}

/** The NDJSON lines of a streamed answer. */
export const lines = (text: string) => text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, unknown>);

const routes = async () => ({
  session: await import("@/app/api/issuer/session/route"),
  password: await import("@/app/api/issuer/session/password/route"),
  setup: await import("@/app/api/issuer/session/totp/setup/route"),
  confirm: await import("@/app/api/issuer/session/totp/confirm/route"),
  code: await import("@/app/api/issuer/session/code/route"),
});

/**
 * The tests' clock: Date.now() moved forward by whole 30-second steps, so each code a test uses
 * is a fresh one (a used step is refused, as it must be). Call `useStepClock()` in beforeAll.
 */
let offset = 0;
export function useStepClock(): void {
  const real = Date.now.bind(Date);
  Date.now = () => real() + offset;
}
export function tick(steps = 1): void {
  offset += steps * 30_000;
}

export interface Enrolled { client: Client; password: string; secret: string }

/**
 * First sign-in of an account created with `initialPassword`: password change, enrolment. Returns
 * the signed-in client, the new password and the TOTP secret.
 */
export async function enrol(username: string, initialPassword: string, newPassword = `${username}-Pass-${Math.random().toString(36).slice(2)}!`.replace(username, "x")): Promise<Enrolled> {
  const r = await routes();
  const c = client();
  const signIn = await c.call(r.session.POST as Handler, "POST", "/api/issuer/session", { username, password: initialPassword });
  if (signIn.json.stage !== "password") throw new Error(`expected the password stage, got ${signIn.status} ${signIn.text}`);
  const changed = await c.call(r.password.POST as Handler, "POST", "/api/issuer/session/password", { next: newPassword });
  if (changed.json.stage !== "enrol") throw new Error(`expected the enrol stage, got ${changed.status} ${changed.text}`);
  const setup = await c.call(r.setup.POST as Handler, "POST", "/api/issuer/session/totp/setup", {});
  const secret = setup.json.secret as string;
  const done = await c.call(r.confirm.POST as Handler, "POST", "/api/issuer/session/totp/confirm", { code: totpCode(secret, Date.now()) });
  if (done.json.stage !== "active") throw new Error(`enrolment failed: ${done.status} ${done.text}`);
  return { client: c, password: newPassword, secret };
}

/** A later sign-in: password, then the code of the next step (the clock moves on one step first). */
export async function signInAgain(username: string, password: string, secret: string): Promise<Client> {
  tick();
  const r = await routes();
  const c = client();
  const first = await c.call(r.session.POST as Handler, "POST", "/api/issuer/session", { username, password });
  if (first.json.stage !== "code") throw new Error(`expected the code stage, got ${first.status} ${first.text}`);
  const second = await c.call(r.code.POST as Handler, "POST", "/api/issuer/session/code", { code: totpCode(secret, Date.now()) });
  if (second.json.stage !== "active") throw new Error(`code refused: ${second.status} ${second.text}`);
  return c;
}
