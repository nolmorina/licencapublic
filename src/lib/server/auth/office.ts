/**
 * The office's writes as a named actor: the existing service functions (unchanged: they keep their
 * own queueing and Registry calls), each wrapped with the chamber check and an audit entry of its
 * outcome. Routes call these; nothing here decides permissions (the guard did).
 *
 * Issuing a new licence takes two people (owner's decision, 2026-11-27): `issueAs` is the DIRECT
 * issue, reached only by the system actor (`licences.issue`); a person's proposal (kind `issue`) is
 * issued by `executeApprovedIssue` once a different registrar approves it: each row through
 * issueLicence (the chamber's serialised unit, one write at a time), each issued licence audited
 * `licence.issue` with the APPROVER as actor and the proposer in `proposedBy`, never a holder name.
 */
import type { AnchoredLicence, AnchoredWithdrawal, IssueApprovalStreamLine, IssueResultRow, OfficeErrorCode, PendingActionDto } from "../../api-types";
import { issueInputSchema, type EventInput, type IssueInput } from "../../licence/types";
import type { WithdrawalCategory } from "../../licence/withdrawal";
import { RegistryError } from "../../registry/errors";
import { json, toApiError } from "../http";
import { CorrectionOutdatedError, ensureProfile, issueLicence, readLicence, recordEvent, withdrawLicence, type LicenceRecord, type StepListener } from "../service";
import { audit, auditQuietly } from "./audit";
import { auditActor, officeErrorResponse, type Actor } from "./guard";
import { finish, getAction, licenceFields, recordProgress } from "./pending";
import type { AnchoredHolderKey } from "../../holder-key-types";
import { registerHolderKey } from "../holder-key-service";
import type { OfficeErrorBody } from "../../api-types";
import type { AnchoredMeasure, AnchoredStanding, IssuedStanding } from "../../standing-types";
import { MeasureTransitionError, measureInputSchema, type MeasureInput } from "../../licence/measure";
import { MeasureNotFoundError, MeasuresUnreadableError, recordMeasure } from "../measure-service";
import {
  NotInGoodStandingError, RegistrarRequiredError, StandingAlreadyCancelledError, StandingNotFoundError, UnknownRecipientError, cancelStanding, issueStanding,
} from "../standing-service";
import { can } from "./roles";
import { DatabaseError } from "../db";

/**
 * The licence belongs to another chamber than the actor's: answered exactly as a record that does
 * not exist ("not_found"), so another chamber's records are neither served nor confirmed.
 */
export class OtherChamberError extends RegistryError {
  constructor() {
    super("not_found", "The licence belongs to another chamber");
    this.name = "OtherChamberError";
  }
}

/** A licence of the actor's own chamber (read from its Registry), or OtherChamberError. */
export async function ownLicence(actor: Actor, tarId: string): Promise<LicenceRecord> {
  const record = await readLicence(tarId);
  if (record.issuer !== actor.chamber) throw new OtherChamberError();
  return record;
}

/**
 * Any thrown value as an office answer, with the codes of measures and good-standing certificates
 * (which ../http's toApiError does not know) mapped first. Routes of those features use this for
 * their error lines; every audit entry below records its `error` code.
 */
export function officeApiError(err: unknown): { status: number; body: OfficeErrorBody } {
  return recordError(err) ?? toApiError(err);
}

/** The same as a Response, for the JSON routes: the database down answers `database_unavailable` (officeErrorResponse). */
export function officeFailure(err: unknown): Response {
  const mine = recordError(err);
  return mine ? json(mine.body, mine.status) : officeErrorResponse(err);
}

function recordError(err: unknown): { status: number; body: OfficeErrorBody } | null {
  if (err instanceof NotInGoodStandingError) return { status: 409, body: { error: "not_in_good_standing" } };
  if (err instanceof RegistrarRequiredError) return { status: 409, body: { error: "registrar_required" } };
  if (err instanceof MeasuresUnreadableError) {
    console.error(`[measures] a licence's measures could not be read (${err.why})`);
    return { status: 503, body: { error: "measures_unreadable" } };
  }
  if (err instanceof MeasureTransitionError) return { status: 409, body: { error: err.why === "decided" ? "transition_validity" : "transition_not_allowed" } };
  if (err instanceof MeasureNotFoundError || err instanceof StandingNotFoundError) return { status: 404, body: { error: "not_found" } };
  if (err instanceof StandingAlreadyCancelledError) return { status: 409, body: { error: "not_allowed_now" } };
  if (err instanceof UnknownRecipientError) return { status: 400, body: { error: "invalid_input", fields: ["recipient"] } };
  // The certificate index (standing-service) or another read of the app's database failed inside a
  // streamed write: refused as the JSON routes refuse it (officeErrorResponse), never as a 500.
  if (err instanceof DatabaseError) {
    console.error("[auth] the app's database is not reachable");
    return { status: 503, body: { error: "database_unavailable" } };
  }
  return null;
}

