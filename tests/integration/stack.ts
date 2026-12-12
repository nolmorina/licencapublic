/**
 * Shared by the integration tests: where the running stack is, whether it is up, and the only
 * ways these tests touch it.
 *
 *  - Reads go to the app (port 23000), the Registries (nurses 28080, doctors 28081) and the chain (28545).
 *  - WRITES go only through the app's Chamber office API (/api/issuer/*), which queues them. Never
 *    to the Registry. The office API needs a signed-in staff account or the service token: these
 *    tests act as the "system" actor with SERVICE_TOKEN (tests/helpers/office.ts) and name the
 *    chamber on every request (`?issuer=` on the URL, or `issuer` in an issue body).
 *
 * SERVICE_TOKEN comes from the environment, or else from the SERVICE_TOKEN line of the project's
 * .env (only that line is read), so `npm test` works with the same .env the app uses. When the
 * stack is up but the token is missing or refused, every integration file fails at once with the
 * reason, instead of a wall of 401s.
 */
import { existsSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import path from "node:path";
import type { AnchorStreamLine, BatchStreamLine, Health, LicenceSummary, PublicConfig, TarVersionDto, WithdrawStreamLine } from "@/lib/api-types";
import { isIssuerId, numberPrefix, type IssuerId } from "@/lib/licence/profile";
import type { EventInput, IssueInput } from "@/lib/licence/types";
import type { WithdrawalNoticeDto } from "@/lib/api-types";
import { PayloadSourceError, WithdrawnRecordError, type FetchedNotice, type FetchedVersion, type TrustedIssuer, type VerifierDeps } from "@/lib/licence/verify";
import { createChainReader } from "@/lib/registry/chain";
import { officeFetch, officeHeaders, serviceToken } from "../helpers/office";

/** SERVICE_TOKEN from the project's .env when the environment has none. Reads that one line only. */
function tokenFromDotEnv(): void {
  if (process.env.SERVICE_TOKEN) return;
  const file = path.resolve(__dirname, "..", "..", ".env");
  if (!existsSync(file)) return;
  const line = readFileSync(file, "utf8").split(/\r?\n/).find((l) => /^\s*SERVICE_TOKEN\s*=/.test(l));
  const value = line?.replace(/^\s*SERVICE_TOKEN\s*=\s*/, "").replace(/\s+#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2");
  if (value) process.env.SERVICE_TOKEN = value;
}
tokenFromDotEnv();

export const APP = (process.env.TEST_APP_URL ?? "http://localhost:23000").replace(/\/+$/, "");
export const REGISTRY = (process.env.TEST_REGISTRY_URL ?? "http://localhost:28080").replace(/\/+$/, "");
export const REGISTRY_DOCTORS = (process.env.TEST_REGISTRY_URL_DOCTORS ?? "http://localhost:28081").replace(/\/+$/, "");
export const RPC = process.env.TEST_CHAIN_RPC_URL ?? "http://localhost:28545";

export interface Stack {
  up: boolean;
  why: string;
  config: PublicConfig | null;
}

async function probe(): Promise<Stack> {
  const down = (why: string): Stack => ({ up: false, why, config: null });
  try {
    const health = await fetch(`${APP}/api/health`, { signal: AbortSignal.timeout(20_000) });
    if (!health.ok) return down(`the app at ${APP} answered HTTP ${health.status} for /api/health`);
    const h = (await health.json()) as Health;
    if (!h.registries.oik) return down(`the app reports that the nurses' Registry is not reachable (${REGISTRY})`);
    if (!h.registries.omk) return down(`the app reports that the doctors' Registry is not reachable (${REGISTRY_DOCTORS})`);
    if (!h.chain || !h.chainMatches) return down("the app reports that the chain is not reachable or is the wrong chain");
    if (!h.profiles.oik) return down("no nursing licence profile is registered yet (run `npm run seed`)");
    const config = (await (await fetch(`${APP}/api/config`)).json()) as PublicConfig;
    const direct = await fetch(RPC, {
      method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(5_000),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    });
    const chainId = Number(((await direct.json()) as { result: string }).result);
    if (chainId !== config.chainId) return down(`the node at ${RPC} answers for chain ${chainId}, the app is configured for ${config.chainId}`);
    return { up: true, why: "", config };
  } catch (err) {
    return down(`the stack is not reachable (${err instanceof Error ? err.message : String(err)}); start it with \`npm run registry:up\` and \`npm run dev\``);
  }
}

/**
 * The office API accepts this process as the system actor. Throws (failing the test file with the
 * reason) when SERVICE_TOKEN is missing (OfficeTokenMissing), refused, or the office cannot answer.
 */
async function checkOffice(): Promise<void> {
  serviceToken();
  const res = await officeFetch("/api/issuer/licences?issuer=oik"); // throws a clear error on 401
  if (!res.ok) throw new Error(`The Chamber office API refused the service token: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
}

let probed: Promise<Stack> | null = null;
/**
 * Probe once per test run. Logs why the file is skipped when the stack is down; REJECTS (the file
 * fails with the reason) when the stack is up but the office API does not accept SERVICE_TOKEN.
 */
export function stack(file: string): Promise<Stack> {
  probed ??= probe().then(async (s) => {
    if (s.up) await checkOffice();
    return s;
  });
  return probed.then((s) => {
    // Written straight to stderr: vitest does not show console output from the collection phase.
    if (!s.up) process.stderr.write(`\n[SKIPPED] ${file}: integration tests need the running stack. Reason: ${s.why}\n\n`);
    return s;
  });
}

/** The real chain reader, straight to the node (not through the app's relay). */
export const chain = createChainReader(RPC);

const tarUrl = (id: string) => `${APP}/api/tar/${encodeURIComponent(id)}`;

async function fetchDto(url: string): Promise<FetchedVersion | null> {
  let res: Response;
  try {
    res = await fetch(url, { cache: "no-store" });
  } catch {
    throw new PayloadSourceError();
  }
  if (res.status === 404) return null;
  if (res.status === 410) throw new WithdrawnRecordError();
  if (!res.ok) throw new PayloadSourceError();
  const dto = (await res.json()) as TarVersionDto;
  return { version: dto.version, data: dto.data, checksum: dto.checksum };
}

/** The same notice fetcher the browser uses (`fetchWithdrawalDto` in src/lib/client/api.ts). */
export async function fetchWithdrawal(id: string): Promise<FetchedNotice | null> {
  let res: Response;
  try {
    res = await fetch(`${tarUrl(id)}/withdrawal`, { cache: "no-store" });
  } catch {
    throw new PayloadSourceError();
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new PayloadSourceError();
  const { notice } = (await res.json()) as WithdrawalNoticeDto;
  return notice ? { id: notice.id, version: notice.version, data: notice.data, checksum: notice.checksum } : null;
}

/** The same fetchers the browser uses (`fetchVersionDto` in src/lib/client/api.ts), with an absolute URL. */
export const fetchLatest = (id: string) => fetchDto(tarUrl(id));
export const fetchVersion = (id: string, n: number) => fetchDto(`${tarUrl(id)}/versions/${n}`);

export async function mustFetchVersion(id: string, n: number): Promise<FetchedVersion> {
  const v = await fetchVersion(id, n);
  if (!v) throw new Error(`version ${n} of ${id} not found`);
  return v;
}

export async function mustFetchLatest(id: string): Promise<FetchedVersion> {
  const v = await fetchLatest(id);
  if (!v) throw new Error(`${id} not found`);
  return v;
}

/** One issuer's trust anchor from /api/config. */
export function anchorOf(config: PublicConfig, id: IssuerId): TrustedIssuer {
  const found = config.issuers.find((i) => i.id === id);
  if (!found) throw new Error(`/api/config has no issuer ${id}`);
  return found;
}
/** The nurses' chamber's anchor (wallet and profile id). */
export const nurses = (config: PublicConfig) => anchorOf(config, "oik");
/** The doctors' chamber's anchor (wallet and profile id). */
export const doctors = (config: PublicConfig) => anchorOf(config, "omk");

/** The app's public configuration, read now (an issuer's profile id appears after its first licence). */
export async function freshConfig(): Promise<PublicConfig> {
  return (await (await fetch(`${APP}/api/config`, { cache: "no-store" })).json()) as PublicConfig;
}

/** Verifier dependencies as a browser has them: real chain, trust anchors from /api/config. */
export function liveDeps(config: PublicConfig, over: Partial<VerifierDeps> = {}): VerifierDeps {
  return {
    chain,
    chainId: config.chainId,
    trust: config.issuers,
    fetchLatest,
    fetchWithdrawal,
    ...over,
  };
}

/** `path` with `issuer=<chamber>` added to its query: how the system actor names its chamber. */
export function forChamber(path: string, issuer: IssuerId): string {
  return `${path}${path.includes("?") ? "&" : "?"}issuer=${issuer}`;
}

/** GET an office route as the system actor and parse the JSON answer (any status). */
export async function officeGet<T>(path: string): Promise<{ status: number; body: T }> {
  const res = await officeFetch(path);
  return { status: res.status, body: (await res.json()) as T };
}

/** One chamber's licences, or both chambers' (nurses first) when none is named. */
export async function listLicences(issuer?: IssuerId): Promise<LicenceSummary[]> {
  if (!issuer) return [...(await listLicences("oik")), ...(await listLicences("omk"))];
  const res = await officeFetch(`/api/issuer/licences?issuer=${issuer}`);
  if (!res.ok) throw new Error(`GET /api/issuer/licences?issuer=${issuer}: HTTP ${res.status}`);
  return ((await res.json()) as { licences: LicenceSummary[] }).licences;
}

export interface Stream<Line> {
  status: number;
  /** Parsed NDJSON lines, or [] when the answer was a plain JSON error. */
  lines: Line[];
  /** The plain JSON body when the request was refused before streaming. */
  refused: { error?: string; fields?: string[] } | null;
}

/** POST JSON (or raw text) as the system actor (SERVICE_TOKEN) and read the NDJSON stream to its end. */
export function post<Line = AnchorStreamLine>(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Stream<Line>> {
  return postAnonymous<Line>(path, body, officeHeaders(headers));
}

/** POST with exactly the headers given (no token unless they carry one), and read the stream. */
export async function postAnonymous<Line = AnchorStreamLine>(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Stream<Line>> {
  const res = await fetch(`${APP}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  if (!(res.headers.get("content-type") ?? "").includes("ndjson")) {
    let refused: Stream<Line>["refused"] = null;
    try {
      refused = JSON.parse(text) as Stream<Line>["refused"];
    } catch {
      refused = { error: `non-JSON body: ${text.slice(0, 80)}` };
    }
    return { status: res.status, lines: [], refused };
  }
  const lines = text.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Line);
  return { status: res.status, lines, refused: null };
}

export type Outcome = { ok: true; id: string; version: number; contract: string } | { ok: false; error: string };

export function outcome(s: Stream<AnchorStreamLine>): Outcome {
  if (s.refused) return { ok: false, error: `${s.status}:${s.refused.error ?? "?"}` };
  const last = s.lines[s.lines.length - 1];
  const finals = s.lines.filter((l) => l.type === "done" || l.type === "error");
  if (finals.length !== 1 || finals[0] !== last) throw new Error(`stream must end with exactly one done or error line: ${JSON.stringify(s.lines)}`);
  if (last.type === "done") return { ok: true, id: last.licence.id, version: last.licence.version, contract: last.licence.contract };
  if (last.type === "error") return { ok: false, error: last.error };
  throw new Error("unreachable");
}

/** The chamber of every licence these tests issued, so an event names it without being told. */
const chamberOf = new Map<string, IssuerId>();

/** The chamber that owns `id`: given, or remembered from issuing it here. */
function chamberFor(id: string, issuer?: IssuerId): IssuerId {
  const found = issuer ?? chamberOf.get(id);
  if (!found) throw new Error(`no chamber known for ${id}: pass it (oik or omk) explicitly`);
  return found;
}

const issuerIn = (body: unknown): IssuerId | null => {
  const value = body && typeof body === "object" ? (body as { issuer?: unknown }).issuer : null;
  return isIssuerId(value) ? value : null;
};

/** Issue one licence; the chamber is the body's `issuer`. */
export const issue = async (input: IssueInput | Record<string, unknown>) => {
  const result = outcome(await post("/api/issuer/licences", input));
  const issuer = issuerIn(input);
  if (result.ok && issuer) chamberOf.set(result.id, issuer);
  return result;
};

/** Record an event on a licence of `issuer` (default: the chamber it was issued for in this run). */
export const recordEvent = async (id: string, input: EventInput | Record<string, unknown>, issuer?: IssuerId) =>
  outcome(await post(forChamber(`/api/issuer/licences/${encodeURIComponent(id)}/events`, chamberFor(id, issuer)), input));

/** Withdraw a licence of `issuer` from public view (the system actor's direct path). */
export const withdraw = (id: string, category: string, issuer?: IssuerId) =>
  post<WithdrawStreamLine>(forChamber(`/api/issuer/licences/${encodeURIComponent(id)}/withdraw`, chamberFor(id, issuer)), { category });

/** A batch; the chamber is the rows' `issuer` (one chamber per batch). */
export const issueBatchRaw = async (rows: unknown[]) => {
  const s = await post<BatchStreamLine>("/api/issuer/batch", { rows });
  for (const line of s.lines) {
    const issuer = line.type === "done" ? issuerIn(rows[line.index]) : null;
    if (line.type === "done" && issuer) chamberOf.set(line.licence.id, issuer);
  }
  return s;
};

const taken = new Set<string>();
let existing: Set<string> | null = null;

/** A licence number in the tester's range (OIK-700000 to OIK-799999, or OMK-7xxxxx) that no licence uses yet. */
export async function freshNumber(issuer: IssuerId = "oik"): Promise<string> {
  existing ??= new Set((await listLicences()).map((l) => l.data.licenceNumber));
  for (let i = 0; i < 1_000; i += 1) {
    const candidate = `${numberPrefix(issuer)}-${700_000 + Math.floor(Math.random() * 100_000)}`;
    if (existing.has(candidate) || taken.has(candidate)) continue;
    const res = await fetch(`${APP}/api/register?number=${candidate}`);
    if (res.status !== 404) continue;
    taken.add(candidate);
    return candidate;
  }
  throw new Error("no free licence number in the tester's range");
}

export async function issueInput(over: Partial<IssueInput> = {}): Promise<IssueInput> {
  const issuer = over.issuer ?? "oik";
  const defaults: Pick<IssueInput, "profession" | "specialty"> = issuer === "omk" ? { profession: "doctor" } : { profession: "nurse" };
  return {
    issuer, licenceNumber: await freshNumber(issuer), holderName: "Testuese Verifikimi", ...defaults,
    validFrom: "2026-01-01", validUntil: "2031-12-31", ...over,
  } as IssueInput;
}

export async function mustIssue(over: Partial<IssueInput> = {}): Promise<{ id: string; input: IssueInput }> {
  const input = await issueInput(over);
  const result = await issue(input);
  if (!result.ok) throw new Error(`issuing ${input.licenceNumber} failed: ${result.error}`);
  return { id: result.id, input };
}

/**
 * A request with a Host header of our choosing (fetch does not let a caller set Host), for the
 * DNS-rebinding checks. Answers the status and the body text.
 */
export function requestWithHost(method: string, pathAndQuery: string, host: string, headers: Record<string, string> = {}, body?: string): Promise<{ status: number; text: string }> {
  const url = new URL(pathAndQuery, APP);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: url.hostname, port: url.port || 80, path: `${url.pathname}${url.search}`, method, headers: { ...headers, Host: host, ...(body !== undefined ? { "Content-Length": Buffer.byteLength(body) } : {}) } },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on("error", reject);
    req.setTimeout(30_000, () => req.destroy(new Error("timed out")));
    req.end(body);
  });
}

export async function rpc(method: string, params: unknown[] = [], url = RPC): Promise<{ result?: unknown; error?: { code: number; message: string } }> {
  const res = await fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
}
