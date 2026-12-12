/**
 * The approver's second factor, shared by every approve route (licence actions and account
 * actions): the per-client attempt limit, the account's CODE lock, a current authenticator code
 * (accepted once only for an approval), and sign-out when the failures lock the account.
 *
 * Only the code lock applies here. The password lock is tripped by anyone who reaches the sign-in
 * form (usernames are predictable), so it must not stop a registrar who is already signed in.
 * A wrong code counts towards the code lock; a correct code already used for an approval
 * (`code_used`) does not. The code that signed this session in may approve once in the same step.
 *
 * With the local test switch DEV_NO_AUTHENTICATOR honoured (./second-factor.ts) no code is asked:
 * the attempt limit and the account check still apply; the code lock and `code_used` do not come
 * into play; the actor's session is marked `approvedWithoutCode`, so every audit row of this
 * approval (built with auditActor(actor)) carries `secondFactor: "off"`, also for a session that
 * did pass a code at sign-in. Every other rule of an approval is checked by the caller as always.
 */
import { checkTotp, findById, lockedFor, registerFailure } from "./accounts";
import { auditQuietly } from "./audit";
import { auditActor, officeError, type Actor } from "./guard";
import { refundAttempt, takeAttempt } from "./limits";
import { body, lockedSignedOut, text } from "./respond";
import { authenticatorOff } from "./second-factor";
import { deleteSession } from "./sessions";

type StaffActor = Extract<Actor, { kind: "staff" }>;

/**
 * Null when the request's `code` is a current authenticator code of the signed-in approver; else
 * the Response that refuses it (429, 401 `invalid_code` or `code_used`, 423). A refused code is
 * written to the audit log under `auditAction` with `{ pendingId, error }`. Throws when the database
 * fails or the body is over the cap.
 */
export async function confirmApproverCode(request: Request, actor: StaffActor, auditAction: string, pendingId: string): Promise<Response | null> {
  const wait = takeAttempt(request);
  if (wait > 0) return officeError("rate_limited", 429, { retryAfter: wait });
  const account = await findById(actor.accountId);
  if (!account) return officeError("unauthorised", 401);
  if (authenticatorOff()) {
    refundAttempt(request); // nothing was guessed
    actor.session.approvedWithoutCode = true;
    return null;
  }
  const locked = lockedFor(account, "code");
  if (locked > 0) return officeError("locked", 423, { retryAfter: locked });
  const result = await checkTotp(account, text((await body(request))?.code, 20), "approval");
  if (result === "used") {
    refundAttempt(request); // a correct code, only too early: not a guess
    await auditQuietly(auditActor(actor), { action: auditAction, outcome: "failure", details: { pendingId, error: "code_used" } });
    return officeError("code_used", 401);
  }
  if (result === "wrong") {
    const lockFor = await registerFailure(account.id, "code");
    await auditQuietly(auditActor(actor), { action: auditAction, outcome: "failure", details: { pendingId, error: "invalid_code", ...(lockFor ? { lockedFor: lockFor } : {}) } });
    if (lockFor > 0) {
      await deleteSession(actor.session.tokenHash);
      return lockedSignedOut(request, lockFor);
    }
    return officeError("invalid_code", 401);
  }
  refundAttempt(request);
  return null;
}
