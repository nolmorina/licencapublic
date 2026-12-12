/**
 * The pure-JavaScript stand-ins (src/lib/licence/soft-crypto.ts) against WebCrypto and node:crypto,
 * both ways: what a page without `crypto.subtle` (plain http from a LAN address) makes or checks
 * must be byte-for-byte what WebCrypto, the server and the iPhone make or check. Each path is forced
 * with the `engine` argument; one block stubs `crypto` (restored after each test) to prove the
 * automatic choice.
 */
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, randomBytes, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fromBase64Url, letterLink, makeLetterKeyPair, parseLetterLink, parsePresentation, presentationMessage, toBase64Url, verifyPresentation, verifySignature,
  type HolderKeyCheck,
} from "@/lib/licence/holder-key";
import { pickEngine, softAesGcmDecrypt, softAesGcmEncrypt, softP256Generate, softP256Sign, softP256Verify, type CryptoEngine } from "@/lib/licence/soft-crypto";
import { STANDING_IV_BYTES, openStanding, sealStanding } from "@/lib/licence/standing";
import type { Address } from "@/lib/registry/tar-id";

const FIXTURES = path.resolve(__dirname, "../../ios/LicencaKit/Tests/LicencaKitTests/Fixtures");
const load = (name: string) => JSON.parse(readFileSync(path.join(FIXTURES, name), "utf8"));
const vectors = load("holder-key-vectors.json");
const swift = load("holder-key-swift.json");

const ENGINES: CryptoEngine[] = ["webcrypto", "soft"];
const enc = (s: string) => new TextEncoder().encode(s);
const N = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551"); // P-256 order

/** Sign with WebCrypto from base64url key strings (JWK import), raw r||s. */
async function webSign(privateKey: string, publicKey: string, message: string): Promise<string> {
  const raw = fromBase64Url(publicKey)!;
  const key = await crypto.subtle.importKey(
    "jwk", { kty: "EC", crv: "P-256", x: toBase64Url(raw.slice(1, 33)), y: toBase64Url(raw.slice(33)), d: privateKey },
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"],
  );
  return toBase64Url(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc(message))));
}

/** The same signature with s replaced by n - s (the other valid form; WebCrypto and CryptoKit make both). */
function flipS(signature: string): string {
  const b = fromBase64Url(signature)!;
  const s = BigInt(`0x${Buffer.from(b.slice(32)).toString("hex")}`);
  const out = new Uint8Array(b);
  out.set(Buffer.from((N - s).toString(16).padStart(64, "0"), "hex"), 32);
  return toBase64Url(out);
}

describe("P-256 letter keys", () => {
  it("both engines make the same shapes: a 65-byte uncompressed public key and a 43-character scalar", async () => {
    for (const engine of ENGINES) {
      const pair = await makeLetterKeyPair(engine);
      expect(fromBase64Url(pair.publicKey)!.length, engine).toBe(65);
      expect(fromBase64Url(pair.publicKey)![0], engine).toBe(4);
      expect(pair.privateKey, engine).toMatch(/^[A-Za-z0-9_-]{43}$/);
      // The letter link carries the scalar unchanged, in either case.
      const link = letterLink("http://192.168.178.49:3000", vectors.licenceId, pair.privateKey);
      expect(parseLetterLink(link), engine).toEqual({ licenceId: vectors.licenceId, privateKey: pair.privateKey });
    }
  });

  it("a soft-made key pair is a valid pair for node:crypto and WebCrypto (scalar derives the public key; signatures cross)", async () => {
    for (let i = 0; i < 5; i++) {
      const pair = await makeLetterKeyPair("soft");
      const raw = fromBase64Url(pair.publicKey)!;
      const jwk = { kty: "EC", crv: "P-256", x: toBase64Url(raw.slice(1, 33)), y: toBase64Url(raw.slice(33)), d: pair.privateKey };
      const priv = createPrivateKey({ key: jwk, format: "jwk" }); // node checks that d matches x, y
      expect(toBase64Url(new Uint8Array(createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(-65)))).toBe(pair.publicKey);
      const message = presentationMessage(vectors.licenceId, 1_795_000_000 + i);
      const bySubtle = await webSign(pair.privateKey, pair.publicKey, message);
      expect(await verifySignature(pair.publicKey, message, bySubtle, "soft")).toBe(true);
      expect(await verifySignature(pair.publicKey, message, bySubtle, "webcrypto")).toBe(true);
    }
  });

  it("a WebCrypto-made key pair works with the soft signer and verifier", async () => {
    const pair = await makeLetterKeyPair("webcrypto");
    const message = "licenca-test";
    const sig = toBase64Url(await softP256Sign(fromBase64Url(pair.privateKey)!, enc(message)));
    expect(await verifySignature(pair.publicKey, message, sig, "webcrypto")).toBe(true);
    expect(await verifySignature(pair.publicKey, message, sig, "soft")).toBe(true);
  });

  it("random scalars come from crypto.getRandomValues, and without it no key is made", async () => {
    const spy = vi.spyOn(globalThis.crypto, "getRandomValues");
    await softP256Generate();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    vi.stubGlobal("crypto", {});
    await expect(softP256Generate()).rejects.toThrow(/getRandomValues/);
    vi.unstubAllGlobals();
  });
});

