/**
 * Server-side operations of the issuers and the public register, built on the Registry clients
 * and the verification module. Every write is followed by an independent read of the contract, so
 * "registered" on screen means the checksum was seen on-chain, not that the Registry said so.
 *
 * Two issuers, each with its own Registry and wallet, on one chain. Each Registry has its own
 * write queue (see `../registry/queue`), and each issuer's operations (issue: duplicate check then
 * write; event: read, check, apply, write) run one after another for that issuer. The two issuers
 * never wait for each other.
 */
import { serverConfig, type ServerConfig } from "../config";
import { digestPayload, sameChecksum, type Hex } from "../registry/canonical";
import { ChainError, createChainReader, deploymentNonce, type ChainReader } from "../registry/chain";
import { createRegistryClient, type RegistryClient, type TarVersion } from "../registry/client";
import { RegistryError } from "../registry/errors";
import { isTarId, parseTarId, sameTar, type Address } from "../registry/tar-id";
import {
  ISSUERS, ISSUER_IDS, buildLicenceProfile, issuerOfNumber, profileShapeFor, rootAssetSchema, walletFromDid, type IssuerId,
} from "../licence/profile";
import {
  applyEvent, buildIssuedPayload, issuerOfLicence, licencePayloadSchema, nowInstant,
  type EventInput, type IssueInput, type LicencePayload,
} from "../licence/types";
import {
  PayloadSourceError, verifyHistory, verifyLicence, verifyWithdrawalNotice,
  type FetchedNotice, type FetchedVersion, type PresentedCredential, type TimelineEntry, type TrustedIssuer, type VerificationResult,
  type VerifierDeps, type WithdrawalEvidence,
} from "../licence/verify";
import {
  WITHDRAWAL_TYPE, buildWithdrawalPayload, isTombstone, withdrawalPayloadSchema,
  type WithdrawalCategory, type WithdrawalPayload, type WithdrawalSummary,
} from "../licence/withdrawal";
import { readChainStates, readIssuerState, writeIssuerState, type IssuerState } from "./state";
import { licenceNumberRetired } from "./auth/audit";

interface Backends {
  cfg: ServerConfig;
  chain: ChainReader;
  /** One Registry client per issuer, each with its own write queue. */
  registries: Record<IssuerId, RegistryClient>;
}

let cached: (Backends & { key: string }) | null = null;

export function backends(): Backends {
  const cfg = serverConfig();
  const key = JSON.stringify([ISSUER_IDS.map((id) => cfg.issuers[id].registryUrl), cfg.chainRpcUrl]);
  if (!cached || cached.key !== key) {
    const registries = Object.fromEntries(ISSUER_IDS.map((id) => [id, createRegistryClient(cfg.issuers[id].registryUrl)])) as Record<IssuerId, RegistryClient>;
    cached = { registries, chain: createChainReader(cfg.chainRpcUrl), key, cfg };
  }
  return { cfg, chain: cached.chain, registries: cached.registries };
}

/** The steps of anchoring, reported as they happen so the interface can show them. */
export type AnchorStep =
  | { step: "canonicalised"; bytes: number; canonical: string }
  | { step: "hashed"; checksum: Hex }
  | { step: "submitted" }
  | { step: "registered"; id: string; version: number; registryChecksum: string }
  | { step: "confirmed"; onChain: Hex; contract: string; totalVersions: number };

export type StepListener = (step: AnchorStep) => void;

export interface AnchoredLicence {
  id: string;
  version: number;
  /** The chamber that issued the licence (whose Registry and wallet anchored it). */
  issuer: IssuerId;
  data: LicencePayload;
  checksum: Hex;
  contract: string;
}

/** Thrown when a write went through but the contract does not (yet) show the expected checksum. */
export class AnchorNotConfirmedError extends Error {
  constructor(public readonly id: string, public readonly version: number) {
    super("The checksum was not seen on-chain in time");
    this.name = "AnchorNotConfirmedError";
  }
}

/**
 * Thrown when the contract holds the expected checksum but was not deployed by, or is not owned
 * by, the chamber's configured wallet: the Registry signs with a different key than the app's
 * ISSUER_WALLET_ADDRESS(_DOCTORS) says. Such a record would verify as "untrusted".
 */
export class WrongWalletError extends Error {
  constructor(public readonly id: string, public readonly issuer: IssuerId) {
    super(`The record ${id} was anchored, but not by the configured wallet of ${issuer}: check REGISTRY_PRIVATE_KEY* against ISSUER_WALLET_ADDRESS*`);
    this.name = "WrongWalletError";
  }
}

/**
 * Poll the contract until it holds the expected checksum for the version. An update returns
 * before its transaction is mined, so on a testnet this can take a few blocks. Then check that
 * the contract is the chamber's: owner() names its configured wallet and the address is one that
 * wallet's deployments produce.
 */
async function confirmOnChain(chain: ChainReader, id: string, version: number, expected: Hex, wallet: Address, issuer: IssuerId, timeoutMs = 45_000) {
  const { contract } = parseTarId(id);
  const deadline = Date.now() + timeoutMs;
  // An `unexpected` answer (e.g. an empty result from a node that has not seen the deployment yet)
  // is retried a few times only; the transient ones until the deadline.
  let unexpectedLeft = 6;
  for (;;) {
    try {
      const onChain = await chain.checksum(contract, version);
      if (sameChecksum(onChain, expected)) {
        const { totalVersions, owner } = await chain.state(contract);
        if (owner.toLowerCase() !== wallet.toLowerCase()) throw new WrongWalletError(id, issuer);
        if (deploymentNonce(wallet, contract, await chain.transactionCount(wallet)) === null) throw new WrongWalletError(id, issuer);
        return { onChain, contract, totalVersions };
      }
      throw new AnchorNotConfirmedError(id, version); // a different checksum will not become the right one
    } catch (err) {
      if (err instanceof AnchorNotConfirmedError || err instanceof WrongWalletError) throw err;
      const retry = err instanceof ChainError && (err.failure === "no_such_version" || err.failure === "no_contract" || err.failure === "rpc_unreachable"
        || (err.failure === "unexpected" && unexpectedLeft-- > 0));
      if (!retry || Date.now() > deadline) throw new AnchorNotConfirmedError(id, version);
      await new Promise((r) => setTimeout(r, 750));
    }
  }
}

