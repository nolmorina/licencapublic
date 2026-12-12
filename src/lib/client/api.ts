/**
 * Browser-side access to this application's API, and verification as the browser runs it.
 *
 * Verification happens here, in the visitor's browser: the payload is fetched (through this app,
 * from the Registry), canonicalised and hashed locally, and compared with the checksum the
 * browser itself reads from the smart contract over RPC.
 */
import type {
  AnchorStreamLine, ApiErrorBody, ApiErrorCode, AuditEntryDto, AuditPage, BatchStreamLine, CorrectionChanges, Health, IssueApprovalStreamLine, LicenceSummary,
  OfficeErrorBody, OfficeErrorCode, OfficeRecord, PendingActionDto, PublicConfig, StaffAccountDto, StaffActionApproved, StaffActionDto,
  StaffOverview, StaffProposed, StaffRole, StaffSession, StaffSessionPeek, TarVersionDto, TotpSetup, WithdrawStreamLine, WithdrawalNoticeDto, WithdrawalRecord,
} from "../api-types";
import { credentialFileSchema, type CredentialFile, type EventInput, type IssueInput } from "../licence/types";
import {
  PayloadSourceError, WithdrawnRecordError, holdToNumber, verifyHistory, verifyLicence,
  type FetchedNotice, type FetchedVersion, type PresentedCredential, type TimelineEntry, type VerificationResult, type VerifierDeps,
} from "../licence/verify";
import type { WithdrawalCategory } from "../licence/withdrawal";
import { createChainReader, type ChainReader } from "../registry/chain";
import { verifyStanding, type StandingResult } from "../licence/standing";
import type {
  MeasureDto, MeasureRequest, MeasureStreamLine, StandingCancelStreamLine, StandingDto, StandingIssueStreamLine,
} from "../standing-types";
import { isTarId } from "../registry/tar-id";

export class ApiError extends Error {
  constructor(public readonly code: ApiErrorCode, public readonly fields?: string[]) {
    super(code);
    this.name = "ApiError";
  }
}

/**
 * Every public read gives up after this long (the request and reading its body), so a hung server
 * ends as "unreachable" (verdict `unverifiable`) instead of "Checking…" forever. Not used for the
 * office's streamed writes, which legitimately take long.
 */
export const READ_TIMEOUT_MS = 20_000;
/** A record, notice or config is a few kilobytes: a larger answer is refused as unexpected. */
export const MAX_READ_BYTES = 1_000_000;

/** A signal that aborts after READ_TIMEOUT_MS, or when the caller's own signal does. */
function readSignal(signal?: AbortSignal | null): AbortSignal {
  const timeout = AbortSignal.timeout(READ_TIMEOUT_MS);
  if (!signal) return timeout;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, timeout]);
  const controller = new AbortController();
  for (const s of [signal, timeout]) {
    if (s.aborted) controller.abort(s.reason);
    else s.addEventListener("abort", () => controller.abort(s.reason), { once: true });
  }
  return controller.signal;
}

class OversizedBodyError extends Error {
  constructor() {
    super("answer too large");
    this.name = "OversizedBodyError";
  }
}

/** The body as JSON, refused (OversizedBodyError) beyond `max` bytes without reading the rest. */
export async function readJsonCapped(res: Response, max = MAX_READ_BYTES): Promise<unknown> {
  const declared = Number(res.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new OversizedBodyError();
  }
  if (!res.body) return JSON.parse(await res.text());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new OversizedBodyError();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { cache: "no-store", ...init, signal: readSignal(init?.signal) });
  } catch {
    throw new ApiError("unexpected");
  }
  if (!res.ok) {
    // Too many reads from this client (a public read's courtesy limit): "try again", never "not found".
    if (res.status === 429) {
      await res.body?.cancel().catch(() => undefined);
      throw new ApiError("unexpected");
    }
    const body = (await readJsonCapped(res).catch(() => null)) as ApiErrorBody | null;
    throw new ApiError(body?.error ?? "unexpected", body?.fields);
  }
  try {
    return (await readJsonCapped(res)) as T;
  } catch {
    throw new ApiError("unexpected"); // timed out while reading, too large, or not JSON
  }
}

