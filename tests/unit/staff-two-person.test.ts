/**
 * The two-person rule and the service-token path, through the route handlers, against the
 * throwaway database. The licence service is MOCKED: these tests check that approval (and only
 * approval) calls the existing write function, once, with the proposal's inputs, and that the
 * system actor writes directly; no Registry or chain is touched.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureTestDatabase, resetStaffTables, stubStaffEnv } from "../helpers/staff-db";
import { client, enrol, lines, tick, useStepClock, type Client, type Handler } from "../helpers/staff-routes";

const OIK_LICENCE = `urn:tar:eip155.31337:${"1a".repeat(20)}`;
const OMK_LICENCE = `urn:tar:eip155.31337:${"2b".repeat(20)}`;
const TOKEN = "s".repeat(16) + "0123456789abcdef0123456789";

const svc = vi.hoisted(() => ({
  status: "active" as "active" | "suspended" | "revoked",
  recordEvent: vi.fn(),
  withdrawLicence: vi.fn(),
  issueLicence: vi.fn(),
  failNext: false,
}));

vi.mock("@/lib/server/service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/server/service")>();
  const licence = (id: string) => {
    const issuer = id === OMK_LICENCE ? "omk" : "oik";
    return {
      id, version: 2, issuer,
      data: { licenceNumber: issuer === "omk" ? "OMK-100001" : "OIK-100001", holderName: "Test Holder", status: svc.status, event: { type: "issued", date: "2026-01-01T00:00:00Z" } },
    };
  };
  return {
    ...real,
    readLicence: vi.fn(async (id: string) => licence(id)),
    officeRecord: vi.fn(async (id: string) => ({ id, issuer: licence(id).issuer, licence: { ...licence(id), withdrawal: null }, withdrawal: null, erased: null })),
    ensureProfile: vi.fn(async () => ({})),
    recordEvent: svc.recordEvent.mockImplementation(async (id: string, input: { type: string }, onStep?: (s: unknown) => void) => {
      onStep?.({ step: "submitted" });
      if (svc.failNext) {
        svc.failNext = false;
        throw new real.StoredRecordMismatchError();
      }
      return { id, version: 3, issuer: licence(id).issuer, data: { ...licence(id).data, status: input.type === "revoked" ? "revoked" : "active" }, checksum: "0x" + "ab".repeat(32), contract: "0x" };
    }),
    withdrawLicence: svc.withdrawLicence.mockImplementation(async (id: string) => ({
      id: `urn:tar:eip155.31337:${"9c".repeat(20)}`, version: 1, issuer: "oik", licence: id, data: {}, checksum: "0x" + "cd".repeat(32), contract: "0x",
    })),
    issueLicence: svc.issueLicence.mockImplementation(async (input: { issuer: string; licenceNumber: string }) => ({
      id: `urn:tar:eip155.31337:${"3d".repeat(20)}`, version: 1, issuer: input.issuer, data: input, checksum: "0x" + "ef".repeat(32), contract: "0x",
    })),
  };
});

const up = await ensureTestDatabase();
stubStaffEnv({ SERVICE_TOKEN: TOKEN });

const { createAccount } = await import("@/lib/server/auth/accounts");
const { totpCode } = await import("@/lib/server/auth/crypto");
const { query, close } = await import("@/lib/server/db");
const proposals = await import("@/app/api/issuer/licences/[id]/proposals/route");
const events = await import("@/app/api/issuer/licences/[id]/events/route");
const withdraw = await import("@/app/api/issuer/licences/[id]/withdraw/route");
const licences = await import("@/app/api/issuer/licences/route");
const pending = await import("@/app/api/issuer/pending/route");
const approve = await import("@/app/api/issuer/pending/[id]/approve/route");
const reject = await import("@/app/api/issuer/pending/[id]/reject/route");
const cancel = await import("@/app/api/issuer/pending/[id]/cancel/route");

const H = (h: unknown) => h as Handler;
type Who = { client: Client; secret: string };

describe.skipIf(!up)("two-person rule and the service path (PostgreSQL, service mocked)", () => {
  let reg1: Who, reg2: Who, officer: Who, otherChamber: Who;

  beforeAll(async () => {
    useStepClock();
    await resetStaffTables();
    const make = async (username: string, chamber: "oik" | "omk", role: "officer" | "registrar") => {
      const { initialPassword } = await createAccount({ username, displayName: username.toUpperCase(), chamber, role });
      const e = await enrol(username, initialPassword);
      return { client: e.client, secret: e.secret };
    };
    reg1 = await make("oik.reg1", "oik", "registrar");
    reg2 = await make("oik.reg2", "oik", "registrar");
    officer = await make("oik.off", "oik", "officer");
    otherChamber = await make("omk.reg1", "omk", "registrar");
  });
  beforeEach(() => {
    svc.recordEvent.mockClear();
    svc.withdrawLicence.mockClear();
    svc.issueLicence.mockClear();
    svc.status = "active";
  });
  afterAll(async () => {
    await close();
  });

  const propose = (who: Who, body: unknown, id = OIK_LICENCE) =>
    who.client.call(H(proposals.POST), "POST", `/api/issuer/licences/${id}/proposals`, body, { id });
  const decide = (who: Who, handler: unknown, pid: string, body: unknown = {}) =>
    who.client.call(H(handler), "POST", `/api/issuer/pending/${pid}/x`, body, { id: pid });
  const freshCode = (who: Who) => {
    tick();
    return totpCode(who.secret);
  };

  it("a person cannot revoke or withdraw directly, whatever the role", async () => {
    for (const who of [reg1, officer]) {
      expect((await who.client.call(H(events.POST), "POST", `/api/issuer/licences/${OIK_LICENCE}/events`, { type: "revoked", reason: "administrative" }, { id: OIK_LICENCE })).status).toBe(403);
      expect((await who.client.call(H(withdraw.POST), "POST", `/api/issuer/licences/${OIK_LICENCE}/withdraw`, { category: "court_order" }, { id: OIK_LICENCE })).status).toBe(403);
    }
    // An officer may not suspend either; a registrar may (a plain event).
    expect((await officer.client.call(H(events.POST), "POST", `/api/issuer/licences/${OIK_LICENCE}/events`, { type: "suspended", reason: "administrative" }, { id: OIK_LICENCE })).status).toBe(403);
    const suspended = await reg1.client.call(H(events.POST), "POST", `/api/issuer/licences/${OIK_LICENCE}/events`, { type: "suspended", reason: "administrative" }, { id: OIK_LICENCE });
    expect(lines(suspended.text).at(-1)).toMatchObject({ type: "done" });
    expect(svc.recordEvent).toHaveBeenCalledTimes(1);
    const denied = await query<{ action: string; outcome: string }>("SELECT action, outcome FROM staff_audit WHERE outcome = 'denied'");
    expect(denied.map((d) => d.action)).toEqual(expect.arrayContaining(["licence.revoked", "licence.withdraw", "licence.suspended"]));
  });

  it("propose writes nothing; the proposer cannot approve; another registrar approves with a code and the write runs once", async () => {
    const created = await propose(reg1, { kind: "revoke", reason: "disciplinary_decision" });
    expect(created.status).toBe(201);
    const action = created.json.action as { id: string; state: string; licenceNumber: string };
    expect(action).toMatchObject({ state: "pending", licenceNumber: "OIK-100001" });
    expect(svc.recordEvent).not.toHaveBeenCalled();
    // One open action per licence.
    expect((await propose(reg2, { kind: "withdraw", category: "court_order" })).json.error).toBe("pending_exists");
    // Officers see it, cannot decide.
    const seen = await officer.client.call(H(pending.GET), "GET", `/api/issuer/pending?licence=${OIK_LICENCE}`);
    expect((seen.json.actions as unknown[]).length).toBe(1);
    expect((await decide(officer, approve.POST, action.id, { code: "123456" })).status).toBe(403);
    // Another chamber's registrar: not found.
    expect((await decide(otherChamber, approve.POST, action.id, { code: freshCode(otherChamber) })).status).toBe(404);
    // The proposer: refused, nothing written.
    expect((await decide(reg1, approve.POST, action.id, { code: freshCode(reg1) })).json.error).toBe("own_proposal");
    expect((await decide(reg1, reject.POST, action.id)).json.error).toBe("own_proposal");
    // A wrong code: refused before anything.
    expect((await decide(reg2, approve.POST, action.id, { code: "000000" })).json.error).toBe("invalid_code");
    expect(svc.recordEvent).not.toHaveBeenCalled();
    // The second registrar with a current code: the write runs with the proposal's inputs.
    const ok = await decide(reg2, approve.POST, action.id, { code: freshCode(reg2) });
    expect(lines(ok.text).at(-1)).toMatchObject({ type: "done", licence: { version: 3 } });
    expect(svc.recordEvent).toHaveBeenCalledTimes(1);
    expect(svc.recordEvent.mock.calls[0].slice(0, 2)).toEqual([OIK_LICENCE, { type: "revoked", reason: "disciplinary_decision" }]);
    const [row] = await query<{ state: string; result: unknown }>("SELECT state, result FROM staff_pending_actions WHERE id = $1", [action.id]);
    expect(row).toEqual({ state: "approved", result: { version: 3 } });
    // Approving again: no longer pending; the write does not run twice.
    expect((await decide(reg2, approve.POST, action.id, { code: freshCode(reg2) })).json.error).toBe("not_pending");
    expect(svc.recordEvent).toHaveBeenCalledTimes(1);
    const audit = await query<{ action: string; username: string; licence_number: string }>("SELECT action, username, licence_number FROM staff_audit WHERE details->>'pendingId' = $1 ORDER BY id", [action.id]);
    expect(audit.map((a) => [a.action, a.username])).toEqual(expect.arrayContaining([["proposal.create", "oik.reg1"], ["proposal.approve", "oik.reg2"]]));
    expect(audit.every((a) => a.licence_number === "OIK-100001" || a.licence_number === null)).toBe(true);
  });

  it("a failed write closes the proposal as failed, with the error", async () => {
    const { json } = await propose(reg2, { kind: "revoke", reason: "administrative" });
    const id = (json.action as { id: string }).id;
    svc.failNext = true;
    const res = await decide(reg1, approve.POST, id, { code: freshCode(reg1) });
    expect(lines(res.text).at(-1)).toMatchObject({ type: "error", error: "stored_record_mismatch" });
    const [row] = await query<{ state: string; result: unknown }>("SELECT state, result FROM staff_pending_actions WHERE id = $1", [id]);
    expect(row).toEqual({ state: "failed", result: { error: "stored_record_mismatch" } });
  });

  it("withdrawal: proposed, rejected by another registrar (nothing written); proposed again, cancelled by the proposer; then approved", async () => {
    const first = (await propose(reg1, { kind: "withdraw", category: "court_order" })).json.action as { id: string };
    expect((await decide(reg1, cancel.POST, first.id)).status).toBe(200);
    const second = (await propose(reg1, { kind: "withdraw", category: "court_order" })).json.action as { id: string };
    expect((await decide(reg2, cancel.POST, second.id)).json.error).toBe("forbidden");
    expect((await decide(reg2, reject.POST, second.id)).json.action).toMatchObject({ state: "rejected" });
    expect(svc.withdrawLicence).not.toHaveBeenCalled();
    const third = (await propose(reg2, { kind: "withdraw", category: "privacy_authority_order" })).json.action as { id: string };
    const res = await decide(reg1, approve.POST, third.id, { code: freshCode(reg1) });
    expect(lines(res.text).at(-1)).toMatchObject({ type: "done", notice: { licence: OIK_LICENCE } });
    expect(svc.withdrawLicence).toHaveBeenCalledTimes(1);
    expect(svc.withdrawLicence.mock.calls[0].slice(0, 2)).toEqual([OIK_LICENCE, "privacy_authority_order"]);
  });

  it("a revocation cannot be proposed for a revoked licence; another chamber's licence is not found; a proposal expires after 7 days", async () => {
    svc.status = "revoked";
    expect((await propose(reg1, { kind: "revoke", reason: "administrative" })).json.error).toBe("not_allowed_now");
    svc.status = "active";
    expect((await propose(reg1, { kind: "revoke", reason: "administrative" }, OMK_LICENCE)).status).toBe(404);
    const { json } = await propose(reg1, { kind: "revoke", reason: "administrative" });
    const id = (json.action as { id: string }).id;
    await query("UPDATE staff_pending_actions SET expires_at = now() - interval '1 second' WHERE id = $1", [id]);
    expect((await decide(reg2, approve.POST, id, { code: freshCode(reg2) })).json.error).toBe("not_pending");
    const [row] = await query<{ state: string }>("SELECT state FROM staff_pending_actions WHERE id = $1", [id]);
    expect(row.state).toBe("expired");
    expect(svc.recordEvent).not.toHaveBeenCalled();
    expect((await query("SELECT 1 FROM staff_audit WHERE action = 'proposal.expire'")).length).toBe(1);
  });

  it("the service token: issues and records any event directly as \"system\", for the chamber it names", async () => {
    const sys = client();
    const auth = { authorization: `Bearer ${TOKEN}` };
    const issue = await sys.call(H(licences.POST), "POST", "/api/issuer/licences", {
      issuer: "omk", licenceNumber: "OMK-123456", holderName: "Test Holder", profession: "doctor", validFrom: "2026-01-01", validUntil: "2031-01-01",
    }, {}, auth);
    expect(lines(issue.text).at(-1)).toMatchObject({ type: "done" });
    expect(svc.issueLicence).toHaveBeenCalledTimes(1);
    const revoke = await sys.call(H(events.POST), "POST", `/api/issuer/licences/${OMK_LICENCE}/events?issuer=omk`, { type: "revoked", reason: "administrative" }, { id: OMK_LICENCE }, auth);
    expect(lines(revoke.text).at(-1)).toMatchObject({ type: "done" });
    // Naming the wrong chamber for the licence: not found, nothing written.
    const wrong = await sys.call(H(events.POST), "POST", `/api/issuer/licences/${OMK_LICENCE}/events?issuer=oik`, { type: "renewed", validUntil: "2040-01-01" }, { id: OMK_LICENCE }, auth);
    expect(lines(wrong.text).at(-1)).toMatchObject({ type: "error", error: "not_found" });
    expect(svc.recordEvent).toHaveBeenCalledTimes(1);
    // No chamber named: refused.
    expect((await sys.call(H(events.POST), "POST", `/api/issuer/licences/${OMK_LICENCE}/events`, { type: "reinstated" }, { id: OMK_LICENCE }, auth)).status).toBe(400);
    const audit = await query<{ action: string; username: string; account_id: string | null; chamber: string }>("SELECT action, username, account_id, chamber FROM staff_audit WHERE username = 'system' AND outcome = 'success'");
    expect(audit).toEqual(expect.arrayContaining([
      { action: "licence.issue", username: "system", account_id: null, chamber: "omk" },
      { action: "licence.revoked", username: "system", account_id: null, chamber: "omk" },
    ]));
    // A staff session cannot name another chamber for writes either.
    const body = { issuer: "omk", licenceNumber: "OMK-123457", holderName: "Test Holder", profession: "doctor", validFrom: "2026-01-01", validUntil: "2031-01-01" };
    expect((await reg1.client.call(H(licences.POST), "POST", "/api/issuer/licences", body)).json.error).toBe("forbidden");
  });
});
