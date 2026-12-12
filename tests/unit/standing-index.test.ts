/**
 * The certificate index (staff_standing_index, src/lib/server/standing-service.ts): a second trace of
 * every good-standing certificate, per CHAMBER and with no licence reference, in the throwaway
 * database `licenca_test`, checked against the chain on every `standingOf`, so that a certificate the
 * Registry's search does not return (deleted files, a damaged or half-rewritten index file) refuses
 * certificate and measure work instead of leaving a certificate uncancelled, and rows left over from a
 * wiped chain are not mistaken for missing certificates. In-memory Registries and chain (the harness
 * of measure-index.test.ts); the database is real. Skipped when no PostgreSQL answers.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RegistryClient } from "@/lib/registry/client";
import { ChainError } from "@/lib/registry/chain";
import { parseTarId } from "@/lib/registry/tar-id";
import type { MeasureInput } from "@/lib/licence/measure";
import { FakeChain, DOCTORS_WALLET, ISSUER_WALLET } from "../helpers/fakes";
import { FakeRegistry } from "../helpers/fake-registry";
import { TEST_DATABASE_URL, ensureTestDatabase, resetStaffTables } from "../helpers/staff-db";

interface World {
  chain: FakeChain;
  nurses: FakeRegistry;
  doctors: FakeRegistry;
}
let world: World;
const dbFault = vi.hoisted(() => ({ on: false }));

vi.mock("@/lib/server/auth/audit", async (importOriginal) => ({ ...(await importOriginal<object>()), auditQuietly: async () => undefined, licenceNumberRetired: async () => false }));
// The real database, with a switch that makes every query fail.
vi.mock("@/lib/server/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/server/db")>();
  return {
    ...real,
    query: (async (text: string, values?: readonly unknown[]) => {
      if (dbFault.on) throw new real.DatabaseError("The app's database cannot be reached");
      return real.query(text, values);
    }) as typeof real.query,
  };
});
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

const up = await ensureTestDatabase();
process.env.DATABASE_URL = TEST_DATABASE_URL;

const service = await import("@/lib/server/service");
const measures = await import("@/lib/server/measure-service");
const standing = await import("@/lib/server/standing-service");
const office = await import("@/lib/server/auth/office");
const db = await import("@/lib/server/db");

const shared = globalThis as unknown as { __licencaProfiles?: Map<string, unknown>; __licencaIssuerTails?: Map<string, unknown> };
let dir = "";

beforeEach(async () => {
  if (!up) return;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "licenca-standing-index-"));
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  for (const name of ["CHAIN_ID", "REGISTRY_URL", "REGISTRY_URL_DOCTORS", "ISSUER_WALLET_ADDRESS", "ISSUER_WALLET_ADDRESS_DOCTORS", "CHAIN_RPC_URL"])
    vi.stubEnv(name, "");
  vi.stubEnv("APP_SECRET", "unit-test-app-secret-".padEnd(48, "x"));
  const chain = new FakeChain();
  world = { chain, nurses: new FakeRegistry(chain, ISSUER_WALLET), doctors: new FakeRegistry(chain, DOCTORS_WALLET) };
  shared.__licencaProfiles?.clear();
  shared.__licencaIssuerTails?.clear();
  service.clearCaches();
  dbFault.on = false;
  await resetStaffTables(); // takes the test database's lock for this file
  await db.query("TRUNCATE staff_measure_index, staff_standing_index");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});
afterAll(async () => {
  if (up) await db.close();
});

const REG = { mayReadMeasures: true };
let serial = 700000;
const nurse = () => ({
  issuer: "oik" as const, licenceNumber: `OIK-${serial++}`, holderName: "Arbër Hoxha", profession: "nurse" as const, validFrom: "2026-01-01", validUntil: "2030-12-31",
});
const DECIDED = "2026-10-01";
const open = (): MeasureInput => ({ action: "open", measureId: null, measure: null, decided: DECIDED, closedAs: null });
const impose = (): MeasureInput => ({ action: "impose", measureId: null, measure: "critique", decided: DECIDED, closedAs: null });

const rows = () => db.query<{ chamber: string; certificate_id: string; first_checksum: string }>(
  "SELECT chamber, certificate_id, first_checksum FROM staff_standing_index ORDER BY created_at",
);
const firstOnChain = (id: string) => world.chain.contracts.get(parseTarId(id).contract)!.checksums[0];
const insertRow = (chamber: string, certificateId: string, checksum: string) =>
  db.query("INSERT INTO staff_standing_index (chamber, certificate_id, first_checksum) VALUES ($1, $2, $3)", [chamber, certificateId, checksum]);
const randomAddress = () => Array.from({ length: 40 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
/** What a caller sees: the office's error code for whatever the promise threw, or "resolved". */
const refusal = (p: Promise<unknown>) => p.then(() => "resolved", (e: unknown) => office.officeApiError(e).body.error);
const thrown = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e);

