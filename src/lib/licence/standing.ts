/**
 * Good-standing certificates: issued on request for one licence and addressed to one receiving
 * authority (a licensing office abroad), saying that on the day of issue the licence was valid and
 * STATING every measure of the chamber's Ethical Council then in force on it (decided by the owner
 * 2026-11-27, on the model of the UK NMC's certificate of current professional status). A measure in
 * force is one whose record is `imposed`, of any of the seven categories (../licence/measure). An
 * opened procedure (nothing decided) and a closed measure (served, overturned, dismissed) are never
 * stated, and no measure stops a certificate from being issued: only a licence that is not valid
 * today does. The list may be empty ("no measure in force").
 *
 * Who may issue one: officers and registrars while no measure is in force; while one is, only an
 * actor allowed to read measures (`measures.read`: registrars, the system actor), because whoever
 * issues the certificate receives its key and can read what it states (../server/standing-service).
 *
 * A certificate states the measures as they were on the day of issue. When the set of the licence's
 * measures in force changes (one imposed, or an imposed one closed), every issued certificate of the
 * licence is cancelled in the same serialised unit, before the measure is written
 * (../server/measure-service), so no certificate stays current that states something no longer true.
 *
 * A certificate is a TAR of its own in the chamber's own Registry, anchored by the chamber's wallet.
 * It is never shown on or linked from the licence. Its content is ENCRYPTED with a key that exists
 * only in the certificate's link, so only someone holding the link (the holder, and the authority
 * they send it to) can read whose certificate it is and for whom:
 *
 *   version 1  { "@context": <the chamber's root schema TAR id>, "@type": "GoodStandingCertificate",
 *                "stage": "issued", "ref": <64 hex>, "owner": <v1.iv.tag.data>,
 *                "sealed": <base64url(IV || ciphertext || tag)> }
 *   version 2  { "@context", "@type", "stage": "cancelled", "ref", "owner", "date": <instant> }   (final)
 *
 * `ref` is 32 RANDOM bytes as 64 lower-case hex, made new for each certificate when it is issued and
 * repeated unchanged in its cancelled version. It is the associated data of `sealed` (and of
 * `owner`), so a seal cannot be moved to another certificate; it says nothing about the licence, and
 * two certificates of one licence share no value but `@context`, `@type` and `stage`.
 *
 * `owner` says which licence the certificate belongs to, for the SERVER only:
 * `encryptSecret(appKey("standing-owner"), "<chainId>:<licence contract, lower case, no 0x>", ref)`
 * (AES-256-GCM under a key derived from APP_SECRET, a random 12-byte IV, `ref` as associated data;
 * "v1.<iv>.<tag>.<ciphertext>", each part base64url). The random IV makes two certificates of one
 * licence differ here too. The browser never reads it.
 *
 * COST AND WHAT REMAINS. The app finds a licence's certificates by listing ALL of its chamber's
 * certificates (`find` by type), keeping each one's latest version and opening every `owner`
 * (`standingOf` in ../server/standing-service): every list, every issue and every measure reads
 * every certificate the chamber ever issued. A certificate whose `owner` does not open cannot be
 * attributed to a licence, so the read fails closed. What anyone can still see on the chain: that a
 * record is a certificate of the chamber, when it was issued and when cancelled; and the certificates
 * one measure cancels are written one after another inside one unit, so their close timing still
 * relates them to each other (not to the licence or the holder).
 *
 * THE KEY AND THE LINK. The key is 32 random bytes (AES-256), made by the server for each
 * certificate, returned once in the issue answer, and never stored or logged. It travels as
 * unpadded base64url (43 characters) in the link's FRAGMENT, which a browser never sends to a
 * server: `<base>/c/<certificate TAR id>#k=<key>`. `sealed` is AES-256-GCM, 12-byte random IV,
 * 128-bit tag, the `ref` text (UTF-8) as associated data, encoded as base64url(IV || ciphertext ||
 * tag); WebCrypto decrypts that layout as it is (ciphertext with the tag appended). The content is
 * the JSON text (JCS) of
 *
 *   { licence, licenceVersion, recipient, statement: "v2", issued,
 *     measures: [{ measure: <category>, decided: "YYYY-MM-DD" }, ...] }
 *
 * `measures` is always present: every measure in force on the day of issue, ordered by the day it was
 * decided and then by the order of its record, at most MAX_STATED_MEASURES; empty when none is.
 * Statement "v1" (no `measures`) is not accepted: no v1 certificate was ever issued on a register in use.
 *
 * Verification (`verifyStanding`) runs unchanged in the browser and in Node, like `verifyLicence`:
 * the certificate is proved against the chain like a withdrawal notice, opened with the link's key,
 * and then the LICENCE it names is verified in full, as of now. So a certificate whose licence has
 * since been suspended, revoked or withdrawn is "not current", whatever it said on the day. A current
 * certificate that states measures is still `current`; the result carries them (`measures`) for the
 * page to show.
 */
