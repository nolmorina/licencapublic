/**
 * Good-standing certificates on the server (see ../licence/standing): issuing one, listing a
 * licence's certificates for the office, and cancelling one. Every write goes through the
 * licence's Chamber's serialised unit, the same one measures are recorded in, so a certificate can
 * never be issued between a change of the measures in force and the cancellation of the
 * certificates that state the old ones.
 *
 * ISSUING (decided by the owner 2026-11-27): a certificate is issued for a licence that verifies
 * `valid` today as the chamber's (else `not_in_good_standing`, which now means only that), and it
 * STATES every measure in force on the licence (imposed, any category; `measuresInForce`). An opened
 * procedure and a closed measure are never stated and never refuse a certificate. The measures must
 * be read in full (else `measures_unreadable`), and so must the licence's certificates. While at
 * least one measure is in force, only an actor that may read measures (`measures.read`: registrar,
 * system) may issue, because the issuer receives the key and so can read the statement: anyone else
 * (an officer) is refused `registrar_required`. The capability is passed in by the office layer
 * (`mayReadMeasures`), decided from the actor's role, never from the request.
 *
 * The server makes each certificate's key (32 random bytes), encrypts the content with it, returns
 * it ONCE in the issue answer, and forgets it: it is never stored, logged or audited. So the server
 * cannot read a certificate it issued: the office lists ids and stages only.
 *
 * Each certificate also gets a random `ref` and an `owner` sealed with `appKey("standing-owner")`
 * (see ../licence/standing). A licence's certificates are found by listing ALL of the chamber's
 * certificates and opening each `owner`: no stored value ties two certificates of one licence.
 *
 * THE CERTIFICATE INDEX (`staff_standing_index`, migration 0011, 2026-11-28). The Registry's search
 * (`find`) is the only list of a chamber's certificates, and it can come back short: files deleted
 * from the store, a damaged index file, or a search that ran while another process (a second app,
 * `npm run lifecycle`) rewrote the Registry's index file, which v0.0.5 does non-atomically. A
 * certificate the search misses would not be cancelled when a measure changes the measures in force,
 * and would stay current stating the old ones. So every certificate issued here gets a row (chamber,
 * certificate id, version 1 checksum as confirmed on-chain; NO licence reference: this database must
 * not tie a certificate to its licence), and `standingOf` checks the CHAMBER's rows on every call
 * (`assertStandingComplete`): a row the search did not return, whose address on THIS chain holds a
 * contract with that first checksum, refuses the call (StandingRecordMissingError, answered as
 * `stored_record_mismatch` like any certificate that cannot be attributed); a row with no contract
 * there, or another first checksum, is from a wiped chain and ignored; the chain or the database
 * failing during the check is thrown (ChainError, DatabaseError): fail closed. Because rows carry no
 * licence, a missing certificate of ANY licence of the chamber stops issuing certificates and
 * recording measures that cancel them in the whole chamber, as a certificate that cannot be
 * attributed already does. Cost: one database query per call, chain reads only for rows the search
 * missed. A failed insert leaves the certificate issued (`indexed: false`, logged); verified
 * certificates without a row are indexed by the next `standingOf` of their licence (backfill).
 */
