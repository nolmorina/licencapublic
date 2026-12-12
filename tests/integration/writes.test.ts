/**
 * Integration tests that WRITE: they issue licences and record events (revocation included, the
 * system actor's direct path), only through the app's Chamber office API as the system actor
 * (SERVICE_TOKEN, chamber named; see stack.ts), which queues writes, and then verify with the real functions against the real
 * chain. Licence numbers come from the tester's range OIK-700000 to OIK-799999, chosen at random
 * among the free ones, so a rerun does not collide.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { AnchorStreamLine, PublicConfig } from "@/lib/api-types";
import { licencePayloadSchema } from "@/lib/licence/types";
import { verifyHistory, verifyLicence } from "@/lib/licence/verify";
import { digestPayload } from "@/lib/registry/canonical";
import { parseTarId } from "@/lib/registry/tar-id";
import {
  APP, chain, fetchLatest, fetchVersion, issue, issueBatchRaw, issueInput, liveDeps, mustFetchLatest, mustFetchVersion, mustIssue,
  nurses, post, recordEvent, stack, type Outcome,
} from "./stack";

const env = await stack("writes.test.ts");
const LONG = 600_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!env.up)("live: writes through the app, verified against the chain", () => {
  const config = env.config as PublicConfig;
  const deps = () => liveDeps(config);
  const total = async (id: string) => (await chain.state(parseTarId(id).contract)).totalVersions;
  const verdict = async (id: string) => (await verifyLicence(id, deps())).verdict;
  const errorOf = (o: Outcome) => (o.ok ? "done" : o.error);

  describe("one licence through its whole life", () => {
    let id = "";
    const files: { version: number; data: unknown }[] = [];
    const keepFile = async () => {
      const latest = await mustFetchLatest(id);
      files[latest.version] = { version: latest.version, data: latest.data };
    };

    beforeAll(async () => {
      id = (await mustIssue({ holderName: "Drita Përvizaj" })).id;
      await keepFile();
    }, LONG);

    it("the stream reports the steps in order and the confirmed checksum is the one computed locally", async () => {
      const input = await issueInput({ holderName: "Hapat e Ankorimit" });
      const s = await post<AnchorStreamLine>("/api/issuer/licences", input);
      expect(s.status).toBe(200);
      const steps = s.lines.flatMap((l) => (l.type === "step" ? [l.step] : []));
      expect(steps.map((x) => x.step)).toEqual(["canonicalised", "hashed", "submitted", "registered", "confirmed"]);
      const last = s.lines[s.lines.length - 1];
      if (last.type !== "done") throw new Error(`expected done, got ${JSON.stringify(last)}`);
      const canonicalised = steps[0] as Extract<typeof steps[number], { step: "canonicalised" }>;
      const hashed = steps[1] as Extract<typeof steps[number], { step: "hashed" }>;
      const confirmed = steps[4] as Extract<typeof steps[number], { step: "confirmed" }>;
      expect(digestPayload(last.licence.data).canonical).toBe(canonicalised.canonical);
      expect(digestPayload(last.licence.data).checksum).toBe(hashed.checksum);
      expect(confirmed.onChain).toBe(hashed.checksum);
      expect(await chain.checksum(parseTarId(last.licence.id).contract, 1)).toBe(hashed.checksum);
      const { issuer: issuedBy, ...fields } = input;
      expect(issuedBy).toBe("oik");
      expect(last.licence.issuer).toBe("oik");
      expect(last.licence.data).toMatchObject({ ...fields, status: "active", "@context": nurses(config).profileId, "@type": "NursingLicence" });
      expect(last.licence.data).not.toHaveProperty("issuer");
      expect((await verifyLicence(last.licence.id, deps())).verdict).toBe("valid");
    }, LONG);

    it("freshly issued: valid; its file verifies without the Registry; a tampered file does not", async () => {
      const r = await verifyLicence(id, deps());
      expect(r.verdict).toBe("valid");
      expect(r.totalVersions).toBe(1);
      expect(r.licence?.holderName).toBe("Drita Përvizaj");
      const noRegistryForLicence = liveDeps(config, { fetchLatest: (asked) => (asked === id ? Promise.reject(new Error("down")) : fetchLatest(asked)) });
      expect((await verifyLicence(id, noRegistryForLicence, files[1])).verdict).toBe("valid");
      const tampered = { version: 1, data: { ...(files[1].data as object), holderName: "Drita Pervizaj" } };
      expect((await verifyLicence(id, deps(), tampered)).verdict).toBe("tampered");
    });

    it("illegal or empty changes on an active licence are refused and write nothing", async () => {
      expect(errorOf(await recordEvent(id, { type: "reinstated" }))).toBe("transition_not_allowed");
      expect(errorOf(await recordEvent(id, { type: "renewed", validUntil: "2030-01-01" }))).toBe("transition_validity"); // earlier
      expect(errorOf(await recordEvent(id, { type: "renewed", validUntil: "2031-12-31" }))).toBe("transition_validity"); // the same day
      expect(errorOf(await recordEvent(id, { type: "amended", holderName: "Drita Përvizaj" }))).toBe("transition_no_change");
      expect(errorOf(await recordEvent(id, { type: "amended", holderName: "  Drita   Përvizaj  " }))).toBe("transition_no_change");
      expect(errorOf(await recordEvent(id, { type: "amended", profession: "nurse" }))).toBe("transition_no_change");
      expect(await total(id)).toBe(1);
      expect(await verdict(id)).toBe("valid");
    }, LONG);

    it("suspended: the verdict follows, and the old 'active' file no longer comes out as valid", async () => {
      const done = await recordEvent(id, { type: "suspended", reason: "administrative" });
      expect(done).toMatchObject({ ok: true, version: 2 });
      await keepFile();
      expect(await verdict(id)).toBe("suspended");
      const old = await verifyLicence(id, deps(), files[1]);
      expect(old.presented?.match).toBe(true);
      expect(old.presentedSuperseded).toBe(true);
      expect(old.verdict).toBe("suspended");
      expect(errorOf(await recordEvent(id, { type: "suspended", reason: "administrative" }))).toBe("transition_not_allowed");
      expect(errorOf(await recordEvent(id, { type: "renewed", validUntil: "2040-01-01" }))).toBe("transition_not_allowed");
      expect(await total(id)).toBe(2);
    }, LONG);

    it("reinstated, then renewed: valid again with the new date", async () => {
      expect(await recordEvent(id, { type: "reinstated" })).toMatchObject({ ok: true, version: 3 });
      await keepFile();
      expect(await verdict(id)).toBe("valid");
      expect(await recordEvent(id, { type: "renewed", validUntil: "2036-06-30" })).toMatchObject({ ok: true, version: 4 });
      await keepFile();
      const r = await verifyLicence(id, deps());
      expect(r.verdict).toBe("valid");
      expect(r.licence?.validUntil).toBe("2036-06-30");
    }, LONG);

    it("revoked: every earlier file (active, suspended, reinstated, renewed) now comes out as revoked", async () => {
      expect(await recordEvent(id, { type: "revoked", reason: "disciplinary_decision" })).toMatchObject({ ok: true, version: 5 });
      await keepFile();
      expect(await verdict(id)).toBe("revoked");
      for (const n of [1, 2, 3, 4]) {
        const r = await verifyLicence(id, deps(), files[n]);
        expect(r.presented?.match, `v${n}`).toBe(true);
        expect(r.presentedSuperseded).toBe(true);
        expect(r.verdict, `v${n}`).toBe("revoked");
        // A Registry that pretends the revocation never happened.
        const lying = liveDeps(config, { fetchLatest: (asked) => (asked === id ? fetchVersion(id, n) : fetchLatest(asked)) });
        expect(["valid", "expired", "suspended"]).not.toContain((await verifyLicence(id, lying, files[n])).verdict);
        expect(["valid", "expired", "suspended"]).not.toContain((await verifyLicence(id, lying)).verdict);
        // The old file relabelled as version 5.
        expect((await verifyLicence(id, deps(), { version: 5, data: files[n].data })).verdict).toBe("tampered");
      }
      expect((await verifyLicence(id, deps(), files[5])).verdict).toBe("revoked");
    }, LONG);

    it("revoked is final: every further event is refused and the contract keeps 5 versions", async () => {
      const attempts = [
        { type: "reinstated" }, { type: "renewed", validUntil: "2045-01-01" }, { type: "amended", holderName: "Dikush Tjetër" },
        { type: "amended", profession: "midwife" }, { type: "suspended", reason: "holder_request" }, { type: "revoked", reason: "issued_in_error" },
      ];
      for (const event of attempts) expect(errorOf(await recordEvent(id, event)), event.type).toBe("transition_not_allowed");
      expect(await total(id)).toBe(5);
      expect(await verdict(id)).toBe("revoked");
    }, LONG);

    it("the history: five versions, each matching the chain; a rewritten version is exposed", async () => {
      const history = await verifyHistory(id, chain, fetchVersion);
      expect(history.map((e) => [e.proof.version, e.proof.match, e.licence?.status, e.licence?.event.type])).toEqual([
        [1, true, "active", "issued"], [2, true, "suspended", "suspended"], [3, true, "active", "reinstated"],
        [4, true, "active", "renewed"], [5, true, "revoked", "revoked"],
      ]);
      const rewritten = await verifyHistory(id, chain, async (tarId, n) => {
        const v = await mustFetchVersion(tarId, n);
        return n === 2 ? { ...v, data: { ...(v.data as object), status: "active" } } : n === 5 ? null : v;
      });
      expect(rewritten.map((e) => e.proof.match)).toEqual([true, false, true, true, false]);
      expect(rewritten[1].licence).toBeNull();
    });
  });

  describe("an expired licence", () => {
    it("issued with a validity already past: authentic but expired, never valid", async () => {
      const { id } = await mustIssue({ holderName: "Licencë e Skaduar", validFrom: "2019-01-01", validUntil: "2024-12-31" });
      const r = await verifyLicence(id, deps());
      expect(r.verdict).toBe("expired");
      expect(r.latest?.match).toBe(true);
      const file = await mustFetchLatest(id);
      expect((await verifyLicence(id, deps(), { version: 1, data: file.data })).verdict).toBe("expired");
      expect((await verifyLicence(id, deps(), { version: 1, data: { ...(file.data as object), validUntil: "2034-12-31" } })).verdict).toBe("tampered");
      // The verifier's clock decides, not the server's.
      expect((await verifyLicence(id, liveDeps(config, { now: () => new Date("2024-12-31T22:59:59Z") }))).verdict).toBe("valid");
      expect((await verifyLicence(id, liveDeps(config, { now: () => new Date("2024-12-31T23:00:00Z") }))).verdict).toBe("expired");
    }, LONG);
  });

  describe("concurrency", () => {
    const issued: string[] = [];

    it("four different licences issued at the same moment all succeed, one contract each, and every one verifies", async () => {
      const inputs = await Promise.all(["Njëra", "Dyta", "Treta", "Katërta"].map((n) => issueInput({ holderName: `Paralele ${n}` })));
      const results = await Promise.all(inputs.map((i) => issue(i)));
      expect(results.map(errorOf)).toEqual(["done", "done", "done", "done"]);
      const ids = results.flatMap((r) => (r.ok ? [r.id] : []));
      issued.push(...ids);
      expect(new Set(ids.map((x) => parseTarId(x).contract)).size).toBe(4);
      for (const [i, id] of ids.entries()) {
        const r = await verifyLicence(id, deps());
        expect(r.verdict, id).toBe("valid");
        expect(r.totalVersions).toBe(1);
        expect(r.licence?.licenceNumber).toBe(inputs[i].licenceNumber);
        expect(r.licence?.holderName).toBe(inputs[i].holderName);
        expect((await (await fetch(`${APP}/api/register?number=${inputs[i].licenceNumber}`)).json()) as { id: string }).toEqual({ id });
      }
    }, LONG);

    it("four events on four different licences at the same moment all succeed and every history verifies", async () => {
      expect(issued).toHaveLength(4);
      const events = [
        { type: "amended", profession: "midwife" }, { type: "renewed", validUntil: "2040-01-01" },
        { type: "suspended", reason: "holder_request" }, { type: "amended", holderName: "Paralele E Ndryshuar" },
      ];
      const results = await Promise.all(issued.map((id, i) => recordEvent(id, events[i])));
      expect(results.map(errorOf)).toEqual(["done", "done", "done", "done"]);
      const expected = ["valid", "valid", "suspended", "valid"];
      for (const [i, id] of issued.entries()) {
        const r = await verifyLicence(id, deps());
        expect(r.verdict, id).toBe(expected[i]);
        expect(r.totalVersions).toBe(2);
        const history = await verifyHistory(id, chain, fetchVersion);
        expect(history.map((e) => e.proof.match)).toEqual([true, true]);
        expect(history.every((e) => e.licence !== null)).toBe(true);
      }
    }, LONG);

    it("a mix fired at once (2 issues, 2 events): all succeed, all verify", async () => {
      expect(issued).toHaveLength(4);
      const [a, b] = await Promise.all([issueInput({ holderName: "Përzierje Një" }), issueInput({ holderName: "Përzierje Dy" })]);
      const results = await Promise.all([
        issue(a), recordEvent(issued[0], { type: "renewed", validUntil: "2041-01-01" }),
        issue(b), recordEvent(issued[3], { type: "amended", profession: "specialist_nurse" }),
      ]);
      expect(results.map(errorOf)).toEqual(["done", "done", "done", "done"]);
      for (const r of results) if (r.ok) expect((await verifyLicence(r.id, deps())).verdict).toBe("valid");
      expect(await total(issued[0])).toBe(3);
      expect(await total(issued[3])).toBe(3);
    }, LONG);

    it("the same licence number issued twice at the same moment: exactly one succeeds", async () => {
      const input = await issueInput({ holderName: "Dyfish Njëkohësisht" });
      const results = await Promise.all([issue(input), issue({ ...input, holderName: "Dyfish Tjetri" })]);
      expect(results.map(errorOf).sort()).toEqual(["done", "duplicate_licence"]);
      // And afterwards, still refused.
      expect(errorOf(await issue(input))).toBe("duplicate_licence");
      const winner = results.find((r) => r.ok) as Extract<Outcome, { ok: true }>;
      expect((await verifyLicence(winner.id, deps())).verdict).toBe("valid");
    }, LONG);

    it("the same licence number through the single route and the batch route at the same moment: exactly one succeeds", async () => {
      const input = await issueInput({ holderName: "Dyfish Me Grup" });
      const [single, batch] = await Promise.all([issue(input), issueBatchRaw([input])]);
      const batchDone = batch.lines.filter((l) => l.type === "done").length;
      expect((single.ok ? 1 : 0) + batchDone).toBe(1);
      const errors = [...(single.ok ? [] : [single.error]), ...batch.lines.flatMap((l) => (l.type === "error" ? [l.error] : []))];
      expect(errors).toEqual(["duplicate_licence"]);
    }, LONG);

    it("a batch with the same number twice issues it once", async () => {
      const input = await issueInput({ holderName: "Dyfish Në Grup" });
      const batch = await issueBatchRaw([input, { ...input, holderName: "Dyfish Rreshti Dy" }]);
      expect(batch.lines[batch.lines.length - 1]).toEqual({ type: "finished", issued: 1, failed: 1 });
      expect(batch.lines.flatMap((l) => (l.type === "error" ? [[l.index, l.error]] : []))).toEqual([[1, "duplicate_licence"]]);
    }, LONG);

    it("two identical events on ONE licence at the same moment: exactly one may succeed", async () => {
      // The race to rule out: both requests read "active", both pass the transition check, and both
      // are written, so a "suspended" is recorded on a licence that is already suspended.
      const { id } = await mustIssue({ holderName: "Garë Pezullimi" });
      const results = await Promise.all([
        recordEvent(id, { type: "suspended", reason: "administrative" }),
        recordEvent(id, { type: "suspended", reason: "disciplinary_decision" }),
      ]);
      const versions = await total(id);
      const history = await verifyHistory(id, chain, fetchVersion);
      expect(history.every((e) => e.proof.match)).toBe(true); // whatever happened, the chain and the Registry agree
      expect(results.map(errorOf).sort(), `contract holds ${versions} versions`).toEqual(["done", "transition_not_allowed"]);
      expect(versions).toBe(2);
    }, LONG);

    it("revocation is final even when a renewal is submitted at the same moment", async () => {
      // Same race, worst case: a renewal computed from the still-active version and written AFTER
      // the revocation would say status "active", and a revoked licence would verify as VALID again.
      const { id } = await mustIssue({ holderName: "Garë Revokimi" });
      const revoke = recordEvent(id, { type: "revoked", reason: "disciplinary_decision" });
      await sleep(40); // the revocation is on its way; the renewal follows before it has been written
      const renew = recordEvent(id, { type: "renewed", validUntil: "2045-01-01" });
      const [revoked, renewed] = await Promise.all([revoke, renew]);
      expect(revoked.ok, "the revocation itself must be recorded").toBe(true);
      const r = await verifyLicence(id, deps());
      const history = await verifyHistory(id, chain, fetchVersion);
      const statuses = history.map((e) => e.licence?.status);
      expect(history.every((e) => e.proof.match)).toBe(true);
      expect(r.verdict, `versions: ${statuses.join(" -> ")}; renewal answered ${errorOf(renewed)}`).toBe("revoked");
      // Once a version says revoked, no later version may say anything else.
      const firstRevoked = statuses.indexOf("revoked");
      expect(statuses.slice(firstRevoked).every((s) => s === "revoked")).toBe(true);
    }, LONG);
  });

  describe("what the app wrote is what was asked for", () => {
    it("name spacing is normalised before hashing; Albanian letters survive byte for byte", async () => {
      const input = await issueInput({ holderName: "  Çlirim   Ëndërrimtari-Gjoça  " });
      const done = await issue(input);
      if (!done.ok) throw new Error(done.error);
      const latest = await mustFetchLatest(done.id);
      const licence = licencePayloadSchema.parse(latest.data);
      expect(licence.holderName).toBe("Çlirim Ëndërrimtari-Gjoça");
      expect(Object.keys(latest.data as object).sort()).toEqual(["@context", "@type", "event", "holderName", "licenceNumber", "profession", "status", "validFrom", "validUntil"]);
      expect((await verifyLicence(done.id, deps())).verdict).toBe("valid");
      // The same name in NFD is a different byte sequence: a file carrying it is not the anchored one.
      const nfd = { ...(latest.data as object), holderName: licence.holderName.normalize("NFD") };
      expect((await verifyLicence(done.id, deps(), { version: 1, data: nfd })).verdict).toBe("tampered");
    }, LONG);
  });
});
