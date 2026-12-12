/**
 * The measure index (staff_measure_index, src/lib/server/measure-service.ts): a second trace of every
 * measure record, in the throwaway database `licenca_test`, checked against the chain so that a
 * record deleted from the Registry's store is noticed, and rows left over from a wiped chain are not
 * mistaken for missing records. In-memory Registries and chain (the harness of
 * measure-standing.test.ts); the database is real. Skipped when no PostgreSQL answers.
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
const { licenceKey } = await import("@/lib/server/auth/pending");
const db = await import("@/lib/server/db");

const shared = globalThis as unknown as { __licencaProfiles?: Map<string, unknown>; __licencaIssuerTails?: Map<string, unknown> };
let dir = "";

beforeEach(async () => {
  if (!up) return;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "licenca-measure-index-"));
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

/** Issued as a registrar would (may read measures); the officer's refusal is tested in measure-standing.test.ts. */
const REG = { mayReadMeasures: true };
let serial = 600000;
const nurse = () => ({
  issuer: "oik" as const, licenceNumber: `OIK-${serial++}`, holderName: "Arbër Hoxha", profession: "nurse" as const, validFrom: "2026-01-01", validUntil: "2030-12-31",
});
const DECIDED = "2026-10-01";
const open = (): MeasureInput => ({ action: "open", measureId: null, measure: null, decided: DECIDED, closedAs: null });
const impose = (measureId: string | null = null): MeasureInput => ({ action: "impose", measureId, measure: "critique", decided: DECIDED, closedAs: null });
const close = (measureId: string, closedAs: MeasureInput["closedAs"] = "served"): MeasureInput => ({ action: "close", measureId, measure: null, decided: DECIDED, closedAs });

const rows = () => db.query<{ chamber: string; licence_key: string; licence_id: string; measure_id: string; first_checksum: string }>(
  "SELECT chamber, licence_key, licence_id, measure_id, first_checksum FROM staff_measure_index ORDER BY created_at",
);
const firstOnChain = (id: string) => world.chain.contracts.get(parseTarId(id).contract)!.checksums[0];
const insertRow = (chamber: string, licenceId: string, measureId: string, checksum: string) =>
  db.query("INSERT INTO staff_measure_index (chamber, licence_key, licence_id, measure_id, first_checksum) VALUES ($1, $2, $3, $4, $5)", [chamber, licenceKey(licenceId), licenceId, measureId, checksum]);
