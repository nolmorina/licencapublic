/**
 * Sealed measure records: a measure of a chamber's Ethical Council, or a procedure it opened, that
 * leaves the licence valid (Law 04/L-150 Art. 25) and must never be public.
 *
 * Each measure (or opened procedure) is a TAR in the chamber's OWN Registry, anchored by its own
 * wallet like a licence, so the chain holds a checksum of every version: a measure cannot later be
 * deleted from the contract, rewritten or backdated without the stored copy failing its check. Its
 * content is ENCRYPTED with a key only the app holds (`appKey("measure")`, AES-256-GCM), so the
 * stored record says nothing to anyone who reads the Registry's store or its public reads:
 *
 *   { "@context": <the chamber's root schema TAR id>, "@type": "LicenceMeasure",
 *     "ref": <64 hex: HMAC-SHA256(appKey("measure-ref"), "<chainId>:<licence contract, lower case, no 0x>")>,
 *     "sealed": <encryptSecret(appKey("measure"), JCS of the content, context = ref)> }
 *
 * `ref` lets the app find a licence's measure records with the Registry's `find` (a substring
 * match) without the licence's id appearing anywhere in them: only the app can compute it. The
 * content, once opened, names the licence itself, and must name the one asked about.
 *
 * Temporary or permanent withdrawal of the licence is NOT a measure here: that is the licence's own
 * suspend or revoke event, which is public by design.
 *
 * This module is pure (no node:crypto): the shape, the transitions and the chain checks. The key
 * lives on the server (../server/measure-service), which passes the decryption in.
 */
import { z } from "zod";
import { ChainError, deploymentNonce, type ChainReader } from "../registry/chain";
import { isTarId, parseTarId, sameTar, type Address } from "../registry/tar-id";
import { isoInstant, todayDate } from "./types";
import { proveVersion, type FetchedNotice, type TrustedIssuer, type VersionProof } from "./verify";

export const MEASURE_TYPE = "LicenceMeasure";

/**
 * Where a measure record stands. Only an `imposed` measure is IN FORCE: a good-standing certificate
 * states it. An `opened` procedure (nothing decided yet) and a `closed` record are never stated.
 */
export const MEASURE_STAGES = ["opened", "imposed", "closed"] as const;
export type MeasureStage = (typeof MEASURE_STAGES)[number];

/**
 * The measures of Art. 25 that leave the licence valid. Suspension and revocation are not here:
 * they are the licence's own events.
 */
export const MEASURE_CATEGORIES = [
  "collegial_recommendation", "apology_to_patient", "critique", "public_critique", "mandatory_training", "mandatory_treatment", "fine",
] as const;
export type MeasureCategory = (typeof MEASURE_CATEGORIES)[number];

/** How a record was closed: the measure overturned (on appeal) or served; the procedure dismissed. */
export const MEASURE_CLOSINGS = ["overturned", "served", "dismissed"] as const;
export type MeasureClosing = (typeof MEASURE_CLOSINGS)[number];

/** What the office does: open a procedure, impose a measure (new, or on an opened procedure), close one. */
export const MEASURE_ACTIONS = ["open", "impose", "close"] as const;
export type MeasureAction = (typeof MEASURE_ACTIONS)[number];

const tarIdString = z.string().refine((s) => isTarId(s), "tar_id");

/** A real calendar day, "YYYY-MM-DD". */
function isCalendarDay(text: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}
export const calendarDay = z.string().refine(isCalendarDay, "date");

/** 64 lower-case hex characters (an HMAC-SHA256). */
export const refString = z.string().regex(/^[0-9a-f]{64}$/, "ref");
/** `encryptSecret`'s "v1.<iv>.<tag>.<data>", base64url; capped (a measure's content is a few hundred bytes). */
const sealedString = z.string().max(4096).regex(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, "sealed");

/** The record as stored in its TAR. `strictObject`: anything else (a name, a number in clear) makes it not a measure record. */
export const measurePayloadSchema = z.strictObject({
  "@context": tarIdString,
  "@type": z.literal(MEASURE_TYPE),
  ref: refString,
  sealed: sealedString,
});
export type MeasurePayload = z.infer<typeof measurePayloadSchema>;

