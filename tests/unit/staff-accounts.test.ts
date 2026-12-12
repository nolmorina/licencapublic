/**
 * Staff accounts end to end through the route handlers, against a throwaway PostgreSQL database
 * (tests/helpers/staff-db.ts). No Registry, no chain: the licence service is mocked, and only
 * the reads the office routes make are stubbed.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ensureTestDatabase, resetStaffTables, stubStaffEnv } from "../helpers/staff-db";
import { changeViaTwo, createViaTwo } from "../helpers/staff-actions";
import { client, enrol, signInAgain, tick, useStepClock, type Handler } from "../helpers/staff-routes";

vi.mock("@/lib/server/service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/server/service")>();
  return {
    ...real,
    listLicences: vi.fn(async (issuer: string) => [{ id: `licence-of-${issuer}`, issuer }]),
  };
});

const up = await ensureTestDatabase();
stubStaffEnv();

const { createAccount, findByUsername } = await import("@/lib/server/auth/accounts");
const { totpCode } = await import("@/lib/server/auth/crypto");
const { query, close } = await import("@/lib/server/db");
const session = await import("@/app/api/issuer/session/route");
const password = await import("@/app/api/issuer/session/password/route");
const setup = await import("@/app/api/issuer/session/totp/setup/route");
const code = await import("@/app/api/issuer/session/code/route");
const licences = await import("@/app/api/issuer/licences/route");
const staff = await import("@/app/api/issuer/staff/route");
const staffOne = await import("@/app/api/issuer/staff/[id]/route");
const auditRoute = await import("@/app/api/issuer/audit/route");

const H = (h: unknown) => h as Handler;

describe.skipIf(!up)("staff accounts (PostgreSQL)", () => {
  beforeAll(async () => {
    useStepClock();
    await resetStaffTables();
  });
  afterAll(async () => {
    await close();
  });

  it("unknown usernames and wrong passwords get the same answer, and both lock after 5 failures", async () => {
    const { initialPassword } = await createAccount({ username: "oik.locktest", displayName: "Lock Test", chamber: "oik", role: "officer" });
    const c = client();
    const attempt = (username: string, pw: string) => c.call(H(session.POST), "POST", "/api/issuer/session", { username, password: pw });
    const real: string[] = [];
    const ghost: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      real.push(String((await attempt("oik.locktest", "wrong-password-123")).json.error));
      ghost.push(String((await attempt("oik.nobody", "wrong-password-123")).json.error));
    }
    expect(real).toEqual(["invalid_credentials", "invalid_credentials", "invalid_credentials", "invalid_credentials", "locked"]);
    expect(ghost).toEqual(real);
    // Locked: even the right password is refused, and the answer does not say it was right.
    const right = await attempt("oik.locktest", initialPassword);
    expect(right.status).toBe(423);
    expect(right.json).toMatchObject({ error: "locked" });
    expect(Number(right.json.retryAfter)).toBeGreaterThan(0);
    expect(c.cookie).toBe("");
    // Audit: failures recorded; unknown names without a username (it could be a mistyped password).
    const rows = await query<{ username: string | null; outcome: string; details: Record<string, unknown> }>("SELECT username, outcome, details FROM staff_audit WHERE action = 'signin.password'");
    expect(rows.filter((r) => r.username === "oik.locktest")).toHaveLength(6);
    expect(rows.filter((r) => r.username === null).length).toBe(5);
    expect(JSON.stringify(rows)).not.toContain("wrong-password-123");
    expect(JSON.stringify(rows)).not.toContain("oik.nobody");
  });

  it("first sign-in: only the password change is possible, the policy holds, then enrolment, then the office", async () => {
    const { initialPassword } = await createAccount({ username: "oik.first", displayName: "First Sign-in", chamber: "oik", role: "officer" });
    const c = client();
    const first = await c.call(H(session.POST), "POST", "/api/issuer/session", { username: "OIK.First ", password: initialPassword });
    expect(first.json).toMatchObject({ stage: "password", account: { username: "oik.first", chamber: "oik", role: "officer" } });
    expect(c.cookie).toMatch(/^licenca_staff=[A-Za-z0-9_-]{43}$/);
    // Before the office: refused.
    expect((await c.call(H(licences.GET), "GET", "/api/issuer/licences")).status).toBe(401);
    expect((await c.call(H(setup.POST), "POST", "/api/issuer/session/totp/setup", {})).status).toBe(401);
    // Policy.
    const policy = async (next: string) => (await c.call(H(password.POST), "POST", "/api/issuer/session/password", { next })).json.fields;
    expect(await policy("short-pw")).toEqual(["too_short"]);
    expect(await policy("my-oik.first-password")).toEqual(["same_as_username"]);
    expect(await policy(initialPassword)).toEqual(["same_as_initial"]);
    const changed = await c.call(H(password.POST), "POST", "/api/issuer/session/password", { next: "a long and private sentence" });
    expect(changed.json.stage).toBe("enrol");
    // Enrolment: the same secret until confirmed; a wrong code is refused.
    const s1 = await c.call(H(setup.POST), "POST", "/api/issuer/session/totp/setup", {});
    const s2 = await c.call(H(setup.POST), "POST", "/api/issuer/session/totp/setup", {});
    expect(s1.json.secret).toBe(s2.json.secret);
    expect(String(s1.json.uri)).toContain("otpauth://totp/");
    expect(String(s1.json.qrDataUrl)).toMatch(/^data:image\/svg\+xml;base64,/);
    const confirm = await import("@/app/api/issuer/session/totp/confirm/route");
    expect((await c.call(H(confirm.POST), "POST", "/api/issuer/session/totp/confirm", { code: "000000" })).json.error).toBe("invalid_code");
    const done = await c.call(H(confirm.POST), "POST", "/api/issuer/session/totp/confirm", { code: totpCode(String(s1.json.secret)) });
    expect(done.json.stage).toBe("active");
    // The secret is stored encrypted, never in clear.
    const row = await findByUsername("oik.first");
    expect(row?.totp_secret).toMatch(/^v1\./);
    expect(row?.totp_secret).not.toContain(String(s1.json.secret));
    expect(row?.must_change_password).toBe(false);
    // The office answers now, for the account's own chamber only.
    const list = await c.call(H(licences.GET), "GET", "/api/issuer/licences");
    expect(list.status).toBe(200);
    expect(list.json.licences).toEqual([{ id: "licence-of-oik", issuer: "oik" }]);
    expect((await c.call(H(licences.GET), "GET", "/api/issuer/licences?issuer=omk")).json.error).toBe("forbidden");
  });

  it("later sign-ins need the code; a code cannot be used twice", async () => {
    const { initialPassword } = await createAccount({ username: "omk.replay", displayName: "Replay", chamber: "omk", role: "registrar" });
    const { password: pw, secret } = await enrol("omk.replay", initialPassword);
    tick();
    const c = client();
    expect((await c.call(H(session.POST), "POST", "/api/issuer/session", { username: "omk.replay", password: pw })).json.stage).toBe("code");
    const used = totpCode(secret);
    expect((await c.call(H(code.POST), "POST", "/api/issuer/session/code", { code: used })).json.stage).toBe("active");
    const c2 = client();
    await c2.call(H(session.POST), "POST", "/api/issuer/session", { username: "omk.replay", password: pw });
    // Refused as "already used" (wait for the next code), which counts towards no lock.
    const replay = await c2.call(H(code.POST), "POST", "/api/issuer/session/code", { code: used });
    expect(replay.status).toBe(401);
    expect(replay.json.error).toBe("code_used");
    expect((await query<{ n: number }>("SELECT code_failed_attempts AS n FROM staff_accounts WHERE username = 'omk.replay'"))[0].n).toBe(0);
    // The code step is the only thing a password alone opens.
    expect((await c2.call(H(licences.GET), "GET", "/api/issuer/licences")).status).toBe(401);
  });

  it("sessions: idle 30 minutes or past 8 hours ends them; sign-out deletes them server-side", async () => {
    const { initialPassword } = await createAccount({ username: "oik.idle", displayName: "Idle", chamber: "oik", role: "officer" });
    const { client: c, password: pw, secret } = await enrol("oik.idle", initialPassword);
    expect((await c.call(H(licences.GET), "GET", "/api/issuer/licences")).status).toBe(200);
    await query("UPDATE staff_sessions SET last_seen_at = now() - interval '31 minutes' WHERE account_id = (SELECT id FROM staff_accounts WHERE username = 'oik.idle')");
    expect((await c.call(H(licences.GET), "GET", "/api/issuer/licences")).status).toBe(401);
    const c2 = await signInAgain("oik.idle", pw, secret);
    await query("UPDATE staff_sessions SET expires_at = now() - interval '1 second' WHERE account_id = (SELECT id FROM staff_accounts WHERE username = 'oik.idle')");
    expect((await c2.call(H(licences.GET), "GET", "/api/issuer/licences")).status).toBe(401);
    const c3 = await signInAgain("oik.idle", pw, secret);
    const cookie = c3.cookie;
    await c3.call(H(session.DELETE), "DELETE", "/api/issuer/session");
    expect(c3.cookie).toBe("");
    const replayed = client();
    replayed.cookie = cookie;
    expect((await replayed.call(H(licences.GET), "GET", "/api/issuer/licences")).status).toBe(401);
    expect((await query("SELECT 1 FROM staff_sessions WHERE account_id = (SELECT id FROM staff_accounts WHERE username = 'oik.idle')")).length).toBe(0);
  });

  it("admin: manages its own chamber's accounts only; disabling or resetting ends the account's sessions", async () => {
    const admin = await createAccount({ username: "oik.boss", displayName: "Admin", chamber: "oik", role: "admin" });
    const boss = await enrol("oik.boss", admin.initialPassword);
    const a = boss.client;
    const admin2 = await createAccount({ username: "oik.boss2", displayName: "Admin 2", chamber: "oik", role: "admin" });
    const boss2 = await enrol("oik.boss2", admin2.initialPassword);
    const A = { client: a, secret: boss.secret };
    const B = { client: boss2.client, secret: boss2.secret };
    const other = await createAccount({ username: "omk.someone", displayName: "Other Chamber", chamber: "omk", role: "officer" });
    const target = await createAccount({ username: "oik.target", displayName: "Target", chamber: "oik", role: "officer" });
    const { client: t } = await enrol("oik.target", target.initialPassword);

    // An admin has no licence work.
    expect((await a.call(H(licences.GET), "GET", "/api/issuer/licences")).json.error).toBe("forbidden");
    // Only its chamber's accounts are listed or touched.
    const list = await a.call(H(staff.GET), "GET", "/api/issuer/staff");
    const names = (list.json.accounts as { username: string }[]).map((x) => x.username);
    expect(names).toContain("oik.target");
    expect(names).not.toContain("omk.someone");
    expect(list.json.actions).toEqual([]);
    expect((await a.call(H(staffOne.POST), "POST", `/api/issuer/staff/${other.account.id}`, { action: "disable" }, { id: other.account.id })).status).toBe(404);
    expect((await a.call(H(staffOne.POST), "POST", `/api/issuer/staff/${admin.account.id}`, { action: "disable" }, { id: admin.account.id })).json.error).toBe("own_account");
    // Create: username must carry the chamber; proposed by one admin (part 1 of the password), approved by another (part 2).
    expect((await a.call(H(staff.POST), "POST", "/api/issuer/staff", { username: "omk.sneaky", displayName: "X", role: "officer" })).json.fields).toEqual(["username"]);
    const created = await createViaTwo(A, B, { username: "oik.new", displayName: "New Officer", role: "officer" });
    expect(String(created.initialPassword)).toMatch(/^[\w]{5}(-[\w]{5}){3}$/);
    expect(created.part1).toMatch(/^\w{5}-\w{5}$/);
    expect(created.part2).toMatch(/^\w{5}-\w{5}$/);
    expect((await a.call(H(staff.POST), "POST", "/api/issuer/staff", { username: "oik.new", displayName: "Again", role: "officer" })).json.error).toBe("username_taken");

    // Disable: one admin, at once; the target's session ends and it cannot sign in.
    expect((await t.call(H(licences.GET), "GET", "/api/issuer/licences")).status).toBe(200);
    await a.call(H(staffOne.POST), "POST", `/api/issuer/staff/${target.account.id}`, { action: "disable" }, { id: target.account.id });
    expect((await t.call(H(licences.GET), "GET", "/api/issuer/licences")).status).toBe(401);
    // Enable, then reset the password (two admins each): a new initial password; two-factor is cleared.
    await changeViaTwo(A, B, target.account.id, { action: "enable" });
    const reset = await changeViaTwo(B, A, target.account.id, { action: "reset_password" });
    const fresh = await enrol("oik.target", String(reset.initialPassword));
    expect(fresh.secret).toBeTruthy();
    // Reset two-factor ends that new session too.
    await changeViaTwo(A, B, target.account.id, { action: "reset_totp" });
    expect((await fresh.client.call(H(licences.GET), "GET", "/api/issuer/licences")).status).toBe(401);
    const again = client();
    expect((await again.call(H(session.POST), "POST", "/api/issuer/session", { username: "oik.target", password: fresh.password })).json.stage).toBe("enrol");

    // The audit log: admin of oik sees oik entries only, newest first; no password or secret in it.
    const log = await a.call(H(auditRoute.GET), "GET", "/api/issuer/audit?page=1");
    const entries = log.json.entries as { chamber: string; action: string; at: string }[];
    expect(entries.length).toBeGreaterThan(5);
    expect(entries.every((e) => e.chamber === "oik")).toBe(true);
    expect(entries.map((e) => e.action)).toEqual(expect.arrayContaining(["staff.propose", "staff.create", "staff.disable", "staff.enable", "staff.reset_password", "staff.reset_totp", "totp.enrol", "password.change", "signin"]));
    const all = JSON.stringify(await query("SELECT * FROM staff_audit")) + JSON.stringify(await query("SELECT * FROM staff_account_actions"));
    for (const secret of [admin.initialPassword, target.initialPassword, String(created.initialPassword), String(reset.initialPassword), String(created.part1), String(created.part2), String(reset.part1), String(reset.part2), fresh.password, fresh.secret])
      expect(all).not.toContain(secret);
  });

  it("a client is limited to 20 sign-in attempts per window, whatever the usernames", async () => {
    const c = client();
    const statuses: number[] = [];
    for (let i = 0; i < 21; i += 1)
      statuses.push((await c.call(H(session.POST), "POST", "/api/issuer/session", { username: `oik.spray${i}`, password: "wrong-password-123" })).status);
    expect(statuses.slice(0, 20).every((s) => s === 401)).toBe(true);
    expect(statuses[20]).toBe(429);
  });

  it("officers cannot read the audit log or manage accounts; only admins read the audit log", async () => {
    const o = await createAccount({ username: "omk.officer9", displayName: "O", chamber: "omk", role: "officer" });
    const r = await createAccount({ username: "omk.reg9", displayName: "R", chamber: "omk", role: "registrar" });
    const { client: oc } = await enrol("omk.officer9", o.initialPassword);
    const { client: rc } = await enrol("omk.reg9", r.initialPassword);
    expect((await oc.call(H(auditRoute.GET), "GET", "/api/issuer/audit")).status).toBe(403);
    expect((await oc.call(H(staff.GET), "GET", "/api/issuer/staff")).status).toBe(403);
    expect((await rc.call(H(auditRoute.GET), "GET", "/api/issuer/audit")).status).toBe(403);
    expect((await rc.call(H(staff.GET), "GET", "/api/issuer/staff")).status).toBe(403);
  });
});