export async function anchor<T>(issuer: IssuerId, payload: T, write: () => Promise<TarVersion<T>>, onStep?: StepListener) {
  const { chain, cfg } = backends();
  const { canonical, checksum, bytes } = digestPayload(payload);
  onStep?.({ step: "canonicalised", bytes, canonical });
  onStep?.({ step: "hashed", checksum });
  onStep?.({ step: "submitted" });
  const tar = await write();
  onStep?.({ step: "registered", id: tar.id, version: tar.version, registryChecksum: tar.checksum });
  const confirmed = await confirmOnChain(chain, tar.id, tar.version, checksum, cfg.issuers[issuer].wallet, issuer);
  onStep?.({ step: "confirmed", ...confirmed });
  return { tar, checksum, contract: confirmed.contract };
}

/**
 * Process-wide state: route handlers may be bundled separately (each with its own copy of this
 * module), so the per-issuer serialisation and the profile registrations live on globalThis, like
 * the Registry write queues.
 */
const shared = globalThis as unknown as { __licencaIssuerTails?: Map<IssuerId, Promise<unknown>>; __licencaProfiles?: Map<IssuerId, Promise<IssuerState>> };

/** One issuer's operations run one after another (per issuer, not across issuers). */
const tails: Map<IssuerId, Promise<unknown>> = (shared.__licencaIssuerTails ??= new Map());
export function serialise<T>(issuer: IssuerId, task: () => Promise<T>): Promise<T> {
  const run = (tails.get(issuer) ?? Promise.resolve()).then(task);
  tails.set(issuer, run.catch(() => undefined));
  return run;
}

// ---------------------------------------------------------------------------------------------
// Profiles

const profilePromises: Map<IssuerId, Promise<IssuerState>> = (shared.__licencaProfiles ??= new Map());

async function profileIsUsable(issuer: IssuerId, state: IssuerState): Promise<boolean> {
  const { cfg, registries, chain } = backends();
  try {
    if (parseTarId(state.profileId).chainId !== cfg.chainId) return false;
    const tar = await registries[issuer].read<{ "@id"?: string }>(state.profileId);
    if (tar.data?.["@id"] !== ISSUERS[issuer].profileUri) return false;
    const onChain = await chain.checksum(parseTarId(tar.id).contract, tar.version);
    return sameChecksum(onChain, digestPayload(tar.data).checksum);
  } catch (err) {
    // Only definitive answers say "not usable"; a chain or Registry that cannot be read is thrown.
    if (err instanceof RegistryError && err.failure === "not_found") return false;
    if (err instanceof ChainError && (err.failure === "no_contract" || err.failure === "no_such_version")) return false;
    throw err;
  }
}

/** The chamber's profile cannot be settled without an operator (see the message). Nothing was written. */
export class ProfileSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileSetupError";
  }
}

/**
 * The profile this chamber already registered on the configured chain, found in its own Registry
 * (for when data/state.json was lost). A candidate counts only if it is a profile of THIS chamber
 * (its `@id` and shape), its contract was deployed by and is owned by the chamber's configured
 * wallet, it names that wallet as its key, its latest version matches the contract, and its root
 * schema (the first `@context` entry) was deployed by the same wallet. Null when there is none;
 * ProfileSetupError when there are several (the operator must choose: licences point to one).
 */
async function recoverProfile(issuer: IssuerId): Promise<IssuerState | null> {
  const { cfg, registries, chain } = backends();
  const wallet = cfg.issuers[issuer].wallet;
  const candidates = await registries[issuer].find({ "@id": ISSUERS[issuer].profileUri });
  const latest = new Map<string, TarVersion>();
  for (const c of candidates) {
    const seen = latest.get(c.id);
    if (!seen || c.version > seen.version) latest.set(c.id, c);
  }
  const count = latest.size > 0 ? await chain.transactionCount(wallet) : 0;
  const found: IssuerState[] = [];
  for (const tar of latest.values()) {
    const parsed = profileShapeFor(issuer).safeParse(tar.data);
    if (!parsed.success) continue;
    const { chainId, contract } = parseTarId(tar.id);
    if (chainId !== cfg.chainId || deploymentNonce(wallet, contract, count) === null) continue;
    if (walletFromDid(parsed.data["schema:organization"]["tar:organization_key"]["tar:public_key"], cfg.chainId) !== wallet) continue;
    const rootId = (tar.data as { "@context"?: unknown[] })["@context"]?.[0];
    if (typeof rootId !== "string" || !isTarId(rootId)) continue;
    const root = parseTarId(rootId);
    if (root.chainId !== cfg.chainId || deploymentNonce(wallet, root.contract, count) === null) continue;
    try {
      const state = await chain.state(contract);
      if (state.owner !== wallet || state.totalVersions !== tar.version) continue;
      if (!sameChecksum(await chain.checksum(contract, tar.version), digestPayload(tar.data).checksum)) continue;
    } catch (err) {
      if (err instanceof ChainError && (err.failure === "no_contract" || err.failure === "no_such_version")) continue;
      throw err;
    }
    found.push({ rootId, profileId: tar.id });
  }
  if (found.length > 1)
    throw new ProfileSetupError(
      `${issuer}: the Registry holds ${found.length} profiles of this chamber on chain ${cfg.chainId} (${found.map((f) => f.profileId).join(", ")}). ` +
      `Put the one its licences use into data/state.json (README, "If data/state.json is lost"); no new profile was registered.`,
    );
  return found[0] ?? null;
}

