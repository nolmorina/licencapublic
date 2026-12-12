/**
 * Proposals belong to one run of the chain (migration 0012, pending.ts header). After a wipe of the
 * chain that keeps the staff database, the local chain reuses contract addresses, so a proposal made
 * on the old chain names a TAR id that may now be a stranger's licence. Here the epoch is switched by
 * hand (setChainEpochSource): rows of another epoch, and legacy rows (NULL), are invisible in every
 * list, cannot be approved, rejected or cancelled, are closed with `chainReset` and audited once, and
 * free their slot and their numbers. The epoch failing to read gives the chain's 503. The licence
 * service is MOCKED; no Registry or chain is touched.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TEST_EPOCH, ensureTestDatabase, resetStaffTables, stubStaffEnv } from "../helpers/staff-db";
import { enrol, lines, tick, useStepClock, type Client, type Handler } from "../helpers/staff-routes";

const L1 = `urn:tar:eip155.31337:${"1a".repeat(20)}`;
const L2 = `urn:tar:eip155.31337:${"2a".repeat(20)}`;
const L3 = `urn:tar:eip155.31337:${"3a".repeat(20)}`;
const EPOCH_B = `eip155.31337:0x${"b0".repeat(32)}`;
const EMPTY = "eip155.31337:empty";
const EPOCH_D = `eip155.31337:0x${"d0".repeat(32)}`;

const svc = vi.hoisted(() => ({ recordEvent: vi.fn(), issueLicence: vi.fn() }));

vi.mock("@/lib/server/service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/server/service")>();
  const licence = (id: string) => ({
    id, version: 1, issuer: "oik",
    data: { licenceNumber: `OIK-1${id.slice(-5).replace(/[a-f]/g, "1")}`, holderName: "Test Holder", profession: "nurse", status: "active", event: { type: "issued", date: "2026-01-01T00:00:00Z" } },
  });
  return {
    ...real,
    readLicence: vi.fn(async (id: string) => licence(id)),
    officeRecord: vi.fn(async (id: string) => ({ id, issuer: "oik", licence: { ...licence(id), withdrawal: null }, withdrawal: null, erased: null })),
    listLicences: vi.fn(async () => []),
    ensureProfile: vi.fn(async () => ({})),
    recordEvent: svc.recordEvent.mockImplementation(async (id: string) => ({ id, version: 2, issuer: "oik", data: licence(id).data, checksum: "0x" + "ab".repeat(32), contract: "0x" })),
    issueLicence: svc.issueLicence,
  };
});

const up = await ensureTestDatabase();
stubStaffEnv();

const { createAccount } = await import("@/lib/server/auth/accounts");
const { totpCode } = await import("@/lib/server/auth/crypto");
const { query, close } = await import("@/lib/server/db");
const { ChainError } = await import("@/lib/registry/chain");
const P = await import("@/lib/server/auth/pending");
const proposals = await import("@/app/api/issuer/licences/[id]/proposals/route");
const pending = await import("@/app/api/issuer/pending/route");
const approve = await import("@/app/api/issuer/pending/[id]/approve/route");
const reject = await import("@/app/api/issuer/pending/[id]/reject/route");
const cancel = await import("@/app/api/issuer/pending/[id]/cancel/route");

const H = (h: unknown) => h as Handler;
type Who = { client: Client; secret: string; id: string };
type Action = { id: string; state: string };
const onEpoch = (epoch: string) => P.setChainEpochSource(async () => epoch);

describe.skipIf(!up)("proposals are tied to the chain epoch (PostgreSQL, service mocked)", () => {
  let reg1: Who, reg2: Who;

  beforeAll(async () => {
    useStepClock();
    await resetStaffTables();
    const make = async (username: string): Promise<Who> => {
      const { initialPassword, account } = await createAccount({ username, displayName: username.toUpperCase(), chamber: "oik", role: "registrar" });
      const e = await enrol(username, initialPassword);
      return { client: e.client, secret: e.secret, id: account.id };
    };
    reg1 = await make("oik.reg1");
    reg2 = await make("oik.reg2");
  });
  afterAll(async () => {
    P.setChainEpochSource(null);
    await close();
  });

  const propose = (who: Who, body: unknown, id: string) => who.client.call(H(proposals.POST), "POST", `/api/issuer/licences/${id}/proposals`, body, { id });
  const proposeIssue = (who: Who, number: string) => who.client.call(H(pending.POST), "POST", "/api/issuer/pending", {
    kind: "issue", licences: [{ issuer: "oik", licenceNumber: number, holderName: "New Holder", profession: "nurse", validFrom: "2026-01-01", validUntil: "2031-01-01" }],
  });
  const decide = (who: Who, handler: unknown, pid: string, body: unknown = {}) => who.client.call(H(handler), "POST", `/api/issuer/pending/${pid}/x`, body, { id: pid });
  const freshCode = (who: Who) => {
    tick();
    return totpCode(who.secret);
  };
  const list = async (who: Who, query = "") => ((await who.client.call(H(pending.GET), "GET", `/api/issuer/pending${query}`)).json.actions as Action[]).map((a) => a.id);
  const resetAudits = (pid: string) => query("SELECT 1 FROM staff_audit WHERE action = 'proposal.expire' AND details->>'pendingId' = $1 AND details->>'via' = 'chain_reset'", [pid]);
  const row = async (pid: string) => (await query<{ state: string; result: Record<string, unknown> | null; chain_epoch: string | null }>("SELECT state, result, chain_epoch FROM staff_pending_actions WHERE id = $1", [pid]))[0];

  let revokeA: string, issueA: string, closedA: string, legacy: string;

  it("on the current epoch nothing changes: proposals are stored with it and listed", async () => {
    onEpoch(TEST_EPOCH);
    revokeA = ((await propose(reg1, { kind: "revoke", reason: "administrative" }, L1)).json.action as Action).id;
    issueA = ((await proposeIssue(reg1, "OIK-200001")).json.action as Action).id;
    closedA = ((await propose(reg1, { kind: "withdraw", category: "court_order" }, L2)).json.action as Action).id;
    expect((await decide(reg1, cancel.POST, closedA)).status).toBe(200);
    expect((await row(revokeA)).chain_epoch).toBe(TEST_EPOCH);
    expect(await list(reg2)).toEqual([revokeA, issueA]);
    expect(await list(reg2, `?licence=${L2}`)).toEqual([closedA]);
    expect(await list(reg2, "?kind=issue")).toEqual([issueA]);
    expect((await query("SELECT 1 FROM staff_pending_issue_numbers WHERE licence_number = 'OIK-200001'")).length).toBe(1);
  });

  it("a legacy row (no epoch) is never shown, cannot be decided, and an open one is closed with the marker, audited once", async () => {
    legacy = ((await propose(reg1, { kind: "revoke", reason: "administrative" }, L3)).json.action as Action).id;
    await query("UPDATE staff_pending_actions SET chain_epoch = NULL WHERE id = $1", [legacy]);
    // Straight to the functions, before any sweep: invisible and not decidable.
    expect(await P.getAction(legacy, "oik")).toBeNull();
    expect((await P.listActions("oik", L3)).length).toBe(0);
    await expect(P.claimForApproval(legacy, "oik", reg2.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(P.close(legacy, "oik", reg2.id, "rejected")).rejects.toMatchObject({ code: "not_found" });
    await expect(P.close(legacy, "oik", reg1.id, "cancelled")).rejects.toMatchObject({ code: "not_found" });
    // The sweep (any office route) closes it.
    expect(await list(reg2)).toEqual([revokeA, issueA]);
    expect(await row(legacy)).toMatchObject({ state: "expired", result: { chainReset: true } });
    expect((await resetAudits(legacy)).length).toBe(1);
    // Through the routes too: not found.
    expect((await decide(reg2, approve.POST, legacy, { code: freshCode(reg2) })).status).toBe(404);
    expect((await decide(reg2, reject.POST, legacy)).status).toBe(404);
    expect((await decide(reg1, cancel.POST, legacy)).status).toBe(404);
  });

  it("after a chain reset, the old chain's proposals are invisible, undecidable, closed once, and free their licence and number", async () => {
    onEpoch(EPOCH_B);
    // Before any sweep, through the functions.
    for (const id of [revokeA, issueA, closedA]) expect(await P.getAction(id, "oik")).toBeNull();
    expect((await P.listActions("oik")).length).toBe(0);
    expect((await P.listActions("oik", L2)).length).toBe(0);
    expect((await P.listIssueActions("oik")).length).toBe(0);
    await expect(P.claimForApproval(revokeA, "oik", reg2.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(P.close(issueA, "oik", reg2.id, "rejected")).rejects.toMatchObject({ code: "not_found" });
    await expect(P.close(revokeA, "oik", reg1.id, "cancelled")).rejects.toMatchObject({ code: "not_found" });

    // Every list of the office is empty of them.
    expect(await list(reg2)).toEqual([]);
    expect(await list(reg2, `?licence=${L1}`)).toEqual([]);
    expect(await list(reg2, `?licence=${L2}`)).toEqual([]);
    expect(await list(reg2, "?kind=issue")).toEqual([]);
    // Closed with the marker; the closed one keeps its state.
    expect(await row(revokeA)).toMatchObject({ state: "expired", result: { chainReset: true } });
    expect(await row(issueA)).toMatchObject({ state: "expired", result: { chainReset: true } });
    expect(await row(closedA)).toMatchObject({ state: "cancelled", result: null });
    // Audited once each, however many sweeps run (two at once included).
    await Promise.all([P.expireAndAudit(), P.expireAndAudit(), list(reg1)]);
    expect((await resetAudits(revokeA)).length).toBe(1);
    expect((await resetAudits(issueA)).length).toBe(1);
    expect((await resetAudits(closedA)).length).toBe(0);
    expect((await query("SELECT 1 FROM staff_pending_issue_numbers")).length).toBe(0);
    // Not decidable through the routes.
    expect((await decide(reg2, approve.POST, revokeA, { code: freshCode(reg2) })).status).toBe(404);
    expect((await decide(reg2, reject.POST, issueA)).status).toBe(404);
    expect((await decide(reg1, cancel.POST, revokeA)).status).toBe(404);
    expect(svc.recordEvent).not.toHaveBeenCalled();

    // The same TAR id and the same number can be proposed again, and decided as usual.
    const again = await propose(reg1, { kind: "revoke", reason: "administrative" }, L1);
    expect(again.status).toBe(201);
    expect((await proposeIssue(reg1, "OIK-200001")).status).toBe(201);
    const id = (again.json.action as Action).id;
    expect((await row(id)).chain_epoch).toBe(EPOCH_B);
    expect(lines((await decide(reg2, approve.POST, id, { code: freshCode(reg2) })).text).at(-1)).toMatchObject({ type: "done" });
    expect(svc.recordEvent).toHaveBeenCalledTimes(1);
  });

  it("an open proposal of another epoch is closed inside the next proposal's transaction, even without a sweep", async () => {
    const stale = ((await propose(reg1, { kind: "withdraw", category: "court_order" }, L3)).json.action as Action).id;
    await query("UPDATE staff_pending_actions SET chain_epoch = 'eip155.31337:0xold' WHERE id = $1", [stale]);
    const fresh = await P.propose({ chamber: "oik", kind: "revoke", licenceId: L3, licenceNumber: "OIK-133333", input: { reason: "administrative" }, proposedBy: reg2.id });
    expect(fresh.state).toBe("pending");
    expect(await row(stale)).toMatchObject({ state: "expired", result: { chainReset: true } });
    expect((await resetAudits(stale)).length).toBe(1);
  });

  it("a measure proposal closed by a chain reset is audited without its licence", async () => {
    const [{ id }] = await query<{ id: string }>(
      `INSERT INTO staff_pending_actions (chamber, kind, licence_id, licence_key, licence_number, input, state, proposed_by, expires_at, chain_epoch)
       VALUES ('oik', 'measure', $1, $2, 'OIK-144444', '{}'::jsonb, 'pending', $3, now() + interval '1 day', 'eip155.31337:0xold') RETURNING id`,
      [`urn:tar:eip155.31337:${"4a".repeat(20)}`, `31337:0x${"4a".repeat(20)}`, reg1.id],
    );
    await P.expireAndAudit();
    const audits = await query<{ licence_id: string | null; licence_number: string | null; details: Record<string, unknown> }>(
      "SELECT licence_id, licence_number, details FROM staff_audit WHERE action = 'proposal.expire' AND details->>'pendingId' = $1", [id]);
    expect(audits).toEqual([{ licence_id: null, licence_number: null, details: { pendingId: id, kind: "measure", via: "chain_reset" } }]);
  });

  it("issue proposals made while the chain had no block 1 are carried into its first epoch", async () => {
    onEpoch(EMPTY);
    // An open proposal of the previous run is closed on the empty chain too.
    const open = (await P.listActions("oik")).length;
    expect(open).toBe(0);
    const early = ((await proposeIssue(reg1, "OIK-200009")).json.action as Action).id;
    expect((await row(early)).chain_epoch).toBe(EMPTY);
    onEpoch(EPOCH_D);
    expect(await list(reg2, "?kind=issue")).toEqual([early]);
    expect(await row(early)).toMatchObject({ state: "pending", chain_epoch: EPOCH_D });
    expect((await resetAudits(early)).length).toBe(0);
    expect((await query("SELECT 1 FROM staff_pending_issue_numbers WHERE licence_number = 'OIK-200009'")).length).toBe(1);
  });

  it("the epoch cannot be read (node down): every proposal route answers the chain's 503, never a list or not_found", async () => {
    const pid = ((await proposeIssue(reg1, "OIK-200010")).json.action as Action).id;
    P.setChainEpochSource(async () => { throw new ChainError("rpc_unreachable", "down"); });
    for (const q of ["", `?licence=${L1}`, "?kind=issue"]) {
      const res = await reg2.client.call(H(pending.GET), "GET", `/api/issuer/pending${q}`);
      expect([res.status, res.json.error]).toEqual([503, "chain_unreachable"]);
    }
    expect((await proposeIssue(reg1, "OIK-200011")).status).toBe(503);
    expect((await propose(reg2, { kind: "revoke", reason: "administrative" }, L2)).status).toBe(503);
    expect((await decide(reg2, approve.POST, pid, { code: freshCode(reg2) })).status).toBe(503);
    expect((await decide(reg2, reject.POST, pid)).status).toBe(503);
    expect((await decide(reg1, cancel.POST, pid)).status).toBe(503);
    // Nothing was closed or decided meanwhile.
    expect((await row(pid)).state).toBe("pending");
    onEpoch(EPOCH_D);
    expect(await list(reg2)).toContain(pid);
  });
});
