/**
 * Sealed measure records on the server (see ../licence/measure): the keys, finding and verifying a
 * licence's measure records in its Chamber's Registry, the measures IN FORCE (`measuresInForce`:
 * the imposed ones, which a good-standing certificate states), and writing a record through that
 * Registry's write queue, as one unit with the cancellation of the licence's issued good-standing
 * certificates when the write changes the measures in force (a measure imposed, or an imposed one
 * closed; opening a procedure or dismissing one cancels nothing).
 *
 * The content is encrypted with `appKey("measure")` (AES-256-GCM, `encryptSecret`, the record's
 * `ref` bound as associated data); the `ref` is HMAC-SHA256 under `appKey("measure-ref")`. Both keys
 * derive from APP_SECRET, so a chamber that loses APP_SECRET can no longer read its measures, and
 * `measuresOf` then fails closed (`measures_unreadable`): no certificate is issued until it is back
 * (a certificate must state every measure in force, so it cannot be made from a partial read).
 *
 * The app's database keeps two things about measures: a registrar's proposal
 * (`staff_pending_actions.input` holds the proposed category in clear until and after it closes),
 * and the MEASURE INDEX (`staff_measure_index`): for every measure record this app created, the
 * chamber, the licence's key, the record's TAR id and the checksum of its version 1 as confirmed on
 * the chain. Nothing else: no stage, no category. The audit log never holds the category (admins read it).
 *
 * Why the index: `measuresOf` finds records with the Registry's `find`. The chain protects a record
 * against being ALTERED, not against its files being DELETED from the store, and a deleted record is
 * simply not found. Every reader that decides from a licence's measures therefore also checks the
 * index against the chain (`assertMeasuresComplete`): a record the index names, whose contract on
 * THIS chain still holds that first checksum, but which the Registry no longer returns, makes the
 * read fail closed (`missing`). Rows whose address holds no contract, or another first checksum, are
 * from an earlier chain (local chain addresses repeat after a wipe) and are ignored.
 */
import { createHmac } from "node:crypto";
import type { AnchoredMeasure, MeasureDto } from "../standing-types";
import type { StatedMeasure } from "../licence/standing";
import { canonicalize } from "../registry/canonical";
import type { TarVersion } from "../registry/client";
import { deploymentNonce } from "../registry/chain";
import { isTarId, parseTarId, sameTar, type Address } from "../registry/tar-id";
import {
  MEASURE_TYPE, applyMeasure, changesMeasuresInForce, isInForce, measurePayloadSchema, verifyMeasure,
  type MeasureContent, type MeasureEvidence, type MeasureInput, type MeasurePayload,
} from "../licence/measure";
import { ISSUER_IDS, type IssuerId } from "../licence/profile";
import { decryptSecret, encryptSecret } from "./auth/crypto";
import { appKey } from "./auth/secret";
import { cancelIssuedInUnit } from "./standing-service";
import { sameChecksum } from "../registry/canonical";
import { ChainError } from "../registry/chain";
import { query } from "./db";
import { licenceKey } from "./auth/pending";
import {
  WithdrawnError, anchor, backends, ensureProfile, findWithdrawal, readLicence, readLicenceFrom, serialise, trustedIssuers,
  type StepListener,
} from "./service";

/**
 * A licence's measures could not be read in full: the Registry, the chain or the app's database did
 * not answer (`source`); a record that is the licence's measure (its `ref` and type) does not verify
 * on the chain or does not open with the app's key (`record`); or a record the measure index names,
 * anchored on this chain, is no longer in the Registry (`missing`). Nothing that depends on the
 * measures (a good-standing certificate, which states those in force) may go ahead. Answered as
 * `measures_unreadable` (503).
 */
export class MeasuresUnreadableError extends Error {
  constructor(public readonly why: "source" | "record" | "missing") {
    super("The licence's measures could not be read");
    this.name = "MeasuresUnreadableError";
  }
}

