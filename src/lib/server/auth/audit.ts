/**
 * The audit log of the Chamber office. One row per sign-in (success and failure), sign-out,
 * password or two-factor change, account management action and licence action: when, who,
 * chamber, action, licence TAR id and number when there is one, outcome, and small details.
 *
 * Rows of a session that became active WITHOUT an authenticator code (the local test switch
 * DEV_NO_AUTHENTICATOR, ./second-factor.ts; `staff_sessions.second_factor` false) carry
 * `secondFactor: "off"`, and so does every row of a request whose approval was made without a code
 * (./approval.ts), even from a session that did pass a code. The marker comes from the actor
 * (`AuditActor.secondFactor`, filled by guard.ts `auditActor` and the sign-in routes from the
 * session), never from the switch's current state.
 *
 * Never written to it: passwords, codes, secrets, tokens, or a holder's data beyond the licence
 * number. `details` takes only short scalar values from a fixed list of keys.
 *
 * MEASURES (decided 2026-11-27): a row about a measure (`measure.*`, or any row whose `kind` is
 * "measure": proposing, claiming, approving, rejecting, cancelling and expiring a measure proposal)
 * names NEITHER the licence (TAR id, number) NOR a certificate: administrators read this log, and a
 * `standing.issue` row ties a certificate id to its licence. Such a row keeps the actor, the time,
 * the action, the measure record's id, its action and stage, and the number of certificates it
 * cancelled. The callers leave those fields out; `auditWith` drops them again in case one does not.
 * Which licence a measure proposal concerns stays in staff_pending_actions, which no admin route reads.
 *
 * ISSUE PROPOSALS (2026-11-27, issuing takes two people): `proposal.*` rows of kind "issue" carry the
 * licence number when the proposal has exactly one licence, else none, and the row count (`rows`);
 * each licence issued on approval gets its `licence.issue` row (TAR id, number, version) with the
 * APPROVER as actor and the proposer's username in `proposedBy`, a batch its `licence.batch` row.
 * Never the holder's name: it stays in the proposal's input (staff_pending_actions).
 *
 * CERTIFICATES (2026-11-27): a certificate states the measures in force. Its `standing.issue` row
 * names the licence and the certificate only, never whether it states a measure; a refused issue
 * records `not_issued` both when the licence is not valid and when an officer was refused because a
 * measure is in force (`standingIssueAuditError` in ./office.ts).
 */
import type { AuditEntryDto, AuditPage } from "../../api-types";
import type { IssuerId } from "../../licence/profile";
import type { QueryResultRow } from "pg";
import { query } from "../db";

export type AuditOutcome = "success" | "failure" | "denied";

/** The keys `details` may hold. Anything else is dropped. */
const DETAIL_KEYS = new Set([
  "reason", "category", "event", "version", "error", "stage", "role", "target", "targetUsername", "pendingId", "kind",
  "issued", "failed", "rows", "lockedFor", "via", "count", "notice", "fromRole", "proposedBy", "fields", "supersededBy",
  // Measures and good-standing certificates. Never the measure's category: admins read this log.
  "measureId", "measureAction", "certificateId", "cancelledCertificates",
  // "off" on every row of a session that passed no authenticator code, or of an approval made without one.
  "secondFactor",
]);

/** True for an entry about a measure: it must name no licence and no certificate (see the header). */
export function isMeasureEntry(event: Pick<AuditEvent, "action" | "details">): boolean {
  return event.action.startsWith("measure.") || event.details?.kind === "measure";
}

export interface AuditActor {
  accountId: string | null;
  username: string | null;
  chamber: IssuerId | null;
  /** "off": this row is written for a session, or an approval, that passed no authenticator code. */
  secondFactor?: "off";
}

export interface AuditEvent {
  action: string;
  outcome: AuditOutcome;
  licenceId?: string | null;
  licenceNumber?: string | null;
  details?: Record<string, unknown>;
}

function cleanDetails(details: Record<string, unknown> = {}): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(details)) {
    if (!DETAIL_KEYS.has(key)) continue;
    if (value === null || typeof value === "number" || typeof value === "boolean") out[key] = value;
    else if (typeof value === "string") out[key] = value.slice(0, 120);
  }
  return out;
}

/**
 * Records one event. An audit write that fails is logged to the console and rethrown: an action
 * that cannot be audited must not be reported as done silently. Callers record BEFORE answering.
 */
export async function audit(actor: AuditActor, event: AuditEvent): Promise<void> {
  await auditWith(query, actor, event);
}

type Q = <Row extends QueryResultRow = QueryResultRow>(text: string, values?: readonly unknown[]) => Promise<Row[]>;