// --- Configuration and health --------------------------------------------------------------

let configPromise: Promise<PublicConfig> | null = null;

/** Public configuration. `fresh` refetches (an issuer's profile id appears after its first licence). */
export function getConfig(fresh = false): Promise<PublicConfig> {
  if (fresh || !configPromise) {
    configPromise = getJson<PublicConfig>("/api/config").catch((err) => {
      configPromise = null;
      throw err;
    });
  }
  return configPromise;
}

export const getHealth = () => getJson<Health>("/api/health");

// --- Verification --------------------------------------------------------------------------

const tarPath = (id: string) => `/api/tar/${encodeURIComponent(id)}`;

async function fetchVersionDto(url: string): Promise<FetchedVersion | null> {
  let res: Response;
  try {
    res = await fetch(url, { cache: "no-store", signal: readSignal() });
  } catch {
    throw new PayloadSourceError();
  }
  // Only a 404 means "no such record"; any other refusal (429 rate_limited, 5xx) is a source that
  // could not be read (PayloadSourceError: verdict `unverifiable`).
  if (res.status === 404) return null;
  // The app says the record was withdrawn: a claim the verifier checks against the notice itself.
  if (res.status === 410) throw new WithdrawnRecordError();
  if (!res.ok) throw new PayloadSourceError();
  let dto: TarVersionDto;
  try {
    dto = (await readJsonCapped(res)) as TarVersionDto;
  } catch {
    throw new PayloadSourceError(); // timed out while reading, too large, or not JSON
  }
  return { version: dto.version, data: dto.data, checksum: dto.checksum };
}