import { z } from "zod";
import { ChainError, deploymentNonce, type ChainReader } from "../registry/chain";
import { isTarId, parseTarId, sameTar, type Address } from "../registry/tar-id";
import type { IssuerId } from "./profile";
import { fromBase64Url, toBase64Url } from "./holder-key";
import { SoftCryptoUnavailable, pickEngine, softAesGcmDecrypt, softAesGcmEncrypt, type CryptoEngine } from "./soft-crypto";
import { MEASURE_CATEGORIES, calendarDay } from "./measure";
import { isoInstant, todayDate } from "./types";
import { proveVersion, verifyLicence, type FetchedVersion, type TrustedIssuer, type VerificationResult, type Verdict, type VerifierDeps, type VersionProof } from "./verify";

export const STANDING_TYPE = "GoodStandingCertificate";
/** The wording of the statement a certificate makes; the page shows the text of this version. "v2": valid, with the measures in force. */
export const STANDING_STATEMENT = "v2";
/** The most measures in force one certificate states. Far above any real case; more than this is refused when issuing. */
export const MAX_STATED_MEASURES = 50;
export const STANDING_KEY_BYTES = 32;
export const STANDING_IV_BYTES = 12;
export const STANDING_TAG_BYTES = 16;

const tarIdString = z.string().refine((s) => isTarId(s), "tar_id");
const refString = z.string().regex(/^[0-9a-f]{64}$/, "ref");
/** base64url, at least an IV and a tag, at most a few kilobytes (the content is about 200 bytes, plus about 50 per measure stated). */
const sealedString = z.string().min(38).max(8192).regex(/^[A-Za-z0-9_-]+$/, "sealed");
/**
 * `encryptSecret`'s layout: "v1.<12-byte IV>.<16-byte tag>.<ciphertext>", base64url. The plaintext is
 * "<chainId>:<40 hex>" (42 to about 62 bytes), so the ciphertext part is 56 to 128 characters.
 */
const ownerString = z.string().max(180).regex(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{56,128}$/, "owner");

export const standingIssuedSchema = z.strictObject({
  "@context": tarIdString,
  "@type": z.literal(STANDING_TYPE),
  stage: z.literal("issued"),
  ref: refString,
  owner: ownerString,
  sealed: sealedString,
});
export const standingCancelledSchema = z.strictObject({
  "@context": tarIdString,
  "@type": z.literal(STANDING_TYPE),
  stage: z.literal("cancelled"),
  ref: refString,
  owner: ownerString,
  /** When the chamber cancelled it, UTC, to the second. No reason: a reason would say something about the holder. */
  date: isoInstant,
});
/** The certificate as stored, either version. Strict: anything else in it makes it not a certificate. */
export const standingPayloadSchema = z.union([standingIssuedSchema, standingCancelledSchema]);
export type StandingIssuedPayload = z.infer<typeof standingIssuedSchema>;
export type StandingCancelledPayload = z.infer<typeof standingCancelledSchema>;
export type StandingPayload = z.infer<typeof standingPayloadSchema>;
export type StandingStage = StandingPayload["stage"];

