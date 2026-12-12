/**
 * GET: pending issues, revocations, withdrawals, corrections and measures of the caller's chamber:
 * the open ones, oldest first; or, with ?licence=<TAR id>, the recent actions on one licence, newest
 * first; or, with ?kind=issue, the chamber's issue proposals in any state, newest first (at most
 * ISSUE_LIST_MAX), so a proposer sees what became of theirs. Proposals of MEASURES are left out for a
 * role without `measures.read` (officers): their input holds the measure's category, and even their
 * existence says something officers must not learn. Issue proposals are seen by officers and
 * registrars (`pending.read`), like corrections.
 *
 * POST: PROPOSE one new licence or a batch (decided by the owner, 2026-11-27: issuing takes two
 * people). Body `{ kind: "issue", licences: IssueInput[] }`, 1..BATCH_LIMIT rows, capped at
 * BATCH_BODY_MAX and read only after the caller passed the gate. Officers and registrars
 * (`pending.issue`); the system actor issues directly through /api/issuer/licences and
 * /api/issuer/batch instead and is refused here. Nothing is written to a Registry: a DIFFERENT
 * registrar approves (/api/issuer/pending/{id}/approve) with a current authenticator code.
 * Refusals, in order:
 *   400 invalid_input   body not `{kind:"issue", licences:[...]}` (fields ["licences"]), or a row that
 *                       issueInputSchema refuses (fields "licences.<i>.<field>")
 *   403 forbidden       a row names another chamber
 *   409 duplicate_licence  the same number twice in the proposal, a number already in the register
 *                       (best effort: the cached list; skipped when the Registry cannot be read) or
 *                       retired (the audit log; the database down answers database_unavailable);
 *                       fields "licences.<i>.licenceNumber"
 *   409 pending_exists  a number is already in another open issue proposal of the chamber (fields as above)
 *   409 no_approver, 403 credentials_recent, 403 forbidden (pending.ts's checks)
 * 201 `{ action: PendingActionDto }`.
 */
import { z } from "zod";
import { BATCH_LIMIT } from "@/lib/api-types";
import { issueInputSchema, type IssueInput } from "@/lib/licence/types";
import { isTarId } from "@/lib/registry/tar-id";
import { audit, auditQuietly, licenceNumberRetired } from "@/lib/server/auth/audit";
import { auditActor, deny, officeActor, officeError, officeErrorResponse } from "@/lib/server/auth/guard";
import { PendingError, expireAndAudit, licenceFields, listActions, listIssueActions, pendingErrorStatus, propose } from "@/lib/server/auth/pending";
import { BATCH_BODY_MAX, body } from "@/lib/server/auth/respond";
import { can } from "@/lib/server/auth/roles";
import { json } from "@/lib/server/http";
import { listLicences } from "@/lib/server/service";

export async function GET(request: Request) {
  const actor = await officeActor(request, "pending.read");
  if (actor instanceof Response) return actor;
  const params = new URL(request.url).searchParams;
  const licence = params.get("licence");
  const kind = params.get("kind");
  if (licence !== null && !isTarId(licence)) return json({ error: "invalid_input", fields: ["licence"] }, 400);
  if (kind !== null && (kind !== "issue" || licence !== null)) return json({ error: "invalid_input", fields: ["kind"] }, 400);
  try {
    await expireAndAudit();
    const actions = kind === "issue" ? await listIssueActions(actor.chamber) : await listActions(actor.chamber, licence ?? undefined);
    return json({ actions: can(actor.role, "measures.read") ? actions : actions.filter((a) => a.kind !== "measure") });
  } catch (err) {
    return officeErrorResponse(err);
  }
}

const proposalSchema = z.strictObject({ kind: z.literal("issue"), licences: z.array(z.unknown()).min(1).max(BATCH_LIMIT) });

const issuerOf = (row: unknown) => (row && typeof row === "object" && typeof (row as { issuer?: unknown }).issuer === "string" ? (row as { issuer: string }).issuer : null);

export async function POST(request: Request) {
  const actor = await officeActor(request, "pending.issue", { action: "proposal.create" });
  if (actor instanceof Response) return actor;
  if (actor.kind !== "staff") return officeError("forbidden", 403);
  const who = auditActor(actor);

  // Authenticated and allowed: only now is the body read (capped).
  let raw: unknown[];
  try {
    const parsed = proposalSchema.safeParse(await body(request, BATCH_BODY_MAX));
    if (!parsed.success) return officeError("invalid_input", 400, { fields: ["licences"] });
    raw = parsed.data.licences;
  } catch (err) {
    return officeErrorResponse(err); // 413 for a body over the cap
  }
  // One chamber per proposal: the caller's.
  if (raw.some((row) => issuerOf(row) !== null && issuerOf(row) !== actor.chamber)) return deny(request, actor, "proposal.create", { kind: "issue" });

  const licences: IssueInput[] = [];
  const invalid: string[] = [];
  raw.forEach((row, i) => {
    const r = issueInputSchema.safeParse(row);
    if (r.success) licences.push(r.data);
    else invalid.push(...new Set(r.error.issues.map((issue) => `licences.${i}.${String(issue.path[0] ?? "")}`)));
  });
  if (invalid.length) return officeError("invalid_input", 400, { fields: invalid });

  const number = licences.length === 1 ? licences[0].licenceNumber : null;
  const rowsDetail = { kind: "issue" as const, rows: licences.length };
  const refuse = async (error: "duplicate_licence", indexes: number[]) => {
    await auditQuietly(who, { action: "proposal.create", outcome: "failure", ...licenceFields("issue", null, number), details: { ...rowsDetail, error } });
    return officeError(error, 409, { fields: indexes.map((i) => `licences.${i}.licenceNumber`) });
  };

  try {
    // The same number twice in one proposal.
    const seen = new Map<string, number>();
    const twice: number[] = [];
    licences.forEach((l, i) => {
      if (seen.has(l.licenceNumber)) twice.push(i);
      else seen.set(l.licenceNumber, i);
    });
    if (twice.length) return await refuse("duplicate_licence", twice);

    // Retired numbers (the audit log): authoritative, fails closed (database_unavailable).
    const retired: number[] = [];
    for (const [i, l] of licences.entries()) if (await licenceNumberRetired(actor.chamber, l.licenceNumber)) retired.push(i);
    // Numbers already in the register: best effort from the cached list. issueLicence checks again,
    // against a fresh read inside the chamber's write unit, at approval.
    let existing = new Set<string>();
    try {
      existing = new Set((await listLicences(actor.chamber)).map((l) => l.data.licenceNumber));
    } catch {
      // The Registry could not be read: the proposal is still recorded; approval decides.
    }
    const taken = licences.flatMap((l, i) => (retired.includes(i) || existing.has(l.licenceNumber) ? [i] : []));
    if (taken.length) return await refuse("duplicate_licence", taken);

    await expireAndAudit();
    const action = await propose({ chamber: actor.chamber, kind: "issue", licenceId: null, licenceNumber: number, input: { licences }, proposedBy: actor.accountId, actor: who });
    await audit(who, { action: "proposal.create", outcome: "success", ...licenceFields("issue", null, number), details: { ...rowsDetail, pendingId: action.id } });
    return json({ action }, 201);
  } catch (err) {
    if (err instanceof PendingError) {
      await auditQuietly(who, { action: "proposal.create", outcome: "denied", ...licenceFields("issue", null, number), details: { ...rowsDetail, error: err.code } });
      return officeError(err.code, pendingErrorStatus(err.code), err.fields ? { fields: err.fields } : {});
    }
    return officeErrorResponse(err);
  }
}