/** The withdrawal notice the app holds for a record (unverified: verifyLicence checks it on-chain). */
async function fetchWithdrawalDto(id: string): Promise<FetchedNotice | null> {
  let res: Response;
  try {
    res = await fetch(`${tarPath(id)}/withdrawal`, { cache: "no-store", signal: readSignal() });
  } catch {
    throw new PayloadSourceError();
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new PayloadSourceError();
  let notice: WithdrawalNoticeDto["notice"];
  try {
    ({ notice } = (await readJsonCapped(res)) as WithdrawalNoticeDto);
  } catch {
    throw new PayloadSourceError();
  }
  return notice ? { id: notice.id, version: notice.version, data: notice.data, checksum: notice.checksum } : null;
}

function absoluteRpcUrl(rpcUrl: string): string {
  return rpcUrl.startsWith("/") ? `${window.location.origin}${rpcUrl}` : rpcUrl;
}

let reader: { url: string; chain: ChainReader } | null = null;

export async function browserChain(): Promise<ChainReader> {
  const cfg = await getConfig();
  const url = absoluteRpcUrl(cfg.rpcUrl);
  if (!reader || reader.url !== url) reader = { url, chain: createChainReader(url) };
  return reader.chain;
}

export async function browserVerifierDeps(): Promise<VerifierDeps> {
  const cfg = await getConfig(true);
  return {
    chain: await browserChain(),
    chainId: cfg.chainId,
    trust: cfg.issuers,
    fetchLatest: (id) => fetchVersionDto(tarPath(id)),
    fetchWithdrawal: fetchWithdrawalDto,
  };
}

/**
 * Verify a licence by its TAR id (the QR code or link), or a presented credential file. When the
 * check began from a typed licence number (`expectedNumber`), the verified licence must carry it
 * (`holdToNumber`): otherwise the answer is `unverifiable` / `number_mismatch`.
 */
export async function verifyInBrowser(tarId: string, presented?: PresentedCredential, expectedNumber?: string | null): Promise<VerificationResult> {
  const result = await verifyLicence(tarId, await browserVerifierDeps(), presented);
  return expectedNumber ? holdToNumber(result, expectedNumber) : result;
}

/**
 * Verify a good-standing certificate from its link (`/c/<id>#k=<key>`; `parseStandingLink` reads
 * one). The certificate and the licence it names are both checked here, in the browser, against
 * the chain; the key never leaves the page.
 */
export async function verifyStandingInBrowser(certificateId: string, key: string): Promise<StandingResult> {
  return verifyStanding(certificateId, key, await browserVerifierDeps());
}

/**
 * Every version, each checked against the contract. Throws ChainError when the chain is down, and
 * WithdrawnRecordError when the record was withdrawn from public view (no version is served).
 */
export async function historyInBrowser(tarId: string): Promise<TimelineEntry[]> {
  return verifyHistory(tarId, await browserChain(), (id, n) => fetchVersionDto(`${tarPath(id)}/versions/${n}`));
}

/** Parse a dropped credential file. Returns null when it is not one. */
export function parseCredentialFile(text: string): CredentialFile | null {
  try {
    const parsed = credentialFileSchema.safeParse(JSON.parse(text));
    if (!parsed.success || !isTarId(parsed.data.id)) return null;
    return parsed.data as CredentialFile;
  } catch {
    return null;
  }
}

/** Look a licence up by its number ("OIK-…" or "OMK-…") in the public register. Null when there is none. */
export async function lookupLicenceNumber(number: string): Promise<string | null> {
  try {
    return (await getJson<{ id: string }>(`/api/register?number=${encodeURIComponent(number.trim().toUpperCase())}`)).id;
  } catch (err) {
    if (err instanceof ApiError && err.code === "not_found") return null;
    throw err;
  }
}

// --- Links ---------------------------------------------------------------------------------

/**
 * Path of a licence's public verification page. Colons are legal in a path and keep it short.
 * `number`: the licence number the check began from (a typed lookup), carried as `?n=` so the page
 * holds the verified licence to it. Not secret: the page shows that number anyway.
 */
export const verifyPath = (tarId: string, number?: string | null) =>
  number ? `/v/${tarId}?n=${encodeURIComponent(number)}` : `/v/${tarId}`;
export const certificatePath = (tarId: string) => `/certificate/${tarId}`;
export const issuerLicencePath = (tarId: string) => `/issuer/licences/${tarId}`;

/** Absolute verification link for a certificate or QR code. */
export function verifyUrl(cfg: Pick<PublicConfig, "publicBaseUrl">, tarId: string): string {
  return `${cfg.publicBaseUrl || window.location.origin}${verifyPath(tarId)}`;
}

/** The short link printed on a certificate, e.g. "http://host/n/OIK-100001". */
export function shortVerifyUrl(cfg: Pick<PublicConfig, "publicBaseUrl">, licenceNumber: string): string {
  return `${cfg.publicBaseUrl || window.location.origin}/n/${licenceNumber}`;
}

/** Explorer link for a contract address, or null when no explorer is configured. */
export function explorerAddressUrl(cfg: Pick<PublicConfig, "explorerUrl">, address: string): string | null {
  return cfg.explorerUrl ? `${cfg.explorerUrl}/address/${address}` : null;
}

// --- Chamber office ------------------------------------------------------------------------
// Every office call carries the staff session cookie (same origin). A 401 from any of them means
// the session ended (expired, signed out elsewhere, account disabled): OFFICE_SESSION_ENDED is
// dispatched on window, and the office shows the sign-in in place, returning to the same page.
// The time of the last successful office call is kept (lastOfficeCallAt) so the office can warn
// before the 30 idle minutes run out; the peek (peekStaffSession) reads the time left without
// renewing it, and is not counted as a call.

/** A refused office call: an ApiErrorCode or one of the staff codes (`issuer.errors.*`). */
export class OfficeError extends Error {
  constructor(public readonly code: OfficeErrorCode, public readonly fields?: string[], public readonly retryAfter?: number) {
    super(code);
    this.name = "OfficeError";
  }
}

/** The code of anything an office call threw. */
export function officeErrorCode(err: unknown): OfficeErrorCode {
  return err instanceof OfficeError || err instanceof ApiError ? err.code : "unexpected";
}

export const OFFICE_SESSION_ENDED = "licenca:office-session-ended";

/** Calls whose 401 is part of signing in, not a session that ended. */
const SIGN_IN_PATHS = ["/api/issuer/session"];

const PEEK_URL = "/api/issuer/session?peek=1";
let lastOfficeOk = 0;

/** Date.now() of the last office call that succeeded (and so may have renewed the session); 0 before any. */
export const lastOfficeCallAt = () => lastOfficeOk;

function noteOfficeCall(url: string): void {
  if (url !== PEEK_URL) lastOfficeOk = Date.now();
}

async function officeRefusal(url: string, res: Response): Promise<OfficeError> {
  const body = (await res.json().catch(() => null)) as OfficeErrorBody | null;
  const code = body?.error ?? "unexpected";
  if (res.status === 401 && code === "unauthorised" && !SIGN_IN_PATHS.some((p) => url.startsWith(p)) && typeof window !== "undefined")
    window.dispatchEvent(new Event(OFFICE_SESSION_ENDED));
  return new OfficeError(code, body?.fields, body?.retryAfter);
}

async function office<T>(url: string, init?: { method?: string; body?: unknown }): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: init?.method ?? "GET",
      cache: "no-store",
      headers: init?.body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  } catch {
    throw new OfficeError("unexpected");
  }
  if (!res.ok) throw await officeRefusal(url, res);
  noteOfficeCall(url);
  return (await res.json()) as T;
}

