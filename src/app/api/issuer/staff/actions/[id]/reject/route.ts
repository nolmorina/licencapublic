/** Reject a pending account action: any administrator of the chamber except the proposer (the account concerned may reject it). Nothing changes. */
import { AccountActionError, accountActionStatus, closeAccountAction, expireAccountActions } from "@/lib/server/auth/account-actions";
import { auditActor, officeActor, officeError, officeErrorResponse } from "@/lib/server/auth/guard";
import { json } from "@/lib/server/http";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await officeActor(request, "staff.manage", { action: "staff.reject" });
  if (actor instanceof Response) return actor;
  if (actor.kind !== "staff") return officeError("forbidden", 403);
  const id = (await params).id;
  try {
    await expireAccountActions();
    const action = await closeAccountAction(id, actor.chamber, { ...auditActor(actor), accountId: actor.accountId }, "rejected");
    return json({ action });
  } catch (err) {
    if (err instanceof AccountActionError) return officeError(err.code, accountActionStatus(err.code));
    return officeErrorResponse(err);
  }
}
