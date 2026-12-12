/**
 * Holder key records on the server (see ../licence/holder-key): finding a licence's verified key
 * record in its Chamber's Registry, and registering or replacing or cancelling one through that
 * Registry's write queue. The server stores nothing of its own: the record lives in the Registry and
 * on the chain, and nothing about the holder is kept anywhere.
 */
import type { AnchoredHolderKey } from "../holder-key-types";
import { createPublicKey, verify as verifySignatureNode } from "node:crypto";
import {
  buildHolderKeyPayload, fromBase64Url, handoverMessage, holderKeyPayloadSchema, letterExpired, toBase64Url, verifyHolderKey,
  type HandoverInput, type HolderKeyEvidence, type HolderKeyPayload,
} from "../licence/holder-key";
import type { IssuerId } from "../licence/profile";
import type { TarVersion } from "../registry/client";
import { deploymentNonce } from "../registry/chain";
import { isTarId, parseTarId, sameTar } from "../registry/tar-id";
import { readChainStates } from "./state";
import {
  StoredRecordMismatchError, WithdrawnError, anchor, backends, deployerOf, ensureProfile, findWithdrawal, readLicence, readLicenceFrom,
  serialise, trustedIssuers, type StepListener,
} from "./service";
import { ISSUER_IDS } from "../licence/profile";

/** A key record found in a Chamber's Registry and verified on-chain as that Chamber's. */
export interface VerifiedHolderKey {
  issuer: IssuerId;
  record: TarVersion<HolderKeyPayload>;
  evidence: HolderKeyEvidence;
}

/** Thrown when a key is to be cancelled but the licence has none. Nothing was written. */
export class NoHolderKeyError extends Error {
  constructor() {
    super("The licence has no holder key to cancel");
    this.name = "NoHolderKeyError";
  }
}

// A short cache, as for withdrawal notices: the public read is open to anyone, and a key changes
// only through this module (which forgets the licence's entry after every write).
const TTL_MS = 5_000;
const MAX = 2_000;
const host = globalThis as unknown as { __licencaHolderKeys?: Map<string, { at: number; value: Promise<VerifiedHolderKey | null> }> };
const cache = (host.__licencaHolderKeys ??= new Map());
const keyOf = (id: string) => { const { chainId, contract } = parseTarId(id); return `${chainId}:${contract}`; };

/** For tests: forget everything remembered. */
export function clearHolderKeyCache() {
  cache.clear();
  gateHost.__licencaHandoverGate?.clear();
}

/** Every candidate in one Chamber's Registry: latest stored version per TAR, shaped as a key record naming this licence. */
async function candidates(issuer: IssuerId, licenceId: string): Promise<TarVersion[]> {
  const { registries } = backends();
  const { contract } = parseTarId(licenceId);
  // `find` is a substring match over each stored version's text: the lower-case address finds the
  // record whichever spelling (with or without 0x) it uses. Old versions come back too.
  const found = await registries[issuer].find({ licence: contract.slice(2) });
  const latest = new Map<string, TarVersion>();
  for (const c of found) {
    if (sameTar(c.id, licenceId)) continue;
    const seen = latest.get(c.id);
    if (!seen || c.version > seen.version) latest.set(c.id, c);
  }
  return [...latest.values()].filter((c) => {
    const parsed = holderKeyPayloadSchema.safeParse(c.data);
    return parsed.success && sameTar(parsed.data.licence, licenceId);
  });
}

/**
 * The verified key record of a licence, or null. Only the Chamber whose wallet deployed the licence
 * is searched (as for withdrawal notices), and a record counts only if `verifyHolderKey` accepts it.
 * Should a Chamber's Registry ever hold two verified records for one licence, the first one deployed
 * is THE record (the office writes only that one).
 */
