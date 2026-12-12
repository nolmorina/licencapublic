/**
 * Sessions of the Chamber office. The cookie holds a random 256-bit token; the database holds only
 * its SHA-256. A session has a stage: after a correct password it may only do the next step of
 * the sign-in (change the initial password, set up two-factor, give the code); only `active` can
 * use the office. The token is replaced whenever the stage becomes `active`.
 *
 *   before active   10 minutes from the password step
 *   active          8 hours from activation (absolute), 30 minutes without a request (idle)
 *
 * Every office request renews the idle time (readSession). peekSession() reads the time left
 * without renewing it, for the office's warning two minutes before the end (audit 2026-11-28,
 * finding 5, WCAG 2.2.1). The 8-hour end is never extended.
 *
 * `second_factor` (migration 0010) is false for a session that became `active` WITHOUT an
 * authenticator code, under the local test switch DEV_NO_AUTHENTICATOR (./second-factor.ts). Such a
 * session lives only while the switch is honoured: readSession() deletes it and answers "no
 * session" at the first request after the switch is off, so it cannot come back when the switch is
 * turned on again. Its audit rows carry `secondFactor: "off"` (./audit.ts).
 */
import { query } from "../db";
import type { AccountRow } from "./accounts";
import { randomToken, sha256 } from "./crypto";
import { authenticatorOff } from "./second-factor";

export const SESSION_COOKIE = "licenca_staff";
export type SessionStage = "password" | "enrol" | "code" | "active";

export const PRE_AUTH_SECONDS = 10 * 60;
export const ABSOLUTE_SECONDS = 8 * 60 * 60;
export const IDLE_SECONDS = 30 * 60;
/** last_seen_at is written at most this often, so reads do not each cost a write. */
const TOUCH_EVERY_SECONDS = 60;

export interface Session {
  tokenHash: Buffer;
  stage: SessionStage;
  expiresAt: Date;
  account: AccountRow;
  /** False when the session became active without an authenticator code (the local test switch). */
  secondFactor: boolean;
  /**
   * Set by confirmApproverCode (./approval.ts) when THIS request's approval was made without a code
   * (the local test switch). Lives on this request's Session object only; never stored.
   */
  approvedWithoutCode?: boolean;
}

/** Whether audit rows written for this session carry `secondFactor: "off"`. */
export function sessionSkippedCode(session: Pick<Session, "secondFactor" | "approvedWithoutCode">): boolean {
  return !session.secondFactor || session.approvedWithoutCode === true;
}

/** The session token from the request's Cookie header, or null. */
export function tokenFrom(request: Request): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === SESSION_COOKIE) {
      const value = part.slice(eq + 1).trim();
      return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
    }
  }
  return null;
}

function secure(request: Request): boolean {
  return new URL(request.url).protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
}

/** Set-Cookie for a session token: httpOnly, SameSite=Strict, Path=/, Secure on https. */
export function sessionCookie(request: Request, token: string, maxAgeSeconds: number): string {
  return [`${SESSION_COOKIE}=${token}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${maxAgeSeconds}`, ...(secure(request) ? ["Secure"] : [])].join("; ");
}