/** One measure a certificate states: its category and the day the council decided it (as in the measure record). */
const stated = z.strictObject({
  measure: z.enum(MEASURE_CATEGORIES),
  decided: calendarDay,
});
export type StatedMeasure = z.infer<typeof stated>;

/**
 * The content inside `sealed`. `recipient` is checked against the list when the office issues; here
 * it is only shaped like an id, so a certificate stays readable if an entry is later taken off the list.
 */
export const standingContentSchema = z.strictObject({
  /** The licence's TAR id, exactly as the Registry returned it. */
  licence: tarIdString,
  /** The licence's version (`totalVersions()`) on the day of issue. */
  licenceVersion: z.number().int().min(1).max(1_000_000),
  recipient: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "recipient"),
  statement: z.literal(STANDING_STATEMENT),
  issued: isoInstant,
  /**
   * Every measure in force on the licence on the day of issue (empty: none), ordered by `decided`
   * (the order of their records breaks a tie, which this schema cannot see).
   */
  measures: z.array(stated).max(MAX_STATED_MEASURES)
    .refine((list) => list.every((m, i) => i === 0 || list[i - 1].decided <= m.decided), "measures_order"),
});
export type StandingContent = z.infer<typeof standingContentSchema>;

/** What the office sends to issue one. */
export const standingInputSchema = z.strictObject({ recipient: z.string().min(1).max(64) });

// --- Links ----------------------------------------------------------------------------------------

export const standingPath = (certificateId: string) => `/c/${certificateId}`;

/** `<base>/c/<certificate TAR id>#k=<key>`. The key travels in the fragment only. */
export function standingLink(base: string, certificateId: string, key: string): string {
  return `${base.replace(/\/+$/, "")}${standingPath(certificateId)}#k=${key}`;
}

/** The key's 32 bytes, or null when the text is not exactly one (unpadded base64url, 43 characters). */
export function standingKeyBytes(text: unknown): Uint8Array | null {
  if (typeof text !== "string" || text.length !== 43) return null;
  const bytes = fromBase64Url(text);
  return bytes && bytes.length === STANDING_KEY_BYTES ? bytes : null;
}

/** The certificate id and key a link (or its QR code) carries, or null when the text is not one. */
export function parseStandingLink(text: string): { certificateId: string; key: string } | null {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length < 2 || segments[segments.length - 2] !== "c") return null;
  let certificateId: string;
  try {
    certificateId = decodeURIComponent(segments[segments.length - 1]);
  } catch {
    return null;
  }
  const m = /^#k=([A-Za-z0-9_-]+)$/.exec(url.hash);
  if (!isTarId(certificateId) || !m || !standingKeyBytes(m[1])) return null;
  return { certificateId, key: m[1] };
}

// --- Opening the seal (WebCrypto in a secure context and in Node, pure JavaScript elsewhere) -----

/**
 * True when this runtime can decrypt: with WebCrypto, or else with the pure-JavaScript stand-in
 * (a page opened over plain http from a LAN address has no WebCrypto). Kept for callers; always true now.
 */
export function canOpenStanding(): boolean {
  return true;
}

/**
 * The content's JSON text; null when the key does not open it (wrong key, altered, another
 * certificate's seal); "unavailable" when no decryption could run at all (the pure-JavaScript
 * stand-in failed to load). `engine` forces one implementation (tests).
 */
