/**
 * A vector made by the SWIFT code (CryptoKit, ios/LicencaKit HolderKeyTests.swiftVector) and checked
 * here by the TypeScript code: a presentation link the phone signs, the handover message and the
 * letter key's signature over it, and the letter's private scalar deriving its public key. Proves
 * that what the iPhone makes, the web verifier and the server accept.
 */
import { createPrivateKey, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  fromBase64Url, handoverMessage, parsePresentation, presentationMessage, toBase64Url, verifyPresentation, verifySignature, type HolderKeyCheck,
} from "@/lib/licence/holder-key";
import type { Address } from "@/lib/registry/tar-id";

const v = JSON.parse(readFileSync(path.resolve(__dirname, "../../ios/LicencaKit/Tests/LicencaKitTests/Fixtures/holder-key-swift.json"), "utf8"));

describe("a Swift-made vector", () => {
  it("the phone's presentation verifies on the web, 5 seconds later, and not for another id", async () => {
    const url = new URL(v.presentationLink);
    const id = decodeURIComponent(url.pathname.split("/").pop()!);
    expect(id).toBe(v.licenceId);
    const key: HolderKeyCheck = {
      status: "registered",
      evidence: { recordId: v.licenceId, contract: "0x0" as Address, publicKey: v.phonePublicKey, stage: "phone", date: "2026-11-18", proof: null as never, deployedAtNonce: 1 },
    };
    const presentation = parsePresentation(url.search);
    expect(await verifyPresentation(id, presentation, key, new Date((v.t + 5) * 1000))).toEqual({ status: "verified", secondsAgo: 5 });
    expect((await verifyPresentation(id.replace(/:(?=[0-9a-f]{40}$)/, ":0x"), presentation, key, new Date((v.t + 5) * 1000))).status).toBe("bad_signature");
  });

  it("the handover the phone signs with the letter's key verifies with node:crypto, as the server checks it", () => {
    expect(v.handoverMessage).toBe(handoverMessage(v.licenceId, 1, v.phonePublicKey));
    const raw = fromBase64Url(v.letterPublicKey)!;
    const pub = createPublicKey({ key: { kty: "EC", crv: "P-256", x: toBase64Url(raw.slice(1, 33)), y: toBase64Url(raw.slice(33)) }, format: "jwk" });
    expect(verify("sha256", Buffer.from(v.handoverMessage), { key: pub, dsaEncoding: "ieee-p1363" }, fromBase64Url(v.handoverSignature)!)).toBe(true);
  });

  it("the letter's scalar derives its public key; WebCrypto agrees on the signature", async () => {
    const raw = fromBase64Url(v.letterPublicKey)!;
    const priv = createPrivateKey({ key: { kty: "EC", crv: "P-256", x: toBase64Url(raw.slice(1, 33)), y: toBase64Url(raw.slice(33)), d: v.letterPrivateKey }, format: "jwk" });
    expect(toBase64Url(new Uint8Array(createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(-65)))).toBe(v.letterPublicKey);
    expect(await verifySignature(v.letterPublicKey, v.handoverMessage, v.handoverSignature)).toBe(true);
    expect(await verifySignature(v.letterPublicKey, presentationMessage(v.licenceId, v.t), v.handoverSignature)).toBe(false);
  });
});