export function clearedCookie(request: Request): string {
  return [`${SESSION_COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=0", ...(secure(request) ? ["Secure"] : [])].join("; ");
}

/**
 * A new session for the account at `stage`. Returns the token (for the cookie) and its lifetime.
 * `withoutCode`: the session becomes `active` without an authenticator code (the local test switch);
 * it is stored with second_factor = false. Only allowed for `active` while the switch is honoured.
 */
export async function createSession(accountId: string, stage: SessionStage, withoutCode = false): Promise<{ token: string; maxAge: number }> {
  if (withoutCode && (stage !== "active" || !authenticatorOff())) throw new Error("A session without a code exists only as an active session under the local test switch");
  const token = randomToken();
  const maxAge = stage === "active" ? ABSOLUTE_SECONDS : PRE_AUTH_SECONDS;
  await query(
    "INSERT INTO staff_sessions (token_hash, account_id, stage, expires_at, second_factor) VALUES ($1, $2, $3, now() + make_interval(secs => $4), $5)",
    [sha256(token), accountId, stage, maxAge, !withoutCode],
  );
  return { token, maxAge };
}

/**
 * Moves a sign-in to its next stage. A new token replaces the old one (the old row is deleted),
 * so a token seen before the sign-in finished is worth nothing after it.
 */
export async function advanceSession(old: Session, stage: SessionStage, withoutCode = false): Promise<{ token: string; maxAge: number }> {
  await deleteSession(old.tokenHash);
  return createSession(old.account.id, stage, withoutCode);
}

interface SessionRow {
  token_hash: Buffer; stage: SessionStage; expires_at: Date; second_factor: boolean; expired: boolean; idle: boolean; stale: boolean;
  idle_left: number | null; absolute_left: number;
}

/** A session as a peek sees it: the session, and the whole seconds left until it ends (PostgreSQL's clock). */
export interface PeekedSession extends Session {
  /** Seconds until the idle end (30 minutes after the last renewal); null before `active`, which has no idle end. */
  idleSeconds: number | null;
  /** Seconds until the absolute end (8 hours after activation; 10 minutes after the password step before that). */
  absoluteSeconds: number;
}

/**
 * The live session of a request, with its account, or null: no cookie, unknown token, expired
 * (absolute or idle), the account disabled, or a session that became active without a code while
 * the local test switch is no longer honoured. Such a session is deleted when seen.
 *
 * The session's times are stamped by PostgreSQL (`now()`), so they are compared there too: one
 * clock, whatever the app server's clock says. A read RENEWS the idle time (last_seen_at, written
 * at most every TOUCH_EVERY_SECONDS).
 */
export async function readSession(request: Request): Promise<Session | null> {
  const found = await lookUp(request, true);
  if (!found) return null;
  const { idleSeconds: _i, absoluteSeconds: _a, ...session } = found;
  void _i; void _a;
  return session;
}

/**
 * The same session readSession() would return, with the seconds it has left, WITHOUT renewing it:
 * last_seen_at is never written, and nothing is created or changed. A session that has ended is
 * deleted and answered null, exactly as readSession() does. For the office's warning before the
 * session ends (GET /api/issuer/session?peek=1), which must be able to ask without extending.
 */
export async function peekSession(request: Request): Promise<PeekedSession | null> {
  return lookUp(request, false);
}

async function lookUp(request: Request, touch: boolean): Promise<PeekedSession | null> {
  const token = tokenFrom(request);
  if (!token) return null;
  await purgeCodelessSessionsIfSwitchOff();
  const tokenHash = sha256(token);
  // Seconds left are rounded DOWN, so a client never hears of more time than the server will give.
  const rows = await query<SessionRow & { account: AccountRow }>(
    `SELECT s.token_hash, s.stage, s.expires_at, s.second_factor, s.expires_at <= now() AS expired,
            (s.stage = 'active' AND s.last_seen_at < now() - make_interval(secs => $2)) AS idle,
            s.last_seen_at < now() - make_interval(secs => $3) AS stale,
            CASE WHEN s.stage = 'active'
                 THEN floor(extract(epoch FROM (s.last_seen_at + make_interval(secs => $2) - now())))::int END AS idle_left,
            floor(extract(epoch FROM (s.expires_at - now())))::int AS absolute_left,
            row_to_json(a.*) AS account
       FROM staff_sessions s JOIN staff_accounts a ON a.id = s.account_id WHERE s.token_hash = $1`,
    [tokenHash, IDLE_SECONDS, TOUCH_EVERY_SECONDS],
  );
  const row = rows[0];
  if (!row) return null;
  const account = reviveAccount(row.account);
  // Made without a code under the local test switch, which is off now: gone for good, like an expired session.
  const codeSkippedAndSwitchOff = !row.second_factor && !authenticatorOff();
  if (row.expired || row.idle || account.disabled || codeSkippedAndSwitchOff) {
    await deleteSession(tokenHash);
    return null;
  }
  let idleLeft = row.idle_left === null ? null : Math.max(0, Number(row.idle_left));
  if (touch && row.stale) {
    await query("UPDATE staff_sessions SET last_seen_at = now() WHERE token_hash = $1", [tokenHash]);
    if (idleLeft !== null) idleLeft = IDLE_SECONDS;
  }
  return {
    tokenHash, stage: row.stage, expiresAt: row.expires_at, account, secondFactor: row.second_factor,
    idleSeconds: idleLeft, absoluteSeconds: Math.max(0, Number(row.absolute_left)),
  };
}

/** True once this process has deleted the code-less sessions since it last saw the switch honoured. */
let codelessPurged = false;

/**
 * While the switch is not honoured, every session that became active without a code is deleted,
 * not only the one in hand: one that is not used while the switch is off must not come back to
 * life when it is turned on again. Done at the first session read after the process sees the switch
 * off (at start, or after it was on), so it costs one statement per change, not one per request.
 */
async function purgeCodelessSessionsIfSwitchOff(): Promise<void> {
  if (authenticatorOff()) {
    codelessPurged = false;
    return;
  }
  if (codelessPurged) return;
  await query("DELETE FROM staff_sessions WHERE NOT second_factor");
  codelessPurged = true;
}

/** row_to_json gives dates as strings: back to the AccountRow shape. */
function reviveAccount(raw: AccountRow): AccountRow {
  const r = raw as unknown as Record<string, unknown>;
  return {
    ...raw,
    totp_last_step: r.totp_last_step === null || r.totp_last_step === undefined ? null : String(r.totp_last_step),
    totp_approval_step: r.totp_approval_step === null || r.totp_approval_step === undefined ? null : String(r.totp_approval_step),
    locked_until: r.locked_until ? new Date(r.locked_until as string) : null,
    code_locked_until: r.code_locked_until ? new Date(r.code_locked_until as string) : null,
    created_at: new Date(r.created_at as string),
    credentials_issued_by_admin_at: r.credentials_issued_by_admin_at ? new Date(r.credentials_issued_by_admin_at as string) : null,
  };
}

export async function deleteSession(tokenHash: Buffer): Promise<void> {
  await query("DELETE FROM staff_sessions WHERE token_hash = $1", [tokenHash]);
}

/** Housekeeping: rows past their absolute end. Called now and then by the sign-in route. */
export async function purgeExpiredSessions(): Promise<void> {
  await query(`DELETE FROM staff_sessions WHERE expires_at <= now() OR (stage = 'active' AND last_seen_at < now() - make_interval(secs => $1))`, [IDLE_SECONDS]);
}
