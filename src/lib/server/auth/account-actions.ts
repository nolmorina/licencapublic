/**
 * Account changes that give power take two administrators (decided 2026-11-26).
 *
 * One administrator PROPOSES creating an account, enabling one, issuing new credentials (password
 * or two-factor reset) or changing a role; nothing changes yet. A DIFFERENT administrator of the
 * same chamber, who is not the account concerned, APPROVES it with a current authenticator code
 * (checked by the route), and the change is made in the same transaction that closes the action.
 * Any administrator of the chamber but the proposer may REJECT it (the account concerned may);
 * the proposer may CANCEL it. A proposal expires after PENDING_DAYS.
 *
 * Disabling an OFFICER or REGISTRAR is not a proposal: one administrator, at once
 * (`disableAccount`), so a compromised account can be stopped, with no minimum. Disabling an enabled
 * ADMINISTRATOR is a proposal like the others (decided 2026-11-26): nothing is done to the account
 * (no early sign-out) until a different administrator, never the account concerned, approves it;
 * the account concerned may reject it. It is refused when fewer than MINIMUM_FOR_TWO_PERSON enabled
 * administrators would remain (`below_minimum`, checked again at the approval; the operator then
 * uses `npm run staff:disable`), so one administrator cannot lock the others out. An actor whose
 * own credentials an administrator issued less than CREDENTIALS_WAIT_HOURS ago disables nobody
 * (`credentials_recent`).
 *
 * Every proposal and decision of a chamber takes the chamber's advisory lock, so the counts behind
 * `below_minimum` and `no_approver` cannot be raced by two approvals at once.
 *
 * An initial password (create, reset_password) has two parts, so no single administrator ever knows
 * it: PART 1 is made at the proposal and returned to the PROPOSER once; until the approval it waits
 * in the action row ONLY sealed (AES-256-GCM under the app secret, bound to the action's id), and it
 * is deleted from the row when the action is approved, fails, is rejected, cancelled or expires.
 * PART 2 is made at the approval and returned to the APPROVER once. The password set is
 * `${part1}-${part2}`. Neither part is ever in clear in the database, nor in the audit log.
 * Credentials issued here count as issued by an administrator (`credentials_issued_by_admin_at`),
 * so the account waits CREDENTIALS_WAIT_HOURS before any two-person action, account actions
 * included (`credentials_recent`): the approver who was handed a new administrator's initial
 * password cannot sign in as that administrator and approve their own proposals the same day.
 * Credentials from the staff script are exempt, as for licence actions.
 */
import { randomUUID } from "node:crypto";
import type { OfficeErrorCode, PasswordPart, StaffAccountDto, StaffActionDto, StaffActionKind, StaffActionState, StaffProposed } from "../../api-types";
import type { IssuerId } from "../../licence/profile";
import type { QueryResultRow } from "pg";
import { query, transaction } from "../db";
import { toDto as accountDto, isUuid, type AccountRow } from "./accounts";
import { auditQuietly, auditWith, type AuditActor } from "./audit";
import { decryptSecret, encryptSecret, hashPassword, randomPasswordPart } from "./crypto";
import { appKey } from "./secret";
import { PENDING_DAYS, credentialsTooRecent } from "./pending";
import { MINIMUM_FOR_TWO_PERSON, type StaffRole } from "./roles";

export type AccountActionErrorCode = Extract<
  OfficeErrorCode,
  "own_account" | "not_found" | "pending_exists" | "invalid_input" | "below_minimum" | "no_approver" | "username_taken" | "not_pending"
  | "own_proposal" | "target_account" | "proposer_inactive" | "forbidden" | "credentials_recent"
>;

export class AccountActionError extends Error {
  constructor(public readonly code: AccountActionErrorCode) {
    super(code);
    this.name = "AccountActionError";
  }
}

/** HTTP status of each refusal. */
export function accountActionStatus(code: AccountActionErrorCode): number {
  switch (code) {
    case "not_found": return 404;
    case "invalid_input": return 400;
    case "own_proposal": case "target_account": case "forbidden": case "credentials_recent": return 403;
    default: return 409;
  }
}

