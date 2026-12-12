/**
 * The two-person rule for issuing new licences, revocation, withdrawal, correction and measures of
 * the Ethical Council.
 *
 * ISSUING a new licence (kind `issue`, decided by the owner 2026-11-27) is proposed by an officer or a
 * registrar and approved by a different registrar, like a correction. One kind covers one licence and
 * a batch: input `{ licences: IssueInput[] }`, 1..BATCH_LIMIT rows, each validated with
 * issueInputSchema at proposal time. There is no licence TAR id before issuing: the action's
 * licence_id and licence_key are NULL, licence_number is the number for a one-licence proposal and
 * NULL for a batch (migration 0009). A licence NUMBER may be in at most one open issue proposal of the
 * chamber (table staff_pending_issue_numbers, released by a trigger when the action closes): a second
 * proposal naming it is refused `pending_exists`. The proposal route also refuses, best effort, a
 * number already in the register or retired (`duplicate_licence`); the authoritative checks stay in
 * issueLicence, inside the chamber's write unit, at approval. The input keeps each new holder's name
 * and licence details in this database from the proposal on, also after the action closes (as a
 * correction keeps the old and new name); the audit log gets the number (one licence) or the row
 * count (a batch), never a name. On approval the rows are issued one at a time through issueLicence
 * (each its own `licence.issue` audit row naming the approver, with the proposer in `proposedBy`);
 * the action ends `approved` when at least one licence was issued (something was written), `failed`
 * when none was; `result.licences` says what happened to each row.
 *
 * A measure (open a procedure, impose a measure, close one: kind `measure`) is proposed by a
 * registrar and approved by a different registrar, like a revocation (decided 2026-11-27). Its
 * audit entries never name the licence (`licenceFields`); this table keeps it (proposer, approver,
 * licence) for accountability, and no route an administrator may call reads it.
 *
 * A registrar PROPOSES a revocation or withdrawal, an officer or registrar a correction (the same
 * inputs the action takes); the proposal is stored here and nothing is written to any Registry. A
 * DIFFERENT registrar of the same chamber APPROVES it (after giving a current authenticator code,
 * checked by the route) or REJECTS it; the proposer may CANCEL it. A proposal is refused
 * (`no_approver`) when the chamber has no other enabled registrar who could approve it.
 * On approval the action is claimed (state `executing`) in one transaction, so two approvers can
 * never run it twice; the existing service function then runs, and the outcome is recorded
 * (`approved` with the new version or notice, or `failed` with the error code).
 *
 * One open (pending or executing) action per licence, enforced by a unique index (issue proposals have
 * no licence yet: their numbers are held instead, see above). A proposal
 * expires after 7 days. An `executing` row older than 15 minutes (the server stopped mid-write)
 * is marked `failed` with "interrupted": the register must then be checked by hand.
 *
 * Two more rules, checked in the transaction that records the proposal or claims the action:
 *  - An account whose credentials an ADMINISTRATOR issued (created, password or two-factor reset
 *    through the office) less than CREDENTIALS_WAIT_HOURS ago may neither propose nor approve
 *    (`credentials_recent`). Otherwise the chamber's one admin could reset two registrars, sign in as
 *    both, and be the "two persons". Credentials from the staff script (operator's shell) are exempt.
 *  - An action whose proposer has since been disabled, or no longer has a role that may propose it
 *    (registrar for a revocation, withdrawal or measure; officer or registrar for a correction or an
 *    issue), cannot be
 *    approved (`proposer_inactive`); another registrar can still reject it.
 *  - The approver must still be an enabled registrar of the chamber when the action is claimed
 *    (its row locked): disabled or demoted since its session was read, it is refused (`forbidden`).
 *    The same holds for the proposer when proposing, and for whoever rejects or cancels.
 *
 * A PENDING correction never holds up an urgent revocation or withdrawal (decided 2026-11-26): when a
 * registrar proposes one on a licence whose open action is a pending (not executing) correction, the
 * correction is closed as `rejected` by that registrar with result `{"superseded": <new id>}`, audited
 * `proposal.reject`, in the same transaction as the new proposal. Any other open action still
 * answers `pending_exists`.
 *
 * EVERY PROPOSAL BELONGS TO ONE RUN OF THE CHAIN (decided 2026-11-28, migration 0012). A wipe of the
 * chain and the Registry stores keeps this database, and the local chain then hands out the same
 * contract addresses, so the same TAR ids, to new records: a proposal matched by TAR id alone would
 * show on, block (`pending_exists`), or be approved against a stranger's licence, and an open issue
 * proposal would hold its number. So each row stores the chain epoch it was made on
 * (`chain_epoch`, from ../service `chainEpoch`: chain id plus the hash of block 1), and every read
 * here (the open list, a licence's actions, the issue history, getAction, claiming, rejecting,
 * cancelling, the one-open-action and number checks) sees only rows of the CURRENT epoch; any other
 * row, and a row from before the migration (NULL), answers `not_found`. Open rows (pending or
 * executing) of another or NULL epoch are CLOSED by `settleEpoch` on every expiry sweep and inside
 * every proposal's transaction: state `expired`, result `{"chainReset": true}` added, one
 * `proposal.expire` audit row each (`via: "chain_reset"`), so their unique slot and their numbers
 * (the trigger) are freed. Open ISSUE proposals of a chain that had no block 1 yet (epoch
 * `<chain>:empty`) carry no TAR id and are adopted into that chain's first real epoch instead. When
 * the epoch cannot be read (node down), these functions throw the ChainError: the routes answer 503,
 * never an empty list or `not_found`.
 */
