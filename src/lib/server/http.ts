/** Helpers shared by the route handlers: error mapping, NDJSON streams, the issuer gate. */
import { ZodError } from "zod";
import type { ApiErrorBody, ApiErrorCode, OfficeErrorBody } from "../api-types";
import { ConfigError, serverConfig } from "../config";
import { TransitionError } from "../licence/types";
import { ChainError } from "../registry/chain";
import { REGISTRY_FAILURE_STATUS, RegistryError } from "../registry/errors";
import {
  AnchorNotConfirmedError, DuplicateLicenceError, NotALicenceError, ProfileSetupError, StoredRecordMismatchError, WithdrawnError, WrongWalletError,
} from "./service";
import { StateFileError } from "./state";

const NO_STORE = { "Cache-Control": "no-store" };

export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

/** Turn any thrown value into a code a person can be told about. Never leaks a message or trace. */
export function toApiError(err: unknown): { status: number; body: ApiErrorBody } {
  const make = (error: ApiErrorCode, status: number, fields?: string[]) => ({ status, body: fields ? { error, fields } : { error } });
  if (err instanceof RegistryError) return make(err.failure, REGISTRY_FAILURE_STATUS[err.failure]);
  if (err instanceof ChainError) return make("chain_unreachable", 503);
  if (err instanceof AnchorNotConfirmedError) return make("not_confirmed", 504);
  if (err instanceof WrongWalletError || err instanceof ConfigError || err instanceof StateFileError || err instanceof ProfileSetupError) {
    // The operator has to act: the message (names a setting or a file, never a secret) goes to the log.
    console.error(`[api] ${err.name}: ${err.message}`);
    return err instanceof WrongWalletError ? make("wrong_wallet", 502) : make("setup_problem", 503);
  }
  if (err instanceof DuplicateLicenceError) return make("duplicate_licence", 409);
  if (err instanceof NotALicenceError) return make("not_a_licence", 404);
  if (err instanceof StoredRecordMismatchError) return make("stored_record_mismatch", 409);
  if (err instanceof WithdrawnError) return make("withdrawn", 409);
  if (err instanceof TransitionError)
    return make(err.code === "not_allowed" ? "transition_not_allowed" : err.code === "validity" ? "transition_validity" : "transition_no_change", 409);
  if (err instanceof BodyTooLargeError) return make("invalid_input", 413);
  if (err instanceof ZodError)
    return make("invalid_input", 400, [...new Set(err.issues.map((i) => String(i.path[0] ?? "")).filter(Boolean))]);
  if (err instanceof SyntaxError) return make("invalid_input", 400);
  console.error("[api] unexpected error:", err instanceof Error ? `${err.name}: ${err.message}` : "unknown");
  return make("unexpected", 500);
}

export function errorResponse(err: unknown): Response {
  const { status, body } = toApiError(err);
  return json(body, status);
}

/** The request's body was larger than the route accepts (answered 413). Nothing beyond the cap was read. */
export class BodyTooLargeError extends Error {
  constructor() {
    super("The request body is too large");
    this.name = "BodyTooLargeError";
  }
}

/**
 * The request's body as text, read as a stream and stopped as soon as it passes `max` bytes
 * (BodyTooLargeError), so a body without Content-Length (chunked) is never read whole first. A
 * declared Content-Length above the cap is refused before anything is read.
 */
export async function readBodyText(request: Request, max: number): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > max) throw new BodyTooLargeError();
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/**
 * A streamed response of JSON lines. `run` writes lines; a throw becomes a final error line.
 *
 * The work never depends on the reader: once the client has gone (the stream was cancelled, or an
 * enqueue fails), `send` drops lines silently and `run` carries on to the end. A write to a Registry
 * that finished after the browser disconnected must still be recorded (audited, pending action
 * marked) by its true outcome, never as failed because a progress line could not be delivered.
 */