/** Like audit(), on a given query function: inside a transaction the entry commits or rolls back with the change. */
export async function auditWith(q: Q, actor: AuditActor, event: AuditEvent): Promise<void> {
  if (isMeasureEntry(event)) {
    const { certificateId: _c, ...details } = event.details ?? {};
    void _c;
    event = { ...event, licenceId: null, licenceNumber: null, details };
  }
  // A staff account acting without having given a code (a session or an approval under the local
  // test switch): the row says so. Never for the system actor or an unknown username.
  if (actor.accountId !== null && actor.secondFactor === "off") event = { ...event, details: { ...event.details, secondFactor: "off" } };
  await q(
    `INSERT INTO staff_audit (account_id, username, chamber, action, outcome, licence_id, licence_number, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [
      actor.accountId, actor.username, actor.chamber, event.action, event.outcome,
      event.licenceId ?? null, event.licenceNumber ?? null, JSON.stringify(cleanDetails(event.details)),
    ],
  );
}

/** Like audit(), but never throws (for a failure path that is already answering with an error). */
export async function auditQuietly(actor: AuditActor, event: AuditEvent): Promise<void> {
  try {
    await audit(actor, event);
  } catch (err) {
    console.error(`[audit] could not record ${event.action}: ${err instanceof Error ? err.message : "unknown"}`);
  }
}

/**
 * True when the chamber's log retires this number: the `licence.retire_number` row written (with
 * audit(), which throws) BEFORE every withdrawal is attempted (./office.ts), or, for entries older
 * than that row, a successful direct withdrawal (`licence.withdraw`) or approved withdrawal
 * proposal. After a withdrawal the stored copies may be erased (tombstones carry no number), so this
 * log is the chamber's list of retired numbers, and a retired number is never issued again. Throws
 * DatabaseError when the database cannot be read: the caller must then refuse to issue.
 *
 * The log does not record the chain: a number retired on one chain stays retired after the chain
 * (or a switch to another chain) starts afresh with the same database.
 */
export async function licenceNumberRetired(chamber: IssuerId, licenceNumber: string): Promise<boolean> {
  const rows = await query(
    `SELECT 1 FROM staff_audit
      WHERE chamber = $1 AND licence_number = $2 AND outcome = 'success'
        AND (action IN ('licence.retire_number', 'licence.withdraw') OR (action = 'proposal.approve' AND details->>'kind' = 'withdraw'))
      LIMIT 1`,
    [chamber, licenceNumber],
  );
  return rows.length > 0;
}

export const AUDIT_PAGE_SIZE = 50;

interface AuditRow {
  id: string;
  at: Date;
  username: string | null;
  chamber: IssuerId | null;
  action: string;
  outcome: AuditOutcome;
  licence_id: string | null;
  licence_number: string | null;
  details: Record<string, string | number | boolean | null>;
  total: string;
}

/** One chamber's log, newest first. `page` starts at 1. */
export async function auditLog(chamber: IssuerId, page: number): Promise<AuditPage> {
  const p = Number.isSafeInteger(page) && page >= 1 ? page : 1;
  const rows = await query<AuditRow>(
    `SELECT id::text, at, username, chamber, action, outcome, licence_id, licence_number, details, count(*) OVER () AS total
       FROM staff_audit WHERE chamber = $1 ORDER BY at DESC, id DESC LIMIT $2 OFFSET $3`,
    [chamber, AUDIT_PAGE_SIZE, (p - 1) * AUDIT_PAGE_SIZE],
  );
  let total = rows.length ? Number(rows[0].total) : 0;
  if (!rows.length && p > 1) total = Number((await query<{ n: string }>("SELECT count(*) AS n FROM staff_audit WHERE chamber = $1", [chamber]))[0].n);
  const entries: AuditEntryDto[] = rows.map((r) => ({
    id: r.id, at: r.at.toISOString(), username: r.username, chamber: r.chamber, action: r.action, outcome: r.outcome,
    licenceId: r.licence_id, licenceNumber: r.licence_number, details: r.details,
  }));
  return { entries, page: p, pageSize: AUDIT_PAGE_SIZE, total };
}

/** The account-management actions of a chamber's log (the administrators' activity list). */
export const STAFF_ACTIVITY_ACTIONS = [
  "staff.create", "staff.enable", "staff.disable", "staff.reset_password", "staff.reset_totp", "staff.role",
  "staff.propose", "staff.reject", "staff.cancel", "staff.expire",
] as const;

/** The chamber's successful account changes of the last `days` days, newest first, at most 100. */
export async function staffActivity(chamber: IssuerId, days = 7): Promise<AuditEntryDto[]> {
  const rows = await query<Omit<AuditRow, "total">>(
    `SELECT id::text, at, username, chamber, action, outcome, licence_id, licence_number, details
       FROM staff_audit
      WHERE chamber = $1 AND outcome = 'success' AND action = ANY($2::text[]) AND at > now() - make_interval(days => $3)
      ORDER BY at DESC, id DESC LIMIT 100`,
    [chamber, [...STAFF_ACTIVITY_ACTIONS], days],
  );
  return rows.map((r) => ({
    id: r.id, at: r.at.toISOString(), username: r.username, chamber: r.chamber, action: r.action, outcome: r.outcome,
    licenceId: r.licence_id, licenceNumber: r.licence_number, details: r.details,
  }));
}