// Signing in, step by step.
export const getStaffSession = () => office<StaffSession>("/api/issuer/session");
/** The stage and seconds left, WITHOUT renewing the session (and not counted as an office call). */
export const peekStaffSession = () => office<StaffSessionPeek>(PEEK_URL);
export const signIn = (username: string, password: string) => office<StaffSession>("/api/issuer/session", { method: "POST", body: { username, password } });
export const signOut = () => office<StaffSession>("/api/issuer/session", { method: "DELETE" });
/** At the `password` stage only `next`; when signed in, `current` too. */
export const changePassword = (next: string, current?: string) =>
  office<StaffSession | { ok: true }>("/api/issuer/session/password", { method: "POST", body: current === undefined ? { next } : { current, next } });
export const totpSetup = () => office<TotpSetup>("/api/issuer/session/totp/setup", { method: "POST", body: {} });
export const totpConfirm = (code: string) => office<StaffSession>("/api/issuer/session/totp/confirm", { method: "POST", body: { code } });
export const submitCode = (code: string) => office<StaffSession>("/api/issuer/session/code", { method: "POST", body: { code } });

// Staff administration (admin) and the audit log (admin, registrar).
/** The accounts of the admin's chamber and its pending account actions. */
export const getStaff = () => office<StaffOverview>("/api/issuer/staff");
/** Propose a new account. Nothing exists until another administrator approves. The answer holds part 1 of its initial password. */
export const proposeStaff = (input: { username: string; displayName: string; role: StaffRole }) =>
  office<StaffProposed>("/api/issuer/staff", { method: "POST", body: input });
/**
 * Disable an OFFICER or REGISTRAR: one administrator, at once. Never for an enabled administrator:
 * that is a proposal (`proposeStaffChange(id, { action: "disable" })`), and the server answers it
 * with 202 StaffProposed instead of `{ account }`.
 */
export const disableStaff = async (id: string) =>
  (await office<{ account: StaffAccountDto }>(`/api/issuer/staff/${encodeURIComponent(id)}`, { method: "POST", body: { action: "disable" } })).account;
/**
 * Propose enabling an account, new credentials for it, another role, or disabling an ADMINISTRATOR
 * (decided 2026-11-26; at least two enabled administrators must remain, else the operator uses
 * `npm run staff:disable`). Another administrator, not the account concerned, approves.
 */
export const proposeStaffChange = (id: string, change: { action: "enable" | "reset_password" | "reset_totp" | "disable" } | { action: "role"; role: StaffRole }) =>
  office<StaffProposed>(`/api/issuer/staff/${encodeURIComponent(id)}`, { method: "POST", body: change });
