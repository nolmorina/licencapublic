/**
 * The server's service layer (src/lib/server/service.ts) against in-memory Registries and an
 * in-memory chain: where withdrawal notices are looked for, the duplicate check, profile recovery
 * when data/state.json is lost or corrupt, the bounded caches, and the wallet check after anchoring.
 * No network: the Registry client and the chain reader are replaced by fakes; the state file lives
 * in a temporary directory.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getContractAddress } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalize, digestPayload } from "@/lib/registry/canonical";
import type { RegistryClient, TarVersion } from "@/lib/registry/client";
import { RegistryError } from "@/lib/registry/errors";
import { parseTarId, sameTar, type Address } from "@/lib/registry/tar-id";
import { FakeChain, DOCTORS_WALLET, ISSUER_WALLET, OTHER_WALLET } from "../helpers/fakes";

/** One in-memory Registry: it deploys a contract per create from ITS wallet, as DCAP.Web does. */
class FakeRegistry {
  store = new Map<string, unknown[]>();
  down = false;
  calls = { create: 0, update: 0, find: 0, read: 0 };
  /** Delay for find, to hold a list rebuild open. */
  findGate: Promise<void> | null = null;
  constructor(public readonly chain: FakeChain, public wallet: Address, public owner?: Address) {}

  private check() {
    if (this.down) throw new RegistryError("registry_unreachable", "The Registry did not answer");
  }
  private version(id: string, n: number): TarVersion {
    const data = (this.store.get(id) as unknown[])[n - 1];
    return { id, receipt: `r-${n}`, data: structuredClone(data), checksum: digestPayload(data).checksum.toUpperCase() as `0x${string}`, version: n };
  }
  private idOf(id: string): string | null {
    for (const key of this.store.keys()) if (sameTar(key, id)) return key;
    return null;
  }

  client(baseUrl: string): RegistryClient {
    return {
      baseUrl,
      queueKey: `registry:${baseUrl}`,
      create: async <T,>(payload: T) => {
        this.check();
        this.calls.create += 1;
        const nonce = this.chain.transactions.get(this.wallet) ?? 0;
        this.chain.transactions.set(this.wallet, nonce + 1);
        const address = getContractAddress({ from: this.wallet, nonce: BigInt(nonce) }).toLowerCase();
        this.chain.contracts.set(address, { owner: this.owner ?? this.wallet, checksums: [digestPayload(payload).checksum] });
        const id = `urn:tar:eip155.31337:${address.slice(2)}`;
        this.store.set(id, [structuredClone(payload)]);
        return this.version(id, 1) as TarVersion<T>;
      },
      update: async <T,>(id: string, payload: T) => {
        this.check();
        this.calls.update += 1;
        const key = this.idOf(id);
        if (!key) throw new RegistryError("not_found", "No such record in the Registry", 404);
        (this.store.get(key) as unknown[]).push(structuredClone(payload));
        this.chain.contracts.get(parseTarId(key).contract)?.checksums.push(digestPayload(payload).checksum);
        return this.version(key, (this.store.get(key) as unknown[]).length) as TarVersion<T>;
      },
      read: async <T,>(id: string) => {
        this.check();
        this.calls.read += 1;
        const key = this.idOf(id);
        if (!key) throw new RegistryError("not_found", "No such record in the Registry", 404);
        return this.version(key, (this.store.get(key) as unknown[]).length) as TarVersion<T>;
      },
      readVersion: async <T,>(id: string, n: number) => {
        this.check();
        const key = this.idOf(id);
        if (!key || n < 1 || n > (this.store.get(key) as unknown[]).length) throw new RegistryError("not_found", "No such record in the Registry", 404);
        return this.version(key, n) as TarVersion<T>;
      },
      find: async <T,>(query: Record<string, string>) => {
        this.check();
        this.calls.find += 1;
        const out: TarVersion[] = [];
        for (const [id, versions] of this.store)
          versions.forEach((data, i) => {
            const text = canonicalize(data);
            if (Object.values(query).every((v) => text.includes(v))) out.push(this.version(id, i + 1));
          });
        if (this.findGate) await this.findGate; // answers what the store held when asked, later
        return out as TarVersion<T>[];
      },
      readRaw: async () => "",
      ping: async () => !this.down,
    };
  }
}

interface World {
  chain: FakeChain;
  nurses: FakeRegistry;
  doctors: FakeRegistry;
}
let world: World;

