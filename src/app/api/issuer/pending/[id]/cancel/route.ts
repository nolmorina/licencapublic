/**
 * Cancel a pending issue, revocation, withdrawal, correction or measure: the proposer only (an officer
 * may cancel their own correction or issue proposal). Nothing is written to the Registry.
 */
import { audit } from "@/lib/server/auth/audit";
import { auditActor, deny, officeActor, officeError, officeErrorResponse } from "@/lib/server/auth/guard";
import { PendingError, close, expireAndAudit, kindDetails, licenceFields, pendingErrorStatus } from "@/lib/server/auth/pending";
import { can } from "@/lib/server/auth/roles";
import { json } from "@/lib/server/http";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await officeActor(request, null, { action: "proposal.cancel" });
  if (actor instanceof Response) return actor;
  if (actor.kind !== "staff") return officeError("forbidden", 403);
  // Anyone who may propose something may cancel their own proposal (close() checks it is theirs).
  if (!can(actor.role, "pending.correct") && !can(actor.role, "pending.propose") && !can(actor.role, "pending.issue")) return deny(request, actor, "proposal.cancel");
  const id = (await params).id;
  try {
    await expireAndAudit();
    const action = await close(id, actor.chamber, actor.accountId, "cancelled");
    await audit(auditActor(actor), { action: "proposal.cancel", outcome: "success", ...licenceFields(action.kind, action.licenceId, action.licenceNumber), details: { pendingId: action.id, ...kindDetails(action) } });
    return json({ action });
  } catch (err) {
    if (err instanceof PendingError) return officeError(err.code, pendingErrorStatus(err.code));
    return officeErrorResponse(err);
  }
}
