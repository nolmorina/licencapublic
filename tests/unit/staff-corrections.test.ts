/**
 * Corrections of a licence take two people (decided 2026-11-26): an officer or registrar proposes,
 * a DIFFERENT registrar approves. Through the route handlers against the throwaway database; the
 * licence service is MOCKED (an in-memory licence, changed with the real applyEvent), so no
 * Registry or chain is touched. The mocked recordEvent evaluates the `expect` precondition on the
 * licence as it stands when it runs, as the real one does inside the issuer's write unit (that
 * ordering is tested against the real service in staff-correction-unit.test.ts).
 *
 * Also: a pending correction is superseded by a revocation or withdrawal; the approver is re-checked
 * when the action is claimed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureTestDatabase, resetStaffTables, stubStaffEnv } from "../helpers/staff-db";
import { enrol, lines, tick, useStepClock, type Client, type Handler } from "../helpers/staff-routes";

const LICENCE = `urn:tar:eip155.31337:${"4e".repeat(20)}`;
const PROFILE = `urn:tar:eip155.31337:${"0f".repeat(20)}`;

const svc = vi.hoisted(() => ({
  data: null as null | Record<string, unknown>,
  recordEvent: vi.fn(),
  withdrawLicence: vi.fn(),
  /** Versions actually written. */
  writes: 0,
}));

vi.mock("@/lib/server/service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/server/service")>();
  const { applyEvent } = await import("@/lib/licence/types");
  const record = () => ({ id: LICENCE, version: 2, issuer: "oik" as const, data: svc.data as never });
  return {
    ...real,
    readLicence: vi.fn(async () => record()),
    officeRecord: vi.fn(async () => ({ id: LICENCE, issuer: "oik", licence: { ...record(), withdrawal: null }, withdrawal: null, erased: null })),
    recordEvent: svc.recordEvent.mockImplementation(async (
      id: string, input: Parameters<typeof applyEvent>[1], onStep?: (s: unknown) => void, options: { expect?: (current: never) => boolean } = {},
    ) => {
      if (options.expect && !options.expect(svc.data as never)) throw new real.CorrectionOutdatedError();
      onStep?.({ step: "submitted" });
      svc.data = applyEvent(svc.data as never, input) as never;
      svc.writes += 1;
      return { id, version: 3, issuer: "oik", data: svc.data, checksum: `0x${"ab".repeat(32)}`, contract: "0x" };
    }),
    withdrawLicence: svc.withdrawLicence.mockImplementation(async (id: string) => ({
      id: `urn:tar:eip155.31337:${"9c".repeat(20)}`, version: 1, issuer: "oik", licence: id, data: {}, checksum: `0x${"cd".repeat(32)}`, contract: "0x",
    })),
  };
});

const up = await ensureTestDatabase();
stubStaffEnv();

const { buildIssuedPayload } = await import("@/lib/licence/types");
const { createAccount } = await import("@/lib/server/auth/accounts");
const { totpCode } = await import("@/lib/server/auth/crypto");
const { query, close } = await import("@/lib/server/db");
const proposals = await import("@/app/api/issuer/licences/[id]/proposals/route");
const events = await import("@/app/api/issuer/licences/[id]/events/route");
const pending = await import("@/app/api/issuer/pending/route");
const approve = await import("@/app/api/issuer/pending/[id]/approve/route");
const reject = await import("@/app/api/issuer/pending/[id]/reject/route");
const cancel = await import("@/app/api/issuer/pending/[id]/cancel/route");

const H = (h: unknown) => h as Handler;
type Who = { client: Client; secret: string };
type Pending = { id: string; kind: string; state: string; input: { changes?: Record<string, unknown>; before?: Record<string, unknown> }; result: Record<string, unknown> | null };

const fresh = () => buildIssuedPayload(PROFILE, {
  issuer: "oik", licenceNumber: "OIK-200001", holderName: "Ardita Krasniqi", profession: "nurse", validFrom: "2026-01-01", validUntil: "2031-01-01",
}) as unknown as Record<string, unknown>;

