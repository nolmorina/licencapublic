/**
 * Staff accounts: creation, passwords, two-factor (TOTP), lockout, disabling. Server-only.
 *
 * Two locks per account: one for passwords (anyone on the network can trip it, so it stops only new
 * password sign-ins) and one for authenticator codes (only a holder of the password or a signed-in
 * session can trip it; it stops the sign-in code step, enrolment and approvals).
 *
 * Every change that ends what an account could do before (disabled, password reset, two-factor
 * reset, password changed) deletes the account's sessions in the same transaction.
 */
import type { StaffAccountDto } from "../../api-types";
import type { IssuerId } from "../../licence/profile";
import { query, transaction } from "../db";
import {
  decryptSecret, dummyPasswordHash, encryptSecret, hashPassword, matchTotp, newTotpSecret, randomInitialPassword, verifyPassword,
} from "./crypto";
import type { StaffRole } from "./roles";
import { appKey } from "./secret";

export interface AccountRow {
  id: string;
  username: string;
  display_name: string;
  chamber: IssuerId;
  role: StaffRole;
  password_hash: string;
  must_change_password: boolean;
  totp_secret: string | null;
  totp_pending: string | null;
  /** Last step accepted to sign in (or enrol). */
  totp_last_step: string | null;
  /** Last step accepted for an approval. */
  totp_approval_step: string | null;
  disabled: boolean;
  /** Password failures, and the password lock. */
  failed_attempts: number;
  locked_until: Date | null;
  /** Authenticator-code failures, and the code lock. */
  code_failed_attempts: number;
  code_locked_until: Date | null;
  created_at: Date;
  /** When an administrator last issued this account's credentials through the office; null for the staff script. */
  credentials_issued_by_admin_at: Date | null;
}

/**
 * Who hands out credentials. `admin`: an administrator through the office API; the account then
 * waits CREDENTIALS_WAIT_HOURS (./pending) before it may take part in a two-person action. `script`:
 * the operator's staff script (`npm run staff:init` / `staff:reset`), which is exempt, so the first
 * accounts of a fresh setup can try a revocation on day one.
 */
export type IssuedBy = "admin" | "script";
const issuedAt = (by: IssuedBy) => (by === "admin" ? "now()" : "credentials_issued_by_admin_at");

export function toDto(row: AccountRow): StaffAccountDto {
  // The later of the two locks (an admin sees that the account is locked, not which lock).
  const until = [row.locked_until, row.code_locked_until].filter((d): d is Date => !!d && d.getTime() > Date.now()).sort((a, b) => b.getTime() - a.getTime())[0];
  const locked = until ? until.toISOString() : null;
  return {
    id: row.id, username: row.username, displayName: row.display_name, chamber: row.chamber, role: row.role,
    disabled: row.disabled, mustChangePassword: row.must_change_password, totpEnrolled: row.totp_secret !== null,
    lockedUntil: locked, createdAt: row.created_at.toISOString(),
  };
}

export const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{2,39}$/;

/** Usernames are compared in lower case; anything that cannot be a username finds nothing. */
export function normaliseUsername(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim().toLowerCase();
  return USERNAME_PATTERN.test(name) ? name : null;
}

export async function findByUsername(username: string): Promise<AccountRow | null> {
  return (await query<AccountRow>("SELECT * FROM staff_accounts WHERE username = $1", [username]))[0] ?? null;
}

/** A canonical UUID (8-4-4-4-12 hex). Anything else is refused before it reaches PostgreSQL, which would answer 22P02 (a 500). */
export const isUuid = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

export async function findById(id: string): Promise<AccountRow | null> {
  if (!isUuid(id)) return null;
  return (await query<AccountRow>("SELECT * FROM staff_accounts WHERE id = $1", [id]))[0] ?? null;
}

export async function listAccounts(chamber: IssuerId): Promise<StaffAccountDto[]> {
  const rows = await query<AccountRow>("SELECT * FROM staff_accounts WHERE chamber = $1 ORDER BY role, username", [chamber]);
  return rows.map(toDto);
}