/**
 * An issuer's profile TAR id on the configured chain. In order: the ids in data/state.json if they
 * still check out; else the chamber's existing profile found in its own Registry (written back to
 * state.json); else, only when state.json names NO profile for this chamber on this chain, a new
 * root schema and profile registered in THAT issuer's Registry (in that order, one at a time).
 * When state.json names one that cannot be confirmed: ProfileSetupError, nothing written. A state
 * file that exists but cannot be read stops everything (StateFileError). A chain or Registry that
 * cannot be read (rpc_unreachable, unexpected, registry_unreachable) is thrown, never read as "no
 * profile". Registering a second profile would make every licence under the first one "untrusted".
 */
export function ensureProfile(issuer: IssuerId): Promise<IssuerState> {
  let promise = profilePromises.get(issuer);
  if (!promise) {
    promise = (async () => {
      const { cfg, registries } = backends();
      const registry = registries[issuer];
      const stored = await readIssuerState(cfg.chainId, issuer);
      if (stored && (await profileIsUsable(issuer, stored))) return stored;

      const recovered = await recoverProfile(issuer);
      if (recovered) {
        console.warn(`[licenca] ${issuer}: profile ${recovered.profileId} recovered from the Registry into data/state.json`);
        await writeIssuerState(cfg.chainId, issuer, recovered);
        return recovered;
      }

      // data/state.json names a profile on this chain, but neither it nor any other profile of the
      // chamber could be confirmed. With one node, "no contract" cannot be told apart from a node
      // that is behind, and a Registry that answers 404 may be the wrong one or freshly restarted:
      // registering a second profile on the strength of that would make every licence under the
      // first one "untrusted". The operator decides (after a wipe: delete data/state.json, README).
      if (stored)
        throw new ProfileSetupError(
          `${issuer}: data/state.json names the profile ${stored.profileId} on chain ${cfg.chainId}, but it could not be confirmed ` +
          `in the chamber's Registry and on the chain. No new profile was registered. If the chain and the Registry were wiped, ` +
          `delete this chamber's entry in data/state.json; otherwise check the Registry and the chain node and try again.`,
        );

      const root = await anchor(issuer, rootAssetSchema, () => registry.create(rootAssetSchema));
      const profile = buildLicenceProfile(issuer, root.tar.id, cfg.chainId, cfg.issuers[issuer].wallet, nowInstant());
      const registered = await anchor(issuer, profile, () => registry.create(profile));
      const state = { rootId: root.tar.id, profileId: registered.tar.id };
      await writeIssuerState(cfg.chainId, issuer, state);
      return state;
    })().catch((err) => {
      profilePromises.delete(issuer);
      throw err;
    });
    profilePromises.set(issuer, promise);
  }
  return promise;
}

/** An issuer's profile id if one is already registered; never registers. For public, read-only paths. */
export async function knownProfileId(issuer: IssuerId): Promise<string | null> {
  const { cfg } = backends();
  return (await readIssuerState(cfg.chainId, issuer))?.profileId ?? null;
}

/** Every issuer's profile id (null where none is registered yet). */
export async function knownProfiles(): Promise<Record<IssuerId, string | null>> {
  const { cfg } = backends();
  const states = await readChainStates(cfg.chainId);
  return Object.fromEntries(ISSUER_IDS.map((id) => [id, states[id]?.profileId ?? null])) as Record<IssuerId, string | null>;
}

/**
 * Per issuer: is its registered profile's contract owned by the wallet the app is configured with?
 * A false means the Registry signs with another key than ISSUER_WALLET_ADDRESS* says. Null when
 * the issuer has no profile yet or the chain could not be read.
 */
export async function walletChecks(): Promise<Record<IssuerId, boolean | null>> {
  const { cfg, chain } = backends();
  const states = await readChainStates(cfg.chainId);
  const checks = await Promise.all(ISSUER_IDS.map(async (id) => {
    const profileId = states[id]?.profileId;
    if (!profileId) return null;
    try {
      const { owner } = await chain.state(parseTarId(profileId).contract);
      return owner.toLowerCase() === cfg.issuers[id].wallet;
    } catch {
      return null;
    }
  }));
  return Object.fromEntries(ISSUER_IDS.map((id, i) => [id, checks[i]])) as Record<IssuerId, boolean | null>;
}

/** The trust anchors: every issuer with its wallet and profile id, in ISSUER_IDS order. */
export async function trustedIssuers(): Promise<TrustedIssuer[]> {
  const { cfg } = backends();
  const states = await readChainStates(cfg.chainId);
  return ISSUER_IDS.map((id) => ({ id, wallet: cfg.issuers[id].wallet, profileId: states[id]?.profileId ?? null, rootId: states[id]?.rootId ?? null }));
}

// ---------------------------------------------------------------------------------------------
// Reading from whichever Registry holds a TAR

/**
 * A TAR lives only in the Registry that created it. Ask every issuer's Registry (in parallel) and
 * return the first answer, in ISSUER_IDS order, with the issuer whose Registry served it. When
 * none has it: `not_found` only if every Registry said so; otherwise the first other failure
 * (an unreachable Registry might be the one that holds it).
 */