export function ndjson<Line>(run: (send: (line: Line) => void) => Promise<void>, onThrow: (err: unknown) => Line): Response {
  const encoder = new TextEncoder();
  let open = true;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (line: Line) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
        } catch {
          open = false; // the stream is closed or errored: the reader is gone
        }
      };
      try {
        await run(send);
      } catch (err) {
        send(onThrow(err));
      } finally {
        if (open) {
          open = false;
          try {
            controller.close();
          } catch {
            // already closed by a cancellation
          }
        }
      }
    },
    cancel() {
      open = false;
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" },
  });
}

// --- Issuer gate -------------------------------------------------------------------------------
// Who may reach the office API at all. Who is signed in, and what they may do, is decided after
// this by ./auth/guard.ts (named staff accounts; the system actor of scripts and tests).

/** The host name in a `Host` header or an origin, lower case, without the port; null when malformed. */
function hostName(value: string | null): string | null {
  if (!value) return null;
  try {
    return new URL(value.includes("://") ? value : `http://${value}`).hostname.toLowerCase();
  } catch {
    return null; // "null" and other opaque origins never match
  }
}

export function isLoopbackName(name: string): boolean {
  return name === "localhost" || name === "127.0.0.1" || name === "[::1]" || name.endsWith(".localhost");
}

/** True when the request's Host is one of this machine's own names. */
export function hostIsLoopback(request: Request): boolean {
  const name = hostName(request.headers.get("host"));
  return name !== null && isLoopbackName(name);
}

/** The host of PUBLIC_BASE_URL when the app is published beyond this machine, else null. */
function publishedHost(): string | null {
  const name = hostName(serverConfig().publicBaseUrl || null);
  return name && !isLoopbackName(name) ? name : null;
}

/**
 * Whether the SERVICE_TOKEN path may exist for this request at all: only while the app is NOT
 * published beyond this machine (PUBLIC_BASE_URL empty or a loopback name), and only for a request
 * addressed to one of this machine's own names. `Host` is chosen by the caller, so on a server that
 * listens on the network (`start:lan`, a published deployment) a LAN client could claim
 * `Host: localhost`; a published app therefore has no system actor.
 */
export function serviceTokenAllowed(request: Request): boolean {
  return publishedHost() === null && hostIsLoopback(request);
}

/**
 * The office API answers only when it is addressed by a name it knows: this machine's own names,
 * or the published address (PUBLIC_BASE_URL). A page on another site that points its own domain at
 * this server (DNS rebinding) arrives with that domain in `Host` and is refused, as the Registries
 * refuse it with AllowedHosts.
 */
function officeHostAllowed(request: Request): boolean {
  const name = hostName(request.headers.get("host"));
  if (name === null) return false;
  return isLoopbackName(name) || name === publishedHost();
}

/** A 403 when the request may not reach the office API at all (wrong host, or a foreign page). */
export function denyForeignCaller(request: Request): Response | null {
  const forbidden = () => json({ error: "forbidden" } satisfies OfficeErrorBody, 403);
  if (!officeHostAllowed(request)) return forbidden();
  // Writes must come from this site's own pages. A browser always sends Origin on a write; the
  // app's own scripts (seed, tests) send none.
  if (request.method !== "GET" && request.method !== "HEAD") {
    const origin = request.headers.get("origin");
    if (origin !== null && originHost(origin) !== request.headers.get("host")) return forbidden();
  }
  return null;
}

function originHost(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null; // "null" and other opaque origins never match
  }
}


/**
 * True when PUBLIC_BASE_URL is empty or names this machine (a loopback name), by the same rule as
 * serviceTokenAllowed; false when it names any other host or cannot be read at all (stricter than
 * publishedHost(), which treats an unreadable value as "not published"). Used by the local test
 * switch DEV_NO_AUTHENTICATOR (./auth/second-factor.ts).
 */
export function publicBaseUrlIsLocal(): boolean {
  const configured = serverConfig().publicBaseUrl;
  if (!configured) return true;
  const name = hostName(configured);
  return name !== null && isLoopbackName(name);
}