/**
 * A new measure record was written and confirmed on-chain, but its row in the measure index could not
 * be written. The record exists and counts; only the protection against its later deletion from the
 * store is missing until the next complete read indexes it.
 */
export class MeasureIndexError extends Error {
  constructor(public readonly measureId: string, options?: { cause?: unknown }) {
    super(`Measure ${measureId} was recorded, but the measure index could not be updated`, options);
    this.name = "MeasureIndexError";
  }
}

/** The measure record named in an action is not one of this licence's verified records. Answered as `not_found`. */
export class MeasureNotFoundError extends Error {
  constructor() {
    super("No such measure record for this licence");
    this.name = "MeasureNotFoundError";
  }
}

/**
 * "<chainId>:<contract, lower case, no 0x>": the licence reference. The measure ref is an HMAC of it;
 * a good-standing certificate's `owner` is this text sealed for the server (./standing-service).
 */
export function refMessage(licenceId: string): string {
  const { chainId, contract } = parseTarId(licenceId);
  return `${chainId}:${contract.slice(2).toLowerCase()}`;
}

/** The licence's measure ref: 64 hex. The same for every spelling of its id; different for every licence. */
export function measureRef(licenceId: string): string {
  return createHmac("sha256", appKey("measure-ref")).update(refMessage(licenceId), "utf8").digest("hex");
}

/** The content sealed for its record (`ref` bound as associated data, so a seal cannot be moved to another record). */
export function sealMeasure(content: MeasureContent, ref: string): string {
  return encryptSecret(appKey("measure"), canonicalize(content), ref);
}

/** The content's text, or null when the seal does not open with the app's key and this ref. */
export function openMeasure(sealed: string, ref: string): string | null {
  try {
    return decryptSecret(appKey("measure"), sealed, ref);
  } catch {
    return null;
  }
}

/** A measure record of a licence, found in its Chamber's Registry, verified on-chain and opened. */
export interface VerifiedMeasure {
  issuer: IssuerId;
  record: TarVersion<MeasurePayload>;
  evidence: MeasureEvidence;
}

/**
 * Every measure record of a licence, verified, oldest first. FAILS CLOSED: throws
 * MeasuresUnreadableError when the Registry or the chain cannot be read, or when any record in the
 * Chamber's Registry carrying this licence's `ref` and the measure type cannot be verified (another
 * wallet's, its stored copy altered, an old version presented as the latest, a seal that does not
 * open, content naming another licence). A record whose `ref` or type differs is simply not this
 * licence's. A licence that no chamber's wallet deployed has no measures (none can be verified).
 *
 * Only the Chamber whose wallet deployed the licence is searched. A record deleted from the store
 * outright cannot be detected here (nothing here lists a licence's measures but the store itself):
 * deciders use `completeMeasuresOf`, which adds the measure index. This function reads no database.
 */
export async function measuresOf(licenceId: string): Promise<VerifiedMeasure[]> {
  if (!isTarId(licenceId)) return [];
  const { cfg, chain, registries } = backends();
  try {
    const { chainId, contract } = parseTarId(licenceId);
    if (chainId !== cfg.chainId) return [];
    const issuer = await chamberOf(contract);
    if (!issuer) return [];
    const trusted = (await trustedIssuers()).find((t) => t.id === issuer);
    if (!trusted) return [];
    const ref = measureRef(licenceId);
    const found = await registries[issuer].find({ ref });
    const latest = new Map<string, TarVersion>();
    for (const c of found) {
      const seen = latest.get(c.id);
      if (!seen || c.version > seen.version) latest.set(c.id, c);
    }
    const transactions = await chain.transactionCount(trusted.wallet);
    const out: VerifiedMeasure[] = [];
    for (const c of latest.values()) {
      const data = c.data as { "@type"?: unknown; ref?: unknown } | null;
      if (data?.["@type"] !== MEASURE_TYPE || data.ref !== ref) continue; // not this licence's measure record
      const evidence = await verifyMeasure(
        { id: c.id, version: c.version, data: c.data, checksum: c.checksum }, licenceId, trusted, { chain, chainId: cfg.chainId }, ref, openMeasure, transactions,
      );
      if (!evidence) throw new MeasuresUnreadableError("record");
      out.push({ issuer, record: { ...c, data: measurePayloadSchema.parse(c.data) }, evidence });
    }
    return out.sort((a, b) => a.evidence.deployedAtNonce - b.evidence.deployedAtNonce);
  } catch (err) {
    if (err instanceof MeasuresUnreadableError) throw err;
    // A Registry or a chain that cannot be read, or an app key that cannot be derived: nothing can be said.
    throw new MeasuresUnreadableError("source");
  }
}