async function fromAnyRegistry<T>(read: (registry: RegistryClient) => Promise<T>): Promise<{ issuer: IssuerId; value: T }> {
  const { registries } = backends();
  const settled = await Promise.allSettled(ISSUER_IDS.map((id) => read(registries[id])));
  for (const [i, s] of settled.entries()) if (s.status === "fulfilled") return { issuer: ISSUER_IDS[i], value: s.value };
  const errors = settled.map((s) => (s as PromiseRejectedResult).reason);
  throw errors.find((e) => !(e instanceof RegistryError && e.failure === "not_found")) ?? errors[0];
}

/** The latest version of a TAR from whichever Registry holds it. Throws RegistryError. */
export async function readAnyTar<T = unknown>(id: string): Promise<TarVersion<T> & { issuer: IssuerId }> {
  const { issuer, value } = await fromAnyRegistry((r) => r.read<T>(id));
  return { ...value, issuer };
}

/** One version of a TAR from whichever Registry holds it. Throws RegistryError. */
export async function readAnyTarVersion<T = unknown>(id: string, version: number): Promise<TarVersion<T> & { issuer: IssuerId }> {
  const { issuer, value } = await fromAnyRegistry((r) => r.readVersion<T>(id, version));
  return { ...value, issuer };
}

// ---------------------------------------------------------------------------------------------
// Issuers

export class DuplicateLicenceError extends Error {
  constructor(public readonly licenceNumber: string) {
    super("A licence with this number already exists");
    this.name = "DuplicateLicenceError";
  }
}

export class NotALicenceError extends Error {
  constructor() {
    super("The record is not a licence under this profile");
    this.name = "NotALicenceError";
  }
}

/** Issue a licence for `input.issuer`: duplicate check and write as one unit, one at a time per issuer. */
export function issueLicence(input: IssueInput, onStep?: StepListener): Promise<AnchoredLicence> {
  const { issuer } = input;
  return serialise(issuer, async () => {
    const { registries } = backends();
    const { profileId } = await ensureProfile(issuer);
    // A number of a withdrawn licence is retired for good, also once its stored copies were erased
    // (then the Registry no longer shows it). The audit log is that list; unreadable means no issue.
    if (await licenceNumberRetired(issuer, input.licenceNumber)) throw new DuplicateLicenceError(input.licenceNumber);
    // Checked against a fresh read of the Registry, never the cached list: this runs inside the
    // issuer's serialised unit, so no other issue of this chamber can slip in between.
    if ([...(await latestLicences(issuer, profileId)).values()].some((l) => l.data.licenceNumber === input.licenceNumber))
      throw new DuplicateLicenceError(input.licenceNumber);
    const payload = buildIssuedPayload(profileId, input);
    const { tar, checksum, contract } = await anchor(issuer, payload, () => registries[issuer].create(payload), onStep);
    invalidateList(issuer);
    return { id: tar.id, version: tar.version, issuer, data: payload, checksum, contract };
  });
}

/**
 * An approved correction whose licence no longer shows the values it was proposed against (another
 * change came first): nothing is written; the office records the action as failed with `not_allowed_now`.
 */
export class CorrectionOutdatedError extends Error {
  constructor() {
    super("The licence changed since the correction was proposed");
    this.name = "CorrectionOutdatedError";
  }
}

/** Thrown when the Registry's copy of a licence does not match the contract: nothing is built on it. */
export class StoredRecordMismatchError extends Error {
  constructor() {
    super("The stored record does not match the contract");
    this.name = "StoredRecordMismatchError";
  }
}

/**
 * Record a renewal, correction, suspension, reinstatement or revocation as the next TAR version.
 *
 * The licence's issuer is found by reading it (from whichever Registry holds it, accepted only if
 * its @context is that issuer's profile). Events of one issuer run one after another (read, apply,
 * write as one unit), so a renewal racing a revocation cannot be applied to a stale version and
 * bring a revoked licence back. The version read from the Registry is first checked against the
 * contract, so an altered stored copy is never re-anchored as if it were the issuer's own record.
 *
 * `options.expect`, when given, is a precondition on the licence as read INSIDE that unit (after the
 * contract check): false means nothing is written and CorrectionOutdatedError is thrown. An approved
 * correction uses it, so a change written between its proposal and its approval can never be
 * overwritten by it, however the two race.
 */
export async function recordEvent(
  id: string, input: EventInput, onStep?: StepListener, options: { expect?: (current: LicencePayload) => boolean } = {},
): Promise<AnchoredLicence> {
  const { issuer } = await readLicence(id);
  return serialise(issuer, async () => {
    const { registries, chain } = backends();
    if (await findWithdrawal(id, { fresh: true })) throw new WithdrawnError();
    const current = await readLicenceFrom(issuer, id);
    const { contract: address } = parseTarId(current.id);
    const [{ totalVersions }, onChain] = await Promise.all([chain.state(address), chain.checksum(address, current.version)]);
    if (totalVersions !== current.version || !sameChecksum(onChain, digestPayload(current.data).checksum))
      throw new StoredRecordMismatchError();
    if (options.expect && !options.expect(current.data)) throw new CorrectionOutdatedError();
    const payload = applyEvent(current.data, input);
    const { tar, checksum, contract } = await anchor(issuer, payload, () => registries[issuer].update(current.id, payload), onStep);
    invalidateList(issuer);
    return { id: tar.id, version: tar.version, issuer, data: payload, checksum, contract };
  });
}

/** A licence as read from its issuer's Registry. */
export type LicenceRecord = TarVersion<LicencePayload> & { issuer: IssuerId };

/** The latest version from one issuer's Registry, accepted only if it is a licence of that issuer under its profile. */
export async function readLicenceFrom(issuer: IssuerId, id: string): Promise<LicenceRecord> {
  const { registries } = backends();
  const profileId = await knownProfileId(issuer);
  const tar = await registries[issuer].read(id);
  return asLicence(issuer, tar, profileId);
}

