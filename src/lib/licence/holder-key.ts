/**
 * The holder letter: a key that ties a licence to its holder's phone, without accounts and without
 * any holder data on the server.
 *
 * Licences are public records: anyone can save anyone's licence and show it. A check proves the
 * licence, not the person showing it. So the Chamber gives each holder a LETTER with a QR code that
 * carries a private key (ECDSA P-256). The public half is registered by the Chamber as a TAR of its
 * own, the HOLDER KEY RECORD, in its own Registry, anchored by its own wallet like a licence:
 *
 *   { "@context": <the Chamber's root schema TAR id>, "@type": "LicenceHolderKey",
 *     "licence": <the licence's TAR id>, "algorithm": "ES256",
 *     "publicKey": <base64url of the 65-byte uncompressed X9.63 point> | null,
 *     "stage": "letter" | "phone" | "cancelled", "date": "YYYY-MM-DD" }
 *
 * One record per licence. The office writes a version with `stage: "letter"` (the key printed on
 * the letter); a replacement letter is a NEW VERSION of the same record with a new key (the old key
 * stops counting because the current version comes from `totalVersions()`); a cancelled key is a
 * version with `publicKey: null, stage: "cancelled"`. No personal data.
 *
 * The letter is SINGLE USE: the holder's phone makes its own key (Secure Enclave where there is one)
 * and HANDS OVER to it: it signs, with the letter key, `licenca-key-handover:v1:<licence id>:<n>:
 * <new public key>` where n is the record's current version, and the server writes version n+1 with
 * `stage: "phone"` and the phone's key. From then on the letter's key is dead, and a photograph of
 * the letter is worth nothing. A letter works for 30 days (by the record's `date`).
 *
 * The holder's phone signs a PRESENTATION every 30 seconds (`/v/<licence id>?t=<unix s>&s=<sig>`);
 * a verifier checks it against the registered key. A presentation never changes a verdict: it only
 * replaces "check the name against a photo ID" with "shown by the holder's own phone".
 *
 * A key record counts only when it is verified exactly like a withdrawal notice
 * (`verifyHolderKey`): deployed by the SAME Chamber wallet that deployed the licence's contract,
 * its latest version (by `totalVersions()`) matching its checksum, strictly shaped, naming exactly
 * this licence. Anything else is ignored ("no key"), never trusted.
 *
 * Runs unchanged in the browser and in Node (WebCrypto is `globalThis.crypto.subtle` in both). A
 * browser page that is not a secure context (plain http from a LAN address) has no `crypto.subtle`;
 * there the same operations run in pure JavaScript (`soft-crypto.ts`), with the same byte formats.
 */
import { z } from "zod";
import { SoftCryptoUnavailable, pickEngine, softP256Generate, softP256Verify, type CryptoEngine } from "./soft-crypto";
import { ChainError, deploymentNonce, type ChainReader } from "../registry/chain";
import { isTarId, parseTarId, sameTar, type Address } from "../registry/tar-id";
import { todayDate } from "./types";
import { proveVersion, type FetchedNotice, type TrustedIssuer, type VerificationResult, type VersionProof } from "./verify";

export const HOLDER_KEY_TYPE = "LicenceHolderKey";
export const HOLDER_KEY_ALGORITHM = "ES256";

/** Byte lengths, and the length of their unpadded base64url text. */
export const PUBLIC_KEY_BYTES = 65;
export const PRIVATE_KEY_BYTES = 32;
export const SIGNATURE_BYTES = 64;
const b64Length = (bytes: number) => Math.ceil((bytes * 8) / 6);

// --- base64url (RFC 4648 section 5, no padding), strict ----------------------------------------

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export function toBase64Url(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += ALPHABET[(n >> 18) & 63] + ALPHABET[(n >> 12) & 63] + ALPHABET[(n >> 6) & 63] + ALPHABET[n & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += ALPHABET[(n >> 18) & 63] + ALPHABET[(n >> 12) & 63];
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += ALPHABET[(n >> 18) & 63] + ALPHABET[(n >> 12) & 63] + ALPHABET[(n >> 6) & 63];
  }
  return out;
}

/**
 * Decode unpadded base64url. Null for anything else: padding, other characters, a length that
 * cannot occur, or unused low bits that are not zero (so every byte string has exactly one text).
 */