type Q = <Row extends QueryResultRow = QueryResultRow>(text: string, values?: readonly unknown[]) => Promise<Row[]>;

interface Row {
  id: string;
  chamber: IssuerId;
  kind: StaffActionKind;
  target_id: string | null;
  target_username: string;
  input: { displayName?: string; role?: StaffRole; fromRole?: StaffRole };
  state: StaffActionState;
  proposed_by: string;
  proposed_at: Date;
  expires_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  result: { account?: string; error?: string } | null;
  /** Part 1 of the initial password, sealed; null once the action left 'pending'. */
  password_part1: string | null;
  t_display: string | null;
  t_role: StaffRole | null;
  p_username: string;
  p_display: string;
  d_username: string | null;
  d_display: string | null;
  approvers: string;
}

const SELECT = `SELECT a.*, ta.display_name AS t_display, ta.role AS t_role,
    pa.username AS p_username, pa.display_name AS p_display, da.username AS d_username, da.display_name AS d_display,
    (SELECT count(*) FROM staff_accounts x
      WHERE x.chamber = a.chamber AND x.role = 'admin' AND NOT x.disabled AND x.id <> a.proposed_by
        AND x.id IS DISTINCT FROM a.target_id) AS approvers
  FROM staff_account_actions a
  JOIN staff_accounts pa ON pa.id = a.proposed_by
  LEFT JOIN staff_accounts ta ON ta.id = a.target_id
  LEFT JOIN staff_accounts da ON da.id = a.decided_by`;

function toDto(r: Row): StaffActionDto {
  const create = r.kind === "create";
  return {
    id: r.id,
    chamber: r.chamber,
    kind: r.kind,
    target: {
      id: r.target_id,
      username: r.target_username,
      displayName: (create && !r.t_display ? r.input.displayName : r.t_display) ?? r.input.displayName ?? "",
      // For `create`, the role asked for; otherwise the account's role now.
      role: (create ? r.input.role : r.t_role) ?? r.input.fromRole ?? "officer",
    },
    ...(r.kind === "role" && r.input.role ? { newRole: r.input.role } : {}),
    state: r.state,
    proposedBy: { id: r.proposed_by, username: r.p_username, displayName: r.p_display },
    proposedAt: r.proposed_at.toISOString(),
    expiresAt: r.expires_at.toISOString(),
    decidedBy: r.decided_by ? { id: r.decided_by, username: r.d_username ?? "", displayName: r.d_display ?? "" } : null,
    decidedAt: r.decided_at ? r.decided_at.toISOString() : null,
    ...(r.state === "failed" && r.result?.error ? { error: r.result.error } : {}),
    approvers: Number(r.approvers),
  };
}

/** Part 1 of an action's initial password, sealed for its row (the action's id is the associated data). */
const partContext = (actionId: string) => `account-action:${actionId}:password-part1`;
const sealPart = (actionId: string, part: string) => encryptSecret(appKey("initial-password"), part, partContext(actionId));
const unsealPart = (actionId: string, sealed: string) => decryptSecret(appKey("initial-password"), sealed, partContext(actionId));
const issuesPassword = (kind: StaffActionKind) => kind === "create" || kind === "reset_password";

/** One chamber's proposals and decisions, one at a time. */
const lockChamber = (q: Q, chamber: IssuerId) => q("SELECT pg_advisory_xact_lock(hashtext($1))", [`staff-accounts:${chamber}`]);

async function readFull(q: Q, id: string): Promise<StaffActionDto> {
  const [row] = await q<Row>(`${SELECT} WHERE a.id = $1`, [id]);
  return toDto(row);
}

/** The chamber's pending account actions, oldest first. */
export async function listAccountActions(chamber: IssuerId): Promise<StaffActionDto[]> {
  const rows = await query<Row>(`${SELECT} WHERE a.chamber = $1 AND a.state = 'pending' ORDER BY a.proposed_at ASC`, [chamber]);
  return rows.map(toDto);
}