const errorCode = (err: unknown) => officeApiError(err).body.error;

export async function issueAs(actor: Actor, input: IssueInput, onStep?: StepListener): Promise<AnchoredLicence> {
  const who = auditActor(actor);
  try {
    if (input.issuer !== actor.chamber) throw new OtherChamberError();
    const licence = await issueLicence(input, onStep);
    await auditQuietly(who, { action: "licence.issue", outcome: "success", licenceId: licence.id, licenceNumber: input.licenceNumber, details: { version: licence.version } });
    return licence;
  } catch (err) {
    await auditQuietly(who, { action: "licence.issue", outcome: "failure", licenceNumber: input.licenceNumber, details: { error: errorCode(err) } });
    throw err;
  }
}

export async function recordEventAs(actor: Actor, tarId: string, input: EventInput, onStep?: StepListener): Promise<AnchoredLicence> {
  const who = auditActor(actor);
  let number: string | null = null;
  const details = { event: input.type, ...("reason" in input ? { reason: input.reason } : {}) };
  try {
    number = (await ownLicence(actor, tarId)).data.licenceNumber;
    const licence = await recordEvent(tarId, input, onStep);
    await auditQuietly(who, { action: `licence.${input.type}`, outcome: "success", licenceId: licence.id, licenceNumber: number, details: { ...details, version: licence.version } });
    return licence;
  } catch (err) {
    await auditQuietly(who, { action: `licence.${input.type}`, outcome: "failure", licenceId: tarId, licenceNumber: number, details: { ...details, error: errorCode(err) } });
    throw err;
  }
}

/**
 * Retires a licence number BEFORE its withdrawal is written (`licence.retire_number`, success), with
 * audit(), which throws: when the row cannot be written, the withdrawal is not attempted. Written
 * after the withdrawal instead, a database hiccup at that moment would leave a withdrawn (and later
 * erased) licence whose number could be issued again. Retiring first costs nothing if the withdrawal
 * then fails: the licence still exists, so its number is taken anyway. licenceNumberRetired reads it.
 */
async function retireNumber(who: ReturnType<typeof auditActor>, tarId: string, licenceNumber: string, details: Record<string, unknown>): Promise<void> {
  await audit(who, { action: "licence.retire_number", outcome: "success", licenceId: tarId, licenceNumber, details });
}

export async function withdrawAs(actor: Actor, tarId: string, category: WithdrawalCategory, onStep?: StepListener): Promise<AnchoredWithdrawal> {
  const who = auditActor(actor);
  let number: string | null = null;
  try {
    number = (await ownLicence(actor, tarId)).data.licenceNumber;
    await retireNumber(who, tarId, number, { category });
    const notice = await withdrawLicence(tarId, category, onStep);
    await auditQuietly(who, { action: "licence.withdraw", outcome: "success", licenceId: tarId, licenceNumber: number, details: { category, notice: notice.id } });
    return notice;
  } catch (err) {
    await auditQuietly(who, { action: "licence.withdraw", outcome: "failure", licenceId: tarId, licenceNumber: number, details: { category, error: errorCode(err) } });
    throw err;
  }
}

/**
 * A new holder letter's public key (`publicKey`), or the cancellation of the registered key (null),
 * for a licence of the actor's chamber. The audit entry holds the licence number and the record's
 * version only: never the key.
 */
export async function holderKeyAs(actor: Actor, tarId: string, publicKey: string | null, onStep?: StepListener): Promise<AnchoredHolderKey> {
  const who = auditActor(actor);
  const action = publicKey === null ? "holder.cancel" : "holder.letter";
  let number: string | null = null;
  try {
    number = (await ownLicence(actor, tarId)).data.licenceNumber;
    const key = await registerHolderKey(tarId, publicKey, onStep);
    await auditQuietly(who, { action, outcome: "success", licenceId: tarId, licenceNumber: number, details: { version: key.version } });
    return key;
  } catch (err) {
    await auditQuietly(who, { action, outcome: "failure", licenceId: tarId, licenceNumber: number, details: { error: errorCode(err) } });
    throw err;
  }
}

/** Thrown by recordEvent's precondition; re-exported for the approve route. */
export { CorrectionOutdatedError };