export function fromBase64Url(text: string): Uint8Array | null {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  const bytes = new Uint8Array(Math.floor((text.length * 6) / 8));
  let acc = 0;
  let bits = 0;
  let j = 0;
  for (const ch of text) {
    acc = (acc << 6) | ALPHABET.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[j++] = (acc >> bits) & 0xff;
    }
    acc &= (1 << bits) - 1;
  }
  if (acc !== 0) return null;
  return bytes;
}

/** Exactly `bytes` long once decoded. */
function b64Of(bytes: number, text: unknown): Uint8Array | null {
  if (typeof text !== "string" || text.length !== b64Length(bytes)) return null;
  const decoded = fromBase64Url(text);
  return decoded && decoded.length === bytes ? decoded : null;
}

/** The public key's bytes: 65, uncompressed (0x04 || X || Y). Not checked to be on the curve here. */
export function publicKeyBytes(text: unknown): Uint8Array | null {
  const b = b64Of(PUBLIC_KEY_BYTES, text);
  return b && b[0] === 0x04 ? b : null;
}

export const privateKeyBytes = (text: unknown) => b64Of(PRIVATE_KEY_BYTES, text);
export const signatureBytes = (text: unknown) => b64Of(SIGNATURE_BYTES, text);

// --- The record ---------------------------------------------------------------------------------

const tarIdString = z.string().refine((s) => isTarId(s), "tar_id");
/** A real calendar day, "YYYY-MM-DD". */
function isCalendarDay(text: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}
const kosovoDay = z.string().refine(isCalendarDay, "date");
export const publicKeyString = z.string().refine((s) => publicKeyBytes(s) !== null, "public_key");

/** The key record as stored in its TAR. `strictObject`: anything else in it makes it not a key record. */
export const holderKeyPayloadSchema = z.strictObject({
  /** The issuing Chamber's root asset schema TAR id (as a withdrawal notice). */
  "@context": tarIdString,
  "@type": z.literal(HOLDER_KEY_TYPE),
  /** The licence's TAR id, exactly as the Registry returned it. */
  licence: tarIdString,
  algorithm: z.literal(HOLDER_KEY_ALGORITHM),
  /** base64url of the 65-byte uncompressed P-256 point; null once the Chamber cancelled the key. */
  publicKey: publicKeyString.nullable(),
  /** Whose key: printed on a letter by the office, made on the holder's phone at handover, or none (cancelled). */
  stage: z.enum(["letter", "phone", "cancelled"]),
  /** The day in Kosovo the key was registered, handed over or cancelled. */
  date: kosovoDay,
}).refine((p) => (p.stage === "cancelled") === (p.publicKey === null), "stage");
export type HolderKeyPayload = z.infer<typeof holderKeyPayloadSchema>;

export type HolderKeyStage = HolderKeyPayload["stage"];

/** A version of the key record: `publicKey` with stage "letter" or "phone", or null (stage "cancelled"). */
export function buildHolderKeyPayload(
  rootId: string, licenceId: string, publicKey: string | null, stage: "letter" | "phone" = "letter", now: Date = new Date(),
): HolderKeyPayload {
  return holderKeyPayloadSchema.parse({
    "@context": rootId, "@type": HOLDER_KEY_TYPE, licence: licenceId, algorithm: HOLDER_KEY_ALGORITHM, publicKey,
    stage: publicKey === null ? "cancelled" : stage, date: todayDate(now),
  });
}

/** A letter works for this many days after the day its key was registered (Kosovo days). */
export const LETTER_VALID_DAYS = 30;

/** Whole days from `date` to today in Kosovo; NaN for a malformed date. */
export function kosovoDaysSince(date: string, now: Date = new Date()): number {
  const day = (d: string) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
    return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000 : Number.NaN;
  };
  return day(todayDate(now)) - day(date);
}

/** True when a letter registered on `date` can no longer be activated (more than 30 days ago, or a date in the future). */
export function letterExpired(date: string, now: Date = new Date()): boolean {
  const age = kosovoDaysSince(date, now);
  return !(age >= 0 && age <= LETTER_VALID_DAYS);
}

/** The text a letter's key signs to hand over to the phone's key: n is the record's current version. */
export function handoverMessage(licenceId: string, version: number, newPublicKey: string): string {
  return `licenca-key-handover:v1:${licenceId}:${version}:${newPublicKey}`;
}

/** What the phone sends to `POST /api/tar/<licence id>/holder-key/handover`. */
export const handoverInputSchema = z.strictObject({
  version: z.number().int().min(1).max(1_000_000),
  publicKey: publicKeyString,
  signature: z.string().refine((s) => signatureBytes(s) !== null, "signature"),
});
export type HandoverInput = z.infer<typeof handoverInputSchema>;

