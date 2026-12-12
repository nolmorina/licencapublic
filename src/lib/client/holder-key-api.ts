/**
 * Browser side of the holder letter: making a letter's key pair (the private half never leaves this
 * page), registering its public half through the office API, and checking a holder's presentation
 * on a verifier's own device.
 */
import type { ApiErrorCode, ApiErrorBody } from "../api-types";
import type { AnchoredHolderKey, HolderKeyRecordDto, HolderKeyStreamLine } from "../holder-key-types";
import {
  checkHolderKey, makeLetterKeyPair, parsePresentation, verifyPresentation,
  type FetchedHolderKey, type HolderKeyCheck, type LetterKeyPair, type PresentationCheck,
} from "../licence/holder-key";
import type { IssuerId } from "../licence/types";
import type { VerificationResult } from "../licence/verify";
import type { AnchorStep } from "../server/service";
import { OFFICE_SESSION_ENDED, browserChain, getConfig } from "./api";

export class HolderKeyError extends Error {
  constructor(public readonly code: ApiErrorCode) {
    super(code);
    this.name = "HolderKeyError";
  }
}

const holderKeyPath = (licenceId: string) => `/api/tar/${encodeURIComponent(licenceId)}/holder-key`;

/** The key record the app holds for a licence, unverified. Throws when the app does not answer. */
async function fetchHolderKey(licenceId: string): Promise<FetchedHolderKey | null> {
  const res = await fetch(holderKeyPath(licenceId), { cache: "no-store" });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("holder key source unreachable");
  const { record } = (await res.json()) as HolderKeyRecordDto;
  return record ? { id: record.id, version: record.version, data: record.data, checksum: record.checksum } : null;
}

/** The verified holder key of a licence that verified in this browser. */
export async function holderKeyInBrowser(result: VerificationResult): Promise<HolderKeyCheck> {
  const cfg = await getConfig();
  return checkHolderKey(result, { chain: await browserChain(), chainId: cfg.chainId, trust: cfg.issuers, fetchHolderKey });
}

/**
 * The presentation in this page's address, checked against the licence's registered key. Only for
 * a licence that verified as a Chamber's own; never changes its verdict. `search` is the query
 * string; nothing of it is sent anywhere.
 */
export async function presentationInBrowser(result: VerificationResult, search: string, now: Date = new Date()): Promise<PresentationCheck> {
  const presentation = parsePresentation(search);
  if (presentation === null) return { status: "absent" };
  if (!result.licence) return { status: "no_key" };
  const key = await holderKeyInBrowser(result).catch((): HolderKeyCheck => ({ status: "unavailable" }));
  return verifyPresentation(result.tarId, presentation, key, now);
}

/** A new letter's key pair: the public key to register and the private scalar for the QR code (both base64url). */
export type LetterKey = LetterKeyPair;

/**
 * Made here, never on the server: with WebCrypto where the page has it, otherwise in pure
 * JavaScript (a page opened over plain http from a LAN address has no WebCrypto). Same shapes.
 */
export async function generateLetterKey(): Promise<LetterKey> {
  try {
    return await makeLetterKeyPair();
  } catch {
    throw new HolderKeyError("unexpected");
  }
}

/**
 * Register a letter's public key (or cancel the key with null) for a licence of `chamber`. Streams
 * the anchoring steps; resolves once the key record is confirmed on-chain.
 */
export async function registerHolderKeyFromOffice(
  licenceId: string, chamber: IssuerId, publicKey: string | null, onStep?: (step: AnchorStep) => void,
): Promise<AnchoredHolderKey> {
  let res: Response;
  try {
    res = await fetch(`/api/issuer/licences/${encodeURIComponent(licenceId)}/holder-key?issuer=${chamber}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ publicKey }), cache: "no-store",
    });
  } catch {
    throw new HolderKeyError("unexpected");
  }
  if (!res.ok || !res.body) {
    const body = (await res.json().catch(() => null)) as ApiErrorBody | null;
    if (res.status === 401) window.dispatchEvent(new Event(OFFICE_SESSION_ENDED));
    throw new HolderKeyError(body?.error ?? "unexpected");
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let done: AnchoredHolderKey | null = null;
  for (;;) {
    const chunk = await reader.read().catch(() => null);
    if (!chunk) throw new HolderKeyError("unexpected");
    if (chunk.value) buffer += decoder.decode(chunk.value, { stream: !chunk.done });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const text = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!text) continue;
      const line = JSON.parse(text) as HolderKeyStreamLine;
      if (line.type === "step") onStep?.(line.step);
      else if (line.type === "done") done = line.key;
      else throw new HolderKeyError(line.error);
    }
    if (chunk.done) break;
  }
  if (!done) throw new HolderKeyError("unexpected");
  return done;
}
