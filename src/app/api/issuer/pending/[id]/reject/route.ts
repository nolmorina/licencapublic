/** Reject a pending issue, revocation, withdrawal, correction or measure (a registrar other than the proposer). Nothing is written to the Registry. */
import { audit } from "@/lib/server/auth/audit";
import { auditActor, officeActor, officeError, officeErrorResponse } from "@/lib/server/auth/guard";
import { PendingError, close, expireAndAudit, kindDetails, licenceFields, pendingErrorStatus } from "@/lib/server/auth/pending";
import { json } from "@/lib/server/http";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await officeActor(request, "pending.propose", { action: "proposal.reject" });
  if (actor instanceof Response) return actor;
  if (actor.kind !== "staff") return officeError("forbidden", 403);
  const id = (await params).id;
  try {
    await expireAndAudit();
    const action = await close(id, actor.chamber, actor.accountId, "rejected");
    await audit(auditActor(actor), { action: "proposal.reject", outcome: "success", ...licenceFields(action.kind, action.licenceId, action.licenceNumber), details: { pendingId: action.id, ...kindDetails(action) } });
    return json({ action });
  } catch (err) {
    if (err instanceof PendingError) return officeError(err.code, pendingErrorStatus(err.code));
    return officeErrorResponse(err);
  }
}
