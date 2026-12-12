/**
 * Fakes for the unit tests: an in-memory chain and an in-memory "Registry" that can be made to
 * lie. No network. The chain fake behaves like `createChainReader`: lower-case owner, versions
 * from 1, `no_such_version` for anything that is not an existing whole version number.
 */
import { buildLicenceProfile, rootAssetSchema } from "@/lib/licence/profile";
import { buildIssuedPayload, type LicencePayload } from "@/lib/licence/types";
import type { FetchedNotice, FetchedVersion, TrustedIssuer, VerifierDeps } from "@/lib/licence/verify";
import { digestPayload, type Hex } from "@/lib/registry/canonical";
import { ChainError, type ChainReader, type ContractState } from "@/lib/registry/chain";
import { getContractAddress } from "viem";
import { parseTarId, sameTar, type Address } from "@/lib/registry/tar-id";

export const CHAIN_ID = 31337;
/** The nurses' chamber (oik). */
export const ISSUER_WALLET = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266" as Address;
/** The doctors' chamber (omk): the local chain's second account. */
export const DOCTORS_WALLET = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8" as Address;
/** A wallet that is neither chamber's. */
export const OTHER_WALLET = "0x70997970c51812dc3a010c7e01a8b1f8d7b3c9a5" as Address;

const addr = (n: number) => n.toString(16).padStart(40, "0");
/** The address the issuer's wallet produces with its n-th transaction, as the Registry's deployments do. */
export const deployedByIssuer = (nonce: number) => getContractAddress({ from: ISSUER_WALLET, nonce: BigInt(nonce) }).slice(2).toLowerCase();
/** The address the doctors' wallet produces with its n-th transaction. */
export const deployedByDoctors = (nonce: number) => getContractAddress({ from: DOCTORS_WALLET, nonce: BigInt(nonce) }).slice(2).toLowerCase();
/** How many transactions the fake issuer wallet has sent. */
export const ISSUER_TRANSACTIONS = 50;
export const ROOT_ID = `urn:tar:eip155.${CHAIN_ID}:${deployedByIssuer(0)}`;
export const PROFILE_ID = `urn:tar:eip155.${CHAIN_ID}:${deployedByIssuer(1)}`;
export const LICENCE_ID = `urn:tar:eip155.${CHAIN_ID}:${deployedByIssuer(2)}`;
/** The doctors' chamber's own root schema, profile and one licence, in its own Registry. */
export const DOCTORS_ROOT_ID = `urn:tar:eip155.${CHAIN_ID}:${deployedByDoctors(0)}`;
export const DOCTORS_PROFILE_ID = `urn:tar:eip155.${CHAIN_ID}:${deployedByDoctors(1)}`;
export const MEDICAL_LICENCE_ID = `urn:tar:eip155.${CHAIN_ID}:${deployedByDoctors(2)}`;
export const UNKNOWN_ID = `urn:tar:eip155.${CHAIN_ID}:${addr(0xdead)}`;

/** A fixed "today" so that expiry tests do not depend on the clock. */
export const NOW = new Date("2026-11-24T12:00:00Z");

export interface FakeContract {
  owner: string;
  checksums: Hex[];
}

export class FakeChain implements ChainReader {
  readonly rpcUrl = "fake://chain";
  id = CHAIN_ID;
  contracts = new Map<string, FakeContract>();
  /** Set one to make that call throw. */
  fail: { chainId?: unknown; state?: unknown; checksum?: unknown } = {};
  calls = { chainId: 0, state: 0, checksum: 0 };
  transactions = new Map<string, number>([[ISSUER_WALLET, ISSUER_TRANSACTIONS], [DOCTORS_WALLET, ISSUER_TRANSACTIONS]]);

  async transactionCount(account: Address): Promise<number> {
    if (this.fail.state) throw this.fail.state;
    return this.transactions.get(account.toLowerCase()) ?? 0;
  }

  async chainId(): Promise<number> {
    this.calls.chainId += 1;
    if (this.fail.chainId) throw this.fail.chainId;
    return this.id;
  }

  async state(contract: Address): Promise<ContractState> {
    this.calls.state += 1;
    if (this.fail.state) throw this.fail.state;
    const c = this.contracts.get(contract.toLowerCase());
    if (!c) throw new ChainError("no_contract", "No contract at this address");
    return { totalVersions: c.checksums.length, owner: c.owner.toLowerCase() as Address };
  }

  async checksum(contract: Address, version: number): Promise<Hex> {
    this.calls.checksum += 1;
    if (this.fail.checksum) throw this.fail.checksum;
    if (!Number.isInteger(version) || version < 1) throw new ChainError("no_such_version", "Versions start at 1");
    const c = this.contracts.get(contract.toLowerCase());
    if (!c) throw new ChainError("no_contract", "No contract at this address");
    if (version > c.checksums.length) throw new ChainError("no_such_version", "The contract has no such version");
    return c.checksums[version - 1];
  }
}

export function licencePayload(over: Partial<LicencePayload> = {}): LicencePayload {
  return {
    ...buildIssuedPayload(PROFILE_ID, {
      issuer: "oik", licenceNumber: "OIK-700001", holderName: "Arbër Hoxha", profession: "nurse",
      validFrom: "2026-01-01", validUntil: "2030-12-31",
    }, new Date("2026-01-01T09:00:00Z")),
    ...over,
  };
}

