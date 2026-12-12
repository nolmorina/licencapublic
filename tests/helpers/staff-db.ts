/**
 * A throwaway PostgreSQL database for the staff-account unit tests: `licenca_test` on the same
 * server as the app's (TEST_DATABASE_URL overrides). It is created when missing and its staff
 * tables are emptied before each test file. The app's own database is never touched: the name
 * must end in "_test".
 *
 * Call `useStaffDb()` at the top of a test file, before importing app modules (they read
 * DATABASE_URL when first used). When no PostgreSQL answers, `staffDbUp` is false and the
 * database-backed tests skip.
 *
 * ONE FILE AT A TIME, ACROSS PROCESSES. Every staff test file empties the same tables and then
 * builds on what it wrote, so two vitest runs at once (two agents, a watcher and a run) used to wipe
 * each other's accounts mid-file: sign-ins refused, `UsernameTakenError`, a lockout that never
 * locked (found 2026-11-26; reproduced by starting two runs together). resetStaffTables() therefore
 * first takes a session-level advisory lock on a connection of its own and keeps it until the file
 * ends (afterAll below, or the worker process exiting, which closes the connection). Within one
 * run vitest already runs files one after another (fileParallelism: false).
 */
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll } from "vitest";

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgres://licenca:licenca-local@localhost:25432/licenca_test";

function adminUrl(url: string): string {
  const u = new URL(url);
  u.pathname = "/postgres";
  return u.toString();
}

/** Creates the test database if needed. False when PostgreSQL is not reachable. */
export async function ensureTestDatabase(): Promise<boolean> {
  const name = new URL(TEST_DATABASE_URL).pathname.slice(1);
  if (!name.endsWith("_test")) throw new Error(`TEST_DATABASE_URL must name a database ending in _test, not "${name}"`);
  const admin = new pg.Client({ connectionString: adminUrl(TEST_DATABASE_URL), connectionTimeoutMillis: 3000 });
  try {
    await admin.connect();
  } catch {
    return false;
  }
  try {
    const found = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (!found.rowCount) await admin.query(`CREATE DATABASE "${name.replace(/"/g, "")}"`);
    return true;
  } finally {
    await admin.end();
  }
}

/** Points the app's modules at the test database, with a fresh APP_SECRET and no service token. */
export function stubStaffEnv(over: Record<string, string> = {}): void {
  process.env.DATABASE_URL = TEST_DATABASE_URL;
  process.env.CHAIN_ID = "31337";
  process.env.APP_SECRET = randomBytes(32).toString("hex");
  process.env.SERVICE_TOKEN = "";
  process.env.PUBLIC_BASE_URL = "";
  Object.assign(process.env, over);
}

const LOCK_KEY = 0x11ce7ca; // any constant: the same in every test process
let holder: pg.Client | null = null;

/** Waits until no other test process holds the test database, then holds it for this file. */
async function holdTestDatabase(): Promise<void> {
  if (holder) return;
  const c = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await c.connect();
  await c.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
  holder = c;
}

// Registered on the importing test file (helpers are imported at the top, during collection).
afterAll(async () => {
  const c = holder;
  holder = null;
  if (c) await c.end().catch(() => undefined);
});

/** The chain epoch the staff tests run on (no chain is read); a test may switch it with setChainEpochSource. */
export const TEST_EPOCH = `eip155.31337:0x${"e0".repeat(32)}`;

/**
 * Holds the test database for this file (see above), then empties the staff tables (after the
 * migrations have run), and points pending.ts at TEST_EPOCH instead of the chain.
 */
export async function resetStaffTables(): Promise<void> {
  await holdTestDatabase();
  const { setChainEpochSource } = await import("@/lib/server/auth/pending");
  setChainEpochSource(async () => TEST_EPOCH);
  const { query } = await import("@/lib/server/db");
  await query("TRUNCATE staff_account_actions, staff_pending_actions, staff_audit, staff_sessions, staff_accounts RESTART IDENTITY CASCADE");
  const { resetLimits } = await import("@/lib/server/auth/limits");
  resetLimits();
}
