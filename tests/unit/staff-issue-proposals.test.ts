/**
 * Issuing a new licence takes two people (owner's decision, 2026-11-27), through the route handlers,
 * against the throwaway database: an officer or registrar PROPOSES one licence or a batch
 * (POST /api/issuer/pending), a DIFFERENT registrar approves with a code, and only then are the rows
 * issued through issueLicence; no person can issue directly by any route; the system actor still
 * can. The licence service is MOCKED: issueLicence records its calls and refuses numbers that are
 * "in the register" (svc.registered) as the real one does (DuplicateLicenceError); no Registry or
 * chain is touched.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureTestDatabase, resetStaffTables, stubStaffEnv } from "../helpers/staff-db";
import { client, enrol, lines, tick, useStepClock, type Client, type Handler } from "../helpers/staff-routes";

const TOKEN = "i".repeat(16) + "0123456789abcdef0123456789";
const HOLDER = "Arbërie Testprovë";

const svc = vi.hoisted(() => ({
  issueLicence: vi.fn(),
  /** Numbers the (mocked) register holds: issueLicence refuses them, as the real one does. */
  registered: new Set<string>(),
  /** Numbers the cached list shows at proposal time (may lag behind `registered`). */
  listed: new Set<string>(),
  /** Numbers whose issue fails as if the Registry were down. */
  outage: new Set<string>(),
  counter: 0,
}));

vi.mock("@/lib/server/service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/server/service")>();
  const { RegistryError } = await import("@/lib/registry/errors");
  return {
    ...real,
    ensureProfile: vi.fn(async () => ({})),
    listLicences: vi.fn(async (issuer: string) =>
      [...svc.listed].map((n, i) => ({ id: `urn:tar:eip155.31337:${String(i).padStart(40, "7")}`, version: 1, issuer, data: { licenceNumber: n } }))),
    issueLicence: svc.issueLicence.mockImplementation(async (input: { issuer: string; licenceNumber: string }, onStep?: (s: unknown) => void) => {
      if (svc.outage.has(input.licenceNumber)) throw new RegistryError("registry_unreachable", "down");
      if (svc.registered.has(input.licenceNumber)) throw new real.DuplicateLicenceError(input.licenceNumber);
      onStep?.({ step: "submitted" });
      svc.registered.add(input.licenceNumber);
      svc.counter += 1;
      return {
        id: `urn:tar:eip155.31337:${svc.counter.toString(16).padStart(40, "a")}`, version: 1, issuer: input.issuer, data: input,
        checksum: "0x" + "ef".repeat(32), contract: "0x",
      };
    }),
  };
});

const up = await ensureTestDatabase();
stubStaffEnv({ SERVICE_TOKEN: TOKEN });

const { createAccount } = await import("@/lib/server/auth/accounts");
const { totpCode } = await import("@/lib/server/auth/crypto");
const { query, close } = await import("@/lib/server/db");
const pending = await import("@/app/api/issuer/pending/route");
const approve = await import("@/app/api/issuer/pending/[id]/approve/route");
const reject = await import("@/app/api/issuer/pending/[id]/reject/route");
const cancel = await import("@/app/api/issuer/pending/[id]/cancel/route");
const licences = await import("@/app/api/issuer/licences/route");
const batch = await import("@/app/api/issuer/batch/route");

const H = (h: unknown) => h as Handler;
type Who = { client: Client; secret: string };
type Action = { id: string; state: string; kind: string; licenceId: string | null; licenceNumber: string | null; input: { licences: unknown[] }; result: Record<string, unknown> | null };

let nextNumber = 300000;
const nurse = (over: Record<string, unknown> = {}) => ({
  issuer: "oik", licenceNumber: `OIK-${nextNumber++}`, holderName: HOLDER, profession: "nurse", validFrom: "2026-01-01", validUntil: "2031-01-01", ...over,
});