import { createCipheriv, randomBytes } from "node:crypto";
import type { AnchoredStanding, IssuedStanding, StandingDto } from "../standing-types";
import { canonicalize } from "../registry/canonical";
import { ChainError } from "../registry/chain";
import { RegistryError } from "../registry/errors";
import type { TarVersion } from "../registry/client";
import { isTarId, parseTarId, sameTar } from "../registry/tar-id";
import { sameChecksum } from "../registry/canonical";
import { DatabaseError, query } from "./db";
import type { IssuerId } from "../licence/profile";
import {
  MAX_STATED_MEASURES, STANDING_IV_BYTES, STANDING_KEY_BYTES, STANDING_STATEMENT, STANDING_TYPE, standingCancelledSchema, standingContentSchema,
  standingIssuedSchema, standingPath, standingPayloadSchema, verifyStandingRecord, type StandingContent, type StandingEvidence,
} from "../licence/standing";
import { recipientAccepts, recipientById } from "../licence/standing-recipients";
import { toBase64Url } from "../licence/holder-key";
import { nowInstant } from "../licence/types";
import type { VerdictReason } from "../licence/verify";
import { decryptSecret, encryptSecret } from "./auth/crypto";
import { appKey } from "./auth/secret";
import { chamberOf, measuresInForce, refMessage } from "./measure-service";
import {
  StoredRecordMismatchError, anchor, backends, ensureProfile, findWithdrawal, readAnyTar, readLicence,
  serialise, trustedIssuers, verifyOnServer, type StepListener,
} from "./service";

/**
 * The licence is not valid today as the chamber's (suspended, revoked, expired, not yet valid,
 * withdrawn, or another chamber's). Answered as `not_in_good_standing` (409). Measures never cause it.
 */
export class NotInGoodStandingError extends Error {
  constructor() {
    super("The licence is not in good standing");
    this.name = "NotInGoodStandingError";
  }
}

/**
 * A measure is in force on the licence, so the certificate would state it, and the actor may not
 * read measures (an officer): only a registrar (or the system actor) may issue it. Answered as
 * `registrar_required` (409). In the audit log it is recorded under the same neutral error as
 * NotInGoodStandingError (`not_issued`), so the log does not say that a measure exists.
 */
export class RegistrarRequiredError extends Error {
  constructor() {
    super("A registrar must issue this certificate");
    this.name = "RegistrarRequiredError";
  }
}

/** Who issues: decided by the office layer from the actor's role (`can(role, "measures.read")`), never from the request. */
export interface IssueStandingOptions {
  /** The actor may read measures (registrar, system). Without it, a licence with a measure in force is refused `registrar_required`. */
  mayReadMeasures: boolean;
}

/** The recipient is not on the list, or does not receive this chamber's certificates. Answered as invalid_input ["recipient"]. */
export class UnknownRecipientError extends Error {
  constructor() {
    super("Unknown recipient");
    this.name = "UnknownRecipientError";
  }
}

/** The certificate is not one of the caller's chamber's, or not a certificate. Answered as not_found. */
export class StandingNotFoundError extends Error {
  constructor() {
    super("No such certificate");
    this.name = "StandingNotFoundError";
  }
}

/** The certificate was already cancelled. Answered as not_allowed_now. */
export class StandingAlreadyCancelledError extends Error {
  constructor() {
    super("The certificate is already cancelled");
    this.name = "StandingAlreadyCancelledError";
  }
}

/**
 * A certificate the certificate index names, anchored on THIS chain (its contract holds the indexed
 * version 1 checksum), was not returned by the Registry's search: the chamber's list of certificates
 * is incomplete, so nothing that must see all of a licence's certificates may go ahead. A
 * StoredRecordMismatchError, so every layer answers it as `stored_record_mismatch` (409), exactly as
 * a certificate record that cannot be attributed.
 */
export class StandingRecordMissingError extends StoredRecordMismatchError {
  constructor(public readonly certificateId: string) {
    super();
    this.name = "StandingRecordMissingError";
  }
}

/** A new certificate's ref: 32 random bytes as 64 lower-case hex, never derived from the licence. */
export function newStandingRef(): string {
  return randomBytes(32).toString("hex");
}

/** The certificate's `owner`: the licence reference (`refMessage`) sealed for the server, bound to the certificate's `ref`. */
export function sealStandingOwner(licenceId: string, ref: string): string {
  return encryptSecret(appKey("standing-owner"), refMessage(licenceId), ref);
}

/** The licence reference `owner` holds ("<chainId>:<contract hex>"), or null when it does not open with the app's key and this ref. */
export function openStandingOwner(owner: string, ref: string): string | null {
  try {
    return decryptSecret(appKey("standing-owner"), owner, ref);
  } catch {
    return null;
  }
}