async function openStandingChecked(sealed: string, key: string, ref: string, engine?: CryptoEngine): Promise<string | null | "unavailable"> {
  const raw = standingKeyBytes(key);
  const blob = fromBase64Url(sealed);
  if (!raw || !blob || blob.length < STANDING_IV_BYTES + STANDING_TAG_BYTES) return null;
  const iv = blob.slice(0, STANDING_IV_BYTES);
  const data = blob.slice(STANDING_IV_BYTES);
  const aad = new TextEncoder().encode(ref);
  let plain: Uint8Array | null;
  if (pickEngine(engine) === "soft") {
    try {
      plain = await softAesGcmDecrypt(raw, iv, aad, data);
    } catch (err) {
      if (err instanceof SoftCryptoUnavailable) return "unavailable";
      return null;
    }
  } else {
    try {
      const subtle = globalThis.crypto.subtle;
      const k = await subtle.importKey("raw", raw as BufferSource, { name: "AES-GCM" }, false, ["decrypt"]);
      plain = new Uint8Array(await subtle.decrypt(
        { name: "AES-GCM", iv: iv as BufferSource, additionalData: aad as BufferSource, tagLength: 128 },
        k, data as BufferSource,
      ));
    } catch {
      return null;
    }
  }
  if (!plain) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(plain);
  } catch {
    return null;
  }
}

/** The content's JSON text, or null when the key does not open it (wrong key, altered, another certificate's seal). */
export async function openStanding(sealed: string, key: string, ref: string, engine?: CryptoEngine): Promise<string | null> {
  const text = await openStandingChecked(sealed, key, ref, engine);
  return text === "unavailable" ? null : text;
}

/**
 * Seal content in the layout `openStanding` reads: base64url(IV || ciphertext || tag). WebCrypto
 * by default, pure JavaScript with `engine: "soft"`. The server uses node:crypto (same layout);
 * this one is for tests and tools.
 */
export async function sealStanding(content: string, key: string, ref: string, engine?: CryptoEngine): Promise<string> {
  const raw = standingKeyBytes(key);
  if (!raw) throw new Error("not a certificate key");
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(STANDING_IV_BYTES));
  const aad = new TextEncoder().encode(ref);
  const plain = new TextEncoder().encode(content);
  let data: Uint8Array;
  if (pickEngine(engine) === "soft") {
    data = await softAesGcmEncrypt(raw, iv, aad, plain);
  } else {
    const subtle = globalThis.crypto.subtle;
    const k = await subtle.importKey("raw", raw as BufferSource, { name: "AES-GCM" }, false, ["encrypt"]);
    data = new Uint8Array(await subtle.encrypt(
      { name: "AES-GCM", iv: iv as BufferSource, additionalData: aad as BufferSource, tagLength: 128 },
      k, plain as BufferSource,
    ));
  }
  const out = new Uint8Array(iv.length + data.length);
  out.set(iv);
  out.set(data, iv.length);
  return toBase64Url(out);
}

// --- Age -------------------------------------------------------------------------------------------

const dayNumber = (d: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000 : Number.NaN;
};

/** Whole Kosovo days from the instant `issued` to `now`. */
export function standingAgeDays(issued: string, now: Date = new Date()): number {
  return dayNumber(todayDate(now)) - dayNumber(todayDate(new Date(issued)));
}

/**
 * True when today (Kosovo) is past the day three calendar months after the Kosovo day of issue
 * (30 November + 3 months is the last day of February). Receiving authorities usually want a
 * certificate no older than that: a caution, not a verdict.
 */
export function olderThanThreeMonths(issued: string, now: Date = new Date()): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(todayDate(new Date(issued)));
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1 + 3;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const limit = new Date(Date.UTC(year, month, Math.min(Number(m[3]), lastDay))).toISOString().slice(0, 10);
  return todayDate(now) > limit;
}

// --- Proving a stored certificate (server and browser) -------------------------------------------

export interface StandingEvidence {
  recordId: string;
  contract: Address;
  payload: StandingPayload;
  proof: VersionProof;
  deployedAtNonce: number;
}