/** True when the licence's corrected fields are still what the proposal saw. */
function stillAsProposed(current: { holderName: string; profession: string; specialty?: string }, before: NonNullable<PendingActionDto["input"]["before"]>): boolean {
  return current.holderName === before.holderName && current.profession === before.profession && (current.specialty ?? null) === (before.specialty ?? null);
}

/**
 * Runs an approved (claimed) action with the existing service function, then records its outcome
 * on the action and in the audit log. Rethrows the service's error after recording it.
 *
 * A correction is written only when the licence still shows the values it was proposed against
 * (`before`); otherwise CorrectionOutdatedError (`not_allowed_now`). The check runs inside the
 * issuer's serialised write unit (recordEvent's `expect`), on the version it is about to build on. Its audit details name the
 * fields that change (`fields`), never the values: the holder's name is not copied into the log.
 */
export async function executeApproved(approver: Actor, action: PendingActionDto, onStep?: StepListener): Promise<AnchoredLicence | AnchoredWithdrawal | AnchoredMeasure> {
  const who = auditActor(approver);
  // An issue proposal has no licence yet and its own runner (executeApprovedIssue).
  if (action.kind === "issue" || action.licenceId === null || action.licenceNumber === null) throw new Error("not a licence action");
  const licenceId = action.licenceId;
  const licenceNumber = action.licenceNumber;
  const isMeasure = action.kind === "measure";
  // A measure's rows never name the licence (nor a certificate): administrators read the audit log.
  // The licence stays on the action in staff_pending_actions, which they cannot read.
  const base = isMeasure ? {} : { licenceId, licenceNumber };
  const changes = action.kind === "amend" ? action.input.changes ?? {} : null;
  const details = {
    pendingId: action.id, kind: action.kind,
    ...(action.input.reason ? { reason: action.input.reason } : {}),
    ...(action.input.category ? { category: action.input.category } : {}),
    ...(changes ? { fields: Object.keys(changes).filter((k) => changes[k as keyof typeof changes] !== undefined).sort().join(",") } : {}),
    // A measure: the action and the record only, never its category (admins read the audit log).
    ...(isMeasure ? { measureAction: action.input.action, ...(action.input.measureId ? { measureId: action.input.measureId } : {}) } : {}),
  };
  let written: AnchoredLicence | AnchoredWithdrawal | AnchoredMeasure;
  try {
    if (action.chamber !== approver.chamber) throw new OtherChamberError();
    if (isMeasure) {
      written = await recordMeasure(licenceId, measureInputSchema.parse(action.input), onStep);
    } else if (action.kind === "amend") {
      const before = action.input.before;
      if (!before || !changes) throw new CorrectionOutdatedError();
      written = await recordEvent(licenceId, { type: "amended", ...changes }, onStep, { expect: (current) => stillAsProposed(current, before) });
    } else {
      if (action.kind === "revoke") {
        written = await recordEvent(licenceId, { type: "revoked", reason: action.input.reason as Extract<EventInput, { type: "revoked" }>["reason"] }, onStep);
      } else {
        await retireNumber(who, licenceId, licenceNumber, { pendingId: action.id, kind: action.kind, ...(action.input.category ? { category: action.input.category } : {}) });
        written = await withdrawLicence(licenceId, action.input.category as WithdrawalCategory, onStep);
      }
    }
  } catch (err) {
    const code = err instanceof CorrectionOutdatedError ? "not_allowed_now" : errorCode(err);
    await finish(action.id, "failed", { error: code }).catch(() => undefined);
    await auditQuietly(who, { action: "proposal.approve", outcome: "failure", ...base, details: { ...details, error: code } });
    throw err;
  }
  // Written: from here on nothing may report the action as failed.
  const result = "cancelledCertificates" in written ? { measure: written.id, version: written.version }
    : "licence" in written ? { notice: written.id } : { version: written.version };
  await finish(action.id, "approved", result).catch((err: unknown) => console.error(`[pending] approved action ${action.id} not marked: ${err instanceof Error ? err.message : "unknown"}`));
  const { measure: measureId, ...rest } = result as { measure?: string; version?: number; notice?: string };
  const stage = "cancelledCertificates" in written ? { stage: written.stage } : {};
  await auditQuietly(who, { action: "proposal.approve", outcome: "success", ...base, details: { ...details, ...rest, ...stage, ...(measureId ? { measureId } : {}) } });
  if ("cancelledCertificates" in written) await auditMeasure(who, written, action.input.action ?? "open", "proposal");
  return written;
}

// --- Issuing by two people -----------------------------------------------------------------------

