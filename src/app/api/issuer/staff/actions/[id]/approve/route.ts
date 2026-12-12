/**
 * Approve a pending account action: an administrator of the same chamber who neither proposed it
 * nor is the account concerned, re-entering a current authenticator code. The change is made in
 * the same transaction that closes the action. For `create` and `reset_password` THIS answer holds
 * part 2 of the initial password (the proposer got part 1 with the proposal): each administrator
 * hands over their own part and neither ever sees the other's.
 */
import type { StaffActionApproved } from "@/lib/api-types";
import { AccountActionError, AccountActionFailed, accountActionStatus, approveAccountAction, expireAccountActions } from "@/lib/server/auth/account-actions";
import { confirmApproverCode } from "@/lib/server/auth/approval";
import { auditQuietly } from "@/lib/server/auth/audit";
import { auditActor, officeActor, officeError, officeErrorResponse } from "@/lib/server/auth/guard";
import { json } from "@/lib/server/http";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await officeActor(request, "staff.manage", { action: "staff.approve" });
  if (actor instanceof Response) return actor;
  if (actor.kind !== "staff") return officeError("forbidden", 403);
  const id = (await params).id;
  try {
    const refused = await confirmApproverCode(request, actor, "staff.approve", id);
    if (refused) return refused;
    await expireAccountActions();
    const approved: StaffActionApproved = await approveAccountAction(id, actor.chamber, { ...auditActor(actor), accountId: actor.accountId });
    return json(approved);
  } catch (err) {
    // Closed as failed (and audited) in its transaction.
    if (err instanceof AccountActionFailed) return officeError(err.code, err.code === "username_taken" ? 409 : 400);
    if (err instanceof AccountActionError) {
      await auditQuietly(auditActor(actor), { action: "staff.approve", outcome: "denied", details: { pendingId: id, error: err.code } });
      return officeError(err.code, accountActionStatus(err.code));
    }
    return officeErrorResponse(err);
  }
}