describe.skipIf(!up)("issuing takes two people (PostgreSQL, service mocked)", () => {
  let reg1: Who, reg2: Who, officer: Who, omkReg: Who;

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
    omkReg = await make("omk.reg1", "omk", "registrar");
  });
  beforeEach(() => {
    svc.issueLicence.mockClear();
    svc.listed.clear();
    svc.outage.clear();
  });
  afterAll(async () => {
    await close();
  });

  const proposeIssue = (who: Who, rows: unknown[]) => who.client.call(H(pending.POST), "POST", "/api/issuer/pending", { kind: "issue", licences: rows });
  const decide = (who: Who, handler: unknown, pid: string, body: unknown = {}) =>
    who.client.call(H(handler), "POST", `/api/issuer/pending/${pid}/x`, body, { id: pid });
  const freshCode = (who: Who) => {
    tick();
    return totpCode(who.secret);
  };
  const auditOf = (pid: string) =>
    query<{ action: string; outcome: string; username: string; licence_id: string | null; licence_number: string | null; details: Record<string, unknown> }>(
      "SELECT action, outcome, username, licence_id, licence_number, details FROM staff_audit WHERE details->>'pendingId' = $1 AND outcome <> 'denied' ORDER BY id", [pid]);

  it("no person can issue directly by any route; the system actor still can", async () => {
    for (const who of [officer, reg1]) {
      expect((await who.client.call(H(licences.POST), "POST", "/api/issuer/licences", nurse())).json.error).toBe("forbidden");
      expect((await who.client.call(H(batch.POST), "POST", "/api/issuer/batch", { rows: [nurse(), nurse()] })).json.error).toBe("forbidden");
    }
    expect(svc.issueLicence).not.toHaveBeenCalled();
    const denied = await query<{ action: string }>("SELECT action FROM staff_audit WHERE outcome = 'denied' AND action IN ('licence.issue', 'licence.batch')");
    expect(denied.length).toBe(4);

    // The system actor: direct, as the seed script and the integration tests do.
    const sys = client();
    const auth = { authorization: `Bearer ${TOKEN}` };
    const one = await sys.call(H(licences.POST), "POST", "/api/issuer/licences", nurse(), {}, auth);
    expect(lines(one.text).at(-1)).toMatchObject({ type: "done" });
    const many = await sys.call(H(batch.POST), "POST", "/api/issuer/batch", { rows: [nurse(), nurse()] }, {}, auth);
    expect(lines(many.text).at(-1)).toMatchObject({ type: "finished", issued: 2, failed: 0 });
    expect(svc.issueLicence).toHaveBeenCalledTimes(3);
    // ...but it cannot propose (a proposal is a person's).
    expect((await sys.call(H(pending.POST), "POST", "/api/issuer/pending", { kind: "issue", licences: [nurse()] }, {}, auth)).status).toBe(403);
  });

  it("an officer proposes one licence; nothing is written; the proposer and an officer cannot approve; another registrar approves and the licence exists", async () => {
    const input = nurse();
    const created = await proposeIssue(officer, [input]);
    expect(created.status).toBe(201);
    const action = created.json.action as Action;
    expect(action).toMatchObject({ kind: "issue", state: "pending", licenceId: null, licenceNumber: input.licenceNumber, input: { licences: [input] } });
    expect(svc.issueLicence).not.toHaveBeenCalled();

    // Officers and registrars of the chamber see it; another chamber does not.
    const open = (await officer.client.call(H(pending.GET), "GET", "/api/issuer/pending")).json.actions as Action[];
    expect(open.map((a) => a.id)).toContain(action.id);
    expect(((await omkReg.client.call(H(pending.GET), "GET", "/api/issuer/pending")).json.actions as Action[]).map((a) => a.id)).not.toContain(action.id);

    // The same number in a second open proposal: pending_exists, naming the row.
    const again = await proposeIssue(reg1, [nurse(), { ...input }]);
    expect(again.json).toEqual({ error: "pending_exists", fields: ["licences.1.licenceNumber"] });

    // The officer (proposer, and not a registrar) cannot approve; another chamber's registrar does not find it.
    expect((await decide(officer, approve.POST, action.id, { code: freshCode(officer) })).json.error).toBe("forbidden");
    expect((await decide(omkReg, approve.POST, action.id, { code: freshCode(omkReg) })).status).toBe(404);
    expect(svc.issueLicence).not.toHaveBeenCalled();

    const ok = await decide(reg2, approve.POST, action.id, { code: freshCode(reg2) });
    const out = lines(ok.text);
    expect(out[0]).toEqual({ type: "started", index: 0 });
    expect(out).toContainEqual(expect.objectContaining({ type: "done", index: 0 }));
    const finished = out.at(-1) as { type: string; issued: number; failed: number; action: Action };
    expect(finished).toMatchObject({ type: "finished", issued: 1, failed: 0, action: { state: "approved" } });
    expect(svc.issueLicence).toHaveBeenCalledTimes(1);
    expect(svc.issueLicence.mock.calls[0][0]).toEqual(input);
    const issuedId = (finished.action.result?.licences as { id: string }[])[0].id;
    expect(finished.action.result).toEqual({ licences: [{ index: 0, licenceNumber: input.licenceNumber, id: issuedId, version: 1 }], issued: 1, failed: 0 });

    // Approving again: no longer pending, nothing issued twice. The number is released: a new
    // proposal naming it is refused by the register check (duplicate_licence), not pending_exists.
    expect((await decide(reg1, approve.POST, action.id, { code: freshCode(reg1) })).json.error).toBe("not_pending");
    svc.listed.add(input.licenceNumber);
    expect((await proposeIssue(reg1, [{ ...input }])).json).toEqual({ error: "duplicate_licence", fields: ["licences.0.licenceNumber"] });

    // The audit log: proposal rows carry the number; licence.issue names the approver and the proposer; no holder name anywhere.
    const audit = await auditOf(action.id);
    expect(audit.map((a) => [a.action, a.outcome, a.username])).toEqual([
      ["proposal.create", "success", "oik.off"],
      ["proposal.claim", "success", "oik.reg2"],
      ["licence.issue", "success", "oik.reg2"],
      ["proposal.approve", "success", "oik.reg2"],
    ]);
    expect(audit.every((a) => a.licence_number === input.licenceNumber)).toBe(true);
    const issueRow = audit.find((a) => a.action === "licence.issue")!;
    expect(issueRow).toMatchObject({ licence_id: issuedId, details: { kind: "issue", proposedBy: "oik.off", version: 1, pendingId: action.id } });
    expect((await query("SELECT 1 FROM staff_audit WHERE details::text LIKE '%Testprov%' OR coalesce(licence_number, '') LIKE '%Testprov%'")).length).toBe(0);
    // The input keeps the holder's name in the pending table (by design).
    const [kept] = await query<{ input: { licences: { holderName: string }[] } }>("SELECT input FROM staff_pending_actions WHERE id = $1", [action.id]);
    expect(kept.input.licences[0].holderName).toBe(HOLDER);
  });

  it("a registrar proposes a batch with one number already in the register (it slipped past the proposal check): the rest are issued, the action is approved", async () => {
    const rows = [nurse(), nurse(), nurse()];
    svc.registered.add(rows[1].licenceNumber); // in the register, but the cached list does not show it yet
    const created = await proposeIssue(reg1, rows);
    expect(created.status).toBe(201);
    const action = created.json.action as Action;
    expect(action).toMatchObject({ licenceNumber: null, licenceId: null });
    // The proposer cannot approve or reject.
    expect((await decide(reg1, approve.POST, action.id, { code: freshCode(reg1) })).json.error).toBe("own_proposal");
    expect((await decide(reg1, reject.POST, action.id)).json.error).toBe("own_proposal");

    const res = await decide(reg2, approve.POST, action.id, { code: freshCode(reg2) });
    const out = lines(res.text);
    expect(out).toContainEqual({ type: "error", index: 1, error: "duplicate_licence" });
    const finished = out.at(-1) as { issued: number; failed: number; action: Action };
    expect(finished).toMatchObject({ type: "finished", issued: 2, failed: 1, action: { state: "approved" } });
    expect(finished.action.result?.licences).toEqual([
      expect.objectContaining({ index: 0, licenceNumber: rows[0].licenceNumber, version: 1 }),
      { index: 1, licenceNumber: rows[1].licenceNumber, error: "duplicate_licence" },
      expect.objectContaining({ index: 2, licenceNumber: rows[2].licenceNumber, version: 1 }),
    ]);
    const audit = await auditOf(action.id);
    expect(audit.find((a) => a.action === "proposal.create")).toMatchObject({ licence_number: null, details: { kind: "issue", rows: 3 } });
    expect(audit.filter((a) => a.action === "licence.issue").map((a) => [a.outcome, a.licence_number])).toEqual([
      ["success", rows[0].licenceNumber], ["failure", rows[1].licenceNumber], ["success", rows[2].licenceNumber],
    ]);
    expect(audit.find((a) => a.action === "proposal.approve")).toMatchObject({ outcome: "success", details: { rows: 3, issued: 2, failed: 1 } });
    expect(audit.find((a) => a.action === "licence.batch")).toMatchObject({ outcome: "failure", username: "oik.reg2", details: { rows: 3, issued: 2, failed: 1 } });
    expect((await query("SELECT 1 FROM staff_audit WHERE details::text LIKE '%Testprov%'")).length).toBe(0);
  });

  it("a one-licence proposal whose number turns out taken fails; a Registry outage stops the rows after it", async () => {
    const taken = nurse();
    svc.registered.add(taken.licenceNumber);
    const single = (await proposeIssue(officer, [taken])).json.action as Action;
    const res = await decide(reg1, approve.POST, single.id, { code: freshCode(reg1) });
    expect(lines(res.text).at(-1)).toMatchObject({ type: "finished", issued: 0, failed: 1, action: { state: "failed", result: { error: "duplicate_licence" } } });
    expect((await auditOf(single.id)).find((a) => a.action === "proposal.approve")).toMatchObject({ outcome: "failure", details: { error: "duplicate_licence" } });

    const rows = [nurse(), nurse(), nurse()];
    svc.outage.add(rows[1].licenceNumber);
    const b = (await proposeIssue(officer, rows)).json.action as Action;
    const out = lines((await decide(reg2, approve.POST, b.id, { code: freshCode(reg2) })).text);
    expect(out.filter((l) => l.type === "started").map((l) => l.index)).toEqual([0, 1]);
    const finished = out.at(-1) as { action: Action };
    expect(finished).toMatchObject({ type: "finished", issued: 1, failed: 2, action: { state: "approved" } });
    expect(finished.action.result?.licences).toContainEqual({ index: 2, licenceNumber: rows[2].licenceNumber, error: "registry_unreachable", attempted: false });
  });

  it("refusals at proposal time: invalid rows, another chamber, a number twice, a retired number, a number in the register", async () => {
    expect((await proposeIssue(officer, [])).json).toEqual({ error: "invalid_input", fields: ["licences"] });
    expect((await officer.client.call(H(pending.POST), "POST", "/api/issuer/pending", { kind: "issue", licences: Array.from({ length: 26 }, () => nurse()) })).json.error).toBe("invalid_input");
    expect((await proposeIssue(officer, [nurse(), nurse({ holderName: "" })])).json).toMatchObject({ error: "invalid_input", fields: ["licences.1.holderName"] });
    expect((await proposeIssue(officer, [nurse({ issuer: "omk", licenceNumber: "OMK-300001", profession: "doctor" })])).json.error).toBe("forbidden");
    const twice = nurse();
    expect((await proposeIssue(officer, [twice, nurse(), { ...twice }])).json).toEqual({ error: "duplicate_licence", fields: ["licences.2.licenceNumber"] });
    const retired = nurse();
    await query("INSERT INTO staff_audit (chamber, action, outcome, licence_number) VALUES ('oik', 'licence.retire_number', 'success', $1)", [retired.licenceNumber]);
    expect((await proposeIssue(officer, [nurse(), retired])).json).toEqual({ error: "duplicate_licence", fields: ["licences.1.licenceNumber"] });
    const listed = nurse();
    svc.listed.add(listed.licenceNumber);
    expect((await proposeIssue(officer, [listed])).json).toEqual({ error: "duplicate_licence", fields: ["licences.0.licenceNumber"] });
    expect((await query("SELECT 1 FROM staff_pending_actions WHERE state = 'pending'")).length).toBe(0);
  });

  it("reject, cancel and expire close the proposal, write nothing and release its numbers", async () => {
    const a = nurse();
    const first = (await proposeIssue(officer, [a])).json.action as Action;
    expect((await decide(reg1, cancel.POST, first.id)).json.error).toBe("forbidden"); // not the proposer
    expect((await decide(officer, reject.POST, first.id)).json.error).toBe("forbidden"); // officers do not reject
    expect((await decide(reg1, reject.POST, first.id)).json.action).toMatchObject({ state: "rejected" });
    const second = (await proposeIssue(officer, [{ ...a }])).json.action as Action; // released: proposable again
    expect((await decide(officer, cancel.POST, second.id)).json.action).toMatchObject({ state: "cancelled" });
    const third = (await proposeIssue(reg1, [{ ...a }, nurse()])).json.action as Action;
    await query("UPDATE staff_pending_actions SET expires_at = now() - interval '1 second' WHERE id = $1", [third.id]);
    expect((await decide(reg2, approve.POST, third.id, { code: freshCode(reg2) })).json.error).toBe("not_pending");
    expect(svc.issueLicence).not.toHaveBeenCalled();
    expect((await query("SELECT 1 FROM staff_pending_issue_numbers")).length).toBe(0);
    const closing = await query<{ action: string; licence_number: string | null; details: Record<string, unknown> }>(
      "SELECT action, licence_number, details FROM staff_audit WHERE details->>'pendingId' = ANY($1::text[]) AND action IN ('proposal.reject', 'proposal.cancel', 'proposal.expire') ORDER BY id",
      [[first.id, second.id, third.id]],
    );
    expect(closing).toEqual([
      { action: "proposal.reject", licence_number: a.licenceNumber, details: { pendingId: first.id, kind: "issue", rows: 1 } },
      { action: "proposal.cancel", licence_number: a.licenceNumber, details: { pendingId: second.id, kind: "issue", rows: 1 } },
      { action: "proposal.expire", licence_number: null, details: { pendingId: third.id, kind: "issue", rows: 2 } },
    ]);
    // Every issue proposal of the chamber, any state, newest first.
    const all = (await officer.client.call(H(pending.GET), "GET", "/api/issuer/pending?kind=issue")).json.actions as Action[];
    expect(all.slice(0, 3).map((x) => [x.id, x.state])).toEqual([[third.id, "expired"], [second.id, "cancelled"], [first.id, "rejected"]]);
    expect((await officer.client.call(H(pending.GET), "GET", "/api/issuer/pending?kind=revoke")).status).toBe(400);
  });

  it("no_approver: nobody else in the chamber could approve; a disabled proposer's action cannot be approved", async () => {
    // omk has one registrar: their own proposal has no approver.
    const omkRow = { issuer: "omk", licenceNumber: "OMK-300002", holderName: HOLDER, profession: "doctor", validFrom: "2026-01-01", validUntil: "2031-01-01" };
    expect((await proposeIssue(omkReg, [omkRow])).json.error).toBe("no_approver");
    const action = (await proposeIssue(officer, [nurse()])).json.action as Action;
    await query("UPDATE staff_accounts SET disabled = true WHERE username = 'oik.off'");
    try {
      expect((await decide(reg1, approve.POST, action.id, { code: freshCode(reg1) })).json.error).toBe("proposer_inactive");
    } finally {
      await query("UPDATE staff_accounts SET disabled = false WHERE username = 'oik.off'");
    }
    expect(svc.issueLicence).not.toHaveBeenCalled();
  });
});