vi.mock("@/lib/registry/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/registry/client")>();
  return {
    ...actual,
    // Every client delegates to the current test's fake, found by its URL at call time.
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

// The retired numbers come from the audit log (the app's database); here an in-memory stand-in, so
// this file never reaches a database. The query itself is tested in staff-safeguards.test.ts.
const audit = vi.hoisted(() => ({ retired: new Set<string>(), down: false, asked: [] as string[] }));
vi.mock("@/lib/server/auth/audit", async (importOriginal) => {
  const { DatabaseError } = await import("@/lib/server/db");
  return {
    ...(await importOriginal<object>()),
    licenceNumberRetired: async (chamber: string, number: string) => {
      audit.asked.push(`${chamber}:${number}`);
      if (audit.down) throw new DatabaseError("The app's database cannot be reached");
      return audit.retired.has(`${chamber}:${number}`);
    },
  };
});

const service = await import("@/lib/server/service");
const { StateFileError } = await import("@/lib/server/state");
const { ConfigError, serverConfig } = await import("@/lib/config");

const shared = globalThis as unknown as { __licencaProfiles?: Map<string, unknown>; __licencaIssuerTails?: Map<string, unknown> };
let dir = "";
const stateFile = () => path.join(dir, "data", "state.json");

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "licenca-service-"));
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  for (const name of ["CHAIN_ID", "REGISTRY_URL", "REGISTRY_URL_DOCTORS", "ISSUER_WALLET_ADDRESS", "ISSUER_WALLET_ADDRESS_DOCTORS", "CHAIN_RPC_URL"])
    vi.stubEnv(name, "");
  const chain = new FakeChain();
  world = { chain, nurses: new FakeRegistry(chain, ISSUER_WALLET), doctors: new FakeRegistry(chain, DOCTORS_WALLET) };
  shared.__licencaProfiles?.clear();
  shared.__licencaIssuerTails?.clear();
  service.clearCaches();
  audit.retired.clear();
  audit.down = false;
  audit.asked.length = 0;
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(dir, { recursive: true, force: true });
});

let serial = 100000;
const nurse = (licenceNumber = `OIK-${serial++}`) => ({
  issuer: "oik" as const, licenceNumber, holderName: "Arbër Hoxha", profession: "nurse" as const, validFrom: "2026-01-01", validUntil: "2030-12-31",
});
const doctor = (licenceNumber = `OMK-${serial++}`) => ({
  issuer: "omk" as const, licenceNumber, holderName: "Dafina Krasniqi", profession: "doctor" as const, validFrom: "2026-01-01", validUntil: "2030-12-31",
});

describe("withdrawal notices are looked for only in the licence's own chamber's Registry", () => {
  it("the doctors' Registry down: a nurses' licence still reads, verifies, and its notice is still found", async () => {
    const plain = await service.issueLicence(nurse());
    const withdrawn = await service.issueLicence(nurse());
    await service.withdrawLicence(withdrawn.id, "court_order");
    service.clearCaches();
    world.doctors.down = true;
    world.doctors.calls.find = 0;

    expect(await service.findWithdrawal(plain.id)).toBeNull();
    const found = await service.findWithdrawal(withdrawn.id);
    expect(found?.issuer).toBe("oik");
    expect(found?.evidence.proof.match).toBe(true);
    expect((await service.verifyOnServer(plain.id)).verdict).toBe("valid");
    expect((await service.verifyOnServer(withdrawn.id)).verdict).toBe("withdrawn");
    expect(world.doctors.calls.find).toBe(0); // never asked
  });

  it("the record's own Registry down: the lookup fails (never answers 'no notice')", async () => {
    const licence = await service.issueLicence(doctor());
    service.clearCaches();
    world.doctors.down = true;
    await expect(service.findWithdrawal(licence.id)).rejects.toBeInstanceOf(RegistryError);
    expect((await service.verifyOnServer(licence.id)).verdict).toBe("unverifiable");
  });

  it("a notice of the other chamber never hides a licence, wherever it is stored", async () => {
    const licence = await service.issueLicence(nurse());
    await service.ensureProfile("omk");
    // The doctors' wallet anchors a perfect-looking notice naming the nurses' licence, in the
    // doctors' Registry and (a lying store) a copy in the nurses' Registry.
    const { rootId } = await service.ensureProfile("omk");
    const forged = { "@context": rootId, "@type": "LicenceWithdrawal", licence: licence.id, date: "2026-11-25", category: "court_order" };
    const tar = await world.doctors.client("http://localhost:8081").create(forged);
    world.nurses.store.set(tar.id, [forged]);
    service.clearCaches();
    expect(await service.findWithdrawal(licence.id)).toBeNull();
    expect((await service.verifyOnServer(licence.id)).verdict).toBe("valid");
  });

  it("an id neither chamber's wallet deployed asks no Registry at all", async () => {
    await service.issueLicence(nurse());
    world.nurses.calls.find = 0;
    world.doctors.calls.find = 0;
    expect(await service.findWithdrawal(`urn:tar:eip155.31337:${"de".repeat(20)}`)).toBeNull();
    expect(world.nurses.calls.find + world.doctors.calls.find).toBe(0);
  });
});