/** Marks account actions past their days as expired, each with an audit entry (actor "system"). */
export async function expireAccountActions(): Promise<void> {
  const expired = await query<{ id: string; chamber: IssuerId; kind: StaffActionKind; target_username: string }>(
    `UPDATE staff_account_actions SET state = 'expired', decided_at = now(), password_part1 = NULL WHERE state = 'pending' AND expires_at <= now()
     RETURNING id, chamber, kind, target_username`,
  );
  for (const e of expired)
    await auditQuietly({ accountId: null, username: "system", chamber: e.chamber }, {
      action: "staff.expire", outcome: "success", details: { pendingId: e.id, kind: e.kind, targetUsername: e.target_username },
    });
}

async function enabledInRole(q: Q, chamber: IssuerId, role: StaffRole): Promise<number> {
  const [row] = await q<{ n: string }>("SELECT count(*) AS n FROM staff_accounts WHERE chamber = $1 AND role = $2 AND NOT disabled", [chamber, role]);
  return Number(row.n);
}

/** Would taking `target` out of its role leave fewer than MINIMUM_FOR_TWO_PERSON enabled admins (or registrars)? */
async function belowMinimum(q: Q, target: Pick<AccountRow, "chamber" | "role" | "disabled">): Promise<boolean> {
  if (target.disabled || (target.role !== "admin" && target.role !== "registrar")) return false;
  return (await enabledInRole(q, target.chamber, target.role)) - 1 < MINIMUM_FOR_TWO_PERSON;
}

export type AccountProposal =
  | { kind: "create"; username: string; displayName: string; role: StaffRole }
  | { kind: "enable" | "reset_password" | "reset_totp" | "disable"; targetId: string }
  | { kind: "role"; targetId: string; role: StaffRole };

/**
 * Records a proposal (nothing changes yet) and its `staff.propose` audit entry, in one transaction.
 * `proposer` is a signed-in admin of `chamber`. For `create` and `reset_password` the answer holds
 * part 1 of the initial password (shown to the proposer once; stored only sealed).
 */
export async function proposeAccountAction(chamber: IssuerId, proposer: AuditActor & { accountId: string }, p: AccountProposal): Promise<StaffProposed> {
  try {
    return await transaction(async (q) => {
      await lockChamber(q, chamber);
      return await proposeLocked(q, chamber, proposer, p);
    });
  } catch (err) {
    if ((err as { code?: string }).code === "23505") throw new AccountActionError("pending_exists");
    throw err;
  }
}

/**
 * The acting administrator as it stands NOW (row locked for the transaction): disabled or demoted
 * since its session was read, it is refused (`forbidden`), as approveAccountAction does.
 */
async function assertStillAdmin(q: Q, accountId: string, chamber: IssuerId): Promise<void> {
  const [me] = await q<{ role: string; disabled: boolean; chamber: string }>("SELECT role, disabled, chamber FROM staff_accounts WHERE id = $1 FOR SHARE", [accountId]);
  if (!me || me.disabled || me.role !== "admin" || me.chamber !== chamber) throw new AccountActionError("forbidden");
}

