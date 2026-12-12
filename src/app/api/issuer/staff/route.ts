/**
 * The accounts of the admin's own chamber. GET: the accounts and the chamber's pending account
 * actions (StaffOverview). POST: PROPOSES a new account (201 StaffProposed); nothing exists until a
 * different administrator approves it (/api/issuer/staff/actions/{id}/approve). The initial password
 * has two parts: this answer carries part 1 (for the proposer, once), the approval's answer part 2
 * (for the approver, once). Usernames start with the chamber: "oik." or "omk.".
 * Credentials issued that way keep the account out of two-person licence actions for
 * CREDENTIALS_WAIT_HOURS.
 */
import { z } from "zod";
import type { StaffOverview, StaffProposed } from "@/lib/api-types";
import { AccountActionError, accountActionStatus, expireAccountActions, listAccountActions, proposeAccountAction } from "@/lib/server/auth/account-actions";
import { listAccounts } from "@/lib/server/auth/accounts";
import { auditQuietly } from "@/lib/server/auth/audit";
import { auditActor, officeActor, officeError, officeErrorResponse } from "@/lib/server/auth/guard";
import { body } from "@/lib/server/auth/respond";
import { STAFF_ROLES } from "@/lib/server/auth/roles";
import { errorResponse, json } from "@/lib/server/http";

export async function GET(request: Request) {
  const actor = await officeActor(request, "staff.manage");
  if (actor instanceof Response) return actor;
  try {
    await expireAccountActions();
    const overview: StaffOverview = { accounts: await listAccounts(actor.chamber), actions: await listAccountActions(actor.chamber) };
    return json(overview);
  } catch (err) {
    return officeErrorResponse(err);
  }
}

const createSchema = z.strictObject({
  username: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9._-]{2,39}$/),
  displayName: z.string().trim().min(1).max(80).regex(/^[^\u0000-\u001f<>]+$/),
  role: z.enum(STAFF_ROLES),
});

export async function POST(request: Request) {
  const actor = await officeActor(request, "staff.manage", { action: "staff.propose" });
  if (actor instanceof Response) return actor;
  if (actor.kind !== "staff") return officeError("forbidden", 403);
  let input;
  try {
    input = createSchema.parse(await body(request));
  } catch (err) {
    return errorResponse(err);
  }
  if (!input.username.startsWith(`${actor.chamber}.`) || input.username.length < actor.chamber.length + 2)
    return officeError("invalid_input", 400, { fields: ["username"] });
  try {
    await expireAccountActions();
    const proposed: StaffProposed = await proposeAccountAction(actor.chamber, { ...auditActor(actor), accountId: actor.accountId }, { kind: "create", ...input });
    return json(proposed, 201);
  } catch (err) {
    if (err instanceof AccountActionError) {
      await auditQuietly(auditActor(actor), { action: "staff.propose", outcome: "denied", details: { kind: "create", targetUsername: input.username, error: err.code } });
      return officeError(err.code, accountActionStatus(err.code));
    }
    return officeErrorResponse(err);
  }
}
