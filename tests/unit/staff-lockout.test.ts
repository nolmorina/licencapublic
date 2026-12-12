/**
 * The two locks of a staff account and the per-purpose replay protection of authenticator codes,
 * against the throwaway database (licenca_test). The licence service is MOCKED: no Registry or
 * chain is touched.
 *
 *  - Wrong passwords (anyone on the network can send them; usernames are predictable) lock only new
 *    password sign-ins. A registrar who is already signed in still approves.
 *  - Wrong authenticator codes still lock: the code step of a sign-in and every approval.
 *  - The code that signed a session in may approve once in the same 30-second step; no code
 *    approves twice, and a code that approved never signs in. "Already used" answers `code_used`
 *    and counts towards no lock.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ensureTestDatabase, resetStaffTables, stubStaffEnv } from "../helpers/staff-db";
import { client, enrol, lines, signInAgain, tick, useStepClock, type Client, type Handler } from "../helpers/staff-routes";

const licenceId = (n: number) => `urn:tar:eip155.31337:${(0x7000 + n).toString(16).padStart(40, "0")}`;

/** What the (mocked) withdrawal saw in the audit log when it was called. */
const seen = vi.hoisted(() => ({ retiredBeforeWrite: null as boolean | null }));

vi.mock("@/lib/server/service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/server/service")>();
  const licence = (id: string) => ({
    id, version: 2, issuer: "oik",
    data: { licenceNumber: `OIK-${id.slice(-6)}`, holderName: "Test Holder", status: "active", event: { type: "issued", date: "2026-01-01T00:00:00Z" } },
  });
  return {
    ...real,
    readLicence: vi.fn(async (id: string) => licence(id)),
    officeRecord: vi.fn(async (id: string) => ({ id, issuer: "oik", licence: { ...licence(id), withdrawal: null }, withdrawal: null, erased: null })),
    withdrawLicence: vi.fn(async (id: string) => {
      const { query: q } = await import("@/lib/server/db");
      const rows = await q("SELECT 1 FROM staff_audit WHERE action = 'licence.retire_number' AND licence_id = $1 AND outcome = 'success'", [id]);
      seen.retiredBeforeWrite = rows.length > 0;
      return { id: `urn:tar:eip155.31337:${"9c".repeat(20)}`, version: 1, issuer: "oik", licence: id, data: {}, checksum: `0x${"cd".repeat(32)}`, contract: "0x" };
    }),
    recordEvent: vi.fn(async (id: string) => ({
      id, version: 3, issuer: "oik", data: { ...licence(id).data, status: "revoked" }, checksum: `0x${"ab".repeat(32)}`, contract: "0x",
    })),
  };
});

const up = await ensureTestDatabase();
stubStaffEnv();

const { createAccount } = await import("@/lib/server/auth/accounts");
const { licenceNumberRetired } = await import("@/lib/server/auth/audit");
const { totpCode } = await import("@/lib/server/auth/crypto");
const { query, close } = await import("@/lib/server/db");
const session = await import("@/app/api/issuer/session/route");
const code = await import("@/app/api/issuer/session/code/route");
const proposals = await import("@/app/api/issuer/licences/[id]/proposals/route");
const approve = await import("@/app/api/issuer/pending/[id]/approve/route");

const H = (h: unknown) => h as Handler;
type Who = { client: Client; secret: string; password: string };

