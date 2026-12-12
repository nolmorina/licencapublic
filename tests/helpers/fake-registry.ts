/**
 * An in-memory Registry for unit tests of the service layer: it deploys a contract per create from
 * ITS wallet on a FakeChain, as DCAP.Web does, and keeps every version. A copy of the class in
 * tests/unit/service.test.ts (kept there unchanged), shared here for the staff test files.
 */
import { getContractAddress } from "viem";
import { canonicalize, digestPayload } from "@/lib/registry/canonical";
import type { RegistryClient, TarVersion } from "@/lib/registry/client";
import { RegistryError } from "@/lib/registry/errors";
import { parseTarId, sameTar, type Address } from "@/lib/registry/tar-id";
import type { FakeChain } from "./fakes";

/** One in-memory Registry: it deploys a contract per create from ITS wallet, as DCAP.Web does. */
export class FakeRegistry {
  store = new Map<string, unknown[]>();
  down = false;
  calls = { create: 0, update: 0, find: 0, read: 0 };
  /** Delay for find, to hold a list rebuild open. */
  findGate: Promise<void> | null = null;
  /** Delay for update, to hold a write open inside its issuer's unit. */
  updateGate: Promise<void> | null = null;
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
        if (this.updateGate) await this.updateGate; // holds a write open (counted, not yet stored)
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