const staffAction = (id: string, step: "approve" | "reject" | "cancel") => `/api/issuer/staff/actions/${encodeURIComponent(id)}/${step}`;
/** Approve with a current authenticator code. The answer may hold part 2 of an initial password, shown once. */
export const approveStaffAction = (id: string, code: string) => office<StaffActionApproved>(staffAction(id, "approve"), { method: "POST", body: { code } });
export const rejectStaffAction = async (id: string) => (await office<{ action: StaffActionDto }>(staffAction(id, "reject"), { method: "POST", body: {} })).action;
export const cancelStaffAction = async (id: string) => (await office<{ action: StaffActionDto }>(staffAction(id, "cancel"), { method: "POST", body: {} })).action;
/** Account changes of the chamber in the last 7 days, newest first (admins see each other's work). */
export const getStaffActivity = async () => (await office<{ entries: AuditEntryDto[] }>("/api/issuer/staff/activity")).entries;
export const getAuditLog = (page: number) => office<AuditPage>(`/api/issuer/audit?page=${page}`);

// The two-person rule.
export const listPending = async (licenceId?: string) =>
  (await office<{ actions: PendingActionDto[] }>(`/api/issuer/pending${licenceId ? `?licence=${encodeURIComponent(licenceId)}` : ""}`)).actions;
export const proposeAction = async (
  licenceId: string,
  input:
    | { kind: "revoke"; reason: string }
    | { kind: "withdraw"; category: WithdrawalCategory }
    | ({ kind: "amend" } & CorrectionChanges)
    | ({ kind: "measure" } & MeasureRequest),
) =>
  (await office<{ action: PendingActionDto }>(`/api/issuer/licences/${encodeURIComponent(licenceId)}/proposals`, { method: "POST", body: input })).action;
export const rejectAction = async (id: string) => (await office<{ action: PendingActionDto }>(`/api/issuer/pending/${encodeURIComponent(id)}/reject`, { method: "POST", body: {} })).action;
export const cancelAction = async (id: string) => (await office<{ action: PendingActionDto }>(`/api/issuer/pending/${encodeURIComponent(id)}/cancel`, { method: "POST", body: {} })).action;
/** Every line an approval may stream: a licence action's (AnchorStreamLine, WithdrawStreamLine, MeasureStreamLine) or an issue action's (IssueApprovalStreamLine). */
export type ApprovalStreamLine = AnchorStreamLine | WithdrawStreamLine | MeasureStreamLine | IssueApprovalStreamLine;
/**
 * Approve with a current authenticator code; the write's steps stream as for any write. For an
 * `issue` action the lines are IssueApprovalStreamLine (rows tagged with `index`, then `finished`).
 */
export const approveAction = (id: string, code: string, onLine: (line: ApprovalStreamLine) => void, signal?: AbortSignal) =>
  streamLines<ApprovalStreamLine>(`/api/issuer/pending/${encodeURIComponent(id)}/approve`, { code }, onLine, signal);

/**
 * Propose new licences (one, or a batch of up to BATCH_LIMIT) for the signed-in account's chamber:
 * an officer or registrar proposes, a DIFFERENT registrar approves (approveAction). Nothing is
 * written before that. Refusals (OfficeError): `invalid_input` (fields "licences" or
 * "licences.<i>.<field>"), `duplicate_licence` / `pending_exists` (fields "licences.<i>.licenceNumber"),
 * `no_approver`, `credentials_recent`, `forbidden`.
 */
export const proposeIssue = async (licences: IssueInput[]) =>
  (await office<{ action: PendingActionDto }>("/api/issuer/pending", { method: "POST", body: { kind: "issue", licences } })).action;
/** Propose one new licence (proposeIssue with one row). */
export const proposeLicence = (input: IssueInput) => proposeIssue([input]);
/** The chamber's issue proposals in any state, newest first (at most 50): what became of each. */
export const listIssueProposals = async () => (await office<{ actions: PendingActionDto[] }>("/api/issuer/pending?kind=issue")).actions;

/** Licences of the signed-in account's chamber; latest version each, newest first. */
export const listLicences = async () => (await office<{ licences: LicenceSummary[] }>("/api/issuer/licences")).licences;