/**
 * Which chamber's wallet deployed this contract, from the wallets' transaction counts read NOW.
 * Not `deployerOf`, whose counts are cached for a few seconds: a licence issued a moment ago would
 * look like no chamber's, and its measures like none at all (fail open).
 */
export async function chamberOf(contract: Address): Promise<IssuerId | null> {
  const { cfg, chain } = backends();
  for (const id of ISSUER_IDS) {
    const wallet = cfg.issuers[id].wallet;
    if (deploymentNonce(wallet, contract, await chain.transactionCount(wallet)) !== null) return id;
  }
  return null;
}

// --- The measure index (see the header) ---------------------------------------------------------

export interface MeasureIndexRow {
  measure_id: string;
  first_checksum: string;
}

/** The index rows of this chamber for this licence (any spelling of its id). Throws on a database failure. */
export async function indexedMeasures(issuer: IssuerId, licenceId: string): Promise<MeasureIndexRow[]> {
  return query<MeasureIndexRow>(
    "SELECT measure_id, first_checksum FROM staff_measure_index WHERE chamber = $1 AND licence_key = $2",
    [issuer, licenceKey(licenceId)],
  );
}

/**
 * Index a measure record. Idempotent (ON CONFLICT DO NOTHING on (measure_id, first_checksum)): a
 * retry, or the backfill below meeting a row that is already there, adds nothing. Throws on a
 * database failure.
 */
