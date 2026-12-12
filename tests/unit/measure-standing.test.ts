/**
 * Sealed measure records and good-standing certificates (src/lib/licence/measure.ts, standing.ts,
 * src/lib/server/measure-service.ts, standing-service.ts) against in-memory Registries and an
 * in-memory chain (the harness of holder-key-service.test.ts). Covers: the stored shapes and what
 * they do NOT hold in clear; the refs; the measure transitions; measuresOf failing closed (another
 * wallet's record, an altered copy, an old version served as the latest, a seal that does not open,
 * a Registry that is down); the public TAR routes refusing measure records; issuing a certificate
 * (refused while not valid; stating every imposed measure, never an opened procedure or a closed
 * measure; an officer refused `registrar_required` exactly while a measure is in force; the audit
 * rows of a refusal indistinguishable); a change of the measures in force cancelling issued
 * certificates; cancelling; and verifyStanding for every verdict, with the measures stated.
 * Nothing touches a real Registry.
 */
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalize, digestPayload } from "@/lib/registry/canonical";
import type { RegistryClient } from "@/lib/registry/client";
import { parseTarId, type Address } from "@/lib/registry/tar-id";
import { applyMeasure, measureContentSchema, measureInputSchema, measurePayloadSchema, MeasureTransitionError, type MeasureInput } from "@/lib/licence/measure";
import {
  olderThanThreeMonths, openStanding, parseStandingLink, sealStanding, standingAgeDays, standingContentSchema, standingLink, standingPayloadSchema,
  verifyStanding,
} from "@/lib/licence/standing";
import { RECIPIENTS, recipientAccepts } from "@/lib/licence/standing-recipients";
import { encryptSecret } from "@/lib/server/auth/crypto";
import { FakeChain, DOCTORS_WALLET, ISSUER_WALLET } from "../helpers/fakes";
import { FakeRegistry } from "../helpers/fake-registry";

interface World {
  chain: FakeChain;
  nurses: FakeRegistry;
  doctors: FakeRegistry;
}
let world: World;

// Issuing asks the audit log for retired numbers; a unit test never reaches the app's database.
// The rows the office layer would write are kept here, so their content can be checked.
const auditRows = vi.hoisted(() => ({ rows: [] as { actor: unknown; event: { action: string; outcome: string; licenceId?: string | null; licenceNumber?: string | null; details?: Record<string, unknown> } }[] }));
vi.mock("@/lib/server/auth/audit", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  auditQuietly: async (actor: unknown, event: (typeof auditRows.rows)[number]["event"]) => {
    auditRows.rows.push({ actor, event });
  },
  licenceNumberRetired: async () => false,
}));
// The measure index (staff_measure_index) lives in the app's database; here an in-memory table that
// answers only its two statements (anything else is a test bug). The index against the real test
// database, and its failure cases, are in measure-index.test.ts.
const memIndex = vi.hoisted(() => ({
  rows: [] as { chamber: string; licence_key: string; licence_id: string; measure_id: string; first_checksum: string }[],
  // The certificate index (staff_standing_index); against the real database in standing-index.test.ts.
  standing: [] as { chamber: string; certificate_id: string; first_checksum: string }[],
}));
vi.mock("@/lib/server/db", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  query: async (text: string, values: unknown[] = []) => {
    if (text.startsWith("SELECT measure_id, first_checksum FROM staff_measure_index"))
      return memIndex.rows.filter((r) => r.chamber === values[0] && r.licence_key === values[1]).map(({ measure_id, first_checksum }) => ({ measure_id, first_checksum }));
    if (text.startsWith("INSERT INTO staff_measure_index")) {
      const [chamber, licence_key, licence_id, measure_id, first_checksum] = values as string[];
      if (!memIndex.rows.some((r) => r.measure_id === measure_id && r.first_checksum === first_checksum)) memIndex.rows.push({ chamber, licence_key, licence_id, measure_id, first_checksum });
      return [];
    }
    if (text.startsWith("SELECT certificate_id, first_checksum FROM staff_standing_index"))
      return memIndex.standing.filter((r) => r.chamber === values[0]).map(({ certificate_id, first_checksum }) => ({ certificate_id, first_checksum }));
    if (text.startsWith("INSERT INTO staff_standing_index")) {
      const [chamber, certificate_id, first_checksum] = values as string[];
      if (!memIndex.standing.some((r) => r.certificate_id === certificate_id && r.first_checksum === first_checksum)) memIndex.standing.push({ chamber, certificate_id, first_checksum });
      return [];
    }
    throw new Error(`unexpected query in a unit test: ${text}`);
  },
}));
vi.mock("@/lib/registry/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/registry/client")>();
  return {
    ...actual,
    createRegistryClient: (baseUrl: string) => {
      const pick = () => (baseUrl.includes("8081") ? world.doctors : world.nurses).client(baseUrl);
      return new Proxy({} as RegistryClient, { get: (_t, prop) => (pick() as unknown as Record<string | symbol, unknown>)[prop] });
    },
  };
});
vi.mock("@/lib/registry/chain", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/registry/chain")>();
  return {
    ...actual,
    createChainReader: () => new Proxy({} as FakeChain, {
      get: (_t, prop) => {
        const value = (world.chain as unknown as Record<string | symbol, unknown>)[prop];
        return typeof value === "function" ? value.bind(world.chain) : value;
      },
    }),
  };
});

const service = await import("@/lib/server/service");
const measures = await import("@/lib/server/measure-service");
const standing = await import("@/lib/server/standing-service");
const office = await import("@/lib/server/auth/office");
const tarRoute = await import("@/app/api/tar/[id]/route");
const versionRoute = await import("@/app/api/tar/[id]/versions/[n]/route");

const shared = globalThis as unknown as { __licencaProfiles?: Map<string, unknown>; __licencaIssuerTails?: Map<string, unknown> };
let dir = "";

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "licenca-measure-"));
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  for (const name of ["CHAIN_ID", "REGISTRY_URL", "REGISTRY_URL_DOCTORS", "ISSUER_WALLET_ADDRESS", "ISSUER_WALLET_ADDRESS_DOCTORS", "CHAIN_RPC_URL"])
    vi.stubEnv(name, "");
  vi.stubEnv("APP_SECRET", "unit-test-app-secret-".padEnd(48, "x"));
  const chain = new FakeChain();
  world = { chain, nurses: new FakeRegistry(chain, ISSUER_WALLET), doctors: new FakeRegistry(chain, DOCTORS_WALLET) };
  shared.__licencaProfiles?.clear();
  shared.__licencaIssuerTails?.clear();
  memIndex.rows = [];
  memIndex.standing = [];
  auditRows.rows = [];
  service.clearCaches();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(dir, { recursive: true, force: true });
});

