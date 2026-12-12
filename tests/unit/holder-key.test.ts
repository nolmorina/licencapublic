/**
 * The holder letter (src/lib/licence/holder-key.ts): byte formats, the key record's shape, letter
 * and presentation links, signatures (WebCrypto against node:crypto, both ways), and
 * `checkHolderKey` / `verifyHolderKey` scenarios on mocked chain and Registry answers. The cases come
 * from the fixtures that the Swift tests also run (scripts/holder-key-fixtures.ts); here every
 * expected value is computed again by the TypeScript code and compared.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildHolderKeyPayload, checkHolderKey, fromBase64Url, handoverMessage, holderKeyInputSchema, letterExpired, holderKeyPayloadSchema, letterLink, parseLetterLink,
  parsePresentation, presentationLink, presentationMessage, presentationNeedsCaution, toBase64Url, verifyPresentation, verifySignature,
  type FetchedHolderKey, type HolderKeyCheck,
} from "@/lib/licence/holder-key";
import type { Hex } from "@/lib/registry/canonical";
import { ChainError, type ChainReader } from "@/lib/registry/chain";
import type { Address } from "@/lib/registry/tar-id";

const FIXTURES = path.resolve(__dirname, "../../ios/LicencaKit/Tests/LicencaKitTests/Fixtures");
const load = (name: string) => JSON.parse(readFileSync(path.join(FIXTURES, name), "utf8"));
const vectors = load("holder-key-vectors.json");
const scenarioFile = load("holder-key-scenarios.json");

const ROOT = "urn:tar:eip155.31337:e7f1725e7734ce288f8367e1bb143e90bb3f0512";
const LICENCE = vectors.licenceId as string;

/** node:crypto key objects from the fixture's base64url strings. */
function nodeKeys(privateKey: string, publicKey: string) {
  const pub = fromBase64Url(publicKey)!;
  const jwk = { kty: "EC", crv: "P-256", x: toBase64Url(pub.slice(1, 33)), y: toBase64Url(pub.slice(33)), d: privateKey };
  return { priv: createPrivateKey({ key: jwk, format: "jwk" }), pub: createPublicKey({ key: { ...jwk, d: undefined }, format: "jwk" }) };
}

describe("base64url", () => {
  it("encodes and decodes the vectors", () => {
    for (const { hex, text } of vectors.base64url.valid) {
      expect(toBase64Url(new Uint8Array(Buffer.from(hex, "hex")))).toBe(text);
      expect(Buffer.from(fromBase64Url(text)!).toString("hex")).toBe(hex);
      expect(Buffer.from(hex, "hex").toString("base64url")).toBe(text);
    }
  });
  it("refuses padding, other alphabets, impossible lengths and non-zero unused bits", () => {
    expect(vectors.base64url.invalid.length).toBeGreaterThanOrEqual(7);
    for (const text of vectors.base64url.invalid) expect(fromBase64Url(text)).toBeNull();
  });
});