describe("ECDSA P-256 / SHA-256 signatures, raw r||s", () => {
  it("soft signatures verify with WebCrypto and node:crypto (ieee-p1363); WebCrypto signatures verify soft; both reject another message and key", async () => {
    const { privateKey, publicKey } = vectors.holder;
    const message = presentationMessage(vectors.licenceId, vectors.now);
    const soft = toBase64Url(await softP256Sign(fromBase64Url(privateKey)!, enc(message)));
    const web = await webSign(privateKey, publicKey, message);
    const raw = fromBase64Url(publicKey)!;
    const nodePub = createPublicKey({ key: { kty: "EC", crv: "P-256", x: toBase64Url(raw.slice(1, 33)), y: toBase64Url(raw.slice(33)) }, format: "jwk" });
    expect(nodeVerify("sha256", enc(message), { key: nodePub, dsaEncoding: "ieee-p1363" }, fromBase64Url(soft)!)).toBe(true);
    for (const engine of ENGINES) {
      for (const sig of [soft, web]) {
        expect(await verifySignature(publicKey, message, sig, engine), engine).toBe(true);
        expect(await verifySignature(publicKey, `${message}0`, sig, engine), engine).toBe(false);
        expect(await verifySignature(vectors.stranger.publicKey, message, sig, engine), engine).toBe(false);
      }
    }
  });

  it("high-S and low-S forms are both accepted, by both engines (no low-S rule)", async () => {
    const message = "licenca-high-s";
    const { privateKey, publicKey } = vectors.holder;
    const sig = await webSign(privateKey, publicKey, message);
    for (const engine of ENGINES) {
      expect(await verifySignature(publicKey, message, sig, engine), engine).toBe(true);
      expect(await verifySignature(publicKey, message, flipS(sig), engine), engine).toBe(true);
    }
  });

  it("a node:crypto signature (the fixture) and the iPhone's (Swift vector) verify soft, as with WebCrypto", async () => {
    for (const engine of ENGINES) {
      expect(await verifySignature(vectors.holder.publicKey, vectors.signature.message, vectors.signature.signature, engine), engine).toBe(true);
      const h = vectors.handover;
      expect(await verifySignature(h.letterPublicKey, h.message, h.signature, engine), engine).toBe(true);
      expect(await verifySignature(h.letterPublicKey, h.replayMessage, h.signature, engine), engine).toBe(false);
      expect(await verifySignature(swift.letterPublicKey, swift.handoverMessage, swift.handoverSignature, engine), engine).toBe(true);
      expect(await verifySignature(swift.letterPublicKey, presentationMessage(swift.licenceId, swift.t), swift.handoverSignature, engine), engine).toBe(false);
    }
  });

  it("malformed input is false, never an exception: off-curve key, DER signature, zero r, wrong lengths", async () => {
    const { message, signature } = vectors.signature;
    const off = toBase64Url(new Uint8Array([4, ...new Array(64).fill(1)]));
    const zeroR = toBase64Url(new Uint8Array([...new Array(32).fill(0), ...fromBase64Url(signature)!.slice(32)]));
    const der = toBase64Url(new Uint8Array(70).fill(0x30));
    for (const engine of ENGINES) {
      expect(await verifySignature(off, message, signature, engine), engine).toBe(false);
      expect(await verifySignature(vectors.holder.publicKey, message, zeroR, engine), engine).toBe(false);
      expect(await verifySignature(vectors.holder.publicKey, message, der, engine), engine).toBe(false);
      expect(await verifySignature(vectors.holder.publicKey, message, "", engine), engine).toBe(false);
    }
    expect(await softP256Verify(new Uint8Array(33), enc(message), fromBase64Url(signature)!)).toBe(false);
  });
});