describe.skipIf(!up)("the certificate index", () => {
  it("holds no licence reference and nothing else about a certificate (column list)", async () => {
    const cols = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'staff_standing_index' ORDER BY column_name",
    );
    expect(cols.map((c) => c.column_name)).toEqual(["certificate_id", "chamber", "created_at", "first_checksum"]);
  });

  it("an issued certificate gets one row with its version 1 checksum; its cancellation adds none", async () => {
    const licence = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(licence.id, "other", REG);
    expect(cert.indexed).toBe(true);
    expect(await rows()).toEqual([{ chamber: "oik", certificate_id: cert.id, first_checksum: firstOnChain(cert.id).toLowerCase() }]);
    await standing.cancelStanding(cert.id, "oik");
    expect(await standing.listStanding(licence.id)).toMatchObject([{ id: cert.id, stage: "cancelled" }]);
    expect(await rows()).toHaveLength(1);
  });

  it("a certificate the search no longer returns, still anchored: standingOf throws; issuing and a measure that cancels are refused stored_record_mismatch", async () => {
    const licence = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(licence.id, "other", REG);
    world.nurses.store.delete(cert.id);
    const err = await thrown(standing.standingOf(licence.id));
    expect(err).toBeInstanceOf(standing.StandingRecordMissingError);
    expect(err).toBeInstanceOf(service.StoredRecordMismatchError);
    expect(office.officeApiError(err)).toEqual({ status: 409, body: { error: "stored_record_mismatch" } });
    expect(await refusal(standing.listStanding(licence.id))).toBe("stored_record_mismatch");
    expect(await refusal(standing.issueStanding(licence.id, "other", REG))).toBe("stored_record_mismatch");
    // Imposing a measure must cancel the licence's certificates first: refused, and nothing written.
    expect(await refusal(measures.recordMeasure(licence.id, impose()))).toBe("stored_record_mismatch");
    expect(await measures.listMeasures(licence.id)).toEqual([]);
    // Opening a procedure cancels nothing and reads no certificate: it goes ahead.
    expect((await measures.recordMeasure(licence.id, open())).stage).toBe("opened");
  });

  it("the index is per chamber: a missing certificate of ANOTHER licence refuses this licence's work too; the other chamber is unaffected", async () => {
    const a = await service.issueLicence(nurse());
    const b = await service.issueLicence(nurse());
    const doctor = await service.issueLicence({
      issuer: "omk" as const, licenceNumber: `OMK-${serial++}`, holderName: "Dafina Krasniqi", profession: "doctor" as const, validFrom: "2026-01-01", validUntil: "2030-12-31",
    });
    const cert = await standing.issueStanding(a.id, "other", REG);
    world.nurses.store.delete(cert.id);
    expect(await refusal(standing.issueStanding(b.id, "other", REG))).toBe("stored_record_mismatch");
    expect(await refusal(measures.recordMeasure(b.id, impose()))).toBe("stored_record_mismatch");
    expect((await standing.issueStanding(doctor.id, "other", REG)).stage).toBe("issued");
  });

  it("a search that comes back short (the record still readable by id) is noticed the same way", async () => {
    const licence = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(licence.id, "other", REG);
    const orig = FakeRegistry.prototype.client;
    vi.spyOn(FakeRegistry.prototype, "client").mockImplementation(function (this: FakeRegistry, baseUrl: string) {
      const c = orig.call(this, baseUrl);
      return { ...c, find: async <T,>(q: Record<string, string>) => (await c.find<T>(q)).filter((v) => v.id !== cert.id) };
    });
    expect(await thrown(standing.standingOf(licence.id))).toBeInstanceOf(standing.StandingRecordMissingError);
  });

  it("a row spelled with 0x and in upper case is the same certificate", async () => {
    const licence = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(licence.id, "other", REG);
    await db.query("TRUNCATE staff_standing_index");
    const { contract } = parseTarId(cert.id);
    await insertRow("oik", `urn:tar:eip155.31337:0x${contract.slice(2).toUpperCase()}`, firstOnChain(cert.id).toUpperCase());
    expect(await standing.listStanding(licence.id)).toHaveLength(1);
    world.nurses.store.delete(cert.id);
    expect(await refusal(standing.listStanding(licence.id))).toBe("stored_record_mismatch");
  });

  it("stale rows from a wiped chain are ignored: no contract at the address, or another first checksum", async () => {
    const licence = await service.issueLicence(nurse());
    await insertRow("oik", `urn:tar:eip155.31337:${randomAddress()}`, "0x" + "ab".repeat(32));
    // The licence's own address holds a contract, but its version 1 is the licence, not that row's certificate.
    await insertRow("oik", licence.id, "0x" + "cd".repeat(32));
    expect(await standing.listStanding(licence.id)).toEqual([]);
    expect((await standing.issueStanding(licence.id, "other", REG)).stage).toBe("issued");
    expect((await measures.recordMeasure(licence.id, impose())).cancelledCertificates).toHaveLength(1);
  });

  it("FAILS CLOSED: the chain cannot be read during the check (chain_unreachable)", async () => {
    const a = await service.issueLicence(nurse());
    const b = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(a.id, "other", REG);
    world.nurses.store.delete(cert.id);
    // b has no certificate of its own: the only checksum read is the index check of a's missing one.
    world.chain.fail.checksum = new ChainError("rpc_unreachable", "down");
    expect(await thrown(standing.standingOf(b.id))).toBeInstanceOf(ChainError);
    expect(await refusal(standing.listStanding(b.id))).toBe("chain_unreachable");
    world.chain.fail.checksum = new ChainError("unexpected", "empty answer");
    expect(await refusal(standing.listStanding(b.id))).toBe("chain_unreachable");
  });

  it("FAILS CLOSED: the database cannot be read (database_unavailable)", async () => {
    const licence = await service.issueLicence(nurse());
    dbFault.on = true;
    expect(await thrown(standing.standingOf(licence.id))).toBeInstanceOf(db.DatabaseError);
    expect(office.officeApiError(await thrown(standing.listStanding(licence.id)))).toEqual({ status: 503, body: { error: "database_unavailable" } });
  });

  it("a failed insert after the write leaves the certificate issued with indexed: false; the next read indexes it", async () => {
    const licence = await service.issueLicence(nurse());
    const orig = FakeRegistry.prototype.client;
    vi.spyOn(FakeRegistry.prototype, "client").mockImplementation(function (this: FakeRegistry, baseUrl: string) {
      const c = orig.call(this, baseUrl);
      return { ...c, create: async <T,>(payload: T) => { const out = await c.create(payload); dbFault.on = true; return out; } };
    });
    const cert = await standing.issueStanding(licence.id, "other", REG);
    expect(cert.stage).toBe("issued");
    expect(cert.key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cert.indexed).toBe(false);
    vi.mocked(FakeRegistry.prototype.client).mockRestore();
    dbFault.on = false;
    expect(await rows()).toHaveLength(0);
    expect(await standing.listStanding(licence.id)).toMatchObject([{ id: cert.id, stage: "issued" }]);
    expect(await rows()).toEqual([{ chamber: "oik", certificate_id: cert.id, first_checksum: firstOnChain(cert.id).toLowerCase() }]);
  });

  it("a verified certificate without a row (issued before the index) is backfilled, and its deletion is then noticed", async () => {
    const licence = await service.issueLicence(nurse());
    const cert = await standing.issueStanding(licence.id, "other", REG);
    await standing.cancelStanding(cert.id, "oik"); // version 2: the backfill must still index version 1's checksum
    await db.query("TRUNCATE staff_standing_index");
    expect(await standing.listStanding(licence.id)).toHaveLength(1);
    expect(await rows()).toEqual([{ chamber: "oik", certificate_id: cert.id, first_checksum: firstOnChain(cert.id).toLowerCase() }]);
    world.nurses.store.delete(cert.id);
    expect(await thrown(standing.standingOf(licence.id))).toBeInstanceOf(standing.StandingRecordMissingError);
  });
});
