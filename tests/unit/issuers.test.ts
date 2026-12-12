/**
 * Two issuers: the Chamber of Nurses (oik) and the Chamber of Doctors (omk). Each has its own
 * wallet, profile, number prefix, record type and professions. Rules under test:
 *  - number prefix, record type, profession and specialty must agree with the issuer;
 *  - a record is trusted only when ONE chamber's wallet deployed it, owner() names that wallet,
 *    and its @context and @type are THAT chamber's; no mixing;
 *  - each Registry has its own write queue: two run at once, each strictly one at a time.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import {
  ISSUERS, ISSUER_IDS, SPECIALTIES, buildLicenceProfile, issuerOfNumber, issuerOfType, numberPrefix, professionsOf,
  requiresSpecialty, rootAssetSchema,
} from "@/lib/licence/profile";
import {
  TransitionError, applyEvent, buildIssuedPayload, eventInputSchema, issueInputSchema, licencePayloadSchema, type LicencePayload,
} from "@/lib/licence/types";
import { verifyHistory, verifyLicence, type VerificationResult } from "@/lib/licence/verify";
import { digestPayload } from "@/lib/registry/canonical";
import { createRegistryClient } from "@/lib/registry/client";
import { enqueueWrite, pendingWrites } from "@/lib/registry/queue";
import { getContractAddress } from "viem";
import {
  AUTHENTIC_VERDICTS, CHAIN_ID, DOCTORS_PROFILE_ID, DOCTORS_ROOT_ID, DOCTORS_WALLET, ISSUER_WALLET, LICENCE_ID, MEDICAL_LICENCE_ID, NOW,
  OTHER_WALLET, PROFILE_ID, TRUST, altered, deployedByDoctors, deployedByIssuer, licencePayload, makeWorld, medicalPayload,
} from "../helpers/fakes";

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) => schema.safeParse(v).success;
const problems = (schema: { safeParse(v: unknown): { success: boolean; error?: ZodError } }, v: unknown) =>
  (schema.safeParse(v).error?.issues ?? []).map((i) => `${String(i.path[0])}:${i.message}`);

const nurseInput = { issuer: "oik", licenceNumber: "OIK-700001", holderName: "Arbër Hoxha", profession: "nurse", validFrom: "2026-01-01", validUntil: "2030-12-31" };
const gpInput = { issuer: "omk", licenceNumber: "OMK-700001", holderName: "Agron Bytyqi", profession: "doctor", validFrom: "2026-01-01", validUntil: "2030-12-31" };
const specialistInput = { ...gpInput, licenceNumber: "OMK-700002", profession: "specialist_doctor", specialty: "cardiology" };

function notAuthentic(r: VerificationResult) {
  expect(AUTHENTIC_VERDICTS as readonly string[]).not.toContain(r.verdict);
  expect(r.licence).toBeNull();
  expect(r.reason).not.toBe("ok");
}

describe("the issuer description and its helpers", () => {
  it("two issuers, each described once", () => {
    expect(ISSUER_IDS).toEqual(["oik", "omk"]);
    expect(numberPrefix("oik")).toBe("OIK");
    expect(numberPrefix("omk")).toBe("OMK");
    expect(ISSUERS.omk.recordType).toBe("MedicalLicence");
    expect(ISSUERS.omk.name.sq).toBe("Oda e Mjekëve të Kosovës");
    expect(professionsOf("oik")).toEqual(["nurse", "midwife", "specialist_nurse"]);
    expect(professionsOf("omk")).toEqual(["doctor", "specialist_doctor"]);
    expect(SPECIALTIES).toHaveLength(12);
    expect(new Set(SPECIALTIES).size).toBe(12);
    expect(ISSUERS.oik.profileUri).not.toBe(ISSUERS.omk.profileUri);
    expect(requiresSpecialty("specialist_doctor")).toBe(true);
    for (const p of ["doctor", "nurse", "specialist_nurse", "midwife", undefined, ""]) expect(requiresSpecialty(p)).toBe(false);
  });

  it("issuerOfNumber reads the prefix and nothing else", () => {
    expect(issuerOfNumber("OIK-100001")).toBe("oik");
    expect(issuerOfNumber("OMK-100001")).toBe("omk");
    for (const n of ["OXK-100001", "omk-100001", "OMK-10001", "OMK-1000011", " OMK-100001", "OMK100001", "", "OIK-OMK-100001"])
      expect(issuerOfNumber(n), n).toBeNull();
    expect(issuerOfNumber(null as unknown as string)).toBeNull();
  });

  it("issuerOfType knows exactly the two record types", () => {
    expect(issuerOfType("NursingLicence")).toBe("oik");
    expect(issuerOfType("MedicalLicence")).toBe("omk");
    for (const t of ["Diploma", "medicalLicence", "", null, undefined, ["MedicalLicence"]]) expect(issuerOfType(t)).toBeNull();
  });

  it("each profile names its own chamber, its own wallet, its own type; only the doctors' has a specialty term", () => {
    const nurses = buildLicenceProfile("oik", "urn:tar:eip155.31337:" + "a".repeat(40), CHAIN_ID, ISSUER_WALLET, "2026-01-01T00:00:00Z");
    const doctors = buildLicenceProfile("omk", "urn:tar:eip155.31337:" + "b".repeat(40), CHAIN_ID, DOCTORS_WALLET, "2026-01-01T00:00:00Z");
    expect(doctors["@id"]).toBe(ISSUERS.omk.profileUri);
    expect(doctors["schema:organization"]["schema:name"].en).toBe("Kosovo Chamber of Doctors");
    expect(doctors["schema:organization"]["tar:organization_key"]["tar:public_key"]).toBe(`did:pkh:eip155:${CHAIN_ID}:${DOCTORS_WALLET}`);
    expect(Object.keys(doctors["@context"][1] as object)).toContain("MedicalLicence");
    expect(Object.keys(doctors["@context"][1] as object)).toContain("specialty");
    expect(doctors["tar:qualities"].vocabulary.specialty).toEqual(SPECIALTIES);
    expect(Object.keys(nurses["@context"][1] as object)).not.toContain("specialty");
    expect(nurses["tar:qualities"].vocabulary).not.toHaveProperty("specialty");
    expect(nurses["schema:organization"]["tar:organization_key"]["tar:public_key"]).toBe(`did:pkh:eip155:${CHAIN_ID}:${ISSUER_WALLET}`);
  });
});

describe("issue input: number, type, profession and specialty agree with the issuer", () => {
  it("accepts a nurse, a general practitioner and a specialist with a specialty", () => {
    expect(ok(issueInputSchema, nurseInput)).toBe(true);
    expect(ok(issueInputSchema, gpInput)).toBe(true);
    expect(ok(issueInputSchema, specialistInput)).toBe(true);
    for (const specialty of SPECIALTIES) expect(ok(issueInputSchema, { ...specialistInput, specialty }), specialty).toBe(true);
  });

  it("refuses a number of the other chamber", () => {
    expect(problems(issueInputSchema, { ...nurseInput, licenceNumber: "OMK-700001" })).toEqual(["licenceNumber:issuer_mismatch"]);
    expect(problems(issueInputSchema, { ...gpInput, licenceNumber: "OIK-700001" })).toEqual(["licenceNumber:issuer_mismatch"]);
  });

  it("refuses a profession of the other chamber", () => {
    for (const profession of ["doctor", "specialist_doctor"]) expect(problems(issueInputSchema, { ...nurseInput, profession })).toContain("profession:issuer_mismatch");
    for (const profession of ["nurse", "midwife", "specialist_nurse"]) expect(problems(issueInputSchema, { ...gpInput, profession })).toEqual(["profession:issuer_mismatch"]);
  });

  it("a specialist doctor needs a specialty; nobody else may have one", () => {
    expect(problems(issueInputSchema, { ...specialistInput, specialty: undefined })).toEqual(["specialty:specialty_required"]);
    expect(problems(issueInputSchema, { ...gpInput, specialty: "cardiology" })).toEqual(["specialty:specialty_forbidden"]);
    expect(problems(issueInputSchema, { ...nurseInput, specialty: "cardiology" })).toContain("specialty:specialty_forbidden");
    for (const specialty of ["Cardiology", "dentistry", "", null, 1, ["cardiology"]])
      expect(ok(issueInputSchema, { ...specialistInput, specialty }), String(specialty)).toBe(false);
  });

  it("the issuer is required and must be one of the two", () => {
    const { issuer: _i, ...without } = gpInput;
    void _i;
    expect(ok(issueInputSchema, without)).toBe(false);
    for (const issuer of ["OMK", "dentists", "", null, 1]) expect(ok(issueInputSchema, { ...gpInput, issuer }), String(issuer)).toBe(false);
  });

  it("buildIssuedPayload: the doctors' type, the specialty only when there is one", () => {
    const p = buildIssuedPayload(DOCTORS_PROFILE_ID, issueInputSchema.parse(specialistInput), NOW);
    expect(p).toEqual({
      "@context": DOCTORS_PROFILE_ID, "@type": "MedicalLicence", licenceNumber: "OMK-700002", holderName: "Agron Bytyqi",
      profession: "specialist_doctor", specialty: "cardiology", status: "active", validFrom: "2026-01-01", validUntil: "2030-12-31",
      event: { type: "issued", date: "2026-11-24T12:00:00Z" },
    });
    const gp = buildIssuedPayload(DOCTORS_PROFILE_ID, issueInputSchema.parse(gpInput), NOW);
    expect(gp).not.toHaveProperty("specialty");
    expect(gp).not.toHaveProperty("issuer");
    expect(ok(licencePayloadSchema, p)).toBe(true);
    expect(ok(licencePayloadSchema, gp)).toBe(true);
  });
});

describe("payload schema: one schema, both record types, consistent", () => {
  it("accepts a genuine nursing and medical payload", () => {
    expect(ok(licencePayloadSchema, licencePayload())).toBe(true);
    expect(ok(licencePayloadSchema, medicalPayload())).toBe(true);
  });

  const inconsistent: [string, LicencePayload | Record<string, unknown>][] = [
    ["a nurse's payload typed MedicalLicence", { ...licencePayload(), "@type": "MedicalLicence" }],
    ["a doctor's payload typed NursingLicence", { ...medicalPayload(), "@type": "NursingLicence" }],
    ["an OMK number on a nursing licence", licencePayload({ licenceNumber: "OMK-700001" })],
    ["an OIK number on a medical licence", medicalPayload({ licenceNumber: "OIK-700001" })],
    ["a doctor on a nursing licence", licencePayload({ profession: "doctor" })],
    ["a midwife on a medical licence", { ...medicalPayload(), profession: "midwife", specialty: undefined }],
    ["a specialist doctor without a specialty", (() => { const { specialty: _s, ...p } = medicalPayload(); void _s; return p; })()],
    ["a general practitioner with a specialty", medicalPayload({ profession: "doctor" })],
    ["a nurse with a specialty", licencePayload({ specialty: "cardiology" })],
    ["an unknown specialty", { ...medicalPayload(), specialty: "dentistry" }],
    ["another record type", { ...medicalPayload(), "@type": "DentalLicence" }],
  ];
  it.each(inconsistent)("refuses %s", (_name, payload) => {
    expect(ok(licencePayloadSchema, payload)).toBe(false);
  });
});

describe("events on a doctor's licence", () => {
  const specialist = medicalPayload();
  const gp = medicalPayload({ licenceNumber: "OMK-700003", profession: "doctor" });
  delete (gp as Partial<LicencePayload>).specialty;

  it("an amendment may correct the specialty", () => {
    expect(ok(eventInputSchema, { type: "amended", specialty: "neurology" })).toBe(true);
    expect(ok(eventInputSchema, { type: "amended", specialty: "dentistry" })).toBe(false);
    const next = applyEvent(specialist, { type: "amended", specialty: "neurology" }, NOW);
    expect(next).toEqual({ ...specialist, specialty: "neurology", event: { type: "amended", date: "2026-11-24T12:00:00Z", reason: "correction" } });
    expect(ok(licencePayloadSchema, next)).toBe(true);
  });

  it("the same specialty again is no change", () => {
    expect(() => applyEvent(specialist, { type: "amended", specialty: "cardiology" }, NOW)).toThrow(TransitionError);
  });

  it("a specialist corrected to general practitioner loses the specialty; the reverse needs one", () => {
    const toGp = applyEvent(specialist, { type: "amended", profession: "doctor" }, NOW);
    expect(toGp.profession).toBe("doctor");
    expect(toGp).not.toHaveProperty("specialty");
    expect(ok(licencePayloadSchema, toGp)).toBe(true);
    expect(() => applyEvent(gp, { type: "amended", profession: "specialist_doctor" }, NOW)).toThrow(ZodError);
    const toSpecialist = applyEvent(gp, { type: "amended", profession: "specialist_doctor", specialty: "radiology" }, NOW);
    expect(toSpecialist).toMatchObject({ profession: "specialist_doctor", specialty: "radiology" });
  });

  it("a correction cannot cross chambers or give a specialty where none belongs", () => {
    const nurse = licencePayload();
    for (const input of [{ profession: "doctor" }, { profession: "specialist_doctor", specialty: "cardiology" }, { specialty: "cardiology" }] as const) {
      try {
        applyEvent(nurse, { type: "amended", ...input }, NOW);
        throw new Error(`accepted ${JSON.stringify(input)}`);
      } catch (err) {
        expect(err).toBeInstanceOf(ZodError);
      }
    }
    expect(() => applyEvent(specialist, { type: "amended", profession: "nurse" }, NOW)).toThrow(ZodError);
    expect(() => applyEvent(gp, { type: "amended", specialty: "cardiology" }, NOW)).toThrow(ZodError);
  });

  it("renewal, suspension and revocation keep the specialty", () => {
    const suspended = applyEvent(specialist, { type: "suspended", reason: "disciplinary_decision" }, NOW);
    const revoked = applyEvent(suspended, { type: "revoked", reason: "disciplinary_decision" }, NOW);
    for (const p of [suspended, revoked]) {
      expect(p.specialty).toBe("cardiology");
      expect(ok(licencePayloadSchema, p)).toBe(true);
    }
  });
});

describe("verification with two trusted issuers", () => {
  it("a doctor's licence: valid, attributed to the Chamber of Doctors", async () => {
    const w = makeWorld([licencePayload()], [medicalPayload()]);
    const r = await verifyLicence(MEDICAL_LICENCE_ID, w.deps());
    expect([r.verdict, r.reason]).toEqual(["valid", "ok"]);
    expect(r.trust).toMatchObject({ issuer: "omk", ownerTrusted: true, profileTrusted: true, profileVerified: true, owner: DOCTORS_WALLET, deployedAtNonce: 2 });
    expect(r.trust.issuerName?.en).toBe("Kosovo Chamber of Doctors");
    expect(r.licence?.specialty).toBe("cardiology");
  });

  it("a nurse's licence in the same world: valid, attributed to the Chamber of Nurses", async () => {
    const w = makeWorld([licencePayload()], [medicalPayload()]);
    const r = await verifyLicence(LICENCE_ID, w.deps());
    expect(r.verdict).toBe("valid");
    expect(r.trust.issuer).toBe("oik");
    expect(r.trust.issuerName?.en).toMatch(/Chamber of Nurses/);
  });

  it("a doctor's lifecycle: suspended, then revoked, an old file stays superseded", async () => {
    const v1 = medicalPayload();
    const v2 = applyEvent(v1, { type: "suspended", reason: "administrative" }, new Date("2026-03-01T10:00:00Z"));
    const v3 = applyEvent(v2, { type: "revoked", reason: "disciplinary_decision" }, new Date("2026-04-01T10:00:00Z"));
    const w = makeWorld([], [v1, v2]);
    expect((await verifyLicence(MEDICAL_LICENCE_ID, w.deps())).verdict).toBe("suspended");
    w.anchor(MEDICAL_LICENCE_ID, [v1, v2, v3], DOCTORS_WALLET);
    const r = await verifyLicence(MEDICAL_LICENCE_ID, w.deps(), { version: 1, data: v1 });
    expect(r.verdict).toBe("revoked");
    expect(r.presentedSuperseded).toBe(true);
    expect(r.trust.issuer).toBe("omk");
    const history = await verifyHistory(MEDICAL_LICENCE_ID, w.chain, w.honestVersion);
    expect(history.map((e) => [e.proof.match, e.licence?.status])).toEqual([[true, "active"], [true, "suspended"], [true, "revoked"]]);
  });

  it("ATTACK: a record deployed by the doctors' wallet that claims the nurses' profile is untrusted", async () => {
    const w = makeWorld([], []);
    const forged = licencePayload({ licenceNumber: "OIK-700666" }); // a perfect nursing licence, @context = nurses' profile
    w.anchor(MEDICAL_LICENCE_ID, [forged], DOCTORS_WALLET);
    for (const presented of [undefined, { version: 1, data: forged }]) {
      const r = await verifyLicence(MEDICAL_LICENCE_ID, w.deps(), presented);
      expect([r.verdict, r.reason]).toEqual(["untrusted", "unknown_profile"]);
      expect(r.latest?.match ?? r.presented?.match).toBe(true);
      expect(r.trust.ownerTrusted).toBe(true);
      expect(r.trust.issuer).toBe("omk");
      expect(r.trust.profileTrusted).toBe(false);
      notAuthentic(r);
    }
  });

  it("ATTACK: a record deployed by the nurses' wallet that claims the doctors' profile is untrusted", async () => {
    const forged = medicalPayload({ licenceNumber: "OMK-700666" });
    const w = makeWorld([forged]); // anchored at LICENCE_ID by the nurses' wallet
    const r = await verifyLicence(LICENCE_ID, w.deps());
    expect([r.verdict, r.reason]).toEqual(["untrusted", "unknown_profile"]);
    expect(r.trust.issuer).toBe("oik");
    notAuthentic(r);
  });

  it("ATTACK: a MedicalLicence under the nurses' profile, anchored by the nurses, is untrusted", async () => {
    // Consistent as a payload (OMK number, doctor), but of the doctors' type under the nurses' profile.
    const w = makeWorld([medicalPayload({ "@context": PROFILE_ID })]);
    const r = await verifyLicence(LICENCE_ID, w.deps());
    expect([r.verdict, r.reason]).toEqual(["untrusted", "unknown_profile"]);
    notAuthentic(r);
  });

  it("ATTACK: a NursingLicence under the doctors' profile, anchored by the doctors, is untrusted", async () => {
    const w = makeWorld([], [licencePayload({ "@context": DOCTORS_PROFILE_ID })]);
    const r = await verifyLicence(MEDICAL_LICENCE_ID, w.deps());
    expect([r.verdict, r.reason]).toEqual(["untrusted", "unknown_profile"]);
    notAuthentic(r);
  });

  it("ATTACK: a nurse's licence presented with @type changed to MedicalLicence is tampered", async () => {
    const genuine = licencePayload();
    const w = makeWorld([genuine]);
    for (const change of [
      (p: Record<string, unknown>) => { p["@type"] = "MedicalLicence"; },
      (p: Record<string, unknown>) => { p["@type"] = "MedicalLicence"; p.licenceNumber = "OMK-700001"; p.profession = "doctor"; },
      (p: Record<string, unknown>) => { p["@type"] = "MedicalLicence"; p["@context"] = DOCTORS_PROFILE_ID; p.licenceNumber = "OMK-700001"; p.profession = "doctor"; },
    ]) {
      const r = await verifyLicence(LICENCE_ID, w.deps(), { version: 1, data: altered(genuine, change) });
      expect([r.verdict, r.reason]).toEqual(["tampered", "file_mismatch"]);
      notAuthentic(r);
    }
  });

  it("ATTACK: a contract deployed by neither wallet is untrusted, whatever owner() says and whichever profile it names", async () => {
    const strangerId = `urn:tar:eip155.${CHAIN_ID}:${getContractAddress({ from: OTHER_WALLET, nonce: BigInt(0) }).slice(2).toLowerCase()}`;
    for (const [payload, owner] of [
      [licencePayload(), ISSUER_WALLET], [medicalPayload(), DOCTORS_WALLET], [medicalPayload(), OTHER_WALLET], [licencePayload(), DOCTORS_WALLET],
    ] as const) {
      const w = makeWorld([], []);
      w.chain.transactions.set(OTHER_WALLET, 5);
      w.anchor(strangerId, [payload], owner);
      const r = await verifyLicence(strangerId, w.deps(), { version: 1, data: payload });
      expect([r.verdict, r.reason]).toEqual(["untrusted", "unknown_issuer"]);
      expect(r.trust.deployedAtNonce).toBeNull();
      expect(r.trust.issuer).toBeNull();
      notAuthentic(r);
    }
  });

  it("ATTACK: deployed by the doctors' wallet but owner() names the nurses' wallet: untrusted", async () => {
    const w = makeWorld([], []);
    w.anchor(MEDICAL_LICENCE_ID, [licencePayload()], ISSUER_WALLET);
    const r = await verifyLicence(MEDICAL_LICENCE_ID, w.deps());
    expect([r.verdict, r.reason]).toEqual(["untrusted", "unknown_issuer"]);
    expect(r.trust.deployedAtNonce).toBe(2);
    expect(r.trust.issuer).toBeNull();
  });

  it("ATTACK: the doctors' profile replaced by one naming the nurses' wallet fails its own check", async () => {
    const w = makeWorld([], [medicalPayload()]);
    w.anchor(DOCTORS_PROFILE_ID, [buildLicenceProfile("omk", DOCTORS_ROOT_ID, CHAIN_ID, ISSUER_WALLET, "2026-01-01T00:00:00Z")], DOCTORS_WALLET);
    expect((await verifyLicence(MEDICAL_LICENCE_ID, w.deps())).reason).toBe("profile_unverified");
  });

  it("ATTACK: the doctors' profile id holding the NURSES' profile content fails its own check", async () => {
    const w = makeWorld([], [medicalPayload()]);
    w.anchor(DOCTORS_PROFILE_ID, [buildLicenceProfile("oik", DOCTORS_ROOT_ID, CHAIN_ID, DOCTORS_WALLET, "2026-01-01T00:00:00Z")], DOCTORS_WALLET);
    expect((await verifyLicence(MEDICAL_LICENCE_ID, w.deps())).reason).toBe("profile_unverified");
  });

  it("a verifier that trusts only the nurses does not accept a doctor's licence, and vice versa", async () => {
    const w = makeWorld([licencePayload()], [medicalPayload()]);
    const onlyNurses = w.deps({ trust: [TRUST[0]] });
    const onlyDoctors = w.deps({ trust: [TRUST[1]] });
    expect((await verifyLicence(MEDICAL_LICENCE_ID, onlyNurses)).reason).toBe("unknown_issuer");
    expect((await verifyLicence(LICENCE_ID, onlyDoctors)).reason).toBe("unknown_issuer");
    expect((await verifyLicence(MEDICAL_LICENCE_ID, onlyDoctors)).verdict).toBe("valid");
    expect((await verifyLicence(LICENCE_ID, onlyNurses)).verdict).toBe("valid");
    expect((await verifyLicence(LICENCE_ID, w.deps({ trust: [] }))).reason).toBe("unknown_issuer");
  });

  it("anchors swapped (each wallet paired with the other's profile): nothing is valid", async () => {
    const w = makeWorld([licencePayload()], [medicalPayload()]);
    const swapped = w.deps({ trust: [{ id: "oik", wallet: ISSUER_WALLET, profileId: DOCTORS_PROFILE_ID }, { id: "omk", wallet: DOCTORS_WALLET, profileId: PROFILE_ID }] });
    for (const id of [LICENCE_ID, MEDICAL_LICENCE_ID]) notAuthentic(await verifyLicence(id, swapped));
  });

  it("the doctors' root schema and profile are genuine records of the doctors but not licences", async () => {
    const w = makeWorld([], []);
    for (const id of [DOCTORS_ROOT_ID, DOCTORS_PROFILE_ID]) {
      const r = await verifyLicence(id, w.deps());
      expect(r.verdict).toBe("untrusted");
      expect(r.trust.ownerTrusted).toBe(true);
      notAuthentic(r);
    }
    expect(digestPayload(w.store.get(DOCTORS_ROOT_ID)?.[0]).checksum).toBe(digestPayload(rootAssetSchema).checksum);
  });

  it("addresses: the fakes derive the nurses' and doctors' contracts from different wallets", () => {
    expect(deployedByIssuer(2)).not.toBe(deployedByDoctors(2));
  });
});

describe("one write queue per Registry", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  afterEach(() => vi.unstubAllGlobals());

  it("two queues run at the same time; each stays strictly one at a time and in order", async () => {
    const running = { a: 0, b: 0 };
    const max = { a: 0, b: 0, both: 0 };
    const order = { a: [] as number[], b: [] as number[] };
    const task = (q: "a" | "b", i: number) => async () => {
      running[q] += 1;
      max[q] = Math.max(max[q], running[q]);
      max.both = Math.max(max.both, running.a + running.b);
      await sleep((i * 7) % 5);
      order[q].push(i);
      running[q] -= 1;
    };
    const all: Promise<void>[] = [];
    for (let i = 0; i < 10; i += 1) all.push(enqueueWrite(task("a", i), "test:a"), enqueueWrite(task("b", i), "test:b"));
    expect(pendingWrites("test:a")).toBe(10);
    expect(pendingWrites("test:b")).toBe(10);
    expect(pendingWrites()).toBeGreaterThanOrEqual(20);
    await Promise.all(all);
    expect(max.a).toBe(1);
    expect(max.b).toBe(1);
    expect(max.both).toBe(2); // the two Registries did overlap
    expect(order.a).toEqual([...Array(10).keys()]);
    expect(order.b).toEqual([...Array(10).keys()]);
  });

  it("clients of two Registries write at once; two clients of the same Registry share one queue", async () => {
    const inFlight = new Map<string, number>();
    const maxPerHost = new Map<string, number>();
    let maxTotal = 0;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const host = new URL(String(url)).host;
      inFlight.set(host, (inFlight.get(host) ?? 0) + 1);
      maxPerHost.set(host, Math.max(maxPerHost.get(host) ?? 0, inFlight.get(host) as number));
      maxTotal = Math.max(maxTotal, [...inFlight.values()].reduce((a, b) => a + b, 0));
      await sleep(5);
      inFlight.set(host, (inFlight.get(host) as number) - 1);
      return Response.json({ id: `urn:tar:eip155.31337:${"ab".repeat(20)}`, receipt: "r", data: JSON.parse(String(init?.body)), checksum: "0xAB", version: 1 }, { status: 201 });
    });
    const nurses = createRegistryClient("http://nurses.test:8080");
    const nursesAgain = createRegistryClient("http://NURSES.test:8080/");
    const doctors = createRegistryClient("http://doctors.test:8081");
    expect(nurses.queueKey).toBe(nursesAgain.queueKey);
    expect(nurses.queueKey).not.toBe(doctors.queueKey);
    await Promise.all([
      ...Array.from({ length: 4 }, (_, i) => nurses.create({ i })),
      ...Array.from({ length: 4 }, (_, i) => nursesAgain.update(`urn:tar:eip155.31337:${"ab".repeat(20)}`, { i })),
      ...Array.from({ length: 4 }, (_, i) => doctors.create({ i })),
    ]);
    expect(maxPerHost.get("nurses.test:8080")).toBe(1);
    expect(maxPerHost.get("doctors.test:8081")).toBe(1);
    expect(maxTotal).toBe(2);
  });
});

describe("state file: the single-issuer shape is read as the nurses'", () => {
  // A temporary working directory: the state file is <cwd>/data/state.json, never the real one.
  let dir = "";
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "licenca-state-"));
    vi.spyOn(process, "cwd").mockReturnValue(dir);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("old shape -> oik; new shape per issuer; a write keeps the other issuer's ids", async () => {
    const { readIssuerState, readChainStates, writeIssuerState } = await import("@/lib/server/state");
    const file = path.join(dir, "data", "state.json");
    const old = { rootId: "urn:tar:eip155.31337:" + "1".repeat(40), profileId: "urn:tar:eip155.31337:" + "2".repeat(40) };
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ 31337: old, 1: { omk: old, junk: old, oik: { rootId: 1 } } }));

    expect(await readIssuerState(31337, "oik")).toEqual(old);
    expect(await readIssuerState(31337, "omk")).toBeNull();
    expect(await readChainStates(1)).toEqual({ omk: old });
    expect(await readIssuerState(5, "oik")).toBeNull();

    const doctors = { rootId: "urn:tar:eip155.31337:" + "3".repeat(40), profileId: "urn:tar:eip155.31337:" + "4".repeat(40) };
    await writeIssuerState(31337, "omk", doctors);
    expect(JSON.parse(await fs.readFile(file, "utf8"))["31337"]).toEqual({ oik: old, omk: doctors });
    expect(await readIssuerState(31337, "oik")).toEqual(old);
    expect(await readIssuerState(31337, "omk")).toEqual(doctors);

    // Two issuers writing at once: neither is lost.
    await Promise.all([writeIssuerState(7, "oik", old), writeIssuerState(7, "omk", doctors)]);
    expect(JSON.parse(await fs.readFile(file, "utf8"))["7"]).toEqual({ oik: old, omk: doctors });
    // The write is atomic: no temporary file is left next to it.
    expect(await fs.readdir(path.dirname(file))).toEqual(["state.json"]);
  });

  it("a missing file is a fresh setup (empty); a corrupt or unreadable one is an error, never 'empty'", async () => {
    const { readIssuerState, readChainStates, writeIssuerState, StateFileError } = await import("@/lib/server/state");
    const file = path.join(dir, "data", "state.json");
    expect(await readIssuerState(31337, "oik")).toBeNull(); // no data/ at all

    await fs.mkdir(path.dirname(file), { recursive: true });
    for (const corrupt of ['{"31337": {"oik": {"rootId": "urn', "", "null", "[1,2]", '"text"']) {
      await fs.writeFile(file, corrupt);
      await expect(readIssuerState(31337, "oik"), corrupt).rejects.toBeInstanceOf(StateFileError);
      await expect(readChainStates(31337)).rejects.toBeInstanceOf(StateFileError);
      // A write must not paper over it either: the corrupt file stays for the operator to repair.
      await expect(writeIssuerState(31337, "oik", { rootId: "a", profileId: "b" })).rejects.toBeInstanceOf(StateFileError);
      expect(await fs.readFile(file, "utf8")).toBe(corrupt);
    }
    await fs.rm(file);
    await fs.mkdir(file); // a directory where the file should be: unreadable
    const err = await readIssuerState(31337, "oik").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StateFileError);
    expect((err as Error).message).not.toContain(dir); // no absolute path in the message (it reaches /api/health)
  });

  it("a failed write leaves the previous file whole and no temporary file behind", async () => {
    const { readIssuerState, writeIssuerState } = await import("@/lib/server/state");
    const file = path.join(dir, "data", "state.json");
    const first = { rootId: "urn:tar:eip155.31337:" + "5".repeat(40), profileId: "urn:tar:eip155.31337:" + "6".repeat(40) };
    await writeIssuerState(31337, "oik", first);
    const before = await fs.readFile(file, "utf8");
    const rename = vi.spyOn(fs, "rename").mockRejectedValueOnce(Object.assign(new Error("disk full"), { code: "ENOSPC" }));
    await expect(writeIssuerState(31337, "omk", first)).rejects.toThrow("disk full");
    expect(rename).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(file, "utf8")).toBe(before);
    expect(await fs.readdir(path.dirname(file))).toEqual(["state.json"]);
    expect(await readIssuerState(31337, "oik")).toEqual(first);
  });
});
