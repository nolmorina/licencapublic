/**
 * Account changes that give power need two administrators (decided 2026-11-26), through the route
 * handlers against the throwaway database (licenca_test). No Registry or chain is involved.
 *
 *  - create, enable, reset_password, reset_totp and role are proposed by one admin and approved by
 *    a different one, who is not the account concerned, with a current authenticator code;
 *  - an initial password has two parts: part 1 in the proposal's answer (proposer), part 2 in the
 *    approval's answer (approver); part 1 waits sealed in the action row and is gone once the
 *    action is no longer pending; neither part is ever in the audit log;
 *  - disabling an officer or registrar stays one admin, at once; disabling an ADMINISTRATOR is
 *    proposed and approved by two (never by the account concerned, which may reject it), nothing
 *    happens before the approval, and it is refused when fewer than two enabled administrators
 *    would remain (`below_minimum`: the operator's script does it); an actor whose credentials an
 *    admin issued today disables nobody (`credentials_recent`);
 *  - `no_approver`, `below_minimum`, `target_account`, `own_proposal`, `proposer_inactive`, `forbidden`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { approveStaff, closeStaff, proposeChange, proposeCreate, type Admin } from "../helpers/staff-actions";
import { ensureTestDatabase, resetStaffTables, stubStaffEnv } from "../helpers/staff-db";
import { client, enrol, useStepClock, type Handler } from "../helpers/staff-routes";

const up = await ensureTestDatabase();
stubStaffEnv();

const { createAccount, findByUsername } = await import("@/lib/server/auth/accounts");
const { query, close } = await import("@/lib/server/db");
const staff = await import("@/app/api/issuer/staff/route");
const activity = await import("@/app/api/issuer/staff/activity/route");
const licences = await import("@/app/api/issuer/licences/route");
const session = await import("@/app/api/issuer/session/route");

const H = (h: unknown) => h as Handler;
type Part = { part: number; value: string };
const PART = /^[a-km-zA-HJ-NP-Z2-9]{5}-[a-km-zA-HJ-NP-Z2-9]{5}$/;
type Action = { id: string; state: string; kind: string; approvers: number; target: { id: string | null; username: string; role: string }; newRole?: string; error?: string };

describe.skipIf(!up)("account actions need two administrators (PostgreSQL)", () => {
  let a1: Admin, a2: Admin, a3: Admin;
  let officerId: string;
  const idOf = async (username: string) => (await findByUsername(username))!.id;
  const make = async (username: string, role: "admin" | "registrar" | "officer", chamber: "oik" | "omk" = "oik"): Promise<Admin> => {
    const { initialPassword } = await createAccount({ username, displayName: username.toUpperCase(), chamber, role });
    const e = await enrol(username, initialPassword);
    return { client: e.client, secret: e.secret };
  };

  beforeAll(async () => {
    useStepClock();
    await resetStaffTables();
    a1 = await make("oik.admin", "admin");
    a2 = await make("oik.admin2", "admin");
    a3 = await make("oik.admin3", "admin");
    await make("oik.registrar1", "registrar");
    await make("oik.registrar2", "registrar");
    await make("oik.officer", "officer");
    officerId = await idOf("oik.officer");
  });
  afterAll(async () => {
    await close();
  });

  /** The sealed part 1 of an action, straight from its row. */
  const storedPart = async (id: string) => (await query<{ password_part1: string | null }>("SELECT password_part1 FROM staff_account_actions WHERE id = $1", [id]))[0].password_part1;
  const everything = async () => JSON.stringify(await query("SELECT * FROM staff_account_actions")) + JSON.stringify(await query("SELECT * FROM staff_audit"));

  it("create: the proposer gets part 1 only, the approver part 2 only; the owner signs in with part1-part2", async () => {
    const proposed = await proposeCreate(a1, { username: "oik.newbie", displayName: "New Officer", role: "officer" });
    expect(proposed.status).toBe(201);
    const action = proposed.json.action as Action;
    expect(action).toMatchObject({ kind: "create", state: "pending", approvers: 2, target: { id: null, username: "oik.newbie", role: "officer" } });
    const part1 = (proposed.json.passwordPart as Part);
    expect(part1.part).toBe(1);
    expect(part1.value).toMatch(PART);
    expect(proposed.text).not.toMatch(/initialPassword/);
    expect(await findByUsername("oik.newbie")).toBeNull();
    // Part 1 waits in the row, sealed only.
    const sealed = await storedPart(action.id);
    expect(sealed).toMatch(/^v1\./);
    expect(await everything()).not.toContain(part1.value);
    // The overview lists it, without any part.
    const overview = await a2.client.call(H(staff.GET), "GET", "/api/issuer/staff");
    expect((overview.json.actions as Action[]).map((x) => x.id)).toEqual([action.id]);
    expect(overview.text).not.toContain(part1.value);
    expect(overview.text).not.toContain(String(sealed));
    // Another create for the same username waits for this one; an existing username is taken.
    expect((await proposeCreate(a2, { username: "oik.newbie", displayName: "Again", role: "officer" })).json.error).toBe("pending_exists");
    expect((await proposeCreate(a2, { username: "oik.officer", displayName: "Again", role: "officer" })).json.error).toBe("username_taken");
    // The proposer cannot approve; a wrong code is refused.
    expect((await approveStaff(a1, action.id)).json.error).toBe("own_proposal");
    expect((await approveStaff(a2, action.id, "000000")).json.error).toBe("invalid_code");
    expect(await findByUsername("oik.newbie")).toBeNull();
    // Another admin approves: the account exists; this answer holds part 2 and nothing of part 1.
    const approved = await approveStaff(a2, action.id);
    expect(approved.status).toBe(200);
    expect(approved.json.action).toMatchObject({ state: "approved", decidedBy: { username: "oik.admin2" }, target: { username: "oik.newbie" } });
    const part2 = approved.json.passwordPart as Part;
    expect(part2.part).toBe(2);
    expect(part2.value).toMatch(PART);
    expect(approved.text).not.toContain(part1.value);
    expect(approved.json.initialPassword).toBeUndefined();
    const row = await findByUsername("oik.newbie");
    expect(row?.credentials_issued_by_admin_at).not.toBeNull();
    expect(row?.must_change_password).toBe(true);
    // Part 1 is gone from the row.
    expect(await storedPart(action.id)).toBeNull();
    // Neither part alone opens the account; together, in order, they do.
    for (const wrong of [part1.value, part2.value, `${part2.value}-${part1.value}`]) {
      const res = await client().call(H(session.POST), "POST", "/api/issuer/session", { username: "oik.newbie", password: wrong });
      expect(res.status).toBe(401);
    }
    await query("UPDATE staff_accounts SET failed_attempts = 0, locked_until = NULL WHERE username = 'oik.newbie'");
    const owner = await enrol("oik.newbie", `${part1.value}-${part2.value}`);
    expect(owner.secret).toBeTruthy();
    // Approving again: not pending.
    expect((await approveStaff(a3, action.id)).json.error).toBe("not_pending");
    // Nowhere else: not in the action rows, not in the audit log, not in the proposer's views.
    const stored = await everything();
    for (const secret of [part1.value, part2.value, `${part1.value}-${part2.value}`]) expect(stored).not.toContain(secret);
    expect((await a1.client.call(H(staff.GET), "GET", "/api/issuer/staff")).text).not.toContain(part2.value);
    expect((await a1.client.call(H(activity.GET), "GET", "/api/issuer/staff/activity")).text).not.toContain(part2.value);
    // Audit: the proposal by a1, the creation by a2 naming the proposer.
    const audit = await query<{ action: string; username: string; details: Record<string, unknown> }>(
      "SELECT action, username, details FROM staff_audit WHERE details->>'pendingId' = $1 AND outcome = 'success' ORDER BY id", [action.id]);
    expect(audit).toEqual([
      { action: "staff.propose", username: "oik.admin", details: { pendingId: action.id, kind: "create", target: null, targetUsername: "oik.newbie", role: "officer" } },
      { action: "staff.create", username: "oik.admin2", details: { target: row!.id, targetUsername: "oik.newbie", pendingId: action.id, proposedBy: "oik.admin", role: "officer" } },
    ]);
  });

  it("reset_password: the same split; part 1 is deleted on reject, cancel, expiry and failure", async () => {
    const officer = await idOf("oik.officer");
    // Approved: the owner signs in with part1-part2.
    const p = await proposeChange(a1, officer, { action: "reset_password" });
    expect(p.status).toBe(202);
    const action = p.json.action as Action;
    const part1 = (p.json.passwordPart as Part).value;
    expect(await storedPart(action.id)).toMatch(/^v1\./);
    const ok = await approveStaff(a2, action.id);
    const part2 = (ok.json.passwordPart as Part).value;
    expect(ok.text).not.toContain(part1);
    expect(await storedPart(action.id)).toBeNull();
    await enrol("oik.officer", `${part1}-${part2}`);
    // A proposal that issues no password carries no part.
    const totp = await proposeChange(a1, officer, { action: "reset_totp" });
    expect(totp.json.passwordPart).toBeUndefined();
    expect(await storedPart((totp.json.action as Action).id)).toBeNull();
    await closeStaff(a1, (totp.json.action as Action).id, "cancel");
    // Rejected, cancelled, expired: the stored part goes with the pending state.
    const rejected = (await proposeChange(a1, officer, { action: "reset_password" })).json.action as Action;
    expect(await storedPart(rejected.id)).not.toBeNull();
    await closeStaff(a2, rejected.id, "reject");
    expect(await storedPart(rejected.id)).toBeNull();
    const cancelled = (await proposeChange(a1, officer, { action: "reset_password" })).json.action as Action;
    await closeStaff(a1, cancelled.id, "cancel");
    expect(await storedPart(cancelled.id)).toBeNull();
    const expired = (await proposeChange(a1, officer, { action: "reset_password" })).json.action as Action;
    await query("UPDATE staff_account_actions SET expires_at = now() - interval '1 second' WHERE id = $1", [expired.id]);
    await a1.client.call(H(staff.GET), "GET", "/api/issuer/staff");
    expect(await query("SELECT state, password_part1 FROM staff_account_actions WHERE id = $1", [expired.id])).toEqual([{ state: "expired", password_part1: null }]);
    // Failed (a create that meets a username created in the meantime): gone too, and no part 2 is issued.
    const race = await proposeCreate(a1, { username: "oik.race0", displayName: "Race", role: "officer" });
    await createAccount({ username: "oik.race0", displayName: "By the script", chamber: "oik", role: "officer" });
    const failed = await approveStaff(a2, (race.json.action as Action).id);
    expect(failed.json.error).toBe("username_taken");
    expect(failed.json.passwordPart).toBeUndefined();
    expect(await query("SELECT state, password_part1 FROM staff_account_actions WHERE id = $1", [(race.json.action as Action).id])).toEqual([{ state: "failed", password_part1: null }]);
    // Only pending rows may hold a part (a constraint of the table).
    expect(await query("SELECT 1 FROM staff_account_actions WHERE state <> 'pending' AND password_part1 IS NOT NULL")).toEqual([]);
    expect(await everything()).not.toContain(part1);
  });

  it("a pending part 1 that cannot be unsealed (app secret changed) fails the action; no password is set", async () => {
    const officer = await idOf("oik.officer");
    const before = (await findByUsername("oik.officer"))!.password_hash;
    const action = (await proposeChange(a1, officer, { action: "reset_password" })).json.action as Action;
    // Sealed for another action: the id is bound to it, so it does not open here.
    const other = (await proposeCreate(a1, { username: "oik.sealtest", displayName: "Seal", role: "officer" })).json.action as Action;
    await query("UPDATE staff_account_actions SET password_part1 = (SELECT password_part1 FROM staff_account_actions WHERE id = $2) WHERE id = $1", [action.id, other.id]);
    const res = await approveStaff(a2, action.id);
    expect(res.status).toBe(400);
    expect(res.json).toEqual({ error: "invalid_input" });
    expect(await query("SELECT state, password_part1 FROM staff_account_actions WHERE id = $1", [action.id])).toEqual([{ state: "failed", password_part1: null }]);
    expect((await findByUsername("oik.officer"))!.password_hash).toBe(before);
    await closeStaff(a1, other.id, "cancel");
  });

  it("create that meets a username created in the meantime fails as username_taken", async () => {
    const action = (await proposeCreate(a1, { username: "oik.race", displayName: "Race", role: "officer" })).json.action as Action;
    await createAccount({ username: "oik.race", displayName: "By the script", chamber: "oik", role: "officer" });
    const res = await approveStaff(a2, action.id);
    expect(res.status).toBe(409);
    expect(res.json.error).toBe("username_taken");
    expect(res.json.passwordPart).toBeUndefined();
    const [row] = await query<{ state: string; result: unknown }>("SELECT state, result FROM staff_account_actions WHERE id = $1", [action.id]);
    expect(row).toEqual({ state: "failed", result: { error: "username_taken" } });
  });

  it("reject: any admin but the proposer; cancel: the proposer only; neither changes the account", async () => {
    const first = (await proposeChange(a1, officerId, { action: "reset_totp" })).json.action as Action;
    expect((await closeStaff(a1, first.id, "reject")).json.error).toBe("own_proposal");
    expect((await closeStaff(a2, first.id, "cancel")).json.error).toBe("forbidden");
    expect((await closeStaff(a2, first.id, "reject")).json.action).toMatchObject({ state: "rejected" });
    const second = (await proposeChange(a1, officerId, { action: "reset_password" })).json.action as Action;
    expect((await closeStaff(a1, second.id, "cancel")).json.action).toMatchObject({ state: "cancelled" });
    expect((await findByUsername("oik.officer"))?.totp_secret).not.toBeNull();
    // The account concerned may reject an action about itself.
    const aboutA2 = (await proposeChange(a1, await idOf("oik.admin2"), { action: "reset_totp" })).json.action as Action;
    expect(aboutA2.approvers).toBe(1); // a3 only: not a1 (proposer), not a2 (the account)
    expect((await closeStaff(a2, aboutA2.id, "reject")).json.action).toMatchObject({ state: "rejected" });
    const logged = await query<{ action: string }>(
      "SELECT action FROM staff_audit WHERE action IN ('staff.reject', 'staff.cancel') AND details->>'pendingId' = ANY($1) ORDER BY id", [[first.id, second.id, aboutA2.id]]);
    expect(logged.map((l) => l.action)).toEqual(["staff.reject", "staff.cancel", "staff.reject"]);
  });

  it("the account concerned cannot approve; a role change ends its sessions; the minimum holds", async () => {
    const a3id = await idOf("oik.admin3");
    const action = (await proposeChange(a1, a3id, { action: "role", role: "registrar" })).json.action as Action;
    expect(action).toMatchObject({ kind: "role", newRole: "registrar", target: { role: "admin" } });
    expect((await approveStaff(a3, action.id)).json.error).toBe("target_account");
    expect((await a3.client.call(H(staff.GET), "GET", "/api/issuer/staff")).status).toBe(200);
    const ok = await approveStaff(a2, action.id);
    expect(ok.status).toBe(200);
    expect(ok.json.account).toMatchObject({ role: "registrar" });
    expect(ok.json.passwordPart).toBeUndefined();
    // a3's session ended: it signs in again under its new role.
    expect((await a3.client.call(H(staff.GET), "GET", "/api/issuer/staff")).status).toBe(401);
    const [entry] = await query<{ details: Record<string, unknown> }>("SELECT details FROM staff_audit WHERE action = 'staff.role'");
    expect(entry.details).toMatchObject({ role: "registrar", fromRole: "admin", proposedBy: "oik.admin" });
    // Two admins left: neither can be moved out of the role (2 - 1 < 2).
    expect((await proposeChange(a1, await idOf("oik.admin2"), { action: "role", role: "officer" })).json.error).toBe("below_minimum");
    // Three registrars now: one may become an officer, then the next may not.
    const r1 = (await proposeChange(a1, await idOf("oik.registrar1"), { action: "role", role: "officer" })).json.action as Action;
    expect((await approveStaff(a2, r1.id)).status).toBe(200);
    expect((await proposeChange(a1, await idOf("oik.registrar2"), { action: "role", role: "officer" })).json.error).toBe("below_minimum");
    // The same role, or the admin's own account: refused.
    expect((await proposeChange(a1, officerId, { action: "role", role: "officer" })).json.error).toBe("invalid_input");
    expect((await proposeChange(a1, await idOf("oik.admin"), { action: "reset_totp" })).json.error).toBe("own_account");
  });

  it("disable: an officer or registrar at once, by one admin, with no minimum; enable: proposed and approved", async () => {
    expect((await proposeChange(a1, officerId, { action: "enable" })).json.error).toBe("invalid_input");
    const disabled = await proposeChange(a1, officerId, { action: "disable" });
    expect(disabled.status).toBe(200);
    expect(disabled.json.account).toMatchObject({ disabled: true });
    expect((await query("SELECT 1 FROM staff_audit WHERE action = 'staff.disable' AND outcome = 'success' AND details->>'target' = $1", [officerId])).length).toBe(1);
    const pending = (await proposeChange(a1, officerId, { action: "enable" })).json.action as Action;
    expect((await findByUsername("oik.officer"))?.disabled).toBe(true);
    const ok = await approveStaff(a2, pending.id);
    expect(ok.json.account).toMatchObject({ disabled: false });
    expect(ok.json.action).toMatchObject({ state: "approved" });
    // Malformed ids are a 404, never a 500.
    for (const bad of ["not-a-uuid", "00000000-0000-0000-0000-00000000000g", "------------------------------------"]) {
      expect((await proposeChange(a1, bad, { action: "disable" })).status).toBe(404);
      expect((await proposeChange(a1, bad, { action: "reset_totp" })).status).toBe(404);
    }
  });

  it("no_approver: a chamber with one admin, or where the only other admin is the account concerned; disabling is never refused", async () => {
    const m1 = await make("omk.admin", "admin", "omk");
    expect((await proposeCreate(m1, { username: "omk.helper", displayName: "Helper", role: "admin" })).json.error).toBe("no_approver");
    const m2 = await make("omk.admin2", "admin", "omk");
    const m2id = await idOf("omk.admin2");
    expect((await proposeChange(m1, m2id, { action: "reset_password" })).json.error).toBe("no_approver");
    expect((await proposeChange(m1, m2id, { action: "role", role: "officer" })).json.error).toBe("below_minimum");
    // Another chamber's account: not found.
    expect((await proposeChange(m1, officerId, { action: "reset_totp" })).status).toBe(404);
    expect((await approveStaff(m2, (await query<{ id: string }>("SELECT id FROM staff_account_actions LIMIT 1"))[0].id)).status).toBe(404);
    // Disabling the other admin would leave one: refused (the operator's `npm run staff:disable` does it).
    const res = await proposeChange(m1, m2id, { action: "disable" });
    expect(res.status).toBe(409);
    expect(res.json.error).toBe("below_minimum");
    expect((await m2.client.call(H(staff.GET), "GET", "/api/issuer/staff")).status).toBe(200);
    expect((await findByUsername("omk.admin2"))?.disabled).toBe(false);
    expect((await query("SELECT 1 FROM staff_audit WHERE action = 'staff.disable' AND outcome = 'denied' AND details->>'error' = 'below_minimum'")).length).toBe(1);
    expect((await query("SELECT 1 FROM staff_audit WHERE action = 'staff.propose' AND outcome = 'denied' AND details->>'error' = 'no_approver'")).length).toBe(2);
  });

  /** The omk administrators of the two disable tests below. */
  let d1: Admin, d2: Admin;

  it("disabling an administrator takes two: proposed, then approved by another admin who is not the account", async () => {
    d1 = await make("omk.dadmin1", "admin", "omk");
    d2 = await make("omk.dadmin2", "admin", "omk");
    const d3 = await make("omk.dadmin3", "admin", "omk");
    await make("omk.dofficer", "officer", "omk");
    await make("omk.dregistrar", "registrar", "omk");
    const d3id = await idOf("omk.dadmin3");
    // omk now has omk.admin, omk.admin2 and three more: five enabled administrators.
    const proposed = await proposeChange(d1, d3id, { action: "disable" });
    expect(proposed.status).toBe(202);
    expect(proposed.json.passwordPart).toBeUndefined();
    const action = proposed.json.action as Action;
    expect(action).toMatchObject({ kind: "disable", state: "pending", approvers: 3, target: { id: d3id, username: "omk.dadmin3", role: "admin" } });
    // Nothing is done to the account yet: enabled, still signed in.
    expect((await findByUsername("omk.dadmin3"))?.disabled).toBe(false);
    expect((await d3.client.call(H(staff.GET), "GET", "/api/issuer/staff")).status).toBe(200);
    expect((await query("SELECT 1 FROM staff_audit WHERE action = 'staff.disable' AND outcome = 'success' AND details->>'target' = $1", [d3id])).length).toBe(0);
    const [proposal] = await query<{ username: string; details: Record<string, unknown> }>(
      "SELECT username, details FROM staff_audit WHERE action = 'staff.propose' AND details->>'pendingId' = $1", [action.id]);
    expect(proposal).toEqual({ username: "omk.dadmin1", details: { pendingId: action.id, kind: "disable", target: d3id, targetUsername: "omk.dadmin3" } });
    // One request per account at a time.
    expect((await proposeChange(d2, d3id, { action: "disable" })).json.error).toBe("pending_exists");
    // Neither the proposer nor the account concerned can approve it, and the account concerned cannot
    // reject it either (a stolen admin account must not be able to block its own disabling).
    expect((await approveStaff(d1, action.id)).json.error).toBe("own_proposal");
    const self = await approveStaff(d3, action.id);
    expect(self.status).toBe(403);
    expect(self.json.error).toBe("target_account");
    const selfReject = await closeStaff(d3, action.id, "reject");
    expect(selfReject.status).toBe(403);
    expect(selfReject.json.error).toBe("target_account");
    // Another administrator may reject it.
    expect((await closeStaff(d2, action.id, "reject")).json.action).toMatchObject({ state: "rejected" });
    expect((await findByUsername("omk.dadmin3"))?.disabled).toBe(false);
    // Proposed again, approved by another administrator: disabled and signed out, in the approving step.
    const again = (await proposeChange(d1, d3id, { action: "disable" })).json.action as Action;
    const ok = await approveStaff(d2, again.id);
    expect(ok.status).toBe(200);
    expect(ok.json.passwordPart).toBeUndefined();
    expect(ok.json.account).toMatchObject({ username: "omk.dadmin3", disabled: true });
    expect(ok.json.action).toMatchObject({ state: "approved", decidedBy: { username: "omk.dadmin2" } });
    expect((await query("SELECT 1 FROM staff_sessions WHERE account_id = $1", [d3id])).length).toBe(0);
    expect((await d3.client.call(H(staff.GET), "GET", "/api/issuer/staff")).status).toBe(401);
    const [done] = await query<{ username: string; details: Record<string, unknown> }>(
      "SELECT username, details FROM staff_audit WHERE action = 'staff.disable' AND outcome = 'success' AND details->>'pendingId' = $1", [again.id]);
    expect(done).toEqual({ username: "omk.dadmin2", details: { target: d3id, targetUsername: "omk.dadmin3", pendingId: again.id, proposedBy: "omk.dadmin1" } });
    // The administrators' activity list shows it, naming the proposer.
    const entries = (await d1.client.call(H(activity.GET), "GET", "/api/issuer/staff/activity")).json.entries as { action: string; details: Record<string, unknown> }[];
    expect(entries.find((e) => e.action === "staff.disable" && e.details.pendingId === again.id)?.details).toMatchObject({ proposedBy: "omk.dadmin1", targetUsername: "omk.dadmin3" });
    // An administrator already disabled: nothing to propose.
    expect((await proposeChange(d1, d3id, { action: "disable" })).json.error).toBe("invalid_input");
    // Officers and registrars: still disabled at once, by one administrator.
    for (const name of ["omk.dofficer", "omk.dregistrar"]) {
      const res = await proposeChange(d1, await idOf(name), { action: "disable" });
      expect(res.status).toBe(200);
      expect(res.json.account).toMatchObject({ username: name, disabled: true });
      expect(res.json.action).toBeUndefined();
    }
    await query("UPDATE staff_accounts SET disabled = false WHERE username IN ('omk.dadmin3', 'omk.dofficer', 'omk.dregistrar')");
  });

  it("disabling an administrator: refused below two; stale at approval fails; an admin issued today disables nobody", async () => {
    // Two of the five omk administrators go (the operator's script), three remain: d1, d2, dadmin3.
    await query("UPDATE staff_accounts SET disabled = true WHERE username IN ('omk.admin', 'omk.admin2')");
    const d3id = await idOf("omk.dadmin3");
    // While it waits, the operator disables the account itself: the approval fails as stale, nothing else changes.
    const stale = (await proposeChange(d1, d3id, { action: "disable" })).json.action as Action;
    await query("UPDATE staff_accounts SET disabled = true WHERE id = $1", [d3id]);
    const failed = await approveStaff(d2, stale.id);
    expect(failed.status).toBe(400);
    expect(failed.json.error).toBe("invalid_input");
    expect(await query("SELECT state, result FROM staff_account_actions WHERE id = $1", [stale.id])).toEqual([{ state: "failed", result: { error: "invalid_input" } }]);
    // Now two enabled administrators: neither can be proposed for disabling (2 - 1 < 2); the operator's script does it.
    const below = await proposeChange(d1, await idOf("omk.dadmin2"), { action: "disable" });
    expect(below.status).toBe(409);
    expect(below.json.error).toBe("below_minimum");
    expect(await query("SELECT 1 FROM staff_account_actions WHERE target_username = 'omk.dadmin2' AND state = 'pending'")).toEqual([]);
    expect((await proposeChange(d1, await idOf("omk.dadmin1"), { action: "disable" })).json.error).toBe("own_account");
    // Three again; d1's credentials issued by another admin less than a day ago: it may disable nobody,
    // neither an officer at once nor an administrator by proposal.
    await query("UPDATE staff_accounts SET disabled = false WHERE id = $1", [d3id]);
    await query("UPDATE staff_accounts SET credentials_issued_by_admin_at = now() WHERE username = 'omk.dadmin1'");
    for (const name of ["omk.dofficer", "omk.dadmin3"]) {
      const recent = await proposeChange(d1, await idOf(name), { action: "disable" });
      expect(recent.status).toBe(403);
      expect(recent.json.error).toBe("credentials_recent");
      expect((await findByUsername(name))?.disabled).toBe(false);
    }
    await query("UPDATE staff_accounts SET credentials_issued_by_admin_at = now() - interval '25 hours' WHERE username = 'omk.dadmin1'");
    expect((await proposeChange(d1, await idOf("omk.dofficer"), { action: "disable" })).status).toBe(200);
    // Leave omk as the later tests expect it: its first two admins enabled.
    await query("UPDATE staff_accounts SET disabled = false WHERE username IN ('omk.admin', 'omk.admin2', 'omk.dofficer')");
  });

  it("an approver disabled or demoted since its session was read is refused (forbidden)", async () => {
    const reset = (await proposeChange(a1, officerId, { action: "reset_totp" })).json.action as Action;
    // a2's session is still in place, but its account is no longer an enabled administrator.
    await query("UPDATE staff_accounts SET role = 'registrar' WHERE username = 'oik.admin2'");
    const { approveAccountAction } = await import("@/lib/server/auth/account-actions");
    const a2id = await idOf("oik.admin2");
    await expect(approveAccountAction(reset.id, "oik", { accountId: a2id, username: "oik.admin2", chamber: "oik" })).rejects.toMatchObject({ code: "forbidden" });
    await query("UPDATE staff_accounts SET role = 'admin', disabled = true WHERE username = 'oik.admin2'");
    await expect(approveAccountAction(reset.id, "oik", { accountId: a2id, username: "oik.admin2", chamber: "oik" })).rejects.toMatchObject({ code: "forbidden" });
    await query("UPDATE staff_accounts SET disabled = false WHERE username = 'oik.admin2'");
    expect(await query("SELECT state FROM staff_account_actions WHERE id = $1", [reset.id])).toEqual([{ state: "pending" }]);
    expect((await findByUsername("oik.officer"))?.totp_secret).not.toBeNull();
    await closeStaff(a1, reset.id, "cancel");
  });

  it("an admin cannot approve an action whose proposer was disabled since; it can still be rejected", async () => {
    const t = (await proposeChange(a2, officerId, { action: "reset_totp" })).json.action as Action;
    // The operator disables a2 (`npm run staff:disable`: a1 cannot, it would leave one admin), then a1 cannot approve a2's proposal.
    expect((await proposeChange(a1, await idOf("oik.admin2"), { action: "disable" })).json.error).toBe("below_minimum");
    await query("UPDATE staff_accounts SET disabled = true WHERE username = 'oik.admin2'");
    const res = await approveStaff(a1, t.id);
    expect(res.status).toBe(409);
    expect(res.json.error).toBe("proposer_inactive");
    expect((await query("SELECT 1 FROM staff_audit WHERE action = 'staff.approve' AND outcome = 'denied' AND details->>'error' = 'proposer_inactive'")).length).toBe(1);
    expect((await closeStaff(a1, t.id, "reject")).json.action).toMatchObject({ state: "rejected" });
  });

  it("non-admins cannot propose or approve account actions", async () => {
    const officerClient = await make("oik.officer2", "officer");
    expect((await proposeCreate(officerClient, { username: "oik.x1", displayName: "X", role: "admin" })).status).toBe(403);
    expect((await officerClient.client.call(H(activity.GET), "GET", "/api/issuer/staff/activity")).status).toBe(403);
    expect((await officerClient.client.call(H(licences.GET), "GET", "/api/issuer/licences")).status).toBe(200);
  });

  it("proposals expire after 7 days, audited as system", async () => {
    // a1 is alone now (a2 disabled, a3 a registrar): bring a2 back as the operator would.
    await query("UPDATE staff_accounts SET disabled = false WHERE username = 'oik.admin2'");
    const action = (await proposeChange(a1, officerId, { action: "reset_totp" })).json.action as Action;
    await query("UPDATE staff_account_actions SET expires_at = now() - interval '1 second' WHERE id = $1", [action.id]);
    const overview = await a1.client.call(H(staff.GET), "GET", "/api/issuer/staff");
    expect((overview.json.actions as Action[]).find((x) => x.id === action.id)).toBeUndefined();
    const [row] = await query<{ state: string }>("SELECT state FROM staff_account_actions WHERE id = $1", [action.id]);
    expect(row.state).toBe("expired");
    const [entry] = await query<{ username: string; details: Record<string, unknown> }>("SELECT username, details FROM staff_audit WHERE action = 'staff.expire' AND details->>'pendingId' = $1", [action.id]);
    expect(entry).toEqual({ username: "system", details: { pendingId: action.id, kind: "reset_totp", targetUsername: "oik.officer" } });
  });

  it("activity: the chamber's successful account changes of the last 7 days, newest first", async () => {
    await query(
      "INSERT INTO staff_audit (at, username, chamber, action, outcome, details) VALUES (now() - interval '8 days', 'oik.admin', 'oik', 'staff.disable', 'success', '{}'::jsonb)",
    );
    await query("INSERT INTO staff_audit (username, chamber, action, outcome, details) VALUES ('staff-script', 'oik', 'staff.enable', 'success', '{\"via\":\"staff:enable\"}'::jsonb)");
    const res = await a1.client.call(H(activity.GET), "GET", "/api/issuer/staff/activity");
    const entries = res.json.entries as { action: string; chamber: string; outcome: string; at: string; username: string }[];
    expect(entries.length).toBeGreaterThan(10);
    expect(entries.every((e) => e.chamber === "oik" && e.outcome === "success" && e.action.startsWith("staff."))).toBe(true);
    expect(entries.map((e) => e.action)).toEqual(expect.arrayContaining(["staff.propose", "staff.create", "staff.role", "staff.disable", "staff.enable", "staff.reject", "staff.cancel", "staff.expire"]));
    expect(entries.some((e) => e.action === "staff.approve")).toBe(false);
    expect(entries[0]).toMatchObject({ action: "staff.enable", username: "staff-script" });
    const times = entries.map((e) => Date.parse(e.at));
    expect([...times].sort((x, y) => y - x)).toEqual(times);
    expect(entries.every((e) => Date.now() - Date.parse(e.at) < 7 * 86_400_000 + 3_600_000)).toBe(true);
  });

  it("an administrator whose credentials another administrator issued today cannot propose or approve account actions", async () => {
    // A chamber of its own, so earlier tests' changes do not matter.
    const b1 = await make("omk.xadmin1", "admin", "omk");
    const b2 = await make("omk.xadmin2", "admin", "omk");
    await make("omk.wofficer", "officer", "omk");
    const target = await idOf("omk.wofficer");
    // b1 proposes a new administrator, b2 approves: each holds half of its initial password.
    const proposed = await proposeCreate(b1, { username: "omk.wadmin9", displayName: "Fresh Admin", role: "admin" });
    expect(proposed.status).toBe(201);
    const approved = await approveStaff(b2, (proposed.json.action as Action).id);
    expect(approved.status).toBe(200);
    // Whoever signs in with that password (the new admin, or b1 and b2 together) is an admin, but not yet a second pair of hands.
    const e = await enrol("omk.wadmin9", `${(proposed.json.passwordPart as Part).value}-${(approved.json.passwordPart as Part).value}`);
    const fresh: Admin = { client: e.client, secret: e.secret };
    const refused = await proposeChange(fresh, target, { action: "reset_password" });
    expect(refused.status).toBe(403);
    expect(refused.json.error).toBe("credentials_recent");
    const waiting = (await proposeChange(b2, target, { action: "reset_password" })).json.action as Action;
    const approval = await approveStaff(fresh, waiting.id);
    expect(approval.status).toBe(403);
    expect(approval.json.error).toBe("credentials_recent");
    // A day later it may.
    await query("UPDATE staff_accounts SET credentials_issued_by_admin_at = now() - interval '25 hours' WHERE username = 'omk.wadmin9'");
    expect((await approveStaff(fresh, waiting.id)).status).toBe(200);
  });

});