/** Outages after which the rows that follow are not tried (as the direct batch does). */
const ISSUE_FATAL = new Set<OfficeErrorCode>(["registry_unreachable", "deployment_failed", "chain_unreachable"]);

/**
 * Runs an approved (claimed) `issue` action: its rows (`input.licences`, re-validated with
 * issueInputSchema) one after another through issueLicence, which checks the number against the
 * register and the retired numbers inside the chamber's serialised write unit (failing closed). A
 * failed row does not stop the rows after it, except a Registry or chain outage: the rest are then
 * recorded with that error and `attempted: false`, not tried. After each row the result so far is
 * written on the action (recordProgress), so an interrupted batch still names what it issued.
 *
 * Final state: `approved` when at least one licence was issued (something was written; `result`
 * says which rows failed), `failed` when none was (`result.error` = the first row's error).
 *
 * Audit: per row `licence.issue` (success with the TAR id, number and version; failure with the
 * number and error), actor the APPROVER, `pendingId`, `kind: "issue"` and `proposedBy` (the
 * proposer's username) in the details; then `proposal.approve` (success when anything was issued)
 * with the number of a one-licence proposal or the row count; and for more than one row a
 * `licence.batch` row (rows, issued, failed), as the direct batch writes. Never a holder name.
 *
 * Streams IssueApprovalStreamLine through `send` (the batch stream's lines, then `finished`). Never
 * throws for a row; throws (after recording the action as failed) only when nothing could start.
 */
export async function executeApprovedIssue(approver: Actor, action: PendingActionDto, send: (line: IssueApprovalStreamLine) => void): Promise<void> {
  const who = auditActor(approver);
  const rows: unknown[] = action.input.licences ?? [];
  const numberOf = (row: unknown) => {
    const n = (row as { licenceNumber?: unknown } | null)?.licenceNumber;
    return typeof n === "string" ? n : "";
  };
  const base = licenceFields("issue", null, action.licenceNumber);
  const details = { pendingId: action.id, kind: "issue" as const, rows: rows.length };
  const rowDetails = { pendingId: action.id, kind: "issue" as const, proposedBy: action.proposedBy.username };
  try {
    if (action.kind !== "issue" || action.chamber !== approver.chamber) throw new OtherChamberError();
    if (rows.length === 0) throw new Error("an issue action without licences");
    await ensureProfile(action.chamber);
  } catch (err) {
    const code = errorCode(err);
    await finish(action.id, "failed", { error: code, licences: [], issued: 0, failed: rows.length }).catch(() => undefined);
    await auditQuietly(who, { action: "proposal.approve", outcome: "failure", ...base, details: { ...details, error: code } });
    throw err;
  }

  const results: IssueResultRow[] = [];
  let issued = 0;
  let failed = 0;
  let fatal: OfficeErrorCode | null = null;
  for (let index = 0; index < rows.length; index += 1) {
    const licenceNumber = numberOf(rows[index]);
    if (fatal) {
      results.push({ index, licenceNumber, error: fatal, attempted: false });
      failed += 1;
      continue;
    }
    send({ type: "started", index });
    try {
      const input = issueInputSchema.parse(rows[index]);
      if (input.issuer !== action.chamber) throw new OtherChamberError();
      const licence = await issueLicence(input, (step) => send({ type: "step", index, step }));
      issued += 1;
      results.push({ index, licenceNumber: input.licenceNumber, id: licence.id, version: licence.version });
      await auditQuietly(who, { action: "licence.issue", outcome: "success", licenceId: licence.id, licenceNumber: input.licenceNumber, details: { ...rowDetails, version: licence.version } });
      send({ type: "done", index, licence });
    } catch (err) {
      const { body } = officeApiError(err);
      failed += 1;
      results.push({ index, licenceNumber, error: body.error });
      await auditQuietly(who, { action: "licence.issue", outcome: "failure", licenceNumber: licenceNumber || null, details: { ...rowDetails, error: body.error } });
      send({ type: "error", index, ...body });
      if (ISSUE_FATAL.has(body.error)) fatal = body.error;
    }
    await recordProgress(action.id, { licences: results, issued, failed }).catch(() => undefined);
  }

  const error = issued === 0 ? (results.find((r) => r.error)?.error ?? "unexpected") : null;
  const result = { licences: results, issued, failed, ...(error ? { error } : {}) };
  await finish(action.id, issued > 0 ? "approved" : "failed", result)
    .catch((err: unknown) => console.error(`[pending] issue action ${action.id} not marked: ${err instanceof Error ? err.message : "unknown"}`));
  await auditQuietly(who, {
    action: "proposal.approve", outcome: issued > 0 ? "success" : "failure", ...base,
    details: { ...details, issued, failed, ...(error ? { error } : {}) },
  });
  if (rows.length > 1)
    await auditQuietly(who, { action: "licence.batch", outcome: failed === 0 ? "success" : "failure", details: { rows: rows.length, issued, failed, pendingId: action.id, kind: "issue" } });
  send({ type: "finished", issued, failed, action: await getAction(action.id, action.chamber).catch(() => null) });
}

