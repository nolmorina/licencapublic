/**
 * Signing in to the Chamber office: GET where the sign-in stands; POST the username and password
 * (first step); DELETE to sign out. The next steps are ./password, ./totp/setup, ./totp/confirm
 * and ./code. Answers never reveal whether a username exists: an unknown name is answered, timed
 * and locked exactly like a wrong password. Wrong passwords are throttled per client (limits.ts) and
 * per username (the account's password lock).
 *
 * GET ?peek=1 answers the stage and the seconds left (StaffSessionPeek) without renewing anything:
 * the office asks it before warning that the session is about to end. Same guard as every GET; no
 * session, an expired one included (deleted when seen), answers `{ stage: "signed_out" }` only.
 */
import type { StaffSession, StaffSessionPeek } from "@/lib/api-types";
import {
  findByUsername, lockedFor, normaliseUsername, passwordMatches, registerFailure,
} from "@/lib/server/auth/accounts";
import { audit, auditQuietly } from "@/lib/server/auth/audit";
import { officeError, officeErrorResponse } from "@/lib/server/auth/guard";
import { ghostFailure, ghostLockedFor, refundAttempt, takeAttempt } from "@/lib/server/auth/limits";
import { activeView, body, jsonWithCookie, nextStage, publicAccount, sessionAuditActor, sessionView, text, withSwitch } from "@/lib/server/auth/respond";
import { clearedCookie, createSession, deleteSession, peekSession, purgeExpiredSessions, readSession, sessionCookie, type PeekedSession } from "@/lib/server/auth/sessions";
import { denyForeignCaller, json } from "@/lib/server/http";

export async function GET(request: Request) {
  const foreign = denyForeignCaller(request);
  if (foreign) return foreign;
  try {
    // ?peek=1: how long the session has left, WITHOUT renewing it (sessions.ts, peekSession).
    if (new URL(request.url).searchParams.get("peek") === "1") return json(peekView(await peekSession(request)));
    return json(sessionView(await readSession(request)));
  } catch (err) {
    return officeErrorResponse(err);
  }
}

/** A peek's answer: the stage, whose session it is, and the seconds left. Nothing more. */
function peekView(session: PeekedSession | null): StaffSessionPeek {
  if (!session) return { stage: "signed_out" };
  return {
    stage: session.stage,
    username: session.account.username,
    absoluteSeconds: session.absoluteSeconds,
    ...(session.idleSeconds !== null ? { idleSeconds: session.idleSeconds } : {}),
  };
}

export async function POST(request: Request) {
  const foreign = denyForeignCaller(request);
  if (foreign) return foreign;
  const wait = takeAttempt(request);
  if (wait > 0) return officeError("rate_limited", 429, { retryAfter: wait });
  try {
    const input = await body(request);
    const typed = text(input?.username, 100);
    const password = text(input?.password, 400);
    if (!typed || !password) return officeError("invalid_credentials", 401);
    const username = normaliseUsername(typed);
    // A name that cannot exist is still counted and locked, under a bounded key.
    const ghostKey = username ?? `invalid:${typed.trim().toLowerCase().slice(0, 60)}`;
    const account = username ? await findByUsername(username) : null;
    const auditWho = account
      ? { accountId: account.id, username: account.username, chamber: account.chamber }
      : { accountId: null, username: null, chamber: null };

    // The PASSWORD lock: it stops new password sign-ins only. A session already signed in keeps
    // working (approvals check the code lock), so locking a name from outside costs its owner no work.
    const locked = account ? lockedFor(account, "password") : ghostLockedFor(ghostKey);
    if (locked > 0) {
      await auditQuietly(auditWho, { action: "signin.password", outcome: "failure", details: { error: "locked" } });
      return officeError("locked", 423, { retryAfter: locked });
    }

    const ok = await passwordMatches(account, password);
    if (!ok || !account || account.disabled) {
      const lockFor = account ? await registerFailure(account.id, "password") : ghostFailure(ghostKey);
      await auditQuietly(auditWho, {
        action: "signin.password", outcome: "failure",
        details: { error: account?.disabled && ok ? "disabled" : "invalid_credentials", ...(lockFor ? { lockedFor: lockFor } : {}) },
      });
      return lockFor > 0 ? officeError("locked", 423, { retryAfter: lockFor }) : officeError("invalid_credentials", 401);
    }

    refundAttempt(request);

    // A previous sign-in in this browser ends here.
    const previous = await readSession(request).catch(() => null);
    if (previous) await deleteSession(previous.tokenHash);
    if (Math.random() < 0.05) await purgeExpiredSessions();

    // `active` only under the local test switch DEV_NO_AUTHENTICATOR (no code step; respond.ts): the
    // session is stored as one that passed no code (second_factor false) and its rows say so.
    const stage = nextStage(account);
    const withoutCode = stage === "active";
    const { token, maxAge } = await createSession(account.id, stage, withoutCode);
    const rowsWho = withoutCode ? { ...auditWho, secondFactor: "off" as const } : auditWho;
    await audit(rowsWho, { action: "signin.password", outcome: "success", details: { stage } });
    if (stage === "active") {
      await audit(rowsWho, { action: "signin", outcome: "success", details: { via: "password" } });
      return jsonWithCookie(activeView(account, maxAge), sessionCookie(request, token, maxAge));
    }
    const view: StaffSession = withSwitch({ stage, account: publicAccount(account) });
    return jsonWithCookie(view, sessionCookie(request, token, maxAge));
  } catch (err) {
    return officeErrorResponse(err);
  }
}

export async function DELETE(request: Request) {
  const foreign = denyForeignCaller(request);
  if (foreign) return foreign;
  try {
    const session = await readSession(request);
    if (session) {
      await deleteSession(session.tokenHash);
      await auditQuietly(sessionAuditActor(session), { action: "signout", outcome: "success", details: { stage: session.stage } });
    }
    return jsonWithCookie(withSwitch({ stage: "signed_out" }), clearedCookie(request));
  } catch (err) {
    return officeErrorResponse(err);
  }
}