/**
 * Check a stored certificate as one issuer's: its contract deployed by that issuer's wallet and
 * owned by it, the record its contract's latest version with matching content, strictly shaped, its
 * @context a TAR of the same wallet (the root schema when known). Null on any definitive failure;
 * transient chain failures are thrown. Used by the server to list and cancel a licence's
 * certificates; `verifyStanding` makes the same checks and says which one failed.
 */
export async function verifyStandingRecord(
  record: FetchedVersion & { id: string }, issuer: TrustedIssuer, deps: { chain: ChainReader; chainId: number }, transactions?: number,
): Promise<StandingEvidence | null> {
  if (!isTarId(record.id)) return null;
  const { chainId, contract } = parseTarId(record.id);
  if (chainId !== deps.chainId) return null;
  const wallet = issuer.wallet.toLowerCase() as Address;
  const count = transactions ?? (await deps.chain.transactionCount(wallet));
  const nonce = deploymentNonce(wallet, contract, count);
  if (nonce === null) return null;
  const parsed = standingPayloadSchema.safeParse(record.data);
  if (!parsed.success || !contextOf(parsed.data, issuer, wallet, count, deps.chainId)) return null;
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
  return { recordId: record.id, contract, payload: parsed.data, proof, deployedAtNonce: nonce };
}

/** True when the certificate's @context is a TAR the same wallet deployed (and the issuer's root schema when known). */
function contextOf(payload: StandingPayload, issuer: TrustedIssuer, wallet: Address, count: number, chainId: number): boolean {
  const context = parseTarId(payload["@context"]);
  if (context.chainId !== chainId || deploymentNonce(wallet, context.contract, count) === null) return false;
  return !issuer.rootId || sameTar(payload["@context"], issuer.rootId);
}

// --- Public verification ---------------------------------------------------------------------------

/** The one answer a receiving authority sees. */
export const STANDING_VERDICTS = [
  "current",      // authentic, issued by a chamber, and its licence is valid today
  "not_current",  // authentic, but its licence is no longer valid (suspended, revoked, expired, withdrawn, not yet valid)
  "cancelled",    // the chamber cancelled the certificate
  "wrong_key",    // the certificate is genuine, but the link's key does not open it
  "tampered",     // the stored copy does not match what was anchored
  "untrusted",    // anchored, but not by a trusted chamber; not a certificate; or its licence is another chamber's
  "not_found",    // no such record
  "unverifiable", // the check could not be completed; never shown as authentic
] as const;
export type StandingVerdict = (typeof STANDING_VERDICTS)[number];

export type StandingReason =
  | "ok"
  | "invalid_id"
  | "wrong_chain"
  | "no_contract"
  | "registry_unreachable"
  | "registry_behind"
  | "registry_mismatch"
  | "unknown_issuer"          // not deployed by a trusted chamber's wallet, or owner() names another
  | "unknown_context"         // @context is not that chamber's root schema
  | "not_a_certificate"       // authentic, but not shaped as a certificate (or its content is not)
  | "wrong_key"
  | "unchecked"               // this device could not decrypt at all (no WebCrypto and the pure-JavaScript stand-in failed to load)
  | "licence"                 // the verdict follows from the licence's own verdict (`licence.verdict`)
  | "licence_other_chamber"   // the licence inside verified as the OTHER chamber's
  | "rpc_unreachable"
  | "unexpected";