function asLicence(issuer: IssuerId, tar: TarVersion, profileId: string | null): LicenceRecord {
  const parsed = licencePayloadSchema.safeParse(tar.data);
  if (!parsed.success || !profileId || !sameTar(parsed.data["@context"], profileId) || issuerOfLicence(parsed.data) !== issuer)
    throw new NotALicenceError();
  return { ...tar, data: parsed.data, issuer };
}

/**
 * The latest version of a licence, from whichever issuer's Registry holds it, accepted only if it
 * is a licence of that issuer under that issuer's profile. Throws RegistryError (not_found, ...)
 * or NotALicenceError.
 */
export async function readLicence(id: string): Promise<LicenceRecord> {
  const tar = await readAnyTar(id);
  return asLicence(tar.issuer, tar, await knownProfileId(tar.issuer));
}

export interface LicenceSummary {
  id: string;
  version: number;
  /** The chamber that issued the licence. */
  issuer: IssuerId;
  data: LicencePayload;
  /**
   * Set when the chamber has withdrawn the record from public view (a verified notice exists).
   * Always present in the server's answers; optional so a summary built from a write's result needs none.
   */
  withdrawal?: WithdrawalSummary | null;
}

/**
 * Every licence of one issuer (or of every issuer when none is given), latest version each,
 * newest event first. Each issuer's list comes from its Registry's own `find` endpoint (records
 * whose @context is its profile), not from a database of ours.
 */
export async function listLicences(issuer?: IssuerId): Promise<LicenceSummary[]> {
  if (issuer) return listOf(issuer);
  const all = (await Promise.all(ISSUER_IDS.map(listOf))).flat();
  return all.sort((a, b) => b.data.event.date.localeCompare(a.data.event.date));
}

// ---------------------------------------------------------------------------------------------
// Caches. Each list is rebuilt from the Registry's `find` at most every few seconds, so the
// anonymous register lookup cannot be used to make the server re-read every record on each
// request. They live on globalThis, like the queues: route handlers may be bundled separately,
// each with its own copy of this module, and must still see one cache (and one invalidation).

/**
 * A small time-limited cache: bounded (least recently used entries go first), one load in flight
 * per key shared by every caller, and a generation counter so that a load started before an
 * invalidation never puts its (possibly stale) result back afterwards.
 */
class TtlCache<K, V> {
  private readonly entries = new Map<K, { at: number; value: V }>();
  private readonly inflight = new Map<K, { gen: number; promise: Promise<V> }>();
  private gen = 0;
  constructor(private readonly max: number, private readonly ttl: (value: V) => number) {}

  get(key: K, load: () => Promise<V>, { fresh = false }: { fresh?: boolean } = {}): Promise<V> {
    if (!fresh) {
      const hit = this.entries.get(key);
      if (hit && Date.now() - hit.at < this.ttl(hit.value)) {
        this.entries.delete(key); // most recently used goes last
        this.entries.set(key, hit);
        return Promise.resolve(hit.value);
      }
      const running = this.inflight.get(key);
      if (running && running.gen === this.gen) return running.promise;
    }
    const gen = this.gen;
    const promise: Promise<V> = load().then((value) => {
      if (gen === this.gen) this.put(key, value);
      return value;
    }).finally(() => {
      if (this.inflight.get(key)?.promise === promise) this.inflight.delete(key);
    });
    if (!fresh) this.inflight.set(key, { gen, promise });
    return promise;
  }

  private put(key: K, value: V) {
    this.entries.delete(key);
    this.entries.set(key, { at: Date.now(), value });
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value as K);
  }

  /** Forget one key (or all); loads already running will not store what they find. */
  invalidate(key?: K) {
    this.gen += 1;
    if (key === undefined) this.entries.clear();
    else this.entries.delete(key);
  }

  get size() {
    return this.entries.size;
  }
}

const LIST_TTL_MS = 3_000;
/**
 * Verified notices are remembered for a minute, a "none" for a few seconds (as the lists are), so
 * the public reads, which ask for every request, cannot make the server re-read the chain each time.
 * A notice is final, so a remembered one cannot go stale except by wiping the chain.
 */
const NOTICE_TTL_MS = 60_000;
const NONE_TTL_MS = 3_000;
/** Anyone can ask about any id: the withdrawal cache keeps at most this many. */
export const WITHDRAWAL_CACHE_MAX = 2_000;

interface Caches {
  lists: TtlCache<IssuerId, LicenceSummary[]>;
  notices: TtlCache<IssuerId, NoticeRecord[]>;
  withdrawals: TtlCache<string, VerifiedWithdrawal | null>;
  transactions: TtlCache<string, number>;
}
const cacheHost = globalThis as unknown as { __licencaCaches?: Caches };
const caches: Caches = (cacheHost.__licencaCaches ??= {
  lists: new TtlCache(16, () => LIST_TTL_MS),
  notices: new TtlCache(16, () => NONE_TTL_MS),
  withdrawals: new TtlCache(WITHDRAWAL_CACHE_MAX, (v) => (v ? NOTICE_TTL_MS : NONE_TTL_MS)),
  // Only used to tell which chamber's wallet deployed a contract (to know where to look for a
  // notice). A count a few seconds old is enough: a contract deployed since cannot have a notice.
  transactions: new TtlCache(16, () => 5_000),
});

/** For tests: how many withdrawal answers are remembered. */
export function withdrawalCacheSize(): number {
  return caches.withdrawals.size;
}

/** For tests: forget everything remembered. */
export function clearCaches() {
  caches.lists.invalidate();
  caches.notices.invalidate();
  caches.withdrawals.invalidate();
  caches.transactions.invalidate();
}

