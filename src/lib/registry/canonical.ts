/**
 * Canonicalisation and hashing. Runs unchanged in the browser and in Node.
 *
 * checksum = SHA-256( JCS(payload) ), where JCS is RFC 8785.
 *
 * SHA-256 comes from @noble/hashes rather than WebCrypto, because `crypto.subtle` does not exist
 * on a page served over plain http from a LAN address, which is how a phone reaches a demo.
 */
import canonicalizeJson from "canonicalize";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

export type Hex = `0x${string}`;

/** RFC 8785 canonical form of a JSON value. */
export function canonicalize(payload: unknown): string {
  const out = canonicalizeJson(payload);
  if (typeof out !== "string") throw new Error("Payload cannot be canonicalised");
  return out;
}

/** SHA-256 of a string's UTF-8 bytes, as lower-case 0x hex. */
export function sha256Hex(text: string): Hex {
  return `0x${bytesToHex(sha256(utf8ToBytes(text)))}`;
}

export interface PayloadDigest {
  canonical: string;
  checksum: Hex;
  bytes: number;
}

export function digestPayload(payload: unknown): PayloadDigest {
  const canonical = canonicalize(payload);
  return { canonical, checksum: sha256Hex(canonical), bytes: utf8ToBytes(canonical).length };
}

/** Checksums are compared without regard to letter case: the Registry prints upper, RPC lower. */
export function sameChecksum(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a.toLowerCase() === b.toLowerCase();
}
