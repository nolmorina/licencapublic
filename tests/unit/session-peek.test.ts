/**
 * The office session's PEEK (GET /api/issuer/session?peek=1; sessions.ts peekSession): how long a
 * session has left, read WITHOUT renewing it, for the warning before it ends (audit 2026-11-28,
 * finding 5). Against the throwaway database of tests/helpers/staff-db.ts; no Registry, no chain.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureTestDatabase, resetStaffTables, stubStaffEnv } from "../helpers/staff-db";
import { client, enrol, useStepClock, type Client, type Handler } from "../helpers/staff-routes";

const up = await ensureTestDatabase();
stubStaffEnv();

const { createAccount } = await import("@/lib/server/auth/accounts");
const { ABSOLUTE_SECONDS, IDLE_SECONDS, PRE_AUTH_SECONDS } = await import("@/lib/server/auth/sessions");
const { query, close } = await import("@/lib/server/db");
const session = await import("@/app/api/issuer/session/route");

const H = (h: unknown) => h as Handler;
const peek = (c: Client, headers?: Record<string, string>) => c.call(H(session.GET), "GET", "/api/issuer/session?peek=1", undefined, {}, headers);
const read = (c: Client) => c.call(H(session.GET), "GET", "/api/issuer/session");

/** The session row of an account: its last renewal and absolute end, as epoch seconds. */
async function row(username: string): Promise<{ lastSeen: number; expires: number } | null> {
  const rows = await query<{ last_seen: string; expires: string }>(
    `SELECT extract(epoch FROM s.last_seen_at)::text AS last_seen, extract(epoch FROM s.expires_at)::text AS expires
       FROM staff_sessions s JOIN staff_accounts a ON a.id = s.account_id WHERE a.username = $1`,
    [username],
  );
  return rows[0] ? { lastSeen: Number(rows[0].last_seen), expires: Number(rows[0].expires) } : null;
}

const age = (username: string, column: "last_seen_at" | "expires_at", interval: string) =>
  query(`UPDATE staff_sessions SET ${column} = ${column} - $2::interval WHERE account_id = (SELECT id FROM staff_accounts WHERE username = $1)`, [username, interval]);

async function signedIn(username: string): Promise<Client> {
  const { initialPassword } = await createAccount({ username, displayName: username, chamber: "oik", role: "officer" });
  return (await enrol(username, initialPassword)).client;
}

describe.skipIf(!up)("session peek (PostgreSQL)", () => {
  beforeAll(async () => {
    useStepClock();
    await resetStaffTables();
  });
  afterAll(async () => {
    await close();
  });

  it("reports the idle and absolute seconds left, and whose session it is, and nothing more", async () => {
    const c = await signedIn("oik.peek1");
    await age("oik.peek1", "last_seen_at", "10 minutes");
    await age("oik.peek1", "expires_at", "1 hour");
    const r = await peek(c);
    expect(r.status).toBe(200);
    expect(Object.keys(r.json).sort()).toEqual(["absoluteSeconds", "idleSeconds", "stage", "username"]);
    expect(r.json.stage).toBe("active");
    expect(r.json.username).toBe("oik.peek1");
    const idle = r.json.idleSeconds as number;
    const absolute = r.json.absoluteSeconds as number;
    expect(Number.isInteger(idle) && Number.isInteger(absolute)).toBe(true);
    expect(idle).toBeGreaterThan(IDLE_SECONDS - 10 * 60 - 5);
    expect(idle).toBeLessThanOrEqual(IDLE_SECONDS - 10 * 60);
    expect(absolute).toBeGreaterThan(ABSOLUTE_SECONDS - 3600 - 5);
    expect(absolute).toBeLessThanOrEqual(ABSOLUTE_SECONDS - 3600);
  });

  it("never moves last_seen_at, however stale, and changes no row", async () => {
    const c = await signedIn("oik.peek2");
    await age("oik.peek2", "last_seen_at", "5 minutes");
    const before = await row("oik.peek2");
    for (let i = 0; i < 3; i += 1) expect((await peek(c)).json.stage).toBe("active");
    expect(await row("oik.peek2")).toEqual(before);
    expect(c.cookie).not.toBe(""); // no Set-Cookie either way
  });

  it("a normal read renews once last_seen_at is more than 60 s old, and not before", async () => {
    const c = await signedIn("oik.peek3");
    await age("oik.peek3", "last_seen_at", "30 seconds");
    const fresh = await row("oik.peek3");
    expect((await read(c)).json.stage).toBe("active");
    expect(await row("oik.peek3")).toEqual(fresh);
    await age("oik.peek3", "last_seen_at", "2 minutes");
    const stale = await row("oik.peek3");
    expect((await read(c)).json.stage).toBe("active");
    const after = await row("oik.peek3");
    expect(after!.lastSeen).toBeGreaterThan(stale!.lastSeen + 100);
    expect(after!.expires).toBe(stale!.expires); // the absolute end never moves
    // ... and the peek then sees the full 30 minutes again.
    const idle = (await peek(c)).json.idleSeconds as number;
    expect(idle).toBeGreaterThan(IDLE_SECONDS - 5);
  });

  it("an idle-expired session: no session, and the row is deleted", async () => {
    const c = await signedIn("oik.peek4");
    await age("oik.peek4", "last_seen_at", "31 minutes");
    const r = await peek(c);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ stage: "signed_out" });
    expect(await row("oik.peek4")).toBeNull();
  });

  it("an absolutely expired session: no session, and the row is deleted", async () => {
    const c = await signedIn("oik.peek5");
    await age("oik.peek5", "expires_at", `${ABSOLUTE_SECONDS + 1} seconds`);
    expect((await peek(c)).json).toEqual({ stage: "signed_out" });
    expect(await row("oik.peek5")).toBeNull();
  });

  it("a sign-in step: its stage and the seconds left of its 10 minutes, no idle time", async () => {
    const { initialPassword } = await createAccount({ username: "oik.peek6", displayName: "Peek Six", chamber: "oik", role: "officer" });
    const c = client();
    expect((await c.call(H(session.POST), "POST", "/api/issuer/session", { username: "oik.peek6", password: initialPassword })).json.stage).toBe("password");
    const r = await peek(c);
    expect(r.json.stage).toBe("password");
    expect(r.json.idleSeconds).toBeUndefined();
    expect(r.json.absoluteSeconds as number).toBeGreaterThan(PRE_AUTH_SECONDS - 5);
    expect(r.json.absoluteSeconds as number).toBeLessThanOrEqual(PRE_AUTH_SECONDS);
  });

  it("without a cookie, or with an unknown one: only { stage: signed_out }; no session is created", async () => {
    const before = (await query<{ n: string }>("SELECT count(*)::text AS n FROM staff_sessions"))[0].n;
    expect((await peek(client())).json).toEqual({ stage: "signed_out" });
    const stranger = client();
    stranger.cookie = `licenca_staff=${"A".repeat(43)}`;
    expect((await peek(stranger)).json).toEqual({ stage: "signed_out" });
    expect((await query<{ n: string }>("SELECT count(*)::text AS n FROM staff_sessions"))[0].n).toBe(before);
  });

  it("keeps the foreign-caller guard: another Host is refused before the session is read", async () => {
    const c = await signedIn("oik.peek7");
    const r = await peek(c, { host: "evil.example" });
    expect(r.status).toBe(403);
    expect(r.json.username).toBeUndefined();
  });
});
