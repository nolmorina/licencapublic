/**
 * Change one's own password. At the `password` stage (first sign-in, or after a reset) the initial
 * password was given a moment ago and only the new one is asked; when signed in, the current one
 * is asked again. Policy: 12 characters or more, not the username, not the initial (or current)
 * password. Every other session of the account ends.
 */
import type { StaffSession } from "@/lib/api-types";
import { lockedFor, passwordProblem, registerFailure, setOwnPassword, verifyCurrentPassword } from "@/lib/server/auth/accounts";
import { audit, auditQuietly } from "@/lib/server/auth/audit";
import { officeError, officeErrorResponse } from "@/lib/server/auth/guard";
import { refundAttempt, takeAttempt } from "@/lib/server/auth/limits";
import { activeView, body, jsonWithCookie, lockedSignedOut, nextStage, publicAccount, sessionAuditActor, text, withSwitch } from "@/lib/server/auth/respond";
import { advanceSession, deleteSession, readSession, sessionCookie } from "@/lib/server/auth/sessions";
import { denyForeignCaller, json } from "@/lib/server/http";

export async function POST(request: Request) {
  const foreign = denyForeignCaller(request);
  if (foreign) return foreign;
  try {
    const session = await readSession(request);
    if (!session || (session.stage !== "password" && session.stage !== "active")) return officeError("unauthorised", 401);
    const a = session.account;
    const who = sessionAuditActor(session);
    const input = await body(request);
    const next = text(input?.next, 400);

    if (session.stage === "active") {
      const wait = takeAttempt(request);
      if (wait > 0) return officeError("rate_limited", 429, { retryAfter: wait });
      // The PASSWORD lock (which strangers can trip) refuses the change but never ends this session;
      // only this session's own wrong guess that reaches the lock does.
      const locked = lockedFor(a, "password");
      if (locked > 0) return officeError("locked", 423, { retryAfter: locked });
      if (!(await verifyCurrentPassword(a, text(input?.current, 400)))) {
        const lockFor = await registerFailure(a.id, "password");
        await auditQuietly(who, { action: "password.change", outcome: "failure", details: { error: "wrong_password" } });
        if (lockFor > 0) {
          // Locked while signed in: the session ends too.
          await deleteSession(session.tokenHash);
          return lockedSignedOut(request, lockFor);
        }
        return officeError("wrong_password", 401);
      }
      refundAttempt(request);
    }

    const problem = await passwordProblem(a, next);
    if (problem) {
      await auditQuietly(who, { action: "password.change", outcome: "failure", details: { error: problem } });
      return officeError("password_policy", 400, { fields: [problem] });
    }

    if (session.stage === "active") {
      await setOwnPassword(a.id, next, session.tokenHash);
      await audit(who, { action: "password.change", outcome: "success" });
      return json({ ok: true });
    }

    // First sign-in: the initial password is gone; next comes two-factor (or, under the local test
    // switch DEV_NO_AUTHENTICATOR, the office at once).
    await setOwnPassword(a.id, next, null);
    const stage = nextStage({ must_change_password: false, totp_secret: a.totp_secret });
    // Active at once only under the switch: stored as a session that passed no code (second_factor false).
    const withoutCode = stage === "active";
    const { token, maxAge } = await advanceSession(session, stage, withoutCode);
    const rowsWho = withoutCode ? { ...who, secondFactor: "off" as const } : who;
    await audit(rowsWho, { action: "password.change", outcome: "success", details: { stage: "initial" } });
    if (stage === "active") {
      await audit(rowsWho, { action: "signin", outcome: "success", details: { via: "password" } });
      return jsonWithCookie(activeView(a, maxAge), sessionCookie(request, token, maxAge));
    }
    const view: StaffSession = withSwitch({ stage, account: publicAccount(a) });
    return jsonWithCookie(view, sessionCookie(request, token, maxAge));
  } catch (err) {
    return officeErrorResponse(err);
  }
}
