/** Small helpers for the account routes: JSON bodies, cookies, the session's public shape. */
import type { StaffSession } from "../../api-types";
import { readBodyText } from "../http";
import type { AccountRow } from "./accounts";
import { authenticatorOff } from "./second-factor";
import { clearedCookie, sessionSkippedCode, type Session } from "./sessions";
import type { AuditActor } from "./audit";

/** The largest body an office route reads (the batch route allows more: BATCH_BODY_MAX). */
export const OFFICE_BODY_MAX = 64 * 1024;
/** A batch of BATCH_LIMIT rows. */
export const BATCH_BODY_MAX = 256 * 1024;

/**
 * The request's JSON body as an object, or null (malformed, or not an object). Read as a stream and
 * capped at `max` bytes: a larger body throws BodyTooLargeError (toApiError answers 413), so call it
 * inside the route's try. Call it only AFTER the caller has passed the gate (officeActor).
 */
export async function body(request: Request, max = OFFICE_BODY_MAX): Promise<Record<string, unknown> | null> {
  const raw = await readBodyText(request, max);
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export const text = (value: unknown, max = 400): string => (typeof value === "string" ? value.slice(0, max) : "");

/** A JSON answer with a Set-Cookie header (no-store, like every office answer). */
export function jsonWithCookie(value: unknown, cookie: string, status = 200): Response {
  const headers = new Headers({ "Cache-Control": "no-store", "Content-Type": "application/json" });
  headers.append("Set-Cookie", cookie);
  return new Response(JSON.stringify(value), { status, headers });
}

/** The audit actor of a session in the sign-in routes: `secondFactor: "off"` when it passed no code. */
export function sessionAuditActor(session: Session): AuditActor {
  const a = session.account;
  return { accountId: a.id, username: a.username, chamber: a.chamber, ...(sessionSkippedCode(session) ? { secondFactor: "off" as const } : {}) };
}

export function publicAccount(a: AccountRow): NonNullable<StaffSession["account"]> {
  return { username: a.username, displayName: a.display_name, chamber: a.chamber, role: a.role };
}

/**
 * Every StaffSession answer goes through this: it adds `authenticatorOff: true` while the local test
 * switch DEV_NO_AUTHENTICATOR is honoured, so the office's screens can say so (and drop the code
 * fields). Absent otherwise.
 */
export function withSwitch(view: StaffSession): StaffSession {
  return authenticatorOff() ? { ...view, authenticatorOff: true } : view;
}

export function sessionView(session: Session | null): StaffSession {
  if (!session) return withSwitch({ stage: "signed_out" });
  return withSwitch({
    stage: session.stage,
    account: publicAccount(session.account),
    ...(session.stage === "active" ? { expiresAt: session.expiresAt.toISOString() } : {}),
  });
}

/**
 * The stage that follows a correct password (or a changed initial password). With the local test
 * switch on there is no code step and no enrolment: straight to `active` (the forced change of an
 * initial password still comes first). The account's authenticator state is left as it is.
 */
export function nextStage(a: Pick<AccountRow, "must_change_password" | "totp_secret">): "password" | "enrol" | "code" | "active" {
  if (a.must_change_password) return "password";
  if (authenticatorOff()) return "active";
  return a.totp_secret ? "code" : "enrol";
}

/** The answer for a session that has just become `active` (its absolute end `maxAge` seconds from now). */
export function activeView(a: AccountRow, maxAge: number): StaffSession {
  return withSwitch({ stage: "active", account: publicAccount(a), expiresAt: new Date(Date.now() + maxAge * 1000).toISOString() });
}

/** 423 "locked", and the browser's session cookie cleared (the server-side session is deleted by the caller). */
export function lockedSignedOut(request: Request, retryAfter: number): Response {
  return jsonWithCookie({ error: "locked", retryAfter }, clearedCookie(request), 423);
}
