/**
 * Two-factor enrolment, step two: a code from the app proves it holds the secret. The secret
 * becomes the account's, the code's step is used up, and the sign-in is complete (a new token).
 * Wrong codes count towards the account's CODE lock.
 */
import type { StaffSession } from "@/lib/api-types";
import { clearFailures, confirmTotp, lockedFor, registerFailure } from "@/lib/server/auth/accounts";
import { audit, auditQuietly } from "@/lib/server/auth/audit";
import { officeError, officeErrorResponse } from "@/lib/server/auth/guard";
import { refundAttempt, takeAttempt } from "@/lib/server/auth/limits";
import { body, jsonWithCookie, lockedSignedOut, publicAccount, sessionAuditActor, text, withSwitch } from "@/lib/server/auth/respond";
import { advanceSession, deleteSession, readSession, sessionCookie } from "@/lib/server/auth/sessions";
import { denyForeignCaller } from "@/lib/server/http";

export async function POST(request: Request) {
  const foreign = denyForeignCaller(request);
  if (foreign) return foreign;
  try {
    const session = await readSession(request);
    if (!session || session.stage !== "enrol") return officeError("unauthorised", 401);
    const wait = takeAttempt(request);
    if (wait > 0) return officeError("rate_limited", 429, { retryAfter: wait });
    const a = session.account;
    const who = sessionAuditActor(session);
    const locked = lockedFor(a, "code");
    if (locked > 0) return officeError("locked", 423, { retryAfter: locked });
    const code = text((await body(request))?.code, 20).replace(/\s/g, "");
    const result = await confirmTotp(a, code);
    if (result === "used") {
      refundAttempt(request);
      await auditQuietly(who, { action: "totp.enrol", outcome: "failure", details: { error: "code_used" } });
      return officeError("code_used", 401);
    }
    if (result === "wrong") {
      const lockFor = await registerFailure(a.id, "code");
      await auditQuietly(who, { action: "totp.enrol", outcome: "failure", details: { error: "invalid_code" } });
      if (lockFor > 0) {
        await deleteSession(session.tokenHash);
        return lockedSignedOut(request, lockFor);
      }
      return officeError("invalid_code", 401);
    }
    await clearFailures(a.id);
    refundAttempt(request);
    const { token, maxAge } = await advanceSession(session, "active");
    await audit(who, { action: "totp.enrol", outcome: "success" });
    await audit(who, { action: "signin", outcome: "success", details: { via: "enrolment" } });
    const view: StaffSession = withSwitch({ stage: "active", account: publicAccount(a), expiresAt: new Date(Date.now() + maxAge * 1000).toISOString() });
    return jsonWithCookie(view, sessionCookie(request, token, maxAge));
  } catch (err) {
    return officeErrorResponse(err);
  }
}