/** Issued as a registrar (or the system actor) would: may read measures. */
const REG = { mayReadMeasures: true };
/** Issued as an officer would. */
const OFFICER = { mayReadMeasures: false };
let serial = 400000;
const nurse = () => ({
  issuer: "oik" as const, licenceNumber: `OIK-${serial++}`, holderName: "Arbër Hoxha", profession: "nurse" as const, validFrom: "2026-01-01", validUntil: "2030-12-31",
});
const doctor = () => ({
  issuer: "omk" as const, licenceNumber: `OMK-${serial++}`, holderName: "Dafina Krasniqi", profession: "doctor" as const, validFrom: "2026-01-01", validUntil: "2030-12-31",
});
const DECIDED = "2026-10-01";
const open = (): MeasureInput => ({ action: "open", measureId: null, measure: null, decided: DECIDED, closedAs: null });
const impose = (measureId: string | null = null, measure: MeasureInput["measure"] = "critique"): MeasureInput => ({ action: "impose", measureId, measure, decided: DECIDED, closedAs: null });
const close = (measureId: string, closedAs: MeasureInput["closedAs"] = "served"): MeasureInput => ({ action: "close", measureId, measure: null, decided: DECIDED, closedAs });

const storedVersions = (registry: FakeRegistry, id: string) => registry.store.get(id) as Record<string, unknown>[];
const get = (handler: unknown, id: string, extra: Record<string, string> = {}) =>
  (handler as (r: Request, c: { params: Promise<Record<string, string>> }) => Promise<Response>)(new Request(`http://localhost:3000/api/tar/${id}`), { params: Promise.resolve({ id, ...extra }) });

// --- Pure: shapes, transitions, links, age ----------------------------------------------------------

describe("measure shapes and transitions", () => {
  const LICENCE = `urn:tar:eip155.31337:${"1a".repeat(20)}`;
  const now = new Date("2026-11-27T10:00:00Z");

  it("a new record is opened or imposed; close needs a record; closed is final", () => {
    const opened = applyMeasure(null, LICENCE, open(), now);
    expect(opened).toMatchObject({ stage: "opened", measure: null, closedAs: null, licence: LICENCE });
    expect(applyMeasure(null, LICENCE, impose(), now)).toMatchObject({ stage: "imposed", measure: "critique" });
    expect(() => applyMeasure(null, LICENCE, close(LICENCE), now)).toThrow(MeasureTransitionError);
    const imposed = applyMeasure(opened, LICENCE, impose(LICENCE, "fine"), now);
    expect(imposed).toMatchObject({ stage: "imposed", measure: "fine" });
    const closed = applyMeasure(imposed, LICENCE, close(LICENCE, "overturned"), now);
    expect(closed).toMatchObject({ stage: "closed", measure: "fine", closedAs: "overturned" });
    for (const next of [impose(LICENCE), close(LICENCE, "served"), open()]) expect(() => applyMeasure(closed, LICENCE, next, now)).toThrow(MeasureTransitionError);
    // An imposed measure is not imposed again; an opened procedure closes only as dismissed.
    expect(() => applyMeasure(imposed, LICENCE, impose(LICENCE), now)).toThrow(MeasureTransitionError);
    expect(() => applyMeasure(opened, LICENCE, close(LICENCE, "served"), now)).toThrow(MeasureTransitionError);
    expect(applyMeasure(opened, LICENCE, close(LICENCE, "dismissed"), now)).toMatchObject({ stage: "closed", measure: null, closedAs: "dismissed" });
    expect(() => applyMeasure(imposed, LICENCE, close(LICENCE, "dismissed"), now)).toThrow(MeasureTransitionError);
  });

  it("the decision day is never in the future nor before the record's", () => {
    expect(() => applyMeasure(null, LICENCE, { ...open(), decided: "2026-11-28" }, now)).toThrow(expect.objectContaining({ why: "decided" }));
    const opened = applyMeasure(null, LICENCE, open(), now);
    expect(() => applyMeasure(opened, LICENCE, { ...impose(LICENCE), decided: "2026-09-30" }, now)).toThrow(expect.objectContaining({ why: "decided" }));
  });

  it("content and input are strict; stage and fields must agree", () => {
    const ok = { licence: LICENCE, stage: "opened", measure: null, decided: DECIDED, closedAs: null, date: "2026-11-27T10:00:00Z" };
    expect(measureContentSchema.safeParse(ok).success).toBe(true);
    expect(measureContentSchema.safeParse({ ...ok, measure: "fine" }).success).toBe(false);
    expect(measureContentSchema.safeParse({ ...ok, stage: "imposed" }).success).toBe(false);
    expect(measureContentSchema.safeParse({ ...ok, stage: "closed" }).success).toBe(false);
    expect(measureContentSchema.safeParse({ ...ok, holderName: "x" }).success).toBe(false);
    expect(measureContentSchema.safeParse({ ...ok, measure: "suspension", stage: "imposed" }).success).toBe(false); // not a category here
    expect(measureInputSchema.safeParse(open()).success).toBe(true);
    expect(measureInputSchema.safeParse({ ...open(), measure: "fine" }).success).toBe(false);
    expect(measureInputSchema.safeParse({ ...impose(), measure: null }).success).toBe(false);
    expect(measureInputSchema.safeParse({ ...close(LICENCE), measureId: null }).success).toBe(false);
    expect(measureInputSchema.safeParse({ ...close(LICENCE), measure: "fine" }).success).toBe(false);
  });
});