/** What the office sends: the public key of a new letter, or null to cancel the registered key. */
export const holderKeyInputSchema = z.strictObject({ publicKey: publicKeyString.nullable() });
export type HolderKeyInput = z.infer<typeof holderKeyInputSchema>;

// --- Verification of a key record ---------------------------------------------------------------

/** A key record as fetched (its TAR id and latest version). Same shape as a fetched notice. */
export type FetchedHolderKey = FetchedNotice;

export interface HolderKeyEvidence {
  /** The key record's TAR id. */
  recordId: string;
  contract: Address;
  /** The registered public key, or null when the Chamber cancelled it. */
  publicKey: string | null;
  /** Whose key it is: the letter's, the phone's, or none. */
  stage: HolderKeyStage;
  date: string;
  /** The record's latest version, checked against its contract. */
  proof: VersionProof;
  /** Which transaction of the Chamber's wallet deployed the record's contract. */
  deployedAtNonce: number;
}

/**
 * Check a holder key record for the licence `licenceId` against the chain, as one issuer's: the same
 * rules as `verifyWithdrawalNotice`:
 *  - the licence's contract was deployed by that issuer's wallet;
 *  - the record's contract was deployed by the SAME wallet, and owner() names it;
 *  - the record is that contract's latest version and its content matches the checksum there;
 *  - the content is a key record (strict shape), names exactly this licence, and its @context is a
 *    TAR deployed by the same wallet (the issuer's root schema when known).
 * Returns the evidence, or null when any of it fails. Null comes only from a definitive answer (the
 * content, eth_getCode finding no contract, a real revert, a mismatch); any other chain failure
 * (rpc_unreachable, unexpected) is thrown, and `checkHolderKey` reports it as "unavailable".
 */
export async function verifyHolderKey(
  record: FetchedHolderKey, licenceId: string, issuer: TrustedIssuer, deps: { chain: ChainReader; chainId: number }, transactions?: number,
): Promise<HolderKeyEvidence | null> {
  if (!isTarId(record.id) || !isTarId(licenceId)) return null;
  const { chainId, contract } = parseTarId(record.id);
  const licence = parseTarId(licenceId);
  if (chainId !== deps.chainId || licence.chainId !== deps.chainId || contract === licence.contract) return null;
  const wallet = issuer.wallet.toLowerCase() as Address;
  const count = transactions ?? (await deps.chain.transactionCount(wallet));
  if (deploymentNonce(wallet, licence.contract, count) === null) return null;
  const nonce = deploymentNonce(wallet, contract, count);
  if (nonce === null) return null;

  const parsed = holderKeyPayloadSchema.safeParse(record.data);
  if (!parsed.success || !sameTar(parsed.data.licence, licenceId)) return null;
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
  return { recordId: record.id, contract, publicKey: parsed.data.publicKey, stage: parsed.data.stage, date: parsed.data.date, proof, deployedAtNonce: nonce };
}

/** The holder key of a verified licence, as far as this verifier can tell. */
export type HolderKeyCheck =
  /** The licence did not verify as a trusted Chamber's own: no key is looked for. */
  | { status: "not_applicable" }
  /** The key source or the chain could not be read: nothing can be said. */
  | { status: "unavailable" }
  /** No key record, or none that verifies: treated as no key. */
  | { status: "none" }
  /** A verified record whose current version cancels the key. */
  | { status: "cancelled"; evidence: HolderKeyEvidence }
  /** A verified record with a registered key. */
  | { status: "registered"; evidence: HolderKeyEvidence & { publicKey: string } };

export interface HolderKeyDeps {
  chain: ChainReader;
  chainId: number;
  trust: TrustedIssuer[];
  /** The key record the source holds for a licence, or null. Throws when the source is down. Never trusted. */
  fetchHolderKey(licenceId: string): Promise<FetchedHolderKey | null>;
}

/**
 * The verified key record of a licence that has itself verified as a Chamber's own (any authentic
 * verdict: the licence and the anchoring Chamber are known). The record must be that Chamber's.
 */
