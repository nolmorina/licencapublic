/**
 * Holder key records on the server (src/lib/server/holder-key-service.ts) against in-memory
 * Registries and an in-memory chain (the harness of service.test.ts): the office's letter write
 * (create, replacement version, cancellation, refusals), the public key lookup, and the public key
 * HANDOVER from a letter's key to a phone's key with every refusal: wrong signature, replay of an
 * older version, already handed over, letter older than 30 days, withdrawn licence, malformed key,
 * rate limits, and two handovers racing (exactly one wins). Nothing touches a real Registry.
 */
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getContractAddress } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalize, digestPayload } from "@/lib/registry/canonical";
import type { RegistryClient, TarVersion } from "@/lib/registry/client";
import { RegistryError } from "@/lib/registry/errors";
import { parseTarId, sameTar, type Address } from "@/lib/registry/tar-id";
import { handoverMessage, toBase64Url, verifyHolderKey } from "@/lib/licence/holder-key";
import { FakeChain, DOCTORS_WALLET, ISSUER_WALLET } from "../helpers/fakes";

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

// The handover route writes an audit entry; a unit test must never reach the app's real database.
// Issuing asks the audit log for retired numbers; here none is retired.
vi.mock("@/lib/server/auth/audit", async (importOriginal) => ({ ...(await importOriginal<object>()), auditQuietly: async () => undefined, licenceNumberRetired: async () => false }));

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

const service = await import("@/lib/server/service");
const keys = await import("@/lib/server/holder-key-service");

const shared = globalThis as unknown as { __licencaProfiles?: Map<string, unknown>; __licencaIssuerTails?: Map<string, unknown> };
let dir = "";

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
  keys.clearHolderKeyCache();
  keys.clearHandoverLimits();
  keys.clearHandoverGate();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(dir, { recursive: true, force: true });
});

let serial = 300000;
const nurse = (licenceNumber = `OIK-${serial++}`) => ({
  issuer: "oik" as const, licenceNumber, holderName: "Arbër Hoxha", profession: "nurse" as const, validFrom: "2026-01-01", validUntil: "2030-12-31",
});

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { priv: privateKey, pub: toBase64Url(new Uint8Array(publicKey.export({ format: "der", type: "spki" }).subarray(-65))) };
}
const signWith = (key: KeyObject, text: string) =>
  toBase64Url(new Uint8Array(sign("sha256", Buffer.from(text, "utf8"), { key, dsaEncoding: "ieee-p1363" })));

/** A licence with a letter: returns the licence id, the letter key and the key record's id. */
async function withLetter() {
  const licence = await service.issueLicence(nurse());
  const letter = keyPair();
  const record = await keys.registerHolderKey(licence.id, letter.pub);
  return { licence, letter, record };
}

function handover(licenceId: string, letter: { priv: KeyObject }, version: number, phone = keyPair()) {
  return { phone, input: { version, publicKey: phone.pub, signature: signWith(letter.priv, handoverMessage(licenceId, version, phone.pub)) } };
}

