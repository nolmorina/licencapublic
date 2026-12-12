/**
 * Compellio Registry API client (DCAP.Web). Server-side only.
 *
 * Three behaviours of the running Registry shape this file (evidence: the compellio-registry skill):
 *  1. The Registry hashes the request body exactly as sent. So every write sends the JCS string
 *     itself, never an object handed to a serialiser.
 *  2. Parallel registrations are not supported. Every write goes through `enqueueWrite`, on the
 *     queue of THIS Registry (keyed by its base URL): two Registries, with two wallets, may write
 *     at the same time; one Registry never has two writes in flight.
 *  3. TAR ids are matched as exact strings. Ids are passed through untouched.
 */
import { canonicalize, type Hex } from "./canonical";
import { RegistryError } from "./errors";
import { enqueueWrite } from "./queue";
import { isTarId, sameTar, tarIdSpellings } from "./tar-id";

/** One version of a TAR, as the Registry returns it. */
export interface TarVersion<T = unknown> {
  id: string;
  receipt: string;
  data: T;
  /** The Registry's claim. Verification reads the contract instead. */
  checksum: Hex;
  version: number;
}

export interface RegistryClient {
  readonly baseUrl: string;
  /** The write queue this client uses (its normalised base URL). */
  readonly queueKey: string;
  /** POST /api/v1/TAR. Deploys a contract; takes 4 to 5 seconds. Queued. */
  create<T>(payload: T): Promise<TarVersion<T>>;
  /** GET /api/v1/TAR/{id}: the latest version. */
  read<T = unknown>(id: string): Promise<TarVersion<T>>;
  /** GET /api/v1/TAR/version/{id}:{n}. */
  readVersion<T = unknown>(id: string, version: number): Promise<TarVersion<T>>;
  /** PUT /api/v1/TAR/{id}: the complete new payload becomes the next version. Queued. */
  update<T>(id: string, payload: T): Promise<TarVersion<T>>;
  /**
   * POST /api/v1/TAR/find: versions (old ones included) whose stored text contains ANY of the values
   * (keys ignored; the Registry tests `filter.Values.Any(...)`), with no result limit. Callers pass a
   * single key for that reason: a second value would widen the search, never narrow it.
   */
  find<T = unknown>(query: Record<string, string>): Promise<TarVersion<T>[]>;
  /** GET /api/v1/TAR/version/raw/{id}:{n}: the body exactly as it was sent. */
  readRaw(id: string, version: number): Promise<string>;
  /** True when the Registry answers at all. */
  ping(): Promise<boolean>;
}

const WRITE_TIMEOUT_MS = 90_000;
const READ_TIMEOUT_MS = 15_000;
/**
 * After a write timed out the Registry may still be working on it (deploying, or pushing the new
 * checksum). The write keeps its place at the head of this Registry's queue for up to this long,
 * watching for the record to appear, so the next write never overlaps it.
 */
const SETTLE_MS = 120_000;
const SETTLE_POLL_MS = 2_000;

/** Timings, overridable in tests. */
export interface RegistryClientOptions {
  writeTimeoutMs?: number;
  readTimeoutMs?: number;
  settleMs?: number;
  settlePollMs?: number;
}

/** Largest answer accepted for one version (a licence is about a kilobyte); larger is `unexpected`. */
const MAX_RECORD_BYTES = 1_000_000;
/** `find` returns every matching version of a chamber's records; it may be much larger than one record. */
const MAX_FIND_BYTES = 64_000_000;
/** Only the start of an error body is looked at. */
const MAX_ERROR_BYTES = 64_000;

/**
 * True when a failed fetch provably never sent the request: the connection was refused, or the
 * host's name or route could not be found. Anything else (a timeout, a reset or closed socket after
 * connecting) may have reached the Registry.
 */
function neverSent(err: unknown): boolean {
  const codes: string[] = [];
  const visit = (e: unknown, depth: number) => {
    if (!e || typeof e !== "object" || depth > 6) return;
    const o = e as { code?: unknown; cause?: unknown; errors?: unknown };
    if (typeof o.code === "string") codes.push(o.code);
    if (Array.isArray(o.errors)) for (const inner of o.errors) visit(inner, depth + 1);
    visit(o.cause, depth + 1);
  };
  visit(err, 0);
  const before = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);
  return codes.length > 0 && codes.every((c) => before.has(c));
}