export class UsernameTakenError extends Error {
  constructor() {
    super("The username is taken");
    this.name = "UsernameTakenError";
  }
}

/** A new account with a random initial password (returned once; only its hash is stored). */
export async function createAccount(
  input: { username: string; displayName: string; chamber: IssuerId; role: StaffRole },
  issuedBy: IssuedBy = "script",
): Promise<{ account: StaffAccountDto; initialPassword: string }> {
  const initialPassword = randomInitialPassword();
  const hash = await hashPassword(initialPassword);
  try {
    const [row] = await query<AccountRow>(
      `INSERT INTO staff_accounts (username, display_name, chamber, role, password_hash, must_change_password, credentials_issued_by_admin_at)
       VALUES ($1, $2, $3, $4, $5, true, CASE WHEN $6 THEN now() ELSE NULL END) RETURNING *`,
      [input.username, input.displayName, input.chamber, input.role, hash, issuedBy === "admin"],
    );
    return { account: toDto(row), initialPassword };
  } catch (err) {
    if ((err as { code?: string }).code === "23505") throw new UsernameTakenError();
    throw err;
  }
}

// --- Passwords -----------------------------------------------------------------------------------

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 200;

export type PasswordProblem = "too_short" | "too_long" | "same_as_username" | "same_as_initial" | "same_as_current";

/** The policy: 12 to 200 characters, not the username, not the initial (or current) password. */
export async function passwordProblem(account: AccountRow, next: string): Promise<PasswordProblem | null> {
  if ([...next].length < PASSWORD_MIN) return "too_short";
  if (next.length > PASSWORD_MAX) return "too_long";
  const lower = next.trim().toLowerCase();
  if (lower === account.username || lower.includes(account.username)) return "same_as_username";
  if (await verifyPassword(next, account.password_hash)) return account.must_change_password ? "same_as_initial" : "same_as_current";
  return null;
}

/** Checks a password; for a missing account, spends the same time on a dummy hash. */
export async function passwordMatches(account: AccountRow | null, password: string): Promise<boolean> {
  if (!account) {
    await verifyPassword(password, await dummyPasswordHash());
    return false;
  }
  return verifyPassword(password, account.password_hash);
}

export async function verifyCurrentPassword(account: AccountRow, password: string): Promise<boolean> {
  return password !== "" && verifyPassword(password, account.password_hash);
}

/**
 * Sets a new password chosen by the account's owner. Every other session of the account is
 * deleted; `keepSession` (the token hash of the session that made the change) stays.
 */
export async function setOwnPassword(accountId: string, next: string, keepSession: Buffer | null): Promise<void> {
  const hash = await hashPassword(next);
  await transaction(async (q) => {
    await q("UPDATE staff_accounts SET password_hash = $2, must_change_password = false, updated_at = now() WHERE id = $1", [accountId, hash]);
    await q("DELETE FROM staff_sessions WHERE account_id = $1 AND ($2::bytea IS NULL OR token_hash <> $2)", [accountId, keepSession]);
  });
}

/** An admin's (or the reset script's) reset: new initial password, two-factor cleared, unlocked, signed out everywhere. */
export async function resetPassword(accountId: string, issuedBy: IssuedBy = "script"): Promise<{ account: StaffAccountDto; initialPassword: string }> {
  const initialPassword = randomInitialPassword();
  const hash = await hashPassword(initialPassword);
  const row = await transaction(async (q) => {
    const [r] = await q<AccountRow>(
      `UPDATE staff_accounts SET password_hash = $2, must_change_password = true, totp_secret = NULL, totp_pending = NULL,
         totp_last_step = NULL, totp_approval_step = NULL, failed_attempts = 0, locked_until = NULL,
         code_failed_attempts = 0, code_locked_until = NULL, credentials_issued_by_admin_at = ${issuedAt(issuedBy)},
         updated_at = now() WHERE id = $1 RETURNING *`,
      [accountId, hash],
    );
    await q("DELETE FROM staff_sessions WHERE account_id = $1", [accountId]);
    return r;
  });
  return { account: toDto(row), initialPassword };
}