import type { AnchorStep, CorrectionBefore, CorrectionChanges, OfficeErrorCode, PendingActionDto, PendingKind, PendingState } from "../../api-types";
import type { IssueInput } from "../../licence/types";
import type { IssuerId } from "../../licence/profile";
import type { MeasureInput } from "../../licence/measure";
import { parseTarId } from "../../registry/tar-id";
import type { QueryResultRow } from "pg";
import { randomUUID } from "node:crypto";
import { query, transaction } from "../db";
import { isUuid } from "./accounts";
import { auditQuietly, auditWith, type AuditActor } from "./audit";

export const PENDING_DAYS = 7;
/**
 * Hours after an administrator issues an account's credentials before the account may take part in a
 * two-person action. The office's texts (issuer.errors.credentials_recent) name this number: change
 * them with it.
 */
export const CREDENTIALS_WAIT_HOURS = 24;
const STUCK_MINUTES = 15;

/**
 * The inputs of each kind. A MEASURE's input holds its category in clear in this database from the
 * proposal on (also after the action closes): the one place outside the sealed record where it
 * exists. It is never copied into the audit log, and the pending list shows measure proposals only to
 * roles with `measures.read` (registrars).
 */
export type PendingInput =
  | { reason: "disciplinary_decision" | "administrative" | "holder_request" | "issued_in_error" }
  | { category: "court_order" | "privacy_authority_order" | "chamber_decision" }
  | { changes: CorrectionChanges; before: CorrectionBefore }
  | MeasureInput
  | { licences: IssueInput[] };

export type PendingErrorCode = Extract<
  OfficeErrorCode,
  "pending_exists" | "not_pending" | "own_proposal" | "forbidden" | "not_found" | "credentials_recent" | "proposer_inactive" | "no_approver"
>;

export class PendingError extends Error {
  /** `fields`: for `pending_exists` on an issue proposal, the rows whose numbers are taken ("licences.<i>.licenceNumber"). */
  constructor(public readonly code: PendingErrorCode, public readonly fields?: string[]) {
    super(code);
    this.name = "PendingError";
  }
}

/** HTTP status of each refusal. */
export function pendingErrorStatus(code: PendingErrorCode): number {
  if (code === "not_found") return 404;
  if (code === "own_proposal" || code === "forbidden" || code === "credentials_recent") return 403;
  return 409;
}