describe("certificate links, keys and age", () => {
  const ID = `urn:tar:eip155.31337:${"3c".repeat(20)}`;
  const key = randomBytes(32).toString("base64url");

  it("the link carries the key in the fragment only, and parses back", () => {
    const link = standingLink("https://licenca.example/", ID, key);
    expect(link).toBe(`https://licenca.example/c/${ID}#k=${key}`);
    expect(parseStandingLink(link)).toEqual({ certificateId: ID, key });
    expect(parseStandingLink(`https://licenca.example/c/${ID}?k=${key}`)).toBeNull();
    expect(parseStandingLink(`https://licenca.example/c/${ID}#k=${key.slice(1)}`)).toBeNull();
    expect(parseStandingLink(`https://licenca.example/v/${ID}#k=${key}`)).toBeNull();
    expect(key).toHaveLength(43);
  });

  it("WebCrypto opens what it sealed, only with the same key and ref", async () => {
    const ref = "ab".repeat(32);
    const sealed = await sealStanding('{"a":1}', key, ref);
    expect(await openStanding(sealed, key, ref)).toBe('{"a":1}');
    expect(await openStanding(sealed, randomBytes(32).toString("base64url"), ref)).toBeNull();
    expect(await openStanding(sealed, key, "cd".repeat(32))).toBeNull();
  });

  it("age in Kosovo days, and three calendar months (end of month clamps)", () => {
    expect(standingAgeDays("2026-11-27T10:00:00Z", new Date("2026-12-01T10:00:00Z"))).toBe(4);
    // 23:30 UTC on 30 November is already 1 December in Kosovo.
    expect(standingAgeDays("2026-11-30T23:30:00Z", new Date("2026-12-01T08:00:00Z"))).toBe(0);
    expect(olderThanThreeMonths("2026-11-30T10:00:00Z", new Date("2027-02-28T10:00:00Z"))).toBe(false);
    expect(olderThanThreeMonths("2026-11-30T10:00:00Z", new Date("2027-03-01T10:00:00Z"))).toBe(true);
    expect(olderThanThreeMonths("2026-11-15T10:00:00Z", new Date("2027-02-15T10:00:00Z"))).toBe(false);
    expect(olderThanThreeMonths("2026-11-15T10:00:00Z", new Date("2027-02-16T10:00:00Z"))).toBe(true);
  });

  it("the recipients are plain data; each says whose certificates it takes", () => {
    expect(RECIPIENTS.map((r) => r.id)).toEqual(expect.arrayContaining(["de-bw-rp-stuttgart", "de-be-lageso", "other"]));
    expect(RECIPIENTS.every((r) => recipientAccepts(r, "oik") || recipientAccepts(r, "omk"))).toBe(true);
    // An authority for one profession only takes that chamber's certificates.
    const gmc = RECIPIENTS.find((r) => r.id === "gb-gmc")!;
    expect([recipientAccepts(gmc, "omk"), recipientAccepts(gmc, "oik")]).toEqual([true, false]);
    expect(new Set(RECIPIENTS.map((r) => r.id)).size).toBe(RECIPIENTS.length);
  });
});

// --- Server: measure records --------------------------------------------------------------------------

