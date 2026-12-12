/**
 * Approve a pending issue, revocation, withdrawal, correction or measure: a registrar of the same chamber who did
 * not propose it, re-entering a current authenticator code. The action is claimed atomically (it
 * runs once at most), then the existing service function writes it, streaming the anchoring steps
 * like any write.
 *
 * An ISSUE action (one licence or a batch) streams IssueApprovalStreamLine instead: per row
 * `started`, `step`s, then `done` or `error` (tagged with the row's index in `input.licences`), and
 * finally `finished` with the counts and the action as recorded (executeApprovedIssue).
 */
import type { AnchorStreamLine, IssueApprovalStreamLine, WithdrawStreamLine } from "@/lib/api-types";
import type { MeasureStreamLine } from "@/lib/standing-types";
import { confirmApproverCode } from "@/lib/server/auth/approval";
import { audit, auditQuietly } from "@/lib/server/auth/audit";
import { auditActor, officeActor, officeError, officeErrorResponse } from "@/lib/server/auth/guard";
import { CorrectionOutdatedError, executeApproved, executeApprovedIssue, officeApiError } from "@/lib/server/auth/office";
import { PendingError, claimForApproval, expireAndAudit, kindDetails, licenceFields, pendingErrorStatus } from "@/lib/server/auth/pending";
import { ndjson } from "@/lib/server/http";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await officeActor(request, "pending.propose", { action: "proposal.approve" });
  if (actor instanceof Response) return actor;
  if (actor.kind !== "staff") return officeError("forbidden", 403);
  const id = (await params).id;
  let action;
  try {
    const refused = await confirmApproverCode(request, actor, "proposal.approve", id);
    if (refused) return refused;
    await expireAndAudit();
    action = await claimForApproval(id, actor.chamber, actor.accountId);
  } catch (err) {
    if (err instanceof PendingError) {
      await auditQuietly(auditActor(actor), { action: "proposal.approve", outcome: "denied", details: { pendingId: id, error: err.code } });
      return officeError(err.code, pendingErrorStatus(err.code));
    }
    return officeErrorResponse(err);
  }
  await audit(auditActor(actor), { action: "proposal.claim", outcome: "success", ...licenceFields(action.kind, action.licenceId, action.licenceNumber), details: { pendingId: action.id, ...kindDetails(action) } }).catch(() => undefined);
  const claimed = action;
  if (claimed.kind === "issue")
    return ndjson<IssueApprovalStreamLine>(
      (send) => executeApprovedIssue(actor, claimed, send),
      (err) => ({ type: "error", ...officeApiError(err).body }),
    );
  return ndjson<AnchorStreamLine | WithdrawStreamLine | MeasureStreamLine>(
    async (send) => {
      const written = await executeApproved(actor, claimed, (step) => send({ type: "step", step }));
      if ("cancelledCertificates" in written) send({ type: "done", measure: written });
      else if ("licence" in written) send({ type: "done", notice: written });
      else send({ type: "done", licence: written });
    },
    // A correction whose licence changed since it was proposed carries the office code `not_allowed_now`.
    (err) => (err instanceof CorrectionOutdatedError ? { type: "error", error: "not_allowed_now" } : { type: "error", ...officeApiError(err).body }),
  );
}