describe("the key record", () => {
  const good = buildHolderKeyPayload(ROOT, LICENCE, vectors.holder.publicKey, "letter", new Date("2026-11-24T23:30:00Z"));

  it("is built with the day in Kosovo", () => {
    expect(good).toEqual({ "@context": ROOT, "@type": "LicenceHolderKey", licence: LICENCE, algorithm: "ES256", publicKey: vectors.holder.publicKey, stage: "letter", date: "2026-11-25" });
    expect(buildHolderKeyPayload(ROOT, LICENCE, null).stage).toBe("cancelled");
    expect(buildHolderKeyPayload(ROOT, LICENCE, vectors.holder.publicKey, "phone").stage).toBe("phone");
  });
  it("is strict: no extra field, the right type and algorithm, a 65-byte uncompressed key or null", () => {
    expect(holderKeyPayloadSchema.safeParse({ ...good, publicKey: null, stage: "cancelled" }).success).toBe(true);
    expect(holderKeyPayloadSchema.safeParse({ ...good, stage: "phone" }).success).toBe(true);
    for (const bad of [
      { ...good, publicKey: null },
      { ...good, stage: "cancelled" },
      { ...good, stage: "office" },
      { ...good, holderName: "Arta Krasniqi" },
      { ...good, "@type": "LicenceWithdrawal" },
      { ...good, algorithm: "ES384" },
      { ...good, publicKey: `${vectors.holder.publicKey}A` },
      { ...good, publicKey: `C${vectors.holder.publicKey.slice(1)}` }, // not 0x04
      { ...good, publicKey: vectors.holder.publicKey.replace(/.$/, "=") },
      { ...good, licence: "OIK-100001" },
      { ...good, date: "2026-11-25T10:00:00Z" },
    ]) expect(holderKeyPayloadSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it("the office input takes a public key or null, nothing else", () => {
    expect(holderKeyInputSchema.safeParse({ publicKey: vectors.holder.publicKey }).success).toBe(true);
    expect(holderKeyInputSchema.safeParse({ publicKey: null }).success).toBe(true);
    expect(holderKeyInputSchema.safeParse({ publicKey: vectors.holder.publicKey, privateKey: vectors.holder.privateKey }).success).toBe(false);
    expect(holderKeyInputSchema.safeParse({}).success).toBe(false);
  });
});

describe("letter links", () => {
  it("carry the licence id in the path and the private scalar in the fragment", () => {
    expect(letterLink(vectors.base, LICENCE, vectors.holder.privateKey)).toBe(vectors.letterLink);
    expect(vectors.letterLink).toBe(`http://localhost:3000/letter/${LICENCE}#k=${vectors.holder.privateKey}`);
  });
  it("parse the valid forms and refuse the rest", () => {
    for (const link of vectors.letterLinks.valid) {
      const parsed = parseLetterLink(link);
      expect(parsed?.privateKey, link).toBe(vectors.holder.privateKey);
    }
    for (const link of vectors.letterLinks.invalid) expect(parseLetterLink(link), link).toBeNull();
  });
  it("the private scalar derives the registered public key", () => {
    const { priv } = nodeKeys(vectors.holder.privateKey, vectors.holder.publicKey);
    const raw = createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(-65);
    expect(toBase64Url(new Uint8Array(raw))).toBe(vectors.holder.publicKey);
  });
});

describe("signatures", () => {
  it("node:crypto's fixture signature verifies with WebCrypto, and not on another message", async () => {
    const { message, signature } = vectors.signature;
    expect(await verifySignature(vectors.holder.publicKey, message, signature)).toBe(true);
    expect(await verifySignature(vectors.holder.publicKey, `${message}0`, signature)).toBe(false);
    expect(await verifySignature(vectors.stranger.publicKey, message, signature)).toBe(false);
  });
  it("a WebCrypto signature verifies with node:crypto (raw r||s)", async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const message = presentationMessage(LICENCE, 1_795_000_000);
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(message)));
    expect(sig.length).toBe(64);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const { pub } = nodeKeys((await crypto.subtle.exportKey("jwk", pair.privateKey)).d!, toBase64Url(raw));
    expect(verify("sha256", Buffer.from(message), { key: pub, dsaEncoding: "ieee-p1363" }, sig)).toBe(true);
  });
  it("a key off the curve is refused, not trusted", async () => {
    const off = toBase64Url(new Uint8Array([4, ...new Array(64).fill(1)]));
    expect(await verifySignature(off, vectors.signature.message, vectors.signature.signature)).toBe(false);
  });
});

describe("presentations", () => {
  const now = new Date(vectors.now * 1000);
  const registered = (publicKey: string): Extract<HolderKeyCheck, { status: "registered" }> => ({
    status: "registered", evidence: { recordId: LICENCE, contract: "0x0" as Address, publicKey, stage: "phone", date: "2026-11-18", proof: null as never, deployedAtNonce: 3 },
  });

  it.each(vectors.presentations.map((p: { name: string }) => [p.name, p]) as [string, unknown][])("%s", async (_name, p) => {
    const c = p as { link: string; key: string; expected: unknown };
    const key: HolderKeyCheck = c.key === "none" ? { status: "none" }
      : c.key === "cancelled" ? { status: "cancelled", evidence: { ...(registered("").evidence), publicKey: null, stage: "cancelled" } }
      : c.key === "letter" ? { status: "registered", evidence: { ...registered(vectors.holder.publicKey).evidence, stage: "letter" } } : registered(vectors.holder.publicKey);
    const url = new URL(c.link);
    const id = decodeURIComponent(url.pathname.split("/").pop()!);
    expect(await verifyPresentation(id, parsePresentation(url.search), key, now)).toEqual(c.expected);
  });

  it("the link has the documented form and only bad or stale signatures ask for caution", () => {
    expect(presentationLink(vectors.base, LICENCE, { t: 12, s: "x" })).toBe(`http://localhost:3000/v/${LICENCE}?t=12&s=x`);
    expect(presentationMessage(LICENCE, 12)).toBe(`licenca-presentation:v1:${LICENCE}:12`);
    expect(presentationNeedsCaution({ status: "bad_signature" })).toBe(true);
    expect(presentationNeedsCaution({ status: "stale", secondsAgo: 91 })).toBe(true);
    for (const s of ["absent", "no_key", "future", "unchecked"] as const) expect(presentationNeedsCaution({ status: s } as never)).toBe(false);
    expect(presentationNeedsCaution({ status: "verified", secondsAgo: 3 })).toBe(false);
  });

  it("a fresh node:crypto presentation verifies end to end", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pub = toBase64Url(new Uint8Array(publicKey.export({ format: "der", type: "spki" }).subarray(-65)));
    const t = Math.floor(Date.now() / 1000) - 3;
    const s = toBase64Url(new Uint8Array(sign("sha256", Buffer.from(presentationMessage(LICENCE, t)), { key: privateKey, dsaEncoding: "ieee-p1363" })));
    const link = new URL(presentationLink("http://localhost:3000", LICENCE, { t, s }));
    const check = await verifyPresentation(LICENCE, parsePresentation(link.search), registered(pub));
    expect(check.status).toBe("verified");
  });
});