describe("sealed measure records", () => {
  it("the ref is the same for every spelling of a licence and differs per licence", async () => {
    const a = await service.issueLicence(nurse());
    const b = await service.issueLicence(nurse());
    const hex = parseTarId(a.id).contract.slice(2);
    expect(measures.measureRef(a.id)).toMatch(/^[0-9a-f]{64}$/);
    expect(measures.measureRef(`urn:tar:eip155.31337:0x${hex.toUpperCase()}`)).toBe(measures.measureRef(a.id));
    expect(measures.measureRef(b.id)).not.toBe(measures.measureRef(a.id));
  });

  it("the stored record holds nothing in clear: no licence id, number, name, category or date", async () => {
    const licence = await service.issueLicence(nurse());
    const written = await measures.recordMeasure(licence.id, impose(null, "public_critique"));
    const [stored] = storedVersions(world.nurses, written.id);
    expect(measurePayloadSchema.safeParse(stored).success).toBe(true);
    expect(Object.keys(stored).sort()).toEqual(["@context", "@type", "ref", "sealed"]);
    const text = canonicalize(stored);
    for (const secret of [parseTarId(licence.id).contract.slice(2), licence.data.licenceNumber, "Hoxha", "public_critique", "imposed", DECIDED]) expect(text).not.toContain(secret);
    const [m] = await measures.listMeasures(licence.id);
    expect(m).toMatchObject({ id: written.id, version: 1, stage: "imposed", measure: "public_critique", decided: DECIDED, closedAs: null, licence: licence.id });
  });

  it("each change is a new version of the same record; a licence may have several records", async () => {
    const licence = await service.issueLicence(nurse());
    const first = await measures.recordMeasure(licence.id, open());
    const second = await measures.recordMeasure(licence.id, impose(first.id, "mandatory_training"));
    expect(second).toMatchObject({ id: first.id, version: 2, stage: "imposed" });
    await measures.recordMeasure(licence.id, close(first.id, "served"));
    await measures.recordMeasure(licence.id, open());
    const list = await measures.listMeasures(licence.id);
    expect(list.map((m) => [m.stage, m.version])).toEqual([["closed", 3], ["opened", 1]]);
    expect(list[0].measure).toBe("mandatory_training");
    // A closed record is final; a record of another licence is not found.
    await expect(measures.recordMeasure(licence.id, close(first.id, "served"))).rejects.toBeInstanceOf(MeasureTransitionError);
    const other = await service.issueLicence(nurse());
    await expect(measures.recordMeasure(other.id, close(list[1].id, "dismissed"))).rejects.toBeInstanceOf(measures.MeasureNotFoundError);
    expect(await measures.listMeasures(other.id)).toEqual([]);
  });

  it("a withdrawn licence gets no measure", async () => {
    const licence = await service.issueLicence(nurse());
    await service.withdrawLicence(licence.id, "court_order");
    await expect(measures.recordMeasure(licence.id, open())).rejects.toBeInstanceOf(service.WithdrawnError);
  });

  it("FAILS CLOSED: a stored copy that was altered", async () => {
    const licence = await service.issueLicence(nurse());
    const m = await measures.recordMeasure(licence.id, open());
    const stored = storedVersions(world.nurses, m.id)[0];
    stored.sealed = String(stored.sealed).slice(0, -2) + "AA";
    await expect(measures.measuresOf(licence.id)).rejects.toBeInstanceOf(measures.MeasuresUnreadableError);
  });

  it("FAILS CLOSED: an old version served as the latest (the Registry is behind the contract)", async () => {
    const licence = await service.issueLicence(nurse());
    const m = await measures.recordMeasure(licence.id, impose());
    await measures.recordMeasure(licence.id, close(m.id, "overturned"));
    storedVersions(world.nurses, m.id).pop(); // the store forgets the closing; the contract holds two versions
    await expect(measures.measuresOf(licence.id)).rejects.toBeInstanceOf(measures.MeasuresUnreadableError);
  });

  it("FAILS CLOSED: a record with the licence's ref written by ANOTHER wallet", async () => {
    const licence = await service.issueLicence(nurse());
    const ref = measures.measureRef(licence.id);
    const { rootId } = await service.ensureProfile("omk");
    const content = applyMeasure(null, licence.id, open());
    const forged = { "@context": rootId, "@type": "LicenceMeasure", ref, sealed: measures.sealMeasure(content, ref) };
    const tar = await world.doctors.client("http://localhost:8081").create(forged);
    world.nurses.store.set(tar.id, [forged]);
    await expect(measures.measuresOf(licence.id)).rejects.toBeInstanceOf(measures.MeasuresUnreadableError);
  });

  it("FAILS CLOSED: a record of the chamber whose seal does not open with the app's key", async () => {
    const licence = await service.issueLicence(nurse());
    const ref = measures.measureRef(licence.id);
    const { rootId } = await service.ensureProfile("oik");
    const content = applyMeasure(null, licence.id, impose());
    const sealed = encryptSecret(randomBytes(32), JSON.stringify(content), ref);
    await world.nurses.client("http://localhost:8080").create({ "@context": rootId, "@type": "LicenceMeasure", ref, sealed });
    await expect(measures.measuresOf(licence.id)).rejects.toBeInstanceOf(measures.MeasuresUnreadableError);
  });

  it("FAILS CLOSED: a seal moved from another licence's record (opens, but names the other licence)", async () => {
    const a = await service.issueLicence(nurse());
    const b = await service.issueLicence(nurse());
    const refB = measures.measureRef(b.id);
    const { rootId } = await service.ensureProfile("oik");
    // Sealed under B's ref (so it opens there) but naming A.
    const sealed = measures.sealMeasure(applyMeasure(null, a.id, impose()), refB);
    await world.nurses.client("http://localhost:8080").create({ "@context": rootId, "@type": "LicenceMeasure", ref: refB, sealed });
    await expect(measures.measuresOf(b.id)).rejects.toBeInstanceOf(measures.MeasuresUnreadableError);
  });

  it("FAILS CLOSED: the Registry or the chain cannot be read", async () => {
    const licence = await service.issueLicence(nurse());
    world.nurses.down = true;
    await expect(measures.measuresOf(licence.id)).rejects.toBeInstanceOf(measures.MeasuresUnreadableError);
    world.nurses.down = false;
    await measures.recordMeasure(licence.id, open());
    world.chain.fail.checksum = new Error("node down");
    await expect(measures.measuresOf(licence.id)).rejects.toBeInstanceOf(measures.MeasuresUnreadableError);
  });

  it("records of other licences, or of another type, are not this licence's", async () => {
    const a = await service.issueLicence(nurse());
    const b = await service.issueLicence(nurse());
    await measures.recordMeasure(b.id, impose());
    // Carries A's ref text but is not a measure record: ignored.
    const { rootId } = await service.ensureProfile("oik");
    await world.nurses.client("http://localhost:8080").create({ "@context": rootId, "@type": "Something", ref: measures.measureRef(a.id) });
    expect(await measures.measuresOf(a.id)).toEqual([]);
    expect(await measures.measuresOf(b.id)).toHaveLength(1);
  });

  it("the public TAR reads never serve a measure record, any version", async () => {
    const licence = await service.issueLicence(nurse());
    const m = await measures.recordMeasure(licence.id, open());
    await measures.recordMeasure(licence.id, impose(m.id));
    const latest = await get(tarRoute.GET, m.id);
    expect(latest.status).toBe(404);
    expect(await latest.json()).toEqual({ error: "not_found" });
    for (const n of ["1", "2"]) expect((await get(versionRoute.GET, m.id, { n })).status).toBe(404);
    // The licence itself is still served.
    expect((await get(tarRoute.GET, licence.id)).status).toBe(200);
  });
});

// --- Server: good-standing certificates ---------------------------------------------------------------