/** The roles that may propose (and so must still hold, for approval) each kind of action. */
export const PROPOSER_ROLES: Record<PendingKind, readonly string[]> = {
  revoke: ["registrar"],
  withdraw: ["registrar"],
  amend: ["officer", "registrar"],
  measure: ["registrar"],
  issue: ["officer", "registrar"],
};

/** The same licence in any spelling of its TAR id. */
export function licenceKey(tarId: string): string {
  const { chainId, contract } = parseTarId(tarId);
  return `${chainId}:${contract.toLowerCase()}`;
}

interface Row {
  id: string;
  chamber: IssuerId;
  kind: PendingKind;
  licence_id: string | null;
  licence_number: string | null;
  input: PendingActionDto["input"];
  state: PendingState;
  proposed_by: string;
  proposed_at: Date;
  expires_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  result: PendingActionDto["result"];
  p_username: string;
  p_display: string;
  d_username: string | null;
  d_display: string | null;
}

const SELECT = `SELECT p.*, pa.username AS p_username, pa.display_name AS p_display, da.username AS d_username, da.display_name AS d_display
  FROM staff_pending_actions p JOIN staff_accounts pa ON pa.id = p.proposed_by LEFT JOIN staff_accounts da ON da.id = p.decided_by`;

function toDto(r: Row): PendingActionDto {
  return {
    id: r.id, chamber: r.chamber, kind: r.kind, licenceId: r.licence_id, licenceNumber: r.licence_number, input: r.input, state: r.state,
    proposedBy: { id: r.proposed_by, username: r.p_username, displayName: r.p_display },
    proposedAt: r.proposed_at.toISOString(), expiresAt: r.expires_at.toISOString(),
    decidedBy: r.decided_by ? { id: r.decided_by, username: r.d_username ?? "", displayName: r.d_display ?? "" } : null,
    decidedAt: r.decided_at ? r.decided_at.toISOString() : null,
    result: r.result,
  };
}

type Expired = { id: string; chamber: IssuerId; licence_id: string | null; licence_number: string | null; kind: PendingKind; rows: number | null };

/** Where the current chain epoch comes from: ../service `chainEpoch`; tests set their own. */
export type ChainEpochSource = (options: { fresh?: boolean }) => Promise<string>;
const serviceEpoch: ChainEpochSource = async (options) => (await import("../service")).chainEpoch(options);
let epochSource: ChainEpochSource = serviceEpoch;

/** For tests: the epoch the functions here use (null restores the chain's). */
export function setChainEpochSource(source: ChainEpochSource | null): void {
  epochSource = source ?? serviceEpoch;
}

/** The current chain epoch; `fresh` where a decision depends on it. Throws ChainError when the node cannot say. */
export function currentEpoch(fresh = false): Promise<string> {
  return epochSource({ fresh });
}

const EMPTY_SUFFIX = ":empty";

/**
 * Closes, in the caller's transaction, every open (pending or executing) action of an epoch other
 * than `epoch` (NULL included) as expired with `chainReset`, auditing each once (`proposal.expire`,
 * actor system; a measure's without the licence, as `licenceFields` does). Before that, open ISSUE
 * proposals of the same chain made while it had no block 1 (`<chain>:empty`) are moved into `epoch`.
 * Safe when two requests race: the UPDATEs lock the rows, and a row the other transaction already
 * closed no longer matches.
 */