/** The body of `proposeAccountAction`, inside a transaction that already holds the chamber's lock. */
async function proposeLocked(q: Q, chamber: IssuerId, proposer: AuditActor & { accountId: string }, p: AccountProposal): Promise<StaffProposed> {
  await assertStillAdmin(q, proposer.accountId, chamber);
  if (await credentialsTooRecent(q, proposer.accountId)) throw new AccountActionError("credentials_recent");
  let targetId: string | null = null;
  let targetUsername: string;
  let input: Row["input"] = {};
  if (p.kind === "create") {
    targetUsername = p.username;
    if ((await q("SELECT 1 FROM staff_accounts WHERE username = $1", [p.username])).length) throw new AccountActionError("username_taken");
    if ((await q("SELECT 1 FROM staff_account_actions WHERE chamber = $1 AND target_username = $2 AND state = 'pending'", [chamber, p.username])).length)
      throw new AccountActionError("pending_exists");
    input = { displayName: p.displayName, role: p.role };
  } else {
    if (!isUuid(p.targetId)) throw new AccountActionError("not_found");
    const [target] = await q<AccountRow>("SELECT * FROM staff_accounts WHERE id = $1 FOR UPDATE", [p.targetId]);
    if (!target || target.chamber !== chamber) throw new AccountActionError("not_found");
    if (target.id === proposer.accountId) throw new AccountActionError("own_account");
    targetId = target.id;
    targetUsername = target.username;
    if ((await q("SELECT 1 FROM staff_account_actions WHERE chamber = $1 AND target_username = $2 AND state = 'pending'", [chamber, target.username])).length)
      throw new AccountActionError("pending_exists");
    if (p.kind === "enable" && !target.disabled) throw new AccountActionError("invalid_input");
    if (p.kind === "disable") {
      // Only an enabled administrator is disabled by two; anyone else is disabled at once (disableAccount).
      if (target.disabled || target.role !== "admin") throw new AccountActionError("invalid_input");
      if (await belowMinimum(q, target)) throw new AccountActionError("below_minimum");
    }
    if (p.kind === "role") {
      if (p.role === target.role) throw new AccountActionError("invalid_input");
      if (await belowMinimum(q, target)) throw new AccountActionError("below_minimum");
      input = { role: p.role, fromRole: target.role };
    }
  }
  const [{ n }] = await q<{ n: string }>(
    `SELECT count(*) AS n FROM staff_accounts WHERE chamber = $1 AND role = 'admin' AND NOT disabled AND id <> $2 AND id IS DISTINCT FROM $3::uuid`,
    [chamber, proposer.accountId, targetId],
  );
  if (Number(n) === 0) throw new AccountActionError("no_approver");
  // The id is made here so part 1 can be sealed to it before the row is written.
  const id = randomUUID();
  const part1 = issuesPassword(p.kind) ? randomPasswordPart() : null;
  await q(
    `INSERT INTO staff_account_actions (id, chamber, kind, target_id, target_username, input, state, proposed_by, expires_at, password_part1)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'pending', $7, now() + make_interval(days => $8), $9)`,
    [id, chamber, p.kind, targetId, targetUsername, JSON.stringify(input), proposer.accountId, PENDING_DAYS, part1 === null ? null : sealPart(id, part1)],
  );
  await auditWith(q, proposer, {
    action: "staff.propose", outcome: "success",
    details: { pendingId: id, kind: p.kind, target: targetId, targetUsername, ...(input.role ? { role: input.role } : {}), ...(input.fromRole ? { fromRole: input.fromRole } : {}) },
  });
  const action = await readFull(q, id);
  return part1 === null ? { action } : { action, passwordPart: { part: 1, value: part1 } satisfies PasswordPart };
}

export interface ApprovedAccountAction {
  action: StaffActionDto;
  account: StaffAccountDto;
  /** `create` and `reset_password`: part 2 of the initial password, for the approver only. */
  passwordPart?: PasswordPart;
}

/**
 * A `create` that met an existing username: the action is closed as failed (committed), and this
 * is thrown so the route answers 409 `username_taken`.
 */
export class AccountActionFailed extends Error {
  constructor(public readonly code: "username_taken" | "invalid_input", public readonly action: StaffActionDto) {
    super(code);
    this.name = "AccountActionFailed";
  }
}

/**
 * Approves and executes a pending account action, in ONE transaction with row locks: still pending
 * and not expired, approver neither the proposer nor the target, proposer still an enabled admin,
 * for a role change the minimum again; the approver still an enabled admin of the chamber (its row
 * locked: `forbidden` otherwise). The success audit entry is written in the same transaction.
 * The approver's code was checked by the route before this is called.
 *
 * `create` / `reset_password`: part 2 is made here; part 1 is unsealed from the row, the password
 * `${part1}-${part2}` is hashed and set, and part 1 is deleted from the row in the same transaction.
 * An action whose part 1 is missing or cannot be unsealed (APP_SECRET changed) fails as
 * `invalid_input` and must be proposed again.
 */
