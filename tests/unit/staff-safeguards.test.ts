/**
 * Safeguards of the two-person rule and of licence numbers, against the throwaway database
 * (licenca_test). The licence service is MOCKED: no Registry or chain is touched.
 *
 *  - Credentials an administrator has just issued (account created, password or two-factor reset
 *    through the office) cannot propose or approve a revocation or withdrawal for
 *    CREDENTIALS_WAIT_HOURS; credentials from the staff script are exempt.
 *  - A proposal whose proposer has been disabled or is no longer a registrar cannot be approved.
 *  - The audit log's successful withdrawals are the chamber's retired licence numbers.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureTestDatabase, resetStaffTables, stubStaffEnv } from "../helpers/staff-db";
import { changeViaTwo, createViaTwo } from "../helpers/staff-actions";
import { enrol, lines, tick, useStepClock, type Client, type Handler } from "../helpers/staff-routes";

const licenceId = (n: number) => `urn:tar:eip155.31337:${n.toString(16).padStart(40, "0")}`;

const svc = vi.hoisted(() => ({ recordEvent: vi.fn(), withdrawLicence: vi.fn() }));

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
    recordEvent: svc.recordEvent.mockImplementation(async (id: string) => ({
      id, version: 3, issuer: "oik", data: { ...licence(id).data, status: "revoked" }, checksum: `0x${"ab".repeat(32)}`, contract: "0x",
    })),
    withdrawLicence: svc.withdrawLicence.mockImplementation(async (id: string) => ({
      id: `urn:tar:eip155.31337:${"9c".repeat(20)}`, version: 1, issuer: "oik", licence: id, data: {}, checksum: `0x${"cd".repeat(32)}`, contract: "0x",
    })),
  };
});

const up = await ensureTestDatabase();
stubStaffEnv();

const { createAccount, findByUsername, resetPassword } = await import("@/lib/server/auth/accounts");
const { licenceNumberRetired } = await import("@/lib/server/auth/audit");
const { totpCode } = await import("@/lib/server/auth/crypto");
const { CREDENTIALS_WAIT_HOURS } = await import("@/lib/server/auth/pending");
const { query, close } = await import("@/lib/server/db");
const proposals = await import("@/app/api/issuer/licences/[id]/proposals/route");
const approve = await import("@/app/api/issuer/pending/[id]/approve/route");
const reject = await import("@/app/api/issuer/pending/[id]/reject/route");
const staffOne = await import("@/app/api/issuer/staff/[id]/route");

const H = (h: unknown) => h as Handler;
type Who = { client: Client; secret: string };

describe.skipIf(!up)("two-person safeguards (PostgreSQL, service mocked)", () => {
  let admin: Who, admin2: Who, reg1: Who, reg2: Who;
  let serial = 1;

  beforeAll(async () => {
    useStepClock();
    await resetStaffTables();
    // As `npm run staff:init` creates them (issued by the script: exempt from the wait).
    const make = async (username: string, role: "registrar" | "admin") => {
      const { initialPassword } = await createAccount({ username, displayName: username.toUpperCase(), chamber: "oik", role });
      const e = await enrol(username, initialPassword);
      return { client: e.client, secret: e.secret };
    };
    admin = await make("oik.admin", "admin");
    admin2 = await make("oik.admin2", "admin");
    reg1 = await make("oik.registrar1", "registrar");
    reg2 = await make("oik.registrar2", "registrar");
  });
  beforeEach(() => {
    svc.recordEvent.mockClear();
    svc.withdrawLicence.mockClear();
  });
  afterAll(async () => {
    await close();
  });

  const propose = (who: Who, body: unknown = { kind: "revoke", reason: "administrative" }) => {
    const id = licenceId(serial++);
    return who.client.call(H(proposals.POST), "POST", `/api/issuer/licences/${id}/proposals`, body, { id });
  };
  const approveAs = (who: Who, pid: string) => {
    tick();
    return who.client.call(H(approve.POST), "POST", `/api/issuer/pending/${pid}/approve`, { code: totpCode(who.secret) }, { id: pid });
  };
  const adminAction = (target: string, action: string) => admin.client.call(H(staffOne.POST), "POST", `/api/issuer/staff/${target}`, { action }, { id: target });
  const issuedAt = async (username: string) => (await findByUsername(username))?.credentials_issued_by_admin_at ?? null;
  const backdate = (username: string, hours: number) =>
    query("UPDATE staff_accounts SET credentials_issued_by_admin_at = now() - make_interval(hours => $2) WHERE username = $1", [username, hours]);
  const deniedWith = async (code: string) =>
    query<{ action: string; username: string }>("SELECT action, username FROM staff_audit WHERE outcome = 'denied' AND details->>'error' = $1", [code]);

  it("accounts from the staff script can propose and approve on day one", async () => {
    expect(await issuedAt("oik.registrar1")).toBeNull();
    const created = await propose(reg1);
    expect(created.status).toBe(201);
    const ok = await approveAs(reg2, (created.json.action as { id: string }).id);
    expect(lines(ok.text).at(-1)).toMatchObject({ type: "done" });
    expect(svc.recordEvent).toHaveBeenCalledTimes(1);
  });

  it("admins reset two registrars and one signs in as both: neither may propose or approve for 24 hours", async () => {
    expect(CREDENTIALS_WAIT_HOURS).toBe(24);
    // A legitimate proposal by registrar1, made before the reset.
    const pending = await propose(reg1, { kind: "withdraw", category: "court_order" });
    const pendingId = (pending.json.action as { id: string }).id;

    const target1 = (await findByUsername("oik.registrar1"))!.id;
    const target2 = (await findByUsername("oik.registrar2"))!.id;
    // Proposed by one admin, approved by the other: the approver holds both initial passwords.
    const r1 = await changeViaTwo(admin, admin2, target1, { action: "reset_password" });
    const r2 = await changeViaTwo(admin, admin2, target2, { action: "reset_password" });
    expect(await issuedAt("oik.registrar2")).not.toBeNull();
    const as1 = await enrol("oik.registrar1", String(r1.initialPassword));
    const as2 = await enrol("oik.registrar2", String(r2.initialPassword));
    reg1 = { client: as1.client, secret: as1.secret };
    reg2 = { client: as2.client, secret: as2.secret };

    const proposed = await propose(reg1);
    expect(proposed.status).toBe(403);
    expect(proposed.json.error).toBe("credentials_recent");
    const approved = await approveAs(reg2, pendingId);
    expect(approved.status).toBe(403);
    expect(approved.json.error).toBe("credentials_recent");
    expect(svc.withdrawLicence).not.toHaveBeenCalled();
    expect(svc.recordEvent).not.toHaveBeenCalled();
    // Both refusals are in the audit log.
    expect((await deniedWith("credentials_recent")).map((r) => `${r.action} ${r.username}`))
      .toEqual(expect.arrayContaining(["proposal.create oik.registrar1", "proposal.approve oik.registrar2"]));
    // The action is still pending, untouched.
    expect((await query<{ state: string }>("SELECT state FROM staff_pending_actions WHERE id = $1", [pendingId]))[0].state).toBe("pending");

    // 23 hours later: still refused. 25 hours later: allowed.
    await backdate("oik.registrar2", 23);
    expect((await approveAs(reg2, pendingId)).json.error).toBe("credentials_recent");
    await backdate("oik.registrar2", 25);
    const later = await approveAs(reg2, pendingId);
    expect(lines(later.text).at(-1)).toMatchObject({ type: "done" });
    expect(svc.withdrawLicence).toHaveBeenCalledTimes(1);
    await backdate("oik.registrar1", 25);
    expect((await propose(reg1)).status).toBe(201);
  });

  it("an account an admin creates, or whose two-factor an admin resets, waits too; the staff script's reset does not", async () => {
    const created = await createViaTwo(admin, admin2, { username: "oik.registrar3", displayName: "Registrar 3", role: "registrar" });
    expect(await issuedAt("oik.registrar3")).not.toBeNull();
    const e = await enrol("oik.registrar3", String(created.initialPassword));
    const reg3 = { client: e.client, secret: e.secret };
    expect((await propose(reg3)).json.error).toBe("credentials_recent");

    // The operator's script resets the password: the admin-issued mark stays (the wait is not cut short).
    await resetPassword((await findByUsername("oik.registrar3"))!.id);
    expect(await issuedAt("oik.registrar3")).not.toBeNull();

    await backdate("oik.registrar1", 48);
    await changeViaTwo(admin2, admin, (await findByUsername("oik.registrar1"))!.id, { action: "reset_totp" });
    expect(Date.now() - (await issuedAt("oik.registrar1"))!.getTime()).toBeLessThan(CREDENTIALS_WAIT_HOURS * 3_600_000);
    await backdate("oik.registrar1", 25); // as if the day had passed (the reset signed it out; the stored row is what counts)
  });

  it("a proposal whose proposer was disabled, or is no longer a registrar, cannot be approved; it can be rejected", async () => {
    await backdate("oik.registrar1", 25);
    await backdate("oik.registrar2", 25);
    // registrar1 was signed out by the two-factor reset above: enrol again through a password reset by the script.
    const id1 = (await findByUsername("oik.registrar1"))!.id;
    const fresh = await enrol("oik.registrar1", (await resetPassword(id1)).initialPassword);
    reg1 = { client: fresh.client, secret: fresh.secret };
    await backdate("oik.registrar1", 25);

    const a = await propose(reg1);
    const b = await propose(reg1);
    const aId = (a.json.action as { id: string }).id;
    const bId = (b.json.action as { id: string }).id;

    // Demoted (as a role change approved by two admins would do).
    await query("UPDATE staff_accounts SET role = 'officer' WHERE id = $1", [id1]);
    const demoted = await approveAs(reg2, aId);
    expect(demoted.status).toBe(409);
    expect(demoted.json.error).toBe("proposer_inactive");
    await query("UPDATE staff_accounts SET role = 'registrar' WHERE id = $1", [id1]);

    // Disabled.
    await adminAction(id1, "disable");
    const disabled = await approveAs(reg2, bId);
    expect(disabled.json.error).toBe("proposer_inactive");
    expect(svc.recordEvent).not.toHaveBeenCalled();
    expect((await deniedWith("proposer_inactive")).length).toBe(2);

    // Another registrar can still close it.
    const closed = await reg2.client.call(H(reject.POST), "POST", `/api/issuer/pending/${bId}/reject`, {}, { id: bId });
    expect(closed.status).toBe(200);
  });
});

describe.skipIf(!up)("retired licence numbers (audit log, PostgreSQL)", () => {
  beforeAll(async () => {
    await resetStaffTables();
  });
  afterAll(async () => {
    await close();
  });

  const row = (chamber: string, action: string, outcome: string, number: string, details: Record<string, string> = {}) =>
    query("INSERT INTO staff_audit (username, chamber, action, outcome, licence_number, details) VALUES ('t', $1, $2, $3, $4, $5::jsonb)", [chamber, action, outcome, number, JSON.stringify(details)]);

  it("a successful withdrawal, direct or approved, retires the number in that chamber only", async () => {
    await row("oik", "licence.withdraw", "success", "OIK-000101", { category: "court_order" });
    await row("oik", "proposal.approve", "success", "OIK-000102", { kind: "withdraw" });
    await row("oik", "proposal.approve", "success", "OIK-000103", { kind: "revoke" });
    await row("oik", "licence.withdraw", "failure", "OIK-000104");
    await row("oik", "licence.revoked", "success", "OIK-000105");
    await row("omk", "licence.withdraw", "success", "OMK-000106");
    // Written before every withdrawal is attempted (office.ts): retired even if the later success row is lost.
    await row("oik", "licence.retire_number", "success", "OIK-000107");

    expect(await licenceNumberRetired("oik", "OIK-000101")).toBe(true);
    expect(await licenceNumberRetired("oik", "OIK-000102")).toBe(true);
    expect(await licenceNumberRetired("oik", "OIK-000103")).toBe(false);
    expect(await licenceNumberRetired("oik", "OIK-000104")).toBe(false);
    expect(await licenceNumberRetired("oik", "OIK-000105")).toBe(false);
    expect(await licenceNumberRetired("oik", "OMK-000106")).toBe(false);
    expect(await licenceNumberRetired("omk", "OMK-000106")).toBe(true);
    expect(await licenceNumberRetired("oik", "OIK-000107")).toBe(true);
    expect(await licenceNumberRetired("omk", "OIK-000107")).toBe(false);
    expect(await licenceNumberRetired("oik", "OIK-999999")).toBe(false);
  });
});