// --- checkHolderKey / verifyHolderKey scenarios -------------------------------------------------

interface Scenario {
  name: string;
  licenceId: string;
  issuer: { id: "oik" | "omk"; wallet: Address; rootId: string };
  transactions: Record<string, number>;
  contracts: Record<string, { owner: string; checksums: Hex[] }>;
  source: FetchedHolderKey | null | "down";
  chainDown?: boolean;
  expected: Record<string, unknown>;
}

class MockChain implements ChainReader {
  readonly rpcUrl = "mock://chain";
  constructor(private s: Scenario) {}
  private down() { if (this.s.chainDown) throw new ChainError("rpc_unreachable", "down"); }
  async chainId() { return 31337; }
  async transactionCount(a: Address) { this.down(); return this.s.transactions[a.toLowerCase()] ?? 0; }
  async state(contract: Address) {
    this.down();
    const c = this.s.contracts[contract.toLowerCase()];
    if (!c) throw new ChainError("no_contract", "none");
    return { totalVersions: c.checksums.length, owner: c.owner.toLowerCase() as Address };
  }
  async checksum(contract: Address, version: number) {
    this.down();
    const c = this.s.contracts[contract.toLowerCase()];
    if (!c) throw new ChainError("no_contract", "none");
    if (!Number.isInteger(version) || version < 1 || version > c.checksums.length) throw new ChainError("no_such_version", "none");
    return c.checksums[version - 1];
  }
}

describe("checkHolderKey scenarios (mocked chain and Registry)", () => {
  const scenarios = scenarioFile.scenarios as Scenario[];

  it("cover every case the design names", () => {
    const names = scenarios.map((s) => s.name);
    for (const n of ["genuine", "deployed by another wallet", "owner() names the chamber, but its wallet did not deploy it", "names another licence",
      "older version presented as current", "tampered content", "cancelled key", "Registry down"]) expect(names).toContain(n);
  });

  it.each(scenarios.map((s) => [s.name, s]))("%s", async (_name, s) => {
    const sc = s as Scenario;
    const check = await checkHolderKey(
      { tarId: sc.licenceId, licence: {} as never, trust: { issuer: sc.issuer.id } as never },
      {
        chain: new MockChain(sc), chainId: 31337, trust: [{ id: sc.issuer.id, wallet: sc.issuer.wallet, profileId: null, rootId: sc.issuer.rootId }],
        fetchHolderKey: async () => { if (sc.source === "down") throw new Error("down"); return sc.source; },
      },
    );
    if (check.status === "registered" || check.status === "cancelled") {
      const e = check.evidence;
      expect({ status: check.status, recordId: e.recordId, contract: e.contract, publicKey: e.publicKey, stage: e.stage, date: e.date, deployedAtNonce: e.deployedAtNonce, version: e.proof.version, computed: e.proof.computed })
        .toEqual(sc.expected);
    } else {
      expect({ status: check.status }).toEqual(sc.expected);
    }
  });

  it("a licence that did not verify as a chamber's own gets no key looked up", async () => {
    let asked = 0;
    const deps = { chain: new MockChain(scenarios[0]), chainId: 31337, trust: [], fetchHolderKey: async () => { asked += 1; return null; } };
    expect(await checkHolderKey({ tarId: LICENCE, licence: null, trust: { issuer: "oik" } as never }, deps)).toEqual({ status: "not_applicable" });
    expect(await checkHolderKey({ tarId: LICENCE, licence: {} as never, trust: { issuer: null } as never }, deps)).toEqual({ status: "not_applicable" });
    expect(asked).toBe(0);
  });
});

describe("the key handover message and the letter's 30 days", () => {
  it("the letter key's handover signature verifies, and not for another version (replay)", async () => {
    const h = vectors.handover;
    expect(h.message).toBe(handoverMessage(LICENCE, h.version, h.newPublicKey));
    expect(h.message).toBe(`licenca-key-handover:v1:${LICENCE}:1:${h.newPublicKey}`);
    expect(await verifySignature(h.letterPublicKey, h.message, h.signature)).toBe(true);
    expect(await verifySignature(h.letterPublicKey, h.replayMessage, h.signature)).toBe(false);
    expect(await verifySignature(h.newPublicKey, h.message, h.signature)).toBe(false);
  });
  it("a letter works on its day and for 30 days after it, by Kosovo days", () => {
    for (const c of vectors.letterExpiry) expect(letterExpired(c.date, new Date(c.now)), `${c.date} at ${c.now}`).toBe(c.expired);
    expect(vectors.letterExpiry.map((c: { expired: boolean }) => c.expired)).toEqual([false, false, true, true, false, true]);
  });
});