export async function approveAccountAction(id: string, chamber: IssuerId, approver: AuditActor & { accountId: string }): Promise<ApprovedAccountAction> {
  if (!isUuid(id)) throw new AccountActionError("not_found");
  // Hashing is slow: done before the transaction, for the kinds that issue a password. The sealed
  // part 1 read here must still be the row's inside the transaction (it is, while the row is pending).
  const peek = await query<{ kind: StaffActionKind; password_part1: string | null }>(
    "SELECT kind, password_part1 FROM staff_account_actions WHERE id = $1 AND chamber = $2", [id, chamber]);
  if (!peek.length) throw new AccountActionError("not_found");
  const needsPassword = issuesPassword(peek[0].kind);
  const sealed = peek[0].password_part1;
  let part1: string | null = null;
  if (needsPassword && sealed) {
    try {
      part1 = unsealPart(id, sealed);
    } catch {
      part1 = null;
    }
  }
  const part2 = part1 !== null ? randomPasswordPart() : null;
  const hash = part1 !== null && part2 !== null ? await hashPassword(`${part1}-${part2}`) : null;

  let failed = null as AccountActionFailed | null;
  const done = await transaction(async (q) => {
    await lockChamber(q, chamber);
    const [row] = await q<Row & { expired: boolean }>(
      "SELECT *, expires_at <= now() AS expired FROM staff_account_actions WHERE id = $1 AND chamber = $2 FOR UPDATE",
      [id, chamber],
    );
    if (!row) throw new AccountActionError("not_found");
    if (row.state !== "pending" || row.expired) throw new AccountActionError("not_pending");
    if (row.proposed_by === approver.accountId) throw new AccountActionError("own_proposal");
    if (row.target_id !== null && row.target_id === approver.accountId) throw new AccountActionError("target_account");
    const [proposer] = await q<{ username: string; role: string; disabled: boolean; chamber: string }>(
      "SELECT username, role, disabled, chamber FROM staff_accounts WHERE id = $1 FOR SHARE",
      [row.proposed_by],
    );
    if (!proposer || proposer.disabled || proposer.role !== "admin" || proposer.chamber !== chamber) throw new AccountActionError("proposer_inactive");
    // The approver as it stands NOW (disabled or demoted since its session was read: refused).
    const [me] = await q<{ role: string; disabled: boolean; chamber: string }>("SELECT role, disabled, chamber FROM staff_accounts WHERE id = $1 FOR SHARE", [approver.accountId]);
    if (!me || me.disabled || me.role !== "admin" || me.chamber !== chamber) throw new AccountActionError("forbidden");
    if (await credentialsTooRecent(q, approver.accountId)) throw new AccountActionError("credentials_recent");

    const fail = async (code: "username_taken" | "invalid_input") => {
      await q("UPDATE staff_account_actions SET state = 'failed', decided_by = $2, decided_at = now(), result = $3::jsonb, password_part1 = NULL WHERE id = $1",
        [id, approver.accountId, JSON.stringify({ error: code })]);
      await auditWith(q, approver, { action: "staff.approve", outcome: "failure", details: { pendingId: id, error: code } });
      failed = new AccountActionFailed(code, await readFull(q, id));
      return null;
    };

    if (needsPassword && (hash === null || row.password_part1 !== sealed)) return fail("invalid_input");

    let account: AccountRow;
    if (row.kind === "create") {
      const role = row.input.role;
      const displayName = row.input.displayName;
      if (!role || !displayName) return fail("invalid_input");
      const [created] = await q<AccountRow>(
        `INSERT INTO staff_accounts (username, display_name, chamber, role, password_hash, must_change_password, credentials_issued_by_admin_at)
         VALUES ($1, $2, $3, $4, $5, true, now()) ON CONFLICT (username) DO NOTHING RETURNING *`,
        [row.target_username, displayName, chamber, role, hash],
      );
      if (!created) return fail("username_taken");
      account = created;
    } else {
      const [target] = await q<AccountRow>("SELECT * FROM staff_accounts WHERE id = $1 FOR UPDATE", [row.target_id]);
      if (!target || target.chamber !== chamber) return fail("invalid_input");
      switch (row.kind) {
        case "enable":
          [account] = await q<AccountRow>("UPDATE staff_accounts SET disabled = false, updated_at = now() WHERE id = $1 RETURNING *", [target.id]);
          break;
        case "reset_password":
          [account] = await q<AccountRow>(
            `UPDATE staff_accounts SET password_hash = $2, must_change_password = true, totp_secret = NULL, totp_pending = NULL,
               totp_last_step = NULL, totp_approval_step = NULL, failed_attempts = 0, locked_until = NULL,
               code_failed_attempts = 0, code_locked_until = NULL, credentials_issued_by_admin_at = now(),
               updated_at = now() WHERE id = $1 RETURNING *`,
            [target.id, hash],
          );
          await q("DELETE FROM staff_sessions WHERE account_id = $1", [target.id]);
          break;
        case "reset_totp":
          [account] = await q<AccountRow>(
            `UPDATE staff_accounts SET totp_secret = NULL, totp_pending = NULL, totp_last_step = NULL, totp_approval_step = NULL,
               code_failed_attempts = 0, code_locked_until = NULL, credentials_issued_by_admin_at = now(), updated_at = now()
             WHERE id = $1 RETURNING *`,
            [target.id],
          );
          await q("DELETE FROM staff_sessions WHERE account_id = $1", [target.id]);
          break;
        case "disable":
          // Still an enabled administrator, and two enabled administrators remain after it.
          if (target.disabled || target.role !== "admin") return fail("invalid_input");
          if (await belowMinimum(q, target)) throw new AccountActionError("below_minimum");
          [account] = await q<AccountRow>("UPDATE staff_accounts SET disabled = true, updated_at = now() WHERE id = $1 RETURNING *", [target.id]);
          await q("DELETE FROM staff_sessions WHERE account_id = $1", [target.id]);
          break;
        case "role": {
          const next = row.input.role;
          if (!next || next === target.role) return fail("invalid_input");
          if (await belowMinimum(q, target)) throw new AccountActionError("below_minimum");
          [account] = await q<AccountRow>("UPDATE staff_accounts SET role = $2, updated_at = now() WHERE id = $1 RETURNING *", [target.id, next]);
          // A role change ends the account's sessions: it signs in again under the new role.
          await q("DELETE FROM staff_sessions WHERE account_id = $1", [target.id]);
          break;
        }
      }
    }
    await q(
      `UPDATE staff_account_actions SET state = 'approved', decided_by = $2, decided_at = now(), target_id = $3, result = $4::jsonb, password_part1 = NULL WHERE id = $1`,
      [id, approver.accountId, account.id, JSON.stringify({ account: account.id })],
    );
    await auditWith(q, approver, {
      action: `staff.${row.kind}`, outcome: "success",
      details: {
        target: account.id, targetUsername: account.username, pendingId: id, proposedBy: proposer.username,
        ...(row.input.role ? { role: row.input.role } : {}), ...(row.input.fromRole ? { fromRole: row.input.fromRole } : {}),
      },
    });
    return { action: await readFull(q, id), account: accountDto(account) };
  });
  if (failed) throw failed;
  if (!done) throw new Error("unreachable");
  return part2 !== null ? { ...done, passwordPart: { part: 2, value: part2 } } : done;
}