describe("issuing and cancelling good-standing certificates", () => {
  it("issued for a valid licence: content sealed with a key the server returns once and does not keep", async () => {
    const licence = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(licence.id, "de-bw-rp-stuttgart", REG);
    expect(cert).toMatchObject({ stage: "issued", version: 1, issuer: "oik", licence: licence.id, recipient: "de-bw-rp-stuttgart", path: `/c/${cert.id}#k=${cert.key}` });
    const [stored] = storedVersions(world.nurses, cert.id);
    expect(Object.keys(stored).sort()).toEqual(["@context", "@type", "owner", "ref", "sealed", "stage"]);
    expect(standingPayloadSchema.safeParse(stored).success).toBe(true);
    const text = canonicalize(stored);
    for (const secret of [parseTarId(licence.id).contract.slice(2), licence.data.licenceNumber, "stuttgart", cert.key]) expect(text).not.toContain(secret);
    // The browser's WebCrypto opens what node:crypto sealed.
    const opened = await openStanding(String(stored.sealed), cert.key, String(stored.ref));
    expect(standingContentSchema.parse(JSON.parse(opened as string))).toMatchObject({ licence: licence.id, licenceVersion: 1, recipient: "de-bw-rp-stuttgart", statement: "v2", measures: [] });
    expect(cert.measures).toEqual([]);
    expect(await standing.listStanding(licence.id)).toEqual([{ id: cert.id, stage: "issued", version: 1, deployedAtNonce: expect.any(Number) }]);
  });

  it("an unknown recipient is refused; nothing is written", async () => {
    const licence = await service.issueLicence(nurse());
    const before = world.nurses.calls.create;
    await expect(standing.issueStanding(licence.id, "nowhere", REG)).rejects.toBeInstanceOf(standing.UnknownRecipientError);
    expect(world.nurses.calls.create).toBe(before);
  });

  it("refused while not valid (suspended, revoked); measures never refuse a registrar", async () => {
    const licence = await service.issueLicence(nurse());
    await service.recordEvent(licence.id, { type: "suspended", reason: "administrative" });
    for (const who of [REG, OFFICER]) await expect(standing.issueStanding(licence.id, "other", who)).rejects.toBeInstanceOf(standing.NotInGoodStandingError);
    await service.recordEvent(licence.id, { type: "reinstated" });
    const m = await measures.recordMeasure(licence.id, open());
    expect((await standing.issueStanding(licence.id, "other", REG)).measures).toEqual([]);
    await measures.recordMeasure(licence.id, impose(m.id));
    expect((await standing.issueStanding(licence.id, "other", REG)).measures).toEqual([{ measure: "critique", decided: DECIDED }]);
    await measures.recordMeasure(licence.id, close(m.id, "served"));
    expect((await standing.issueStanding(licence.id, "other", REG)).measures).toEqual([]);
    // Revoked: refused too, also with a measure in force (the licence's state is checked first).
    const revoked = await service.issueLicence(nurse());
    await measures.recordMeasure(revoked.id, impose());
    await service.recordEvent(revoked.id, { type: "revoked", reason: "administrative" });
    for (const who of [REG, OFFICER]) await expect(standing.issueStanding(revoked.id, "other", who)).rejects.toBeInstanceOf(standing.NotInGoodStandingError);
  });

  it("states every measure in force, ordered by decision day then by record; verifyStanding returns them", async () => {
    const licence = await service.issueLicence(nurse());
    // Recorded in this order: a fine decided later, then a critique decided earlier, then a second
    // critique on the fine's day (a tie: the order of the records decides), an opened procedure, and
    // a training measure that is served (closed).
    await measures.recordMeasure(licence.id, { ...impose(null, "fine"), decided: "2026-10-05" });
    await measures.recordMeasure(licence.id, { ...impose(null, "critique"), decided: "2026-09-01" });
    await measures.recordMeasure(licence.id, { ...impose(null, "apology_to_patient"), decided: "2026-10-05" });
    await measures.recordMeasure(licence.id, open());
    const training = await measures.recordMeasure(licence.id, { ...impose(null, "mandatory_training"), decided: "2026-08-01" });
    await measures.recordMeasure(licence.id, close(training.id, "served"));
    const expected = [
      { measure: "critique", decided: "2026-09-01" }, { measure: "fine", decided: "2026-10-05" }, { measure: "apology_to_patient", decided: "2026-10-05" },
    ];
    expect(await measures.measuresInForce(licence.id)).toEqual(expected);
    const cert = await standing.issueStanding(licence.id, "de-be-lageso", REG);
    expect(cert.measures).toEqual(expected);
    // What is sealed is exactly that list; the stored record says nothing of it in clear.
    const [stored] = storedVersions(world.nurses, cert.id);
    const text = canonicalize(stored);
    for (const secret of ["critique", "fine", "2026-09-01"]) expect(text).not.toContain(secret);
    const opened = standingContentSchema.parse(JSON.parse((await openStanding(String(stored.sealed), cert.key, String(stored.ref))) as string));
    expect(opened.measures).toEqual(expected);
    // The receiving authority sees them; the certificate is still current.
    const r = await verifyStanding(cert.id, cert.key, await service.serverVerifierDeps());
    expect(r).toMatchObject({ verdict: "current", reason: "ok", measures: expected });
  });

  it("an officer is refused registrar_required exactly while a measure is in force", async () => {
    const licence = await service.issueLicence(nurse());
    // None, and only an opened procedure: the officer issues as before.
    expect((await standing.issueStanding(licence.id, "other", OFFICER)).measures).toEqual([]);
    const m = await measures.recordMeasure(licence.id, open());
    expect((await standing.issueStanding(licence.id, "other", OFFICER)).measures).toEqual([]);
    // Imposed: refused, nothing written.
    await measures.recordMeasure(licence.id, impose(m.id, "public_critique"));
    const before = world.nurses.calls.create;
    await expect(standing.issueStanding(licence.id, "other", OFFICER)).rejects.toBeInstanceOf(standing.RegistrarRequiredError);
    expect(world.nurses.calls.create).toBe(before);
    // A registrar issues it, stating the measure.
    expect((await standing.issueStanding(licence.id, "other", REG)).measures).toEqual([{ measure: "public_critique", decided: DECIDED }]);
    // Closed (overturned): the officer issues again.
    await measures.recordMeasure(licence.id, close(m.id, "overturned"));
    expect((await standing.issueStanding(licence.id, "other", OFFICER)).measures).toEqual([]);
    // Unreadable measures refuse everyone, the officer as unreadable too (not registrar_required).
    const other = await service.issueLicence(nurse());
    const x = await measures.recordMeasure(other.id, impose());
    world.nurses.store.delete(x.id);
    for (const who of [REG, OFFICER]) await expect(standing.issueStanding(other.id, "other", who)).rejects.toBeInstanceOf(measures.MeasuresUnreadableError);
  });

  it("office layer: the capability comes from the role; both refusals are one neutral audit error, the success row says nothing of measures", async () => {
    const officer = { kind: "staff", role: "officer", chamber: "oik", accountId: "a1", username: "oik.officer", displayName: "O", session: {} } as unknown as Parameters<typeof office.issueStandingAs>[0];
    const registrar = { ...officer, role: "registrar", accountId: "a2", username: "oik.registrar1" } as typeof officer;
    const withMeasure = await service.issueLicence(nurse());
    await measures.recordMeasure(withMeasure.id, impose(null, "fine"));
    const suspended = await service.issueLicence(nurse());
    await service.recordEvent(suspended.id, { type: "suspended", reason: "administrative" });
    const plain = await service.issueLicence(nurse());

    // The caller's answer keeps the two codes apart.
    const refusedForMeasure = await office.issueStandingAs(officer, withMeasure.id, "other").catch((e: unknown) => e);
    expect(office.officeApiError(refusedForMeasure)).toEqual({ status: 409, body: { error: "registrar_required" } });
    const refusedNotValid = await office.issueStandingAs(officer, suspended.id, "other").catch((e: unknown) => e);
    expect(office.officeApiError(refusedNotValid)).toEqual({ status: 409, body: { error: "not_in_good_standing" } });
    // The audit rows do not: same action, outcome and details, only the licence differs.
    const failures = auditRows.rows.filter((r) => r.event.action === "standing.issue" && r.event.outcome === "failure").map((r) => r.event);
    expect(failures).toHaveLength(2);
    expect(failures.map((f) => f.details)).toEqual([{ error: "not_issued" }, { error: "not_issued" }]);
    expect(Object.keys(failures[0]).sort()).toEqual(Object.keys(failures[1]).sort());

    // A registrar's certificate stating the fine, and an officer's certificate stating nothing: rows of the same shape.
    auditRows.rows = [];
    const stating = await office.issueStandingAs(registrar, withMeasure.id, "other");
    expect(stating.measures).toEqual([{ measure: "fine", decided: DECIDED }]);
    const none = await office.issueStandingAs(officer, plain.id, "other");
    expect(none.measures).toEqual([]);
    const successes = auditRows.rows.filter((r) => r.event.action === "standing.issue" && r.event.outcome === "success").map((r) => r.event);
    expect(successes.map((s) => s.details)).toEqual([{ certificateId: stating.id }, { certificateId: none.id }]);
    expect(JSON.stringify(auditRows.rows)).not.toMatch(/fine|measure/);
  });

  it("measures that cannot be read: refused as unreadable, not as 'not in good standing'", async () => {
    const licence = await service.issueLicence(nurse());
    const m = await measures.recordMeasure(licence.id, impose());
    await measures.recordMeasure(licence.id, close(m.id, "served"));
    storedVersions(world.nurses, m.id).pop(); // the store hides that it was closed
    await expect(standing.issueStanding(licence.id, "other", REG)).rejects.toBeInstanceOf(measures.MeasuresUnreadableError);
  });

  it("a change of the measures in force cancels every ISSUED certificate in the same unit; opening and dismissing cancel nothing", async () => {
    const licence = await service.issueLicence(nurse());
    const a = await standing.issueStanding(licence.id, "de-be-lageso", REG);
    const b = await standing.issueStanding(licence.id, "other", REG);
    await standing.cancelStanding(b.id, "oik");
    const c = await standing.issueStanding(licence.id, "other", REG);
    // Opening a procedure: nothing is stated, nothing cancelled.
    const m = await measures.recordMeasure(licence.id, open());
    expect(m.cancelledCertificates).toEqual([]);
    // Dismissing it: the same.
    expect((await measures.recordMeasure(licence.id, close(m.id, "dismissed"))).cancelledCertificates).toEqual([]);
    expect((await standing.listStanding(licence.id)).map((s) => s.stage)).toEqual(["issued", "cancelled", "issued"]);
    // Imposing on an opened procedure cancels.
    const p = await measures.recordMeasure(licence.id, open());
    const imposed = await measures.recordMeasure(licence.id, impose(p.id));
    expect(imposed.cancelledCertificates.sort()).toEqual([a.id, c.id].sort());
    expect((await standing.listStanding(licence.id)).map((s) => s.stage)).toEqual(["cancelled", "cancelled", "cancelled"]);
    expect(storedVersions(world.nurses, b.id)).toHaveLength(2); // b was not cancelled twice
    // Closing an imposed measure cancels the certificates that state it.
    const d = await standing.issueStanding(licence.id, "other", REG);
    expect(d.measures).toHaveLength(1);
    expect((await measures.recordMeasure(licence.id, close(p.id, "served"))).cancelledCertificates).toEqual([d.id]);
    // Imposing directly cancels too.
    const e = await standing.issueStanding(licence.id, "other", REG);
    expect((await measures.recordMeasure(licence.id, impose())).cancelledCertificates).toEqual([e.id]);
  });

  it("cancel: only the chamber's own certificate, once", async () => {
    const licence = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(licence.id, "other", REG);
    await expect(standing.cancelStanding(cert.id, "omk")).rejects.toBeInstanceOf(standing.StandingNotFoundError);
    const done = await standing.cancelStanding(cert.id, "oik");
    expect(done).toMatchObject({ id: cert.id, version: 2, stage: "cancelled" });
    const [v1, v2] = storedVersions(world.nurses, cert.id);
    expect(Object.keys(v2).sort()).toEqual(["@context", "@type", "date", "owner", "ref", "stage"]);
    // The cancelled version repeats the issued one's ref and owner unchanged.
    expect([v2.ref, v2.owner]).toEqual([v1.ref, v1.owner]);
    await expect(standing.cancelStanding(cert.id, "oik")).rejects.toBeInstanceOf(standing.StandingAlreadyCancelledError);
    // A licence is not a certificate.
    await expect(standing.cancelStanding(licence.id, "oik")).rejects.toBeInstanceOf(standing.StandingNotFoundError);
  });

  it("two certificates of one licence share no value but @context, @type and stage; owner opens only on the server, bound to its ref", async () => {
    const licence = await service.issueLicence(nurse());
    const a = await standing.issueStanding(licence.id, "other", REG);
    const b = await standing.issueStanding(licence.id, "other", REG);
    const [sa] = storedVersions(world.nurses, a.id);
    const [sb] = storedVersions(world.nurses, b.id);
    for (const k of ["ref", "owner", "sealed"]) {
      expect(sa[k]).not.toBe(sb[k]);
      expect(typeof sa[k]).toBe("string");
    }
    expect(sa.ref).toMatch(/^[0-9a-f]{64}$/);
    // Nothing in one certificate's text appears in the other's (no shared 16-character run outside the fixed fields).
    const varying = (p: Record<string, unknown>) => [p.ref, p.owner, p.sealed].join("|");
    const other = varying(sb);
    const textA = varying(sa);
    for (let i = 0; i + 16 <= textA.length; i++) {
      const run = textA.slice(i, i + 16);
      if (!run.includes("|") && !run.startsWith("v1.")) expect(other).not.toContain(run);
    }
    // The owner opens with the app's key and its own ref only.
    const ref = parseTarId(licence.id);
    expect(standing.openStandingOwner(String(sa.owner), String(sa.ref))).toBe(`${ref.chainId}:${ref.contract.slice(2).toLowerCase()}`);
    expect(standing.openStandingOwner(String(sa.owner), String(sb.ref))).toBeNull();
    // Both are found again as this licence's.
    expect((await standing.listStanding(licence.id)).map((s) => s.id)).toEqual([a.id, b.id]);
  });

  it("FAILS CLOSED: a certificate record whose owner is unreadable (altered, missing, another key) makes standingOf throw", async () => {
    const licence = await service.issueLicence(nurse());
    const other = await service.issueLicence(nurse());
    await standing.issueStanding(licence.id, "other", REG);
    const { rootId } = await service.ensureProfile("oik");
    const ref = standing.newStandingRef();
    const sealed = standing.sealStandingContent(
      { licence: other.id, licenceVersion: 1, recipient: "other", statement: "v2", issued: "2026-11-27T09:00:00Z", measures: [] }, standing.newStandingKey(), ref,
    );
    const nurses = world.nurses.client("http://localhost:8080");
    // Sealed with another key: cannot be attributed to any licence.
    const foreign = encryptSecret(randomBytes(32), `31337:${parseTarId(other.id).contract.slice(2).toLowerCase()}`, ref);
    const bad = await nurses.create({ "@context": rootId, "@type": "GoodStandingCertificate", stage: "issued", ref, owner: foreign, sealed });
    for (const id of [licence.id, other.id]) await expect(standing.standingOf(id)).rejects.toBeInstanceOf(service.StoredRecordMismatchError);
    // Missing owner (not a certificate's shape) and an owner moved from another certificate (bound to its ref): the same.
    const stored = storedVersions(world.nurses, bad.id);
    stored[0] = { "@context": rootId, "@type": "GoodStandingCertificate", stage: "issued", ref, sealed };
    await expect(standing.standingOf(other.id)).rejects.toBeInstanceOf(service.StoredRecordMismatchError);
    stored[0] = { "@context": rootId, "@type": "GoodStandingCertificate", stage: "issued", ref, owner: standing.sealStandingOwner(other.id, standing.newStandingRef()), sealed };
    await expect(standing.standingOf(other.id)).rejects.toBeInstanceOf(service.StoredRecordMismatchError);
    // So no certificate is issued and no measure imposed while it is there (opening a procedure,
    // which cancels nothing, does not read the certificates).
    await expect(standing.issueStanding(other.id, "other", REG)).rejects.toBeInstanceOf(service.StoredRecordMismatchError);
    await expect(measures.recordMeasure(other.id, impose())).rejects.toBeInstanceOf(service.StoredRecordMismatchError);
    expect((await measures.recordMeasure(other.id, open())).cancelledCertificates).toEqual([]);
    // Gone: everything reads again.
    world.nurses.store.delete(bad.id);
    expect(await standing.standingOf(other.id)).toEqual([]);
    expect(await standing.standingOf(licence.id)).toHaveLength(1);
  });

  it("a measure cancels every issued certificate of its licence and none of another licence", async () => {
    const a = await service.issueLicence(nurse());
    const b = await service.issueLicence(nurse());
    const a1 = await standing.issueStanding(a.id, "other", REG);
    const b1 = await standing.issueStanding(b.id, "other", REG);
    const a2 = await standing.issueStanding(a.id, "de-be-lageso", REG);
    const b2 = await standing.issueStanding(b.id, "de-be-lageso", REG);
    const m = await measures.recordMeasure(a.id, impose());
    expect(m.cancelledCertificates.sort()).toEqual([a1.id, a2.id].sort());
    expect((await standing.listStanding(a.id)).map((s) => [s.id, s.stage])).toEqual([[a1.id, "cancelled"], [a2.id, "cancelled"]]);
    expect((await standing.listStanding(b.id)).map((s) => [s.id, s.stage])).toEqual([[b1.id, "issued"], [b2.id, "issued"]]);
    for (const id of [b1.id, b2.id]) expect(storedVersions(world.nurses, id)).toHaveLength(1);
  });

  it("the doctors' chamber issues its own, under its own wallet", async () => {
    const licence = await service.issueLicence(doctor());
    const cert = await standing.issueStanding(licence.id, "de-be-lageso", REG);
    expect(cert.issuer).toBe("omk");
    expect(world.doctors.store.has(cert.id)).toBe(true);
  });
});