describe("the duplicate check reads the Registry, not the cached list", () => {
  it("a number written since the list was cached (another process, another module copy) is refused", async () => {
    const first = await service.issueLicence(nurse());
    expect(await service.listLicences("oik")).toHaveLength(1); // cached now
    // Another writer adds a licence directly (the cache here cannot know).
    const other = { ...first.data, licenceNumber: "OIK-999999" };
    await world.nurses.client("http://localhost:8080").create(other);
    expect(await service.listLicences("oik")).toHaveLength(1); // still the cached answer
    await expect(service.issueLicence(nurse("OIK-999999"))).rejects.toBeInstanceOf(service.DuplicateLicenceError);
    await expect(service.issueLicence(nurse(first.data.licenceNumber))).rejects.toBeInstanceOf(service.DuplicateLicenceError);
  });

  it("two issues of the same number at once: exactly one is written", async () => {
    await service.ensureProfile("oik");
    const results = await Promise.allSettled([service.issueLicence(nurse("OIK-555555")), service.issueLicence(nurse("OIK-555555"))]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(service.DuplicateLicenceError);
  });

  it("a list rebuild that started before a write never puts its stale answer back", async () => {
    await service.ensureProfile("oik");
    let open!: () => void;
    world.nurses.findGate = new Promise<void>((r) => { open = r; });
    const slow = service.listLicences("oik"); // started: sees no licence
    await new Promise((r) => setTimeout(r, 5));
    world.nurses.findGate = null;
    await service.issueLicence(nurse()); // its duplicate check's find is not gated; the write invalidates the list
    open();
    expect(await slow).toHaveLength(0); // the slow rebuild's own caller gets what it read
    expect(await service.listLicences("oik")).toHaveLength(1); // but it was not cached
  });

  it("concurrent list requests share one rebuild", async () => {
    await service.issueLicence(nurse());
    service.clearCaches();
    world.nurses.calls.find = 0;
    await Promise.all(Array.from({ length: 10 }, () => service.findByLicenceNumber("OIK-000001")));
    expect(world.nurses.calls.find).toBe(2); // one for the licences, one for the notices
  });
});

describe("a withdrawn licence's number is never issued again", () => {
  it("after withdrawal and erasure the Registry no longer shows the number; the audit log's retired list still refuses it", async () => {
    const first = await service.issueLicence(nurse("OIK-424242"));
    const notice = await service.withdrawLicence(first.id, "court_order");
    // `npm run erase`: every stored version of the licence becomes a tombstone.
    const key = [...world.nurses.store.keys()].find((k) => sameTar(k, first.id)) as string;
    world.nurses.store.set(key, world.nurses.store.get(key)!.map(() => ({ withdrawn: notice.id })));
    service.clearCaches();
    expect(await service.findByLicenceNumber("OIK-424242")).toBeNull(); // the Registry alone would allow it again

    audit.retired.add("oik:OIK-424242"); // what withdrawAs / an approved withdrawal wrote to the log
    const creates = world.nurses.calls.create;
    await expect(service.issueLicence(nurse("OIK-424242"))).rejects.toBeInstanceOf(service.DuplicateLicenceError);
    expect(world.nurses.calls.create).toBe(creates);
    expect(audit.asked).toContain("oik:OIK-424242");
    // Another number is fine.
    expect((await service.issueLicence(nurse("OIK-424243"))).data.licenceNumber).toBe("OIK-424243");
  });

  it("the database cannot be read: issuing fails closed with the database error, nothing written", async () => {
    await service.ensureProfile("omk");
    const creates = world.doctors.calls.create;
    audit.down = true;
    await expect(service.issueLicence(doctor())).rejects.toMatchObject({ name: "DatabaseError" });
    expect(world.doctors.calls.create).toBe(creates);
  });
});

describe("a lost or corrupt data/state.json never registers a second profile", () => {
  it("lost: the chamber's profile is recovered from its Registry; old licences stay trusted", async () => {
    const first = await service.issueLicence(nurse());
    const ids = JSON.parse(await fs.readFile(stateFile(), "utf8"))["31337"].oik;
    const creates = world.nurses.calls.create;
    await fs.rm(stateFile());
    shared.__licencaProfiles?.clear();

    const second = await service.issueLicence(nurse());
    expect(world.nurses.calls.create).toBe(creates + 1); // only the new licence
    expect(JSON.parse(await fs.readFile(stateFile(), "utf8"))["31337"].oik).toEqual(ids);
    expect(second.data["@context"]).toBe(first.data["@context"]);
    expect((await service.verifyOnServer(first.id)).verdict).toBe("valid");
  });

  it("corrupt: issuing stops with StateFileError and nothing is written", async () => {
    await service.issueLicence(nurse());
    await fs.writeFile(stateFile(), '{"31337": {"oik": ');
    shared.__licencaProfiles?.clear();
    const creates = world.nurses.calls.create;
    await expect(service.issueLicence(nurse())).rejects.toBeInstanceOf(StateFileError);
    expect(world.nurses.calls.create).toBe(creates);
    expect(await fs.readFile(stateFile(), "utf8")).toBe('{"31337": {"oik": ');
  });

  it("several profiles of the chamber in its Registry and no state: refused, the operator chooses", async () => {
    await service.ensureProfile("oik");
    await fs.rm(stateFile());
    shared.__licencaProfiles?.clear();
    // A second profile (as the old bug would have registered), via recovery being impossible: register directly.
    const { buildLicenceProfile, rootAssetSchema } = await import("@/lib/licence/profile");
    const client = world.nurses.client("http://localhost:8080");
    const root = await client.create(rootAssetSchema);
    await client.create(buildLicenceProfile("oik", root.id, 31337, ISSUER_WALLET, "2026-11-25T00:00:00Z"));
    const creates = world.nurses.calls.create;
    await expect(service.ensureProfile("oik")).rejects.toBeInstanceOf(service.ProfileSetupError);
    expect(world.nurses.calls.create).toBe(creates);
  });

  it("a chain that cannot be read while checking the stored profile: the error is thrown, nothing registered", async () => {
    const { ChainError } = await import("@/lib/registry/chain");
    await service.ensureProfile("oik");
    const creates = world.nurses.calls.create;
    for (const failure of ["unexpected", "rpc_unreachable"] as const) {
      shared.__licencaProfiles?.clear();
      world.chain.fail.checksum = new ChainError(failure, "busy");
      await expect(service.ensureProfile("oik")).rejects.toMatchObject({ name: "ChainError", failure });
      expect(world.nurses.calls.create).toBe(creates);
    }
  });

  it("state.json lost and the chain unreadable during recovery: thrown, no new profile registered", async () => {
    const { ChainError } = await import("@/lib/registry/chain");
    await service.ensureProfile("oik");
    await fs.rm(stateFile());
    shared.__licencaProfiles?.clear();
    const creates = world.nurses.calls.create;
    world.chain.fail.state = new ChainError("unexpected", "busy");
    await expect(service.ensureProfile("oik")).rejects.toMatchObject({ name: "ChainError" });
    expect(world.nurses.calls.create).toBe(creates);
  });

  it("state.json names a profile the node does not show (a lagging node, getCode 0x): ProfileSetupError, no second profile", async () => {
    const { profileId } = await service.ensureProfile("oik");
    shared.__licencaProfiles?.clear();
    const saved = world.chain.contracts.get(parseTarId(profileId).contract)!;
    world.chain.contracts.delete(parseTarId(profileId).contract);
    const creates = world.nurses.calls.create;
    await expect(service.ensureProfile("oik")).rejects.toBeInstanceOf(service.ProfileSetupError);
    expect(world.nurses.calls.create).toBe(creates);
    // The node catches up: the same profile is used again.
    world.chain.contracts.set(parseTarId(profileId).contract, saved);
    expect((await service.ensureProfile("oik")).profileId).toBe(profileId);
  });

  it("state.json names a profile its Registry does not hold (404): ProfileSetupError, no second profile", async () => {
    const { profileId } = await service.ensureProfile("oik");
    shared.__licencaProfiles?.clear();
    world.nurses.store.clear();
    const creates = world.nurses.calls.create;
    await expect(service.ensureProfile("oik")).rejects.toBeInstanceOf(service.ProfileSetupError);
    expect(world.nurses.calls.create).toBe(creates);
    expect(JSON.parse(await fs.readFile(stateFile(), "utf8"))["31337"].oik.profileId).toBe(profileId);
  });

  it("a profile look-alike from another wallet is not recovered; a fresh chamber still gets its first profile", async () => {
    const impostor = new FakeRegistry(world.chain, OTHER_WALLET);
    const { buildLicenceProfile, rootAssetSchema } = await import("@/lib/licence/profile");
    const root = await impostor.client("x").create(rootAssetSchema);
    const profile = buildLicenceProfile("oik", root.id, 31337, ISSUER_WALLET, "2026-11-25T00:00:00Z");
    const fake = await impostor.client("x").create(profile);
    world.nurses.store.set(fake.id, [profile]); // planted in the chamber's store
    const state = await service.ensureProfile("oik");
    expect(sameTar(state.profileId, fake.id)).toBe(false);
    expect(parseTarId(state.profileId).contract).toBe(getContractAddress({ from: ISSUER_WALLET, nonce: BigInt(51) }).toLowerCase());
  });
});

describe("bounded caches", () => {
  it("the withdrawal cache never holds more than its cap, however many ids are asked about", async () => {
    await service.ensureProfile("oik");
    const many = service.WITHDRAWAL_CACHE_MAX + 300;
    for (let i = 0; i < many; i += 1) await service.findWithdrawal(`urn:tar:eip155.31337:${i.toString(16).padStart(40, "0")}`);
    expect(service.withdrawalCacheSize()).toBeLessThanOrEqual(service.WITHDRAWAL_CACHE_MAX);
  });

  it("the public lookup does not read every withdrawn licence's versions (no erasure check)", async () => {
    const licence = await service.issueLicence(nurse());
    await service.withdrawLicence(licence.id, "chamber_decision");
    service.clearCaches();
    const spy = vi.spyOn(world.chain, "state");
    const found = await service.findByLicenceNumber(licence.data.licenceNumber);
    expect(found?.withdrawal?.category).toBe("chamber_decision");
    const stateCalls = spy.mock.calls.map(([c]) => c.toLowerCase());
    expect(stateCalls).not.toContain(parseTarId(licence.id).contract); // erasureState reads the licence's contract
    // The office list still reports it.
    expect((await service.listWithdrawals("oik"))[0]).toMatchObject({ licence: licence.id, erased: false });
  });
});

describe("the anchoring wallet and the configuration", () => {
  it("a Registry that signs with another wallet than configured: WrongWalletError, distinct from not_confirmed", async () => {
    world.nurses.wallet = OTHER_WALLET;
    await expect(service.issueLicence(nurse())).rejects.toBeInstanceOf(service.WrongWalletError);
  });

  it("owner() naming the configured wallet is not enough: the address must come from its deployments", async () => {
    await service.ensureProfile("oik");
    world.nurses.wallet = OTHER_WALLET;
    world.nurses.owner = ISSUER_WALLET;
    await expect(service.issueLicence(nurse())).rejects.toBeInstanceOf(service.WrongWalletError);
  });

  it("the health check's wallet test: true when the profile is the configured wallet's, false when not", async () => {
    await service.ensureProfile("oik");
    expect((await service.walletChecks()).oik).toBe(true);
    expect((await service.walletChecks()).omk).toBeNull();
    vi.stubEnv("ISSUER_WALLET_ADDRESS", OTHER_WALLET);
    expect((await service.walletChecks()).oik).toBe(false);
  });

  it("on a chain other than the local one, missing wallet addresses are a ConfigError, not a silent default", () => {
    vi.stubEnv("CHAIN_ID", "127823");
    // The database setting is required off the local chain too, and is checked first.
    expect(() => serverConfig()).toThrow(/DATABASE_URL/);
    vi.stubEnv("DATABASE_URL", "postgres://licenca:example@db.example:5432/licenca");
    expect(() => serverConfig()).toThrow(ConfigError);
    expect(() => serverConfig()).toThrow(/ISSUER_WALLET_ADDRESS/);
    vi.stubEnv("ISSUER_WALLET_ADDRESS", "0x1111111111111111111111111111111111111111");
    expect(() => serverConfig()).toThrow(/ISSUER_WALLET_ADDRESS_DOCTORS/);
    vi.stubEnv("ISSUER_WALLET_ADDRESS_DOCTORS", "0x2222222222222222222222222222222222222222");
    expect(serverConfig().issuers.omk.wallet).toBe("0x2222222222222222222222222222222222222222");
    vi.stubEnv("ISSUER_WALLET_ADDRESS_DOCTORS", "not-an-address");
    expect(() => serverConfig()).toThrow(ConfigError);
    vi.stubEnv("CHAIN_ID", "31337");
    vi.stubEnv("ISSUER_WALLET_ADDRESS", "");
    vi.stubEnv("ISSUER_WALLET_ADDRESS_DOCTORS", "");
    expect(serverConfig().issuers.oik.wallet).toBe(ISSUER_WALLET); // the local chain keeps its defaults
  });
});
