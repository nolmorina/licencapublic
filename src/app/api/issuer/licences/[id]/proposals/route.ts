/**
 * Propose a revocation, a withdrawal or a measure (registrar), or a correction of the holder's name,
 * profession or specialty (officer or registrar). Stored as a pending action of the chamber;
 * NOTHING is written to the Registry until a different registrar approves it
 * (/api/issuer/pending/{id}/approve). One open action per licence; it expires after 7 days.
 * Refused (`no_approver`) when the chamber has no other enabled registrar. A revocation or withdrawal
 * proposed while the licence's open action is a PENDING correction closes that correction as
 * rejected (superseded) in the same transaction; any other open action answers `pending_exists`.
 *
 * A correction is checked against the licence as it stands now with the same function that will
 * apply it, so one that changes nothing or does not fit the chamber is refused here with the codes
 * the events route gives (transition_no_change, transition_not_allowed, invalid_input). It is
 * stored as { changes, before }: `before` is what the corrected fields show now; at approval the
 * correction is written only if they still do.
 *
 * A MEASURE of the Ethical Council (registrar; `kind: "measure"` with the fields of MeasureRequest)
 * is checked against the licence's measures as they stand now (read in full, fail closed:
 * `measures_unreadable`), with the same function that will apply it, so one that does not fit the
 * record is refused here (`transition_not_allowed`, `transition_validity`, `not_found` for a record
 * that is not the licence's). At approval it is checked again inside the chamber's write unit. Its
 * audit entries name the action and the record, never the category, the licence or its number
 * (administrators read the audit log; the licence stays on the pending action).
 */
import { z } from "zod";
import type { CorrectionBefore, CorrectionChanges } from "@/lib/api-types";
import { allowedEvents, applyEvent, eventInputSchema } from "@/lib/licence/types";
import { WITHDRAWAL_CATEGORIES } from "@/lib/licence/withdrawal";
import { MEASURE_ACTIONS, applyMeasure, measureInputSchema, type MeasureInput } from "@/lib/licence/measure";
import { sameTar } from "@/lib/registry/tar-id";
import { officeApiError } from "@/lib/server/auth/office";
import { MeasureNotFoundError, measuresOf } from "@/lib/server/measure-service";
import { isTarId } from "@/lib/registry/tar-id";
import { audit, auditQuietly } from "@/lib/server/auth/audit";
import { auditActor, deny, officeActor, officeError, officeErrorResponse } from "@/lib/server/auth/guard";
import { PendingError, expireAndAudit, licenceFields, pendingErrorStatus, propose, type PendingInput } from "@/lib/server/auth/pending";
import { body } from "@/lib/server/auth/respond";
import { can } from "@/lib/server/auth/roles";
import { errorResponse, json } from "@/lib/server/http";
import { officeRecord } from "@/lib/server/service";

const proposalSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("revoke"), reason: z.enum(["disciplinary_decision", "administrative", "holder_request", "issued_in_error"]) }),
  z.strictObject({ kind: z.literal("withdraw"), category: z.enum(WITHDRAWAL_CATEGORIES) }),
  // The fields of a correction are checked below by eventInputSchema's `amended` branch.
  z.strictObject({ kind: z.literal("amend"), holderName: z.unknown().optional(), profession: z.unknown().optional(), specialty: z.unknown().optional() }),
  // The fields of a measure are checked below by measureInputSchema.
  z.strictObject({
    kind: z.literal("measure"), action: z.enum(MEASURE_ACTIONS), measureId: z.unknown(), measure: z.unknown(), decided: z.unknown(), closedAs: z.unknown(),
  }),
]);

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await officeActor(request, null, { action: "proposal.create" });
  if (actor instanceof Response) return actor;
  if (actor.kind !== "staff") return officeError("forbidden", 403);
  const tarId = (await params).id;
  if (!isTarId(tarId)) return json({ error: "not_found" }, 404);
  let parsed;
  try {
    parsed = proposalSchema.parse(await body(request));
  } catch (err) {
    if (!can(actor.role, "pending.correct") && !can(actor.role, "pending.propose")) return deny(request, actor, "proposal.create");
    return errorResponse(err);
  }
  const kind = parsed.kind;
  const allowed = kind === "amend" ? can(actor.role, "pending.correct")
    : kind === "measure" ? can(actor.role, "pending.propose") && can(actor.role, "measures.read")
    : can(actor.role, "pending.propose");
  if (!allowed) return deny(request, actor, "proposal.create", { kind });

  let measureInput: MeasureInput | null = null;
  if (parsed.kind === "measure") {
    const { kind: _k, ...fields } = parsed;
    void _k;
    try {
      measureInput = measureInputSchema.parse(fields);
    } catch (err) {
      return errorResponse(err);
    }
  }

  // A correction's fields, validated exactly as the events route validates an `amended` event.
  let changes: CorrectionChanges | null = null;
  if (parsed.kind === "amend") {
    const { kind: _k, ...fields } = parsed;
    void _k;
    try {
      const event = eventInputSchema.parse({ type: "amended", ...fields });
      if (event.type !== "amended") throw new Error("unreachable");
      const { type: _t, ...rest } = event;
      void _t;
      changes = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as CorrectionChanges;
      // Stored as it will be written (applyEvent tidies the name the same way), so the screens show the real new value.
      if (changes.holderName !== undefined) changes.holderName = changes.holderName.trim().replace(/\s+/g, " ");
    } catch (err) {
      return errorResponse(err);
    }
  }

  let number: string | null = null;
  try {
    // Read-only checks against the Registry: the licence is this chamber's, not withdrawn, and its
    // status still allows the action.
    const record = await officeRecord(tarId);
    if (record.issuer !== actor.chamber || !record.licence) return json({ error: "not_found" }, 404);
    number = record.licence.data.licenceNumber;
    const current = record.licence.data;
    // A measure leaves the licence as it is: any licence that is not withdrawn may have one (also a suspended or revoked one).
    const allowedNow = !record.withdrawal && (kind === "withdraw" || kind === "amend" || kind === "measure" || allowedEvents(current.status).includes("revoked"));
    if (!allowedNow) {
      await auditQuietly(auditActor(actor), { action: "proposal.create", outcome: "failure", ...licenceFields(kind, tarId, number), details: { kind, error: "not_allowed_now" } });
      return officeError("not_allowed_now", 409);
    }
    let input: PendingInput;
    if (parsed.kind === "amend" && changes) {
      try {
        // Throws TransitionError (not allowed now, no change) or ZodError (does not fit the chamber).
        applyEvent(current, { type: "amended", ...changes });
      } catch (err) {
        const refused = errorResponse(err);
        await auditQuietly(auditActor(actor), { action: "proposal.create", outcome: "failure", ...licenceFields(kind, tarId, number), details: { kind, error: refused.status === 400 ? "invalid_input" : "transition" } });
        return refused;
      }
      const before: CorrectionBefore = { holderName: current.holderName, profession: current.profession, ...(current.specialty !== undefined ? { specialty: current.specialty } : {}) };
      input = { changes, before };
    } else if (parsed.kind === "measure" && measureInput) {
      try {
        // Read in full (fail closed) and checked with the function approval will run.
        const measures = await measuresOf(record.licence.id);
        const existing = measureInput.measureId === null ? null : measures.find((m) => sameTar(m.record.id, measureInput.measureId as string));
        if (existing === undefined) throw new MeasureNotFoundError();
        applyMeasure(existing?.evidence.content ?? null, record.licence.id, measureInput);
      } catch (err) {
        const refused = officeApiError(err);
        await auditQuietly(auditActor(actor), { action: "proposal.create", outcome: "failure", ...licenceFields(kind, tarId, number), details: { kind, measureAction: measureInput.action, error: refused.body.error } });
        return json(refused.body, refused.status);
      }
      input = measureInput;
    } else if (parsed.kind === "revoke") input = { reason: parsed.reason };
    else if (parsed.kind === "withdraw") input = { category: parsed.category };
    else return officeError("invalid_input", 400);

    await expireAndAudit();
    const action = await propose({ chamber: actor.chamber, kind, licenceId: record.licence.id, licenceNumber: number, input, proposedBy: actor.accountId, actor: auditActor(actor) });
    // Never a measure's category: admins read the audit log.
    const extra = "reason" in input ? { reason: input.reason } : "category" in input ? { category: input.category }
      : "changes" in input ? { fields: Object.keys(input.changes).sort().join(",") }
      : { measureAction: input.action, ...(input.measureId ? { measureId: input.measureId } : {}) };
    await audit(auditActor(actor), { action: "proposal.create", outcome: "success", ...licenceFields(kind, action.licenceId, number), details: { kind, pendingId: action.id, ...extra } });
    return json({ action }, 201);
  } catch (err) {
    if (err instanceof PendingError) {
      await auditQuietly(auditActor(actor), { action: "proposal.create", outcome: "denied", ...licenceFields(kind, tarId, number), details: { kind, error: err.code } });
      return officeError(err.code, pendingErrorStatus(err.code));
    }
    return officeErrorResponse(err);
  }
}