// --- verifyStanding: every verdict -------------------------------------------------------------------

describe("verifyStanding", () => {
  const verify = async (id: string, key: string, now?: Date) => verifyStanding(id, key, await service.serverVerifierDeps(), now);

  it("current: shows the VERIFIED licence; the proof matches; not old", async () => {
    const licence = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(licence.id, "de-bw-rp-stuttgart", REG);
    const r = await verify(cert.id, cert.key);
    expect(r).toMatchObject({ verdict: "current", reason: "ok", issuer: "oik", recipient: "de-bw-rp-stuttgart", licenceVersion: 1, licenceChanged: false, ageDays: 0, olderThanThreeMonths: false, version: 1 });
    expect(r.licence?.licence?.licenceNumber).toBe(licence.data.licenceNumber);
    expect(r.proof?.match).toBe(true);
  });

  it("current with licenceChanged after a renewal", async () => {
    const licence = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(licence.id, "other", REG);
    await service.recordEvent(licence.id, { type: "renewed", validUntil: "2031-12-31" });
    expect(await verify(cert.id, cert.key)).toMatchObject({ verdict: "current", licenceChanged: true, licenceVersion: 1 });
  });

  it("not_current once the licence is suspended, or revoked; with the licence's verdict and event date", async () => {
    const licence = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(licence.id, "other", REG);
    const suspended = await service.recordEvent(licence.id, { type: "suspended", reason: "disciplinary_decision" });
    expect(await verify(cert.id, cert.key)).toMatchObject({ verdict: "not_current", reason: "licence", licenceVerdict: "suspended", licenceEventDate: suspended.data.event.date });
    await service.recordEvent(licence.id, { type: "revoked", reason: "disciplinary_decision" });
    expect(await verify(cert.id, cert.key)).toMatchObject({ verdict: "not_current", licenceVerdict: "revoked" });
  });

  it("not_current once the licence is withdrawn (nothing of it shown)", async () => {
    const licence = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(licence.id, "other", REG);
    await service.withdrawLicence(licence.id, "court_order");
    const r = await verify(cert.id, cert.key);
    expect(r).toMatchObject({ verdict: "not_current", licenceVerdict: "withdrawn" });
    expect(r.licence?.licence).toBeNull();
  });

  it("cancelled, with its date, whatever the key", async () => {
    const licence = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(licence.id, "other", REG);
    await standing.cancelStanding(cert.id, "oik");
    const r = await verify(cert.id, "not-a-key");
    expect(r).toMatchObject({ verdict: "cancelled", version: 2 });
    expect(r.cancelledAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(r.licence).toBeNull();
  });

  it("wrong_key: another key, a malformed key", async () => {
    const licence = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(licence.id, "other", REG);
    // The first character changed (its 6 bits are all key bits; the last character's lowest 2 are not, so changing it may decode to the same key).
    for (const key of [randomBytes(32).toString("base64url"), "short", (cert.key[0] === "A" ? "B" : "A") + cert.key.slice(1)]) {
      const r = await verify(cert.id, key);
      expect(r.verdict).toBe(key === cert.key ? "current" : "wrong_key");
      expect(r.licence).toBeNull();
      expect(r.recipient).toBeNull();
    }
  });

  it("tampered: the stored ciphertext altered", async () => {
    const licence = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(licence.id, "other", REG);
    const stored = storedVersions(world.nurses, cert.id)[0];
    stored.sealed = String(stored.sealed).replace(/^./, (c) => (c === "A" ? "B" : "A"));
    expect(await verify(cert.id, cert.key)).toMatchObject({ verdict: "tampered", reason: "registry_mismatch" });
  });

  it("unverifiable: the Registry serves an older version than the contract holds", async () => {
    const licence = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(licence.id, "other", REG);
    await standing.cancelStanding(cert.id, "oik");
    storedVersions(world.nurses, cert.id).pop(); // the store hides the cancellation
    expect(await verify(cert.id, cert.key)).toMatchObject({ verdict: "unverifiable", reason: "registry_behind" });
  });

  it("untrusted: a look-alike contract that claims the chamber as owner() but was not deployed by its wallet", async () => {
    const licence = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(licence.id, "other", REG);
    const payload = storedVersions(world.nurses, cert.id)[0];
    const address = `0x${"77".repeat(20)}` as Address;
    world.chain.contracts.set(address, { owner: ISSUER_WALLET, checksums: [digestPayload(payload).checksum] });
    const fake = `urn:tar:eip155.31337:${address.slice(2)}`;
    world.nurses.store.set(fake, [structuredClone(payload)]);
    expect(await verify(fake, cert.key)).toMatchObject({ verdict: "untrusted", reason: "unknown_issuer" });
  });

  it("untrusted: the doctors' chamber's certificate naming a NURSE's licence", async () => {
    const licence = await service.issueLicence(nurse());
    const { rootId } = await service.ensureProfile("omk");
    const key = standing.newStandingKey();
    const ref = standing.newStandingRef();
    const content = { licence: licence.id, licenceVersion: 1, recipient: "other", statement: "v2" as const, issued: "2026-11-27T09:00:00Z", measures: [] };
    const payload = {
      "@context": rootId, "@type": "GoodStandingCertificate", stage: "issued", ref, owner: standing.sealStandingOwner(licence.id, ref),
      sealed: standing.sealStandingContent(content, key, ref),
    };
    const tar = await world.doctors.client("http://localhost:8081").create(payload);
    const r = await verify(tar.id, key);
    expect(r).toMatchObject({ verdict: "untrusted", reason: "licence_other_chamber", issuer: "omk" });
    expect(r.licence).toBeNull();
  });

  it("untrusted: a record of the chamber that is not a certificate", async () => {
    const licence = await service.issueLicence(nurse());
    expect(await verify(licence.id, standing.newStandingKey())).toMatchObject({ verdict: "untrusted", reason: "not_a_certificate" });
  });

  it("a sealed content that is not statement v2 (v1, measures missing, out of order, an unknown category) is not a certificate", async () => {
    const licence = await service.issueLicence(nurse());
    const { rootId } = await service.ensureProfile("oik");
    const nurses = world.nurses.client("http://localhost:8080");
    const base = { licence: licence.id, licenceVersion: 1, recipient: "other", issued: "2026-11-27T09:00:00Z" };
    const bad = [
      { ...base, statement: "v1" },
      { ...base, statement: "v2" },
      { ...base, statement: "v1", measures: [] },
      { ...base, statement: "v2", measures: [{ measure: "fine", decided: "2026-10-02" }, { measure: "critique", decided: "2026-10-01" }] },
      { ...base, statement: "v2", measures: [{ measure: "suspension", decided: "2026-10-01" }] },
      { ...base, statement: "v2", measures: [{ measure: "fine", decided: "2026-10-01", note: "x" }] },
    ];
    for (const content of bad) {
      expect(standingContentSchema.safeParse(content).success).toBe(false);
      const key = standing.newStandingKey();
      const ref = standing.newStandingRef();
      // Sealed with WebCrypto, as the server's sealStandingContent would (it would refuse nothing: it does not parse).
      const sealed = await sealStanding(canonicalize(content), key, ref);
      const tar = await nurses.create({ "@context": rootId, "@type": "GoodStandingCertificate", stage: "issued", ref, owner: standing.sealStandingOwner(licence.id, ref), sealed });
      const r = await verify(tar.id, key);
      expect(r).toMatchObject({ verdict: "untrusted", reason: "not_a_certificate", measures: null });
    }
    expect(standingContentSchema.safeParse({ ...base, statement: "v2", measures: [{ measure: "fine", decided: "2026-10-01" }] }).success).toBe(true);
  });

  it("older than three months: a caution, the verdict stays current", async () => {
    const licence = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(licence.id, "other", REG);
    const later = new Date(Date.now() + 100 * 86_400_000);
    expect(await verify(cert.id, cert.key, later)).toMatchObject({ verdict: "current", olderThanThreeMonths: true, ageDays: expect.any(Number) });
  });

  it("not_found and unverifiable", async () => {
    expect(await verify(`urn:tar:eip155.31337:${"99".repeat(20)}`, standing.newStandingKey())).toMatchObject({ verdict: "not_found", reason: "no_contract" });
    expect(await verify("not an id", standing.newStandingKey())).toMatchObject({ verdict: "not_found", reason: "invalid_id" });
    const licence = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(licence.id, "other", REG);
    world.chain.fail.state = new (await import("@/lib/registry/chain")).ChainError("rpc_unreachable", "down");
    expect(await verify(cert.id, cert.key)).toMatchObject({ verdict: "unverifiable" });
  });
});