// --- Measures and good-standing certificates ---------------------------------------------------

/**
 * The audit row of a written measure: `measure.record` with the record's id, the action, the stage
 * it reached and the NUMBER of good-standing certificates cancelled with it (`cancelledCertificates`).
 * Never the licence, its number, a certificate id or the category: administrators read this log, and
 * a `standing.issue` row ties a certificate id to its licence. Who recorded the measure on which
 * licence stays in staff_pending_actions (proposer, approver, licence), which administrators cannot
 * read; a direct write (system actor) is accounted for by the operator's own logs.
 */
async function auditMeasure(who: ReturnType<typeof auditActor>, written: AnchoredMeasure, measureAction: string, via: "direct" | "proposal"): Promise<void> {
  await auditQuietly(who, {
    action: "measure.record", outcome: "success",
    details: { measureId: written.id, measureAction, stage: written.stage, version: written.version, via, cancelledCertificates: written.cancelledCertificates.length },
  });
}

/** A measure written DIRECTLY (the system actor of scripts and tests; people go through a proposal). Audited without the licence. */
export async function measureAs(actor: Actor, tarId: string, input: MeasureInput, onStep?: StepListener): Promise<AnchoredMeasure> {
  const who = auditActor(actor);
  try {
    await ownLicence(actor, tarId);
    const written = await recordMeasure(tarId, input, onStep);
    await auditMeasure(who, written, input.action, "direct");
    return written;
  } catch (err) {
    await auditQuietly(who, {
      action: "measure.record", outcome: "failure",
      details: { measureAction: input.action, ...(input.measureId ? { measureId: input.measureId } : {}), error: errorCode(err) },
    });
    throw err;
  }
}

/**
 * The error a refused `standing.issue` row records. `not_in_good_standing` (the licence is not valid)
 * and `registrar_required` (a measure is in force and the actor is an officer) are both recorded as
 * `not_issued`: administrators read the log and must not learn from it that a measure exists. The
 * caller's answer keeps the two codes apart (officeApiError).
 */
export function standingIssueAuditError(err: unknown): string {
  const code = errorCode(err);
  return code === "not_in_good_standing" || code === "registrar_required" ? "not_issued" : code;
}

/**
 * Issue a good-standing certificate for a licence of the actor's chamber. Whether the actor may
 * issue one that states measures comes from the role table (`measures.read`: registrar, system),
 * never from the request. The audit entry names the certificate only: never the key, never the
 * recipient (it is sealed in the certificate, and where a holder applies abroad is not for the log),
 * and nothing that says whether the certificate states a measure (no count, no flag).
 */
export async function issueStandingAs(actor: Actor, tarId: string, recipient: string, onStep?: StepListener): Promise<IssuedStanding> {
  const who = auditActor(actor);
  let number: string | null = null;
  try {
    number = (await ownLicence(actor, tarId)).data.licenceNumber;
    const certificate = await issueStanding(tarId, recipient, { mayReadMeasures: can(actor.role, "measures.read") }, onStep);
    await auditQuietly(who, { action: "standing.issue", outcome: "success", licenceId: tarId, licenceNumber: number, details: { certificateId: certificate.id } });
    return certificate;
  } catch (err) {
    await auditQuietly(who, { action: "standing.issue", outcome: "failure", licenceId: tarId, licenceNumber: number, details: { error: standingIssueAuditError(err) } });
    throw err;
  }
}

/** Cancel one good-standing certificate of the actor's chamber (one person). */
export async function cancelStandingAs(actor: Actor, certificateId: string, onStep?: StepListener): Promise<AnchoredStanding> {
  const who = auditActor(actor);
  try {
    const cancelled = await cancelStanding(certificateId, actor.chamber, onStep);
    await auditQuietly(who, { action: "standing.cancel", outcome: "success", details: { certificateId, version: cancelled.version } });
    return cancelled;
  } catch (err) {
    await auditQuietly(who, { action: "standing.cancel", outcome: "failure", details: { certificateId, error: errorCode(err) } });
    throw err;
  }
}
