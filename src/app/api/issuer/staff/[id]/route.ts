/**
 * One account of the admin's own chamber.
 *
 *  - `{action: "disable"}`: an OFFICER or REGISTRAR is disabled at once by one administrator (200
 *    `{ account }`); its sessions end. An enabled ADMINISTRATOR is not: the request is PROPOSED (202
 *    StaffProposed, no password part) and a different administrator, never the one concerned,
 *    approves it (decided 2026-11-26); nothing happens to the account before that. Refused when
 *    fewer than two enabled administrators would remain (`below_minimum`, 409: the operator uses
 *    `npm run staff:disable -- <username>`), when nobody else could approve (`no_approver`), when a
 *    request for the account is already waiting (`pending_exists`). An actor whose own credentials
 *    an administrator issued less than 24 hours ago disables nobody (`credentials_recent`, 403).
 *  - `{action: "enable" | "reset_password" | "reset_totp"}` or `{action: "role", role}`: PROPOSED
 *    (202 StaffProposed `{ action, passwordPart? }`; `reset_password` carries part 1 of the new
 *    initial password, for the proposer once); a different administrator, not the account itself,
 *    approves it at /api/issuer/staff/actions/{id}/approve (decided 2026-11-26).
 *
 * An admin cannot do any of these to their own account (`own_account`; a locked-out admin is reset
 * with `npm run staff:reset`, a disabled one re-enabled with `npm run staff:enable`).
 */
import { z } from "zod";
import type { StaffProposed } from "@/lib/api-types";
import { AccountActionError, accountActionStatus, disableAccount, expireAccountActions, proposeAccountAction } from "@/lib/server/auth/account-actions";
import { isUuid } from "@/lib/server/auth/accounts";
import { auditQuietly } from "@/lib/server/auth/audit";
import { auditActor, officeActor, officeError, officeErrorResponse } from "@/lib/server/auth/guard";
import { body } from "@/lib/server/auth/respond";
import { STAFF_ROLES } from "@/lib/server/auth/roles";
import { errorResponse, json } from "@/lib/server/http";

const actionSchema = z.union([
  z.strictObject({ action: z.enum(["disable", "enable", "reset_password", "reset_totp"]) }),
  z.strictObject({ action: z.literal("role"), role: z.enum(STAFF_ROLES) }),
]);

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await officeActor(request, "staff.manage", { action: "staff.manage" });
  if (actor instanceof Response) return actor;
  if (actor.kind !== "staff") return officeError("forbidden", 403);
  let input;
  try {
    input = actionSchema.parse(await body(request));
  } catch (err) {
    return errorResponse(err);
  }
  const id = (await params).id;
  const who = auditActor(actor);
  try {
    await expireAccountActions();
    if (input.action === "disable") {
      const outcome = await disableAccount(actor.chamber, { ...who, accountId: actor.accountId }, id);
      return "proposed" in outcome ? json(outcome.proposed satisfies StaffProposed, 202) : json({ account: outcome.account });
    }
    const proposal = input.action === "role" ? { kind: "role" as const, targetId: id, role: input.role } : { kind: input.action, targetId: id };
    const proposed: StaffProposed = await proposeAccountAction(actor.chamber, { ...who, accountId: actor.accountId }, proposal);
    return json(proposed, 202);
  } catch (err) {
    if (err instanceof AccountActionError) {
      await auditQuietly(who, {
        action: input.action === "disable" ? "staff.disable" : "staff.propose", outcome: "denied",
        details: { kind: input.action, target: isUuid(id) ? id : null, error: err.code },
      });
      return officeError(err.code, accountActionStatus(err.code));
    }
    return officeErrorResponse(err);
  }
}