const why = (p: Promise<unknown>) => p.then(() => "resolved", (e: unknown) => (e instanceof measures.MeasuresUnreadableError ? e.why : String(e)));
const randomAddress = () => Array.from({ length: 40 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

describe.skipIf(!up)("the measure index", () => {
  it("a new record gets one row with its version 1 checksum; new versions add none", async () => {
    const licence = await service.issueLicence(nurse());
    const m = await measures.recordMeasure(licence.id, open());
    let r = await rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ chamber: "oik", licence_key: licenceKey(licence.id), licence_id: licence.id, measure_id: m.id, first_checksum: firstOnChain(m.id).toLowerCase() });
    await measures.recordMeasure(licence.id, impose(m.id));
    await measures.recordMeasure(licence.id, close(m.id));
    await measures.listMeasures(licence.id);
    r = await rows();
    expect(r).toHaveLength(1);
  });

  it("a record deleted from the store: certificate refused as unreadable (missing), list and record refused", async () => {
    const licence = await service.issueLicence(nurse());
    const m = await measures.recordMeasure(licence.id, impose());
    world.nurses.store.delete(m.id);
    expect(await why(measures.measuresInForce(licence.id))).toBe("missing");
    expect(await why(standing.issueStanding(licence.id, "other", REG))).toBe("missing");
    expect(await why(measures.listMeasures(licence.id))).toBe("missing");
    expect(await why(measures.recordMeasure(licence.id, open()))).toBe("missing");
  });

  it("a CLOSED record deleted from the store still refuses: any deletion is a failure", async () => {
    const licence = await service.issueLicence(nurse());
    const m = await measures.recordMeasure(licence.id, open());
    await measures.recordMeasure(licence.id, close(m.id, "dismissed"));
    expect((await standing.issueStanding(licence.id, "other", REG)).stage).toBe("issued");
    world.nurses.store.delete(m.id);
    expect(await why(standing.issueStanding(licence.id, "other", REG))).toBe("missing");
  });

  it("a row whose id is spelled with 0x and in upper case is the same record", async () => {
    const licence = await service.issueLicence(nurse());
    const m = await measures.recordMeasure(licence.id, open());
    await db.query("TRUNCATE staff_measure_index");
    const { contract } = parseTarId(m.id);
    await insertRow("oik", licence.id, `urn:tar:eip155.31337:0x${contract.slice(2).toUpperCase()}`, firstOnChain(m.id).toUpperCase());
    expect(await measures.listMeasures(licence.id)).toHaveLength(1);
    world.nurses.store.delete(m.id);
    expect(await why(measures.listMeasures(licence.id))).toBe("missing");
  });

  it("stale rows from an earlier chain are ignored: no contract at the address, or another first checksum", async () => {
    const licence = await service.issueLicence(nurse());
    await insertRow("oik", licence.id, `urn:tar:eip155.31337:${randomAddress()}`, "0x" + "ab".repeat(32));
    // The licence's own address holds a contract, but its version 1 is the licence, not that row's record.
    await insertRow("oik", licence.id, licence.id, "0x" + "cd".repeat(32));
    expect(await measures.listMeasures(licence.id)).toEqual([]);
    expect((await standing.issueStanding(licence.id, "other", REG)).stage).toBe("issued");
  });

  it("each chamber indexes and checks its own: the doctors' record under omk, a deletion noticed there only", async () => {
    const nurseLicence = await service.issueLicence(nurse());
    const doctorLicence = await service.issueLicence({
      issuer: "omk" as const, licenceNumber: `OMK-${serial++}`, holderName: "Dafina Krasniqi", profession: "doctor" as const, validFrom: "2026-01-01", validUntil: "2030-12-31",
    });
    const nm = await measures.recordMeasure(nurseLicence.id, open());
    const dm = await measures.recordMeasure(doctorLicence.id, open());
    expect((await rows()).map((r) => [r.chamber, r.measure_id])).toEqual([["oik", nm.id], ["omk", dm.id]]);
    world.doctors.store.delete(dm.id);
    expect(await why(measures.listMeasures(doctorLicence.id))).toBe("missing");
    expect(await measures.listMeasures(nurseLicence.id)).toHaveLength(1);
  });

  it("a record with no row (made before the index, or its insert failed) is indexed by the next complete read", async () => {
    const licence = await service.issueLicence(nurse());
    const m = await measures.recordMeasure(licence.id, open());
    await measures.recordMeasure(licence.id, impose(m.id));
    await db.query("TRUNCATE staff_measure_index");
    expect(await measures.listMeasures(licence.id)).toHaveLength(1);
    expect((await rows()).map((r) => [r.measure_id, r.first_checksum])).toEqual([[m.id, firstOnChain(m.id).toLowerCase()]]);
    world.nurses.store.delete(m.id);
    expect(await why(measures.measuresInForce(licence.id))).toBe("missing");
  });

  it("FAILS CLOSED: the chain cannot be read during the check", async () => {
    const licence = await service.issueLicence(nurse());
    const m = await measures.recordMeasure(licence.id, open());
    world.nurses.store.delete(m.id);
    world.chain.fail.checksum = new ChainError("rpc_unreachable", "down");
    expect(await why(measures.measuresInForce(licence.id))).toBe("source");
    world.chain.fail.checksum = new ChainError("unexpected", "empty answer");
    expect(await why(measures.listMeasures(licence.id))).toBe("source");
  });

  it("FAILS CLOSED: the database cannot be read", async () => {
    const licence = await service.issueLicence(nurse());
    dbFault.on = true;
    expect(await why(measures.measuresInForce(licence.id))).toBe("source");
    expect(await why(measures.listMeasures(licence.id))).toBe("source");
    expect(await why(standing.issueStanding(licence.id, "other", REG))).toBe("source");
  });

  it("a failed insert after the write leaves the measure recorded and flagged, the record still counts, and the next read indexes it", async () => {
    const licence = await service.issueLicence(nurse());
    // The database fails from the moment the Registry has written the record: the reads before it pass, the insert fails.
    const origCreate = FakeRegistry.prototype.client;
    vi.spyOn(FakeRegistry.prototype, "client").mockImplementation(function (this: FakeRegistry, baseUrl: string) {
      const c = origCreate.call(this, baseUrl);
      return { ...c, create: async <T,>(payload: T) => { const out = await c.create(payload); dbFault.on = true; return out; } };
    });
    const written = await measures.recordMeasure(licence.id, impose());
    expect(written.indexed).toBe(false);
    vi.mocked(FakeRegistry.prototype.client).mockRestore();
    dbFault.on = false;
    expect(await rows()).toHaveLength(0);
    // The record is anchored and in the Registry: it is in force (an officer is refused, a registrar's certificate states it).
    await expect(standing.issueStanding(licence.id, "other", { mayReadMeasures: false })).rejects.toBeInstanceOf(standing.RegistrarRequiredError);
    // ... and that read indexed it, so its deletion is now noticed.
    expect(await rows()).toHaveLength(1);
    expect((await standing.issueStanding(licence.id, "other", REG)).measures).toEqual([{ measure: "critique", decided: DECIDED }]);
  });
});
