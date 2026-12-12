/**
 * Two issuers against the running stack: the nurses' Registry (8080) and the doctors' (8081), each
 * with its own wallet, on one chain. Writes only through the app's Chamber office API, as the
 * system actor (SERVICE_TOKEN) naming the chamber. Licence numbers OMK-7xxxxx and OIK-7xxxxx.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { AnchorStreamLine, LicenceSummary, PublicConfig } from "@/lib/api-types";
import { verifyHistory, verifyLicence } from "@/lib/licence/verify";
import { digestPayload } from "@/lib/registry/canonical";
import { parseTarId } from "@/lib/registry/tar-id";
import { officeFetch, officeHeaders } from "../helpers/office";
import {
  APP, REGISTRY, REGISTRY_DOCTORS, chain, doctors, fetchLatest, fetchVersion, freshConfig, issue, issueInput, listLicences, liveDeps,
  mustFetchLatest, mustIssue, nurses, post, recordEvent, stack,
} from "./stack";

const s = await stack("issuers-live.test.ts");
const LONG = 240_000;

describe.skipIf(!s.up)("two issuers against the live stack", () => {
  let config: PublicConfig;

  beforeAll(async () => {
    // The doctors' profile is registered by their first licence: make sure there is one, then read the anchors.
    if (!doctors(await freshConfig()).profileId) await mustIssue({ issuer: "omk", profession: "doctor" });
    config = await freshConfig();
  }, LONG);

  it("/api/config publishes both chambers with distinct wallets and profiles; /api/health reports both Registries", async () => {
    expect(config.issuers.map((i) => i.id)).toEqual(["oik", "omk"]);
    expect(nurses(config).wallet).not.toBe(doctors(config).wallet);
    expect(nurses(config).profileId).not.toBe(doctors(config).profileId);
    for (const anchor of config.issuers) {
      const state = await chain.state(parseTarId(anchor.profileId as string).contract);
      expect(state.owner, anchor.id).toBe(anchor.wallet);
    }
    const health = await (await fetch(`${APP}/api/health`)).json();
    expect(health).toMatchObject({ registries: { oik: true, omk: true }, chain: true, chainMatches: true, wallets: { oik: true, omk: true } });
    expect(Array.isArray(health.problems)).toBe(true);
    expect(health.profiles).toEqual({ oik: nurses(config).profileId, omk: doctors(config).profileId });
  });

  it("a specialist doctor's licence: issued, valid, suspended, revoked, every version on-chain", async () => {
    const { id, input } = await mustIssue({ issuer: "omk", profession: "specialist_doctor", specialty: "cardiology", holderName: "Dafina Krasniqi" });
    expect(input.licenceNumber).toMatch(/^OMK-7\d{5}$/);
    const deps = () => liveDeps(config);

    const issued = await verifyLicence(id, deps());
    expect([issued.verdict, issued.reason]).toEqual(["valid", "ok"]);
    expect(issued.trust).toMatchObject({ issuer: "omk", ownerTrusted: true, profileTrusted: true, profileVerified: true, owner: doctors(config).wallet });
    expect(issued.trust.issuerName?.en).toBe("Kosovo Chamber of Doctors");
    expect(issued.licence).toMatchObject({ "@type": "MedicalLicence", "@context": doctors(config).profileId, profession: "specialist_doctor", specialty: "cardiology" });

    const suspended = await recordEvent(id, { type: "suspended", reason: "disciplinary_decision" });
    expect(suspended).toMatchObject({ ok: true, version: 2 });
    expect((await verifyLicence(id, deps())).verdict).toBe("suspended");

    const revoked = await recordEvent(id, { type: "revoked", reason: "disciplinary_decision" });
    expect(revoked).toMatchObject({ ok: true, version: 3 });
    const r = await verifyLicence(id, deps());
    expect(r.verdict).toBe("revoked");
    expect(r.licence?.specialty).toBe("cardiology");

    const v1 = await fetchVersion(id, 1);
    const old = await verifyLicence(id, deps(), { version: 1, data: v1?.data });
    expect([old.verdict, old.presentedSuperseded]).toEqual(["revoked", true]);

    const history = await verifyHistory(id, chain, fetchVersion);
    expect(history.map((e) => [e.proof.match, e.licence?.status])).toEqual([[true, "active"], [true, "suspended"], [true, "revoked"]]);
    expect((await chain.state(parseTarId(id).contract)).owner).toBe(doctors(config).wallet);
  }, LONG);

  it("a correction of the specialty is a new version; a nurse's profession on a doctor's licence is refused", async () => {
    const { id } = await mustIssue({ issuer: "omk", profession: "specialist_doctor", specialty: "radiology" });
    expect(await recordEvent(id, { type: "amended", specialty: "neurology" })).toMatchObject({ ok: true, version: 2 });
    expect((await verifyLicence(id, liveDeps(config))).licence?.specialty).toBe("neurology");
    expect(await recordEvent(id, { type: "amended", profession: "nurse" })).toEqual({ ok: false, error: "invalid_input" });
    expect(await recordEvent(id, { type: "amended", profession: "doctor", specialty: "cardiology" })).toEqual({ ok: false, error: "invalid_input" });
    expect((await mustFetchLatest(id)).version).toBe(2);
  }, LONG);

  it("issuing input that does not agree with its issuer is refused before anything is written", async () => {
    const before = (await listLicences()).length;
    const cases: [Record<string, unknown>, string[]][] = [
      [{ ...(await issueInput({ issuer: "oik" })), licenceNumber: "OMK-799999" }, ["licenceNumber"]],
      [{ ...(await issueInput({ issuer: "omk" })), licenceNumber: "OIK-799999" }, ["licenceNumber"]],
      [{ ...(await issueInput({ issuer: "omk" })), profession: "nurse" }, ["profession"]],
      [{ ...(await issueInput({ issuer: "oik" })), profession: "doctor" }, ["profession"]],
      [{ ...(await issueInput({ issuer: "omk" })), profession: "specialist_doctor" }, ["specialty"]],
      [{ ...(await issueInput({ issuer: "omk" })), specialty: "cardiology" }, ["specialty"]],
      [{ ...(await issueInput({ issuer: "oik" })), specialty: "cardiology" }, ["specialty"]],
      [{ ...(await issueInput({ issuer: "omk" })), issuer: "dentists" }, ["issuer"]],
    ];
    for (const [body, fields] of cases) {
      const res = await post("/api/issuer/licences", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.refused).toEqual({ error: "invalid_input", fields });
    }
    expect((await listLicences()).length).toBe(before);
  });

  it("two issuers writing at the same time both succeed; each stays one write at a time", async () => {
    // Line arrival times per stream: a write is the span from "submitted" to "registered".
    async function timed(body: unknown) {
      const res = await fetch(`${APP}/api/issuer/licences`, { method: "POST", headers: officeHeaders({ "Content-Type": "application/json" }), body: JSON.stringify(body) });
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      const at: Record<string, number> = {};
      let buffer = "";
      let last: AnchorStreamLine | null = null;
      for (;;) {
        const { value, done } = await reader.read();
        buffer += value ?? "";
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = JSON.parse(buffer.slice(0, nl)) as AnchorStreamLine;
          buffer = buffer.slice(nl + 1);
          if (line.type === "step") at[line.step.step] = Date.now();
          last = line;
        }
        if (done) break;
      }
      return { at, last };
    }
    const [n1, n2, d1, d2] = await Promise.all([
      issueInput({ issuer: "oik" }), issueInput({ issuer: "oik" }), issueInput({ issuer: "omk" }), issueInput({ issuer: "omk" }),
    ]);
    const started = Date.now();
    const results = await Promise.all([timed(n1), timed(d1), timed(n2), timed(d2)]);
    const elapsed = Date.now() - started;
    for (const r of results) expect(r.last?.type, JSON.stringify(r.last)).toBe("done");
    const [rn1, rd1, rn2, rd2] = results;
    const span = (r: (typeof results)[number]) => [r.at.submitted, r.at.registered] as const;
    const overlap = (a: readonly [number, number], b: readonly [number, number]) => a[0] < b[1] && b[0] < a[1];
    // Same issuer: never overlapping. Different issuers: they did run at once.
    expect(overlap(span(rn1), span(rn2))).toBe(false);
    expect(overlap(span(rd1), span(rd2))).toBe(false);
    expect([rn1, rn2].some((n) => [rd1, rd2].some((d) => overlap(span(n), span(d))))).toBe(true);
    // Four creates of about 4 to 5 s each: one Registry alone would need the sum.
    const writes = results.map((r) => r.at.registered - r.at.submitted);
    expect(elapsed).toBeLessThan(writes.reduce((a, b) => a + b, 0));
    for (const [r, issuer] of [[rn1, "oik"], [rn2, "oik"], [rd1, "omk"], [rd2, "omk"]] as const) {
      if (r.last?.type !== "done") throw new Error("not done");
      expect(r.last.licence.issuer).toBe(issuer);
      expect((await verifyLicence(r.last.licence.id, liveDeps(config))).verdict).toBe("valid");
    }
  }, LONG);

  it("cross-issuer attacks on real records are not authentic", async () => {
    const { id: medicalId } = await mustIssue({ issuer: "omk", profession: "doctor" });
    const { id: nursingId } = await mustIssue({ issuer: "oik", profession: "nurse" });
    const medical = await mustFetchLatest(medicalId);
    const nursing = await mustFetchLatest(nursingId);

    // A verifier that pairs the doctors' wallet with the nurses' profile, and vice versa.
    const swapped = liveDeps(config, { trust: [
      { id: "oik", wallet: nurses(config).wallet, profileId: doctors(config).profileId },
      { id: "omk", wallet: doctors(config).wallet, profileId: nurses(config).profileId },
    ] });
    for (const id of [medicalId, nursingId]) {
      const r = await verifyLicence(id, swapped);
      expect([r.verdict, r.reason], id).toEqual(["untrusted", "unknown_profile"]);
      expect(r.licence).toBeNull();
    }
    // Trusting one chamber only: the other's records are untrusted.
    expect((await verifyLicence(medicalId, liveDeps(config, { trust: [nurses(config)] }))).reason).toBe("unknown_issuer");
    expect((await verifyLicence(nursingId, liveDeps(config, { trust: [doctors(config)] }))).reason).toBe("unknown_issuer");

    // A nurse's licence file with @type (and number, profession, profile) turned into a doctor's.
    const asDoctor = { ...(nursing.data as object), "@type": "MedicalLicence", "@context": doctors(config).profileId, licenceNumber: "OMK-700000", profession: "doctor" };
    for (const data of [{ ...(nursing.data as object), "@type": "MedicalLicence" }, asDoctor]) {
      const r = await verifyLicence(nursingId, liveDeps(config), { version: 1, data });
      expect([r.verdict, r.reason]).toEqual(["tampered", "file_mismatch"]);
    }
    // A doctor's record presented under the nurse's id (genuine content, wrong contract).
    expect((await verifyLicence(nursingId, liveDeps(config), { version: 1, data: medical.data })).verdict).toBe("tampered");

    // Each chamber's own profile, presented as a licence: a genuine record, not a licence.
    for (const anchor of config.issuers) {
      const r = await verifyLicence(anchor.profileId as string, liveDeps(config));
      expect(r.verdict).toBe("untrusted");
      expect(r.trust.ownerTrusted).toBe(true);
      expect(r.trust.issuer).toBe(anchor.id);
    }
    expect(digestPayload(medical.data).checksum).toBe(await chain.checksum(parseTarId(medicalId).contract, 1));
  }, LONG);

  it("/api/tar finds a TAR in whichever Registry holds it; each Registry holds only its own", async () => {
    const [{ id: medicalId }] = (await listLicences("omk")).slice(0, 1);
    const [{ id: nursingId }] = (await listLicences("oik")).slice(0, 1);
    expect((await fetchLatest(medicalId))?.data).toMatchObject({ "@type": "MedicalLicence" });
    expect((await fetchLatest(nursingId))?.data).toMatchObject({ "@type": "NursingLicence" });
    expect((await fetchVersion(medicalId, 1))?.version).toBe(1);
    expect((await fetch(`${REGISTRY}/api/v1/TAR/${medicalId}`)).status).toBe(404);
    expect((await fetch(`${REGISTRY_DOCTORS}/api/v1/TAR/${medicalId}`)).status).toBe(200);
    expect((await fetch(`${REGISTRY_DOCTORS}/api/v1/TAR/${nursingId}`)).status).toBe(404);
    expect((await fetch(`${APP}/api/tar/urn:tar:eip155.31337:${"ab".repeat(20)}`)).status).toBe(404);
  });

  it("each chamber's list holds only its own licences; an unknown chamber is refused", async () => {
    const oik = await listLicences("oik");
    const omk = await listLicences("omk");
    expect(oik.every((l) => l.issuer === "oik" && l.data["@type"] === "NursingLicence" && l.data.licenceNumber.startsWith("OIK-"))).toBe(true);
    expect(omk.every((l) => l.issuer === "omk" && l.data["@type"] === "MedicalLicence" && l.data.licenceNumber.startsWith("OMK-"))).toBe(true);
    const nursing = new Set(oik.map((l) => l.id));
    expect(omk.some((l) => nursing.has(l.id))).toBe(false);
    for (const bad of ["dentists", "OMK", "", "oik,omk"]) {
      const res = await officeFetch(`/api/issuer/licences?issuer=${encodeURIComponent(bad)}`);
      expect(res.status, bad).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_input", fields: ["issuer"] });
    }
  });

  it("/api/register and /n/ accept both prefixes and lead to the right record", async () => {
    for (const issuer of ["oik", "omk"] as const) {
      const licence = (await listLicences(issuer)).find((l) => !l.withdrawal) as LicenceSummary;
      const number = licence.data.licenceNumber;
      const found = await fetch(`${APP}/api/register?number=${encodeURIComponent(` ${number.toLowerCase()} `)}`);
      expect(found.status, number).toBe(200);
      expect(await found.json()).toEqual({ id: licence.id });
      const short = await fetch(`${APP}/n/${number}`, { redirect: "manual" });
      expect([307, 308, 303, 302]).toContain(short.status);
      expect(new URL(short.headers.get("location") as string, APP).pathname).toBe(`/v/${licence.id}`);
    }
    for (const number of ["OMK-799998", "OIK-799998"]) {
      expect((await fetch(`${APP}/api/register?number=${number}`)).status).toBe(404);
      const short = await fetch(`${APP}/n/${number}`, { redirect: "manual" });
      expect(new URL(short.headers.get("location") as string, APP).pathname).toBe("/");
    }
    for (const number of ["OXK-100001", "OMK-1", "DMK-100001"]) expect((await fetch(`${APP}/api/register?number=${number}`)).status).toBe(400);
  });

  it("the seeded doctors and an existing seeded nurse verify as the seed describes", async () => {
    const expected: Record<string, string> = {
      "OIK-100001": "valid", "OMK-100001": "valid", "OMK-100002": "valid", "OMK-100003": "valid", "OMK-100004": "suspended", "OMK-100005": "revoked",
    };
    for (const [number, verdict] of Object.entries(expected)) {
      const res = await fetch(`${APP}/api/register?number=${number}`);
      if (res.status === 404) continue; // not seeded on this stack
      const { id } = (await res.json()) as { id: string };
      const r = await verifyLicence(id, liveDeps(config));
      expect(r.verdict, number).toBe(verdict);
      expect(r.trust.issuer).toBe(number.startsWith("OMK") ? "omk" : "oik");
    }
  });

  it("an issue for one chamber does not register anything in the other's Registry", async () => {
    const res = await issue(await issueInput({ issuer: "omk" }));
    if (!res.ok) throw new Error(res.error);
    expect((await fetch(`${REGISTRY}/api/v1/TAR/${res.id}`)).status).toBe(404);
    expect((await fetch(`${REGISTRY_DOCTORS}/api/v1/TAR/${res.id}`)).status).toBe(200);
  }, LONG);
});