export interface StandingResult {
  verdict: StandingVerdict;
  reason: StandingReason;
  certificateId: string;
  chainId: number | null;
  contract: Address | null;
  /** The certificate's current version (1 issued, 2 cancelled), from the chain. */
  version: number | null;
  /** The chamber whose wallet deployed the certificate; null when none did. */
  issuer: IssuerId | null;
  owner: Address | null;
  deployedAtNonce: number | null;
  /** From the opened content: the authority it is addressed to (an id of RECIPIENTS). */
  recipient: string | null;
  /** When it was issued (instant, UTC). */
  issued: string | null;
  /** The licence's version on the day of issue. */
  licenceVersion: number | null;
  /**
   * From the opened content: the measures in force on the day of issue, as the certificate states
   * them (empty: none). Null until the content is opened (cancelled, wrong key, not a certificate).
   */
  measures: StatedMeasure[] | null;
  /** Set for `cancelled`: when. */
  cancelledAt: string | null;
  /** Kosovo days since issue. */
  ageDays: number | null;
  /** More than three calendar months old (Kosovo time): a caution, not a verdict. */
  olderThanThreeMonths: boolean | null;
  /** The licence has a newer version than on the day of issue (a renewal or a correction; still current when valid). */
  licenceChanged: boolean | null;
  /** The licence the certificate names, verified now. The page shows name and number from HERE, never from the certificate. */
  licence: VerificationResult | null;
  /** For `not_current`: the licence's verdict, and the date of its last event (or of its withdrawal). */
  licenceVerdict: Verdict | null;
  licenceEventDate: string | null;
  /** The certificate's stored content against its contract: what FingerprintCompare shows. */
  proof: VersionProof | null;
  rpcUrl: string;
  checkedAt: string;
}

const AUTHENTIC_LICENCE: readonly Verdict[] = ["valid", "not_yet_valid", "expired", "suspended", "revoked", "withdrawn"];

/**
 * Verify a good-standing certificate from its link: `certificateId` and `key` (the fragment's `k`).
 * `deps` are the licence verifier's (the certificate is fetched with `fetchLatest`, like a licence).
 *
 *  1. The certificate is proved like a withdrawal notice: its contract deployed by a trusted
 *     chamber's wallet and owned by it, the version served is the contract's latest
 *     (`totalVersions()`), its content matches the checksum there, strictly shaped, @context that
 *     chamber's root schema.
 *  2. Cancelled: `cancelled`, with its date (no key needed).
 *  3. The key must open it: otherwise `wrong_key`.
 *  4. The licence it names is verified with `verifyLicence`, now; it must be the SAME chamber's.
 *     The opened content must be statement "v2" with its `measures` (else `not_a_certificate`).
 *  5. Licence `valid`: `current` (with `licenceChanged` when it has a newer version), whether or not
 *     the certificate states measures (`measures`). Suspended,
 *     revoked, expired, withdrawn, not yet valid: `not_current`. Unverifiable: `unverifiable`.
 *     Tampered, untrusted, not found: the same verdict for the certificate.
 *  6. `ageDays` and `olderThanThreeMonths`, a caution only.
 */