/** A specialist doctor's licence (cardiology) under the doctors' profile. */
export function medicalPayload(over: Partial<LicencePayload> = {}): LicencePayload {
  return {
    ...buildIssuedPayload(DOCTORS_PROFILE_ID, {
      issuer: "omk", licenceNumber: "OMK-700001", holderName: "Dafina Krasniqi", profession: "specialist_doctor", specialty: "cardiology",
      validFrom: "2026-01-01", validUntil: "2030-12-31",
    }, new Date("2026-01-01T09:00:00Z")),
    ...over,
  };
}

/** The trust anchors as the app publishes them: both chambers. */
export const TRUST: TrustedIssuer[] = [
  { id: "oik", wallet: ISSUER_WALLET, profileId: PROFILE_ID },
  { id: "omk", wallet: DOCTORS_WALLET, profileId: DOCTORS_PROFILE_ID },
];

export interface World {
  chain: FakeChain;
  /** What the honest Registry stores: id -> payload of each version. */
  store: Map<string, unknown[]>;
  /** Anchor versions of a record: writes the checksums to the chain and the payloads to the store. */
  anchor(id: string, versions: unknown[], owner?: string): void;
  /** The honest Registry's answer for "latest". */
  honestLatest(id: string): Promise<FetchedVersion | null>;
  honestVersion(id: string, n: number): Promise<FetchedVersion | null>;
  fetchLatestCalls: string[];
  /**
   * The notices the honest Registry would hand out: licence id -> notice id (the notice's payload
   * is in `store`, its contract on the chain, as `anchor` put them there).
   */
  notices: Map<string, string>;
  /** The honest answer to "is there a withdrawal notice for this record?". */
  honestWithdrawal(id: string): Promise<FetchedNotice | null>;
  deps(over?: Partial<VerifierDeps>): VerifierDeps;
  profile: ReturnType<typeof buildLicenceProfile>;
  /** The doctors' profile, anchored by the doctors' wallet. */
  doctorsProfile: ReturnType<typeof buildLicenceProfile>;
}

/**
 * A chain and Registry holding, for each chamber, a genuine root schema and profile anchored by
 * its own wallet, and (optionally) one nursing licence at LICENCE_ID and one medical licence at
 * MEDICAL_LICENCE_ID.
 */
export function makeWorld(licenceVersions: unknown[] = [licencePayload()], medicalVersions: unknown[] = []): World {
  const chain = new FakeChain();
  const store = new Map<string, unknown[]>();
  const fetchLatestCalls: string[] = [];
  const notices = new Map<string, string>();

  const versionsOf = (id: string): unknown[] | null => {
    for (const [key, versions] of store) if (sameTar(key, id)) return versions;
    return null;
  };
  const toFetched = (data: unknown, version: number): FetchedVersion =>
    ({ version, data: structuredClone(data), checksum: digestPayload(data).checksum.toUpperCase() });

  const world: World = {
    chain, store, fetchLatestCalls, notices,
    profile: buildLicenceProfile("oik", ROOT_ID, CHAIN_ID, ISSUER_WALLET, "2026-01-01T00:00:00Z"),
    doctorsProfile: buildLicenceProfile("omk", DOCTORS_ROOT_ID, CHAIN_ID, DOCTORS_WALLET, "2026-01-01T00:00:00Z"),
    anchor(id, versions, owner = ISSUER_WALLET) {
      chain.contracts.set(parseTarId(id).contract, { owner, checksums: versions.map((v) => digestPayload(v).checksum) });
      store.set(id, versions);
    },
    async honestLatest(id) {
      const versions = versionsOf(id);
      return versions ? toFetched(versions[versions.length - 1], versions.length) : null;
    },
    async honestVersion(id, n) {
      const versions = versionsOf(id);
      return versions && n >= 1 && n <= versions.length ? toFetched(versions[n - 1], n) : null;
    },
    async honestWithdrawal(id) {
      for (const [licence, noticeId] of notices) {
        if (!sameTar(licence, id)) continue;
        const latest = await world.honestLatest(noticeId);
        return latest ? { id: noticeId, ...latest } : null;
      }
      return null;
    },
    deps(over = {}) {
      return {
        chain,
        chainId: CHAIN_ID,
        trust: TRUST,
        fetchWithdrawal: (id) => world.honestWithdrawal(id),
        fetchLatest: (id) => {
          fetchLatestCalls.push(id);
          return world.honestLatest(id);
        },
        now: () => NOW,
        ...over,
      };
    },
  };

  world.anchor(ROOT_ID, [rootAssetSchema]);
  world.anchor(PROFILE_ID, [world.profile]);
  world.anchor(DOCTORS_ROOT_ID, [rootAssetSchema], DOCTORS_WALLET);
  world.anchor(DOCTORS_PROFILE_ID, [world.doctorsProfile], DOCTORS_WALLET);
  if (licenceVersions.length > 0) world.anchor(LICENCE_ID, licenceVersions);
  if (medicalVersions.length > 0) world.anchor(MEDICAL_LICENCE_ID, medicalVersions, DOCTORS_WALLET);
  return world;
}

/** A deep copy with one change applied, for tamper tests. */
export function altered<T>(value: T, change: (copy: Record<string, unknown>) => void): T {
  const copy = structuredClone(value) as Record<string, unknown>;
  change(copy);
  return copy as T;
}

/** The verdicts that tell a verifier "this is a genuine record of the Chamber". */
export const AUTHENTIC_VERDICTS = ["valid", "expired", "suspended", "revoked"] as const;