async function streamLines<Line>(url: string, body: unknown, onLine: (line: Line) => void, signal?: AbortSignal): Promise<void> {
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
  } catch {
    throw new OfficeError("unexpected");
  }
  if (!res.ok || !res.body) throw await officeRefusal(url, res);
  noteOfficeCall(url);
  const lines = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await lines.read();
    buffer += value ?? "";
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) onLine(JSON.parse(line) as Line);
    }
    if (done) break;
  }
}

/**
 * Issue one licence DIRECTLY. The system actor only since issuing takes two people (2026-11-27): a
 * signed-in person is refused `forbidden`; screens use proposeLicence / proposeIssue.
 * @deprecated for screens: use proposeLicence.
 */
export const issueLicence = (input: IssueInput, onLine: (line: AnchorStreamLine) => void, signal?: AbortSignal) =>
  streamLines<AnchorStreamLine>("/api/issuer/licences", input, onLine, signal);

/** One record as the office sees it: the licence while readable, its withdrawal and erasure state. */
export const getOfficeRecord = async (tarId: string) =>
  (await office<{ record: OfficeRecord }>(`/api/issuer/licences/${encodeURIComponent(tarId)}`)).record;

/** The verified withdrawal notices of the signed-in account's chamber, newest first. */
export const listWithdrawals = async () => (await office<{ withdrawals: WithdrawalRecord[] }>("/api/issuer/withdrawals")).withdrawals;

/** Record an event on a licence (a new TAR version). Same stream as issuing. Revocation goes through proposeAction. */
export const recordEvent = (tarId: string, input: EventInput, onLine: (line: AnchorStreamLine) => void, signal?: AbortSignal) =>
  streamLines<AnchorStreamLine>(`/api/issuer/licences/${encodeURIComponent(tarId)}/events`, input, onLine, signal);

/**
 * Issue several licences DIRECTLY. The system actor only (a person is refused `forbidden`).
 * @deprecated for screens: use proposeIssue(rows).
 */
export const issueBatch = (rows: IssueInput[], onLine: (line: BatchStreamLine) => void, signal?: AbortSignal) =>
  streamLines<BatchStreamLine>("/api/issuer/batch", { rows }, onLine, signal);

// Measures of the Ethical Council (registrars) and good-standing certificates.

/**
 * A licence's measure records, decrypted, oldest first. Registrars only (`measures.read`); an
 * officer gets `forbidden`. `measures_unreadable` when they cannot be read in full. Measures are
 * recorded through `proposeAction(id, { kind: "measure", ... })` and a second registrar's approval.
 */
export const listMeasures = async (licenceId: string) =>
  (await office<{ measures: MeasureDto[] }>(`/api/issuer/licences/${encodeURIComponent(licenceId)}/measures`)).measures;

/** A licence's good-standing certificates: id, stage, version, order (the rest is encrypted). */
export const listStanding = async (licenceId: string) =>
  (await office<{ certificates: StandingDto[] }>(`/api/issuer/licences/${encodeURIComponent(licenceId)}/standing`)).certificates;

/**
 * Issue a good-standing certificate addressed to `recipient` (an id of RECIPIENTS). The `done` line
 * carries the certificate, its key and its link's path, ONCE: show the link (standingLink) and its
 * QR code then; the key is kept nowhere. Its `measures` are the measures in force the certificate
 * states (empty: none). Refusals: `not_in_good_standing` (the licence is not valid today),
 * `registrar_required` (a measure is in force and the caller is an officer), `measures_unreadable`,
 * `invalid_input` ["recipient"].
 */
export const issueStanding = (licenceId: string, recipient: string, onLine: (line: StandingIssueStreamLine) => void, signal?: AbortSignal) =>
  streamLines<StandingIssueStreamLine>(`/api/issuer/licences/${encodeURIComponent(licenceId)}/standing`, { recipient }, onLine, signal);

/** Cancel a good-standing certificate (a registrar, one person). */
export const cancelStanding = (certificateId: string, onLine: (line: StandingCancelStreamLine) => void, signal?: AbortSignal) =>
  streamLines<StandingCancelStreamLine>(`/api/issuer/standing/${encodeURIComponent(certificateId)}/cancel`, {}, onLine, signal);