export async function checkHolderKey(licence: Pick<VerificationResult, "tarId" | "licence" | "trust">, deps: HolderKeyDeps): Promise<HolderKeyCheck> {
  const issuer = licence.licence && licence.trust.issuer ? deps.trust.find((t) => t.id === licence.trust.issuer) : undefined;
  if (!issuer) return { status: "not_applicable" };
  let record: FetchedHolderKey | null;
  try {
    record = await deps.fetchHolderKey(licence.tarId);
  } catch {
    return { status: "unavailable" };
  }
  if (!record) return { status: "none" };
  let evidence: HolderKeyEvidence | null;
  try {
    evidence = await verifyHolderKey(record, licence.tarId, issuer, deps);
  } catch {
    return { status: "unavailable" };
  }
  if (!evidence) return { status: "none" };
  return evidence.publicKey === null ? { status: "cancelled", evidence } : { status: "registered", evidence: { ...evidence, publicKey: evidence.publicKey } };
}

// --- Links --------------------------------------------------------------------------------------

/** Path of the public page a normal camera opens from a letter. The key travels in the fragment only. */
export const letterPath = (licenceId: string) => `/letter/${licenceId}`;

/** `<base>/letter/<licence TAR id>#k=<base64url of the 32-byte private scalar>`. A fragment is never sent to a server. */
export function letterLink(base: string, licenceId: string, privateKey: string): string {
  return `${base.replace(/\/+$/, "")}${letterPath(licenceId)}#k=${privateKey}`;
}

/** The licence id and private key a letter's QR code carries, or null when the text is not one. */
export function parseLetterLink(text: string): { licenceId: string; privateKey: string } | null {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length < 2 || segments[segments.length - 2] !== "letter") return null;
  let licenceId: string;
  try {
    licenceId = decodeURIComponent(segments[segments.length - 1]);
  } catch {
    return null;
  }
  const m = /^#k=([A-Za-z0-9_-]+)$/.exec(url.hash);
  if (!isTarId(licenceId) || !m || !privateKeyBytes(m[1])) return null;
  return { licenceId, privateKey: m[1] };
}

/** A presentation: when the holder's phone made it, and its signature. */
export interface Presentation {
  /** Unix seconds, by the phone's clock. */
  t: number;
  /** base64url of the 64-byte raw r||s signature. */
  s: string;
}

/** Seconds a presentation stays good on either side of the verifier's clock. */
export const PRESENTATION_WINDOW_S = 90;

/** The signed text: `licenca-presentation:v1:<licence TAR id exactly as in the link>:<t>`, as UTF-8. */
export function presentationMessage(licenceId: string, t: number): string {
  return `licenca-presentation:v1:${licenceId}:${t}`;
}

export function presentationLink(base: string, licenceId: string, p: Presentation): string {
  return `${base.replace(/\/+$/, "")}/v/${licenceId}?t=${p.t}&s=${p.s}`;
}

/**
 * The presentation in a verification link's query, or null when it has none. "malformed" when
 * `t` or `s` is there but not well formed (that is not a presentation by the holder's phone).
 */
export function parsePresentation(query: URLSearchParams | string): Presentation | null | "malformed" {
  const q = typeof query === "string" ? new URLSearchParams(query) : query;
  const ts = q.getAll("t");
  const ss = q.getAll("s");
  if (ts.length === 0 && ss.length === 0) return null;
  if (ts.length !== 1 || ss.length !== 1 || !/^[1-9]\d{0,11}$/.test(ts[0]) || !signatureBytes(ss[0])) return "malformed";
  return { t: Number(ts[0]), s: ss[0] };
}

// --- Checking a presentation --------------------------------------------------------------------

export type PresentationCheck =
  /** No presentation in the link. */
  | { status: "absent" }
  /** Shown by the holder's phone: the registered key signed it, `secondsAgo` before the check. */
  | { status: "verified"; secondsAgo: number }
  /** The licence has no verified key (or it could not be read): nothing can be said. */
  | { status: "no_key" }
  /** The Chamber cancelled the holder's key: the code was not made by a phone holding a current key. */
  | { status: "key_cancelled" }
  /** The signature is not the registered key's (or the presentation is malformed). */
  | { status: "bad_signature" }
  /** The registered key is still the letter's (not yet handed over to a phone): a letter cannot present. */
  | { status: "letter_key" }
  /** Signed by the registered key, but more than 90 seconds old. */
  | { status: "stale"; secondsAgo: number }
  /** Signed by the registered key, but made more than 90 seconds in the future (a clock is wrong). */
  | { status: "future" }
  /**
   * This device could not check the signature: neither WebCrypto (absent outside a secure context)
   * nor the pure-JavaScript stand-in (its code failed to load) was available. Nothing is said.
   */
  | { status: "unchecked" };