describe("the office writes letters", () => {
  it("the first letter creates the record (stage letter); the next one is a new version of it", async () => {
    const { licence, letter, record } = await withLetter();
    expect(record.version).toBe(1);
    expect(record.data).toMatchObject({ "@type": "LicenceHolderKey", licence: licence.id, publicKey: letter.pub, stage: "letter", algorithm: "ES256" });
    const second = keyPair();
    const again = await keys.registerHolderKey(licence.id, second.pub);
    expect(again.id).toBe(record.id);
    expect(again.version).toBe(2);
    const found = await keys.findHolderKey(licence.id);
    expect(found?.evidence.publicKey).toBe(second.pub);
    expect(found?.evidence.proof.version).toBe(2);
    expect(world.nurses.calls.create).toBeGreaterThan(0);
  });

  it("cancelling writes a version with no key; cancelling without a key is refused, nothing written", async () => {
    const licence = await service.issueLicence(nurse());
    await expect(keys.registerHolderKey(licence.id, null)).rejects.toBeInstanceOf(keys.NoHolderKeyError);
    await keys.registerHolderKey(licence.id, keyPair().pub);
    const cancelled = await keys.registerHolderKey(licence.id, null);
    expect(cancelled.data).toMatchObject({ publicKey: null, stage: "cancelled" });
    expect((await keys.findHolderKey(licence.id))?.evidence.stage).toBe("cancelled");
  });

  it("a withdrawn licence gets no letter", async () => {
    const licence = await service.issueLicence(nurse());
    await service.withdrawLicence(licence.id, "court_order");
    await expect(keys.registerHolderKey(licence.id, keyPair().pub)).rejects.toBeInstanceOf(service.WithdrawnError);
  });

  it("a record of the chamber whose stored copy no longer verifies blocks a second record", async () => {
    const { licence, record } = await withLetter();
    (world.nurses.store.get(record.id) as Record<string, unknown>[])[0].date = "2020-01-01"; // the store lies
    keys.clearHolderKeyCache();
    expect(await keys.findHolderKey(licence.id)).toBeNull();
    await expect(keys.registerHolderKey(licence.id, keyPair().pub)).rejects.toBeInstanceOf(service.StoredRecordMismatchError);
  });

  it("a key record of the OTHER chamber naming the licence is never found", async () => {
    const licence = await service.issueLicence(nurse());
    const { rootId } = await service.ensureProfile("omk");
    const forged = { "@context": rootId, "@type": "LicenceHolderKey", licence: licence.id, algorithm: "ES256", publicKey: keyPair().pub, stage: "phone", date: "2026-11-25" };
    const tar = await world.doctors.client("http://localhost:8081").create(forged);
    world.nurses.store.set(tar.id, [forged]);
    keys.clearHolderKeyCache();
    expect(await keys.findHolderKey(licence.id)).toBeNull();
  });

  it("the record verifies with the browser's verifier too", async () => {
    const { licence, record } = await withLetter();
    const trust = (await service.trustedIssuers()).find((t) => t.id === "oik")!;
    const evidence = await verifyHolderKey({ id: record.id, version: 1, data: record.data, checksum: record.checksum }, licence.id, trust, { chain: world.chain, chainId: 31337 });
    expect(evidence?.stage).toBe("letter");
  });
});