export async function settleEpoch(q: Q, epoch: string): Promise<number> {
  if (!epoch.endsWith(EMPTY_SUFFIX)) {
    const empty = epoch.slice(0, epoch.lastIndexOf(":")) + EMPTY_SUFFIX;
    await q("UPDATE staff_pending_actions SET chain_epoch = $1 WHERE chain_epoch = $2 AND kind = 'issue' AND state IN ('pending', 'executing')", [epoch, empty]);
  }
  const closed = await q<Expired>(
    `UPDATE staff_pending_actions
        SET state = 'expired', decided_at = coalesce(decided_at, now()), result = coalesce(result, '{}'::jsonb) || '{"chainReset": true}'::jsonb
      WHERE state IN ('pending', 'executing') AND chain_epoch IS DISTINCT FROM $1
     RETURNING id, chamber, licence_id, licence_number, kind,
       CASE WHEN kind = 'issue' THEN jsonb_array_length(input->'licences') END AS rows`,
    [epoch],
  );
  for (const e of closed)
    await auditWith(q, { accountId: null, username: "system", chamber: e.chamber }, {
      action: "proposal.expire", outcome: "success", ...licenceFields(e.kind, e.licence_id, e.licence_number),
      details: { pendingId: e.id, kind: e.kind, via: "chain_reset", ...(e.rows !== null ? { rows: e.rows } : {}) },
    });
  return closed.length;
}

/** Marks proposals past their 7 days as expired, and stuck executions as failed. Returns the expired ones (for the audit log). */
export async function expireStale(): Promise<Expired[]> {
  const expired = await query<Expired>(
    `UPDATE staff_pending_actions SET state = 'expired', decided_at = now() WHERE state = 'pending' AND expires_at <= now()
     RETURNING id, chamber, licence_id, licence_number, kind,
       CASE WHEN kind = 'issue' THEN jsonb_array_length(input->'licences') END AS rows`,
  );
  await query(
    // An issue batch keeps the rows it recorded as it went (progress), so the licences already issued stay named.
    `UPDATE staff_pending_actions SET state = 'failed', result = coalesce(result, '{}'::jsonb) || '{"error":"interrupted"}'::jsonb
      WHERE state = 'executing' AND decided_at < now() - make_interval(mins => $1)`,
    [STUCK_MINUTES],
  );
  return expired;
}

/**
 * settleEpoch() for the current epoch (a ChainError when it cannot be read), then expireStale(),
 * with one audit entry per expired proposal (actor "system"); a measure's without the licence (see ./audit).
 */
export async function expireAndAudit(): Promise<void> {
  const epoch = await currentEpoch();
  await transaction((q) => settleEpoch(q, epoch));
  for (const e of await expireStale())
    await auditQuietly({ accountId: null, username: "system", chamber: e.chamber }, {
      action: "proposal.expire", outcome: "success", ...licenceFields(e.kind, e.licence_id, e.licence_number),
      details: { pendingId: e.id, kind: e.kind, ...(e.rows !== null ? { rows: e.rows } : {}) },
    });
}

/**
 * The licence fields of an audit entry about a pending action: the licence's TAR id and number;
 * nothing for a MEASURE (administrators read the audit log; the licence stays in this table); for an
 * ISSUE only the number, and only when the proposal has exactly one licence (null for a batch: its
 * row count goes in the details, `kindDetails`).
 */
export function licenceFields(kind: PendingKind, licenceId: string | null, licenceNumber: string | null): { licenceId?: string | null; licenceNumber?: string | null } {
  if (kind === "measure") return {};
  if (kind === "issue") return { licenceNumber };
  return { licenceId, licenceNumber };
}

/** The `kind` of an audit entry about a pending action, with the row count (`rows`) for an issue. */
export function kindDetails(action: Pick<PendingActionDto, "kind" | "input">): { kind: PendingKind; rows?: number } {
  return action.kind === "issue" ? { kind: action.kind, rows: action.input.licences?.length ?? 0 } : { kind: action.kind };
}