/** Whether this outcome asks the verifier for caution ("old or not made by the holder's phone"). */
export function presentationNeedsCaution(check: PresentationCheck): boolean {
  return check.status === "bad_signature" || check.status === "stale" || check.status === "key_cancelled" || check.status === "letter_key";
}

/**
 * True when this runtime can check signatures: with WebCrypto, or else with the pure-JavaScript
 * stand-in, which needs nothing from the runtime. Kept for callers; always true now.
 */
export function canVerifySignatures(): boolean {
  return true;
}

/**
 * The signature check, or "unavailable" when it could not run at all (the pure-JavaScript stand-in
 * failed to load). `engine` forces one implementation (tests); by default WebCrypto when present.
 */
async function checkSignature(publicKey: string, message: string, signature: string, engine?: CryptoEngine): Promise<boolean | "unavailable"> {
  const pub = publicKeyBytes(publicKey);
  const sig = signatureBytes(signature);
  if (!pub || !sig) return false;
  const msg = new TextEncoder().encode(message);
  if (pickEngine(engine) === "soft") {
    try {
      return await softP256Verify(pub, msg, sig);
    } catch (err) {
      if (err instanceof SoftCryptoUnavailable) return "unavailable";
      return false;
    }
  }
  try {
    const subtle = globalThis.crypto.subtle;
    const key = await subtle.importKey("raw", pub as BufferSource, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig as BufferSource, msg as BufferSource);
  } catch {
    return false; // not a point on the curve
  }
}

/**
 * ECDSA P-256 / SHA-256 over the UTF-8 message, signature as raw r||s. WebCrypto where it exists,
 * otherwise pure JavaScript (same formats). False for a malformed key or signature, or a key that
 * is not a point on the curve. `engine` forces one implementation (tests).
 */
export async function verifySignature(publicKey: string, message: string, signature: string, engine?: CryptoEngine): Promise<boolean> {
  return (await checkSignature(publicKey, message, signature, engine)) === true;
}

/** A new letter's key pair, base64url: the 65-byte uncompressed public key and the 32-byte private scalar. */
export interface LetterKeyPair {
  publicKey: string;
  privateKey: string;
}

/**
 * Make a letter's P-256 key pair. WebCrypto where it exists (the CryptoKey objects are dropped at
 * once; only the two strings remain), otherwise pure JavaScript with `crypto.getRandomValues`.
 * Both give the same shapes: the WebCrypto "raw" public key and the JWK `d` of the private key.
 */
export async function makeLetterKeyPair(engine?: CryptoEngine): Promise<LetterKeyPair> {
  let raw: Uint8Array;
  let d: string | undefined;
  if (pickEngine(engine) === "soft") {
    const pair = await softP256Generate();
    raw = pair.publicKey;
    d = toBase64Url(pair.privateKey);
  } else {
    const subtle = globalThis.crypto.subtle;
    const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    raw = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
    d = (await subtle.exportKey("jwk", pair.privateKey)).d;
  }
  if (raw.length !== PUBLIC_KEY_BYTES || raw[0] !== 0x04 || !d || !privateKeyBytes(d)) throw new Error("unexpected key shape");
  return { publicKey: toBase64Url(raw), privateKey: d };
}

/**
 * Check a presentation of a licence that verified as a Chamber's own. Separate from
 * `verifyLicence` on purpose: it never changes a verdict. `licenceId` is the id exactly as it
 * appears in the link (the signed text names it so).
 */
export async function verifyPresentation(
  licenceId: string, presentation: Presentation | null | "malformed", key: HolderKeyCheck, now: Date = new Date(),
): Promise<PresentationCheck> {
  if (presentation === null) return { status: "absent" };
  if (key.status === "cancelled") return { status: "key_cancelled" };
  if (key.status !== "registered") return { status: "no_key" };
  // Only a key handed over to a phone presents: a letter's key (or a photograph of the letter) never does.
  if (key.evidence.stage !== "phone") return { status: "letter_key" };
  if (presentation === "malformed") return { status: "bad_signature" };
  const checked = await checkSignature(key.evidence.publicKey, presentationMessage(licenceId, presentation.t), presentation.s);
  if (checked === "unavailable") return { status: "unchecked" };
  if (!checked) return { status: "bad_signature" };
  const age = Math.floor(now.getTime() / 1000) - presentation.t;
  if (age < -PRESENTATION_WINDOW_S) return { status: "future" };
  if (age > PRESENTATION_WINDOW_S) return { status: "stale", secondsAgo: age };
  return { status: "verified", secondsAgo: Math.max(0, age) };
}
