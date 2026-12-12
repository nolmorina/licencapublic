/**
 * The second step of a sign-in (stage `code`): the 6-digit code from the authenticator app. A code
 * signs in once only, within one 30-second step of now (the same code may still approve once, see
 * ../../../../lib/server/auth/approval.ts). Wrong codes count towards the account's CODE lock (the
 * password lock does not apply here: the session already proved the password). A correct code that
 * was already used answers `code_used` and counts towards nothing: wait for the next code.
 *
 * Under the local test switch DEV_NO_AUTHENTICATOR (auth/second-factor.ts) a sign-in left half-way
 * at `code` or `enrol` (begun before the switch was turned on) is completed here WITHOUT a code: the
 * password was already proven, no enrolment is made or changed, the row says `via: "password"` and
 * `secondFactor: "off"`, and the session is stored as one that passed no code (second_factor false:
 * it ends at its first request after the switch is off, auth/sessions.ts).
 */
import type { StaffSession } from "@/lib/api-types";
import { checkTotp, clearFailures, lockedFor, registerFailure } from "@/lib/server/auth/accounts";
import { audit, auditQuietly } from "@/lib/server/auth/audit";
import { officeError, officeErrorResponse } from "@/lib/server/auth/guard";
import { refundAttempt, takeAttempt } from "@/lib/server/auth/limits";
import { activeView, body, jsonWithCookie, lockedSignedOut, publicAccount, sessionAuditActor, text, withSwitch } from "@/lib/server/auth/respond";
import { authenticatorOff } from "@/lib/server/auth/second-factor";
import { advanceSession, deleteSession, readSession, sessionCookie } from "@/lib/server/auth/sessions";
import { denyForeignCaller } from "@/lib/server/http";

export async function POST(request: Request) {
  const foreign = denyForeignCaller(request);
  if (foreign) return foreign;
  try {
    const session = await readSession(request);
    const off = authenticatorOff();
    if (!session || !(session.stage === "code" || (off && session.stage === "enrol"))) return officeError("unauthorised", 401);
    const wait = takeAttempt(request);
    if (wait > 0) return officeError("rate_limited", 429, { retryAfter: wait });
    const a = session.account;
    const who = sessionAuditActor(session);
    if (off) {
      refundAttempt(request);
      const { token, maxAge } = await advanceSession(session, "active", true);
      await audit({ ...who, secondFactor: "off" }, { action: "signin", outcome: "success", details: { via: "password" } });
      return jsonWithCookie(activeView(a, maxAge), sessionCookie(request, token, maxAge));
    }
    const locked = lockedFor(a, "code");
    if (locked > 0) {
      await deleteSession(session.tokenHash);
      return lockedSignedOut(request, locked);
    }
    const code = text((await body(request))?.code, 20);
    const result = await checkTotp(a, code, "signin");
    if (result === "used") {
      refundAttempt(request);
      await auditQuietly(who, { action: "signin.code", outcome: "failure", details: { error: "code_used" } });
      return officeError("code_used", 401);
    }
    if (result === "wrong") {
      const lockFor = await registerFailure(a.id, "code");
      await auditQuietly(who, { action: "signin.code", outcome: "failure", details: { error: "invalid_code", ...(lockFor ? { lockedFor: lockFor } : {}) } });
      if (lockFor > 0) {
        await deleteSession(session.tokenHash);
        return lockedSignedOut(request, lockFor);
      }
      return officeError("invalid_code", 401);
    }
    await clearFailures(a.id);
    refundAttempt(request);
    const { token, maxAge } = await advanceSession(session, "active");
    await audit(who, { action: "signin", outcome: "success", details: { via: "code" } });
    const view: StaffSession = withSwitch({ stage: "active", account: publicAccount(a), expiresAt: new Date(Date.now() + maxAge * 1000).toISOString() });
    return jsonWithCookie(view, sessionCookie(request, token, maxAge));
  } catch (err) {
    return officeErrorResponse(err);
  }
}