export function findHolderKey(licenceId: string, { fresh = false }: { fresh?: boolean } = {}): Promise<VerifiedHolderKey | null> {
  if (!isTarId(licenceId)) return Promise.resolve(null);
  const k = keyOf(licenceId);
  const hit = cache.get(k);
  if (!fresh && hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = lookUp(licenceId);
  if (cache.size >= MAX) cache.delete(cache.keys().next().value as string);
  cache.set(k, { at: Date.now(), value });
  value.catch(() => cache.delete(k));
  return value;
}

async function lookUp(licenceId: string): Promise<VerifiedHolderKey | null> {
  const { cfg, chain } = backends();
  const { chainId, contract } = parseTarId(licenceId);
  if (chainId !== cfg.chainId) return null;
  // A Chamber's root schema and profile have no holder; every record names one of them.
  const states = await readChainStates(cfg.chainId);
  if (ISSUER_IDS.some((i) => [states[i]?.rootId, states[i]?.profileId].some((known) => !!known && sameTar(known, licenceId)))) return null;
  const issuer = await deployerOf(contract);
  if (!issuer) return null;
  const trusted = (await trustedIssuers()).find((t) => t.id === issuer);
  if (!trusted) return null;
  const transactions = await chain.transactionCount(trusted.wallet);
  const verified: VerifiedHolderKey[] = [];
  for (const c of await candidates(issuer, licenceId)) {
    const evidence = await verifyHolderKey({ id: c.id, version: c.version, data: c.data, checksum: c.checksum }, licenceId, trusted, { chain, chainId: cfg.chainId }, transactions);
    if (evidence) verified.push({ issuer, record: { ...c, data: holderKeyPayloadSchema.parse(c.data) }, evidence });
  }
  verified.sort((a, b) => a.evidence.deployedAtNonce - b.evidence.deployedAtNonce);
  return verified[0] ?? null;
}

/**
 * Register the public key of a new holder letter for a licence (`publicKey`), or cancel the
 * registered key (`null`). In the licence's Chamber's own Registry, through its write queue, as one
 * unit with the checks: the licence is that Chamber's and not withdrawn; the key record is created
 * the first time and gets a new version after that (one record per licence). The private key never
 * reaches the server.
 */
export async function registerHolderKey(licenceId: string, publicKey: string | null, onStep?: StepListener): Promise<AnchoredHolderKey> {
  const { issuer } = await readLicence(licenceId);
  return serialise(issuer, async () => {
    const { registries, cfg, chain } = backends();
    if (await findWithdrawal(licenceId, { fresh: true })) throw new WithdrawnError();
    const current = await readLicenceFrom(issuer, licenceId);
    const { rootId } = await ensureProfile(issuer);
    const existing = await findHolderKey(current.id, { fresh: true });
    if (!existing) {
      // A record of this Chamber that is there but does not verify (its stored copy differs from its
      // contract, or the Registry is behind): a second record would make "the" key ambiguous.
      const wallet = cfg.issuers[issuer].wallet;
      const count = await chain.transactionCount(wallet);
      const own = (await candidates(issuer, current.id)).filter((c) => deploymentNonce(wallet, parseTarId(c.id).contract, count) !== null);
      if (own.length > 0) throw new StoredRecordMismatchError();
      if (publicKey === null) throw new NoHolderKeyError();
    }
    const payload = buildHolderKeyPayload(rootId, current.id, publicKey, "letter");
    const registry = registries[issuer];
    const { tar, checksum, contract } = await anchor(
      issuer, payload, () => (existing ? registry.update(existing.record.id, payload) : registry.create(payload)), onStep,
    );
    cache.delete(keyOf(current.id));
    gate.delete(keyOf(current.id));
    return { id: tar.id, version: tar.version, issuer, licence: current.id, data: payload, checksum, contract };
  });
}

// ---------------------------------------------------------------------------------------------
// Handover: the letter's key hands over to a key made on the holder's phone (single-use letter)

/**
 * Thrown when a handover is refused for any reason about the key, the letter or the signature.
 * Deliberately one class and one public code: the caller learns that it was refused, not why.
 * `why` is for tests and the server log only.
 */
export class HandoverRefusedError extends Error {
  constructor(public readonly why: "no_key" | "stale_version" | "not_letter" | "letter_expired" | "bad_signature" | "bad_key" | "same_key") {
    super("The key handover was refused");
    this.name = "HandoverRefusedError";
  }
}

/** Thrown when too many handovers were tried for a licence or from one client. Nothing was read or written. */
export class HandoverRateLimitedError extends Error {
  constructor(public readonly retryAfter: number) {
    super("Too many handover attempts");
    this.name = "HandoverRateLimitedError";
  }
}

/** Attempts allowed in a window: few, since a holder activates once. */
export const HANDOVER_LIMITS = { windowMs: 15 * 60_000, perLicence: 5, perClient: 20 } as const;
const limiterHost = globalThis as unknown as { __licencaHandoverAttempts?: Map<string, number[]> };
const attempts: Map<string, number[]> = (limiterHost.__licencaHandoverAttempts ??= new Map());

/** For tests: forget every attempt. */
export function clearHandoverLimits() {
  attempts.clear();
}

function take(key: string, limit: number, now: number): number | null {
  const recent = (attempts.get(key) ?? []).filter((at: number) => now - at < HANDOVER_LIMITS.windowMs);
  if (recent.length >= limit) {
    attempts.set(key, recent);
    return Math.ceil((recent[0] + HANDOVER_LIMITS.windowMs - now) / 1000);
  }
  recent.push(now);
  attempts.set(key, recent);
  if (attempts.size > 10_000) attempts.delete(attempts.keys().next().value as string);
  return null;
}

/**
 * A courtesy limit per client. `client` comes from X-Forwarded-For / X-Real-IP, which the CALLER sets
 * when no proxy overwrites them, so this slows down a polite client only; it protects nothing. What
 * protects the holder is the letter-signature gate below, which runs before the per-licence limit.
 */
export function limitClient(client: string, now = Date.now()) {
  const wait = take(`c:${client}`, HANDOVER_LIMITS.perClient, now);
  if (wait !== null) throw new HandoverRateLimitedError(wait);
}

/** Counts one attempt for the licence. Only attempts that carry a valid letter signature get here. */
export function limitLicence(licenceId: string, now = Date.now()) {
  const wait = take(`l:${keyOf(licenceId)}`, HANDOVER_LIMITS.perLicence, now);
  if (wait !== null) throw new HandoverRateLimitedError(wait);
}

// --- The letter-signature gate ---------------------------------------------------------------------
// Before a handover may count against its licence or enter the Chamber's serialised write unit, its
// signature must verify against the licence's current letter key. The key comes from a short-lived
// cache filled by the same verified read the write unit makes (`findHolderKey`: the record verified
// on the chain). The cache is only a gate: inside the unit every check is made against the chain
// again. So someone without the letter costs one P-256 verification per attempt (plus, at most once
// per licence per GATE_TTL_MS, one verified read, under a global ceiling), never counts against the
// holder's licence limit, and never queues behind or in front of the Chamber's writes. Only ids of
// contracts a chamber's wallet actually deployed can use up the ceiling (deployedByAChamber); any
// other id is refused by arithmetic first.

/** The letter key the gate checks against, or null when the licence has no usable letter now. */
interface GateKey {
  publicKey: string;
}

export const GATE_TTL_MS = 30_000;
const GATE_MAX = 2_000;
/** Verified reads (cache misses) allowed per window across all licences deployed by a chamber. */
export const GATE_READS = { windowMs: 60_000, max: 120 } as const;

const gateHost = globalThis as unknown as {
  __licencaHandoverGate?: Map<string, { at: number; value: Promise<GateKey | null> }>;
  __licencaHandoverGateReads?: number[];
};
const gate = (gateHost.__licencaHandoverGate ??= new Map());
const gateReads: number[] = (gateHost.__licencaHandoverGateReads ??= []);

/** For tests: forget the gate's keys and its read count. */
export function clearHandoverGate() {
  gate.clear();
  gateReads.length = 0;
}

/**
 * True when one of the chambers' wallets deployed the licence's contract, on this chain. Pure
 * arithmetic against each wallet's transaction count (`deployerOf`, the count cached for a few
 * seconds), so an id that no chamber ever deployed costs no Registry read and nothing from the
 * gate's budget: random well-formed ids cannot crowd real holders out.
 */
async function deployedByAChamber(licenceId: string): Promise<boolean> {
  const { cfg } = backends();
  const { chainId, contract } = parseTarId(licenceId);
  if (chainId !== cfg.chainId) return false;
  return (await deployerOf(contract)) !== null;
}

async function letterKeyFor(licenceId: string, now: Date): Promise<GateKey | null> {
  const k = keyOf(licenceId);
  const fresh = () => {
    const hit = gate.get(k);
    return hit && now.getTime() - hit.at < GATE_TTL_MS ? hit.value : null;
  };
  const hit = fresh();
  if (hit) return hit;
  // Not a chamber's contract: no letter can exist. Free (no Registry read, no budget).
  if (!(await deployedByAChamber(licenceId))) return null;
  const again = fresh(); // filled by a concurrent request meanwhile
  if (again) return again;
  // A miss costs Registry and chain reads: bounded across all licences.
  const t = now.getTime();
  while (gateReads.length && t - gateReads[0] >= GATE_READS.windowMs) gateReads.shift();
  if (gateReads.length >= GATE_READS.max) throw new HandoverRateLimitedError(Math.max(1, Math.ceil((gateReads[0] + GATE_READS.windowMs - t) / 1000)));
  gateReads.push(t);
  const value = findHolderKey(licenceId).then((found): GateKey | null => {
    const e = found?.evidence;
    if (!e || e.stage !== "letter" || e.publicKey === null || letterExpired(e.date, now)) return null;
    return { publicKey: e.publicKey };
  });
  if (gate.size >= GATE_MAX) gate.delete(gate.keys().next().value as string);
  gate.set(k, { at: t, value });
  value.catch(() => gate.delete(k)); // a failed read is not remembered
  return value;
}

/** True when `input.signature` is the letter key's signature over the handover message. */
function signedByLetter(letterPublicKey: string, licenceId: string, input: HandoverInput): boolean {
  const key = nodeKey(letterPublicKey);
  const signature = fromBase64Url(input.signature);
  if (!key || !signature) return false;
  const message = Buffer.from(handoverMessage(licenceId, input.version, input.publicKey), "utf8");
  try {
    return verifySignatureNode("sha256", message, { key, dsaEncoding: "ieee-p1363" }, signature);
  } catch {
    return false;
  }
}

/**
 * The public handover as the route runs it: the client's courtesy limit; the gate (a signature that
 * is not the current letter key's is refused here, after one verification, and counts against
 * nothing of the holder's); the per-licence limit (only for signed attempts); then
 * `handOverHolderKey`, which checks everything against the chain inside the Chamber's write unit.
 * Throws HandoverRateLimitedError, HandoverRefusedError, or the read/write errors of the unit.
 */
export async function handOverThroughGate(licenceId: string, input: HandoverInput, client: string, now: () => Date = () => new Date()): Promise<AnchoredHolderKey> {
  limitClient(client, now().getTime());
  if (!isTarId(licenceId)) throw new HandoverRefusedError("no_key");
  const letter = await letterKeyFor(licenceId, now());
  if (!letter) throw new HandoverRefusedError("no_key");
  if (!signedByLetter(letter.publicKey, licenceId, input)) throw new HandoverRefusedError("bad_signature");
  limitLicence(licenceId, now().getTime());
  try {
    return await handOverHolderKey(licenceId, input, undefined, now);
  } catch (err) {
    // The chain disagreed with the gate (a new letter, a handover already made): read it again next time.
    if (err instanceof HandoverRefusedError) gate.delete(keyOf(licenceId));
    throw err;
  }
}

/** True when the bytes are a P-256 point (node:crypto refuses anything else). */
function nodeKey(publicKey: string) {
  const raw = fromBase64Url(publicKey);
  if (!raw || raw.length !== 65 || raw[0] !== 4) return null;
  try {
    return createPublicKey({ key: { kty: "EC", crv: "P-256", x: toBase64Url(raw.slice(1, 33)), y: toBase64Url(raw.slice(33)) }, format: "jwk" });
  } catch {
    return null;
  }
}

/**
 * Hand the licence's key over from its letter to the holder's phone. Public: the phone calls it,
 * and its only credential is the signature made with the letter's private key. Checked, in order,
 * INSIDE the licence's Chamber's serialised unit (so it cannot race an office letter, a renewal, a
 * withdrawal or a second handover): the licence is not withdrawn; the key record verifies on the
 * chain (`verifyHolderKey`, never the Registry's copy alone); the signed version is the current one
 * (`totalVersions()`: replay protection); the current version is a letter's key, at most 30 days
 * old; the signature over `handoverMessage` is the letter key's; the new key is a valid P-256 point
 * other than the letter's. Then version n+1 is written: `stage: "phone"`, the phone's key, today.
 * The public route calls this through `handOverThroughGate` (limits and the signature gate first).
 */
export async function handOverHolderKey(licenceId: string, input: HandoverInput, onStep?: StepListener, now: () => Date = () => new Date()): Promise<AnchoredHolderKey> {
  const { issuer } = await readLicence(licenceId);
  return serialise(issuer, async () => {
    const { registries } = backends();
    if (await findWithdrawal(licenceId, { fresh: true })) throw new WithdrawnError();
    const current = await readLicenceFrom(issuer, licenceId);
    const existing = await findHolderKey(current.id, { fresh: true });
    if (!existing) throw new HandoverRefusedError("no_key");
    const { evidence } = existing;
    // verifyHolderKey already required the record's latest version to be the contract's latest.
    if (input.version !== evidence.proof.version) throw new HandoverRefusedError("stale_version");
    if (evidence.stage !== "letter" || evidence.publicKey === null) throw new HandoverRefusedError("not_letter");
    if (letterExpired(evidence.date, now())) throw new HandoverRefusedError("letter_expired");
    // The message names the licence id exactly as the phone addressed it (the route's id).
    if (!signedByLetter(evidence.publicKey, licenceId, input)) throw new HandoverRefusedError("bad_signature");
    if (!nodeKey(input.publicKey)) throw new HandoverRefusedError("bad_key");
    if (input.publicKey === evidence.publicKey) throw new HandoverRefusedError("same_key");

    const { rootId } = await ensureProfile(issuer);
    const payload = buildHolderKeyPayload(rootId, current.id, input.publicKey, "phone", now());
    const { tar, checksum, contract } = await anchor(issuer, payload, () => registries[issuer].update(existing.record.id, payload), onStep);
    cache.delete(keyOf(current.id));
    gate.delete(keyOf(current.id));
    return { id: tar.id, version: tar.version, issuer, licence: current.id, data: payload, checksum, contract };
  });
}