function invalidateList(issuer: IssuerId) {
  caches.lists.invalidate(issuer);
}

function listOf(issuer: IssuerId): Promise<LicenceSummary[]> {
  return caches.lists.get(issuer, () => loadLicences(issuer));
}

/**
 * The latest version of every licence of this issuer under its profile, read now from its Registry
 * (no cache). A version counts only if it is a licence of this issuer under its profile: a
 * withdrawal notice (whose @context is the ROOT schema, not the profile) or a tombstone never matches.
 */
async function latestLicences(issuer: IssuerId, profileId: string): Promise<Map<string, LicenceSummary>> {
  const { registries } = backends();
  const versions = await registries[issuer].find({ "data.@context": profileId });
  const latest = new Map<string, LicenceSummary>();
  for (const v of versions) {
    const parsed = licencePayloadSchema.safeParse(v.data);
    if (!parsed.success || !sameTar(parsed.data["@context"], profileId) || issuerOfLicence(parsed.data) !== issuer) continue;
    const seen = latest.get(v.id);
    if (!seen || v.version > seen.version) latest.set(v.id, { id: v.id, version: v.version, issuer, data: parsed.data, withdrawal: null });
  }
  return latest;
}

async function loadLicences(issuer: IssuerId): Promise<LicenceSummary[]> {
  const profileId = await knownProfileId(issuer);
  if (!profileId) return [];
  const [latest, withdrawals] = await Promise.all([latestLicences(issuer, profileId), noticeList(issuer)]);
  for (const summary of latest.values()) {
    const w = withdrawals.find((n) => sameTar(n.licence, summary.id));
    if (w) summary.withdrawal = { notice: w.notice, date: w.date, category: w.category };
  }
  return [...latest.values()].sort((a, b) => b.data.event.date.localeCompare(a.data.event.date));
}

/** Public register lookup by licence number: the issuer from its prefix, exact match on the latest version only. */
export async function findByLicenceNumber(licenceNumber: string): Promise<LicenceSummary | null> {
  const issuer = issuerOfNumber(licenceNumber);
  if (!issuer) return null;
  return (await listLicences(issuer)).find((l) => l.data.licenceNumber === licenceNumber) ?? null;
}

// ---------------------------------------------------------------------------------------------
// Withdrawal from public view (see ../licence/withdrawal)

/** Thrown when a change or a second withdrawal is asked for a record that is already withdrawn. */
export class WithdrawnError extends Error {
  constructor() {
    super("The record has been withdrawn from public view");
    this.name = "WithdrawnError";
  }
}

/** A notice found in an issuer's Registry and verified on-chain as that issuer's. */
export interface VerifiedWithdrawal {
  /** The chamber whose wallet deployed both the licence and the notice. */
  issuer: IssuerId;
  notice: TarVersion<WithdrawalPayload>;
  evidence: WithdrawalEvidence;
}

const cacheKey = (id: string) => { const { chainId, contract } = parseTarId(id); return `${chainId}:${contract}`; };

function invalidateWithdrawals(licenceId?: string) {
  if (licenceId) caches.withdrawals.invalidate(cacheKey(licenceId));
  caches.notices.invalidate();
}

/** Check one stored notice for `licenceId` as one chamber's (its wallet deployed the licence and the notice). */
async function verifyStoredNotice(tar: TarVersion, licenceId: string, issuer: IssuerId): Promise<VerifiedWithdrawal | null> {
  const { cfg, chain } = backends();
  const parsed = withdrawalPayloadSchema.safeParse(tar.data);
  if (!parsed.success || !sameTar(parsed.data.licence, licenceId)) return null;
  const trusted = (await trustedIssuers()).find((t) => t.id === issuer);
  if (!trusted) return null;
  const evidence = await verifyWithdrawalNotice({ id: tar.id, version: tar.version, data: tar.data, checksum: tar.checksum }, licenceId, trusted, { chain, chainId: cfg.chainId });
  return evidence ? { issuer, notice: { ...tar, data: parsed.data }, evidence } : null;
}

/**
 * Which chamber's wallet deployed this contract (its address is one of that wallet's deployment
 * addresses), or null when neither did. Arithmetic plus one transaction count per wallet; no
 * Registry is asked.
 */
export async function deployerOf(contract: Address): Promise<IssuerId | null> {
  const { cfg, chain } = backends();
  for (const id of ISSUER_IDS) {
    const wallet = cfg.issuers[id].wallet;
    const count = await caches.transactions.get(wallet, () => chain.transactionCount(wallet));
    if (deploymentNonce(wallet, contract, count) !== null) return id;
  }
  return null;
}

/**
 * The verified withdrawal notice of a record, or null.
 *
 * A notice counts only if the SAME chamber wallet deployed the licence and the notice
 * (`verifyWithdrawalNotice`), so the chamber is found first, from the licence's contract address,
 * and only that chamber's Registry is searched: the other chamber's Registry is never asked, so
 * it being down cannot break reading or verifying this chamber's records, and a notice of the
 * other chamber can never hide a licence. A record neither wallet deployed has no valid notice
 * anywhere (null, no Registry asked).
 *
 * The Registry is searched with `find` for the record's contract address (a substring of its TAR
 * id in any spelling): only a notice holds another TAR's full id outside `@context`. Candidates
 * are then filtered by shape and verified on-chain; a look-alike is ignored.
 */
export function findWithdrawal(licenceId: string, { fresh = false }: { fresh?: boolean } = {}): Promise<VerifiedWithdrawal | null> {
  if (!isTarId(licenceId)) return Promise.resolve(null);
  return caches.withdrawals.get(cacheKey(licenceId), () => lookUpWithdrawal(licenceId), { fresh });
}