describe("the public key handover", () => {
  it("genuine: version 2 is the phone's key, and the letter's key is dead", async () => {
    const { licence, letter } = await withLetter();
    const { phone, input } = handover(licence.id, letter, 1);
    const done = await keys.handOverHolderKey(licence.id, input);
    expect(done.version).toBe(2);
    expect(done.data).toMatchObject({ stage: "phone", publicKey: phone.pub });
    const found = await keys.findHolderKey(licence.id, { fresh: true });
    expect(found?.evidence).toMatchObject({ stage: "phone", publicKey: phone.pub });
    // The same letter again (a photograph of it), for the now current version: refused.
    const thief = handover(licence.id, letter, 2);
    await expect(keys.handOverHolderKey(licence.id, thief.input)).rejects.toMatchObject({ why: "not_letter" });
  });

  it("a wrong signature is refused and nothing is written", async () => {
    const { licence } = await withLetter();
    const before = world.nurses.calls.update;
    const { input } = handover(licence.id, keyPair(), 1);
    await expect(keys.handOverHolderKey(licence.id, input)).rejects.toMatchObject({ why: "bad_signature" });
    expect(world.nurses.calls.update).toBe(before);
  });

  it("a signature for another licence id spelling is refused", async () => {
    const { licence, letter } = await withLetter();
    const other = `urn:tar:eip155.31337:0x${parseTarId(licence.id).contract.slice(2)}`;
    const { input } = handover(other, letter, 1);
    await expect(keys.handOverHolderKey(licence.id, input)).rejects.toMatchObject({ why: "bad_signature" });
  });

  it("a handover signed for an older version (replay) is refused", async () => {
    const { licence, letter } = await withLetter();
    const old = handover(licence.id, letter, 1);
    const newLetter = keyPair();
    await keys.registerHolderKey(licence.id, newLetter.pub); // version 2: a new letter
    await expect(keys.handOverHolderKey(licence.id, old.input)).rejects.toMatchObject({ why: "stale_version" });
    // Re-signed by the OLD letter for the current version: the key is not the current one.
    await expect(keys.handOverHolderKey(licence.id, handover(licence.id, letter, 2).input)).rejects.toMatchObject({ why: "bad_signature" });
    // The new letter works.
    expect((await keys.handOverHolderKey(licence.id, handover(licence.id, newLetter, 2).input)).version).toBe(3);
  });

  it("a letter older than 30 days is refused; on day 30 it still works", async () => {
    const { licence, letter, record } = await withLetter();
    const registered = new Date(`${record.data.date}T12:00:00+01:00`);
    const day = (n: number) => () => new Date(registered.getTime() + n * 86_400_000);
    await expect(keys.handOverHolderKey(licence.id, handover(licence.id, letter, 1).input, undefined, day(31))).rejects.toMatchObject({ why: "letter_expired" });
    expect((await keys.handOverHolderKey(licence.id, handover(licence.id, letter, 1).input, undefined, day(30))).version).toBe(2);
  });

  it("a withdrawn licence's key is not handed over", async () => {
    const { licence, letter } = await withLetter();
    await service.withdrawLicence(licence.id, "court_order");
    await expect(keys.handOverHolderKey(licence.id, handover(licence.id, letter, 1).input)).rejects.toBeInstanceOf(service.WithdrawnError);
  });

  it("a malformed or off-curve new key is refused; so is the letter's own key", async () => {
    const { licence, letter } = await withLetter();
    const off = toBase64Url(new Uint8Array([4, ...new Array(64).fill(7)]));
    const signed = (pub: string) => ({ version: 1, publicKey: pub, signature: signWith(letter.priv, handoverMessage(licence.id, 1, pub)) });
    await expect(keys.handOverHolderKey(licence.id, signed(off))).rejects.toMatchObject({ why: "bad_key" });
    await expect(keys.handOverHolderKey(licence.id, signed(letter.pub))).rejects.toMatchObject({ why: "same_key" });
  });

  it("a licence without a key record: refused", async () => {
    const licence = await service.issueLicence(nurse());
    await expect(keys.handOverHolderKey(licence.id, handover(licence.id, keyPair(), 1).input)).rejects.toMatchObject({ why: "no_key" });
  });

  it("two handovers racing: exactly one wins, the other is refused as stale", async () => {
    const { licence, letter } = await withLetter();
    const results = await Promise.allSettled([
      keys.handOverHolderKey(licence.id, handover(licence.id, letter, 1).input),
      keys.handOverHolderKey(licence.id, handover(licence.id, letter, 1).input),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(keys.HandoverRefusedError);
    expect(["stale_version", "not_letter"]).toContain(refused.reason.why);
    const contract = world.chain.contracts.get(parseTarId((await keys.findHolderKey(licence.id, { fresh: true }))!.record.id).contract)!;
    expect(contract.checksums).toHaveLength(2);
  });

  it("a handover racing an office letter: the loser is refused, never both", async () => {
    const { licence, letter } = await withLetter();
    const results = await Promise.allSettled([
      keys.registerHolderKey(licence.id, keyPair().pub),
      keys.handOverHolderKey(licence.id, handover(licence.id, letter, 1).input),
    ]);
    // The office's letter is queued first, so it is version 2 and the handover (signed for 1) is stale.
    expect(results[0].status).toBe("fulfilled");
    expect((results[1] as PromiseRejectedResult).reason?.why).toBe("stale_version");
  });

  it("rate limits: 5 attempts per licence and 20 per client in 15 minutes", () => {
    const at = 1_000_000;
    for (let i = 0; i < 5; i += 1) keys.limitLicence(`urn:tar:eip155.31337:${"11".repeat(20)}`, at + i);
    expect(() => keys.limitLicence(`urn:tar:eip155.31337:0x${"11".repeat(20)}`, at + 10)).toThrow(keys.HandoverRateLimitedError);
    for (let i = 0; i < 20; i += 1) keys.limitClient("client-c", at + i);
    expect(() => keys.limitClient("client-c", at + 30)).toThrow(keys.HandoverRateLimitedError);
    expect(() => keys.limitClient("client-d", at + 30)).not.toThrow();
    // After the window it works again.
    expect(() => keys.limitClient("client-c", at + 15 * 60_000 + 30)).not.toThrow();
  });
});

describe("the letter-signature gate (handOverThroughGate)", () => {
  const client = () => `client-${Math.random()}`; // the per-client limit is a courtesy; every junk call here comes from a "new" client

  it("junk signatures never use up the licence's attempts, never enter the write unit, and the holder still gets through", async () => {
    const { licence, letter } = await withLetter();
    const updates = world.nurses.calls.update;
    const finds = world.nurses.calls.find;
    for (let i = 0; i < 50; i += 1)
      await expect(keys.handOverThroughGate(licence.id, handover(licence.id, keyPair(), 1).input, client())).rejects.toMatchObject({ why: "bad_signature" });
    expect(world.nurses.calls.update).toBe(updates);
    // One verified read filled the gate; the 50 refusals cost no further Registry reads.
    expect(world.nurses.calls.find - finds).toBeLessThanOrEqual(3);
    const done = await keys.handOverThroughGate(licence.id, handover(licence.id, letter, 1).input, client());
    expect(done.version).toBe(2);
    expect(done.data).toMatchObject({ stage: "phone" });
  });

  it("a signature by the letter key DOES count: after five signed attempts the licence is limited", async () => {
    const { licence, letter } = await withLetter();
    // Signed by the letter, refused inside the unit (the new key is the letter's own): each counts.
    const sameKey = { version: 1, publicKey: letter.pub, signature: signWith(letter.priv, handoverMessage(licence.id, 1, letter.pub)) };
    for (let i = 0; i < 5; i += 1) await expect(keys.handOverThroughGate(licence.id, sameKey, client())).rejects.toMatchObject({ why: "same_key" });
    await expect(keys.handOverThroughGate(licence.id, handover(licence.id, letter, 1).input, client())).rejects.toBeInstanceOf(keys.HandoverRateLimitedError);
  });

  it("no letter, a used letter, an expired letter: refused at the gate with the same refusal, nothing written", async () => {
    const { licence, letter, record } = await withLetter();
    const plain = await service.issueLicence(nurse());
    await expect(keys.handOverThroughGate(plain.id, handover(plain.id, keyPair(), 1).input, client())).rejects.toBeInstanceOf(keys.HandoverRefusedError);
    const registered = new Date(`${record.data.date}T12:00:00+01:00`);
    await expect(keys.handOverThroughGate(licence.id, handover(licence.id, letter, 1).input, client(), () => new Date(registered.getTime() + 31 * 86_400_000)))
      .rejects.toBeInstanceOf(keys.HandoverRefusedError);
    keys.clearHandoverGate();
    await keys.handOverThroughGate(licence.id, handover(licence.id, letter, 1).input, client());
    const updates = world.nurses.calls.update;
    // The letter again after the handover (the gate was dropped and re-reads stage "phone").
    await expect(keys.handOverThroughGate(licence.id, handover(licence.id, letter, 2).input, client())).rejects.toBeInstanceOf(keys.HandoverRefusedError);
    expect(world.nurses.calls.update).toBe(updates);
  });

  it("a new office letter replaces the gate's key at once", async () => {
    const { licence, letter } = await withLetter();
    await expect(keys.handOverThroughGate(licence.id, handover(licence.id, keyPair(), 1).input, client())).rejects.toMatchObject({ why: "bad_signature" }); // gate filled
    const second = keyPair();
    await keys.registerHolderKey(licence.id, second.pub);
    await expect(keys.handOverThroughGate(licence.id, handover(licence.id, letter, 2).input, client())).rejects.toMatchObject({ why: "bad_signature" });
    expect((await keys.handOverThroughGate(licence.id, handover(licence.id, second, 2).input, client())).version).toBe(3);
  });

  it("cache misses are bounded by a global ceiling on verified reads (ids a chamber's wallet deployed)", async () => {
    await service.issueLicence(nurse());
    // Contracts the nurses' wallet deployed (by nonce): they pass the free arithmetic check, so each
    // first look costs one verified read from the budget.
    const used = world.chain.transactions.get(ISSUER_WALLET) ?? 0;
    world.chain.transactions.set(ISSUER_WALLET, used + keys.GATE_READS.max + 1);
    service.clearCaches();
    const ids = Array.from({ length: keys.GATE_READS.max + 1 }, (_, i) =>
      `urn:tar:eip155.31337:${getContractAddress({ from: ISSUER_WALLET, nonce: BigInt(used + i) }).slice(2).toLowerCase()}`);
    const at = new Date("2026-11-25T10:00:00Z");
    for (const id of ids.slice(0, -1))
      await expect(keys.handOverThroughGate(id, handover(id, keyPair(), 1).input, client(), () => at)).rejects.toBeInstanceOf(keys.HandoverRefusedError);
    await expect(keys.handOverThroughGate(ids.at(-1)!, handover(ids.at(-1)!, keyPair(), 1).input, client(), () => at)).rejects.toBeInstanceOf(keys.HandoverRateLimitedError);
    // A licence already in the gate is not affected by the ceiling.
    await expect(keys.handOverThroughGate(ids[0], handover(ids[0], keyPair(), 1).input, client(), () => at)).rejects.toBeInstanceOf(keys.HandoverRefusedError);
  });

  it("ids no chamber deployed cost nothing: a flood of them never reads a Registry nor locks real holders out", async () => {
    const { licence, letter } = await withLetter();
    const finds = world.nurses.calls.find + world.doctors.calls.find;
    const contract = parseTarId(licence.id).contract.slice(2);
    const at = new Date();
    // Well-formed ids next to a real one, each from a "new" client (a forged X-Forwarded-For): far more than the ceiling.
    for (let i = 1; i <= keys.GATE_READS.max * 3; i += 1) {
      const id = `urn:tar:eip155.31337:${(BigInt(`0x${contract}`) + BigInt(i)).toString(16).padStart(40, "0").slice(-40)}`;
      await expect(keys.handOverThroughGate(id, handover(id, keyPair(), 1).input, client(), () => at)).rejects.toMatchObject({ why: "no_key" });
    }
    // Another chain's id is refused the same way, for free.
    const foreign = `urn:tar:eip155.1:${contract}`;
    await expect(keys.handOverThroughGate(foreign, handover(foreign, keyPair(), 1).input, client(), () => at)).rejects.toBeInstanceOf(keys.HandoverRefusedError);
    expect(world.nurses.calls.find + world.doctors.calls.find).toBe(finds);
    // The real holder still gets through.
    expect((await keys.handOverThroughGate(licence.id, handover(licence.id, letter, 1).input, client(), () => at)).version).toBe(2);
  });
});

describe("the handover route", () => {
  const route = () => import("@/app/api/tar/[id]/holder-key/handover/route");
  const post = async (id: string, body: unknown, ip = "10.0.0.1") => (await route()).POST(
    new Request(`http://localhost:3000/api/tar/${id}/holder-key/handover`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { "x-forwarded-for": ip } }),
    { params: Promise.resolve({ id }) },
  );

  it("200 with the key; then the same letter is 403 handover_refused, saying nothing more", async () => {
    const { licence, letter } = await withLetter();
    const res = await post(licence.id, handover(licence.id, letter, 1).input);
    expect(res.status).toBe(200);
    expect((await res.json()).key.data.stage).toBe("phone");
    const again = await post(licence.id, handover(licence.id, letter, 2).input);
    expect(again.status).toBe(403);
    expect(await again.json()).toEqual({ error: "handover_refused" });
    expect(again.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("400 for a bad shape or an extra field; 413 for a huge body (also without Content-Length); 404 for a bad id", async () => {
    const { licence, letter } = await withLetter();
    const good = handover(licence.id, letter, 1).input;
    for (const body of [{ ...good, extra: 1 }, { ...good, version: "1" }, { ...good, signature: good.signature.slice(1) }, "not json"])
      expect((await post(licence.id, body)).status).toBe(400);
    expect((await post(licence.id, "x".repeat(2000))).status).toBe(413);
    // A chunked body (no Content-Length) is read only up to the cap: the stream is never drained.
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new TextEncoder().encode("x".repeat(512)));
      },
    });
    const chunked = new Request(`http://localhost:3000/api/tar/${licence.id}/holder-key/handover`, { method: "POST", body: endless, duplex: "half" } as RequestInit);
    expect(chunked.headers.get("content-length")).toBeNull();
    expect((await (await route()).POST(chunked, { params: Promise.resolve({ id: licence.id }) })).status).toBe(413);
    expect(pulled).toBeLessThan(10);
    expect((await post("nope", good)).status).toBe(404);
  });

  it("junk signatures are 403 and never lock the holder out; signed attempts are limited at five, with Retry-After", async () => {
    const { licence, letter } = await withLetter();
    const bad = handover(licence.id, keyPair(), 1).input;
    for (let i = 0; i < 12; i += 1) expect((await post(licence.id, bad, `10.0.1.${i}`)).status).toBe(403);
    const sameKey = { version: 1, publicKey: letter.pub, signature: signWith(letter.priv, handoverMessage(licence.id, 1, letter.pub)) };
    for (let i = 0; i < 5; i += 1) expect((await post(licence.id, sameKey, `10.0.3.${i}`)).status).toBe(403);
    const limited = await post(licence.id, handover(licence.id, letter, 1).input, "10.0.2.1");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("the per-client limit is only a courtesy: 20 from one forwarded address, then 429", async () => {
    const { licence } = await withLetter();
    const bad = handover(licence.id, keyPair(), 1).input;
    for (let i = 0; i < 20; i += 1) expect((await post(licence.id, bad, "10.0.9.9")).status).toBe(403);
    expect((await post(licence.id, bad, "10.0.9.9")).status).toBe(429);
  });
});
