/**
 * Pure-JavaScript stand-ins for the three WebCrypto operations the browser needs, used ONLY where
 * `crypto.subtle` is missing: a page opened over plain http from a LAN address (for example
 * http://192.168.178.49:3000) is not a secure context, and browsers then offer no `crypto.subtle`,
 * while `crypto.getRandomValues` still works. Everywhere WebCrypto exists (localhost, https, Node,
 * the tests' default path) the callers keep using it.
 *
 * Byte formats are the WebCrypto ones, so either side reads what the other made:
 * - P-256 public key: 65-byte uncompressed point (WebCrypto "raw" export).
 * - P-256 private key: the 32-byte big-endian scalar (what the JWK `d` holds, base64url).
 * - ECDSA signature: raw r||s, 64 bytes ("IEEE P1363", WebCrypto's format), over SHA-256 of the
 *   message. High-S signatures are accepted, as WebCrypto and the Secure Enclave make both.
 * - AES-256-GCM: 12-byte nonce, 16-byte tag appended to the ciphertext, the given associated data.
 *
 * The libraries are loaded with a dynamic `import()` on first use, so pages that never fall back do
 * not carry them. Randomness comes only from `crypto.getRandomValues`; without it, making a key
 * throws, as WebCrypto's absence did before.
 */

/** Which implementation an operation runs on. Callers pass it only to force one (tests). */
export type CryptoEngine = "webcrypto" | "soft";

/** WebCrypto when this runtime has it, otherwise the pure-JavaScript stand-in. */
export function pickEngine(engine?: CryptoEngine): CryptoEngine {
  if (engine) return engine;
  return typeof globalThis.crypto?.subtle?.importKey === "function" ? "webcrypto" : "soft";
}

/** Thrown when the stand-in could not be loaded (for example a network failure fetching its chunk). */
export class SoftCryptoUnavailable extends Error {
  constructor(cause?: unknown) {
    super("pure-JavaScript crypto could not be loaded", { cause });
    this.name = "SoftCryptoUnavailable";
  }
}

async function load<T>(get: () => Promise<T>): Promise<T> {
  try {
    return await get();
  } catch (err) {
    throw new SoftCryptoUnavailable(err);
  }
}

const curve = () => load(async () => (await import("@noble/curves/p256")).p256);
const sha256 = () => load(async () => (await import("@noble/hashes/sha2.js")).sha256);
const aesGcm = () => load(async () => (await import("@noble/ciphers/aes")).gcm);

/** Random bytes from `crypto.getRandomValues` only. Throws when the runtime has none. */
function randomBytes(n: number): Uint8Array {
  const c = globalThis.crypto;
  if (typeof c?.getRandomValues !== "function") throw new Error("crypto.getRandomValues is not available");
  return c.getRandomValues(new Uint8Array(n));
}

/** A new P-256 key pair: the 65-byte uncompressed public key and the 32-byte private scalar. */
export async function softP256Generate(): Promise<{ publicKey: Uint8Array; privateKey: Uint8Array }> {
  const p256 = await curve();
  // Rejection sampling: a uniformly random 32-byte string, kept only when it is a scalar in [1, n-1].
  for (let i = 0; i < 64; i++) {
    const d = randomBytes(32);
    if (p256.utils.isValidPrivateKey(d)) return { publicKey: p256.getPublicKey(d, false), privateKey: d };
  }
  throw new Error("could not make a P-256 key");
}

/** ECDSA P-256 / SHA-256 signature as raw r||s (64 bytes). Deterministic (RFC 6979). */
export async function softP256Sign(privateKey: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const [p256, hash] = await Promise.all([curve(), sha256()]);
  return p256.sign(hash(message), privateKey, { prehash: false, lowS: false }).toCompactRawBytes();
}

/**
 * ECDSA P-256 / SHA-256 over `message`, signature as raw r||s (64 bytes), public key as a 65-byte
 * uncompressed point. False for a malformed key or signature, or a key that is not on the curve.
 * Throws `SoftCryptoUnavailable` only when the library could not be loaded.
 */
export async function softP256Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): Promise<boolean> {
  if (publicKey.length !== 65 || publicKey[0] !== 0x04 || signature.length !== 64) return false;
  const [p256, hash] = await Promise.all([curve(), sha256()]);
  try {
    return p256.verify(signature, hash(message), publicKey, { prehash: false, lowS: false, format: "compact" });
  } catch {
    return false;
  }
}

/** AES-256-GCM encryption: ciphertext followed by the 16-byte tag, as WebCrypto returns it. */
export async function softAesGcmEncrypt(key: Uint8Array, iv: Uint8Array, aad: Uint8Array, plain: Uint8Array): Promise<Uint8Array> {
  if (key.length !== 32 || iv.length !== 12) throw new Error("AES-256-GCM needs a 32-byte key and a 12-byte nonce");
  const gcm = await aesGcm();
  return gcm(key, iv, aad).encrypt(plain);
}

/**
 * AES-256-GCM decryption of ciphertext||tag. Null when the tag does not match (wrong key, other
 * associated data, altered bytes). Throws `SoftCryptoUnavailable` only when the library could not be loaded.
 */
export async function softAesGcmDecrypt(key: Uint8Array, iv: Uint8Array, aad: Uint8Array, data: Uint8Array): Promise<Uint8Array | null> {
  if (key.length !== 32 || iv.length !== 12 || data.length < 16) return null;
  const gcm = await aesGcm();
  try {
    return gcm(key, iv, aad).decrypt(data);
  } catch {
    return null;
  }
}
