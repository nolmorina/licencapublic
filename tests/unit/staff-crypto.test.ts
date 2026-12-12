import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  base32Decode, base32Encode, decryptSecret, encryptSecret, hashPassword, hotp, matchTotp, otpauthUri, randomInitialPassword, sameSecret, totpCode,
  verifyPassword,
} from "@/lib/server/auth/crypto";
import { LOCK_AFTER, lockSeconds } from "@/lib/server/auth/accounts";
import { can, eventPermission } from "@/lib/server/auth/roles";

// RFC 6238 appendix B, SHA-1 secret "12345678901234567890"; the 6-digit code is the last 6 of the 8-digit one.
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890"));
const RFC_VECTORS: [number, string][] = [
  [59, "94287082"], [1111111109, "07081804"], [1111111111, "14050471"], [1234567890, "89005924"], [2000000000, "69279037"],
];

describe("TOTP (RFC 6238, SHA-1, 6 digits, 30 s)", () => {
  it("matches the RFC test vectors", () => {
    for (const [time, eight] of RFC_VECTORS) expect(totpCode(RFC_SECRET, time * 1000)).toBe(eight.slice(2));
  });

  it("matches the RFC 4226 HOTP vectors", () => {
    const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
    expected.forEach((code, counter) => expect(hotp(Buffer.from("12345678901234567890"), counter)).toBe(code));
  });

  it("accepts one step either side, not two; a used step (or an older one) is refused", () => {
    const now = 1_700_000_000_000;
    const step = Math.floor(now / 30_000);
    const at = (s: number) => totpCode(RFC_SECRET, s * 30_000);
    expect(matchTotp(RFC_SECRET, at(step), null, now)).toBe(step);
    expect(matchTotp(RFC_SECRET, at(step - 1), null, now)).toBe(step - 1);
    expect(matchTotp(RFC_SECRET, at(step + 1), null, now)).toBe(step + 1);
    expect(matchTotp(RFC_SECRET, at(step - 2), null, now)).toBeNull();
    expect(matchTotp(RFC_SECRET, at(step + 2), null, now)).toBeNull();
    // Replay: once `step` was used, the same code (and the previous step's) is refused.
    expect(matchTotp(RFC_SECRET, at(step), step, now)).toBeNull();
    expect(matchTotp(RFC_SECRET, at(step - 1), step, now)).toBeNull();
    expect(matchTotp(RFC_SECRET, at(step + 1), step, now)).toBe(step + 1);
    for (const bad of ["", "12345", "1234567", "abcdef", "12 345"]) expect(matchTotp(RFC_SECRET, bad, null, now)).toBeNull();
  });

  it("base32 round-trips and the otpauth URI carries the parameters", () => {
    const bytes = randomBytes(20);
    expect(base32Decode(base32Encode(bytes)).equals(bytes)).toBe(true);
    const uri = otpauthUri("Licenca OIK", "oik.officer", "JBSWY3DPEHPK3PXP");
    expect(uri.startsWith("otpauth://totp/Licenca%20OIK:oik.officer?")).toBe(true);
    const params = new URL(uri.replace("otpauth://", "https://")).searchParams;
    expect(Object.fromEntries(params)).toEqual({ secret: "JBSWY3DPEHPK3PXP", issuer: "Licenca OIK", algorithm: "SHA1", digits: "6", period: "30" });
  });
});

describe("passwords", () => {
  it("scrypt hashes carry their parameters and a fresh salt; only the right password verifies", async () => {
    const a = await hashPassword("correct horse battery");
    const b = await hashPassword("correct horse battery");
    expect(a).not.toBe(b);
    expect(a.split("$").slice(0, 4)).toEqual(["scrypt", "32768", "8", "1"]);
    expect(a).not.toContain("correct");
    expect(await verifyPassword("correct horse battery", a)).toBe(true);
    expect(await verifyPassword("correct horse batterY", a)).toBe(false);
    expect(await verifyPassword("x", "not-a-hash")).toBe(false);
    expect(await verifyPassword("x", "scrypt$99999999$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA")).toBe(false);
  });

  it("initial passwords are long, random and readable", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const p = randomInitialPassword();
      expect(p).toMatch(/^[a-km-zA-HJ-NP-Z2-9]{5}(-[a-km-zA-HJ-NP-Z2-9]{5}){3}$/);
      seen.add(p);
    }
    expect(seen.size).toBe(50);
  });

  it("lockout grows from the fifth failure, doubling, capped at an hour", () => {
    expect(lockSeconds(LOCK_AFTER - 1)).toBe(0);
    expect([5, 6, 7, 8].map(lockSeconds)).toEqual([60, 120, 240, 480]);
    expect(lockSeconds(50)).toBe(3600);
  });

  it("compares secrets in constant time regardless of length", () => {
    expect(sameSecret("a".repeat(40), "a".repeat(40))).toBe(true);
    expect(sameSecret("a".repeat(40), "a".repeat(41))).toBe(false);
  });
});

describe("encrypted TOTP secrets (AES-256-GCM)", () => {
  it("decrypts only with the same key and context, and detects tampering", () => {
    const key = randomBytes(32);
    const sealed = encryptSecret(key, "JBSWY3DPEHPK3PXP", "totp:a");
    expect(sealed).not.toContain("JBSWY3DPEHPK3PXP");
    expect(decryptSecret(key, sealed, "totp:a")).toBe("JBSWY3DPEHPK3PXP");
    expect(() => decryptSecret(key, sealed, "totp:b")).toThrow();
    expect(() => decryptSecret(randomBytes(32), sealed, "totp:a")).toThrow();
    const parts = sealed.split(".");
    parts[3] = Buffer.from("XXXXXXXXXXXXXXXX").toString("base64url");
    expect(() => decryptSecret(key, parts.join("."), "totp:a")).toThrow();
  });
});

describe("roles", () => {
  it("officers propose issues and change; registrars also suspend and propose; admins manage accounts only; only the system issues and revokes directly", () => {
    expect(["pending.issue", "licences.change", "holder.letter"].every((p) => can("officer", p as never))).toBe(true);
    expect(["pending.issue", "holder.letter"].every((p) => can("registrar", p as never))).toBe(true);
    // Issuing takes two people (2026-11-27): no person issues directly.
    for (const role of ["officer", "registrar", "admin"] as const) expect(can(role, "licences.issue")).toBe(false);
    expect(can("system", "licences.issue")).toBe(true);
    expect(can("system", "pending.issue")).toBe(false);
    expect(can("officer", "licences.suspend")).toBe(false);
    expect(can("officer", "pending.propose")).toBe(false);
    expect(can("officer", "audit.read")).toBe(false);
    expect(can("registrar", "licences.suspend")).toBe(true);
    expect(can("registrar", "pending.propose")).toBe(true);
    expect(can("registrar", "audit.read")).toBe(false);
    expect(can("admin", "audit.read")).toBe(true);
    expect(can("registrar", "staff.manage")).toBe(false);
    expect(can("admin", "staff.manage")).toBe(true);
    expect(can("admin", "licences.read")).toBe(false);
    expect(can("admin", "licences.issue")).toBe(false);
    for (const role of ["officer", "registrar", "admin"] as const) expect(can(role, "licences.direct")).toBe(false);
    expect(can("system", "licences.direct")).toBe(true);
    expect(eventPermission("revoked")).toBe("licences.direct");
    expect(eventPermission("suspended")).toBe("licences.suspend");
    expect(eventPermission("renewed")).toBe("licences.change");
  });
});
