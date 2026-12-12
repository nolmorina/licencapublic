/**
 * The door of every office route: who is calling, for which chamber, and may they do this.
 *
 *   const who = await officeActor(request, "licences.change", { chamber: input.issuer });
 *   if (who instanceof Response) return who;
 *
 * Order: the Host/Origin check (denyForeignCaller) first, always; then who is calling, either
 *  - the SERVICE_TOKEN path: only when SERVICE_TOKEN is set, the app is not published beyond this
 *    machine (PUBLIC_BASE_URL empty or loopback), the Host is this machine's own name and
 *    `Authorization: Bearer <token>` matches (constant time). The chamber must be NAMED by the
 *    request (issuer= or the body); the actor is "system"; or
 *  - a staff session (cookie) at stage `active`. The chamber is the account's own: a request that
 *    names another chamber is refused (403 forbidden), never served.
 * Only then is the chamber the request names read (for a body, `chamber` is a function, so no body
 * is read before the caller is known). Then the role must have the permission (403 forbidden;
 * written to the audit log for a write).
 */
import type { OfficeErrorBody, OfficeErrorCode } from "../../api-types";
import { isIssuerId, type IssuerId } from "../../licence/profile";
import { serverConfig } from "../../config";
import { DatabaseError } from "../db";
import { denyForeignCaller, json, serviceTokenAllowed, toApiError } from "../http";
import { auditQuietly, type AuditActor } from "./audit";
import { sameSecret } from "./crypto";
import { can, type Permission, type StaffRole } from "./roles";
import { readSession, sessionSkippedCode, type Session } from "./sessions";

export type Actor =
  | { kind: "staff"; role: StaffRole; chamber: IssuerId; accountId: string; username: string; displayName: string; session: Session }
  | { kind: "system"; role: "system"; chamber: IssuerId; accountId: null; username: "system"; displayName: "system" };

export type OfficeAnswerCode = OfficeErrorCode;

export function officeError(error: OfficeAnswerCode, status: number, extra: Omit<OfficeErrorBody, "error"> = {}): Response {
  return json({ error, ...extra }, status);
}

/** Any thrown value as an office answer: the database down is its own code; the rest as toApiError. */
export function officeErrorResponse(err: unknown): Response {
  if (err instanceof DatabaseError || isPgConnectionError(err)) {
    console.error("[auth] the app's database is not reachable");
    return officeError("database_unavailable", 503);
  }
  const { status, body } = toApiError(err);
  return json(body, status);
}

function isPgConnectionError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "ETIMEDOUT" || code === "57P01" || code.startsWith("08"));
}

/** The audit actor; `secondFactor: "off"` when the session, or this request's approval, passed no code. */
export const auditActor = (actor: Actor): AuditActor => ({
  accountId: actor.accountId, username: actor.username, chamber: actor.chamber,
  ...(actor.kind === "staff" && sessionSkippedCode(actor.session) ? { secondFactor: "off" as const } : {}),
});

/** The bearer token of the request, when it carries one. */
function bearer(request: Request): string | null {
  const header = request.headers.get("authorization");
  const m = header ? /^Bearer\s+(\S+)$/i.exec(header) : null;
  return m ? m[1] : null;
}

export interface ActorOptions {
  /**
   * The chamber the request names (issuer= or the body). Staff: must be absent or the account's
   * own. System: required. A function is called only once the caller is authenticated (use it to
   * read the body); what it throws is answered as officeErrorResponse (e.g. 413 for a body over
   * the cap).
   */
  chamber?: string | null | (() => Promise<string | null>);
  /** Audit a refused write under this action name (writes only). */
  action?: string;
}

/**
 * The caller of an office route, or the Response that refuses it. `permission` null: any signed-in
 * staff member or the system actor (e.g. reading one's own session).
 */
export async function officeActor(request: Request, permission: Permission | null, options: ActorOptions = {}): Promise<Actor | Response> {
  const foreign = denyForeignCaller(request);
  if (foreign) return foreign;

  // Who is calling, before anything the request says (its chamber, its body) is read.
  const token = bearer(request);
  let session: Session | null = null;
  if (token !== null) {
    const configured = serverConfig().serviceToken;
    // The path exists only when configured, only while the app is not published, and only for this machine's own names.
    if (!configured || !serviceTokenAllowed(request) || !sameSecret(token, configured)) return officeError("unauthorised", 401);
  } else {
    try {
      session = await readSession(request);
    } catch (err) {
      return officeErrorResponse(err);
    }
    if (!session || session.stage !== "active") return officeError("unauthorised", 401);
  }

  let requested: string | null;
  try {
    requested = typeof options.chamber === "function" ? await options.chamber() : options.chamber ?? null;
  } catch (err) {
    return officeErrorResponse(err);
  }
  if (requested !== null && !isIssuerId(requested)) return officeError("invalid_input", 400, { fields: ["issuer"] });

  let actor: Actor;
  if (session === null) {
    // A route the system actor may not use at all (audit log, staff accounts, pending actions)
    // refuses it as such, before asking it to name a chamber: 403 forbidden, not 400.
    if (requested === null)
      return permission !== null && !can("system", permission) ? officeError("forbidden", 403) : officeError("invalid_input", 400, { fields: ["issuer"] });
    actor = { kind: "system", role: "system", chamber: requested, accountId: null, username: "system", displayName: "system" };
  } else {
    const a = session.account;
    actor = { kind: "staff", role: a.role, chamber: a.chamber, accountId: a.id, username: a.username, displayName: a.display_name, session };
    if (requested !== null && requested !== actor.chamber) return deny(request, actor, options.action, { target: requested });
  }
  if (permission !== null && !can(actor.role, permission)) return deny(request, actor, options.action);
  return actor;
}

/** 403 forbidden for a signed-in caller, written to the audit log when it was a write with an action name. */
export async function deny(request: Request, actor: Actor, action: string | undefined, details: Record<string, unknown> = {}): Promise<Response> {
  if (request.method !== "GET" && action) await auditQuietly(auditActor(actor), { action, outcome: "denied", details: { role: actor.role, ...details } });
  return officeError("forbidden", 403);
}

/**
 * For routes outside this module (the lead's integration): the caller as { id, username, chamber,
 * role }, or the Response that refuses it. `roles` limits who may call (default: any staff role);
 * `system: true` also admits the SERVICE_TOKEN actor (id null, role "system"), which must then name
 * the chamber with `chamber`.
 */
export async function requireStaff(
  request: Request,
  options: { roles?: readonly StaffRole[]; system?: boolean; chamber?: ActorOptions["chamber"]; action?: string } = {},
): Promise<{ id: string | null; username: string; chamber: IssuerId; role: StaffRole | "system"; secondFactor?: "off"; actor: Actor } | Response> {
  const actor = await officeActor(request, null, { chamber: options.chamber, action: options.action });
  if (actor instanceof Response) return actor;
  if (actor.kind === "system" ? !options.system : options.roles !== undefined && !options.roles.includes(actor.role))
    return deny(request, actor, options.action);
  return { id: actor.accountId, username: actor.username, chamber: actor.chamber, role: actor.role, ...(auditActor(actor).secondFactor ? { secondFactor: "off" as const } : {}), actor };
}
