/**
 * Measures through the office's routes, against the throwaway database: who may read and propose
 * them, the two-person rule for kind "measure" (a registrar proposes, a different registrar approves
 * with a code), officers never seeing a measure proposal, the audit log never holding the category,
 * nor the licence, its number or a certificate on any row of a measure flow, and the system actor's
 * direct write. The licence and measure services are MOCKED: no Registry or
 * chain is touched (the services themselves are tested in measure-standing.test.ts).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureTestDatabase, resetStaffTables, stubStaffEnv } from "../helpers/staff-db";
import { client, enrol, lines, tick, useStepClock, type Client, type Handler } from "../helpers/staff-routes";

const LICENCE = `urn:tar:eip155.31337:${"4e".repeat(20)}`;
const MEASURE = `urn:tar:eip155.31337:${"5f".repeat(20)}`;
const TOKEN = "m".repeat(16) + "0123456789abcdef0123456789";

const svc = vi.hoisted(() => ({
  recordMeasure: vi.fn(),
  measuresOf: vi.fn(),
  listMeasures: vi.fn(),
  unreadable: false,
}));

vi.mock("@/lib/server/service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/server/service")>();
  const licence = (id: string) => ({
    id, version: 1, issuer: "oik",
    data: { licenceNumber: "OIK-200001", holderName: "Test Holder", status: "active", event: { type: "issued", date: "2026-01-01T00:00:00Z" } },
  });
  return {
    ...real,
    readLicence: vi.fn(async (id: string) => licence(id)),
    officeRecord: vi.fn(async (id: string) => ({ id, issuer: "oik", licence: { ...licence(id), withdrawal: null }, withdrawal: null, erased: null })),
  };
});

vi.mock("@/lib/server/measure-service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/server/measure-service")>();
  return {
    ...real,
    measuresOf: svc.measuresOf.mockImplementation(async () => {
      if (svc.unreadable) throw new real.MeasuresUnreadableError("record");
      return [];
    }),
    listMeasures: svc.listMeasures.mockImplementation(async () => [{ id: MEASURE, version: 1, licence: LICENCE, stage: "opened", measure: null, decided: "2026-10-01", closedAs: null, date: "2026-10-01T09:00:00Z", deployedAtNonce: 9 }]),
    recordMeasure: svc.recordMeasure.mockImplementation(async (id: string, input: { action: string }, onStep?: (s: unknown) => void) => {
      onStep?.({ step: "submitted" });
      return { id: MEASURE, version: 1, issuer: "oik", licence: id, stage: input.action === "open" ? "opened" : "imposed", checksum: "0x" + "ab".repeat(32), contract: "0x", cancelledCertificates: [`urn:tar:eip155.31337:${"6a".repeat(20)}`], indexed: true };
    }),
  };
});

const up = await ensureTestDatabase();
stubStaffEnv({ SERVICE_TOKEN: TOKEN });

const { createAccount } = await import("@/lib/server/auth/accounts");
const { totpCode } = await import("@/lib/server/auth/crypto");
const { query, close } = await import("@/lib/server/db");
const { can } = await import("@/lib/server/auth/roles");
const proposals = await import("@/app/api/issuer/licences/[id]/proposals/route");
const measuresRoute = await import("@/app/api/issuer/licences/[id]/measures/route");
const pending = await import("@/app/api/issuer/pending/route");
const approve = await import("@/app/api/issuer/pending/[id]/approve/route");
const reject = await import("@/app/api/issuer/pending/[id]/reject/route");
const cancel = await import("@/app/api/issuer/pending/[id]/cancel/route");
const { auditLog } = await import("@/lib/server/auth/audit");

const H = (h: unknown) => h as Handler;
type Who = { client: Client; secret: string };

const open = { kind: "measure", action: "open", measureId: null, measure: null, decided: "2026-10-01", closedAs: null };
const impose = { kind: "measure", action: "impose", measureId: null, measure: "public_critique", decided: "2026-10-01", closedAs: null };

describe("the role table for measures and certificates", () => {
  it("only registrars (and the system actor) read and propose measures; officers issue certificates; registrars cancel them", () => {
    expect(can("officer", "measures.read")).toBe(false);
    expect(can("admin", "measures.read")).toBe(false);
    expect(can("registrar", "measures.read")).toBe(true);
    expect(can("system", "measures.read")).toBe(true);
    expect(["officer", "registrar", "system"].every((r) => can(r as never, "standing.issue"))).toBe(true);
    expect(can("admin", "standing.issue")).toBe(false);
    expect(can("officer", "standing.cancel")).toBe(false);
    expect(can("registrar", "standing.cancel")).toBe(true);
  });
});

describe.skipIf(!up)("measures through the two-person rule (PostgreSQL, services mocked)", () => {
  let reg1: Who, reg2: Who, officer: Who;

  beforeAll(async () => {
    useStepClock();
    await resetStaffTables();
    const make = async (username: string, role: "officer" | "registrar") => {
      const { initialPassword } = await createAccount({ username, displayName: username.toUpperCase(), chamber: "oik", role });
      const e = await enrol(username, initialPassword);
      return { client: e.client, secret: e.secret };
    };
    reg1 = await make("oik.mreg1", "registrar");
    reg2 = await make("oik.mreg2", "registrar");
    officer = await make("oik.moff", "officer");
  });
  beforeEach(() => {
    svc.recordMeasure.mockClear();
    svc.measuresOf.mockClear();
    svc.unreadable = false;
  });
  afterAll(async () => {
    await close();
  });

  const propose = (who: Who, body: unknown) => who.client.call(H(proposals.POST), "POST", `/api/issuer/licences/${LICENCE}/proposals`, body, { id: LICENCE });
  const decide = (who: Who, pid: string, body: unknown) => who.client.call(H(approve.POST), "POST", `/api/issuer/pending/${pid}/approve`, body, { id: pid });
  const freshCode = (who: Who) => {
    tick();
    return totpCode(who.secret);
  };

  it("an officer neither reads nor proposes measures, nor sees a measure's proposal", async () => {
    expect((await officer.client.call(H(measuresRoute.GET), "GET", `/api/issuer/licences/${LICENCE}/measures`, undefined, { id: LICENCE })).status).toBe(403);
    expect((await propose(officer, open)).status).toBe(403);
    const read = await reg1.client.call(H(measuresRoute.GET), "GET", `/api/issuer/licences/${LICENCE}/measures`, undefined, { id: LICENCE });
    expect(read.status).toBe(200);
    expect((read.json.measures as unknown[]).length).toBe(1);
    // A person never writes a measure directly.
    expect((await reg1.client.call(H(measuresRoute.POST), "POST", `/api/issuer/licences/${LICENCE}/measures`, { action: "open", measureId: null, measure: null, decided: "2026-10-01", closedAs: null }, { id: LICENCE })).status).toBe(403);

    const created = await propose(reg1, impose);
    expect(created.status).toBe(201);
    const id = (created.json.action as { id: string }).id;
    const seenByOfficer = await officer.client.call(H(pending.GET), "GET", `/api/issuer/pending?licence=${LICENCE}`);
    expect(seenByOfficer.json.actions).toEqual([]);
    expect((await officer.client.call(H(pending.GET), "GET", "/api/issuer/pending")).json.actions).toEqual([]);
    const seenByRegistrar = await reg2.client.call(H(pending.GET), "GET", "/api/issuer/pending");
    expect(seenByRegistrar.json.actions).toEqual([expect.objectContaining({ id, kind: "measure", input: expect.objectContaining({ action: "impose", measure: "public_critique" }) })]);
    // An officer cannot approve it either.
    expect((await decide(officer, id, { code: "123456" })).status).toBe(403);
    await query("UPDATE staff_pending_actions SET state = 'cancelled' WHERE id = $1", [id]);
  });

  it("proposed by one registrar, refused to the proposer, approved by another with a code: written once", async () => {
    const created = await propose(reg1, open);
    expect(created.status).toBe(201);
    const action = created.json.action as { id: string; kind: string };
    expect(action.kind).toBe("measure");
    expect(svc.recordMeasure).not.toHaveBeenCalled();
    expect((await decide(reg1, action.id, { code: freshCode(reg1) })).json.error).toBe("own_proposal");
    const ok = await decide(reg2, action.id, { code: freshCode(reg2) });
    expect(lines(ok.text).at(-1)).toMatchObject({ type: "done", measure: { id: MEASURE, stage: "opened" } });
    expect(svc.recordMeasure).toHaveBeenCalledTimes(1);
    expect(svc.recordMeasure.mock.calls[0].slice(0, 2)).toEqual([LICENCE, { action: "open", measureId: null, measure: null, decided: "2026-10-01", closedAs: null }]);
    const [row] = await query<{ state: string; result: unknown }>("SELECT state, result FROM staff_pending_actions WHERE id = $1", [action.id]);
    expect(row).toEqual({ state: "approved", result: { measure: MEASURE, version: 1 } });
    // One row for the measure, with the NUMBER of certificates it cancelled; no row per certificate.
    const audit = await query<{ action: string; licence_id: string | null; licence_number: string | null; details: Record<string, unknown> }>(
      "SELECT action, licence_id, licence_number, details FROM staff_audit WHERE action IN ('measure.record', 'standing.cancel') AND outcome = 'success' ORDER BY id",
    );
    expect(audit).toEqual([
      {
        action: "measure.record", licence_id: null, licence_number: null,
        details: { measureId: MEASURE, measureAction: "open", stage: "opened", version: 1, via: "proposal", cancelledCertificates: 1 },
      },
    ]);
    const [approved] = await query<{ licence_id: string | null; details: Record<string, unknown> }>(
      "SELECT licence_id, details FROM staff_audit WHERE action = 'proposal.approve' AND outcome = 'success' AND details->>'pendingId' = $1", [action.id],
    );
    expect(approved).toEqual({ licence_id: null, details: expect.objectContaining({ kind: "measure", measureId: MEASURE, stage: "opened", measureAction: "open" }) });
  });

  it("the audit log never holds the measure's category", async () => {
    const created = await propose(reg2, impose);
    const id = (created.json.action as { id: string }).id;
    await decide(reg1, id, { code: freshCode(reg1) });
    const rows = await query<{ details: unknown }>("SELECT details FROM staff_audit");
    expect(JSON.stringify(rows)).not.toContain("public_critique");
    expect(rows.length).toBeGreaterThan(0);
  });

  it("an input that does not fit is refused at once; measures that cannot be read refuse the proposal", async () => {
    expect((await propose(reg1, { ...open, action: "close" })).status).toBe(400);
    expect((await propose(reg1, { ...impose, measure: "suspension" })).status).toBe(400);
    // Closing a record the licence does not have: not found.
    expect((await propose(reg1, { kind: "measure", action: "close", measureId: MEASURE, measure: null, decided: "2026-10-01", closedAs: "served" })).json.error).toBe("not_found");
    svc.unreadable = true;
    const refused = await propose(reg1, open);
    expect(refused.status).toBe(503);
    expect(refused.json.error).toBe("measures_unreadable");
  });

  it("the system actor records a measure directly", async () => {
    const sys = client();
    const res = await sys.call(H(measuresRoute.POST), "POST", `/api/issuer/licences/${LICENCE}/measures?issuer=oik`,
      { action: "open", measureId: null, measure: null, decided: "2026-10-01", closedAs: null }, { id: LICENCE }, { authorization: `Bearer ${TOKEN}` });
    expect(lines(res.text).at(-1)).toMatchObject({ type: "done", measure: { id: MEASURE } });
    expect(svc.recordMeasure).toHaveBeenCalledTimes(1);
  });
  it("no audit row of a measure flow names the licence, its number or a certificate; the pending action keeps the licence", async () => {
    const reject_ = (who: Who, pid: string) => who.client.call(H(reject.POST), "POST", `/api/issuer/pending/${pid}/reject`, {}, { id: pid });
    const cancel_ = (who: Who, pid: string) => who.client.call(H(cancel.POST), "POST", `/api/issuer/pending/${pid}/cancel`, {}, { id: pid });
    const idOf = (r: { json: Record<string, unknown> }) => (r.json.action as { id: string }).id;
    await query("DELETE FROM staff_audit");

    // Proposed, then rejected by another registrar.
    const rejected = idOf(await propose(reg1, open));
    expect((await reject_(reg2, rejected)).status).toBe(200);
    // Proposed, then cancelled by its proposer.
    const cancelled = idOf(await propose(reg1, open));
    expect((await cancel_(reg1, cancelled)).status).toBe(200);
    // Proposed, then expired.
    const expired = idOf(await propose(reg1, open));
    await query("UPDATE staff_pending_actions SET expires_at = now() - interval '1 minute' WHERE id = $1", [expired]);
    await reg2.client.call(H(pending.GET), "GET", "/api/issuer/pending");
    // Proposed, approved, and the write fails.
    svc.recordMeasure.mockImplementationOnce(async () => {
      throw new Error("registry down");
    });
    const failed = idOf(await propose(reg1, impose));
    await decide(reg2, failed, { code: freshCode(reg2) });
    // Proposed and approved (cancels one certificate).
    const done = idOf(await propose(reg2, impose));
    await decide(reg1, done, { code: freshCode(reg1) });
    // A proposal refused because the measures cannot be read.
    svc.unreadable = true;
    await propose(reg1, open);
    svc.unreadable = false;
    // The system actor's direct write.
    await client().call(H(measuresRoute.POST), "POST", `/api/issuer/licences/${LICENCE}/measures?issuer=oik`,
      { action: "open", measureId: null, measure: null, decided: "2026-10-01", closedAs: null }, { id: LICENCE }, { authorization: `Bearer ${TOKEN}` });

    const rows = await query<{ action: string; outcome: string; licence_id: string | null; licence_number: string | null; details: Record<string, unknown> }>(
      "SELECT action, outcome, licence_id, licence_number, details FROM staff_audit ORDER BY id",
    );
    const actions = rows.map((r) => `${r.action}:${r.outcome}`);
    for (const expected of [
      "proposal.create:success", "proposal.reject:success", "proposal.cancel:success", "proposal.expire:success", "proposal.claim:success",
      "proposal.approve:failure", "proposal.approve:success", "measure.record:success", "proposal.create:failure",
    ]) expect(actions).toContain(expected);
    expect(rows.every((r) => r.licence_id === null && r.licence_number === null)).toBe(true);
    const text = JSON.stringify(rows);
    for (const secret of ["4e".repeat(20), "OIK-200001", "6a".repeat(20), "public_critique", "certificateId", "cause"]) expect(text).not.toContain(secret);
    // What an administrator reads (the audit page) holds no more than the rows.
    expect(JSON.stringify(await auditLog("oik", 1))).not.toContain("4e".repeat(20));
    // The measure's own row carries the count, its stage and the record.
    expect(rows.find((r) => r.action === "measure.record" && r.details.via === "proposal")?.details).toMatchObject({ measureId: MEASURE, stage: "imposed", cancelledCertificates: 1 });

    // Accountability: the pending actions still name the licence, the proposer and the decider.
    const kept = await query<{ licence_id: string; proposed_by: string; decided_by: string | null }>(
      "SELECT licence_id, proposed_by, decided_by FROM staff_pending_actions WHERE id = ANY($1::uuid[])", [[rejected, cancelled, failed, done]],
    );
    expect(kept).toHaveLength(4);
    expect(kept.every((k) => k.licence_id === LICENCE && k.proposed_by && k.decided_by)).toBe(true);
  });
});
