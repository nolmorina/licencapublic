/**
 * The app's own database (PostgreSQL): staff accounts, sessions, the audit log and pending
 * two-person actions. Staff data only: licence holders have no accounts and nothing about them is
 * stored here. NO licence data lives here either: licences stay in the Registries and on the chain, and verification never reads this database.
 *
 * One pool per process. The schema is brought up to date on first use (`ready()`), under an
 * advisory lock, from the ordered list in ./migrations. Server-only: never import from a client
 * component.
 */
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { serverConfig } from "../../config";
import { MIGRATIONS } from "./migrations";

export class DatabaseError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DatabaseError";
  }
}

type Store = { pool?: Pool; ready?: Promise<void>; readyFor?: string };
// Survives hot reloads in `next dev`, so the pool is not re-created on every edit.
const store = ((globalThis as { __licencaDb?: Store }).__licencaDb ??= {});

function pool(): Pool {
  if (!store.pool) {
    store.pool = new Pool({ connectionString: serverConfig().databaseUrl, max: 10, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000, allowExitOnIdle: true });
    // An idle client's connection error must not crash the process; the next query reports it.
    store.pool.on("error", (err) => console.error(`[db] idle connection: ${err.message}`));
  }
  return store.pool;
}

const MIGRATION_LOCK = 4_815_162_342; // any fixed number: one migrator at a time

async function migrate(): Promise<void> {
  const client = await pool().connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK]);
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const done = new Set((await client.query<{ id: string }>("SELECT id FROM schema_migrations")).rows.map((r) => r.id));
    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue;
      await client.query("BEGIN");
      try {
        await client.query(m.sql);
        await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [m.id]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw new DatabaseError(`Migration ${m.id} failed`, { cause: err });
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK]).catch(() => undefined);
    client.release();
  }
}

/** Resolves once the schema is current. A failure is not cached: the next call tries again. */
export function ready(): Promise<void> {
  // A hot reload in `next dev` may bring new migrations into a process that already migrated.
  const latest = MIGRATIONS.at(-1)?.id ?? "";
  if (store.readyFor !== latest) {
    store.ready = undefined;
    store.readyFor = latest;
  }
  store.ready ??= migrate().catch((err: unknown) => {
    store.ready = undefined;
    throw err instanceof DatabaseError ? err : new DatabaseError("The app's database cannot be reached", { cause: err });
  });
  return store.ready;
}

/** Runs one statement. Always pass values as parameters ($1, $2, …), never inside the text. */
export async function query<Row extends QueryResultRow = QueryResultRow>(text: string, values: readonly unknown[] = []): Promise<Row[]> {
  await ready();
  return (await pool().query<Row>(text, values as unknown[])).rows;
}

/** Runs `work` in one transaction: committed when it returns, rolled back when it throws. */
export async function transaction<T>(work: (q: <Row extends QueryResultRow = QueryResultRow>(text: string, values?: readonly unknown[]) => Promise<Row[]>, client: PoolClient) => Promise<T>): Promise<T> {
  await ready();
  const client = await pool().connect();
  try {
    await client.query("BEGIN");
    const result = await work(async (text, values = []) => (await client.query(text, values as unknown[])).rows as never, client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** True when the database answers. For /api/health. */
export async function ping(): Promise<boolean> {
  try {
    await query("SELECT 1");
    return true;
  } catch {
    return false;
  }
}

/** For scripts and tests: closes the pool so the process can exit. */
export async function close(): Promise<void> {
  const p = store.pool;
  store.pool = undefined;
  store.ready = undefined;
  await p?.end();
}