describe.skipIf(!up)("corrections need two people (PostgreSQL, service mocked)", () => {
  let officer: Who, reg1: Who, reg2: Who;

  beforeAll(async () => {
    useStepClock();
    await resetStaffTables();
    const make = async (username: string, role: "officer" | "registrar") => {
      const { initialPassword } = await createAccount({ username, displayName: username.toUpperCase(), chamber: "oik", role });
      const e = await enrol(username, initialPassword);
      return { client: e.client, secret: e.secret };
    };
    officer = await make("oik.officer", "officer");
    reg1 = await make("oik.registrar1", "registrar");
    reg2 = await make("oik.registrar2", "registrar");
  });
  beforeEach(() => {
    svc.data = fresh();
    svc.writes = 0;
    svc.recordEvent.mockClear();
    svc.withdrawLicence.mockClear();
  });
  afterAll(async () => {
    await close();
  });

  const propose = (who: Who, body: unknown) => who.client.call(H(proposals.POST), "POST", `/api/issuer/licences/${LICENCE}/proposals`, body, { id: LICENCE });
  const decide = (who: Who, handler: unknown, pid: string, body: unknown = {}) => who.client.call(H(handler), "POST", `/api/issuer/pending/${pid}/x`, body, { id: pid });
  const approveAs = (who: Who, pid: string) => {
    tick();
    return decide(who, approve.POST, pid, { code: totpCode(who.secret) });
  };

  it("a person cannot correct directly on the events route, whatever the role", async () => {
    for (const who of [officer, reg1]) {
      const res = await who.client.call(H(events.POST), "POST", `/api/issuer/licences/${LICENCE}/events`, { type: "amended", holderName: "Ardita Gashi" }, { id: LICENCE });
      expect(res.status).toBe(403);
    }
    expect(svc.recordEvent).not.toHaveBeenCalled();
    expect((await query("SELECT 1 FROM staff_audit WHERE action = 'licence.amended' AND outcome = 'denied'")).length).toBe(2);
  });

  it("an officer proposes; nothing is written; the officer cannot approve; a registrar approves and the correction is written once", async () => {
    const created = await propose(officer, { kind: "amend", holderName: "  Ardita   Gashi " });
    expect(created.status).toBe(201);
    const action = created.json.action as Pending;
    expect(action).toMatchObject({
      kind: "amend", state: "pending",
      input: { changes: { holderName: "Ardita Gashi" }, before: { holderName: "Ardita Krasniqi", profession: "nurse" } },
    });
    expect(svc.recordEvent).not.toHaveBeenCalled();
    // Listed for officers and registrars.
    expect(((await officer.client.call(H(pending.GET), "GET", "/api/issuer/pending")).json.actions as Pending[]).map((a) => a.id)).toEqual([action.id]);
    // An officer cannot approve or reject, not even someone else's.
    expect((await decide(officer, approve.POST, action.id, { code: "123456" })).status).toBe(403);
    expect((await decide(officer, reject.POST, action.id)).status).toBe(403);
    const ok = await approveAs(reg1, action.id);
    expect(lines(ok.text).at(-1)).toMatchObject({ type: "done", licence: { version: 3 } });
    expect(svc.recordEvent).toHaveBeenCalledTimes(1);
    expect(svc.recordEvent.mock.calls[0].slice(0, 2)).toEqual([LICENCE, { type: "amended", holderName: "Ardita Gashi" }]);
    expect(svc.data).toMatchObject({ holderName: "Ardita Gashi", event: { type: "amended", reason: "correction" } });
    const [row] = await query<{ state: string; result: unknown }>("SELECT state, result FROM staff_pending_actions WHERE id = $1", [action.id]);
    expect(row).toEqual({ state: "approved", result: { version: 3 } });
    // The audit names the changed fields, never the name.
    const audit = await query<{ action: string; username: string; details: Record<string, unknown> }>(
      "SELECT action, username, details FROM staff_audit WHERE details->>'pendingId' = $1 AND outcome = 'success' ORDER BY id", [action.id]);
    expect(audit.map((a) => [a.action, a.username])).toEqual([["proposal.create", "oik.officer"], ["proposal.claim", "oik.registrar1"], ["proposal.approve", "oik.registrar1"]]);
    expect(audit[2].details).toMatchObject({ kind: "amend", fields: "holderName", version: 3 });
    expect(JSON.stringify(await query("SELECT * FROM staff_audit"))).not.toMatch(/Gashi|Krasniqi/);
  });

  it("a registrar's own correction: the proposer cannot approve, another registrar can; the officer may cancel their own", async () => {
    const mine = (await propose(reg1, { kind: "amend", profession: "midwife" })).json.action as Pending;
    expect((await approveAs(reg1, mine.id)).json.error).toBe("own_proposal");
    expect((await decide(reg2, reject.POST, mine.id)).json.action).toMatchObject({ state: "rejected" });
    const officers = (await propose(officer, { kind: "amend", profession: "midwife" })).json.action as Pending;
    expect((await decide(reg1, cancel.POST, officers.id)).json.error).toBe("forbidden");
    expect((await decide(officer, cancel.POST, officers.id)).json.action).toMatchObject({ state: "cancelled" });
    expect(svc.recordEvent).not.toHaveBeenCalled();
  });

  it("a correction that changes nothing, or does not fit the chamber, is refused before it is stored", async () => {
    expect((await propose(officer, { kind: "amend", holderName: "Ardita Krasniqi" })).json.error).toBe("transition_no_change");
    const doctor = await propose(officer, { kind: "amend", profession: "doctor" });
    expect(doctor.status).toBe(400);
    expect(doctor.json).toMatchObject({ error: "invalid_input", fields: ["profession"] });
    expect((await propose(officer, { kind: "amend" })).json.error).toBe("invalid_input");
    expect((await propose(officer, { kind: "amend", holderName: "x" })).json).toMatchObject({ error: "invalid_input", fields: ["holderName"] });
    expect((await query("SELECT 1 FROM staff_pending_actions WHERE state = 'pending'")).length).toBe(0);
    // An officer cannot propose a revocation or withdrawal.
    expect((await propose(officer, { kind: "revoke", reason: "administrative" })).status).toBe(403);
  });

  it("a write between proposal and approval: the correction fails closed (not_allowed_now), nothing is written", async () => {
    const action = (await propose(officer, { kind: "amend", profession: "midwife" })).json.action as Pending;
    // Another change lands first (here the holder's name, by any path).
    svc.data = { ...fresh(), holderName: "Ardita Berisha" };
    const changed = structuredClone(svc.data);
    const res = await approveAs(reg2, action.id);
    expect(lines(res.text).at(-1)).toMatchObject({ type: "error", error: "not_allowed_now" });
    // The precondition went to the write function itself (checked inside its write unit), which wrote nothing.
    expect(svc.recordEvent).toHaveBeenCalledTimes(1);
    expect(typeof svc.recordEvent.mock.calls[0][3]?.expect).toBe("function");
    expect(svc.writes).toBe(0);
    expect(svc.data).toEqual(changed);
    const [row] = await query<{ state: string; result: unknown }>("SELECT state, result FROM staff_pending_actions WHERE id = $1", [action.id]);
    expect(row).toEqual({ state: "failed", result: { error: "not_allowed_now" } });
    expect((await query("SELECT 1 FROM staff_audit WHERE action = 'proposal.approve' AND outcome = 'failure' AND details->>'error' = 'not_allowed_now'")).length).toBe(1);
  });

  it("proposer_inactive: an officer's correction is refused once its proposer is an admin or disabled; approvable while an officer or a registrar", async () => {
    // Officer -> admin: refused. Disabled: refused.
    const action = (await propose(officer, { kind: "amend", profession: "specialist_nurse" })).json.action as Pending;
    await query("UPDATE staff_accounts SET role = 'admin' WHERE username = 'oik.officer'");
    expect((await approveAs(reg1, action.id)).json.error).toBe("proposer_inactive");
    await query("UPDATE staff_accounts SET role = 'officer', disabled = true WHERE username = 'oik.officer'");
    expect((await approveAs(reg1, action.id)).json.error).toBe("proposer_inactive");
    // Officer -> registrar (enabled): still approvable.
    await query("UPDATE staff_accounts SET role = 'registrar', disabled = false WHERE username = 'oik.officer'");
    try {
      const ok = await approveAs(reg1, action.id);
      expect(lines(ok.text).at(-1)).toMatchObject({ type: "done" });
    } finally {
      await query("UPDATE staff_accounts SET role = 'officer' WHERE username = 'oik.officer'");
    }
    // Still an officer (enabled): approvable.
    svc.data = fresh();
    const second = (await propose(officer, { kind: "amend", profession: "midwife" })).json.action as Pending;
    const ok2 = await approveAs(reg1, second.id);
    expect(lines(ok2.text).at(-1)).toMatchObject({ type: "done" });
    expect(svc.writes).toBe(2);
  });

  it("a revocation or withdrawal supersedes a PENDING correction (closed as rejected, audited, one transaction)", async () => {
    for (const urgent of [{ kind: "revoke", reason: "disciplinary_decision" }, { kind: "withdraw", category: "court_order" }]) {
      const correction = (await propose(officer, { kind: "amend", profession: "midwife" })).json.action as Pending;
      const res = await propose(reg1, urgent);
      expect(res.status).toBe(201);
      const next = res.json.action as Pending;
      const [old] = await query<{ state: string; decided_by: string; result: unknown }>(
        "SELECT p.state, a.username AS decided_by, p.result FROM staff_pending_actions p JOIN staff_accounts a ON a.id = p.decided_by WHERE p.id = $1", [correction.id]);
      expect(old).toEqual({ state: "rejected", decided_by: "oik.registrar1", result: { superseded: next.id } });
      const audit = await query<{ username: string; licence_number: string; details: Record<string, unknown> }>(
        "SELECT username, licence_number, details FROM staff_audit WHERE action = 'proposal.reject' AND details->>'pendingId' = $1", [correction.id]);
      expect(audit).toEqual([{ username: "oik.registrar1", licence_number: "OIK-200001", details: { pendingId: correction.id, kind: "amend", supersededBy: next.id } }]);
      // The urgent action is the licence's open one; clear it for the next round.
      expect((await decide(reg2, reject.POST, next.id)).json.action).toMatchObject({ state: "rejected" });
    }
    expect(svc.recordEvent).not.toHaveBeenCalled();
  });

  it("only a PENDING correction gives way: another open action, or a correction being executed, still answers pending_exists", async () => {
    // An open revocation blocks a withdrawal (and is not superseded).
    const revoke = (await propose(reg1, { kind: "revoke", reason: "administrative" })).json.action as Pending;
    const blocked = await propose(reg2, { kind: "withdraw", category: "court_order" });
    expect(blocked.status).toBe(409);
    expect(blocked.json.error).toBe("pending_exists");
    expect((await query<{ state: string }>("SELECT state FROM staff_pending_actions WHERE id = $1", [revoke.id]))[0].state).toBe("pending");
    await decide(reg1, cancel.POST, revoke.id);
    // A correction already being executed (claimed) is not touched.
    const correction = (await propose(officer, { kind: "amend", profession: "midwife" })).json.action as Pending;
    await query("UPDATE staff_pending_actions SET state = 'executing', decided_at = now() WHERE id = $1", [correction.id]);
    try {
      const res = await propose(reg1, { kind: "revoke", reason: "administrative" });
      expect(res.json.error).toBe("pending_exists");
      expect((await query<{ state: string }>("SELECT state FROM staff_pending_actions WHERE id = $1", [correction.id]))[0].state).toBe("executing");
      // A correction does not supersede a correction either.
      await query("UPDATE staff_pending_actions SET state = 'pending', decided_at = NULL WHERE id = $1", [correction.id]);
      expect((await propose(reg1, { kind: "amend", profession: "specialist_nurse" })).json.error).toBe("pending_exists");
    } finally {
      await query("UPDATE staff_pending_actions SET state = 'cancelled' WHERE id = $1", [correction.id]);
    }
  });

  it("an approver disabled or no longer a registrar when the action is claimed is refused (forbidden); malformed ids are 404", async () => {
    const action = (await propose(officer, { kind: "amend", profession: "midwife" })).json.action as Pending;
    try {
      // Demoted to officer: the route's role check refuses first (403). Demoted to admin likewise.
      // The claim itself re-checks the row under lock, which is what a race in between meets:
      const { claimForApproval } = await import("@/lib/server/auth/pending");
      const reg2id = (await query<{ id: string }>("SELECT id FROM staff_accounts WHERE username = 'oik.registrar2'"))[0].id;
      await query("UPDATE staff_accounts SET role = 'officer' WHERE id = $1", [reg2id]);
      await expect(claimForApproval(action.id, "oik", reg2id)).rejects.toMatchObject({ code: "forbidden" });
      await query("UPDATE staff_accounts SET role = 'registrar', disabled = true WHERE id = $1", [reg2id]);
      await expect(claimForApproval(action.id, "oik", reg2id)).rejects.toMatchObject({ code: "forbidden" });
      expect((await query<{ state: string }>("SELECT state FROM staff_pending_actions WHERE id = $1", [action.id]))[0].state).toBe("pending");
    } finally {
      await query("UPDATE staff_accounts SET role = 'registrar', disabled = false WHERE username = 'oik.registrar2'");
    }
    for (const bad of ["not-a-uuid", "------------------------------------"]) {
      expect((await approveAs(reg2, bad)).status).toBe(404);
      expect((await decide(reg2, reject.POST, bad)).status).toBe(404);
      expect((await decide(officer, cancel.POST, bad)).status).toBe(404);
    }
    await decide(officer, cancel.POST, action.id);
    expect(svc.writes).toBe(0);
  });

  it("no_approver: refused for every kind when no other enabled registrar exists", async () => {
    await query("UPDATE staff_accounts SET disabled = true WHERE username = 'oik.registrar2'");
    try {
      // reg1 is the only registrar: nobody else could approve reg1's proposals.
      for (const body of [{ kind: "amend", profession: "midwife" }, { kind: "revoke", reason: "administrative" }, { kind: "withdraw", category: "court_order" }]) {
        const res = await propose(reg1, body);
        expect(res.status).toBe(409);
        expect(res.json.error).toBe("no_approver");
      }
      // The officer's correction can still be approved by reg1.
      expect((await propose(officer, { kind: "amend", profession: "midwife" })).status).toBe(201);
    } finally {
      await query("UPDATE staff_accounts SET disabled = false WHERE username = 'oik.registrar2'");
    }
  });
});