/** The body as text, refused as `unexpected` beyond `max` bytes without reading the rest. */
async function readCapped(res: Response, max: number): Promise<string> {
  const tooLarge = () => new RegistryError("unexpected", "The Registry's answer is too large");
  const declared = Number(res.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The body as JSON; null when it cannot be read or is not JSON; RegistryError when too large. */
async function readJson(res: Response, max: number): Promise<unknown> {
  let text: string;
  try {
    text = await readCapped(res, max);
  } catch (err) {
    if (err instanceof RegistryError) throw err;
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isTarVersion(v: unknown): v is TarVersion {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return isTarId(o.id) && typeof o.version === "number" && typeof o.checksum === "string" && "data" in o;
}

/** The write-queue key of a Registry: its base URL without trailing slashes, lower-case. */
export function registryQueueKey(baseUrl: string): string {
  return `registry:${baseUrl.replace(/\/+$/, "").toLowerCase()}`;
}

export function createRegistryClient(baseUrl: string, options: RegistryClientOptions = {}): RegistryClient {
  const api = `${baseUrl.replace(/\/+$/, "")}/api/v1/TAR`;
  const queueKey = registryQueueKey(baseUrl);
  const writeTimeoutMs = options.writeTimeoutMs ?? WRITE_TIMEOUT_MS;
  const readTimeoutMs = options.readTimeoutMs ?? READ_TIMEOUT_MS;
  const settleMs = options.settleMs ?? SETTLE_MS;
  const settlePollMs = options.settlePollMs ?? SETTLE_POLL_MS;

  async function request(path: string, init: RequestInit & { timeout: number; isWrite?: boolean }): Promise<Response> {
    const { timeout, isWrite, ...rest } = init;
    try {
      return await fetch(`${api}${path}`, {
        ...rest,
        cache: "no-store",
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      // A write that may have reached the Registry (it timed out, or the connection broke after it
      // was sent) may still be running there: that is not the same as a Registry that never
      // answered, and the queue must not move on (rule 1). Only a failure that proves nothing was
      // sent (connection refused, name or route unknown) is "unreachable".
      if (isWrite && !neverSent(err))
        throw new RegistryError("write_timeout", "The Registry did not finish the write, or its answer was lost; it may still complete");
      throw new RegistryError("registry_unreachable", "The Registry did not answer");
    }
  }

  async function fail(res: Response, operation: "create" | "update" | "read"): Promise<never> {
    const text = await readCapped(res, MAX_ERROR_BYTES).catch(() => "");
    if (res.status === 404) throw new RegistryError("not_found", "No such record in the Registry", 404);
    if (res.status === 400) throw new RegistryError("rejected", "The Registry rejected the request", 400);
    // In Development the Registry explains a failed deployment in the body; in Production (how this
    // project runs it, see registry/docker-compose.yml) a 500 has an empty body. A create's only
    // server-side step that fails like that is the contract deployment.
    if (res.status >= 500 && (/Contract deployment failed/i.test(text) || (operation === "create" && text.trim() === "")))
      throw new RegistryError("deployment_failed",
        "Contract deployment failed: the Registry cannot reach the chain, or its wallet has no funds", res.status);
    if (res.status >= 500 && operation === "update")
      throw new RegistryError("update_failed", "The Registry could not record the new version", res.status);
    throw new RegistryError("unexpected", `Unexpected answer from the Registry (HTTP ${res.status})`, res.status);
  }

  async function parseVersion<T>(res: Response): Promise<TarVersion<T>> {
    const body = await readJson(res, MAX_RECORD_BYTES);
    if (!isTarVersion(body)) throw new RegistryError("unexpected", "The Registry's answer is not a TAR");
    return { id: body.id, receipt: body.receipt, data: body.data as T, checksum: body.checksum, version: body.version };
  }

  /** Reads by exact id first; on 404 tries the other spelling of the same id (with or without 0x). */
  async function getWithSpellings(build: (id: string) => string, id: string): Promise<Response> {
    let last: Response | null = null;
    for (const form of tarIdSpellings(id)) {
      last = await request(build(form), { method: "GET", timeout: readTimeoutMs });
      if (last.status !== 404) return last;
    }
    return last as Response;
  }

  async function findRaw<T>(query: Record<string, string>): Promise<TarVersion<T>[]> {
    const res = await request("/find", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(query),
      timeout: readTimeoutMs,
    });
    if (res.status === 404) return [];
    if (!res.ok) return fail(res, "read");
    const body = await readJson(res, MAX_FIND_BYTES);
    if (!Array.isArray(body)) throw new RegistryError("unexpected", "The Registry's answer is not a list");
    return body.filter(isTarVersion) as TarVersion<T>[];
  }

  /**
   * After a write timed out: keep this Registry's queue blocked while watching (with `find`, whose
   * substring match on the stored text finds a record by its whole canonical body) for the record
   * to appear, for at most `settleMs`. For an update (the id is known) the version found is
   * returned: the write did go through. For a create the record cannot be told apart from an
   * identical older one, so the write is reported as timed out either way; the queue is released
   * as soon as a copy is seen, or when the time is up.
   */
  async function settle<T>(body: string, updatedId?: string): Promise<TarVersion<T> | null> {
    const deadline = Date.now() + settleMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, settlePollMs));
      let found: TarVersion<T>[];
      try {
        found = await findRaw<T>({ body });
      } catch {
        continue;
      }
      const same = found.filter((v) => canonicalize(v.data) === body && (!updatedId || sameTar(v.id, updatedId)));
      if (updatedId && same.length > 0) return same.reduce((a, b) => (b.version > a.version ? b : a));
      if (!updatedId && same.length > 0) return null;
    }
    return null;
  }

  async function write<T>(method: "POST" | "PUT", path: string, payload: T, updatedId?: string): Promise<Response | TarVersion<T>> {
    const body = canonicalize(payload); // the exact bytes the Registry will hash
    try {
      return await request(path, {
        method,
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body,
        timeout: writeTimeoutMs,
        isWrite: true,
      });
    } catch (err) {
      if (!(err instanceof RegistryError && err.failure === "write_timeout")) throw err;
      const seen = await settle<T>(body, updatedId);
      if (seen) return seen;
      throw err;
    }
  }

  return {
    baseUrl,
    queueKey,
    create<T>(payload: T) {
      return enqueueWrite(async () => {
        const res = await write("POST", "", payload);
        if (!(res instanceof Response)) return res;
        if (res.status !== 201) return fail(res, "create");
        return parseVersion<T>(res);
      }, queueKey);
    },
    async read<T>(id: string) {
      const res = await getWithSpellings((f) => `/${f}`, id);
      if (!res.ok) return fail(res, "read");
      return parseVersion<T>(res);
    },
    async readVersion<T>(id: string, version: number) {
      const res = await getWithSpellings((f) => `/version/${f}:${version}`, id);
      if (!res.ok) return fail(res, "read");
      return parseVersion<T>(res);
    },
    update<T>(id: string, payload: T) {
      return enqueueWrite(async () => {
        const res = await write("PUT", `/${id}`, payload, id);
        if (!(res instanceof Response)) return res;
        if (res.status !== 201 && res.status !== 200) return fail(res, "update");
        return parseVersion<T>(res);
      }, queueKey);
    },
    find<T>(query: Record<string, string>) {
      return findRaw<T>(query);
    },
    async readRaw(id: string, version: number) {
      const res = await getWithSpellings((f) => `/version/raw/${f}:${version}`, id);
      if (!res.ok) return fail(res, "read");
      return readCapped(res, MAX_RECORD_BYTES);
    },
    async ping() {
      try {
        const res = await fetch(`${api}/urn:tar:eip155.0:${"0".repeat(40)}`, {
          cache: "no-store", signal: AbortSignal.timeout(4_000),
        });
        return res.status === 404 || res.ok;
      } catch {
        return false;
      }
    },
  };
}