/** The content inside `sealed`. Strict: it is exactly what the office decided, nothing more. */
export const measureContentSchema = z.strictObject({
  /** The licence's TAR id, exactly as the Registry returned it. */
  licence: tarIdString,
  stage: z.enum(MEASURE_STAGES),
  measure: z.enum(MEASURE_CATEGORIES).nullable(),
  /** The day of the council's decision (or of the opening of the procedure). */
  decided: calendarDay,
  closedAs: z.enum(MEASURE_CLOSINGS).nullable(),
  /** When this version was written, UTC, to the second. */
  date: isoInstant,
}).refine((c) => {
  if (c.stage === "opened") return c.measure === null && c.closedAs === null;
  if (c.stage === "imposed") return c.measure !== null && c.closedAs === null;
  return c.closedAs !== null;
}, "stage");
export type MeasureContent = z.infer<typeof measureContentSchema>;

/** True when stored data is (or claims to be) a measure record: the public reads refuse it by its type alone. */
export function isMeasureRecord(data: unknown): boolean {
  return typeof data === "object" && data !== null && (data as Record<string, unknown>)["@type"] === MEASURE_TYPE;
}

/** True while the record's measure is in force: a good-standing certificate issued now states it. */
export const isInForce = (stage: MeasureStage) => stage === "imposed";

/**
 * True when writing a record that goes from `before` (null: a new record) to `after` changes the set
 * of the licence's measures in force: a measure imposed (new, or on an opened procedure), or an
 * imposed measure closed. Then every issued certificate of the licence states something no longer
 * true and is cancelled. Opening a procedure, or dismissing an opened one, changes nothing.
 */
export const changesMeasuresInForce = (before: MeasureStage | null, after: MeasureStage) =>
  (before !== null && isInForce(before)) !== isInForce(after);

/**
 * What the office asks for (a direct write by the system actor, or a registrar's proposal): the
 * same inputs either way. `measureId` is null to create a record (open or impose), the record's TAR
 * id to change one (impose on an opened procedure, close).
 */
export const measureInputSchema = z.strictObject({
  action: z.enum(MEASURE_ACTIONS),
  measureId: tarIdString.nullable(),
  measure: z.enum(MEASURE_CATEGORIES).nullable(),
  decided: calendarDay,
  closedAs: z.enum(MEASURE_CLOSINGS).nullable(),
}).refine((i) => {
  if (i.action === "open") return i.measureId === null && i.measure === null && i.closedAs === null;
  if (i.action === "impose") return i.measure !== null && i.closedAs === null;
  return i.measureId !== null && i.measure === null && i.closedAs !== null;
}, "action");
export type MeasureInput = z.infer<typeof measureInputSchema>;

/** Thrown when an action does not fit the record as it stands (closed is final; a date that goes back). Nothing is written. */
export class MeasureTransitionError extends Error {
  constructor(public readonly why: "not_allowed" | "decided") {
    super(`The measure cannot change this way: ${why}`);
    this.name = "MeasureTransitionError";
  }
}

/**
 * The content of the next version (or of a new record when `current` is null), checked against
 * the rules:
 *  - a new record is `opened` (action open) or `imposed` (action impose); close needs a record;
 *  - `opened` -> `imposed` or `closed`; `imposed` -> `closed`; `closed` is final;
 *  - closing keeps the measure the record had; an opened procedure closes only as `dismissed`, an
 *    imposed measure only as `overturned` or `served`;
 *  - `decided` is never in the future (Kosovo day) and never before the current version's.
 */
export function applyMeasure(current: MeasureContent | null, licenceId: string, input: MeasureInput, now: Date = new Date()): MeasureContent {
  if (input.decided > todayDate(now)) throw new MeasureTransitionError("decided");
  const date = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  if (current === null) {
    if (input.measureId !== null || input.action === "close") throw new MeasureTransitionError("not_allowed");
    return measureContentSchema.parse({
      licence: licenceId, stage: input.action === "open" ? "opened" : "imposed", measure: input.measure, decided: input.decided, closedAs: null, date,
    });
  }
  if (input.measureId === null) throw new MeasureTransitionError("not_allowed");
  if (input.decided < current.decided) throw new MeasureTransitionError("decided");
  if (input.action === "impose" && current.stage === "opened")
    return measureContentSchema.parse({ ...current, stage: "imposed", measure: input.measure, decided: input.decided, closedAs: null, date });
  if (input.action === "close" && current.stage !== "closed") {
    const fits = current.stage === "opened" ? input.closedAs === "dismissed" : input.closedAs === "overturned" || input.closedAs === "served";
    if (!fits) throw new MeasureTransitionError("not_allowed");
    return measureContentSchema.parse({ ...current, stage: "closed", decided: input.decided, closedAs: input.closedAs, date });
  }
  throw new MeasureTransitionError("not_allowed");
}

