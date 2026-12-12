/**
 * Throttling of sign-in attempts, in this process's memory (one app server).
 *
 *  - Per client: at most CLIENT_LIMIT FAILED password or code attempts per window (a success is
 *    given back, see refundAttempt). The client is told
 *    apart by X-Forwarded-For (Next.js fills it with the socket address when the request has none).
 *    A client can send its own X-Forwarded-For, so this limit is for honest clients and accidents;
 *  - therefore also a GLOBAL ceiling on attempts across all clients, which a spoofing attacker
 *    cannot get around (at the price that a flood can make sign-in wait for the window to pass);
 *  - and per username that does NOT exist: failures are counted and "locked" exactly like a real
 *    account's, so the answers never reveal whether a username exists.
 */
import type { RateLimitedBody } from "../../api-types";
import { lockSeconds } from "./accounts";

const WINDOW_MS = 15 * 60_000;
export const CLIENT_LIMIT = 20;
export const GLOBAL_LIMIT = 500;
const MAX_KEYS = 10_000;

interface Store {
  attempts: Map<string, number[]>;
  global: number[];
  ghosts: Map<string, { failures: number; lockedUntil: number }>;
}
const store = ((globalThis as { __licencaSignInLimits?: Store }).__licencaSignInLimits ??= { attempts: new Map(), global: [], ghosts: new Map() });

export function clientKey(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  return (forwarded?.split(",")[0]?.trim() || "unknown").slice(0, 64);
}

const recent = (times: number[], now: number) => times.filter((t) => now - t < WINDOW_MS);

function bound<K, V>(map: Map<K, V>) {
  while (map.size > MAX_KEYS) map.delete(map.keys().next().value as K);
}

/**
 * Counts one attempt. Returns 0 when it may go ahead, else the seconds until the oldest attempt in
 * the window expires (the attempt is then not counted).
 */
export function takeAttempt(request: Request, now = Date.now()): number {
  const key = clientKey(request);
  const mine = recent(store.attempts.get(key) ?? [], now);
  store.global = recent(store.global, now);
  const full = mine.length >= CLIENT_LIMIT ? mine : store.global.length >= GLOBAL_LIMIT ? store.global : null;
  if (full) return Math.max(1, Math.ceil((full[0] + WINDOW_MS - now) / 1000));
  mine.push(now);
  store.global.push(now);
  store.attempts.delete(key);
  store.attempts.set(key, mine);
  bound(store.attempts);
  return 0;
}

/**
 * Gives back the attempt just counted, after it SUCCEEDED (a correct password or code). Only failed
 * attempts use up the window: otherwise an office behind one address (or one machine in a demo)
 * runs out after ten ordinary sign-ins. A guesser gains nothing: a wrong guess is never refunded.
 */
export function refundAttempt(request: Request): void {
  store.attempts.get(clientKey(request))?.pop();
  store.global.pop();
}

/** Seconds a non-existent username stays "locked", as a real account would. */
export function ghostLockedFor(username: string, now = Date.now()): number {
  const g = store.ghosts.get(username);
  return g ? Math.max(0, Math.ceil((g.lockedUntil - now) / 1000)) : 0;
}

/** Counts a failure for a non-existent username. Returns the lock in seconds, as registerFailure does. */
export function ghostFailure(username: string, now = Date.now()): number {
  const g = store.ghosts.get(username) ?? { failures: 0, lockedUntil: 0 };
  g.failures += 1;
  const seconds = lockSeconds(g.failures);
  if (seconds > 0) g.lockedUntil = now + seconds * 1000;
  store.ghosts.delete(username);
  store.ghosts.set(username, g);
  bound(store.ghosts);
  return seconds;
}

/** For tests. */
export function resetLimits(): void {
  store.attempts.clear();
  store.global = [];
  store.ghosts.clear();
}

// --- Public reads ------------------------------------------------------------------------------
// The chain relay (/api/rpc) and the public record reads (/api/tar/... GETs, /api/register) answer
// anyone, and each answer costs a Registry or node read. A per-client ceiling keeps one client from
// flooding them. It is GENEROUS on purpose: one verification in a browser makes a dozen relay calls
// and a history reads up to 200 versions, and on a local demo every client may share one key
// ("unknown", or the one machine's address). The key is `clientKey` (X-Forwarded-For), which a
// caller can set itself, so this is a courtesy limit against accidents and honest floods; there is
// deliberately no global ceiling, which a single flood would turn against every verifier.
//
// Counting is a fixed window per client (a start time and a count), so memory per client is
// constant whatever the limit; the map is pruned of finished windows and bounded at MAX_KEYS.
//
// A 429 here never becomes a verdict: the browser treats it as a source it could not read
// (`unverifiable`), never as "no such record" (src/lib/client/api.ts, src/lib/registry/chain.ts).

export const PUBLIC_LIMITS = {
  /** /api/rpc: requests per client per window. */
  relay: 1_200,
  /** GET /api/tar/... and /api/register: requests per client per window. */
  reads: 600,
  windowMs: 60_000,
} as const;

export type PublicBucket = "relay" | "reads";

interface Window { start: number; count: number }
const publicStore = ((globalThis as { __licencaPublicLimits?: Map<string, Window> }).__licencaPublicLimits ??= new Map());
let lastPrune = 0;

function prunePublic(now: number) {
  for (const [key, w] of publicStore) if (now - w.start >= PUBLIC_LIMITS.windowMs) publicStore.delete(key);
  lastPrune = now;
}

/**
 * Counts one public request of `bucket` for the request's client. Returns 0 when it may go ahead,
 * else the seconds until the client's window ends (the request is then not counted).
 */
export function takePublic(request: Request, bucket: PublicBucket, now = Date.now()): number {
  if (now - lastPrune >= PUBLIC_LIMITS.windowMs || publicStore.size > MAX_KEYS) prunePublic(now);
  const key = `${bucket}:${clientKey(request)}`;
  let w = publicStore.get(key);
  if (!w || now - w.start >= PUBLIC_LIMITS.windowMs) {
    w = { start: now, count: 0 };
    publicStore.delete(key);
    publicStore.set(key, w);
    bound(publicStore); // all windows live and still too many keys: the oldest client is forgotten
  }
  if (w.count >= PUBLIC_LIMITS[bucket]) return Math.max(1, Math.ceil((w.start + PUBLIC_LIMITS.windowMs - now) / 1000));
  w.count += 1;
  return 0;
}

/** 429 `{ error: "rate_limited" }` with Retry-After when the client is over its limit, else null. */
export function limitPublic(request: Request, bucket: PublicBucket, now = Date.now()): Response | null {
  const wait = takePublic(request, bucket, now);
  if (wait === 0) return null;
  return Response.json({ error: "rate_limited" } satisfies RateLimitedBody, { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": String(wait) } });
}

/** For tests. */
export function resetPublicLimits(): void {
  publicStore.clear();
  lastPrune = 0;
}

/** For tests: how many clients the limiter currently remembers. */
export function publicLimitKeys(): number {
  return publicStore.size;
}