export async function propose(args: {
  /** licenceId and licenceNumber: null and (number or null) for an issue proposal; see the header. */
  chamber: IssuerId; kind: PendingKind; licenceId: string | null; licenceNumber: string | null; input: PendingInput; proposedBy: string;
  /** Who is proposing, for the audit entry of a correction this proposal supersedes. */
  actor?: AuditActor;
}): Promise<PendingActionDto> {
  // Read fresh: the proposal is tied to the chain run it was made on (see the header).
  const epoch = await currentEpoch(true);
  try {
    const id = await transaction(async (q) => {
      // Rows of another run of the chain give up their slot and their numbers first.
      await settleEpoch(q, epoch);
      // The proposer as it stands NOW: disabled or no longer in a role that may propose this since its session was read.
      await assertActor(q, args.proposedBy, args.chamber, PROPOSER_ROLES[args.kind]);
      // The account row is locked, so a reset by an admin cannot slip in between the check and the insert.
      if (await credentialsTooRecent(q, args.proposedBy)) throw new PendingError("credentials_recent");
      // Somebody else must be able to approve it: another enabled registrar of the chamber.
      const [{ n }] = await q<{ n: string }>(
        "SELECT count(*) AS n FROM staff_accounts WHERE chamber = $1 AND role = 'registrar' AND NOT disabled AND id <> $2",
        [args.chamber, args.proposedBy],
      );
      if (Number(n) === 0) throw new PendingError("no_approver");
      const isIssue = args.kind === "issue";
      if (isIssue !== (args.licenceId === null)) throw new Error("an issue proposal has no licence id; every other kind has one");
      const key = args.licenceId === null ? null : licenceKey(args.licenceId);
      const newId = randomUUID();
      if (args.kind === "revoke" || args.kind === "withdraw") {
        // A pending correction gives way to a revocation or withdrawal; anything else open stays and
        // the insert below answers pending_exists.
        const [open] = await q<{ id: string; kind: PendingKind; state: PendingState }>(
          "SELECT id, kind, state FROM staff_pending_actions WHERE chamber = $1 AND licence_key = $2 AND chain_epoch = $3 AND state IN ('pending', 'executing') FOR UPDATE",
          [args.chamber, key, epoch],
        );
        if (open && open.kind === "amend" && open.state === "pending") {
          await q(
            "UPDATE staff_pending_actions SET state = 'rejected', decided_by = $2, decided_at = now(), result = $3::jsonb WHERE id = $1",
            [open.id, args.proposedBy, JSON.stringify({ superseded: newId })],
          );
          await auditWith(q, args.actor ?? { accountId: args.proposedBy, username: null, chamber: args.chamber }, {
            action: "proposal.reject", outcome: "success", licenceId: args.licenceId, licenceNumber: args.licenceNumber,
            details: { pendingId: open.id, kind: "amend", supersededBy: newId },
          });
        }
      }
      await q(
        `INSERT INTO staff_pending_actions (id, chamber, kind, licence_id, licence_key, licence_number, input, state, proposed_by, expires_at, chain_epoch)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'pending', $8, now() + make_interval(days => $9), $10)`,
        [newId, args.chamber, args.kind, args.licenceId, key, args.licenceNumber, JSON.stringify(args.input), args.proposedBy, PENDING_DAYS, epoch],
      );
      if (isIssue) {
        const numbers = "licences" in args.input ? args.input.licences.map((l) => l.licenceNumber) : [];
        // Which of them another open issue proposal of the chamber already names (for the answer's
        // fields); the unique index refuses them anyway, also in a race (pending_exists without fields).
        const taken = await q<{ licence_number: string }>(
          "SELECT licence_number FROM staff_pending_issue_numbers WHERE chamber = $1 AND licence_number = ANY($2::text[])",
          [args.chamber, numbers],
        );
        if (taken.length) {
          const set = new Set(taken.map((t) => t.licence_number));
          throw new PendingError("pending_exists", numbers.flatMap((n, i) => (set.has(n) ? [`licences.${i}.licenceNumber`] : [])));
        }
        await q(
          "INSERT INTO staff_pending_issue_numbers (pending_id, chamber, licence_number) SELECT $1, $2, unnest($3::text[])",
          [newId, args.chamber, numbers],
        );
      }
      return newId;
    });
    return (await actionIn(id, args.chamber, epoch))!;
  } catch (err) {
    if ((err as { code?: string }).code === "23505") throw new PendingError("pending_exists");
    throw err;
  }
}

type Q = <Row extends QueryResultRow = QueryResultRow>(text: string, values?: readonly unknown[]) => Promise<Row[]>;

