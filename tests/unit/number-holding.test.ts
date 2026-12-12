/**
 * A check that began from a typed licence number: the register only suggests which record to check,
 * and the verified licence must carry that number. Mirrors `LicenceVerifier.holding(_:toNumber:)` in
 * the iOS app. `verifyLicence` itself is unchanged: a QR code, a link or a file has no typed number.
 */
import { describe, expect, it } from "vitest";
import { holdToNumber, verifyLicence } from "@/lib/licence/verify";
import { LICENCE_ID, MEDICAL_LICENCE_ID, UNKNOWN_ID, altered, licencePayload, makeWorld, medicalPayload } from "../helpers/fakes";

describe("holding a verified licence to the typed number", () => {
  it("the same number keeps the verdict and the licence", async () => {
    const r = await verifyLicence(LICENCE_ID, makeWorld().deps());
    expect(r.verdict).toBe("valid");
    expect(holdToNumber(r, "OIK-700001")).toBe(r);
  });

  it("compares trimmed and in upper case", async () => {
    const r = await verifyLicence(LICENCE_ID, makeWorld().deps());
    const held = holdToNumber(r, "  oik-700001 ");
    expect(held.verdict).toBe("valid");
    expect(held.licence?.licenceNumber).toBe("OIK-700001");
  });

  it("a genuine licence with another number is unverifiable, and nothing of it is kept", async () => {
    const r = await verifyLicence(LICENCE_ID, makeWorld().deps());
    expect(r.verdict).toBe("valid");
    const held = holdToNumber(r, "OIK-700002");
    expect(held.verdict).toBe("unverifiable");
    expect(held.reason).toBe("number_mismatch");
    expect(held.licence).toBeNull();
    expect(held.latest).toBeNull();
    expect(held.presented).toBeNull();
    expect(held.tarId).toBe(r.tarId);
  });

  it("every authentic verdict is caught, not only valid", async () => {
    const revoked = licencePayload({ status: "revoked", event: { type: "revoked", date: "2026-05-01T10:00:00Z", reason: "disciplinary_decision" } });
    const r = await verifyLicence(LICENCE_ID, makeWorld([revoked]).deps());
    expect(r.verdict).toBe("revoked");
    expect(holdToNumber(r, "OIK-999999").verdict).toBe("unverifiable");
  });

  it("the other chamber's licence answering a number is caught", async () => {
    const r = await verifyLicence(MEDICAL_LICENCE_ID, makeWorld([licencePayload()], [medicalPayload()]).deps());
    expect(r.licence).not.toBeNull();
    const held = holdToNumber(r, "OIK-700001");
    expect(held.verdict).toBe("unverifiable");
    expect(held.reason).toBe("number_mismatch");
  });

  it("a result without a verified licence is returned unchanged", async () => {
    const missing = await verifyLicence(UNKNOWN_ID, makeWorld().deps());
    expect(holdToNumber(missing, "OIK-123456")).toBe(missing);
    // A Registry serving an altered copy: tampered, no licence, so the number has nothing to add.
    const w = makeWorld();
    const lying = altered(licencePayload(), (c) => { c.licenceNumber = "OIK-123456"; });
    const forged = await verifyLicence(LICENCE_ID, w.deps({
      fetchLatest: async (id) => (id === LICENCE_ID ? { version: 1, data: lying, checksum: null } : w.honestLatest(id)),
    }));
    expect(forged.verdict).toBe("tampered");
    expect(holdToNumber(forged, "OIK-123456")).toBe(forged);
  });
});
