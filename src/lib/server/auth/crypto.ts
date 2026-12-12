/**
 * The cryptography of staff accounts, with node:crypto only: password hashing (scrypt), TOTP
 * (RFC 6238 / RFC 4226, HMAC-SHA1, 6 digits, 30 s), random tokens and secrets, and authenticated
 * encryption (AES-256-GCM) of the TOTP secrets. No I/O here; the key comes from ./secret.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

// --- Passwords -----------------------------------------------------------------------------------

/** scrypt cost: N = 2^15, r = 8, p = 1 (about 32 MiB, tens of milliseconds). Stored with each hash. */
const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 32 } as const;
const SCRYPT_MAXMEM = 128 * 1024 * 1024;

function scryptAsync(password: string, salt: Buffer, N: number, r: number, p: number, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize("NFC"), salt, keylen, { N, r, p, maxmem: SCRYPT_MAXMEM }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

/** "scrypt$N$r$p$<salt b64url>$<hash b64url>", with a fresh 16-byte salt. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, SCRYPT.N, SCRYPT.r, SCRYPT.p, SCRYPT.keylen);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

/** Constant-time check of a password against a stored hash. False for a malformed hash. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  if (![N, r, p].every((n) => Number.isSafeInteger(n) && n > 0) || N > 1 << 20) return false;
  const salt = Buffer.from(parts[4], "base64url");
  const expected = Buffer.from(parts[5], "base64url");
  if (salt.length < 16 || expected.length < 16) return false;
  const actual = await scryptAsync(password, salt, N, r, p, expected.length);
  return timingSafeEqual(actual, expected);
}

/**
 * A hash that never matches: checked against when the username does not exist, so a sign-in for an
 * unknown name costs the same time as one for a real account.
 */
let dummy: Promise<string> | null = null;
export function dummyPasswordHash(): Promise<string> {
  dummy ??= hashPassword(randomBytes(24).toString("base64url"));
  return dummy;
}

/**
 * A random initial password: 20 characters from an alphabet without look-alikes (no 0/O, 1/l/I),
 * in groups of 5 so it can be read out: about 115 bits.
 */
export function randomInitialPassword(): string {
  return randomGroups(4);
}

/**
 * One PART of an initial password issued through the office (decided 2026-11-26): two groups of
 * five characters from the same alphabet (about 57 bits). The proposer gets part 1, the approver
 * part 2; the password is `${part1}-${part2}`, so it has the same shape as randomInitialPassword().
 */
export function randomPasswordPart(): string {
  return randomGroups(2);
}

/** `groups` groups of 5 characters from an alphabet without look-alikes, joined by "-" (rejection sampling: no bias). */
function randomGroups(groups: number): string {
  const alphabet = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const out: string[] = [];
  while (out.length < groups * 5) {
    const byte = randomBytes(1)[0];
    if (byte < alphabet.length * Math.floor(256 / alphabet.length)) out.push(alphabet[byte % alphabet.length]);
  }
  return Array.from({ length: groups }, (_, g) => out.slice(g * 5, g * 5 + 5).join("")).join("-");
}

// --- Tokens --------------------------------------------------------------------------------------

/** A random 256-bit token, base64url. */
export const randomToken = () => randomBytes(32).toString("base64url");

export const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest();

/** Constant-time string comparison (compares SHA-256 digests, so lengths do not leak either). */
export function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

// --- TOTP ----------------------------------------------------------------------------------------

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s=-]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = BASE32.indexOf(ch);
    if (i < 0) throw new Error("not base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export const TOTP_PERIOD = 30;
export const TOTP_DIGITS = 6;

/** A new TOTP secret: 160 random bits, base32 (RFC 4226 recommends 160). */
export const newTotpSecret = () => base32Encode(randomBytes(20));

/** The 30-second step a time falls in. */
export const totpStep = (atMs: number) => Math.floor(atMs / 1000 / TOTP_PERIOD);

/** HOTP (RFC 4226) with HMAC-SHA1, 6 digits. */
export function hotp(secret: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac("sha1", secret).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const code = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** TOTP_DIGITS;
  return String(code).padStart(TOTP_DIGITS, "0");
}

export const totpCode = (secretBase32: string, atMs: number = Date.now()) => hotp(base32Decode(secretBase32), totpStep(atMs));

/**
 * The step a code matches, within one step either side of now (clock drift), or null. Compared in
 * constant time; a step at or before `lastStep` is never accepted (the code was used already).
 */
export function matchTotp(secretBase32: string, code: string, lastStep: number | null, atMs: number = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const secret = base32Decode(secretBase32);
  const now = totpStep(atMs);
  let found: number | null = null;
  for (const step of [now - 1, now, now + 1]) {
    const ok = timingSafeEqual(Buffer.from(hotp(secret, step)), Buffer.from(code));
    if (ok && (lastStep === null || step > lastStep) && found === null) found = step;
  }
  return found;
}

/** The otpauth:// URI an authenticator app reads from the QR code. */
export function otpauthUri(issuer: string, account: string, secretBase32: string): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const params = new URLSearchParams({ secret: secretBase32, issuer, algorithm: "SHA1", digits: String(TOTP_DIGITS), period: String(TOTP_PERIOD) });
  return `otpauth://totp/${label}?${params.toString()}`;
}

// --- Encryption of stored secrets ----------------------------------------------------------------

/** AES-256-GCM with a random 96-bit IV. "v1.<iv>.<tag>.<ciphertext>", base64url. `context` is bound as AAD. */
export function encryptSecret(key: Buffer, plaintext: string, context: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(context));
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}

/** Throws when the ciphertext was altered, belongs to another context, or the key is not the one it was made with. */
export function decryptSecret(key: Buffer, sealed: string, context: string): string {
  const [v, iv, tag, data] = sealed.split(".");
  if (v !== "v1" || !iv || !tag || data === undefined) throw new Error("not a sealed secret");
  const tagBytes = Buffer.from(tag, "base64url");
  if (tagBytes.length !== 16) throw new Error("not a sealed secret"); // never accept a shortened tag
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(tagBytes);
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}
