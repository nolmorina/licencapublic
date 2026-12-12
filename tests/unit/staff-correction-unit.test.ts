/**
 * An approved correction's precondition is checked INSIDE the issuer's serialised write unit
 * (recordEvent's `expect`), against the real service with in-memory Registries and chain: a change
 * that is written between the proposal and the approval, even one already queued when the
 * correction starts, makes the correction fail closed with CorrectionOutdatedError and nothing of
 * it is written. No database, no network.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RegistryClient } from "@/lib/registry/client";
import { FakeChain, DOCTORS_WALLET, ISSUER_WALLET } from "../helpers/fakes";
import { FakeRegistry } from "../helpers/fake-registry";

let world: { chain: FakeChain; nurses: FakeRegistry; doctors: FakeRegistry };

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
// Issuing asks the audit log whether a number is retired: no database here.
vi.mock("@/lib/server/auth/audit", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  licenceNumberRetired: async () => false,
}));

const service = await import("@/lib/server/service");
const shared = globalThis as unknown as { __licencaProfiles?: Map<string, unknown>; __licencaIssuerTails?: Map<string, unknown> };
let dir = "";

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "licenca-correction-"));
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  for (const name of ["CHAIN_ID", "REGISTRY_URL", "REGISTRY_URL_DOCTORS", "ISSUER_WALLET_ADDRESS", "ISSUER_WALLET_ADDRESS_DOCTORS", "CHAIN_RPC_URL"])
    vi.stubEnv(name, "");
  const chain = new FakeChain();
  world = { chain, nurses: new FakeRegistry(chain, ISSUER_WALLET), doctors: new FakeRegistry(chain, DOCTORS_WALLET) };
  shared.__licencaProfiles?.clear();
  shared.__licencaIssuerTails?.clear();
  service.clearCaches();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(dir, { recursive: true, force: true });
});

const nurse = { issuer: "oik" as const, licenceNumber: "OIK-300001", holderName: "Ardita Krasniqi", profession: "nurse" as const, validFrom: "2026-01-01", validUntil: "2030-12-31" };
const asProposed = (current: { holderName: string; profession: string }) => current.holderName === "Ardita Krasniqi" && current.profession === "nurse";

describe("an approved correction's precondition runs inside the write unit", () => {
  it("a change queued before the correction is written first; the correction then sees it and writes nothing", async () => {
    const licence = await service.issueLicence(nurse);
    const updatesBefore = world.nurses.calls.update;
    // The other change is inside its write unit, its Registry write held open...
    let release = () => {};
    world.nurses.updateGate = new Promise<void>((r) => { release = r; });
    const other = service.recordEvent(licence.id, { type: "amended", holderName: "Ardita Berisha" });
    await vi.waitFor(() => expect(world.nurses.calls.update).toBe(updatesBefore + 1));
    // ...when the correction starts: everything it can read outside the unit still shows the proposed values.
    const correction = service.recordEvent(licence.id, { type: "amended", profession: "midwife" }, undefined, { expect: asProposed });
    expect(asProposed((await service.readLicence(licence.id)).data)).toBe(true);
    world.nurses.updateGate = null;
    release();
    await expect(other).resolves.toMatchObject({ version: 2 });
    await expect(correction).rejects.toBeInstanceOf(service.CorrectionOutdatedError);
    expect(world.nurses.calls.update - updatesBefore).toBe(1);
    const now = await service.readLicence(licence.id);
    expect(now.version).toBe(2);
    expect(now.data).toMatchObject({ holderName: "Ardita Berisha", profession: "nurse" });
  });

  it("the precondition sees the version it builds on, read inside the unit, and passes when nothing changed", async () => {
    const licence = await service.issueLicence({ ...nurse, licenceNumber: "OIK-300002" });
    const seen: string[] = [];
    const written = await service.recordEvent(licence.id, { type: "amended", profession: "midwife" }, undefined, {
      expect: (current) => {
        seen.push(`${current.holderName}/${current.profession}/${current.event.type}`);
        return asProposed(current);
      },
    });
    expect(seen).toEqual(["Ardita Krasniqi/nurse/issued"]);
    expect(written).toMatchObject({ version: 2, data: { profession: "midwife" } });
  });

  it("without a precondition the direct path is unchanged", async () => {
    const licence = await service.issueLicence({ ...nurse, licenceNumber: "OIK-300003" });
    await service.recordEvent(licence.id, { type: "amended", holderName: "Ardita Berisha" });
    await expect(service.recordEvent(licence.id, { type: "amended", profession: "midwife" })).resolves.toMatchObject({ version: 3 });
  });
});