/**
 * Rejects (any admin of the chamber but the proposer; the account concerned may) or cancels (the
 * proposer only) a pending account action, with its audit entry, in one transaction.
 */
export async function closeAccountAction(id: string, chamber: IssuerId, actor: AuditActor & { accountId: string }, how: "rejected" | "cancelled"): Promise<StaffActionDto> {
  if (!isUuid(id)) throw new AccountActionError("not_found");
  return transaction(async (q) => {
    const [row] = await q<{ state: StaffActionState; proposed_by: string; expired: boolean; kind: StaffActionKind; target_username: string; target_id: string | null }>(
      "SELECT state, proposed_by, kind, target_username, target_id, expires_at <= now() AS expired FROM staff_account_actions WHERE id = $1 AND chamber = $2 FOR UPDATE",
      [id, chamber],
    );
    if (!row) throw new AccountActionError("not_found");
    if (row.state !== "pending" || row.expired) throw new AccountActionError("not_pending");
    await assertStillAdmin(q, actor.accountId, chamber);
    if (how === "rejected" && row.proposed_by === actor.accountId) throw new AccountActionError("own_proposal");
    // An administrator cannot stop their own disabling: otherwise a stolen admin account could reject every request against it.
    if (how === "rejected" && row.kind === "disable" && row.target_id === actor.accountId) throw new AccountActionError("target_account");
    if (how === "cancelled" && row.proposed_by !== actor.accountId) throw new AccountActionError("forbidden");
    await q("UPDATE staff_account_actions SET state = $2, decided_by = $3, decided_at = now(), password_part1 = NULL WHERE id = $1", [id, how, actor.accountId]);
    await auditWith(q, actor, {
      action: how === "rejected" ? "staff.reject" : "staff.cancel", outcome: "success",
      details: { pendingId: id, kind: row.kind, targetUsername: row.target_username },
    });
    return readFull(q, id);
  });
}