/** A new certificate key: 32 random bytes, unpadded base64url (43 characters). */
export function newStandingKey(): string {
  return randomBytes(STANDING_KEY_BYTES).toString("base64url");
}

/** AES-256-GCM, random 12-byte IV, `ref` as associated data; base64url(IV || ciphertext || tag): the layout `openStanding` reads. */
export function sealStandingContent(content: StandingContent, key: string, ref: string): string {
  const raw = Buffer.from(key, "base64url");
  if (raw.length !== STANDING_KEY_BYTES) throw new Error("not a certificate key");
  const iv = randomBytes(STANDING_IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", raw, iv);
  cipher.setAAD(Buffer.from(ref, "utf8"));
  const data = Buffer.concat([cipher.update(canonicalize(content), "utf8"), cipher.final()]);
  return toBase64Url(new Uint8Array(Buffer.concat([iv, data, cipher.getAuthTag()])));
}

/** A certificate found in its Chamber's Registry and verified on-chain as that Chamber's. */
export interface VerifiedStanding {
  issuer: IssuerId;
  record: TarVersion;
  evidence: StandingEvidence;
}

/**
 * Every certificate of a licence in its Chamber's Registry, verified, oldest first.
 *
 * The chamber's certificates are listed with `find` by type (every one it ever issued), each kept at
 * its latest version, and each `owner` is opened with the app's key; those that name this licence
 * are verified on the chain. FAILS CLOSED: a record of the certificate type whose `owner` is missing,
 * malformed or does not open could be this licence's (one a measure must cancel), so it throws
 * StoredRecordMismatchError; so does a kept certificate that does not verify. Records of another
 * type are skipped. The Registry's or the chain's own errors are thrown as they are.
 *
 * Then the chamber's certificate index is checked against what the search returned
 * (`assertStandingComplete`, see the header): StandingRecordMissingError when a certificate anchored
 * on this chain was not returned; ChainError or DatabaseError when the check cannot be made. The
 * index is read BEFORE the search: a row exists only after its certificate was written to the
 * Registry, so a row seen first is returned by the search that follows when the Registry is sound,
 * even when a certificate is issued concurrently (no false "missing" on a read outside the unit).
 */
export async function standingOf(licenceId: string): Promise<VerifiedStanding[]> {
  if (!isTarId(licenceId)) return [];
  const { cfg, chain, registries } = backends();
  const { chainId, contract } = parseTarId(licenceId);
  if (chainId !== cfg.chainId) return [];
  const issuer = await chamberOf(contract);
  if (!issuer) return [];
  const trusted = (await trustedIssuers()).find((t) => t.id === issuer);
  if (!trusted) return [];
  const rows = await indexedStanding(issuer);
  const wanted = refMessage(licenceId);
  const latest = new Map<string, TarVersion>();
  for (const c of await registries[issuer].find({ "@type": STANDING_TYPE })) {
    const seen = latest.get(c.id);
    if (!seen || c.version > seen.version) latest.set(c.id, c);
  }
  const returned: string[] = [];
  const mine: TarVersion[] = [];
  for (const c of latest.values()) {
    const data = c.data as { "@type"?: unknown; ref?: unknown; owner?: unknown } | null;
    if (data?.["@type"] !== STANDING_TYPE) continue; // the text matched, but it is not a certificate
    returned.push(c.id);
    const parsed = standingPayloadSchema.safeParse(c.data);
    if (!parsed.success) throw new StoredRecordMismatchError();
    const owner = openStandingOwner(parsed.data.owner, parsed.data.ref);
    if (owner === null) throw new StoredRecordMismatchError();
    if (owner === wanted) mine.push(c);
  }
  const out: VerifiedStanding[] = [];
  if (mine.length > 0) {
    const transactions = await chain.transactionCount(trusted.wallet);
    for (const c of mine) {
      const evidence = await verifyStandingRecord({ id: c.id, version: c.version, data: c.data, checksum: c.checksum }, trusted, { chain, chainId: cfg.chainId }, transactions);
      if (!evidence) throw new StoredRecordMismatchError();
      out.push({ issuer, record: c, evidence });
    }
  }
  await assertStandingComplete(issuer, rows, returned, out);
  return out.sort((a, b) => a.evidence.deployedAtNonce - b.evidence.deployedAtNonce);
}

// --- The certificate index (see the header) -----------------------------------------------------

export interface StandingIndexRow {
  certificate_id: string;
  first_checksum: string;
}

/** Runs one statement on the index; any failure (pool, connection, SQL) is a DatabaseError. */
async function indexQuery<Row extends StandingIndexRow | Record<string, never>>(text: string, values: unknown[]): Promise<Row[]> {
  try {
    return await query<Row>(text, values);
  } catch (err) {
    throw err instanceof DatabaseError ? err : new DatabaseError("The certificate index cannot be read", { cause: err });
  }
}

/** Every index row of a chamber. Throws DatabaseError. */
export async function indexedStanding(issuer: IssuerId): Promise<StandingIndexRow[]> {
  return indexQuery<StandingIndexRow>("SELECT certificate_id, first_checksum FROM staff_standing_index WHERE chamber = $1", [issuer]);
}

/** Index a certificate. Idempotent (ON CONFLICT DO NOTHING on (certificate_id, first_checksum)). Throws DatabaseError. */
export async function indexStanding(issuer: IssuerId, certificateId: string, firstChecksum: string): Promise<void> {
  await indexQuery(
    "INSERT INTO staff_standing_index (chamber, certificate_id, first_checksum) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    [issuer, certificateId, firstChecksum.toLowerCase()],
  );
}

/**
 * Check the chamber's index rows (read before the search) against the certificates the search
 * returned (`returned`, every certificate-typed id, any licence). FAILS CLOSED:
 *  - a row whose certificate was not returned (`sameTar`, so `0x` and letter case do not matter) is
 *    looked up on the chain: its address holds a contract whose version 1 checksum is the row's ->
 *    StandingRecordMissingError (whatever its stage: a cancelled certificate gone from the search is
 *    a failure of the search all the same);
 *  - no contract there (`no_contract`), no version 1 (`no_such_version`), or another first checksum:
 *    the row is from an earlier chain -> ignored;
 *  - any other chain failure -> the ChainError as it is.
 * Then BACKFILL: each certificate of `verified` (this licence's, verified on the chain as the
 * chamber's) without a row is indexed with its version 1 checksum; a database failure there throws.
 */
async function assertStandingComplete(issuer: IssuerId, rows: StandingIndexRow[], returned: string[], verified: VerifiedStanding[]): Promise<void> {
  const { chain } = backends();
  for (const row of rows) {
    if (returned.some((id) => sameTar(id, row.certificate_id))) continue;
    if (!isTarId(row.certificate_id)) continue; // never written by issueStanding (it writes ids the Registry returned)
    let first: string;
    try {
      first = await chain.checksum(parseTarId(row.certificate_id).contract, 1);
    } catch (err) {
      if (err instanceof ChainError && (err.failure === "no_contract" || err.failure === "no_such_version")) continue; // an earlier chain's
      throw err;
    }
    if (sameChecksum(first, row.first_checksum)) {
      console.error(`[standing] certificate ${row.certificate_id} is anchored on the chain but the Registry's search did not return it`);
      throw new StandingRecordMissingError(row.certificate_id);
    }
    // Another first checksum at that address: an earlier chain's row.
  }
  for (const s of verified) {
    const first = s.evidence.proof.version === 1 && s.evidence.proof.onChain ? s.evidence.proof.onChain : await chain.checksum(s.evidence.contract, 1);
    if (rows.some((row) => sameTar(row.certificate_id, s.record.id) && sameChecksum(row.first_checksum, first))) continue;
    await indexStanding(issuer, s.record.id, first);
  }
}

const dto = (s: VerifiedStanding): StandingDto => ({
  id: s.record.id, stage: s.evidence.payload.stage, version: s.evidence.proof.version, deployedAtNonce: s.evidence.deployedAtNonce,
});

/** A licence's certificates for the office: ids and stages only (the server cannot read the rest). */
export async function listStanding(licenceId: string): Promise<StandingDto[]> {
  return (await standingOf(licenceId)).map(dto);
}

/**
 * Issue a good-standing certificate for a licence, addressed to `recipientId`. Inside the licence's
 * Chamber's serialised unit, in this order:
 *  1. the licence is not withdrawn and verifies on the server as `valid` today and as this Chamber's
 *     (else NotInGoodStandingError; a verification that cannot complete: the source's error);
 *  2. its measures are read in full (else MeasuresUnreadableError) and those in force taken
 *     (`measuresInForce`: imposed, ordered by decision day);
 *  3. its certificates are readable and the chamber's certificate index finds none missing (else
 *     StoredRecordMismatchError, StandingRecordMissingError among them; `standingOf`);
 *  4. a measure in force and `!options.mayReadMeasures`: RegistrarRequiredError;
 * then the certificate is anchored, stating those measures. The answer carries the key, the link's
 * path and the measures stated, once.
 */
export async function issueStanding(licenceId: string, recipientId: string, options: IssueStandingOptions, onStep?: StepListener): Promise<IssuedStanding> {
  const recipient = recipientById(recipientId);
  const { issuer } = await readLicence(licenceId);
  if (!recipient || !recipientAccepts(recipient, issuer)) throw new UnknownRecipientError();
  return serialise(issuer, async () => {
    const { registries } = backends();
    if (await findWithdrawal(licenceId, { fresh: true })) throw new NotInGoodStandingError();
    const verified = await verifyOnServer(licenceId);
    if (verified.verdict === "unverifiable") throw verificationFailure(verified.reason);
    if (verified.verdict !== "valid" || verified.trust.issuer !== issuer || !verified.latest || !verified.licence) throw new NotInGoodStandingError();
    const measures = await measuresInForce(licenceId);
    // The licence's certificates must be readable too: a change of the measures in force cancels
    // them first, so while one cannot be verified no measure can be imposed or closed, and a new
    // certificate would state measures that can no longer change (throws StoredRecordMismatchError).
    await standingOf(licenceId);
    if (measures.length > 0 && !options.mayReadMeasures) throw new RegistrarRequiredError();
    if (measures.length > MAX_STATED_MEASURES) throw new Error("More measures in force than a certificate states");

    const { rootId } = await ensureProfile(issuer);
    const ref = newStandingRef();
    const key = newStandingKey();
    const content = standingContentSchema.parse({
      licence: verified.tarId, licenceVersion: verified.latest.version, recipient: recipient.id, statement: STANDING_STATEMENT, issued: nowInstant(), measures,
    });
    const payload = standingIssuedSchema.parse({
      "@context": rootId, "@type": STANDING_TYPE, stage: "issued", ref, owner: sealStandingOwner(verified.tarId, ref), sealed: sealStandingContent(content, key, ref),
    });
    const { tar, checksum, contract } = await anchor(issuer, payload, () => registries[issuer].create(payload), onStep);
    // Index it now, still inside the unit (see the header). `checksum` is version 1's, confirmed
    // on-chain by `anchor`. When the insert fails (tried twice) the certificate is still ISSUED: it is
    // anchored, in the Registry, and its key exists only in this answer, so failing here would lose a
    // valid certificate's key. The answer says `indexed: false` and the server logs it; the next
    // `standingOf` of this licence indexes it (the backfill in assertStandingComplete).
    let indexed = true;
    try {
      await indexStanding(issuer, tar.id, checksum).catch(() => indexStanding(issuer, tar.id, checksum));
    } catch {
      indexed = false;
      console.error(`[standing] certificate ${tar.id} was issued, but the certificate index could not be updated`);
    }
    return {
      id: tar.id, version: tar.version, issuer, licence: verified.tarId, stage: "issued", checksum, contract,
      recipient: recipient.id, issued: content.issued, measures: content.measures, key, path: `${standingPath(tar.id)}#k=${key}`, indexed,
    };
  });
}

/**
 * The server's own verification could not be completed: reported as the source that failed (503),
 * never as "not in good standing", which would tell the office something it does not know.
 */
function verificationFailure(reason: VerdictReason): Error {
  if (reason === "registry_unreachable" || reason === "registry_behind" || reason === "profile_unreadable" || reason === "superseded_unreadable")
    return new RegistryError("registry_unreachable", "The Registry could not be read for the licence's check");
  return new ChainError(reason === "rpc_unreachable" ? "rpc_unreachable" : "unexpected", "The licence could not be verified on the chain");
}

/** Cancel one verified certificate inside the caller's unit (no serialise here). The new version keeps its `ref` and `owner`. */
async function cancelOne(issuer: IssuerId, s: VerifiedStanding, onStep?: StepListener): Promise<AnchoredStanding> {
  const { registries } = backends();
  const { rootId } = await ensureProfile(issuer);
  const { ref, owner } = s.evidence.payload;
  const payload = standingCancelledSchema.parse({ "@context": rootId, "@type": STANDING_TYPE, stage: "cancelled", ref, owner, date: nowInstant() });
  const { tar, checksum, contract } = await anchor(issuer, payload, () => registries[issuer].update(s.record.id, payload), onStep);
  return { id: tar.id, version: tar.version, issuer, licence: null, stage: "cancelled", checksum, contract };
}

/**
 * Cancel every ISSUED certificate of a licence, one write after another. Runs INSIDE the caller's
 * serialised unit (a measure write that changes the measures in force): never call it outside one.
 * Returns the cancelled ids.
 */
export async function cancelIssuedInUnit(issuer: IssuerId, licenceId: string, onStep?: StepListener): Promise<string[]> {
  const out: string[] = [];
  for (const s of await standingOf(licenceId)) {
    if (s.issuer !== issuer || s.evidence.payload.stage !== "issued") continue;
    out.push((await cancelOne(issuer, s, onStep)).id);
  }
  return out;
}

/**
 * Cancel one certificate (a registrar, one person). It must be a certificate of `chamber`, verified
 * on the chain, and still issued. In the Chamber's serialised unit.
 */
export async function cancelStanding(certificateId: string, chamber: IssuerId, onStep?: StepListener): Promise<AnchoredStanding> {
  if (!isTarId(certificateId)) throw new StandingNotFoundError();
  const { cfg, chain } = backends();
  if (parseTarId(certificateId).chainId !== cfg.chainId) throw new StandingNotFoundError();
  return serialise(chamber, async () => {
    if ((await chamberOf(parseTarId(certificateId).contract)) !== chamber) throw new StandingNotFoundError();
    const trusted = (await trustedIssuers()).find((t) => t.id === chamber);
    if (!trusted) throw new StandingNotFoundError();
    const tar = await readAnyTar(certificateId);
    const data = tar.data as { "@type"?: unknown } | null;
    if (data?.["@type"] !== STANDING_TYPE) throw new StandingNotFoundError();
    const evidence = await verifyStandingRecord({ id: tar.id, version: tar.version, data: tar.data, checksum: tar.checksum }, trusted, { chain, chainId: cfg.chainId });
    if (!evidence) throw new StoredRecordMismatchError();
    if (evidence.payload.stage !== "issued") throw new StandingAlreadyCancelledError();
    return cancelOne(chamber, { issuer: chamber, record: tar, evidence }, onStep);
  });
}