// --- Verification of a measure record -------------------------------------------------------------

export interface MeasureEvidence {
  /** The measure record's TAR id. */
  recordId: string;
  contract: Address;
  /** The opened content, checked to name this licence. */
  content: MeasureContent;
  /** The record's latest version, checked against its contract. */
  proof: VersionProof;
  /** Which transaction of the Chamber's wallet deployed the record's contract. */
  deployedAtNonce: number;
}

/** Opens `sealed` (bound to `ref`); null when it cannot be opened (wrong key, altered, another record's). */
export type OpenSealed = (sealed: string, ref: string) => string | null;

/**
 * Check a measure record of the licence `licenceId` against the chain, as one issuer's: the rules of
 * `verifyWithdrawalNotice`, plus the seal:
 *  - the licence's contract was deployed by that issuer's wallet;
 *  - the record's contract was deployed by the SAME wallet, and owner() names it;
 *  - the record is that contract's latest version (`totalVersions()`) and its content matches the
 *    checksum there;
 *  - the stored record is strictly shaped, its `ref` is `expectedRef` (recomputed by the server for
 *    this licence), and its @context is a TAR deployed by the same wallet (the root schema when known);
 *  - the seal opens with the app's key, the content is strictly shaped and names exactly this licence.
 * Returns the evidence, or null when any of it fails. Null comes only from a definitive answer; any
 * other chain failure (rpc_unreachable, unexpected) is thrown.
 */
export async function verifyMeasure(
  record: FetchedNotice, licenceId: string, issuer: TrustedIssuer, deps: { chain: ChainReader; chainId: number },
  expectedRef: string, open: OpenSealed, transactions?: number,
): Promise<MeasureEvidence | null> {
  if (!isTarId(record.id) || !isTarId(licenceId)) return null;
  const { chainId, contract } = parseTarId(record.id);
  const licence = parseTarId(licenceId);
  if (chainId !== deps.chainId || licence.chainId !== deps.chainId || contract === licence.contract) return null;
  const wallet = issuer.wallet.toLowerCase() as Address;
  const count = transactions ?? (await deps.chain.transactionCount(wallet));
  if (deploymentNonce(wallet, licence.contract, count) === null) return null;
  const nonce = deploymentNonce(wallet, contract, count);
  if (nonce === null) return null;

  const parsed = measurePayloadSchema.safeParse(record.data);
  if (!parsed.success || parsed.data.ref !== expectedRef) return null;
  const context = parseTarId(parsed.data["@context"]);
  if (context.chainId !== deps.chainId || deploymentNonce(wallet, context.contract, count) === null) return null;
  if (issuer.rootId && !sameTar(parsed.data["@context"], issuer.rootId)) return null;

  let state;
  try {
    state = await deps.chain.state(contract);
  } catch (err) {
    if (err instanceof ChainError && err.failure === "no_contract") return null;
    throw err;
  }
  if (state.owner !== wallet || !Number.isInteger(record.version) || record.version !== state.totalVersions) return null;
  let proof: VersionProof;
  try {
    proof = await proveVersion(deps.chain, contract, record.version, record.data, record.checksum);
  } catch (err) {
    if (err instanceof ChainError && err.failure === "no_such_version") return null;
    throw err;
  }
  if (!proof.match) return null;

  const text = open(parsed.data.sealed, parsed.data.ref);
  if (text === null) return null;
  let content: MeasureContent;
  try {
    const opened = measureContentSchema.safeParse(JSON.parse(text));
    if (!opened.success) return null;
    content = opened.data;
  } catch {
    return null;
  }
  if (!sameTar(content.licence, licenceId)) return null;
  return { recordId: record.id, contract, content, proof, deployedAtNonce: nonce };
}