/** The acting account as it stands now (row locked): enabled, of the chamber, in one of `roles`; else `forbidden`. */
async function assertActor(q: Q, accountId: string, chamber: IssuerId, roles: readonly string[]): Promise<void> {
  const [me] = await q<{ role: string; disabled: boolean; chamber: string }>("SELECT role, disabled, chamber FROM staff_accounts WHERE id = $1 FOR SHARE", [accountId]);
  if (!me || me.disabled || me.chamber !== chamber || !roles.includes(me.role)) throw new PendingError("forbidden");
}

/** True when an administrator issued the account's credentials less than CREDENTIALS_WAIT_HOURS ago (row locked for the transaction). */
export async function credentialsTooRecent(q: Q, accountId: string): Promise<boolean> {
  const [row] = await q<{ recent: boolean }>(
    `SELECT coalesce(credentials_issued_by_admin_at > now() - make_interval(hours => $2), false) AS recent
       FROM staff_accounts WHERE id = $1 FOR SHARE`,
    [accountId, CREDENTIALS_WAIT_HOURS],
  );
  // An account that is gone cannot take part at all.
  return row ? row.recent : true;
}

/** An action of the chamber made on the current run of the chain; null for any other (see the header). */
export async function getAction(id: string, chamber: IssuerId): Promise<PendingActionDto | null> {
  if (!isUuid(id)) return null;
  return actionIn(id, chamber, await currentEpoch());
}

async function actionIn(id: string, chamber: IssuerId, epoch: string): Promise<PendingActionDto | null> {
  const rows = await query<Row>(`${SELECT} WHERE p.id = $1 AND p.chamber = $2 AND p.chain_epoch = $3`, [id, chamber, epoch]);
  return rows[0] ? toDto(rows[0]) : null;
}

/** How many issue proposals `listIssueActions` returns at most. */
export const ISSUE_LIST_MAX = 50;

/**
 * A chamber's open actions (pending and executing), oldest first; or every action of one licence,
 * newest first (issue proposals have no licence: they are in the first list while open, and in
 * listIssueActions in any state).
 */
export async function listActions(chamber: IssuerId, licenceId?: string): Promise<PendingActionDto[]> {
  const epoch = await currentEpoch();
  const rows = licenceId
    ? await query<Row>(`${SELECT} WHERE p.chamber = $1 AND p.licence_key = $2 AND p.chain_epoch = $3 ORDER BY p.proposed_at DESC LIMIT 20`, [chamber, licenceKey(licenceId), epoch])
    : await query<Row>(`${SELECT} WHERE p.chamber = $1 AND p.state IN ('pending', 'executing') AND p.chain_epoch = $2 ORDER BY p.proposed_at ASC`, [chamber, epoch]);
  return rows.map(toDto);
}

/** A chamber's issue proposals of the current run of the chain, in any state, newest first, at most ISSUE_LIST_MAX. */
export async function listIssueActions(chamber: IssuerId): Promise<PendingActionDto[]> {
  const epoch = await currentEpoch();
  const rows = await query<Row>(`${SELECT} WHERE p.chamber = $1 AND p.kind = 'issue' AND p.chain_epoch = $3 ORDER BY p.proposed_at DESC LIMIT $2`, [chamber, ISSUE_LIST_MAX, epoch]);
  return rows.map(toDto);
}

/**
 * Claims a pending action for execution by `approverId`: still pending, not expired, of this
 * chamber, and not the approver's own proposal; its proposer still enabled in a role that may
 * propose it (PROPOSER_ROLES); the approver still an enabled registrar of the chamber (`forbidden`
 * otherwise) whose credentials were not freshly issued by an admin. Atomic (row locks), so it runs
 * once at most.
 */