async function lookUpWithdrawal(licenceId: string): Promise<VerifiedWithdrawal | null> {
  const { cfg, registries } = backends();
  const { chainId, contract } = parseTarId(licenceId);
  if (chainId !== cfg.chainId) return null;
  // A chamber's root schema and profile are never withdrawn, and every licence and notice names one
  // of them: searching for them would return the whole store on every verification.
  const states = await readChainStates(cfg.chainId);
  if (ISSUER_IDS.some((i) => [states[i]?.rootId, states[i]?.profileId].some((known) => !!known && sameTar(known, licenceId)))) return null;
  const issuer = await deployerOf(contract);
  if (!issuer) return null;
  const found = await registries[issuer].find({ licence: contract.slice(2) });
  // The Registry stores ids as it returned them, with the address in lower case, so the lower-case
  // address finds the notice whichever spelling (with or without 0x) the notice uses. `find` also
  // returns old versions: per TAR only the highest one found is a candidate (and it must be the
  // contract's latest to verify).
  const latest = new Map<string, TarVersion>();
  for (const candidate of found) {
    if (sameTar(candidate.id, licenceId)) continue;
    const seen = latest.get(candidate.id);
    if (!seen || candidate.version > seen.version) latest.set(candidate.id, candidate);
  }
  for (const candidate of latest.values()) {
    const value = await verifyStoredNotice(candidate, licenceId, issuer);
    if (value) return value;
  }
  return null;
}

/** A verified notice of one chamber, as listed (without the erasure state). */
type NoticeRecord = Omit<WithdrawalRecord, "erased">;

/** A notice of one chamber, verified, with the state of the licence's stored copies. */
export interface WithdrawalRecord extends WithdrawalSummary {
  /** The licence's TAR id, as the notice names it. */
  licence: string;
  issuer: IssuerId;
  /** True when every stored version of the licence is a tombstone. Null when that could not be read. */
  erased: boolean | null;
}

/** Every verified withdrawal notice in one chamber's Registry (found by its type), newest first. Cached, shared. */
function noticeList(issuer: IssuerId): Promise<NoticeRecord[]> {
  return caches.notices.get(issuer, async () => {
    const { registries } = backends();
    const candidates = await registries[issuer].find({ "@type": WITHDRAWAL_TYPE });
    const out: NoticeRecord[] = [];
    for (const c of candidates) {
      const parsed = withdrawalPayloadSchema.safeParse(c.data);
      if (!parsed.success || out.some((o) => sameTar(o.licence, parsed.data.licence))) continue;
      if (!(await verifyStoredNotice(c, parsed.data.licence, issuer))) continue;
      out.push({ notice: c.id, date: parsed.data.date, category: parsed.data.category, licence: parsed.data.licence, issuer });
    }
    return out.sort((a, b) => b.date.localeCompare(a.date));
  });
}

/**
 * Every verified withdrawal notice of one chamber, newest first, each with whether the licence's
 * stored copies are erased (read per notice: for the office's own list, not the public paths).
 */
export async function listWithdrawals(issuer: IssuerId): Promise<WithdrawalRecord[]> {
  const notices = await noticeList(issuer);
  return Promise.all(notices.map(async (n) => ({ ...n, erased: await erasureState(issuer, n.licence) })));
}

/**
 * Whether the stored copies of a record were erased: every version the contract counts reads back
 * from the issuer's Registry as a tombstone. Null when the store or the chain could not be read.
 */
export async function erasureState(issuer: IssuerId, licenceId: string): Promise<boolean | null> {
  const { registries, chain } = backends();
  try {
    const { totalVersions } = await chain.state(parseTarId(licenceId).contract);
    const versions = await Promise.all(Array.from({ length: totalVersions }, (_, i) => registries[issuer].readVersion(licenceId, i + 1)));
    return versions.length > 0 && versions.every((v) => isTombstone(v.data));
  } catch {
    return null;
  }
}

/** The created notice, as the stream reports it. */
export interface AnchoredWithdrawal {
  id: string;
  version: number;
  issuer: IssuerId;
  /** The withdrawn licence's TAR id. */
  licence: string;
  data: WithdrawalPayload;
  checksum: Hex;
  contract: string;
}

/**
 * Withdraw a licence from public view: register a withdrawal notice in the licence's chamber's own
 * Registry, through its write queue, as one unit with the check that none exists yet. The licence
 * must be a licence of that chamber; it is not changed (its stored copies are erased afterwards by
 * an operator, `npm run erase`).
 */
export async function withdrawLicence(id: string, category: WithdrawalCategory, onStep?: StepListener): Promise<AnchoredWithdrawal> {
  const { issuer } = await readLicence(id);
  return serialise(issuer, async () => {
    const { registries } = backends();
    if (await findWithdrawal(id, { fresh: true })) throw new WithdrawnError();
    const current = await readLicenceFrom(issuer, id);
    const { rootId } = await ensureProfile(issuer);
    const payload = buildWithdrawalPayload(rootId, current.id, category);
    const { tar, checksum, contract } = await anchor(issuer, payload, () => registries[issuer].create(payload), onStep);
    invalidateWithdrawals(id);
    invalidateList(issuer);
    return { id: tar.id, version: tar.version, issuer, licence: current.id, data: payload, checksum, contract };
  });
}

/** One record as the office sees it: the licence (while its stored copy is readable), its withdrawal and erasure state. */
export interface OfficeRecord {
  id: string;
  issuer: IssuerId;
  /** Null once the stored copies are erased. */
  licence: LicenceSummary | null;
  withdrawal: WithdrawalSummary | null;
  /** Whether the stored copies are erased; null when not withdrawn or not readable. */
  erased: boolean | null;
}