/** Two-factor cleared: the account enrols again at its next sign-in. Signed out everywhere. */
export async function resetTotp(accountId: string, issuedBy: IssuedBy = "script"): Promise<StaffAccountDto> {
  return transaction(async (q) => {
    const [r] = await q<AccountRow>(
      `UPDATE staff_accounts SET totp_secret = NULL, totp_pending = NULL, totp_last_step = NULL, totp_approval_step = NULL,
         code_failed_attempts = 0, code_locked_until = NULL, credentials_issued_by_admin_at = ${issuedAt(issuedBy)}, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [accountId],
    );
    await q("DELETE FROM staff_sessions WHERE account_id = $1", [accountId]);
    return toDto(r);
  });
}

export async function setDisabled(accountId: string, disabled: boolean): Promise<StaffAccountDto> {
  return transaction(async (q) => {
    const [r] = await q<AccountRow>("UPDATE staff_accounts SET disabled = $2, updated_at = now() WHERE id = $1 RETURNING *", [accountId, disabled]);
    if (disabled) await q("DELETE FROM staff_sessions WHERE account_id = $1", [accountId]);
    return toDto(r);
  });
}

// --- Lockout -------------------------------------------------------------------------------------

/** Failures before the first lock; each further failure doubles the lock, up to an hour. */
export const LOCK_AFTER = 5;
export const LOCK_MAX_SECONDS = 3600;

export function lockSeconds(failures: number): number {
  if (failures < LOCK_AFTER) return 0;
  return Math.min(60 * 2 ** (failures - LOCK_AFTER), LOCK_MAX_SECONDS);
}

/**
 * `password`: wrong passwords (sign-in, or the current password when changing it). Anyone who
 * reaches the sign-in form can trip it, so it refuses only password sign-ins and password changes.
 * `code`: wrong authenticator codes (sign-in code, enrolment, approvals). Only a holder of the
 * password or of a signed-in session can trip it.
 */
export type LockKind = "password" | "code";

const LOCK_COLUMNS: Record<LockKind, { count: string; until: string }> = {
  password: { count: "failed_attempts", until: "locked_until" },
  code: { count: "code_failed_attempts", until: "code_locked_until" },
};

/** Seconds the account's `kind` lock still holds, or 0. */
export function lockedFor(account: AccountRow, kind: LockKind, now = Date.now()): number {
  const until = kind === "password" ? account.locked_until : account.code_locked_until;
  return until ? Math.max(0, Math.ceil((until.getTime() - now) / 1000)) : 0;
}

/** Counts a failed password or code. Returns the new lock in seconds (0 when not locked). */
export async function registerFailure(accountId: string, kind: LockKind): Promise<number> {
  const c = LOCK_COLUMNS[kind]; // fixed column names, never input
  const [row] = await query<{ n: number }>(`UPDATE staff_accounts SET ${c.count} = ${c.count} + 1 WHERE id = $1 RETURNING ${c.count} AS n`, [accountId]);
  const seconds = lockSeconds(row?.n ?? 0);
  // Stamped with the app's clock, the clock lockedFor() reads it with: one clock for the lock.
  if (seconds > 0) await query(`UPDATE staff_accounts SET ${c.until} = $2 WHERE id = $1`, [accountId, new Date(Date.now() + seconds * 1000)]);
  return seconds;
}

/** After a complete sign-in: both counters and both locks cleared. */
export async function clearFailures(accountId: string): Promise<void> {
  await query("UPDATE staff_accounts SET failed_attempts = 0, locked_until = NULL, code_failed_attempts = 0, code_locked_until = NULL WHERE id = $1", [accountId]);
}

// --- Two-factor (TOTP) ---------------------------------------------------------------------------

const sealContext = (accountId: string) => `totp:${accountId}`;
const seal = (accountId: string, secret: string) => encryptSecret(appKey("totp"), secret, sealContext(accountId));
const unseal = (accountId: string, sealed: string) => decryptSecret(appKey("totp"), sealed, sealContext(accountId));

/** The secret offered during enrolment: the same one on every call until it is confirmed. */
export async function pendingTotpSecret(account: AccountRow): Promise<string> {
  if (account.totp_pending) {
    try {
      return unseal(account.id, account.totp_pending);
    } catch {
      // Sealed under another key (APP_SECRET changed): offer a new one.
    }
  }
  const secret = newTotpSecret();
  await query("UPDATE staff_accounts SET totp_pending = $2 WHERE id = $1 AND totp_secret IS NULL", [account.id, seal(account.id, secret)]);
  return secret;
}

/** What a code is used for. Each has its own last accepted step (replay protection per purpose). */
export type CodeUse = "signin" | "approval";

/**
 * Records `step` as used for `use`, atomically: a step at or before the last one recorded is
 * refused even when two requests race. A sign-in must also be later than the last APPROVAL step,
 * so a code that approved (and may have been seen over a shoulder) never signs in; an approval
 * looks only at earlier approvals, so the code that just signed in may approve once.
 */
async function consumeStep(accountId: string, step: number, use: CodeUse, extraSql = ""): Promise<boolean> {
  const sql = use === "signin"
    ? `UPDATE staff_accounts SET totp_last_step = $2${extraSql}, updated_at = now()
        WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2) AND (totp_approval_step IS NULL OR totp_approval_step < $2) RETURNING id`
    : `UPDATE staff_accounts SET totp_approval_step = $2${extraSql}, updated_at = now()
        WHERE id = $1 AND (totp_approval_step IS NULL OR totp_approval_step < $2) RETURNING id`;
  return (await query(sql, [accountId, step])).length === 1;
}

/** The last step that blocks a code for `use` (see consumeStep). */
function lastStep(account: AccountRow, use: CodeUse): number | null {
  const steps = (use === "signin" ? [account.totp_last_step, account.totp_approval_step] : [account.totp_approval_step])
    .filter((s): s is string => s !== null).map(Number);
  return steps.length ? Math.max(...steps) : null;
}

/**
 * `ok`: accepted and used up. `used`: a correct code whose step was already used for this purpose
 * (not a guess: it does not count towards the lock; the person waits for the next code). `wrong`.
 */
export type CodeCheck = "ok" | "used" | "wrong";

async function spendCode(account: AccountRow, secret: string, code: string, use: CodeUse, extraSql = ""): Promise<CodeCheck> {
  const step = matchTotp(secret, code, null);
  if (step === null) return "wrong";
  const last = lastStep(account, use);
  if (last !== null && step <= last) return "used";
  return (await consumeStep(account.id, step, use, extraSql)) ? "ok" : "used";
}

/** Confirms enrolment with a code from the app: the offered secret becomes the account's. */
export async function confirmTotp(account: AccountRow, code: string): Promise<CodeCheck> {
  if (!account.totp_pending || account.totp_secret) return "wrong";
  let secret: string;
  try {
    secret = unseal(account.id, account.totp_pending);
  } catch {
    return "wrong";
  }
  return spendCode(account, secret, code, "signin", ", totp_secret = totp_pending, totp_pending = NULL");
}

/** Checks a code against the enrolled secret; a code is accepted once only for each use. */
export async function checkTotp(account: AccountRow, code: string, use: CodeUse): Promise<CodeCheck> {
  if (!account.totp_secret) return "wrong";
  let secret: string;
  try {
    secret = unseal(account.id, account.totp_secret);
  } catch {
    console.error("[auth] a two-factor secret could not be decrypted (APP_SECRET changed?): reset the account's two-factor");
    return "wrong";
  }
  return spendCode(account, secret, code.replace(/\s/g, ""), use);
}