export async function claimForApproval(id: string, chamber: IssuerId, approverId: string): Promise<PendingActionDto> {
  if (!isUuid(id)) throw new PendingError("not_found");
  // Fresh: an action of another run of the chain is never claimed (not_found).
  const epoch = await currentEpoch(true);
  return transaction(async (q) => {
    const [row] = await q<{ state: PendingState; proposed_by: string; expired: boolean; kind: PendingKind }>(
      "SELECT state, proposed_by, kind, expires_at <= now() AS expired FROM staff_pending_actions WHERE id = $1 AND chamber = $2 AND chain_epoch = $3 FOR UPDATE",
      [id, chamber, epoch],
    );
    if (!row) throw new PendingError("not_found");
    if (row.state !== "pending" || row.expired) throw new PendingError("not_pending");
    if (row.proposed_by === approverId) throw new PendingError("own_proposal");
    const [proposer] = await q<{ role: string; disabled: boolean }>("SELECT role, disabled FROM staff_accounts WHERE id = $1 FOR SHARE", [row.proposed_by]);
    if (!proposer || proposer.disabled || !PROPOSER_ROLES[row.kind].includes(proposer.role)) throw new PendingError("proposer_inactive");
    const [me] = await q<{ role: string; disabled: boolean; chamber: string }>("SELECT role, disabled, chamber FROM staff_accounts WHERE id = $1 FOR SHARE", [approverId]);
    if (!me || me.disabled || me.role !== "registrar" || me.chamber !== chamber) throw new PendingError("forbidden");
    if (await credentialsTooRecent(q, approverId)) throw new PendingError("credentials_recent");
    await q("UPDATE staff_pending_actions SET state = 'executing', decided_by = $2, decided_at = now() WHERE id = $1", [id, approverId]);
    const [full] = await q<Row>(`${SELECT} WHERE p.id = $1`, [id]);
    return toDto(full);
  });
}

/**
 * The result so far of an executing issue action, written after each row: if the server stops
 * mid-batch, the stuck-execution sweep keeps it (adding `error: "interrupted"`), so the licences
 * already issued stay named on the action.
 */
export async function recordProgress(id: string, result: NonNullable<PendingActionDto["result"]>): Promise<void> {
  await query("UPDATE staff_pending_actions SET result = $2::jsonb WHERE id = $1 AND state = 'executing'", [id, JSON.stringify(result)]);
}

export async function finish(id: string, state: "approved" | "failed", result: NonNullable<PendingActionDto["result"]>): Promise<void> {
  await query("UPDATE staff_pending_actions SET state = $2, result = $3::jsonb WHERE id = $1 AND state = 'executing'", [id, state, JSON.stringify(result)]);
}

/**
 * Rejects (a different registrar) or cancels (the proposer only) a pending action.
 */
export async function close(id: string, chamber: IssuerId, actorId: string, how: "rejected" | "cancelled"): Promise<PendingActionDto> {
  if (!isUuid(id)) throw new PendingError("not_found");
  // Fresh: an action of another run of the chain is never rejected or cancelled (not_found).
  const epoch = await currentEpoch(true);
  return transaction(async (q) => {
    const [row] = await q<{ state: PendingState; proposed_by: string; expired: boolean }>(
      "SELECT state, proposed_by, expires_at <= now() AS expired FROM staff_pending_actions WHERE id = $1 AND chamber = $2 AND chain_epoch = $3 FOR UPDATE",
      [id, chamber, epoch],
    );
    if (!row) throw new PendingError("not_found");
    if (row.state !== "pending" || row.expired) throw new PendingError("not_pending");
    if (how === "rejected" && row.proposed_by === actorId) throw new PendingError("own_proposal");
    if (how === "cancelled" && row.proposed_by !== actorId) throw new PendingError("forbidden");
    // As it stands now: a registrar to reject; the proposer, still enabled in the chamber, to cancel.
    await assertActor(q, actorId, chamber, how === "rejected" ? ["registrar"] : ["officer", "registrar", "admin"]);
    await q("UPDATE staff_pending_actions SET state = $2, decided_by = $3, decided_at = now() WHERE id = $1", [id, how, actorId]);
    const [full] = await q<Row>(`${SELECT} WHERE p.id = $1`, [id]);
    return toDto(full);
  });
}

export type StepListener = (step: AnchorStep) => void;