describe.skipIf(!up)("staff lockout: password lock and code lock (PostgreSQL, service mocked)", () => {
  let reg1: Who, reg2: Who, reg3: Who;
  let serial = 1;

  beforeAll(async () => {
    useStepClock();
    await resetStaffTables();
    const make = async (username: string) => {
      const { initialPassword } = await createAccount({ username, displayName: username.toUpperCase(), chamber: "oik", role: "registrar" });
      const e = await enrol(username, initialPassword);
      return { client: e.client, secret: e.secret, password: e.password };
    };
    reg1 = await make("oik.registrar1");
    reg2 = await make("oik.registrar2");
    reg3 = await make("oik.registrar3");
  });
  afterAll(async () => {
    await close();
  });

  const propose = async (who: Who) => {
    const id = licenceId(serial++);
    const res = await who.client.call(H(proposals.POST), "POST", `/api/issuer/licences/${id}/proposals`, { kind: "revoke", reason: "administrative" }, { id });
    expect(res.status).toBe(201);
    return (res.json.action as { id: string }).id;
  };
  const approveWith = (who: Who, pid: string, value: string) =>
    who.client.call(H(approve.POST), "POST", `/api/issuer/pending/${pid}/approve`, { code: value }, { id: pid });
  const signIn = (c: Client, username: string, password: string) => c.call(H(session.POST), "POST", "/api/issuer/session", { username, password });
  const counters = async (username: string) =>
    (await query<{ p: number; c: number }>("SELECT failed_attempts AS p, code_failed_attempts AS c FROM staff_accounts WHERE username = $1", [username]))[0];

  it("strangers lock a registrar's password sign-in; the registrar's open session still approves", async () => {
    tick();
    const pid = await propose(reg1);
    // Somebody on the network who only knows the (predictable) username, from ever-new addresses.
    const answers: string[] = [];
    for (let i = 0; i < 6; i += 1) answers.push(String((await signIn(client(), "oik.registrar2", "not-the-password-123")).json.error));
    expect(answers.slice(0, 4)).toEqual(["invalid_credentials", "invalid_credentials", "invalid_credentials", "invalid_credentials"]);
    expect(answers.slice(4)).toEqual(["locked", "locked"]);
    // Password sign-in is locked, even with the right password.
    const right = await signIn(client(), "oik.registrar2", reg2.password);
    expect(right.status).toBe(423);
    // The session already signed in is not: its approval goes through.
    tick();
    const ok = await approveWith(reg2, pid, totpCode(reg2.secret));
    expect(ok.status).toBe(200);
    expect(lines(ok.text).at(-1)).toMatchObject({ type: "done" });
    expect((await counters("oik.registrar2")).c).toBe(0);
  });

  it("guessing approval codes still locks the account's codes, and signs that session out", async () => {
    tick();
    const pid = await propose(reg1);
    const wrong = (value: string) => approveWith(reg3, pid, value);
    const good = totpCode(reg3.secret);
    const bad = good === "000000" ? "111111" : "000000";
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) statuses.push((await wrong(bad)).status);
    expect(statuses).toEqual([401, 401, 401, 401, 423]);
    expect((await counters("oik.registrar3")).c).toBe(5);
    expect(reg3.client.cookie).toBe(""); // signed out
    // A new sign-in passes the password (that lock is untouched) and stops at the code step.
    tick();
    const c = client();
    expect((await signIn(c, "oik.registrar3", reg3.password)).json.stage).toBe("code");
    const locked = await c.call(H(code.POST), "POST", "/api/issuer/session/code", { code: totpCode(reg3.secret) });
    expect(locked.status).toBe(423);
    expect((await counters("oik.registrar3")).p).toBe(0);
  });

  it("the code that signed in approves once in the same step; never a second approval; then it never signs in", async () => {
    await query("UPDATE staff_accounts SET failed_attempts = 0, locked_until = NULL WHERE username = 'oik.registrar2'");
    const first = await propose(reg1);
    const second = await propose(reg1);
    // signInAgain moves to a fresh step and signs in with that step's code.
    const c = await signInAgain("oik.registrar2", reg2.password, reg2.secret);
    const who: Who = { ...reg2, client: c };
    const now = totpCode(reg2.secret); // the very code that just signed in, same 30 seconds
    const ok = await approveWith(who, first, now);
    expect(ok.status).toBe(200);
    expect(lines(ok.text).at(-1)).toMatchObject({ type: "done" });
    // The same code for another approval: refused as already used, without counting as a guess.
    const again = await approveWith(who, second, now);
    expect(again.status).toBe(401);
    expect(again.json.error).toBe("code_used");
    expect((await counters("oik.registrar2")).c).toBe(0);
    const audited = await query<{ n: string }>("SELECT count(*) AS n FROM staff_audit WHERE action = 'proposal.approve' AND details->>'error' = 'code_used'");
    expect(Number(audited[0].n)).toBe(1);
    // Nor does a code that approved sign anyone in.
    const other = client();
    expect((await signIn(other, "oik.registrar2", reg2.password)).json.stage).toBe("code");
    expect((await other.call(H(code.POST), "POST", "/api/issuer/session/code", { code: now })).json.error).toBe("code_used");
    // The next step's code approves.
    tick();
    const later = await approveWith(who, second, totpCode(reg2.secret));
    expect(later.status).toBe(200);
  });

  it("an approved withdrawal retires the licence number BEFORE the withdrawal is written", async () => {
    tick();
    const id = licenceId(serial++);
    const res = await reg1.client.call(H(proposals.POST), "POST", `/api/issuer/licences/${id}/proposals`, { kind: "withdraw", category: "court_order" }, { id });
    expect(res.status).toBe(201);
    const pid = (res.json.action as { id: string }).id;
    tick();
    const c = await signInAgain("oik.registrar2", reg2.password, reg2.secret);
    tick();
    const ok = await approveWith({ ...reg2, client: c }, pid, totpCode(reg2.secret));
    expect(lines(ok.text).at(-1)).toMatchObject({ type: "done" });
    expect(seen.retiredBeforeWrite).toBe(true);
    expect(await licenceNumberRetired("oik", `OIK-${id.slice(-6)}`)).toBe(true);
  });
});
