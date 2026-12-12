/**
 * Issues the demonstration licences of both chambers through the RUNNING APP's API, never through
 * a Registry directly: the app server owns each Registry's write queue, and a Registry does not
 * support parallel registrations. This script itself sends one write at a time.
 *
 *   npm run seed                       # host app on http://localhost:23000
 *   APP_URL=http://host:23000 npm run seed
 *
 * It acts as the "system" actor: SERVICE_TOKEN (at least 32 random characters) must be set in .env
 * for both the app and this script, and the app must be on this machine (the token is accepted
 * from a loopback Host only). Every write is in the app's audit log under "system".
 *
 * Safe to run twice: licence numbers that exist are skipped, and so are events a licence already
 * has (a licence at version n has had n - 1 events). Writes happen strictly one after another.
 */
import type { AnchorStreamLine, ApiErrorBody, BatchStreamLine, Health, LicenceSummary } from "../src/lib/api-types";
import { ISSUER_IDS } from "../src/lib/licence/profile";
import { BATCH_LIMIT } from "../src/lib/api-types";
import type { AnchorStep } from "../src/lib/api-types";
import type { EventInput } from "../src/lib/licence/types";
import { LIVE_DEMO_LICENCE, SEED_LICENCES, type SeedLicence } from "./seed-data";

const APP_URL = (process.env.APP_URL ?? "http://localhost:23000").replace(/\/+$/, "");
/** A write waits its turn in the app's queue, so allow far more than the 4 to 5 seconds one takes. */
const WRITE_TIMEOUT_MS = 10 * 60_000;
const READ_TIMEOUT_MS = 30_000;

/** A problem the person running the script can act on. Printed without a stack trace. */
class SeedError extends Error {}

const SERVICE_TOKEN = process.env.SERVICE_TOKEN ?? "";
const failures: string[] = [];

function fail(message: string): void {
  failures.push(message);
  console.log(`  FAILED  ${message}`);
}