export async function officeRecord(id: string): Promise<OfficeRecord> {
  const withdrawal = await findWithdrawal(id);
  if (withdrawal) {
    const summary = withdrawalSummary(withdrawal);
    const erased = await erasureState(withdrawal.issuer, id);
    let licence: LicenceSummary | null = null;
    if (!erased) {
      try {
        const record = await readLicenceFrom(withdrawal.issuer, id);
        licence = { id: record.id, version: record.version, issuer: record.issuer, data: record.data, withdrawal: summary };
      } catch {
        licence = null;
      }
    }
    return { id, issuer: withdrawal.issuer, licence, withdrawal: summary, erased };
  }
  const record = await readLicence(id);
  return { id: record.id, issuer: record.issuer, licence: { id: record.id, version: record.version, issuer: record.issuer, data: record.data, withdrawal: null }, withdrawal: null, erased: null };
}

/** What every public path answers for a withdrawn record. */
export function withdrawalSummary(w: VerifiedWithdrawal): WithdrawalSummary {
  return { notice: w.notice.id, date: w.notice.data.date, category: w.notice.data.category };
}

// ---------------------------------------------------------------------------------------------
// Verification, server-side. The browser runs the same functions with its own fetchers.

function fetched(tar: TarVersion): FetchedVersion {
  return { version: tar.version, data: tar.data, checksum: tar.checksum };
}

export async function serverVerifierDeps(): Promise<VerifierDeps> {
  const { cfg, chain } = backends();
  return {
    chain,
    chainId: cfg.chainId,
    trust: await trustedIssuers(),
    async fetchLatest(id) {
      try {
        return fetched(await readAnyTar(id));
      } catch (err) {
        if (err instanceof RegistryError && err.failure === "not_found") return null;
        throw new PayloadSourceError();
      }
    },
    async fetchWithdrawal(id): Promise<FetchedNotice | null> {
      try {
        const w = await findWithdrawal(id);
        return w ? { id: w.notice.id, ...fetched(w.notice) } : null;
      } catch {
        throw new PayloadSourceError();
      }
    },
  };
}

export async function verifyOnServer(id: string, presented?: PresentedCredential): Promise<VerificationResult> {
  return verifyLicence(id, await serverVerifierDeps(), presented);
}

export async function historyOnServer(id: string): Promise<TimelineEntry[]> {
  const { chain } = backends();
  return verifyHistory(id, chain, async (tarId, n) => {
    try {
      return fetched(await readAnyTarVersion(tarId, n));
    } catch (err) {
      if (err instanceof RegistryError && err.failure === "not_found") return null;
      throw err;
    }
  });
}

/**
 * The CHAIN EPOCH: which run of which chain the server is talking to, `eip155.<chain id>:<hash of
 * block EPOCH_BLOCK>`. Two-person proposals (./auth/pending.ts) are tied to it, because a wipe of
 * the local chain that keeps the staff database hands out the same contract addresses, and so the
 * same TAR ids, again (decided 2026-11-28).
 *
 * Block 1, not block 0: anvil makes a NEW genesis block (its timestamp is the start time) at every
 * start and then loads the saved blocks from `--state`, so after a restart its store holds two
 * blocks numbered 0, both are saved again, and which hash `eth_getBlockByNumber(0)` answers after
 * the next restart depends on load order (foundry 1.5.1, anvil/src/eth/backend/mem/storage.rs
 * `load_blocks`). Block 1 is mined once, by the chain's first transaction, saved with the state and
 * loaded back unchanged; a wipe mines a new one (another timestamp, so another hash). On a public
 * chain block 1 is fixed forever.
 *
 * A chain with no block 1 yet (wiped, nothing written) has the epoch `eip155.<id>:empty`
 * (EMPTY_EPOCH_SUFFIX); pending.ts carries open issue proposals of it into the first real epoch.
 *
 * Read over the server's RPC; a node failure throws ChainError (`classify`), never another epoch.
 * The answer is kept EPOCH_CACHE_MS, except when `fresh` (proposing, approving, rejecting,
 * cancelling), so a wipe while the app keeps running is noticed at once where it decides.
 */
export const EPOCH_BLOCK = 1;
export const EMPTY_EPOCH_SUFFIX = "empty";
const EPOCH_CACHE_MS = 10_000;
let epochReader: { url: string; reader: ReturnType<typeof createChainReader> } | null = null;
let epochCache: { url: string; chainId: number; epoch: string; at: number } | null = null;

export async function chainEpoch(options: { fresh?: boolean } = {}): Promise<string> {
  const cfg = serverConfig();
  const now = Date.now();
  if (!options.fresh && epochCache && epochCache.url === cfg.chainRpcUrl && epochCache.chainId === cfg.chainId && now - epochCache.at < EPOCH_CACHE_MS)
    return epochCache.epoch;
  if (!epochReader || epochReader.url !== cfg.chainRpcUrl) epochReader = { url: cfg.chainRpcUrl, reader: createChainReader(cfg.chainRpcUrl) };
  const { reader } = epochReader;
  const nodeChain = await reader.chainId();
  if (nodeChain !== cfg.chainId) throw new ChainError("wrong_chain", "The blockchain node serves another chain than CHAIN_ID");
  const hash = await reader.blockHash(EPOCH_BLOCK);
  const epoch = `eip155.${nodeChain}:${hash ?? EMPTY_EPOCH_SUFFIX}`;
  // An empty chain's epoch is not kept: its first write changes it.
  epochCache = hash ? { url: cfg.chainRpcUrl, chainId: cfg.chainId, epoch, at: now } : null;
  return epoch;
}