describe("AES-256-GCM certificate seal", () => {
  const ref = "ab".repeat(32);
  const content = JSON.stringify({ licence: "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0", measures: [], note: "ë ç" });

  it("each engine opens what either sealed, only with the same key and ref, and never an altered seal", async () => {
    for (const sealer of ENGINES) {
      for (const opener of ENGINES) {
        const key = randomBytes(32).toString("base64url");
        const sealed = await sealStanding(content, key, ref, sealer);
        const label = `${sealer} -> ${opener}`;
        expect(await openStanding(sealed, key, ref, opener), label).toBe(content);
        expect(await openStanding(sealed, randomBytes(32).toString("base64url"), ref, opener), label).toBeNull();
        expect(await openStanding(sealed, key, "cd".repeat(32), opener), label).toBeNull();
        const blob = fromBase64Url(sealed)!;
        for (const at of [0, STANDING_IV_BYTES, blob.length - 1]) {
          const bad = new Uint8Array(blob);
          bad[at] ^= 1;
          expect(await openStanding(toBase64Url(bad), key, ref, opener), `${label} byte ${at}`).toBeNull();
        }
        expect(await openStanding(toBase64Url(blob.slice(0, -1)), key, ref, opener), label).toBeNull();
      }
    }
  });

  it("the layout is node:crypto's (the server's): IV || ciphertext || 16-byte tag, ref as associated data", async () => {
    const key = randomBytes(32);
    const keyText = key.toString("base64url");
    // Server layout -> soft open.
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key, iv);
    c.setAAD(Buffer.from(ref, "utf8"));
    const serverSealed = Buffer.concat([iv, c.update(content, "utf8"), c.final(), c.getAuthTag()]).toString("base64url");
    expect(await openStanding(serverSealed, keyText, ref, "soft")).toBe(content);
    // Soft seal -> node:crypto open.
    const blob = Buffer.from(fromBase64Url(await sealStanding(content, keyText, ref, "soft"))!);
    const d = createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12));
    d.setAAD(Buffer.from(ref, "utf8"));
    d.setAuthTag(blob.subarray(-16));
    expect(Buffer.concat([d.update(blob.subarray(12, -16)), d.final()]).toString("utf8")).toBe(content);
  });

  it("the raw stand-ins match WebCrypto byte for byte for the same key, nonce and data", async () => {
    const key = new Uint8Array(randomBytes(32));
    const iv = new Uint8Array(randomBytes(12));
    const aad = enc(ref);
    const plain = enc(content);
    const k = await crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, ["encrypt"]);
    const web = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad, tagLength: 128 }, k, plain));
    expect(Buffer.from(await softAesGcmEncrypt(key, iv, aad, plain)).equals(Buffer.from(web))).toBe(true);
    expect(Buffer.from((await softAesGcmDecrypt(key, iv, aad, web))!).toString("utf8")).toBe(content);
    expect(await softAesGcmDecrypt(key, iv, enc("other"), web)).toBeNull();
  });
});

describe("a runtime without crypto.subtle (plain http from a LAN address)", () => {
  afterEach(() => vi.unstubAllGlobals());
  const noSubtle = () => vi.stubGlobal("crypto", { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) });

  it("picks the stand-in by itself, and WebCrypto where it exists", () => {
    expect(pickEngine()).toBe("webcrypto");
    noSubtle();
    expect(pickEngine()).toBe("soft");
    expect(pickEngine("webcrypto")).toBe("webcrypto");
  });

  it("checks the iPhone's presentation (verified, not unchecked), makes a letter key, and opens a certificate", async () => {
    const key = randomBytes(32).toString("base64url");
    const sealed = await sealStanding("{}", key, "ab".repeat(32), "webcrypto");
    noSubtle();
    expect(globalThis.crypto.subtle).toBeUndefined();
    const url = new URL(swift.presentationLink);
    const id = decodeURIComponent(url.pathname.split("/").pop()!);
    const check: HolderKeyCheck = {
      status: "registered",
      evidence: { recordId: swift.licenceId, contract: "0x0" as Address, publicKey: swift.phonePublicKey, stage: "phone", date: "2026-11-18", proof: null as never, deployedAtNonce: 1 },
    };
    expect(await verifyPresentation(id, parsePresentation(url.search), check, new Date((swift.t + 5) * 1000))).toEqual({ status: "verified", secondsAgo: 5 });
    const pair = await makeLetterKeyPair();
    expect(pair.privateKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await openStanding(sealed, key, "ab".repeat(32))).toBe("{}");
    expect(await sealStanding("{}", key, "ab".repeat(32))).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

it("node:crypto signs, soft verifies (ieee-p1363)", async () => {
  const { privateKey, publicKey } = await softP256Generate();
  const raw = publicKey;
  const priv = createPrivateKey({ key: { kty: "EC", crv: "P-256", x: toBase64Url(raw.slice(1, 33)), y: toBase64Url(raw.slice(33)), d: toBase64Url(privateKey) }, format: "jwk" });
  const sig = nodeSign("sha256", enc("m"), { key: priv, dsaEncoding: "ieee-p1363" });
  expect(await softP256Verify(publicKey, enc("m"), new Uint8Array(sig))).toBe(true);
});