async function call(path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (SERVICE_TOKEN) headers.Authorization = `Bearer ${SERVICE_TOKEN}`;
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  try {
    return await fetch(`${APP_URL}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(init.timeoutMs ?? READ_TIMEOUT_MS),
    });
  } catch (err) {
    const why = err instanceof Error && err.name === "TimeoutError" ? "did not answer in time" : "is not reachable";
    throw new SeedError(`The app at ${APP_URL} ${why} (${init.method ?? "GET"} ${path}). Start it with "npm run dev", or set APP_URL.`);
  }
}

async function errorCode(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as Partial<ApiErrorBody> | null;
  const fields = body?.fields?.length ? ` (${body.fields.join(", ")})` : "";
  return `${body?.error ?? `HTTP ${res.status}`}${fields}`;
}

/** Reads an NDJSON response body one line at a time, as the lines arrive. */
async function* lines<Line>(res: Response): AsyncGenerator<Line> {
  if (!res.body) return;
  const decoder = new TextDecoder();
  let buffer = "";
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
      const text = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (text) yield JSON.parse(text) as Line;
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) yield JSON.parse(buffer) as Line;
}

function describeStep(step: AnchorStep): string {
  switch (step.step) {
    case "canonicalised": return `canonicalised (${step.bytes} bytes)`;
    case "hashed": return `hashed ${step.checksum}`;
    case "submitted": return "submitted to the Registry";
    case "registered": return `registered as version ${step.version}`;
    case "confirmed": return `confirmed on-chain (${step.totalVersions} version${step.totalVersions === 1 ? "" : "s"} on the contract)`;
  }
}

function describeEvent(event: EventInput): string {
  switch (event.type) {
    case "renewed": return `renewed until ${event.validUntil}`;
    case "amended": return `corrected${event.holderName ? ` name to "${event.holderName}"` : ""}${event.profession ? ` profession to ${event.profession}` : ""}${event.specialty ? ` specialty to ${event.specialty}` : ""}`;
    case "suspended": return `suspended (${event.reason})`;
    case "reinstated": return "reinstated";
    case "revoked": return `revoked (${event.reason})`;
  }
}

async function checkHealth(): Promise<void> {
  const res = await call("/api/health");
  if (!res.ok) throw new SeedError(`The app at ${APP_URL} answered HTTP ${res.status} to /api/health. Is this the Licenca app?`);
  const health = (await res.json()) as Health;
  const down = Object.entries(health.registries).filter(([, up]) => !up).map(([id]) => id);
  if (down.length) throw new SeedError(`The app is running but cannot reach the Registry of ${down.join(", ")}. Start them with "npm run registry:up".`);
  if (!health.chain) throw new SeedError(`The app is running but cannot reach the chain's RPC node. Start it with "npm run registry:up", or check REGISTRY_CHAIN_RPC_URL in .env.`);
  if (!health.chainMatches) throw new SeedError("The RPC node answers for a different chain id than the one configured. Check CHAIN_ID in .env.");
  console.log(`App ${APP_URL}: Registries and chain reachable.`);
  for (const [id, profile] of Object.entries(health.profiles))
    console.log(`  profile ${id}: ${profile ?? "not created yet (the issuer's first licence creates it)"}`);
}

/** The service path: SERVICE_TOKEN set here and in the app, and accepted by it. */
async function checkToken(): Promise<void> {
  if (SERVICE_TOKEN.length < 32)
    throw new SeedError(
      "SERVICE_TOKEN is not set (or shorter than 32 characters). The seed issues through the Chamber office API as the \"system\" actor:\n" +
      "  1. put SERVICE_TOKEN=<random, e.g. the output of `openssl rand -hex 32`> in .env,\n" +
      "  2. restart the app so it reads it (npm run dev), and\n" +
      "  3. run the seed again on the same machine (the token is accepted from localhost only).",
    );
  const res = await call(`/api/issuer/licences?issuer=${ISSUER_IDS[0]}`);
  if (res.status === 401) throw new SeedError("The app refused SERVICE_TOKEN: it is not set in the app's .env, differs from this one, or the app was not restarted after setting it.");
  if (!res.ok) throw new SeedError(`The office API answered: ${await errorCode(res)}`);
  console.log("Service token accepted: acting as \"system\".");
}

async function listLicences(): Promise<Map<string, LicenceSummary>> {
  const all = new Map<string, LicenceSummary>();
  for (const issuer of ISSUER_IDS) {
    const res = await call(`/api/issuer/licences?issuer=${issuer}`);
    if (!res.ok) throw new SeedError(`Could not list the licences of ${issuer}: ${await errorCode(res)}`);
    const { licences } = (await res.json()) as { licences: LicenceSummary[] };
    for (const l of licences) all.set(l.data.licenceNumber, l);
  }
  return all;
}

/** One POST to the batch endpoint; the server issues the rows one after another. */
async function issueBatch(missing: SeedLicence[], known: Map<string, LicenceSummary>): Promise<void> {
  const res = await call("/api/issuer/batch", { method: "POST", body: { rows: missing.map((s) => s.issue) }, timeoutMs: WRITE_TIMEOUT_MS });
  if (!res.ok) {
    fail(`batch of ${missing.length} refused: ${await errorCode(res)}`);
    return;
  }
  const label = (index: number) => `${missing[index].issue.licenceNumber} ${missing[index].issue.holderName}`;
  const settled = new Set<number>();
  let finished = false;
  for await (const line of lines<BatchStreamLine>(res)) {
    switch (line.type) {
      case "started":
        console.log(`  [${line.index + 1}/${missing.length}] ${label(line.index)}`);
        break;
      case "step":
        console.log(`        ${describeStep(line.step)}`);
        break;
      case "done":
        settled.add(line.index);
        known.set(line.licence.data.licenceNumber, { id: line.licence.id, version: line.licence.version, issuer: line.licence.issuer, data: line.licence.data });
        console.log(`        issued  ${line.licence.id}`);
        break;
      case "error":
        settled.add(line.index);
        fail(`${label(line.index)}: ${line.error}${line.fields?.length ? ` (${line.fields.join(", ")})` : ""}`);
        break;
      case "finished":
        finished = true;
        console.log(`  Batch finished: ${line.issued} issued, ${line.failed} failed.`);
        break;
    }
  }
  if (!finished) fail("the batch stream ended before its `finished` line");
  missing.forEach((_, index) => {
    if (!settled.has(index)) fail(`${label(index)}: not issued (the batch stopped before this row)`);
  });
}

/** One event, awaited to its `done` line. Returns the licence's new summary, or null on failure. */
async function recordEvent(current: LicenceSummary, event: EventInput): Promise<LicenceSummary | null> {
  const what = `${current.data.licenceNumber} ${describeEvent(event)}`;
  console.log(`  ${what}`);
  const res = await call(`/api/issuer/licences/${encodeURIComponent(current.id)}/events?issuer=${current.issuer}`, { method: "POST", body: event, timeoutMs: WRITE_TIMEOUT_MS });
  if (!res.ok) {
    fail(`${what}: ${await errorCode(res)}`);
    return null;
  }
  let result: LicenceSummary | null = null;
  let settled = false;
  for await (const line of lines<AnchorStreamLine>(res)) {
    if (line.type === "step") console.log(`        ${describeStep(line.step)}`);
    else if (line.type === "done") {
      settled = true;
      result = { id: line.licence.id, version: line.licence.version, issuer: line.licence.issuer, data: line.licence.data };
      console.log(`        now version ${line.licence.version}, status ${line.licence.data.status}`);
    } else {
      settled = true;
      fail(`${what}: ${line.error}${line.fields?.length ? ` (${line.fields.join(", ")})` : ""}`);
    }
  }
  if (!settled) fail(`${what}: the stream ended before its \`done\` line`);
  return result;
}

function printTable(rows: string[][]): void {
  const widths = rows[0].map((_, col) => Math.max(...rows.map((r) => r[col].length)));
  rows.forEach((row, i) => {
    console.log(row.map((cell, col) => cell.padEnd(widths[col])).join("  ").trimEnd());
    if (i === 0) console.log(widths.map((w) => "-".repeat(w)).join("  "));
  });
}

async function main(): Promise<void> {
  await checkHealth();
  await checkToken();

  let known = await listLicences();
  let writes = 0;

  // 1. Licences: one batch call per chamber for everything that is missing (a batch is of one chamber).
  const missing = SEED_LICENCES.filter((s) => !known.has(s.issue.licenceNumber));
  console.log(`\nLicences: ${SEED_LICENCES.length - missing.length} of ${SEED_LICENCES.length} already exist, ${missing.length} to issue.`);
  for (const issuer of ISSUER_IDS) {
    const mine = missing.filter((s) => s.issue.issuer === issuer);
    for (let i = 0; i < mine.length; i += BATCH_LIMIT) {
      const chunk = mine.slice(i, i + BATCH_LIMIT);
      writes += chunk.length;
      await issueBatch(chunk, known);
    }
  }

  // 2. Events: one at a time, each awaited. A licence at version n already has n - 1 events.
  const pending = SEED_LICENCES.reduce((sum, s) => {
    const current = known.get(s.issue.licenceNumber);
    return sum + (current ? Math.max(0, s.events.length - (current.version - 1)) : 0);
  }, 0);
  console.log(`\nEvents: ${pending} to record.`);
  for (const seed of SEED_LICENCES) {
    let current = known.get(seed.issue.licenceNumber);
    if (!current) continue; // its issue failed, already reported
    for (const event of seed.events.slice(Math.max(0, current.version - 1))) {
      writes += 1;
      const next = await recordEvent(current, event);
      if (!next) break; // later events of this licence depend on this one
      current = next;
      known.set(seed.issue.licenceNumber, next);
    }
  }

  // 3. Read everything back from the app and compare with what the seed describes.
  known = await listLicences();
  const today = new Date().toISOString().slice(0, 10);
  const table: string[][] = [["Issuer", "Licence", "Holder", "Profession", "Status", "Version", "TAR id", "Verification URL"]];
  for (const seed of SEED_LICENCES) {
    const number = seed.issue.licenceNumber;
    const current = known.get(number);
    if (!current) {
      table.push([seed.issue.issuer, number, seed.expected.holderName, "-", "MISSING", "-", "-", "-"]);
      if (!failures.some((f) => f.startsWith(number))) fail(`${number}: not in the register after seeding`);
      continue;
    }
    const expired = current.data.validUntil < today;
    const notYetValid = current.data.validFrom > today;
    const status = current.data.status !== "active" ? current.data.status : expired ? "expired" : notYetValid ? "not yet valid" : "active";
    const profession = current.data.specialty ? `${current.data.profession} (${current.data.specialty})` : current.data.profession;
    table.push([current.issuer, number, current.data.holderName, profession, status, String(current.version), current.id, `${process.env.PUBLIC_DEMO_URL ?? APP_URL}/v/${current.id}`]);

    const expectedVersion = seed.events.length + 1;
    const differences = [
      current.version !== expectedVersion && `version ${current.version}, expected ${expectedVersion}`,
      current.data.holderName !== seed.expected.holderName && `holder "${current.data.holderName}", expected "${seed.expected.holderName}"`,
      current.issuer !== seed.issue.issuer && `issuer ${current.issuer}, expected ${seed.issue.issuer}`,
      current.data.specialty !== seed.expected.specialty && `specialty ${current.data.specialty ?? "none"}, expected ${seed.expected.specialty ?? "none"}`,
      current.data.status !== seed.expected.status && `status ${current.data.status}, expected ${seed.expected.status}`,
      current.data.validUntil !== seed.expected.validUntil && `valid until ${current.data.validUntil}, expected ${seed.expected.validUntil}`,
      expired !== seed.expected.expired && `expired is ${expired}, expected ${seed.expected.expired}`,
    ].filter((d): d is string => typeof d === "string");
    if (differences.length) fail(`${number}: differs from the seed (${differences.join("; ")}). It was changed outside this script and is left as it is.`);
  }

  console.log("");
  printTable(table);

  if (known.has(LIVE_DEMO_LICENCE.licenceNumber))
    console.log(`\nNote: ${LIVE_DEMO_LICENCE.licenceNumber}, the licence the video issues live, already exists. Issuing it again will be refused as a duplicate; pick another number or wipe the Registry first.`);

  if (failures.length) {
    console.log(`\n${failures.length} problem${failures.length === 1 ? "" : "s"}:`);
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  } else if (writes === 0) {
    console.log("\nNothing to do: every seed licence and event is already in the Registry.");
  } else {
    console.log(`\nSeeded: ${writes} write${writes === 1 ? "" : "s"}, one at a time, no failures.`);
  }
}

main().catch((err: unknown) => {
  if (err instanceof SeedError) console.error(`\n${err.message}`);
  else console.error("\nUnexpected error:", err);
  process.exit(1);
});