export async function verifyStanding(certificateId: string, key: string, deps: VerifierDeps, now: Date = deps.now?.() ?? new Date()): Promise<StandingResult> {
  const result: StandingResult = {
    verdict: "unverifiable", reason: "unexpected", certificateId, chainId: null, contract: null, version: null, issuer: null, owner: null,
    deployedAtNonce: null, recipient: null, issued: null, licenceVersion: null, measures: null, cancelledAt: null, ageDays: null, olderThanThreeMonths: null,
    licenceChanged: null, licence: null, licenceVerdict: null, licenceEventDate: null, proof: null,
    rpcUrl: deps.chain.rpcUrl, checkedAt: now.toISOString(),
  };
  const end = (verdict: StandingVerdict, reason: StandingReason): StandingResult => ({ ...result, verdict, reason });

  if (!isTarId(certificateId)) return end("not_found", "invalid_id");
  const { chainId, contract } = parseTarId(certificateId);
  result.chainId = chainId;
  result.contract = contract;
  if (chainId !== deps.chainId) return end("unverifiable", "wrong_chain");

  let stateRead = false;
  try {
    if ((await deps.chain.chainId()) !== chainId) return end("unverifiable", "wrong_chain");
    const state = await deps.chain.state(contract);
    stateRead = true;
    result.version = state.totalVersions;
    result.owner = state.owner;
    const owned: { issuer: TrustedIssuer; wallet: Address; nonce: number; count: number }[] = [];
    for (const issuer of deps.trust) {
      const wallet = issuer.wallet.toLowerCase() as Address;
      const count = await deps.chain.transactionCount(wallet);
      const nonce = deploymentNonce(wallet, contract, count);
      if (nonce !== null && wallet === state.owner) owned.push({ issuer, wallet, nonce, count });
    }

    let fetched: FetchedVersion | null;
    try {
      fetched = await deps.fetchLatest(certificateId);
    } catch {
      return end("unverifiable", "registry_unreachable");
    }
    if (!fetched || fetched.version < state.totalVersions) return end("unverifiable", "registry_behind");
    if (fetched.version !== state.totalVersions) return end("tampered", "registry_mismatch");
    result.proof = await proveVersion(deps.chain, contract, fetched.version, fetched.data, fetched.checksum);
    if (!result.proof.match) return end("tampered", "registry_mismatch");

    if (owned.length === 0) return end("untrusted", "unknown_issuer");
    const parsed = standingPayloadSchema.safeParse(fetched.data);
    if (!parsed.success) return end("untrusted", "not_a_certificate");
    const anchor = owned.find((a) => contextOf(parsed.data, a.issuer, a.wallet, a.count, deps.chainId));
    if (!anchor) return end("untrusted", "unknown_context");
    result.issuer = anchor.issuer.id;
    result.deployedAtNonce = anchor.nonce;

    const payload = parsed.data;
    if (payload.stage === "cancelled") {
      result.cancelledAt = payload.date;
      return end("cancelled", "ok");
    }
    const text = standingKeyBytes(key) ? await openStandingChecked(payload.sealed, key, payload.ref) : null;
    if (text === "unavailable") return end("unverifiable", "unchecked");
    if (text === null) return end("wrong_key", "wrong_key");
    let content: StandingContent;
    try {
      const opened = standingContentSchema.safeParse(JSON.parse(text));
      if (!opened.success) return end("untrusted", "not_a_certificate");
      content = opened.data;
    } catch {
      return end("untrusted", "not_a_certificate");
    }
    result.recipient = content.recipient;
    result.issued = content.issued;
    result.licenceVersion = content.licenceVersion;
    result.measures = content.measures;
    result.ageDays = standingAgeDays(content.issued, now);
    result.olderThanThreeMonths = olderThanThreeMonths(content.issued, now);

    const licence = await verifyLicence(content.licence, { ...deps, now: () => now });
    result.licence = licence;
    result.licenceVerdict = licence.verdict;
    if (AUTHENTIC_LICENCE.includes(licence.verdict) && licence.trust.issuer !== anchor.issuer.id) {
      result.licence = null; // another chamber's licence: nothing of it is shown under this certificate
      result.measures = null;
      return end("untrusted", "licence_other_chamber");
    }
    result.licenceEventDate = licence.withdrawal?.date ?? licence.licence?.event.date ?? null;
    if (licence.verdict === "valid") {
      result.licenceChanged = licence.totalVersions !== null && licence.totalVersions !== content.licenceVersion;
      return end("current", "ok");
    }
    if (AUTHENTIC_LICENCE.includes(licence.verdict)) {
      result.licenceChanged = licence.totalVersions !== null && licence.totalVersions !== content.licenceVersion;
      return end("not_current", "licence");
    }
    // Tampered, untrusted, not found, unverifiable: the same verdict for the certificate.
    return end(licence.verdict as Extract<Verdict, StandingVerdict>, "licence");
  } catch (err) {
    if (err instanceof ChainError) {
      if (err.failure === "no_contract") return stateRead ? end("unverifiable", "unexpected") : end("not_found", "no_contract");
      if (err.failure === "rpc_unreachable") return end("unverifiable", "rpc_unreachable");
      if (err.failure === "wrong_chain") return end("unverifiable", "wrong_chain");
      return end("unverifiable", "unexpected");
    }
    return end("unverifiable", "unexpected");
  }
}