export async function indexMeasure(issuer: IssuerId, licenceId: string, measureId: string, firstChecksum: string): Promise<void> {
  await query(
    `INSERT INTO staff_measure_index (chamber, licence_key, licence_id, measure_id, first_checksum)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
    [issuer, licenceKey(licenceId), licenceId, measureId, firstChecksum.toLowerCase()],
  );
}

/**
 * Check a licence's verified measures against the index. FAILS CLOSED:
 *  - every row whose record is not among `verified` (`sameTar`, so `0x` and letter case do not
 *    matter) is looked up on the chain: if its address holds a contract whose version 1 checksum is
 *    the row's, the record exists on THIS chain and the Registry no longer returns it
 *    -> MeasuresUnreadableError("missing"), whatever stage it had (closed included: a deleted record
 *    is a failure in itself);
 *  - no contract there (`no_contract`), or that contract has no version 1 (a real revert,
 *    `no_such_version`), or another first checksum: the row is from an earlier chain -> ignored;
 *  - the chain or the database cannot be read -> MeasuresUnreadableError("source").
 * `rows` may be passed when already read (they must be read BEFORE the Registry, see completeMeasuresOf).
 *
 * Then BACKFILL: a verified record with no row (created before the index existed, or whose row's
 * insert failed after the write) is indexed now, with its version 1 checksum read from the chain. It
 * is the chamber's own verified record, so indexing it is safe; a failure here also fails closed.
 */
export async function assertMeasuresComplete(
  issuer: IssuerId, licenceId: string, verified: VerifiedMeasure[], rows?: MeasureIndexRow[],
): Promise<void> {
  const { chain } = backends();
  try {
    const indexed = rows ?? (await indexedMeasures(issuer, licenceId));
    for (const row of indexed) {
      if (verified.some((m) => sameTar(m.record.id, row.measure_id))) continue;
      if (!isTarId(row.measure_id)) continue; // never written by recordMeasure (it writes ids the Registry returned)
      let first: string;
      try {
        first = await chain.checksum(parseTarId(row.measure_id).contract, 1);
      } catch (err) {
        if (err instanceof ChainError && (err.failure === "no_contract" || err.failure === "no_such_version")) continue; // an earlier chain's
        throw err;
      }
      if (sameChecksum(first, row.first_checksum)) throw new MeasuresUnreadableError("missing");
      // Another first checksum at that address: an earlier chain's row.
    }
    for (const m of verified) {
      const first = m.evidence.proof.version === 1 && m.evidence.proof.onChain ? m.evidence.proof.onChain : await chain.checksum(m.evidence.contract, 1);
      if (indexed.some((row) => sameTar(row.measure_id, m.record.id) && sameChecksum(row.first_checksum, first))) continue;
      await indexMeasure(issuer, licenceId, m.record.id, first);
    }
  } catch (err) {
    if (err instanceof MeasuresUnreadableError) throw err;
    throw new MeasuresUnreadableError("source");
  }
}

/**
 * Every measure record of a licence, verified AND checked complete against the index
 * (`assertMeasuresComplete`). The one read for anything that decides from a licence's measures.
 * The index is read BEFORE the Registry: a row exists only after its record was written to the
 * Registry, so a row seen first is always found by the `find` that follows, even when a measure is
 * recorded concurrently (no false "missing" on a read outside the chamber's unit).
 * Throws MeasuresUnreadableError.
 */
export async function completeMeasuresOf(licenceId: string): Promise<VerifiedMeasure[]> {
  if (!isTarId(licenceId)) return [];
  const { cfg } = backends();
  let issuer: IssuerId | null;
  let rows: MeasureIndexRow[];
  try {
    const { chainId, contract } = parseTarId(licenceId);
    if (chainId !== cfg.chainId) return [];
    issuer = await chamberOf(contract);
    if (!issuer) return [];
    rows = await indexedMeasures(issuer, licenceId);
  } catch {
    throw new MeasuresUnreadableError("source");
  }
  const verified = await measuresOf(licenceId);
  await assertMeasuresComplete(issuer, licenceId, verified, rows);
  return verified;
}

/**
 * The measures in force among verified records: every `imposed` one (all seven categories), as a
 * certificate states it, ordered by the day it was decided, then by the order of its record
 * (`deployedAtNonce`). Opened procedures and closed records are left out.
 */
export function inForce(verified: VerifiedMeasure[]): StatedMeasure[] {
  return verified
    .filter((m) => isInForce(m.evidence.content.stage) && m.evidence.content.measure !== null)
    .sort((a, b) => (a.evidence.content.decided < b.evidence.content.decided ? -1 : a.evidence.content.decided > b.evidence.content.decided ? 1 : a.evidence.deployedAtNonce - b.evidence.deployedAtNonce))
    .map((m) => ({ measure: m.evidence.content.measure as NonNullable<MeasureContent["measure"]>, decided: m.evidence.content.decided }));
}

/** A licence's measures in force, read in full (`completeMeasuresOf`). Throws MeasuresUnreadableError. */
export async function measuresInForce(licenceId: string): Promise<StatedMeasure[]> {
  return inForce(await completeMeasuresOf(licenceId));
}

/** As the office sees a measure (registrars and the system actor only: `measures.read`). */
export function measureDto(m: VerifiedMeasure): MeasureDto {
  const c = m.evidence.content;
  return {
    id: m.record.id, version: m.evidence.proof.version, licence: c.licence, stage: c.stage, measure: c.measure, decided: c.decided,
    closedAs: c.closedAs, date: c.date, deployedAtNonce: m.evidence.deployedAtNonce,
  };
}

/** A licence's measures for the office, oldest first. Throws MeasuresUnreadableError. */
export async function listMeasures(licenceId: string): Promise<MeasureDto[]> {
  return (await completeMeasuresOf(licenceId)).map(measureDto);
}

/**
 * Record a measure on a licence: create a record (open a procedure, or impose a measure), or write a
 * new version of one (impose on an opened procedure, close). In the licence's Chamber's own Registry,
 * through its write queue, as ONE unit (`serialise`) with:
 *  - the checks: the licence is that Chamber's and not withdrawn; its measures read in full (fail
 *    closed); the action fits the record as it stands now (`applyMeasure`); the record named exists;
 *  - when the write changes the licence's measures in force (`changesMeasuresInForce`: a measure
 *    imposed, new or on an opened procedure; an imposed measure closed as served or overturned):
 *    the cancellation of every ISSUED good-standing certificate of the licence, one write after
 *    another, BEFORE the measure is written, because each states the measures in force on its day
 *    of issue. Opening a procedure, or closing an opened one as dismissed, cancels nothing (neither
 *    is ever stated). Cancelled first on purpose: should the measure's write then fail, a
 *    certificate was cancelled for nothing (the office issues a new one); the other order could
 *    leave a current certificate stating measures that are no longer the ones in force. No
 *    certificate can be issued in between: issuing runs in the same unit.
 */
export async function recordMeasure(licenceId: string, input: MeasureInput, onStep?: StepListener): Promise<AnchoredMeasure> {
  const { issuer } = await readLicence(licenceId);
  return serialise(issuer, async () => {
    const { registries } = backends();
    if (await findWithdrawal(licenceId, { fresh: true })) throw new WithdrawnError();
    const current = await readLicenceFrom(issuer, licenceId);
    const measures = await completeMeasuresOf(current.id);
    let existing: VerifiedMeasure | null = null;
    if (input.measureId !== null) {
      existing = measures.find((m) => sameTar(m.record.id, input.measureId as string)) ?? null;
      if (!existing) throw new MeasureNotFoundError();
    }
    const content = applyMeasure(existing?.evidence.content ?? null, current.id, input);
    const { rootId } = await ensureProfile(issuer);
    // A version keeps the record's own ref (the licence id inside names the licence in any spelling).
    const ref = existing?.record.data.ref ?? measureRef(current.id);
    const payload = measurePayloadSchema.parse({ "@context": rootId, "@type": MEASURE_TYPE, ref, sealed: sealMeasure(content, ref) });

    const cancelled = changesMeasuresInForce(existing?.evidence.content.stage ?? null, content.stage)
      ? await cancelIssuedInUnit(issuer, current.id, onStep)
      : [];
    const registry = registries[issuer];
    const { tar, checksum, contract } = await anchor(
      issuer, payload, () => (existing ? registry.update(existing.record.id, payload) : registry.create(payload)), onStep,
    );
    let indexed = true;
    if (!existing) {
      // A NEW record: index it now, still inside the unit, so a later deletion of its files from the
      // store is noticed (assertMeasuresComplete). `checksum` is version 1's, confirmed on-chain by
      // `anchor`. When the insert fails (tried twice) the measure is still RECORDED: it is anchored and
      // in the Registry, so certificates state it (the safe direction). The answer says `indexed:
      // false` and the server logs it loudly; failing the action here would mark an approved proposal
      // as failed although the measure exists, and invite a second, duplicate record. The next
      // complete read of this licence's measures indexes it (the backfill in assertMeasuresComplete).
      try {
        await indexMeasure(issuer, current.id, tar.id, checksum).catch(() => indexMeasure(issuer, current.id, tar.id, checksum));
      } catch (err) {
        indexed = false;
        console.error(`[measures] ${new MeasureIndexError(tar.id, { cause: err }).message}`);
      }
    }
    return { id: tar.id, version: tar.version, issuer, licence: current.id, stage: content.stage, checksum, contract, cancelledCertificates: cancelled, indexed };
  });
}
