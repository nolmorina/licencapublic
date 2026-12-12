/**
 * Read-only integration tests: the real verification functions, the real chain reader on
 * http://localhost:8545, payloads fetched from the running app (and so from the real Registry).
 * Nothing is written. The licences are the ones already in the Registry (the seed).
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { LicenceSummary, PublicConfig } from "@/lib/api-types";
import { isExpired, isNotYetValid, licencePayloadSchema } from "@/lib/licence/types";
import { verifyHistory, verifyLicence, type FetchedVersion, type Verdict } from "@/lib/licence/verify";
import { digestPayload, sameChecksum, sha256Hex } from "@/lib/registry/canonical";
import { createChainReader } from "@/lib/registry/chain";
import { parseTarId, type Address } from "@/lib/registry/tar-id";
import { APP, REGISTRY, chain, fetchLatest, fetchVersion, listLicences, liveDeps, mustFetchLatest, mustFetchVersion, nurses, rpc, stack } from "./stack";

const env = await stack("verify-live.test.ts");
const AUTHENTIC: Verdict[] = ["valid", "expired", "suspended", "revoked"];

function expectedVerdict(l: LicenceSummary): Verdict {
  if (l.data.status === "revoked") return "revoked";
  if (l.data.status === "suspended") return "suspended";
  if (isExpired(l.data)) return "expired";
  return isNotYetValid(l.data) ? "not_yet_valid" : "valid";
}

describe.skipIf(!env.up)("live: verification against the running Registry and chain", () => {
  const config = env.config as PublicConfig;
  const deps = () => liveDeps(config);
  let licences: LicenceSummary[] = [];
  /** The licences not withdrawn from public view: the only ones whose content may be read. */
  let shown: LicenceSummary[] = [];
  let state: { rootId: string; profileId: string };
  /** A NURSING licence that is active and in force; one with several versions that ended revoked. (The nurses' Registry is REGISTRY.) */
  let valid: LicenceSummary;
  let revoked: LicenceSummary | undefined;

  beforeAll(async () => {
    licences = await listLicences();
    shown = licences.filter((l) => !l.withdrawal);
    expect(licences.length, "the Registry holds no licences: run `npm run seed`").toBeGreaterThan(0);
    const profile = await mustFetchLatest(nurses(config).profileId as string);
    const rootId = (profile.data as { "@context": [string, unknown] })["@context"][0];
    state = { rootId, profileId: nurses(config).profileId as string };
    valid = shown.find((l) => l.issuer === "oik" && expectedVerdict(l) === "valid") as LicenceSummary;
    expect(valid, "no valid licence to test with").toBeDefined();
    revoked = shown.find((l) => l.issuer === "oik" && l.data.status === "revoked" && l.version > 1);
  });

  it("the trust anchors published by the app are the ones on the chain", async () => {
    const profileState = await chain.state(parseTarId(state.profileId).contract);
    expect(profileState.owner).toBe(nurses(config).wallet);
    expect(await chain.chainId()).toBe(config.chainId);
    expect(parseTarId(state.profileId).chainId).toBe(config.chainId);
  });

  it("every licence in the register verifies to the verdict its content calls for, and its history matches the chain", async () => {
    const seen: Record<string, number> = {};
    for (const l of licences) {
      const r = await verifyLicence(l.id, deps());
      // A record its chamber withdrew from public view (not erased yet, so still listed): withdrawn, nothing shown.
      if (l.withdrawal) {
        expect(r.verdict, `${l.data.licenceNumber} (${l.id})`).toBe("withdrawn");
        expect(r.withdrawal?.noticeId).toBe(l.withdrawal.notice);
        expect(r.licence).toBeNull();
        seen[r.verdict] = (seen[r.verdict] ?? 0) + 1;
        continue;
      }
      expect(r.verdict, `${l.data.licenceNumber} (${l.id})`).toBe(expectedVerdict(l));
      expect(r.latest?.match).toBe(true);
      expect(r.latest?.version).toBe(r.totalVersions);
      expect(r.totalVersions).toBe(l.version);
      expect(r.trust).toMatchObject({ ownerTrusted: true, profileTrusted: true, profileVerified: true, issuer: l.issuer });
      expect(r.licence).toEqual(l.data);
      seen[r.verdict] = (seen[r.verdict] ?? 0) + 1;
    }
    console.info(`[live] verdicts over ${licences.length} licences: ${JSON.stringify(seen)}`);
    for (const l of shown.filter((x) => x.version > 1).slice(0, 4)) {
      const history = await verifyHistory(l.id, chain, fetchVersion);
      expect(history).toHaveLength(l.version);
      expect(history.every((e) => e.proof.match && e.licence !== null), l.id).toBe(true);
    }
  });

  it("the Registry stored exactly the JCS bytes: SHA-256 of the raw stored text equals the contract's checksum", async () => {
    for (const l of [valid, ...(revoked ? [revoked] : [])]) {
      for (let n = 1; n <= l.version; n += 1) {
        const raw = await (await fetch(`${REGISTRY}/api/v1/TAR/version/raw/${l.id}:${n}`)).text();
        const onChain = await chain.checksum(parseTarId(l.id).contract, n);
        expect(sha256Hex(raw)).toBe(onChain);
        expect(digestPayload(JSON.parse(raw)).canonical).toBe(raw);
      }
    }
  });

  it("the app passes the Registry's record through unchanged", async () => {
    const viaApp = await mustFetchLatest(valid.id);
    const direct = (await (await fetch(`${REGISTRY}/api/v1/TAR/${valid.id}`)).json()) as { data: unknown; version: number; checksum: string };
    expect(viaApp.data).toEqual(direct.data);
    expect(viaApp.version).toBe(direct.version);
    expect(sameChecksum(viaApp.checksum, direct.checksum)).toBe(true);
  });

  describe("a presented file", () => {
    it("the genuine latest file verifies, also reordered and pretty-printed, and without the Registry serving the licence", async () => {
      const latest = await mustFetchLatest(valid.id);
      const asked: string[] = [];
      const d = liveDeps(config, { fetchLatest: (id) => { asked.push(id); return fetchLatest(id); } });
      const data = latest.data as Record<string, unknown>;
      const variants = [data, Object.fromEntries(Object.entries(data).reverse()), JSON.parse(JSON.stringify(data, null, 4)),
        JSON.parse(JSON.stringify(data).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`))];
      for (const variant of variants) {
        const r = await verifyLicence(valid.id, d, { version: latest.version, data: variant });
        expect(r.verdict).toBe("valid");
        expect(r.presented?.match).toBe(true);
        expect(r.presentedSuperseded).toBe(false);
      }
      expect(asked).not.toContain(valid.id);
    });

    it("any altered field is caught as tampered", async () => {
      const latest = await mustFetchLatest(valid.id);
      const base = latest.data as Record<string, unknown>;
      const edits: Record<string, unknown>[] = [
        { ...base, holderName: `${base.holderName as string}a` },
        { ...base, holderName: `${base.holderName as string} ` },
        { ...base, holderName: (base.holderName as string).normalize("NFD") === base.holderName ? `${base.holderName as string}̈` : (base.holderName as string).normalize("NFD") },
        { ...base, status: "revoked" },
        { ...base, validUntil: "2099-12-31" },
        { ...base, licenceNumber: "OIK-000000" },
        { ...base, "@context": state.rootId },
        // The other spelling of the same id (v0.0.5 writes no `0x` before the address, v0.0.8 and later do).
        { ...base, "@context": /:0x[0-9a-f]{40}$/i.test(base["@context"] as string)
          ? (base["@context"] as string).replace(/:0x([0-9a-f]{40})$/i, ":$1")
          : (base["@context"] as string).replace(/:([0-9a-f]{40})$/i, ":0x$1") },
        { ...base, profession: base.profession === "nurse" ? "midwife" : "nurse" },
        { ...base, extra: "" },
        { ...base, event: { ...(base.event as object), reason: "correction", date: "2020-01-01T00:00:00Z" } },
        Object.fromEntries(Object.entries(base).filter(([k]) => k !== "validFrom")),
        { ...base, validFrom: 20260101 },
      ];
      for (const data of edits) {
        const r = await verifyLicence(valid.id, deps(), { version: latest.version, data });
        expect(r.verdict, JSON.stringify(data)).toBe("tampered");
        expect(r.reason).toBe("file_mismatch");
        expect(r.licence).toBeNull();
      }
    });

    it("a version number that is higher than exists, zero, negative, a fraction or a string is never authentic", async () => {
      const latest = await mustFetchLatest(valid.id);
      for (const version of [latest.version + 1, 10_000, 0, -1, latest.version + 0.5, String(latest.version), NaN, 2 ** 60]) {
        const r = await verifyLicence(valid.id, deps(), { version: version as number, data: latest.data });
        expect(AUTHENTIC, String(version)).not.toContain(r.verdict);
      }
    });

    it("another genuine licence's file under this id is tampered", async () => {
      const other = shown.find((l) => l.id !== valid.id) as LicenceSummary;
      const r = await verifyLicence(valid.id, deps(), { version: 1, data: (await mustFetchVersion(other.id, 1)).data });
      expect(r.verdict).toBe("tampered");
    });

    it("an old version of a since-revoked licence comes out as revoked, never as valid", async (ctx) => {
      if (!revoked) return ctx.skip("no revoked licence with history in the Registry (run `npm run seed`)");
      for (let n = 1; n < revoked.version; n += 1) {
        const old = await mustFetchVersion(revoked.id, n);
        expect(licencePayloadSchema.parse(old.data).status).not.toBe("revoked");
        const r = await verifyLicence(revoked.id, deps(), { version: n, data: old.data });
        expect(r.presented?.match, `v${n} is a genuine old version`).toBe(true);
        expect(r.presentedSuperseded).toBe(true);
        expect(r.verdict).toBe("revoked");
        expect(r.licence?.status).toBe("revoked");
        // The same old payload passed off under the latest version number.
        expect((await verifyLicence(revoked.id, deps(), { version: revoked.version, data: old.data })).verdict).toBe("tampered");
      }
    });
  });

  describe("a Registry that lies (real chain, fake payload source)", () => {
    const lie = (id: string, answer: () => Promise<FetchedVersion | null>) =>
      liveDeps(config, { fetchLatest: (asked) => (asked === id ? answer() : fetchLatest(asked)) });

    it("serves an old version as the latest: with and without the old file presented", async (ctx) => {
      if (!revoked) return ctx.skip("no revoked licence with history in the Registry");
      const target = revoked;
      for (let n = 1; n < target.version; n += 1) {
        const old = await mustFetchVersion(target.id, n);
        const d = lie(target.id, async () => old);
        for (const presented of [undefined, { version: n, data: old.data }]) {
          const r = await verifyLicence(target.id, d, presented);
          expect(r.verdict).toBe("unverifiable");
          expect(r.reason).toBe("registry_behind");
          expect(r.licence).toBeNull();
        }
        // Relabelled as the latest version number.
        const relabelled = await verifyLicence(target.id, lie(target.id, async () => ({ ...old, version: target.version })));
        expect(relabelled.verdict).toBe("tampered");
      }
    });

    it("serves an altered payload with a matching checksum of its own", async (ctx) => {
      if (!revoked) return ctx.skip("no revoked licence with history in the Registry");
      const target = revoked;
      const latest = await mustFetchLatest(target.id);
      const forged = { ...(latest.data as object), status: "active" };
      const r = await verifyLicence(target.id, lie(target.id, async () => ({ version: latest.version, data: forged, checksum: digestPayload(forged).checksum })));
      expect(r.verdict).toBe("tampered");
      expect(r.reason).toBe("registry_mismatch");
      expect(r.latest?.registryClaim).toBe(r.latest?.computed);
      expect(r.latest?.onChain).not.toBe(r.latest?.computed);
    });

    it("404 for a record the chain has; a newer version than the chain has; unreachable; junk", async () => {
      const latest = await mustFetchLatest(valid.id);
      const cases: [string, () => Promise<FetchedVersion | null>][] = [
        ["404", async () => null],
        ["newer", async () => ({ ...latest, version: latest.version + 1 })],
        ["much newer", async () => ({ ...latest, version: 9_999 })],
        ["unreachable", async () => { throw new Error("ECONNREFUSED"); }],
        ["string version", async () => ({ ...latest, version: String(latest.version) as unknown as number })],
        ["fraction", async () => ({ ...latest, version: latest.version + 0.5 })],
        ["junk", async () => ({ version: latest.version, data: "<html>", checksum: null })],
      ];
      for (const [name, answer] of cases) {
        const r = await verifyLicence(valid.id, lie(valid.id, answer));
        expect(AUTHENTIC, name).not.toContain(r.verdict);
        expect(r.licence, name).toBeNull();
      }
    });

    it("a wholly dead payload source", async () => {
      const dead = liveDeps(config, { fetchLatest: async () => { throw new Error("down"); } });
      const r = await verifyLicence(valid.id, dead);
      expect(r.verdict).toBe("unverifiable");
      expect(r.reason).toBe("registry_unreachable");
      expect(r.totalVersions).toBe(valid.version); // the chain was still read
    });
  });

  describe("the chain and the trust anchors", () => {
    it("unreachable RPC: unverifiable, even with the genuine file", async () => {
      const latest = await mustFetchLatest(valid.id);
      const dead = liveDeps(config, { chain: createChainReader("http://127.0.0.1:1") });
      for (const presented of [undefined, { version: latest.version, data: latest.data }]) {
        const r = await verifyLicence(valid.id, dead, presented);
        expect(r.verdict).toBe("unverifiable");
        expect(r.reason).toBe("rpc_unreachable");
        expect(r.licence).toBeNull();
      }
    });

    it("an id naming another chain, and a verifier configured for another chain", async () => {
      const elsewhere = valid.id.replace(`eip155.${config.chainId}`, "eip155.127823");
      const a = await verifyLicence(elsewhere, deps());
      expect([a.verdict, a.reason]).toEqual(["unverifiable", "wrong_chain"]);
      const b = await verifyLicence(valid.id, liveDeps(config, { chainId: 127823 }));
      expect([b.verdict, b.reason]).toEqual(["unverifiable", "wrong_chain"]);
      const c = await verifyLicence(elsewhere, liveDeps(config, { chainId: 127823 }));
      expect([c.verdict, c.reason]).toEqual(["unverifiable", "wrong_chain"]); // the node is not chain 127823
    });

    it("no contract at the address: an EOA (the issuer's own wallet), a random address, the zero address", async () => {
      for (const address of [nurses(config).wallet.slice(2), "00000000000000000000000000000000deadbeef", "0".repeat(40)]) {
        const id = `urn:tar:eip155.${config.chainId}:${address}`;
        const lying = liveDeps(config, { fetchLatest: (asked) => fetchLatest(asked === id ? valid.id : asked) });
        for (const d of [deps(), lying]) {
          const r = await verifyLicence(id, d);
          expect([r.verdict, r.reason]).toEqual(["not_found", "no_contract"]);
        }
      }
    });

    it("a different trusted wallet (as if the record were anchored by someone else): untrusted", async () => {
      const other = "0x70997970c51812dc3a010c7e01a8b1f8d7b3c9a5" as Address;
      const r = await verifyLicence(valid.id, liveDeps(config, { trust: [{ id: "oik", wallet: other, profileId: nurses(config).profileId }] }));
      expect([r.verdict, r.reason]).toEqual(["untrusted", "unknown_issuer"]);
      expect(r.latest?.match).toBe(true);
      expect(r.licence).toBeNull();
    });

    it("a different, missing or malformed trusted profile: untrusted", async () => {
      for (const profileId of [state.rootId, valid.id, null, "", "garbage"]) {
        const r = await verifyLicence(valid.id, liveDeps(config, { trust: [{ id: "oik", wallet: nurses(config).wallet, profileId }] }));
        expect(r.verdict, String(profileId)).toBe("untrusted");
        expect(r.licence).toBeNull();
      }
    });

    it("the profile fails its own check when the payload source alters it", async () => {
      const profile = await mustFetchLatest(state.profileId);
      const forged = structuredClone(profile.data) as Record<string, Record<string, unknown>>;
      forged["schema:organization"]["schema:name"] = { sq: "X", en: "Another Chamber" };
      const d = liveDeps(config, { fetchLatest: async (id) => (id === state.profileId ? { version: 1, data: forged, checksum: digestPayload(forged).checksum } : fetchLatest(id)) });
      const r = await verifyLicence(valid.id, d);
      expect([r.verdict, r.reason]).toEqual(["untrusted", "profile_unverified"]);
    });

    it("the root schema and the profile are genuine records of the issuer, and are NOT licences", async () => {
      for (const id of [state.rootId, state.profileId]) {
        const record = await mustFetchLatest(id);
        for (const presented of [undefined, { version: record.version, data: record.data }]) {
          const r = await verifyLicence(id, deps(), presented);
          expect(r.latest?.match, id).toBe(true);
          expect(r.trust.ownerTrusted).toBe(true);
          expect(r.verdict).toBe("untrusted");
          expect(r.reason).toBe("unknown_profile");
          expect(r.licence).toBeNull();
        }
        const history = await verifyHistory(id, chain, fetchVersion);
        expect(history.every((e) => e.proof.match && e.licence === null)).toBe(true);
      }
    });
  });

  describe("ids", () => {
    it("with 0x, in upper case, and both: the same record and the same verdict", async () => {
      const hex = valid.id.split(":").pop()?.replace(/^0x/, "") as string;
      const prefix = `urn:tar:eip155.${config.chainId}:`;
      for (const id of [`${prefix}${hex}`, `${prefix}0x${hex}`, `${prefix}${hex.toUpperCase()}`, `${prefix}0x${hex.toUpperCase()}`]) {
        const r = await verifyLicence(id, deps());
        expect(r.verdict, id).toBe("valid");
        expect(r.contract).toBe(`0x${hex}`);
        expect((await verifyHistory(id, chain, fetchVersion)).every((e) => e.proof.match)).toBe(true);
      }
    });

    it("garbage, trailing text and path tricks: not found, nothing verified", async () => {
      for (const id of ["", "x", `${valid.id}:1`, `${valid.id} `, `${valid.id}\n`, `${valid.id}/versions/1`, `${valid.id}/../${state.profileId}`, `../${valid.id}`, valid.data.licenceNumber]) {
        const r = await verifyLicence(id, deps());
        expect([r.verdict, r.reason], JSON.stringify(id)).toEqual(["not_found", "invalid_id"]);
      }
    });
  });

  describe("the browser's own path (verifyInBrowser through /api/tar and the /api/rpc relay)", () => {
    it("gives the same verdicts as the direct path, and catches a tampered file", async () => {
      const realFetch = globalThis.fetch;
      vi.stubGlobal("window", { location: { origin: APP } });
      vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
        realFetch(typeof input === "string" && input.startsWith("/") ? `${APP}${input}` : input, init));
      try {
        const { verifyInBrowser, historyInBrowser, lookupLicenceNumber } = await import("@/lib/client/api");
        const sample = [valid, ...(revoked ? [revoked] : []), ...shown.filter((l) => expectedVerdict(l) === "suspended").slice(0, 1), ...shown.filter((l) => expectedVerdict(l) === "expired").slice(0, 1)];
        for (const l of sample) {
          const r = await verifyInBrowser(l.id);
          expect(r.verdict, l.data.licenceNumber).toBe(expectedVerdict(l));
          expect(r.rpcUrl).toBe(`${APP}/api/rpc`);
          expect(await lookupLicenceNumber(l.data.licenceNumber.toLowerCase())).toBe(l.id);
        }
        const latest = await mustFetchLatest(valid.id);
        const forged = { ...(latest.data as object), validUntil: "2099-01-01" };
        expect((await verifyInBrowser(valid.id, { version: latest.version, data: forged })).verdict).toBe("tampered");
        expect((await verifyInBrowser(valid.id, { version: latest.version, data: latest.data })).verdict).toBe("valid");
        expect((await historyInBrowser(valid.id)).every((e) => e.proof.match)).toBe(true);
        expect(await lookupLicenceNumber("OIK-799999")).toBeNull();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("the relay answers exactly what the node answers", async () => {
      const contract = parseTarId(valid.id).contract;
      for (const [method, params] of [["eth_chainId", []], ["eth_getCode", [contract, "latest"]], ["eth_call", [{ to: contract, data: "0x0644f83a" }, "latest"]], ["eth_call", [{ to: contract, data: "0x8da5cb5b" }, "latest"]]] as [string, unknown[]][]) {
        const direct = await rpc(method, params);
        const relayed = await rpc(method, params, `${APP}/api/rpc`);
        expect(relayed.result, method).toBe(direct.result);
        expect(relayed.result).toBeTruthy();
      }
    });
  });
});