/** What a disable request did: an officer or registrar is disabled at once; an enabled administrator is proposed. */
export type DisableOutcome = { account: StaffAccountDto } | { proposed: StaffProposed };

/**
 * Disables an account of `chamber`, in one transaction under the chamber's lock. Refused first: the
 * actor's own account (`own_account`); an actor whose credentials an administrator issued less than
 * CREDENTIALS_WAIT_HOURS ago (`credentials_recent`).
 *
 * An ADMINISTRATOR is not disabled here: the request becomes a `disable` PROPOSAL (nothing changes
 * until a different administrator approves; refusals as for `proposeAccountAction`: `pending_exists`,
 * `invalid_input` when already disabled, `below_minimum`, `no_approver`). Anyone else is disabled at once (one
 * administrator, no minimum): its sessions end and the `staff.disable` audit entry is written.
 */
export async function disableAccount(chamber: IssuerId, actor: AuditActor & { accountId: string }, targetId: string): Promise<DisableOutcome> {
  if (!isUuid(targetId)) throw new AccountActionError("not_found");
  try {
    return await transaction(async (q) => {
      await lockChamber(q, chamber);
      const [target] = await q<AccountRow>("SELECT * FROM staff_accounts WHERE id = $1 FOR UPDATE", [targetId]);
      if (!target || target.chamber !== chamber) throw new AccountActionError("not_found");
      if (target.id === actor.accountId) throw new AccountActionError("own_account");
      await assertStillAdmin(q, actor.accountId, chamber);
      if (await credentialsTooRecent(q, actor.accountId)) throw new AccountActionError("credentials_recent");
      // An administrator: a proposal (an already disabled one is refused there as invalid_input).
      if (target.role === "admin") return { proposed: await proposeLocked(q, chamber, actor, { kind: "disable", targetId: target.id }) };
      const [row] = await q<AccountRow>("UPDATE staff_accounts SET disabled = true, updated_at = now() WHERE id = $1 RETURNING *", [target.id]);
      await q("DELETE FROM staff_sessions WHERE account_id = $1", [target.id]);
      await auditWith(q, actor, { action: "staff.disable", outcome: "success", details: { target: target.id, targetUsername: target.username } });
      return { account: accountDto(row) };
    });
  } catch (err) {
    if ((err as { code?: string }).code === "23505") throw new AccountActionError("pending_exists");
    throw err;
  }
}
